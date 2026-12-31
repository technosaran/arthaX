import { describe, it, expect, vi, afterEach } from "vitest";
import { NextRequest } from "next/server";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { Database } from "@/types/database.types";
import fxPolicyJson from "../calculation_engine/config/fx_policy.json";
import { FX_POLICY, resolveUsdInrFxTS } from "@/utils/fxPolicy";
import { fetchLiveUsdInrRate } from "@/lib/backend/marketValuation";
import { callPythonAfceAsgi } from "./helpers/pythonAfceTestBridge";

vi.mock("@/lib/backend/pythonAfceClient", async () => {
  const actual = await vi.importActual<typeof import("@/lib/backend/pythonAfceClient")>(
    "@/lib/backend/pythonAfceClient"
  );
  return {
    ...actual,
    invokePythonAfce: vi.fn(async (params: { path: string; body?: Record<string, unknown>; userId?: string }) => {
      try {
        const data = await callPythonAfceAsgi(params.path, params.body || {}, params.userId);
        return {
          ok: true,
          status: 200,
          data,
          engineProvenance: "python_fastapi_afce",
          latencyMs: 1,
        };
      } catch (e) {
        return {
          ok: false,
          status: 500,
          code: "PYTHON_ERROR" as const,
          error: e instanceof Error ? e.message : String(e),
          engineProvenance: "python_fastapi_afce",
          latencyMs: 1,
        };
      }
    }),
  };
});

import { handleGetNetWorth } from "@/mcp/tools/netWorth";

type PyNetWorthResp = {
  net_worth: string;
  assets_breakdown: { crypto_usd: string; crypto_inr: string };
  valuation_metadata: {
    pricing_fidelity: string;
    fx_available: boolean;
    fx_unavailable: boolean;
    usd_inr_exchange_rate: string | null;
    fx_valuation: {
      rate: string | null;
      available: boolean;
      source: string;
      is_stale: boolean;
      fallback_policy: string;
    };
    valuation_warnings: string[];
  };
};

async function runPyNetWorth(body: Record<string, unknown>): Promise<PyNetWorthResp> {
  return callPythonAfceAsgi<PyNetWorthResp>("/api/py/calculations/networth", body);
}

