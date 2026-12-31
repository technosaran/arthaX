import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  toCents,
  addMoney,
  subMoney,
  mulMoney,
  divMoney,
} from "../mobile/src/engine/money";
import { callPythonAfceAsgi } from "./helpers/pythonAfceTestBridge";

describe("Mobile Money Precision & Canonical Python AFCE Parity", () => {
  it("parses decimal strings to integer paise without IEEE-754 drift and preserves rounding/negatives/overflow safety", () => {
    expect(toCents("19.99")).toBe(1999);
    expect(toCents("1.005")).toBe(101);
    expect(toCents("-1.005")).toBe(-101);
    expect(toCents("₹1,25,000.75")).toBe(12500075);
    expect(addMoney(0.1, 0.2)).toBe(0.3);
    expect(subMoney("100.00", "100.005")).toBe(-0.01);
    expect(mulMoney("1000.00", "0.125")).toBe(125);
    expect(divMoney("100.00", 3)).toBe(33.33);
    expect(() => toCents("999999999999999")).toThrow(RangeError);
  });

  it("enforces zero mobile afceCore duplication in mobile runtime context", () => {
    const mobileCtxSrc = fs.readFileSync(
      path.join(process.cwd(), "mobile/src/context/FinancialContext.tsx"),
      "utf8"
    );
    expect(mobileCtxSrc).not.toContain("afceCore");
    expect(mobileCtxSrc).not.toContain("OFFLINE_AFCE");
  });

  it("never injects hardcoded bullion or fake balances in Python NetWorthEngine", async () => {
    const res = await callPythonAfceAsgi<{
      total_liquid_accounts: string;
      total_investments: string;
      net_worth: string;
    }>("/api/py/calculations/networth", {
      accounts: [
        { id: "a1", name: "Savings", type: "SAVINGS", balance: 50000, classification: "asset" },
        { id: "a2", name: "Overdraft", type: "CURRENT", balance: -5000, classification: "asset" },
      ],
      stocks: [],
      mutual_funds: [],
      bonds: [],
      bullion: [],
      crypto: [],
    });

    expect(Number(res.total_liquid_accounts)).toBe(45000);
    expect(Number(res.total_investments)).toBe(0);
    expect(Number(res.net_worth)).toBe(45000);
  });

  it("excludes genuine internal transfers without misclassifying NEFT salary or charity in Python Income/Expense engines", async () => {
    const cf = await callPythonAfceAsgi<{
      cash_flow_analysis: { total_income: string; total_expense: string };
      transfers_excluded: number;
    }>("/api/py/calculations/income", {
      income_records: [
        { id: "t1", category: "Salary", amount: 50000, received_date: "2026-11-01", notes: "NEFT TRANSFER SALARY EMPLOYER" },
      ],
      expense_records: [
        { id: "t2", category: "Charity", amount: 1000, expense_date: "2026-11-02", notes: "SELF HELP CHARITY DONATION" },
        { id: "t3", category: "Transfer", amount: 10000, expense_date: "2026-11-03", is_transfer: true },
      ],
    });
    expect(Number(cf.cash_flow_analysis.total_income)).toBe(50000);
    expect(Number(cf.cash_flow_analysis.total_expense)).toBe(1000);

    const expWithRefund = await callPythonAfceAsgi<{
      total_net_expense: string;
    }>("/api/py/calculations/expenses", {
      transactions: [
        { id: "e1", title: "Amazon Purchase", amount: 2500, expense_date: "2026-12-01" },
        { id: "e2", title: "Amazon Partial Refund", amount: -500, expense_date: "2026-12-02" },
      ],
    });
    expect(Number(expWithRefund.total_net_expense)).toBe(2000);
  });

  it("requires verified MF provenance, separates Sec 50AA Debt/VDA/Silver ETFs, and matches Sec 112A/111A in Python TaxEngine", async () => {
    const tax = await callPythonAfceAsgi<{
      realized: {
        equityLtcgGain: number;
        equityLtcgTaxable: number;
        equityLtcgTax: number;
        equityStcgTax: number;
        debtTax: number;
        cryptoTax: number;
      };
      harvestingOpportunities: Array<{ symbol: string; gainType: string }>;
      reviewRequiredCandidates: Array<{ symbol: string; taxTreatment: string; eligible: boolean }>;
      potentialUnverifiedHoldingCandidates: Array<{ symbol: string; eligible: boolean }>;
    }>("/api/py/calculations/tax", {
      assessment_year: "2025-26",
      realized_trades: [
        { asset_class: "EQUITY", gain: 225000, holding_days: 400 },
        { asset_class: "EQUITY", gain: 50000, holding_days: 120 },
        { asset_class: "DEBT_MF", gain: 10000, buy_date: "2024-06-01", sell_date: "2026-12-01" },
        { asset_class: "CRYPTO", gain: 10000 },
      ],
      unrealized_holdings: [
        {
          id: "mf-unknown",
          symbol: "Mystery Growth Plan",
          asset_class: "unknown_mf",
          invested_amount: 30000,
          current_value: 25000,
        },
        {
          id: "mf-name-only",
          symbol: "Axis Nifty 50 ELSS Tax Saver Equity",
          asset_class: "mutual_fund",
          invested_amount: 25000,
          current_value: 21000,
          holding_days: 400,
        },
        {
          id: "mf-hybrid-eq",
          symbol: "Aggressive Hybrid Verified 70%",
          asset_class: "hybrid_mf",
          classification_source: "AMFI_VERIFIED",
          amfi_code: "100123",
          classification_date: new Date().toISOString().slice(0, 10),
          equity_allocation_pct: 70,
          invested_amount: 50000,
          current_value: 47000,
          holding_days: 400,
        },
        {
          id: "s-no-date",
          symbol: "INFY",
          asset_class: "equity",
          invested_amount: 9000,
          current_value: 7500,
        },
      ],
    });

    expect(tax.realized.equityLtcgGain).toBe(225000);
    expect(tax.realized.equityLtcgTaxable).toBe(100000);
    expect(tax.realized.equityLtcgTax).toBe(12500);
    expect(tax.realized.equityStcgTax).toBe(10000);
    expect(tax.realized.debtTax).toBe(3000); // Sec 50AA Debt MF taxed at slab 30% regardless of 900d holding
    expect(tax.realized.cryptoTax).toBe(3120); // 30% + 4% cess

    expect(tax.harvestingOpportunities.map((h) => h.symbol)).toEqual(["Aggressive Hybrid Verified 70%"]);
    expect(tax.reviewRequiredCandidates.length).toBeGreaterThanOrEqual(2);
    expect(tax.potentialUnverifiedHoldingCandidates.some((c) => c.symbol === "INFY" && c.eligible === false)).toBe(true);
  });
});
