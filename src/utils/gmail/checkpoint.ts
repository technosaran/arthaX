import { supabaseAdmin } from "@/utils/supabase/admin";
import { logger } from "@/utils/logger";
import { invalidateCachedData, getUserCacheKey, CACHE_KEYS } from "@/utils/redis";
import { getBankPasswordFormatDescription } from "@/utils/bankPasswords";
import {
  MAX_ATTACHMENT_PARSE_RETRIES,
  getExpectedStatementParserVersion,
  computeAttachmentRetryBackoffMs,
} from "@/utils/gmailHelpers";
import { reclassifyUserTransactions } from "@/lib/backend/reclassifyTransactions";
import {
  clampDateStringToLaunchCutoff,
  clampDateToLaunchCutoff,
} from "@/utils/launchCutoff";
import type {
  GmailCasItem,
  GmailStatementPayload,
  GmailSyncOptions,
  GmailSyncResult,
  PriorAttachmentJobState,
} from "@/utils/gmail/types";
import type { GmailIntegrationRow } from "@/utils/gmail/tokenManager";

export async function loadProcessedGmailSkips(
  userId: string,
  options?: {
    hasUserProvidedPasswords?: boolean;
    retrySavedPasswords?: boolean;
    retryFailedAttachments?: boolean;
  }
): Promise<{
  skipMessageIds: string[];
  skipAttachmentKeys: string[];
  priorJobStates: Map<string, PriorAttachmentJobState>;
}> {
  const skipAttachmentKeys: string[] = [];
  const skipAttachmentKeySet = new Set<string>();
  const priorJobStates = new Map<string, PriorAttachmentJobState>();
  const msgStatus = new Map<string, { allSettled: boolean }>();
  const hasUserProvidedPasswords = Boolean(options?.hasUserProvidedPasswords);
  const retrySavedPasswords = Boolean(options?.retrySavedPasswords);
  const retryFailedAttachments = Boolean(options?.retryFailedAttachments);
  let latestHintUpdatedMs = NaN;
  try {
    const hintsTable = supabaseAdmin.from("statement_password_hints");
    if (hintsTable && typeof hintsTable.select === "function") {
      const hintRes = await hintsTable.select("updated_at").eq("user_id", userId);
      const hintRows = Array.isArray(hintRes?.data)
        ? (hintRes.data as Array<{ updated_at?: string | null }>)
        : [];
      for (const hr of hintRows) {
        const ts = hr?.updated_at ? Date.parse(String(hr.updated_at)) : NaN;
        if (Number.isFinite(ts) && (!Number.isFinite(latestHintUpdatedMs) || ts > latestHintUpdatedMs)) {
          latestHintUpdatedMs = ts;
        }
      }
    }
  } catch {
    // Non-blocking hint freshness lookup
  }
  try {
    const table = supabaseAdmin.from("statement_attachment_jobs");
    if (!table || typeof table.select !== "function") {
      return { skipMessageIds: [], skipAttachmentKeys: [], priorJobStates };
    }
    interface PriorAttachmentQueryRow {
      message_id?: string | null;
      attachment_id?: string | null;
      filename?: string | null;
      status?: string | null;
      error_code?: string | null;
      bank_name?: string | null;
      retry_count?: number | null;
      updated_at?: string | null;
      metadata?: Record<string, unknown> | null;
    }

    const baseQuery = table
      .select("message_id, attachment_id, filename, status, error_code, bank_name, retry_count, updated_at, metadata")
      .eq("user_id", userId);
    type ChainableQuery = typeof baseQuery & {
      order?: (col: string, opts?: { ascending?: boolean }) => ChainableQuery;
      limit?: (n: number) => ChainableQuery;
    };
    let query: ChainableQuery = baseQuery as ChainableQuery;
    if (typeof query?.order === "function") {
      query = query.order("updated_at", { ascending: false });
    }
    if (typeof query?.limit === "function") {
      query = query.limit(1000);
    }
    const res = await query;
    const rawRows: PriorAttachmentQueryRow[] = Array.isArray(res?.data) ? (res.data as PriorAttachmentQueryRow[]) : [];
    const sortedRows = rawRows
      .map((r, idx) => ({
        row: r,
        idx,
        ts: r?.updated_at ? Date.parse(String(r.updated_at)) : NaN,
      }))
      .sort((a, b) => {
        const aOk = Number.isFinite(a.ts);
        const bOk = Number.isFinite(b.ts);
        if (aOk && bOk && a.ts !== b.ts) return b.ts - a.ts;
        return a.idx - b.idx;
      });

    // Deduplicate historical rows per (message_id, filename) so a newer RECONCILED run
    // overrides prior FAILED rows whose rotating Gmail attachment_id caused duplicates.
    const seenAttachments = new Set<string>();
    const nowMs = Date.now();
    for (const { row } of sortedRows) {
      const msgId = String(row?.message_id || "").trim();
      const attId = String(row?.attachment_id || "").trim();
      const fnLower = String(row?.filename || "").trim().toLowerCase();
      const dedupKey = msgId
        ? fnLower
          ? `${msgId}::fn:${fnLower}`
          : attId
            ? `${msgId}::att:${attId}`
            : ""
        : "";
      if (dedupKey) {
        if (seenAttachments.has(dedupKey)) {
          continue;
        }
        seenAttachments.add(dedupKey);
      }

      const status = String(row?.status || "").toUpperCase();
      const errCode = String(row?.error_code || "").toUpperCase();
      const meta =
        row?.metadata && typeof row.metadata === "object"
          ? (row.metadata as Record<string, unknown>)
          : {};
      const isDismissed = Boolean(meta.dismissed === true);
      const retryCount = Number.isFinite(Number(row?.retry_count)) ? Math.max(0, Number(row?.retry_count)) : 0;
      const recordedParserVer =
        typeof meta.parser_version === "string" && meta.parser_version.trim()
          ? meta.parser_version.trim()
          : null;
      const expectedParserVer = getExpectedStatementParserVersion(row?.bank_name);

      if (msgId && (attId || fnLower)) {
        const stateObj = {
          retryCount,
          parserVersion: recordedParserVer,
        };
        if (attId) {
          priorJobStates.set(`${msgId}:${attId}`, stateObj);
        }
        if (fnLower) {
          priorJobStates.set(`${msgId}::fn:${fnLower}`, stateObj);
        }
      }

      const isTerminalSettled =
        status === "RECONCILED" ||
        status === "COMPLETED" ||
        status === "IMPORTED" ||
        status === "PARSED" ||
        isDismissed ||
        errCode === "NON_FINANCIAL_DOCUMENT" ||
        errCode === "NON_BANK_INVESTMENT_DOCUMENT" ||
        errCode === "PAN_MISMATCH" ||
        errCode === "SKIPPED_PAN_MISMATCH" ||
        errCode === "EMPTY_DOCUMENT_TEXT" ||
        errCode === "DISMISSED";

      let isRetryDeferredOrCapped = false;
      if (!isTerminalSettled && (status === "FAILED" || status === "RETRY_PENDING") && retryCount >= 1) {
        const isPasswordFailure = errCode === "PASSWORD_REQUIRED" || errCode === "PASSWORD_INCORRECT";
        const parserUpgraded = recordedParserVer !== expectedParserVer;
        const updatedAtMs = row?.updated_at ? Date.parse(String(row.updated_at)) : NaN;
        const hintUpdatedAfterFailure =
          isPasswordFailure &&
          Number.isFinite(latestHintUpdatedMs) &&
          (!Number.isFinite(updatedAtMs) || latestHintUpdatedMs > updatedAtMs);
        if (retryFailedAttachments) {
          isRetryDeferredOrCapped = false;
        } else if (((hasUserProvidedPasswords || retrySavedPasswords) && isPasswordFailure) || hintUpdatedAfterFailure) {
          isRetryDeferredOrCapped = false;
        } else if (parserUpgraded) {
          isRetryDeferredOrCapped = false;
        } else if (retryCount >= MAX_ATTACHMENT_PARSE_RETRIES) {
          isRetryDeferredOrCapped = true;
        } else {
          if (Number.isFinite(updatedAtMs)) {
            const backoffMs = computeAttachmentRetryBackoffMs(retryCount);
            if (nowMs - updatedAtMs < backoffMs) {
              isRetryDeferredOrCapped = true;
            }
          }
        }
      }

      const isSettled = isTerminalSettled || isRetryDeferredOrCapped;

      if (msgId && isSettled) {
        if (attId) {
          const attKey = `${msgId}:${attId}`;
          if (!skipAttachmentKeySet.has(attKey)) {
            skipAttachmentKeySet.add(attKey);
            skipAttachmentKeys.push(attKey);
          }
        }
        if (fnLower) {
          const fnKey = `${msgId}::filename:${fnLower}`;
          if (!skipAttachmentKeySet.has(fnKey)) {
            skipAttachmentKeySet.add(fnKey);
            skipAttachmentKeys.push(fnKey);
          }
        }
      }
      if (msgId && !msgId.startsWith("msg_")) {
        const prev = msgStatus.get(msgId);
        msgStatus.set(msgId, {
          allSettled: prev ? prev.allSettled && isSettled : isSettled,
        });
      }
    }
  } catch {
    // Non-blocking optimization; safe to fall back to full scan if table query unavailable
  }

  const skipMessageIds: string[] = [];
  for (const [msgId, info] of msgStatus.entries()) {
    if (info.allSettled) {
      skipMessageIds.push(msgId);
      if (skipMessageIds.length >= 500) break;
    }
  }

  return {
    skipMessageIds,
    skipAttachmentKeys: skipAttachmentKeys.slice(0, 1000),
    priorJobStates,
  };
}

