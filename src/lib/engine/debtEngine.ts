/**
 * ArthaX Debt Optimization & Liability Intelligence Engine (TypeScript Parity)
 * Mirrors `calculation_engine/modules/debt_engine.py` with integer-paise BigInt arithmetic.
 */

import {
  InvalidMoneyError,
  MoneyInput,
  addMoney,
  fromCents,
  mulMoney,
  percentMoney,
  roundMoney,
  subMoney,
  toCents,
  validateMonetaryAmount,
} from "@/utils/money";

const MAX_SIMULATION_MONTHS = 600;
const SEC_24B_MAX_DEDUCTION = 200_000;
const DEFAULT_CC_APR_PCT = 42.0;
const DEFAULT_CC_GST_PCT = 18.0;
const DEFAULT_CC_MIN_DUE_PCT = 5.0;
const DEFAULT_CC_MIN_DUE_FLOOR = 200.0;
const DEFAULT_LTCG_EQUITY_TAX_PCT = 12.5;
const DEFAULT_MARGINAL_TAX_PCT = 30.0;

// ---------------------------------------------------------------------------
// Interfaces
// ---------------------------------------------------------------------------

export interface LumpSumPrepayment {
  month: number;
  amount: MoneyInput;
}

export interface LoanAmortizationInput {
  principal: MoneyInput;
  apr_pct?: MoneyInput;
  tenure_months?: number;
  emi?: MoneyInput;
  extra_monthly_prepayment?: MoneyInput;
  lump_sum_prepayments?: LumpSumPrepayment[] | Record<string, MoneyInput>;
  include_schedule?: boolean;
}

export interface AmortizationScheduleRow {
  month: number;
  opening_balance: string;
  emi: string;
  prepayment: string;
  total_payment: string;
  principal_paid: string;
  interest_paid: string;
  closing_balance: string;
}

export interface AmortizationResult {
  principal: string;
  apr_pct: number;
  monthly_emi: string;
  tenure_months_actual: number;
  total_interest: string;
  total_principal: string;
  total_prepayments: string;
  total_payment: string;
  baseline_months: number;
  baseline_total_interest: string;
  interest_saved: string;
  months_saved: number;
  capped_at_max_months: boolean;
  schedule: AmortizationScheduleRow[];
}

export interface DebtItemInput {
  id?: string;
  name?: string;
  balance: MoneyInput;
  apr_pct?: MoneyInput;
  min_payment?: MoneyInput;
  debt_type?: string;
}

export type PayoffStrategyName = "baseline" | "avalanche" | "snowball" | "cashflow_index";

export interface DebtTimelineItem {
  id: string;
  name: string;
  debt_type: string;
  initial_balance: string;
  apr_pct: number;
  min_payment: string;
  payoff_month: number | null;
  paid_off: boolean;
  ending_balance: string;
  total_interest_paid: string;
}

export interface StrategySimulationResult {
  strategy: PayoffStrategyName;
  total_months: number;
  debt_free: boolean;
  capped_at_600: boolean;
  total_interest_paid: string;
  total_principal_paid: string;
  total_paid: string;
  ending_balance: string;
  payoff_order: string[];
  payoff_month_by_debt: Record<string, number | null>;
  debt_timelines: DebtTimelineItem[];
  interest_saved_vs_baseline: string;
  months_saved_vs_baseline: number;
}

export interface MultiDebtPayoffResult {
  extra_monthly_budget: string;
  total_initial_balance: string;
  total_monthly_minimums: string;
  strategies: Record<PayoffStrategyName, StrategySimulationResult>;
  recommended_strategy: PayoffStrategyName | "none";
  explanation: string;
}

export interface ArbitrageInput {
  surplus_amount: MoneyInput;
  loan_apr_pct: MoneyInput;
  expected_investment_return_pct: MoneyInput;
  is_home_loan?: boolean;
  tax_regime?: "old" | "new" | string;
  marginal_tax_rate_pct?: MoneyInput;
  investment_tax_type?: "ltcg_equity" | "slab" | "debt_mf" | "tax_free" | "custom" | string;
  investment_tax_rate_pct?: MoneyInput;
  ltcg_exemption_remaining?: MoneyInput;
  loan_balance?: MoneyInput;
  annual_home_loan_interest?: MoneyInput;
  horizon_years?: number;
}

export interface ArbitrageResult {
  surplus_amount: string;
  horizon_years: number;
  loan_apr_pct: number;
  after_tax_loan_cost_pct: number;
  sec24b_shield_applied: boolean;
  sec24b_annual_tax_shield_lost: string;
  expected_investment_return_pct: number;
  investment_tax_type: string;
  investment_tax_rate_pct: number;
  post_tax_investment_return_pct: number;
  rate_spread_pct: number;
  prepay_net_saving: string;
  invest_net_gain: string;
  signed_invest_advantage: string;
  net_rupee_advantage: string;
  recommendation: "PREPAY_DEBT" | "INVEST_SURPLUS" | "SPLIT";
}

export interface CreditCardInput {
  id?: string;
  name?: string;
  credit_limit: MoneyInput;
  outstanding: MoneyInput;
  apr_pct?: MoneyInput;
  gst_on_interest_pct?: MoneyInput;
  min_due_pct?: MoneyInput;
  min_due_floor?: MoneyInput;
}

export interface CreditCardAnalysisItem {
  id: string;
  name: string;
  credit_limit: string;
  outstanding: string;
  apr_pct: number;
  gst_on_interest_pct: number;
  effective_apr_with_gst_pct: number;
  effective_ear_with_gst_pct: number;
  effective_monthly_rate_pct: number;
  utilization_pct: number;
  utilization_level: "low" | "moderate" | "high";
  paydown_for_30_pct: string;
  paydown_for_10_pct: string;
  min_due_payoff_months: number;
  min_due_total_base_interest: string;
  min_due_total_gst: string;
  min_due_total_finance_cost: string;
  min_due_total_paid: string;
  min_due_capped_at_600: boolean;
}

export interface CreditCardAnalysisResult {
  cards_count: number;
  total_credit_limit: string;
  total_outstanding: string;
  aggregate_utilization_pct: number;
  total_paydown_for_30_pct: string;
  total_paydown_for_10_pct: string;
  total_revolving_finance_cost: string;
  cards: CreditCardAnalysisItem[];
}

export interface FoirMetricsResult {
  total_monthly_emis: string;
  monthly_net_income: string;
  foir_pct: number | null;
  risk_band: "HEALTHY" | "MODERATE" | "STRESSED";
  remaining_disposable_income: string;
  max_healthy_emi_headroom: string;
  note?: string;
}

