import { NextRequest, NextResponse } from "next/server";
import { getAuthenticatedUser } from "@/utils/auth";
import { supabaseAdmin } from "@/utils/supabase/admin";
import { bestEffortRevokeExternalIntegrations, purgeUserVaultBucket, verifyAndPurgeUserCaches } from "@/lib/backend/storageCleanup";
import { rateLimit } from "@/utils/rateLimit";
import { safeServerErrorMessage } from "@/utils/apiResponse";
import { isProductionOrPreviewEnv } from "@/utils/crypto";
import { verifyMutationCsrfOrigin, validateMutationContentType } from "@/lib/backend/requestSecurity";
import { logger } from "@/utils/logger";
import { isMissingRelationError } from "@/utils/supabaseErrors";
import { z } from "zod";

const WipeRequestSchema = z.object({
  confirmation: z.string().refine((val) => ["DELETE", "WIPE"].includes(val.trim().toUpperCase()), {
    message: "Confirmation phrase must be DELETE or WIPE",
  }),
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

async function handleWipe(req: NextRequest) {
  const { user, userId, error: authError } = await getAuthenticatedUser(req);
  if (!user || !userId) {
    return NextResponse.json({ success: false, error: authError || "Unauthorized" }, { status: 401 });
  }

  const csrfError = verifyMutationCsrfOrigin(req, userId);
  if (csrfError) {
    return csrfError;
  }

  if (req.method === "POST") {
    const { errorResponse: mediaTypeError } = validateMutationContentType(req);
    if (mediaTypeError) {
      return mediaTypeError;
    }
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

  logger.warn(`[Audit Trail] User ${userId} initiated workspace wipe`, "WorkspaceWipe");

  try {
    const body = await req.json().catch(() => ({}));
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

    await bestEffortRevokeExternalIntegrations(userId);
    const storagePurge = await purgeUserVaultBucket(userId);
    if (storagePurge.status === "failed") {
      return NextResponse.json(
        {
          success: false,
          error: storagePurge.errorMessage || "Failed to purge private vault storage during workspace wipe.",
        },
        { status: 500 }
      );
    }

    // 1. Authoritative single-transaction PostgreSQL wipe (no silent partial JS fallback)
    const { data: rpcData, error: rpcError } = await supabaseAdmin.rpc("fn_wipe_user_data", {
      p_user_id: userId,
    });

    if (rpcError) {
      logger.error("Authoritative fn_wipe_user_data RPC failed", "WorkspaceWipe", rpcError, { userId });
      return NextResponse.json(
        {
          success: false,
          error: safeServerErrorMessage(rpcError, "Workspace wipe failed atomically."),
        },
        { status: 500 }
      );
    }

    const wipeOk = Boolean(rpcData && (rpcData.success === true || rpcData.status === "success"));
    if (!wipeOk) {
      logger.error("fn_wipe_user_data returned unsuccessful payload", "WorkspaceWipe", undefined, {
        userId,
        rpcData,
      });
      return NextResponse.json(
        {
          success: false,
          error: "Workspace wipe RPC did not confirm completion.",
        },
        { status: 500 }
      );
    }

    // 2. Post-wipe verification query across all user-owned tables + accounts + user_settings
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

    // Verify accounts contain only Cash in Hand reset to 0.00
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

    // Verify user_settings integration & assumption fields were reset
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
        tax_rule_overrides?: Record<string, unknown> | null;
        tax_regime_assumptions?: Record<string, unknown> | null;
        retirement_assumptions?: Record<string, unknown> | null;
      };
      const hasLeftoverSettings =
        Boolean(s.telegram_chat_id) ||
        Boolean(s.telegram_link_token) ||
        Boolean(s.tax_rule_overrides && Object.keys(s.tax_rule_overrides).length > 0) ||
        Boolean(s.tax_regime_assumptions && Object.keys(s.tax_regime_assumptions).length > 0) ||
        Boolean(s.retirement_assumptions && Object.keys(s.retirement_assumptions).length > 0);
      if (hasLeftoverSettings) {
        remainingData.push({ table: "user_settings", remainingRows: 1 });
      }
    }

    const verifiedEmptyTables =
      VERIFICATION_TABLES.length - skippedOptionalTables.length;

    if (remainingData.length > 0 || verificationErrors.length > 0) {
      logger.error("Post-wipe verification detected leftover rows or query failures", "WorkspaceWipe", undefined, {
        userId,
        remainingData,
        verificationErrors,
      });
      return NextResponse.json(
        {
          success: false,
          error: "Workspace wipe verification failed: residual records or verification errors detected.",
          remainingData,
          verificationErrors,
        },
        { status: 500 }
      );
    }

    // 3. Purge all distributed Redis cache tiers, email alert lists & revoke personal MCP tokens
    try {
      await verifyAndPurgeUserCaches(userId);
    } catch (cacheErr) {
      const errMsg = cacheErr instanceof Error ? cacheErr.message : String(cacheErr);
      logger.error("[Master Wipe] Cache/MCP purge failed", "WorkspaceWipe", cacheErr, {
        userId,
        error: errMsg,
      });
      return NextResponse.json(
        {
          success: false,
          error: "Workspace wipe incomplete: failed to purge distributed caches or revoke integration tokens.",
        },
        { status: 500 }
      );
    }

    return NextResponse.json({
      success: true,
      message: "Workspace and entire data successfully wiped. Default liquid account reset to zero.",
      timestamp: new Date().toISOString(),
      details: rpcData,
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
