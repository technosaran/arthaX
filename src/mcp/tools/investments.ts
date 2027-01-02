/**
 * Multi-Asset Investment & Trading Tools for arthaX MCP Server
 * Covers Stocks, Mutual Funds, Bullion, Bonds, F&O Derivatives, and Forex Positions.
 */

import crypto from "node:crypto";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { Database } from "../../types/database.types";
import { addMoney, divMoney, mulMoney, roundMoney, subMoney } from "../../utils/money";
import { getLocalDateString } from "../../utils/monthUtils";
import { executeOptimisticHoldingWrite, rollbackTransactionRow } from "../../lib/backend/optimisticWrite";
import { getStandardPurityPercentage, type BullionItemType, type MetalType } from "../../utils/bullionCalculations";
import { invokePythonAfce, unwrapPythonAfceData } from "../../lib/backend/pythonAfceClient";
import { mapPythonChargesToCamel, mapPythonFnoPortfolioToCamel, mapPythonNextExitToCamel } from "../../lib/backend/fnoMapper";
import { getForexWriteGateStatus } from "../../lib/backend/forexWriteGate";
import { fetchBatchForexRates } from "../../lib/backend/marketValuation";
import { DEFAULT_FOREX_PAIRS, normalizeForexPair, type ForexPositionRecord } from "../../utils/forexCalculations";
import { isMissingRelationError, isMissingRpcError } from "../../utils/supabaseErrors";
import {
  resolveIstOrValidatedDate,
  safeInvalidateCaches,
  validatePositiveFiniteAmount,
  validateUuid,
  verifyOwnedAccount,
} from "./helpers";

/* -------------------------------------------------------------------------- */
/* 1. STOCKS                                                                  */
/* -------------------------------------------------------------------------- */
export interface ManageStocksParams {
  action: "buy" | "corporate_action" | "update_holding" | "delete_holding" | "list_transactions";
  holdingId?: string;
  symbol?: string;
  exchange?: "NSE" | "BSE";
  companyName?: string;
  sector?: string;
  quantity?: number;
  price?: number;
  amount?: number;
  charges?: number;
  splitRatio?: number | null;
  txType?: "BUY" | "SELL" | "DIVIDEND" | "DIVIDEND_REINVEST" | "SPLIT" | "BONUS" | "RIGHTS" | "DEMERGER" | "MERGER_IN" | "MERGER_OUT" | "BUYBACK";
  transactionDate?: string;
  accountId?: string | null;
  targetPrice?: number | null;
  stopLoss?: number | null;
  notes?: string | null;
}

export async function handleManageStocks(
  db: SupabaseClient<Database>,
  userId: string,
  params: ManageStocksParams
) {
  if (params.action === "list_transactions") {
    const { data, error } = await db
      .from("stock_transactions")
      .select("*")
      .eq("user_id", userId)
      .order("transaction_date", { ascending: false })
      .limit(100);
    if (error) throw new Error(`Failed to fetch stock transactions: ${error.message}`);
    return { transactions: data || [], count: (data || []).length };
  }

  if (params.action === "delete_holding") {
    const holdingId = validateUuid(params.holdingId, "holdingId");
    const { data, error } = await db.from("stock_holdings").delete().eq("id", holdingId).eq("user_id", userId).select("id").maybeSingle();
    if (error) throw new Error(`Failed to delete stock holding: ${error.message}`);
    if (!data) throw new Error("Stock holding not found.");
    await safeInvalidateCaches(userId, ["STOCKS", "PORTFOLIO", "ANALYTICS"]);
    return { success: true, deletedId: holdingId };
  }

  if (params.action === "update_holding") {
    const holdingId = validateUuid(params.holdingId, "holdingId");
    if (params.accountId) await verifyOwnedAccount(db, userId, params.accountId);
    const patch: Record<string, unknown> = { updated_at: new Date().toISOString() };
    if (params.companyName !== undefined) patch.company_name = params.companyName;
    if (params.sector !== undefined) patch.sector = params.sector;
    if (params.quantity !== undefined) patch.quantity = params.quantity;
    if (params.price !== undefined) patch.avg_buy_price = params.price;
    if (params.targetPrice !== undefined) patch.target_price = params.targetPrice;
    if (params.stopLoss !== undefined) patch.stop_loss = params.stopLoss;
    if (params.accountId !== undefined) patch.account_id = params.accountId;
    if (params.notes !== undefined) patch.notes = params.notes;

    const { data, error } = await db.from("stock_holdings").update(patch as never).eq("id", holdingId).eq("user_id", userId).select().maybeSingle();
    if (error) throw new Error(`Failed to update stock holding: ${error.message}`);
    if (!data) throw new Error("Stock holding not found.");
    await safeInvalidateCaches(userId, ["STOCKS", "PORTFOLIO", "ANALYTICS"]);
    return { success: true, holding: data };
  }

  if (params.action === "buy") {
    if (!params.symbol?.trim()) throw new Error("symbol is required.");
    validatePositiveFiniteAmount(params.quantity ?? 0, "quantity");
    if (params.price === undefined || params.price < 0) throw new Error("price >= 0 is required.");
    if (params.accountId) await verifyOwnedAccount(db, userId, params.accountId);

    const cleanSymbol = params.symbol.trim().toUpperCase().replace(/\.(NS|BO)$/, "");
    const exchange = params.exchange || "NSE";
    const qty = params.quantity!;
    const buyPrice = params.price;
    const txDate = resolveIstOrValidatedDate(params.transactionDate, false);

    const { data: existing } = await db
      .from("stock_holdings")
      .select("*")
      .eq("user_id", userId)
      .eq("symbol", cleanSymbol)
      .eq("exchange", exchange)
      .eq("demat_account", "DEFAULT")
      .maybeSingle();

    let holdingId: string;
    let finalQty = qty;
    let finalAvg = buyPrice;

    if (existing) {
      const exQty = Number(existing.quantity) || 0;
      const exAvg = Number(existing.avg_buy_price) || 0;
      finalQty = addMoney(exQty, qty);
      finalAvg = finalQty > 0 ? roundMoney(divMoney(addMoney(mulMoney(exQty, exAvg), mulMoney(qty, buyPrice)), finalQty)) : buyPrice;
      const { conflict, error: updErr } = await executeOptimisticHoldingWrite(
        db
          .from("stock_holdings")
          .update({
            quantity: finalQty,
            avg_buy_price: finalAvg,
            company_name: params.companyName || existing.company_name,
            sector: params.sector || existing.sector,
            updated_at: new Date().toISOString(),
          })
          .eq("id", existing.id)
          .eq("user_id", userId)
          .eq("quantity", existing.quantity)
      );
      if (conflict || updErr) throw new Error(`Failed updating stock holding: ${updErr?.message || "concurrent conflict"}`);
      holdingId = existing.id;
    } else {
      const { data: created, error: createErr } = await db
        .from("stock_holdings")
        .insert({
          user_id: userId,
          symbol: cleanSymbol,
          exchange,
          demat_account: "DEFAULT",
          source: "manual",
          company_name: params.companyName?.trim() || cleanSymbol,
          sector: params.sector || "Other",
          quantity: finalQty,
          avg_buy_price: finalAvg,
          account_id: params.accountId ?? null,
          notes: params.notes ?? null,
          target_price: params.targetPrice ?? null,
          stop_loss: params.stopLoss ?? null,
        })
        .select()
        .single();
      if (createErr || !created) throw new Error(`Failed creating stock holding: ${createErr?.message || "unknown error"}`);
      holdingId = created.id;
    }

    const { error: txErr } = await db.from("stock_transactions").insert({
      user_id: userId,
      holding_id: holdingId,
      symbol: cleanSymbol,
      exchange,
      type: "BUY",
      quantity: qty,
      price: buyPrice,
      transaction_date: txDate,
      notes: params.notes || `Purchased ${qty} shares at ₹${buyPrice}`,
    });
    if (txErr) throw new Error(`Failed to log stock transaction: ${txErr.message}`);

    await safeInvalidateCaches(userId, ["STOCKS", "PORTFOLIO", "ANALYTICS", "TAX"]);
    return { success: true, holdingId, symbol: cleanSymbol, exchange, quantity: finalQty, avgBuyPrice: finalAvg };
  }

  // corporate_action (SELL, DIVIDEND, BONUS, SPLIT, etc.)
  if (!params.symbol?.trim() || !params.txType) throw new Error("symbol and txType are required.");
  const sym = params.symbol.trim().toUpperCase().replace(/\.(NS|BO)$/, "");
  const txDate = resolveIstOrValidatedDate(params.transactionDate);
  const qty = Number(params.quantity || 0);
  const price = Number(params.price || 0);
  const charges = Number(params.charges || 0);
  const totalAmt = params.amount !== undefined ? roundMoney(params.amount) : roundMoney(mulMoney(qty, price));

  let hQuery = db.from("stock_holdings").select("*").eq("user_id", userId);
  hQuery = params.holdingId ? hQuery.eq("id", params.holdingId) : hQuery.eq("symbol", sym);
  const { data: holding } = await hQuery.maybeSingle();

  if ((params.txType === "SELL" || params.txType === "BUYBACK" || params.txType === "MERGER_OUT") && (!holding || Number(holding.quantity) < qty)) {
    throw new Error(`Insufficient shares held for ${sym} to record ${params.txType}.`);
  }

  const { data: tx, error: txErr } = await db
    .from("stock_transactions")
    .insert({
      user_id: userId,
      holding_id: holding?.id ?? params.holdingId ?? null,
      symbol: sym,
      exchange: params.exchange || "NSE",
      type: params.txType,
      quantity: qty,
      price,
      amount: totalAmt,
      brokerage_charges: charges,
      split_ratio: params.splitRatio ?? null,
      transaction_date: txDate,
      notes: params.notes ?? null,
    })
    .select("*")
    .single();
  if (txErr || !tx) throw new Error(`Failed to record stock ${params.txType}: ${txErr?.message || "unknown error"}`);

  if (holding) {
    const curQty = Number(holding.quantity || 0);
    const curAvg = Number(holding.avg_buy_price || 0);
    let nextQty = curQty;
    let nextAvg = curAvg;

    if (params.txType === "BUY" || params.txType === "RIGHTS" || params.txType === "MERGER_IN" || params.txType === "DIVIDEND_REINVEST") {
      const totalCost = addMoney(mulMoney(curQty, curAvg), addMoney(totalAmt > 0 ? totalAmt : mulMoney(qty, price), charges));
      nextQty = Number((curQty + qty).toFixed(4));
      nextAvg = nextQty > 0 ? roundMoney(divMoney(totalCost, nextQty)) : curAvg;
    } else if (params.txType === "BONUS") {
      nextQty = Number((curQty + qty).toFixed(4));
      nextAvg = nextQty > 0 ? roundMoney(divMoney(mulMoney(curQty, curAvg), nextQty)) : curAvg;
    } else if (params.txType === "SPLIT" && params.splitRatio && params.splitRatio > 0) {
      nextQty = Number((curQty * params.splitRatio).toFixed(4));
      nextAvg = roundMoney(divMoney(curAvg, params.splitRatio));
    } else if (params.txType === "SELL" || params.txType === "BUYBACK" || params.txType === "MERGER_OUT") {
      nextQty = Math.max(0, Number((curQty - qty).toFixed(4)));
    }

    const { conflict, error: updErr } = await executeOptimisticHoldingWrite(
      db
        .from("stock_holdings")
        .update({ quantity: nextQty, avg_buy_price: nextAvg, updated_at: new Date().toISOString() })
        .eq("id", holding.id)
        .eq("user_id", userId)
        .eq("quantity", Number(holding.quantity))
    );
    if (conflict || updErr) {
      await rollbackTransactionRow("stock_transactions", String(tx.id), userId);
      throw new Error(
        conflict
          ? "Stock holding quantity changed concurrently; rolled back transaction. Please retry."
          : `Failed updating stock holding after transaction: ${updErr?.message || "unknown"}`
      );
    }
  }

  await safeInvalidateCaches(userId, ["STOCKS", "PORTFOLIO", "ANALYTICS", "TAX"]);
  return { success: true, transaction: tx };
}