export interface DebtOptimizationInput {
  currency?: string;
  loan?: LoanAmortizationInput;
  principal?: MoneyInput;
  apr_pct?: MoneyInput;
  tenure_months?: number;
  emi?: MoneyInput;
  extra_monthly_prepayment?: MoneyInput;
  lump_sum_prepayments?: LumpSumPrepayment[] | Record<string, MoneyInput>;
  include_schedule?: boolean;
  debts?: DebtItemInput[];
  extra_monthly_budget?: MoneyInput;
  arbitrage?: ArbitrageInput;
  credit_cards?: CreditCardInput[];
  monthly_net_income?: MoneyInput;
  total_monthly_emis?: MoneyInput;
}

export interface DebtOptimizationResult {
  currency: string;
  amortization: AmortizationResult | null;
  payoff_simulation: MultiDebtPayoffResult | null;
  prepay_vs_invest: ArbitrageResult | null;
  credit_card_analysis: CreditCardAnalysisResult | null;
  foir_metrics: FoirMetricsResult | null;
  summary: {
    total_debt_outstanding: string;
    weighted_average_apr_pct: number;
    recommended_strategy: PayoffStrategyName | "none" | null;
    arbitrage_recommendation: "PREPAY_DEBT" | "INVEST_SURPLUS" | "SPLIT" | null;
    foir_risk_band: "HEALTHY" | "MODERATE" | "STRESSED" | null;
  };
}

// ---------------------------------------------------------------------------
// Exact BigInt Paise & Rate Helpers (ROUND_HALF_UP parity with Python Decimal)
// ---------------------------------------------------------------------------

const DECIMAL_NUM_RE = /^([+-])?(?:(\d+)(?:\.(\d*))?|\.(\d+))$/;

function parseDecimalToScaledBigInt(raw: string, scaleDigits: number): bigint | null {
  let cleaned = raw.replace(/[₹$€£,\s]/g, "").trim();
  if (!cleaned) return null;
  if (/^[+-]?(?:\d+\.?\d*|\.\d+)[eE][+-]?\d+$/.test(cleaned)) {
    const n = Number(cleaned);
    if (!Number.isFinite(n)) return null;
    cleaned = n.toFixed(Math.max(scaleDigits + 6, 12));
  }
  const m = cleaned.match(DECIMAL_NUM_RE);
  if (!m) return null;
  const neg = m[1] === "-";
  const intPart = m[2] || "0";
  const fracPart = m[3] ?? m[4] ?? "";
  const paddedFrac = fracPart.padEnd(scaleDigits + 1, "0");
  const keepFrac = scaleDigits > 0 ? paddedFrac.slice(0, scaleDigits) : "";
  const roundDigit = Number(paddedFrac[scaleDigits] || "0");
  let scaledAbs = BigInt(intPart + keepFrac);
  if (roundDigit >= 5) {
    scaledAbs += 1n;
  }
  return neg && scaledAbs !== 0n ? -scaledAbs : scaledAbs;
}

function roundHalfUpDivBigInt(numerator: bigint, denominator: bigint): bigint {
  if (denominator === 0n) return 0n;
  const neg = (numerator < 0n) !== (denominator < 0n);
  const absNum = numerator < 0n ? -numerator : numerator;
  const absDen = denominator < 0n ? -denominator : denominator;
  const q = (absNum + absDen / 2n) / absDen;
  return neg && q !== 0n ? -q : q;
}

function requireNonNegativeMoney(val: MoneyInput, fieldName: string, defaultVal?: number): number {
  if (val === undefined || val === null) {
    if (defaultVal !== undefined) return defaultVal;
  }
  return validateMonetaryAmount(val, { fieldName, allowNegative: false });
}

function requireNonNegativeRate(val: MoneyInput, fieldName: string, defaultVal?: number): number {
  if (val === undefined || val === null) {
    if (defaultVal !== undefined) return defaultVal;
    throw new InvalidMoneyError(`${fieldName} cannot be null or undefined`);
  }
  if (typeof val === "number") {
    if (!Number.isFinite(val)) throw new InvalidMoneyError(`${fieldName} must be finite`);
    if (val < 0) throw new InvalidMoneyError(`${fieldName} cannot be negative`);
    return val;
  }
  if (typeof val === "string") {
    const trimmed = val.replace(/[%\s,]/g, "").trim();
    if (!trimmed || !/^-?\d+(\.\d+)?$/.test(trimmed)) {
      throw new InvalidMoneyError(`${fieldName} is invalid: "${val}"`);
    }
    const n = Number(trimmed);
    if (!Number.isFinite(n) || n < 0) {
      throw new InvalidMoneyError(`${fieldName} cannot be negative or non-finite`);
    }
    return n;
  }
  throw new InvalidMoneyError(`${fieldName} must be a number or string`);
}

function roundRate4(val: number): number {
  const scaled = parseDecimalToScaledBigInt(val.toFixed(10), 4);
  if (scaled === null) return 0;
  const res = Number(scaled) / 10000;
  return Object.is(res, -0) ? 0 : res;
}

function monthlyInterestPaise(balancePaise: bigint, aprPct: number): bigint {
  if (balancePaise <= 0n || aprPct <= 0) return 0n;
  const aprScaled = parseDecimalToScaledBigInt(aprPct.toFixed(8), 8) ?? 0n;
  return roundHalfUpDivBigInt(balancePaise * aprScaled, 1200n * 100_000_000n);
}

