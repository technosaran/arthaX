import { describe, it, expect, vi, afterEach } from "vitest";
import { NextRequest } from "next/server";
import { z } from "zod";
import {
  cleanEquitySymbol,
  normalizeEquityExchange,
  resolveStockUnitPrice,
  computeBullionHoldingValuation,
  fetchLiveBullionRates,
  fetchLiveUsdInrRate,
} from "@/lib/backend/marketValuation";
import * as idempotencyModule from "@/lib/backend/databaseIdempotency";
import { createApiRoute } from "@/lib/backend/routeHandler";
import { getSupabaseAdmin } from "@/utils/supabase/admin";
import * as authHelper from "@/utils/auth";

describe("marketValuation shared pricing & purity service", () => {
  it("normalizes NSE/BSE symbols and exchanges", () => {
    expect(cleanEquitySymbol("reliance.ns")).toBe("RELIANCE");
    expect(cleanEquitySymbol("tcs.BO ")).toBe("TCS");
    expect(normalizeEquityExchange("bse")).toBe("BSE");
    expect(normalizeEquityExchange(null)).toBe("NSE");
  });

  it("prefers primary exchange live quote, falls back to secondary exchange, then avg_buy_price", () => {
    const quotes = {
      "RELIANCE:BSE": {
        symbol: "RELIANCE",
        exchange: "BSE" as const,
        companyName: "Reliance",
        currentPrice: 2955.5,
        previousClose: 2940,
        change: 15.5,
        changePercent: 0.53,
        currency: "INR" as const,
        lastUpdated: new Date().toISOString(),
      },
    };

    const crossMatch = resolveStockUnitPrice({ symbol: "RELIANCE", exchange: "NSE", avg_buy_price: 2500 }, quotes);
    expect(crossMatch.unitPrice).toBe(2955.5);
    expect(crossMatch.source).toBe("live");

    const costBasis = resolveStockUnitPrice({ symbol: "UNKNOWN", exchange: "NSE", avg_buy_price: 1234.56 }, quotes);
    expect(costBasis.unitPrice).toBe(1234.56);
    expect(costBasis.source).toBe("cost_basis");
    expect(costBasis.isFallback).toBe(true);
  });

  it("computes purity-adjusted bullion valuations for 22K gold and 925 silver", () => {
    const sampleRates = {
      gold24kPerGram: 8000,
      gold22kPerGram: 7333.33,
      gold18kPerGram: 6000,
      gold14kPerGram: 4666.67,
      silver999PerGram: 100,
      silver925PerGram: 92.5,
      goldChange24h: 0,
      goldChangePercent24h: 0,
      silverChange24h: 0,
      silverChangePercent24h: 0,
      goldToSilverRatio: 80,
      usdinr: 85,
      goldUsdPerOz: 2700,
      silverUsdPerOz: 31,
      dayHighGold24k: 8050,
      dayLowGold24k: 7950,
      dayHighSilver999: 101,
      dayLowSilver999: 99,
      lastUpdated: new Date().toISOString(),
      marketStatus: { isOpen: true, phase: "LIVE" as const, message: "Open", istTime: "10:00" },
    };

    const gold22k = computeBullionHoldingValuation(
      { metal: "GOLD", purity: "22K", weight_grams: 10, quantity: 2, total_buy_price: 120000 },
      sampleRates
    );
    expect(gold22k.ratePerGram).toBe(7333.33);
    expect(gold22k.currentValue).toBeCloseTo(146666.6, 1);
    expect(gold22k.isFallback).toBe(false);

    const offlineCostBasis = computeBullionHoldingValuation(
      { metal: "SILVER", purity: "925", weight_grams: 50, quantity: 1, total_buy_price: 4500 },
      null
    );
    expect(offlineCostBasis.currentValue).toBe(4500);
    expect(offlineCostBasis.isFallback).toBe(true);
  });

  it("skips outbound network calls in test mode unless allowNetworkInTest is enabled", async () => {
    const bullionRes = await fetchLiveBullionRates({ allowEmergencyFallback: false });
    expect(bullionRes.source).toBe("unavailable");
    expect(bullionRes.rates).toBeNull();

    const fxRes = await fetchLiveUsdInrRate();
    expect(fxRes.isFallback).toBe(true);
    expect(fxRes.fxAvailable).toBe(false);
    expect(fxRes.source).toBe("unavailable");
    expect(fxRes.rate).toBeNull();
  });
});

describe("databaseIdempotency fail-closed production semantics", () => {
  const originalEnv = process.env.NODE_ENV;

  afterEach(() => {
    vi.restoreAllMocks();
    (process.env as Record<string, string | undefined>).NODE_ENV = originalEnv;
  });

  it("throws DatabaseIdempotencyUnavailableError in production when RPC fails", async () => {
    (process.env as Record<string, string | undefined>).NODE_ENV = "production";
    vi.spyOn(getSupabaseAdmin(), "rpc").mockResolvedValueOnce({
      data: null,
      error: { message: "db connection refused" },
    } as never);

    await expect(
      idempotencyModule.claimDatabaseIdempotency("user-1", "key-123", "POST_TX", { amount: 100 })
    ).rejects.toMatchObject({
      name: "DatabaseIdempotencyUnavailableError",
    });
  });

  it("maps DatabaseIdempotencyUnavailableError to HTTP 503 SERVICE_UNAVAILABLE in createApiRoute", async () => {
    vi.spyOn(authHelper, "getAuthenticatedUser").mockResolvedValueOnce({
      user: { id: "11111111-1111-4111-8111-111111111111" } as never,
      userId: "11111111-1111-4111-8111-111111111111",
      error: null,
    });

    const unavailableErr = new Error("Database idempotency offline");
    unavailableErr.name = "DatabaseIdempotencyUnavailableError";
    vi.spyOn(idempotencyModule, "claimDatabaseIdempotency").mockRejectedValueOnce(unavailableErr);

    const route = createApiRoute({
      auth: "required",
      idempotent: true,
      schema: z.object({ amount: z.number().positive() }),
      handler: async ({ body }) => ({ ok: body.amount }),
    });

    const req = new NextRequest("http://localhost:3000/api/v1/transactions", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Idempotency-Key": "idem-key-503",
      },
      body: JSON.stringify({ amount: 500 }),
    });

    const res = await route(req);
    expect(res.status).toBe(503);
    const json = await res.json();
    expect(json.success).toBe(false);
    expect(json.error?.code).toBe("SERVICE_UNAVAILABLE");
  });
});