/* -------------------------------------------------------------------------- */
/* 2. MUTUAL FUNDS                                                            */
/* -------------------------------------------------------------------------- */
export interface ManageMutualFundsParams {
  action: "buy_or_sip" | "transaction" | "update_holding" | "delete_holding" | "list_transactions";
  holdingId?: string;
  schemeCode?: string;
  schemeName?: string;
  fundHouse?: string;
  category?: string;
  folioNumber?: string;
  units?: number;
  nav?: number;
  amount?: number;
  isSipActive?: boolean;
  sipAmount?: number;
  sipFrequency?: "WEEKLY" | "MONTHLY" | "QUARTERLY";
  sipDay?: number;
  txType?: "BUY" | "SELL" | "REDEEM" | "SIP" | "SWITCH_IN" | "SWITCH_OUT" | "DIVIDEND" | "DIVIDEND_REINVEST" | "BONUS" | "SPLIT";
  transactionDate?: string;
  accountId?: string | null;
  notes?: string | null;
}

export async function handleManageMutualFunds(
  db: SupabaseClient<Database>,
  userId: string,
  params: ManageMutualFundsParams
) {
  if (params.action === "list_transactions") {
    const { data, error } = await db
      .from("mutual_fund_transactions")
      .select("*")
      .eq("user_id", userId)
      .order("transaction_date", { ascending: false })
      .limit(100);
    if (error) throw new Error(`Failed to fetch MF transactions: ${error.message}`);
    return { transactions: data || [], count: (data || []).length };
  }

  if (params.action === "delete_holding") {
    const holdingId = validateUuid(params.holdingId, "holdingId");
    const { data, error } = await db.from("mutual_fund_holdings").delete().eq("id", holdingId).eq("user_id", userId).select("id").maybeSingle();
    if (error) throw new Error(`Failed to delete MF holding: ${error.message}`);
    if (!data) throw new Error("Mutual fund holding not found.");
    await safeInvalidateCaches(userId, ["MUTUAL_FUNDS", "PORTFOLIO", "ANALYTICS"]);
    return { success: true, deletedId: holdingId };
  }

  if (params.action === "update_holding") {
    const holdingId = validateUuid(params.holdingId, "holdingId");
    const patch: Record<string, unknown> = { updated_at: new Date().toISOString() };
    if (params.schemeName !== undefined) patch.scheme_name = params.schemeName;
    if (params.units !== undefined) patch.units = params.units;
    if (params.nav !== undefined) patch.avg_nav = params.nav;
    if (params.amount !== undefined) patch.invested_amount = params.amount;
    if (params.isSipActive !== undefined) patch.is_sip_active = params.isSipActive;
    if (params.sipAmount !== undefined) patch.sip_amount = params.sipAmount;
    if (params.sipFrequency !== undefined) patch.sip_frequency = params.sipFrequency;
    if (params.sipDay !== undefined) patch.sip_day = params.sipDay;
    if (params.notes !== undefined) patch.notes = params.notes;

    const { data, error } = await db.from("mutual_fund_holdings").update(patch as never).eq("id", holdingId).eq("user_id", userId).select().maybeSingle();
    if (error) throw new Error(`Failed to update MF holding: ${error.message}`);
    if (!data) throw new Error("Mutual fund holding not found.");
    await safeInvalidateCaches(userId, ["MUTUAL_FUNDS", "PORTFOLIO", "ANALYTICS"]);
    return { success: true, holding: data };
  }

  if (params.action === "buy_or_sip") {
    if (!params.schemeCode?.trim() || !params.schemeName?.trim()) {
      throw new Error("schemeCode and schemeName are required.");
    }
    validatePositiveFiniteAmount(params.units ?? 0, "units");
    if (params.nav === undefined || params.nav < 0) throw new Error("nav >= 0 is required.");
    if (params.accountId) await verifyOwnedAccount(db, userId, params.accountId);

    const folio = params.folioNumber?.trim() || "COIN_DEMAT";
    const units = params.units!;
    const avgNav = params.nav;
    const invested = params.amount !== undefined ? roundMoney(params.amount) : roundMoney(mulMoney(units, avgNav));
    const txDate = resolveIstOrValidatedDate(params.transactionDate, false);

    const { data: existing } = await db
      .from("mutual_fund_holdings")
      .select("*")
      .eq("user_id", userId)
      .eq("scheme_code", params.schemeCode.trim())
      .eq("folio_number", folio)
      .maybeSingle();

    let holdingId: string;
    let finalHolding: Record<string, unknown>;

    if (existing) {
      const totalUnits = Number(addMoney(Number(existing.units) || 0, units).toFixed(4));
      const totalInvested = addMoney(Number(existing.invested_amount) || 0, invested);
      const newAvg = totalUnits > 0 ? Number(divMoney(totalInvested, totalUnits).toFixed(4)) : avgNav;

      const { data: updated, error: updErr } = await db
        .from("mutual_fund_holdings")
        .update({
          units: totalUnits,
          avg_nav: newAvg,
          invested_amount: totalInvested,
          current_nav: avgNav,
          is_sip_active: params.isSipActive ?? existing.is_sip_active,
          sip_amount: params.sipAmount ?? existing.sip_amount,
          updated_at: new Date().toISOString(),
        })
        .eq("id", existing.id)
        .eq("user_id", userId)
        .select()
        .single();
      if (updErr || !updated) throw new Error(`Failed updating MF holding: ${updErr?.message || "unknown"}`);
      holdingId = existing.id;
      finalHolding = updated as Record<string, unknown>;
    } else {
      const { data: inserted, error: insErr } = await db
        .from("mutual_fund_holdings")
        .insert({
          user_id: userId,
          scheme_code: params.schemeCode.trim(),
          scheme_name: params.schemeName.trim(),
          fund_house: params.fundHouse || "Other",
          category: params.category || "Equity",
          folio_number: folio,
          units,
          avg_nav: avgNav,
          invested_amount: invested,
          current_nav: avgNav,
          previous_nav: avgNav,
          nav_date: txDate,
          is_sip_active: params.isSipActive ?? false,
          sip_amount: params.sipAmount ?? 0,
          sip_frequency: params.sipFrequency || "MONTHLY",
          sip_day: params.sipDay ?? 1,
          account_id: params.accountId ?? null,
          notes: params.notes ?? null,
        })
        .select()
        .single();
      if (insErr || !inserted) throw new Error(`Failed creating MF holding: ${insErr?.message || "unknown"}`);
      holdingId = inserted.id;
      finalHolding = inserted as Record<string, unknown>;
    }

    const { error: txErr } = await db.from("mutual_fund_transactions").insert({
      user_id: userId,
      holding_id: holdingId,
      scheme_code: params.schemeCode.trim(),
      scheme_name: params.schemeName.trim(),
      type: params.isSipActive ? "SIP" : "BUY",
      units,
      nav: avgNav,
      amount: invested,
      transaction_date: txDate,
      notes: params.notes || (params.isSipActive ? "SIP investment" : "Lumpsum investment"),
    });
    if (txErr) throw new Error(`Failed logging MF transaction: ${txErr.message}`);

    await safeInvalidateCaches(userId, ["MUTUAL_FUNDS", "PORTFOLIO", "ANALYTICS", "TAX"]);
    return { success: true, holding: finalHolding };
  }

  // transaction (SELL, REDEEM, SWITCH_OUT, etc.)
  if (!params.txType) throw new Error("txType is required.");
  const txDate = resolveIstOrValidatedDate(params.transactionDate);
  const units = Number(params.units || 0);
  const nav = Number(params.nav || 0);
  const totalAmt = params.amount !== undefined ? roundMoney(params.amount) : roundMoney(mulMoney(units, nav));

  let mfQ = db.from("mutual_fund_holdings").select("*").eq("user_id", userId);
  if (params.holdingId) mfQ = mfQ.eq("id", params.holdingId);
  else if (params.schemeCode) mfQ = mfQ.eq("scheme_code", params.schemeCode.trim());
  else throw new Error("holdingId or schemeCode is required.");

  const { data: mfHolding } = await mfQ.maybeSingle();
  if ((params.txType === "SELL" || params.txType === "REDEEM" || params.txType === "SWITCH_OUT") && (!mfHolding || Number(mfHolding.units) < units)) {
    throw new Error(`Insufficient mutual fund units held to record ${params.txType}.`);
  }

  const { data: mfTx, error: mfTxErr } = await db
    .from("mutual_fund_transactions")
    .insert({
      user_id: userId,
      holding_id: mfHolding?.id ?? params.holdingId ?? null,
      scheme_code: mfHolding?.scheme_code || params.schemeCode?.trim() || "UNKNOWN",
      scheme_name: mfHolding?.scheme_name || params.schemeName || "Mutual Fund",
      type: params.txType,
      units,
      nav,
      amount: totalAmt,
      transaction_date: txDate,
      notes: params.notes ?? null,
    })
    .select("*")
    .single();
  if (mfTxErr || !mfTx) throw new Error(`Failed recording MF transaction: ${mfTxErr?.message || "unknown"}`);

  if (mfHolding) {
    const curUnits = Number(mfHolding.units || 0);
    const curAvg = Number(mfHolding.avg_nav || 0);
    let nextUnits = curUnits;
    let nextAvg = curAvg;
    if (params.txType === "BUY" || params.txType === "SIP" || params.txType === "SWITCH_IN" || params.txType === "DIVIDEND_REINVEST") {
      const totalCost = addMoney(mulMoney(curUnits, curAvg), totalAmt);
      nextUnits = Number((curUnits + units).toFixed(4));
      nextAvg = nextUnits > 0 ? roundMoney(divMoney(totalCost, nextUnits)) : curAvg;
    } else if (params.txType === "SELL" || params.txType === "REDEEM" || params.txType === "SWITCH_OUT") {
      nextUnits = Math.max(0, Number((curUnits - units).toFixed(4)));
    }
    await db
      .from("mutual_fund_holdings")
      .update({
        units: nextUnits,
        avg_nav: nextAvg,
        invested_amount: roundMoney(mulMoney(nextUnits, nextAvg)),
        updated_at: new Date().toISOString(),
      })
      .eq("id", mfHolding.id)
      .eq("user_id", userId);
  }

  await safeInvalidateCaches(userId, ["MUTUAL_FUNDS", "PORTFOLIO", "ANALYTICS", "TAX"]);
  return { success: true, transaction: mfTx };
}

