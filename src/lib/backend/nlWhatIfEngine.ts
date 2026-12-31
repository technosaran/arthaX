import { invokePythonAfce, unwrapPythonAfceData } from "@/lib/backend/pythonAfceClient";
import { roundMoney } from "@/utils/money";

export interface ParsedWhatIfIntent {
  isWhatIf: boolean;
  isValid: boolean;
  validationError?: string;
  scenarioLabel: string;
  assumptions: string[];
  unparsedClauses?: string[];
  params: Record<string, number>;
}

const MAX_SUPPORTED_SCENARIO_INR = 10_000_000_000; // ₹1,000 crore extreme cap

function parseIndianAmountStrict(rawNum: string, rawUnit?: string): { ok: boolean; value: number; error?: string } {
  const normalized = rawNum.replace(/,/g, "").trim();
  const parsed = Number(normalized);
  if (!Number.isFinite(parsed)) {
    return { ok: false, value: 0, error: "Invalid numeric amount in What-If query." };
  }
  if (parsed < 0) {
    return { ok: false, value: 0, error: "Purchase and monetary amounts cannot be negative." };
  }
  const u = (rawUnit || "").toLowerCase();
  let mult = 1;
  if (u.startsWith("cr")) mult = 10_000_000;
  else if (u.startsWith("lakh") || u === "lac" || u === "lacs" || u === "l") mult = 100_000;
  else if (u === "k" || u.startsWith("thousand")) mult = 1_000;

  const val = roundMoney(parsed * mult);
  if (val > MAX_SUPPORTED_SCENARIO_INR) {
    return { ok: false, value: 0, error: "Amount exceeds the ₹1,000 crore simulation limit." };
  }
  return { ok: true, value: val };
}

