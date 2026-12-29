/**
 * ArthaX Risk & Asset Allocation Engine (TypeScript)
 * Full parity with Python `calculation_engine/modules/risk_allocation_engine.py`.
 * Uses `@/utils/money` integer-paise math for all monetary calculations.
 */

import {
  InvalidMoneyError,
  fromCents,
  mulMoney,
  percentMoney,
  toCents,
  validateMonetaryAmount,
} from "@/utils/money";

export type CanonicalSleeve = "equity" | "debt_bonds" | "bullion" | "crypto" | "cash";

export const CANONICAL_SLEEVES: readonly CanonicalSleeve[] = [
  "equity",
  "debt_bonds",
  "bullion",
  "crypto",
  "cash",
] as const;

const DEFAULT_TARGET_ALLOCATION_BP: Record<CanonicalSleeve, number> = {
  equity: 6000,
  debt_bonds: 2500,
  bullion: 1000,
  crypto: 0,
  cash: 500,
};

export const DEFAULT_RISK_FREE_RATE = 0.065;
export const DEFAULT_PERIODS_PER_YEAR = 12;

const FREQUENCY_TO_PERIODS: Record<string, number> = {
  daily: 252,
  weekly: 52,
  monthly: 12,
  quarterly: 4,
  semi_annual: 2,
  semiannual: 2,
  annual: 1,
  yearly: 1,
};

const SLEEVE_EXACT_ALIASES: Record<string, CanonicalSleeve> = {
  equity: "equity",
  equities: "equity",
  stock: "equity",
  stocks: "equity",
  share: "equity",
  shares: "equity",
  etf: "equity",
  equity_mf: "equity",
  elss: "equity",
  index_fund: "equity",
  mutual_fund: "equity",
  mf: "equity",
  debt_bonds: "debt_bonds",
  debt: "debt_bonds",
  bond: "debt_bonds",
  bonds: "debt_bonds",
  debenture: "debt_bonds",
  ncd: "debt_bonds",
  gsec: "debt_bonds",
  g_sec: "debt_bonds",
  sdl: "debt_bonds",
  fd: "debt_bonds",
  fixed_deposit: "debt_bonds",
  ppf: "debt_bonds",
  epf: "debt_bonds",
  debt_mf: "debt_bonds",
  debt_mutual_fund: "debt_bonds",
  treasury: "debt_bonds",
  bullion: "bullion",
  gold: "bullion",
  silver: "bullion",
  sgb: "bullion",
  sovereign_gold_bond: "bullion",
  gold_etf: "bullion",
  silver_etf: "bullion",
  commodity: "bullion",
  precious_metals: "bullion",
  crypto: "crypto",
  cryptocurrency: "crypto",
  vda: "crypto",
  bitcoin: "crypto",
  btc: "crypto",
  eth: "crypto",
  ethereum: "crypto",
  usdt: "crypto",
  altcoin: "crypto",
  digital_asset: "crypto",
  cash: "cash",
  bank: "cash",
  savings: "cash",
  checking: "cash",
  liquid: "cash",
  liquid_fund: "cash",
  liquid_mf: "cash",
  overnight: "cash",
  overnight_fund: "cash",
  wallet: "cash",
  money_market: "cash",
};

const SLEEVE_TAX_SELL_NOTES: Record<CanonicalSleeve, string> = {
  equity:
    "Selling equity may trigger STCG (20% u/s 111A) or LTCG (12.5% u/s 112A above ₹1.25L annual exemption); prefer inflow-only rebalancing when surplus is available.",
  debt_bonds:
    "Selling debt/bond funds is generally taxed at slab rate (or 12.5% LTCG for qualifying listed bonds >12m); check exit loads and accrued interest.",
  bullion:
    "Selling physical/ETF bullion triggers slab rate STCG (<=24m) or 12.5% LTCG (>24m); SGB redemption at maturity is tax-exempt.",
  crypto:
    "Selling VDA/crypto incurs flat 30% tax + 4% cess u/s 115BBH with no loss set-off and 1% TDS u/s 194S.",
  cash: "Deploying cash/liquid balances carries minimal or zero capital gains impact.",
};

export interface RiskHoldingInput {
  symbol?: string;
  name?: string;
  scheme_name?: string;
  asset_class?: string;
  sleeve?: string;
  type?: string;
  quantity?: number | string;
  units?: number | string;
  current_price?: number | string;
  current_nav?: number | string;
  avg_price?: number | string;
  avg_buy_price?: number | string;
  avg_nav?: number | string;
  current_value?: number | string;
  market_value?: number | string;
  value?: number | string;
  invested_amount?: number | string;
}

export type ReturnSeriesItem = number | string | { date?: string; return?: number | string; value?: number | string };
export type ValuationSeriesItem = number | string | { date?: string; value?: number | string; valuation?: number | string };

export interface RiskAllocationInputs {
  holdings?: RiskHoldingInput[];
  currency?: string;
  target_allocation?: Record<string, number | string>;
  target_weights?: Record<string, number | string>;
  monthly_investment_surplus?: number | string;
  monthly_surplus?: number | string;
  return_series?: ReturnSeriesItem[];
  valuation_series?: ValuationSeriesItem[];
  return_unit?: "decimal" | "percent";
  periods_per_year?: number;
  frequency?: string;
  risk_free_rate?: number | string;
}

export interface HoldingWeightItem {
  symbol: string;
  asset_class: CanonicalSleeve;
  current_value: string;
  weight_pct: number;
}

export interface ConcentrationWarning {
  code: "SINGLE_HOLDING_CONCENTRATION" | "TOP_3_CONCENTRATION";
  severity: "MEDIUM" | "HIGH";
  symbol: string | null;
  weight_pct: number;
  threshold_pct: number;
  message: string;
}

export interface SectorConcentrationRow {
  sector: string;
  current_value: string;
  weight_pct: number;
}

