import { describe, it, expect } from "vitest";
import {
  analyzeCreditCardsTS,
  analyzePrepayVsInvestTS,
  calculateAmortizationTS,
  calculateFoirMetricsTS,
  executeDebtOptimizationTS,
  simulateMultiDebtPayoffTS,
} from "@/lib/engine/debtEngine";

describe("TypeScript Debt Optimization Engine (Parity with Python DebtOptimizationEngine)", () => {
  it("computes reducing-balance EMI and exact amortization schedule invariants", () => {
    const res = calculateAmortizationTS({
      principal: "1000000.00",
      apr_pct: "9.0",
      tenure_months: 24,
    });

    expect(res.monthly_emi).toBe("45684.74");
    expect(res.tenure_months_actual).toBe(24);
    expect(res.capped_at_max_months).toBe(false);
    expect(res.schedule).toHaveLength(24);
    expect(res.schedule[0].opening_balance).toBe("1000000.00");
    expect(res.schedule[0].interest_paid).toBe("7500.00");
    expect(res.schedule[res.schedule.length - 1].closing_balance).toBe("0.00");

    for (const row of res.schedule) {
      const opening = Math.round(Number(row.opening_balance) * 100);
      const principalPaid = Math.round(Number(row.principal_paid) * 100);
      const interestPaid = Math.round(Number(row.interest_paid) * 100);
      const closing = Math.round(Number(row.closing_balance) * 100);
      const totalPayment = Math.round(Number(row.total_payment) * 100);
      expect(opening - principalPaid).toBe(closing);
      expect(totalPayment).toBe(principalPaid + interestPaid);
    }
  });

  it("handles prepayments, explicit EMI, zero APR, zero principal, and rejects non-amortizing EMI", () => {
    const zeroApr = calculateAmortizationTS({
      principal: 120000,
      apr_pct: 0,
      tenure_months: 12,
    });
    expect(zeroApr.monthly_emi).toBe("10000.00");
    expect(zeroApr.total_interest).toBe("0.00");

    const prepay = calculateAmortizationTS({
      principal: 1000000,
      apr_pct: 9.0,
      tenure_months: 24,
      extra_monthly_prepayment: 5000,
      lump_sum_prepayments: [{ month: 6, amount: 100000 }],
    });
    expect(prepay.tenure_months_actual).toBeLessThan(24);
    expect(prepay.months_saved).toBe(24 - prepay.tenure_months_actual);
    expect(Number(prepay.interest_saved)).toBeGreaterThan(0);
    expect(prepay.schedule[prepay.schedule.length - 1].closing_balance).toBe("0.00");

    const byEmi = calculateAmortizationTS({
      principal: 100000,
      apr_pct: 12.0,
      emi: 5000,
    });
    expect(byEmi.tenure_months_actual).toBe(23);

    const zeroP = calculateAmortizationTS({ principal: 0, apr_pct: 10, tenure_months: 12 });
    expect(zeroP.tenure_months_actual).toBe(0);

    expect(() =>
      calculateAmortizationTS({ principal: 100000, apr_pct: 12.0, emi: 1000 })
    ).toThrow();
  });

  it("simulates baseline, avalanche, snowball, and cashflow_index strategies with 600-month cap", () => {
    const debts = [
      { id: "d_high_apr", name: "High APR", balance: 60000, apr_pct: 24.0, min_payment: 2500 },
      { id: "d_low_bal", name: "Low Bal", balance: 35000, apr_pct: 10.0, min_payment: 1000 },
      { id: "d_high_cf", name: "High CF", balance: 80000, apr_pct: 12.0, min_payment: 10000 },
    ];
    const sim = simulateMultiDebtPayoffTS(debts, 10000);

    expect(sim.strategies.avalanche.payoff_order[0]).toBe("d_high_apr");
    expect(sim.strategies.snowball.payoff_order[0]).toBe("d_low_bal");
    expect(sim.strategies.cashflow_index.payoff_order[0]).toBe("d_high_cf");
    expect(Number(sim.strategies.avalanche.total_interest_paid)).toBeLessThanOrEqual(
      Number(sim.strategies.snowball.total_interest_paid)
    );
    expect(Number(sim.strategies.avalanche.interest_saved_vs_baseline)).toBeGreaterThan(0);
    expect(sim.recommended_strategy).toBe("avalanche");
    expect(sim.explanation).toContain("₹");

    const capped = simulateMultiDebtPayoffTS(
      [{ id: "trap", name: "Trap", balance: 100000, apr_pct: 36.0, min_payment: 2000 }],
      5000
    );
    expect(capped.strategies.baseline.capped_at_600).toBe(true);
    expect(capped.strategies.baseline.debt_free).toBe(false);
    expect(capped.strategies.avalanche.debt_free).toBe(true);
  });

  it("computes Prepayment vs Invest arbitrage with Indian Sec 24(b) ₹2L cap and LTCG", () => {
    const resInvest = analyzePrepayVsInvestTS({
      surplus_amount: 500000,
      loan_apr_pct: 8.5,
      expected_investment_return_pct: 12.0,
      is_home_loan: true,
      tax_regime: "old",
      marginal_tax_rate_pct: 30.0,
      loan_balance: 2000000,
      horizon_years: 5,
    });
    expect(resInvest.sec24b_shield_applied).toBe(true);
    expect(resInvest.after_tax_loan_cost_pct).toBe(5.95);
    expect(resInvest.recommendation).toBe("INVEST_SURPLUS");

    const resPrepay = analyzePrepayVsInvestTS({
      surplus_amount: 500000,
      loan_apr_pct: 15.0,
      expected_investment_return_pct: 12.0,
      is_home_loan: false,
      tax_regime: "old",
      horizon_years: 5,
    });
    expect(resPrepay.recommendation).toBe("PREPAY_DEBT");

    const resSaturated = analyzePrepayVsInvestTS({
      surplus_amount: 500000,
      loan_apr_pct: 8.5,
      expected_investment_return_pct: 10.5,
      is_home_loan: true,
      tax_regime: "old",
      marginal_tax_rate_pct: 30.0,
      loan_balance: 6000000,
      horizon_years: 5,
    });
    expect(resSaturated.sec24b_annual_tax_shield_lost).toBe("0.00");
    expect(resSaturated.after_tax_loan_cost_pct).toBe(8.5);
    expect(resSaturated.recommendation).toBe("SPLIT");
  });

  it("analyzes credit card 18% GST revolving trap and 30%/10% utilization paydowns", () => {
    const res = analyzeCreditCardsTS([
      { id: "hdfc", name: "HDFC Regalia", credit_limit: 200000, outstanding: 120000 },
      { id: "icici", name: "ICICI Amazon", credit_limit: 100000, outstanding: 25000, apr_pct: 36.0 },
    ]);

    const hdfc = res.cards[0];
    expect(hdfc.effective_apr_with_gst_pct).toBe(49.56);
    expect(hdfc.effective_monthly_rate_pct).toBe(4.13);
    expect(hdfc.utilization_pct).toBe(60);
    expect(hdfc.utilization_level).toBe("moderate");
    expect(hdfc.paydown_for_30_pct).toBe("60000.00");
    expect(hdfc.paydown_for_10_pct).toBe("100000.00");
    expect(hdfc.min_due_payoff_months).toBeGreaterThan(60);
    expect(Number(hdfc.min_due_total_finance_cost)).toBeGreaterThan(120000);

    const icici = res.cards[1];
    expect(icici.paydown_for_30_pct).toBe("0.00");
    expect(icici.paydown_for_10_pct).toBe("15000.00");
  });

  it("computes FOIR health bands and unified executeDebtOptimizationTS parity", () => {
    expect(calculateFoirMetricsTS(35000, 100000).risk_band).toBe("HEALTHY");
    expect(calculateFoirMetricsTS(35001, 100000).risk_band).toBe("MODERATE");
    expect(calculateFoirMetricsTS(50000, 100000).risk_band).toBe("MODERATE");
    expect(calculateFoirMetricsTS(50001, 100000).risk_band).toBe("STRESSED");
    expect(calculateFoirMetricsTS(10000, 0).foir_pct).toBeNull();

    const out = executeDebtOptimizationTS({
      loan: { principal: 500000, apr_pct: 10.5, tenure_months: 36 },
      debts: [
        { id: "d1", name: "Card", balance: 50000, apr_pct: 42.0, min_payment: 2500 },
        { id: "d2", name: "Auto", balance: 200000, apr_pct: 9.5, min_payment: 6500 },
      ],
      extra_monthly_budget: 5000,
      arbitrage: {
        surplus_amount: 100000,
        loan_apr_pct: 9.5,
        expected_investment_return_pct: 12.0,
      },
      credit_cards: [{ id: "c1", credit_limit: 100000, outstanding: 50000 }],
      monthly_net_income: 80000,
    });

    expect(out.amortization?.monthly_emi).toBe("16251.22");
    expect(out.payoff_simulation?.recommended_strategy).toBe("avalanche");
    expect(out.prepay_vs_invest?.recommendation).toBe("SPLIT");
    expect(out.credit_card_analysis?.cards[0].paydown_for_30_pct).toBe("20000.00");
    expect(out.foir_metrics?.risk_band).toBe("HEALTHY");
    expect(out.summary.total_debt_outstanding).toBe("250000.00");
  });

  it("rejects invalid/negative inputs strictly", () => {
    expect(() =>
      calculateAmortizationTS({ principal: -1000, apr_pct: 10, tenure_months: 12 })
    ).toThrow();
    expect(() =>
      calculateAmortizationTS({ principal: "NaN", apr_pct: 10, tenure_months: 12 })
    ).toThrow();
    expect(() => calculateFoirMetricsTS(1000, -50000)).toThrow();
  });
});