export function detectAndParseWhatIfQuery(question: string): ParsedWhatIfIntent {
  const q = question.trim();
  const isWhatIf =
    /\b(what happens|what if|suppose i|if i buy|if i purchase|if my portfolio|if the market|if i lose|if salary|prepay|extra sip|fully financ|down payment)\b/i.test(
      q
    );
  if (!isWhatIf) {
    return { isWhatIf: false, isValid: true, scenarioLabel: "", assumptions: [], params: {} };
  }

  // Reject explicit negative monetary inputs cleanly
  if (/(?:₹\s*-|-\s*₹|\b(?:worth|cost|prepay|sip|down\s*payment(?:\s*of)?)\s+-\s*\d)/i.test(q)) {
    return {
      isWhatIf: true,
      isValid: false,
      validationError: "Negative monetary values are invalid in financial scenario simulations.",
      scenarioLabel: "",
      assumptions: [],
      params: {},
    };
  }

  const params: Record<string, number> = { horizon_years: 10 };
  const assumptions: string[] = [
    "Simulation never mutates live ledger, portfolio, or account balances.",
    "Long-term investments assume 11% p.a. expected return and 6% p.a. inflation unless customized.",
  ];
  const labels: string[] = [];

  // 1. Purchase (Car, Home, Bike, or Pure Consumption Expense) + Down Payment / Full Cash / Full Financing
  const purchaseMatch = q.match(
    /(?:buy|purchase|spend|car|vehicle|bike|suv|house|home|flat|apartment|property|wedding|education|vacation|medical)[^.\d₹-]*₹?\s*([\d,]+(?:\.\d+)?)\s*(crores?|cr|lakhs?|lacs?|k|thousand)?/i
  );
  const downAfterMatch = q.match(
    /(?:down\s*payment(?:\s*of)?|upfront(?:\s*of)?|cash\s*down(?:\s*of)?)\s*[:=]?\s*₹?\s*([\d,]+(?:\.\d+)?)\s*(crores?|cr|lakhs?|lacs?|k|thousand)?/i
  );
  const downBeforeMatch = q.match(
    /₹?\s*([\d,]+(?:\.\d+)?)\s*(crores?|cr|lakhs?|lacs?|k|thousand)?\s*(?:down\s*payment|downpayment|upfront)/i
  );
  const downMatch = downAfterMatch || downBeforeMatch;
  const isFullyFinanced = /\b(fully\s*financ(?:ed|ing)?|100%\s*loan|zero\s*down(?:\s*payment)?|no\s*down(?:\s*payment)?|on\s*full\s*loan)\b/i.test(
    q
  );

  if (
    purchaseMatch &&
    /\b(buy|purchase|spend|car|vehicle|bike|suv|house|home|flat|apartment|property|wedding|education|vacation|medical|major expense)\b/i.test(
      q
    )
  ) {
    const costParsed = parseIndianAmountStrict(purchaseMatch[1], purchaseMatch[2]);
    if (!costParsed.ok || costParsed.value <= 0) {
      return {
        isWhatIf: true,
        isValid: false,
        validationError: costParsed.error || "Purchase cost must be strictly greater than ₹0.",
        scenarioLabel: "",
        assumptions: [],
        params: {},
      };
    }

    const totalCost = costParsed.value;
    let downPayment = totalCost;
    if (isFullyFinanced) {
      downPayment = 0;
    } else if (downMatch) {
      const dpParsed = parseIndianAmountStrict(downMatch[1], downMatch[2]);
      if (!dpParsed.ok) {
        return {
          isWhatIf: true,
          isValid: false,
          validationError: dpParsed.error || "Invalid down payment amount.",
          scenarioLabel: "",
          assumptions: [],
          params: {},
        };
      }
      if (dpParsed.value > totalCost) {
        return {
          isWhatIf: true,
          isValid: false,
          validationError: "Down payment cannot exceed total asset purchase cost.",
          scenarioLabel: "",
          assumptions: [],
          params: {},
        };
      }
      downPayment = dpParsed.value;
    }

    const financedPrincipal = Math.max(0, roundMoney(totalCost - downPayment));
    const isVehicle = /\b(car|vehicle|bike|suv)\b/i.test(q);
    const isHome = /\b(home|house|flat|apartment|property)\b/i.test(q);

    let transactionCosts = 0;
    let assetInitialValue = 0;
    let assetAnnualChangePct = 0;
    let loanRatePct = 9.5;
    let loanMonths = 60;

    if (isHome) {
      assetInitialValue = totalCost;
      transactionCosts = roundMoney(totalCost * 0.06);
      assetAnnualChangePct = 4.0;
      loanRatePct = 8.5;
      loanMonths = 180;
      assumptions.push(
        `Home modeled as an owned asset valued at ₹${totalCost.toLocaleString("en-IN")} (+4% p.a. illustrative appreciation) with 6% stamp duty/registration sunk cost (₹${transactionCosts.toLocaleString("en-IN")}).`
      );
    } else if (isVehicle) {
      assetInitialValue = totalCost;
      transactionCosts = roundMoney(totalCost * 0.08);
      assetAnnualChangePct = -15.0;
      loanRatePct = 9.5;
      loanMonths = 60;
      assumptions.push(
        `Vehicle modeled as an owned depreciating asset initially valued at ₹${totalCost.toLocaleString("en-IN")} (-15% p.a. depreciation) with 8% RTO/registration/insurance transaction cost (₹${transactionCosts.toLocaleString("en-IN")}).`
      );
    } else {
      assumptions.push(
        `Pure expense (₹${totalCost.toLocaleString("en-IN")}) modeled with zero retained asset value.`
      );
    }

    params.major_expense = downPayment;
    params.purchase_transaction_costs = transactionCosts;
    params.purchased_asset_initial_value = assetInitialValue;
    params.purchased_asset_annual_change_pct = assetAnnualChangePct;

    if (financedPrincipal > 0) {
      const r = loanRatePct / 100 / 12;
      const factor = (1 + r) ** loanMonths;
      const emi = roundMoney((financedPrincipal * r * factor) / (factor - 1));
      params.added_loan_principal = financedPrincipal;
      params.added_loan_rate_pct = loanRatePct;
      params.added_loan_tenure_months = loanMonths;
      assumptions.push(
        `Down payment: ₹${downPayment.toLocaleString("en-IN")}; financed loan: ₹${financedPrincipal.toLocaleString("en-IN")} over ${loanMonths} months at ${loanRatePct}% p.a. (EMI ~₹${emi.toLocaleString("en-IN")}/mo).`
      );
    } else {
      assumptions.push(
        `All-cash purchase: ₹${downPayment.toLocaleString("en-IN")} outflow + ₹${transactionCosts.toLocaleString("en-IN")} transaction cost, ₹0 loan added.`
      );
    }
    labels.push(`${isHome ? "Home" : isVehicle ? "Vehicle" : "Major"} Purchase (₹${totalCost.toLocaleString("en-IN")})`);
  }

  // 2. Market shock
  const marketDropMatch = q.match(/(?:market|portfolio|stocks?|equity)\s*(?:falls?|drops?|crashes?|corrects?|declines?)(?:\s*by)?\s*([\d.]+)\s*%/i);
  const marketGainMatch = q.match(/(?:market|portfolio|stocks?|equity)\s*(?:rises?|grows?|gains?)(?:\s*by)?\s*([\d.]+)\s*%/i);
  if (marketDropMatch) {
    const pct = Number(marketDropMatch[1]);
    if (!Number.isFinite(pct) || pct > 100) {
      return {
        isWhatIf: true,
        isValid: false,
        validationError: "Market decline percentage cannot exceed 100%.",
        scenarioLabel: "",
        assumptions: [],
        params: {},
      };
    }
    params.market_shock_pct = -Math.abs(pct);
    labels.push(`Market Correction (${params.market_shock_pct}%)`);
  } else if (marketGainMatch) {
    const pct = Number(marketGainMatch[1]);
    params.market_shock_pct = Math.min(200, Math.abs(pct));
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
    const cutPct = Number(salDecMatch[1]) || 0;
    if (cutPct > 100) {
      return {
        isWhatIf: true,
        isValid: false,
        validationError: "Salary cut percentage cannot exceed 100%.",
        scenarioLabel: "",
        assumptions: [],
        params: {},
      };
    }
    params.salary_change_pct = -cutPct;
    labels.push(`Salary ${params.salary_change_pct}%`);
  }

  // 5. Additional SIP / savings
  const sipMatch = q.match(/(?:extra\s*sip|increase\s*sip|add\s*sip|invest\s*extra)[^.\d₹]*₹?\s*([\d,]+(?:\.\d+)?)\s*(lakhs?|lacs?|k|thousand)?/i);
  if (sipMatch) {
    const sipParsed = parseIndianAmountStrict(sipMatch[1], sipMatch[2]);
    if (!sipParsed.ok) {
      return {
        isWhatIf: true,
        isValid: false,
        validationError: sipParsed.error || "Invalid extra SIP amount.",
        scenarioLabel: "",
        assumptions: [],
        params: {},
      };
    }
    params.additional_monthly_investment = sipParsed.value;
    labels.push(`Extra SIP (+₹${params.additional_monthly_investment.toLocaleString("en-IN")}/mo)`);
  }

  // 6. Expense reduction / monthly savings delta
  const expenseCutMatch = q.match(
    /(?:reduce|cut|save|trim)\s*(?:monthly\s*)?(?:expenses?|spending)(?:\s*by)?[^.\d₹]*₹?\s*([\d,]+(?:\.\d+)?)\s*(crores?|cr|lakhs?|lacs?|k|thousand)?/i
  );
  if (expenseCutMatch) {
    const cutParsed = parseIndianAmountStrict(expenseCutMatch[1], expenseCutMatch[2]);
    if (!cutParsed.ok) {
      return {
        isWhatIf: true,
        isValid: false,
        validationError: cutParsed.error || "Invalid monthly savings delta amount.",
        scenarioLabel: "",
        assumptions: [],
        params: {},
      };
    }
    params.monthly_savings_delta = cutParsed.value;
    labels.push(`Monthly Expense Reduction (-₹${cutParsed.value.toLocaleString("en-IN")}/mo)`);
  }

  // 7. Loan prepayment
  const prepayMatch = q.match(/prepay(?:\s*loan)?[^.\d₹]*₹?\s*([\d,]+(?:\.\d+)?)\s*(crores?|cr|lakhs?|lacs?|k|thousand)?/i);
  if (prepayMatch) {
    const prepayParsed = parseIndianAmountStrict(prepayMatch[1], prepayMatch[2]);
    if (!prepayParsed.ok) {
      return {
        isWhatIf: true,
        isValid: false,
        validationError: prepayParsed.error || "Invalid prepayment amount.",
        scenarioLabel: "",
        assumptions: [],
        params: {},
      };
    }
    params.loan_prepayment_amount = prepayParsed.value;
    labels.push(`Loan Prepayment (₹${params.loan_prepayment_amount.toLocaleString("en-IN")})`);
  }

  const unparsedClauses: string[] = [];
  if (/\b(retire|retirement\s*age|early\s*retirement)\b/i.test(q)) {
    unparsedClauses.push("Retirement-age shift is not modeled in NL What-If; use the Wealth Vault Retirement Planner.");
  }
  if (/\b(tax\s*(?:regime|slab|bracket|rate)|old\s*regime|new\s*regime)\b/i.test(q)) {
    unparsedClauses.push("Tax regime / bracket changes are not modeled in NL What-If; use the Tax Intelligence comparator.");
  }
  if (/\b(rent\s*vs\s*buy|rental\s*yield|refinanc|balance\s*transfer)\b/i.test(q)) {
    unparsedClauses.push("Rental-yield / loan-refinancing offsets are not automatically parsed; model via custom parameters.");
  }

  return {
    isWhatIf: labels.length > 0,
    isValid: true,
    scenarioLabel: labels.join(" + "),
    assumptions,
    ...(unparsedClauses.length > 0 ? { unparsedClauses } : {}),
    params,
  };
}

