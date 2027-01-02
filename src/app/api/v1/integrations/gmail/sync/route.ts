import { z } from "zod";
import { supabaseAdmin } from "@/utils/supabase/admin";
import { apiError, apiSuccess, safeServerErrorMessage } from "@/utils/apiResponse";
import { createApiRoute } from "@/lib/backend/routeHandler";
import { invalidateUserCaches } from "@/lib/backend/cacheInvalidation";
import { bumpUserCacheVersion } from "@/utils/coalesce";
import { syncUserGmailStatements } from "@/utils/gmail";
import { clampDateStringToLaunchCutoff } from "@/utils/launchCutoff";
import { logger } from "@/utils/logger";

export const maxDuration = 120;

/**
 * GET: Check Gmail statement discovery status and last sync telemetry
 */
export const GET = createApiRoute({
  auth: "required",
  rateLimit: { limit: 60, windowSeconds: 60 },
  handler: async ({ userId, req }) => {
    const { data: integration, error } = await supabaseAdmin
      .from("gmail_integrations")
      .select("id, email_address, sync_status, last_sync_at, error_details, created_at, updated_at")
      .eq("user_id", userId!)
      .maybeSingle();

    if (error) {
      logger.error("Failed to check Gmail integration status", "GmailSyncAPI", { error: error.message });
      return apiError("Failed to load Gmail sync status.", "DATABASE_ERROR", 500, undefined, req);
    }

    if (!integration) {
      return apiSuccess(
        {
          connected: false,
          status: "NOT_CONFIGURED",
          message: "Gmail integration is not connected for this account.",
        },
        undefined,
        200,
        req
      );
    }

    // Fetch latest automation job for this user
    const { data: latestJob } = await supabaseAdmin
      .from("automation_jobs")
      .select("id, status, started_at, completed_at, error_message, stats, checkpoint, created_at")
      .eq("user_id", userId!)
      .eq("job_type", "GMAIL_SYNC")
      .order("created_at", { ascending: false })
      .limit(1)
      .maybeSingle();

    return apiSuccess(
      {
        connected:
          integration.sync_status !== "DISCONNECTED" &&
          integration.sync_status !== "PENDING_AUTH",
        email: integration.email_address,
        syncStatus: integration.sync_status,
        lastSyncAt: integration.last_sync_at,
        errorDetails: integration.error_details,
        latestJob: latestJob || null,
      },
      undefined,
      200,
      req
    );
  },
});

const GmailSyncRequestSchema = z
  .object({
    maxMessages: z.number().finite().int().min(1).max(100).optional(),
    lookbackDays: z.number().finite().int().min(0).max(3650).optional(),
    afterDate: z
      .string()
      .trim()
      .regex(/^\d{4}[-/]\d{2}[-/]\d{2}$/, "afterDate must be in YYYY-MM-DD or YYYY/MM/DD format")
      .optional(),
    customQuery: z.string().trim().max(500).optional(),
    passwords: z.array(z.string().min(1).max(128)).max(25).optional(),
    bankPasswords: z
      .record(z.string().trim().min(1).max(64), z.string().min(1).max(128))
      .refine((obj) => Object.keys(obj).length <= 25, "At most 25 bank password entries allowed")
      .optional(),
    storePasswords: z.boolean().optional(),
    retrySavedPasswords: z.boolean().optional(),
    retryFailedAttachments: z.boolean().optional(),
  })
  .strict();

/**
 * POST: Trigger on-demand automated Gmail bank statement discovery & ingestion
 */
