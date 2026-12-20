import { simulateWhatIfScenarioTS } from "@/lib/engine/wealthForecastEngine";
import { roundMoney } from "@/utils/money";

export interface ParsedWhatIfIntent {
  isWhatIf: boolean;
  scenarioLabel: string;
  assumptions: string[];
  params: Record<string, number>;
}

function parseIndianAmount(rawNum: string, rawUnit?: string): number {
  const cleaned = Number(rawNum.replace(/,/g, ""));
  if (!Number.isFinite(cleaned) || cleaned < 0) return 0;
  const u = (rawUnit || "").toLowerCase();
  if (u.startsWith("cr")) return roundMoney(cleaned * 10_000_000);
  if (u.startsWith("lakh") || u === "lac" || u === "lacs" || u === "l") return roundMoney(cleaned * 100_000);
  if (u === "k" || u.startsWith("thousand")) return roundMoney(cleaned * 1_000);
  return roundMoney(cleaned);
}

export function detectAndParseWhatIfQuery(question: string): ParsedWhatIfIntent {
  const q = question.trim();
  const isWhatIf =
    /\b(what happens|what if|suppose i|if i buy|if i purchase|if my portfolio|if the market|if i lose|if salary|prepay|extra sip)\b/i.test(
      q
    );
  if (!isWhatIf) {
    return { isWhatIf: false, scenarioLabel: "", assumptions: [], params: {} };
  }

  const params: Record<string, number> = { horizon_years: 10 };
  const assumptions: string[] = [
    "Simulation never mutates live ledger, portfolio, or account balances.",
    "Long-term market assets assume an illustrative 11% p.a. expected return and 6% p.a. inflation.",
  ];
  const labels: string[] = [];

  // 1. Purchase with optional down payment (e.g. "purchase a car worth ₹10 lakh with a ₹3 lakh down payment")
  const purchaseMatch = q.match(
    /(?:buy|purchase|spend|car|house|home|bike|wedding|education)[^.\d₹]*₹?\s*([\d,]+(?:\.\d+)?)\s*(crores?|cr|lakhs?|lacs?|k|thousand)?/i
  );
  const downAfterMatch = q.match(
    /(?:down\s*payment(?:\s*of)?|upfront(?:\s*of)?|cash\s*down(?:\s*of)?)\s*[:=]?\s*₹?\s*([\d,]+(?:\.\d+)?)\s*(crores?|cr|lakhs?|lacs?|k|thousand)?/i
  );
  const downBeforeMatch = q.match(
    /₹?\s*([\d,]+(?:\.\d+)?)\s*(crores?|cr|lakhs?|lacs?|k|thousand)?\s*(?:down\s*payment|downpayment|upfront)/i
  );
  const downMatch = downAfterMatch || downBeforeMatch;

  if (purchaseMatch && /\b(buy|purchase|car|house|home|bike|wedding|education|major expense)\b/i.test(q)) {
    const totalCost = parseIndianAmount(purchaseMatch[1], purchaseMatch[2]);
    const downPayment = downMatch ? Math.min(totalCost, parseIndianAmount(downMatch[1], downMatch[2])) : totalCost;
    const financedPrincipal = Math.max(0, roundMoney(totalCost - downPayment));

    params.major_expense = downPayment;
    if (financedPrincipal > 0) {
      const isHome = /\b(home|house|flat|property)\b/i.test(q);
      const loanRatePct = isHome ? 8.5 : 9.5;
      const loanMonths = isHome ? 180 : 60;
      const r = loanRatePct / 100 / 12;
      const factor = (1 + r) ** loanMonths;
      const emi = roundMoney((financedPrincipal * r * factor) / (factor - 1));
      params.monthly_savings_delta = -(params.monthly_savings_delta ? -params.monthly_savings_delta + emi : emi);
      params.loan_principal = financedPrincipal;
      params.loan_interest_rate_pct = loanRatePct;
      params.loan_remaining_months = loanMonths;
      assumptions.push(
        `Upfront purchase outflow: ₹${downPayment.toLocaleString("en-IN")}; financed balance ₹${financedPrincipal.toLocaleString("en-IN")} modeled as a ${loanMonths / 12}-yr loan at ${loanRatePct}% p.a. (~₹${emi.toLocaleString("en-IN")}/mo EMI).`
      );
    } else {
      assumptions.push(`Full ₹${totalCost.toLocaleString("en-IN")} purchase modeled as an upfront cash outflow.`);
    }
    labels.push(`Major Purchase (₹${totalCost.toLocaleString("en-IN")})`);
  }

  // 2. Market shock
  const marketDropMatch = q.match(/(?:market|portfolio|stocks?|equity)\s*(?:falls?|drops?|crashes?|corrects?|declines?)(?:\s*by)?\s*([\d.]+)\s*%/i);
  const marketGainMatch = q.match(/(?:market|portfolio|stocks?|equity)\s*(?:rises?|grows?|gains?)(?:\s*by)?\s*([\d.]+)\s*%/i);
  if (marketDropMatch) {
    params.market_shock_pct = -Math.min(95, Math.abs(Number(marketDropMatch[1]) || 0));
    labels.push(`Market Correction (${params.market_shock_pct}%)`);
  } else if (marketGainMatch) {
    params.market_shock_pct = Math.min(200, Math.abs(Number(marketGainMatch[1]) || 0));
    labels.push(`Market Rally (+${params.market_shock_pct}%)`);
  }

  // 3. Job loss / income disruption
  const jobLossMatch = q.match(/(?:job\s*loss|lose\s*(?:my\s*)?job|no\s*income|sabbatical)[^.\d]*([\d]+)\s*(months?|years?)/i);
  if (jobLossMatch) {
    const qty = Number(jobLossMatch[1]) || 0;
    params.job_loss_months = Math.min(
      36,
      jobLossMatch[2].toLowerCase().startsWith("year") ? qty * 12 : qty
    );
    labels.push(`Income Pause (${params.job_loss_months} months)`);
  }

  // 4. Salary raise / cut
  const salIncMatch = q.match(/salary\s*(?:increases?|grows?|rises?|hike)(?:\s*by)?\s*([\d.]+)\s*%/i);
  const salDecMatch = q.match(/salary\s*(?:drops?|decreases?|cuts?|falls?)(?:\s*by)?\s*([\d.]+)\s*%/i);
  if (salIncMatch) {
    params.salary_change_pct = Math.abs(Number(salIncMatch[1]) || 0);
    labels.push(`Salary +${params.salary_change_pct}%`);
  } else if (salDecMatch) {
    params.salary_change_pct = -Math.min(100, Math.abs(Number(salDecMatch[1]) || 0));
    labels.push(`Salary ${params.salary_change_pct}%`);
  }

  // 5. Additional SIP / savings
  const sipMatch = q.match(/(?:extra\s*sip|increase\s*sip|add\s*sip|invest\s*extra)[^.\d₹]*₹?\s*([\d,]+(?:\.\d+)?)\s*(lakhs?|lacs?|k|thousand)?/i);
  if (sipMatch) {
    params.additional_monthly_investment = parseIndianAmount(sipMatch[1], sipMatch[2]);
    labels.push(`Extra SIP (+₹${params.additional_monthly_investment.toLocaleString("en-IN")}/mo)`);
  }

  // 6. Loan prepayment
  const prepayMatch = q.match(/prepay(?:\s*loan)?[^.\d₹]*₹?\s*([\d,]+(?:\.\d+)?)\s*(crores?|cr|lakhs?|lacs?|k|thousand)?/i);
  if (prepayMatch) {
    params.loan_prepayment_amount = parseIndianAmount(prepayMatch[1], prepayMatch[2]);
    labels.push(`Loan Prepayment (₹${params.loan_prepayment_amount.toLocaleString("en-IN")})`);
  }

  return {
    isWhatIf: labels.length > 0,
    scenarioLabel: labels.join(" + "),
    assumptions,
    params,
  };
}