export interface AuthoritativeBaselineInputs {
  liquidCash: number;
  investedMarketAssets: number;
  otherAssets: number;
  totalLiabilities: number;
  monthlyIncome: number;
  monthlyExpense: number;
  monthlyPlannedSip?: number;
  loanPrincipal?: number;
  loanInterestRatePct?: number;
  loanRemainingMonths?: number;
  hasAccountsData: boolean;
  hasCashflowData: boolean;
  missingInformation?: string[];
}

export async function runDeterministicNlWhatIf(
  parsed: ParsedWhatIfIntent,
  baselineFinancials: AuthoritativeBaselineInputs,
  userId?: string
) {
  if (!parsed.isValid) {
    return {
      isValid: false,
      validationError: parsed.validationError || "Invalid scenario inputs.",
      scenarioLabel: parsed.scenarioLabel || "Invalid Scenario",
      classification: "VALIDATION_ERROR",
      mutatedRecords: false,
      personalizedBaselineAvailable: false,
      missingInformation: baselineFinancials.missingInformation || [],
      assumptions: parsed.assumptions,
      baseline: null,
      simulated: null,
      delta: null,
      summaryText: `Unable to simulate scenario: ${parsed.validationError || "Invalid input values."}`,
    };
  }

  const missingInfo = [...(baselineFinancials.missingInformation || [])];
  if (!baselineFinancials.hasAccountsData && !missingInfo.some((m) => /account/i.test(m))) {
    missingInfo.push("No bank/liability account balances found in your profile.");
  }
  if (
    !baselineFinancials.hasCashflowData &&
    !missingInfo.some((m) => /income|expense|cashflow/i.test(m))
  ) {
    missingInfo.push("No current-month income/expense baseline recorded.");
  }

  const personalizedBaselineAvailable = baselineFinancials.hasAccountsData;
  if (!personalizedBaselineAvailable) {
    return {
      isValid: true,
      scenarioLabel: parsed.scenarioLabel,
      classification: "INSUFFICIENT_BASELINE_DATA",
      mutatedRecords: false,
      personalizedBaselineAvailable: false,
      missingInformation: missingInfo,
      assumptions: parsed.assumptions,
      baseline: null,
      simulated: null,
      delta: null,
      summaryText:
        `Insufficient personalized financial baseline to simulate "${parsed.scenarioLabel}". ` +
        `Missing information: ${missingInfo.join(" ")} ` +
        `Please add your accounts/balances first so projections are grounded in verified balances.`,
    };
  }

  const inferredMonthlySip =
    baselineFinancials.monthlyPlannedSip !== undefined
      ? Math.max(0, baselineFinancials.monthlyPlannedSip)
      : Math.max(0, baselineFinancials.monthlyIncome - baselineFinancials.monthlyExpense);

  const simCall = await invokePythonAfce<Record<string, unknown>>({
    path: "/api/py/calculations/scenario-simulate",
    userId,
    method: "POST",
    body: {
      currency: "INR",
      liquid_cash: baselineFinancials.liquidCash,
      invested_market_assets: baselineFinancials.investedMarketAssets,
      other_assets: baselineFinancials.otherAssets,
      total_liabilities: baselineFinancials.totalLiabilities,
      monthly_income: baselineFinancials.monthlyIncome,
      monthly_expense: baselineFinancials.monthlyExpense,
      monthly_investment: inferredMonthlySip,
      ...(baselineFinancials.loanPrincipal ? { loan_principal: baselineFinancials.loanPrincipal } : {}),
      ...(baselineFinancials.loanInterestRatePct ? { loan_interest_rate_pct: baselineFinancials.loanInterestRatePct } : {}),
      ...(baselineFinancials.loanRemainingMonths ? { loan_remaining_months: baselineFinancials.loanRemainingMonths } : {}),
      ...parsed.params,
    },
    timeoutMs: 4500,
  });

  if (!simCall.ok || !simCall.data) {
    return {
      isValid: true,
      engineUnavailable: true,
      scenarioLabel: parsed.scenarioLabel,
      classification: "SERVICE_UNAVAILABLE",
      mutatedRecords: false,
      personalizedBaselineAvailable: true,
      missingInformation: missingInfo,
      unparsedClauses: parsed.unparsedClauses || [],
      assumptions: parsed.assumptions,
      baseline: null,
      simulated: null,
      delta: null,
      summaryText:
        `What-If calculation engine (Python AFCE) is temporarily unavailable to simulate "${parsed.scenarioLabel}". ` +
        `Your financial data and scenario inputs are preserved; please retry shortly.`,
    };
  }

  const sim = unwrapPythonAfceData<{
    scenario_classification: string;
    baseline: { horizon_years: number; immediate_net_worth: number };
    simulated: {
      immediate_net_worth: number;
      monthly_income?: number;
      monthly_expense: number;
      monthly_investment?: number;
      liquid_cash_after_shock: number;
      monthly_surplus: number;
      emergency_runway_months: number | null;
      cash_shortfall_requiring_liquidation: number;
    };
    delta: { immediate_net_worth_delta: number; horizon_net_worth_delta: number };
    scenario_bands?: unknown;
    sensitivity_matrix?: unknown;
    loan_prepayment_impact?: unknown;
  }>(simCall.data);

  const purchasedAssetInitial = parsed.params.purchased_asset_initial_value || 0;
  const transactionCosts = parsed.params.purchase_transaction_costs || 0;
  const addedLoan = parsed.params.added_loan_principal || 0;
  const horizonYears = sim.baseline.horizon_years;
  const annualChangePct = parsed.params.purchased_asset_annual_change_pct || 0;
  const purchasedAssetHorizonValue = roundMoney(
    purchasedAssetInitial * (1 + annualChangePct / 100) ** horizonYears
  );

  return {
    isValid: true,
    scenarioLabel: parsed.scenarioLabel,
    classification: sim.scenario_classification,
    mutatedRecords: false,
    personalizedBaselineAvailable: true,
    missingInformation: missingInfo,
    unparsedClauses: parsed.unparsedClauses || [],
    assumptions: parsed.assumptions,
    accountingBreakdown: {
      purchasedAssetInitialValue: purchasedAssetInitial,
      purchasedAssetHorizonValue,
      transactionCosts,
      upfrontCashOutflow: roundMoney((parsed.params.major_expense || 0) + transactionCosts),
      addedLoanPrincipal: addedLoan,
      addedLoanMonthlyEmi: roundMoney(sim.simulated.monthly_expense - baselineFinancials.monthlyExpense),
      cashLiquidatedFromInvestments: sim.simulated.cash_shortfall_requiring_liquidation,
    },
    baseline: sim.baseline,
    simulated: {
      ...sim.simulated,
      added_loan_liability: addedLoan,
      purchased_asset_value: purchasedAssetInitial,
    },
    delta: sim.delta,
    scenario_bands: sim.scenario_bands,
    sensitivity_matrix: sim.sensitivity_matrix,
    loan_prepayment_impact: sim.loan_prepayment_impact,
    summaryText:
      `[HYPOTHETICAL SIMULATION · ${parsed.scenarioLabel}] ` +
      `Baseline Net Worth: ₹${sim.baseline.immediate_net_worth.toLocaleString("en-IN")} -> ` +
      `Immediate Net Worth: ₹${sim.simulated.immediate_net_worth.toLocaleString("en-IN")} ` +
      `(Immediate Delta: ${sim.delta.immediate_net_worth_delta >= 0 ? "+" : ""}₹${sim.delta.immediate_net_worth_delta.toLocaleString("en-IN")}` +
      `${purchasedAssetInitial > 0 ? `, including +₹${purchasedAssetInitial.toLocaleString("en-IN")} owned asset & -₹${transactionCosts.toLocaleString("en-IN")} transaction costs` : ""}). ` +
      `${horizonYears}-Yr Projected Net Worth Delta: ${sim.delta.horizon_net_worth_delta >= 0 ? "+" : ""}₹${sim.delta.horizon_net_worth_delta.toLocaleString("en-IN")} | ` +
      `Liquid Cash After Outflow: ₹${sim.simulated.liquid_cash_after_shock.toLocaleString("en-IN")} | ` +
      `Monthly Surplus: ₹${sim.simulated.monthly_surplus.toLocaleString("en-IN")} | ` +
      `Emergency Runway: ${sim.simulated.emergency_runway_months !== null ? `${sim.simulated.emergency_runway_months} months` : "N/A"}.` +
      `${missingInfo.length > 0 ? ` Caveats (Missing Data): ${missingInfo.join(" ")}` : ""} ` +
      `${parsed.unparsedClauses?.length ? ` Unmodeled Clauses: ${parsed.unparsedClauses.join(" ")} ` : ""}` +
      `Assumptions: ${parsed.assumptions.join(" ")}`,
  };
}
