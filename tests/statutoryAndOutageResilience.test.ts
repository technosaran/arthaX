import { describe, it, expect, vi, beforeEach } from "vitest";
import { NextRequest } from "next/server";

const mocks = vi.hoisted(() => ({
  getAuthenticatedUser: vi.fn(),
  redisIncr: vi.fn(),
  redisExpire: vi.fn(),
  redisSet: vi.fn(),
  redisEval: vi.fn(),
  from: vi.fn(),
}));

vi.mock("@/utils/supabase/admin", () => ({
  supabaseAdmin: {
    from: mocks.from,
  },
}));

vi.mock("@/utils/redis", () => ({
  isRedisConfigured: true,
  redis: {
    incr: mocks.redisIncr,
    expire: mocks.redisExpire,
    set: mocks.redisSet,
    eval: mocks.redisEval,
    get: vi.fn().mockRejectedValue(new Error("ECONNRESET Redis unavailable")),
    del: vi.fn().mockRejectedValue(new Error("ECONNRESET Redis unavailable")),
  },
  getCachedData: vi.fn().mockResolvedValue(null),
  setCachedData: vi.fn().mockResolvedValue(undefined),
  invalidateCachedData: vi.fn().mockResolvedValue(undefined),
  CACHE_KEYS: { SETTINGS: "settings", ZERODHA: "zerodha", TELEGRAM: "telegram", GOALS: "goals" },
  getUserCacheKey: (uid: string, key: string) => `arthax:cache:${uid}:${key}`,
}));

import { execFileSync } from "node:child_process";
import { mapPythonChargesToCamel } from "@/lib/backend/fnoMapper";
import { callPythonAfceFn } from "./helpers/pythonAfceTestBridge";
import { resolvePythonExecutable } from "@/utils/pythonService";
import { rateLimit, checkAndSetIdempotencyStrict, resetRateLimitRedisCooldownForTest } from "@/utils/rateLimit";
import { invalidateUserL1Cache, getTenantVersionedCache } from "@/utils/tenantCache";
import { GET as getFamily } from "@/app/api/v1/family/route";

vi.mock("@/utils/auth", () => ({
  getAuthenticatedUser: mocks.getAuthenticatedUser,
}));