export const POST = createApiRoute({
  auth: "required",
  rateLimit: { limit: 10, windowSeconds: 60, failClosed: true },
  idempotent: true,
  schema: GmailSyncRequestSchema,
  handler: async ({ userId, req, body }) => {
    // 1. Verify user has active Gmail integration
    const { data: integration, error: intErr } = await supabaseAdmin
      .from("gmail_integrations")
      .select("sync_status, email_address")
      .eq("user_id", userId!)
      .maybeSingle();

    if (intErr) {
      logger.error("Failed checking Gmail integration before sync", "GmailSyncAPI", intErr, { userId });
      return apiError(safeServerErrorMessage(intErr, "Failed to verify Gmail integration status."), "DATABASE_ERROR", 500, undefined, req);
    }

    if (!integration || integration.sync_status === "DISCONNECTED" || integration.sync_status === "PENDING_AUTH") {
      return apiError(
        "Gmail integration is not connected. Please connect your Gmail account via Google OAuth to enable automatic bank statement ingestion.",
        "BAD_REQUEST",
        400,
        undefined,
        req
      );
    }

    // 2. Normalize validated request parameters
    const requestBody = body || {};
    const maxMessages =
      typeof requestBody.maxMessages === "number"
        ? Math.min(Math.max(requestBody.maxMessages, 1), 50)
        : 30;
    const lookbackDays = requestBody.lookbackDays;
    const afterDate = requestBody.afterDate
      ? clampDateStringToLaunchCutoff(requestBody.afterDate)
      : undefined;
    const customQuery = requestBody.customQuery ? requestBody.customQuery : undefined;
    const passwords = requestBody.passwords;
    const bankPasswords = requestBody.bankPasswords;
    const storePasswords = requestBody.storePasswords !== false;

    // 3. Execute statement sync pipeline
    const syncOptions: Parameters<typeof syncUserGmailStatements>[1] = {
      maxMessages,
      customQuery,
      ...(lookbackDays !== undefined ? { lookbackDays } : {}),
      ...(afterDate !== undefined ? { afterDate } : {}),
      ...(passwords !== undefined ? { passwords } : {}),
      ...(bankPasswords !== undefined ? { bankPasswords } : {}),
      ...(passwords !== undefined || bankPasswords !== undefined ? { storePasswords } : {}),
      ...(requestBody.retrySavedPasswords ? { retrySavedPasswords: true } : {}),
      ...(requestBody.retryFailedAttachments ? { retryFailedAttachments: true } : {}),
    };

    const syncResult = await syncUserGmailStatements(userId!, syncOptions);

    const hasDataChanges =
      syncResult.statementsCount > 0 ||
      (syncResult.casStatementsCount ?? 0) > 0 ||
      (syncResult.transactionsImported ?? 0) > 0 ||
      (syncResult.alertTransactionsImported ?? 0) > 0 ||
      (syncResult.reclassifiedCount ?? 0) > 0;

    if (hasDataChanges) {
      await invalidateUserCaches(userId, [
        "ACCOUNTS",
        "EXPENSES",
        "INCOME",
        "PORTFOLIO",
        "STOCKS",
        "MUTUAL_FUNDS",
        "BONDS",
        "LEDGER",
        "TRANSFERS",
        "ANALYTICS",
      ]);
    } else {
      // Attachment job states (e.g. settled/duplicate/updated retry status) can change even without new ledger rows.
      await bumpUserCacheVersion(userId!, "automation").catch(() => {});
    }

    if (!syncResult.success && syncResult.status === "FAILED") {
      const safeSyncDetails = {
        status: syncResult.status,
        statementsCount: syncResult.statementsCount,
        casStatementsCount: syncResult.casStatementsCount ?? 0,
        transactionsImported: syncResult.transactionsImported ?? 0,
        failedCount: syncResult.failedCount ?? 0,
        passwordRequired: Boolean(syncResult.passwordRequired),
        passwordBanks: syncResult.passwordBanks,
        passwordHints: syncResult.passwordHints,
        passwordRequiredStatements: syncResult.passwordRequiredStatements,
        rateLimited: Boolean(syncResult.rateLimited),
        retryAfterSeconds: syncResult.retryAfterSeconds,
      };
      if (syncResult.rateLimited) {
        const retrySecs = syncResult.retryAfterSeconds || 65;
        const rateRes = apiError(
          "Gmail API rate limit reached. Please retry after a short cooldown.",
          "RATE_LIMIT_EXCEEDED",
          429,
          safeSyncDetails,
          req
        );
        rateRes.headers.set("Retry-After", String(retrySecs));
        return rateRes;
      }
      const isPassword = Boolean(syncResult.passwordRequired || (syncResult.passwordBanks && syncResult.passwordBanks.length > 0));
      const isUnavailable = Boolean(syncResult.serviceUnavailable);
      return apiError(
        isPassword
          ? (syncResult.error || "Gmail statement is password-protected.")
          : isUnavailable
            ? "Calculation engine is temporarily unavailable. Please try again shortly."
            : safeServerErrorMessage(syncResult.error, "Gmail statement synchronization failed"),
        isPassword ? "PASSWORD_REQUIRED" : isUnavailable ? "SERVICE_UNAVAILABLE" : "SYNC_FAILED",
        isPassword ? 422 : isUnavailable ? 503 : 500,
        safeSyncDetails,
        req
      );
    }

    const totalStatementsProcessed = syncResult.statementsCount + (syncResult.casStatementsCount ?? 0);

    return apiSuccess(
      {
        message: `Gmail automated statement discovery complete. Processed ${totalStatementsProcessed} statement(s).`,
        ...syncResult,
      },
      undefined,
      200,
      req
    );
  },
});
