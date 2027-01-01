import { z } from "zod";
import { supabaseAdmin } from "@/utils/supabase/admin";
import { apiError, apiSuccess } from "@/utils/apiResponse";
import { createApiRoute } from "@/lib/backend/routeHandler";
import * as redisUtils from "@/utils/redis";
import { bumpUserCacheVersion, coalesceInFlight, getUserCacheVersion } from "@/utils/coalesce";
import { logger } from "@/utils/logger";
import { getLocalDateString } from "@/utils/monthUtils";
import { getBankPasswordFormatDescription } from "@/utils/bankPasswords";
import { deduplicateAttachmentJobRows } from "@/utils/gmail/attachmentJobSettlement";

const SUPPORTED_STATEMENT_BANKS = [
  "State Bank of India (SBI)",
  "HDFC Bank",
  "ICICI Bank",
  "Axis Bank",
  "Kotak Mahindra Bank",
  "Indian Bank",
  "Punjab National Bank (PNB)",
  "Bank of Baroda",
  "Canara Bank",
  "Union Bank of India",
  "IDFC FIRST Bank",
  "IndusInd Bank",
  "Federal Bank",
  "Standard Chartered Bank",
  "Generic Bank CSV",
  "Universal Bank PDF & OCR",
] as const;

type RedisCacheHelpers = {
  getCachedData: typeof redisUtils.getCachedData;
  setCachedData: typeof redisUtils.setCachedData;
  getUserCacheKey: typeof redisUtils.getUserCacheKey;
};

function getSafeRedisCacheHelpers(): RedisCacheHelpers | null {
  try {
    const mod = redisUtils as Partial<RedisCacheHelpers>;
    if (
      typeof mod.getCachedData === "function" &&
      typeof mod.setCachedData === "function" &&
      typeof mod.getUserCacheKey === "function"
    ) {
      return {
        getCachedData: mod.getCachedData,
        setCachedData: mod.setCachedData,
        getUserCacheKey: mod.getUserCacheKey,
      };
    }
  } catch {
    // Partial Vitest mocks throw via Proxy when an omitted export is accessed.
  }
  return null;
}

