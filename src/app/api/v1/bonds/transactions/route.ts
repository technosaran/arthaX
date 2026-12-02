import { NextRequest, NextResponse } from "next/server";
import { getAuthenticatedUser } from "@/utils/auth";
import { supabaseAdmin } from "@/utils/supabase/admin";
import { apiUnauthorized, apiError, apiSuccess, apiRateLimited, extractRequestId } from "@/utils/apiResponse";
import { invalidateCachedData, getUserCacheKey, CACHE_KEYS } from "@/utils/redis";
import { invalidateUserCaches } from "@/lib/backend/cacheInvalidation";
import { rateLimit } from "@/utils/rateLimit";
import { apiRateLimitFailure } from "@/lib/backend/rateLimitResponse";
import { isValidUuid } from "@/lib/backend/queryParams";
import { verifyUserAccountOwnership } from "@/lib/backend/accountOwnership";
import { logger } from "@/utils/logger";
import { z } from "zod";

const RecordTransactionSchema = z.object({
  holding_id: z.string().uuid("Invalid bond holding ID"),
  type: z.enum(["BUY", "SELL", "COUPON_PAYOUT", "MATURITY_REDEMPTION"]),
  quantity: z.number().positive().default(1),
  price: z.number().nonnegative().default(0),
  amount: z.number().positive("Amount must be greater than 0"),
  platform: z.enum(["INDIABONDS", "GOLDENPI", "ZERODHA", "WINT_WEALTH", "OTHER"]).default("INDIABONDS"),
  demat_account_id: z.string().uuid().optional().nullable(),
  transaction_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).default(() => new Date().toISOString().split("T")[0]),
  notes: z.string().max(500).optional().nullable(),
  auto_advance_next_coupon: z.boolean().default(true),
});

// GET: Fetch transactions with optional holding_id filter
export async function GET(req: NextRequest) {
  const requestId = extractRequestId(req);
  const { user, userId, error: authError } = await getAuthenticatedUser(req);

  if (!user || !userId) {
    return apiUnauthorized(authError || "Unauthorized", req);
  }

  const rl = await rateLimit(`bond_tx_get:${userId}`, 120, 60);
  if (!rl.success) {
    return apiRateLimited("Rate limit exceeded. Please wait before retrying.", req);
  }

  try {
    const { searchParams } = new URL(req.url);
    const holdingId = searchParams.get("holding_id");

    if (holdingId && !isValidUuid(holdingId)) {
      return apiError("Invalid holding_id format", "BAD_REQUEST", 400, undefined, req);
    }

    let query = supabaseAdmin
      .from("bond_transactions")
      .select("*, bond_holdings(name, isin, issuer_name, coupon_rate, platform)")
      .eq("user_id", userId)
      .order("transaction_date", { ascending: false });

    if (holdingId) {
      query = query.eq("holding_id", holdingId);
    }

    const { data, error } = await query;

    if (error) {
      logger.error("Failed to fetch bond transactions", "BondTransactions", error);
      return apiError("Failed to fetch bond transactions", "INTERNAL_SERVER_ERROR", 500, undefined, req);
    }

    return NextResponse.json({ success: true, transactions: data || [] }, { headers: { "X-Request-Id": requestId } });
  } catch (err) {
    logger.error("Exception fetching bond transactions", "BondTransactions", err);
    return apiError("Failed to fetch bond transactions", "INTERNAL_SERVER_ERROR", 500, undefined, req);
  }
}

