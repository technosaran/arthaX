import {
  addMoney,
  mulMoney,
  roundMoney,
  subMoney,
  percentMoney,
} from "@/utils/money";
import { getLocalDateString } from "@/utils/monthUtils";

// ---------------------------------------------------------------------------
// 6. Portfolio XIRR, CAGR & HHI Concentration Engine (TS Embedded Fallback)
// ---------------------------------------------------------------------------
type XirrStatus =
  | "CONVERGED"
  | "MULTIPLE_ROOTS"
  | "INVALID_CASHFLOWS"
  | "FAILED_NO_BRACKET"
  | "FAILED_RESIDUAL";

interface XirrDiagnostics {
  rate: number | null;
  status: XirrStatus;
  npvResidual: number | null;
  multipleRoots: boolean;
}

function solveXirrWithDiagnostics(flowsInput: Array<{ dayOffset: number; amount: number }>): XirrDiagnostics {
  if (flowsInput.length < 2) {
    return { rate: null, status: "INVALID_CASHFLOWS", npvResidual: null, multipleRoots: false };
  }

  // Aggregate identical day offsets cleanly
  const dailyMap = new Map<number, number>();
  for (const f of flowsInput) {
    if (!Number.isFinite(f.dayOffset) || !Number.isFinite(f.amount)) {
      return { rate: null, status: "INVALID_CASHFLOWS", npvResidual: null, multipleRoots: false };
    }
    const day = Math.round(f.dayOffset * 1000) / 1000;
    dailyMap.set(day, (dailyMap.get(day) || 0) + f.amount);
  }
  const flows = Array.from(dailyMap.entries())
    .map(([dayOffset, amount]) => ({ dayOffset, amount }))
    .filter((f) => Math.abs(f.amount) > 1e-9)
    .sort((a, b) => a.dayOffset - b.dayOffset);

  if (flows.length < 2) {
    return { rate: null, status: "INVALID_CASHFLOWS", npvResidual: null, multipleRoots: false };
  }
  const hasPos = flows.some((f) => f.amount > 0);
  const hasNeg = flows.some((f) => f.amount < 0);
  if (!hasPos || !hasNeg || flows[flows.length - 1].dayOffset <= flows[0].dayOffset) {
    return { rate: null, status: "INVALID_CASHFLOWS", npvResidual: null, multipleRoots: false };
  }

  const cashScale = Math.max(...flows.map((f) => Math.abs(f.amount)), 1);
  const npvTol = Math.max(1e-7, 1e-9 * cashScale);

  const npv = (rate: number): number => {
    if (rate <= -1) return Infinity;
    const base = 1 + rate;
    let sum = 0;
    for (const f of flows) {
      const t = f.dayOffset / 365;
      const logTerm = t * Math.log(base);
      if (logTerm > 700) continue;
      if (logTerm < -700) return f.amount > 0 ? Infinity : -Infinity;
      sum += f.amount / Math.exp(logTerm);
    }
    return sum;
  };

  const npvPrime = (rate: number): number => {
    if (rate <= -1) return -Infinity;
    const base = 1 + rate;
    let sum = 0;
    for (const f of flows) {
      if (f.dayOffset === 0) continue;
      const t = f.dayOffset / 365;
      const logTerm = (t + 1) * Math.log(base);
      if (logTerm > 700) continue;
      if (logTerm < -700) return f.amount > 0 ? -Infinity : Infinity;
      sum -= (t * f.amount) / Math.exp(logTerm);
    }
    return sum;
  };

  const scanGrid = [
    -0.999999, -0.9999, -0.999, -0.99, -0.95, -0.9, -0.75, -0.5, -0.25, -0.1,
    0, 0.05, 0.1, 0.25, 0.5, 1, 2, 5, 10, 50, 250, 1000,
  ];
  let expHi = 1000;
  for (let i = 0; i < 8; i++) {
    expHi *= 10;
    scanGrid.push(expHi);
  }
  const brackets: Array<[number, number]> = [];
  let prevR: number | null = null;
  let prevV: number | null = null;
  for (const rPt of scanGrid) {
    const val = npv(rPt);
    if (!Number.isFinite(val)) continue;
    if (Math.abs(val) <= npvTol) {
      brackets.push([rPt, rPt]);
    } else if (prevR !== null && prevV !== null && prevV * val < 0) {
      brackets.push([prevR, rPt]);
    }
    prevR = rPt;
    prevV = val;
  }

  const multipleRoots = brackets.length > 1;

  let rate = 0.1;
  for (let i = 0; i < 80; i++) {
    const fVal = npv(rate);
    if (Number.isFinite(fVal) && Math.abs(fVal) <= npvTol) {
      return {
        rate,
        status: multipleRoots ? "MULTIPLE_ROOTS" : "CONVERGED",
        npvResidual: +fVal.toFixed(8),
        multipleRoots,
      };
    }
    const fDer = npvPrime(rate);
    if (!Number.isFinite(fDer) || Math.abs(fDer) < 1e-12) break;
    const next = rate - fVal / fDer;
    if (!Number.isFinite(next) || next <= -0.9999995 || next > 1e11) break;
    if (Math.abs(next - rate) < 1e-8) {
      const resNext = npv(next);
      if (Number.isFinite(resNext) && Math.abs(resNext) <= npvTol) {
        return {
          rate: next,
          status: multipleRoots ? "MULTIPLE_ROOTS" : "CONVERGED",
          npvResidual: +resNext.toFixed(8),
          multipleRoots,
        };
      }
      break;
    }
    rate = next;
  }

  if (brackets.length === 0) {
    return { rate: null, status: "FAILED_NO_BRACKET", npvResidual: null, multipleRoots: false };
  }

  brackets.sort((a, b) => Math.abs((a[0] + a[1]) / 2 - 0.1) - Math.abs((b[0] + b[1]) / 2 - 0.1));
  let [lo, hi] = brackets[0];
  if (lo === hi) {
    const res = npv(lo);
    return {
      rate: lo,
      status: multipleRoots ? "MULTIPLE_ROOTS" : "CONVERGED",
      npvResidual: +res.toFixed(8),
      multipleRoots,
    };
  }

  let fLo = npv(lo);
  for (let i = 0; i < 140; i++) {
    const mid = (lo + hi) / 2;
    const fMid = npv(mid);
    if (!Number.isFinite(fMid)) {
      return { rate: null, status: "FAILED_RESIDUAL", npvResidual: null, multipleRoots };
    }
    if (Math.abs(fMid) <= npvTol || (hi - lo) / 2 < 1e-8) {
      if (Math.abs(fMid) <= Math.max(npvTol * 100, 1e-3)) {
        return {
          rate: mid,
          status: multipleRoots ? "MULTIPLE_ROOTS" : "CONVERGED",
          npvResidual: +fMid.toFixed(8),
          multipleRoots,
        };
      }
      return { rate: null, status: "FAILED_RESIDUAL", npvResidual: +fMid.toFixed(8), multipleRoots };
    }
    if (fLo * fMid <= 0) {
      hi = mid;
    } else {
      lo = mid;
      fLo = fMid;
    }
  }
  const finalMid = (lo + hi) / 2;
  const finalRes = npv(finalMid);
  if (Number.isFinite(finalRes) && Math.abs(finalRes) <= Math.max(npvTol * 100, 1e-3)) {
    return {
      rate: finalMid,
      status: multipleRoots ? "MULTIPLE_ROOTS" : "CONVERGED",
      npvResidual: +finalRes.toFixed(8),
      multipleRoots,
    };
  }
  return {
    rate: null,
    status: "FAILED_RESIDUAL",
    npvResidual: Number.isFinite(finalRes) ? +finalRes.toFixed(8) : null,
    multipleRoots,
  };
}

