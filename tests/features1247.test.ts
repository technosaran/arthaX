import { describe, it, expect } from "vitest";
import {
  buildTagsWithSemantics,
  expandExpenseCategoryAllocations,
  getSignedNetExpenseAmount,
  parseExpenseSemantics,
  stripSemanticTags,
} from "../src/utils/transactionSemantics";
import { formatTransactionDisplay } from "../src/utils/transactionDisplay";
import { analyzeUnbudgetedSpending, buildCategoryCards } from "../src/utils/budgetUtils";
import { computeCreditCardMetrics } from "../src/utils/creditCardMetrics";
import { aggregateMerchantsFromExpenses } from "../src/app/api/v1/merchants/route";
import { needsMerchantCleanup } from "../src/utils/merchantCleanup";

describe("Feature 1: Split Transactions & Semantics Round-Trip", () => {
  it("encodes and parses splits, refunds, and exclude flags via tags cleanly", () => {
    const tags = buildTagsWithSemantics(["office", "statement_import", "refund:100"], {
      excludeFromCashflow: true,
      refundAmount: 500,
      refundIncomeId: "11111111-1111-1111-1111-111111111111",
      splits: [
        { category: "Groceries & Essentials", amount: 3500 },
        { category: "Electronics & Gadgets", amount: 1500 },
      ],
    });

    const parsed = parseExpenseSemantics({
      amount: 5000,
      category: "Groceries & Essentials",
      tags,
    });

    expect(parsed.excludeFromCashflow).toBe(true);
    expect(parsed.refundAmount).toBe(500);
    expect(parsed.refundIncomeId).toBe("11111111-1111-1111-1111-111111111111");
    expect(parsed.hasSplits).toBe(true);
    expect(parsed.splits).toEqual([
      { category: "Groceries & Essentials", amount: 3500 },
      { category: "Electronics & Gadgets", amount: 1500 },
    ]);
    expect(stripSemanticTags(tags)).toEqual(["office", "statement_import"]);
  });

  it("hides split/refund/exclude semantic tags from visible transaction pills", () => {
    const tags = buildTagsWithSemantics(["travel", "reimbursable"], {
      excludeFromCashflow: false,
      refundAmount: 250,
      splits: [
        { category: "Food & Dining", amount: 600 },
        { category: "Transport & Fuel", amount: 400 },
      ],
    });

    const formatted = formatTransactionDisplay({
      title: "Uber Trip",
      category: "Transport & Fuel",
      tags,
      direction: "DEBIT",
    });

    expect(formatted.visibleTags).toEqual(["travel", "reimbursable"]);
  });

  it("allocates split categories into Budgets without inflating total spend", () => {
    const tags = buildTagsWithSemantics([], {
      splits: [
        { category: "Groceries & Essentials", amount: 3500 },
        { category: "Electronics & Gadgets", amount: 1500 },
      ],
    });

    const monthExpenses = [
      {
        id: "exp-1",
        title: "DMart + Cables",
        amount: 5000,
        category: "Groceries & Essentials",
        expense_date: "2026-12-10",
        tags,
      },
    ];

    const monthBudgets = [
      {
        id: "b-1",
        category: "Groceries & Essentials",
        amount: 10000,
        period: "monthly",
        month_year: "2026-12",
        alert_threshold: 80,
      },
      {
        id: "b-2",
        category: "Electronics & Gadgets",
        amount: 2000,
        period: "monthly",
        month_year: "2026-12",
        alert_threshold: 80,
      },
    ];

    const cards = buildCategoryCards(monthBudgets, monthExpenses);
    const groceries = cards.find((c) => c.category === "Groceries & Essentials");
    const electronics = cards.find((c) => c.category === "Electronics & Gadgets");

    expect(groceries?.spentAmount).toBe(3500);
    expect(electronics?.spentAmount).toBe(1500);
    expect(groceries!.spentAmount + electronics!.spentAmount).toBe(5000);
  });
});

describe("Feature 2 & 7: Refund Offsets & Exclude from Cashflow", () => {
  it("applies partial refund proportionally across split categories", () => {
    const tags = buildTagsWithSemantics([], {
      refundAmount: 1000,
      splits: [
        { category: "Groceries & Essentials", amount: 3000 },
        { category: "Shopping & Lifestyle", amount: 2000 },
      ],
    });

    const item = {
      id: "exp-ref",
      title: "Amazon Order",
      amount: 5000,
      category: "Shopping & Lifestyle",
      expense_date: "2026-12-11",
      tags,
    };

    expect(getSignedNetExpenseAmount(item)).toBe(4000);
    const allocations = expandExpenseCategoryAllocations(item);
    expect(allocations).toEqual([
      { category: "Groceries & Essentials", amount: 2400 },
      { category: "Shopping & Lifestyle", amount: 1600 },
    ]);
  });

  it("zeroes excluded expenses across cashflow, category allocations, and unbudgeted analysis", () => {
    const tags = buildTagsWithSemantics(["security_deposit"], {
      excludeFromCashflow: true,
    });

    const expenses = [
      {
        id: "exp-excl",
        title: "Rental Security Deposit",
        amount: 50000,
        category: "Housing & Rent",
        expense_date: "2026-12-05",
        tags,
      },
      {
        id: "exp-keep",
        title: "Swiggy Lunch",
        amount: 450,
        category: "Food & Dining",
        expense_date: "2026-12-06",
        tags: [],
      },
    ];

    expect(getSignedNetExpenseAmount(expenses[0])).toBe(0);
    expect(expandExpenseCategoryAllocations(expenses[0])).toEqual([]);

    const unbudgeted = analyzeUnbudgetedSpending(expenses, []);
    expect(unbudgeted.totalUnbudgeted).toBe(450);
    expect(unbudgeted.unbudgetedCategories.map((c) => c.name)).toEqual(["Food & Dining"]);
  });
});

