import { createApiRoute } from "@/lib/backend/routeHandler";
import { NextRequest, NextResponse } from "next/server";
import { getAuthenticatedUser } from "@/utils/auth";
import { supabaseAdmin } from "@/utils/supabase/admin";
import { apiUnauthorized, apiError, extractRequestId, safeServerErrorMessage } from "@/utils/apiResponse";
import { invalidateUserCaches } from "@/lib/backend/cacheInvalidation";
import { parseIntParam } from "@/lib/backend/queryParams";
import { executeOptimisticHoldingWrite, rollbackTransactionRow } from "@/lib/backend/optimisticWrite";
import { getLocalDateString } from "@/utils/monthUtils";
import { isBeforeLaunchCutoff } from "@/utils/launchCutoff";
import { roundMoney, addMoney, subMoney, mulMoney } from "@/utils/money";
import { rateLimit } from "@/utils/rateLimit";
import { apiRateLimitFailure } from "@/lib/backend/rateLimitResponse";
import { verifyMutationCsrfOrigin, validateMutationContentType } from "@/lib/backend/requestSecurity";
import { logger } from "@/utils/logger";
import { z } from "zod";

const TransactionSchema = z.object({
  holding_id: z.string().uuid("Invalid holding ID"),
  metal: z.enum(["GOLD", "SILVER"]),
  type: z.enum(["BUY", "SELL"]),
  weight_grams: z.number().positive("Weight must be greater than 0"),
  price_per_gram: z.number().min(0, "Price per gram must be non-negative"),
  making_charges: z.number().min(0).default(0),
  tax_gst: z.number().min(0).default(0),
  total_amount: z.number().min(0).optional(),
  transaction_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  notes: z.string().max(1000).optional().nullable(),
});

// GET: Fetch bullion transaction history
async function handleGET(req: NextRequest) {
  const requestId = extractRequestId(req);
  const { user, userId, error: authError } = await getAuthenticatedUser(req);

  if (!user || !userId) {
    return apiUnauthorized(authError || "Unauthorized", req);
  }

  const rl = await rateLimit(`bullion_tx_get:${userId}`, 120, 60);
  if (!rl.success) {
    return NextResponse.json(
      { success: false, error: "Too many requests. Please slow down.", requestId },
      { status: 429, headers: { "X-Request-Id": requestId } }
    );
  }

  const { searchParams } = new URL(req.url);
  const limit = parseIntParam(searchParams.get("limit"), 50, 1, 200);

  try {
    const { data, error } = await supabaseAdmin
      .from("bullion_transactions")
      .select("*")
      .eq("user_id", userId)
      .order("transaction_date", { ascending: false })
      .limit(limit);

    if (error) {
      logger.error("Failed to fetch bullion transactions", "BullionTxAPI", { error: error.message });
      return apiError("Failed to fetch bullion transactions.", "INTERNAL_SERVER_ERROR", 500, undefined, req);
    }

    return NextResponse.json(
      { success: true, transactions: data || [] },
      { headers: { "X-Request-Id": requestId } }
    );
  } catch (err) {
    logger.error("Unexpected error fetching bullion transactions", "BullionTxAPI", {
      error: err instanceof Error ? err.message : String(err),
    });
    return apiError("Failed to fetch transactions.", "INTERNAL_SERVER_ERROR", 500, undefined, req);
  }
}