export function computeGmailSyncDates(
  integration: GmailIntegrationRow,
  options?: GmailSyncOptions
): { afterDateStr: string | undefined; casAfterDateStr: string | undefined } {
  if (options?.lookbackDays === 0 && !options?.afterDate) {
    return { afterDateStr: undefined, casAfterDateStr: undefined };
  }

  let afterDateStr: string | undefined = options?.afterDate
    ? clampDateStringToLaunchCutoff(options.afterDate)
    : undefined;
  if (!afterDateStr) {
    let checkpointDate: Date;
    const lastSyncMs = integration.last_sync_at ? Date.parse(integration.last_sync_at) : NaN;
    if (options?.lookbackDays === undefined && Number.isFinite(lastSyncMs) && lastSyncMs > 86400000) {
      checkpointDate = new Date(lastSyncMs - 86400000);
    } else {
      const lookbackDays = options?.lookbackDays ?? 30;
      checkpointDate = new Date(Date.now() - lookbackDays * 86400000);
    }
    checkpointDate = clampDateToLaunchCutoff(checkpointDate);
    afterDateStr = new Intl.DateTimeFormat("en-CA", {
      timeZone: "Asia/Kolkata",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    })
      .format(checkpointDate)
      .replace(/-/g, "/");
  }

  const lastCasSyncMs = integration.last_cas_sync_at ? Date.parse(integration.last_cas_sync_at) : NaN;
  const casCheckpointDate = clampDateToLaunchCutoff(
    Number.isFinite(lastCasSyncMs) && lastCasSyncMs > 86400000
      ? new Date(lastCasSyncMs - 86400000)
      : new Date(Date.now() - 365 * 86400000)
  );
  const casAfterDateStr = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Kolkata",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  })
    .format(casCheckpointDate)
    .replace(/-/g, "/");

  return { afterDateStr, casAfterDateStr };
}

