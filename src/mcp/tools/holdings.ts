/**
 * Portfolio Holdings Tool for arthaX MCP Server
 * Exposes multi-asset investment holdings (Stocks, Mutual Funds, Bullion, Bonds, Crypto).
 */

import type { SupabaseClient } from "@supabase/supabase-js";
import type { Database } from "../../types/database.types";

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
    result.stocks = (stocks || [])
      .filter((s: any) => Number(s.quantity || 0) > 0)
      .map((s: any) => {
        const qty = Number(s.quantity || 0);
        const avg = Number(s.avg_buy_price || 0);
        const cur = Number(s.current_price || avg || 0);
        return {
          id: s.id,
          symbol: s.symbol,
          companyName: s.company_name,
          quantity: qty,
          avgBuyPrice: avg,
          currentPrice: cur,
          investedValue: qty * avg,
          currentValue: qty * cur,
          pnl: (cur - avg) * qty,
        };
      });
  }

  if (assetClass === "all" || assetClass === "mutual_funds") {
    const { data: mfs, error } = await db.from("mutual_fund_holdings").select("*").eq("user_id", userId);
    if (error) throw new Error(`Failed to fetch mutual funds: ${error.message}`);
    result.mutualFunds = (mfs || [])
      .filter((m: any) => Number(m.units || 0) > 0)
      .map((m: any) => ({
        id: m.id,
        schemeName: m.scheme_name,
        units: Number(m.units),
        avgNav: Number(m.avg_nav || 0),
        currentNav: Number(m.current_nav || 0),
        investedAmount: Number(m.invested_amount || 0),
        currentValue: Number(m.units) * Number(m.current_nav || m.avg_nav || 0),
      }));
  }

  if (assetClass === "all" || assetClass === "bullion") {
    const { data: bullion, error } = await db.from("bullion_holdings").select("*").eq("user_id", userId);
    if (error) throw new Error(`Failed to fetch bullion: ${error.message}`);
    result.bullion = (bullion || [])
      .filter((b: any) => Number(b.weight_grams || 0) > 0 && Number(b.quantity ?? 1) > 0)
      .map((b: any) => {
        const weightGrams = Number(b.weight_grams || 0);
        const qty = Number(b.quantity ?? 1);
        const totalWeight = weightGrams * qty;
        const ratePerGram = Number(b.current_rate_per_gram || 0);
        const curVal = ratePerGram > 0 ? totalWeight * ratePerGram : Number(b.total_buy_price || 0);
        return {
          id: b.id,
          metal: b.metal,
          weightGrams: totalWeight,
          quantity: qty,
          purity: b.purity,
          ratePerGram,
          investedAmount: Number(b.total_buy_price || 0),
          currentValue: curVal,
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
        quantity: Number(bo.quantity),
        couponRate: Number(bo.coupon_rate || 0),
        currentPrice: Number(bo.current_price || bo.avg_buy_price || 0),
        currentValue: Number(bo.quantity) * Number(bo.current_price || bo.avg_buy_price || 0),
      }));
  }

  if (assetClass === "all" || assetClass === "crypto") {
    const { data: crypto, error } = await db.from("crypto_holdings").select("*").eq("user_id", userId);
    if (error) throw new Error(`Failed to fetch crypto: ${error.message}`);
    result.crypto = (crypto || [])
      .filter((c: any) => Number(c.total_quantity || 0) > 0)
      .map((c: any) => ({
        id: c.id,
        asset: c.asset ?? c.symbol,
        symbol: c.asset ?? c.symbol,
        totalQuantity: Number(c.total_quantity || 0),
        currentPriceUsd: Number(c.current_price_usd || 0),
        totalValueUsd: Number(c.total_value_usd || 0),
      }));
  }

  return result;
}