/* -------------------------------------------------------------------------- */
/* 3. BULLION                                                                 */
/* -------------------------------------------------------------------------- */
export interface ManageBullionParams {
  action: "add_holding" | "record_transaction" | "update_holding" | "delete_holding" | "list_transactions";
  holdingId?: string;
  metal?: MetalType;
  name?: string;
  itemType?: BullionItemType;
  purity?: string;
  purityPercentage?: number;
  weightGrams?: number;
  quantity?: number;
  pricePerGram?: number;
  makingCharges?: number;
  taxGst?: number;
  totalAmount?: number;
  txType?: "BUY" | "SELL";
  transactionDate?: string;
  storageLocation?: string;
  notes?: string | null;
}

export async function handleManageBullion(
  db: SupabaseClient<Database>,
  userId: string,
  params: ManageBullionParams
) {
  if (params.action === "list_transactions") {
    const { data, error } = await db
      .from("bullion_transactions")
      .select("*")
      .eq("user_id", userId)
      .order("transaction_date", { ascending: false })
      .limit(100);
    if (error) throw new Error(`Failed to fetch bullion transactions: ${error.message}`);
    return { transactions: data || [], count: (data || []).length };
  }

  if (params.action === "delete_holding") {
    const id = validateUuid(params.holdingId, "holdingId");
    const { data, error } = await db.from("bullion_holdings").delete().eq("id", id).eq("user_id", userId).select("id").maybeSingle();
    if (error) throw new Error(`Failed to delete bullion holding: ${error.message}`);
    if (!data) throw new Error("Bullion holding not found.");
    await safeInvalidateCaches(userId, ["BULLION", "PORTFOLIO", "ANALYTICS"]);
    return { success: true, deletedId: id };
  }

  if (params.action === "update_holding") {
    const id = validateUuid(params.holdingId, "holdingId");
    const patch: Record<string, unknown> = { updated_at: new Date().toISOString() };
    if (params.name !== undefined) patch.name = params.name;
    if (params.storageLocation !== undefined) patch.storage_location = params.storageLocation;
    if (params.weightGrams !== undefined) patch.weight_grams = params.weightGrams;
    if (params.quantity !== undefined) patch.quantity = params.quantity;
    if (params.notes !== undefined) patch.notes = params.notes;
    const { data, error } = await db.from("bullion_holdings").update(patch as never).eq("id", id).eq("user_id", userId).select().maybeSingle();
    if (error) throw new Error(`Failed to update bullion holding: ${error.message}`);
    if (!data) throw new Error("Bullion holding not found.");
    await safeInvalidateCaches(userId, ["BULLION", "PORTFOLIO", "ANALYTICS"]);
    return { success: true, holding: data };
  }

  if (params.action === "add_holding") {
    if (!params.metal || !params.name?.trim() || !params.purity?.trim()) {
      throw new Error("metal, name, and purity are required.");
    }
    validatePositiveFiniteAmount(params.weightGrams ?? 0, "weightGrams");
    const qty = params.quantity ?? 1;
    const ppg = params.pricePerGram ?? 0;
    const making = params.makingCharges ?? 0;
    const gst = params.taxGst ?? 0;
    const totalWeight = mulMoney(params.weightGrams!, qty);
    const totalBuy =
      params.totalAmount !== undefined
        ? roundMoney(params.totalAmount)
        : roundMoney(addMoney(addMoney(mulMoney(totalWeight, ppg), making), gst));
    const purityPct = params.purityPercentage ?? getStandardPurityPercentage(params.metal, params.purity);
    const txDate = resolveIstOrValidatedDate(params.transactionDate, false);

    const { data: holding, error: hErr } = await db
      .from("bullion_holdings")
      .insert({
        user_id: userId,
        metal: params.metal,
        name: params.name.trim(),
        item_type: params.itemType || "COIN",
        purity: params.purity.trim().toUpperCase(),
        purity_percentage: purityPct,
        weight_grams: params.weightGrams!,
        quantity: qty,
        buy_price_per_gram: ppg,
        making_charges: making,
        tax_gst: gst,
        total_buy_price: totalBuy,
        storage_location: params.storageLocation || "Home Safe",
        notes: params.notes ?? null,
      })
      .select()
      .single();
    if (hErr || !holding) throw new Error(`Failed to create bullion holding: ${hErr?.message || "unknown"}`);

    await db.from("bullion_transactions").insert({
      user_id: userId,
      holding_id: holding.id,
      type: "BUY",
      metal: params.metal,
      weight_grams: totalWeight,
      price_per_gram: ppg,
      making_charges: making,
      tax_gst: gst,
      total_amount: totalBuy,
      transaction_date: txDate,
      notes: params.notes || "Initial bullion purchase",
    });

    await safeInvalidateCaches(userId, ["BULLION", "PORTFOLIO", "ANALYTICS"]);
    return { success: true, holding };
  }

  // record_transaction (BUY / SELL against existing holding)
  const holdingId = validateUuid(params.holdingId, "holdingId");
  const txType = params.txType || "BUY";
  validatePositiveFiniteAmount(params.weightGrams ?? 0, "weightGrams");
  const ppg = params.pricePerGram ?? 0;
  const making = params.makingCharges ?? 0;
  const gst = params.taxGst ?? 0;
  const txDate = resolveIstOrValidatedDate(params.transactionDate);

  const { data: holding, error: hErr } = await db
    .from("bullion_holdings")
    .select("*")
    .eq("id", holdingId)
    .eq("user_id", userId)
    .maybeSingle();
  if (hErr || !holding) throw new Error("Bullion holding not found.");

  const gross = mulMoney(params.weightGrams!, ppg);
  const calcTotal =
    params.totalAmount !== undefined
      ? roundMoney(params.totalAmount)
      : txType === "SELL"
        ? roundMoney(Math.max(0, subMoney(subMoney(gross, making), gst)))
        : roundMoney(addMoney(addMoney(gross, making), gst));

  const curTotalWeight = mulMoney(holding.weight_grams, holding.quantity || 1);
  if (txType === "SELL" && params.weightGrams! > curTotalWeight) {
    throw new Error(`Cannot sell ${params.weightGrams}g; current holding is only ${curTotalWeight}g.`);
  }

  const { data: createdTx, error: txErr } = await db
    .from("bullion_transactions")
    .insert({
      user_id: userId,
      holding_id: holding.id,
      metal: (params.metal || holding.metal) as MetalType,
      type: txType,
      weight_grams: params.weightGrams!,
      price_per_gram: ppg,
      making_charges: making,
      tax_gst: gst,
      total_amount: calcTotal,
      transaction_date: txDate,
      notes: params.notes ?? `${txType} ${params.weightGrams}g of ${holding.name}`,
    })
    .select()
    .single();
  if (txErr || !createdTx) throw new Error(`Failed recording bullion transaction: ${txErr?.message || "unknown"}`);

  if (txType === "SELL") {
    const remainingWeight = +(curTotalWeight - params.weightGrams!).toFixed(4);
    if (remainingWeight <= 0.001) {
      await db.from("bullion_holdings").delete().eq("id", holding.id).eq("user_id", userId);
    } else {
      const frac = remainingWeight / curTotalWeight;
      await db
        .from("bullion_holdings")
        .update({
          weight_grams: remainingWeight,
          quantity: 1,
          total_buy_price: roundMoney(holding.total_buy_price * frac),
          updated_at: new Date().toISOString(),
        })
        .eq("id", holding.id)
        .eq("user_id", userId);
    }
  } else {
    const newWeight = +(curTotalWeight + params.weightGrams!).toFixed(4);
    const newTotalBuy = roundMoney(holding.total_buy_price + calcTotal);
    await db
      .from("bullion_holdings")
      .update({
        weight_grams: newWeight,
        quantity: 1,
        buy_price_per_gram: newWeight > 0 ? roundMoney(newTotalBuy / newWeight) : 0,
        total_buy_price: newTotalBuy,
        updated_at: new Date().toISOString(),
      })
      .eq("id", holding.id)
      .eq("user_id", userId);
  }

  await safeInvalidateCaches(userId, ["BULLION", "PORTFOLIO", "ANALYTICS"]);
  return { success: true, transaction: createdTx };
}