function formatEnUsMoney(val: number): string {
  return val.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

// ---------------------------------------------------------------------------
// 1. Reducing-Balance EMI & Amortization Engine
// ---------------------------------------------------------------------------

function parseLumpSumMapTS(raw: LoanAmortizationInput["lump_sum_prepayments"]): Map<number, bigint> {
  const lumpMap = new Map<number, bigint>();
  if (!raw) return lumpMap;

  const items: Array<{ month: unknown; amount: MoneyInput }> = Array.isArray(raw)
    ? raw
    : Object.entries(raw).map(([k, v]) => ({ month: k, amount: v }));

  for (const entry of items) {
    const mNum = Number(entry.month);
    if (!Number.isInteger(mNum) || mNum < 1) {
      throw new InvalidMoneyError(`Invalid lump-sum prepayment month: ${String(entry.month)}`);
    }
    const amt = requireNonNegativeMoney(entry.amount ?? 0, "lump_sum_prepayment.amount", 0);
    const paise = BigInt(toCents(amt));
    if (paise > 0n) {
      lumpMap.set(mNum, (lumpMap.get(mNum) ?? 0n) + paise);
    }
  }
  return lumpMap;
}

function runAmortizationLoopTS(
  principalPaise: bigint,
  aprPct: number,
  monthlyEmiPaise: bigint,
  extraMonthlyPaise: bigint,
  lumpMap: Map<number, bigint>,
  maxMonths: number,
  includeSchedule: boolean,
  contractualTenure: number | null = null
) {
  let balance = principalPaise;
  let month = 0;
  let totalInterest = 0n;
  let totalPrincipal = 0n;
  let totalPrepayments = 0n;
  let totalPayment = 0n;
  const schedule: AmortizationScheduleRow[] = [];

  while (balance > 0n && month < maxMonths) {
    month += 1;
    const opening = balance;
    const interest = monthlyInterestPaise(opening, aprPct);
    const due = opening + interest;

    let scheduledEmi = monthlyEmiPaise < due ? monthlyEmiPaise : due;
    if (
      contractualTenure !== null &&
      month === contractualTenure &&
      due > scheduledEmi &&
      due - scheduledEmi <= 500n
    ) {
      scheduledEmi = due;
    }
    let remainingDue = due - scheduledEmi;

    const extraM = remainingDue > 0n ? (extraMonthlyPaise < remainingDue ? extraMonthlyPaise : remainingDue) : 0n;
    remainingDue -= extraM;

    const lumpRaw = lumpMap.get(month) ?? 0n;
    const lumpM = remainingDue > 0n ? (lumpRaw < remainingDue ? lumpRaw : remainingDue) : 0n;

    const prepaymentM = extraM + lumpM;
    const paymentM = scheduledEmi + prepaymentM;
    const principalM = paymentM - interest;
    const closing = opening - principalM;

    totalInterest += interest;
    totalPrincipal += principalM;
    totalPrepayments += prepaymentM;
    totalPayment += paymentM;

    if (includeSchedule) {
      schedule.push({
        month,
        opening_balance: fromCents(Number(opening)).toFixed(2),
        emi: fromCents(Number(scheduledEmi)).toFixed(2),
        prepayment: fromCents(Number(prepaymentM)).toFixed(2),
        total_payment: fromCents(Number(paymentM)).toFixed(2),
        principal_paid: fromCents(Number(principalM)).toFixed(2),
        interest_paid: fromCents(Number(interest)).toFixed(2),
        closing_balance: fromCents(Number(closing)).toFixed(2),
      });
    }

    balance = closing;
  }

  return {
    months: month,
    totalInterest,
    totalPrincipal,
    totalPrepayments,
    totalPayment,
    cappedAtMaxMonths: balance > 0n,
    schedule,
  };
}

export function calculateAmortizationTS(loanInput: LoanAmortizationInput): AmortizationResult {
  const principal = requireNonNegativeMoney(loanInput.principal, "principal");
  const aprPct = requireNonNegativeRate(loanInput.apr_pct ?? 0, "apr_pct", 0);
  const extraMonthly = requireNonNegativeMoney(loanInput.extra_monthly_prepayment ?? 0, "extra_monthly_prepayment", 0);
  const lumpMap = parseLumpSumMapTS(loanInput.lump_sum_prepayments);
  const includeSchedule = loanInput.include_schedule !== false;

  if (principal === 0) {
    return {
      principal: "0.00",
      apr_pct: roundRate4(aprPct),
      monthly_emi: "0.00",
      tenure_months_actual: 0,
      total_interest: "0.00",
      total_principal: "0.00",
      total_prepayments: "0.00",
      total_payment: "0.00",
      baseline_months: 0,
      baseline_total_interest: "0.00",
      interest_saved: "0.00",
      months_saved: 0,
      capped_at_max_months: false,
      schedule: [],
    };
  }

  let tenureMonths: number | null = null;
  if (loanInput.tenure_months !== undefined && loanInput.tenure_months !== null) {
    if (!Number.isInteger(loanInput.tenure_months) || loanInput.tenure_months <= 0) {
      throw new InvalidMoneyError(`tenure_months must be a positive integer (received ${loanInput.tenure_months})`);
    }
    tenureMonths = loanInput.tenure_months;
  }

  let monthlyEmi: number;
  if (loanInput.emi !== undefined && loanInput.emi !== null) {
    monthlyEmi = requireNonNegativeMoney(loanInput.emi, "emi");
    if (monthlyEmi <= 0) {
      throw new InvalidMoneyError("emi must be > 0 for positive principal");
    }
  } else if (tenureMonths !== null) {
    if (aprPct === 0) {
      monthlyEmi = roundMoney((principal / tenureMonths).toFixed(8));
    } else {
      const r = aprPct / 1200;
      const factor = Math.pow(1 + r, tenureMonths);
      const rawEmi = (principal * r * factor) / (factor - 1);
      monthlyEmi = roundMoney(rawEmi.toFixed(8));
    }
  } else {
    throw new InvalidMoneyError("Either tenure_months or emi must be provided");
  }

  const principalPaise = BigInt(toCents(principal));
  const monthlyEmiPaise = BigInt(toCents(monthlyEmi));
  const extraMonthlyPaise = BigInt(toCents(extraMonthly));
  const firstMonthInterestPaise = monthlyInterestPaise(principalPaise, aprPct);

  if (
    loanInput.emi !== undefined &&
    loanInput.emi !== null &&
    monthlyEmiPaise + extraMonthlyPaise <= firstMonthInterestPaise &&
    lumpMap.size === 0
  ) {
    throw new InvalidMoneyError(
      `Monthly EMI (${monthlyEmi.toFixed(2)}) + extra (${extraMonthly.toFixed(2)}) does not exceed first month interest (${fromCents(Number(firstMonthInterestPaise)).toFixed(2)})`
    );
  }

  const contractualTenure = loanInput.emi === undefined || loanInput.emi === null ? tenureMonths : null;
  const maxMonths = Math.max(MAX_SIMULATION_MONTHS, (tenureMonths ?? 0) + 12);
  const actual = runAmortizationLoopTS(
    principalPaise,
    aprPct,
    monthlyEmiPaise,
    extraMonthlyPaise,
    lumpMap,
    maxMonths,
    includeSchedule,
    contractualTenure
  );

  const hasPrepayments = extraMonthlyPaise > 0n || lumpMap.size > 0;
  let baselineMonths = actual.months;
  let baselineInterest = actual.totalInterest;

  if (hasPrepayments) {
    if (monthlyEmiPaise <= firstMonthInterestPaise) {
      baselineMonths = maxMonths;
    } else {
      const baseline = runAmortizationLoopTS(
        principalPaise,
        aprPct,
        monthlyEmiPaise,
        0n,
        new Map(),
        maxMonths,
        false,
        contractualTenure
      );
      baselineMonths = baseline.months;
      baselineInterest = baseline.totalInterest;
    }
  }

  const interestSaved = baselineInterest > actual.totalInterest ? baselineInterest - actual.totalInterest : 0n;
  const monthsSaved = Math.max(0, baselineMonths - actual.months);

  return {
    principal: principal.toFixed(2),
    apr_pct: roundRate4(aprPct),
    monthly_emi: monthlyEmi.toFixed(2),
    tenure_months_actual: actual.months,
    total_interest: fromCents(Number(actual.totalInterest)).toFixed(2),
    total_principal: fromCents(Number(actual.totalPrincipal)).toFixed(2),
    total_prepayments: fromCents(Number(actual.totalPrepayments)).toFixed(2),
    total_payment: fromCents(Number(actual.totalPayment)).toFixed(2),
    baseline_months: baselineMonths,
    baseline_total_interest: fromCents(Number(baselineInterest)).toFixed(2),
    interest_saved: fromCents(Number(interestSaved)).toFixed(2),
    months_saved: monthsSaved,
    capped_at_max_months: actual.cappedAtMaxMonths,
    schedule: actual.schedule,
  };
}

// ---------------------------------------------------------------------------
// 2. Multi-Debt Payoff Simulator
// ---------------------------------------------------------------------------

interface InternalDebtState {
  id: string;
  name: string;
  debtType: string;
  initialBalancePaise: bigint;
  balancePaise: bigint;
  aprPct: number;
  minPaymentPaise: bigint;
  interestPaidPaise: bigint;
  principalPaidPaise: bigint;
  payoffMonth: number | null;
}

function compareDebtStates(strategy: PayoffStrategyName, a: InternalDebtState, b: InternalDebtState): number {
  if (strategy === "avalanche") {
    if (a.aprPct !== b.aprPct) return b.aprPct - a.aprPct;
    if (a.balancePaise !== b.balancePaise) return a.balancePaise < b.balancePaise ? -1 : 1;
    return a.id.localeCompare(b.id);
  }
  if (strategy === "snowball") {
    if (a.balancePaise !== b.balancePaise) return a.balancePaise < b.balancePaise ? -1 : 1;
    if (a.aprPct !== b.aprPct) return b.aprPct - a.aprPct;
    return a.id.localeCompare(b.id);
  }
  if (strategy === "cashflow_index") {
    // Compare minPayment / balance descending via cross-multiplication: aMin * bBal vs bMin * aBal
    const lhs = a.minPaymentPaise * b.balancePaise;
    const rhs = b.minPaymentPaise * a.balancePaise;
    if (lhs !== rhs) return lhs > rhs ? -1 : 1;
    if (a.aprPct !== b.aprPct) return b.aprPct - a.aprPct;
    if (a.balancePaise !== b.balancePaise) return a.balancePaise < b.balancePaise ? -1 : 1;
    return a.id.localeCompare(b.id);
  }
  return a.id.localeCompare(b.id);
}

function simulateSingleStrategyTS(
  debts: Array<{
    id: string;
    name: string;
    debtType: string;
    balancePaise: bigint;
    aprPct: number;
    minPaymentPaise: bigint;
  }>,
  extraBudgetPaise: bigint,
  strategy: PayoffStrategyName
): Omit<StrategySimulationResult, "interest_saved_vs_baseline" | "months_saved_vs_baseline"> {
  const payoffOrder: string[] = [];
  const payoffMonthByDebt: Record<string, number | null> = {};

  const states: InternalDebtState[] = debts.map((d) => {
    const isZero = d.balancePaise === 0n;
    if (isZero) {
      payoffOrder.push(d.id);
      payoffMonthByDebt[d.id] = 0;
    } else {
      payoffMonthByDebt[d.id] = null;
    }
    return {
      id: d.id,
      name: d.name,
      debtType: d.debtType,
      initialBalancePaise: d.balancePaise,
      balancePaise: d.balancePaise,
      aprPct: d.aprPct,
      minPaymentPaise: d.minPaymentPaise,
      interestPaidPaise: 0n,
      principalPaidPaise: 0n,
      payoffMonth: isZero ? 0 : null,
    };
  });

  const activeInitialMins = states.reduce(
    (acc, s) => (s.initialBalancePaise > 0n ? acc + s.minPaymentPaise : acc),
    0n
  );
  const monthlyPool = activeInitialMins + extraBudgetPaise;

  let month = 0;
  let totalInterest = 0n;
  let totalPrincipal = 0n;
  let totalPaid = 0n;

  while (states.some((s) => s.balancePaise > 0n) && month < MAX_SIMULATION_MONTHS) {
    month += 1;
    const dues = new Map<string, bigint>();
    let totalMinPaidThisMonth = 0n;

    for (const s of states) {
      if (s.balancePaise <= 0n) continue;
      const interest = monthlyInterestPaise(s.balancePaise, s.aprPct);
      const due = s.balancePaise + interest;
      s.interestPaidPaise += interest;
      totalInterest += interest;

      const minPay = s.minPaymentPaise < due ? s.minPaymentPaise : due;
      const dueAfterMin = due - minPay;
      s.principalPaidPaise += minPay - interest;
      totalPaid += minPay;
      totalPrincipal += minPay - interest;

      dues.set(s.id, dueAfterMin);
      totalMinPaidThisMonth += minPay;

      if (dueAfterMin === 0n && s.payoffMonth === null) {
        s.payoffMonth = month;
        payoffOrder.push(s.id);
        payoffMonthByDebt[s.id] = month;
      }
    }

    if (strategy !== "baseline") {
      let surplus = monthlyPool > totalMinPaidThisMonth ? monthlyPool - totalMinPaidThisMonth : 0n;
      if (surplus > 0n) {
        const candidates = states
          .filter((s) => (dues.get(s.id) ?? 0n) > 0n)
          .sort((a, b) => compareDebtStates(strategy, a, b));

        for (const s of candidates) {
          if (surplus <= 0n) break;
          const remDue = dues.get(s.id) ?? 0n;
          const extraPay = surplus < remDue ? surplus : remDue;
          const nextDue = remDue - extraPay;
          dues.set(s.id, nextDue);
          surplus -= extraPay;
          s.principalPaidPaise += extraPay;
          totalPrincipal += extraPay;
          totalPaid += extraPay;

          if (nextDue === 0n && s.payoffMonth === null) {
            s.payoffMonth = month;
            payoffOrder.push(s.id);
            payoffMonthByDebt[s.id] = month;
          }
        }
      }
    }

    for (const s of states) {
      const nextBal = dues.get(s.id);
      if (nextBal !== undefined) {
        s.balancePaise = nextBal;
      }
    }
  }

  const remainingBalance = states.reduce((acc, s) => acc + s.balancePaise, 0n);
  const capped = remainingBalance > 0n;

  const timelines: DebtTimelineItem[] = states.map((s) => ({
    id: s.id,
    name: s.name,
    debt_type: s.debtType,
    initial_balance: fromCents(Number(s.initialBalancePaise)).toFixed(2),
    apr_pct: roundRate4(s.aprPct),
    min_payment: fromCents(Number(s.minPaymentPaise)).toFixed(2),
    payoff_month: s.payoffMonth,
    paid_off: s.balancePaise === 0n,
    ending_balance: fromCents(Number(s.balancePaise)).toFixed(2),
    total_interest_paid: fromCents(Number(s.interestPaidPaise)).toFixed(2),
  }));

  return {
    strategy,
    total_months: month,
    debt_free: !capped,
    capped_at_600: capped,
    total_interest_paid: fromCents(Number(totalInterest)).toFixed(2),
    total_principal_paid: fromCents(Number(totalPrincipal)).toFixed(2),
    total_paid: fromCents(Number(totalPaid)).toFixed(2),
    ending_balance: fromCents(Number(remainingBalance)).toFixed(2),
    payoff_order: payoffOrder,
    payoff_month_by_debt: payoffMonthByDebt,
    debt_timelines: timelines,
  };
}

export function simulateMultiDebtPayoffTS(
  rawDebts: DebtItemInput[],
  extraMonthlyBudget: MoneyInput = 0
): MultiDebtPayoffResult {
  const extraBudget = requireNonNegativeMoney(extraMonthlyBudget ?? 0, "extra_monthly_budget", 0);
  const extraBudgetPaise = BigInt(toCents(extraBudget));

  const debts = rawDebts.map((d, idx) => {
    const id = String(d.id || `debt_${idx + 1}`);
    const name = String(d.name || id);
    const bal = requireNonNegativeMoney(d.balance ?? 0, `debts[${idx}].balance`, 0);
    const apr = requireNonNegativeRate(d.apr_pct ?? 0, `debts[${idx}].apr_pct`, 0);
    const minP = requireNonNegativeMoney(d.min_payment ?? 0, `debts[${idx}].min_payment`, 0);
    const debtType = String(d.debt_type || "other").toLowerCase();
    return {
      id,
      name,
      debtType,
      balancePaise: BigInt(toCents(bal)),
      aprPct: apr,
      minPaymentPaise: BigInt(toCents(minP)),
    };
  });

  if (debts.length === 0 || debts.every((d) => d.balancePaise === 0n)) {
    const mkEmpty = (strategy: PayoffStrategyName): StrategySimulationResult => ({
      strategy,
      total_months: 0,
      debt_free: true,
      capped_at_600: false,
      total_interest_paid: "0.00",
      total_principal_paid: "0.00",
      total_paid: "0.00",
      ending_balance: "0.00",
      payoff_order: debts.map((d) => d.id),
      payoff_month_by_debt: Object.fromEntries(debts.map((d) => [d.id, 0])),
      debt_timelines: [],
      interest_saved_vs_baseline: "0.00",
      months_saved_vs_baseline: 0,
    });
    return {
      extra_monthly_budget: extraBudget.toFixed(2),
      total_initial_balance: "0.00",
      total_monthly_minimums: "0.00",
      strategies: {
        baseline: mkEmpty("baseline"),
        avalanche: mkEmpty("avalanche"),
        snowball: mkEmpty("snowball"),
        cashflow_index: mkEmpty("cashflow_index"),
      },
      recommended_strategy: "none",
      explanation: "No active debt balances to simulate.",
    };
  }

  const strategyNames: PayoffStrategyName[] = ["baseline", "avalanche", "snowball", "cashflow_index"];
  const rawResults = Object.fromEntries(
    strategyNames.map((s) => [s, simulateSingleStrategyTS(debts, extraBudgetPaise, s)])
  ) as Record<PayoffStrategyName, Omit<StrategySimulationResult, "interest_saved_vs_baseline" | "months_saved_vs_baseline">>;

  const baseInterest = Number(rawResults.baseline.total_interest_paid);
  const baseMonths = rawResults.baseline.total_months;

  const strategies = {} as Record<PayoffStrategyName, StrategySimulationResult>;
  for (const name of strategyNames) {
    const r = rawResults[name];
    const sInterest = Number(r.total_interest_paid);
    const saved = Math.max(0, subMoney(baseInterest, sInterest));
    const monthsSaved = Math.max(0, baseMonths - r.total_months);
    strategies[name] = {
      ...r,
      interest_saved_vs_baseline: saved.toFixed(2),
      months_saved_vs_baseline: monthsSaved,
    };
  }

  const accelerated: Array<"avalanche" | "cashflow_index" | "snowball"> = [
    "avalanche",
    "cashflow_index",
    "snowball",
  ];
  const priorityRank: Record<string, number> = { avalanche: 0, cashflow_index: 1, snowball: 2 };
  const bestName = [...accelerated].sort((a, b) => {
    const iDiff = Number(strategies[a].total_interest_paid) - Number(strategies[b].total_interest_paid);
    if (iDiff !== 0) return iDiff;
    const mDiff = strategies[a].total_months - strategies[b].total_months;
    if (mDiff !== 0) return mDiff;
    return priorityRank[a] - priorityRank[b];
  })[0];

  const bestSaved = Number(strategies[bestName].interest_saved_vs_baseline);
  const bestMonthsSaved = strategies[bestName].months_saved_vs_baseline;
  const snowballInterest = Number(strategies.snowball.total_interest_paid);
  const avalancheVsSnowball = Math.max(0, subMoney(snowballInterest, Number(strategies[bestName].total_interest_paid)));

  let explanation: string;
  if (bestName === "avalanche" && avalancheVsSnowball > 0) {
    explanation = `Avalanche saves ₹${formatEnUsMoney(bestSaved)} in interest and ${bestMonthsSaved} months vs baseline (saving ₹${formatEnUsMoney(avalancheVsSnowball)} more interest than Snowball).`;
  } else {
    const label = bestName.replace("_", " ").replace(/\b\w/g, (c) => c.toUpperCase());
    explanation = `${label} saves ₹${formatEnUsMoney(bestSaved)} in interest and ${bestMonthsSaved} months vs baseline.`;
  }
  if (strategies.baseline.capped_at_600) {
    explanation += " Note: baseline minimum payments alone do not clear all debt within 600 months.";
  }

  const totalInitialBal = fromCents(Number(debts.reduce((acc, d) => acc + d.balancePaise, 0n)));
  const totalMonthlyMins = fromCents(
    Number(debts.reduce((acc, d) => (d.balancePaise > 0n ? acc + d.minPaymentPaise : acc), 0n))
  );

  return {
    extra_monthly_budget: extraBudget.toFixed(2),
    total_initial_balance: totalInitialBal.toFixed(2),
    total_monthly_minimums: totalMonthlyMins.toFixed(2),
    strategies,
    recommended_strategy: bestName,
    explanation,
  };
}

// ---------------------------------------------------------------------------
// 3. Prepayment vs Invest Arbitrage
// ---------------------------------------------------------------------------

export function analyzePrepayVsInvestTS(arbInput: ArbitrageInput): ArbitrageResult {
  const surplus = requireNonNegativeMoney(arbInput.surplus_amount ?? 0, "surplus_amount", 0);
  const loanApr = requireNonNegativeRate(arbInput.loan_apr_pct ?? 0, "loan_apr_pct", 0);
  const expectedReturn = requireNonNegativeRate(
    arbInput.expected_investment_return_pct ?? 0,
    "expected_investment_return_pct",
    0
  );
  const isHomeLoan = Boolean(arbInput.is_home_loan);
  const taxRegime = String(arbInput.tax_regime || "new").trim().toLowerCase();
  if (taxRegime !== "old" && taxRegime !== "new") {
    throw new InvalidMoneyError(`tax_regime must be 'old' or 'new' (received '${taxRegime}')`);
  }

  const marginalTaxPct = requireNonNegativeRate(
    arbInput.marginal_tax_rate_pct ?? DEFAULT_MARGINAL_TAX_PCT,
    "marginal_tax_rate_pct",
    DEFAULT_MARGINAL_TAX_PCT
  );

  const horizonYears = arbInput.horizon_years ?? 5;
  if (!Number.isInteger(horizonYears) || horizonYears <= 0) {
    throw new InvalidMoneyError(`horizon_years must be a positive integer (received ${horizonYears})`);
  }

  const sec24bApplicable = isHomeLoan && taxRegime === "old" && marginalTaxPct > 0;
  let annualTaxShieldLost = 0;
  let afterTaxLoanPct = loanApr;

  if (sec24bApplicable && surplus > 0 && loanApr > 0) {
    const savedAnnualInterest = (surplus * loanApr) / 100;
    let currentAnnualInterest: number;
    if (arbInput.annual_home_loan_interest !== undefined && arbInput.annual_home_loan_interest !== null) {
      currentAnnualInterest = requireNonNegativeMoney(
        arbInput.annual_home_loan_interest,
        "annual_home_loan_interest"
      );
    } else if (arbInput.loan_balance !== undefined && arbInput.loan_balance !== null) {
      const loanBal = requireNonNegativeMoney(arbInput.loan_balance, "loan_balance");
      currentAnnualInterest = (loanBal * loanApr) / 100;
    } else {
      currentAnnualInterest = savedAnnualInterest;
    }

    const shieldedBefore = Math.min(currentAnnualInterest, SEC_24B_MAX_DEDUCTION);
    const remainingInterest = Math.max(0, currentAnnualInterest - savedAnnualInterest);
    const shieldedAfter = Math.min(remainingInterest, SEC_24B_MAX_DEDUCTION);
    const shieldReduction = Math.max(0, shieldedBefore - shieldedAfter);

    annualTaxShieldLost = roundMoney(((shieldReduction * marginalTaxPct) / 100).toFixed(8));
    const effectiveAnnualInterestSaved = savedAnnualInterest - annualTaxShieldLost;
    afterTaxLoanPct = (effectiveAnnualInterestSaved / surplus) * 100;
  }

  const invTaxType = String(arbInput.investment_tax_type || "ltcg_equity").trim().toLowerCase();
  let invTaxPct: number;
  if (arbInput.investment_tax_rate_pct !== undefined && arbInput.investment_tax_rate_pct !== null) {
    invTaxPct = requireNonNegativeRate(arbInput.investment_tax_rate_pct, "investment_tax_rate_pct");
  } else if (invTaxType === "ltcg_equity") {
    invTaxPct = DEFAULT_LTCG_EQUITY_TAX_PCT;
  } else if (invTaxType === "slab" || invTaxType === "debt_mf") {
    invTaxPct = marginalTaxPct;
  } else if (invTaxType === "tax_free") {
    invTaxPct = 0;
  } else {
    invTaxPct = DEFAULT_LTCG_EQUITY_TAX_PCT;
  }

  const ltcgExemption = requireNonNegativeMoney(
    arbInput.ltcg_exemption_remaining ?? 0,
    "ltcg_exemption_remaining",
    0
  );

  let investNetGain = 0;
  let prepayNetSaving = 0;
  let postTaxInvPct: number;

  if (surplus > 0) {
    const rInv = expectedReturn / 100;
    const fvPre = surplus * Math.pow(1 + rInv, horizonYears);
    const grossGain = Math.max(0, fvPre - surplus);
    const taxableGain = invTaxType === "ltcg_equity" ? Math.max(0, grossGain - ltcgExemption) : grossGain;
    const invTax = (taxableGain * invTaxPct) / 100;
    investNetGain = roundMoney((grossGain - invTax).toFixed(8));

    const netMultiple = (surplus + investNetGain) / surplus;
    postTaxInvPct = netMultiple > 0 ? (Math.pow(netMultiple, 1 / horizonYears) - 1) * 100 : 0;

    const rLoanNet = afterTaxLoanPct / 100;
    prepayNetSaving = roundMoney((surplus * (Math.pow(1 + rLoanNet, horizonYears) - 1)).toFixed(8));
  } else {
    postTaxInvPct = expectedReturn * (1 - invTaxPct / 100);
  }

  const signedInvestAdvantage = subMoney(investNetGain, prepayNetSaving);
  const netRupeeAdvantage = Math.abs(signedInvestAdvantage);
  const spreadPct = postTaxInvPct - afterTaxLoanPct;

  let recommendation: "PREPAY_DEBT" | "INVEST_SURPLUS" | "SPLIT";
  if (spreadPct <= -1.0) {
    recommendation = "PREPAY_DEBT";
  } else if (spreadPct >= 2.0) {
    recommendation = "INVEST_SURPLUS";
  } else {
    recommendation = "SPLIT";
  }

  return {
    surplus_amount: surplus.toFixed(2),
    horizon_years: horizonYears,
    loan_apr_pct: roundRate4(loanApr),
    after_tax_loan_cost_pct: roundRate4(afterTaxLoanPct),
    sec24b_shield_applied: sec24bApplicable,
    sec24b_annual_tax_shield_lost: annualTaxShieldLost.toFixed(2),
    expected_investment_return_pct: roundRate4(expectedReturn),
    investment_tax_type: invTaxType,
    investment_tax_rate_pct: roundRate4(invTaxPct),
    post_tax_investment_return_pct: roundRate4(postTaxInvPct),
    rate_spread_pct: roundRate4(spreadPct),
    prepay_net_saving: prepayNetSaving.toFixed(2),
    invest_net_gain: investNetGain.toFixed(2),
    signed_invest_advantage: signedInvestAdvantage.toFixed(2),
    net_rupee_advantage: netRupeeAdvantage.toFixed(2),
    recommendation,
  };
}

// ---------------------------------------------------------------------------
// 4. Credit Card Revolving Trap & Utilization Optimizer
// ---------------------------------------------------------------------------

function simulateCcMinDueTS(
  outstandingPaise: bigint,
  aprPct: number,
  gstPct: number,
  minDuePct: number,
  minDueFloorPaise: bigint
) {
  let balance = outstandingPaise;
  let month = 0;
  let totalBaseInterest = 0n;
  let totalGst = 0n;
  let totalPaid = 0n;

  const gstScaled = parseDecimalToScaledBigInt(gstPct.toFixed(6), 6) ?? 0n;
  const madScaled = parseDecimalToScaledBigInt(minDuePct.toFixed(6), 6) ?? 0n;
  const pctDenom = 100n * 1_000_000n;

  while (balance > 0n && month < MAX_SIMULATION_MONTHS) {
    month += 1;
    const baseInterest = monthlyInterestPaise(balance, aprPct);
    const gst = roundHalfUpDivBigInt(baseInterest * gstScaled, pctDenom);
    const financeCharge = baseInterest + gst;
    const totalDue = balance + financeCharge;

    const rawMad = roundHalfUpDivBigInt(totalDue * madScaled, pctDenom);
    const flooredMad = rawMad > minDueFloorPaise ? rawMad : minDueFloorPaise;
    const payment = flooredMad < totalDue ? flooredMad : totalDue;

    totalBaseInterest += baseInterest;
    totalGst += gst;
    totalPaid += payment;
    balance = totalDue - payment;
  }

  return {
    months: month,
    totalBaseInterest,
    totalGst,
    totalFinanceCost: totalBaseInterest + totalGst,
    totalPaid,
    cappedAt600: balance > 0n,
  };
}

export function analyzeCreditCardsTS(rawCards: CreditCardInput[]): CreditCardAnalysisResult {
  const cardsOut: CreditCardAnalysisItem[] = [];
  let totalLimit = 0;
  let totalOutstanding = 0;
  let totalPaydown30 = 0;
  let totalPaydown10 = 0;
  let totalRevolvingFinanceCost = 0;

  rawCards.forEach((c, idx) => {
    const cardId = String(c.id || `card_${idx + 1}`);
    const name = String(c.name || cardId);
    const creditLimit = requireNonNegativeMoney(c.credit_limit ?? 0, `credit_cards[${idx}].credit_limit`, 0);
    const outstanding = requireNonNegativeMoney(c.outstanding ?? 0, `credit_cards[${idx}].outstanding`, 0);
    const aprPct = requireNonNegativeRate(c.apr_pct ?? DEFAULT_CC_APR_PCT, `credit_cards[${idx}].apr_pct`, DEFAULT_CC_APR_PCT);
    const gstPct = requireNonNegativeRate(
      c.gst_on_interest_pct ?? DEFAULT_CC_GST_PCT,
      `credit_cards[${idx}].gst_on_interest_pct`,
      DEFAULT_CC_GST_PCT
    );
    const minDuePct = requireNonNegativeRate(
      c.min_due_pct ?? DEFAULT_CC_MIN_DUE_PCT,
      `credit_cards[${idx}].min_due_pct`,
      DEFAULT_CC_MIN_DUE_PCT
    );
    const minDueFloor = requireNonNegativeMoney(
      c.min_due_floor ?? DEFAULT_CC_MIN_DUE_FLOOR,
      `credit_cards[${idx}].min_due_floor`,
      DEFAULT_CC_MIN_DUE_FLOOR
    );

    const gstMult = 1 + gstPct / 100;
    const effectiveAprWithGst = aprPct * gstMult;
    const effectiveMonthlyRatePct = (aprPct / 12) * gstMult;
    const effectiveEarWithGst = (Math.pow(1 + effectiveMonthlyRatePct / 100, 12) - 1) * 100;

    const revolving = simulateCcMinDueTS(
      BigInt(toCents(outstanding)),
      aprPct,
      gstPct,
      minDuePct,
      BigInt(toCents(minDueFloor))
    );

    const utilPct = creditLimit > 0 ? percentMoney(outstanding, creditLimit, { clamp: false }) : 0;
    let utilLevel: "low" | "moderate" | "high" = "low";
    if (utilPct > 70) utilLevel = "high";
    else if (utilPct > 30) utilLevel = "moderate";

    const target30 = mulMoney(creditLimit, 0.3);
    const target10 = mulMoney(creditLimit, 0.1);
    const paydown30 = Math.max(0, subMoney(outstanding, target30));
    const paydown10 = Math.max(0, subMoney(outstanding, target10));

    const revFinanceCost = fromCents(Number(revolving.totalFinanceCost));
    totalLimit = addMoney(totalLimit, creditLimit);
    totalOutstanding = addMoney(totalOutstanding, outstanding);
    totalPaydown30 = addMoney(totalPaydown30, paydown30);
    totalPaydown10 = addMoney(totalPaydown10, paydown10);
    totalRevolvingFinanceCost = addMoney(totalRevolvingFinanceCost, revFinanceCost);

    cardsOut.push({
      id: cardId,
      name,
      credit_limit: creditLimit.toFixed(2),
      outstanding: outstanding.toFixed(2),
      apr_pct: roundRate4(aprPct),
      gst_on_interest_pct: roundRate4(gstPct),
      effective_apr_with_gst_pct: roundRate4(effectiveAprWithGst),
      effective_ear_with_gst_pct: roundRate4(effectiveEarWithGst),
      effective_monthly_rate_pct: roundRate4(effectiveMonthlyRatePct),
      utilization_pct: utilPct,
      utilization_level: utilLevel,
      paydown_for_30_pct: paydown30.toFixed(2),
      paydown_for_10_pct: paydown10.toFixed(2),
      min_due_payoff_months: revolving.months,
      min_due_total_base_interest: fromCents(Number(revolving.totalBaseInterest)).toFixed(2),
      min_due_total_gst: fromCents(Number(revolving.totalGst)).toFixed(2),
      min_due_total_finance_cost: revFinanceCost.toFixed(2),
      min_due_total_paid: fromCents(Number(revolving.totalPaid)).toFixed(2),
      min_due_capped_at_600: revolving.cappedAt600,
    });
  });

  const aggUtilPct = totalLimit > 0 ? percentMoney(totalOutstanding, totalLimit, { clamp: false }) : 0;

  return {
    cards_count: cardsOut.length,
    total_credit_limit: totalLimit.toFixed(2),
    total_outstanding: totalOutstanding.toFixed(2),
    aggregate_utilization_pct: aggUtilPct,
    total_paydown_for_30_pct: totalPaydown30.toFixed(2),
    total_paydown_for_10_pct: totalPaydown10.toFixed(2),
    total_revolving_finance_cost: totalRevolvingFinanceCost.toFixed(2),
    cards: cardsOut,
  };
}

// ---------------------------------------------------------------------------
// 5. FOIR / DTI Health Metrics
// ---------------------------------------------------------------------------

export function calculateFoirMetricsTS(
  totalMonthlyEmis: MoneyInput,
  monthlyNetIncome: MoneyInput
): FoirMetricsResult {
  const emis = requireNonNegativeMoney(totalMonthlyEmis ?? 0, "total_monthly_emis", 0);
  const income = requireNonNegativeMoney(monthlyNetIncome ?? 0, "monthly_net_income", 0);

  if (income === 0) {
    if (emis === 0) {
      return {
        total_monthly_emis: "0.00",
        monthly_net_income: "0.00",
        foir_pct: 0.0,
        risk_band: "HEALTHY",
        remaining_disposable_income: "0.00",
        max_healthy_emi_headroom: "0.00",
      };
    }
    return {
      total_monthly_emis: emis.toFixed(2),
      monthly_net_income: "0.00",
      foir_pct: null,
      risk_band: "STRESSED",
      remaining_disposable_income: subMoney(0, emis).toFixed(2),
      max_healthy_emi_headroom: "0.00",
      note: "Zero monthly net income with active EMI obligations.",
    };
  }

  const foirPct = percentMoney(emis, income, { clamp: false });
  const emisPaise = BigInt(toCents(emis));
  const incomePaise = BigInt(toCents(income));
  let riskBand: "HEALTHY" | "MODERATE" | "STRESSED";
  if (emisPaise * 100n <= incomePaise * 35n) {
    riskBand = "HEALTHY";
  } else if (emisPaise * 100n <= incomePaise * 50n) {
    riskBand = "MODERATE";
  } else {
    riskBand = "STRESSED";
  }

  const disposable = subMoney(income, emis);
  const healthyCap = mulMoney(income, 0.35);
  const headroom = Math.max(0, subMoney(healthyCap, emis));

  return {
    total_monthly_emis: emis.toFixed(2),
    monthly_net_income: income.toFixed(2),
    foir_pct: foirPct,
    risk_band: riskBand,
    remaining_disposable_income: disposable.toFixed(2),
    max_healthy_emi_headroom: headroom.toFixed(2),
  };
}

// ---------------------------------------------------------------------------
// Unified Entrypoint
// ---------------------------------------------------------------------------

export function executeDebtOptimizationTS(inputs: DebtOptimizationInput): DebtOptimizationResult {
  const currency = String(inputs.currency || "INR");

  const loanCfg: LoanAmortizationInput | undefined =
    inputs.loan ??
    (inputs.principal !== undefined && inputs.principal !== null
      ? {
          principal: inputs.principal,
          apr_pct: inputs.apr_pct ?? 0,
          tenure_months: inputs.tenure_months,
          emi: inputs.emi,
          extra_monthly_prepayment: inputs.extra_monthly_prepayment ?? 0,
          lump_sum_prepayments: inputs.lump_sum_prepayments,
          include_schedule: inputs.include_schedule ?? true,
        }
      : undefined);

  const amortization = loanCfg ? calculateAmortizationTS(loanCfg) : null;

  const payoffSimulation =
    inputs.debts !== undefined ? simulateMultiDebtPayoffTS(inputs.debts, inputs.extra_monthly_budget ?? 0) : null;

  const prepayVsInvest = inputs.arbitrage ? analyzePrepayVsInvestTS(inputs.arbitrage) : null;

  const creditCardAnalysis = inputs.credit_cards !== undefined ? analyzeCreditCardsTS(inputs.credit_cards) : null;

  let foirMetrics: FoirMetricsResult | null = null;
  if (
    (inputs.monthly_net_income !== undefined && inputs.monthly_net_income !== null) ||
    (inputs.total_monthly_emis !== undefined && inputs.total_monthly_emis !== null)
  ) {
    let emisVal: MoneyInput = 0;
    if (inputs.total_monthly_emis !== undefined && inputs.total_monthly_emis !== null) {
      emisVal = inputs.total_monthly_emis;
    } else if (payoffSimulation !== null) {
      emisVal = payoffSimulation.total_monthly_minimums;
    } else if (amortization !== null) {
      emisVal = amortization.monthly_emi;
    }
    foirMetrics = calculateFoirMetricsTS(emisVal, inputs.monthly_net_income ?? 0);
  }

  let totalDebt = 0;
  let weightedAprNum = 0;
  if (inputs.debts && inputs.debts.length > 0) {
    for (const d of inputs.debts) {
      const bal = requireNonNegativeMoney(d.balance ?? 0, "debt.balance", 0);
      const apr = requireNonNegativeRate(d.apr_pct ?? 0, "debt.apr_pct", 0);
      totalDebt = addMoney(totalDebt, bal);
      weightedAprNum += bal * apr;
    }
  } else if (creditCardAnalysis && creditCardAnalysis.cards.length > 0) {
    for (const c of creditCardAnalysis.cards) {
      const bal = Number(c.outstanding);
      totalDebt = addMoney(totalDebt, bal);
      weightedAprNum += bal * c.apr_pct;
    }
  } else if (amortization) {
    totalDebt = Number(amortization.principal);
    weightedAprNum = totalDebt * amortization.apr_pct;
  }

  const weightedAvgApr = totalDebt > 0 ? roundRate4(weightedAprNum / totalDebt) : 0;

  return {
    currency,
    amortization,
    payoff_simulation: payoffSimulation,
    prepay_vs_invest: prepayVsInvest,
    credit_card_analysis: creditCardAnalysis,
    foir_metrics: foirMetrics,
    summary: {
      total_debt_outstanding: totalDebt.toFixed(2),
      weighted_average_apr_pct: weightedAvgApr,
      recommended_strategy: payoffSimulation ? payoffSimulation.recommended_strategy : null,
      arbitrage_recommendation: prepayVsInvest ? prepayVsInvest.recommendation : null,
      foir_risk_band: foirMetrics ? foirMetrics.risk_band : null,
    },
  };
}