describe("Feature 4: Credit Card Billing Cycle, Due Date & Utilization", () => {
  it("computes utilization level, available credit, and clamped Feb due dates", () => {
    // 2026-02-20T10:00:00Z -> IST is 2026-02-20
    const refDate = new Date("2026-02-20T06:00:00Z");
    const metrics = computeCreditCardMetrics(
      {
        name: "HDFC Regalia Credit Card",
        type: "Credit Card",
        classification: "liability",
        balance: 85000,
        credit_limit: 100000,
        billing_cycle_day: 31,
        payment_due_day: 24,
        reward_points: 6420,
      },
      refDate
    );

    expect(metrics.isCreditCard).toBe(true);
    expect(metrics.outstanding).toBe(85000);
    expect(metrics.availableCredit).toBe(15000);
    expect(metrics.utilizationPercent).toBe(85);
    expect(metrics.utilizationLevel).toBe("high");
    expect(metrics.nextStatementDate).toBe("2026-02-28");
    expect(metrics.nextDueDate).toBe("2026-02-24");
    expect(metrics.daysUntilDue).toBe(4);
    expect(metrics.dueStatus).toBe("due-soon");
    expect(metrics.rewardPoints).toBe(6420);
  });

  it("wraps payment due date to next month when due day has already passed", () => {
    const refDate = new Date("2026-12-20T06:00:00Z");
    const metrics = computeCreditCardMetrics(
      {
        name: "ICICI Amazon Pay Credit",
        type: "Credit Card",
        classification: "liability",
        balance: 15000,
        credit_limit: 100000,
        payment_due_day: 5,
      },
      refDate
    );

    expect(metrics.utilizationLevel).toBe("low");
    expect(metrics.nextDueDate).toBe("2027-01-05");
    expect(metrics.daysUntilDue).toBe(16);
    expect(metrics.dueStatus).toBe("upcoming");
  });
});

describe("Feature 7: Merchant Directory Aggregation", () => {
  it("groups cleaned merchant variants, deducts refunds, and skips excluded rows", () => {
    const excludedTags = buildTagsWithSemantics([], { excludeFromCashflow: true });
    const refundedTags = buildTagsWithSemantics([], { refundAmount: 200 });

    const list = aggregateMerchantsFromExpenses([
      {
        id: "1",
        title: "RAZORPAY*SWIGGY",
        amount: 600,
        category: "Food & Dining",
        expense_date: "2026-12-01",
      },
      {
        id: "2",
        title: "Swiggy",
        amount: 500,
        category: "Food & Dining",
        expense_date: "2026-12-05",
        tags: refundedTags,
      },
      {
        id: "3",
        title: "Security Deposit",
        amount: 25000,
        category: "Housing & Rent",
        expense_date: "2026-12-02",
        tags: excludedTags,
      },
    ]);

    expect(list.some((m) => m.displayName === "Security Deposit")).toBe(false);
    const swiggy = list.find((m) => m.key === "swiggy");
    expect(swiggy).toBeDefined();
    expect(swiggy?.count).toBe(2);
    expect(swiggy?.totalSpent).toBe(900);
    expect(swiggy?.lastDate).toBe("2026-12-05");
  });

  it("identifies noisy or unmerged payees for cleanup and excludes unified merchants", () => {
    expect(needsMerchantCleanup({ displayName: "Zerodha", rawTitles: ["Zerodha"] })).toBe(false);
    expect(needsMerchantCleanup({ displayName: "Amazon.in", rawTitles: ["Amazon.in"] })).toBe(false);
    expect(needsMerchantCleanup({ displayName: "7-Eleven", rawTitles: ["7-Eleven"] })).toBe(false);
    expect(needsMerchantCleanup({ displayName: "Rk Agencies,Xxxxx", rawTitles: ["Rk Agencies,Xxxxx"] })).toBe(true);
    expect(
      needsMerchantCleanup({
        displayName: "Sbipmopad.02Ple0000046841-1234",
        rawTitles: ["Sbipmopad.02Ple0000046841-1234"],
      })
    ).toBe(true);
    expect(
      needsMerchantCleanup({
        displayName: "Swiggy",
        rawTitles: ["RAZORPAY*SWIGGY", "Swiggy"],
      })
    ).toBe(true);
  });
});
