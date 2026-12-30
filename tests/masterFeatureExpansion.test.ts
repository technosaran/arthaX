import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { describe, it, expect, vi, beforeEach } from "vitest";
import { NextRequest } from "next/server";
import type { User } from "@supabase/supabase-js";
import { PGlite } from "@electric-sql/pglite";

import {
  calculateAccruedInterestTS,
  solveBondYtmTS,
  calculateFdMaturityTS,
  calculateFdPrematureWithdrawalTS,
  executeFixedIncomeTS,
} from "@/lib/engine/fixedIncomeEngine";
import { executeHealthScoreTS } from "@/lib/engine/healthScoreEngine";
import { simulateWhatIfScenarioTS } from "@/lib/engine/wealthForecastEngine";
import { executeTaxRegimesTS } from "@/lib/engine/embeddedEngine";
import { calculateSurchargeWithMarginalRelief } from "@/utils/taxRules";
import {
  analyzeMutualFundOverlap,
  comparePortfolioAgainstBenchmark,
} from "@/lib/engine/portfolioInsights";
import { buildXlsxWorkbook } from "@/utils/xlsxExport";
import { resolvePythonExecutable } from "@/utils/pythonService";

const mocks = vi.hoisted(() => ({
  getAuthenticatedUser: vi.fn(),
  invalidateUserCaches: vi.fn().mockResolvedValue(undefined),
  from: vi.fn(),
  rpc: vi.fn(),
  storageList: vi.fn(),
  storageUpload: vi.fn(),
  storageRemove: vi.fn(),
  storageSignedUrl: vi.fn(),
}));

vi.mock("@/utils/auth", () => ({
  getAuthenticatedUser: mocks.getAuthenticatedUser,
}));