export function isStatementFatalFailure(s: GmailStatementPayload): boolean {
  if (s?.success) return false;
  const stmtErrors = Array.isArray(s?.errors) ? s.errors.map(String) : [];
  const hasFatalError =
    s?.error_code === "PASSWORD_REQUIRED" ||
    s?.error_code === "PASSWORD_INCORRECT" ||
    s?.error_code === "CORRUPTED_PDF" ||
    s?.error_code === "UNSUPPORTED_FORMAT" ||
    s?.error_code === "NON_FINANCIAL_DOCUMENT" ||
    stmtErrors.some((e: string) =>
      /password|corrupt|unsupported|non-financial|informational|no valid transactions/i.test(e)
    );
  const hasExtracted = Array.isArray(s?.transactions) && s.transactions.length > 0;
  return hasFatalError || !hasExtracted;
}

function isNonFinancialFailure(f: GmailStatementPayload | GmailCasItem): boolean {
  const errsStr = (f.errors || []).map(String).join(" ").toLowerCase();
  return (
    f.error_code === "NON_FINANCIAL_DOCUMENT" ||
    f.error_code === "NON_BANK_INVESTMENT_DOCUMENT" ||
    errsStr.includes("non-financial") ||
    errsStr.includes("non-bank demat") ||
    errsStr.includes("informational")
  );
}

