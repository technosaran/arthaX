import { NextResponse } from "next/server";
import { supabaseAdmin } from "@/utils/supabase/admin";
import { apiError, apiSuccess, safeServerErrorMessage } from "@/utils/apiResponse";
import { createApiRoute } from "@/lib/backend/routeHandler";
import { invalidateUserCaches } from "@/lib/backend/cacheInvalidation";
import { verifyUserAccountOwnership } from "@/lib/backend/accountOwnership";
import { logger } from "@/utils/logger";
import { reconcileInternalTransfers } from "@/utils/transfers";
import { syncCanonicalRowsToLedger, deduplicateUnlinkedExpensesAfterStatementImport } from "@/utils/canonicalLedgerSync";
import { normalizeCategoryName } from "@/utils/budgetUtils";
import { validateMonetaryAmount } from "@/utils/money";
import { fetchUserPasswordCandidates, isGenericBankIdentifier, normalizeBankName } from "@/utils/gmail";
import { ensurePythonServiceOnline, getCalculationEngineUnreachableMessage, getPythonProtectionBypassHeaders, getPythonServiceUrl } from "@/utils/pythonService";
import { fetchUserClassificationContext } from "@/lib/backend/classificationContext";
import { createServiceDelegationToken } from "@/utils/crypto";
import { enrichAmbiguousTransactions } from "@/utils/statementEnricher";
import { validateUploadedStatementFile } from "@/lib/backend/uploadValidation";
import { recordParserTelemetry } from "@/utils/telemetry";
import { emitDurableParserTelemetry } from "@/lib/backend/durableTelemetry";
import crypto from "crypto";

export const maxDuration = 120;

const VERCEL_SAFE_MULTIPART_MAX_BYTES = Math.floor(3.2 * 1024 * 1024);
const STATEMENT_PARSE_TIMEOUT_MS = 90_000;

function isMissingRpcError(err: { code?: string; message?: string } | null | undefined): boolean {
  if (!err) return false;
  if (err.code === "PGRST202" || err.code === "42883") return true;
  const msg = (err.message || "").toLowerCase();
  return msg.includes("could not find the function") || msg.includes("does not exist");
}

function buildBlockedStatementResponse(params: {
  reconciliationTier: string;
  validation: Record<string, unknown> | undefined;
  transactionsCount: number;
  parseResult: Record<string, unknown>;
  pyData: Record<string, unknown>;
  statementId?: string | null;
  balanceConflictError?: string | null;
}) {
  const { reconciliationTier, validation, transactionsCount, parseResult, pyData, statementId, balanceConflictError } = params;
  const errorsArr = Array.isArray(validation?.errors) ? (validation.errors as string[]) : [];
  const errDetail =
    balanceConflictError ||
    (errorsArr.length > 0
      ? errorsArr.join("; ")
      : "Statement failed mathematical reconciliation or contains ambiguous rows.");

  return NextResponse.json(
    {
      success: false,
      code: balanceConflictError
        ? "STATEMENT_BALANCE_CONFLICT"
        : reconciliationTier === "REVIEW_REQUIRED"
          ? "REVIEW_REQUIRED"
          : "DISCREPANCY",
      error: `Statement blocked from automatic import (${reconciliationTier}): ${errDetail}`,
      parsingSuccess: Boolean(pyData?.parsing_success ?? parseResult?.parsing_success ?? true),
      validationPassed: false,
      reconciliationStatus: reconciliationTier,
      balanceConflict: Boolean(balanceConflictError),
      importEligible: false,
      validation,
      statementId: statementId ?? null,
      importedCount: 0,
      totalExtracted: transactionsCount,
      bankName: parseResult.bank_name,
      result: parseResult,
    },
    { status: 422 }
  );
}

