import crypto from "node:crypto";
import { NextRequest, NextResponse } from "next/server";
import { getAuthenticatedUser, type AuthResult } from "@/utils/auth";
import { supabaseAdmin } from "@/utils/supabase/admin";
import {
  bestEffortRevokeExternalIntegrations,
  purgeUserVaultBucket,
  VAULT_BUCKET,
  verifyAndPurgeUserCaches,
} from "@/lib/backend/storageCleanup";
import { getSafeRedisStrictBridge } from "@/lib/backend/redisStrictBridge";
import { rateLimit } from "@/utils/rateLimit";
import { safeServerErrorMessage } from "@/utils/apiResponse";
import { isProductionOrPreviewEnv } from "@/utils/crypto";
import { verifyMutationCsrfOrigin, validateMutationContentType } from "@/lib/backend/requestSecurity";
import {
  evaluateStepUpStatus,
  recordSecurityEvent,
  verifyPasswordCredential,
} from "@/lib/backend/stepUpAuth";
import { logger } from "@/utils/logger";
import { isMissingRelationError } from "@/utils/supabaseErrors";
import { z } from "zod";

const MAX_RECENT_AUTH_SECONDS = 900; // 15 minutes

const WipeRequestSchema = z.object({
  confirmation: z.string().refine((val) => ["DELETE", "WIPE"].includes(val.trim().toUpperCase()), {
    message: "Confirmation phrase must be DELETE or WIPE",
  }),
  operationId: z.string().uuid().optional(),
  reauthPassword: z.string().min(1).max(256).optional(),
  reconcile: z.boolean().optional(),
});

export const VERIFICATION_TABLES = [
  "statement_attachment_jobs",
  "investment_statements",
  "bank_statements",
  "canonical_transactions",
  "expenses",
  "income",
  "budgets",
  "transfers",
  "recurring_rule_executions",
  "recurring_rules",
  "stock_transactions",
  "stock_holdings",
  "fno_executions",
  "fno_trades",
  "fno_positions",
  "forex_trades",
  "forex_positions",
  "mutual_fund_transactions",
  "mutual_fund_holdings",
  "bond_transactions",
  "bond_holdings",
  "bullion_transactions",
  "bullion_holdings",
  "crypto_trades",
  "crypto_holdings",
  "family_responsibilities",
  "family_goals",
  "family_emergency_vault",
  "family_members",
  "gmail_integrations",
  "zerodha_integrations",
  "binance_integrations",
  "statement_password_hints",
  "automation_jobs",
  "idempotency_keys",
  "job_outbox",
  "oauth_state_nonces",
  "calculation_audit_logs",
  "financial_audit_logs",
  "net_worth_snapshots",
  "user_classification_rules",
  "real_estate_properties",
  "insurance_policies",
  "retirement_accounts",
  "reconciliation_issues",
  "investment_journal_entries",
  "financial_life_events",
  "financial_document_vault",
  "loans",
  "fixed_deposits",
  "vehicles",
  "in_app_notifications",
  "notification_preferences",
  "ai_copilot_threads",
  "ai_copilot_messages",
] as const;

export type WipeStageStatus = "pending" | "completed" | "skipped" | "failed";

export interface WipeOperationStages {
  revoke_integrations: WipeStageStatus;
  wipe_database: WipeStageStatus;
  purge_storage: WipeStageStatus;
  verify_storage: WipeStageStatus;
  verify_database: WipeStageStatus;
  purge_caches_and_mcp: WipeStageStatus;
}

export interface WipeOperationState {
  operationId: string;
  userId: string;
  status: "IN_PROGRESS" | "RECONCILING" | "COMPLETED" | "FAILED";
  startedAt: string;
  updatedAt: string;
  completedAt: string | null;
  failedStage: keyof WipeOperationStages | null;
  retryable: boolean;
  stages: WipeOperationStages;
  gmailRevokedCount: number;
  storageRemovedCount: number;
  rpcDetails?: Record<string, unknown> | null;
  completionReport?: {
    operationId: string;
    completedAt: string;
    verifiedEmptyTables: number;
    skippedOptionalTables: string[];
    storageRemainingCount: number;
    mcpRevoked: string;
    cachePurged: string;
    preservedAuditTables: string[];
    stages: WipeOperationStages;
  };
  errorMessage?: string | null;
}

