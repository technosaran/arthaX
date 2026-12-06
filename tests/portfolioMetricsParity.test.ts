import fs from "node:fs";
import path from "node:path";
import { describe, it, expect } from "vitest";
import { executePortfolioMetricsTS } from "@/lib/engine/embeddedEngine";
import { validateIndianIsin } from "@/utils/investmentIngestor";

interface GoldenCase {
  inputs: {
    currency?: string;
    valuation_date?: string;
    holdings?: Array<Record<string, unknown>>;
    transactions?: Array<Record<string, unknown>>;
  };
  expected: Record<string, unknown>;
}

describe("Financial Engine & ISIN Verification Parity", () => {
  it("matches every shared Python/TS golden financial fixture identically", () => {
    const fixturePath = path.resolve(process.cwd(), "tests/fixtures/golden_financial_fixtures.json");
    const fixtures = JSON.parse(fs.readFileSync(fixturePath, "utf8")) as Record<string, GoldenCase>;

    for (const [name, caseData] of Object.entries(fixtures)) {
      const res = executePortfolioMetricsTS(caseData.inputs) as Record<string, unknown>;
      const exp = caseData.expected;

      for (const key of [
        "total_invested",
        "current_valuation",
        "unrealized_pnl",
        "realized_pnl",
        "dividends_interest",
        "total_charges",
        "total_withdrawals",
        "portfolio_holding_years",
        "cagr_applicable",
        "cagr_percent",
        "cagr_inapplicable_reason",
        "xirr_status",
        "xirr_percent",
      ]) {
        if (key in exp) {
          expect(res[key], `${name}.${key}`).toEqual(exp[key]);
        }
      }

      if (typeof exp.xirr_percent_approx === "number") {
        expect(res.xirr_percent, `${name}.xirr_percent`).not.toBeNull();
        expect(Math.abs(Number(res.xirr_percent) - exp.xirr_percent_approx)).toBeLessThanOrEqual(0.15);
      }
    }
  });

  it("computes high-rate XIRR, aggregates same-day flows, and suppresses CAGR for irregular SIPs", () => {
    const res = executePortfolioMetricsTS({
      holdings: [
        {
          symbol: "RELIANCE",
          quantity: 10,
          avg_buy_price: 2500,
          current_price: 3000,
          purchase_date: "2025-01-01",
        },
        {
          symbol: "EXITED_POS",
          quantity: 0,
          avg_buy_price: 500,
          invested_amount: 5000,
          current_price: 600,
        },
      ],
      transactions: [
        { type: "SIP", amount: 15000, transaction_date: "2025-01-01" },
        { type: "SIP", amount: 10000, transaction_date: "2025-06-01" },
      ],
    });

    expect(res.total_invested).toBe("25000.00"); // EXITED_POS excluded cleanly
    expect(res.cagr_applicable).toBe(false);
    expect(res.cagr_percent).toBeNull();
    expect(res.cagr_inapplicable_reason).toBe("IRREGULAR_CASHFLOWS_USE_XIRR");
    expect(res.xirr_status).toBe("CONVERGED");
    expect(res.xirr_percent).not.toBeNull();
  });

  it("validates ISO 6166 Indian ISIN check digits strictly", () => {
    expect(validateIndianIsin("INF879O01027")).toEqual({
      formatValid: true,
      checkDigitValid: true,
      normalized: "INF879O01027",
    });
    expect(validateIndianIsin("INE002A01018")).toEqual({
      formatValid: true,
      checkDigitValid: true,
      normalized: "INE002A01018",
    });
    expect(validateIndianIsin("INE134E08KJ9").checkDigitValid).toBe(false);
    expect(validateIndianIsin("BADISIN").formatValid).toBe(false);
  });
});
