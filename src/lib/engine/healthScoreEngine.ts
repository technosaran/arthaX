/**
 * ArthaX Financial Calculation Engine - Deterministic Financial Health Score (TS Parity)
 * Mirrors calculation_engine/modules/health_score_engine.py identically.
 */

export const HEALTH_COMPONENT_WEIGHTS = {
  savings_rate: 20,
  debt_to_income: 15,
  emergency_fund: 20,
  liquidity: 10,
  diversification: 15,
  expense_stability: 10,
  obligations_utilization: 10,
} as const;

export interface HealthScoreInput {
  currency?: string;
  monthly_income?: number | null;
  monthly_expense?: number | null;
  monthly_emi_obligations?: number | null;
  liquid_cash?: number | null;
  total_assets?: number | null;
  total_liabilities?: number | null;
  hhi_score?: number | null;
  asset_sleeves_count?: number | null;
  monthly_expense_history?: number[] | null;
  credit_limit?: number | null;
  credit_used?: number | null;
  upcoming_obligations_30d?: number | null;
  passive_income_monthly?: number | null;
  previous_score?: number | null;
}

export interface HealthScoreComponent {
  key: keyof typeof HEALTH_COMPONENT_WEIGHTS;
  label: string;
  weight: number;
  score: number | null;
  metric_value: number | null;
  metric_unit: string;
  status: "OBSERVED" | "MISSING";
  explanation: string;
}

export interface HealthScoreResult {
  currency: string;
  overall_score: number | null;
  grade: "EXCELLENT" | "STRONG" | "FAIR" | "NEEDS_ATTENTION" | "CRITICAL" | "INSUFFICIENT_DATA";
  data_completeness_pct: number;
  observed_weight: number;
  total_weight: number;
  previous_score: number | null;
  score_delta: number | null;
  change_explanation: string | null;
  passive_income_ratio_pct?: number | null;
  components: HealthScoreComponent[];
  positive_drivers: string[];
  negative_drivers: string[];
  action_items: string[];
  methodology: string;
}

function clampScore(val: number): number {
  return Math.round(Math.max(0, Math.min(100, val)) * 10) / 10;
}

function round2(val: number): number {
  return Math.round(val * 100) / 100;
}

function gradeForScore(score: number): HealthScoreResult["grade"] {
  if (score >= 80) return "EXCELLENT";
  if (score >= 65) return "STRONG";
  if (score >= 50) return "FAIR";
  if (score >= 35) return "NEEDS_ATTENTION";
  return "CRITICAL";
}

function toNumOrNull(val: unknown): number | null {
  if (val === null || val === undefined || val === "") return null;
  const n = Number(val);
  return Number.isFinite(n) ? n : null;
}