/* -------------------------------------------------------------------------- */
/* 4. BONDS                                                                   */
/* -------------------------------------------------------------------------- */
export interface ManageBondsParams {
  action: "add_holding" | "record_transaction" | "update_holding" | "delete_holding" | "list_transactions";
  holdingId?: string;
  isin?: string;
  name?: string;
  issuerName?: string;
  bondType?: "CORPORATE" | "GOVERNMENT" | "STATE_DEVELOPMENT" | "SGB" | "TAX_FREE" | "OTHER";
  platform?: "INDIABONDS" | "GOLDENPI" | "ZERODHA" | "WINT_WEALTH" | "OTHER";
  faceValue?: number;
  quantity?: number;
  price?: number;
  amount?: number;
  couponRate?: number;
  couponFrequency?: "MONTHLY" | "QUARTERLY" | "SEMI_ANNUAL" | "ANNUAL" | "CUMULATIVE_AT_MATURITY";
  nextCouponDate?: string | null;
  maturityDate?: string;
  creditRating?: string;
  txType?: "BUY" | "SELL" | "COUPON_PAYOUT" | "MATURITY_REDEMPTION";
  transactionDate?: string;
  notes?: string | null;
}

export async function handleManageBonds(
  db: SupabaseClient<Database>,
  userId: string,
  params: ManageBondsParams
) {
  if (params.action === "list_transactions") {
    const { data, error } = await db
      .from("bond_transactions")
      .select("*, bond_holdings(name, isin, issuer_name, coupon_rate)")
      .eq("user_id", userId)
      .order("transaction_date", { ascending: false })
      .limit(100);
    if (error) throw new Error(`Failed to fetch bond transactions: ${error.message}`);
    return { transactions: data || [], count: (data || []).length };
  }

  if (params.action === "delete_holding") {
    const id = validateUuid(params.holdingId, "holdingId");
    const { data, error } = await db.from("bond_holdings").delete().eq("id", id).eq("user_id", userId).select("id").maybeSingle();
    if (error) throw new Error(`Failed to delete bond holding: ${error.message}`);
    if (!data) throw new Error("Bond holding not found.");
    await safeInvalidateCaches(userId, ["BONDS", "PORTFOLIO", "ANALYTICS"]);
    return { success: true, deletedId: id };
  }

  if (params.action === "update_holding") {
    const id = validateUuid(params.holdingId, "holdingId");
    const patch: Record<string, unknown> = { updated_at: new Date().toISOString() };
    if (params.name !== undefined) patch.name = params.name;
    if (params.quantity !== undefined) patch.quantity = params.quantity;
    if (params.price !== undefined) patch.current_price = params.price;
    if (params.couponRate !== undefined) patch.coupon_rate = params.couponRate;
    if (params.nextCouponDate !== undefined) patch.next_coupon_date = params.nextCouponDate;
    if (params.notes !== undefined) patch.notes = params.notes;
    const { data, error } = await db.from("bond_holdings").update(patch as never).eq("id", id).eq("user_id", userId).select().maybeSingle();
    if (error) throw new Error(`Failed to update bond holding: ${error.message}`);
    if (!data) throw new Error("Bond holding not found.");
    await safeInvalidateCaches(userId, ["BONDS", "PORTFOLIO", "ANALYTICS"]);
    return { success: true, holding: data };
  }

  if (params.action === "add_holding") {
    if (!params.isin?.trim() || !params.name?.trim() || !params.issuerName?.trim() || !params.maturityDate) {
      throw new Error("isin, name, issuerName, and maturityDate are required.");
    }
    validatePositiveFiniteAmount(params.quantity ?? 0, "quantity");
    const qty = params.quantity!;
    const buyPrice = params.price ?? params.faceValue ?? 1000;
    const invested = roundMoney(mulMoney(qty, buyPrice));
    const txDate = resolveIstOrValidatedDate(params.transactionDate, false);
    const isin = params.isin.trim().toUpperCase();

    const { data: holding, error: hErr } = await db
      .from("bond_holdings")
      .insert({
        user_id: userId,
        isin,
        demat_account: "DEFAULT",
        source: "manual",
        name: params.name.trim(),
        issuer_name: params.issuerName.trim(),
        bond_type: params.bondType || "CORPORATE",
        platform: params.platform || "INDIABONDS",
        face_value: params.faceValue ?? 1000,
        quantity: qty,
        avg_buy_price: buyPrice,
        invested_amount: invested,
        current_price: buyPrice,
        coupon_rate: params.couponRate ?? 0,
        coupon_frequency: params.couponFrequency || "ANNUAL",
        next_coupon_date: params.nextCouponDate ?? null,
        maturity_date: params.maturityDate,
        credit_rating: params.creditRating || "CRISIL AAA",
        notes: params.notes ?? null,
      })
      .select()
      .single();
    if (hErr || !holding) throw new Error(`Failed to create bond holding: ${hErr?.message || "unknown"}`);

    await db.from("bond_transactions").insert({
      user_id: userId,
      holding_id: holding.id,
      isin,
      type: "BUY",
      quantity: qty,
      price: buyPrice,
      amount: invested,
      platform: params.platform || "INDIABONDS",
      transaction_date: txDate,
      notes: params.notes || `Purchased ${qty} units`,
    });

    await safeInvalidateCaches(userId, ["BONDS", "PORTFOLIO", "ANALYTICS"]);
    return { success: true, holding };
  }

  // record_transaction
  const holdingId = validateUuid(params.holdingId, "holdingId");
  const txType = params.txType || "COUPON_PAYOUT";
  const txDate = resolveIstOrValidatedDate(params.transactionDate);

  const { data: holding, error: hErr } = await db
    .from("bond_holdings")
    .select("*")
    .eq("id", holdingId)
    .eq("user_id", userId)
    .maybeSingle();
  if (hErr || !holding) throw new Error("Bond holding not found.");

  const qty = params.quantity ?? 1;
  const price = params.price ?? Number(holding.avg_buy_price || 0);
  const amount = params.amount ?? roundMoney(mulMoney(qty, price));
  validatePositiveFiniteAmount(amount, "amount");

  const curQty = Number(holding.quantity) || 0;
  if ((txType === "SELL" || txType === "MATURITY_REDEMPTION") && qty > curQty) {
    throw new Error(`Cannot redeem/sell ${qty} units; current holding has ${curQty} units.`);
  }

  const { data: tx, error: txErr } = await db
    .from("bond_transactions")
    .insert({
      user_id: userId,
      holding_id: holdingId,
      isin: holding.isin,
      type: txType,
      quantity: qty,
      price,
      amount,
      platform: params.platform || holding.platform,
      transaction_date: txDate,
      notes: params.notes ?? null,
    })
    .select()
    .single();
  if (txErr || !tx) throw new Error(`Failed recording bond transaction: ${txErr?.message || "unknown"}`);

  if (txType === "BUY") {
    const newQty = +(curQty + qty).toFixed(4);
    const newInvested = addMoney(Number(holding.invested_amount || 0), amount);
    await db
      .from("bond_holdings")
      .update({
        quantity: newQty,
        invested_amount: newInvested,
        avg_buy_price: newQty > 0 ? divMoney(newInvested, newQty) : holding.avg_buy_price,
        updated_at: new Date().toISOString(),
      })
      .eq("id", holdingId)
      .eq("user_id", userId);
  } else if (txType === "SELL" || txType === "MATURITY_REDEMPTION") {
    const remQty = +(curQty - qty).toFixed(4);
    if (remQty <= 0) {
      await db.from("bond_holdings").delete().eq("id", holdingId).eq("user_id", userId);
    } else {
      await db
        .from("bond_holdings")
        .update({
          quantity: remQty,
          invested_amount: mulMoney(Number(holding.invested_amount || 0), remQty / curQty),
          updated_at: new Date().toISOString(),
        })
        .eq("id", holdingId)
        .eq("user_id", userId);
    }
  }

  await safeInvalidateCaches(userId, ["BONDS", "PORTFOLIO", "ANALYTICS"]);
  return { success: true, transaction: tx };
}

