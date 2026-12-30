import { createApiRoute } from "@/lib/backend/routeHandler";
import { NextRequest } from "next/server";
import { getAuthenticatedUser } from "@/utils/auth";
import { supabaseAdmin } from "@/utils/supabase/admin";
import { apiUnauthorized, apiError, apiSuccess, safeServerErrorMessage } from "@/utils/apiResponse";
import { rateLimit, checkAndSetIdempotency, releaseIdempotency } from "@/utils/rateLimit";
import { apiRateLimitFailure } from "@/lib/backend/rateLimitResponse";
import {
  fetchBinanceSpotAccount,
  fetchBinance24hrTickers,
  fetchBinanceMyTrades,
  parseBinanceBalances,
  calculateCryptoValuations,
  parseBinanceRawTrades,
} from "@/utils/binance";
import { decryptSensitiveData } from "@/utils/crypto";
import { invalidateUserCaches } from "@/lib/backend/cacheInvalidation";
import { verifyMutationCsrfOrigin, validateMutationContentType } from "@/lib/backend/requestSecurity";
import { isBeforeLaunchCutoff } from "@/utils/launchCutoff";
import { logger } from "@/utils/logger";

async function handlePOST(req: NextRequest) {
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

  // Rate limit: 30 syncs per minute
  const rl = await rateLimit(`crypto:binance:sync:${userId}`, 30, 60, { failClosed: true });
  if (!rl.success) {
    return apiRateLimitFailure(rl, "Too many sync requests. Please wait a moment.", req);
  }

  const lockKey = `lock:binance_sync:${userId}`;
  const acquired = await checkAndSetIdempotency(lockKey, 90);
  if (!acquired) {
    return apiError(
      "A Binance sync is already in progress. Please wait for it to finish.",
      "SYNC_IN_PROGRESS",
      409,
      undefined,
      req
    );
  }

  try {
    // 1. Fetch user's Binance credentials
    const { data: integration, error: intError } = await supabaseAdmin
      .from("binance_integrations")
      .select("api_key, api_secret, is_active")
      .eq("user_id", userId)
      .maybeSingle();

    if (intError) {
      return apiError(safeServerErrorMessage(intError, "Failed to verify Binance integration."), "DATABASE_ERROR", 500, undefined, req);
    }

    if (!integration || !integration.is_active) {
      return apiError(
        "Binance integration is not active or credentials not found. Please connect Binance first.",
        "NOT_CONNECTED",
        400,
        undefined,
        req
      );
    }

    const decryptedSecret = decryptSensitiveData(integration.api_secret, "binance-credentials");
    if (!decryptedSecret) {
      return apiError("Failed to decrypt API Secret.", "DECRYPTION_ERROR", 500, undefined, req);
    }

    // 2. Concurrently fetch Binance Spot Balances and 24h Ticker Prices
    const [accountRes, tickersRes] = await Promise.all([
      fetchBinanceSpotAccount(integration.api_key, decryptedSecret),
      fetchBinance24hrTickers(),
    ]);

    if (!accountRes.success || !accountRes.data) {
      const sanitizedBinanceErr = safeServerErrorMessage(
        accountRes.error,
        "Failed to fetch balances from Binance."
      );
      // Record error on integration
      await supabaseAdmin
        .from("binance_integrations")
        .update({ sync_error: sanitizedBinanceErr, updated_at: new Date().toISOString() })
        .eq("user_id", userId);

      return apiError(
        sanitizedBinanceErr,
        "BINANCE_API_ERROR",
        502,
        undefined,
        req
      );
    }

    const tickers = tickersRes.success && tickersRes.data ? tickersRes.data : {};
    const parsedBalances = parseBinanceBalances(accountRes.data.balances);
    const portfolio = calculateCryptoValuations(parsedBalances, tickers);

    // 3. Persist synced holdings to Supabase
    const nowIso = new Date().toISOString();
    const currentAssetsList = portfolio.assets.map((a) => a.asset);

    // Remove zeroed-out holdings that no longer exist in wallet (avoid PostgREST filter interpolation)
    const activeAssetSet = new Set(currentAssetsList);
    if (activeAssetSet.size === 0) {
      const { error: delAllErr } = await supabaseAdmin.from("crypto_holdings").delete().eq("user_id", userId);
      if (delAllErr) {
        logger.error("Failed clearing stale crypto holdings", "BinanceSync", delAllErr, { userId });
        return apiError(safeServerErrorMessage(delAllErr, "Failed to update crypto holdings."), "DATABASE_ERROR", 500, undefined, req);
      }
    } else {
      const { data: existingRows, error: existingErr } = await supabaseAdmin
        .from("crypto_holdings")
        .select("id, asset")
        .eq("user_id", userId);
      if (existingErr) {
        logger.error("Failed reading existing crypto holdings", "BinanceSync", existingErr, { userId });
        return apiError(safeServerErrorMessage(existingErr, "Failed to update crypto holdings."), "DATABASE_ERROR", 500, undefined, req);
      }

      const staleIds = (existingRows || [])
        .filter((row) => !activeAssetSet.has(row.asset))
        .map((row) => row.id);

      if (staleIds.length > 0) {
        const { error: delStaleErr } = await supabaseAdmin
          .from("crypto_holdings")
          .delete()
          .eq("user_id", userId)
          .in("id", staleIds);
        if (delStaleErr) {
          logger.error("Failed removing exited crypto holdings", "BinanceSync", delStaleErr, { userId });
          return apiError(safeServerErrorMessage(delStaleErr, "Failed to update crypto holdings."), "DATABASE_ERROR", 500, undefined, req);
        }
      }
    }

    // Upsert active holdings
    if (portfolio.assets.length > 0) {
      const recordsToUpsert = portfolio.assets.map((item) => ({
        user_id: userId,
        asset: item.asset,
        name: item.name,
        free_amount: item.free,
        locked_amount: item.locked,
        total_quantity: item.totalQuantity,
        current_price_usd: item.currentPriceUsd,
        total_value_usd: item.totalValueUsd,
        change_24h: item.change24h,
        last_synced_at: nowIso,
        updated_at: nowIso,
      }));

      const { error: upsertErr } = await supabaseAdmin
        .from("crypto_holdings")
        .upsert(recordsToUpsert, { onConflict: "user_id,asset" });

      if (upsertErr) {
        logger.error("Crypto holdings upsert failed", "BinanceSync", upsertErr, { userId });
        await supabaseAdmin
          .from("binance_integrations")
          .update({ sync_error: "Failed to persist synced crypto holdings", updated_at: nowIso })
          .eq("user_id", userId);
        return apiError(safeServerErrorMessage(upsertErr, "Failed to save synced crypto holdings."), "DATABASE_ERROR", 500, undefined, req);
      }
    }

    // 4. Synchronize Executed Trades (Buys, Sells, and Realized Proceeds)
    const symbolsToSync = new Set<string>();
    const STABLECOINS = new Set(["USDT", "USDC", "BUSD", "DAI", "FDUSD", "TUSD"]);

    for (const a of currentAssetsList) {
      if (!STABLECOINS.has(a.toUpperCase())) {
        symbolsToSync.add(`${a.toUpperCase()}USDT`);
      }
    }

    // Also include previously traded symbols
    const { data: pastTrades } = await supabaseAdmin
      .from("crypto_trades")
      .select("symbol")
      .eq("user_id", userId)
      .limit(20);

    if (pastTrades) {
      for (const pt of pastTrades) {
        if (pt.symbol) symbolsToSync.add(pt.symbol.toUpperCase());
      }
    }

    // Limit concurrent trade fetches to 12 symbols to respect rate limits
    const symbolList = Array.from(symbolsToSync).slice(0, 12);

    const tradeResults = await Promise.allSettled(
      symbolList.map((sym) =>
        fetchBinanceMyTrades(integration.api_key, decryptedSecret, sym, 50)
      )
    );

    const allTradesToUpsert = [];
    for (const res of tradeResults) {
      if (res.status === "fulfilled" && res.value.success && res.value.data) {
        const parsed = parseBinanceRawTrades(res.value.data);
        for (const t of parsed) {
          if (isBeforeLaunchCutoff(t.executedAt)) continue;
          allTradesToUpsert.push({
            user_id: userId,
            trade_id: t.tradeId,
            order_id: t.orderId,
            symbol: t.symbol,
            side: t.side,
            price: t.price,
            qty: t.qty,
            quote_qty: t.quoteQty,
            commission: t.commission,
            commission_asset: t.commissionAsset,
            is_buyer: t.isBuyer,
            is_maker: t.isMaker,
            executed_at: t.executedAt,
          });
        }
      }
    }

    if (allTradesToUpsert.length > 0) {
      const { error: tradesUpsertErr } = await supabaseAdmin
        .from("crypto_trades")
        .upsert(allTradesToUpsert, { onConflict: "user_id,trade_id" });
      if (tradesUpsertErr) {
        logger.error("Crypto trades upsert failed", "BinanceSync", tradesUpsertErr, { userId });
        await supabaseAdmin
          .from("binance_integrations")
          .update({ sync_error: "Failed to persist synced crypto trades", updated_at: nowIso })
          .eq("user_id", userId);
        await invalidateUserCaches(userId, ["CRYPTO", "ANALYTICS"]);
        return apiError(safeServerErrorMessage(tradesUpsertErr, "Failed to save synced crypto trades."), "DATABASE_ERROR", 500, undefined, req);
      }
    }

    // 5. Update integration metadata & invalidate caches
    const { error: metaErr } = await supabaseAdmin
      .from("binance_integrations")
      .update({
        last_synced_at: nowIso,
        sync_error: null,
        updated_at: nowIso,
      })
      .eq("user_id", userId);
    if (metaErr) {
      logger.warn("Failed updating binance integration sync timestamp", "BinanceSync", { userId, error: metaErr.message });
    }

    await invalidateUserCaches(userId, ["CRYPTO", "ANALYTICS"]);

    return apiSuccess(
      {
        ...portfolio,
        lastSyncedAt: nowIso,
      },
      undefined,
      req
    );
  } catch (err) {
    logger.error("Binance portfolio sync failed", "BinanceSync", err, { userId });
    return apiError(
      safeServerErrorMessage(err, "Internal error syncing Binance portfolio"),
      "SERVER_ERROR",
      500,
      undefined,
      req
    );
  } finally {
    await releaseIdempotency(lockKey).catch(() => {});
  }
}

export const POST = createApiRoute({
  auth: "optional",
  rateLimit: false,
  handler: async ({ req }) => handlePOST(req),
});
