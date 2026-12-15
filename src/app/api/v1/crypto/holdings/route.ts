import { supabaseAdmin } from "@/utils/supabase/admin";
import { createApiRoute } from "@/lib/backend/routeHandler";
import { apiError, safeServerErrorMessage } from "@/utils/apiResponse";
import { logger } from "@/utils/logger";
import {
  fetchBinance24hrTickers,
  calculateCryptoValuations,
  BinanceTicker,
} from "@/utils/binance";

export const GET = createApiRoute({
  rateLimit: { limit: 120, windowSeconds: 60 },
  handler: async ({ userId, req }) => {
    // 1. Fetch Integration status & stored holdings concurrently
    const [intRes, holdingsRes] = await Promise.all([
      supabaseAdmin
        .from("binance_integrations")
        .select("is_active, last_synced_at, sync_error")
        .eq("user_id", userId!)
        .maybeSingle(),
      supabaseAdmin
        .from("crypto_holdings")
        .select("asset, name, free_amount, locked_amount, total_quantity, current_price_usd, total_value_usd, change_24h, last_synced_at")
        .eq("user_id", userId!)
        .order("total_value_usd", { ascending: false }),
    ]);

    if (intRes.error) {
      logger.error("Failed to fetch Binance integration status", "CryptoHoldingsAPI", intRes.error, { userId });
      return apiError(
        safeServerErrorMessage(intRes.error, "Failed to fetch crypto integration status."),
        "DATABASE_ERROR",
        500,
        undefined,
        req
      );
    }
    if (holdingsRes.error) {
      logger.error("Failed to fetch crypto holdings", "CryptoHoldingsAPI", holdingsRes.error, { userId });
      return apiError(
        safeServerErrorMessage(holdingsRes.error, "Failed to fetch crypto holdings."),
        "DATABASE_ERROR",
        500,
        undefined,
        req
      );
    }

    const isConnected = Boolean(intRes.data?.is_active);
    const lastSyncedAt = intRes.data?.last_synced_at || null;
    const syncError = intRes.data?.sync_error || null;
    const rawHoldings = holdingsRes.data || [];

    if (rawHoldings.length === 0) {
      return {
        isBinanceConnected: isConnected,
        lastSyncedAt,
        syncError,
        isDemo: false,
        totalPortfolioUsd: 0,
        netChange24hUsd: 0,
        netChange24hPercent: 0,
        assetsCount: 0,
        assets: [],
        accountType: "SPOT",
        permissions: ["SPOT"],
        commissions: { maker: 0.1, taker: 0.1, buyer: 0, seller: 0 },
        canTrade: isConnected,
        canWithdraw: isConnected,
        canDeposit: isConnected,
      };
    }

    // Tickers from live Binance API (only needed when holdings exist)
    const tickersRes = await fetchBinance24hrTickers();
    const tickers: Record<string, BinanceTicker> =
      tickersRes.success && tickersRes.data && Object.keys(tickersRes.data).length > 0
        ? tickersRes.data
        : {};

    const balances = rawHoldings.map((h) => ({
      asset: h.asset,
      free: Number(h.free_amount) || 0,
      locked: Number(h.locked_amount) || 0,
      total: Number(h.total_quantity) || 0,
    }));

    const tickersAvailable = Object.keys(tickers).length > 0;
    const portfolio = calculateCryptoValuations(balances, tickers);

    // Fallback to last synced DB valuations for any asset missing a live ticker price
    const dbByAsset = new Map(rawHoldings.map((h) => [h.asset, h]));
    let usedStaleFallback = false;
    let totalPortfolioUsd = 0;
    let totalYesterdayValueUsd = 0;

    for (const assetItem of portfolio.assets) {
      const dbRow = dbByAsset.get(assetItem.asset);
      if (assetItem.currentPriceUsd <= 0 && dbRow && Number(dbRow.current_price_usd) > 0) {
        usedStaleFallback = true;
        assetItem.currentPriceUsd = Number(dbRow.current_price_usd);
        assetItem.totalValueUsd =
          Number(dbRow.total_value_usd) > 0
            ? Number(dbRow.total_value_usd)
            : assetItem.totalQuantity * assetItem.currentPriceUsd;
        assetItem.change24h = Number(dbRow.change_24h) || 0;
      }
      totalPortfolioUsd += assetItem.totalValueUsd;
      if (assetItem.change24h !== 0 && 1 + assetItem.change24h / 100 > 0) {
        totalYesterdayValueUsd += assetItem.totalValueUsd / (1 + assetItem.change24h / 100);
      } else {
        totalYesterdayValueUsd += assetItem.totalValueUsd;
      }
    }

    if (usedStaleFallback) {
      if (totalPortfolioUsd > 0) {
        for (const assetItem of portfolio.assets) {
          assetItem.allocationPercent = (assetItem.totalValueUsd / totalPortfolioUsd) * 100;
        }
      }
      portfolio.assets.sort((a, b) => b.totalValueUsd - a.totalValueUsd);
      portfolio.totalPortfolioUsd = totalPortfolioUsd;
      portfolio.netChange24hUsd = totalPortfolioUsd - totalYesterdayValueUsd;
      portfolio.netChange24hPercent =
        totalYesterdayValueUsd > 0 ? (portfolio.netChange24hUsd / totalYesterdayValueUsd) * 100 : 0;
    }

    return {
      isBinanceConnected: isConnected,
      lastSyncedAt,
      syncError,
      isDemo: false,
      tickersUnavailable: !tickersAvailable,
      isStale: usedStaleFallback,
      accountType: "SPOT",
      permissions: ["SPOT", "LEVERAGED"],
      commissions: { maker: 0.1, taker: 0.1, buyer: 0, seller: 0 },
      canTrade: isConnected,
      canWithdraw: isConnected,
      canDeposit: isConnected,
      ...portfolio,
    };
  },
});