export interface SectorConcentrationResult {
  sectors: SectorConcentrationRow[];
  sector_hhi: number;
  unspecified_weight_pct: number;
  metadata_complete: boolean;
}

export interface ConcentrationRiskResult {
  holding_weights: HoldingWeightItem[];
  hhi: number;
  effective_n: number;
  top_1_concentration_pct: number;
  top_3_concentration_pct: number;
  diversification_grade: "DIVERSIFIED" | "MODERATE" | "CONCENTRATED" | "NO_HOLDINGS";
  warnings: ConcentrationWarning[];
  warning_messages: string[];
  sector_concentration?: SectorConcentrationResult;
}

export interface SleeveAllocationItem {
  sleeve: CanonicalSleeve;
  actual_value: string;
  actual_weight_pct: number;
  target_weight_pct: number;
  target_value: string;
  drift_pct: number;
  rebalance_action: "BUY" | "SELL" | "HOLD";
  rebalance_amount: string;
  signed_rebalance_inr: string;
  tax_note: string | null;
}

export interface RebalanceLeg {
  sleeve: CanonicalSleeve;
  amount: string;
  drift_pct: number;
  tax_note?: string | null;
}

export interface InflowAllocationItem {
  sleeve: CanonicalSleeve;
  deploy_amount: string;
  share_of_surplus_pct: number;
  current_weight_pct: number;
  projected_weight_pct: number;
  target_weight_pct: number;
  remaining_drift_pct: number;
}

export interface InflowOnlyRebalancePlan {
  monthly_investment_surplus: string;
  applicable: boolean;
  reason: string | null;
  post_inflow_portfolio_value: string;
  allocations: InflowAllocationItem[];
  pre_inflow_total_drift_abs_pct: number;
  post_inflow_total_drift_abs_pct: number;
  drift_reduction_pct: number;
  tax_saved_note: string;
}

export interface AssetAllocationResult {
  target_source: "DEFAULT_BALANCED" | "USER_SUPPLIED";
  targets_normalized: boolean;
  sleeves: SleeveAllocationItem[];
  total_drift_abs_pct: number;
  max_abs_drift_pct: number;
  buy_legs: RebalanceLeg[];
  sell_legs: RebalanceLeg[];
  rebalance_summary: {
    total_buy_inr: string;
    total_sell_inr: string;
    net_cashflow_inr: string;
    rebalance_required: boolean;
  };
  inflow_only_rebalance: InflowOnlyRebalancePlan;
}

export interface RiskAdjustedMetricsResult {
  metrics_available: boolean;
  reason: string | null;
  observation_count: number;
  periods_per_year: number;
  risk_free_rate: number;
  annualized_return_pct: number | null;
  annualized_volatility_pct: number | null;
  sharpe_ratio: number | null;
  sortino_ratio: number | null;
  max_drawdown_pct: number | null;
  max_drawdown_peak_index: number | null;
  max_drawdown_trough_index: number | null;
  max_drawdown_peak_date: string | null;
  max_drawdown_trough_date: string | null;
  calmar_ratio: number | null;
  historical_var_95_pct: number | null;
  cvar_95_pct: number | null;
}

export interface RiskAllocationResult {
  currency: string;
  portfolio_value: string;
  holdings_count: number;
  active_holdings_count: number;
  concentration_risk: ConcentrationRiskResult;
  asset_allocation: AssetAllocationResult;
  risk_adjusted_metrics: RiskAdjustedMetricsResult;
  mutual_fund_overlap?: {
    fund_count: number;
    redundant_pair_count: number;
    pairs: Array<{
      scheme_a: string;
      scheme_b: string;
      overlap_score_pct: number;
      same_category: boolean;
      same_amc: boolean;
    }>;
    methodology: string;
    requires_constituent_holdings_for_exact_overlap: boolean;
  };
  benchmark_comparison?: {
    available: boolean;
    portfolio_annualized_return_pct: number | null;
    reference_benchmarks: Array<{
      id: string;
      name: string;
      annual_cagr_pct: number;
      excess_return_pct: number | null;
    }>;
    source_disclosure: string;
  };
}

export function normalizeSleeve(rawSleeve: unknown): CanonicalSleeve {
  const cleaned = String(rawSleeve ?? "equity")
    .trim()
    .toLowerCase()
    .replace(/[-\s]+/g, "_");
  if (cleaned in SLEEVE_EXACT_ALIASES) {
    return SLEEVE_EXACT_ALIASES[cleaned];
  }
  if (/(gold|silver|bullion|sgb)/.test(cleaned)) return "bullion";
  if (/(crypto|btc|eth|vda|coin)/.test(cleaned)) return "crypto";
  if (/(liquid|overnight|cash|savings|bank|wallet)/.test(cleaned)) return "cash";
  if (/(debt|bond|fd|fixed|ppf|epf|gsec|ncd)/.test(cleaned)) return "debt_bonds";
  return "equity";
}

function roundHalfUpBigIntDiv(numerator: bigint, denominator: bigint): bigint {
  if (denominator === BigInt(0)) return BigInt(0);
  const neg = (numerator < BigInt(0)) !== (denominator < BigInt(0));
  const absNum = numerator < BigInt(0) ? -numerator : numerator;
  const absDen = denominator < BigInt(0) ? -denominator : denominator;
  const q = (absNum + absDen / BigInt(2)) / absDen;
  return neg && q !== BigInt(0) ? -q : q;
}

function formatPaise(paise: number): string {
  const sign = paise < 0 ? "-" : "";
  const absVal = Math.abs(paise);
  const whole = Math.floor(absVal / 100);
  const frac = absVal % 100;
  return `${sign}${whole}.${String(frac).padStart(2, "0")}`;
}