export function runDeterministicNlWhatIf(
  parsed: ParsedWhatIfIntent,
  baselineFinancials: {
    liquidCash: number;
    investedMarketAssets: number;
    otherAssets: number;
    totalLiabilities: number;
    monthlyIncome: number;
    monthlyExpense: number;
  }
) {
  const sim = simulateWhatIfScenarioTS({
    currency: "INR",
    liquid_cash: baselineFinancials.liquidCash,
    invested_market_assets: baselineFinancials.investedMarketAssets,
    other_assets: baselineFinancials.otherAssets,
    total_liabilities: baselineFinancials.totalLiabilities,
    monthly_income: baselineFinancials.monthlyIncome,
    monthly_expense: baselineFinancials.monthlyExpense,
    monthly_investment: Math.max(0, baselineFinancials.monthlyIncome - baselineFinancials.monthlyExpense),
    ...parsed.params,
  });

  // Note: when financing a purchase, the new financed loan balance increases liabilities beyond liquid cash drained
  const addedLoan = parsed.params.loan_principal || 0;
  const adjustedImmediateNw = roundMoney(sim.simulated.immediate_net_worth - addedLoan);
  const adjustedHorizonNw = roundMoney(sim.simulated.projected_horizon_net_worth - addedLoan);
  const adjustedImmediateDelta = roundMoney(adjustedImmediateNw - sim.baseline.immediate_net_worth);

  return {
    scenarioLabel: parsed.scenarioLabel,
    classification: sim.scenario_classification,
    mutatedRecords: false,
    assumptions: parsed.assumptions,
    baseline: sim.baseline,
    simulated: {
      ...sim.simulated,
      immediate_net_worth: adjustedImmediateNw,
      projected_horizon_net_worth: adjustedHorizonNw,
      added_loan_liability: addedLoan,
    },
    delta: {
      ...sim.delta,
      immediate_net_worth_delta: adjustedImmediateDelta,
      horizon_net_worth_delta: roundMoney(adjustedHorizonNw - sim.baseline.projected_horizon_net_worth),
    },
    summaryText:
      `[HYPOTHETICAL SIMULATION · ${parsed.scenarioLabel}] ` +
      `Baseline Net Worth: ₹${sim.baseline.immediate_net_worth.toLocaleString("en-IN")} -> ` +
      `Post-Scenario Immediate Net Worth: ₹${adjustedImmediateNw.toLocaleString("en-IN")} ` +
      `(Delta: ${adjustedImmediateDelta >= 0 ? "+" : ""}₹${adjustedImmediateDelta.toLocaleString("en-IN")}). ` +
      `Liquid Cash After Shock: ₹${sim.simulated.liquid_cash_after_shock.toLocaleString("en-IN")} | ` +
      `Monthly Surplus: ₹${sim.simulated.monthly_surplus.toLocaleString("en-IN")} | ` +
      `Emergency Runway: ${sim.simulated.emergency_runway_months !== null ? `${sim.simulated.emergency_runway_months} months` : "N/A"}. ` +
      `Assumptions: ${parsed.assumptions.join(" ")}`,
  };
}
