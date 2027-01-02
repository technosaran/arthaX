import { describe, it, expect, vi } from "vitest";
import { NextRequest } from "next/server";
import {
  DEFAULT_TARGET_ALLOCATION,
  computeAllocationAnalysis,
  computeGeographyExposure,
  computeSipPlanSummary,
  inferHoldingRegion,
  validateTargetAllocationSum,
} from "@/utils/allocationEngine";
import {
  computeMoneyInsights,
  resolveInsightsPeriodBounds,
} from "@/utils/moneyInsightsEngine";
import {
  INITIAL_DEMO_HOLDINGS,
  INITIAL_DEMO_SIP_ITEMS,
  buildDemoCashflowData,
} from "@/utils/demoData";
import { hashPin } from "@/utils/appLock";

vi.mock("@/utils/auth", () => ({
  getAuthenticatedUser: vi.fn().mockResolvedValue({ user: null, error: "Unauthorized" }),
}));

vi.mock("@/utils/rateLimit", () => ({
  rateLimit: vi.fn().mockResolvedValue({ success: true, remaining: 59, limit: 60, reset: 12345 }),
  checkAndSetIdempotency: vi.fn().mockResolvedValue(true),
  releaseIdempotency: vi.fn().mockResolvedValue(undefined),
}));

describe("Allocation, Geography & SIP Engine", () => {
  it("validates target allocation sums to 100%", () => {
    expect(validateTargetAllocationSum(DEFAULT_TARGET_ALLOCATION)).toEqual({
      valid: true,
      total: 100,
    });
    expect(
      validateTargetAllocationSum({ ...DEFAULT_TARGET_ALLOCATION, Equity: 40 }).valid
    ).toBe(false);
  });

  it("computes rebalancing gaps, sub-types, and insights for sample holdings", () => {
    const result = computeAllocationAnalysis(INITIAL_DEMO_HOLDINGS, DEFAULT_TARGET_ALLOCATION);
    expect(result.totalValue).toBeGreaterThan(0);
    expect(result.needsRebalancing).toBe(true);
    const realEstateRow = result.rows.find((r) => r.category === "Real Estate");
    const equityRow = result.rows.find((r) => r.category === "Equity");
    expect(realEstateRow?.actionType).toBe("REDUCE");
    expect(equityRow?.actionType).toBe("ADD");
    expect(equityRow?.subTypes.length).toBeGreaterThanOrEqual(2);
    expect(result.insights.some((i) => i.title.startsWith("Trim"))).toBe(true);
  });

  it("classifies geographic regions and supports All vs Equity-only views", () => {
    expect(inferHoldingRegion("Motilal Oswal Nasdaq 100 FoF")).toBe("USA");
    expect(inferHoldingRegion("US Stocks (Vested)")).toBe("USA");
    expect(inferHoldingRegion("Global Markets Equity FoF")).toBe("Global");
    expect(inferHoldingRegion("UTI Nifty 50 Index Fund")).toBe("India");

    const allGeo = computeGeographyExposure(INITIAL_DEMO_HOLDINGS, "all");
    const eqGeo = computeGeographyExposure(INITIAL_DEMO_HOLDINGS, "equity");
    expect(allGeo.indiaPct).toBeGreaterThan(eqGeo.indiaPct);
    expect(eqGeo.internationalPct).toBeGreaterThan(20);
    expect(eqGeo.regions.map((r) => r.region)).toEqual(["India", "USA", "Global"]);
  });

  it("computes Monthly SIP Plan budget utilization and remaining balance", () => {
    const summary = computeSipPlanSummary(INITIAL_DEMO_SIP_ITEMS, 50000);
    expect(summary.totalPlanned).toBe(45000);
    expect(summary.remainingBudget).toBe(5000);
    expect(summary.utilizationPct).toBe(90);
    expect(summary.isOverBudget).toBe(false);
  });
});

describe("Money Insights Engine", () => {
  it("clamps custom ranges to a maximum of 24 months", () => {
    const bounds = resolveInsightsPeriodBounds("custom", "2022-01", "2026-12");
    expect(bounds.monthCount).toBe(24);
    expect(bounds.startDate).toBe("2025-01-01");
    expect(bounds.endDate).toBe("2026-12-31");
  });

  it("computes period totals, recurring vs one-off, category averages, and lifetime totals", () => {
    const now = new Date("2027-01-15T10:00:00Z");
    const { expenses, incomes, investments } = buildDemoCashflowData(now);

    const monthInsights = computeMoneyInsights({
      expenses,
      incomes,
      investments,
      period: "month",
      nowDate: now,
    });

    expect(monthInsights.totals.income).toBe(171200);
    expect(monthInsights.totals.expenses).toBe(43800);
    expect(monthInsights.totals.invested).toBe(45000);
    expect(monthInsights.recurringVsOneOff.recurringAmount).toBe(7400);
    expect(monthInsights.biggestExpenses[0]?.amount).toBe(14200);

    const yearlyInsights = computeMoneyInsights({
      expenses,
      incomes,
      investments,
      period: "12m",
      nowDate: now,
    });
    expect(yearlyInsights.period.monthCount).toBe(12);
    expect(yearlyInsights.monthlyTrends).toHaveLength(12);
    expect(yearlyInsights.lifetimeTotals.income).toBeGreaterThan(monthInsights.totals.income);
  });
});

describe("New API Routes Fail Closed When Unauthenticated", () => {
  it("returns 401 for unauthenticated requests to /api/v1/allocation and /api/v1/money/insights", async () => {
    const [allocRoute, insightsRoute] = await Promise.all([
      import("@/app/api/v1/allocation/route"),
      import("@/app/api/v1/money/insights/route"),
    ]);

    const res1 = await allocRoute.GET(new NextRequest("http://localhost:3000/api/v1/allocation"));
    const res3 = await insightsRoute.GET(new NextRequest("http://localhost:3000/api/v1/money/insights"));

    expect(res1.status).toBe(401);
    expect(res3.status).toBe(401);
  });
});

describe("App Lock Suite", () => {
  it("hashes 4-digit PIN deterministically per user", async () => {
    const h1 = await hashPin("1234", "user-a");
    const h2 = await hashPin("1234", "user-a");
    const h3 = await hashPin("1234", "user-b");
    expect(h1).toBe(h2);
    expect(h1).not.toBe(h3);
  });
});
