/**
 * Net Worth Tool for arthaX MCP Server
 * Aggregates multi-asset INR valuations using live market quotes/rates and keeps
 * USD crypto holdings strictly separated from INR net worth totals.
 */

import type { SupabaseClient } from "@supabase/supabase-js";
import type { Database } from "../../types/database.types";
import { invokePythonAfce, unwrapPythonAfceData } from "../../lib/backend/pythonAfceClient";
import {
  computeBullionHoldingValuation,
  fetchBatchStockQuotes,
  fetchLiveBullionRates,
  fetchLiveUsdInrRate,
  resolveStockUnitPrice,
} from "../../lib/backend/marketValuation";
import { mulMoney } from "../../utils/money";

export async function handleGetNetWorth(
  db: SupabaseClient<Database>,
  userId: string,
  currency: string = "INR"
) {
  const [
    accountsRes,
    stocksRes,
    mfRes,
    bondsRes,
    bullionRes,
    cryptoRes,
  ] = await Promise.all([
    db.from("accounts").select("*").eq("user_id", userId),
    db.from("stock_holdings").select("*").eq("user_id", userId),
    db.from("mutual_fund_holdings").select("*").eq("user_id", userId),
    db.from("bond_holdings").select("*").eq("user_id", userId),
    db.from("bullion_holdings").select("*").eq("user_id", userId),
    db.from("crypto_holdings").select("*").eq("user_id", userId),
  ]);

  if (accountsRes.error) throw new Error(`Failed to fetch accounts: ${accountsRes.error.message}`);
  if (stocksRes.error) throw new Error(`Failed to fetch stocks: ${stocksRes.error.message}`);
  if (mfRes.error) throw new Error(`Failed to fetch mutual funds: ${mfRes.error.message}`);
  if (bondsRes.error) throw new Error(`Failed to fetch bonds: ${bondsRes.error.message}`);
  if (bullionRes.error) throw new Error(`Failed to fetch bullion: ${bullionRes.error.message}`);
  if (cryptoRes.error) throw new Error(`Failed to fetch crypto: ${cryptoRes.error.message}`);

  const activeAccounts = ((accountsRes.data || []) as Array<{
    id?: string;
    name?: string | null;
    type?: string | null;
    classification?: string | null;
    balance?: number | string | null;
    is_active?: boolean | null;
    archived_at?: string | null;
  }>).filter(
    (acc) => acc.is_active !== false && !acc.archived_at
  );

  const rawStocks = (stocksRes.data || []) as Array<{
    symbol?: string;
    exchange?: string | null;
    current_price?: number | string | null;
    avg_buy_price?: number | string | null;
    quantity?: number | string | null;
  }>;
  const rawBullion = (bullionRes.data || []) as Array<{
    metal?: string;
    purity?: string | null;
    purity_percentage?: number | null;
    weight_grams?: number | string | null;
    quantity?: number | string | null;
    total_buy_price?: number | string | null;
    current_rate_per_gram?: number | string | null;
  }>;

  const [stockQuotesRes, bullionRatesRes, fxRateRes] = await Promise.all([
    rawStocks.some((s) => !(Number(s.current_price) > 0))
      ? fetchBatchStockQuotes(
          rawStocks.map((s) => ({ symbol: String(s.symbol || ""), exchange: s.exchange }))
        )
      : Promise.resolve({ quotes: {} }),
    rawBullion.some((b) => !(Number(b.current_rate_per_gram) > 0))
      ? fetchLiveBullionRates({ allowEmergencyFallback: false })
      : Promise.resolve({ rates: null }),
    fetchLiveUsdInrRate(),
  ]);

  let anyPriceFallback = false;

  const enrichedStocks = rawStocks.map((s) => {
    const resolved = resolveStockUnitPrice(
      {
        symbol: s.symbol,
        exchange: s.exchange,
        current_price: s.current_price !== null && s.current_price !== undefined ? Number(s.current_price) : null,
        avg_buy_price: Number(s.avg_buy_price || 0),
      },
      stockQuotesRes.quotes
    );
    if (resolved.isFallback) anyPriceFallback = true;
    return {
      quantity: Number(s.quantity || 0),
      current_price: resolved.unitPrice,
      avg_buy_price: Number(s.avg_buy_price || 0),
    };
  });

  const enrichedBullion = rawBullion.map((bu) => {
    const val = computeBullionHoldingValuation(
      {
        metal: bu.metal,
        purity: bu.purity,
        purity_percentage: bu.purity_percentage,
        weight_grams: Number(bu.weight_grams || 0),
        quantity: Number(bu.quantity ?? 1),
        total_buy_price: Number(bu.total_buy_price || 0),
        current_rate_per_gram: Number(bu.current_rate_per_gram || 0),
      },
      bullionRatesRes.rates
    );
    if (val.isFallback && val.currentValue > 0) anyPriceFallback = true;
    return {
      metal: bu.metal,
      weight_grams: Number(bu.weight_grams || 0),
      quantity: Number(bu.quantity ?? 1),
      current_rate_per_gram: val.ratePerGram,
      total_buy_price: Number(bu.total_buy_price || 0),
    };
  });
  const upperCurrency = currency.trim().toUpperCase();
  if (upperCurrency !== "INR" && upperCurrency !== "USD") {
    throw new Error(`Unsupported currency "${currency}". Expected "INR" or "USD".`);
  }
  const isUsd = upperCurrency === "USD";
  const rate = fxRateRes.rate;
  if (isUsd && (!rate || rate <= 0)) {
    throw new Error("USD conversion requested, but live USD/INR FX rate is currently unavailable.");
  }

  const nwCall = await invokePythonAfce<Record<string, unknown>>({
    path: "/api/py/calculations/networth",
    userId,
    method: "POST",
    body: {
      accounts: activeAccounts.map((acc) => ({
        id: acc.id,
        name: acc.name || undefined,
        type: acc.type || undefined,
        classification: acc.classification || undefined,
        balance: Number(acc.balance || 0),
      })),
      stocks: enrichedStocks,
      mutual_funds: ((mfRes.data || []) as Array<{
        units?: number | string | null;
        current_nav?: number | string | null;
        avg_nav?: number | string | null;
        invested_amount?: number | string | null;
      }>).map((mf) => ({
        units: Number(mf.units || 0),
        current_nav: Number(mf.current_nav || mf.avg_nav || 0),
        avg_nav: Number(mf.avg_nav || 0),
        invested_amount: Number(mf.invested_amount || 0),
      })),
      bonds: ((bondsRes.data || []) as Array<{
        quantity?: number | string | null;
        current_price?: number | string | null;
        avg_buy_price?: number | string | null;
        invested_amount?: number | string | null;
        face_value?: number | string | null;
      }>).map((b) => ({
        quantity: Number(b.quantity || 0),
        current_price: Number(b.current_price || b.avg_buy_price || 0),
        avg_buy_price: Number(b.avg_buy_price || 0),
        invested_amount: Number(b.invested_amount || 0),
        face_value: Number(b.face_value || 1000),
      })),
      bullion: enrichedBullion,
      crypto: ((cryptoRes.data || []) as Array<{
        total_value_usd?: number | string | null;
        total_quantity?: number | string | null;
        current_price_usd?: number | string | null;
      }>).map((c) => ({
        total_value_usd: Number(c.total_value_usd || 0),
        total_quantity: Number(c.total_quantity || 0),
        current_price_usd: Number(c.current_price_usd || 0),
      })),
      usd_inr_rate: fxRateRes.rate,
      usd_inr_rate_source: fxRateRes.fxAvailable ? fxRateRes.source.toUpperCase() : "UNAVAILABLE",
      usd_inr_rate_timestamp: fxRateRes.timestamp,
      currency: "INR",
      include_crypto_in_net_worth: false,
    },
    timeoutMs: 4500,
  });

  if (!nwCall.ok || !nwCall.data) {
    throw new Error("Net worth calculation engine (Python AFCE) is temporarily unavailable.");
  }

  const calc = unwrapPythonAfceData<{
    assets_breakdown: {
      stocks: number | string;
      mutual_funds: number | string;
      bonds: number | string;
      bullion: number | string;
      crypto_usd: number | string;
    };
    total_liquid_accounts: number | string;
    total_liabilities: number | string;
    total_investments_inr_only: number | string;
    total_assets_inr_only: number | string;
    net_worth_inr_only: number | string;
    net_worth_consolidated_inr: number | string;
    currency_policy: string;
    allocation_percentages: Record<string, number>;
  }>(nwCall.data);

  // Strict INR vs USD currency separation policy (`STRICT_INR_USD_SEPARATED`) from Python AFCE
  const inrStocks = Number(calc.assets_breakdown.stocks);
  const inrMf = Number(calc.assets_breakdown.mutual_funds);
  const inrBonds = Number(calc.assets_breakdown.bonds);
  const inrBullion = Number(calc.assets_breakdown.bullion);
  const inrLiquid = Number(calc.total_liquid_accounts);
  const inrLiabilities = Number(calc.total_liabilities);
  const inrInvestmentsOnly = Number(calc.total_investments_inr_only);
  const inrNetWorthOnly = Number(calc.net_worth_inr_only);
  const netWorthConsolidatedInr = Number(calc.net_worth_consolidated_inr);
  const cryptoUsdTotal = Number(calc.assets_breakdown.crypto_usd);
  const toCurr = (val: number) => (isUsd && rate ? Number((val / rate).toFixed(2)) : val);

  const allocationPercentages = isUsd
    ? {
        ...calc.allocation_percentages,
        crypto:
          cryptoUsdTotal > 0 && rate && rate > 0
            ? Number(((mulMoney(cryptoUsdTotal, rate) / (Number(calc.total_assets_inr_only) + mulMoney(cryptoUsdTotal, rate))) * 100).toFixed(2))
            : 0,
      }
    : calc.allocation_percentages;

  return {
    totalNetWorth: isUsd ? Number((toCurr(inrNetWorthOnly) + cryptoUsdTotal).toFixed(2)) : inrNetWorthOnly,
    netWorthConsolidatedInr: fxRateRes.fxAvailable ? netWorthConsolidatedInr : null,
    currencyPolicy: calc.currency_policy,
    liquidCash: toCurr(inrLiquid),
    totalLiabilities: toCurr(inrLiabilities),
    totalInvestments: isUsd ? Number((toCurr(inrInvestmentsOnly) + cryptoUsdTotal).toFixed(2)) : inrInvestmentsOnly,
    stocksValuation: toCurr(inrStocks),
    mutualFundsValuation: toCurr(inrMf),
    bondsValuation: toCurr(inrBonds),
    bullionValuation: toCurr(inrBullion),
    cryptoValuation: isUsd ? cryptoUsdTotal : 0,
    cryptoUsd: cryptoUsdTotal,
    cryptoValuationUsd: cryptoUsdTotal,
    usdPortfolio: {
      cryptoUsd: cryptoUsdTotal,
      assetsCount: (cryptoRes.data || []).length,
      currency: "USD",
    },
    allocationPercentages,
    currency: isUsd ? "USD" : "INR",
    exchangeRate: rate,
    fxAvailable: fxRateRes.fxAvailable,
    fxSource: fxRateRes.source,
    isPriceFallback: anyPriceFallback || !fxRateRes.fxAvailable || fxRateRes.isFallback,
  };
}