export const GET = createApiRoute({
  auth: "required",
  rateLimit: { limit: 60, windowSeconds: 60 },
  handler: async ({ userId, query, req }) => {
    try {
      const bypassCache = query.get("refresh") === "true";
      const redisCache = getSafeRedisCacheHelpers();
      const cacheVer = redisCache ? await getUserCacheVersion(userId!, "automation") : 1;
      const cacheKey = redisCache
        ? redisCache.getUserCacheKey(userId!, `automation:status:v${cacheVer}`)
        : `automation:status:${userId!}`;

      if (!bypassCache && redisCache) {
        const cached = await redisCache.getCachedData<Record<string, unknown>>(cacheKey);
        if (cached) {
          return apiSuccess(cached, { cached: true }, 200, req);
        }
      }

      const payload = await coalesceInFlight(
        bypassCache ? `${cacheKey}:refresh` : cacheKey,
        async () => {
      const todayIst = getLocalDateString(new Date(), "Asia/Kolkata");

      // Single-.eq() queries for clean multi-tenant isolation & fast parallel execution
      const [
        statementsRes,
        txRes,
        zerodhaRes,
        gmailRes,
        jobsRes,
        recurringRes,
        attachmentsRes,
        investmentStatementsRes,
        binanceRes,
      ] = await Promise.all([
        supabaseAdmin
          .from("bank_statements")
          .select("id, bank_name, reconciliation_status, created_at, statement_source, transaction_count, file_hash")
          .eq("user_id", userId!),
        supabaseAdmin
          .from("canonical_transactions")
          .select("id, is_transfer, classification_confidence", { count: "exact" })
          .eq("user_id", userId!)
          .order("transaction_date", { ascending: false })
          .limit(250),
        supabaseAdmin
          .from("zerodha_integrations")
          .select("id, api_key, last_sync_at, last_sync_status, last_sync_error, is_active")
          .eq("user_id", userId!)
          .maybeSingle(),
        supabaseAdmin
          .from("gmail_integrations")
          .select("id, email_address, sync_status, auto_sync_enabled, last_sync_at, error_details")
          .eq("user_id", userId!)
          .maybeSingle(),
        supabaseAdmin
          .from("automation_jobs")
          .select("id, job_type, status, started_at, completed_at, stats, error_message")
          .eq("user_id", userId!)
          .order("created_at", { ascending: false })
          .limit(10),
        supabaseAdmin
          .from("recurring_rules")
          .select("id, title, transaction_type, amount, frequency, next_run_date, is_active")
          .eq("user_id", userId!)
          .order("next_run_date", { ascending: true })
          .limit(50),
        supabaseAdmin
          .from("statement_attachment_jobs")
          .select("id, message_id, filename, file_hash, bank_name, status, error_code, error_message, metadata, updated_at")
          .eq("user_id", userId!)
          .order("updated_at", { ascending: false })
          .limit(100),
        supabaseAdmin
          .from("investment_statements")
          .select("id, source_type, file_name, import_status, reconciliation_status, conflict_details, holdings_count, transactions_count, raw_metadata, created_at")
          .eq("user_id", userId!)
          .order("created_at", { ascending: false })
          .limit(20),
        supabaseAdmin
          .from("binance_integrations")
          .select("is_active, last_synced_at, sync_error")
          .eq("user_id", userId!)
          .maybeSingle(),
      ]);

      const queryFailures = [
        ["bank_statements", statementsRes.error],
        ["canonical_transactions", txRes.error],
        ["zerodha_integrations", zerodhaRes.error],
        ["gmail_integrations", gmailRes.error],
        ["automation_jobs", jobsRes.error],
        ["recurring_rules", recurringRes.error],
        ["statement_attachment_jobs", attachmentsRes.error],
        ["investment_statements", investmentStatementsRes?.error],
        ["binance_integrations", binanceRes?.error],
      ].filter(([, err]) => Boolean(err));

      for (const [table, err] of queryFailures) {
        logger.warn(`Failed to query ${table} in automation status`, "AutomationStatus", {
          error: (err as { message?: string })?.message || "Unknown query error",
        });
      }

      if (statementsRes.error && txRes.error && recurringRes.error) {
        return null;
      }

      const statements = statementsRes.data || [];
      const totalStatements = statements.length;
      const reconciledStatements = statements.filter((s) => s.reconciliation_status === "RECONCILED").length;
      const discrepantStatements = statements.filter((s) => s.reconciliation_status === "DISCREPANCY").length;
      const reconciledStatementHashes = new Set<string>(
        statements
          .filter(
            (s) =>
              String(s.reconciliation_status || "").toUpperCase() === "RECONCILED" &&
              typeof (s as { file_hash?: unknown }).file_hash === "string" &&
              String((s as { file_hash?: string }).file_hash).trim().length > 0
          )
          .map((s) => String((s as { file_hash?: string }).file_hash).trim())
      );

      const txSample = txRes.data || [];
      const txCount = typeof txRes.count === "number" ? txRes.count : txSample.length;
      const transfersCount = txSample.filter((t) => t.is_transfer).length;

      const avgConfidence =
        txSample.length > 0
          ? Number(
              (
                txSample.reduce((acc, curr) => acc + (Number(curr.classification_confidence) || 0), 0) /
                txSample.length
              ).toFixed(4)
            )
          : 0;

      const recurringList = recurringRes.data || [];
      const activeRecurring = recurringList.filter((r) => r.is_active !== false);
      const dueRecurring = activeRecurring.filter((r) => r.next_run_date && r.next_run_date <= todayIst);
      const nextScheduledRunDate = activeRecurring.find((r) => Boolean(r.next_run_date))?.next_run_date || null;

      const isCasAttachmentJob = (a: Record<string, unknown>): boolean => {
        const meta = (a.metadata && typeof a.metadata === "object" ? a.metadata : {}) as Record<string, unknown>;
        if (meta.is_cas === true) return true;
        const bank = String(a.bank_name || "").toUpperCase();
        const fn = String(a.filename || "").toUpperCase();
        return (
          bank.includes("CAS") ||
          bank.includes("NSDL") ||
          bank.includes("CDSL") ||
          bank.includes("CAMS") ||
          bank.includes("KFIN") ||
          bank.includes("BROKER") ||
          fn.includes("ECAS") ||
          fn.includes("E-CAS") ||
          fn.includes("_CAS") ||
          fn.endsWith("_TXN.PDF") ||
          fn.endsWith("-TXN.PDF")
        );
      };

      const resolveSourceLabel = (j: Record<string, unknown>): string => {
        const raw = String(j.bank_name || j.detected_bank || "BANK").trim();
        if (!raw) return "BANK";
        const u = raw.toUpperCase();
        if (u.includes("NSDL") || u.includes("CDSL") || u.includes("CAMS") || u.includes("KFIN") || u.includes("CAS")) {
          return raw;
        }
        return u;
      };

      const NON_ACTIONABLE_ATTACHMENT_ERROR_CODES = new Set([
        "NON_FINANCIAL_DOCUMENT",
        "PAN_MISMATCH",
        "SKIPPED_PAN_MISMATCH",
        "EMPTY_DOCUMENT_TEXT",
        "DISMISSED",
      ]);

      const attachmentList = deduplicateAttachmentJobRows(
        (attachmentsRes.data || []) as Array<Record<string, unknown>>
      );
      const pendingAttachments = attachmentList.filter((a) => {
        const status = String(a.status || "").toUpperCase();
        if (status === "RECONCILED" || status === "COMPLETED" || status === "IMPORTED" || status === "PARSED") {
          return false;
        }
        const fileHash = typeof a.file_hash === "string" ? a.file_hash.trim() : "";
        if (fileHash && reconciledStatementHashes.has(fileHash)) {
          return false;
        }
        const meta = (a.metadata && typeof a.metadata === "object" ? a.metadata : {}) as Record<string, unknown>;
        if (meta.dismissed === true) {
          return false;
        }
        const errCode = String(a.error_code || "").toUpperCase();
        if (NON_ACTIONABLE_ATTACHMENT_ERROR_CODES.has(errCode)) {
          return false;
        }
        return true;
      });
      const passwordRequiredJobs = pendingAttachments.filter(
        (a) =>
          a.error_code === "PASSWORD_REQUIRED" ||
          a.error_code === "PASSWORD_INCORRECT" ||
          a.status === "PASSWORD_REQUIRED"
      );
      const casPasswordJobs = passwordRequiredJobs.filter(isCasAttachmentJob);
      const bankPasswordJobs = passwordRequiredJobs.filter((j) => !isCasAttachmentJob(j));

      const banksRequiringPassword = Array.from(
        new Set(passwordRequiredJobs.map(resolveSourceLabel).filter(Boolean))
      );
      const casSourcesRequiringPassword = Array.from(
        new Set(casPasswordJobs.map(resolveSourceLabel).filter(Boolean))
      );
      const bankSourcesRequiringPassword = Array.from(
        new Set(bankPasswordJobs.map(resolveSourceLabel).filter(Boolean))
      );

      const passwordHints: Record<string, string> = {};
      for (const source of banksRequiringPassword) {
        passwordHints[source] = getBankPasswordFormatDescription(source);
      }

      const quarantinedInvestments = ((investmentStatementsRes?.data || []) as Array<Record<string, unknown>>)
        .filter((s) => String(s.import_status || "").toUpperCase() === "QUARANTINED")
        .map((s) => {
          const meta =
            s.raw_metadata && typeof s.raw_metadata === "object"
              ? (s.raw_metadata as Record<string, unknown>)
              : {};
          const { raw_metadata: _ignoredMeta, ...rest } = s;
          return {
            ...rest,
            pan_masked: typeof meta.pan_masked === "string" ? meta.pan_masked : null,
            warnings: Array.isArray(meta.warnings) ? meta.warnings : [],
          };
        });

      const formattedPendingItems = pendingAttachments.slice(0, 10).map((item) => ({
        id: item.id,
        filename: item.filename,
        bank_name: item.bank_name,
        status: item.status,
        error_code: item.error_code,
        error_message: item.error_message,
        is_cas: isCasAttachmentJob(item),
        updated_at: item.updated_at,
      }));

      return {
        automation: {
          gmail: {
            connected: Boolean(
              gmailRes.data &&
                gmailRes.data.sync_status !== "DISCONNECTED" &&
                gmailRes.data.sync_status !== "PENDING_AUTH"
            ),
            email: gmailRes.data?.email_address || null,
            syncStatus: gmailRes.data?.sync_status || "DISCONNECTED",
            autoSyncEnabled: gmailRes.data?.auto_sync_enabled === true,
            lastSyncAt: gmailRes.data?.last_sync_at || null,
            error: gmailRes.data?.error_details || null,
          },
          statements: {
            totalIngested: totalStatements,
            reconciled: reconciledStatements,
            discrepancies: discrepantStatements,
            reconciliationPassRate:
              totalStatements > 0 ? ((reconciledStatements / totalStatements) * 100).toFixed(1) : "N/A",
            supportedBanks: [...SUPPORTED_STATEMENT_BANKS],
          },
          transactions: {
            totalCanonical: txCount,
            transfersMatched: transfersCount,
            averageConfidence: avgConfidence,
          },
          zerodha: {
            configured: Boolean(zerodhaRes.data?.api_key),
            active: zerodhaRes.data?.is_active ?? false,
            lastSyncAt: zerodhaRes.data?.last_sync_at || null,
            lastSyncStatus: zerodhaRes.data?.last_sync_status || null,
          },
          binance: {
            connected: Boolean(binanceRes?.data?.is_active),
            lastSyncAt: binanceRes?.data?.last_synced_at || null,
            syncError: binanceRes?.data?.sync_error || null,
          },
          recurring: {
            activeCount: activeRecurring.length,
            dueCount: dueRecurring.length,
            nextRunDate: nextScheduledRunDate,
            todayIst,
          },
          pendingAttachments: {
            totalPending: pendingAttachments.length,
            passwordRequiredCount: passwordRequiredJobs.length,
            banksRequiringPassword,
            casPasswordRequiredCount: casPasswordJobs.length,
            casSourcesRequiringPassword,
            bankPasswordRequiredCount: bankPasswordJobs.length,
            bankSourcesRequiringPassword,
            passwordHints,
            items: formattedPendingItems,
            quarantinedInvestments,
          },
          recentJobs: jobsRes.data || [],
        },
      };
        }
      );

      if (!payload) {
        return apiError("Failed to load automation status.", "DATABASE_ERROR", 500, undefined, req);
      }

      if (redisCache) {
        await redisCache.setCachedData(cacheKey, payload, 15);
      }

      return apiSuccess(payload, undefined, 200, req);
    } catch (err: unknown) {
      logger.error("Failed to fetch automation status", "AutomationStatus", err);
      return apiError("Failed to fetch automation status", "INTERNAL_ERROR", 500, undefined, req);
    }
  },
});