function exactCalendarYearsTS(startMs: number, endMs: number): number {
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs <= startMs) return 0;
  let cur = new Date(startMs);
  const end = new Date(endMs);
  let total = 0;
  while (cur.getUTCFullYear() < end.getUTCFullYear()) {
    const year = cur.getUTCFullYear();
    const yearEnd = new Date(Date.UTC(year + 1, 0, 1));
    const isLeap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
    const yearDays = isLeap ? 366 : 365;
    total += (yearEnd.getTime() - cur.getTime()) / (86_400_000 * yearDays);
    cur = yearEnd;
  }
  const endYear = end.getUTCFullYear();
  const isEndLeap = endYear % 4 === 0 && (endYear % 100 !== 0 || endYear % 400 === 0);
  const endYearDays = isEndLeap ? 366 : 365;
  total += (end.getTime() - cur.getTime()) / (86_400_000 * endYearDays);
  return total;
}

/**
 * Computes portfolio return attribution, XIRR, CAGR, and HHI concentration risk
 * matching Python `PortfolioEngine.calculate()`.
 */
export function executePortfolioMetricsTS(inputs: {
  holdings?: Array<Record<string, unknown>>;
  transactions?: Array<Record<string, unknown>>;
  currency?: string;
  valuation_date?: string;
  current_valuation?: number;
}) {
  const holdings = inputs.holdings || [];
  const transactions = inputs.transactions || [];
  const currency = inputs.currency || "INR";

  let totalInvested = 0;
  let computedValuation = 0;
  let unpricedCount = 0;
  let earliestMs = Infinity;

  const rawEvalStr = String(inputs.valuation_date || "").slice(0, 10);
  const evalDateStr = /^\d{4}-\d{2}-\d{2}$/.test(rawEvalStr)
    ? rawEvalStr
    : getLocalDateString(new Date(), "Asia/Kolkata");
  const nowMs = Date.parse(`${evalDateStr}T00:00:00Z`);

  const openHoldingRecords: Array<{ invested: number; keys: Set<string> }> = [];

  const holdingSummaries = holdings.map((h) => {
    const qty = Number(h.quantity ?? h.units ?? 0);
    const avgCost = Number(h.avg_buy_price ?? h.avg_price ?? h.avg_nav ?? 0);
    const curPriceRaw = Number(h.current_price ?? h.current_nav ?? 0);
    let isPriceFallback = false;
    if (qty > 0 && curPriceRaw <= 0) {
      isPriceFallback = true;
      unpricedCount += 1;
    }
    const unitPrice = curPriceRaw > 0 ? curPriceRaw : avgCost;

    const invested =
      qty <= 0
        ? 0
        : Number(h.invested_amount || 0) > 0
          ? roundMoney(Number(h.invested_amount))
          : mulMoney(qty, avgCost);
    let currentVal: number;
    if (qty <= 0) {
      currentVal = 0;
    } else if (isPriceFallback && h.current_value !== undefined && h.current_value !== null && Number(h.current_value) > 0) {
      currentVal = roundMoney(Number(h.current_value));
      isPriceFallback = false;
      unpricedCount = Math.max(0, unpricedCount - 1);
    } else {
      currentVal = mulMoney(qty, unitPrice);
    }
    const pnl = subMoney(currentVal, invested);

    totalInvested = addMoney(totalInvested, invested);
    computedValuation = addMoney(computedValuation, currentVal);

    if (qty > 0 && invested > 0) {
      const hKeys = new Set<string>();
      for (const v of [h.isin, h.symbol_or_scheme, h.symbol, h.scheme_name, h.scheme_code, h.name]) {
        if (v !== undefined && v !== null && String(v).trim()) {
          hKeys.add(String(v).trim().toUpperCase());
        }
      }
      openHoldingRecords.push({ invested, keys: hKeys });
    }

    const buyStr = String(h.purchase_date || h.created_at || "").slice(0, 10);
    let daysHeld = 0;
    if (buyStr) {
      const ms = Date.parse(`${buyStr}T00:00:00Z`);
      if (Number.isFinite(ms)) {
        earliestMs = Math.min(earliestMs, ms);
        daysHeld = Math.max(0, Math.floor((nowMs - ms) / 86_400_000));
      }
    }
    const assetClass = String(h.asset_class || h.type || "equity").trim().toLowerCase();
    const isFa24Post = !buyStr || buyStr >= "2024-07-23";
    let taxHoldingStatus: "LTCG" | "STCG" | "DEEMED_STCG_SLAB" | "UNKNOWN" = "UNKNOWN";
    if (!buyStr) {
      taxHoldingStatus = "UNKNOWN";
    } else if (/debt_mf|liquid_mf|debt_mutual/.test(assetClass) && isFa24Post) {
      // Section 50AA deemed short-term (slab rate regardless of holding period)
      taxHoldingStatus = "DEEMED_STCG_SLAB";
    } else {
      let ltcgThreshold = 365;
      if (/bullion|gold|silver|physical/.test(assetClass)) {
        ltcgThreshold = isFa24Post ? 730 : 1095;
      } else if (/unlisted|real_estate|property|debt/.test(assetClass) && !/bond_listed|listed/.test(assetClass)) {
        ltcgThreshold = isFa24Post ? 730 : 1095;
      }
      taxHoldingStatus = daysHeld >= ltcgThreshold ? "LTCG" : "STCG";
    }

    return {
      symbol: String(h.symbol || h.scheme_name || h.name || "Asset"),
      asset_class: assetClass,
      invested: invested.toFixed(2),
      current_value: currentVal.toFixed(2),
      unrealized_pnl: pnl.toFixed(2),
      return_percent: invested > 0 ? percentMoney(pnl, invested, { clamp: false }) : 0,
      return_percent_defined: invested > 0 ? percentMoney(pnl, invested, { clamp: false }) : null,
      return_status: invested > 0 ? "VALID" : "ZERO_DENOMINATOR",
      days_held: daysHeld,
      tax_holding_status: taxHoldingStatus,
    };
  });

  const finalValuation =
    inputs.current_valuation !== undefined && inputs.current_valuation !== null && Number.isFinite(Number(inputs.current_valuation))
      ? roundMoney(Number(inputs.current_valuation))
      : computedValuation;

  const BUY_TYPES = new Set(["BUY", "SIP", "INVESTMENT", "PURCHASE", "SWITCH_IN", "RIGHTS", "ALLOTMENT", "MERGER_IN", "DEMERGER_IN", "DRIP", "DIVIDEND_REINVEST"]);
  const CONTRIBUTION_TYPES = new Set(["CONTRIBUTION", "DEPOSIT", "TOP_UP", "CASH_IN", "CAPITAL_IN"]);
  const SELL_TYPES = new Set(["SELL", "REDEEM", "SWP", "SWITCH_OUT", "MATURITY_REDEMPTION", "BUYBACK"]);
  const WITHDRAWAL_TYPES = new Set(["WITHDRAWAL", "CASH_OUT", "PAYOUT", "CAPITAL_OUT"]);
  const INCOME_TYPES = new Set(["DIVIDEND", "COUPON_PAYOUT", "INTEREST"]);
  const CHARGE_TYPES = new Set(["CHARGE", "CHARGES", "FEE", "FEES", "BROKERAGE", "AMC", "STT", "STAMP_DUTY", "TAX", "TAXES", "DP_CHARGE"]);

  const datedFlows: Array<{ ms: number; amount: number }> = [];
  const fifoEvents: Array<{
    ms: number;
    order: number;
    idx: number;
    tType: string;
    instrKey: string;
    aliasKeys: string[];
    amt: number;
    qty: number;
    charges: number;
    splitRatio: number;
    buyChargePerUnit: number;
  }> = [];

  let dividendsInterest = 0;
  let totalCharges = 0;
  let totalWithdrawals = 0;
  let totalContributions = 0;
  let anonymousBuyTotal = 0;
  let zeroAmtSellIncomplete = false;
  let negativeQtyIncomplete = false;
  let undatedTxCount = 0;
  const backedHoldingKeys = new Set<string>();

  transactions.forEach((tx, idx) => {
    const tType = String(tx.type || tx.tx_type || "").toUpperCase();
    const qty = Number(tx.quantity ?? tx.units ?? 0);
    const unitPx = Number(tx.price ?? tx.price_or_nav ?? tx.nav ?? 0);
    const baseCharges = tx.charges ?? tx.brokerage_charges ?? tx.brokerage ?? tx.stamp_duty ?? 0;
    const charges = roundMoney(Number(baseCharges || 0) + Number(tx.taxes || 0));

    let amt = Number(tx.amount ?? tx.total_amount ?? 0);
    if (!Number.isFinite(amt)) amt = 0;
    if (amt <= 0 && Number.isFinite(qty) && qty > 0 && Number.isFinite(unitPx) && unitPx > 0) {
      amt = mulMoney(qty, unitPx);
    }
    const dStr = String(tx.transaction_date || tx.tx_date || tx.date || "").slice(0, 10);
    const ms = /^\d{4}-\d{2}-\d{2}$/.test(dStr) ? Date.parse(`${dStr}T00:00:00Z`) : Date.parse(dStr);

    if (CHARGE_TYPES.has(tType)) {
      const txCharge = addMoney(Math.max(0, amt), charges);
      totalCharges = addMoney(totalCharges, txCharge);
      if (Number.isFinite(ms) && txCharge > 0) {
        datedFlows.push({ ms, amount: -txCharge });
        earliestMs = Math.min(earliestMs, ms);
      }
      return;
    }

    if ((BUY_TYPES.has(tType) || SELL_TYPES.has(tType)) && Number.isFinite(qty) && qty < 0) {
      negativeQtyIncomplete = true;
      return;
    }

    totalCharges = addMoney(totalCharges, charges);
    if (!Number.isFinite(ms)) {
      if (BUY_TYPES.has(tType) || SELL_TYPES.has(tType) || tType === "SPLIT" || tType === "BONUS" || tType === "DEMERGER") {
        undatedTxCount += 1;
      }
      if (INCOME_TYPES.has(tType) && amt > 0) {
        dividendsInterest = addMoney(dividendsInterest, amt);
      }
      return;
    }

    const txKeys = new Set<string>();
    for (const v of [tx.isin, tx.symbol_or_scheme, tx.symbol, tx.scheme_name, tx.scheme_code, tx.name]) {
      if (v !== undefined && v !== null && String(v).trim()) {
        txKeys.add(String(v).trim().toUpperCase());
      }
    }

    const aliasKeys = [tx.isin, tx.symbol_or_scheme, tx.symbol, tx.name, tx.scheme_name, tx.scheme_code]
      .filter((v) => v !== undefined && v !== null && String(v).trim() !== "")
      .map((v) => String(v).trim().toUpperCase());
    const instrKey = aliasKeys[0] || "DEFAULT";

    if (tType === "SPLIT") {
      fifoEvents.push({
        ms,
        order: 0,
        idx,
        tType,
        instrKey,
        aliasKeys,
        amt: Math.max(0, amt),
        qty,
        charges,
        splitRatio: Number(tx.split_ratio ?? tx.ratio ?? 0),
        buyChargePerUnit: 0,
      });
      if (charges > 0) {
        datedFlows.push({ ms, amount: -charges });
      }
      return;
    }
    if (tType === "BONUS") {
      fifoEvents.push({
        ms,
        order: 1,
        idx,
        tType,
        instrKey,
        aliasKeys,
        amt: Math.max(0, amt),
        qty,
        charges,
        splitRatio: 0,
        buyChargePerUnit: 0,
      });
      txKeys.forEach((k) => backedHoldingKeys.add(k));
      if (charges > 0) {
        datedFlows.push({ ms, amount: -charges });
      }
      return;
    }
    if (tType === "DEMERGER") {
      const demergerRatio = Number(tx.cost_split_ratio ?? tx.split_ratio ?? tx.ratio ?? 0);
      fifoEvents.push({
        ms,
        order: 0,
        idx,
        tType,
        instrKey,
        aliasKeys,
        amt: Math.max(0, amt),
        qty,
        charges,
        splitRatio: Number.isFinite(demergerRatio) ? demergerRatio : 0,
        buyChargePerUnit: 0,
      });
      if (charges > 0) {
        datedFlows.push({ ms, amount: -charges });
      }
      return;
    }
    if (tType === "MERGER_OUT") {
      fifoEvents.push({
        ms,
        order: 3,
        idx,
        tType,
        instrKey,
        aliasKeys,
        amt: Math.max(0, amt),
        qty,
        charges,
        splitRatio: 0,
        buyChargePerUnit: 0,
      });
      if (charges > 0) {
        datedFlows.push({ ms, amount: -charges });
      }
      return;
    }

    if (amt <= 0) {
      if (SELL_TYPES.has(tType) && qty > 0) {
        zeroAmtSellIncomplete = true;
      }
      if (charges > 0) {
        datedFlows.push({ ms, amount: -charges });
      }
      return;
    }

    earliestMs = Math.min(earliestMs, ms);
    if (BUY_TYPES.has(tType)) {
      datedFlows.push({ ms, amount: -addMoney(amt, charges) });
      totalContributions = addMoney(totalContributions, amt);
      fifoEvents.push({ ms, order: 2, idx, tType, instrKey, aliasKeys, amt, qty, charges, splitRatio: 0, buyChargePerUnit: qty > 0 ? charges / qty : 0 });
      if (txKeys.size > 0) {
        txKeys.forEach((k) => backedHoldingKeys.add(k));
      } else {
        anonymousBuyTotal = addMoney(anonymousBuyTotal, amt);
      }
    } else if (CONTRIBUTION_TYPES.has(tType)) {
      datedFlows.push({ ms, amount: -addMoney(amt, charges) });
      totalContributions = addMoney(totalContributions, amt);
    } else if (SELL_TYPES.has(tType)) {
      const netInflow = subMoney(amt, charges);
      if (netInflow !== 0) {
        datedFlows.push({ ms, amount: netInflow });
      }
      totalWithdrawals = addMoney(totalWithdrawals, amt);
      fifoEvents.push({ ms, order: 3, idx, tType, instrKey, aliasKeys, amt, qty, charges, splitRatio: 0, buyChargePerUnit: 0 });
    } else if (WITHDRAWAL_TYPES.has(tType)) {
      const netInflow = subMoney(amt, charges);
      if (netInflow !== 0) {
        datedFlows.push({ ms, amount: netInflow });
      }
      totalWithdrawals = addMoney(totalWithdrawals, amt);
    } else if (INCOME_TYPES.has(tType)) {
      const netInflow = subMoney(amt, charges);
      if (netInflow !== 0) {
        datedFlows.push({ ms, amount: netInflow });
      }
      dividendsInterest = addMoney(dividendsInterest, amt);
    }
  });

  const fifoLots = new Map<string, Array<{ units: number; unitCost: number; buyChargePerUnit: number }>>();
  const aliasToBucket = new Map<string, string>();
  let realizedPnl = 0;
  let matchedFifoCharges = 0;
  let realizedPnlIncomplete = zeroAmtSellIncomplete || negativeQtyIncomplete || undatedTxCount > 0;
  let sellExceededLots = false;
  fifoEvents.sort((a, b) => a.ms - b.ms || a.order - b.order || a.idx - b.idx);
  for (const ev of fifoEvents) {
    let bucketKey = ev.instrKey;
    if (ev.aliasKeys.length > 0) {
      const matchedBuckets = Array.from(
        new Set(ev.aliasKeys.map((k) => aliasToBucket.get(k)).filter((b): b is string => Boolean(b)))
      );
      bucketKey = matchedBuckets[0] ?? ev.aliasKeys[0];
      for (const oldB of matchedBuckets) {
        if (oldB !== bucketKey) {
          const oldLots = fifoLots.get(oldB);
          if (oldLots && oldLots.length > 0) {
            const targetLots = fifoLots.get(bucketKey) || [];
            targetLots.push(...oldLots);
            fifoLots.set(bucketKey, targetLots);
          }
          fifoLots.delete(oldB);
          for (const [kMap, vMap] of aliasToBucket.entries()) {
            if (vMap === oldB) aliasToBucket.set(kMap, bucketKey);
          }
        }
      }
      for (const k of ev.aliasKeys) {
        aliasToBucket.set(k, bucketKey);
      }
    }
    const lots = fifoLots.get(bucketKey) || [];
    if (!fifoLots.has(bucketKey)) fifoLots.set(bucketKey, lots);

    if (ev.tType === "BONUS" && ev.qty > 0) {
      lots.push({ units: ev.qty, unitCost: 0, buyChargePerUnit: 0 });
      continue;
    }
    if (ev.tType === "SPLIT") {
      let ratio = ev.splitRatio;
      if (ratio <= 0 && ev.qty > 0 && lots.length > 0) {
        const openQty = lots.reduce((s, lot) => s + lot.units, 0);
        if (openQty > 0) ratio = (openQty + ev.qty) / openQty;
      }
      if (ratio > 0) {
        for (const lot of lots) {
          lot.units *= ratio;
          lot.unitCost /= ratio;
          lot.buyChargePerUnit /= ratio;
        }
      }
      continue;
    }
    if (ev.tType === "DEMERGER") {
      if (ev.splitRatio > 0 && ev.splitRatio < 1) {
        const retainFactor = 1 - ev.splitRatio;
        for (const lot of lots) {
          lot.unitCost *= retainFactor;
          lot.buyChargePerUnit *= retainFactor;
        }
      }
      continue;
    }
    if (ev.tType === "MERGER_OUT") {
      let remaining = ev.qty;
      while (remaining > 1e-6 && lots.length > 0) {
        const lot = lots[0];
        const take = Math.min(remaining, lot.units);
        lot.units -= take;
        remaining -= take;
        if (lot.units <= 1e-6) lots.shift();
      }
      continue;
    }
    if (BUY_TYPES.has(ev.tType)) {
      if (ev.qty > 0) {
        lots.push({ units: ev.qty, unitCost: (ev.amt + ev.charges) / ev.qty, buyChargePerUnit: ev.buyChargePerUnit });
      }
    } else if (SELL_TYPES.has(ev.tType)) {
      if (ev.qty <= 0) {
        realizedPnlIncomplete = true;
        continue;
      }
      const proceedsPerUnit = ev.amt / ev.qty;
      const chargesPerUnit = ev.charges / ev.qty;
      let remaining = ev.qty;
      while (remaining > 1e-6 && lots.length > 0) {
        const lot = lots[0];
        const take = Math.min(remaining, lot.units);
        realizedPnl += (proceedsPerUnit - lot.unitCost - chargesPerUnit) * take;
        matchedFifoCharges += (lot.buyChargePerUnit + chargesPerUnit) * take;
        lot.units -= take;
        remaining -= take;
        if (lot.units <= 1e-6) lots.shift();
      }
      if (remaining > 1e-4) {
        realizedPnlIncomplete = true;
        sellExceededLots = true;
      }
    }
  }
  realizedPnl = roundMoney(realizedPnl);

  let unmatchedOpenInvested = 0;
  for (const rec of openHoldingRecords) {
    const matched = Array.from(rec.keys).some((k) => backedHoldingKeys.has(k));
    if (!matched) {
      unmatchedOpenInvested = addMoney(unmatchedOpenInvested, rec.invested);
    }
  }
  const unbackedOpenInvested = Math.max(0, subMoney(unmatchedOpenInvested, anonymousBuyTotal));
  const totalCapitalInvested = addMoney(totalContributions, unbackedOpenInvested);

  const distinctTxDates = new Set(datedFlows.map((f) => Math.floor(f.ms / 86_400_000)));
  const hasInflowWithdrawals = datedFlows.some((f) => f.amount > 0);
  const hasIrregularCashflows = distinctTxDates.size > 1 || hasInflowWithdrawals;

  if (totalContributions === 0 && Number.isFinite(earliestMs) && unbackedOpenInvested > 0) {
    datedFlows.push({ ms: earliestMs, amount: -unbackedOpenInvested });
  }
  if (finalValuation > 0) {
    datedFlows.push({ ms: nowMs, amount: finalValuation });
  }

  datedFlows.sort((a, b) => a.ms - b.ms);
  const d0Ms = datedFlows[0]?.ms ?? nowMs;
  const xirrDiag = solveXirrWithDiagnostics(
    datedFlows.map((f) => ({
      dayOffset: Math.round((f.ms - d0Ms) / 86_400_000),
      amount: f.amount,
    }))
  );

  const exactYearsRaw =
    Number.isFinite(earliestMs) && nowMs > earliestMs ? exactCalendarYearsTS(earliestMs, nowMs) : 0;
  const portfolioYears = roundMoney(exactYearsRaw);
  const cagrApplicable = !hasIrregularCashflows;
  const cagrInapplicableReason = hasIrregularCashflows ? "IRREGULAR_CASHFLOWS_USE_XIRR" : null;
  const cagrPercent =
    cagrApplicable &&
    totalInvested > 0 &&
    finalValuation > 0 &&
    exactYearsRaw > 0 &&
    (nowMs - earliestMs) / 86_400_000 >= 30
      ? +((Math.pow(finalValuation / totalInvested, 1 / exactYearsRaw) - 1) * 100).toFixed(2)
      : null;

  let hhiScore = 0;
  let effectiveBets = 0;
  let concentrationTier = "WELL_DIVERSIFIED";
  const singlePositionAlerts: Array<Record<string, unknown>> = [];
  const assetClassTotals = new Map<string, { invested: number; currentVal: number; pnl: number }>();
  const denomVal =
    holdingSummaries.reduce((acc, h) => addMoney(acc, Number(h.current_value)), 0) || finalValuation;
  if (denomVal > 0 && holdingSummaries.length > 0) {
    const weights = holdingSummaries.map((h) => (Number(h.current_value) / denomVal) * 100);
    hhiScore = roundMoney(weights.reduce((acc, w) => acc + w * w, 0));
    const sumSqDec = weights.reduce((acc, w) => acc + (w / 100) ** 2, 0);
    effectiveBets = sumSqDec > 0 ? roundMoney(1 / sumSqDec) : weights.length;
    if (hhiScore > 2500) concentrationTier = "HEAVILY_CONCENTRATED";
    else if (hhiScore >= 1500) concentrationTier = "MODERATELY_CONCENTRATED";

    holdingSummaries.forEach((h, i) => {
      const w = weights[i];
      const curBucket = assetClassTotals.get(h.asset_class) || { invested: 0, currentVal: 0, pnl: 0 };
      curBucket.invested = addMoney(curBucket.invested, Number(h.invested));
      curBucket.currentVal = addMoney(curBucket.currentVal, Number(h.current_value));
      curBucket.pnl = addMoney(curBucket.pnl, Number(h.unrealized_pnl));
      assetClassTotals.set(h.asset_class, curBucket);
      if (holdingSummaries.length >= 2 && w >= 25) {
        singlePositionAlerts.push({
          symbol: h.symbol,
          weight_percent: roundMoney(w),
          severity: w >= 40 ? "HIGH" : "MEDIUM",
          recommendation: `Consider trimming ${h.symbol} (${w.toFixed(1)}% weight) below 25% to reduce single-asset concentration risk.`,
        });
      }
    });
  }

  const assetClassAllocation = Array.from(assetClassTotals.entries())
    .sort((a, b) => b[1].currentVal - a[1].currentVal)
    .map(([ac, vals]) => ({
      asset_class: ac,
      invested_amount: vals.invested.toFixed(2),
      current_value: vals.currentVal.toFixed(2),
      unrealized_pnl: vals.pnl.toFixed(2),
      weight_percent: denomVal > 0 ? percentMoney(vals.currentVal, denomVal, { clamp: false }) : 0,
    }));

  let ltcgGains = 0;
  let stclLosses = 0;
  let ltclLosses = 0;
  const harvestCandidates: Array<Record<string, unknown>> = [];
  for (const h of holdingSummaries) {
    const upnl = Number(h.unrealized_pnl);
    if (h.tax_holding_status === "LTCG" && upnl > 0) {
      ltcgGains = addMoney(ltcgGains, upnl);
      harvestCandidates.push({
        symbol: h.symbol,
        action: "HARVEST_LTCG_EXEMPTION",
        unrealized_pnl: upnl.toFixed(2),
        tax_holding_status: h.tax_holding_status,
        rationale: "Eligible for ₹1.25L annual Section 112A LTCG tax-free step-up.",
      });
    } else if (h.tax_holding_status === "STCG" && upnl < 0) {
      stclLosses = addMoney(stclLosses, Math.abs(upnl));
      harvestCandidates.push({
        symbol: h.symbol,
        action: "HARVEST_STCL_OFFSET",
        unrealized_pnl: upnl.toFixed(2),
        tax_holding_status: h.tax_holding_status,
        rationale: "Short-term loss can offset both STCG (20%) and LTCG (12.5%).",
      });
    } else if (h.tax_holding_status === "LTCG" && upnl < 0) {
      ltclLosses = addMoney(ltclLosses, Math.abs(upnl));
      harvestCandidates.push({
        symbol: h.symbol,
        action: "HARVEST_LTCL_OFFSET",
        unrealized_pnl: upnl.toFixed(2),
        tax_holding_status: h.tax_holding_status,
        rationale: "Long-term loss can offset taxable LTCG (12.5%).",
      });
    }
  }
  harvestCandidates.sort((a, b) => Math.abs(Number(b.unrealized_pnl)) - Math.abs(Number(a.unrealized_pnl)));
  const ltcgFreeHeadroom = Math.min(ltcgGains, 125000);

  const unrealizedPnl = subMoney(finalValuation, totalInvested);
  let reconciliationMode: string;
  let totalPnl: number;
  if (sellExceededLots) {
    reconciliationMode = "INCOMPLETE_COST_BASIS";
    const unmatchedAndStandaloneCharges = Math.max(0, subMoney(totalCharges, roundMoney(matchedFifoCharges)));
    totalPnl = subMoney(addMoney(addMoney(unrealizedPnl, realizedPnl), dividendsInterest), unmatchedAndStandaloneCharges);
  } else {
    if (totalContributions > 0 && unbackedOpenInvested === 0) {
      reconciliationMode = "COMPLETE_CASHFLOW_HISTORY";
    } else if (totalContributions > 0) {
      reconciliationMode = "MIXED_HOLDINGS_AND_CASHFLOWS";
    } else {
      reconciliationMode = "HOLDINGS_SNAPSHOT_ONLY";
    }
    totalPnl = subMoney(
      subMoney(addMoney(addMoney(finalValuation, totalWithdrawals), dividendsInterest), totalCapitalInvested),
      totalCharges
    );
  }
  const absReturnDenom = totalCapitalInvested > 0 ? totalCapitalInvested : totalInvested;
  const absReturnComputed = absReturnDenom > 0 ? percentMoney(totalPnl, absReturnDenom, { clamp: false }) : 0;
  const absReturnStatus = sellExceededLots
    ? "INCOMPLETE_COST_BASIS"
    : unpricedCount > 0
      ? "STALE_MARKET_DATA"
      : absReturnDenom > 0
        ? "VALID"
        : "ZERO_DENOMINATOR";
  const absReturnDefined = absReturnStatus === "VALID" ? absReturnComputed : null;
  const portfolioCalcStatus = sellExceededLots
    ? "INCOMPLETE_COST_BASIS"
    : unpricedCount > 0
      ? "STALE_MARKET_DATA"
      : totalCapitalInvested <= 0
        ? "ZERO_DENOMINATOR"
        : "VALID";
  const cagrStatus =
    cagrPercent !== null
      ? "VALID"
      : cagrInapplicableReason
        ? "INVALID_INPUT"
        : totalInvested <= 0 || portfolioYears <= 0
          ? "ZERO_DENOMINATOR"
          : "MISSING_INPUT";
  const sortedByPnl = [...holdingSummaries].sort(
    (a, b) => Number(b.unrealized_pnl) - Number(a.unrealized_pnl)
  );

  return {
    currency,
    calculation_status: portfolioCalcStatus,
    metric_statuses: {
      absolute_return: absReturnStatus,
      cagr: cagrStatus,
      xirr: xirrDiag.status === "CONVERGED" ? "VALID" : xirrDiag.status,
      realized_pnl: realizedPnlIncomplete ? "INCOMPLETE_COST_BASIS" : "VALID",
      market_valuation: unpricedCount > 0 ? "STALE_MARKET_DATA" : "VALID",
    },
    total_invested: totalInvested.toFixed(2),
    total_contributions: totalContributions.toFixed(2),
    total_capital_invested: totalCapitalInvested.toFixed(2),
    current_valuation: finalValuation.toFixed(2),
    total_pnl: totalPnl.toFixed(2),
    unrealized_pnl: unrealizedPnl.toFixed(2),
    realized_pnl: realizedPnl.toFixed(2),
    realized_pnl_incomplete: realizedPnlIncomplete,
    undated_transactions_count: undatedTxCount,
    review_required: realizedPnlIncomplete || unpricedCount > 0,
    dividends_interest: dividendsInterest.toFixed(2),
    total_charges: totalCharges.toFixed(2),
    total_withdrawals: totalWithdrawals.toFixed(2),
    absolute_return_percent: absReturnComputed,
    absolute_return_percent_defined: absReturnDefined,
    absolute_return_status: absReturnStatus,
    cashflow_reconciliation: {
      total_contributions: totalContributions.toFixed(2),
      unbacked_open_invested: unbackedOpenInvested.toFixed(2),
      total_capital_invested: totalCapitalInvested.toFixed(2),
      total_withdrawals_and_proceeds: totalWithdrawals.toFixed(2),
      dividends_and_interest: dividendsInterest.toFixed(2),
      total_charges: totalCharges.toFixed(2),
      ending_valuation: finalValuation.toFixed(2),
      realized_pnl: realizedPnl.toFixed(2),
      unrealized_pnl: unrealizedPnl.toFixed(2),
      reconciled_total_pnl: totalPnl.toFixed(2),
      net_cash_outflow: subMoney(
        subMoney(addMoney(totalCapitalInvested, totalCharges), totalWithdrawals),
        dividendsInterest
      ).toFixed(2),
      reconciliation_mode: reconciliationMode,
      realized_pnl_incomplete: realizedPnlIncomplete,
    },
    portfolio_holding_years: portfolioYears,
    cagr_percent: cagrPercent,
    cagr_applicable: cagrApplicable,
    cagr_inapplicable_reason: cagrInapplicableReason,
    xirr_percent: xirrDiag.rate !== null ? roundMoney(xirrDiag.rate * 100) : null,
    xirr_status: xirrDiag.status,
    xirr_npv_residual: xirrDiag.npvResidual,
    xirr_multiple_roots: xirrDiag.multipleRoots,
    holdings_count: holdings.length,
    unpriced_holdings_count: unpricedCount,
    performance_attribution: {
      top_winners: sortedByPnl.filter((h) => Number(h.unrealized_pnl) > 0).slice(0, 3),
      top_laggards: [...sortedByPnl].reverse().filter((h) => Number(h.unrealized_pnl) < 0).slice(0, 3),
      profitable_holdings_count: holdingSummaries.filter((h) => Number(h.unrealized_pnl) > 0).length,
      loss_making_holdings_count: holdingSummaries.filter((h) => Number(h.unrealized_pnl) < 0).length,
    },
    concentration_analytics: {
      herfindahl_index_hhi: hhiScore,
      effective_number_of_bets: effectiveBets,
      concentration_tier: concentrationTier,
      single_position_risk_alerts: singlePositionAlerts,
    },
    asset_class_allocation: assetClassAllocation,
    tax_harvesting_signals: {
      ltcg_unrealized_gains: ltcgGains.toFixed(2),
      ltcg_125k_exemption_harvestable: ltcgFreeHeadroom.toFixed(2),
      stcl_harvestable_losses: stclLosses.toFixed(2),
      ltcl_harvestable_losses: ltclLosses.toFixed(2),
      candidate_holdings: harvestCandidates.slice(0, 8),
    },
    holdings: holdingSummaries,
    cash_flows_count: datedFlows.length,
  };
}

