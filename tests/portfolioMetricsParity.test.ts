import { describe, it, expect } from "vitest";
import { executePortfolioMetricsTS } from "@/lib/engine/embeddedEngine";
import { validateIndianIsin } from "@/utils/investmentIngestor";

describe("Financial Engine & ISIN Verification Parity", () => {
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
