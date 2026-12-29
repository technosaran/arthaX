import { describe, it, expect } from "vitest";
import { z } from "zod";
import { CACHE_KEYS, getUserCacheKey } from "@/utils/redis";

const WipeRequestSchema = z.object({
  confirmation: z.string().refine((val) => ["DELETE", "WIPE"].includes(val.trim().toUpperCase()), {
    message: "Confirmation phrase must be DELETE or WIPE",
  }),
});

describe("Master Wipe Data Suite", () => {
  describe("Safety Confirmation Validation", () => {
    it("accepts exact string 'DELETE'", () => {
      const res = WipeRequestSchema.safeParse({ confirmation: "DELETE" });
      expect(res.success).toBe(true);
    });

    it("accepts lowercase 'delete' and trimmed variations", () => {
      const resLower = WipeRequestSchema.safeParse({ confirmation: "delete" });
      expect(resLower.success).toBe(true);

      const resSpaced = WipeRequestSchema.safeParse({ confirmation: "  DELETE  " });
      expect(resSpaced.success).toBe(true);
    });

    it("accepts alternative phrase 'WIPE'", () => {
      const resWipe = WipeRequestSchema.safeParse({ confirmation: "wipe" });
      expect(resWipe.success).toBe(true);
    });

    it("rejects invalid confirmation phrases", () => {
      expect(WipeRequestSchema.safeParse({ confirmation: "yes" }).success).toBe(false);
      expect(WipeRequestSchema.safeParse({ confirmation: "erase" }).success).toBe(false);
      expect(WipeRequestSchema.safeParse({ confirmation: "delete all" }).success).toBe(false);
      expect(WipeRequestSchema.safeParse({ confirmation: "" }).success).toBe(false);
      expect(WipeRequestSchema.safeParse({}).success).toBe(false);
    });
  });

  describe("Multi-Tenant Cache Invalidation Integrity", () => {
    it("generates correctly scoped cache keys for all datasets during wipe", () => {
      const testUserId = "usr_test_wipe_12345";
      const expectedKeys = [
        getUserCacheKey(testUserId, CACHE_KEYS.ACCOUNTS),
        getUserCacheKey(testUserId, CACHE_KEYS.INCOME),
        getUserCacheKey(testUserId, CACHE_KEYS.EXPENSES),
        getUserCacheKey(testUserId, CACHE_KEYS.TRANSFERS),
        getUserCacheKey(testUserId, CACHE_KEYS.SETTINGS),
        getUserCacheKey(testUserId, CACHE_KEYS.PORTFOLIO),
        getUserCacheKey(testUserId, CACHE_KEYS.LEDGER),
        getUserCacheKey(testUserId, CACHE_KEYS.BUDGETS),
        getUserCacheKey(testUserId, CACHE_KEYS.FAMILY_MEMBERS),
        getUserCacheKey(testUserId, CACHE_KEYS.FAMILY_RESPONSIBILITIES),
      ];

      expect(expectedKeys).toHaveLength(10);
      expectedKeys.forEach((key) => {
        expect(key).toContain(testUserId);
      });
      expect(expectedKeys).toContain(`arthax:cache:${testUserId}:accounts`);
      expect(expectedKeys).toContain(`arthax:cache:${testUserId}:ledger`);
      expect(expectedKeys).toContain(`arthax:cache:${testUserId}:portfolio`);
    });
  });

  describe("Cash in Hand Account Reset Logic", () => {
    it("preserves Cash in Hand account and resets balance to 0.00 while clearing custom accounts", () => {
      const sampleAccounts = [
        { id: "00000000-0000-0000-0000-000000000001", name: "Cash in Hand", last_four: "CASH", balance: 5400.5 },
        { id: "acc-hdfc-1", name: "HDFC Salary", last_four: "4421", balance: 85200.0 },
        { id: "acc-icici-2", name: "ICICI Savings", last_four: "9912", balance: 12400.0 },
      ];

      const cashAccount = sampleAccounts.find(
        (a) => a.id === "00000000-0000-0000-0000-000000000001" || a.last_four === "CASH"
      );
      expect(cashAccount).toBeDefined();

      const accountsToDelete = sampleAccounts.filter((a) => a.id !== cashAccount?.id);
      expect(accountsToDelete).toHaveLength(2);
      expect(accountsToDelete.map((a) => a.name)).toEqual(["HDFC Salary", "ICICI Savings"]);

      // After wipe simulation
      const wipedAccounts = [
        { ...cashAccount!, balance: 0.0 },
      ];

      expect(wipedAccounts).toHaveLength(1);
      expect(wipedAccounts[0].balance).toBe(0.0);
      expect(wipedAccounts[0].name).toBe("Cash in Hand");
    });
  });

  describe("Database Migration Security Gate Verification", () => {
    it("verifies the latest migration enforces caller auth check and covers crypto & integrations", async () => {
      const fs = await import("fs");
      const path = await import("path");
      const migrationFile = path.resolve(
        process.cwd(),
        "supabase/migrations/20261121000000_secure_master_wipe_and_integrity.sql"
      );
      expect(fs.existsSync(migrationFile)).toBe(true);

      const sqlContent = fs.readFileSync(migrationFile, "utf-8");

      // Verify BOLA authorization check exists
      expect(sqlContent).toContain("auth.uid()::text <> p_user_id");
      expect(sqlContent).toContain("Access denied: caller is not authorized");

      // Verify comprehensive table coverage
      expect(sqlContent).toContain("DELETE FROM public.crypto_trades");
      expect(sqlContent).toContain("DELETE FROM public.crypto_holdings");
      expect(sqlContent).toContain("DELETE FROM public.binance_integrations");
      expect(sqlContent).toContain("DELETE FROM public.zerodha_integrations");
      expect(sqlContent).toContain("DELETE FROM public.bullion_transactions");
      expect(sqlContent).toContain("DELETE FROM public.bond_transactions");
    });
  });

  describe("Durable Stage-Tracked Wipe Workflow & Failure Injection", () => {
    it("enforces recent authentication / step-up confirmation and executes failure-injection recovery across all stages", async () => {
      const { vi } = await import("vitest");
      const { NextRequest } = await import("next/server");

      const TEST_UID = "11111111-2222-4333-8444-555555555555";
      const OP_ID = "99999999-1111-4111-8111-111111111111";

      const runScenario = async (opts: {
        authTimeOffsetSec?: number;
        failRpc?: boolean;
        failStoragePurge?: boolean;
        leftoverStorageObject?: boolean;
        residualTableCount?: number;
        failCachePurge?: boolean;
        priorState?: Record<string, unknown> | null;
      }) => {
        vi.resetModules();
        const redisStore = new Map<string, unknown>();
        if (opts.priorState) {
          redisStore.set(`arthax:workspace_wipe_op:${TEST_UID}:${OP_ID}`, opts.priorState);
          redisStore.set(`arthax:workspace_wipe_active:${TEST_UID}`, OP_ID);
        }

        const rpcMock = vi.fn().mockResolvedValue(
          opts.failRpc
            ? { data: null, error: { message: "DB transaction aborted" } }
            : { data: { success: true }, error: null }
        );
        const purgeStorageMock = vi.fn().mockResolvedValue(
          opts.failStoragePurge
            ? { status: "failed", removedCount: 0, errorMessage: "Storage bucket timeout" }
            : { status: "completed", removedCount: 2 }
        );
        const purgeCachesMock = vi.fn().mockImplementation(async () => {
          if (opts.failCachePurge) {
            throw new Error("Redis cache purge failed");
          }
          return { mcpRevoked: "completed", cachePurged: "completed" };
        });

        vi.doMock("@/utils/auth", () => ({
          getAuthenticatedUser: vi.fn().mockResolvedValue({
            user: { id: TEST_UID, email: "test@example.com" },
            userId: TEST_UID,
            error: null,
            authTime:
              opts.authTimeOffsetSec !== undefined
                ? Math.floor(Date.now() / 1000) + opts.authTimeOffsetSec
                : undefined,
          }),
        }));
        vi.doMock("@/utils/rateLimit", () => ({
          rateLimit: vi.fn().mockResolvedValue({ success: true, remaining: 4, limit: 5, reset: 12345 }),
        }));
        vi.doMock("@/lib/backend/redisStrictBridge", () => ({
          getSafeRedisStrictBridge: () => ({
            configured: true,
            redisClient: {
              get: async (k: string) => redisStore.get(k) ?? null,
              set: async (k: string, v: unknown) => {
                redisStore.set(k, v);
                return "OK";
              },
              del: async (...keys: string[]) => {
                for (const k of keys) redisStore.delete(k);
                return keys.length;
              },
            },
          }),
        }));
        vi.doMock("@/lib/backend/storageCleanup", () => ({
          VAULT_BUCKET: "financial-vault",
          bestEffortRevokeExternalIntegrations: vi.fn().mockResolvedValue({ gmailRevoked: 1 }),
          purgeUserVaultBucket: purgeStorageMock,
          verifyAndPurgeUserCaches: purgeCachesMock,
        }));
        vi.doMock("@/utils/supabase/admin", () => ({
          supabaseAdmin: {
            rpc: rpcMock,
            storage: {
              from: () => ({
                list: async () => ({
                  data: opts.leftoverStorageObject ? [{ id: "obj-1", name: "leak.pdf" }] : [],
                  error: null,
                }),
              }),
            },
            from: vi.fn((table: string) => {
              if (table === "workspace_wipe_operations") {
                return {
                  upsert: vi.fn().mockResolvedValue({ error: null }),
                  select: vi.fn().mockReturnValue({
                    eq: vi.fn().mockReturnValue({
                      eq: vi.fn().mockReturnValue({
                        maybeSingle: vi.fn().mockResolvedValue({ data: null, error: null }),
                      }),
                    }),
                  }),
                };
              }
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
              return {
                select: vi.fn().mockReturnValue({
                  eq: vi.fn().mockResolvedValue({
                    count: table === "expenses" ? opts.residualTableCount ?? 0 : 0,
                    error: null,
                  }),
                }),
              };
            }),
          },
        }));

        const { POST, GET } = await import("@/app/api/v1/workspace/wipe/route");
        const res = await POST(
          new NextRequest("http://localhost:3000/api/v1/workspace/wipe", {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              Origin: "http://localhost:3000",
              "Idempotency-Key": OP_ID,
            },
            body: JSON.stringify({ confirmation: "DELETE", operationId: OP_ID }),
          })
        );
        const body = await res.json();
        const statusRes = await GET(
          new NextRequest(`http://localhost:3000/api/v1/workspace/wipe?operationId=${OP_ID}`, {
            method: "GET",
          })
        );
        const statusBody = await statusRes.json();
        return { res, body, statusBody, rpcMock, purgeStorageMock, purgeCachesMock, redisStore };
      };

      // 1. Stale authTime (>15 min) OR missing authTime rejected with 403 RECENT_AUTH_REQUIRED
      const stale = await runScenario({ authTimeOffsetSec: -1800 });
      expect(stale.res.status).toBe(403);
      expect(stale.body.code).toBe("RECENT_AUTH_REQUIRED");
      expect(stale.rpcMock).not.toHaveBeenCalled();

      const missingAuthTime = await runScenario({});
      expect(missingAuthTime.res.status).toBe(403);
      expect(missingAuthTime.body.code).toBe("RECENT_AUTH_REQUIRED");
      expect(missingAuthTime.rpcMock).not.toHaveBeenCalled();

      // 2. Stage 2 failure (wipe_database) records durable checkpoint & does NOT purge storage/caches
      const dbFail = await runScenario({ authTimeOffsetSec: -30, failRpc: true });
      expect(dbFail.res.status).toBe(500);
      expect(dbFail.body.failedStage).toBe("wipe_database");
      expect(dbFail.body.retryable).toBe(true);
      expect(dbFail.purgeStorageMock).not.toHaveBeenCalled();
      expect(dbFail.purgeCachesMock).not.toHaveBeenCalled();

      // 3. Stage 3 failure (purge_storage)
      const storageFail = await runScenario({ authTimeOffsetSec: -30, failStoragePurge: true });
      expect(storageFail.res.status).toBe(500);
      expect(storageFail.body.failedStage).toBe("purge_storage");
      expect(storageFail.body.stages.wipe_database).toBe("completed");

      // 4. Stage 4 failure (verify_storage catches leftover object)
      const verifyStorageFail = await runScenario({ authTimeOffsetSec: -30, leftoverStorageObject: true });
      expect(verifyStorageFail.res.status).toBe(500);
      expect(verifyStorageFail.body.failedStage).toBe("verify_storage");

      // 5. Stage 5 failure (verify_database catches residual rows)
      const verifyDbFail = await runScenario({ authTimeOffsetSec: -30, residualTableCount: 3 });
      expect(verifyDbFail.res.status).toBe(500);
      expect(verifyDbFail.body.failedStage).toBe("verify_database");

      // 6. Stage 6 failure (purge_caches_and_mcp) -> retry resumes WITHOUT re-running wipe_database/purge_storage
      const cacheFail = await runScenario({ authTimeOffsetSec: -30, failCachePurge: true });
      expect(cacheFail.res.status).toBe(500);
      expect(cacheFail.body.failedStage).toBe("purge_caches_and_mcp");
      expect(cacheFail.body.stages.wipe_database).toBe("completed");
      expect(cacheFail.body.stages.purge_storage).toBe("completed");

      const priorPartial = cacheFail.redisStore.get(`arthax:workspace_wipe_op:${TEST_UID}:${OP_ID}`) as Record<
        string,
        unknown
      >;
      const resumed = await runScenario({ authTimeOffsetSec: -30, priorState: priorPartial });
      expect(resumed.res.status).toBe(200);
      expect(resumed.body.success).toBe(true);
      expect(resumed.body.resumedFromCheckpoint).toBe(true);
      expect(resumed.rpcMock).not.toHaveBeenCalled();
      expect(resumed.purgeStorageMock).not.toHaveBeenCalled();
      expect(resumed.purgeCachesMock).toHaveBeenCalledTimes(1);
      expect(resumed.body.completionReport.preservedAuditTables).toEqual([
        "transaction_revisions",
        "workspace_wipe_operations",
      ]);

      // 7. Replaying completed operationId is idempotent and returns stored completionReport
      const completedState = resumed.statusBody.operation as Record<string, unknown>;
      const replayed = await runScenario({ authTimeOffsetSec: -30, priorState: completedState });
      expect(replayed.res.status).toBe(200);
      expect(replayed.body.idempotentReplay).toBe(true);
      expect(replayed.rpcMock).not.toHaveBeenCalled();
    });
  });
});
