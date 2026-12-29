import { execFileSync } from "node:child_process";
import { describe, it, expect, vi, beforeEach } from "vitest";
import { NextRequest } from "next/server";
import type { User } from "@supabase/supabase-js";
import { simulateWhatIfScenarioTS } from "@/lib/engine/wealthForecastEngine";
import { resolvePythonExecutable } from "@/utils/pythonService";

vi.mock("@/utils/auth", () => ({
  getAuthenticatedUser: vi.fn(),
}));

vi.mock("@/utils/rateLimit", () => ({
  rateLimit: vi.fn().mockResolvedValue({ success: true, remaining: 59, limit: 60, reset: 12345 }),
  checkAndSetIdempotency: vi.fn().mockResolvedValue(true),
  releaseIdempotency: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("@/utils/mcpAuth", () => ({
  revokeUserMcpTokens: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("@/lib/backend/cacheInvalidation", () => ({
  invalidateUserCaches: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("@/utils/redis", () => ({
  redis: null,
  CACHE_KEYS: {
    SETTINGS: "settings",
    ZERODHA: "zerodha",
    TELEGRAM: "telegram",
    GOALS: "goals",
  },
  getUserCacheKey: (uid: string, key: string) => `arthax:cache:${uid}:${key}`,
  invalidateCachedData: vi.fn().mockResolvedValue(undefined),
}));

const deleteUserMock = vi.fn().mockResolvedValue({ error: null });
const rpcMock = vi.fn();
const fromMock = vi.fn();

vi.mock("@/utils/supabase/admin", () => ({
  supabaseAdmin: {
    from: (...args: unknown[]) => fromMock(...args),
    rpc: (...args: unknown[]) => rpcMock(...args),
    auth: {
      admin: {
        deleteUser: (...args: unknown[]) => deleteUserMock(...args),
      },
    },
  },
}));

import { getAuthenticatedUser } from "@/utils/auth";
import { rateLimit } from "@/utils/rateLimit";
import { DELETE as deleteAccountRoute } from "@/app/api/v1/user/account/route";
import { GET as getCalendarRoute } from "@/app/api/v1/calendar/route";
import { GET as getWorkspaceExportRoute } from "@/app/api/v1/workspace/export/route";

const TEST_USER_ID = "11111111-2222-4333-8444-555555555555";

function makeChain(result: { data: unknown; error: unknown; count?: number }) {
  const chain: Record<string, unknown> = {};
  const methods = ["select", "eq", "order", "limit", "delete"];
  for (const m of methods) {
    chain[m] = vi.fn().mockReturnValue(chain);
  }
  chain.then = (resolve: (val: unknown) => void) => Promise.resolve(result).then(resolve);
  return chain;
}

describe("Wealth Stress Testing, Financial Calendar, Export & Account Deletion", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(getAuthenticatedUser).mockResolvedValue({
      user: { id: TEST_USER_ID, last_sign_in_at: new Date().toISOString() } as User,
      userId: TEST_USER_ID,
      authTime: Math.floor(Date.now() / 1000),
      error: null,
    });
    vi.mocked(rateLimit).mockResolvedValue({ success: true, remaining: 59, limit: 60, reset: 12345 });
  });

  it("matches Python WealthForecastEngine and TS simulateWhatIfScenarioTS under stress shocks", () => {
    const pyExe = resolvePythonExecutable();
    expect(pyExe, "Python interpreter must be available").toBeTruthy();

    const payload = {
      mode: "scenario_simulate",
      currency: "INR",
      liquid_cash: 500000,
      invested_market_assets: 1200000,
      other_assets: 4800000,
      total_liabilities: 1800000,
      monthly_income: 160000,
      monthly_expense: 75000,
      monthly_investment: 45000,
      horizon_years: 10,
      base_annual_return_pct: 11.0,
      inflation_pct: 6.0,
      market_shock_pct: -25.0,
      interest_rate_delta_pct: 1.5,
      inflation_delta_pct: 2.0,
      fx_usd_inr_shock_pct: 8.0,
      real_estate_shock_pct: -12.0,
      real_estate_assets: 3500000,
      fx_exposed_assets: 400000,
      bond_exposure: 900000,
      fixed_income_duration_years: 3.5,
      loan_principal: 1800000,
      loan_interest_rate_pct: 8.75,
      loan_remaining_months: 120,
    };

    const tsResult = simulateWhatIfScenarioTS(payload);
    const pyScript = `
import json, sys
from calculation_engine.modules.wealth_forecast_engine import WealthForecastEngine
payload = json.loads(sys.argv[1])
print(json.dumps(WealthForecastEngine().calculate(payload)))
`;
    const stdout = execFileSync(pyExe!, ["-c", pyScript, JSON.stringify(payload)], { encoding: "utf8" });
    const pyResult = JSON.parse(stdout.trim());

    expect(tsResult.mutated_records).toBe(false);
    expect(tsResult.scenario_classification).toBe(pyResult.scenario_classification);
    expect(tsResult.simulated.immediate_net_worth).toBeCloseTo(pyResult.simulated.immediate_net_worth, 1);
    expect(tsResult.simulated.real_horizon_net_worth).toBeCloseTo(pyResult.simulated.real_horizon_net_worth, 1);
    expect(tsResult.simulated.monthly_expense).toBeCloseTo(pyResult.simulated.monthly_expense, 1);
    expect(tsResult.stress_impacts).toEqual(pyResult.stress_impacts);
  });

  it("enforces DELETE /api/v1/user/account confirmation, wipes workspace, and deletes auth user", async () => {
    const badReq = new NextRequest("http://localhost:3000/api/v1/user/account", {
      method: "DELETE",
      headers: { "Content-Type": "application/json", Origin: "http://localhost:3000" },
      body: JSON.stringify({ confirmation: "DELETE" }),
    });
    const badRes = await deleteAccountRoute(badReq);
    expect(badRes.status).toBe(422);
    expect(deleteUserMock).not.toHaveBeenCalled();

    rpcMock.mockResolvedValueOnce({ data: { success: true }, error: null });
    fromMock.mockImplementation(() => makeChain({ data: null, error: null }));

    const okReq = new NextRequest("http://localhost:3000/api/v1/user/account", {
      method: "DELETE",
      headers: { "Content-Type": "application/json", Origin: "http://localhost:3000" },
      body: JSON.stringify({ confirmation: "DELETE MY ACCOUNT" }),
    });
    const okRes = await deleteAccountRoute(okReq);
    const json = await okRes.json();
    expect(okRes.status).toBe(200);
    expect(json.success).toBe(true);
    expect(rpcMock).toHaveBeenCalledWith("fn_wipe_user_data", { p_user_id: TEST_USER_ID });
    expect(deleteUserMock).toHaveBeenCalledWith(TEST_USER_ID);
  });

  it("aggregates upcoming obligations & statutory tax deadlines in GET /api/v1/calendar", async () => {
    const tomorrow = new Date(Date.now() + 86_400_000).toISOString().slice(0, 10);
    fromMock.mockImplementation((table: string) => {
      if (table === "accounts") {
        return makeChain({
          data: [{ id: "acc-cc-1", name: "HDFC Millennia", type: "Credit Card", balance: 18500, payment_due_day: 15 }],
          error: null,
        });
      }
      if (table === "recurring_rules") {
        return makeChain({
          data: [
            {
              id: "r1",
              title: "Nifty 50 SIP",
              amount: 15000,
              transaction_type: "expense",
              category: "Investments",
              frequency: "monthly",
              next_run_date: tomorrow,
              is_active: true,
            },
          ],
          error: null,
        });
      }
      if (table === "insurance_policies") {
        return makeChain({
          data: [
            {
              id: "ins1",
              policy_name: "HDFC Life Click 2 Protect",
              provider: "HDFC Life",
              policy_type: "TERM",
              premium_amount: 18000,
              premium_frequency: "ANNUAL",
              renewal_date: tomorrow,
              is_active: true,
            },
          ],
          error: null,
        });
      }
      return makeChain({ data: [], error: null });
    });

    const req = new NextRequest("http://localhost:3000/api/v1/calendar?days=90", { method: "GET" });
    const res = await getCalendarRoute(req);
    const json = await res.json();
    expect(res.status).toBe(200);
    expect(json.success).toBe(true);
    expect(json.data.events.some((e: { category: string }) => e.category === "SIP_OR_INVESTMENT")).toBe(true);
    expect(json.data.events.some((e: { category: string }) => e.category === "INSURANCE_RENEWAL")).toBe(true);
    expect(json.data.events.some((e: { category: string }) => e.category === "CREDIT_CARD_DUE")).toBe(true);
  });

  it("includes wealth_vault and reconciliation_issues in workspace export JSON", async () => {
    fromMock.mockImplementation((table: string) => {
      if (table === "real_estate_properties") {
        return makeChain({ data: [{ id: "re-1", name: "Pune Flat", current_valuation: 6500000 }], error: null });
      }
      if (table === "reconciliation_issues") {
        return makeChain({ data: [{ id: "rec-1", title: "Stale quote" }], error: null });
      }
      return makeChain({ data: [], error: null });
    });

    const req = new NextRequest("http://localhost:3000/api/v1/workspace/export?format=json", { method: "GET" });
    const res = await getWorkspaceExportRoute(req);
    const json = await res.json();
    expect(res.status).toBe(200);
    expect(json.data.wealth_vault.real_estate_properties).toHaveLength(1);
    expect(json.data.reconciliation_issues).toHaveLength(1);
  });
});
