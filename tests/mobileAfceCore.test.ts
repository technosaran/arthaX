import { describe, expect, it } from "vitest";
import {
  calculateNetWorth,
  calculateGenuineCashFlow,
  calculateTaxHarvesting,
  verifyStatementChecksum,
} from "../mobile/src/engine/afceCore";
import {
  toCents,
  addMoney,
  subMoney,
  mulMoney,
  divMoney,
} from "../mobile/src/engine/money";
import { executeNetWorthTS } from "@/lib/engine/embeddedEngine";

describe("Mobile AFCE Core Integrity", () => {
  it("never injects hardcoded bullion or fake savings/burn figures when calculating net worth", () => {
    const res = calculateNetWorth(
      [
        {
          id: "a1",
          user_id: "u1",
          name: "Savings",
          institution: "HDFC",
          type: "SAVINGS",
          current_balance: 50000,
          currency: "INR",
          is_active: true,
          updated_at: "2026-11-29",
        },
        {
          id: "a2",
          user_id: "u1",
          name: "Overdraft",
          institution: "ICICI",
          type: "CURRENT",
          current_balance: -5000,
          currency: "INR",
          is_active: true,
          updated_at: "2026-11-29",
        },
      ],
      [],
      [],
      [],
      []
    );

    expect(res.liquidCash).toBe(45000);
    expect(res.investmentsTotal).toBe(0);
    expect(res.netWorth).toBe(45000);
    expect(res.monthlySavingsRate).toBe(0);
    expect(res.monthlyBurnRate).toBe(0);
    expect(res.projectedRunwayDays).toBe(0);
  });

  it("defaults realized LTCG/STCG to 0 instead of hardcoded figures and requires verified metadata & holding periods", () => {
    const res = calculateTaxHarvesting(
      [
        {
          id: "s1",
          symbol: "TCS",
          name: "TCS Ltd",
          quantity: 10,
          avgPrice: 4000,
          ltp: 3500,
          currentValue: 35000,
          totalPnl: -5000,
          pnlPercentage: -12.5,
          dayChangePercentage: 0,
          holdingDays: 200,
        },
      ],
      [
        {
          id: "m1",
          fundName: "Nifty 50 Index",
          amfiCode: "120716",
          investedValue: 20000,
          currentValue: 18000,
          pnl: -2000,
          xirr: -10,
          nav: 180,
          folioNumber: "12345",
          fundCategory: "EQUITY",
          classificationSource: "AMFI_VERIFIED",
          classificationDate: "2026-11-29",
          holdingDays: 400,
        },
      ]
    );

    expect(res.ltcgRealized).toBe(0);
    expect(res.stcgRealized).toBe(0);
    expect(res.estimatedTaxPayable).toBe(0);
    expect(res.taxLossHarvestingPotential).toBe(7000);
    expect(res.confirmedHarvestingLoss).toBe(7000);
    expect(res.harvestingCandidates).toHaveLength(2);
    expect(res.harvestingCandidates[0].taxTreatment).toBe("EQUITY_111A");
    expect(res.harvestingCandidates[1].taxTreatment).toBe("EQUITY_112A");
    expect(res.harvestingCandidates[1].classificationSource).toBe("AMFI_VERIFIED");
    expect(res.harvestingCandidates[1].classificationDate).toBe("2026-11-29");
  });

  it("validates statement balance equation deterministically", () => {
    const balanced = verifyStatementChecksum(10000, 15000, 8000, 3000);
    expect(balanced.isBalanced).toBe(true);
    expect(balanced.variance).toBe(0);

    const broken = verifyStatementChecksum(10000, 14000, 8000, 3000);
    expect(broken.isBalanced).toBe(false);
    expect(broken.variance).toBe(1000);
  });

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

  it("excludes only genuine internal transfers without misclassifying broad narration words like 'transfer' or 'self'", () => {
    const cashflow = calculateGenuineCashFlow([
      {
        id: "t1",
        user_id: "u1",
        account_id: "a1",
        transaction_date: "2026-11-01",
        amount: 50000,
        currency: "INR",
        direction: "CREDIT",
        original_narration: "NEFT TRANSFER SALARY EMPLOYER",
        normalized_narration: "neft transfer salary employer",
      },
      {
        id: "t2",
        user_id: "u1",
        account_id: "a1",
        transaction_date: "2026-11-02",
        amount: 1000,
        currency: "INR",
        direction: "DEBIT",
        original_narration: "SELF HELP CHARITY DONATION",
        normalized_narration: "self help charity donation",
      },
      {
        id: "t3",
        user_id: "u1",
        account_id: "a1",
        transaction_date: "2026-11-03",
        amount: 10000,
        currency: "INR",
        direction: "DEBIT",
        original_narration: "SELF TRANSFER TO SAVINGS",
        normalized_narration: "self transfer to savings",
      },
    ]);

    expect(cashflow.genuineIncome).toBe(50000);
    expect(cashflow.genuineExpense).toBe(1000);
    expect(cashflow.internalTransfersTotal).toBe(10000);
  });

  it("excludes Debt MFs (slab rate) and Crypto VDA (115BBH) from equity loss harvesting potential", () => {
    const res = calculateTaxHarvesting(
      [],
      [
        {
          id: "m1",
          fundName: "Nifty 50 Equity Direct",
          amfiCode: "120716",
          investedValue: 20000,
          currentValue: 18000,
          pnl: -2000,
          xirr: -10,
          nav: 180,
          folioNumber: "F1",
          fundCategory: "EQUITY",
          classificationSource: "AMFI_VERIFIED",
          classificationDate: "2026-11-29",
          holdingDays: 180,
        },
        {
          id: "m2",
          fundName: "HDFC Liquid Debt Fund",
          amfiCode: "119091",
          investedValue: 50000,
          currentValue: 48500,
          pnl: -1500,
          xirr: -3,
          nav: 97,
          folioNumber: "F2",
          fundCategory: "DEBT",
          classificationSource: "AMFI_VERIFIED",
          classificationDate: "2026-11-29",
        },
      ],
      { ltcgRealized: 130000, stcgRealized: 10000 },
      {
        crypto: [
          {
            id: "c1",
            symbol: "BTC",
            name: "Bitcoin",
            holdings: 0.1,
            currentPrice: 5000000,
            currentValue: 500000,
            avgBuyPrice: 6000000,
            totalPnl: -100000,
            pnlPercentage: -16.6,
            dayChangePercentage: 0,
          },
        ],
      }
    );

    expect(res.taxLossHarvestingPotential).toBe(2000);
    expect(res.harvestingCandidates).toHaveLength(1);
    expect(res.ineligibleCandidates).toHaveLength(2);
    expect(res.estimatedTaxPayable).toBe(2625); // 12.5% of 5000 (625) + 20% of 10000 (2000)
  });

  it("matches web executeNetWorthTS output for identical accounts and holdings", () => {
    const mobileNw = calculateNetWorth(
      [
        { id: "a1", user_id: "u1", name: "HDFC", type: "SAVINGS", institution: "HDFC", current_balance: 100000, currency: "INR", is_active: true, updated_at: "2026-11-29" },
        { id: "a2", user_id: "u1", name: "CC", type: "CREDIT_CARD", institution: "ICICI", current_balance: 12500.5, currency: "INR", is_active: true, updated_at: "2026-11-29" },
      ],
      [{ id: "s1", symbol: "TCS", name: "TCS", quantity: 10, avgPrice: 3000, ltp: 3500, currentValue: 35000, totalPnl: 5000, pnlPercentage: 16.67, dayChangePercentage: 0 }],
      [],
      [],
      []
    );
    const webNw = executeNetWorthTS({
      accounts: [
        { id: "a1", name: "HDFC", type: "Savings Account", classification: "asset", balance: 100000 },
        { id: "a2", name: "CC", type: "Credit Card", classification: "liability", balance: 12500.5 },
      ],
      stocks: [{ quantity: 10, current_price: 3500, avg_buy_price: 3000 }],
    });

    expect(mobileNw.liquidCash).toBe(Number(webNw.total_liquid_accounts));
    expect(mobileNw.totalLiabilities).toBe(Number(webNw.total_liabilities));
    expect(mobileNw.totalAssets).toBe(Number(webNw.total_assets));
    expect(mobileNw.netWorth).toBe(Number(webNw.net_worth));
  });

  it("marks unknown and unverified hybrid Mutual Funds as REVIEW_REQUIRED instead of assuming Equity, and separates realized tax buckets + cess", () => {
    const res = calculateTaxHarvesting(
      [],
      [
        {
          id: "mf-unknown",
          fundName: "Mystery Growth Regular Direct",
          amfiCode: "999001",
          investedValue: 30000,
          currentValue: 25000,
          pnl: -5000,
          xirr: -16,
          nav: 100,
          folioNumber: "U1",
        },
        {
          id: "mf-hybrid-unverified",
          fundName: "Balanced Advantage Hybrid Plan",
          amfiCode: "999002",
          investedValue: 40000,
          currentValue: 36000,
          pnl: -4000,
          xirr: -10,
          nav: 90,
          folioNumber: "H1",
          fundCategory: "HYBRID",
        },
        {
          id: "mf-hybrid-equity",
          fundName: "Aggressive Hybrid Verified 70%",
          amfiCode: "999003",
          investedValue: 50000,
          currentValue: 47000,
          pnl: -3000,
          xirr: -6,
          nav: 94,
          folioNumber: "H2",
          fundCategory: "HYBRID",
          classificationSource: "AMFI_VERIFIED",
          classificationDate: "2026-11-29",
          equityAllocationPct: 70,
          holdingDays: 400,
        },
        {
          id: "mf-hybrid-debt",
          fundName: "Conservative Hybrid Verified 25%",
          amfiCode: "999004",
          investedValue: 60000,
          currentValue: 58000,
          pnl: -2000,
          xirr: -3,
          nav: 96,
          folioNumber: "H3",
          fundCategory: "HYBRID",
          classificationSource: "AMFI_VERIFIED",
          classificationDate: "2026-11-29",
          equityAllocationPct: 25,
          holdingDays: 400,
        },
      ],
      {
        equityLtcgRealized: 135000, // 10,000 taxable @ 12.5% = 1,250
        equityStcgRealized: 5000,   // @ 20% = 1,000
        nonEquityRealizedGain: 10000, // @ 30% slab = 3,000
        cryptoVdaGain: 10000,         // @ 30% flat = 3,000
        realizedCapitalLossUsable: 4500,
      },
      { includeCess: true }
    );

    expect(res.harvestingCandidates).toHaveLength(1);
    expect(res.harvestingCandidates[0].name).toBe("Aggressive Hybrid Verified 70%");
    expect(res.taxLossHarvestingPotential).toBe(3000);
    expect(res.unrealizedHarvestingLoss).toBe(3000);
    expect(res.realizedLegallyUsableLoss).toBe(4500);
    expect(res.reviewRequiredCandidates).toHaveLength(2);
    expect(res.reviewRequiredCandidates?.every((c) => c.taxTreatment === "REVIEW_REQUIRED" && c.eligible === false)).toBe(true);
    expect(res.taxBreakdown?.baseTaxPayable).toBe(8250); // 1250 + 1000 + 3000 + 3000
    expect(res.taxBreakdown?.healthAndEducationCess).toBe(330); // 4% of 8250
    expect(res.estimatedTaxPayable).toBe(8580);
  });

  it("never infers eligibility from fund names (e.g., 'Nifty 50 ELSS') and separates UNVERIFIED holding periods from confirmed harvesting", () => {
    const res = calculateTaxHarvesting(
      [
        {
          id: "s-unverified-hold",
          symbol: "INFY",
          name: "Infosys",
          quantity: 5,
          avgPrice: 1800,
          ltp: 1500,
          currentValue: 7500,
          totalPnl: -1500,
          pnlPercentage: -16.6,
          dayChangePercentage: 0,
        },
      ],
      [
        {
          id: "mf-name-only",
          fundName: "Axis Nifty 50 ELSS Tax Saver Equity Index Fund",
          amfiCode: "999999",
          investedValue: 25000,
          currentValue: 21000,
          pnl: -4000,
          xirr: -16,
          nav: 84,
          folioNumber: "X1",
          holdingDays: 400,
        },
      ]
    );

    // Name-only MF goes strictly to REVIEW_REQUIRED (not confirmed equity)
    expect(res.confirmedHarvestingCandidates).toHaveLength(0);
    expect(res.confirmedHarvestingLoss).toBe(0);
    expect(res.taxLossHarvestingPotential).toBe(0);
    // Stock with unverified holding period is separated into potentialUnverifiedHoldingCandidates (eligible: false)
    expect(res.potentialUnverifiedHoldingCandidates).toHaveLength(1);
    expect(res.potentialUnverifiedHoldingCandidates?.[0]).toMatchObject({
      name: "INFY",
      holdingPeriodStatus: "UNVERIFIED",
      taxTreatmentStatus: "POTENTIAL_UNVERIFIED_HOLDING",
      eligible: false,
    });
    expect(res.potentialUnverifiedHoldingLoss).toBe(1500);
    expect(res.reviewRequiredCandidates).toHaveLength(2);
  });
});