// POST: Record a Buy or Sell transaction against a bullion holding
export async function POST(req: NextRequest) {
  const requestId = extractRequestId(req);
  const { user, userId, error: authError } = await getAuthenticatedUser(req);

  if (!user || !userId) {
    return apiUnauthorized(authError || "Unauthorized", req);
  }

  const csrfError = verifyMutationCsrfOrigin(req, userId);
  if (csrfError) {
    return csrfError;
  }
  const { errorResponse: mediaTypeError } = validateMutationContentType(req);
  if (mediaTypeError) {
    return mediaTypeError;
  }

  const rl = await rateLimit(`bullion_tx_post:${userId}`, 30, 60, { failClosed: true });
  if (!rl.success) {
    return apiRateLimitFailure(rl, "Too many requests. Please slow down.", req);
  }

  try {
    let body: unknown;
    try {
      body = await req.json();
    } catch {
      return apiError("Malformed JSON request body", "BAD_REQUEST", 400, undefined, req);
    }
    const parsed = TransactionSchema.safeParse(body);

    if (!parsed.success) {
      return NextResponse.json(
        {
          success: false,
          error: parsed.error.issues[0]?.message || "Invalid transaction input",
          issues: parsed.error.issues,
        },
        { status: 400, headers: { "X-Request-Id": requestId } }
      );
    }

    const tx = parsed.data;

    // Verify holding exists and belongs to user
    const { data: holding, error: holdingError } = await supabaseAdmin
      .from("bullion_holdings")
      .select("*")
      .eq("id", tx.holding_id)
      .eq("user_id", userId)
      .single();

    if (holdingError || !holding) {
      return apiError("Holding not found or access denied", "NOT_FOUND", 404, undefined, req);
    }

    if (holding.metal && tx.metal && String(holding.metal).toUpperCase() !== String(tx.metal).toUpperCase()) {
      return apiError(
        `Metal mismatch: transaction is ${tx.metal} but holding is ${holding.metal}.`,
        "BAD_REQUEST",
        400,
        undefined,
        req
      );
    }

    const grossTradeValue = mulMoney(tx.weight_grams, tx.price_per_gram);
    const calculatedTotal =
      tx.total_amount !== undefined
        ? roundMoney(tx.total_amount)
        : tx.type === "SELL"
          ? roundMoney(Math.max(0, subMoney(subMoney(grossTradeValue, tx.making_charges), tx.tax_gst)))
          : roundMoney(addMoney(addMoney(grossTradeValue, tx.making_charges), tx.tax_gst));

    const txDate = tx.transaction_date || getLocalDateString(new Date(), "Asia/Kolkata");
    if (isBeforeLaunchCutoff(txDate)) {
      return apiError("Bullion transactions prior to January 1, 2027 are not permitted (live launch cutoff).", "BAD_REQUEST", 400, undefined, req);
    }

    if (tx.type === "SELL") {
      const currentTotalWeight = mulMoney(holding.weight_grams, holding.quantity || 1);
      if (tx.weight_grams > currentTotalWeight) {
        return NextResponse.json(
          {
            success: false,
            error: `Cannot sell ${tx.weight_grams}g. Current total holding is only ${currentTotalWeight}g.`,
          },
          { status: 400, headers: { "X-Request-Id": requestId } }
        );
      }

      // Record transaction
      const { data: createdTx, error: txError } = await supabaseAdmin
        .from("bullion_transactions")
        .insert({
          user_id: userId,
          holding_id: holding.id,
          metal: tx.metal,
          type: "SELL",
          weight_grams: tx.weight_grams,
          price_per_gram: tx.price_per_gram,
          making_charges: tx.making_charges,
          tax_gst: tx.tax_gst,
          total_amount: calculatedTotal,
          transaction_date: txDate,
          notes: tx.notes || `Sold ${tx.weight_grams}g of ${holding.name}`,
        })
        .select()
        .single();

      if (txError) {
        logger.error("Failed inserting bullion transaction", "BullionTxAPI", txError, { userId });
        return apiError(safeServerErrorMessage(txError, "Failed to record bullion transaction."), "INTERNAL_SERVER_ERROR", 500, undefined, req);
      }

      // Update remaining weight with optimistic concurrency guard
      const remainingWeight = +(currentTotalWeight - tx.weight_grams).toFixed(4);
      if (remainingWeight <= 0.001) {
        const { conflict, error: delErr } = await executeOptimisticHoldingWrite(
          supabaseAdmin
            .from("bullion_holdings")
            .delete()
            .eq("id", holding.id)
            .eq("user_id", userId)
            .eq("weight_grams", holding.weight_grams)
            .eq("quantity", holding.quantity)
            .eq("total_buy_price", holding.total_buy_price)
        );
        if (conflict) {
          await rollbackTransactionRow("bullion_transactions", createdTx.id, userId);
          return apiError("Concurrent bullion holding update detected. Please retry.", "CONFLICT", 409, undefined, req);
        }
        if (delErr) {
          await rollbackTransactionRow("bullion_transactions", createdTx.id, userId);
          return apiError(safeServerErrorMessage(delErr, "Failed to delete holding."), "INTERNAL_SERVER_ERROR", 500, undefined, req);
        }
      } else {
        const fractionRemaining = remainingWeight / currentTotalWeight;
        const remainingBuyPrice = roundMoney(holding.total_buy_price * fractionRemaining);
        const origQty = Number(holding.quantity) || 1;
        const nextQty = Math.max(1, Math.round(origQty * fractionRemaining));
        const perUnitWeight = +(remainingWeight / nextQty).toFixed(4);

        const { conflict, error: updErr } = await executeOptimisticHoldingWrite(
          supabaseAdmin
            .from("bullion_holdings")
            .update({
              weight_grams: perUnitWeight,
              quantity: nextQty,
              total_buy_price: remainingBuyPrice,
              updated_at: new Date().toISOString(),
            })
            .eq("id", holding.id)
            .eq("user_id", userId)
            .eq("weight_grams", holding.weight_grams)
            .eq("quantity", holding.quantity)
            .eq("total_buy_price", holding.total_buy_price)
        );
        if (conflict) {
          await rollbackTransactionRow("bullion_transactions", createdTx.id, userId);
          return apiError("Concurrent bullion holding update detected. Please retry.", "CONFLICT", 409, undefined, req);
        }
        if (updErr) {
          await rollbackTransactionRow("bullion_transactions", createdTx.id, userId);
          return apiError(safeServerErrorMessage(updErr, "Failed to update holding."), "INTERNAL_SERVER_ERROR", 500, undefined, req);
        }
      }

      await invalidateUserCaches(userId, ["BULLION", "PORTFOLIO", "ANALYTICS"]);

      return NextResponse.json(
        {
          success: true,
          message: `Successfully recorded sale of ${tx.weight_grams}g`,
          transaction: createdTx,
        },
        { status: 201, headers: { "X-Request-Id": requestId } }
      );
    } else {
      // BUY transaction (additional purchase into existing holding)
      const currentTotalWeight = holding.weight_grams * (holding.quantity || 1);
      const newTotalWeight = +(currentTotalWeight + tx.weight_grams).toFixed(4);
      const newTotalBuyPrice = roundMoney(holding.total_buy_price + calculatedTotal);
      const newAvgBuyPrice = newTotalWeight > 0 ? roundMoney(newTotalBuyPrice / newTotalWeight) : 0;

      const { data: createdTx, error: txError } = await supabaseAdmin
        .from("bullion_transactions")
        .insert({
          user_id: userId,
          holding_id: holding.id,
          metal: tx.metal,
          type: "BUY",
          weight_grams: tx.weight_grams,
          price_per_gram: tx.price_per_gram,
          making_charges: tx.making_charges,
          tax_gst: tx.tax_gst,
          total_amount: calculatedTotal,
          transaction_date: txDate,
          notes: tx.notes || `Purchased additional ${tx.weight_grams}g for ${holding.name}`,
        })
        .select()
        .single();

      if (txError) {
        logger.error("Failed inserting bullion transaction", "BullionTxAPI", txError, { userId });
        return apiError(safeServerErrorMessage(txError, "Failed to record bullion transaction."), "INTERNAL_SERVER_ERROR", 500, undefined, req);
      }

      const { conflict: buyConflict, error: buyUpdErr } = await executeOptimisticHoldingWrite(
        supabaseAdmin
          .from("bullion_holdings")
          .update({
            weight_grams: newTotalWeight,
            quantity: 1,
            buy_price_per_gram: newAvgBuyPrice,
            total_buy_price: newTotalBuyPrice,
            updated_at: new Date().toISOString(),
          })
          .eq("id", holding.id)
          .eq("user_id", userId)
          .eq("weight_grams", holding.weight_grams)
          .eq("quantity", holding.quantity)
          .eq("total_buy_price", holding.total_buy_price)
      );
      if (buyConflict) {
        await rollbackTransactionRow("bullion_transactions", createdTx.id, userId);
        return apiError("Concurrent bullion holding update detected. Please retry.", "CONFLICT", 409, undefined, req);
      }
      if (buyUpdErr) {
        await rollbackTransactionRow("bullion_transactions", createdTx.id, userId);
        return apiError("Failed to update bullion holding after purchase.", "INTERNAL_SERVER_ERROR", 500, undefined, req);
      }

      await invalidateUserCaches(userId, ["BULLION", "PORTFOLIO", "ANALYTICS"]);

      return NextResponse.json(
        {
          success: true,
          message: `Successfully recorded purchase of ${tx.weight_grams}g`,
          transaction: createdTx,
        },
        { status: 201, headers: { "X-Request-Id": requestId } }
      );
    }
  } catch (err) {
    logger.error("Unexpected error recording bullion transaction", "BullionTxAPI", {
      error: err instanceof Error ? err.message : String(err),
    });
    return apiError("Failed to record transaction.", "INTERNAL_SERVER_ERROR", 500, undefined, req);
  }
}

export const GET = createApiRoute({
  auth: "optional",
  rateLimit: false,
  handler: async ({ req }) => handleGET(req),
});