function roundToDecimals(val: number, decimals: number): number {
  const factor = 10 ** decimals;
  const sign = val < 0 ? -1 : 1;
  const rounded = sign * (Math.round(Math.abs(val) * factor + Number.EPSILON) / factor);
  return Object.is(rounded, -0) ? 0 : rounded;
}

function distributeIntegerHamilton(totalUnits: bigint, weights: bigint[]): bigint[] {
  const n = weights.length;
  if (n === 0 || totalUnits <= BigInt(0)) {
    return new Array<bigint>(n).fill(BigInt(0));
  }
  let weightSum = BigInt(0);
  for (const w of weights) {
    if (w > BigInt(0)) weightSum += w;
  }
  if (weightSum <= BigInt(0)) {
    return new Array<bigint>(n).fill(BigInt(0));
  }

  const floors: bigint[] = new Array<bigint>(n);
  const remainders: Array<{ rem: bigint; weight: bigint; idx: number }> = [];
  let floorSum = BigInt(0);

  for (let i = 0; i < n; i += 1) {
    const w = weights[i];
    if (w <= BigInt(0)) {
      floors[i] = BigInt(0);
      remainders.push({ rem: BigInt(0), weight: BigInt(0), idx: i });
      continue;
    }
    const num = totalUnits * w;
    const fl = num / weightSum;
    floors[i] = fl;
    floorSum += fl;
    remainders.push({ rem: num % weightSum, weight: w, idx: i });
  }

  const residual = Number(totalUnits - floorSum);
  if (residual > 0) {
    remainders.sort((a, b) => {
      if (b.rem !== a.rem) return b.rem > a.rem ? 1 : -1;
      if (b.weight !== a.weight) return b.weight > a.weight ? 1 : -1;
      return a.idx - b.idx;
    });
    for (let k = 0; k < residual; k += 1) {
      floors[remainders[k].idx] += BigInt(1);
    }
  }
  return floors;
}

function parseNonNegativeStrict(val: unknown, fieldName: string): number {
  if (val === null || val === undefined || val === "") return 0;
  return validateMonetaryAmount(val, { fieldName, allowNegative: false });
}

function resolveHoldingValuePaise(holding: RiskHoldingInput): number {
  const hasQty = holding.quantity !== undefined || holding.units !== undefined;
  const rawQty = holding.quantity ?? holding.units;
  const qty = rawQty !== undefined && rawQty !== null ? Number(rawQty) : 0;
  if (hasQty && (!Number.isFinite(qty) || qty < 0)) {
    throw new InvalidMoneyError("Holding quantity must be a non-negative finite number");
  }
  if (hasQty && qty === 0) return 0;

  for (const rawVal of [holding.current_value, holding.market_value, holding.value]) {
    if (rawVal !== undefined && rawVal !== null && rawVal !== "") {
      const validVal = validateMonetaryAmount(rawVal, {
        fieldName: "Holding value",
        allowNegative: false,
      });
      if (validVal > 0) return toCents(validVal);
    }
  }

  const curPx = Number(holding.current_price ?? holding.current_nav ?? 0);
  const avgPx = Number(holding.avg_price ?? holding.avg_buy_price ?? holding.avg_nav ?? 0);
  if ((holding.current_price !== undefined && !Number.isFinite(curPx)) || (holding.avg_price !== undefined && !Number.isFinite(avgPx))) {
    throw new InvalidMoneyError("Holding price must be finite");
  }
  const unitPx = curPx > 0 ? curPx : avgPx;
  if (qty > 0 && unitPx > 0) {
    return toCents(mulMoney(qty, unitPx));
  }

  if (holding.invested_amount !== undefined && holding.invested_amount !== null) {
    const inv = parseNonNegativeStrict(holding.invested_amount, "Holding invested_amount");
    if (inv > 0) return toCents(inv);
  }
  return 0;
}

