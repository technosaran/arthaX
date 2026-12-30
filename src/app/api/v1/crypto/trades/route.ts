import { createApiRoute } from "@/lib/backend/routeHandler";
import { NextRequest } from "next/server";
import { getAuthenticatedUser } from "@/utils/auth";
import { supabaseAdmin } from "@/utils/supabase/admin";
import { apiUnauthorized, apiError, apiSuccess, safeServerErrorMessage } from "@/utils/apiResponse";
import { rateLimit } from "@/utils/rateLimit";
import { logger } from "@/utils/logger";
import {
  CalculatedCryptoTrade,
  calculateTradeStats,
  getExitedAssets,
} from "@/utils/binance";

async function handleGET(req: NextRequest) {
  const { user, userId, error: authError } = await getAuthenticatedUser(req);

  if (!user || !userId) {
    return apiUnauthorized(authError || "Unauthorized", req);
  }

  const rl = await rateLimit(`crypto:trades:${userId}`, 120, 60);
  if (!rl.success) {
    return apiError("Too many requests. Please slow down.", "RATE_LIMITED", 429, undefined, req);
  }

  try {
    // 1. Fetch trades and current holdings concurrently
    const [
      { data: rawTrades, error: dbErr },
      { data: holdings, error: holdingsErr },
    ] = await Promise.all([
      supabaseAdmin
        .from("crypto_trades")
        .select("trade_id, order_id, symbol, side, price, qty, quote_qty, commission, commission_asset, is_buyer, is_maker, executed_at")
        .eq("user_id", userId)
        .order("executed_at", { ascending: false }),
      supabaseAdmin
        .from("crypto_holdings")
        .select("asset")
        .eq("user_id", userId),
    ]);

    if (dbErr) {
      logger.error("Failed to fetch crypto trades", "CryptoTradesAPI", dbErr, { userId });
      return apiError(
        safeServerErrorMessage(dbErr, "Failed to fetch crypto trades."),
        "DATABASE_ERROR",
        500,
        undefined,
        req
      );
    }

    if (holdingsErr) {
      logger.error("Failed to fetch crypto holdings for trades view", "CryptoTradesAPI", holdingsErr, { userId });
      return apiError(
        safeServerErrorMessage(holdingsErr, "Failed to fetch crypto holdings."),
        "DATABASE_ERROR",
        500,
        undefined,
        req
      );
    }

    const activeSet = new Set((holdings || []).map((h) => h.asset));

    let trades: CalculatedCryptoTrade[] = [];

    if (rawTrades && rawTrades.length > 0) {
      trades = rawTrades.map((t) => {
        const symbol = t.symbol || "";
        const baseAsset = symbol.replace(/(USDT|USDC|FDUSD|BUSD|TUSD|BTC|ETH|BNB)$/, "") || symbol;
        const quoteAsset = symbol.slice(baseAsset.length) || "USDT";

        return {
          tradeId: Number(t.trade_id),
          orderId: Number(t.order_id),
          symbol: t.symbol,
          baseAsset,
          quoteAsset,
          side: t.side as "BUY" | "SELL",
          price: Number(t.price) || 0,
          qty: Number(t.qty) || 0,
          quoteQty: Number(t.quote_qty) || 0,
          commission: Number(t.commission) || 0,
          commissionAsset: t.commission_asset || "USDT",
          isBuyer: Boolean(t.is_buyer),
          isMaker: Boolean(t.is_maker),
          executedAt: t.executed_at,
        };
      });
    }

    const stats = calculateTradeStats(trades);
    const exitedAssets = getExitedAssets(trades, activeSet);

    return apiSuccess(
      {
        trades,
        stats,
        exitedAssets,
        isDemo: false,
      },
      undefined,
      req
    );
  } catch (err) {
    return apiError(
      safeServerErrorMessage(err, "Internal error fetching crypto trade history"),
      "SERVER_ERROR",
      500,
      undefined,
      req
    );
  }
}

export const GET = createApiRoute({
  auth: "optional",
  rateLimit: false,
  handler: async ({ req }) => handleGET(req),
});