function getWipeCheckpointKey(userId: string, operationId: string): string {
  return `arthax:workspace_wipe_op:${userId}:${operationId}`;
}

function getActiveWipeKey(userId: string): string {
  return `arthax:workspace_wipe_active:${userId}`;
}

function defaultStages(): WipeOperationStages {
  return {
    revoke_integrations: "pending",
    wipe_database: "pending",
    purge_storage: "pending",
    verify_storage: "pending",
    verify_database: "pending",
    purge_caches_and_mcp: "pending",
  };
}

function resolveRecentAuthCheck(auth: AuthResult): { isRecent: boolean; authTime?: number } {
  let authTime = auth.authTime;
  if (authTime === undefined && auth.user?.last_sign_in_at) {
    const parsed = Date.parse(auth.user.last_sign_in_at);
    if (Number.isFinite(parsed)) {
      authTime = Math.floor(parsed / 1000);
    }
  }
  if (authTime === undefined) {
    return { isRecent: false };
  }
  const nowSec = Math.floor(Date.now() / 1000);
  return { isRecent: nowSec - authTime <= MAX_RECENT_AUTH_SECONDS, authTime };
}

async function loadWipeState(userId: string, operationId?: string): Promise<WipeOperationState | null> {
  const redisClient = getSafeRedisStrictBridge().redisClient as {
    get?: <T>(key: string) => Promise<T | null>;
  } | null;

  let resolvedOpId = operationId;
  if (!resolvedOpId && redisClient && typeof redisClient.get === "function") {
    try {
      const activeId = await redisClient.get<string>(getActiveWipeKey(userId));
      if (typeof activeId === "string" && activeId.trim()) {
        resolvedOpId = activeId.trim();
      }
    } catch {
      // Fall through to DB lookup
    }
  }

  if (resolvedOpId && redisClient && typeof redisClient.get === "function") {
    try {
      const cached = await redisClient.get<WipeOperationState>(getWipeCheckpointKey(userId, resolvedOpId));
      if (cached && typeof cached === "object" && cached.stages) {
        return cached;
      }
    } catch {
      // Fall through to DB lookup
    }
  }

  if (typeof supabaseAdmin?.from === "function") {
    try {
      const tableQuery = supabaseAdmin.from("workspace_wipe_operations");
      if (tableQuery && typeof tableQuery.select === "function") {
        let q = tableQuery.select("*").eq("user_id", userId);
        if (resolvedOpId) {
          q = q.eq("idempotency_key", resolvedOpId);
        } else if (typeof q.order === "function") {
          q = q.order("created_at", { ascending: false }).limit(1);
        }
        const res = typeof q.maybeSingle === "function" ? await q.maybeSingle() : null;
        const row = res && !res.error ? (res.data as Record<string, unknown> | null) : null;
        if (row && typeof row.idempotency_key === "string") {
          const verReport = (row.verification_report as Record<string, unknown> | null) || {};
          return {
            operationId: row.idempotency_key,
            userId,
            status: row.status as WipeOperationState["status"],
            startedAt: String(row.created_at || new Date().toISOString()),
            updatedAt: String(row.updated_at || new Date().toISOString()),
            completedAt: row.completed_at ? String(row.completed_at) : null,
            failedStage: (verReport.failedStage as keyof WipeOperationStages | null) ?? null,
            retryable: row.status !== "COMPLETED",
            stages: (row.stages as WipeOperationStages) || defaultStages(),
            gmailRevokedCount: Number(verReport.gmailRevokedCount || 0),
            storageRemovedCount: Number(verReport.storageRemovedCount || 0),
            completionReport: (verReport.completionReport as WipeOperationState["completionReport"]) ?? undefined,
            errorMessage: row.error_message ? String(row.error_message) : null,
          };
        }
      }
    } catch {
      // Tolerate mocked supabaseAdmin in unit tests
    }
  }
  return null;
}

