import { supabaseAdmin } from "@/utils/supabase/admin";
import { apiError, apiNotFound, safeServerErrorMessage } from "@/utils/apiResponse";
import { createApiRoute } from "@/lib/backend/routeHandler";
import { invalidateUserCaches } from "@/lib/backend/cacheInvalidation";
import { verifyUserAccountOwnership } from "@/lib/backend/accountOwnership";
import { executeOptimisticHoldingWrite } from "@/lib/backend/optimisticWrite";
import { isValidUuid } from "@/lib/backend/queryParams";
import { logger } from "@/utils/logger";
import {
  roundMoney,
  addMoney,
  mulMoney,
  divMoney,
} from "@/utils/money";
import { z } from "zod";

const AddHoldingSchema = z.object({
  symbol: z.string().min(1, "Stock symbol is required").max(30),
  exchange: z.enum(["NSE", "BSE"]).default("NSE"),
  company_name: z.string().min(1, "Company name is required").max(200),
  sector: z.string().default("Other"),
  quantity: z.number().positive("Quantity must be greater than 0"),
  avg_buy_price: z.number().nonnegative("Buy price must be non-negative"),
  account_id: z.string().uuid().optional().nullable(),
  notes: z.string().max(500).optional().nullable(),
  target_price: z.number().positive().optional().nullable(),
  stop_loss: z.number().positive().optional().nullable(),
  transaction_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
});

const UpdateHoldingSchema = z.object({
  id: z.string().uuid("Invalid holding ID"),
  company_name: z.string().min(1).max(200).optional(),
  sector: z.string().optional(),
  quantity: z.number().min(0).optional(),
  avg_buy_price: z.number().min(0).optional(),
  notes: z.string().max(500).optional().nullable(),
  target_price: z.number().positive().optional().nullable(),
  stop_loss: z.number().positive().optional().nullable(),
  account_id: z.string().uuid().optional().nullable(),
});

// GET: Fetch all holdings and transactions for the authenticated user
export const GET = createApiRoute({
  rateLimit: { limit: 120, windowSeconds: 60 },
  handler: async ({ userId, req }) => {
    const [holdingsRes, transactionsRes] = await Promise.all([
      supabaseAdmin
        .from("stock_holdings")
        .select("*")
        .eq("user_id", userId!)
        .order("symbol", { ascending: true }),
      supabaseAdmin
        .from("stock_transactions")
        .select("*")
        .eq("user_id", userId!)
        .order("transaction_date", { ascending: false })
        .limit(100),
    ]);

    if (holdingsRes.error) {
      logger.error("Failed to fetch stock holdings", "StockHoldingsAPI", { error: holdingsRes.error.message });
      return apiError("Failed to fetch stock holdings.", "INTERNAL_SERVER_ERROR", 500, undefined, req);
    }
    if (transactionsRes.error) {
      logger.error("Failed to fetch stock transactions", "StockHoldingsAPI", { error: transactionsRes.error.message });
      return apiError("Failed to fetch stock transactions.", "INTERNAL_SERVER_ERROR", 500, undefined, req);
    }

    return {
      holdings: holdingsRes.data || [],
      transactions: transactionsRes.data || [],
    };
  },
});