describe("Statutory Reference Validation Parity & Outage Resilience", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.getAuthenticatedUser.mockResolvedValue({
      user: { id: "11111111-1111-4111-8111-111111111111" },
      userId: "11111111-1111-4111-8111-111111111111",
      error: null,
    });
  });

  it("matches Indian F&O statutory STT & NSE SEBI True-to-Label exchange charges via Python AFCE across all effective dates", async () => {
    const pyCharges = async (
      instrument_type: string,
      side: string,
      quantity: number,
      price: number,
      trade_date: string
    ) =>
      mapPythonChargesToCamel(
        await callPythonAfceFn<Record<string, unknown>>("fno_charges", {
          instrument_type,
          side,
          quantity,
          price,
          trade_date,
        })
      );

    // Pre-Oct 1, 2024
    const preOpt = await pyCharges("CE", "SELL", 100, 200, "2024-09-15");
    const preFut = await pyCharges("FUT", "SELL", 50, 24000, "2024-09-15");
    const preSched = await callPythonAfceFn<{ version: string }>("fno_stt_schedule", { trade_date: "2024-09-15" });
    expect(preSched.version).toBe("PRE_OCT_2024");
    expect(preOpt.exchangeCharges).toBe(9.9);
    expect(preOpt.stt).toBe(12.5);
    expect(preFut.exchangeCharges).toBe(22.8);
    expect(preFut.stt).toBe(150);

    // Oct 1, 2024 - Mar 31, 2026 (SEBI True-to-Label exchange charges + Finance (No. 2) Act 2024 STT)
    const midOpt = await pyCharges("CE", "SELL", 100, 200, "2025-06-15");
    const midFut = await pyCharges("FUT", "SELL", 50, 24000, "2025-06-15");
    expect(midOpt.exchangeCharges).toBe(7.01);
    expect(midOpt.stt).toBe(20);
    expect(midFut.exchangeCharges).toBe(20.76);
    expect(midFut.stt).toBe(240);

    // Round-trip contract-note parity: NIFTY 100 qty CE BUY @ 150 + SELL @ 200 on 2025-06-15
    const buyOpt = await pyCharges("CE", "BUY", 100, 150, "2025-06-15");
    expect(buyOpt.brokerage).toBe(4.5);
    expect(buyOpt.stt).toBe(0);
    expect(buyOpt.exchangeCharges).toBe(5.25);
    expect(buyOpt.sebiCharges).toBe(0.02);
    expect(buyOpt.stampDuty).toBe(0.45);
    expect(buyOpt.gst).toBe(1.76);
    expect(buyOpt.totalCharges).toBe(11.98);

    const sellOpt = await pyCharges("CE", "SELL", 100, 200, "2025-06-15");
    expect(sellOpt.brokerage).toBe(6);
    expect(sellOpt.totalCharges).toBe(35.38);
    expect(Math.round((buyOpt.totalCharges + sellOpt.totalCharges) * 100) / 100).toBe(47.36);

    const cappedOpt = await pyCharges("CE", "BUY", 400, 200, "2025-06-15");
    expect(cappedOpt.brokerage).toBe(20);

    // Apr 1, 2026+ (Finance Act 2026 STT + SEBI True-to-Label exchange charges)
    const curFut = await pyCharges("FUT", "SELL", 50, 24000, "2026-06-15");
    expect(curFut.exchangeCharges).toBe(20.76);
    expect(curFut.stt).toBe(600);
    expect(curFut.sebiCharges).toBe(1.2);
    expect(curFut.gst).toBe(7.55);
    expect(curFut.totalCharges).toBe(649.51);
  });

  it("matches Indian bank FD cumulative vs non-cumulative payout schedules & premature penalty in Python AFCE", async () => {
    const [cum, monthly, quarterly, prem] = await Promise.all([
      callPythonAfceFn<{ compounding_applied: boolean; maturity_value: number }>("fd_maturity", {
        principal: 1_000_000, annual_rate_pct: 7.25, tenure_days: 1095, compounding_frequency: 4, payout_method: "CUMULATIVE",
      }),
      callPythonAfceFn<{ compounding_applied: boolean; periodic_payout_amount: number; maturity_value: number }>("fd_maturity", {
        principal: 1_000_000, annual_rate_pct: 7.25, tenure_days: 1095, compounding_frequency: 4, payout_method: "MONTHLY_PAYOUT",
      }),
      callPythonAfceFn<{ periodic_payout_amount: number }>("fd_maturity", {
        principal: 1_000_000, annual_rate_pct: 7.25, tenure_days: 1095, compounding_frequency: 4, payout_method: "QUARTERLY_PAYOUT",
      }),
      callPythonAfceFn<{ effective_rate_pct: number; premature_value: number }>("fd_premature", {
        principal: 1_000_000,
        contracted_rate_pct: 7.25,
        penalty_pct: 1.0,
        elapsed_days: 365,
        total_tenure_days: 1095,
        compounding_frequency: 4,
      }),
    ]);

    expect(cum.compounding_applied).toBe(true);
    expect(cum.maturity_value).toBe(1240546.99);
    expect(monthly.compounding_applied).toBe(false);
    expect(monthly.periodic_payout_amount).toBe(6041.67);
    expect(monthly.maturity_value).toBe(1_000_000);
    expect(quarterly.periodic_payout_amount).toBe(18125);

    expect(prem.effective_rate_pct).toBe(6.25);
    expect(prem.premature_value).toBe(1063980.16);
  });

  it("computes DEMERGER + DEMERGER_IN & MERGER_OUT/MERGER_IN corporate action cost carryover in Python", () => {
    const pyExe = resolvePythonExecutable();
    expect(pyExe).toBeTruthy();
    const txs = [
      { symbol: "OLD_CO", type: "BUY", quantity: 100, price: 500, amount: 50000, transaction_date: "2022-05-01" },
      { symbol: "OLD_CO", type: "MERGER_OUT", quantity: 100, transaction_date: "2025-01-15" },
      { symbol: "NEW_CO", type: "MERGER_IN", quantity: 50, price: 1000, amount: 50000, transaction_date: "2025-01-15" },
      { symbol: "NEW_CO", type: "SELL", quantity: 50, price: 1400, amount: 70000, transaction_date: "2025-07-01" },
    ];
    const payload = {
      holdings: [],
      transactions: txs,
      current_valuation: 0,
      valuation_date: "2026-12-21",
    };
    const out = JSON.parse(
      execFileSync(
        pyExe!,
        ["-c", "import json,sys; from calculation_engine.modules.portfolio_engine import PortfolioEngine; print(json.dumps(PortfolioEngine().calculate(json.loads(sys.stdin.read()))))"],
        { input: JSON.stringify(payload), encoding: "utf8" }
      )
    ) as { realized_pnl: string; realized_pnl_incomplete: boolean };
    expect(Number(out.realized_pnl)).toBe(20000);
    expect(out.realized_pnl_incomplete).toBe(false);
  });

  it("fails closed when Redis is unreachable on failClosed rateLimit, idempotency, and protected mutation routes", async () => {
    mocks.redisEval.mockRejectedValue(new Error("Redis connection timed out"));
    mocks.redisIncr.mockRejectedValue(new Error("Redis connection timed out"));
    mocks.redisSet.mockRejectedValue(new Error("Redis connection timed out"));
    mocks.from.mockImplementation((table: string) => {
      if (table === "family_members") {
        return {
          select: vi.fn().mockReturnThis(),
          eq: vi.fn().mockReturnThis(),
          order: vi.fn().mockReturnThis(),
          then: (resolve: (v: unknown) => void) =>
            Promise.resolve({ data: [{ id: "m1", name: "Spouse", phone: "9876543210" }], error: null }).then(resolve),
        };
      }
      return {
        select: vi.fn().mockReturnThis(),
        eq: vi.fn().mockReturnThis(),
        or: vi.fn().mockReturnThis(),
        order: vi.fn().mockReturnThis(),
        range: vi.fn().mockReturnThis(),
        limit: vi.fn().mockReturnThis(),
        in: vi.fn().mockReturnThis(),
        maybeSingle: vi.fn().mockResolvedValue({ data: null, error: { message: "db error" } }),
        then: (resolve: (v: unknown) => void) => Promise.resolve({ data: null, error: { message: "db error" } }).then(resolve),
      };
    });

    const rl = await rateLimit("outage_test_key", 10, 60, { failClosed: true, enforceInTest: true });
    expect(rl.success).toBe(false);
    expect(rl.backend).toBe("fail_closed");

    const idem = await checkAndSetIdempotencyStrict("outage_idem_key", 60, {
      failClosed: true,
      enforceInTest: true,
    });
    expect(idem).toBe("unavailable");

    const req = new NextRequest("http://localhost:3000/api/v1/family", {
      method: "GET",
    });
    const res = await getFamily(req);
    expect(res.status).toBe(500);
  });

  it("matches Python FD premature penalty parity and preserves failClosed behavior on NOPERM Redis tokens", async () => {
    resetRateLimitRedisCooldownForTest();

    const prem = await callPythonAfceFn<{ effective_rate_pct: number; penalty_foregone_interest: number }>("fd_premature", {
      principal: 100000.55,
      contracted_rate_pct: 7.25,
      penalty_pct: 1.0,
      elapsed_days: 180,
      total_tenure_days: 365,
      compounding_frequency: 4,
    });
    expect(prem.effective_rate_pct).toBe(6.25);
    expect(prem.penalty_foregone_interest).toBeGreaterThan(480);

    // Invalid negative / non-finite inputs do not return NaN or negative interest
    await expect(
      callPythonAfceFn("fd_maturity", { principal: "not-a-number", annual_rate_pct: 7.25, tenure_days: 365 })
    ).rejects.toThrow();
    const negFd = await callPythonAfceFn<{ maturity_value: number }>("fd_maturity", {
      principal: -5000,
      annual_rate_pct: 7.25,
      tenure_days: 365,
    });
    expect(negFd.maturity_value).toBe(0);

    // Simulate read-only Upstash NOPERM token on normal vs failClosed routes
    mocks.redisEval.mockRejectedValue(new Error("NOPERM this user has no permissions to run the 'eval' command"));

    const firstOpen = await rateLimit("noperm_open_1", 10, 60);
    expect(firstOpen.success).toBe(true);
    expect(firstOpen.backend).toBe("memory");

    const callsAfterFirst = mocks.redisEval.mock.calls.length;
    const secondOpen = await rateLimit("noperm_open_2", 10, 60);
    expect(secondOpen.success).toBe(true);
    expect(secondOpen.backend).toBe("memory");
    // Cooldown skips redundant NOPERM Redis round-trip for non-fail-closed routes
    expect(mocks.redisEval.mock.calls.length).toBe(callsAfterFirst);

    // Critical failClosed routes NEVER downgrade to in-memory during NOPERM cooldown
    const failClosedRes = await rateLimit("noperm_critical", 10, 60, { failClosed: true, enforceInTest: true });
    expect(failClosedRes.success).toBe(false);
    expect(failClosedRes.backend).toBe("fail_closed");

    resetRateLimitRedisCooldownForTest();
  });

  it("enforces tenant-scoped cache key construction and safe L1 invalidation on getTenantVersionedCache", async () => {
    mocks.redisEval.mockReset();
    const resA = await getTenantVersionedCache("tenant-alpha", "loans", "list", { bypassCache: false });
    const resB = await getTenantVersionedCache("tenant-beta", "loans", "list", { bypassCache: false });
    expect(resA.cacheKey).toContain("tenant-alpha");
    expect(resB.cacheKey).toContain("tenant-beta");
    expect(resA.cacheKey).not.toBe(resB.cacheKey);
    invalidateUserL1Cache("tenant-alpha");
  });
});
