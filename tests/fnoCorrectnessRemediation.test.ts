import { describe, it, expect, vi, beforeEach } from "vitest";
import { NextRequest } from "next/server";
import { PGlite } from "@electric-sql/pglite";
import fs from "fs";
import path from "path";
import {
  mapPythonFnoPortfolioToCamel,
  mapPythonNextExitToCamel,
} from "@/lib/backend/fnoMapper";
import { callPythonAfceFn } from "./helpers/pythonAfceTestBridge";

const mockAuthUser = vi.fn();
const mockInvalidateCaches = vi.fn();
const mockVerifyAccount = vi.fn();

const { mockSupabaseFrom, mockSupabaseRpc } = vi.hoisted(() => ({
  mockSupabaseFrom: vi.fn(),
  mockSupabaseRpc: vi.fn(),
}));

vi.mock("@/utils/auth", () => ({
  getAuthenticatedUser: (...args: unknown[]) => mockAuthUser(...args),
}));

vi.mock("@/utils/rateLimit", () => ({
  rateLimit: vi.fn(async () => ({ success: true, remaining: 50, limit: 60, reset: 0 })),
}));

vi.mock("@/lib/backend/cacheInvalidation", () => ({
  invalidateUserCaches: (...args: unknown[]) => mockInvalidateCaches(...args),
}));

vi.mock("@/lib/backend/accountOwnership", () => ({
  verifyUserAccountOwnership: (...args: unknown[]) => mockVerifyAccount(...args),
}));

vi.mock("@/lib/backend/pythonAfceClient", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/backend/pythonAfceClient")>();
  const { invokePythonAfceViaTestBridge } = await import("./helpers/pythonAfceTestBridge");
  return {
    ...actual,
    invokePythonAfce: invokePythonAfceViaTestBridge,
  };
});

vi.mock("@/utils/supabase/admin", () => ({
  supabaseAdmin: {
    from: mockSupabaseFrom,
    rpc: mockSupabaseRpc,
  },
}));