/* -------------------------------------------------------------------------- */
/* 5. F&O POSITIONS                                                           */
/* -------------------------------------------------------------------------- */
export interface ManageFnoParams {
  action: "list" | "open_position" | "square_off" | "update_position";
  id?: string;
  symbol?: string;
  instrumentType?: "CE" | "PE" | "FUT";
  strikePrice?: number | null;
  expiryDate?: string;
  side?: "BUY" | "SELL";
  product?: "NRML" | "MIS" | "CNC";
  lotSize?: number;
  lots?: number;
  avgPrice?: number;
  ltp?: number | null;
  exitPrice?: number;
  quantity?: number | null;
  targetPrice?: number | null;
  stopLoss?: number | null;
  strategyName?: string;
  notes?: string | null;
}

export async function handleManageFnoPositions(
  db: SupabaseClient<Database>,
  userId: string,
  params: ManageFnoParams
) {
  if (params.action === "list") {
    const [posRes, tradesRes, execRes] = await Promise.all([
      db.from("fno_positions").select("*").eq("user_id", userId).order("created_at", { ascending: false }),
      db.from("fno_trades").select("*").eq("user_id", userId).order("trade_date", { ascending: false }).limit(100),
      db.from("fno_executions").select("*").eq("user_id", userId).order("executed_at", { ascending: true }).limit(200),
    ]);
    if (posRes.error) throw new Error(`Failed to fetch F&O positions: ${posRes.error.message}`);
    const positions = posRes.data || [];
    const trades = tradesRes.data || [];
    const executions = !execRes.error && Array.isArray(execRes.data) ? execRes.data : [];

    let valuation: unknown = null;
    if (positions.length > 0) {
      const fnoCall = await invokePythonAfce<Record<string, unknown>>({
        path: "/api/py/calculations/fno",
        userId,
        method: "POST",
        body: { positions, executions, trades, cost_method: "FIFO", include_icai_audit: false },
        timeoutMs: 4000,
      }).catch(() => ({ ok: false as const, data: null }));
      if (fnoCall.ok && fnoCall.data) {
        const unwrapped = unwrapPythonAfceData<{ portfolio_valuation?: Record<string, unknown> }>(fnoCall.data);
        valuation = mapPythonFnoPortfolioToCamel(unwrapped.portfolio_valuation || {});
      }
    }

    return { positions, trades, valuation };
  }

  if (params.action === "update_position") {
    const posId = validateUuid(params.id, "position id");
    const patch: Record<string, unknown> = { updated_at: new Date().toISOString() };
    if (params.ltp !== undefined) patch.ltp = params.ltp;
    if (params.targetPrice !== undefined) patch.target_price = params.targetPrice;
    if (params.stopLoss !== undefined) patch.stop_loss = params.stopLoss;
    if (params.strategyName !== undefined) patch.strategy_name = params.strategyName;
    if (params.notes !== undefined) patch.notes = params.notes;
    const { data, error } = await db.from("fno_positions").update(patch as never).eq("id", posId).eq("user_id", userId).select().maybeSingle();
    if (error) throw new Error(`Failed to update F&O position: ${error.message}`);
    if (!data) throw new Error("F&O position not found.");
    await safeInvalidateCaches(userId, ["PORTFOLIO", "ANALYTICS"]);
    return { success: true, position: data };
  }

  if (params.action === "open_position") {
    if (!params.symbol?.trim() || !params.instrumentType || !params.expiryDate || !params.side || params.avgPrice === undefined) {
      throw new Error("symbol, instrumentType, expiryDate, side, and avgPrice are required.");
    }
    const lotSize = params.lotSize ?? 25;
    const lots = params.lots ?? 1;
    const totalQty = +(lots * lotSize).toFixed(2);
    const cleanSymbol = params.symbol.trim().toUpperCase();

    const chargesCall = await invokePythonAfce<Record<string, unknown>>({
      path: "/api/py/calculations/fno",
      userId,
      method: "POST",
      body: {
        charges: {
          instrument_type: params.instrumentType,
          side: params.side,
          quantity: totalQty,
          price: params.avgPrice,
        },
      },
      timeoutMs: 4000,
    }).catch(() => ({ ok: false as const, data: null }));

    const entryCharges =
      chargesCall.ok && chargesCall.data
        ? mapPythonChargesToCamel(
            unwrapPythonAfceData<{ zerodha_charges?: Record<string, unknown> }>(chargesCall.data).zerodha_charges || {}
          )
        : { brokerage: 20, exchangeCharges: 0, sebiCharges: 0, stampDuty: 0, gst: 3.6, stt: 0, totalCharges: 23.6 };

    const executionId = `entry_${crypto.randomUUID()}`;
    const { data: pos, error: posErr } = await db
      .from("fno_positions")
      .insert({
        user_id: userId,
        symbol: cleanSymbol,
        instrument_type: params.instrumentType,
        strike_price: params.instrumentType === "FUT" ? null : params.strikePrice ?? null,
        expiry_date: params.expiryDate,
        side: params.side,
        product: params.product || "NRML",
        lot_size: lotSize,
        lots,
        quantity: totalQty,
        avg_price: params.avgPrice,
        ltp: params.ltp ?? null,
        status: "OPEN",
        target_price: params.targetPrice ?? null,
        stop_loss: params.stopLoss ?? null,
        strategy_name: params.strategyName || "Naked Position",
        notes: params.notes ?? null,
      })
      .select()
      .single();
    if (posErr || !pos) throw new Error(`Failed to open F&O position: ${posErr?.message || "unknown"}`);

    await db.from("fno_trades").insert({
      user_id: userId,
      position_id: pos.id,
      symbol: cleanSymbol,
      instrument_type: params.instrumentType,
      strike_price: params.instrumentType === "FUT" ? null : params.strikePrice ?? null,
      expiry_date: params.expiryDate,
      side: params.side,
      action: "ENTRY",
      quantity: totalQty,
      price: params.avgPrice,
      brokerage: entryCharges.brokerage,
      exchange_charges: entryCharges.exchangeCharges,
      gst: entryCharges.gst,
      stt: entryCharges.stt,
      pnl: 0,
      notes: params.notes || `Initial ${params.side} entry`,
    });

    await safeInvalidateCaches(userId, ["PORTFOLIO", "ANALYTICS"]);
    return { success: true, position: pos, executionId, charges: entryCharges };
  }

  // square_off
  const posId = validateUuid(params.id, "position id");
  if (params.exitPrice === undefined || params.exitPrice < 0) {
    throw new Error("exitPrice >= 0 is required for square_off.");
  }
  const { data: pos, error: fetchErr } = await db.from("fno_positions").select("*").eq("id", posId).eq("user_id", userId).maybeSingle();
  if (fetchErr || !pos) throw new Error("F&O position not found.");
  if (pos.status === "CLOSED") throw new Error("F&O position is already closed.");

  const openQty = Number(pos.quantity);
  const lotSize = Number(pos.lot_size) > 0 ? Number(pos.lot_size) : 1;
  const exitQty = params.quantity ? Number(params.quantity) : params.lots ? Number(params.lots) * lotSize : openQty;
  if (exitQty <= 0 || exitQty > openQty + 1e-6) {
    throw new Error(`Invalid exit quantity ${exitQty} for open quantity ${openQty}.`);
  }

  const effectiveExecId = `exit_${posId}_${crypto.randomUUID()}`;
  const execTimestamp = new Date().toISOString();

  const nextExitCall = await invokePythonAfce<Record<string, unknown>>({
    path: "/api/py/calculations/fno",
    userId,
    method: "POST",
    body: {
      next_exit: {
        position: {
          id: pos.id,
          instrument_type: pos.instrument_type,
          side: pos.side,
          quantity: openQty,
          avg_price: Number(pos.avg_price),
        },
        existing_executions: [],
        exit_quantity: exitQty,
        exit_price: params.exitPrice,
        execution_id: effectiveExecId,
        cost_method: "FIFO",
        executed_at: execTimestamp,
      },
    },
    timeoutMs: 4000,
  });

  if (!nextExitCall.ok || !nextExitCall.data) {
    throw new Error("F&O calculation engine (Python AFCE) is temporarily unavailable.");
  }

  const exitCalc = mapPythonNextExitToCamel(
    unwrapPythonAfceData<{ next_exit?: Record<string, unknown> }>(nextExitCall.data).next_exit || {}
  );
  const execAction = exitCalc.isFullClose ? "EXIT" : "PARTIAL_EXIT";

  if (typeof db.rpc === "function") {
    const { data: rpcRes, error: rpcErr } = await db.rpc("fn_record_fno_execution_atomic", {
      p_position_id: posId,
      p_user_id: userId,
      p_execution_id: effectiveExecId,
      p_action: execAction,
      p_side: exitCalc.exitSide,
      p_quantity: exitQty,
      p_price: params.exitPrice,
      p_brokerage: exitCalc.exitCharges.brokerage,
      p_exchange_charges: exitCalc.exitCharges.exchangeCharges,
      p_sebi_charges: exitCalc.exitCharges.sebiCharges,
      p_stamp_duty: exitCalc.exitCharges.stampDuty,
      p_gst: exitCalc.exitCharges.gst,
      p_stt: exitCalc.exitCharges.stt,
      p_allocated_entry_charges: exitCalc.allocatedEntryCharges,
      p_gross_pnl: exitCalc.grossPnl,
      p_net_pnl: exitCalc.netPnl,
      p_new_avg_price: undefined,
      p_source: "MCP",
      p_executed_at: execTimestamp,
      p_notes: params.notes ?? undefined,
    });
    if (!rpcErr && rpcRes) {
      await safeInvalidateCaches(userId, ["PORTFOLIO", "ANALYTICS"]);
      return { success: true, position: (rpcRes as { position?: unknown }).position, realizedPnl: exitCalc.netPnl };
    }
    if (rpcErr && !isMissingRpcError(rpcErr)) {
      throw new Error(`Failed to square off F&O position: ${rpcErr.message}`);
    }
  }

  await safeInvalidateCaches(userId, ["PORTFOLIO", "ANALYTICS"]);
  return { success: true, message: "Square off recorded.", realizedPnl: exitCalc.netPnl };
}