const DismissAttachmentSchema = z.object({
  action: z.literal("dismiss_attachment"),
  jobId: z.string().uuid("Valid UUID jobId is required."),
});

export const POST = createApiRoute({
  auth: "required",
  rateLimit: { limit: 60, windowSeconds: 60, failClosed: true, keyPrefix: "automation_status_mut" },
  handler: async ({ userId, req }) => {
    try {
      const rawBody = await req.json().catch(() => null);
      const parsed = DismissAttachmentSchema.safeParse(rawBody);
      if (!parsed.success) {
        return apiError("Valid action and UUID jobId are required.", "INVALID_INPUT", 400, undefined, req);
      }
      const { jobId } = parsed.data;

      const { data: existing, error: fetchErr } = await supabaseAdmin
        .from("statement_attachment_jobs")
        .select("id, metadata")
        .eq("id", jobId)
        .eq("user_id", userId!)
        .maybeSingle();

      if (fetchErr) {
        return apiError("Failed to look up statement attachment job.", "DATABASE_ERROR", 500, undefined, req);
      }
      if (!existing) {
        return apiError("Attachment job not found.", "NOT_FOUND", 404, undefined, req);
      }

      const existingMeta =
        existing.metadata && typeof existing.metadata === "object"
          ? (existing.metadata as Record<string, unknown>)
          : {};

      const { error: updateErr } = await supabaseAdmin
        .from("statement_attachment_jobs")
        .update({
          error_code: "DISMISSED",
          metadata: {
            ...existingMeta,
            dismissed: true,
            dismissed_at: new Date().toISOString(),
          },
          updated_at: new Date().toISOString(),
        })
        .eq("id", jobId)
        .eq("user_id", userId!);

      await bumpUserCacheVersion(userId!, "automation").catch(() => {});

      if (updateErr) {
        return apiError("Failed to dismiss attachment notice.", "DATABASE_ERROR", 500, undefined, req);
      }

      return apiSuccess({ dismissed: true, jobId }, undefined, 200, req);
    } catch (err: unknown) {
      logger.error("Failed to update automation status", "AutomationStatus", err);
      return apiError("Failed to update automation status", "INTERNAL_ERROR", 500, undefined, req);
    }
  },
});
