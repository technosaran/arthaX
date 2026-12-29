import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { NextRequest } from "next/server";
import type { User } from "@supabase/supabase-js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { executeNetWorthTS } from "@/lib/engine/embeddedEngine";
import { resolvePythonExecutable } from "@/utils/pythonService";

const TEST_USER_ID = "11111111-2222-4333-8444-555555555555";

describe("2026-12-21 Production Audit Remediation Regression Suite", () => {
  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
    vi.unstubAllEnvs();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.resetModules();
  });

  describe("1. Fail-Closed MCP Token Revocation & Real Redis Failure Modes", () => {
    it("fails closed when Redis SET throws NOPERM / ECONNREFUSED and blocks account deletion before auth.deleteUser", async () => {
      vi.stubEnv("UPSTASH_REDIS_REST_URL", "https://mock-redis.upstash.io");
      vi.stubEnv("UPSTASH_REDIS_REST_TOKEN", "mock-redis-token-for-unit-tests");
      vi.stubEnv("MCP_TOKEN_SECRET", "test-mcp-secret-minimum-32-chars-abcdefg");

      let failMode: "none" | "noperm" | "conn" | "silent_drop" = "noperm";
      const backingStore = new Map<string, unknown>();
      const deleteUserMock = vi.fn().mockResolvedValue({ error: null });

      vi.doMock("@upstash/redis", () => ({
        Redis: class MockRedis {
          async get<T>(key: string): Promise<T | null> {
            return (backingStore.get(key) as T) ?? null;
          }
          async set(key: string, val: unknown): Promise<string> {
            if (failMode === "noperm") throw new Error("ERR NOPERM for user default command set");
            if (failMode === "conn") throw new Error("ECONNREFUSED");
            if (failMode === "silent_drop") return "OK"; // Simulates dropped write
            backingStore.set(key, val);
            return "OK";
          }
          async del(...keys: string[]): Promise<number> {
            let n = 0;
            for (const k of keys) {
              if (backingStore.delete(k)) n += 1;
            }
            return n;
          }
          async incr(key: string): Promise<number> {
            if (failMode === "noperm") throw new Error("ERR NOPERM");
            const next = Number(backingStore.get(key) ?? 0) + 1;
            backingStore.set(key, next);
            return next;
          }
          async expire(): Promise<number> {
            return 1;
          }
          async eval(): Promise<[number, number]> {
            return [1, 60];
          }
          async mget<T>(...keys: string[]): Promise<Array<T | null>> {
            return keys.map((k) => (backingStore.get(k) as T) ?? null);
          }
        },
      }));

      vi.doMock("@/utils/auth", () => ({
        getAuthenticatedUser: vi.fn().mockResolvedValue({
          user: { id: TEST_USER_ID } as User,
          userId: TEST_USER_ID,
          error: null,
          authTime: Math.floor(Date.now() / 1000) - 30,
        }),
      }));

      vi.doMock("@/utils/rateLimit", () => ({
        rateLimit: vi.fn().mockResolvedValue({ success: true, remaining: 4, limit: 5, reset: 12345 }),
        checkAndSetIdempotency: vi.fn().mockResolvedValue(true),
        releaseIdempotency: vi.fn().mockResolvedValue(undefined),
      }));

      const makeChain = (res: { data: unknown; error: unknown }) => {
        const chain: Record<string, unknown> = {};
        for (const m of ["select", "eq", "delete", "maybeSingle"]) {
          chain[m] = vi.fn().mockReturnValue(chain);
        }
        chain.then = (resolve: (val: unknown) => void) => Promise.resolve(res).then(resolve);
        return chain;
      };

      vi.doMock("@/utils/supabase/admin", () => ({
        supabaseAdmin: {
          rpc: vi.fn().mockResolvedValue({ data: { success: true }, error: null }),
          from: vi.fn(() => makeChain({ data: null, error: null })),
          auth: { admin: { deleteUser: deleteUserMock } },
        },
      }));

      const { createPersonalMcpToken, verifyPersonalMcpTokenAsync, revokeUserMcpTokens } = await import("@/utils/mcpAuth");
      const { resetRedisWriteCooldownForTest } = await import("@/utils/redis");
      const { DELETE: deleteAccountRoute } = await import("@/app/api/v1/user/account/route");

      // Issue an active token before failure
      const issuedToken = createPersonalMcpToken(TEST_USER_ID);
      expect(await verifyPersonalMcpTokenAsync(issuedToken)).not.toBeNull();

      // 1. NOPERM write error -> DELETE /api/v1/user/account MUST fail at revoke_mcp without deleting Auth user
      const resNoPerm = await deleteAccountRoute(
        new NextRequest("http://localhost:3000/api/v1/user/account", {
          method: "DELETE",
          headers: { "Content-Type": "application/json", Origin: "http://localhost:3000" },
          body: JSON.stringify({ confirmation: "DELETE MY ACCOUNT" }),
        })
      );
      const jsonNoPerm = await resNoPerm.json();
      expect(resNoPerm.status).toBe(500);
      expect(jsonNoPerm.error?.details?.failedStage).toBe("revoke_mcp");
      expect(deleteUserMock).not.toHaveBeenCalled();

      // 2. Subsequent call during read-only cooldown MUST still fail closed (never silently return)
      await expect(revokeUserMcpTokens(TEST_USER_ID)).rejects.toThrow(/read-only|NOPERM/i);

      // 3. Reset cooldown, test ECONNREFUSED
      resetRedisWriteCooldownForTest();
      failMode = "conn";
      await expect(revokeUserMcpTokens(TEST_USER_ID)).rejects.toThrow(/ECONNREFUSED/);

      // 4. Silent write drop (SET resolves OK but GET misses) -> read-back verification MUST fail closed
      failMode = "silent_drop";
      await expect(revokeUserMcpTokens(TEST_USER_ID)).rejects.toThrow(/verification|persistence/i);

      // 5. Once Redis recovers and revocation succeeds, previously issued token MUST be rejected and account deletion succeeds
      failMode = "none";
      const resOk = await deleteAccountRoute(
        new NextRequest("http://localhost:3000/api/v1/user/account", {
          method: "DELETE",
          headers: { "Content-Type": "application/json", Origin: "http://localhost:3000" },
          body: JSON.stringify({ confirmation: "DELETE MY ACCOUNT" }),
        })
      );
      expect(resOk.status).toBe(200);
      expect(deleteUserMock).toHaveBeenCalledWith(TEST_USER_ID);
      expect(await verifyPersonalMcpTokenAsync(issuedToken)).toBeNull();
    });

    it("fails closed when Redis SET times out in setCachedDataStrict", async () => {
      vi.stubEnv("UPSTASH_REDIS_REST_URL", "https://mock-redis.upstash.io");
      vi.stubEnv("UPSTASH_REDIS_REST_TOKEN", "mock-redis-token-for-unit-tests");

      vi.doMock("@upstash/redis", () => ({
        Redis: class TimeoutRedis {
          async set(): Promise<string> {
            return new Promise(() => {}); // Never resolves
          }
          async get(): Promise<null> {
            return null;
          }
        },
      }));

      const { setCachedDataStrict } = await import("@/utils/redis");
      await expect(setCachedDataStrict("arthax:mcp:revoked_before:u1", 12345, 60, 30)).rejects.toThrow(/Timed out/i);
    });
  });

  describe("2. Authoritative Workspace Wipe Verification Coverage", () => {
    it("includes every user-owned table from fn_wipe_user_data (including 7 Dec-2026 expansion tables) and fails if residual rows remain", async () => {
      const wipeMigrationPath = path.resolve(
        process.cwd(),
        "supabase/migrations/20261223000001_master_feature_expansion.sql"
      );
      const migrationSql = fs.readFileSync(wipeMigrationPath, "utf8");

      vi.doMock("@/utils/auth", () => ({
        getAuthenticatedUser: vi.fn().mockResolvedValue({
          user: { id: TEST_USER_ID } as User,
          userId: TEST_USER_ID,
          error: null,
          authTime: Math.floor(Date.now() / 1000) - 30,
        }),
      }));
      vi.doMock("@/utils/rateLimit", () => ({
        rateLimit: vi.fn().mockResolvedValue({ success: true, remaining: 4, limit: 5, reset: 12345 }),
      }));
      vi.doMock("@/lib/backend/storageCleanup", () => ({
        bestEffortRevokeExternalIntegrations: vi.fn().mockResolvedValue({ gmailRevoked: 0 }),
        purgeUserVaultBucket: vi.fn().mockResolvedValue({ status: "completed", removedCount: 0 }),
        verifyAndPurgeUserCaches: vi.fn().mockResolvedValue({ mcpRevoked: "completed", cachePurged: "completed" }),
      }));
      vi.doMock("@/utils/supabase/admin", () => ({
        supabaseAdmin: {
          rpc: vi.fn().mockResolvedValue({ data: { success: true }, error: null }),
          from: vi.fn((table: string) => {
            if (table === "accounts") {
              return {
                select: vi.fn().mockReturnValue({
                  eq: vi.fn().mockResolvedValue({
                    data: [{ id: "00000000-0000-0000-0000-000000000001", name: "Cash in Hand", balance: 0, last_four: "CASH" }],
                    error: null,
                  }),
                }),
              };
            }
            if (table === "user_settings") {
              return {
                select: vi.fn().mockReturnValue({
                  eq: vi.fn().mockReturnValue({
                    maybeSingle: vi.fn().mockResolvedValue({ data: {}, error: null }),
                  }),
                }),
              };
            }
            // Leave a residual row in ai_copilot_messages
            return {
              select: vi.fn().mockReturnValue({
                eq: vi.fn().mockResolvedValue({
                  count: table === "ai_copilot_messages" ? 2 : 0,
                  error: null,
                }),
              }),
            };
          }),
        },
      }));

      const { POST, VERIFICATION_TABLES } = await import("@/app/api/v1/workspace/wipe/route");
      const expectedNewTables = [
        "loans",
        "fixed_deposits",
        "vehicles",
        "in_app_notifications",
        "notification_preferences",
        "ai_copilot_threads",
        "ai_copilot_messages",
      ];
      for (const tbl of expectedNewTables) {
        expect(VERIFICATION_TABLES).toContain(tbl);
        expect(migrationSql).toContain(`'${tbl}'`);
      }

      const res = await POST(
        new NextRequest("http://localhost:3000/api/v1/workspace/wipe", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ confirmation: "DELETE" }),
        })
      );
      const body = await res.json();
      expect(res.status).toBe(500);
      expect(body.success).toBe(false);
      expect(body.remainingData).toEqual([{ table: "ai_copilot_messages", remainingRows: 2 }]);
    });
  });

  describe("3. Financial Valuation Policy & Python <-> TypeScript Mutual-Fund/Bond Parity", () => {
    it("never substitutes invested_amount for market valuation when current_nav and avg_nav are missing, matching Python 1:1", () => {
      const pyExe = resolvePythonExecutable();
      expect(pyExe).toBeTruthy();

      const payload = {
        accounts: [{ id: "a1", name: "Bank", type: "Savings", classification: "asset", balance: 10000 }],
        mutual_funds: [
          { units: 100, current_nav: 0, avg_nav: 0, invested_amount: 50000 },
          { units: 50, current_nav: 0, avg_nav: 120, invested_amount: 6000 },
        ],
        bonds: [
          { quantity: 2, current_price: 0, avg_buy_price: 0, face_value: 0, invested_amount: 2000 },
        ],
      };

      const pyScript = `
import json, sys
from calculation_engine.modules.networth_engine import NetWorthEngine
payload = json.loads(sys.stdin.read())
print(json.dumps(NetWorthEngine().calculate(payload)))
`;
      const pyOut = JSON.parse(
        execFileSync(pyExe!, ["-c", pyScript], {
          input: JSON.stringify(payload),
          encoding: "utf8",
          timeout: 15000,
        })
      ) as Record<string, unknown>;

      const tsOut = executeNetWorthTS(payload);

      // Mutual funds: 100 * 0 (unavailable, NOT 50,000!) + 50 * 120 = 6,000.00
      expect(tsOut.assets_breakdown.mutual_funds).toBe("6000.00");
      expect((pyOut.assets_breakdown as Record<string, string>).mutual_funds).toBe("6000.00");

      // Bonds: 2 * 0 (unavailable, NOT 2,000!) = 0.00
      expect(tsOut.assets_breakdown.bonds).toBe("0.00");
      expect((pyOut.assets_breakdown as Record<string, string>).bonds).toBe("0.00");

      // Totals and explicit UNAVAILABLE / MISSING_INPUT metadata match 1:1
      expect(tsOut.net_worth).toBe(pyOut.net_worth);
      expect(tsOut.total_assets).toBe(pyOut.total_assets);
      expect(tsOut.calculation_status).toBe("MISSING_INPUT");
      expect(pyOut.calculation_status).toBe("MISSING_INPUT");
      expect(tsOut.valuation_metadata.unavailable_holdings_count).toBe(2);
      expect((pyOut.valuation_metadata as Record<string, unknown>).unavailable_holdings_count).toBe(2);
      expect(tsOut.metric_statuses.holdings_valuation).toBe("MISSING_INPUT");
      expect((pyOut.metric_statuses as Record<string, unknown>).holdings_valuation).toBe("MISSING_INPUT");
    });
  });

  describe("4. Generated Supabase Database Types Parity", () => {
    it("includes all 14 Dec-2026 wealth, vault, notification, and AI copilot tables in database.types.ts", () => {
      const typesSrc = fs.readFileSync(path.resolve(process.cwd(), "src/types/database.types.ts"), "utf8");
      const newTables = [
        "real_estate_properties",
        "insurance_policies",
        "retirement_accounts",
        "reconciliation_issues",
        "investment_journal_entries",
        "financial_life_events",
        "financial_document_vault",
        "loans",
        "fixed_deposits",
        "vehicles",
        "in_app_notifications",
        "notification_preferences",
        "ai_copilot_threads",
        "ai_copilot_messages",
      ];
      for (const tbl of newTables) {
        expect(typesSrc).toContain(`${tbl}: {`);
      }
    });
  });
});
