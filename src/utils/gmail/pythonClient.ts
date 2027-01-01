import { supabaseAdmin } from "@/utils/supabase/admin";
import { createServiceDelegationToken } from "@/utils/crypto";
import { logger } from "@/utils/logger";
import { sanitizePythonHttpErrorText } from "@/utils/gmailHelpers";
import {
  checkPythonServiceReadiness,
  ensurePythonServiceOnline,
  getCalculationEngineUnreachableMessage,
  getPythonProtectionBypassHeaders,
  getPythonServiceUrl,
  getVercelPythonFallbackUrl,
} from "@/utils/pythonService";
import {
  setGmailQuotaCooldown,
  type GmailSyncOptions,
  type GmailSyncResult,
  type PythonGmailSyncResponse,
} from "@/utils/gmail/types";
import {
  refreshGmailTokenMidSync,
  type GmailIntegrationRow,
} from "@/utils/gmail/tokenManager";

const PYTHON_GATEWAY_RETRY_DELAY_MS = 3500;

export type PythonGmailFetchOutcome =
  | { ok: true; pyData: PythonGmailSyncResponse | null }
  | { ok: false; failure: GmailSyncResult };

export async function fetchGmailStatementsFromPython(params: {
  userId: string;
  integration: GmailIntegrationRow;
  accessToken: string;
  refreshedInThisSync: boolean;
  passwordCandidates: string[];
  afterDateStr: string | undefined;
  casAfterDateStr: string | undefined;
  batchLimit: number;
  savedPan: string | null;
  skipMessageIds: string[];
  skipAttachmentKeys: string[];
  classificationContext: {
    familyMembers: unknown[];
    userRules: unknown[];
    labeledExamples: unknown[];
  };
  options?: GmailSyncOptions;
  markJobFailed: (errMsg: string) => Promise<void>;
}): Promise<PythonGmailFetchOutcome> {
  const {
    userId,
    integration,
    passwordCandidates,
    afterDateStr,
    casAfterDateStr,
    batchLimit,
    savedPan,
    skipMessageIds,
    skipAttachmentKeys,
    classificationContext,
    options,
    markJobFailed,
  } = params;
  let accessToken = params.accessToken;
  let refreshedInThisSync = params.refreshedInThisSync;

  const pythonServiceUrl = options?.baseUrl || getPythonServiceUrl();
  const internalKey = (process.env.INTERNAL_SERVICE_KEY || "").trim();
  const requestedTimeBudget = options?.timeBudgetSeconds ?? 50;
  const syncStartedMs = Date.now();
  const ROUTE_SAFE_BUDGET_MS = 102_000;

  const pyPayload = {
    user_id: userId,
    access_token: accessToken,
    password_candidates: passwordCandidates,
    after_date: afterDateStr,
    max_messages: batchLimit,
    custom_query: options?.customQuery,
    family_members: classificationContext.familyMembers,
    user_rules: classificationContext.userRules,
    ...(classificationContext.labeledExamples && classificationContext.labeledExamples.length > 0
      ? { labeled_examples: classificationContext.labeledExamples }
      : {}),
    include_cas: !options?.customQuery,
    include_alerts: !options?.customQuery,
    cas_after_date: casAfterDateStr,
    saved_pan: savedPan,
    time_budget_seconds: requestedTimeBudget,
    ...(skipMessageIds.length > 0 ? { skip_message_ids: skipMessageIds } : {}),
    ...(skipAttachmentKeys.length > 0 ? { skip_attachment_keys: skipAttachmentKeys } : {}),
  };

  const isTestRuntime = process.env.NODE_ENV === "test" || Boolean(process.env.VITEST);
  const vercelFallbackUrl =
    !options?.baseUrl && typeof getVercelPythonFallbackUrl === "function"
      ? getVercelPythonFallbackUrl(pythonServiceUrl)
      : null;
  let activePythonUrl = pythonServiceUrl;
  let activeBudgetSeconds = requestedTimeBudget;
  let activeTimeoutMs = 95_000;

  const switchToVercelFallback = () => {
    if (!vercelFallbackUrl) return;
    activePythonUrl = vercelFallbackUrl;
    const elapsedMs = Date.now() - syncStartedMs;
    const remainingMs = Math.max(15_000, ROUTE_SAFE_BUDGET_MS - elapsedMs);
    activeTimeoutMs = Math.min(52_000, remainingMs);
    activeBudgetSeconds = Math.max(
      10,
      Math.min(requestedTimeBudget, 38, Math.floor((activeTimeoutMs - 8_000) / 1000))
    );
  };

  if (!isTestRuntime && vercelFallbackUrl) {
    const readiness = await checkPythonServiceReadiness(pythonServiceUrl, {
      timeoutMs: 25_000,
      skipCircuitBreaker: true,
    });
    if (!readiness.healthy) {
      logger.warn("Primary Python engine not ready for Gmail sync; failing over to Vercel Python serverless endpoint", "GmailService", {
        primaryUrl: pythonServiceUrl,
        fallbackUrl: vercelFallbackUrl,
        status: readiness.status,
        error: readiness.error,
      });
      switchToVercelFallback();
    }
  }

  let pyData: PythonGmailSyncResponse | null = null;
  const callPythonGmailSync = async (
    tokenToUse: string,
    targetBaseUrl = activePythonUrl,
    budgetSecs = activeBudgetSeconds,
    timeoutMs = activeTimeoutMs
  ) => {
    // Mint a fresh single-use jti delegation token for every outbound HTTP attempt
    // so failover hops, gateway retries, and mid-sync token refreshes never replay a consumed jti.
    const delegationToken = createServiceDelegationToken(userId);
    return fetch(`${targetBaseUrl}/api/py/statements/gmail/sync`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
        "X-User-Id": userId,
        ...(typeof getPythonProtectionBypassHeaders === "function" ? getPythonProtectionBypassHeaders() : {}),
        ...(internalKey ? { "X-Internal-Service-Key": internalKey } : {}),
        ...(delegationToken ? { "X-Service-Delegation-Token": delegationToken } : {}),
      },
      body: JSON.stringify({ ...pyPayload, access_token: tokenToUse, time_budget_seconds: budgetSecs }),
      signal: AbortSignal.timeout(timeoutMs),
    });
  };

  try {
    let pyRes: Response;
    try {
      pyRes = await callPythonGmailSync(accessToken);
    } catch (primaryFetchErr) {
      if (!isTestRuntime && vercelFallbackUrl && activePythonUrl !== vercelFallbackUrl) {
        logger.warn("Primary Python Gmail sync request failed; retrying via Vercel Python serverless endpoint", "GmailService", {
          primaryUrl: activePythonUrl,
          fallbackUrl: vercelFallbackUrl,
          error: String(primaryFetchErr),
        });
        switchToVercelFallback();
        pyRes = await callPythonGmailSync(accessToken);
      } else {
        throw primaryFetchErr;
      }
    }

    if (!pyRes.ok && (pyRes.status === 502 || pyRes.status === 503 || pyRes.status === 504)) {
      const canFailoverToVercel = Boolean(!isTestRuntime && vercelFallbackUrl && activePythonUrl !== vercelFallbackUrl);
      // Do not replay a timed-out 504 Gmail sync against the same host (e.g. localhost);
      // only retry 504 when failing over to the secondary endpoint.
      if (pyRes.status !== 504 || canFailoverToVercel) {
        if (!isTestRuntime) {
          await new Promise((r) => setTimeout(r, PYTHON_GATEWAY_RETRY_DELAY_MS));
        }
        if (canFailoverToVercel) {
          logger.warn(`Primary Python Gmail sync returned HTTP ${pyRes.status}; failing over to Vercel Python serverless endpoint`, "GmailService", {
            primaryUrl: activePythonUrl,
            fallbackUrl: vercelFallbackUrl,
          });
          switchToVercelFallback();
        }
        pyRes = await callPythonGmailSync(accessToken);
      }
    }

    if (!pyRes.ok) {
      let errText = await pyRes.text().catch(() => "");
      const isBackendServiceAuthError =
        /Invalid or expired service delegation token|Invalid internal service key|Service delegation signing secret unavailable/i.test(
          errText
        );
      const looksUnauthorized =
        !isBackendServiceAuthError &&
        (pyRes.status === 401 ||
          /invalid credentials|unauthenticated|invalid authentication credentials|token.*expired/i.test(errText));

      if (looksUnauthorized && !refreshedInThisSync && integration.refresh_token_encrypted) {
        const refreshedToken = await refreshGmailTokenMidSync(userId, integration);
        if (refreshedToken) {
          accessToken = refreshedToken;
          refreshedInThisSync = true;
          pyRes = await callPythonGmailSync(accessToken);
          if (!pyRes.ok) {
            errText = await pyRes.text().catch(() => "");
          }
        }
      }

      if (pyRes.ok) {
        pyData = await pyRes.json().catch(() => null);
      } else {
        const safeErrSnippet = sanitizePythonHttpErrorText(pyRes.status, errText);
        logger.warn(`Calculation engine Gmail sync returned ${pyRes.status}`, "GmailService", {
          status: pyRes.status,
          detail: safeErrSnippet,
        });
        let parsedDetail = safeErrSnippet;
        let parsedRetryAfter = 65;
        try {
          const parsed = JSON.parse(errText);
          parsedDetail = parsed.detail || parsed.message || parsed.error || safeErrSnippet;
          if (Number.isFinite(Number(parsed.retry_after_seconds))) {
            parsedRetryAfter = Number(parsed.retry_after_seconds);
          }
        } catch {}

        const isQuotaError =
          pyRes.status === 429 ||
          parsedDetail.includes("totalQueryCostPerMinutePerUser") ||
          parsedDetail.includes("rateLimitExceeded") ||
          parsedDetail.includes("userRateLimitExceeded") ||
          parsedDetail.includes("quotaExceeded") ||
          parsedDetail.toLowerCase().includes("quota temporarily exceeded");

        if (isQuotaError) {
          const retryHeader = typeof pyRes.headers?.get === "function" ? Number(pyRes.headers.get("retry-after")) : NaN;
          const cooldownSecs = setGmailQuotaCooldown(
            userId,
            Number.isFinite(retryHeader) && retryHeader > 0 ? retryHeader : parsedRetryAfter
          );
          const rateMsg = `Gmail API rate limit reached. Waiting ${cooldownSecs}s before next sync.`;
          await markJobFailed(rateMsg);
          return {
            ok: false,
            failure: {
              success: false,
              statementsCount: 0,
              transactionsImported: 0,
              duplicatesSkipped: 0,
              transfersMatched: 0,
              failedCount: 0,
              status: "FAILED",
              rateLimited: true,
              retryAfterSeconds: cooldownSecs,
              error: rateMsg,
            },
          };
        }

        const isPermissionScopeError =
          (parsedDetail.toLowerCase().includes("insufficient") ||
            parsedDetail.includes("SCOPE") ||
            parsedDetail.includes("invalid_grant") ||
            parsedDetail.includes("ACCESS_TOKEN_SCOPE_INSUFFICIENT") ||
            parsedDetail.includes("insufficientPermissions")) &&
          !parsedDetail.includes("userRateLimitExceeded") &&
          !parsedDetail.includes("rateLimitExceeded");

        if (isPermissionScopeError) {
          await supabaseAdmin
            .from("gmail_integrations")
            .update({
              sync_status: "EXPIRED",
              error_details: "Insufficient Gmail permissions. Please click 'Reconnect Google' to grant statement read access.",
              updated_at: new Date().toISOString(),
            })
            .eq("id", integration.id)
            .eq("user_id", userId);
          const msg = "Gmail read permission not granted. Please click 'Reconnect Google' to authorize statement access.";
          await markJobFailed(msg);
          return {
            ok: false,
            failure: {
              success: false,
              statementsCount: 0,
              transactionsImported: 0,
              duplicatesSkipped: 0,
              transfersMatched: 0,
              failedCount: 1,
              status: "FAILED",
              error: msg,
            },
          };
        }

        const failMsg = `Bank statement sync failed: ${parsedDetail}`;
        await markJobFailed(failMsg);
        return {
          ok: false,
          failure: {
            success: false,
            statementsCount: 0,
            transactionsImported: 0,
            duplicatesSkipped: 0,
            transfersMatched: 0,
            failedCount: 1,
            status: "FAILED",
            error: failMsg,
          },
        };
      }
    } else {
      pyData = await pyRes.json().catch(() => null);
    }
  } catch (fetchErr) {
    logger.warn("Calculation engine service unreachable during Gmail sync, checking auto-start...", "GmailService", {
      error: String(fetchErr),
    });

    const isProdRuntime =
      process.env.NODE_ENV === "production" ||
      Boolean(process.env.VERCEL) ||
      Boolean(process.env.VERCEL_ENV);
    const isTimeoutAbort =
      fetchErr instanceof Error &&
      (fetchErr.name === "TimeoutError" || fetchErr.name === "AbortError" || /timed?\s*out|aborted/i.test(fetchErr.message));

    const recovered = !isProdRuntime && !isTimeoutAbort
      ? await ensurePythonServiceOnline(pythonServiceUrl)
      : false;
    if (recovered) {
      try {
        const retryRes = await callPythonGmailSync(accessToken);
        if (retryRes.ok) {
          pyData = await retryRes.json().catch(() => null);
        }
      } catch (retryErr) {
        logger.warn("Retry after auto-start failed", "GmailService", { error: String(retryErr) });
      }
    }

    if (!pyData && process.env.NODE_ENV !== "test" && !process.env.VITEST) {
      const unreachableMsg = isTimeoutAbort
        ? "Gmail statement scan timed out while processing a large mailbox window. Try a shorter range (e.g., Last 30 days) or click Sync again—completed statements are saved automatically."
        : getCalculationEngineUnreachableMessage(activePythonUrl);
      await markJobFailed(unreachableMsg);
      return {
        ok: false,
        failure: {
          success: false,
          statementsCount: 0,
          transactionsImported: 0,
          duplicatesSkipped: 0,
          transfersMatched: 0,
          failedCount: 1,
          status: "FAILED",
          serviceUnavailable: true,
          error: unreachableMsg,
        },
      };
    }
  }

  return { ok: true, pyData };
}