function computeConcentrationRisk(holdings: RiskHoldingInput[]): {
  concentrationRisk: ConcentrationRiskResult;
  totalPaise: number;
  sleevePaise: Record<CanonicalSleeve, number>;
} {
  const sleevePaise: Record<CanonicalSleeve, number> = {
    equity: 0,
    debt_bonds: 0,
    bullion: 0,
    crypto: 0,
    cash: 0,
  };

  const activeItems: Array<{ symbol: string; asset_class: CanonicalSleeve; sector: string; valuePaise: number }> = [];
  let totalPaise = 0;

  for (const h of holdings) {
    const valPaise = resolveHoldingValuePaise(h);
    const rawAssetClass = String(h.asset_class ?? h.sleeve ?? h.type ?? "").trim().toLowerCase();
    const rawMeta = [
      (h as Record<string, unknown>).fund_category,
      (h as Record<string, unknown>).category,
      (h as Record<string, unknown>).sub_category,
      (h as Record<string, unknown>).scheme_name,
      (h as Record<string, unknown>).name,
      (h as Record<string, unknown>).symbol,
    ]
      .filter(Boolean)
      .join(" ")
      .toLowerCase();
    let effectiveClass = rawAssetClass || "equity";
    if (!rawAssetClass || /mutual_fund|^mf$|^etf$|^fund$/.test(rawAssetClass)) {
      if (/\b(gold|silver|bullion|commodity|sgb|sovereign\s*gold)\b/.test(rawMeta)) {
        effectiveClass = "bullion";
      } else if (/\b(liquid|overnight|money\s*market|arbitrage\s*cash)\b/.test(rawMeta)) {
        effectiveClass = "cash";
      } else if (/\b(debt|gilt|corporate\s*bond|treasury|credit\s*risk|banking\s*&\s*psu|psu\s*debt|short\s*duration|medium\s*duration|dynamic\s*bond|floater|target\s*maturity|fixed\s*deposit|ncd)\b/.test(rawMeta)) {
        effectiveClass = "debt";
      } else if (/\b(crypto|bitcoin|btc|eth|vda)\b/.test(rawMeta)) {
        effectiveClass = "crypto";
      } else if (/\b(hybrid|balanced|arbitrage)\b/.test(rawMeta)) {
        effectiveClass = "equity";
      }
    }
    const sleeve = normalizeSleeve(effectiveClass);
    if (valPaise <= 0) continue;
    totalPaise += valPaise;
    sleevePaise[sleeve] += valPaise;
    const rawSector = String(
      (h as Record<string, unknown>).sector ?? (h as Record<string, unknown>).industry ?? "UNSPECIFIED"
    ).trim() || "UNSPECIFIED";
    activeItems.push({
      symbol: String(h.symbol || h.scheme_name || h.name || "ASSET"),
      asset_class: sleeve,
      sector: rawSector,
      valuePaise: valPaise,
    });
  }

  if (totalPaise <= 0 || activeItems.length === 0) {
    return {
      concentrationRisk: {
        holding_weights: [],
        hhi: 0,
        effective_n: 0,
        top_1_concentration_pct: 0,
        top_3_concentration_pct: 0,
        diversification_grade: "NO_HOLDINGS",
        warnings: [],
        warning_messages: [],
        sector_concentration: { sectors: [], sector_hhi: 0, unspecified_weight_pct: 0, metadata_complete: false },
      },
      totalPaise: 0,
      sleevePaise,
    };
  }

  activeItems.sort((a, b) => {
    if (b.valuePaise !== a.valuePaise) return b.valuePaise - a.valuePaise;
    return a.symbol.localeCompare(b.symbol);
  });

  const totalBig = BigInt(totalPaise);
  const totalSqBig = totalBig * totalBig;
  let sumSqPaise = BigInt(0);
  const holdingWeights: HoldingWeightItem[] = [];
  const warnings: ConcentrationWarning[] = [];

  for (const item of activeItems) {
    const vBig = BigInt(item.valuePaise);
    sumSqPaise += vBig * vBig;
    const weightPct = percentMoney(fromCents(item.valuePaise), fromCents(totalPaise), { clamp: false });

    holdingWeights.push({
      symbol: item.symbol,
      asset_class: item.asset_class,
      current_value: formatPaise(item.valuePaise),
      weight_pct: weightPct,
    });

    if (weightPct > 15) {
      warnings.push({
        code: "SINGLE_HOLDING_CONCENTRATION",
        severity: weightPct > 25 ? "HIGH" : "MEDIUM",
        symbol: item.symbol,
        weight_pct: weightPct,
        threshold_pct: 15,
        message: `${item.symbol} accounts for ${weightPct.toFixed(2)}% of the portfolio, exceeding the 15.00% single-holding limit.`,
      });
    }
  }

  const hhiScaled = roundHalfUpBigIntDiv(sumSqPaise * BigInt(1_000_000), totalSqBig);
  const hhi = Number(hhiScaled) / 100;

  const effNScaled = sumSqPaise > BigInt(0) ? roundHalfUpBigIntDiv(totalSqBig * BigInt(100), sumSqPaise) : BigInt(0);
  const effectiveN = Number(effNScaled) / 100;

  const top1Pct = percentMoney(fromCents(activeItems[0].valuePaise), fromCents(totalPaise), { clamp: false });
  const top3SumPaise = activeItems.slice(0, 3).reduce((acc, cur) => acc + cur.valuePaise, 0);
  const top3Pct = percentMoney(fromCents(top3SumPaise), fromCents(totalPaise), { clamp: false });

  if (top3Pct > 55) {
    warnings.push({
      code: "TOP_3_CONCENTRATION",
      severity: top3Pct > 75 ? "HIGH" : "MEDIUM",
      symbol: null,
      weight_pct: top3Pct,
      threshold_pct: 55,
      message: `Top ${Math.min(3, activeItems.length)} holdings account for ${top3Pct.toFixed(2)}% of the portfolio, exceeding the 55.00% top-3 concentration limit.`,
    });
  }

  let grade: ConcentrationRiskResult["diversification_grade"];
  if (hhi < 1500) {
    grade = "DIVERSIFIED";
  } else if (hhi <= 2500) {
    grade = "MODERATE";
  } else {
    grade = "CONCENTRATED";
  }

  const sectorPaise = new Map<string, number>();
  for (const item of activeItems) {
    sectorPaise.set(item.sector, (sectorPaise.get(item.sector) || 0) + item.valuePaise);
  }
  const sectorRows: SectorConcentrationRow[] = [];
  let sectorSumSq = BigInt(0);
  for (const [sec, valP] of Array.from(sectorPaise.entries()).sort((a, b) => b[1] - a[1])) {
    const vBig = BigInt(valP);
    sectorSumSq += vBig * vBig;
    sectorRows.push({
      sector: sec,
      current_value: formatPaise(valP),
      weight_pct: percentMoney(fromCents(valP), fromCents(totalPaise), { clamp: false }),
    });
  }
  const sectorHhi = Number(roundHalfUpBigIntDiv(sectorSumSq * BigInt(1_000_000), totalSqBig)) / 100;
  const unspecifiedWeight = sectorRows.find((r) => r.sector === "UNSPECIFIED")?.weight_pct ?? 0;

  return {
    concentrationRisk: {
      holding_weights: holdingWeights,
      hhi,
      effective_n: effectiveN,
      top_1_concentration_pct: top1Pct,
      top_3_concentration_pct: top3Pct,
      diversification_grade: grade,
      warnings,
      warning_messages: warnings.map((w) => w.message),
      sector_concentration: {
        sectors: sectorRows,
        sector_hhi: sectorHhi,
        unspecified_weight_pct: unspecifiedWeight,
        metadata_complete: unspecifiedWeight === 0,
      },
    },
    totalPaise,
    sleevePaise,
  };
}