export function executeHealthScoreTS(inputs: HealthScoreInput): HealthScoreResult {
  const currency = String(inputs.currency || "INR").trim().toUpperCase() || "INR";

  const inc = toNumOrNull(inputs.monthly_income);
  const exp = toNumOrNull(inputs.monthly_expense);
  const emi = toNumOrNull(inputs.monthly_emi_obligations);
  const liq = toNumOrNull(inputs.liquid_cash);
  const assets = toNumOrNull(inputs.total_assets);
  const liab = toNumOrNull(inputs.total_liabilities);
  const hhiIn = toNumOrNull(inputs.hhi_score);
  const sleevesIn = toNumOrNull(inputs.asset_sleeves_count);
  const creditLimit = toNumOrNull(inputs.credit_limit);
  const creditUsed = toNumOrNull(inputs.credit_used);
  const upcoming30d = toNumOrNull(inputs.upcoming_obligations_30d);
  const passiveMonthly = toNumOrNull(inputs.passive_income_monthly);
  const prevScore = toNumOrNull(inputs.previous_score);

  const components: HealthScoreComponent[] = [];
  const positiveDrivers: string[] = [];
  const negativeDrivers: string[] = [];
  const actionItems: string[] = [];

  // 1. Savings Rate
  let srPct: number | null = null;
  let srScore: number | null = null;
  let srStatus: "OBSERVED" | "MISSING" = "MISSING";
  let srReason = "Requires positive monthly income and monthly expense.";
  if (inc !== null && exp !== null && inc > 0) {
    srPct = ((inc - exp) / inc) * 100;
    if (srPct >= 30) srScore = 90 + Math.min(10, (srPct - 30) * 0.5);
    else if (srPct >= 20) srScore = 75 + (srPct - 20) * 1.5;
    else if (srPct >= 10) srScore = 55 + (srPct - 10) * 2.0;
    else if (srPct >= 0) srScore = 25 + srPct * 3.0;
    else srScore = Math.max(0, 25 + srPct * 1.0);
    srScore = clampScore(srScore);
    srStatus = "OBSERVED";
    srReason = `Monthly savings rate is ${srPct.toFixed(1)}% (target >= 20%).`;
    if (srPct >= 20) {
      positiveDrivers.push(`Strong savings rate of ${srPct.toFixed(1)}%`);
    } else {
      negativeDrivers.push(`Low savings rate of ${srPct.toFixed(1)}% (<20% target)`);
      actionItems.push("Increase monthly surplus toward >=20% savings rate by trimming discretionary spend.");
    }
  }
  components.push({
    key: "savings_rate",
    label: "Savings Rate",
    weight: HEALTH_COMPONENT_WEIGHTS.savings_rate,
    score: srScore,
    metric_value: srPct !== null ? round2(srPct) : null,
    metric_unit: "%",
    status: srStatus,
    explanation: srReason,
  });

  // 2. Debt-to-Income
  let dtiPct: number | null = null;
  let dtiScore: number | null = null;
  let dtiStatus: "OBSERVED" | "MISSING" = "MISSING";
  let dtiReason = "Requires monthly income and EMI / liability obligation data.";
  if (inc !== null && inc > 0 && emi !== null) {
    dtiPct = (Math.max(0, emi) / inc) * 100;
    if (dtiPct <= 15) dtiScore = 95 - dtiPct * 0.3;
    else if (dtiPct <= 35) dtiScore = 90 - (dtiPct - 15) * 1.25;
    else if (dtiPct <= 50) dtiScore = 65 - (dtiPct - 35) * 2.0;
    else dtiScore = Math.max(0, 35 - (dtiPct - 50) * 1.0);
    dtiScore = clampScore(dtiScore);
    dtiStatus = "OBSERVED";
    dtiReason = `Debt/EMI obligations consume ${dtiPct.toFixed(1)}% of monthly income (safe threshold <= 35%).`;
    if (dtiPct <= 30) {
      positiveDrivers.push(`Healthy debt-to-income ratio (${dtiPct.toFixed(1)}%)`);
    } else if (dtiPct > 40) {
      negativeDrivers.push(`Elevated EMI burden at ${dtiPct.toFixed(1)}% of income`);
      actionItems.push("Prioritize high-APR debt paydown or refinancing to keep FOIR below 35%.");
    }
  } else if (liab !== null && liab === 0 && inc !== null && inc > 0) {
    dtiPct = 0;
    dtiScore = 100;
    dtiStatus = "OBSERVED";
    dtiReason = "Zero debt liabilities reported against positive income.";
    positiveDrivers.push("Debt-free balance sheet (0% FOIR)");
  }
  components.push({
    key: "debt_to_income",
    label: "Debt-to-Income Ratio",
    weight: HEALTH_COMPONENT_WEIGHTS.debt_to_income,
    score: dtiScore,
    metric_value: dtiPct !== null ? round2(dtiPct) : null,
    metric_unit: "%",
    status: dtiStatus,
    explanation: dtiReason,
  });

  // 3. Emergency Fund
  let runwayMonths: number | null = null;
  let efScore: number | null = null;
  let efStatus: "OBSERVED" | "MISSING" = "MISSING";
  let efReason = "Requires liquid cash balance and monthly expense baseline.";
  if (liq !== null && exp !== null && exp > 0) {
    runwayMonths = Math.max(0, liq) / exp;
    if (runwayMonths >= 6) efScore = 90 + Math.min(10, (runwayMonths - 6) * 1.5);
    else if (runwayMonths >= 3) efScore = 60 + (runwayMonths - 3) * 10;
    else efScore = runwayMonths * 20;
    efScore = clampScore(efScore);
    efStatus = "OBSERVED";
    efReason = `Liquid cash covers ${runwayMonths.toFixed(1)} months of expenses (target >= 6 months).`;
    if (runwayMonths >= 6) {
      positiveDrivers.push(`Solid ${runwayMonths.toFixed(1)}-month emergency runway`);
    } else {
      negativeDrivers.push(`Emergency fund covers only ${runwayMonths.toFixed(1)} months (<6m target)`);
      actionItems.push("Build liquid savings/overnight reserves to at least 6 months of essential burn.");
    }
  }
  components.push({
    key: "emergency_fund",
    label: "Emergency Fund Coverage",
    weight: HEALTH_COMPONENT_WEIGHTS.emergency_fund,
    score: efScore,
    metric_value: runwayMonths !== null ? round2(runwayMonths) : null,
    metric_unit: "months",
    status: efStatus,
    explanation: efReason,
  });

  // 4. Liquidity Ratio
  let liqPct: number | null = null;
  let liqScore: number | null = null;
  let liqStatus: "OBSERVED" | "MISSING" = "MISSING";
  let liqReason = "Requires liquid cash and total assets.";
  if (liq !== null && assets !== null && assets > 0) {
    liqPct = (Math.max(0, liq) / assets) * 100;
    if (liqPct >= 10 && liqPct <= 35) liqScore = 95;
    else if (liqPct >= 5 && liqPct < 10) liqScore = 70 + (liqPct - 5) * 5;
    else if (liqPct < 5) liqScore = Math.max(15, liqPct * 14);
    else if (liqPct <= 60) liqScore = 95 - (liqPct - 35) * 0.8;
    else liqScore = Math.max(45, 75 - (liqPct - 60) * 0.75);
    liqScore = clampScore(liqScore);
    liqStatus = "OBSERVED";
    liqReason = `Liquid assets represent ${liqPct.toFixed(1)}% of total assets (balanced target 10%-35%).`;
    if (liqPct < 5) {
      negativeDrivers.push(`Low asset liquidity (${liqPct.toFixed(1)}% liquid)`);
    } else if (liqPct > 65) {
      actionItems.push("Deploy surplus idle cash above emergency needs into productive inflation-beating assets.");
    }
  }
  components.push({
    key: "liquidity",
    label: "Portfolio Liquidity",
    weight: HEALTH_COMPONENT_WEIGHTS.liquidity,
    score: liqScore,
    metric_value: liqPct !== null ? round2(liqPct) : null,
    metric_unit: "%",
    status: liqStatus,
    explanation: liqReason,
  });

  // 5. Diversification
  let divMetric: number | null = null;
  let divScore: number | null = null;
  let divStatus: "OBSERVED" | "MISSING" = "MISSING";
  let divUnit = "HHI";
  let divReason = "Requires portfolio HHI score or asset sleeve count.";
  if (hhiIn !== null) {
    const hhiVal = Math.max(0, Math.min(10000, hhiIn));
    if (hhiVal <= 1500) divScore = 90 + ((1500 - hhiVal) / 1500) * 10;
    else if (hhiVal <= 2500) divScore = 70 + ((2500 - hhiVal) / 1000) * 20;
    else divScore = Math.max(15, 70 - ((hhiVal - 2500) / 7500) * 55);
    if (sleevesIn !== null && Math.trunc(sleevesIn) >= 3) {
      divScore = Math.min(100, divScore + 5);
    }
    divScore = clampScore(divScore);
    divStatus = "OBSERVED";
    divMetric = Math.round(hhiVal * 10) / 10;
    divReason = `Portfolio HHI is ${hhiVal.toFixed(0)} (<1500 diversified, >2500 concentrated).`;
    if (hhiVal < 1500) positiveDrivers.push(`Well-diversified investments (HHI ${hhiVal.toFixed(0)})`);
    else if (hhiVal > 2500) {
      negativeDrivers.push(`Concentrated portfolio exposure (HHI ${hhiVal.toFixed(0)})`);
      actionItems.push("Rebalance new inflows across underrepresented sleeves to reduce concentration risk.");
    }
  } else if (sleevesIn !== null && Math.trunc(sleevesIn) > 0) {
    const sCount = Math.trunc(sleevesIn);
    divScore = clampScore(Math.min(95, 35 + sCount * 18));
    divStatus = "OBSERVED";
    divMetric = sCount;
    divUnit = "sleeves";
    divReason = `Investments span ${sCount} distinct asset sleeve(s).`;
  }
  components.push({
    key: "diversification",
    label: "Investment Diversification",
    weight: HEALTH_COMPONENT_WEIGHTS.diversification,
    score: divScore,
    metric_value: divMetric,
    metric_unit: divUnit,
    status: divStatus,
    explanation: divReason,
  });

  // 6. Expense Stability
  let cvPct: number | null = null;
  let stabScore: number | null = null;
  let stabStatus: "OBSERVED" | "MISSING" = "MISSING";
  let stabReason = "Requires at least 3 months of expense history.";
  if (Array.isArray(inputs.monthly_expense_history) && inputs.monthly_expense_history.length >= 3) {
    const vals = inputs.monthly_expense_history.map((v) => Number(v)).filter((v) => Number.isFinite(v) && v >= 0);
    if (vals.length >= 3) {
      const meanV = vals.reduce((s, x) => s + x, 0) / vals.length;
      if (meanV > 0) {
        const varV = vals.reduce((s, x) => s + (x - meanV) ** 2, 0) / vals.length;
        cvPct = (Math.sqrt(varV) / meanV) * 100;
        if (cvPct <= 15) stabScore = 95 - cvPct * 0.3;
        else if (cvPct <= 35) stabScore = 90 - (cvPct - 15) * 1.25;
        else stabScore = Math.max(20, 65 - (cvPct - 35) * 1.0);
        stabScore = clampScore(stabScore);
        stabStatus = "OBSERVED";
        stabReason = `Monthly expense coefficient of variation is ${cvPct.toFixed(1)}% over ${vals.length} months.`;
        if (cvPct <= 20) positiveDrivers.push("Consistent monthly spending discipline");
        else if (cvPct > 35) negativeDrivers.push(`Volatile monthly spending (CV ${cvPct.toFixed(1)}%)`);
      } else {
        cvPct = 0;
        stabScore = 100;
        stabStatus = "OBSERVED";
        stabReason = "Zero variable expenses recorded.";
      }
    }
  }
  components.push({
    key: "expense_stability",
    label: "Expense Stability",
    weight: HEALTH_COMPONENT_WEIGHTS.expense_stability,
    score: stabScore,
    metric_value: cvPct !== null ? round2(cvPct) : null,
    metric_unit: "CV %",
    status: stabStatus,
    explanation: stabReason,
  });

  // 7. Obligations & Credit Utilization
  let obMetric: number | null = null;
  let obScore: number | null = null;
  let obStatus: "OBSERVED" | "MISSING" = "MISSING";
  let obUnit = "coverage";
  let obReason = "Requires credit limit/utilization or 30-day upcoming obligations.";
  if (creditLimit !== null && creditLimit > 0 && creditUsed !== null) {
    const utilPct = (Math.max(0, creditUsed) / creditLimit) * 100;
    if (utilPct <= 10) obScore = 98;
    else if (utilPct <= 30) obScore = 95 - (utilPct - 10) * 0.75;
    else if (utilPct <= 60) obScore = 80 - (utilPct - 30) * 1.3;
    else obScore = Math.max(10, 41 - (utilPct - 60) * 0.9);
    if (upcoming30d !== null && liq !== null && Math.max(0, upcoming30d) > liq) {
      obScore = Math.max(10, obScore - 25);
      negativeDrivers.push("30-day upcoming obligations exceed current liquid cash");
      actionItems.push("Ensure liquid balance covers upcoming 30-day bills and EMIs before statement due dates.");
    }
    obScore = clampScore(obScore);
    obStatus = "OBSERVED";
    obMetric = round2(utilPct);
    obUnit = "%";
    obReason = `Credit utilization is ${utilPct.toFixed(1)}% (recommended < 30%).`;
    if (utilPct > 30) {
      negativeDrivers.push(`High credit utilization (${utilPct.toFixed(1)}% > 30% threshold)`);
      actionItems.push("Pay down card balances below 30% utilization before statement cut-off.");
    }
  } else if (upcoming30d !== null && liq !== null) {
    const obVal = Math.max(0, upcoming30d);
    const cov = obVal > 0 ? liq / obVal : 3.0;
    obScore = clampScore(obVal > 0 ? Math.min(100, 50 + cov * 25) : 95);
    obStatus = "OBSERVED";
    obReason =
      obVal > 0
        ? `Liquid cash covers ${cov.toFixed(2)}x of 30-day obligations.`
        : "No upcoming 30-day obligations pending.";
  }
  components.push({
    key: "obligations_utilization",
    label: "Obligations & Credit Utilization",
    weight: HEALTH_COMPONENT_WEIGHTS.obligations_utilization,
    score: obScore,
    metric_value: obMetric,
    metric_unit: obUnit,
    status: obStatus,
    explanation: obReason,
  });

  const observed = components.filter((c) => c.status === "OBSERVED" && c.score !== null);
  const observedWeight = observed.reduce((s, c) => s + c.weight, 0);
  const totalWeight = Object.values(HEALTH_COMPONENT_WEIGHTS).reduce((s, w) => s + w, 0);
  const completenessPct = totalWeight > 0 ? Math.round((observedWeight / totalWeight) * 1000) / 10 : 0;

  let overallScore: number | null = null;
  let grade: HealthScoreResult["grade"] = "INSUFFICIENT_DATA";
  if (observedWeight > 0) {
    const weightedSum = observed.reduce((s, c) => s + (c.score || 0) * c.weight, 0);
    overallScore = clampScore(weightedSum / observedWeight);
    grade = gradeForScore(overallScore);
  }

  let scoreDelta: number | null = null;
  let changeExplanation: string | null = null;
  if (overallScore !== null && prevScore !== null) {
    scoreDelta = Math.round((overallScore - prevScore) * 10) / 10;
    const dir = scoreDelta > 0 ? "improved" : scoreDelta < 0 ? "declined" : "remained unchanged";
    changeExplanation = `Score ${dir} by ${Math.abs(scoreDelta).toFixed(1)} points vs previous reading (${prevScore.toFixed(1)} -> ${overallScore.toFixed(1)}).`;
  }

  let passiveIncomeRatioPct: number | null = null;
  if (passiveMonthly !== null && exp !== null && exp > 0) {
    passiveIncomeRatioPct = round2((Math.max(0, passiveMonthly) / exp) * 100);
    if (passiveIncomeRatioPct >= 25) {
      positiveDrivers.push(
        `Passive income covers ${passiveIncomeRatioPct.toFixed(1)}% of monthly expenses`
      );
    }
  }

  return {
    currency,
    overall_score: overallScore,
    grade,
    data_completeness_pct: completenessPct,
    observed_weight: observedWeight,
    total_weight: totalWeight,
    previous_score: prevScore,
    score_delta: scoreDelta,
    change_explanation: changeExplanation,
    passive_income_ratio_pct: passiveIncomeRatioPct,
    components,
    positive_drivers: positiveDrivers,
    negative_drivers: negativeDrivers,
    action_items: actionItems,
    methodology:
      "Deterministic weighted composite across observed financial ratios; missing dimensions are excluded rather than fabricated.",
  };
}