// POST: Record a new transaction (Buy, Sell, Coupon Interest Received, or Maturity Redemption)
export async function POST(req: NextRequest) {
  const { user, userId, error: authError } = await getAuthenticatedUser(req);

  if (!user || !userId) {
    return apiUnauthorized(authError || "Unauthorized", req);
  }

  const rl = await rateLimit(`bond_tx_post:${userId}`, 60, 60, { failClosed: true });
  if (!rl.success) {
    return apiRateLimitFailure(rl, "Rate limit exceeded. Please wait before retrying.", req);
  }

  try {
    const body = await req.json();
    const parsed = RecordTransactionSchema.safeParse(body);

    if (!parsed.success) {
      return apiError(parsed.error.issues[0]?.message || "Validation failed", "BAD_REQUEST", 400, undefined, req);
    }

    const {
      holding_id,
      type,
      quantity,
      price,
      amount,
      platform,
      demat_account_id,
      transaction_date,
      notes,
      auto_advance_next_coupon,
    } = parsed.data;

    if (demat_account_id) {
      const own = await verifyUserAccountOwnership(userId, demat_account_id);
      if (!own.valid) {
        return apiError(own.message || "Forbidden demat_account_id", "FORBIDDEN", own.reason === "DATABASE_ERROR" ? 500 : 403, undefined, req);
      }
    }

    // Verify holding exists
    const { data: holding, error: holdErr } = await supabaseAdmin
      .from("bond_holdings")
      .select("*")
      .eq("id", holding_id)
      .eq("user_id", userId)
      .single();

    if (holdErr || !holding) {
      return apiError("Bond holding not found", "NOT_FOUND", 404, undefined, req);
    }

    // Validate SELL / MATURITY_REDEMPTION quantity BEFORE writing transaction row (prevents phantom sell logs)
    const currentQty = Number(holding.quantity) || 0;
    if ((type === "SELL" || type === "MATURITY_REDEMPTION") && quantity > currentQty) {
      return apiError(
        `Cannot sell ${quantity} bonds. Current holding has only ${currentQty} units.`,
        "BAD_REQUEST",
        400,
        undefined,
        req
      );
    }

    // Insert transaction
    const { data: tx, error: txErr } = await supabaseAdmin
      .from("bond_transactions")
      .insert({
        user_id: userId,
        holding_id,
        isin: holding.isin,
        type,
        quantity,
        price,
        amount,
        platform: platform || holding.platform,
        demat_account_id: demat_account_id || holding.demat_account_id,
        transaction_date,
        notes,
      })
      .select()
      .single();

    if (txErr) {
      logger.error("Failed to insert bond transaction", "BondTransactions", txErr);
      return apiError("Failed to record bond transaction", "INTERNAL_SERVER_ERROR", 500, undefined, req);
    }

    // If Coupon Payout and auto_advance_next_coupon is true, calculate next coupon date in UTC with month-end clamping
    if (type === "COUPON_PAYOUT" && auto_advance_next_coupon && holding.next_coupon_date) {
      const isoMatch = String(holding.next_coupon_date).match(/^(\d{4})-(\d{2})-(\d{2})/);
      if (isoMatch) {
        const y = Number(isoMatch[1]);
        const m = Number(isoMatch[2]) - 1;
        const d = Number(isoMatch[3]);
        const freq = holding.coupon_frequency;
        const addMonths =
          freq === "MONTHLY" ? 1 : freq === "QUARTERLY" ? 3 : freq === "SEMI_ANNUAL" ? 6 : freq === "ANNUAL" ? 12 : 0;

        if (addMonths > 0) {
          const totalMonths = y * 12 + m + addMonths;
          const nextY = Math.floor(totalMonths / 12);
          const nextM = totalMonths % 12;
          const daysInTargetMonth = new Date(Date.UTC(nextY, nextM + 1, 0)).getUTCDate();
          const clampedDay = Math.min(d, daysInTargetMonth);
          const nextIso = `${String(nextY).padStart(4, "0")}-${String(nextM + 1).padStart(2, "0")}-${String(clampedDay).padStart(2, "0")}`;

          await supabaseAdmin
            .from("bond_holdings")
            .update({
              next_coupon_date: nextIso,
              updated_at: new Date().toISOString(),
            })
            .eq("id", holding_id)
            .eq("user_id", userId);
        }
      }
    }

    // If BUY, update holding quantity & weighted avg_buy_price / invested_amount
    if (type === "BUY") {
      const newQty = currentQty + quantity;
      const prevInvested = Number(holding.invested_amount ?? currentQty * (Number(holding.avg_buy_price) || 0));
      const txTotal = amount ?? quantity * (price ?? Number(holding.avg_buy_price) ?? 0);
      const newInvested = Math.round((prevInvested + txTotal) * 100) / 100;
      const newAvgPrice = newQty > 0 ? Math.round((newInvested / newQty) * 100) / 100 : Number(holding.avg_buy_price) || 0;

      const { error: buyUpdErr } = await supabaseAdmin
        .from("bond_holdings")
        .update({
          quantity: newQty,
          invested_amount: newInvested,
          avg_buy_price: newAvgPrice,
          updated_at: new Date().toISOString(),
        })
        .eq("id", holding_id)
        .eq("user_id", userId);

      if (buyUpdErr) {
        await supabaseAdmin.from("bond_transactions").delete().eq("id", tx.id).eq("user_id", userId);
        return apiError("Failed to update bond holding after purchase.", "INTERNAL_SERVER_ERROR", 500, undefined, req);
      }
    }

    // If SELL or MATURITY_REDEMPTION, update remaining holding quantity with optimistic concurrency check
    if (type === "SELL" || type === "MATURITY_REDEMPTION") {
      const remainingQty = currentQty - quantity;
      const newInvested = remainingQty * (Number(holding.avg_buy_price) || 0);

      if (remainingQty <= 0) {
        const delBase = supabaseAdmin
          .from("bond_holdings")
          .delete()
          .eq("id", holding_id)
          .eq("user_id", userId)
          .eq("quantity", holding.quantity)
          .select("id");
        if (typeof (delBase as { maybeSingle?: unknown }).maybeSingle === "function") {
          const { data: delRes, error: delErr } = await (delBase as unknown as {
            maybeSingle: () => Promise<{ data: unknown; error: { message?: string } | null }>;
          }).maybeSingle();
          if (delErr || !delRes) {
            await supabaseAdmin.from("bond_transactions").delete().eq("id", tx.id).eq("user_id", userId);
            return apiError("Concurrent bond holding update detected. Please retry.", "CONFLICT", 409, undefined, req);
          }
        } else {
          const { error: delErr } = await delBase;
          if (delErr) {
            await supabaseAdmin.from("bond_transactions").delete().eq("id", tx.id).eq("user_id", userId);
            return apiError(delErr.message || "Failed to delete bond holding.", "INTERNAL_SERVER_ERROR", 500, undefined, req);
          }
        }
      } else {
        const updBase = supabaseAdmin
          .from("bond_holdings")
          .update({
            quantity: remainingQty,
            invested_amount: Math.round(newInvested * 100) / 100,
            updated_at: new Date().toISOString(),
          })
          .eq("id", holding_id)
          .eq("user_id", userId)
          .eq("quantity", holding.quantity)
          .select("id");
        if (typeof (updBase as { maybeSingle?: unknown }).maybeSingle === "function") {
          const { data: updRes, error: updErr } = await (updBase as unknown as {
            maybeSingle: () => Promise<{ data: unknown; error: { message?: string } | null }>;
          }).maybeSingle();
          if (updErr || !updRes) {
            await supabaseAdmin.from("bond_transactions").delete().eq("id", tx.id).eq("user_id", userId);
            return apiError("Concurrent bond holding update detected. Please retry.", "CONFLICT", 409, undefined, req);
          }
        } else {
          const { error: updErr } = await updBase;
          if (updErr) {
            await supabaseAdmin.from("bond_transactions").delete().eq("id", tx.id).eq("user_id", userId);
            return apiError(updErr.message || "Failed to update bond holding.", "INTERNAL_SERVER_ERROR", 500, undefined, req);
          }
        }
      }
    }

    try {
      await Promise.allSettled([
        invalidateCachedData(getUserCacheKey(userId, CACHE_KEYS.BONDS)),
        invalidateCachedData(getUserCacheKey(userId, CACHE_KEYS.PORTFOLIO)),
        invalidateUserCaches(userId, ["ANALYTICS"]),
      ]);
    } catch {}

    return apiSuccess({ message: "Transaction recorded successfully", transaction: tx }, undefined, 201, req);
  } catch (err) {
    logger.error("Exception recording bond transaction", "BondTransactions", err);
    return apiError("Failed to record bond transaction", "INTERNAL_SERVER_ERROR", 500, undefined, req);
  }
}
