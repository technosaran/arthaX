import fs from "node:fs";
import path from "node:path";
import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  calculateForexRealizedPnl,
  evaluateForexPortfolio,
  getForexPipSize,
  normalizeForexPair,
  resolveRateToInr,
  type ForexPositionRecord,
  type ForexQuote,
} from "@/utils/forexCalculations";

const SAMPLE_QUOTES: Record<string, ForexQuote> = {
  "USD/INR": {
    pair: "USD/INR",
    baseCurrency: "USD",
    quoteCurrency: "INR",
    rate: 85.0,
    previousClose: 84.5,
    change: 0.5,
    changePercent: 0.59,
    lastUpdated: "2026-12-30T10:00:00.000Z",
  },
  "EUR/USD": {
    pair: "EUR/USD",
    baseCurrency: "EUR",
    quoteCurrency: "USD",
    rate: 1.08,
    previousClose: 1.075,
    change: 0.005,
    changePercent: 0.47,
    lastUpdated: "2026-12-30T10:00:00.000Z",
  },
};

describe("Forex Domain Calculations & Cross-Rate Valuation", () => {
  it("normalizes currency pairs and resolves pip sizes accurately", () => {
    expect(normalizeForexPair("usdinr")).toEqual({
      pair: "USD/INR",
      baseCurrency: "USD",
      quoteCurrency: "INR",
    });
    expect(normalizeForexPair("eur/usd")).toEqual({
      pair: "EUR/USD",
      baseCurrency: "EUR",
      quoteCurrency: "USD",
    });
    expect(() => normalizeForexPair("USD/USD")).toThrow(/must be different/i);
    expect(() => normalizeForexPair("INVALID")).toThrow(/6|ISO/i);

    expect(getForexPipSize("INR")).toBe(0.01);
    expect(getForexPipSize("JPY")).toBe(0.01);
    expect(getForexPipSize("USD")).toBe(0.0001);
  });

  it("resolves direct and USD-triangulated INR conversion rates and computes LONG/SHORT P&L", () => {
    expect(resolveRateToInr("INR", SAMPLE_QUOTES)).toBe(1);
    expect(resolveRateToInr("USD", SAMPLE_QUOTES)).toBe(85);
    expect(resolveRateToInr("EUR", SAMPLE_QUOTES)).toBeCloseTo(1.08 * 85, 4);
    expect(resolveRateToInr("CHF", SAMPLE_QUOTES)).toBeNull();

    const longInr = calculateForexRealizedPnl({
      direction: "LONG",
      units: 1000,
      entryRate: 84.0,
      exitRate: 85.0,
      quoteCurrency: "INR",
      feesQuoteOrInr: 25,
      quotes: SAMPLE_QUOTES,
    });
    expect(longInr.grossPnlQuote).toBe(1000);
    expect(longInr.pnlQuote).toBe(975);
    expect(longInr.pnlInr).toBe(975);
    expect(longInr.pipsDelta).toBe(100);

    const shortEurUsd = calculateForexRealizedPnl({
      direction: "SHORT",
      units: 10000,
      entryRate: 1.09,
      exitRate: 1.08,
      quoteCurrency: "USD",
      feesQuoteOrInr: 100,
      quotes: SAMPLE_QUOTES,
    });
    expect(shortEurUsd.grossPnlQuote).toBe(100);
    expect(shortEurUsd.pnlQuote).toBe(98.82);
    expect(shortEurUsd.pnlInr).toBe(8400);
    expect(shortEurUsd.pipsDelta).toBe(100);
  });

  it("evaluates open and closed Forex positions with live MTM, notional, and pair breakdown", () => {
    const positions: ForexPositionRecord[] = [
      {
        id: "pos-1",
        pair: "USD/INR",
        base_currency: "USD",
        quote_currency: "INR",
        direction: "LONG",
        market_type: "SPOT",
        units: 1000,
        entry_rate: 84.0,
        current_rate: 84.5,
        margin_used: 15000,
        margin_currency: "INR",
        broker: "Zerodha CDS",
        status: "OPEN",
        exit_rate: null,
        exit_date: null,
        realized_pnl: null,
        realized_pnl_currency: null,
        opened_at: "2026-12-01",
        notes: null,
      },
      {
        id: "pos-2",
        pair: "EUR/USD",
        base_currency: "EUR",
        quote_currency: "USD",
        direction: "SHORT",
        market_type: "CURRENCY_FUTURES",
        units: 5000,
        entry_rate: 1.08,
        current_rate: 1.08,
        margin_used: 25000,
        margin_currency: "INR",
        broker: "IBKR",
        status: "CLOSED",
        exit_rate: 1.07,
        exit_date: "2026-12-20",
        realized_pnl: 4250,
        realized_pnl_currency: "INR",
        opened_at: "2026-12-02",
        notes: null,
      },
    ];

    const { evaluated, summary } = evaluateForexPortfolio(positions, SAMPLE_QUOTES);
    expect(evaluated[0].effectiveRate).toBe(85.0);
    expect(evaluated[0].rateSource).toBe("live");
    expect(evaluated[0].unrealizedPnlInr).toBe(1000);
    expect(evaluated[0].notionalInr).toBe(85000);
    expect(summary.openCount).toBe(1);
    expect(summary.closedCount).toBe(1);
    expect(summary.totalUnrealizedPnlInr).toBe(1000);
    expect(summary.totalRealizedPnlInr).toBe(4250);
    expect(summary.totalNetPnlInr).toBe(5250);
    expect(summary.totalMarginUsedInr).toBe(15000);
    expect(summary.pairBreakdown[0]).toEqual({
      pair: "USD/INR",
      notionalInr: 85000,
      unrealizedPnlInr: 1000,
      positionsCount: 1,
    });
  });
});