// POST: Add a new holding or average into an existing holding
export const POST = createApiRoute({
  rateLimit: { limit: 60, windowSeconds: 60, failClosed: true },
  idempotent: true,
  schema: AddHoldingSchema,
  handler: async ({ userId, body, req }) => {
    const {
      symbol,
      exchange,
      company_name,
      sector,
      quantity,
      avg_buy_price,
      account_id,
      notes,
      target_price,
      stop_loss,
      transaction_date,
    } = body;

    if (account_id) {
      const own = await verifyUserAccountOwnership(userId!, account_id);
      if (!own.valid) {
        return apiError(own.message || "Forbidden account_id", "FORBIDDEN", own.reason === "DATABASE_ERROR" ? 500 : 403, undefined, req);
      }
    }

    const cleanSymbol = symbol.trim().toUpperCase().replace(/\.(NS|BO)$/, "");

    // Check if user already holds this stock on this exchange in the default manual demat
    const { data: existingHolding, error: fetchErr } = await supabaseAdmin
      .from("stock_holdings")
      .select("*")
      .eq("user_id", userId!)
      .eq("symbol", cleanSymbol)
      .eq("exchange", exchange)
      .eq("demat_account", "DEFAULT")
      .maybeSingle();

    if (fetchErr) {
      logger.error("Failed checking existing stock holding", "StocksAPI", fetchErr, { userId });
      return apiError(safeServerErrorMessage(fetchErr, "Failed to look up stock holding."), "INTERNAL_SERVER_ERROR", 500, undefined, req);
    }

    let holdingId: string;
    let finalQty: number;
    let finalAvgPrice: number;
    let createdNewHolding = false;

    if (existingHolding) {
      const existingQty = Number(existingHolding.quantity) || 0;
      const existingAvg = Number(existingHolding.avg_buy_price) || 0;
      const newTotalQty = addMoney(existingQty, quantity);

      if (newTotalQty > 0) {
        finalAvgPrice = roundMoney(
          divMoney(
            addMoney(mulMoney(existingQty, existingAvg), mulMoney(quantity, avg_buy_price)),
            newTotalQty
          )
        );
      } else {
        finalAvgPrice = avg_buy_price;
      }
      finalQty = newTotalQty;

      const { conflict, error: updateErr } = await executeOptimisticHoldingWrite(
        supabaseAdmin
          .from("stock_holdings")
          .update({
            quantity: finalQty,
            avg_buy_price: finalAvgPrice,
            company_name: company_name || existingHolding.company_name,
            sector: sector || existingHolding.sector,
            notes: notes !== undefined ? notes : existingHolding.notes,
            target_price: target_price !== undefined ? target_price : existingHolding.target_price,
            stop_loss: stop_loss !== undefined ? stop_loss : existingHolding.stop_loss,
            account_id: account_id || existingHolding.account_id,
            updated_at: new Date().toISOString(),
          })
          .eq("id", existingHolding.id)
          .eq("user_id", userId!)
          .eq("quantity", existingHolding.quantity)
      );

      if (conflict) {
        return apiError("Concurrent stock holding update detected. Please retry.", "CONFLICT", 409, undefined, req);
      }
      if (updateErr) {
        logger.error("Failed updating stock holding", "StocksAPI", updateErr, { userId });
        return apiError(safeServerErrorMessage(updateErr, "Failed to update stock holding."), "INTERNAL_SERVER_ERROR", 500, undefined, req);
      }

      holdingId = existingHolding.id;
    } else {
      finalQty = quantity;
      finalAvgPrice = avg_buy_price;

      const { data: created, error: createErr } = await supabaseAdmin
        .from("stock_holdings")
        .insert({
          user_id: userId!,
          symbol: cleanSymbol,
          exchange,
          demat_account: "DEFAULT",
          source: "manual",
          company_name,
          sector: sector || "Other",
          quantity: finalQty,
          avg_buy_price: finalAvgPrice,
          account_id: account_id || null,
          notes: notes || null,
          target_price: target_price || null,
          stop_loss: stop_loss || null,
        })
        .select()
        .single();

      if (createErr) {
        logger.error("Failed creating stock holding", "StocksAPI", createErr, { userId });
        return apiError(safeServerErrorMessage(createErr, "Failed to create stock holding."), "INTERNAL_SERVER_ERROR", 500, undefined, req);
      }

      holdingId = created.id;
      createdNewHolding = true;
    }

    // Record BUY transaction in stock_transactions ledger (compensating rollback on failure)
    const { error: txErr } = await supabaseAdmin.from("stock_transactions").insert({
      user_id: userId!,
      holding_id: holdingId,
      symbol: cleanSymbol,
      exchange,
      type: "BUY",
      quantity,
      price: avg_buy_price,
      transaction_date: transaction_date || new Date().toISOString().split("T")[0],
      notes: notes || `Manual purchase of ${quantity} shares at ₹${avg_buy_price}`,
    });
    if (txErr) {
      logger.error("Failed to record stock BUY transaction; rolling back holding mutation", "StocksAPI", txErr, {
        userId,
        holdingId,
      });
      if (createdNewHolding) {
        await supabaseAdmin.from("stock_holdings").delete().eq("id", holdingId).eq("user_id", userId!);
      } else if (existingHolding) {
        await supabaseAdmin
          .from("stock_holdings")
          .update({
            quantity: existingHolding.quantity,
            avg_buy_price: existingHolding.avg_buy_price,
            company_name: existingHolding.company_name,
            sector: existingHolding.sector,
            notes: existingHolding.notes,
            target_price: existingHolding.target_price,
            stop_loss: existingHolding.stop_loss,
            account_id: existingHolding.account_id,
            updated_at: existingHolding.updated_at,
          })
          .eq("id", holdingId)
          .eq("user_id", userId!)
          .eq("quantity", finalQty);
      }
      return apiError(
        safeServerErrorMessage(txErr, "Failed to record stock transaction; holding change rolled back."),
        "DATABASE_ERROR",
        500,
        undefined,
        req
      );
    }

    // Invalidate caches across stocks, portfolio, and analytics
    await invalidateUserCaches(userId, ["STOCKS", "PORTFOLIO", "ANALYTICS"]);

    return {
      holdingId,
      symbol: cleanSymbol,
      exchange,
      quantity: finalQty,
      avg_buy_price: finalAvgPrice,
      message: existingHolding
        ? `Added to existing holding. New average: ₹${finalAvgPrice}`
        : `Holding created successfully for ${cleanSymbol}`,
    };
  },
});