function resolveTargetAllocationBp(rawTargets?: Record<string, number | string>): {
  targetBp: Record<CanonicalSleeve, number>;
  targetSource: "DEFAULT_BALANCED" | "USER_SUPPLIED";
  targetsNormalized: boolean;
} {
  if (!rawTargets || typeof rawTargets !== "object") {
    return {
      targetBp: { ...DEFAULT_TARGET_ALLOCATION_BP },
      targetSource: "DEFAULT_BALANCED",
      targetsNormalized: false,
    };
  }

  const aggregated: Record<CanonicalSleeve, number> = {
    equity: 0,
    debt_bonds: 0,
    bullion: 0,
    crypto: 0,
    cash: 0,
  };

  for (const [key, rawVal] of Object.entries(rawTargets)) {
    if (rawVal === undefined || rawVal === null) continue;
    const val = Number(rawVal);
    if (!Number.isFinite(val) || val < 0) {
      throw new InvalidMoneyError(`Target allocation weight for '${key}' must be a finite non-negative number`);
    }
    const sleeve = normalizeSleeve(key);
    aggregated[sleeve] += val;
  }

  const rawSum = CANONICAL_SLEEVES.reduce((acc, s) => acc + aggregated[s], 0);
  if (rawSum <= 0) {
    return {
      targetBp: { ...DEFAULT_TARGET_ALLOCATION_BP },
      targetSource: "DEFAULT_BALANCED",
      targetsNormalized: false,
    };
  }

  const targetsNormalized = Math.abs(rawSum - 100) > 0.01;
  const microWeights = CANONICAL_SLEEVES.map((s) => BigInt(Math.round(aggregated[s] * 1_000_000)));
  const bpList = distributeIntegerHamilton(BigInt(10000), microWeights);

  const targetBp = {} as Record<CanonicalSleeve, number>;
  CANONICAL_SLEEVES.forEach((s, idx) => {
    targetBp[s] = Number(bpList[idx]);
  });

  return { targetBp, targetSource: "USER_SUPPLIED", targetsNormalized };
}

function computeAssetAllocation(
  portfolioPaise: number,
  sleevePaise: Record<CanonicalSleeve, number>,
  rawTargets: Record<string, number | string> | undefined,
  monthlySurplusPaise: number
): AssetAllocationResult {
  const { targetBp, targetSource, targetsNormalized } = resolveTargetAllocationBp(rawTargets);
  const targetWeightsBig = CANONICAL_SLEEVES.map((s) => BigInt(targetBp[s]));
  const targetPaiseList = distributeIntegerHamilton(BigInt(portfolioPaise), targetWeightsBig);

  const sleevesOut: SleeveAllocationItem[] = [];
  const buyLegs: RebalanceLeg[] = [];
  const sellLegs: RebalanceLeg[] = [];
  let totalBuyPaise = 0;
  let totalSellPaise = 0;
  let totalAbsDrift = 0;
  let maxAbsDrift = 0;

  CANONICAL_SLEEVES.forEach((sleeve, idx) => {
    const actP = sleevePaise[sleeve];
    const tgtP = Number(targetPaiseList[idx]);
    const tgtPct = roundToDecimals(targetBp[sleeve] / 100, 2);
    const actPct =
      portfolioPaise > 0
        ? percentMoney(fromCents(actP), fromCents(portfolioPaise), { clamp: false })
        : 0;
    const driftPct = roundToDecimals(actPct - tgtPct, 2);

    totalAbsDrift = roundToDecimals(totalAbsDrift + Math.abs(driftPct), 2);
    maxAbsDrift = Math.max(maxAbsDrift, Math.abs(driftPct));

    const signedReb = tgtP - actP;
    let action: "BUY" | "SELL" | "HOLD" = "HOLD";
    let rebAbs = 0;
    if (signedReb > 0) {
      action = "BUY";
      rebAbs = signedReb;
      totalBuyPaise += rebAbs;
    } else if (signedReb < 0) {
      action = "SELL";
      rebAbs = -signedReb;
      totalSellPaise += rebAbs;
    }

    const taxNote = action === "SELL" ? SLEEVE_TAX_SELL_NOTES[sleeve] : null;

    sleevesOut.push({
      sleeve,
      actual_value: formatPaise(actP),
      actual_weight_pct: actPct,
      target_weight_pct: tgtPct,
      target_value: formatPaise(tgtP),
      drift_pct: driftPct,
      rebalance_action: action,
      rebalance_amount: formatPaise(rebAbs),
      signed_rebalance_inr: formatPaise(signedReb),
      tax_note: taxNote,
    });

    if (action === "BUY") {
      buyLegs.push({ sleeve, amount: formatPaise(rebAbs), drift_pct: driftPct });
    } else if (action === "SELL") {
      sellLegs.push({ sleeve, amount: formatPaise(rebAbs), drift_pct: driftPct, tax_note: taxNote });
    }
  });

  let inflowPlan: InflowOnlyRebalancePlan;
  if (monthlySurplusPaise <= 0) {
    inflowPlan = {
      monthly_investment_surplus: "0.00",
      applicable: false,
      reason: "NO_MONTHLY_SURPLUS_PROVIDED",
      post_inflow_portfolio_value: formatPaise(portfolioPaise),
      allocations: [],
      pre_inflow_total_drift_abs_pct: totalAbsDrift,
      post_inflow_total_drift_abs_pct: totalAbsDrift,
      drift_reduction_pct: 0,
      tax_saved_note: "Provide a positive monthly_investment_surplus to compute a tax-free inflow-only rebalance plan.",
    };
  } else {
    const postTotalPaise = portfolioPaise + monthlySurplusPaise;
    const postTotalBig = BigInt(postTotalPaise);
    const gapWeights = CANONICAL_SLEEVES.map((s) => {
      const diff = postTotalBig * BigInt(targetBp[s]) - BigInt(sleevePaise[s]) * BigInt(10000);
      return diff > BigInt(0) ? diff : BigInt(0);
    });
    const gapSum = gapWeights.reduce((acc, g) => acc + g, BigInt(0));
    const effWeights = gapSum > BigInt(0) ? gapWeights : targetWeightsBig;
    const deployPaiseList = distributeIntegerHamilton(BigInt(monthlySurplusPaise), effWeights);

    const allocationsOut: InflowAllocationItem[] = [];
    let postTotalAbsDrift = 0;

    CANONICAL_SLEEVES.forEach((sleeve, idx) => {
      const actP = sleevePaise[sleeve];
      const deployP = Number(deployPaiseList[idx]);
      const projP = actP + deployP;
      const tgtPct = roundToDecimals(targetBp[sleeve] / 100, 2);
      const curPct =
        portfolioPaise > 0
          ? percentMoney(fromCents(actP), fromCents(portfolioPaise), { clamp: false })
          : 0;
      const projPct =
        postTotalPaise > 0
          ? percentMoney(fromCents(projP), fromCents(postTotalPaise), { clamp: false })
          : 0;
      const remDrift = roundToDecimals(projPct - tgtPct, 2);
      postTotalAbsDrift = roundToDecimals(postTotalAbsDrift + Math.abs(remDrift), 2);

      if (deployP > 0) {
        const sharePct = percentMoney(fromCents(deployP), fromCents(monthlySurplusPaise), { clamp: false });
        allocationsOut.push({
          sleeve,
          deploy_amount: formatPaise(deployP),
          share_of_surplus_pct: sharePct,
          current_weight_pct: curPct,
          projected_weight_pct: projPct,
          target_weight_pct: tgtPct,
          remaining_drift_pct: remDrift,
        });
      }
    });

    inflowPlan = {
      monthly_investment_surplus: formatPaise(monthlySurplusPaise),
      applicable: true,
      reason: null,
      post_inflow_portfolio_value: formatPaise(postTotalPaise),
      allocations: allocationsOut,
      pre_inflow_total_drift_abs_pct: totalAbsDrift,
      post_inflow_total_drift_abs_pct: postTotalAbsDrift,
      drift_reduction_pct: roundToDecimals(totalAbsDrift - postTotalAbsDrift, 2),
      tax_saved_note: "Zero sell orders executed; avoids triggering STCG/LTCG capital gains tax.",
    };
  }

  return {
    target_source: targetSource,
    targets_normalized: targetsNormalized,
    sleeves: sleevesOut,
    total_drift_abs_pct: totalAbsDrift,
    max_abs_drift_pct: roundToDecimals(maxAbsDrift, 2),
    buy_legs: buyLegs,
    sell_legs: sellLegs,
    rebalance_summary: {
      total_buy_inr: formatPaise(totalBuyPaise),
      total_sell_inr: formatPaise(totalSellPaise),
      net_cashflow_inr: formatPaise(totalBuyPaise - totalSellPaise),
      rebalance_required: totalBuyPaise > 0 || totalSellPaise > 0,
    },
    inflow_only_rebalance: inflowPlan,
  };
}

