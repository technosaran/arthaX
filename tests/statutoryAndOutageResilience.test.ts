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
import { calculateZerodhaCharges, resolveFnoSttSchedule } from "@/utils/fnoCalculations";
import { calculateFdMaturityTS, calculateFdPrematureWithdrawalTS } from "@/lib/engine/fixedIncomeEngine";
import { resolvePythonExecutable } from "@/utils/pythonService";
import { rateLimit, checkAndSetIdempotencyStrict, resetRateLimitRedisCooldownForTest } from "@/utils/rateLimit";
import { invalidateUserL1Cache, getTenantVersionedCache } from "@/utils/tenantCache";
import { POST as postFamilyReconcile } from "@/app/api/v1/family/reconcile/route";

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

  it("matches Indian F&O statutory STT & NSE SEBI True-to-Label exchange charges 1:1 with Python across all effective dates", () => {
    // Pre-Oct 1, 2024
    const preOpt = calculateZerodhaCharges("CE", "SELL", 100, 200, { tradeDate: "2024-09-15" });
    const preFut = calculateZerodhaCharges("FUT", "SELL", 50, 24000, { tradeDate: "2024-09-15" });
    expect(resolveFnoSttSchedule("2024-09-15").version).toBe("PRE_OCT_2024");
    expect(preOpt.exchangeCharges).toBe(9.9);
    expect(preOpt.stt).toBe(12.5);
    expect(preFut.exchangeCharges).toBe(22.8);
    expect(preFut.stt).toBe(150);

    // Oct 1, 2024 - Mar 31, 2026 (SEBI True-to-Label exchange charges + Finance (No. 2) Act 2024 STT)
    const midOpt = calculateZerodhaCharges("CE", "SELL", 100, 200, { tradeDate: "2025-06-15" });
    const midFut = calculateZerodhaCharges("FUT", "SELL", 50, 24000, { tradeDate: "2025-06-15" });
    expect(midOpt.exchangeCharges).toBe(7.01);
    expect(midOpt.stt).toBe(20);
    expect(midFut.exchangeCharges).toBe(20.76);
    expect(midFut.stt).toBe(240);

    // Round-trip contract-note parity: NIFTY 100 qty CE BUY @ 150 + SELL @ 200 on 2025-06-15
    const buyOpt = calculateZerodhaCharges("CE", "BUY", 100, 150, { tradeDate: "2025-06-15" });
    expect(buyOpt.brokerage).toBe(4.5);
    expect(buyOpt.stt).toBe(0);
    expect(buyOpt.exchangeCharges).toBe(5.25);
    expect(buyOpt.sebiCharges).toBe(0.02);
    expect(buyOpt.stampDuty).toBe(0.45);
    expect(buyOpt.gst).toBe(1.76);
    expect(buyOpt.totalCharges).toBe(11.98);

    const sellOpt = calculateZerodhaCharges("CE", "SELL", 100, 200, { tradeDate: "2025-06-15" });
    expect(sellOpt.brokerage).toBe(6);
    expect(sellOpt.totalCharges).toBe(35.38);
    expect(Math.round((buyOpt.totalCharges + sellOpt.totalCharges) * 100) / 100).toBe(47.36);

    const cappedOpt = calculateZerodhaCharges("CE", "BUY", 400, 200, { tradeDate: "2025-06-15" });
    expect(cappedOpt.brokerage).toBe(20);

    // Apr 1, 2026+ (Finance Act 2026 STT + SEBI True-to-Label exchange charges)
    const curFut = calculateZerodhaCharges("FUT", "SELL", 50, 24000, { tradeDate: "2026-06-15" });
    expect(curFut.exchangeCharges).toBe(20.76);
    expect(curFut.stt).toBe(600);
    expect(curFut.sebiCharges).toBe(1.2);
    expect(curFut.gst).toBe(7.55);
    expect(curFut.totalCharges).toBe(649.51);
  });

  it("matches Indian bank FD cumulative vs non-cumulative payout schedules & premature penalty 1:1 with Python", () => {
    const cum = calculateFdMaturityTS(1_000_000, 7.25, 1095, 4, null, 0, "CUMULATIVE");
    const monthly = calculateFdMaturityTS(1_000_000, 7.25, 1095, 4, null, 0, "MONTHLY_PAYOUT");
    const quarterly = calculateFdMaturityTS(1_000_000, 7.25, 1095, 4, null, 0, "QUARTERLY_PAYOUT");

    expect(cum.compounding_applied).toBe(true);
    expect(cum.maturity_value).toBe(1240546.99);
    expect(monthly.compounding_applied).toBe(false);
    expect(monthly.periodic_payout_amount).toBe(6041.67);
    expect(monthly.maturity_value).toBe(1_000_000);
    expect(quarterly.periodic_payout_amount).toBe(18125);

    const prem = calculateFdPrematureWithdrawalTS({
      principal: 1_000_000,
      contractedRatePct: 7.25,
      penaltyPct: 1.0,
      elapsedDays: 365,
      totalTenureDays: 1095,
      compoundingFrequency: 4,
    });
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
          then: (resolve: (v: unknown) => void) =>
            Promise.resolve({ data: [{ id: "m1", name: "Spouse", phone: "9876543210" }], error: null }).then(resolve),
        };
      }
      return {
        select: vi.fn().mockReturnThis(),
        eq: vi.fn().mockReturnThis(),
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

    const req = new NextRequest("http://localhost:3000/api/v1/family/reconcile", {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: "http://localhost:3000" },
      body: JSON.stringify({}),
    });
    const res = await postFamilyReconcile(req);
    expect(res.status).toBe(500);
  });

  it("matches unrounded TS FD premature penalty parity and preserves failClosed behavior on NOPERM Redis tokens", async () => {
    resetRateLimitRedisCooldownForTest();

    const prem = calculateFdPrematureWithdrawalTS({
      principal: 100000.55,
      contractedRatePct: 7.25,
      penaltyPct: 1.0,
      elapsedDays: 180,
      totalTenureDays: 365,
      compoundingFrequency: 4,
    });
    expect(prem.effective_rate_pct).toBe(6.25);
    expect(prem.penalty_foregone_interest).toBeGreaterThan(480);

    // Invalid negative / NaN / Infinity inputs do not return NaN or negative interest
    const badFd = calculateFdMaturityTS(Number.NaN, 7.25, 365);
    expect(badFd.maturity_value).toBe(0);
    expect(badFd.interest_earned).toBe(0);
    const negFd = calculateFdMaturityTS(-5000, 7.25, 365);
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