// PUT: Update holding details (notes, targets, manual edit)
export const PUT = createApiRoute({
  rateLimit: { limit: 60, windowSeconds: 60, failClosed: true },
  schema: UpdateHoldingSchema,
  handler: async ({ userId, body, req }) => {
    const { id, ...updates } = body;

    if (updates.account_id) {
      const own = await verifyUserAccountOwnership(userId!, updates.account_id);
      if (!own.valid) {
        return apiError(own.message || "Forbidden account_id", "FORBIDDEN", own.reason === "DATABASE_ERROR" ? 500 : 403, undefined, req);
      }
    }

    const { data: updated, error: updateErr } = await supabaseAdmin
      .from("stock_holdings")
      .update({
        ...updates,
        updated_at: new Date().toISOString(),
      })
      .eq("id", id)
      .eq("user_id", userId!)
      .select()
      .maybeSingle();

    if (updateErr) {
      logger.error("Failed patching stock holding", "StocksAPI", updateErr, { userId });
      return apiError(safeServerErrorMessage(updateErr, "Failed to update stock holding."), "INTERNAL_SERVER_ERROR", 500, undefined, req);
    }
    if (!updated) {
      return apiNotFound("Stock holding not found", req);
    }

    await invalidateUserCaches(userId, ["STOCKS", "PORTFOLIO", "ANALYTICS"]);

    return updated;
  },
});

// DELETE: Delete a holding
export const DELETE = createApiRoute({
  rateLimit: { limit: 60, windowSeconds: 60, failClosed: true },
  handler: async ({ userId, query, req }) => {
    const id = query.get("id");

    if (!isValidUuid(id)) {
      return apiError("Valid holding ID is required", "BAD_REQUEST", 400, undefined, req);
    }

    const { data: deleted, error: delErr } = await supabaseAdmin
      .from("stock_holdings")
      .delete()
      .eq("id", id)
      .eq("user_id", userId!)
      .select("id")
      .maybeSingle();

    if (delErr) {
      logger.error("Failed deleting stock holding", "StocksAPI", delErr, { userId });
      return apiError(safeServerErrorMessage(delErr, "Failed to delete stock holding."), "INTERNAL_SERVER_ERROR", 500, undefined, req);
    }
    if (!deleted) {
      return apiNotFound("Stock holding not found", req);
    }

    await invalidateUserCaches(userId, ["STOCKS", "PORTFOLIO", "ANALYTICS"]);

    return { deletedId: id };
  },
});
