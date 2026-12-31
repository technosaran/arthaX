import { describe, it, expect, vi, beforeEach } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { NextRequest } from "next/server";
import { PGlite } from "@electric-sql/pglite";
import type { ForexQuote } from "@/utils/forexCalculations";
import {
  callPythonAfceAsgi,
  callPythonAfceFn,
} from "./helpers/pythonAfceTestBridge";

const TEST_QUOTES: Record<string, ForexQuote> = {
  "USD/INR": {
    pair: "USD/INR",
    baseCurrency: "USD",
    quoteCurrency: "INR",
    rate: 85.0,
    previousClose: 84.5,
    change: 0.5,
    changePercent: 0.59,
    lastUpdated: "2026-12-31T10:00:00.000Z",
  },
  "EUR/USD": {
    pair: "EUR/USD",
    baseCurrency: "EUR",
    quoteCurrency: "USD",
    rate: 1.1,
    previousClose: 1.09,
    change: 0.01,
    changePercent: 0.92,
    lastUpdated: "2026-12-31T10:00:00.000Z",
  },
};

describe("Forex Financial Integrity, Fee Currency & Atomic DB RPCs", () => {
  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
  });

  it("1. converts fees in explicit feeCurrency for both quoteCurrency and INR P&L and flags missing FX", async () => {
    // EUR/USD short: entry 1.12 -> exit 1.10 on 10,000 units = +200 USD gross
    // Fee = 170 INR (= 2 USD at USD/INR 85) -> net +198 USD / +16,830 INR
    const inrFeeOnEurUsd = await callPythonAfceFn<{
      feeConversionMissing: boolean;
      feeInQuote: number | null;
      feeInInr: number | null;
      pnlQuote: number;
      pnlInr: number | null;
    }>("forex_realized_pnl", {
      direction: "SHORT",
      units: 10000,
      entryRate: 1.12,
      exitRate: 1.1,
      quoteCurrency: "USD",
      fees: 170,
      feeCurrency: "INR",
      quotes: TEST_QUOTES,
    });
    expect(inrFeeOnEurUsd.feeConversionMissing).toBe(false);
    expect(inrFeeOnEurUsd.feeInQuote).toBe(2);
    expect(inrFeeOnEurUsd.feeInInr).toBe(170);
    expect(inrFeeOnEurUsd.pnlQuote).toBe(198);
    expect(inrFeeOnEurUsd.pnlInr).toBe(16830);

    // USD fee on USD/INR long: entry 84 -> exit 85 on 1,000 units = +1,000 INR gross
    // Fee = 2 USD (= 170 INR) -> net +830 INR
    const usdFeeOnUsdInr = await callPythonAfceFn<{
      feeConversionMissing: boolean;
      feeInQuote: number | null;
      feeInInr: number | null;
      pnlInr: number | null;
    }>("forex_realized_pnl", {
      direction: "LONG",
      units: 1000,
      entryRate: 84,
      exitRate: 85,
      quoteCurrency: "INR",
      fees: 2,
      feeCurrency: "USD",
      quotes: TEST_QUOTES,
    });
    expect(usdFeeOnUsdInr.feeConversionMissing).toBe(false);
    expect(usdFeeOnUsdInr.feeInQuote).toBe(170);
    expect(usdFeeOnUsdInr.feeInInr).toBe(170);
    expect(usdFeeOnUsdInr.pnlInr).toBe(830);

    // Unconvertible fee currency (CHF) fails closed with feeConversionMissing=true and pnlInr=null
    const missingFeeFx = await callPythonAfceFn<{
      feeConversionMissing: boolean;
      pnlInr: number | null;
    }>("forex_realized_pnl", {
      direction: "LONG",
      units: 1000,
      entryRate: 84,
      exitRate: 85,
      quoteCurrency: "INR",
      fees: 10,
      feeCurrency: "CHF",
      quotes: TEST_QUOTES,
    });
    expect(missingFeeFx.feeConversionMissing).toBe(true);
    expect(missingFeeFx.pnlInr).toBeNull();
  });

  it("2. aggregates mixed-currency partial exits accurately and fails closed when FX rates are unavailable", async () => {
    // Prior partial exit stored +50 USD; new exit is +4,250 INR -> converts 50 USD -> 4,250 INR => 8,500 INR
    const merged = await callPythonAfceFn<{
      ok: boolean;
      currency?: string;
      legPnl?: number;
      totalRealizedPnl?: number;
    }>("forex_combined_realized_pnl", {
      priorRealizedPnl: 50,
      priorRealizedCurrency: "USD",
      newLegPnlQuote: 50,
      newLegPnlInr: 4250,
      quoteCurrency: "USD",
      quotes: TEST_QUOTES,
    });
    expect(merged.ok).toBe(true);
    if (merged.ok) {
      expect(merged.currency).toBe("INR");
      expect(merged.legPnl).toBe(4250);
      expect(merged.totalRealizedPnl).toBe(8500);
    }

    // Prior exit in INR (+4,250 INR), new exit has no INR quote (fallback quoteCcy = CHF) -> fails closed
    const failClosed = await callPythonAfceFn<{
      ok: boolean;
      code?: string;
    }>("forex_combined_realized_pnl", {
      priorRealizedPnl: 4250,
      priorRealizedCurrency: "INR",
      newLegPnlQuote: 100,
      newLegPnlInr: null,
      quoteCurrency: "CHF",
      quotes: TEST_QUOTES,
    });
    expect(failClosed.ok).toBe(false);
    if (!failClosed.ok) {
      expect(failClosed.code).toBe("FX_CONVERSION_UNAVAILABLE");
    }
  });

  it("3. rolls back position update if trade insertion fails in fallback mode and deduplicates idempotent square-offs", async () => {
    const userId = "11111111-1111-4111-8111-111111111111";
    const posId = "22222222-2222-4222-8222-222222222222";
    const posState = {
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
      exit_rate: null as number | null,
      exit_date: null as string | null,
      realized_pnl: null as number | null,
      realized_pnl_currency: null as string | null,
      opened_at: "2026-12-15",
      updated_at: "2026-12-15T00:00:00Z",
      notes: null,
    };

    let failNextTradeInsert = true;
    let tradeInsertCount = 0;
    const seenIdemKeys = new Set<string>();

    vi.doMock("@/utils/auth", () => ({
      getAuthenticatedUser: vi.fn().mockResolvedValue({
        user: { id: userId, email: "fx@example.com" },
        userId,
        error: null,
      }),
    }));
    vi.doMock("@/utils/rateLimit", () => ({
      rateLimit: vi.fn().mockResolvedValue({ success: true, remaining: 50 }),
      checkAndSetIdempotency: vi.fn(async (key: string) => {
        if (seenIdemKeys.has(key)) return false;
        seenIdemKeys.add(key);
        return true;
      }),
      checkAndSetIdempotencyStrict: vi.fn(async (key: string) => {
        if (seenIdemKeys.has(key)) return "duplicate";
        seenIdemKeys.add(key);
        return "acquired";
      }),
      releaseIdempotency: vi.fn(async (key: string) => {
        seenIdemKeys.delete(key);
      }),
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
          quotes: TEST_QUOTES,
          cachedCount: 2,
          fetchedCount: 0,
          anyFallback: false,
        }),
      };
    });
    vi.doMock("@/lib/backend/pythonAfceClient", async () => {
      const actual = await vi.importActual<typeof import("@/lib/backend/pythonAfceClient")>(
        "@/lib/backend/pythonAfceClient"
      );
      return {
        ...actual,
        invokePythonAfce: vi.fn(async (params: { path: string; body?: Record<string, unknown>; userId?: string }) => ({
          ok: true,
          status: 200,
          data: await callPythonAfceAsgi(params.path, params.body || {}, params.userId),
          engineProvenance: "python_fastapi_afce",
          latencyMs: 1,
        })),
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
                    maybeSingle: vi.fn(async () => ({ data: { ...posState }, error: null })),
                  })),
                })),
              })),
              update: vi.fn((patch: Record<string, unknown>) => ({
                eq: vi.fn(() => ({
                  eq: vi.fn(() => {
                    Object.assign(posState, patch);
                    return {
                      select: vi.fn(() => ({
                        single: vi.fn(async () => ({ data: { ...posState }, error: null })),
                      })),
                      then: (resolve: (v: { error: null }) => void) => Promise.resolve({ error: null }).then(resolve),
                    };
                  }),
                })),
              })),
            };
          }
          if (table === "forex_trades") {
            return {
              insert: vi.fn(async () => {
                if (failNextTradeInsert) {
                  return { error: { message: "Simulated forex_trades insert constraint failure" } };
                }
                tradeInsertCount += 1;
                return { error: null };
              }),
            };
          }
          return {};
        }),
      },
    }));

    const { POST } = await import("@/app/api/v1/forex/positions/route");

    // Failed trade insertion rolls back position status/units cleanly
    const failedRes = await POST(
      new NextRequest("https://arthax.vercel.app/api/v1/forex/positions", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Origin: "https://arthax.vercel.app",
          "X-Idempotency-Key": "test-idem-1",
        },
        body: JSON.stringify({
          action: "SQUARE_OFF",
          id: posId,
          exit_rate: 85.0,
          units: 400,
          fees: 10,
          fee_currency: "INR",
        }),
      })
    );
    expect(failedRes.status).toBe(500);
    expect(posState.status).toBe("OPEN");
    expect(posState.units).toBe(1000);
    expect(posState.realized_pnl).toBeNull();
    expect(tradeInsertCount).toBe(0);

    // Valid partial exit succeeds, then duplicate idempotency key is rejected cleanly
    failNextTradeInsert = false;
    const partialReqInit = {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: "https://arthax.vercel.app",
        "X-Idempotency-Key": "test-idem-2",
      },
      body: JSON.stringify({
        action: "SQUARE_OFF",
        id: posId,
        exit_rate: 85.0,
        units: 400,
        fees: 2,
        fee_currency: "USD",
      }),
    };
    const okPartial = await POST(
      new NextRequest("https://arthax.vercel.app/api/v1/forex/positions", partialReqInit)
    );
    expect(okPartial.status).toBe(200);
    const partialJson = await okPartial.json();
    // 400 * (85 - 84) - 2*85 = 400 - 170 = 230 INR
    expect(partialJson.data.realizedPnl).toBe(230);
    expect(posState.status).toBe("OPEN");
    expect(posState.units).toBe(600);
    expect(tradeInsertCount).toBe(1);

    const dupPartial = await POST(
      new NextRequest("https://arthax.vercel.app/api/v1/forex/positions", partialReqInit)
    );
    expect(dupPartial.status).toBe(409);
    expect(tradeInsertCount).toBe(1);
  });

  it("4. enforces service_role-only execution, P&L invariants, FOR UPDATE concurrency, and backupVerify.sql across Forex atomic RPCs in PGlite", async () => {
    const db = new PGlite();
    await db.exec(`
      DO $$ BEGIN
        IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN CREATE ROLE anon; END IF;
        IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN CREATE ROLE authenticated; END IF;
        IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN CREATE ROLE service_role; END IF;
      END $$;
      DO $$ BEGIN
        IF NOT EXISTS (SELECT 1 FROM pg_publication WHERE pubname = 'supabase_realtime') THEN CREATE PUBLICATION supabase_realtime; END IF;
      END $$;
      CREATE SCHEMA IF NOT EXISTS auth;
      CREATE TABLE IF NOT EXISTS auth.users (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), email text, raw_user_meta_data jsonb DEFAULT '{}'::jsonb, email_confirmed_at timestamptz, created_at timestamptz DEFAULT now(), updated_at timestamptz DEFAULT now());
      CREATE OR REPLACE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS $$ SELECT nullif(current_setting('request.jwt.claim.sub', true), '')::uuid; $$;
      CREATE OR REPLACE FUNCTION auth.role() RETURNS text LANGUAGE sql STABLE AS $$ SELECT coalesce(nullif(current_setting('request.jwt.claim.role', true), ''), ''); $$;
      CREATE OR REPLACE FUNCTION auth.jwt() RETURNS jsonb LANGUAGE sql STABLE AS $$ SELECT coalesce(nullif(current_setting('request.jwt.claims', true), '')::jsonb, '{}'::jsonb); $$;
    `);

    const migrationsDir = path.join(process.cwd(), "supabase/migrations");
    const files = fs.readdirSync(migrationsDir).filter((f) => f.endsWith(".sql")).sort();
    for (const file of files) {
      await db.exec(fs.readFileSync(path.join(migrationsDir, file), "utf8"));
    }

    // 0. Privilege hardening: authenticated and anon must NOT hold EXECUTE privilege on Forex atomic RPCs
    const aclRes = await db.query<{
      proname: string;
      anon_exec: boolean;
      auth_exec: boolean;
      service_exec: boolean;
    }>(
      `SELECT p.proname,
              has_function_privilege('anon', p.oid, 'EXECUTE') AS anon_exec,
              has_function_privilege('authenticated', p.oid, 'EXECUTE') AS auth_exec,
              has_function_privilege('service_role', p.oid, 'EXECUTE') AS service_exec
       FROM pg_proc p
       JOIN pg_namespace n ON n.oid = p.pronamespace
       WHERE n.nspname = 'public'
         AND p.proname IN ('fn_create_forex_position_atomic', 'fn_square_off_forex_position_atomic')
       ORDER BY p.proname`
    );
    expect(aclRes.rows).toEqual([
      { proname: "fn_create_forex_position_atomic", anon_exec: false, auth_exec: false, service_exec: true },
      { proname: "fn_square_off_forex_position_atomic", anon_exec: false, auth_exec: false, service_exec: true },
    ]);

    const uid = "11111111-1111-4111-8111-111111111111";
    const otherUid = "99999999-9999-4999-8999-999999999999";

    // Direct authenticated / anon caller MUST fail with 42501 (cannot spoof P&L or bypass backend)
    await db.query(`SELECT set_config('request.jwt.claim.role', 'authenticated', false)`);
    await db.query(`SELECT set_config('request.jwt.claim.sub', $1, false)`, [uid]);
    await expect(
      db.query(
        `SELECT public.fn_create_forex_position_atomic(
          $1, 'EUR/USD', 'EUR', 'USD', 'LONG', 'SPOT', 10000, 1.08, 1.08, 25000, 'INR', 'IBKR', '2026-12-20'::date, 50, 'INR', 'Forged'
        )`,
        [uid]
      )
    ).rejects.toThrow(/service_role required|Unauthorized/i);

    await db.query(`SELECT set_config('request.jwt.claim.role', 'anon', false)`);
    await expect(
      db.query(
        `SELECT public.fn_square_off_forex_position_atomic(
          '22222222-2222-4222-8222-222222222222'::uuid, $1, 1.09, 4000, 0, 'INR', 999999, 999999, 'INR', '2026-12-25'::date, NULL, 'Anon'
        )`,
        [uid]
      )
    ).rejects.toThrow(/service_role required|Unauthorized/i);

    // Switch to trusted backend service_role
    await db.query(`SELECT set_config('request.jwt.claim.role', 'service_role', false)`);
    await db.query(`SELECT set_config('request.jwt.claim.sub', '', false)`);

    // 1. Atomic create inserts both forex_positions and ENTRY trade
    const createRes = await db.query<{ res: { success: boolean; position: { id: string } } }>(
      `SELECT public.fn_create_forex_position_atomic(
        $1, 'EUR/USD', 'EUR', 'USD', 'LONG', 'SPOT', 10000, 1.08, 1.08, 25000, 'INR', 'IBKR', '2026-12-20'::date, 50, 'INR', 'Initial'
      ) AS res`,
      [uid]
    );
    expect(createRes.rows[0].res.success).toBe(true);
    const posId = createRes.rows[0].res.position.id;

    // Authenticated direct square-off attempt on existing position MUST also fail
    await db.query(`SELECT set_config('request.jwt.claim.role', 'authenticated', false)`);
    await db.query(`SELECT set_config('request.jwt.claim.sub', $1, false)`, [uid]);
    await expect(
      db.query(
        `SELECT public.fn_square_off_forex_position_atomic(
          $1::uuid, $2, 1.09, 4000, 0, 'INR', 999999, 999999, 'INR', '2026-12-25'::date, 10000, 'Client forged PnL'
        )`,
        [posId, uid]
      )
    ).rejects.toThrow(/service_role required|Unauthorized/i);

    await db.query(`SELECT set_config('request.jwt.claim.role', 'service_role', false)`);

    // Cross-user access fails with NOT_FOUND
    const crossUserRes = await db.query<{ res: { success: boolean; code: string } }>(
      `SELECT public.fn_square_off_forex_position_atomic(
        $1::uuid, $2, 1.09, 4000, 20, 'INR', 3380, 3380, 'INR', '2026-12-25'::date, 10000, 'Cross user'
      ) AS res`,
      [posId, otherUid]
    );
    expect(crossUserRes.rows[0].res.success).toBe(false);
    expect(crossUserRes.rows[0].res.code).toBe("NOT_FOUND");

    // Same-quote mathematical mismatch fails closed inside DB lock
    await expect(
      db.query(
        `SELECT public.fn_square_off_forex_position_atomic(
          $1::uuid, $2, 1.09, 4000, 0, 'USD', 999, 999, 'USD', '2026-12-25'::date, 10000, 'Bad math'
        )`,
        [posId, uid]
      )
    ).rejects.toThrow(/Leg P&L mismatch/i);

    // 2. First partial exit (4,000 units)
    const sq1 = await db.query<{ res: { success: boolean; isPartial: boolean } }>(
      `SELECT public.fn_square_off_forex_position_atomic(
        $1::uuid, $2, 1.09, 4000, 20, 'INR', 3380, 3380, 'INR', '2026-12-25'::date, 10000, 'Partial 1'
      ) AS res`,
      [posId, uid]
    );
    expect(sq1.rows[0].res.success).toBe(true);
    expect(sq1.rows[0].res.isPartial).toBe(true);

    // 3. Stale optimistic expected_open_units (concurrent second caller still thinking 10,000 units open) is rejected
    const staleConcurrent = await db.query<{ res: { success: boolean; code: string } }>(
      `SELECT public.fn_square_off_forex_position_atomic(
        $1::uuid, $2, 1.095, 4000, 20, 'INR', 5000, 8380, 'INR', '2026-12-26'::date, 10000, 'Stale concurrent'
      ) AS res`,
      [posId, uid]
    );
    expect(staleConcurrent.rows[0].res.success).toBe(false);
    expect(staleConcurrent.rows[0].res.code).toBe("CONCURRENT_MODIFICATION");

    // 4. Second partial exit (remaining 6,000 units) closes the position
    const sq2 = await db.query<{ res: { success: boolean; isPartial: boolean } }>(
      `SELECT public.fn_square_off_forex_position_atomic(
        $1::uuid, $2, 1.10, 6000, 20, 'INR', 10180, 13560, 'INR', '2026-12-28'::date, 6000, 'Final exit'
      ) AS res`,
      [posId, uid]
    );
    expect(sq2.rows[0].res.success).toBe(true);
    expect(sq2.rows[0].res.isPartial).toBe(false);

    // 5. Concurrent third square-off on already CLOSED position fails safely with ALREADY_CLOSED
    const sq3 = await db.query<{ res: { success: boolean; code: string } }>(
      `SELECT public.fn_square_off_forex_position_atomic(
        $1::uuid, $2, 1.11, 1000, 0, 'INR', 100, 13660, 'INR', '2026-12-29'::date, NULL, 'Dup close'
      ) AS res`,
      [posId, uid]
    );
    expect(sq3.rows[0].res.success).toBe(false);
    expect(sq3.rows[0].res.code).toBe("ALREADY_CLOSED");

    const tradesCount = await db.query<{ action: string }>(
      `SELECT action FROM public.forex_trades WHERE position_id = $1::uuid ORDER BY created_at ASC`,
      [posId]
    );
    expect(tradesCount.rows.map((r) => r.action)).toEqual(["ENTRY", "PARTIAL_EXIT", "EXIT"]);

    // 6. Verify backupVerify.sql passes across all 84+ migrations
    const verifySql = fs.readFileSync(path.join(process.cwd(), "scripts/backupVerify.sql"), "utf8");
    const verifyRes = await db.exec(verifySql);
    expect(verifyRes.length).toBeGreaterThan(0);
  }, 30_000);

  it("5. fails closed on Forex writes (POST/PATCH/DELETE -> 503) in production/preview unless FOREX_WRITES_ENABLED=true", async () => {
    const userId = "11111111-1111-4111-8111-111111111111";
    const posId = "22222222-2222-4222-8222-222222222222";
    const origVercelEnv = process.env.VERCEL_ENV;
    const origArthaxEnv = process.env.ARTHAX_ENV;
    const origFlag = process.env.FOREX_WRITES_ENABLED;

    try {
      process.env.VERCEL_ENV = "production";
      process.env.ARTHAX_ENV = "production";
      delete process.env.FOREX_WRITES_ENABLED;

      vi.doMock("@/utils/auth", () => ({
        getAuthenticatedUser: vi.fn().mockResolvedValue({
          user: { id: userId, email: "fx-prod@example.com" },
          userId,
          error: null,
        }),
      }));
      vi.doMock("@/utils/rateLimit", () => ({
        rateLimit: vi.fn().mockResolvedValue({ success: true, remaining: 50 }),
        checkAndSetIdempotency: vi.fn().mockResolvedValue(true),
        checkAndSetIdempotencyStrict: vi.fn().mockResolvedValue("acquired"),
        releaseIdempotency: vi.fn().mockResolvedValue(undefined),
      }));
      vi.doMock("@/lib/backend/marketValuation", async () => {
        const actual = await vi.importActual<typeof import("@/lib/backend/marketValuation")>(
          "@/lib/backend/marketValuation"
        );
        return {
          ...actual,
          fetchBatchForexRates: vi.fn().mockResolvedValue({
            quotes: TEST_QUOTES,
            cachedCount: 2,
            fetchedCount: 0,
            anyFallback: false,
          }),
        };
      });
      vi.doMock("@/lib/backend/pythonAfceClient", async () => {
        const actual = await vi.importActual<typeof import("@/lib/backend/pythonAfceClient")>(
          "@/lib/backend/pythonAfceClient"
        );
        return {
          ...actual,
          invokePythonAfce: vi.fn(async (params: { path: string; body?: Record<string, unknown>; userId?: string }) => ({
            ok: true,
            status: 200,
            data: await callPythonAfceAsgi(params.path, params.body || {}, params.userId),
            engineProvenance: "python_fastapi_afce",
            latencyMs: 1,
          })),
        };
      });
      vi.doMock("@/utils/supabase/admin", () => ({
        supabaseAdmin: {
          from: vi.fn(() => ({
            select: vi.fn(() => ({
              eq: vi.fn(() => ({
                order: vi.fn(() => ({
                  order: vi.fn(() => ({
                    limit: vi.fn(async () => ({ data: [], error: null })),
                  })),
                })),
              })),
            })),
          })),
        },
      }));

      const { GET, POST, PATCH, DELETE } = await import("@/app/api/v1/forex/positions/route");

      const getRes = await GET(new NextRequest("https://arthax.vercel.app/api/v1/forex/positions"));
      expect(getRes.status).toBe(200);
      const getJson = await getRes.json();
      expect(getJson.data.writesEnabled).toBe(false);
      expect(getJson.data.writesDisabledReason).toContain("20261231000002");

      const postRes = await POST(
        new NextRequest("https://arthax.vercel.app/api/v1/forex/positions", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Origin: "https://arthax.vercel.app",
          },
          body: JSON.stringify({
            pair: "USD/INR",
            direction: "LONG",
            market_type: "SPOT",
            units: 1000,
            entry_rate: 84.0,
          }),
        })
      );
      expect(postRes.status).toBe(503);
      expect((await postRes.json()).error?.code).toBe("FOREX_WRITES_DISABLED");

      const patchRes = await PATCH(
        new NextRequest("https://arthax.vercel.app/api/v1/forex/positions", {
          method: "PATCH",
          headers: {
            "Content-Type": "application/json",
            Origin: "https://arthax.vercel.app",
          },
          body: JSON.stringify({ id: posId, current_rate: 85.0 }),
        })
      );
      expect(patchRes.status).toBe(503);
      expect((await patchRes.json()).error?.code).toBe("FOREX_WRITES_DISABLED");

      const delRes = await DELETE(
        new NextRequest(`https://arthax.vercel.app/api/v1/forex/positions?id=${posId}`, {
          method: "DELETE",
          headers: { Origin: "https://arthax.vercel.app" },
        })
      );
      expect(delRes.status).toBe(503);
      expect((await delRes.json()).error?.code).toBe("FOREX_WRITES_DISABLED");
    } finally {
      if (origVercelEnv === undefined) delete process.env.VERCEL_ENV;
      else process.env.VERCEL_ENV = origVercelEnv;
      if (origArthaxEnv === undefined) delete process.env.ARTHAX_ENV;
      else process.env.ARTHAX_ENV = origArthaxEnv;
      if (origFlag === undefined) delete process.env.FOREX_WRITES_ENABLED;
      else process.env.FOREX_WRITES_ENABLED = origFlag;
    }
  });
});
