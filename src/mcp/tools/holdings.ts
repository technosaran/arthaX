/**
 * Portfolio Holdings Tool for arthaX MCP Server
 * Exposes multi-asset investment holdings (Stocks, Mutual Funds, Bullion, Bonds, Crypto)
 * enriched with live cached market quotes and purity-adjusted bullion valuations.
 */

import type { SupabaseClient } from "@supabase/supabase-js";
import type { Database } from "../../types/database.types";
import {
  computeBullionHoldingValuation,
  fetchBatchStockQuotes,
  fetchLiveBullionRates,
  resolveStockUnitPrice,
} from "../../lib/backend/marketValuation";
import { mulMoney, roundMoney, subMoney } from "../../utils/money";

export type AssetClassFilter = "all" | "stocks" | "mutual_funds" | "bullion" | "bonds" | "crypto";

export async function handleGetHoldings(
  db: SupabaseClient<Database>,
  userId: string,
  assetClass: AssetClassFilter = "all"
) {
  const result: Record<string, any> = {};

  if (assetClass === "all" || assetClass === "stocks") {
    const { data: stocks, error } = await db.from("stock_holdings").select("*").eq("user_id", userId);
    if (error) throw new Error(`Failed to fetch stocks: ${error.message}`);
    const stockList = ((stocks || []) as Array<Record<string, any>>).filter(
      (s) => Number(s.quantity || 0) > 0
    );
    const needsQuotes = stockList.some((s) => !(Number(s.current_price) > 0));
    const quoteRes =
      needsQuotes && stockList.length > 0
        ? await fetchBatchStockQuotes(
            stockList.map((s) => ({ symbol: String(s.symbol || ""), exchange: s.exchange }))
          )
        : { quotes: {} };

    result.stocks = stockList.map((s) => {
      const qty = Number(s.quantity || 0);
      const avgBuy = Number(s.avg_buy_price || 0);
      const priceInfo = resolveStockUnitPrice(
        {
          symbol: s.symbol,
          exchange: s.exchange,
          current_price: s.current_price,
          avg_buy_price: avgBuy,
        },
        quoteRes.quotes
      );
      const investedValue = mulMoney(qty, avgBuy);
      const currentValue = mulMoney(qty, priceInfo.unitPrice);
      return {
        id: s.id,
        symbol: s.symbol,
        exchange: s.exchange || "NSE",
        companyName: s.company_name,
        quantity: qty,
        avgBuyPrice: avgBuy,
        currentPrice: priceInfo.unitPrice,
        investedValue,
        currentValue,
        pnl: subMoney(currentValue, investedValue),
        isPriceFallback: priceInfo.isFallback,
      };
    });
  }

  if (assetClass === "all" || assetClass === "mutual_funds") {
    const { data: mfs, error } = await db.from("mutual_fund_holdings").select("*").eq("user_id", userId);
    if (error) throw new Error(`Failed to fetch mutual funds: ${error.message}`);
    result.mutualFunds = (mfs || [])
      .filter((m: any) => Number(m.units || 0) > 0)
      .map((m: any) => {
        const units = Number(m.units || 0);
        const curNav = Number(m.current_nav || 0);
        const avgNav = Number(m.avg_nav || 0);
        const effectiveNav = curNav > 0 ? curNav : avgNav;
        return {
          id: m.id,
          schemeName: m.scheme_name,
          schemeCode: m.scheme_code || null,
          units,
          avgNav,
          currentNav: curNav,
          investedAmount: Number(m.invested_amount || 0),
          currentValue: mulMoney(units, effectiveNav),
          isPriceFallback: !(curNav > 0),
        };
      });
  }

  if (assetClass === "all" || assetClass === "bullion") {
    const { data: bullion, error } = await db.from("bullion_holdings").select("*").eq("user_id", userId);
    if (error) throw new Error(`Failed to fetch bullion: ${error.message}`);
    const bullionList = ((bullion || []) as Array<Record<string, any>>).filter(
      (b) => Number(b.weight_grams || 0) > 0 && Number(b.quantity ?? 1) > 0
    );
    const needsRates = bullionList.some((b) => !(Number(b.current_rate_per_gram) > 0));
    const rateRes =
      needsRates && bullionList.length > 0
        ? await fetchLiveBullionRates({ allowEmergencyFallback: false })
        : { rates: null };

    result.bullion = bullionList.map((b) => {
      const qty = Number(b.quantity ?? 1);
      const weightGrams = Number(b.weight_grams || 0);
      const totalWeight = +(weightGrams * qty).toFixed(3);
      const val = computeBullionHoldingValuation(
        {
          metal: b.metal,
          purity: b.purity,
          purity_percentage: b.purity_percentage,
          weight_grams: weightGrams,
          quantity: qty,
          total_buy_price: b.total_buy_price,
          current_rate_per_gram: b.current_rate_per_gram,
        },
        rateRes.rates
      );
      const invested = roundMoney(b.total_buy_price || 0);
      return {
        id: b.id,
        name: b.name || null,
        metal: b.metal,
        quantity: qty,
        unitWeightGrams: weightGrams,
        weightGrams: totalWeight,
        purity: b.purity,
        ratePerGram: val.ratePerGram,
        investedAmount: invested,
        investedValue: invested,
        currentValue: val.currentValue,
        isPriceFallback: val.isFallback,
      };
    });
  }

  if (assetClass === "all" || assetClass === "bonds") {
    const { data: bonds, error } = await db.from("bond_holdings").select("*").eq("user_id", userId);
    if (error) throw new Error(`Failed to fetch bonds: ${error.message}`);
    result.bonds = (bonds || [])
      .filter((bo: any) => Number(bo.quantity || 0) > 0)
      .map((bo: any) => ({
        id: bo.id,
        name: bo.name,
        isin: bo.isin,
        quantity: Number(bo.quantity || 0),
        couponRate: Number(bo.coupon_rate || 0),
        currentPrice: Number(bo.current_price || bo.avg_buy_price || 0),
        currentValue: mulMoney(Number(bo.quantity || 0), Number(bo.current_price || bo.avg_buy_price || 0)),
        isPriceFallback: !(Number(bo.current_price) > 0),
      }));
  }

  if (assetClass === "all" || assetClass === "crypto") {
    const { data: crypto, error } = await db.from("crypto_holdings").select("*").eq("user_id", userId);
    if (error) throw new Error(`Failed to fetch crypto: ${error.message}`);
    result.crypto = (crypto || [])
      .filter((c: any) => Number(c.total_quantity || 0) > 0)
      .map((c: any) => ({
        id: c.id,
        symbol: c.asset || c.symbol || "CRYPTO",
        asset: c.asset || c.symbol || "CRYPTO",
        totalQuantity: Number(c.total_quantity || 0),
        currentPriceUsd: Number(c.current_price_usd || 0),
        totalValueUsd: Number(c.total_value_usd || 0),
        currency: "USD",
      }));
  }

  return result;
}