export async function finalizeGmailSyncState(params: {
  userId: string;
  integration: GmailIntegrationRow;
  jobId: string | null;
  statements: GmailStatementPayload[];
  persistenceFailedStatements: GmailStatementPayload[];
  casFailedStatements: Array<GmailStatementPayload | GmailCasItem>;
  pySkippedPanMismatch: GmailCasItem[];
  pyReviewRequiredCas: GmailCasItem[];
  alertTransactionsCount: number;
  alertTransactionsImported: number;
  totalAlertItems: number;
  casStatementsCount: number;
  investmentTransactionsImported: number;
  totalImported: number;
  totalDuplicates: number;
  transfersMatchedCount: number;
  accountsCreated: string[];
  pyRateLimited: boolean;
  pyBudgetExhausted: boolean;
  pyRetryAfterSeconds?: number;
  messagesScanned?: number;
}): Promise<GmailSyncResult> {
  const {
    userId,
    integration,
    jobId,
    statements,
    persistenceFailedStatements,
    casFailedStatements,
    pySkippedPanMismatch,
    pyReviewRequiredCas,
    alertTransactionsImported,
    totalAlertItems,
    casStatementsCount,
    investmentTransactionsImported,
    totalImported,
    totalDuplicates,
    transfersMatchedCount,
    accountsCreated,
    pyRateLimited,
    pyBudgetExhausted,
    pyRetryAfterSeconds,
    messagesScanned,
  } = params;

  const failedStatements: Array<GmailStatementPayload | GmailCasItem> = [
    ...statements.filter((s) => isStatementFatalFailure(s)),
    ...persistenceFailedStatements,
    ...casFailedStatements,
  ];
  const actionableFailedStatements = failedStatements.filter((f) => !isNonFinancialFailure(f));
  const financialStatements = statements.filter((s) => !isNonFinancialFailure(s));
  const totalActionableSources = financialStatements.length + casStatementsCount + casFailedStatements.length;
  const hasFailures = actionableFailedStatements.length > 0;
  const allSourcesFailed =
    hasFailures &&
    totalActionableSources > 0 &&
    actionableFailedStatements.length >= totalActionableSources &&
    totalImported === 0 &&
    investmentTransactionsImported === 0 &&
    accountsCreated.length === 0;
  const finalJobStatus: "COMPLETED" | "PARTIAL" | "FAILED" = hasFailures
    ? allSourcesFailed
      ? "FAILED"
      : "PARTIAL"
    : "COMPLETED";

  const isRateLimited = pyRateLimited;
  const effectiveHasFailures = hasFailures || isRateLimited;
  const effectiveFinalStatus: "COMPLETED" | "PARTIAL" | "FAILED" = isRateLimited
    ? totalImported > 0 || casStatementsCount > 0
      ? "PARTIAL"
      : "FAILED"
    : pyBudgetExhausted && !hasFailures
      ? "PARTIAL"
      : finalJobStatus;

  let failureSummary: string | null = null;
  if (isRateLimited) {
    failureSummary = `Gmail API rate limit reached; saved available items and paused remaining downloads for ${pyRetryAfterSeconds || 65}s.`;
  } else if (pyBudgetExhausted && !hasFailures) {
    failureSummary = "Synced a partial Gmail batch within the per-run time budget; run Sync again to process remaining messages.";
  }

  const passwordBanks: string[] = [];
  const passwordRequiredStatements: Array<{
    fileName: string;
    bankName: string;
    formatHint?: string;
    errorCode?: string;
  }> = [];
  const passwordHintsMap: Record<string, string> = {};

  if (hasFailures || failedStatements.length > 0) {
    const unparseableFiles: string[] = [];
    const otherErrors: string[] = [];

    for (const f of failedStatements) {
      const errsStr = (f.errors || []).join(" ").toLowerCase();
      const fName = f.file_name || "Statement";

      if (isNonFinancialFailure(f)) {
        logger.info(`Skipped non-financial attachment "${fName}" from statement error summary`, "GmailService", {
          userId,
          fileName: fName,
          errorCode: f.error_code,
        });
        continue;
      }

      if (errsStr.includes("password") || f.error_code === "PASSWORD_REQUIRED" || f.error_code === "PASSWORD_INCORRECT") {
        const rawDetected = f.detected_bank?.toUpperCase();
        const isGenericDetected = !rawDetected || rawDetected === "GENERIC" || rawDetected === "BANK" || rawDetected === "GENERIC_PDF";
        const rawBankName = f.bank_name?.toUpperCase();
        const isGenericBankName = !rawBankName || rawBankName === "GENERIC" || rawBankName === "BANK" || rawBankName === "GENERIC_PDF";

        let bank = "Bank";
        if (!isGenericDetected) {
          bank = f.detected_bank!;
        } else if (!isGenericBankName) {
          bank = f.bank_name!;
        }

        if (!passwordBanks.includes(bank)) passwordBanks.push(bank);

        let hint = getBankPasswordFormatDescription(bank);
        if (bank.toUpperCase().includes("SBI") || bank.toUpperCase().includes("STATE BANK")) {
          hint = "YONO uses DDMM@last 4 digits of mobile (e.g. 0101@9876); NetBanking uses DDMM + last 5 digits of mobile, or PAN";
        } else if (bank.toUpperCase().includes("INDIAN") || bank.toUpperCase() === "INDIAN_BANK") {
          hint = "Indian Bank uses your full Account Number (e.g. 10-16 digits), or DDMMYYYY + last 4 digits of mobile";
        }

        passwordHintsMap[bank] = hint ? hint.replace(/\.$/, "") : "";

        passwordRequiredStatements.push({
          fileName: fName,
          bankName: bank,
          formatHint: hint,
          errorCode: f.error_code || "PASSWORD_REQUIRED",
        });
      } else if (errsStr.includes("unsupported") || f.error_code === "UNSUPPORTED_FORMAT") {
        unparseableFiles.push(fName);
      } else {
        otherErrors.push(fName);
      }
    }

    const summaryParts: string[] = [];
    if (passwordBanks.length > 0) {
      const hints = passwordBanks
        .map((b) => {
          const desc = getBankPasswordFormatDescription(b);
          if (b.toUpperCase().includes("SBI") || b.toUpperCase().includes("STATE BANK")) {
            return "YONO uses DDMM@last 4 digits of mobile (e.g. 0101@9876); NetBanking uses DDMM + last 5 digits of mobile, or PAN";
          }
          if (b.toUpperCase().includes("INDIAN") || b.toUpperCase() === "INDIAN_BANK") {
            return "Indian Bank uses your full Account Number (e.g. 10-16 digits), or DDMMYYYY + last 4 digits of mobile";
          }
          return desc ? desc.replace(/\.$/, "") : null;
        })
        .filter(Boolean);
      const hintStr = hints.length > 0 ? ` Hint: ${hints.join("; ")}.` : "";
      const cta = "Enter the password to unlock and parse, or save your details in Settings > Identity Vault.";
      summaryParts.push(`Password required for ${passwordBanks.join(", ")} statement(s).${hintStr} ${cta}`);
    }
    if (unparseableFiles.length > 0) {
      const uniqueFiles = [...new Set(unparseableFiles)];
      const filePreview = uniqueFiles.slice(0, 2).join(", ");
      const suffix = uniqueFiles.length > 2 ? ` (+${uniqueFiles.length - 2} more)` : "";
      summaryParts.push(`${uniqueFiles.length} statement(s) could not be parsed (${filePreview}${suffix}).`);
    }
    if (otherErrors.length > 0) {
      summaryParts.push(`${otherErrors.length} file(s) encountered processing issues.`);
    }

    failureSummary = [failureSummary, summaryParts.length > 0 ? summaryParts.join(" ") : null].filter(Boolean).join(" ") || null;
  }

  let nextSyncTimestamp: string;
  if (!effectiveHasFailures && !pyBudgetExhausted) {
    nextSyncTimestamp = new Date().toISOString();
  } else if (!hasFailures && pyBudgetExhausted) {
    nextSyncTimestamp = integration.last_sync_at || new Date(0).toISOString();
  } else if (actionableFailedStatements.length === financialStatements.length) {
    nextSyncTimestamp = integration.last_sync_at || new Date(0).toISOString();
  } else {
    let earliestFailedDate: Date | null = null;
    for (const f of actionableFailedStatements) {
      const dateStr = f.email_metadata?.date;
      if (dateStr) {
        const parsedD = new Date(dateStr);
        if (!isNaN(parsedD.getTime())) {
          if (!earliestFailedDate || parsedD < earliestFailedDate) {
            earliestFailedDate = parsedD;
          }
        }
      }
    }

    if (earliestFailedDate) {
      earliestFailedDate.setDate(earliestFailedDate.getDate() - 1);
      nextSyncTimestamp = earliestFailedDate.toISOString();
    } else {
      nextSyncTimestamp = integration.last_sync_at || new Date(0).toISOString();
    }
  }

  await invalidateCachedData([
    getUserCacheKey(userId, CACHE_KEYS.ACCOUNTS),
    getUserCacheKey(userId, CACHE_KEYS.EXPENSES),
    getUserCacheKey(userId, CACHE_KEYS.INCOME),
    getUserCacheKey(userId, CACHE_KEYS.PORTFOLIO),
    getUserCacheKey(userId, CACHE_KEYS.STOCKS),
    getUserCacheKey(userId, CACHE_KEYS.MUTUAL_FUNDS),
    getUserCacheKey(userId, CACHE_KEYS.BONDS),
    getUserCacheKey(userId, CACHE_KEYS.LEDGER),
    getUserCacheKey(userId, CACHE_KEYS.TRANSFERS),
    getUserCacheKey(userId, CACHE_KEYS.BUDGETS),
    getUserCacheKey(
      userId,
      `analytics:${new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Kolkata", year: "numeric", month: "2-digit" }).format(new Date()).slice(0, 7)}`
    ),
  ]);

  let reclassifiedCount = 0;
  if (totalImported > 0 || alertTransactionsImported > 0) {
    try {
      const healRes = await reclassifyUserTransactions(supabaseAdmin, userId);
      reclassifiedCount = healRes.updated;
    } catch {
      reclassifiedCount = 0;
    }
  }

  const totalExtracted =
    statements.reduce((acc: number, s) => acc + (s.transactions?.length || 0), 0) + totalAlertItems;

  if (jobId) {
    await supabaseAdmin
      .from("automation_jobs")
      .update({
        status: effectiveFinalStatus,
        completed_at: new Date().toISOString(),
        error_message: failureSummary,
        stats: {
          statementsCount: statements.length,
          casStatementsCount,
          investmentTransactionsImported,
          alertTransactionsImported,
          reclassifiedCount,
          skippedPanMismatchCount: pySkippedPanMismatch.length,
          skipped_pan_mismatch: pySkippedPanMismatch,
          reviewRequiredCasCount: pyReviewRequiredCas.length,
          review_required_cas: pyReviewRequiredCas,
          failedCount: actionableFailedStatements.length,
          transactionsExtracted: totalExtracted,
          transactionsImported: totalImported,
          duplicatesSkipped: totalDuplicates,
          transfersMatched: transfersMatchedCount,
          accountsCreated,
        },
      })
      .eq("id", jobId)
      .eq("user_id", userId);
  }

  const nextCasSyncTimestamp =
    casFailedStatements.length === 0 && !isRateLimited
      ? new Date().toISOString()
      : integration.last_cas_sync_at || null;

  const { error: intUpdErr } = await supabaseAdmin
    .from("gmail_integrations")
    .update({
      last_sync_at: nextSyncTimestamp,
      ...(nextCasSyncTimestamp ? { last_cas_sync_at: nextCasSyncTimestamp } : {}),
      sync_status: allSourcesFailed ? "FAILED" : "ACTIVE",
      error_details: failureSummary,
    })
    .eq("id", integration.id)
    .eq("user_id", userId);
  if (intUpdErr) {
    logger.warn("Failed updating Gmail integration checkpoint", "GmailService", {
      userId,
      error: intUpdErr.message,
    });
  }

  return {
    success: !effectiveHasFailures,
    statementsCount: statements.length,
    casStatementsCount,
    investmentTransactionsImported,
    alertTransactionsImported,
    reclassifiedCount,
    skippedPanMismatchCount: pySkippedPanMismatch.length,
    messagesScanned: typeof messagesScanned === "number" ? messagesScanned : statements.length,
    skippedNonFinancial: failedStatements.filter(isNonFinancialFailure).length,
    transactionsImported: totalImported,
    transactionsExtracted: totalExtracted,
    duplicatesSkipped: totalDuplicates,
    transfersMatched: transfersMatchedCount,
    accountsCreated,
    failedCount: actionableFailedStatements.length,
    status: effectiveFinalStatus,
    ...(pyBudgetExhausted ? { timeBudgetExceeded: true } : {}),
    ...(isRateLimited ? { rateLimited: true, retryAfterSeconds: pyRetryAfterSeconds } : {}),
    error: failureSummary || undefined,
    passwordRequired: passwordBanks.length > 0,
    passwordBanks,
    passwordHints: passwordHintsMap,
    passwordRequiredStatements,
  };
}
