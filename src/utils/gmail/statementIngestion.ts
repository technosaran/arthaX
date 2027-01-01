import crypto from "crypto";
import { supabaseAdmin } from "@/utils/supabase/admin";
import { logger } from "@/utils/logger";
import { buildStatementRawMetadata } from "@/lib/backend/statementRawMetadata";
import {
  syncCanonicalRowsToLedger,
  deduplicateUnlinkedExpensesAfterStatementImport,
} from "@/utils/canonicalLedgerSync";
import { normalizeCategoryName } from "@/utils/budgetUtils";
import { validateMonetaryAmount } from "@/utils/money";
import { isGenericBankIdentifier } from "@/utils/gmailHelpers";
import { resolveStatementAccountMatch } from "@/utils/gmail/accountMatcher";
import {
  resolveNextFailureMeta as computeFailureMeta,
  updateAccountBalanceIfLatest,
  upsertStatementAttachmentJob,
} from "@/utils/gmail/statementHelpers";
import { enrichAmbiguousTransactions } from "@/utils/statementEnricher";
import { filterRowsFromLaunchCutoff, isBeforeLaunchCutoff, isLaunchCutoffActive } from "@/utils/launchCutoff";
import { isStatementFatalFailure } from "@/utils/gmail/checkpoint";
import { settlePriorAttachmentJobs } from "@/utils/gmail/attachmentJobSettlement";
import type {
  CachedGmailAccount,
  GmailStatementPayload,
  PriorAttachmentJobState,
} from "@/utils/gmail/types";