function parseFiniteFloatStrict(val: unknown, fieldName: string): number {
  if (typeof val === "boolean" || val === null || val === undefined || val === "") {
    throw new InvalidMoneyError(`${fieldName} must be a valid finite number`);
  }
  const num = Number(val);
  if (!Number.isFinite(num)) {
    throw new InvalidMoneyError(`${fieldName} must be finite`);
  }
  return num;
}

function unavailableMetrics(
  reason: string,
  periodsPerYear: number,
  riskFreeRate: number
): RiskAdjustedMetricsResult {
  return {
    metrics_available: false,
    reason,
    observation_count: 0,
    periods_per_year: periodsPerYear,
    risk_free_rate: riskFreeRate,
    annualized_return_pct: null,
    annualized_volatility_pct: null,
    sharpe_ratio: null,
    sortino_ratio: null,
    max_drawdown_pct: null,
    max_drawdown_peak_index: null,
    max_drawdown_trough_index: null,
    max_drawdown_peak_date: null,
    max_drawdown_trough_date: null,
    calmar_ratio: null,
    historical_var_95_pct: null,
    cvar_95_pct: null,
  };
}

function linearPercentile(sortedVals: number[], q: number): number {
  const n = sortedVals.length;
  if (n === 1) return sortedVals[0];
  const pos = q * (n - 1);
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  if (lo === hi) return sortedVals[lo];
  const frac = pos - lo;
  return sortedVals[lo] * (1 - frac) + sortedVals[hi] * frac;
}

