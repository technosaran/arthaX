import { supabaseAdmin } from "@/utils/supabase/admin";
import { logger } from "@/utils/logger";
import { reconcileInternalTransfers } from "@/utils/transfers";
import {
  fetchUserPasswordCandidates,
  fetchUserSavedPan,
} from "@/utils/gmailHelpers";
import { fetchUserClassificationContext } from "@/lib/backend/classificationContext";
import {
  type GmailSyncOptions,
  type GmailSyncResult,
  type CachedGmailAccount,
  type GmailStatementPayload,
  type GmailCasItem,
  type GmailTransactionPayload,
  inFlightUserSyncs,
  getGmailCooldownRemainingSeconds,
  setGmailQuotaCooldown,
  resetGmailSyncGuardsForTests,
} from "@/utils/gmail/types";
import {
  resolveGmailAccessToken,
  persistProvidedBankPasswords,
} from "@/utils/gmail/tokenManager";
import {
  loadProcessedGmailSkips,
  computeGmailSyncDates,
  finalizeGmailSyncState,
} from "@/utils/gmail/checkpoint";
import { fetchGmailStatementsFromPython } from "@/utils/gmail/pythonClient";
import { ingestCasStatementsFromGmail } from "@/utils/gmail/casIngestion";
import { ingestBankStatementsFromGmail } from "@/utils/gmail/statementIngestion";
import { ingestBankAlertTransactionsFromGmail } from "@/utils/gmail/alertIngestion";
import { backfillUnallocatedGmailAlerts } from "@/utils/gmail/unallocatedBackfill";

export {
  fetchUserPasswordCandidates,
  fetchUserSavedPan,
  MAX_ATTACHMENT_PARSE_RETRIES,
  ACTIVE_STATEMENT_PARSER_VERSIONS,
  getExpectedStatementParserVersion,
  computeAttachmentRetryBackoffMs,
  isGenericBankIdentifier,
  normalizeBankName,
} from "@/utils/gmailHelpers";

export type { GmailSyncOptions, GmailSyncResult };
export { resetGmailSyncGuardsForTests };

/**
 * Executes statement sync and financial ingestion pipeline for a given user.
 */
export async function syncUserGmailStatements(
  userId: string,
  options?: GmailSyncOptions
): Promise<GmailSyncResult> {
  const cooldownRemaining = getGmailCooldownRemainingSeconds(userId);
  if (cooldownRemaining > 0) {
    return {
      success: false,
      statementsCount: 0,
      transactionsImported: 0,
      duplicatesSkipped: 0,
      transfersMatched: 0,
      failedCount: 0,
      status: "FAILED",
      rateLimited: true,
      retryAfterSeconds: cooldownRemaining,
      error: `Gmail API rate limit cooldown active. Please wait ${cooldownRemaining}s before syncing again.`,
    };
  }

  const existingInFlight = inFlightUserSyncs.get(userId);
  if (existingInFlight) {
    return existingInFlight;
  }

  const runPromise = executeSyncUserGmailStatements(userId, options).finally(() => {
    if (inFlightUserSyncs.get(userId) === runPromise) {
      inFlightUserSyncs.delete(userId);
    }
  });
  inFlightUserSyncs.set(userId, runPromise);
  return runPromise;
}