export async function ingestBankStatementsFromGmail(params: {
  userId: string;
  statements: GmailStatementPayload[];
  priorJobStates: Map<string, PriorAttachmentJobState>;
  getOrLoadUserAccounts: () => Promise<CachedGmailAccount[]>;
  appendCachedAccount: (acc: CachedGmailAccount) => void;
}): Promise<{
  totalImported: number;
  totalDuplicates: number;
  accountsCreated: string[];
  persistenceFailedStatements: GmailStatementPayload[];
}> {
  const { userId, statements, priorJobStates, getOrLoadUserAccounts, appendCachedAccount } = params;
  const accountsCreated: string[] = [];
  const persistenceFailedStatements: GmailStatementPayload[] = [];
  let totalImported = 0;
  let totalDuplicates = 0;

  const resolveNextFailureMeta = (
    messageId: string,
    attachmentId: string,
    bankName: string,
    stmtParserVersion?: unknown,
    baseMeta?: Record<string, unknown>,
    fileNameHint?: string
  ) =>
    computeFailureMeta({
      priorJobStates,
      messageId,
      attachmentId,
      bankName,
      stmtParserVersion,
      baseMeta,
      fileNameHint,
    });

  for (const stmt of statements) {
    const messageId =
      stmt.email_metadata?.message_id ||
      stmt.message_id ||
      (stmt.file_hash
        ? `msg_${stmt.file_hash.substring(0, 16)}`
        : `msg_${Buffer.from(stmt.file_name || "statement").toString("hex").substring(0, 16)}`);
    const attachmentId =
      stmt.attachment_id ||
      stmt.file_hash ||
      crypto.createHash("sha256").update(`${messageId}:${stmt.file_name || "statement.pdf"}`).digest("hex");
    const fileName = stmt.file_name || "gmail_statement.pdf";
    const bankName = stmt.bank_name || stmt.detected_bank || "BANK";

    if (isStatementFatalFailure(stmt)) {
      const stmtErrList = Array.isArray(stmt.errors) ? stmt.errors.map(String) : [];
      const resolvedErrorCode =
        stmt.error_code || stmtErrList.find((e: string) => /^[A-Z0-9_]{3,50}$/.test(e)) || null;
      const failMeta = resolveNextFailureMeta(
        messageId,
        attachmentId,
        bankName,
        stmt.parser_version,
        stmt.email_metadata || {},
        fileName
      );
      await upsertStatementAttachmentJob({
        userId,
        messageId,
        attachmentId,
        filename: fileName,
        fileHash: stmt.file_hash || null,
        bankName,
        status: "FAILED",
        errorCode: resolvedErrorCode,
        errorMessage: stmtErrList.join("; ") || "Statement ingestion failed",
        retryCount: failMeta.retryCount,
        metadata: failMeta.metadata,
        logContext: "Failed to persist failed statement attachment job",
      });
      continue;
    }

    const meta = stmt.metadata || {};
    const validation = stmt.validation || {};
    const txs = stmt.transactions || [];
    const fileHash = stmt.file_hash;

    const reconciliationTier = String(
      validation?.reconciliation_tier ||
        stmt?.reconciliation_status ||
        (validation?.is_valid ? "RECONCILED" : "DISCREPANCY")
    ).toUpperCase();
    const explicitEligible = stmt?.import_eligible;
    const isImportEligible = Boolean(
      (explicitEligible !== undefined ? explicitEligible : true) &&
        validation?.is_valid === true &&
        reconciliationTier !== "REVIEW_REQUIRED" &&
        reconciliationTier !== "DISCREPANCY" &&
        reconciliationTier !== "FAILED" &&
        Number(validation?.ambiguous_rows_count ?? 0) === 0
    );

    if (!isImportEligible) {
      const blockCode = reconciliationTier === "REVIEW_REQUIRED" ? "REVIEW_REQUIRED" : "DISCREPANCY";
      const errList =
        Array.isArray(validation?.errors) && validation.errors.length > 0
          ? validation.errors.map(String)
          : Array.isArray(stmt.errors) && stmt.errors.length > 0
            ? stmt.errors.map(String)
            : [`Statement requires manual review (${blockCode})`];

      const blockMeta = resolveNextFailureMeta(
        messageId,
        attachmentId,
        bankName,
        stmt.parser_version,
        {
          ...(stmt.email_metadata || {}),
          reconciliation_status: blockCode,
          import_eligible: false,
        },
        fileName
      );
      await upsertStatementAttachmentJob({
        userId,
        messageId,
        attachmentId,
        filename: fileName,
        fileHash: fileHash || null,
        bankName,
        status: "FAILED",
        errorCode: blockCode,
        errorMessage: errList.join("; "),
        retryCount: blockMeta.retryCount,
        metadata: blockMeta.metadata,
        logContext: "Failed to record blocked statement attachment job",
      });
      persistenceFailedStatements.push({
        file_name: fileName,
        bank_name: bankName,
        error_code: blockCode,
        errors: errList,
        email_metadata: stmt.email_metadata || {},
      });
      continue;
    }

    if (isGenericBankIdentifier(bankName)) {
      const unidentifiedMsg = `Could not identify a specific bank for "${fileName}" (${bankName}); skipped automatic import to prevent creating a generic Bank Account card.`;
      const unidMeta = resolveNextFailureMeta(messageId, attachmentId, bankName, stmt.parser_version, {
        ...(stmt.email_metadata || {}),
        reconciliation_status: "REVIEW_REQUIRED",
        import_eligible: false,
      });
      await upsertStatementAttachmentJob({
        userId,
        messageId,
        attachmentId,
        filename: fileName,
        fileHash: fileHash || null,
        bankName,
        status: "FAILED",
        errorCode: "BANK_UNIDENTIFIED",
        errorMessage: unidentifiedMsg,
        retryCount: unidMeta.retryCount,
        metadata: unidMeta.metadata,
        logContext: "Failed to record unidentified-bank statement attachment job",
      });
      persistenceFailedStatements.push({
        file_name: fileName,
        bank_name: bankName,
        error_code: "BANK_UNIDENTIFIED",
        errors: [unidentifiedMsg],
        email_metadata: stmt.email_metadata || {},
      });
      continue;
    }

    const accounts = await getOrLoadUserAccounts();
    const resolvedAcc = resolveStatementAccountMatch({ accounts, bankName, meta });
    let targetAccountId = resolvedAcc.targetAccountId;
    const newAccountSpec = resolvedAcc.newAccountSpec;

    const allEnrichedTxs = await enrichAmbiguousTransactions(
      txs.map((t) => ({
        ...t,
        amount: t.amount ?? 0,
        transaction_date: String(t.transaction_date || ""),
        direction: t.direction || "DEBIT",
      }))
    );
    const { kept: enrichedTxs } = filterRowsFromLaunchCutoff(allEnrichedTxs, (t) => t.transaction_date);
    if (
      isLaunchCutoffActive() &&
      ((meta.statement_period_end && isBeforeLaunchCutoff(meta.statement_period_end)) ||
        (allEnrichedTxs.length > 0 && enrichedTxs.length === 0))
    ) {
      await upsertStatementAttachmentJob({
        userId,
        messageId,
        attachmentId,
        filename: fileName,
        fileHash,
        bankName,
        status: "RECONCILED",
        metadata: {
          ...(stmt.email_metadata || {}),
          skipped_reason: "PRE_LAUNCH_CUTOFF_2027_01_01",
        },
      });
      await settlePriorAttachmentJobs({
        userId,
        messageId,
        filename: fileName,
        fileHash,
        status: "RECONCILED",
      });
      totalDuplicates += allEnrichedTxs.length;
      continue;
    }

    const isProdRuntime = process.env.NODE_ENV === "production" || process.env.VERCEL_ENV === "production";
    const rpcTxPayload = enrichedTxs.map((t) => {
      const parsedAmount = validateMonetaryAmount(t.amount, {
        fieldName: "Gmail transaction amount",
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
        classification_confidence: t.classification_confidence || 0.85,
        classification_reason: t.classification_reason,
        is_transfer: t.is_transfer || false,
        needs_review: Boolean(t.requires_review || (t.classification_confidence ?? 0.85) < 0.78),
        tags: t.tags,
        raw_data: t.raw_metadata || {},
      };
    });

    let handledAtomically = false;
    if (typeof supabaseAdmin.rpc === "function") {
      const rpcRes = (await supabaseAdmin.rpc("fn_ingest_bank_statement_atomic", {
        p_user_id: userId,
        p_account_id: targetAccountId || null,
        p_bank_name: bankName,
        p_statement_source: "GMAIL_AUTO",
        p_file_name: fileName,
        p_file_hash: fileHash,
        p_period_start: meta.statement_period_start || null,
        p_period_end: meta.statement_period_end || null,
        p_opening_balance:
          meta.opening_balance !== null && meta.opening_balance !== undefined && Number.isFinite(Number(meta.opening_balance))
            ? Number(meta.opening_balance)
            : null,
        p_closing_balance:
          meta.closing_balance !== null && meta.closing_balance !== undefined && Number.isFinite(Number(meta.closing_balance))
            ? Number(meta.closing_balance)
            : null,
        p_total_credits: Number(validation.total_credits || 0),
        p_total_debits: Number(validation.total_debits || 0),
        p_reconciliation_status: validation.is_valid ? "RECONCILED" : "DISCREPANCY",
        p_reconciliation_error: validation.errors?.length ? validation.errors.join("; ") : null,
        p_parser_version: stmt.parser_version || "2.0.0",
        p_raw_metadata: buildStatementRawMetadata({
          parserRawMetadata:
            stmt.raw_metadata && typeof stmt.raw_metadata === "object"
              ? (stmt.raw_metadata as Record<string, unknown>)
              : {},
          validation: validation as unknown as Record<string, unknown>,
          reconciliationTier: validation.is_valid ? "RECONCILED" : "DISCREPANCY",
          emailMetadata:
            stmt.email_metadata && typeof stmt.email_metadata === "object"
              ? (stmt.email_metadata as Record<string, unknown>)
              : {},
        }),
        p_transactions: rpcTxPayload,
        p_note_prefix: "Bank statement import",
        p_default_expense_category: "Other & Contingency",
        p_new_account_name: newAccountSpec?.name || null,
        p_new_account_type: newAccountSpec?.type || null,
        p_new_account_classification: newAccountSpec?.classification || null,
        p_new_account_last_four: newAccountSpec?.lastFour || null,
      })) as {
        data?: {
          success?: boolean;
          blocked?: boolean;
          duplicate?: boolean;
          statement?: { id?: string } | null;
          statement_id?: string;
          imported?: number;
          imported_count?: number;
          duplicates?: number;
          duplicate_count?: number;
          account_id?: string;
          balance_conflict?: boolean;
          balance_conflict_error?: string;
        } | null;
        error?: { code?: string; message?: string } | null;
      } | undefined;

      if (rpcRes && typeof rpcRes === "object" && ("data" in rpcRes || "error" in rpcRes)) {
        const { data: atomicData, error: atomicErr } = rpcRes;
        if (!atomicErr && atomicData) {
          if (atomicData.duplicate) {
            await upsertStatementAttachmentJob({
              userId,
              messageId,
              attachmentId,
              filename: fileName,
              fileHash,
              bankName,
              status: "RECONCILED",
              statementId: atomicData.statement_id || null,
              metadata: stmt.email_metadata || {},
            });
            await settlePriorAttachmentJobs({
              userId,
              messageId,
              filename: fileName,
              fileHash,
              statementId: atomicData.statement_id || null,
              status: "RECONCILED",
            });
            continue;
          }
          if (atomicData.success === true && !atomicData.blocked) {
            handledAtomically = true;
            if (!targetAccountId && newAccountSpec?.name) {
              accountsCreated.push(newAccountSpec.name);
              if (typeof atomicData.account_id === "string") {
                appendCachedAccount({
                  id: atomicData.account_id,
                  name: newAccountSpec.name,
                  type: newAccountSpec.type,
                  last_four: newAccountSpec.lastFour,
                  classification: newAccountSpec.classification,
                });
              }
            }
            const stmtId = (atomicData.statement as { id?: string } | null)?.id || atomicData.statement_id;
            const importedCnt = Number(atomicData.imported_count || 0);
            const dupCnt = Number(atomicData.duplicate_count || 0);
            totalImported += importedCnt;
            totalDuplicates += dupCnt;
            if (importedCnt > 0) {
              await deduplicateUnlinkedExpensesAfterStatementImport({
                supabaseAdmin,
                userId,
                accountId: (atomicData.account_id as string | null) || targetAccountId || null,
                transactions: enrichedTxs,
              });
            }
            const balanceConflictMessage =
              typeof atomicData.balance_conflict_error === "string"
                ? atomicData.balance_conflict_error
                : "A reconciled statement for this period has a different closing balance. Review the statement versions.";

            if (atomicData.balance_conflict === true) {
              persistenceFailedStatements.push({
                file_name: fileName,
                bank_name: bankName,
                error_code: "STATEMENT_BALANCE_CONFLICT",
                errors: [balanceConflictMessage],
                email_metadata: stmt.email_metadata || {},
              });
            }

            await upsertStatementAttachmentJob({
              userId,
              messageId,
              attachmentId,
              filename: fileName,
              fileHash,
              bankName,
              status: atomicData.balance_conflict === true ? "FAILED" : "RECONCILED",
              errorCode: atomicData.balance_conflict === true ? "STATEMENT_BALANCE_CONFLICT" : null,
              errorMessage: atomicData.balance_conflict === true ? balanceConflictMessage : null,
              statementId: stmtId,
              metadata: stmt.email_metadata || {},
              logContext: "Failed to update statement attachment job status",
            });
            if (atomicData.balance_conflict !== true) {
              await settlePriorAttachmentJobs({
                userId,
                messageId,
                filename: fileName,
                fileHash,
                statementId: stmtId || null,
                status: "RECONCILED",
              });
            }
            continue;
          }

          const blockedError =
            atomicData.balance_conflict === true && typeof atomicData.balance_conflict_error === "string"
              ? atomicData.balance_conflict_error
              : "Statement was blocked from automatic import by atomic verification.";
          const blockedCode =
            atomicData.balance_conflict === true ? "STATEMENT_BALANCE_CONFLICT" : "STATEMENT_BLOCKED";
          await upsertStatementAttachmentJob({
            userId,
            messageId,
            attachmentId,
            filename: fileName,
            fileHash,
            bankName,
            status: "FAILED",
            errorCode: blockedCode,
            errorMessage: blockedError,
            metadata: stmt.email_metadata || {},
            logContext: "Failed to record blocked statement attachment job",
          });
          persistenceFailedStatements.push({
            file_name: fileName,
            bank_name: bankName,
            error_code: blockedCode,
            errors: [blockedError],
            email_metadata: stmt.email_metadata || {},
          });
          continue;
        }

        if (atomicErr) {
          const msg = String(atomicErr.message || "").toLowerCase();
          const isMissing =
            atomicErr.code === "PGRST202" ||
            atomicErr.code === "42883" ||
            msg.includes("does not exist") ||
            msg.includes("could not find the function");
          if (!isMissing || isProdRuntime) {
            logger.error("Atomic Gmail statement ingestion failed", "GmailService", atomicErr, { userId, fileHash });
            persistenceFailedStatements.push({
              file_name: fileName,
              bank_name: bankName,
              error_code: "STATEMENT_SAVE_FAILED",
              errors: [atomicErr.message || "Atomic Gmail statement ingestion failed"],
              email_metadata: stmt.email_metadata || {},
            });
            continue;
          }
        }
      }
    }

    if (handledAtomically) {
      continue;
    }

    if (!targetAccountId && newAccountSpec) {
      const { name: accountName, type: accountType, classification, initialBalance: initialBal, lastFour: finalLastFour } = newAccountSpec;
      const { data: newAcc, error: createAccErr } = await supabaseAdmin
        .from("accounts")
        .insert({
          user_id: userId,
          name: accountName,
          type: accountType,
          classification,
          balance: initialBal,
          last_four: finalLastFour,
        })
        .select("id, name")
        .single();

      if (createAccErr) {
        logger.error("Failed to auto-create bank account during statement ingestion", "GmailService", createAccErr, {
          userId,
          bankName,
        });
        persistenceFailedStatements.push({
          file_name: fileName,
          bank_name: bankName,
          error_code: "ACCOUNT_CREATE_FAILED",
          errors: [createAccErr.message || "Failed to auto-create bank account"],
          email_metadata: stmt.email_metadata || {},
        });
        continue;
      }
      targetAccountId = newAcc?.id;
      if (newAcc?.name) {
        accountsCreated.push(newAcc.name);
        if (targetAccountId) {
          appendCachedAccount({
            id: targetAccountId,
            name: newAcc.name,
            type: accountType,
            last_four: finalLastFour,
            classification,
          });
        }
      }
      logger.info(`Auto-created account card "${accountName}" from ${bankName} statement`, "GmailService", {
        userId,
        accountId: targetAccountId,
        type: accountType,
        classification,
        balance: initialBal,
        lastFour: finalLastFour,
      });
    }

    const { data: stmtRecord, error: stmtErr } = await supabaseAdmin
      .from("bank_statements")
      .upsert(
        {
          user_id: userId,
          account_id: targetAccountId,
          bank_name: bankName,
          statement_source: "GMAIL_AUTO",
          file_name: fileName,
          file_hash: fileHash,
          period_start: meta.statement_period_start || new Date().toISOString().split("T")[0],
          period_end: meta.statement_period_end || new Date().toISOString().split("T")[0],
          opening_balance: Number(meta.opening_balance || 0),
          closing_balance: Number(meta.closing_balance || 0),
          total_credits: Number(validation.total_credits || 0),
          total_debits: Number(validation.total_debits || 0),
          transaction_count: txs.length,
          reconciliation_status: validation.is_valid ? "RECONCILED" : "DISCREPANCY",
          reconciliation_error: validation.errors?.length ? validation.errors.join("; ") : null,
          parser_version: stmt.parser_version || "2.0.0",
          raw_metadata: stmt.email_metadata || {},
        },
        { onConflict: "user_id,file_hash" }
      )
      .select("id")
      .single();

    if (stmtErr) {
      logger.error("Failed to record bank statement in database", "GmailService", stmtErr, { userId, fileHash });
      persistenceFailedStatements.push({
        file_name: fileName,
        bank_name: bankName,
        error_code: "STATEMENT_SAVE_FAILED",
        errors: [stmtErr.message || "Failed to record bank statement in database"],
        email_metadata: stmt.email_metadata || {},
      });
      continue;
    }

    const stmtId = stmtRecord?.id;
    const jobStatus = validation.is_valid ? "RECONCILED" : "IMPORTED";
    await upsertStatementAttachmentJob({
      userId,
      messageId,
      attachmentId,
      filename: fileName,
      fileHash,
      bankName,
      status: jobStatus,
      statementId: stmtId,
      metadata: stmt.email_metadata || {},
      logContext: "Failed to update statement attachment job status",
    });
    await settlePriorAttachmentJobs({
      userId,
      messageId,
      filename: fileName,
      fileHash,
      statementId: stmtId || null,
      status: jobStatus,
    });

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

    for (const t of enrichedTxs) {
      const parsedAmount = validateMonetaryAmount(t.amount, {
        fieldName: "Gmail transaction amount",
        allowNegative: false,
      });
      const baseKey = `${targetAccountId}:${t.transaction_date}:${parsedAmount}:${t.direction}:${t.transaction_reference || t.normalized_narration}`;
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
        user_id: userId,
        account_id: targetAccountId,
        statement_id: stmtId,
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
        classification_confidence: t.classification_confidence || 0.85,
        classification_reason: t.classification_reason,
        is_transfer: t.is_transfer || false,
        raw_data: t.raw_metadata || {},
        dedup_hash: dedupHash,
      });

      ledgerRows.push({
        amount: parsedAmount,
        category: normalizedCat,
        transaction_date: String(t.transaction_date || ""),
        direction: t.direction || "DEBIT",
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

    if (canonicalRows.length > 0) {
      const { data: inserted, error: txErr } = await supabaseAdmin
        .from("canonical_transactions")
        .upsert(canonicalRows, { onConflict: "user_id,dedup_hash", ignoreDuplicates: true })
        .select("id, dedup_hash");

      if (txErr) {
        logger.error("Failed to upsert canonical transactions", "GmailService", txErr, { userId, statementId: stmtId });
        await upsertStatementAttachmentJob({
          userId,
          messageId,
          attachmentId,
          filename: fileName,
          fileHash,
          bankName,
          status: "FAILED",
          errorCode: "CANONICAL_TX_SAVE_FAILED",
          errorMessage: txErr.message || "Failed to persist statement transactions",
          statementId: stmtId,
          metadata: stmt.email_metadata || {},
        });
        persistenceFailedStatements.push({
          file_name: fileName,
          bank_name: bankName,
          error_code: "CANONICAL_TX_SAVE_FAILED",
          errors: [txErr.message || "Failed to persist statement transactions"],
          email_metadata: stmt.email_metadata || {},
        });
        continue;
      }

      const insertedList = (inserted || []) as Array<{ id: string; dedup_hash: string }>;
      const newCanonicalMap = new Map(insertedList.map((r) => [r.dedup_hash, r.id]));
      const insertedCount = insertedList.length;
      totalImported += insertedCount;
      totalDuplicates += canonicalRows.length - insertedCount;

      const syncResult = await syncCanonicalRowsToLedger({
        supabaseAdmin,
        userId,
        accountId: targetAccountId || null,
        canonicalRows: ledgerRows,
        dedupToCanonicalIdMap: newCanonicalMap,
        notePrefix: "Bank statement import",
        defaultExpenseCategory: "Other & Contingency",
      });

      if (syncResult.errors.length > 0) {
        logger.error("Failed to sync canonical transactions into income/expenses", "GmailService", undefined, {
          userId,
          statementId: stmtId,
          errors: syncResult.errors,
        });
        if (insertedCount > 0) {
          await upsertStatementAttachmentJob({
            userId,
            messageId,
            attachmentId,
            filename: fileName,
            fileHash,
            bankName,
            status: "FAILED",
            errorCode: "LEDGER_SYNC_FAILED",
            errorMessage: syncResult.errors.join("; "),
            statementId: stmtId,
            metadata: stmt.email_metadata || {},
          });
          persistenceFailedStatements.push({
            file_name: fileName,
            bank_name: bankName,
            error_code: "LEDGER_SYNC_FAILED",
            errors: syncResult.errors,
            email_metadata: stmt.email_metadata || {},
          });
        }
      } else if (insertedCount > 0) {
        await deduplicateUnlinkedExpensesAfterStatementImport({
          supabaseAdmin,
          userId,
          accountId: targetAccountId || null,
          transactions: enrichedTxs,
        });
      }
    }

    if (targetAccountId) {
      await updateAccountBalanceIfLatest({
        userId,
        targetAccountId,
        closingBalance: meta.closing_balance,
        statementPeriodEnd: meta.statement_period_end,
        isValid: validation.is_valid,
      });
    }
  }

  return {
    totalImported,
    totalDuplicates,
    accountsCreated,
    persistenceFailedStatements,
  };
}