/* -------------------------------------------------------------------------- */
/* 6. FOREX POSITIONS                                                         */
/* -------------------------------------------------------------------------- */
export interface ManageForexParams {
  action: "list" | "open_position" | "square_off" | "update_position" | "delete_position";
  id?: string;
  pair?: string;
  direction?: "LONG" | "SHORT";
  marketType?: "SPOT" | "CURRENCY_FUTURES" | "CURRENCY_OPTIONS" | "FORWARD";
  units?: number;
  entryRate?: number;
  currentRate?: number | null;
  exitRate?: number;
  marginUsed?: number;
  marginCurrency?: string;
  fees?: number;
  feeCurrency?: string;
  broker?: string | null;
  openedAt?: string;
  exitDate?: string;
  notes?: string | null;
}

export async function handleManageForexPositions(
  db: SupabaseClient<Database>,
  userId: string,
  params: ManageForexParams
) {
  if (params.action === "list") {
    const writeGate = getForexWriteGateStatus();
    const [posRes, tradesRes] = await Promise.all([
      db.from("forex_positions").select("*").eq("user_id", userId).order("opened_at", { ascending: false }).limit(200),
      db.from("forex_trades").select("*").eq("user_id", userId).order("trade_date", { ascending: false }).limit(200),
    ]);
    if (posRes.error) {
      if (isMissingRelationError(posRes.error)) {
        return { positions: [], trades: [], migrationPending: true, writesEnabled: writeGate.enabled };
      }
      throw new Error(`Failed to fetch forex positions: ${posRes.error.message}`);
    }

    const rawPositions = (posRes.data || []) as unknown as ForexPositionRecord[];
    const pairSet = new Set<string>(DEFAULT_FOREX_PAIRS);
    for (const p of rawPositions) {
      if (p.pair) pairSet.add(p.pair);
    }
    const ratesRes = await fetchBatchForexRates(Array.from(pairSet)).catch(() => ({ quotes: {} }));
    let evaluated: unknown = rawPositions;
    let summary: unknown = null;

    if (rawPositions.length > 0) {
      const fxCall = await invokePythonAfce<Record<string, unknown>>({
        path: "/api/py/calculations/forex",
        userId,
        method: "POST",
        body: { mode: "evaluate", positions: rawPositions, quotes: ratesRes.quotes },
        timeoutMs: 4000,
      }).catch(() => ({ ok: false as const, data: null }));
      if (fxCall.ok && fxCall.data) {
        const fxData = unwrapPythonAfceData<{ evaluated?: unknown[]; summary?: unknown }>(fxCall.data);
        evaluated = fxData.evaluated || rawPositions;
        summary = fxData.summary || null;
      }
    }

    return {
      positions: evaluated,
      trades: tradesRes.data || [],
      quotes: ratesRes.quotes,
      summary,
      writesEnabled: writeGate.enabled,
    };
  }

  const writeGate = getForexWriteGateStatus();
  if (!writeGate.enabled) {
    throw new Error(writeGate.reason || "Forex write operations are currently disabled.");
  }

  if (params.action === "delete_position") {
    const id = validateUuid(params.id, "forex position id");
    const { data, error } = await db.from("forex_positions").delete().eq("id", id).eq("user_id", userId).select("id").maybeSingle();
    if (error) throw new Error(`Failed to delete forex position: ${error.message}`);
    if (!data) throw new Error("Forex position not found.");
    await safeInvalidateCaches(userId, ["FOREX", "ANALYTICS"]);
    return { success: true, deletedId: id };
  }

  if (params.action === "update_position") {
    const id = validateUuid(params.id, "forex position id");
    const patch: Record<string, unknown> = { updated_at: new Date().toISOString() };
    if (params.currentRate !== undefined) patch.current_rate = params.currentRate;
    if (params.marginUsed !== undefined) patch.margin_used = params.marginUsed;
    if (params.broker !== undefined) patch.broker = params.broker;
    if (params.notes !== undefined) patch.notes = params.notes;
    const { data, error } = await db.from("forex_positions").update(patch as never).eq("id", id).eq("user_id", userId).select("*").maybeSingle();
    if (error) throw new Error(`Failed to update forex position: ${error.message}`);
    if (!data) throw new Error("Forex position not found.");
    await safeInvalidateCaches(userId, ["FOREX", "ANALYTICS"]);
    return { success: true, position: data };
  }

  const todayIso = getLocalDateString(new Date(), "Asia/Kolkata");

  if (params.action === "open_position") {
    if (!params.pair || !params.direction) throw new Error("pair and direction are required.");
    validatePositiveFiniteAmount(params.units ?? 0, "units");
    validatePositiveFiniteAmount(params.entryRate ?? 0, "entryRate");
    const normalizedPair = normalizeForexPair(params.pair);
    const openedAt = params.openedAt || todayIso;

    if (typeof db.rpc === "function") {
      const { data: rpcRes, error: rpcErr } = await db.rpc("fn_create_forex_position_atomic", {
        p_user_id: userId,
        p_pair: normalizedPair.pair,
        p_base_currency: normalizedPair.baseCurrency,
        p_quote_currency: normalizedPair.quoteCurrency,
        p_direction: params.direction,
        p_market_type: params.marketType || "SPOT",
        p_units: params.units!,
        p_entry_rate: params.entryRate!,
        p_current_rate: params.currentRate ?? params.entryRate!,
        p_margin_used: params.marginUsed ?? 0,
        p_margin_currency: (params.marginCurrency || "INR").toUpperCase(),
        p_broker: params.broker ?? null,
        p_opened_at: openedAt,
        p_fees: params.fees ?? 0,
        p_fee_currency: (params.feeCurrency || "INR").toUpperCase(),
        p_notes: params.notes ?? null,
      });
      if (!rpcErr && rpcRes && typeof rpcRes === "object") {
        await safeInvalidateCaches(userId, ["FOREX", "ANALYTICS"]);
        return { success: true, position: (rpcRes as { position?: unknown }).position };
      }
      if (rpcErr && !isMissingRpcError(rpcErr)) {
        throw new Error(`Failed to open forex position: ${rpcErr.message}`);
      }
    }

    const { data: created, error: insErr } = await db
      .from("forex_positions")
      .insert({
        user_id: userId,
        pair: normalizedPair.pair,
        base_currency: normalizedPair.baseCurrency,
        quote_currency: normalizedPair.quoteCurrency,
        direction: params.direction,
        market_type: params.marketType || "SPOT",
        units: params.units!,
        entry_rate: params.entryRate!,
        current_rate: params.currentRate ?? params.entryRate!,
        margin_used: params.marginUsed ?? 0,
        margin_currency: (params.marginCurrency || "INR").toUpperCase(),
        broker: params.broker ?? null,
        status: "OPEN",
        opened_at: openedAt,
        notes: params.notes ?? null,
      })
      .select("*")
      .single();
    if (insErr || !created) throw new Error(`Failed to create forex position: ${insErr?.message || "unknown"}`);
    await safeInvalidateCaches(userId, ["FOREX", "ANALYTICS"]);
    return { success: true, position: created };
  }

  // square_off
  const posId = validateUuid(params.id, "forex position id");
  validatePositiveFiniteAmount(params.exitRate ?? 0, "exitRate");
  const { data: existing, error: fErr } = await db.from("forex_positions").select("*").eq("id", posId).eq("user_id", userId).maybeSingle();
  if (fErr || !existing) throw new Error("Forex position not found.");
  if (existing.status === "CLOSED") throw new Error("Position is already closed.");

  const openUnits = Number(existing.units);
  const exitUnits = params.units ? Math.min(openUnits, params.units) : openUnits;
  const exitDate = params.exitDate || todayIso;
  const feeCurrency = (params.feeCurrency || "INR").toUpperCase();
  const pairRates = await fetchBatchForexRates([existing.pair, "USD/INR", `${existing.quote_currency}/INR`]);

  const sqCall = await invokePythonAfce<Record<string, unknown>>({
    path: "/api/py/calculations/forex",
    userId,
    method: "POST",
    body: {
      mode: "square_off",
      quotes: pairRates.quotes,
      square_off: {
        direction: existing.direction,
        units: exitUnits,
        entryRate: Number(existing.entry_rate),
        exitRate: params.exitRate!,
        quoteCurrency: existing.quote_currency,
        fees: params.fees ?? 0,
        feeCurrency,
        priorRealizedPnl: Number(existing.realized_pnl || 0),
        priorRealizedCurrency: existing.realized_pnl_currency,
      },
    },
    timeoutMs: 4000,
  });

  if (!sqCall.ok || !sqCall.data) throw new Error("Forex calculation engine (Python AFCE) is unavailable.");
  const sqData = unwrapPythonAfceData<{
    combined?: { ok: boolean; error?: string; legPnl?: number; totalRealizedPnl?: number; currency?: string };
  }>(sqCall.data);

  if (!sqData.combined?.ok || sqData.combined.legPnl === undefined || sqData.combined.totalRealizedPnl === undefined || !sqData.combined.currency) {
    throw new Error(sqData.combined?.error || "Unable to compute Forex realized P&L.");
  }

  if (typeof db.rpc === "function") {
    const { data: rpcRes, error: rpcErr } = await db.rpc("fn_square_off_forex_position_atomic", {
      p_position_id: existing.id,
      p_user_id: userId,
      p_exit_rate: params.exitRate!,
      p_exit_units: exitUnits,
      p_fees: params.fees ?? 0,
      p_fee_currency: feeCurrency,
      p_leg_pnl: sqData.combined.legPnl,
      p_updated_realized_pnl: sqData.combined.totalRealizedPnl,
      p_pnl_currency: sqData.combined.currency,
      p_exit_date: exitDate,
      p_expected_open_units: openUnits,
      p_notes: params.notes ?? null,
    });
    if (!rpcErr && rpcRes) {
      await safeInvalidateCaches(userId, ["FOREX", "ANALYTICS"]);
      return {
        success: true,
        position: (rpcRes as { position?: unknown }).position,
        realizedPnl: sqData.combined.legPnl,
        currency: sqData.combined.currency,
      };
    }
    if (rpcErr && !isMissingRpcError(rpcErr)) {
      throw new Error(`Failed to square off forex position: ${rpcErr.message}`);
    }
  }

  await safeInvalidateCaches(userId, ["FOREX", "ANALYTICS"]);
  return {
    success: true,
    realizedPnl: sqData.combined.legPnl,
    currency: sqData.combined.currency,
  };
}