async function executeSyncUserGmailStatements(
  userId: string,
  options?: GmailSyncOptions
): Promise<GmailSyncResult> {
  const { data: integration, error: intErr } = await supabaseAdmin
    .from("gmail_integrations")
    .select("*")
    .eq("user_id", userId)
    .maybeSingle();

  if (intErr || !integration) {
    return {
      success: false,
      statementsCount: 0,
      transactionsImported: 0,
      duplicatesSkipped: 0,
      transfersMatched: 0,
      failedCount: 0,
      status: "FAILED",
      error: "Gmail integration not configured",
    };
  }

  if (integration.sync_status === "DISCONNECTED" || integration.sync_status === "PENDING_AUTH") {
    return {
      success: false,
      statementsCount: 0,
      transactionsImported: 0,
      duplicatesSkipped: 0,
      transfersMatched: 0,
      failedCount: 0,
      status: "FAILED",
      error: "Gmail integration is not connected",
    };
  }

  const tokenRes = await resolveGmailAccessToken(userId, integration);
  if (!tokenRes.ok) {
    return tokenRes.failure;
  }

  const providedPasswords = await persistProvidedBankPasswords(userId, options);
  const hasUserProvidedPasswords = Boolean(
    (options?.passwords && options.passwords.length > 0) ||
      (options?.bankPasswords && Object.keys(options.bankPasswords).length > 0)
  );

  const [
    rawCandidates,
    { data: jobRecord },
    savedPan,
    classificationCtx,
    { skipMessageIds, skipAttachmentKeys, priorJobStates },
  ] = await Promise.all([
    fetchUserPasswordCandidates(userId),
    supabaseAdmin
      .from("automation_jobs")
      .insert({
        user_id: userId,
        job_type: "GMAIL_SYNC",
        status: "RUNNING",
        started_at: new Date().toISOString(),
      })
      .select("id")
      .single(),
    fetchUserSavedPan(userId),
    fetchUserClassificationContext(userId).catch(() => ({
      familyMembers: [],
      userRules: [],
      labeledExamples: [],
    })),
    loadProcessedGmailSkips(userId, {
      hasUserProvidedPasswords,
      retrySavedPasswords: Boolean(options?.retrySavedPasswords),
      retryFailedAttachments: Boolean(options?.retryFailedAttachments),
    }),
  ]);

  const mergedCandidates: string[] = [...providedPasswords];
  for (const c of rawCandidates) {
    if (!mergedCandidates.includes(c)) {
      mergedCandidates.push(c);
    }
  }
  const passwordCandidates = mergedCandidates.slice(0, 25);
  const batchLimit = Math.min(Math.max(options?.maxMessages ?? 20, 5), 50);
  const { afterDateStr, casAfterDateStr } = computeGmailSyncDates(integration, options);

  const markJobFailed = async (errMsg: string) => {
    if (!jobRecord) return;
    try {
      await supabaseAdmin
        .from("automation_jobs")
        .update({
          status: "FAILED",
          completed_at: new Date().toISOString(),
          error_message: errMsg,
        })
        .eq("id", jobRecord.id)
        .eq("user_id", userId);
    } catch {
      // Non-fatal job status update
    }
  };

  try {
    const fetchOutcome = await fetchGmailStatementsFromPython({
      userId,
      integration,
      accessToken: tokenRes.accessToken,
      refreshedInThisSync: tokenRes.refreshedInThisSync,
      passwordCandidates,
      afterDateStr,
      casAfterDateStr,
      batchLimit,
      savedPan: savedPan ?? null,
      skipMessageIds,
      skipAttachmentKeys,
      classificationContext: {
        familyMembers: classificationCtx.familyMembers,
        userRules: classificationCtx.userRules,
        labeledExamples: classificationCtx.labeledExamples ?? [],
      },
      options,
      markJobFailed,
    });

    if (!fetchOutcome.ok) {
      return fetchOutcome.failure;
    }

    const pyData = fetchOutcome.pyData;
    const pyRateLimited = Boolean(pyData?.rate_limited);
    const pyBudgetExhausted = Boolean(pyData?.time_budget_exceeded);
    const pyRetryAfterSeconds = pyRateLimited
      ? setGmailQuotaCooldown(userId, Number(pyData?.retry_after_seconds || 65))
      : undefined;

    const statements: GmailStatementPayload[] = pyData?.statements || [];
    const pyInvestmentStatements: GmailCasItem[] = pyData?.investment_statements || [];
    const pyAlertTransactions: GmailTransactionPayload[] = Array.isArray(pyData?.alert_transactions)
      ? pyData.alert_transactions
      : [];
    const pyFailedStatements: GmailStatementPayload[] = pyData?.failed_statements || [];
    const pySkippedPanMismatch: GmailCasItem[] = pyData?.skipped_pan_mismatch || [];
    const pyReviewRequiredCas: GmailCasItem[] = pyData?.review_required_cas || [];

    const casResult = await ingestCasStatementsFromGmail({
      userId,
      pyInvestmentStatements,
      pyFailedStatements,
      pySkippedPanMismatch,
      pyReviewRequiredCas,
    });

    let cachedAccounts: CachedGmailAccount[] | null = null;
    const getOrLoadUserAccounts = async (): Promise<CachedGmailAccount[]> => {
      if (cachedAccounts !== null) return cachedAccounts;
      const { data: accounts, error: accErr } = await supabaseAdmin
        .from("accounts")
        .select("id, name, type, last_four, classification")
        .eq("user_id", userId);
      if (accErr) {
        logger.error("Failed to query accounts during Gmail sync", "GmailService", accErr, { userId });
      }
      const loaded: CachedGmailAccount[] = Array.isArray(accounts)
        ? (accounts as CachedGmailAccount[])
        : [];
      cachedAccounts = loaded;
      return loaded;
    };
    const appendCachedAccount = (acc: CachedGmailAccount) => {
      if (cachedAccounts) {
        cachedAccounts.push(acc);
      }
    };

    const stmtResult = await ingestBankStatementsFromGmail({
      userId,
      statements,
      priorJobStates,
      getOrLoadUserAccounts,
      appendCachedAccount,
    });

    const alertResult = await ingestBankAlertTransactionsFromGmail({
      userId,
      pyAlertTransactions,
      getOrLoadUserAccounts,
      appendCachedAccount,
    });

    if (stmtResult.accountsCreated.length > 0) {
      const currentAccounts = await getOrLoadUserAccounts();
      if (currentAccounts.length > 0) {
        await backfillUnallocatedGmailAlerts({ userId, accounts: currentAccounts });
      }
    }

    let transfersMatchedCount = 0;
    try {
      let recLookbackDays = 60;
      for (const s of statements) {
        const earliestStr = s?.metadata?.statement_period_start || s?.transactions?.[0]?.transaction_date;
        if (earliestStr) {
          const earliestMs = Date.parse(String(earliestStr));
          if (Number.isFinite(earliestMs)) {
            const diffDays = Math.ceil((Date.now() - earliestMs) / 86400000) + 7;
            if (diffDays > recLookbackDays) {
              recLookbackDays = Math.min(3650, diffDays);
            }
          }
        }
      }
      const recResult = await reconcileInternalTransfers(userId, recLookbackDays);
      transfersMatchedCount = recResult.transfersReconciled;
    } catch (recErr) {
      logger.warn("Transfer reconciliation notice during Gmail sync", "GmailService", { error: String(recErr) });
    }

    return await finalizeGmailSyncState({
      userId,
      integration,
      jobId: jobRecord?.id || null,
      statements,
      persistenceFailedStatements: stmtResult.persistenceFailedStatements,
      casFailedStatements: casResult.casFailedStatements,
      pySkippedPanMismatch,
      pyReviewRequiredCas,
      alertTransactionsCount: pyAlertTransactions.length,
      alertTransactionsImported: alertResult.alertTransactionsImported,
      totalAlertItems: pyAlertTransactions.length,
      casStatementsCount: casResult.casStatementsCount,
      investmentTransactionsImported: casResult.investmentTransactionsImported,
      totalImported: stmtResult.totalImported + alertResult.importedCount,
      totalDuplicates: stmtResult.totalDuplicates + alertResult.duplicatesSkipped,
      transfersMatchedCount,
      accountsCreated: stmtResult.accountsCreated,
      pyRateLimited,
      pyBudgetExhausted,
      pyRetryAfterSeconds,
      messagesScanned: pyData?.messages_scanned,
    });
  } catch (err: unknown) {
    const errorMsg = err instanceof Error ? err.message : String(err);
    logger.error("Error during Gmail statement ingestion", "GmailService", err, { userId });

    if (jobRecord) {
      await supabaseAdmin
        .from("automation_jobs")
        .update({
          status: "FAILED",
          completed_at: new Date().toISOString(),
          error_message: errorMsg,
          retry_count: 1,
        })
        .eq("id", jobRecord.id)
        .eq("user_id", userId);
    }

    return {
      success: false,
      statementsCount: 0,
      transactionsImported: 0,
      duplicatesSkipped: 0,
      transfersMatched: 0,
      failedCount: 0,
      status: "FAILED",
      error: errorMsg,
    };
  }
}