function computeRiskAdjustedMetrics(inputs: RiskAllocationInputs): RiskAdjustedMetricsResult {
  let periods = DEFAULT_PERIODS_PER_YEAR;
  if (inputs.periods_per_year !== undefined && inputs.periods_per_year !== null) {
    periods = Math.trunc(parseFiniteFloatStrict(inputs.periods_per_year, "periods_per_year"));
  } else if (inputs.frequency) {
    periods = FREQUENCY_TO_PERIODS[inputs.frequency.trim().toLowerCase()] ?? DEFAULT_PERIODS_PER_YEAR;
  }
  if (periods < 1) {
    throw new InvalidMoneyError("periods_per_year must be >= 1");
  }

  const rf =
    inputs.risk_free_rate !== undefined && inputs.risk_free_rate !== null
      ? parseFiniteFloatStrict(inputs.risk_free_rate, "risk_free_rate")
      : DEFAULT_RISK_FREE_RATE;

  const returnSeriesIn = inputs.return_series;
  const valuationSeriesIn = inputs.valuation_series;
  const returnUnit = (inputs.return_unit ?? "decimal").toLowerCase();

  let returns: number[] = [];
  let wealthCurve: number[] = [];
  let wealthDates: Array<string | null> = [];

  if (Array.isArray(returnSeriesIn) && returnSeriesIn.length >= 2) {
    wealthCurve = [1.0];
    wealthDates = [null];
    for (let i = 0; i < returnSeriesIn.length; i += 1) {
      const item = returnSeriesIn[i];
      let rawR: unknown;
      let dtStr: string | null = null;
      if (typeof item === "object" && item !== null) {
        rawR = item.return !== undefined ? item.return : item.value;
        dtStr = item.date !== undefined && item.date !== null ? String(item.date) : null;
      } else {
        rawR = item;
      }
      let r = parseFiniteFloatStrict(rawR, `return_series[${i}]`);
      if (returnUnit === "percent") r = r / 100;
      if (r <= -1.0) {
        return unavailableMetrics("INVALID_RETURN_SERIES: Return cannot be <= -100%.", periods, rf);
      }
      returns.push(r);
      wealthCurve.push(wealthCurve[wealthCurve.length - 1] * (1 + r));
      wealthDates.push(dtStr);
    }
  } else if (Array.isArray(valuationSeriesIn) && valuationSeriesIn.length >= 2) {
    const vals: number[] = [];
    const dates: Array<string | null> = [];
    for (let i = 0; i < valuationSeriesIn.length; i += 1) {
      const item = valuationSeriesIn[i];
      let rawV: unknown;
      let dtStr: string | null = null;
      if (typeof item === "object" && item !== null) {
        rawV = item.value !== undefined ? item.value : item.valuation;
        dtStr = item.date !== undefined && item.date !== null ? String(item.date) : null;
      } else {
        rawV = item;
      }
      const v = parseFiniteFloatStrict(rawV, `valuation_series[${i}]`);
      if (v <= 0) {
        return unavailableMetrics(
          "INVALID_VALUATION_SERIES: Valuation series points must be strictly positive.",
          periods,
          rf
        );
      }
      vals.push(v);
      dates.push(dtStr);
    }
    if (vals.length < 3) {
      return unavailableMetrics(
        "INSUFFICIENT_OBSERVATIONS: At least 3 valuation points (2 return periods) are required for volatility and risk-adjusted ratios.",
        periods,
        rf
      );
    }
    wealthCurve = vals;
    wealthDates = dates;
    returns = [];
    for (let i = 1; i < vals.length; i += 1) {
      returns.push((vals[i] - vals[i - 1]) / vals[i - 1]);
    }
  } else {
    const hasPartial =
      (Array.isArray(returnSeriesIn) && returnSeriesIn.length > 0) ||
      (Array.isArray(valuationSeriesIn) && valuationSeriesIn.length > 0);
    const reason = hasPartial
      ? "INSUFFICIENT_OBSERVATIONS: At least 2 return observations are required."
      : "NO_RETURN_OR_VALUATION_SERIES: Provide return_series or valuation_series with >= 2 return periods.";
    return unavailableMetrics(reason, periods, rf);
  }

  const n = returns.length;
  if (n < 2) {
    return unavailableMetrics("INSUFFICIENT_OBSERVATIONS: At least 2 return observations are required.", periods, rf);
  }

  let growth = 1.0;
  for (const r of returns) growth *= 1 + r;
  const annReturn = growth > 0 ? Math.pow(growth, periods / n) - 1 : -1.0;

  const meanR = returns.reduce((acc, r) => acc + r, 0) / n;
  const varR = returns.reduce((acc, r) => acc + (r - meanR) ** 2, 0) / (n - 1);
  const annVol = Math.sqrt(varR) * Math.sqrt(periods);

  const sharpe = annVol > 1e-12 ? (annReturn - rf) / annVol : null;

  const marPeriod = rf / periods;
  const downsideSqSum = returns.reduce((acc, r) => acc + Math.min(0, r - marPeriod) ** 2, 0);
  const downsideDevAnn = Math.sqrt(downsideSqSum / n) * Math.sqrt(periods);
  const sortino = downsideDevAnn > 1e-12 ? (annReturn - rf) / downsideDevAnn : null;

  let runningPeak = wealthCurve[0];
  let runningPeakIdx = 0;
  let maxDd = 0;
  let bestPeakIdx = 0;
  let bestTroughIdx = 0;

  for (let i = 0; i < wealthCurve.length; i += 1) {
    const val = wealthCurve[i];
    if (val > runningPeak) {
      runningPeak = val;
      runningPeakIdx = i;
    }
    const dd = runningPeak > 0 ? (runningPeak - val) / runningPeak : 0;
    if (dd > maxDd) {
      maxDd = dd;
      bestPeakIdx = runningPeakIdx;
      bestTroughIdx = i;
    }
  }

  const calmar = maxDd > 1e-12 ? annReturn / maxDd : null;

  const sortedR = [...returns].sort((a, b) => a - b);
  const var95 = linearPercentile(sortedR, 0.05);
  const tail = sortedR.filter((r) => r <= var95);
  const effectiveTail = tail.length > 0 ? tail : [sortedR[0]];
  const cvar95 = effectiveTail.reduce((acc, r) => acc + r, 0) / effectiveTail.length;

  return {
    metrics_available: true,
    reason: null,
    observation_count: n,
    periods_per_year: periods,
    risk_free_rate: rf,
    annualized_return_pct: roundToDecimals(annReturn * 100, 2),
    annualized_volatility_pct: roundToDecimals(annVol * 100, 2),
    sharpe_ratio: sharpe !== null ? roundToDecimals(sharpe, 4) : null,
    sortino_ratio: sortino !== null ? roundToDecimals(sortino, 4) : null,
    max_drawdown_pct: roundToDecimals(maxDd * 100, 2),
    max_drawdown_peak_index: bestPeakIdx,
    max_drawdown_trough_index: bestTroughIdx,
    max_drawdown_peak_date: wealthDates[bestPeakIdx] ?? null,
    max_drawdown_trough_date: wealthDates[bestTroughIdx] ?? null,
    calmar_ratio: calmar !== null ? roundToDecimals(calmar, 4) : null,
    historical_var_95_pct: roundToDecimals(var95 * 100, 2),
    cvar_95_pct: roundToDecimals(cvar95 * 100, 2),
  };
}