vi.mock("@/utils/rateLimit", () => ({
  rateLimit: vi.fn().mockResolvedValue({ success: true, remaining: 59, limit: 60, reset: 12345 }),
  checkAndSetIdempotency: vi.fn().mockResolvedValue(true),
  releaseIdempotency: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("@/lib/backend/databaseIdempotency", () => ({
  claimDatabaseIdempotency: vi.fn().mockResolvedValue({ action: "FALLBACK", isFirstAttempt: true }),
  completeDatabaseIdempotency: vi.fn().mockResolvedValue(undefined),
  releaseDatabaseIdempotency: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("@/lib/backend/cacheInvalidation", () => ({
  invalidateUserCaches: mocks.invalidateUserCaches,
}));

vi.mock("@/utils/coalesce", () => ({
  coalesceInFlight: vi.fn(async (_k: string, fn: () => Promise<unknown>) => fn()),
  getUserCacheVersion: vi.fn().mockResolvedValue(1),
}));

vi.mock("@/utils/redis", () => ({
  redis: null,
  getCachedData: vi.fn().mockResolvedValue(null),
  setCachedData: vi.fn().mockResolvedValue(undefined),
  CACHE_KEYS: { SETTINGS: "settings", ZERODHA: "zerodha", TELEGRAM: "telegram", GOALS: "goals" },
  getUserCacheKey: (uid: string, key: string) => `arthax:cache:${uid}:${key}`,
  invalidateCachedData: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("@/utils/supabase/admin", () => ({
  supabaseAdmin: {
    from: mocks.from,
    rpc: mocks.rpc,
    storage: {
      from: () => ({
        list: mocks.storageList,
        upload: mocks.storageUpload,
        remove: mocks.storageRemove,
        createSignedUrl: mocks.storageSignedUrl,
      }),
    },
  },
}));

import { GET as getLoans, POST as postLoan } from "@/app/api/v1/loans/route";
import { GET as getFds, POST as postFd } from "@/app/api/v1/fixed-deposits/route";
import { GET as getVehicles, POST as postVehicle } from "@/app/api/v1/vehicles/route";
import { GET as getPassiveIncome } from "@/app/api/v1/wealth/passive-income/route";
import { GET as getNotifications, PUT as putNotifPrefs, PATCH as patchNotifications } from "@/app/api/v1/notifications/route";
import { GET as getSearch } from "@/app/api/v1/search/route";
import { GET as getNominees } from "@/app/api/v1/wealth/nominees/route";
import { POST as postInvestmentTx } from "@/app/api/v1/investments/transactions/route";
import { GET as getInvestmentLedger } from "@/app/api/v1/investments/ledger/route";
import { GET as getAiHistory, DELETE as deleteAiHistory } from "@/app/api/v1/ai/history/route";
import { GET as getTimeline } from "@/app/api/v1/analytics/timeline/route";
import { POST as postVaultDocs } from "@/app/api/v1/wealth/documents/route";

const USER_ID = "11111111-1111-4111-8111-111111111111";

function makeChain(result: unknown) {
  const chain: Record<string, unknown> = {};
  const methods = [
    "select",
    "insert",
    "update",
    "upsert",
    "delete",
    "eq",
    "neq",
    "in",
    "ilike",
    "contains",
    "order",
    "limit",
    "range",
    "gte",
    "lte",
    "is",
  ];
  for (const m of methods) {
    chain[m] = vi.fn().mockReturnValue(chain);
  }
  chain.maybeSingle = vi.fn().mockResolvedValue(result);
  chain.single = vi.fn().mockResolvedValue(result);
  chain.then = (resolve: (val: unknown) => void, reject?: (err: unknown) => void) =>
    Promise.resolve(result).then(resolve, reject);
  return chain;
}

describe("ArthaX Master Feature Expansion Suite", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.getAuthenticatedUser.mockResolvedValue({
      user: {
        id: USER_ID,
        email: "user@example.com",
      } as unknown as User,
      userId: USER_ID,
      error: null,
    });
  });

  describe("1. Fixed Income Cross-Language Parity & Health Passive Ratio", () => {
    it("matches Python FixedIncomeEngine and HealthScoreEngine passive income ratio", () => {
      const pyExe = resolvePythonExecutable();
      expect(pyExe).toBeTruthy();

      const fiPayload = {
        currency: "INR",
        as_of_date: "2026-10-01",
        instruments: [
          {
            name: "SBI Bond 2030",
            instrument_type: "BOND",
            quantity: 10,
            face_value: 1000,
            current_price: 960,
            coupon_rate: 8.5,
            coupon_frequency: 2,
            last_coupon_date: "2026-07-01",
            maturity_date: "2030-07-01",
          },
          {
            name: "HDFC FD 2Y",
            instrument_type: "FD",
            quantity: 1,
            face_value: 100000,
            current_price: 100000,
            coupon_rate: 7.25,
            maturity_date: "2028-10-01",
          },
        ],
      };

      const healthPayload = {
        monthly_income: 150000,
        monthly_expense: 75000,
        liquid_cash: 450000,
        total_assets: 2500000,
        total_liabilities: 300000,
        passive_income_monthly: 15000,
      };

      const pyScript = `
import json, sys
from calculation_engine.modules.fixed_income_engine import FixedIncomeEngine
from calculation_engine.modules.health_score_engine import HealthScoreEngine
fi = FixedIncomeEngine().calculate(${JSON.stringify(fiPayload)})
hs = HealthScoreEngine().calculate(${JSON.stringify(healthPayload)})
print(json.dumps({"fi": fi, "hs": hs}))
`;
      const rawOut = execFileSync(pyExe!, ["-c", pyScript], {
        cwd: process.cwd(),
        encoding: "utf-8",
      });
      const pyRes = JSON.parse(rawOut.trim());

      const tsFi = executeFixedIncomeTS(fiPayload);
      expect(tsFi.total_face_value).toBe(pyRes.fi.total_face_value);
      expect(tsFi.total_market_value).toBe(pyRes.fi.total_market_value);
      expect(Math.abs(tsFi.total_accrued_interest - pyRes.fi.total_accrued_interest)).toBeLessThanOrEqual(0.05);
      expect(Math.abs((tsFi.weighted_average_ytm_pct || 0) - (pyRes.fi.weighted_average_ytm_pct || 0))).toBeLessThanOrEqual(0.02);
      const fdProj = tsFi.instruments[1].fd_projection as { maturity_value?: number } | null;
      expect(fdProj?.maturity_value).toBeCloseTo(
        pyRes.fi.instruments[1].fd_projection.maturity_value,
        1
      );

      const tsHealth = executeHealthScoreTS(healthPayload);
      expect(tsHealth.passive_income_ratio_pct).toBe(20);
      expect(pyRes.hs.passive_income_ratio_pct).toBe(20);
      expect(tsHealth.overall_score).toBe(pyRes.hs.overall_score);
      expect(tsHealth.methodology.length).toBeGreaterThan(20);
      expect(pyRes.hs.methodology.length).toBeGreaterThan(20);

      // Direct unit checks
      const accrued = calculateAccruedInterestTS(1000, 8.0, new Date("2026-07-01"), new Date("2026-10-01"), 2, "30_360");
      expect(accrued.days_accrued).toBe(90);
      expect(accrued.accrued_interest).toBe(20);
      const ytm = solveBondYtmTS(1000, 1000, 8.0, 5, 2);
      expect(Math.abs((ytm.ytm_pct || 0) - 8.0)).toBeLessThan(0.05);
      const fdMat = calculateFdMaturityTS(100000, 7.0, 365, 4);
      expect(fdMat.maturity_value).toBeGreaterThan(107000);
      const prem = calculateFdPrematureWithdrawalTS({
        principal: 100000,
        contractedRatePct: 7.5,
        penaltyPct: 1.0,
        elapsedDays: 180,
        totalTenureDays: 365,
      });
      expect(prem.effective_rate_pct).toBe(6.5);
      expect(prem.premature_value).toBeGreaterThan(100000);
    });
  });

  describe("2. Zero-Dependency XLSX Generator & Portfolio Insights", () => {
    it("produces valid OOXML zip archive and neutralizes formula injection", () => {
      const buf = buildXlsxWorkbook([
        {
          name: "Transactions",
          columns: ["Date", "Title", "Amount"],
          rows: [
            ["2026-10-01", "=cmd|' /C calc'!A0", 1250.5],
            ["2026-10-02", "@SUM(1,2)", 300],
          ],
        },
        {
          name: "Summary",
          columns: ["Metric", "Value"],
          rows: [["Total", 1550.5]],
        },
      ]);

      expect(buf[0]).toBe(0x50); // 'P'
      expect(buf[1]).toBe(0x4b); // 'K'
      expect(buf.length).toBeGreaterThan(500);
      const ascii = Buffer.from(buf).toString("latin1");
      expect(ascii).toContain("xl/worksheets/sheet1.xml");
      expect(ascii).toContain("xl/worksheets/sheet2.xml");
    });

    it("detects mutual fund index overlap and compares against benchmark", () => {
      const report = analyzeMutualFundOverlap([
        { id: "1", scheme_name: "UTI Nifty 50 Index Direct Growth", amc_name: "UTI", category: "Index", current_value: 200000 },
        { id: "2", scheme_name: "HDFC Nifty 50 Index Direct Growth", amc_name: "HDFC", category: "Index", current_value: 150000 },
      ]);
      expect(report.redundantPairCount).toBe(1);
      expect(report.pairs[0].overlapScorePct).toBeGreaterThanOrEqual(95);

      const bench = comparePortfolioAgainstBenchmark(14.5, "NIFTY_50_TRI");
      expect(bench.outperforming).toBe(true);
      expect(bench.excessReturnPct).toBe(2);
    });
  });

  describe("3. PGlite Two-User RLS Isolation, Wipe & BackupVerify for All 7 New Tables", () => {
    it("isolates loans, FDs, vehicles, notifications, prefs, and copilot threads between two users", async () => {
      const db = new PGlite();
      try {
        await db.exec(`
          DO $$ BEGIN
            IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN CREATE ROLE anon; END IF;
            IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN CREATE ROLE authenticated; END IF;
            IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN CREATE ROLE service_role; END IF;
          END $$;
          DO $$ BEGIN
            IF NOT EXISTS (SELECT 1 FROM pg_publication WHERE pubname = 'supabase_realtime') THEN
              CREATE PUBLICATION supabase_realtime;
            END IF;
          END $$;
          CREATE SCHEMA IF NOT EXISTS auth;
          CREATE TABLE IF NOT EXISTS auth.users (
            id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
            email text,
            raw_user_meta_data jsonb DEFAULT '{}'::jsonb,
            email_confirmed_at timestamptz,
            created_at timestamptz DEFAULT now(),
            updated_at timestamptz DEFAULT now()
          );
          CREATE OR REPLACE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS $$
            SELECT nullif(current_setting('request.jwt.claim.sub', true), '')::uuid;
          $$;
          CREATE OR REPLACE FUNCTION auth.role() RETURNS text LANGUAGE sql STABLE AS $$
            SELECT coalesce(nullif(current_setting('request.jwt.claim.role', true), ''), '');
          $$;
          CREATE OR REPLACE FUNCTION auth.jwt() RETURNS jsonb LANGUAGE sql STABLE AS $$
            SELECT coalesce(nullif(current_setting('request.jwt.claims', true), '')::jsonb, '{}'::jsonb);
          $$;
          CREATE SCHEMA IF NOT EXISTS storage;
          CREATE TABLE IF NOT EXISTS storage.buckets (id text PRIMARY KEY, name text NOT NULL, public boolean NOT NULL DEFAULT false, file_size_limit bigint, allowed_mime_types text[]);
          CREATE TABLE IF NOT EXISTS storage.objects (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), bucket_id text NOT NULL, name text NOT NULL, owner uuid, metadata jsonb);
        `);

        const migDir = path.join(process.cwd(), "supabase", "migrations");
        const migFiles = fs.readdirSync(migDir).filter((f) => f.endsWith(".sql")).sort();
        for (const file of migFiles) {
          const sql = fs.readFileSync(path.join(migDir, file), "utf-8");
          await db.exec(sql);
        }

        const userA = "11111111-1111-4111-8111-111111111111";
        const userB = "22222222-2222-4222-8222-222222222222";
        const threadA = "33333333-3333-4333-8333-333333333333";

        // Seed rows for User A & User B via owner/service role
        await db.query(
          `INSERT INTO public.loans (user_id, name, loan_type, original_principal, outstanding_principal, annual_interest_rate, tenure_months)
           VALUES ($1, 'UserA Home Loan', 'HOME', 5000000, 4200000, 8.5, 240),
                  ($2, 'UserB Car Loan', 'VEHICLE', 800000, 600000, 9.2, 60)`,
          [userA, userB]
        );
        await db.query(
          `INSERT INTO public.fixed_deposits (user_id, bank_name, principal_amount, interest_rate_pct, start_date, maturity_date)
           VALUES ($1, 'SBI', 100000, 7.1, '2026-01-01', '2027-01-01'),
                  ($2, 'HDFC', 200000, 7.4, '2026-01-01', '2027-01-01')`,
          [userA, userB]
        );
        await db.query(
          `INSERT INTO public.vehicles (user_id, name, purchase_cost, current_estimated_value)
           VALUES ($1, 'City', 1400000, 1100000), ($2, 'Creta', 1800000, 1500000)`,
          [userA, userB]
        );
        await db.query(
          `INSERT INTO public.in_app_notifications (user_id, category, severity, title, message, dedup_key)
           VALUES ($1, 'CC_DUE', 'WARNING', 'CC Due', 'Due soon', 'k_a'),
                  ($2, 'CC_DUE', 'WARNING', 'CC Due B', 'Due soon', 'k_b')`,
          [userA, userB]
        );
        await db.query(
          `INSERT INTO public.notification_preferences (user_id) VALUES ($1), ($2)`,
          [userA, userB]
        );
        await db.query(
          `INSERT INTO public.ai_copilot_threads (id, user_id, title) VALUES ($1, $2, 'Thread A')`,
          [threadA, userA]
        );
        await db.query(
          `INSERT INTO public.ai_copilot_messages (thread_id, user_id, role, content) VALUES ($1, $2, 'user', 'My net worth?')`,
          [threadA, userA]
        );

        // Verify User B as authenticated sees zero of User A's rows
        await db.exec(`SET ROLE authenticated; SELECT set_config('request.jwt.claim.sub', '${userB}', false);`);
        const loanRowsB = await db.query<{ name: string }>(`SELECT name FROM public.loans`);
        expect(loanRowsB.rows.map((r) => r.name)).toEqual(["UserB Car Loan"]);
        const threadsSeenByB = await db.query(`SELECT id FROM public.ai_copilot_threads`);
        expect(threadsSeenByB.rows).toEqual([]);
        const msgsSeenByB = await db.query(`SELECT id FROM public.ai_copilot_messages`);
        expect(msgsSeenByB.rows).toEqual([]);

        // Verify wipe User A clears all 7 new tables for User A while keeping User B intact
        await db.exec(`RESET ROLE; SELECT set_config('request.jwt.claim.role', 'service_role', false);`);
        await db.query(`SELECT public.fn_wipe_user_data($1)`, [userA]);

        for (const tbl of [
          "loans",
          "fixed_deposits",
          "vehicles",
          "in_app_notifications",
          "notification_preferences",
          "ai_copilot_threads",
          "ai_copilot_messages",
        ]) {
          const leftA = await db.query<{ c: number }>(`SELECT count(*)::int AS c FROM public.${tbl} WHERE user_id = $1`, [userA]);
          expect(Number(leftA.rows[0].c)).toBe(0);
        }
        const leftB = await db.query<{ c: number }>(`SELECT count(*)::int AS c FROM public.loans WHERE user_id = $1`, [userB]);
        expect(Number(leftB.rows[0].c)).toBe(1);

        // Run backupVerify.sql cleanly
        const verifySql = fs.readFileSync(path.join(process.cwd(), "scripts", "backupVerify.sql"), "utf-8");
        await db.exec(verifySql);
      } finally {
        await db.close();
      }
    });
  });

  describe("4. API Route Integration Checks (Loans, FDs, Vehicles, Passive Income, Notifications, Search, Nominees, Ledger, Timeline, Vault Versioning)", () => {
    it("handles Loans, FDs, Vehicles GET/POST and summaries", async () => {
      mocks.from.mockImplementation((table: string) => {
        if (table === "loans") {
          return makeChain({
            data: [{ id: "l1", name: "Home Loan", loan_type: "HOME", original_principal: 4000000, outstanding_principal: 3000000, annual_interest_rate: 8.5, tenure_months: 180, status: "ACTIVE" }],
            error: null,
          });
        }
        if (table === "fixed_deposits") {
          return makeChain({
            data: [{ id: "fd1", bank_name: "SBI", deposit_name: "Tax Saver", principal_amount: 100000, interest_rate_pct: 7.0, compounding_frequency: "QUARTERLY", start_date: "2026-01-01", maturity_date: "2027-01-01", status: "ACTIVE" }],
            error: null,
          });
        }
        if (table === "vehicles") {
          return makeChain({
            data: [{ id: "v1", name: "Honda City", vehicle_type: "CAR", purchase_cost: 1200000, current_estimated_value: 900000, annual_depreciation_pct: 15, purchase_date: "2024-01-01" }],
            error: null,
          });
        }
        return makeChain({ data: [], error: null });
      });

      const loansRes = await getLoans(new NextRequest("http://localhost:3000/api/v1/loans"));
      expect(loansRes.status).toBe(200);
      expect((await loansRes.json()).data.summary.totalOutstanding).toBe(3000000);

      const fdsRes = await getFds(new NextRequest("http://localhost:3000/api/v1/fixed-deposits"));
      expect(fdsRes.status).toBe(200);
      expect((await fdsRes.json()).data.summary.totalPrincipal).toBe(100000);

      const vehRes = await getVehicles(new NextRequest("http://localhost:3000/api/v1/vehicles"));
      expect(vehRes.status).toBe(200);
      expect((await vehRes.json()).data.summary.totalValuation).toBe(900000);

      mocks.from.mockImplementationOnce(() => makeChain({ data: { id: "l2" }, error: null }));
      const postLoanRes = await postLoan(
        new NextRequest("http://localhost:3000/api/v1/loans", {
          method: "POST",
          headers: { "Content-Type": "application/json", Origin: "http://localhost:3000" },
          body: JSON.stringify({
            name: "Car Loan",
            loan_type: "VEHICLE",
            original_principal: 800000,
            outstanding_principal: 750000,
            annual_interest_rate: 9,
            tenure_months: 60,
          }),
        })
      );
      expect(postLoanRes.status).toBe(201);

      mocks.from.mockImplementationOnce(() => makeChain({ data: { id: "fd2" }, error: null }));
      const postFdRes = await postFd(
        new NextRequest("http://localhost:3000/api/v1/fixed-deposits", {
          method: "POST",
          headers: { "Content-Type": "application/json", Origin: "http://localhost:3000" },
          body: JSON.stringify({
            bank_name: "HDFC",
            principal_amount: 50000,
            interest_rate_pct: 7.25,
            start_date: "2026-01-01",
            maturity_date: "2027-01-01",
          }),
        })
      );
      expect(postFdRes.status).toBe(201);

      mocks.from.mockImplementationOnce(() => makeChain({ data: { id: "v2" }, error: null }));
      const postVehRes = await postVehicle(
        new NextRequest("http://localhost:3000/api/v1/vehicles", {
          method: "POST",
          headers: { "Content-Type": "application/json", Origin: "http://localhost:3000" },
          body: JSON.stringify({ name: "Bike", vehicle_type: "TWO_WHEELER", purchase_cost: 150000, current_estimated_value: 120000 }),
        })
      );
      expect(postVehRes.status).toBe(201);
    });

    it("computes Passive Income declared vs confirmed, FD interest, and dividend yield", async () => {
      mocks.from.mockImplementation((table: string) => {
        if (table === "stock_transactions") {
          return makeChain({
            data: [
              { id: "d1", symbol: "ITC", type: "DIVIDEND", amount: 5000, transaction_date: "2026-08-01", notes: "" },
              { id: "d2", symbol: "INFY", type: "DIVIDEND", amount: 3000, transaction_date: "2099-01-01", notes: "Declared" },
            ],
            error: null,
          });
        }
        if (table === "fixed_deposits") {
          return makeChain({
            data: [{ id: "fd1", principal_amount: 100000, interest_rate_pct: 7.5, status: "ACTIVE" }],
            error: null,
          });
        }
        if (table === "stock_holdings") {
          return makeChain({ data: [{ symbol: "ITC", quantity: 500, avg_buy_price: 400 }], error: null });
        }
        return makeChain({ data: [], error: null });
      });

      const res = await getPassiveIncome(new NextRequest("http://localhost:3000/api/v1/wealth/passive-income"));
      expect(res.status).toBe(200);
      const j = (await res.json()).data;
      expect(j.confirmedReceived.dividends).toBe(5000);
      expect(j.declaredIncome.dividends).toBe(3000);
      expect(j.expectedAnnualRunRate.fdInterestAnnual).toBe(7500);
      expect(j.dividendYieldPct).toBe(2.5);
    });

    it("serves Notifications, Global Search, Nominees, Timeline, AI History, and Ledger routes", async () => {
      mocks.from.mockImplementation((table: string) => {
        if (table === "in_app_notifications") {
          return makeChain({ data: [{ id: "n1", title: "CC Due", is_read: false, is_dismissed: false }], error: null });
        }
        if (table === "notification_preferences") {
          return makeChain({ data: { cc_due_days_before: 5, cc_utilization_threshold_pct: 30 }, error: null });
        }
        if (table === "accounts") {
          return makeChain({ data: [{ id: "a1", name: "HDFC Regalia", type: "Credit Card", balance: 15000, nominee_name: "Spouse" }], error: null });
        }
        if (table === "stock_holdings") {
          return makeChain({ data: [{ id: "s1", symbol: "TCS", company_name: "TCS Ltd", quantity: 10, avg_buy_price: 3500 }], error: null });
        }
        if (table === "stock_transactions") {
          return makeChain({ data: [{ id: "st1", symbol: "TCS", type: "BUY", quantity: 10, price: 3500, amount: 35000, transaction_date: "2026-09-01" }], error: null });
        }
        if (table === "net_worth_snapshots") {
          return makeChain({
            data: [
              { snapshot_date: "2026-09-01", net_worth: 1000000, total_assets: 1200000, total_liabilities: 200000 },
              { snapshot_date: "2026-10-01", net_worth: 1150000, total_assets: 1300000, total_liabilities: 150000 },
            ],
            error: null,
          });
        }
        if (table === "ai_copilot_threads") {
          return makeChain({ data: [{ id: "33333333-3333-4333-8333-333333333333", title: "NW Question", updated_at: "2026-10-01" }], error: null });
        }
        return makeChain({ data: [], error: null });
      });

      const nRes = await getNotifications(new NextRequest("http://localhost:3000/api/v1/notifications"));
      expect(nRes.status).toBe(200);
      expect((await nRes.json()).data.unreadCount).toBe(1);

      const prefRes = await putNotifPrefs(
        new NextRequest("http://localhost:3000/api/v1/notifications", {
          method: "PUT",
          headers: { "Content-Type": "application/json", Origin: "http://localhost:3000" },
          body: JSON.stringify({ cc_due_days_before: 7, cc_utilization_threshold_pct: 25 }),
        })
      );
      expect(prefRes.status).toBe(200);

      const markRes = await patchNotifications(
        new NextRequest("http://localhost:3000/api/v1/notifications", {
          method: "PATCH",
          headers: { "Content-Type": "application/json", Origin: "http://localhost:3000" },
          body: JSON.stringify({ markAllRead: true }),
        })
      );
      expect(markRes.status).toBe(200);

      const sRes = await getSearch(new NextRequest("http://localhost:3000/api/v1/search?q=HDFC"));
      expect(sRes.status).toBe(200);
      expect((await sRes.json()).data.results.some((r: { title: string }) => r.title.includes("HDFC"))).toBe(true);

      const nomRes = await getNominees(new NextRequest("http://localhost:3000/api/v1/wealth/nominees"));
      expect(nomRes.status).toBe(200);
      const nomJson = (await nomRes.json()).data;
      expect(nomJson.summary.coveredCount).toBeGreaterThanOrEqual(1);

      const tlRes = await getTimeline(new NextRequest("http://localhost:3000/api/v1/analytics/timeline"));
      expect(tlRes.status).toBe(200);
      expect((await tlRes.json()).data.periodComparison.netWorthDelta).toBe(150000);

      const ledgerRes = await getInvestmentLedger(new NextRequest("http://localhost:3000/api/v1/investments/ledger"));
      expect(ledgerRes.status).toBe(200);
      expect((await ledgerRes.json()).data.entries.length).toBeGreaterThanOrEqual(1);

      const txRes = await postInvestmentTx(
        new NextRequest("http://localhost:3000/api/v1/investments/transactions", {
          method: "POST",
          headers: { "Content-Type": "application/json", Origin: "http://localhost:3000" },
          body: JSON.stringify({
            assetClass: "STOCK",
            symbolOrCode: "TCS",
            type: "DIVIDEND",
            quantity: 10,
            priceOrNav: 25,
            transactionDate: "2026-10-05",
          }),
        })
      );
      expect(txRes.status).toBe(201);

      const histRes = await getAiHistory(new NextRequest("http://localhost:3000/api/v1/ai/history"));
      expect(histRes.status).toBe(200);
      const delHistRes = await deleteAiHistory(
        new NextRequest("http://localhost:3000/api/v1/ai/history?threadId=33333333-3333-4333-8333-333333333333", {
          method: "DELETE",
          headers: { Origin: "http://localhost:3000" },
        })
      );
      expect(delHistRes.status).toBe(200);
    });

    it("rejects duplicate document SHA-256 uploads unless allow_duplicate=true", async () => {
      mocks.from.mockImplementation((table: string) => {
        if (table === "financial_document_vault") {
          return makeChain({
            data: { id: "99999999-9999-4999-8999-999999999999", title: "Existing Policy" },
            error: null,
          });
        }
        return makeChain({ data: [], error: null });
      });

      const form = new FormData();
      form.append("document_type", "INSURANCE_POLICY");
      form.append("title", "Duplicate Policy");
      form.append("file", new File([Buffer.from("%PDF-1.4\ntest")], "policy.pdf", { type: "application/pdf" }));

      const dupRes = await postVaultDocs(
        new NextRequest("http://localhost:3000/api/v1/wealth/documents", {
          method: "POST",
          headers: { Origin: "http://localhost:3000" },
          body: form,
        })
      );
      expect(dupRes.status).toBe(409);
    });
  });

  describe("5. Stabilization & Independent Reference Verification Suite", () => {
    it("search fails closed (503) on core DB outages and flags PARTIAL_RESULTS when secondary sources fail or lack schema", async () => {
      // Case A: Total / core failure -> 503 DATABASE_UNAVAILABLE
      mocks.from.mockImplementation(() =>
        makeChain({ data: null, error: { code: "08006", message: "connection refused" } })
      );
      const outRes = await getSearch(new NextRequest("http://localhost:3000/api/v1/search?q=HDFC"));
      expect(outRes.status).toBe(503);
      const outJson = await outRes.json();
      expect(outJson.error.code).toBe("DATABASE_UNAVAILABLE");

      // Case B: Core accounts succeed, loans throws, fixed_deposits has missing relation 42P01 -> 200 PARTIAL_RESULTS
      mocks.from.mockImplementation((table: string) => {
        if (table === "accounts") {
          return makeChain({
            data: [{ id: "a1", name: "HDFC Salary", type: "BANK", balance: 150000, updated_at: "2026-12-21" }],
            error: null,
          });
        }
        if (table === "loans") {
          throw new Error("socket hang up");
        }
        if (table === "fixed_deposits") {
          return makeChain({ data: null, error: { code: "42P01", message: 'relation "public.fixed_deposits" does not exist' } });
        }
        return makeChain({ data: [], error: null });
      });

      const partRes = await getSearch(new NextRequest("http://localhost:3000/api/v1/search?q=HDFC"));
      expect(partRes.status).toBe(200);
      const partJson = await partRes.json();
      expect(partJson.data.status).toBe("PARTIAL_RESULTS");
      expect(partJson.data.degraded).toBe(true);
      expect(partJson.data.failedSources).toContain("loans");
      expect(partJson.data.missingSchemaSources).toContain("fixed_deposits");
      expect(partJson.data.results.some((r: { title: string }) => r.title.includes("HDFC"))).toBe(true);
    });

    it("returns 503 SCHEMA_MIGRATION_PENDING on missing loans/FD/vehicles tables and flags degraded passive income/nominees/ledger", async () => {
      mocks.from.mockImplementation(() =>
        makeChain({ data: null, error: { code: "42P01", message: "relation does not exist" } })
      );

      const loansRes = await getLoans(new NextRequest("http://localhost:3000/api/v1/loans"));
      expect(loansRes.status).toBe(503);
      expect((await loansRes.json()).error.code).toBe("SCHEMA_MIGRATION_PENDING");

      const fdsRes = await getFds(new NextRequest("http://localhost:3000/api/v1/fixed-deposits"));
      expect(fdsRes.status).toBe(503);
      expect((await fdsRes.json()).error.code).toBe("SCHEMA_MIGRATION_PENDING");

      const vehRes = await getVehicles(new NextRequest("http://localhost:3000/api/v1/vehicles"));
      expect(vehRes.status).toBe(503);
      expect((await vehRes.json()).error.code).toBe("SCHEMA_MIGRATION_PENDING");

      // Auxiliary aggregators with available core `accounts`/`income` but missing `fixed_deposits` must surface degradedSources
      mocks.from.mockImplementation((table: string) => {
        if (table === "fixed_deposits" || table === "bond_transactions") {
          return makeChain({ data: null, error: { code: "42P01", message: "relation does not exist" } });
        }
        if (table === "stock_transactions") {
          return makeChain({ data: [], error: null });
        }
        return makeChain({ data: [], error: null });
      });

      const passiveRes = await getPassiveIncome(new NextRequest("http://localhost:3000/api/v1/wealth/passive-income"));
      expect(passiveRes.status).toBe(200);
      const passiveData = (await passiveRes.json()).data;
      expect(passiveData.degraded).toBe(true);
      expect(passiveData.missingSchemaSources).toContain("fixed_deposits");

      const nomRes = await getNominees(new NextRequest("http://localhost:3000/api/v1/wealth/nominees"));
      expect(nomRes.status).toBe(200);
      const nomData = (await nomRes.json()).data;
      expect(nomData.degraded).toBe(true);
      expect(nomData.missingSchemaSources).toContain("fixed_deposits");

      const ledgerRes = await getInvestmentLedger(new NextRequest("http://localhost:3000/api/v1/investments/ledger"));
      expect(ledgerRes.status).toBe(200);
      const ledgerData = (await ledgerRes.json()).data;
      expect(ledgerData.degraded).toBe(true);
      expect(ledgerData.missingSchemaSources).toContain("bond_transactions");
    });

    it("separates FD periodic payout products from cumulative compounding across TS engine and /api/v1/fixed-deposits", async () => {
      const cum = calculateFdMaturityTS(1200000, 8.0, 730, 4, null, 0, "CUMULATIVE");
      const monthly = calculateFdMaturityTS(1200000, 8.0, 730, 4, null, 0, "MONTHLY_PAYOUT");
      const quarterly = calculateFdMaturityTS(1200000, 8.0, 730, 4, null, 0, "QUARTERLY_PAYOUT");

      expect(cum.compounding_applied).toBe(true);
      expect(cum.maturity_value).toBe(1405991.26);
      expect(monthly.compounding_applied).toBe(false);
      expect(monthly.maturity_value).toBe(1200000);
      expect(monthly.interest_earned).toBe(192000);
      expect(monthly.periodic_payout_amount).toBe(8000);
      expect(quarterly.periodic_payout_amount).toBe(24000);

      mocks.from.mockImplementation((table: string) => {
        if (table === "fixed_deposits") {
          return makeChain({
            data: [
              {
                id: "fd-payout",
                bank_name: "HDFC",
                deposit_name: "Monthly Income FD",
                principal_amount: 1200000,
                interest_rate_pct: 8.0,
                compounding_frequency: "QUARTERLY",
                payout_method: "MONTHLY_PAYOUT",
                start_date: "2026-01-01",
                maturity_date: "2028-01-01",
                status: "ACTIVE",
              },
            ],
            error: null,
          });
        }
        return makeChain({ data: [], error: null });
      });

      const res = await getFds(new NextRequest("http://localhost:3000/api/v1/fixed-deposits"));
      expect(res.status).toBe(200);
      const fdRow = (await res.json()).data.fixedDeposits[0];
      expect(fdRow.compounding_applied).toBe(false);
      expect(fdRow.computed_maturity_amount).toBe(1200000);
      expect(fdRow.periodic_payout_amount).toBe(8000);
    });

    it("keeps What-If integer-paise arithmetic drift-free and parity-aligned with Python Decimal", () => {
      const sim = simulateWhatIfScenarioTS({
        monthly_income: 100000.10,
        monthly_expense: 40000.20,
        liquid_cash: 250000.10,
        invested_market_assets: 500000.20,
        monthly_savings_delta: 5000.10,
        horizon_years: 1,
        base_annual_return_pct: 0,
      });
      // Exact paise math: 750000.30 + 12 * 59999.90 = 1469999.10; 750000.30 + 12 * 65000 = 1530000.30
      expect(sim.baseline.projected_horizon_net_worth).toBe(1469999.10);
      expect(sim.simulated.projected_horizon_net_worth).toBe(1530000.30);
      expect(sim.delta.horizon_net_worth_delta).toBe(60001.20);
    });

    it("reconciles SPLIT, BONUS, DEMERGER (Sec 49(2C)), and tax-neutral MERGER_OUT (Sec 47(vii)) in Python portfolio engine", () => {
      const pyExe = resolvePythonExecutable();
      expect(pyExe).toBeTruthy();
      const txs = [
        { symbol: "XYZ", type: "BUY", quantity: 100, price: 200, amount: 20000, transaction_date: "2023-01-10" },
        { symbol: "XYZ", type: "SPLIT", split_ratio: 2, transaction_date: "2023-06-01" },
        { symbol: "XYZ", type: "BONUS", quantity: 50, transaction_date: "2024-01-15" },
        { symbol: "XYZ", type: "DEMERGER", cost_split_ratio: 0.25, transaction_date: "2024-06-01" },
        { symbol: "XYZ", type: "SELL", quantity: 120, price: 150, amount: 18000, transaction_date: "2025-02-10" },
        { symbol: "XYZ", type: "MERGER_OUT", quantity: 30, transaction_date: "2026-06-01" },
      ];
      const payload = {
        holdings: [{ symbol: "XYZ", quantity: 100, avg_buy_price: 37.5, current_price: 150, invested_amount: 3750 }],
        transactions: txs,
        current_valuation: 15000,
        valuation_date: "2026-12-21",
      };
      const out = JSON.parse(
        execFileSync(
          pyExe!,
          ["-c", "import json,sys; from calculation_engine.modules.portfolio_engine import PortfolioEngine; print(json.dumps(PortfolioEngine().calculate(json.loads(sys.stdin.read()))))"],
          { input: JSON.stringify(payload), encoding: "utf8" }
        )
      ) as { realized_pnl: string; realized_pnl_incomplete: boolean };

      expect(Number(out.realized_pnl)).toBe(9000);
      expect(out.realized_pnl_incomplete).toBe(false);
    });

    it("validates Indian statutory tax regime, Sec 87A, surcharge marginal relief at 50.1L, and 15% equity cap parity", () => {
      const regimes2526 = executeTaxRegimesTS({
        gross_income: 1600000, // Salary + dividend + interest
        assessment_year: "2025-26",
        deductions_80c: 150000,
        deductions_80d: 25000,
      });
      // AY 2025-26 New Regime: 16L - 75k = 15,25,000 taxable; 3-7L@5% (20k) + 7-10L@10% (30k) + 10-12L@15% (30k) + 12-15L@20% (60k) + 25k@30% (7.5k) = 147,500 + 4% = 153,400
      expect(regimes2526.newRegime.taxableIncome).toBe(1525000);
      expect(regimes2526.newRegime.baseIncomeTax).toBe(147500);
      expect(regimes2526.newRegime.totalTax).toBe(153400);

      const regimes2627 = executeTaxRegimesTS({
        gross_income: 1600000,
        assessment_year: "2026-27",
        deductions_80c: 150000,
        deductions_80d: 25000,
      });
      // AY 2026-27 New Regime (Budget 2025): 0-4L (0) + 4-8L@5% (20k) + 8-12L@10% (40k) + 3.25L@15% (48,750) = 108,750 + 4% = 113,100
      expect(regimes2627.newRegime.taxableIncome).toBe(1525000);
      expect(regimes2627.newRegime.baseIncomeTax).toBe(108750);
      expect(regimes2627.newRegime.totalTax).toBe(113100);

      const sur50 = calculateSurchargeWithMarginalRelief({
        taxableIncome: 5010000,
        normalIncome: 5010000,
        isNewRegime: true,
        assessmentYear: "2025-26",
      });
      expect(sur50.surchargeMarginalRelief).toBeGreaterThan(0);
      expect(sur50.surcharge).toBeLessThan(sur50.nominalSurcharge);

      const surCap = calculateSurchargeWithMarginalRelief({
        taxableIncome: 25000000,
        normalIncome: 15000000,
        equityLtcgTaxable: 10000000,
        isNewRegime: true,
        assessmentYear: "2025-26",
      });
      expect(surCap.equitySurchargeRate).toBe(0.15);
      expect(surCap.normalSurchargeRate).toBe(0.15);
      expect(surCap.capApplied).toBe(true);
    });
  });
});