export const POST = createApiRoute({
  auth: "required",
  rateLimit: { limit: 20, windowSeconds: 60, failClosed: true },
  maxBodySize: 15 * 1024 * 1024, // 15 MB
  handler: async ({ userId, req }) => {
    try {
      const formData = await req.formData();
      const fileEntry = formData.get("file");
      const file = fileEntry instanceof File ? fileEntry : null;
      const rawAccountId = formData.get("account_id");
      const accountId = typeof rawAccountId === "string" && rawAccountId.trim() ? rawAccountId.trim() : null;
      const rawPassword = formData.get("password");
      const password = typeof rawPassword === "string" ? rawPassword : null;

      if (!file) {
        return apiError("No file provided for upload.", "BAD_REQUEST", 400, undefined, req);
      }

      // Vercel Serverless Functions enforce a ~4.5MB request body limit before the handler runs
      // regardless of whether PYTHON_BACKEND_URL is offloaded to Render; cap multipart uploads honestly at 3.2MB on Vercel.
      const isVercelHosted = Boolean(process.env.VERCEL) || Boolean(process.env.VERCEL_ENV);
      if (isVercelHosted && file.size > VERCEL_SAFE_MULTIPART_MAX_BYTES) {
        return apiError(
          "File exceeds the 3.2MB web upload limit (Vercel 4.5MB request body cap). Please upload a smaller or split statement.",
          "PAYLOAD_TOO_LARGE",
          413,
          undefined,
          req
        );
      }
      if (file.size > 10 * 1024 * 1024) {
        return apiError("File exceeds maximum allowed size of 10MB.", "BAD_REQUEST", 400, undefined, req);
      }

      const validatedFile = await validateUploadedStatementFile(file);
      if (!validatedFile.ok) {
        return apiError(validatedFile.error, validatedFile.code, 400, undefined, req);
      }
      const { sanitizedFilename, bytes: buffer } = validatedFile;

      // 0. Mandatory cross-tenant ownership check BEFORE any parsing or DB writes
      if (accountId) {
        const ownership = await verifyUserAccountOwnership(userId!, accountId);
        if (!ownership.valid) {
          const status =
            ownership.reason === "INVALID_UUID" ? 422 : ownership.reason === "DATABASE_ERROR" ? 500 : 403;
          const code =
            ownership.reason === "INVALID_UUID"
              ? "VALIDATION_ERROR"
              : ownership.reason === "DATABASE_ERROR"
              ? "DATABASE_ERROR"
              : "FORBIDDEN";
          return apiError(ownership.message || "Invalid account.", code, status, undefined, req);
        }
      }

      const fileHash = crypto.createHash("sha256").update(buffer).digest("hex");

      // 1. Check for duplicate statement file
      const { data: existingStmt } = await supabaseAdmin
        .from("bank_statements")
        .select("id, file_name, created_at, reconciliation_status")
        .eq("user_id", userId!)
        .eq("file_hash", fileHash)
        .maybeSingle();

      if (existingStmt) {
        return NextResponse.json(
          {
            success: false,
            error: `Statement file '${sanitizedFilename}' has already been imported on ${new Date(existingStmt.created_at).toLocaleDateString()}.`,
            duplicate: true,
            statementId: existingStmt.id,
          },
          { status: 409 }
        );
      }

      // 2. Send to Python Calculation & Parsing Engine
      const internalKey = (process.env.INTERNAL_SERVICE_KEY || "").trim();
      const delegationToken = createServiceDelegationToken(userId!);

      const base64Content = buffer.toString("base64");
      const [defaultCandidates, classificationContext] = await Promise.all([
        fetchUserPasswordCandidates(userId!).catch(() => []),
        fetchUserClassificationContext(userId!).catch(() => ({ familyMembers: [], userRules: [], labeledExamples: [] })),
      ]);
      const candidatePasswords = password ? [password.trim(), ...defaultCandidates] : defaultCandidates;

      const pyPayload = {
        user_id: userId,
        filename: sanitizedFilename,
        content_base64: base64Content,
        passwords: candidatePasswords,
        account_id: accountId || undefined,
        family_members: classificationContext.familyMembers,
        user_rules: classificationContext.userRules,
        ...(classificationContext.labeledExamples && classificationContext.labeledExamples.length > 0
          ? { labeled_examples: classificationContext.labeledExamples }
          : {}),
      };

      const pyServiceUrl = getPythonServiceUrl();
      const parseStartMs = Date.now();
      const fileTypeExt = sanitizedFilename.includes(".")
        ? sanitizedFilename.split(".").pop() || "unknown"
        : "unknown";
      const parseHeaders: Record<string, string> = {
        "Content-Type": "application/json",
        Accept: "application/json",
        "X-User-Id": userId!,
        ...(typeof getPythonProtectionBypassHeaders === "function" ? getPythonProtectionBypassHeaders() : {}),
        ...(internalKey ? { "X-Internal-Service-Key": internalKey } : {}),
        ...(delegationToken ? { "X-Service-Delegation-Token": delegationToken } : {}),
      };
      const callParseEndpoint = () =>
        fetch(`${pyServiceUrl}/api/py/statements/parse`, {
          method: "POST",
          headers: parseHeaders,
          body: JSON.stringify(pyPayload),
          signal: AbortSignal.timeout(STATEMENT_PARSE_TIMEOUT_MS),
        });

      let pyRes: Response;
      try {
        pyRes = await callParseEndpoint();
        if (!pyRes.ok && (pyRes.status === 502 || pyRes.status === 503 || pyRes.status === 504)) {
          const isTest = process.env.NODE_ENV === "test" || Boolean(process.env.VITEST);
          if (!isTest) {
            await new Promise((r) => setTimeout(r, 3500));
          }
          pyRes = await callParseEndpoint();
        }
      } catch (fetchErr) {
        logger.warn("Calculation engine unreachable during upload, checking wake/auto-start...", "StatementUpload", { error: String(fetchErr) });
        const recovered = await ensurePythonServiceOnline(pyServiceUrl);
        if (recovered) {
          try {
            pyRes = await callParseEndpoint();
          } catch {
            recordParserTelemetry({ outcome: "failed", fileType: fileTypeExt, durationMs: Date.now() - parseStartMs });
            emitDurableParserTelemetry("failed");
            return apiError(getCalculationEngineUnreachableMessage(pyServiceUrl), "SERVICE_UNAVAILABLE", 503, undefined, req);
          }
        } else {
          recordParserTelemetry({ outcome: "failed", fileType: fileTypeExt, durationMs: Date.now() - parseStartMs });
          emitDurableParserTelemetry("failed");
          return apiError(getCalculationEngineUnreachableMessage(pyServiceUrl), "SERVICE_UNAVAILABLE", 503, undefined, req);
        }
      }

      if (!pyRes.ok) {
        recordParserTelemetry({ outcome: "failed", fileType: fileTypeExt, durationMs: Date.now() - parseStartMs });
        emitDurableParserTelemetry("failed");
        const errJson = await pyRes.json().catch(() => ({}));
        const detail = errJson.detail || errJson.message || "Failed to parse statement.";
        let errorMessage = "Failed to parse statement.";
        let errorCode = "PARSE_FAILED";

        if (typeof detail === "string") {
          errorMessage = detail;
        } else if (typeof detail === "object" && detail !== null) {
          const detailObj = detail as Record<string, unknown>;
          const errList = Array.isArray(detailObj.errors) ? (detailObj.errors as string[]) : [];
          if (errList.includes("PASSWORD_REQUIRED")) {
            errorMessage = "Statement is password-protected. Please provide the decryption password.";
            errorCode = "PASSWORD_REQUIRED";
          } else if (errList.includes("PASSWORD_INCORRECT")) {
            errorMessage = "Decryption failed: supplied password is incorrect.";
            errorCode = "PASSWORD_INCORRECT";
          } else if (errList.includes("CORRUPTED_PDF")) {
            errorMessage = "Corrupted or malformed PDF statement.";
            errorCode = "CORRUPTED_PDF";
          } else if (errList.includes("SCANNED_PDF_OCR_UNAVAILABLE")) {
            errorMessage =
              "Scanned image-only PDF cannot be parsed because server-side OCR is unavailable in this environment. Upload a digital PDF or CSV exported from your bank portal.";
            errorCode = "SCANNED_PDF_OCR_UNAVAILABLE";
          } else if (errList.includes("SCANNED_PDF_UNREADABLE")) {
            errorMessage =
              "Scanned PDF could not be read reliably by OCR. Please upload a clearer scan, digital PDF, or CSV statement.";
            errorCode = "SCANNED_PDF_UNREADABLE";
          } else if (errList.includes("CSV_ENCODING_ERROR")) {
            errorMessage =
              "Statement CSV could not be decoded cleanly as UTF-8 or Windows-1252. Re-export the file from your bank as UTF-8 CSV.";
            errorCode = "CSV_ENCODING_ERROR";
          } else if (errList.includes("NON_FINANCIAL_DOCUMENT")) {
            errorMessage = "Uploaded document does not appear to be an account statement.";
            errorCode = "NON_FINANCIAL_DOCUMENT";
          } else if (typeof detailObj.message === "string") {
            errorMessage = detailObj.message;
            if (errList.length > 0) {
              errorMessage += `: ${errList.join("; ")}`;
            }
          }
        }

        return NextResponse.json(
          {
            success: false,
            error:
              errorCode === "PARSE_FAILED"
                ? safeServerErrorMessage(errorMessage, "Failed to parse statement.")
                : errorMessage,
            code: errorCode,
            ...(process.env.NODE_ENV !== "production" ? { detail } : {}),
          },
          { status: pyRes.status }
        );
      }

      const pyData = await pyRes.json();
      const parseResult = pyData.result;
      const metadata = parseResult.metadata;
      const validation = parseResult.validation;
      let transactions = parseResult.transactions || [];

      const reconciliationTier = String(
        validation?.reconciliation_tier ||
          parseResult?.reconciliation_status ||
          pyData?.reconciliation_status ||
          (validation?.is_valid ? "RECONCILED" : "DISCREPANCY")
      ).toUpperCase();

      const explicitEligible = parseResult?.import_eligible ?? pyData?.import_eligible;
      const isImportEligible = Boolean(
        (explicitEligible !== undefined ? explicitEligible : true) &&
          validation?.is_valid === true &&
          reconciliationTier !== "REVIEW_REQUIRED" &&
          reconciliationTier !== "DISCREPANCY" &&
          reconciliationTier !== "FAILED" &&
          Number(validation?.ambiguous_rows_count ?? 0) === 0
      );

      const isProdRuntime =
        process.env.NODE_ENV === "production" || process.env.VERCEL_ENV === "production";

      // Guardrail: REVIEW_REQUIRED and DISCREPANCY statements must NEVER be silently
      // imported into canonical/ledger tables or mutate/create account balances.
      if (!isImportEligible) {
        let blockedStatementId: string | null = null;
        let blockedHandledByRpc = false;

        if (typeof supabaseAdmin.rpc === "function") {
          const { data: blockedData, error: blockedErr } = await supabaseAdmin.rpc(
            "fn_ingest_bank_statement_atomic",
            {
              p_user_id: userId!,
              p_account_id: accountId || null,
              p_bank_name: parseResult.bank_name,
              p_statement_source: "MANUAL_UPLOAD",
              p_file_name: sanitizedFilename,
              p_file_hash: fileHash,
              p_period_start: metadata.statement_period_start,
              p_period_end: metadata.statement_period_end,
              p_opening_balance: Number(metadata.opening_balance),
              p_closing_balance: Number(metadata.closing_balance),
              p_total_credits: Number(validation?.total_credits || 0),
              p_total_debits: Number(validation?.total_debits || 0),
              p_reconciliation_status: reconciliationTier === "REVIEW_REQUIRED" ? "REVIEW_REQUIRED" : "DISCREPANCY",
              p_reconciliation_error:
                Array.isArray(validation?.errors) && validation.errors.length > 0
                  ? validation.errors.join("; ")
                  : "Statement validation failed; manual review required before import.",
              p_parser_version: parseResult.parser_version,
              p_raw_metadata: {
                parser_raw_metadata: parseResult.raw_metadata || {},
                validation_errors: Array.isArray(validation?.errors) ? validation.errors : [],
                validation_warnings: Array.isArray(validation?.warnings) ? validation.warnings : [],
                reconciliation_tier: reconciliationTier,
              },
              p_transactions: [],
            }
          );

          if (!blockedErr && blockedData) {
            if (blockedData.duplicate) {
              return NextResponse.json(
                {
                  success: false,
                  error: `Statement file '${sanitizedFilename}' has already been imported.`,
                  duplicate: true,
                  statementId: blockedData.statement_id,
                },
                { status: 409 }
              );
            }
            blockedHandledByRpc = true;
            blockedStatementId = blockedData.statement_id || null;
          } else if (blockedErr) {
            if (isMissingRpcError(blockedErr) && !isProdRuntime) {
              logger.warn("Atomic ingestion RPC unavailable in non-production runtime for blocked statement; using dev/test fallback", "StatementUpload", { userId });
            } else {
              logger.error("Atomic blocked statement recording failed", "StatementUpload", blockedErr, { userId });
              const status = isMissingRpcError(blockedErr)
                ? 503
                : blockedErr.code === "42501"
                  ? 403
                  : blockedErr.code === "22023"
                    ? 422
                    : 500;
              return apiError(
                isMissingRpcError(blockedErr)
                  ? "Atomic statement ingestion service is unavailable. Refusing partial writes."
                  : status === 500
                    ? safeServerErrorMessage(blockedErr, "Failed to record blocked statement.")
                    : blockedErr.message || "Failed to record blocked statement.",
                isMissingRpcError(blockedErr) ? "SERVICE_UNAVAILABLE" : "DATABASE_ERROR",
                status,
                undefined,
                req
              );
            }
          }
        }

        if (!blockedHandledByRpc) {
          if (isProdRuntime) {
            return apiError(
              "Atomic statement ingestion service is unavailable in production.",
              "SERVICE_UNAVAILABLE",
              503,
              undefined,
              req
            );
          }
          if (accountId) {
            const { data: insertedBlocked } = await supabaseAdmin
              .from("bank_statements")
              .insert({
                user_id: userId!,
                account_id: accountId,
                bank_name: parseResult.bank_name,
                statement_source: "MANUAL_UPLOAD",
                file_name: sanitizedFilename,
                file_hash: fileHash,
                period_start: metadata.statement_period_start,
                period_end: metadata.statement_period_end,
                opening_balance: Number(metadata.opening_balance),
                closing_balance: Number(metadata.closing_balance),
                total_credits: Number(validation?.total_credits || 0),
                total_debits: Number(validation?.total_debits || 0),
                transaction_count: transactions.length,
                reconciliation_status: reconciliationTier === "REVIEW_REQUIRED" ? "REVIEW_REQUIRED" : "DISCREPANCY",
                reconciliation_error:
                  Array.isArray(validation?.errors) && validation.errors.length > 0
                    ? validation.errors.join("; ")
                    : "Statement validation failed; manual review required before import.",
                parser_version: parseResult.parser_version,
              })
              .select("id")
              .single();
            blockedStatementId = (insertedBlocked as { id?: string } | null)?.id || null;
          }
        }

        recordParserTelemetry({ outcome: "quarantined", fileType: fileTypeExt, durationMs: Date.now() - parseStartMs });
        emitDurableParserTelemetry("quarantined");
        return buildBlockedStatementResponse({
          reconciliationTier,
          validation,
          transactionsCount: transactions.length,
          parseResult,
          pyData,
          statementId: blockedStatementId,
        });
      }

      // 3. Resolve Target Account ID (verified owner account, or match existing, or prepare auto-create)
      let targetAccountId = accountId;
      let newAccountSpec: {
        name: string;
        type: string;
        classification: "asset" | "liability";
        last_four: string | null;
      } | null = null;

      if (!targetAccountId) {
        if (isGenericBankIdentifier(parseResult.bank_name)) {
          return apiError(
            "We could not identify the specific bank from this document. Please select the target bank account card before uploading so a generic 'Bank Account' card is not created.",
            "BANK_UNIDENTIFIED",
            422,
            {
              detected_bank: parseResult.bank_name || "BANK",
              file_name: sanitizedFilename,
            }
          );
        }

        const { data: accounts } = await supabaseAdmin
          .from("accounts")
          .select("id, name, type, last_four")
          .eq("user_id", userId!);

        const bankNorm = normalizeBankName(parseResult.bank_name || "BANK");
        const bankSpaceKey = bankNorm.key.replace(/_/g, " ");
        const extractedDigits = metadata.account_number_masked?.replace(/\D/g, "") || "";
        const lastFour = extractedDigits.length >= 3 ? extractedDigits.slice(-4) : null;

        const matchedByLastFour = lastFour
          ? (accounts || []).find(
              (a) =>
                a.last_four === lastFour &&
                (a.name.toLowerCase().includes(bankNorm.key) || a.name.toLowerCase().includes(bankSpaceKey))
            )
          : undefined;

        const matchedAccount =
          matchedByLastFour ||
          (accounts || []).find((a) => {
            if (lastFour && a.last_four && a.last_four !== lastFour) return false;
            const lowerName = a.name.toLowerCase();
            return (
              lowerName.includes(bankNorm.key) ||
              lowerName.includes(bankSpaceKey) ||
              lowerName.includes(parseResult.bank_name.toLowerCase())
            );
          });

        if (matchedAccount) {
          targetAccountId = matchedAccount.id;
        } else {
          const rawAccType = String(metadata.account_type || "").toUpperCase();
          const isCard = rawAccType === "CREDIT_CARD" || String(parseResult.bank_name || "").toLowerCase().includes("card");
          newAccountSpec = {
            name: bankNorm.displayName,
            type: isCard ? "Credit Card" : "Savings Account",
            classification: isCard ? "liability" : "asset",
            last_four: lastFour,
          };
        }
      }

      interface StatementTxInput {
        amount: unknown;
        transaction_date: string;
        value_date?: string;
        direction: string;
        original_narration: string;
        normalized_narration: string;
        transaction_reference?: string;
        counterparty_name?: string;
        counterparty_identifier?: string;
        counterparty_type?: string;
        matched_family_member_id?: string;
        matched_family_member_name?: string;
        merchant_name?: string;
        merchant_category?: string;
        channel?: string;
        category?: string;
        transaction_type?: string;
        classification_confidence?: number;
        classification_reason?: string;
        is_transfer?: boolean;
        requires_review?: boolean;
        tags?: string[];
        raw_metadata?: Record<string, unknown>;
      }

      transactions = await enrichAmbiguousTransactions(transactions as StatementTxInput[]);

      const buildLedgerAndCanonicalRows = (resolvedAccountId: string) => {
        const occurrenceCounter = new Map<string, number>();
        const canonicalRows: Array<Record<string, unknown>> = [];
        const ledgerRows: Array<{
          amount: number;
          category?: string | null;
          transaction_date: string;
          direction: string;
          original_narration?: string | null;
          normalized_narration?: string | null;
          counterparty_name?: string | null;
          counterparty_type?: string | null;
          matched_family_member_id?: string | null;
          matched_family_member_name?: string | null;
          merchant_name?: string | null;
          tags?: string[] | null;
          is_transfer?: boolean;
          dedup_hash: string;
        }> = [];

        for (const t of transactions as StatementTxInput[]) {
          const parsedAmount = validateMonetaryAmount(t.amount, {
            fieldName: "Statement transaction amount",
            allowNegative: false,
          });
          const baseKey = `${resolvedAccountId}:${t.transaction_date}:${parsedAmount}:${t.direction}:${t.transaction_reference || t.normalized_narration}`;
          const occIndex = occurrenceCounter.get(baseKey) || 0;
          occurrenceCounter.set(baseKey, occIndex + 1);
          const dedupRaw = occIndex === 0 ? baseKey : `${baseKey}#${occIndex}`;
          const dedupHash = crypto.createHash("sha256").update(dedupRaw).digest("hex");

          const normalizedCat =
            !t.is_transfer && String(t.direction || "").toUpperCase() === "DEBIT" && t.category
              ? normalizeCategoryName(t.category)
              : t.category || "Unknown";
          const resolvedMerchant = t.merchant_name || t.counterparty_name || undefined;

          canonicalRows.push({
            user_id: userId!,
            account_id: resolvedAccountId,
            transaction_date: t.transaction_date,
            value_date: t.value_date || t.transaction_date,
            amount: parsedAmount,
            currency: "INR",
            direction: t.direction,
            original_narration: t.original_narration,
            normalized_narration: t.normalized_narration,
            transaction_reference: t.transaction_reference,
            counterparty_name: t.counterparty_name,
            counterparty_identifier: t.counterparty_identifier,
            merchant_name: resolvedMerchant,
            merchant_category: normalizedCat,
            channel: t.channel || "OTHER",
            category: normalizedCat,
            transaction_type: t.transaction_type || "UNKNOWN",
            classification_confidence: t.classification_confidence || 0.5000,
            classification_reason: t.classification_reason,
            is_transfer: t.is_transfer || false,
            needs_review: Boolean(t.requires_review || (t.classification_confidence ?? 0.5) < 0.78),
            raw_data: t.raw_metadata || {},
            dedup_hash: dedupHash,
          });

          ledgerRows.push({
            amount: parsedAmount,
            category: normalizedCat,
            transaction_date: t.transaction_date,
            direction: t.direction,
            original_narration: t.original_narration,
            normalized_narration: t.normalized_narration,
            counterparty_name: t.counterparty_name,
            counterparty_type: t.counterparty_type,
            matched_family_member_id: t.matched_family_member_id,
            matched_family_member_name: t.matched_family_member_name,
            merchant_name: resolvedMerchant,
            tags: t.tags,
            is_transfer: t.is_transfer || false,
            dedup_hash: dedupHash,
          });
        }

        return { canonicalRows, ledgerRows };
      };

      const validClosingBalance =
        metadata.closing_balance !== undefined
          ? validateMonetaryAmount(metadata.closing_balance, {
              fieldName: "Account closing balance",
              allowNegative: true,
            })
          : null;

      // 4. Authoritative single-transaction atomic PostgreSQL ingestion RPC
      // Production MUST fail closed if atomic RPC is unavailable; legacy sequential
      // persistence is permitted only in local dev / unit test mocks when rpc is unmocked.
      let stmtRecord: Record<string, unknown> | null = null;
      let importedCount = 0;
      let duplicateCount = 0;
      let balanceConflict = false;
      let balanceConflictError: string | null = null;
      let handledAtomically = false;

      const rpcPayloadRows = (transactions as StatementTxInput[]).map((t) => {
        const parsedAmount = validateMonetaryAmount(t.amount, {
          fieldName: "Statement transaction amount",
          allowNegative: false,
        });
        const normalizedCat =
          !t.is_transfer && String(t.direction || "").toUpperCase() === "DEBIT" && t.category
            ? normalizeCategoryName(t.category)
            : t.category || "Unknown";
        const resolvedMerchant = t.merchant_name || t.counterparty_name || undefined;
        return {
          transaction_date: t.transaction_date,
          value_date: t.value_date || t.transaction_date,
          amount: parsedAmount,
          currency: "INR",
          direction: t.direction,
          original_narration: t.original_narration,
          normalized_narration: t.normalized_narration,
          transaction_reference: t.transaction_reference,
          counterparty_name: t.counterparty_name,
          counterparty_identifier: t.counterparty_identifier,
          counterparty_type: t.counterparty_type,
          matched_family_member_id: t.matched_family_member_id,
          matched_family_member_name: t.matched_family_member_name,
          merchant_name: resolvedMerchant,
          merchant_category: normalizedCat,
          channel: t.channel || "OTHER",
          category: normalizedCat,
          transaction_type: t.transaction_type || "UNKNOWN",
          classification_confidence: t.classification_confidence || 0.5000,
          classification_reason: t.classification_reason,
          is_transfer: t.is_transfer || false,
          needs_review: Boolean(t.requires_review || (t.classification_confidence ?? 0.5) < 0.78),
          tags: t.tags,
          raw_data: t.raw_metadata || {},
        };
      });

      if (typeof supabaseAdmin.rpc === "function") {
        // Deduplication hashes are computed authoritatively in SQL after resolving/creating account_id
        const { data: atomicData, error: atomicErr } = await supabaseAdmin.rpc("fn_ingest_bank_statement_atomic", {
          p_user_id: userId!,
          p_account_id: targetAccountId || null,
          p_bank_name: parseResult.bank_name,
          p_statement_source: "MANUAL_UPLOAD",
          p_file_name: sanitizedFilename,
          p_file_hash: fileHash,
          p_period_start: metadata.statement_period_start,
          p_period_end: metadata.statement_period_end,
          p_opening_balance: Number(metadata.opening_balance),
          p_closing_balance: validClosingBalance ?? Number(metadata.closing_balance),
          p_total_credits: Number(validation.total_credits),
          p_total_debits: Number(validation.total_debits),
          p_reconciliation_status: validation.is_valid ? "RECONCILED" : "DISCREPANCY",
          p_reconciliation_error: validation.errors?.length > 0 ? validation.errors.join("; ") : null,
          p_parser_version: parseResult.parser_version,
          p_raw_metadata: {
            parser_raw_metadata: parseResult.raw_metadata || {},
            validation_errors: Array.isArray(validation?.errors) ? validation.errors : [],
            validation_warnings: Array.isArray(validation?.warnings) ? validation.warnings : [],
            reconciliation_tier: reconciliationTier,
          },
          p_transactions: rpcPayloadRows,
          p_note_prefix: "Statement import",
          p_default_expense_category: "Other & Contingency",
          p_new_account_name: newAccountSpec?.name || null,
          p_new_account_type: newAccountSpec?.type || null,
          p_new_account_classification: newAccountSpec?.classification || null,
          p_new_account_last_four: newAccountSpec?.last_four || null,
        });

        if (!atomicErr && atomicData) {
          if (atomicData.duplicate === true) {
            return NextResponse.json(
              {
                success: false,
                error: `Statement file '${sanitizedFilename}' has already been imported.`,
                duplicate: true,
                statementId: atomicData.statement_id,
              },
              { status: 409 }
            );
          }

          if (atomicData.blocked === true || atomicData.success !== true) {
            const effectiveTier = String(
              atomicData.reconciliation_status ||
                (atomicData.balance_conflict === true || reconciliationTier === "REVIEW_REQUIRED"
                  ? "REVIEW_REQUIRED"
                  : "DISCREPANCY")
            ).toUpperCase();
            recordParserTelemetry({ outcome: "quarantined", fileType: fileTypeExt, durationMs: Date.now() - parseStartMs });
            emitDurableParserTelemetry("quarantined");
            return buildBlockedStatementResponse({
              reconciliationTier: effectiveTier,
              validation,
              transactionsCount: transactions.length,
              parseResult,
              pyData,
              statementId: atomicData.statement_id || null,
              balanceConflictError:
                typeof atomicData.balance_conflict_error === "string"
                  ? atomicData.balance_conflict_error
                  : null,
            });
          }

          handledAtomically = true;
          targetAccountId = atomicData.account_id || targetAccountId;
          stmtRecord = (atomicData.statement as Record<string, unknown>) || null;
          importedCount = Number(atomicData.imported_count || 0);
          duplicateCount = Number(atomicData.duplicate_count || 0);
          balanceConflict = atomicData.balance_conflict === true;
          balanceConflictError =
            typeof atomicData.balance_conflict_error === "string"
              ? atomicData.balance_conflict_error
              : null;
          if (importedCount > 0) {
            await deduplicateUnlinkedExpensesAfterStatementImport({
              supabaseAdmin,
              userId: userId!,
              accountId: targetAccountId || null,
              transactions: transactions as StatementTxInput[],
            });
          }
        } else if (atomicErr) {
          if (isMissingRpcError(atomicErr) && !isProdRuntime) {
            logger.warn("Atomic ingestion RPC unavailable in non-production runtime; using dev/test fallback", "StatementUpload", { userId });
          } else {
            logger.error("Atomic statement ingestion RPC failed", "StatementUpload", atomicErr, { userId });
            const status = isMissingRpcError(atomicErr)
              ? 503
              : atomicErr.code === "42501"
                ? 403
                : atomicErr.code === "22023"
                  ? 422
                  : 500;
            const code = isMissingRpcError(atomicErr) ? "SERVICE_UNAVAILABLE" : "DATABASE_ERROR";
            return apiError(
              isMissingRpcError(atomicErr)
                ? "Atomic statement ingestion service is unavailable. Refusing partial writes."
                : status === 500
                  ? safeServerErrorMessage(atomicErr, "Statement ingestion failed.")
                  : atomicErr.message || "Statement ingestion failed.",
              code,
              status,
              undefined,
              req
            );
          }
        }
      }

      // 5. Controlled dev/test fallback (strictly blocked in production)
      if (!handledAtomically) {
        if (isProdRuntime) {
          logger.error("Atomic statement ingestion RPC missing in production; failing closed", "StatementUpload", undefined, { userId });
          return apiError(
            "Atomic statement ingestion service is unavailable in production.",
            "SERVICE_UNAVAILABLE",
            503,
            undefined,
            req
          );
        }
        let createdAutoAccountId: string | null = null;
        if (!targetAccountId && newAccountSpec) {
          const { data: newAcc, error: createAccErr } = await supabaseAdmin
            .from("accounts")
            .insert({
              user_id: userId!,
              name: newAccountSpec.name,
              type: newAccountSpec.type,
              classification: newAccountSpec.classification,
              balance: validClosingBalance ?? 0,
              last_four: newAccountSpec.last_four,
            })
            .select("id")
            .single();
          if (createAccErr || !newAcc?.id) {
            logger.error("Failed to create bank account during statement upload", "StatementUpload", createAccErr);
            return apiError("Failed to create account card for parsed statement.", "INTERNAL_ERROR", 500, undefined, req);
          }
          targetAccountId = newAcc.id;
          createdAutoAccountId = newAcc.id;
        }

        const { data: insertedStmt, error: stmtError } = await supabaseAdmin
          .from("bank_statements")
          .insert({
            user_id: userId!,
            account_id: targetAccountId,
            bank_name: parseResult.bank_name,
            statement_source: "MANUAL_UPLOAD",
            file_name: sanitizedFilename,
            file_hash: fileHash,
            period_start: metadata.statement_period_start,
            period_end: metadata.statement_period_end,
            opening_balance: Number(metadata.opening_balance),
            closing_balance: Number(metadata.closing_balance),
            total_credits: Number(validation.total_credits),
            total_debits: Number(validation.total_debits),
            transaction_count: transactions.length,
            reconciliation_status: validation.is_valid ? "RECONCILED" : "DISCREPANCY",
            reconciliation_error: validation.errors?.length > 0 ? validation.errors.join("; ") : null,
            parser_version: parseResult.parser_version,
          })
          .select()
          .single();

        if (stmtError) {
          if (createdAutoAccountId) {
            await supabaseAdmin.from("accounts").delete().eq("id", createdAutoAccountId).eq("user_id", userId!);
          }
          if (stmtError.code === "23505") {
            return NextResponse.json(
              { success: false, error: `Statement file '${sanitizedFilename}' has already been imported.`, duplicate: true },
              { status: 409 }
            );
          }
          logger.error("Database statement record insert failed", "StatementUpload", stmtError);
          return apiError("Failed to record statement in database.", "INTERNAL_ERROR", 500, undefined, req);
        }

        stmtRecord = insertedStmt as Record<string, unknown>;
        const { canonicalRows, ledgerRows } = buildLedgerAndCanonicalRows(targetAccountId!);
        const rowsToInsert = canonicalRows.map((r) => ({
          ...r,
          statement_id: insertedStmt.id,
        }));

        if (rowsToInsert.length > 0) {
          const { data: inserted, error: txError } = await supabaseAdmin
            .from("canonical_transactions")
            .upsert(rowsToInsert, { onConflict: "user_id,dedup_hash", ignoreDuplicates: true })
            .select("id, dedup_hash");

          if (txError) {
            logger.error("Failed inserting canonical transactions for uploaded statement", "StatementUpload", txError, {
              userId,
              statementId: insertedStmt.id,
            });
            await supabaseAdmin.from("bank_statements").delete().eq("id", insertedStmt.id).eq("user_id", userId!);
            if (createdAutoAccountId) {
              await supabaseAdmin.from("accounts").delete().eq("id", createdAutoAccountId).eq("user_id", userId!);
            }
            return apiError("Failed to persist parsed statement transactions. Please retry upload.", "INTERNAL_ERROR", 500, undefined, req);
          }

          const insertedList = (inserted || []) as Array<{ id: string; dedup_hash: string }>;
          const newCanonicalMap = new Map(insertedList.map((r) => [r.dedup_hash, r.id]));
          importedCount = insertedList.length;
          duplicateCount = rowsToInsert.length - importedCount;

          const syncResult = await syncCanonicalRowsToLedger({
            supabaseAdmin,
            userId: userId!,
            accountId: targetAccountId,
            canonicalRows: ledgerRows,
            dedupToCanonicalIdMap: newCanonicalMap,
            notePrefix: "Statement import",
            defaultExpenseCategory: "Other & Contingency",
          });

          if (syncResult.errors.length > 0) {
            logger.error("Failed to sync uploaded statement into income/expenses", "StatementUpload", undefined, {
              userId,
              statementId: insertedStmt.id,
              errors: syncResult.errors,
            });
            await supabaseAdmin.from("canonical_transactions").delete().eq("statement_id", insertedStmt.id).eq("user_id", userId!);
            await supabaseAdmin.from("bank_statements").delete().eq("id", insertedStmt.id).eq("user_id", userId!);
            if (createdAutoAccountId) {
              await supabaseAdmin.from("accounts").delete().eq("id", createdAutoAccountId).eq("user_id", userId!);
            }
            return apiError("Statement ledger synchronization failed. Rolled back partial import.", "DATABASE_ERROR", 500, undefined, req);
          }

          if (importedCount > 0) {
            await deduplicateUnlinkedExpensesAfterStatementImport({
              supabaseAdmin,
              userId: userId!,
              accountId: targetAccountId || null,
              transactions: transactions as StatementTxInput[],
            });
          }
        }

        if (validation.is_valid && targetAccountId && validClosingBalance !== null) {
          const stmtPeriodEnd = metadata.statement_period_end;
          let isLatestStatement = true;

          if (stmtPeriodEnd) {
            const { data: newerStatements } = await supabaseAdmin
              .from("bank_statements")
              .select("id, period_end")
              .eq("user_id", userId!)
              .eq("account_id", targetAccountId)
              .eq("reconciliation_status", "RECONCILED")
              .gt("period_end", stmtPeriodEnd)
              .limit(1);

            if (newerStatements && newerStatements.length > 0) {
              isLatestStatement = false;
              logger.info("Preserving newer account balance; uploaded statement is older than existing verified statement", "StatementUpload", {
                accountId: targetAccountId,
                statementPeriodEnd: stmtPeriodEnd,
                newerStatementPeriodEnd: newerStatements[0].period_end,
              });
            }
          }

          if (isLatestStatement) {
            const { error: balErr } = await supabaseAdmin
              .from("accounts")
              .update({ balance: validClosingBalance })
              .eq("id", targetAccountId)
              .eq("user_id", userId!);
            if (balErr) {
              logger.error("Failed updating account closing balance after statement upload", "StatementUpload", balErr, {
                userId,
                accountId: targetAccountId,
              });
              return apiError("Failed to update account balance from statement.", "DATABASE_ERROR", 500, undefined, req);
            }
          }
        }
      }

      // 6. Automatically reconcile internal transfers across canonical transactions (cover statement period)
      let transfersReconciledCount = 0;
      try {
        let lookbackDays = 60;
        const earliestStr = metadata.statement_period_start || transactions[0]?.transaction_date;
        if (earliestStr) {
          const earliestMs = Date.parse(String(earliestStr));
          if (Number.isFinite(earliestMs)) {
            const diffDays = Math.ceil((Date.now() - earliestMs) / (1000 * 60 * 60 * 24)) + 7;
            if (diffDays > lookbackDays) {
              lookbackDays = Math.min(3650, diffDays);
            }
          }
        }
        const recResult = await reconcileInternalTransfers(userId!, lookbackDays);
        transfersReconciledCount = recResult.transfersReconciled;
      } catch (recErr) {
        logger.warn("Automated transfer reconciliation notice in StatementUpload", "StatementUpload", { error: String(recErr) });
      }

      // 7. Invalidate multi-tier caches to trigger immediate UI consistency
      await invalidateUserCaches(userId!, ["ACCOUNTS", "EXPENSES", "INCOME", "PORTFOLIO", "LEDGER", "TRANSFERS", "BUDGETS", "ANALYTICS"]);

      const parserOutcome = validation?.is_valid ? "reconciled" : "quarantined";
      recordParserTelemetry({
        outcome: parserOutcome,
        fileType: fileTypeExt,
        durationMs: Date.now() - parseStartMs,
      });
      emitDurableParserTelemetry(parserOutcome);

      return apiSuccess(
        {
          statement: stmtRecord,
          validation,
          importedCount,
          duplicateCount,
          balanceConflict,
          balanceConflictError,
          transfersReconciledCount,
          totalExtracted: transactions.length,
          bankName: parseResult.bank_name,
        },
        undefined,
        200,
        req
      );
    } catch (err: unknown) {
      logger.error("Statement upload error", "StatementUpload", err);
      return apiError("Unexpected error during statement ingestion.", "INTERNAL_ERROR", 500, undefined, req);
    }
  },
});