async function saveWipeState(state: WipeOperationState): Promise<void> {
  state.updatedAt = new Date().toISOString();

  const redisClient = getSafeRedisStrictBridge().redisClient as {
    set?: (key: string, val: unknown, opts?: { ex?: number }) => Promise<unknown>;
    del?: (...keys: string[]) => Promise<unknown>;
  } | null;

  if (redisClient && typeof redisClient.set === "function") {
    try {
      await redisClient.set(getWipeCheckpointKey(state.userId, state.operationId), state, { ex: 86400 * 7 });
      if (state.status === "COMPLETED") {
        if (typeof redisClient.del === "function") {
          await redisClient.del(getActiveWipeKey(state.userId));
        }
      } else {
        await redisClient.set(getActiveWipeKey(state.userId), state.operationId, { ex: 86400 });
      }
    } catch (err) {
      logger.warn("Failed to persist Redis workspace wipe checkpoint", "WorkspaceWipe", {
        userId: state.userId,
        operationId: state.operationId,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  if (typeof supabaseAdmin?.from === "function") {
    try {
      const tbl = supabaseAdmin.from("workspace_wipe_operations") as unknown as {
        upsert?: (
          values: Record<string, unknown>,
          opts?: { onConflict?: string }
        ) => PromiseLike<{ error?: { message?: string; code?: string } | null }>;
      };
      if (tbl && typeof tbl.upsert === "function") {
        const { error } = await tbl.upsert(
          {
            user_id: state.userId,
            idempotency_key: state.operationId,
            status: state.status,
            stages: state.stages,
            verification_report: {
              failedStage: state.failedStage,
              gmailRevokedCount: state.gmailRevokedCount,
              storageRemovedCount: state.storageRemovedCount,
              completionReport: state.completionReport ?? null,
            },
            error_message: state.errorMessage ?? null,
            updated_at: state.updatedAt,
            completed_at: state.completedAt,
          },
          { onConflict: "user_id,idempotency_key" }
        );
        if (error && !isMissingRelationError(error)) {
          logger.warn("Failed to persist DB workspace wipe checkpoint", "WorkspaceWipe", {
            userId: state.userId,
            operationId: state.operationId,
            error: error.message,
          });
        }
      }
    } catch {
      // Tolerate mocked supabaseAdmin without upsert in unit tests
    }
  }
}

async function verifyStorageEmpty(userId: string): Promise<{
  verified: boolean;
  status: "completed" | "skipped" | "failed";
  remainingCount: number;
  errorMessage?: string;
}> {
  const storageClient = (supabaseAdmin as unknown as {
    storage?: {
      from?: (bucket: string) => {
        list?: (
          prefix: string,
          opts?: { limit?: number; offset?: number }
        ) => Promise<{ data: Array<{ id?: string | null; name: string }> | null; error: { message?: string; statusCode?: string | number } | null }>;
      };
    };
  }).storage;
  const bucket = storageClient?.from?.(VAULT_BUCKET);
  if (!bucket || typeof bucket.list !== "function") {
    return { verified: true, status: "skipped", remainingCount: 0 };
  }

  const foldersToScan: string[] = [userId];
  const visited = new Set<string>();
  let remainingCount = 0;

  while (foldersToScan.length > 0) {
    const folder = foldersToScan.shift()!;
    if (visited.has(folder)) continue;
    visited.add(folder);

    let offset = 0;
    while (true) {
      const { data: items, error } = await bucket.list(folder, { limit: 100, offset });
      if (error) {
        const msg = String(error.message || "").toLowerCase();
        if (String(error.statusCode || "") === "404" || msg.includes("bucket not found") || msg.includes("does not exist")) {
          return { verified: true, status: "skipped", remainingCount: 0 };
        }
        return {
          verified: false,
          status: "failed",
          remainingCount: 0,
          errorMessage: error.message || "Failed to verify private storage cleanup.",
        };
      }
      if (!Array.isArray(items) || items.length === 0) break;
      for (const item of items) {
        if (!item?.name) continue;
        if (item.id === null) {
          foldersToScan.push(`${folder}/${item.name}`);
        } else {
          remainingCount += 1;
        }
      }
      if (items.length < 100) break;
      offset += 100;
    }
  }

  return {
    verified: remainingCount === 0,
    status: remainingCount === 0 ? "completed" : "failed",
    remainingCount,
    errorMessage: remainingCount > 0 ? `${remainingCount} private storage object(s) remained after wipe.` : undefined,
  };
}

export async function GET(req: NextRequest) {
  const { user, userId, error: authError } = await getAuthenticatedUser(req);
  if (!user || !userId) {
    return NextResponse.json({ success: false, error: authError || "Unauthorized" }, { status: 401 });
  }
  const rl = await rateLimit(`workspace_wipe_status:${userId}`, 60, 60, { failClosed: true });
  if (!rl.success) {
    const isUnavailable = rl.backend === "fail_closed";
    return NextResponse.json(
      {
        success: false,
        error: isUnavailable
          ? "Rate limiter unavailable."
          : "Too many status requests. Please try again shortly.",
      },
      { status: isUnavailable ? 503 : 429 }
    );
  }
  const operationId = req.nextUrl.searchParams.get("operationId")?.trim() || undefined;
  const state = await loadWipeState(userId, operationId);
  return NextResponse.json({
    success: true,
    operation: state,
  });
}

async function handleWipe(req: NextRequest) {
  const auth = await getAuthenticatedUser(req);
  const { user, userId, error: authError } = auth;
  if (!user || !userId) {
    return NextResponse.json({ success: false, error: authError || "Unauthorized" }, { status: 401 });
  }

  const csrfError = verifyMutationCsrfOrigin(req, userId);
  if (csrfError) {
    return csrfError;
  }

  const { errorResponse: mediaTypeError } = validateMutationContentType(req);
  if (mediaTypeError) {
    return mediaTypeError;
  }

  // Fail-closed distributed rate limiting to prevent abuse or non-distributed bypass
  const rl = await rateLimit(`workspace_wipe:${userId}`, 5, 3600, { failClosed: true });
  if (!rl.success) {
    const isUnavailable = rl.backend === "fail_closed";
    return NextResponse.json(
      {
        success: false,
        error: isUnavailable
          ? "Distributed rate limiter unavailable. Refusing destructive workspace wipe."
          : "Too many reset attempts. Please try again later.",
      },
      { status: isUnavailable ? 503 : 429 }
    );
  }

  try {
    const contentLengthHeader = Number(req.headers.get("content-length") || "0");
    if (Number.isFinite(contentLengthHeader) && contentLengthHeader > 32 * 1024) {
      return NextResponse.json({ success: false, error: "Request payload too large." }, { status: 413 });
    }
    const rawBody = await req.text().catch(() => "");
    if (Buffer.byteLength(rawBody, "utf8") > 32 * 1024) {
      return NextResponse.json({ success: false, error: "Request payload too large." }, { status: 413 });
    }
    let body: unknown = {};
    if (rawBody.trim()) {
      try {
        body = JSON.parse(rawBody);
      } catch {
        return NextResponse.json({ success: false, error: "Malformed JSON request body." }, { status: 400 });
      }
    }
    const parseResult = WipeRequestSchema.safeParse(body);

    if (!parseResult.success) {
      return NextResponse.json(
        {
          success: false,
          error: "Safety verification failed. Please provide confirmation: 'DELETE'.",
          details: parseResult.error.format(),
        },
        { status: 422 }
      );
    }

    // Require recent authentication, signed step-up cookie, or explicit password confirmation
    const stepUpStatus = await evaluateStepUpStatus(req, auth);
    const recentCheck = stepUpStatus.verified ? { isRecent: true } : resolveRecentAuthCheck(auth);
    if (!recentCheck.isRecent) {
      const password = parseResult.data.reauthPassword;
      if (!password || !(await verifyPasswordCredential(user.email, password))) {
        logger.warn("Workspace wipe step-up check failed", "WorkspaceWipe", { userId });
        return NextResponse.json(
          {
            success: false,
            code: "RECENT_AUTH_REQUIRED",
            error: "Recent authentication required before wiping workspace. Please re-authenticate or confirm your password.",
          },
          { status: 403 }
        );
      }
    }
    await recordSecurityEvent({
      userId,
      eventType: "WORKSPACE_WIPE_INITIATED",
      severity: "CRITICAL",
      req,
      metadata: { via: stepUpStatus.verified ? stepUpStatus.via : "password" },
    });

    const headerOpId = req.headers.get("idempotency-key")?.trim();
    const requestedOpId = parseResult.data.operationId || (headerOpId && headerOpId.length <= 128 ? headerOpId : undefined);
    const existingState = await loadWipeState(userId, requestedOpId);

    if (existingState && existingState.status === "COMPLETED" && requestedOpId && existingState.operationId === requestedOpId) {
      return NextResponse.json({
        success: true,
        idempotentReplay: true,
        operationId: existingState.operationId,
        message: "Workspace wipe already completed for this operation.",
        timestamp: existingState.completedAt || existingState.updatedAt,
        stages: existingState.stages,
        completionReport: existingState.completionReport,
        verifiedEmptyTables: existingState.completionReport?.verifiedEmptyTables ?? VERIFICATION_TABLES.length,
        skippedOptionalTables: existingState.completionReport?.skippedOptionalTables ?? [],
      });
    }

    const isReconcileResume = Boolean(
      existingState && existingState.status !== "COMPLETED" && (!requestedOpId || existingState.operationId === requestedOpId)
    );
    const state: WipeOperationState = isReconcileResume
      ? {
          ...existingState!,
          status: "RECONCILING",
          failedStage: null,
          errorMessage: null,
        }
      : {
          operationId: requestedOpId || crypto.randomUUID(),
          userId,
          status: "IN_PROGRESS",
          startedAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
          completedAt: null,
          failedStage: null,
          retryable: true,
          stages: defaultStages(),
          gmailRevokedCount: 0,
          storageRemovedCount: 0,
        };

    logger.warn(`[Audit Trail] User ${userId} initiated workspace wipe (op=${state.operationId}, resume=${isReconcileResume})`, "WorkspaceWipe");
    await saveWipeState(state);

    const failStage = async (
      stage: keyof WipeOperationStages,
      message: string,
      status = 500,
      extra?: Record<string, unknown>
    ) => {
      state.stages[stage] = "failed";
      state.status = "FAILED";
      state.failedStage = stage;
      state.retryable = true;
      state.errorMessage = message;
      await saveWipeState(state);
      return NextResponse.json(
        {
          success: false,
          operationId: state.operationId,
          failedStage: stage,
          retryable: true,
          stages: state.stages,
          error: message,
          ...(extra || {}),
        },
        { status }
      );
    };

    // Stage 1: Best-effort revoke external OAuth grants (idempotent)
    if (state.stages.revoke_integrations !== "completed") {
      try {
        const revokeRes = await bestEffortRevokeExternalIntegrations(userId);
        state.gmailRevokedCount = revokeRes?.gmailRevoked ?? 0;
        state.stages.revoke_integrations = "completed";
        await saveWipeState(state);
      } catch (revokeErr) {
        logger.warn("Best-effort integration revocation warning", "WorkspaceWipe", {
          userId,
          operationId: state.operationId,
          error: revokeErr instanceof Error ? revokeErr.message : String(revokeErr),
        });
        state.stages.revoke_integrations = "skipped";
        await saveWipeState(state);
      }
    }

    // Stage 2: Authoritative single-transaction PostgreSQL wipe (idempotent)
    let rpcData: Record<string, unknown> | null = state.rpcDetails ?? null;
    if (state.stages.wipe_database !== "completed") {
      const { data, error: rpcError } = await supabaseAdmin.rpc("fn_wipe_user_data", {
        p_user_id: userId,
      });

      if (rpcError) {
        logger.error("Authoritative fn_wipe_user_data RPC failed", "WorkspaceWipe", rpcError, {
          userId,
          operationId: state.operationId,
        });
        return failStage("wipe_database", safeServerErrorMessage(rpcError, "Workspace wipe failed atomically."));
      }

      const wipeOk = Boolean(data && (data.success === true || data.status === "success"));
      if (!wipeOk) {
        logger.error("fn_wipe_user_data returned unsuccessful payload", "WorkspaceWipe", undefined, {
          userId,
          operationId: state.operationId,
          rpcData: data,
        });
        return failStage("wipe_database", "Workspace wipe RPC did not confirm completion.");
      }

      rpcData = data as Record<string, unknown>;
      state.rpcDetails = rpcData;
      state.stages.wipe_database = "completed";
      await saveWipeState(state);
    }

    // Stage 3: Purge private vault storage (idempotent)
    if (state.stages.purge_storage !== "completed" && state.stages.purge_storage !== "skipped") {
      const storagePurge = await purgeUserVaultBucket(userId);
      if (storagePurge.status === "failed") {
        return failStage(
          "purge_storage",
          storagePurge.errorMessage || "Failed to purge private vault storage during workspace wipe."
        );
      }
      state.storageRemovedCount = storagePurge.removedCount;
      state.stages.purge_storage = storagePurge.status;
      await saveWipeState(state);
    }

    // Stage 4: Verify zero remaining storage objects
    const storageCheck = await verifyStorageEmpty(userId);
    if (!storageCheck.verified || storageCheck.status === "failed") {
      return failStage(
        "verify_storage",
        storageCheck.errorMessage || "Private vault storage verification failed after wipe."
      );
    }
    state.stages.verify_storage = storageCheck.status;
    await saveWipeState(state);

    // Stage 5: Post-wipe verification across all user-owned tables + accounts + user_settings
    const verificationResults = await Promise.all(
      VERIFICATION_TABLES.map(async (table) => {
        const res = await supabaseAdmin
          .from(table)
          .select("id", { count: "exact", head: true })
          .eq("user_id", userId);
        return { table, count: res?.count ?? 0, error: res?.error ?? null };
      })
    );

    const remainingData: Array<{ table: string; remainingRows: number }> = verificationResults
      .filter((r) => !r.error && r.count > 0)
      .map((r) => ({ table: r.table, remainingRows: r.count }));

    const verificationErrors: Array<{ table: string; error: string }> = verificationResults
      .filter((r) => Boolean(r.error) && !isMissingRelationError(r.error))
      .map((r) => ({
        table: r.table,
        error: safeServerErrorMessage(r.error, "Verification query failed"),
      }));

    const skippedOptionalTables = verificationResults
      .filter((r) => Boolean(r.error) && isMissingRelationError(r.error))
      .map((r) => r.table);

    const accCheck = await supabaseAdmin
      .from("accounts")
      .select("id, name, balance, last_four")
      .eq("user_id", userId);
    if (accCheck?.error && !isMissingRelationError(accCheck.error)) {
      verificationErrors.push({
        table: "accounts",
        error: safeServerErrorMessage(accCheck.error, "Verification query failed"),
      });
    } else if (Array.isArray(accCheck?.data)) {
      const leftoverAccounts = accCheck.data.filter(
        (a: { id?: string; name?: string; last_four?: string | null; balance?: number }) =>
          a.id !== "00000000-0000-0000-0000-000000000001" &&
          a.last_four !== "CASH" &&
          String(a.name || "").toLowerCase() !== "cash in hand"
      );
      const nonZeroCash = accCheck.data.filter(
        (a: { id?: string; name?: string; last_four?: string | null; balance?: number }) =>
          (a.id === "00000000-0000-0000-0000-000000000001" ||
            a.last_four === "CASH" ||
            String(a.name || "").toLowerCase() === "cash in hand") &&
          Math.abs(Number(a.balance || 0)) > 0.001
      );
      if (leftoverAccounts.length > 0 || nonZeroCash.length > 0) {
        remainingData.push({
          table: "accounts",
          remainingRows: leftoverAccounts.length + nonZeroCash.length,
        });
      }
    }

    const settingsCheck = await supabaseAdmin
      .from("user_settings")
      .select("*")
      .eq("id", userId)
      .maybeSingle();
    if (settingsCheck?.error && !isMissingRelationError(settingsCheck.error)) {
      verificationErrors.push({
        table: "user_settings",
        error: safeServerErrorMessage(settingsCheck.error, "Verification query failed"),
      });
    } else if (settingsCheck?.data) {
      const s = settingsCheck.data as {
        telegram_chat_id?: string | null;
        telegram_link_token?: string | null;
        telegram_link_token_hash?: string | null;
        telegram_link_token_expires_at?: string | null;
        tax_rule_overrides?: Record<string, unknown> | null;
        tax_regime_assumptions?: Record<string, unknown> | null;
        retirement_assumptions?: Record<string, unknown> | null;
      };
      const hasLeftoverSettings =
        Boolean(s.telegram_chat_id) ||
        Boolean(s.telegram_link_token) ||
        Boolean(s.telegram_link_token_hash) ||
        Boolean(s.telegram_link_token_expires_at) ||
        Boolean(s.tax_rule_overrides && Object.keys(s.tax_rule_overrides).length > 0) ||
        Boolean(s.tax_regime_assumptions && Object.keys(s.tax_regime_assumptions).length > 0) ||
        Boolean(s.retirement_assumptions && Object.keys(s.retirement_assumptions).length > 0);
      if (hasLeftoverSettings) {
        remainingData.push({ table: "user_settings", remainingRows: 1 });
      }
    }

    const verifiedEmptyTables = VERIFICATION_TABLES.length - skippedOptionalTables.length;

    if (remainingData.length > 0 || verificationErrors.length > 0) {
      logger.error("Post-wipe verification detected leftover rows or query failures", "WorkspaceWipe", undefined, {
        userId,
        operationId: state.operationId,
        remainingData,
        verificationErrors,
      });
      return failStage(
        "verify_database",
        "Workspace wipe verification failed: residual records or verification errors detected.",
        500,
        { remainingData, verificationErrors }
      );
    }
    state.stages.verify_database = "completed";
    await saveWipeState(state);

    // Stage 6: Purge all distributed Redis cache tiers, email alert lists & revoke personal MCP tokens
    let cacheResult: { mcpRevoked: string; cachePurged: string } = {
      mcpRevoked: "skipped",
      cachePurged: "skipped",
    };
    try {
      cacheResult = await verifyAndPurgeUserCaches(userId);
      state.stages.purge_caches_and_mcp = "completed";
    } catch (cacheErr) {
      const errMsg = cacheErr instanceof Error ? cacheErr.message : String(cacheErr);
      logger.error("[Master Wipe] Cache/MCP purge failed", "WorkspaceWipe", cacheErr, {
        userId,
        operationId: state.operationId,
        error: errMsg,
      });
      return failStage(
        "purge_caches_and_mcp",
        "Workspace wipe incomplete: failed to purge distributed caches or revoke integration tokens."
      );
    }

    const completedAt = new Date().toISOString();
    const completionReport = {
      operationId: state.operationId,
      completedAt,
      verifiedEmptyTables,
      skippedOptionalTables,
      storageRemainingCount: storageCheck.remainingCount,
      mcpRevoked: cacheResult.mcpRevoked,
      cachePurged: cacheResult.cachePurged,
      preservedAuditTables: ["transaction_revisions", "workspace_wipe_operations"],
      stages: { ...state.stages },
    };

    state.status = "COMPLETED";
    state.completedAt = completedAt;
    state.failedStage = null;
    state.retryable = false;
    state.completionReport = completionReport;
    await saveWipeState(state);

    return NextResponse.json({
      success: true,
      operationId: state.operationId,
      resumedFromCheckpoint: isReconcileResume,
      message: "Workspace and entire data successfully wiped. Default liquid account reset to zero.",
      timestamp: completedAt,
      details: rpcData,
      stages: state.stages,
      completionReport,
      verifiedEmptyTables,
      skippedOptionalTables,
    });
  } catch (err: unknown) {
    const msg =
      isProductionOrPreviewEnv()
        ? "Failed to wipe workspace data"
        : err instanceof Error
          ? err.message
          : "Failed to wipe workspace data";
    logger.error("[Master Wipe] Error", "WorkspaceWipe", err);
    return NextResponse.json({ success: false, error: msg }, { status: 500 });
  }
}

export async function POST(req: NextRequest) {
  return handleWipe(req);
}

export async function DELETE(req: NextRequest) {
  return handleWipe(req);
}