describe("Forex API Routes & Navigation Wiring", () => {
  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
  });

  it("supports GET /api/v1/forex/rates and CRUD + SQUARE_OFF on /api/v1/forex/positions", async () => {
    const userId = "11111111-1111-4111-8111-111111111111";
    const posId = "22222222-2222-4222-8222-222222222222";
    const insertedTrades: Array<Record<string, unknown>> = [];
    const storedPositions: Array<Record<string, unknown>> = [
      {
        id: posId,
        user_id: userId,
        pair: "USD/INR",
        base_currency: "USD",
        quote_currency: "INR",
        direction: "LONG",
        market_type: "SPOT",
        units: 1000,
        entry_rate: 84.0,
        current_rate: 84.5,
        margin_used: 12000,
        margin_currency: "INR",
        broker: "Zerodha CDS",
        status: "OPEN",
        exit_rate: null,
        exit_date: null,
        realized_pnl: null,
        realized_pnl_currency: null,
        opened_at: "2026-12-15",
        notes: null,
      },
    ];

    vi.doMock("@/utils/auth", () => ({
      getAuthenticatedUser: vi.fn().mockResolvedValue({
        user: { id: userId, email: "fx@example.com" },
        userId,
        error: null,
      }),
    }));
    vi.doMock("@/utils/rateLimit", () => ({
      rateLimit: vi.fn().mockResolvedValue({ success: true, remaining: 50 }),
      checkAndSetIdempotency: vi.fn().mockResolvedValue(true),
      checkAndSetIdempotencyStrict: vi.fn().mockResolvedValue("acquired"),
    }));
    vi.doMock("@/lib/backend/cacheInvalidation", () => ({
      invalidateUserCaches: vi.fn().mockResolvedValue(undefined),
    }));
    vi.doMock("@/lib/backend/marketValuation", async () => {
      const actual = await vi.importActual<typeof import("@/lib/backend/marketValuation")>(
        "@/lib/backend/marketValuation"
      );
      return {
        ...actual,
        fetchBatchForexRates: vi.fn().mockResolvedValue({
          quotes: SAMPLE_QUOTES,
          cachedCount: 2,
          fetchedCount: 0,
          anyFallback: false,
        }),
      };
    });
    vi.doMock("@/utils/supabase/admin", () => ({
      supabaseAdmin: {
        from: vi.fn((table: string) => {
          if (table === "forex_positions") {
            return {
              select: vi.fn(() => ({
                eq: vi.fn(() => ({
                  eq: vi.fn(() => ({
                    maybeSingle: vi.fn(async () => ({ data: storedPositions[0], error: null })),
                  })),
                  order: vi.fn(() => ({
                    order: vi.fn(() => ({
                      limit: vi.fn(async () => ({ data: storedPositions, error: null })),
                    })),
                  })),
                })),
              })),
              insert: vi.fn((row: Record<string, unknown>) => ({
                select: vi.fn(() => ({
                  single: vi.fn(async () => ({
                    data: { id: posId, ...row },
                    error: null,
                  })),
                })),
              })),
              update: vi.fn((patch: Record<string, unknown>) => ({
                eq: vi.fn(() => ({
                  eq: vi.fn(() => ({
                    select: vi.fn(() => ({
                      single: vi.fn(async () => ({
                        data: { ...storedPositions[0], ...patch },
                        error: null,
                      })),
                      maybeSingle: vi.fn(async () => ({
                        data: { ...storedPositions[0], ...patch },
                        error: null,
                      })),
                    })),
                  })),
                })),
              })),
              delete: vi.fn(() => ({
                eq: vi.fn(() => ({
                  eq: vi.fn(() => ({
                    select: vi.fn(() => ({
                      maybeSingle: vi.fn(async () => ({ data: { id: posId }, error: null })),
                    })),
                  })),
                })),
              })),
            };
          }
          if (table === "forex_trades") {
            return {
              select: vi.fn(() => ({
                eq: vi.fn(() => ({
                  order: vi.fn(() => ({
                    order: vi.fn(() => ({
                      limit: vi.fn(async () => ({ data: insertedTrades, error: null })),
                    })),
                  })),
                })),
              })),
              insert: vi.fn(async (row: Record<string, unknown>) => {
                insertedTrades.push(row);
                return { error: null };
              }),
            };
          }
          return {};
        }),
      },
    }));

    const { GET: getRates } = await import("@/app/api/v1/forex/rates/route");
    const ratesRes = await getRates(
      new NextRequest("https://arthax.vercel.app/api/v1/forex/rates?pairs=USD/INR,EUR/USD")
    );
    expect(ratesRes.status).toBe(200);
    const ratesJson = await ratesRes.json();
    expect(ratesJson.data.quotes["USD/INR"].rate).toBe(85);

    const { GET, POST, PATCH, DELETE } = await import("@/app/api/v1/forex/positions/route");

    const getRes = await GET(new NextRequest("https://arthax.vercel.app/api/v1/forex/positions"));
    expect(getRes.status).toBe(200);
    const getJson = await getRes.json();
    expect(getJson.data.summary.totalUnrealizedPnlInr).toBe(1000);

    const createRes = await POST(
      new NextRequest("https://arthax.vercel.app/api/v1/forex/positions", {
        method: "POST",
        headers: { "Content-Type": "application/json", Origin: "https://arthax.vercel.app" },
        body: JSON.stringify({
          pair: "USD/INR",
          direction: "LONG",
          market_type: "SPOT",
          units: 1000,
          entry_rate: 84.0,
          margin_used: 12000,
        }),
      })
    );
    expect(createRes.status).toBe(201);
    expect(insertedTrades[0].action).toBe("ENTRY");

    const sqRes = await POST(
      new NextRequest("https://arthax.vercel.app/api/v1/forex/positions", {
        method: "POST",
        headers: { "Content-Type": "application/json", Origin: "https://arthax.vercel.app" },
        body: JSON.stringify({
          action: "SQUARE_OFF",
          id: posId,
          exit_rate: 85.2,
          fees: 50,
        }),
      })
    );
    expect(sqRes.status).toBe(200);
    const sqJson = await sqRes.json();
    expect(sqJson.data.realizedPnl).toBe(1150);
    expect(insertedTrades[1].action).toBe("EXIT");

    const patchRes = await PATCH(
      new NextRequest("https://arthax.vercel.app/api/v1/forex/positions", {
        method: "PATCH",
        headers: { "Content-Type": "application/json", Origin: "https://arthax.vercel.app" },
        body: JSON.stringify({ id: posId, current_rate: 85.3 }),
      })
    );
    expect(patchRes.status).toBe(200);

    const delRes = await DELETE(
      new NextRequest(`https://arthax.vercel.app/api/v1/forex/positions?id=${posId}`, {
        method: "DELETE",
        headers: { Origin: "https://arthax.vercel.app" },
      })
    );
    expect(delRes.status).toBe(200);
  });

  it("wires Forex into Sidebar, HomeClient, and MobileBottomNav", () => {
    const readRepo = (rel: string) => fs.readFileSync(path.join(process.cwd(), rel), "utf8");

    const sidebar = readRepo("src/components/Sidebar.tsx");
    expect(sidebar).toContain('id: "forex"');
    expect(sidebar).toContain('"forex"');

    const homeClient = readRepo("src/app/HomeClient.tsx");
    expect(homeClient).toContain('import("@/components/ForexSection")');
    expect(homeClient).toContain('"forex"');
    expect(homeClient).toContain("<ForexSection />");

    const mobileNav = readRepo("src/components/MobileBottomNav.tsx");
    expect(mobileNav).toContain('case "forex":');
    expect(mobileNav).toContain('handleSelectModule("forex")');

  });
});