describe("Section 1 — F&O Financial Correctness Remediation", () => {
  const userId = "11111111-1111-4111-8111-111111111111";

  beforeEach(() => {
    vi.clearAllMocks();
    mockAuthUser.mockResolvedValue({ user: { id: userId }, userId, error: null });
    mockVerifyAccount.mockResolvedValue({ valid: true });
    mockInvalidateCaches.mockResolvedValue(undefined);
  });

  it("removes hardcoded Greeks and ₹1.1L/lot margin assumptions across portfolio valuation", async () => {
    const resRaw = await callPythonAfceFn<Record<string, unknown>>("fno_evaluate", {
      positions: [
        {
          id: "pos-short-ce",
          symbol: "NIFTY",
          instrument_type: "CE",
          strike_price: 24500,
          expiry_date: "2027-01-28",
          side: "SELL",
          lot_size: 25,
          lots: 2,
          quantity: 50,
          avg_price: 120,
          ltp: 90,
          status: "OPEN",
        },
        {
          id: "pos-long-pe",
          symbol: "NIFTY",
          instrument_type: "PE",
          strike_price: 23500,
          expiry_date: "2027-01-28",
          side: "BUY",
          lot_size: 25,
          lots: 1,
          quantity: 25,
          avg_price: 80,
          ltp: null, // missing LTP
          status: "OPEN",
        },
      ],
      valuation_date: "2026-12-17",
    });
    const res = mapPythonFnoPortfolioToCamel(resRaw);

    // Short CE has NO broker/user margin -> never fabricates 2 * 110000 = 220000
    const shortCe = res.positions.find((p) => p.positionId === "pos-short-ce")!;
    expect(shortCe.capitalDeployed).toBeNull();
    expect(shortCe.marginSource).toBe("UNAVAILABLE");
    expect(shortCe.marginVerified).toBe(false);
    expect(shortCe.pnlPercent).toBeNull();
    expect(shortCe.unrealizedPnl).toBe(1500);
    // Missing spot & IV -> theoretical Greeks fail closed with null instead of hardcoded 0.5 / -12 / 8
    expect(shortCe.theoreticalGreeks.status).toBe("INCOMPLETE_MARKET_DATA");
    expect(shortCe.theoreticalGreeks.delta).toBeNull();
    expect(shortCe.theoreticalGreeks.thetaPerDay).toBeNull();
    expect(shortCe.theoreticalGreeks.vegaPer1Pct).toBeNull();

    // Long PE without LTP -> MTM fails closed instead of pretending LTP = avg_price (0 P&L)
    const longPe = res.positions.find((p) => p.positionId === "pos-long-pe")!;
    expect(longPe.mtmStatus).toBe("UNAVAILABLE_LTP");
    expect(longPe.unrealizedPnl).toBeNull();
    // Long option premium paid is exact (80 * 25 = 2000)
    expect(longPe.capitalDeployed).toBe(2000);
    expect(longPe.marginSource).toBe("PREMIUM_PAID");

    expect(res.summary.marginStatus).toBe("PARTIAL");
    expect(res.summary.verifiedCapitalDeployed).toBe(2000);
    expect(res.summary.totalCapitalDeployed).toBeNull();
    expect(res.summary.unverifiedMarginPositionsCount).toBe(1);
    expect(res.summary.unrealizedPnlStatus).toBe("PARTIAL");
    expect(res.summary.knownUnrealizedPnL).toBe(1500);
    expect(res.summary.totalUnrealizedPnL).toBeNull();
    expect(res.summary.theoreticalBsmGreeks.available).toBe(false);
    expect(res.summary.theoreticalBsmGreeks.netDelta).toBeNull();
  });

  it("uses broker-reported or user-supplied margin and distinguishes theoretical BSM vs broker Greeks", async () => {
    const expiry = "2027-01-28";
    const valuationDate = "2026-12-17";
    const days = 42;
    const expectedBsm = await callPythonAfceFn<{ theoretical_price: number; delta: number }>("fno_greeks", {
      spot: 24000,
      strike: 24000,
      time_to_expiry_years: days / 365,
      risk_free_rate: 0.065,
      volatility: 0.18,
      option_type: "CE",
    });

    const res = mapPythonFnoPortfolioToCamel(
      await callPythonAfceFn<Record<string, unknown>>("fno_evaluate", {
        positions: [
          {
            id: "pos-1",
            symbol: "NIFTY",
            instrument_type: "CE",
            strike_price: 24000,
            expiry_date: expiry,
            side: "SELL",
            lot_size: 25,
            lots: 2,
            quantity: 50,
            avg_price: 220,
            ltp: expectedBsm.theoretical_price,
            status: "OPEN",
            broker_margin: 185400,
            margin_source: "BROKER_REPORTED",
            underlying_spot: 24000,
            implied_volatility: 0.18,
            broker_greeks: {
              delta: 0.54,
              gamma: 0.0011,
              theta_per_day: -14.2,
              vega_per_1pct: 9.5,
              rho: 3.8,
              source: "ZERODHA_KITE",
            },
          },
        ],
        valuation_date: valuationDate,
      })
    );

    const p = res.positions[0];
    expect(p.capitalDeployed).toBe(185400);
    expect(p.marginSource).toBe("BROKER_REPORTED");
    expect(p.marginVerified).toBe(true);
    expect(p.theoreticalGreeks.status).toBe("COMPUTED");
    expect(p.theoreticalGreeks.delta).toBeCloseTo(-50 * expectedBsm.delta, 2);
    expect(p.brokerGreeks.status).toBe("REPORTED");
    expect(p.brokerGreeks.delta).toBe(-27);
    expect(p.brokerGreeks.delta).not.toBe(p.theoreticalGreeks.delta);

    expect(res.summary.marginStatus).toBe("VERIFIED");
    expect(res.summary.totalCapitalDeployed).toBe(185400);
    expect(res.summary.brokerMarginTotal).toBe(185400);
    expect(res.summary.theoreticalBsmGreeks.available).toBe(true);
    expect(res.summary.brokerReportedGreeks.available).toBe(true);
    expect(res.summary.brokerReportedGreeks.sources).toEqual(["ZERODHA_KITE"]);
  });

  it("reconciles realized P&L across partial exits, multiple entries (FIFO & weighted average), and deduplicates execution_id", async () => {
    const executions = [
      {
        execution_id: "ex-1",
        position_id: "pos-1",
        action: "ENTRY",
        side: "BUY" as const,
        quantity: 50,
        price: 100,
        brokerage: 20,
        executed_at: "2026-12-10T09:30:00Z",
      },
      {
        execution_id: "ex-1", // duplicate replay must be ignored
        position_id: "pos-1",
        action: "ENTRY",
        side: "BUY" as const,
        quantity: 50,
        price: 100,
        brokerage: 20,
        executed_at: "2026-12-10T09:30:00Z",
      },
      {
        execution_id: "ex-2",
        position_id: "pos-1",
        action: "ADD",
        side: "BUY" as const,
        quantity: 50,
        price: 140,
        brokerage: 20,
        executed_at: "2026-12-11T10:00:00Z",
      },
      {
        execution_id: "ex-3",
        position_id: "pos-1",
        action: "PARTIAL_EXIT",
        side: "SELL" as const,
        quantity: 25,
        price: 160,
        brokerage: 20,
        executed_at: "2026-12-12T11:00:00Z",
      },
      {
        execution_id: "ex-4",
        position_id: "pos-1",
        action: "PARTIAL_EXIT",
        side: "SELL" as const,
        quantity: 50,
        price: 180,
        brokerage: 20,
        executed_at: "2026-12-13T14:00:00Z",
      },
    ];

    const fifoRaw = await callPythonAfceFn<Record<string, unknown>>("fno_reconcile", {
      position_id: "pos-1",
      position_side: "BUY",
      instrument_type: "CE",
      executions,
      cost_method: "FIFO",
    });

    expect(fifoRaw.duplicate_execution_count).toBe(1);
    expect(fifoRaw.duplicate_execution_ids).toEqual(["ex-1"]);
    expect(fifoRaw.open_quantity).toBe(25);
    expect(fifoRaw.closed_quantity).toBe(75);
    expect(fifoRaw.status).toBe("OPEN");
    expect(fifoRaw.avg_entry_price).toBe(140);
    expect(Number(fifoRaw.gross_realized_pnl)).toBe(4500);
    expect(Number(fifoRaw.net_realized_pnl)).toBe(4430);
    expect(Number(fifoRaw.remaining_unallocated_entry_charges)).toBe(10);

    const wavgRaw = await callPythonAfceFn<Record<string, unknown>>("fno_reconcile", {
      position_id: "pos-1",
      position_side: "BUY",
      instrument_type: "CE",
      executions,
      cost_method: "WEIGHTED_AVERAGE",
    });
    expect(wavgRaw.avg_entry_price).toBe(120);
    expect(Number(wavgRaw.gross_realized_pnl)).toBe(4000);
    expect(wavgRaw.open_quantity).toBe(25);

    const nextExit = mapPythonNextExitToCamel(
      await callPythonAfceFn<Record<string, unknown>>("fno_next_exit", {
        position: {
          id: "pos-1",
          instrument_type: "CE",
          side: "BUY",
          quantity: 25,
          original_quantity: 100,
          closed_quantity: 75,
          avg_price: 120,
        },
        existing_executions: executions,
        exit_quantity: 25,
        exit_price: 200,
        execution_id: "ex-3",
      })
    );
    expect(nextExit.isDuplicateExecutionId).toBe(true);
  });

  it("supports Python F&O portfolio_valuation & execution_reconciliation parity", async () => {
    const pv = mapPythonFnoPortfolioToCamel(
      await callPythonAfceFn<Record<string, unknown>>("fno_evaluate", {
        positions: [
          {
            id: "p1",
            symbol: "NIFTY",
            instrument_type: "FUT",
            expiry_date: "2027-01-28",
            side: "SELL",
            lot_size: 25,
            lots: 1,
            quantity: 25,
            avg_price: 24000,
            ltp: 23900,
            status: "OPEN",
          },
        ],
        valuation_date: "2026-12-17",
      })
    );
    expect(pv.summary.marginStatus).toBe("UNAVAILABLE");
    expect(pv.summary.totalCapitalDeployed).toBeNull();
    expect(pv.summary.totalUnrealizedPnL).toBe(2500);
  });

  it("supports partial exits and execution_id deduplication in /api/v1/fno/positions PUT", async () => {
    const posId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    const openPos = {
      id: posId,
      user_id: userId,
      symbol: "NIFTY",
      instrument_type: "CE",
      strike_price: 24000,
      expiry_date: "2027-01-28",
      side: "BUY",
      product: "NRML",
      lot_size: 25,
      lots: 2,
      quantity: 50,
      original_quantity: 50,
      closed_quantity: 0,
      avg_price: 120,
      ltp: 150,
      status: "OPEN",
      realized_pnl: 0,
    };

    mockSupabaseFrom.mockImplementation((table: string) => {
      if (table === "fno_positions") {
        return {
          select: () => ({
            eq: () => ({
              eq: () => ({
                single: async () => ({ data: openPos, error: null }),
              }),
            }),
          }),
        };
      }
      if (table === "fno_executions" || table === "fno_trades") {
        return {
          select: () => ({
            eq: () => ({
              eq: () => ({
                order: async () => ({ data: [], error: null }),
              }),
            }),
          }),
        };
      }
      return {};
    });

    mockSupabaseRpc.mockResolvedValueOnce({
      data: {
        success: true,
        deduplicated: false,
        position: { ...openPos, quantity: 25, lots: 1, closed_quantity: 25, realized_pnl: 1460 },
        execution: { execution_id: "exec-part-1", quantity: 25, price: 180 },
      },
      error: null,
    });

    const { PUT } = await import("@/app/api/v1/fno/positions/route");
    const req = new NextRequest("https://arthax.vercel.app/api/v1/fno/positions", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        action: "PARTIAL_EXIT",
        id: posId,
        quantity: 25,
        exit_price: 180,
        execution_id: "exec-part-1",
      }),
    });

    const res = await PUT(req);
    const json = await res.json();
    expect(res.status).toBe(200);
    expect(json.success).toBe(true);
    expect(json.data.action).toBe("PARTIAL_EXIT");
    expect(json.data.remainingQuantity).toBe(25);
    expect(json.data.grossPnL).toBe(1500);
    expect(json.data.realizedPnL).toBeLessThan(1500);
    expect(mockSupabaseRpc).toHaveBeenCalledWith(
      "fn_record_fno_execution_atomic",
      expect.objectContaining({
        p_position_id: posId,
        p_execution_id: "exec-part-1",
        p_action: "PARTIAL_EXIT",
        p_quantity: 25,
      })
    );
  });

  it("executes 20261217000001_fno_correctness_executions_and_margin.sql in PGlite with idempotent execution dedup & partial exits", async () => {
    const db = new PGlite();
    try {
      await db.exec(`
        DO $$ BEGIN
          IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN CREATE ROLE anon; END IF;
          IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN CREATE ROLE authenticated; END IF;
          IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN CREATE ROLE service_role; END IF;
        END $$;
        CREATE SCHEMA IF NOT EXISTS auth;
        CREATE OR REPLACE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS $$
          SELECT nullif(current_setting('request.jwt.claim.sub', true), '')::uuid;
        $$;
        CREATE OR REPLACE FUNCTION auth.role() RETURNS text LANGUAGE sql STABLE AS $$
          SELECT coalesce(nullif(current_setting('request.jwt.claim.role', true), ''), '');
        $$;
        CREATE OR REPLACE FUNCTION public.fn_get_caller_role() RETURNS text LANGUAGE sql STABLE AS $$
          SELECT coalesce(nullif(current_setting('request.jwt.claim.role', true), ''), 'anon');
        $$;
        CREATE TABLE IF NOT EXISTS public.accounts (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), user_id text NOT NULL);
      `);

      const baseMigration = fs.readFileSync(
        path.join(process.cwd(), "supabase/migrations/20261114000003_create_fno_tracker.sql"),
        "utf8"
      );
      await db.exec(baseMigration);

      const newMigration = fs.readFileSync(
        path.join(process.cwd(), "supabase/migrations/20261217000001_fno_correctness_executions_and_margin.sql"),
        "utf8"
      );
      await db.exec(newMigration);

      await db.query(`SELECT set_config('request.jwt.claim.role', 'service_role', false)`);
      const posId = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
      await db.query(
        `INSERT INTO public.fno_positions (id, user_id, symbol, instrument_type, strike_price, expiry_date, side, lot_size, lots, quantity, avg_price, status)
         VALUES ($1, $2, 'NIFTY', 'CE', 24000, '2027-01-28', 'BUY', 25, 2, 50, 120, 'OPEN')`,
        [posId, userId]
      );

      // 1. Partial exit 25 of 50
      const partialRes = await db.query<{ res: { success: boolean; deduplicated: boolean; position: { quantity: number; status: string; closed_quantity: number; realized_pnl: number } } }>(
        `SELECT public.fn_record_fno_execution_atomic($1::uuid, $2, 'exec-dup-1', 'PARTIAL_EXIT', 'SELL', 25, 160, 20, 1, 0.1, 0, 3.8, 1.2, 5, 1000, 968.90) AS res`,
        [posId, userId]
      );
      expect(partialRes.rows[0].res.success).toBe(true);
      expect(partialRes.rows[0].res.deduplicated).toBe(false);
      expect(partialRes.rows[0].res.position.status).toBe("OPEN");
      expect(Number(partialRes.rows[0].res.position.quantity)).toBe(25);
      expect(Number(partialRes.rows[0].res.position.closed_quantity)).toBe(25);

      // 2. Duplicate replay with same execution_id must deduplicate without double-reducing quantity or double-booking P&L
      const replayRes = await db.query<{ res: { success: boolean; deduplicated: boolean; position: { quantity: number; realized_pnl: number } } }>(
        `SELECT public.fn_record_fno_execution_atomic($1::uuid, $2, 'exec-dup-1', 'PARTIAL_EXIT', 'SELL', 25, 160, 20, 1, 0.1, 0, 3.8, 1.2, 5, 1000, 968.90) AS res`,
        [posId, userId]
      );
      expect(replayRes.rows[0].res.success).toBe(true);
      expect(replayRes.rows[0].res.deduplicated).toBe(true);
      expect(Number(replayRes.rows[0].res.position.quantity)).toBe(25);

      // 3. Final exit remaining 25 closes the position cleanly
      const finalRes = await db.query<{ res: { success: boolean; position: { status: string; closed_quantity: number; realized_pnl: number } } }>(
        `SELECT public.fn_record_fno_execution_atomic($1::uuid, $2, 'exec-final-2', 'EXIT', 'SELL', 25, 180, 20, 1, 0.1, 0, 3.8, 1.2, 5, 1500, 1468.90) AS res`,
        [posId, userId]
      );
      expect(finalRes.rows[0].res.success).toBe(true);
      expect(finalRes.rows[0].res.position.status).toBe("CLOSED");
      expect(Number(finalRes.rows[0].res.position.closed_quantity)).toBe(50);
      expect(Number(finalRes.rows[0].res.position.realized_pnl)).toBeCloseTo(2437.8, 2);

      const execCount = await db.query<{ cnt: number }>(
        `SELECT count(*)::int AS cnt FROM public.fno_executions WHERE position_id = $1`,
        [posId]
      );
      expect(execCount.rows[0].cnt).toBe(2);
    } finally {
      await db.close();
    }
  }, 30000);
});
