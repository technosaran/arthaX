import { describe, it, expect } from "vitest";
import * as webMoney from "@/utils/money";
import * as mobileMoney from "../mobile/src/engine/money";
import {
  calculateBudgetPacing,
  calculateGenuineCashFlow,
  calculateNetWorth,
  calculateTaxHarvesting,
} from "../mobile/src/engine/afceCore";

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

  it("matches golden net worth and cashflow accounting formulas deterministically", () => {
    const nw = calculateNetWorth(
      [
        {
          id: "a1",
          user_id: "u1",
          name: "HDFC Savings",
          type: "SAVINGS",
          institution: "HDFC",
          current_balance: 250000,
          currency: "INR",
          is_active: true,
          updated_at: "2026-11-29T00:00:00Z",
        },
        {
          id: "a2",
          user_id: "u1",
          name: "ICICI Credit Card",
          type: "CREDIT_CARD",
          institution: "ICICI",
          current_balance: 45000,
          currency: "INR",
          is_active: true,
          updated_at: "2026-11-29T00:00:00Z",
        },
        {
          id: "a3",
          user_id: "u1",
          name: "Zerodha Wallet",
          type: "INVESTMENT",
          institution: "Zerodha",
          current_balance: 50000,
          currency: "INR",
          is_active: true,
          updated_at: "2026-11-29T00:00:00Z",
        },
      ],
      [{ id: "s1", symbol: "TCS", name: "TCS", quantity: 10, avgPrice: 3500, ltp: 4000, currentValue: 40000, totalPnl: 5000, pnlPercentage: 14.29, dayChangePercentage: 0.5 }],
      [{ id: "m1", fundName: "PPFAS", amfiCode: "122639", investedValue: 100000, currentValue: 120000, pnl: 20000, xirr: 18, nav: 75, folioNumber: "F1" }],
      [{ id: "c1", symbol: "BTC", name: "Bitcoin", holdings: 0.1, currentPrice: 5000000, currentValue: 500000, avgBuyPrice: 4000000, totalPnl: 100000, pnlPercentage: 25, dayChangePercentage: 1 }],
      [{ id: "b1", name: "SGB", issuer: "RBI", bondType: "SGB", couponRate: 2.5, investedAmount: 50000, currentValue: 60000, maturityDate: "2030-01-01", creditRating: "SOV" }],
      30000,
      { genuineExpense: 60000, savingsRate: 40 }
    );

    // Liquid = 250,000 (INVESTMENT excluded so no double count); Invested = 40k+120k+500k+60k+30k = 750,000
    // Assets = 1,000,000; Liabilities = 45,000; NetWorth = 955,000
    expect(nw.liquidCash).toBe(250000);
    expect(nw.investmentsTotal).toBe(750000);
    expect(nw.totalAssets).toBe(1000000);
    expect(nw.totalLiabilities).toBe(45000);
    expect(nw.netWorth).toBe(955000);

    const cf = calculateGenuineCashFlow([
      {
        id: "1",
        user_id: "u1",
        account_id: "a1",
        direction: "CREDIT",
        category: "Salary",
        amount: 150000,
        currency: "INR",
        transaction_date: "2026-11-01",
        original_narration: "Nov salary",
        normalized_narration: "nov salary",
        is_transfer: false,
        tags: [],
      },
      {
        id: "2",
        user_id: "u1",
        account_id: "a1",
        direction: "DEBIT",
        category: "Rent",
        amount: 30000,
        currency: "INR",
        transaction_date: "2026-11-02",
        original_narration: "Rent",
        normalized_narration: "rent",
        is_transfer: false,
        tags: [],
      },
      {
        id: "3",
        user_id: "u1",
        account_id: "a1",
        direction: "DEBIT",
        category: "Transfer",
        amount: 25000,
        currency: "INR",
        transaction_date: "2026-11-03",
        original_narration: "Self transfer",
        normalized_narration: "self transfer",
        is_transfer: true,
        tags: ["transfer"],
      },
    ]);
    expect(cf.genuineIncome).toBe(150000);
    expect(cf.genuineExpense).toBe(30000);
    expect(cf.netSurplus).toBe(120000);
    expect(cf.savingsRate).toBe(80);
    expect(cf.internalTransfersTotal).toBe(25000);

    const pacing = calculateBudgetPacing(12000, 10000);
    expect(pacing.utilizationPercentage).toBe(120);
    expect(pacing.status).toBe("EXCEEDED");
  });

  it("matches golden Indian tax calculation vector (Sec 112A 1.25L exemption, Sec 111A 20%, Sec 115BBH 30% + 4% cess)", () => {
    const tax = calculateTaxHarvesting(
      [],
      [],
      {
        realizedTrades: [
          { assetClass: "EQUITY", gain: 225000, acquisitionDate: "2024-01-01", saleDate: "2026-06-01" }, // Taxable = 1,00,000 * 12.5% = 12,500
          { assetClass: "EQUITY", gain: 50000, acquisitionDate: "2026-01-01", saleDate: "2026-06-01" },  // STCG = 50,000 * 20% = 10,000
          { assetClass: "CRYPTO_VDA", gain: 100000 }, // 30% flat = 30,000
          { assetClass: "CRYPTO_VDA", gain: -50000 }, // Sec 115BBH: loss NOT offset
        ],
      },
      { referenceDate: "2026-11-29", includeCess: true }
    );

    expect(tax.ltcgTaxable).toBe(100000);
    expect(tax.taxBreakdown?.equityLtcgTax).toBe(12500);
    expect(tax.taxBreakdown?.equityStcgTax).toBe(10000);
    expect(tax.taxBreakdown?.cryptoVdaTax).toBe(30000);
    expect(tax.taxBreakdown?.baseTaxPayable).toBe(52500);
    expect(tax.taxBreakdown?.healthAndEducationCess).toBe(2100);
    expect(tax.estimatedTaxPayable).toBe(54600);
  });

  it("enforces strict Web & Mobile monetary rejection for malformed, empty, non-finite, and unsupported values while preserving explicit optional-zero", () => {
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

    // AFCE NetWorth rejects malformed mandatory balance rather than coercing to zero
    expect(() =>
      calculateNetWorth(
        [
          {
            id: "a-bad",
            user_id: "u1",
            name: "Corrupt",
            type: "SAVINGS",
            institution: "HDFC",
            current_balance: Number.NaN,
            currency: "INR",
            is_active: true,
            updated_at: "2026-12-17T00:00:00Z",
          },
        ],
        [],
        [],
        [],
        []
      )
    ).toThrow(mobileMoney.InvalidMoneyError);
  });
});
