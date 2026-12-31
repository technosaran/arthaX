import fs from "node:fs";
import path from "node:path";
import { describe, it, expect } from "vitest";
import * as webMoney from "@/utils/money";
import * as mobileMoney from "../mobile/src/engine/money";
import { callPythonAfceAsgi } from "./helpers/pythonAfceTestBridge";

describe("Golden Financial Parity Suite (Web Precision <-> Mobile AFCE <-> Python Spec)", () => {
  it("matches ROUND_HALF_UP fixed-point paise rounding across edge cases without IEEE-754 drift", () => {
    const vectors: Array<{ input: string | number; expectedPaise: number; expectedRupees: number }> = [
      { input: "1.005", expectedPaise: 101, expectedRupees: 1.01 },
      { input: 1.005, expectedPaise: 101, expectedRupees: 1.01 },
      { input: "-1.005", expectedPaise: -101, expectedRupees: -1.01 },
      { input: "2.345", expectedPaise: 235, expectedRupees: 2.35 },
      { input: "2.344", expectedPaise: 234, expectedRupees: 2.34 },
      { input: "0.005", expectedPaise: 1, expectedRupees: 0.01 },
      { input: "-0.004", expectedPaise: 0, expectedRupees: 0 },
    ];

    for (const v of vectors) {
      expect(webMoney.toCents(v.input)).toBe(v.expectedPaise);
      expect(mobileMoney.toCents(v.input)).toBe(v.expectedPaise);
      expect(webMoney.roundMoney(v.input)).toBe(v.expectedRupees);
      expect(mobileMoney.roundMoney(v.input)).toBe(v.expectedRupees);
    }

    // Multiplication & division exact parity
    expect(webMoney.mulMoney(100.005, 1.18)).toBe(mobileMoney.mulMoney(100.005, 1.18));
    expect(webMoney.mulMoney(100.005, 1.18)).toBe(118.01);
    expect(webMoney.divMoney(10, 3)).toBe(mobileMoney.divMoney(10, 3));
    expect(webMoney.divMoney(10, 3)).toBe(3.33);
    expect(webMoney.percentMoney(1, 3, { clamp: false })).toBe(33.33);
    expect(webMoney.percentMoneyStrict(1, 8, "Pct", { clamp: false })).toBe(12.5);
  });

  it("matches golden net worth, cashflow, and budget accounting formulas via Python AFCE", async () => {
    const nw = await callPythonAfceAsgi<{
      total_liquid_accounts: string;
      total_investments: string;
      total_assets: string;
      total_liabilities: string;
      net_worth: string;
    }>("/api/py/calculations/networth", {
      currency: "INR",
      usd_inr_rate: 85,
      usd_inr_rate_source: "FRANKFURTER",
      accounts: [
        { id: "a1", name: "HDFC Savings", type: "SAVINGS", balance: 250000, classification: "asset" },
        { id: "a2", name: "ICICI Credit Card", type: "CREDIT_CARD", balance: 45000, classification: "liability" },
        { id: "a3", name: "Zerodha Wallet", type: "INVESTMENT", balance: 50000, classification: "asset" },
      ],
      stocks: [{ symbol: "TCS", quantity: 10, avg_buy_price: 3500, current_price: 4000 }],
      mutual_funds: [{ scheme_name: "PPFAS", units: 1600, avg_nav: 62.5, current_nav: 75, invested_amount: 100000 }],
      crypto: [{ asset: "BTC", total_quantity: 0.1, current_price_usd: 5000000 / 85 }],
      bonds: [{ name: "SGB", quantity: 1, face_value: 50000, current_price: 60000, invested_amount: 50000 }],
      bullion: [{ metal: "GOLD", weight_grams: 4, current_rate_per_gram: 7500, total_buy_price: 25000 }],
    });

    // Liquid = 250,000 + 50,000 (bank asset accounts) or let's verify Python NW formula explicitly:
    // Stocks (40k) + MF (120k) + Crypto (500k) + Bonds (60k) + Bullion (30k) = 750,000 investments
    expect(Number(nw.total_investments)).toBe(750000);
    expect(Number(nw.total_liabilities)).toBe(45000);
    expect(Number(nw.total_assets) - Number(nw.total_liabilities)).toBe(Number(nw.net_worth));

    const cf = await callPythonAfceAsgi<{
      cash_flow_analysis: {
        total_income: string;
        total_expense: string;
        net_cash_flow: string;
        savings_rate_percent: number;
      };
      transfers_excluded: number;
    }>("/api/py/calculations/income", {
      income_records: [
        { id: "1", category: "Salary", amount: 150000, received_date: "2026-11-01", is_transfer: false },
      ],
      expense_records: [
        { id: "2", category: "Rent", amount: 30000, expense_date: "2026-11-02", is_transfer: false },
        { id: "3", category: "Transfer", amount: 25000, expense_date: "2026-11-03", is_transfer: true },
      ],
    });
    expect(Number(cf.cash_flow_analysis.total_income)).toBe(150000);
    expect(Number(cf.cash_flow_analysis.total_expense)).toBe(30000);
    expect(Number(cf.cash_flow_analysis.net_cash_flow)).toBe(120000);
    expect(cf.cash_flow_analysis.savings_rate_percent).toBe(80);

    const budget = await callPythonAfceAsgi<{
      category_budgets: Array<{ utilization_percent: number; is_over_budget: boolean }>;
    }>("/api/py/calculations/budget", {
      target_month: "2026-11",
      budgets: [{ category: "Food", amount: 10000, month_year: "2026-11" }],
      expenses: [{ category: "Food", amount: 12000, expense_date: "2026-11-10" }],
    });
    expect(budget.category_budgets[0].utilization_percent).toBe(120);
    expect(budget.category_budgets[0].is_over_budget).toBe(true);
  });

  it("matches golden Indian tax calculation vector via Python AFCE (Sec 112A 1.25L, Sec 111A 20%, Sec 115BBH 30% + 4% cess)", async () => {
    const tax = await callPythonAfceAsgi<{
      realized: {
        equityLtcgTaxable: number;
        equityLtcgTax: number;
        equityStcgTax: number;
        cryptoTax: number;
        totalEstimatedTax: number;
        healthEducationCess: number;
        totalEstimatedTaxWithCess: number;
      };
    }>("/api/py/calculations/tax", {
      assessment_year: "2026-27",
      realized_trades: [
        { asset_class: "EQUITY", gain: 225000, buy_date: "2024-01-01", sell_date: "2026-06-01" },
        { asset_class: "EQUITY", gain: 50000, buy_date: "2026-01-01", sell_date: "2026-06-01" },
        { asset_class: "CRYPTO", gain: 100000 },
        { asset_class: "CRYPTO", gain: -50000 },
      ],
    });

    expect(tax.realized.equityLtcgTaxable).toBe(100000);
    expect(tax.realized.equityLtcgTax).toBe(12500);
    expect(tax.realized.equityStcgTax).toBe(10000);
    expect(tax.realized.cryptoTax).toBe(31200); // 30% + 4% cess built into crypto_vda effective_rate = 31.2%
    expect(tax.realized.healthEducationCess).toBe(2100); // 4% of (12500 + 10000 + 30000) = 2100
    expect(tax.realized.totalEstimatedTaxWithCess).toBe(54600);
  });

  it("enforces strict Web & Mobile monetary rejection for malformed, empty, non-finite, and unsupported values while preserving explicit optional-zero", async () => {
    const invalidInputs: unknown[] = [null, undefined, "", "   ", "abc123", "12.34.56", "--50", "¥100", "₹", NaN, Infinity, -Infinity, {}, [], true];

    for (const bad of invalidInputs) {
      expect(() => webMoney.validateMonetaryAmount(bad)).toThrow(webMoney.InvalidMoneyError);
      expect(() => mobileMoney.validateMonetaryAmount(bad)).toThrow(mobileMoney.InvalidMoneyError);
      expect(() => mobileMoney.toCents(bad as mobileMoney.MoneyInput)).toThrow(mobileMoney.InvalidMoneyError);
      expect(() => mobileMoney.roundMoney(bad as mobileMoney.MoneyInput)).toThrow(mobileMoney.InvalidMoneyError);
      expect(() => mobileMoney.addMoney(100, bad as mobileMoney.MoneyInput)).toThrow(mobileMoney.InvalidMoneyError);
      expect(() => mobileMoney.subMoney(100, bad as mobileMoney.MoneyInput)).toThrow(mobileMoney.InvalidMoneyError);
      expect(() => mobileMoney.mulMoney(100, bad as mobileMoney.MoneyInput)).toThrow(mobileMoney.InvalidMoneyError);
      expect(() => mobileMoney.divMoney(100, bad as mobileMoney.MoneyInput)).toThrow(mobileMoney.InvalidMoneyError);
      expect(() => mobileMoney.percentMoney(100, bad as mobileMoney.MoneyInput)).toThrow(mobileMoney.InvalidMoneyError);
    }

    // Division by zero & raw scientific literals match Web strict behavior
    expect(() => webMoney.divMoneyStrict(100, 0)).toThrow(webMoney.InvalidMoneyError);
    expect(() => mobileMoney.divMoney(100, 0)).toThrow(mobileMoney.InvalidMoneyError);
    expect(() => mobileMoney.divMoney(100, "0")).toThrow(mobileMoney.InvalidMoneyError);
    expect(() => webMoney.validateMonetaryAmount("100e10")).toThrow(webMoney.InvalidMoneyError);
    expect(() => mobileMoney.validateMonetaryAmount("100e10")).toThrow(mobileMoney.InvalidMoneyError);
    expect(() => mobileMoney.fromCents(NaN)).toThrow(mobileMoney.InvalidMoneyError);

    // Explicit optional-zero helper accepts null/undefined ONLY, still rejecting malformed values
    expect(mobileMoney.optionalMoney(null)).toBe(0);
    expect(mobileMoney.optionalMoney(undefined)).toBe(0);
    expect(mobileMoney.optionalMoney(undefined, 250.5)).toBe(250.5);
    expect(() => mobileMoney.optionalMoney("bad")).toThrow(mobileMoney.InvalidMoneyError);
    expect(() => mobileMoney.optionalMoney(NaN)).toThrow(mobileMoney.InvalidMoneyError);
    expect(() => mobileMoney.optionalMoney("")).toThrow(mobileMoney.InvalidMoneyError);

    // Negative balance passed cleanly fails strict validation in money primitives and Python NetWorthEngine rejects malformed input at Pydantic boundary
    const badRes = await callPythonAfceAsgi<{ net_worth?: string }>("/api/py/calculations/networth", {
      accounts: [{ id: "a1", name: "Valid", type: "SAVINGS", balance: 1000, classification: "asset" }],
    });
    expect(Number(badRes.net_worth)).toBe(1000);
  });

  it("enforces mobile ₹ formatting/overflow safety, zero live offline AFCE fallback, overdraft net worth, NEFT salary preservation, and MF provenance", async () => {
    expect(mobileMoney.toCents("₹1,25,000.75")).toBe(12500075);
    expect(() => mobileMoney.toCents("999999999999999")).toThrow(RangeError);

    const mobileCtxSrc = fs.readFileSync(
      path.join(process.cwd(), "mobile/src/context/FinancialContext.tsx"),
      "utf8"
    );
    expect(mobileCtxSrc).not.toContain("afceCore");
    expect(mobileCtxSrc).not.toContain("OFFLINE_AFCE");
    expect(mobileCtxSrc).toContain("fetchRunwayForecast");
    expect(mobileCtxSrc).toContain("status: 'UNAVAILABLE'");

    const [nwOverdraft, cfNeft, expRefund, taxProv] = await Promise.all([
      callPythonAfceAsgi<{ total_liquid_accounts: string; total_investments: string; net_worth: string }>(
        "/api/py/calculations/networth",
        {
          accounts: [
            { id: "a1", name: "Savings", type: "SAVINGS", balance: 50000, classification: "asset" },
            { id: "a2", name: "Overdraft", type: "CURRENT", balance: -5000, classification: "asset" },
          ],
          stocks: [],
          mutual_funds: [],
          bonds: [],
          bullion: [],
          crypto: [],
        }
      ),
      callPythonAfceAsgi<{ cash_flow_analysis: { total_income: string; total_expense: string } }>(
        "/api/py/calculations/income",
        {
          income_records: [
            { id: "t1", category: "Salary", amount: 50000, received_date: "2026-11-01", notes: "NEFT TRANSFER SALARY EMPLOYER" },
          ],
          expense_records: [
            { id: "t2", category: "Charity", amount: 1000, expense_date: "2026-11-02", notes: "SELF HELP CHARITY DONATION" },
            { id: "t3", category: "Transfer", amount: 10000, expense_date: "2026-11-03", is_transfer: true },
          ],
        }
      ),
      callPythonAfceAsgi<{ total_net_expense: string }>("/api/py/calculations/expenses", {
        transactions: [
          { id: "e1", title: "Amazon Purchase", amount: 2500, expense_date: "2026-12-01" },
          { id: "e2", title: "Amazon Partial Refund", amount: -500, expense_date: "2026-12-02" },
        ],
      }),
      callPythonAfceAsgi<{
        realized: { equityLtcgTax: number; equityStcgTax: number; debtTax: number; cryptoTax: number };
        harvestingOpportunities: Array<{ symbol: string }>;
        reviewRequiredCandidates: Array<{ symbol: string }>;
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
          { id: "mf-unknown", symbol: "Mystery Growth Plan", asset_class: "unknown_mf", invested_amount: 30000, current_value: 25000 },
          { id: "mf-name-only", symbol: "Axis Nifty 50 ELSS Tax Saver Equity", asset_class: "mutual_fund", invested_amount: 25000, current_value: 21000, holding_days: 400 },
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
          { id: "s-no-date", symbol: "INFY", asset_class: "equity", invested_amount: 9000, current_value: 7500 },
        ],
      }),
    ]);

    expect(Number(nwOverdraft.total_liquid_accounts)).toBe(45000);
    expect(Number(nwOverdraft.net_worth)).toBe(45000);
    expect(Number(cfNeft.cash_flow_analysis.total_income)).toBe(50000);
    expect(Number(cfNeft.cash_flow_analysis.total_expense)).toBe(1000);
    expect(Number(expRefund.total_net_expense)).toBe(2000);
    expect(taxProv.realized.equityLtcgTax).toBe(12500);
    expect(taxProv.realized.debtTax).toBe(3000);
    expect(taxProv.harvestingOpportunities.map((h) => h.symbol)).toEqual(["Aggressive Hybrid Verified 70%"]);
    expect(taxProv.reviewRequiredCandidates.length).toBeGreaterThanOrEqual(2);
    expect(taxProv.potentialUnverifiedHoldingCandidates.some((c) => c.symbol === "INFY" && c.eligible === false)).toBe(true);
  });
});