/**
 * Executes portfolio concentration, asset allocation rebalancing, and quantitative
 * risk-adjusted analytics in TypeScript with integer-paise monetary precision.
 */
export function executeRiskAllocationTS(inputs: RiskAllocationInputs): RiskAllocationResult {
  const holdings = inputs.holdings ?? [];
  const currency = String(inputs.currency ?? "INR").trim().toUpperCase();
  const rawTargets = inputs.target_allocation ?? inputs.target_weights;
  const rawSurplus =
    inputs.monthly_investment_surplus !== undefined && inputs.monthly_investment_surplus !== null
      ? inputs.monthly_investment_surplus
      : (inputs.monthly_surplus ?? 0);

  const surplusInr = parseNonNegativeStrict(rawSurplus, "monthly_investment_surplus");
  const monthlySurplusPaise = toCents(surplusInr);

  const { concentrationRisk, totalPaise, sleevePaise } = computeConcentrationRisk(holdings);
  const assetAllocation = computeAssetAllocation(totalPaise, sleevePaise, rawTargets, monthlySurplusPaise);
  const riskAdjustedMetrics = computeRiskAdjustedMetrics(inputs);

  const stopWords = new Set([
    "direct", "regular", "growth", "idcw", "plan", "fund", "mutual",
    "scheme", "option", "dividend", "payout", "reinvestment", "etf", "india", "the", "and", "of",
  ]);
  const mfItems = holdings
    .filter((h) => {
      const rawAc = String(h.asset_class ?? h.type ?? "").toLowerCase();
      return rawAc.includes("mutual") || ["mf", "equity_mf", "debt_mf", "hybrid_mf", "elss"].includes(rawAc) || Boolean(h.scheme_name);
    })
    .map((h) => {
      const name = String(h.scheme_name ?? h.name ?? h.symbol ?? "").trim();
      const tokens = new Set(
        name.toLowerCase().replace(/[^a-z0-9\s]/g, " ").split(/\s+/).filter((w) => w.length >= 3 && !stopWords.has(w))
      );
      return {
        name,
        category: String((h as Record<string, unknown>).category ?? (h as Record<string, unknown>).fund_category ?? "").trim(),
        amc: String((h as Record<string, unknown>).amc_name ?? (h as Record<string, unknown>).fund_house ?? "").trim(),
        tokens,
      };
    })
    .filter((x) => x.name && resolveHoldingValuePaise({ name: x.name, current_value: 1 }) > 0);
  const overlapPairs: NonNullable<RiskAllocationResult["mutual_fund_overlap"]>["pairs"] = [];
  for (let i = 0; i < mfItems.length; i++) {
    for (let j = i + 1; j < mfItems.length; j++) {
      const a = mfItems[i];
      const b = mfItems[j];
      const unionSz = new Set([...a.tokens, ...b.tokens]).size || 1;
      const shared = [...a.tokens].filter((t) => b.tokens.has(t)).length;
      const sameCat = Boolean(a.category && b.category && a.category.toLowerCase() === b.category.toLowerCase());
      const sameAmc = Boolean(a.amc && b.amc && a.amc.toLowerCase() === b.amc.toLowerCase());
      let score = Math.round((shared / unionSz) * 65 + (sameCat ? 25 : 0) + (sameAmc ? 10 : 0));
      const al = a.name.toLowerCase();
      const bl = b.name.toLowerCase();
      if ((/nifty\s*50\b/.test(al) && /nifty\s*50\b/.test(bl) && !/next\s*50/.test(al) && !/next\s*50/.test(bl)) || (al.includes("sensex") && bl.includes("sensex"))) {
        score = Math.max(score, 95);
      }
      score = Math.min(99, score);
      if (score >= 45) {
        overlapPairs.push({ scheme_a: a.name, scheme_b: b.name, overlap_score_pct: score, same_category: sameCat, same_amc: sameAmc });
      }
    }
  }
  overlapPairs.sort((a, b) => b.overlap_score_pct - a.overlap_score_pct);
  const annRet = riskAdjustedMetrics.annualized_return_pct;

  return {
    currency,
    portfolio_value: formatPaise(totalPaise),
    holdings_count: holdings.length,
    active_holdings_count: concentrationRisk.holding_weights.length,
    concentration_risk: concentrationRisk,
    asset_allocation: assetAllocation,
    risk_adjusted_metrics: riskAdjustedMetrics,
    mutual_fund_overlap: {
      fund_count: mfItems.length,
      redundant_pair_count: overlapPairs.filter((p) => p.overlap_score_pct >= 70).length,
      pairs: overlapPairs.slice(0, 12),
      methodology: "SCHEME_METADATA_AND_STRATEGY_HEURISTIC",
      requires_constituent_holdings_for_exact_overlap: true,
    },
    benchmark_comparison: {
      available: annRet !== null,
      portfolio_annualized_return_pct: annRet,
      reference_benchmarks: [
        {
          id: "NIFTY_50_TRI",
          name: "Nifty 50 TRI (Long-term Reference)",
          annual_cagr_pct: 12.5,
          excess_return_pct: annRet !== null ? roundToDecimals(annRet - 12.5, 2) : null,
        },
        {
          id: "CRISIL_GILT",
          name: "CRISIL 10Y Gilt Index Reference",
          annual_cagr_pct: 7.2,
          excess_return_pct: annRet !== null ? roundToDecimals(annRet - 7.2, 2) : null,
        },
      ],
      source_disclosure: "STATIC_LONG_TERM_REFERENCE_BENCHMARKS_NOT_LIVE_TRI_FEED",
    },
  };
}