describe("Shared FX Policy & Python/TS Net-Worth Parity", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.resetModules();
  });

  it("loads the single canonical fx_policy.json with UNAVAILABLE fallback policy", () => {
    expect(fxPolicyJson.fallback_policy).toBe("UNAVAILABLE");
    expect(fxPolicyJson.allow_hardcoded_fallback).toBe(false);
    expect(fxPolicyJson.hardcoded_fallback_rate).toBeNull();
    expect(FX_POLICY).toEqual(fxPolicyJson);
  });

  it("marks FX unavailable and excludes crypto from INR totals when usd_inr_rate is missing or invalid", async () => {
    const invalidInputs = [undefined, null, 0, -85, "", "NaN"];

    for (const badFx of invalidInputs) {
      const parsedBad = typeof badFx === "number" ? badFx : Number.isFinite(Number(badFx)) && badFx !== "" ? Number(badFx) : undefined;
      const res = await runPyNetWorth({
        accounts: [{ name: "Bank", balance: 10000, classification: "asset" }],
        crypto: [{ total_quantity: 0.1, current_price_usd: 90000, total_value_usd: 9000 }],
        ...(parsedBad !== undefined ? { usd_inr_rate: parsedBad } : {}),
      });

      expect(res.assets_breakdown.crypto_usd).toBe("9000.00");
      expect(res.assets_breakdown.crypto_inr).toBe("0.00");
      expect(res.net_worth).toBe("10000.00");
      expect(res.valuation_metadata.pricing_fidelity).toBe("PARTIAL_FALLBACK");
      expect(res.valuation_metadata.fx_available).toBe(false);
      expect(res.valuation_metadata.fx_unavailable).toBe(true);
      expect(res.valuation_metadata.usd_inr_exchange_rate).toBeNull();
      expect(res.valuation_metadata.fx_valuation.rate).toBeNull();
      expect(res.valuation_metadata.fx_valuation.available).toBe(false);
      expect(res.valuation_metadata.fx_valuation.source).toBe("UNAVAILABLE");
      expect(res.valuation_metadata.fx_valuation.is_stale).toBe(true);
      expect(res.valuation_metadata.fx_valuation.fallback_policy).toBe("UNAVAILABLE");
      expect(res.valuation_metadata.valuation_warnings.length).toBeGreaterThanOrEqual(1);
    }

    const explicitUnavailable = await runPyNetWorth({
      accounts: [{ name: "Bank", balance: 5000, classification: "asset" }],
      crypto: [{ total_quantity: 1, total_value_usd: 2000 }],
      usd_inr_rate: 85.5,
      usd_inr_rate_source: "UNAVAILABLE",
    });
    expect(explicitUnavailable.valuation_metadata.fx_available).toBe(false);
    expect(explicitUnavailable.assets_breakdown.crypto_inr).toBe("0.00");
    expect(explicitUnavailable.net_worth).toBe("5000.00");
  });

  it("keeps FULL_MARKET fidelity without warnings when no crypto is held and FX is unavailable", async () => {
    const res = await runPyNetWorth({
      accounts: [{ name: "Bank", balance: 25000, classification: "asset" }],
    });
    expect(res.valuation_metadata.pricing_fidelity).toBe("FULL_MARKET");
    expect(res.valuation_metadata.fx_available).toBe(false);
    expect(res.valuation_metadata.fx_unavailable).toBe(true);
    expect(res.valuation_metadata.usd_inr_exchange_rate).toBeNull();
    expect(res.valuation_metadata.valuation_warnings).toEqual([]);
  });

  it("tracks fresh vs stale (>24h) vs malformed FX timestamps in Python AFCE", async () => {
    const freshTs = new Date().toISOString();
    const fresh = await runPyNetWorth({
      accounts: [],
      crypto: [{ total_quantity: 1, total_value_usd: 1000 }],
      usd_inr_rate: 86,
      usd_inr_rate_source: "LIVE_VERIFIED",
      usd_inr_rate_timestamp: freshTs,
    });
    expect(fresh.assets_breakdown.crypto_inr).toBe("86000.00");
    expect(fresh.net_worth).toBe("86000.00");
    expect(fresh.valuation_metadata.fx_available).toBe(true);
    expect(fresh.valuation_metadata.fx_valuation.rate).toBe("86.00");
    expect(fresh.valuation_metadata.fx_valuation.is_stale).toBe(false);
    expect(fresh.valuation_metadata.pricing_fidelity).toBe("FULL_MARKET");

    const staleTs = new Date(Date.now() - 72 * 3_600_000).toISOString();
    const stale = await runPyNetWorth({
      accounts: [],
      crypto: [{ total_quantity: 1, total_value_usd: 1000 }],
      usd_inr_rate: 86,
      usd_inr_rate_source: "LIVE_VERIFIED",
      usd_inr_rate_timestamp: staleTs,
    });
    expect(stale.valuation_metadata.fx_available).toBe(true);
    expect(stale.valuation_metadata.fx_valuation.is_stale).toBe(true);
    expect(stale.valuation_metadata.pricing_fidelity).toBe("PARTIAL_FALLBACK");

    const badTs = resolveUsdInrFxTS("86.00", "LIVE_VERIFIED", "not-a-timestamp", true);
    expect(badTs.available).toBe(true);
    expect(badTs.isStale).toBe(true);
    expect(badTs.warning).toContain("stale");
  });

  it("handles unavailable FX safely in MCP handleGetNetWorth for INR vs USD requests", async () => {
    const mockDb = {
      from: vi.fn((table: string) => ({
        select: vi.fn().mockReturnThis(),
        eq: vi.fn().mockImplementation(() => {
          if (table === "accounts") {
            return Promise.resolve({
              data: [{ id: "a1", name: "Savings", balance: 100000, type: "SAVINGS", classification: "asset" }],
              error: null,
            });
          }
          if (table === "crypto_holdings") {
            return Promise.resolve({
              data: [{ asset: "BTC", total_quantity: 0.1, current_price_usd: 90000, total_value_usd: 9000 }],
              error: null,
            });
          }
          return Promise.resolve({ data: [], error: null });
        }),
      })),
    } as unknown as SupabaseClient<Database>;

    const fxRes = await fetchLiveUsdInrRate();
    expect(fxRes.fxAvailable).toBe(false);
    expect(fxRes.rate).toBeNull();

    const inrResult = await handleGetNetWorth(mockDb, "user-fx-1", "INR");
    expect(inrResult.totalNetWorth).toBe(100000);
    expect(inrResult.cryptoUsd).toBe(9000);
    expect(inrResult.exchangeRate).toBeNull();
    expect(inrResult.fxAvailable).toBe(false);
    expect(inrResult.isPriceFallback).toBe(true);

    await expect(handleGetNetWorth(mockDb, "user-fx-1", "USD")).rejects.toThrow(/unavailable/i);
  });

  it("reports fxAvailable=false and usdInrRate=null in /api/v1/analytics and /api/v1/bullion/rates when offline", async () => {
    vi.doMock("@/utils/rateLimit", () => ({
      rateLimit: vi.fn(async () => ({ success: true, limit: 120, remaining: 119, reset: 60 })),
    }));
    const { GET: getBullionRates } = await import("@/app/api/v1/bullion/rates/route");
    const bullionRes = await getBullionRates(new NextRequest("http://localhost:3000/api/v1/bullion/rates"));
    expect(bullionRes.status).toBe(200);
    const bullionJson = await bullionRes.json();
    expect(bullionJson.fxAvailable).toBe(false);
    expect(bullionJson.rates.usdinr).toBeNull();

    vi.resetModules();
    vi.doMock("@/utils/rateLimit", () => ({
      rateLimit: vi.fn(async () => ({ success: true, limit: 120, remaining: 119, reset: 60 })),
    }));
    vi.doMock("@/utils/auth", () => ({
      getAuthenticatedUser: vi.fn(async () => ({
        user: { id: "u-fx" },
        userId: "u-fx",
        error: null,
      })),
    }));
    vi.doMock("@/utils/redis", () => ({
      getCachedData: vi.fn(async () => null),
      setCachedData: vi.fn(async () => undefined),
      getUserCacheKey: vi.fn((uid: string, key: string) => `${uid}:${key}`),
    }));
    const emptyChain = {
      select: () => emptyChain,
      eq: () => emptyChain,
      gte: () => emptyChain,
      lte: () => emptyChain,
      order: () => emptyChain,
      limit: () => emptyChain,
      maybeSingle: async () => ({ data: null, error: null }),
      upsert: async () => ({ error: null }),
      then: (resolve: (v: { data: unknown[]; error: null }) => void) => resolve({ data: [], error: null }),
    };
    vi.doMock("@/utils/supabase/admin", () => ({
      supabaseAdmin: { from: vi.fn(() => emptyChain) },
    }));

    const { GET: getAnalytics } = await import("@/app/api/v1/analytics/route");
    const analyticsRes = await getAnalytics(
      new NextRequest("http://localhost:3000/api/v1/analytics?month=2026-11&refresh=true")
    );
    expect(analyticsRes.status).toBe(200);
    const analyticsJson = await analyticsRes.json();
    expect(analyticsJson.data.usdInrRate).toBeNull();
    expect(analyticsJson.data.fxAvailable).toBe(false);
    expect(analyticsJson.data.valuationMetadata.fxLive).toBe(false);
    expect(analyticsJson.data.valuationMetadata.fxAvailable).toBe(false);
    expect(analyticsJson.data.valuationMetadata.fxSource).toBe("unavailable");
  });
});
