import { NextRequest, NextResponse } from "next/server";
import { getAuthenticatedUser } from "@/utils/auth";
import { supabaseAdmin } from "@/utils/supabase/admin";
import { invalidateCachedData, getUserCacheKey, CACHE_KEYS } from "@/utils/redis";
import { rateLimit } from "@/utils/rateLimit";
import { logger } from "@/utils/logger";
import { z } from "zod";

const WipeRequestSchema = z.object({
  confirmation: z.string().refine((val) => ["DELETE", "WIPE"].includes(val.trim().toUpperCase()), {
    message: "Confirmation phrase must be DELETE or WIPE",
  }),
});

const VERIFICATION_TABLES = [
  "bank_statements",
  "canonical_transactions",
  "expenses",
  "income",
  "transfers",
  "gmail_integrations",
  "zerodha_integrations",
  "binance_integrations",
  "statement_password_hints",
  "automation_jobs",
  "net_worth_snapshots",
  "user_classification_rules",
] as const;

async function handleWipe(req: NextRequest) {
  const { user, userId, error: authError } = await getAuthenticatedUser(req);
  if (!user || !userId) {
    return NextResponse.json({ success: false, error: authError || "Unauthorized" }, { status: 401 });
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

    // 1. Authoritative single-transaction PostgreSQL wipe (no silent partial JS fallback)
    const { data: rpcData, error: rpcError } = await supabaseAdmin.rpc("fn_wipe_user_data", {
      p_user_id: userId,
    });

    if (rpcError) {
      logger.error("Authoritative fn_wipe_user_data RPC failed", "WorkspaceWipe", rpcError, { userId });
      return NextResponse.json(
        {
          success: false,
          error: `Workspace wipe failed atomically: ${rpcError.message}`,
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

    // 2. Post-wipe verification query across critical user tables
    const verificationResults = await Promise.all(
      VERIFICATION_TABLES.map(async (table) => {
        const { count, error } = await supabaseAdmin
          .from(table)
          .select("id", { count: "exact", head: true })
          .eq("user_id", userId);
        return { table, count: count ?? 0, error };
      })
    );

    const remainingData = verificationResults
      .filter((r) => !r.error && r.count > 0)
      .map((r) => ({ table: r.table, remainingRows: r.count }));

    const verificationErrors = verificationResults
      .filter((r) => Boolean(r.error))
      .map((r) => ({ table: r.table, error: r.error!.message }));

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

    // 3. Purge all distributed Redis cache tiers for this user
    try {
      await invalidateCachedData([
        getUserCacheKey(userId, CACHE_KEYS.ACCOUNTS),
        getUserCacheKey(userId, CACHE_KEYS.INCOME),
        getUserCacheKey(userId, CACHE_KEYS.EXPENSES),
        getUserCacheKey(userId, CACHE_KEYS.TRANSFERS),
        getUserCacheKey(userId, CACHE_KEYS.SETTINGS),
        getUserCacheKey(userId, CACHE_KEYS.PORTFOLIO),
        getUserCacheKey(userId, CACHE_KEYS.LEDGER),
        getUserCacheKey(userId, CACHE_KEYS.BUDGETS),
        getUserCacheKey(userId, CACHE_KEYS.FAMILY_MEMBERS),
        getUserCacheKey(userId, CACHE_KEYS.FAMILY_RESPONSIBILITIES),
        getUserCacheKey(userId, CACHE_KEYS.STOCKS),
        getUserCacheKey(userId, CACHE_KEYS.MUTUAL_FUNDS),
        getUserCacheKey(userId, CACHE_KEYS.BONDS),
        getUserCacheKey(userId, CACHE_KEYS.BULLION),
        getUserCacheKey(userId, CACHE_KEYS.GOALS),
        getUserCacheKey(userId, CACHE_KEYS.ZERODHA),
        getUserCacheKey(userId, CACHE_KEYS.TELEGRAM),
        getUserCacheKey(userId, "crypto"),
        getUserCacheKey(userId, "fno"),
      ]);
    } catch (cacheErr) {
      logger.warn("[Master Wipe] Cache purge non-blocking error", "WorkspaceWipe", {
        error: String(cacheErr),
      });
    }

    return NextResponse.json({
      success: true,
      message: "Workspace and entire data successfully wiped. Default liquid account reset to zero.",
      timestamp: new Date().toISOString(),
      details: rpcData,
      verifiedEmptyTables: VERIFICATION_TABLES.length,
    });
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : "Failed to wipe workspace data";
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
