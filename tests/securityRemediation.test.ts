import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { NextRequest } from "next/server";

describe("ArthaX Audit Remediation Regression Suite", () => {
  beforeEach(() => {
    vi.doUnmock("@/utils/rateLimit");
    vi.doUnmock("@/utils/redis");
    vi.doUnmock("@/utils/auth");
    vi.doUnmock("@/utils/supabase/admin");
    vi.doUnmock("@/utils/transfers");
    vi.doUnmock("@/utils/crypto");
    vi.doUnmock("@/lib/backend/cacheInvalidation");
    vi.resetModules();
    vi.clearAllMocks();
    vi.unstubAllEnvs();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  describe("1. Cross-tenant account_id rejection in /api/v1/statements/upload", () => {
    it("rejects foreign account_id with 403 BEFORE parsing or inserting on eligible uploads", async () => {
      const attackerId = "22222222-2222-4222-8222-222222222222";
      const victimAccountId = "11111111-1111-4111-8111-111111111111";

      vi.doMock("@/utils/auth", () => ({
        getAuthenticatedUser: vi.fn().mockResolvedValue({
          user: { id: attackerId },
          userId: attackerId,
          error: null,
        }),
      }));

      vi.doMock("@/utils/rateLimit", () => ({
        rateLimit: vi.fn().mockResolvedValue({ success: true, remaining: 9 }),
        clearInMemoryRateLimits: vi.fn(),
      }));

      const insertMock = vi.fn();
      vi.doMock("@/utils/supabase/admin", () => ({
        supabaseAdmin: {
          from: vi.fn((table: string) => {
            if (table === "accounts") {
              return {
                select: vi.fn().mockReturnValue({
                  eq: vi.fn().mockReturnValue({
                    eq: vi.fn().mockReturnValue({
                      maybeSingle: vi.fn().mockResolvedValue({ data: null, error: null }),
                    }),
                  }),
                }),
              };
            }
            return { insert: insertMock };
          }),
        },
      }));

      const { POST } = await import("@/app/api/v1/statements/upload/route");
      const formData = new FormData();
      formData.append("file", new File([Buffer.from("%PDF-1.4\n1 0 obj")], "stmt.pdf", { type: "application/pdf" }));
      formData.append("account_id", victimAccountId);
      formData.append("reconciliation_status", "RECONCILED");
      formData.append("period_start", "2026-04-01");
      formData.append("period_end", "2026-04-30");

      const req = new NextRequest("http://localhost:3000/api/v1/statements/upload", {
        method: "POST",
        body: formData,
      });

      const res = await POST(req);
      expect(res.status).toBe(403);
      expect(insertMock).not.toHaveBeenCalled();
    });

    it("rejects foreign account_id with 403 on DISCREPANCY/REVIEW_REQUIRED statement path as well", async () => {
      const attackerId = "22222222-2222-4222-8222-222222222222";
      const victimAccountId = "11111111-1111-4111-8111-111111111111";

      vi.doMock("@/utils/auth", () => ({
        getAuthenticatedUser: vi.fn().mockResolvedValue({
          user: { id: attackerId },
          userId: attackerId,
          error: null,
        }),
      }));

      vi.doMock("@/utils/rateLimit", () => ({
        rateLimit: vi.fn().mockResolvedValue({ success: true, remaining: 9 }),
        clearInMemoryRateLimits: vi.fn(),
      }));

      const insertMock = vi.fn();
      vi.doMock("@/utils/supabase/admin", () => ({
        supabaseAdmin: {
          from: vi.fn((table: string) => {
            if (table === "accounts") {
              return {
                select: vi.fn().mockReturnValue({
                  eq: vi.fn().mockReturnValue({
                    eq: vi.fn().mockReturnValue({
                      maybeSingle: vi.fn().mockResolvedValue({ data: null, error: null }),
                    }),
                  }),
                }),
              };
            }
            return { insert: insertMock };
          }),
        },
      }));

      const { POST } = await import("@/app/api/v1/statements/upload/route");
      const formData = new FormData();
      formData.append("file", new File([Buffer.from("%PDF-1.4\n1 0 obj")], "stmt.pdf", { type: "application/pdf" }));
      formData.append("account_id", victimAccountId);
      formData.append("reconciliation_status", "DISCREPANCY");

      const req = new NextRequest("http://localhost:3000/api/v1/statements/upload", {
        method: "POST",
        body: formData,
      });

      const res = await POST(req);
      expect(res.status).toBe(403);
      expect(insertMock).not.toHaveBeenCalled();
    });
  });

  describe("2. Authoritative workspace wipe failure semantics", () => {
    it("fails closed with 500 WIPE_FAILED when fn_wipe_user_data RPC returns an error (never reports partial success)", async () => {
      const userId = "11111111-1111-4111-8111-111111111111";

      vi.doMock("@/utils/auth", () => ({
        getAuthenticatedUser: vi.fn().mockResolvedValue({
          user: { id: userId },
          userId,
          error: null,
          authTime: Math.floor(Date.now() / 1000) - 30,
        }),
      }));

      vi.doMock("@/utils/rateLimit", () => ({
        rateLimit: vi.fn().mockResolvedValue({ success: true, remaining: 4 }),
        clearInMemoryRateLimits: vi.fn(),
      }));

      vi.doMock("@/utils/supabase/admin", () => ({
        supabaseAdmin: {
          rpc: vi.fn().mockResolvedValue({ data: null, error: { message: "RPC timeout" } }),
          from: vi.fn(),
        },
      }));

      const { POST } = await import("@/app/api/v1/workspace/wipe/route");
      const req = new NextRequest("http://localhost:3000/api/v1/workspace/wipe", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ confirmation: "DELETE" }),
      });

      const res = await POST(req);
      expect(res.status).toBe(500);
      const json = await res.json();
      expect(json.success).toBe(false);
    });
  });

  describe("3. Fail-closed distributed rate limiting", () => {
    it("returns backend=fail_closed when Redis is unavailable and failClosed+enforceInTest are enabled", async () => {
      vi.doMock("@/utils/redis", () => ({
        isRedisConfigured: false,
        redis: null,
      }));

      const { rateLimit } = await import("@/utils/rateLimit");

      const res = await rateLimit("wipe:user-123", 5, 60, {
        failClosed: true,
        enforceInTest: true,
      });

      expect(res.success).toBe(false);
      expect(res.backend).toBe("fail_closed");
    });
  });

  describe("4. Crypto key isolation (no SUPABASE_SERVICE_ROLE_KEY decryption fallback in production)", () => {
    it("rejects SUPABASE_SERVICE_ROLE_KEY legacy decryption fallback in prod while supporting ENCRYPTION_LEGACY_KEY", async () => {
      const legacyKeyMaterial = "legacy-dedicated-migration-key-material-32-chars!";
      const serviceRoleSecret = "supabase-service-role-key-that-must-not-decrypt";
      const masterKey = "new-dedicated-encryption-master-key-material-32!";

      vi.stubEnv("NODE_ENV", "production");
      vi.stubEnv("ENCRYPTION_MASTER_KEY", legacyKeyMaterial);
      vi.stubEnv("SUPABASE_SERVICE_ROLE_KEY", serviceRoleSecret);

      const cryptoMod = await import("@/utils/crypto");
      const encryptedWithOldKey = cryptoMod.encryptSensitiveData("secret-api-token", "broker-credentials")!;
      expect(encryptedWithOldKey).toMatch(/^enc:v1:/);

      // Produce a ciphertext encrypted with the SUPABASE_SERVICE_ROLE_KEY material
      vi.stubEnv("ENCRYPTION_MASTER_KEY", serviceRoleSecret);
      const coupledCiphertext = cryptoMod.encryptSensitiveData("coupled-secret", "broker-credentials")!;
      expect(coupledCiphertext).toMatch(/^enc:v1:/);

      // Rotate to new ENCRYPTION_MASTER_KEY and configure dedicated ENCRYPTION_LEGACY_KEY
      vi.stubEnv("ENCRYPTION_MASTER_KEY", masterKey);
      vi.stubEnv("ENCRYPTION_LEGACY_KEY", legacyKeyMaterial);

      // Service-role-coupled ciphertext MUST fail to decrypt
      expect(() => cryptoMod.decryptSensitiveData(coupledCiphertext, "broker-credentials")).toThrow(
        /Decryption authentication verification failed|Unable to authenticate/i
      );

      // Explicit ENCRYPTION_LEGACY_KEY ciphertext succeeds
      expect(cryptoMod.decryptSensitiveData(encryptedWithOldKey, "broker-credentials")).toBe("secret-api-token");

      // Inspect lineage and rotate legacy ciphertext cleanly to active primary ENCRYPTION_MASTER_KEY
      expect(cryptoMod.inspectEncryptionLineage(encryptedWithOldKey, "broker-credentials")).toEqual({
        format: "enc_v1",
        keySource: "enc_v1_legacy",
        needsRotation: true,
      });

      const rotated = cryptoMod.reEncryptToPrimaryMasterKey(encryptedWithOldKey, "broker-credentials");
      expect(rotated.rotated).toBe(true);
      expect(rotated.previousSource).toBe("enc_v1_legacy");
      expect(rotated.value).not.toBe(encryptedWithOldKey);

      // Once ENCRYPTION_LEGACY_KEY is removed, rotated envelope still decrypts with ONLY primary ENCRYPTION_MASTER_KEY
      vi.stubEnv("ENCRYPTION_LEGACY_KEY", "");
      expect(cryptoMod.inspectEncryptionLineage(rotated.value, "broker-credentials")).toEqual({
        format: "enc_v1",
        keySource: "enc_v1_primary",
        needsRotation: false,
      });
      expect(cryptoMod.decryptSensitiveData(rotated.value, "broker-credentials")).toBe("secret-api-token");
    });
  });

  describe("5. Indian Assessment Year IST Rollover & AY 2027-28 Explicit Rules", () => {
    it("transitions fiscal year using Asia/Kolkata (IST) instead of UTC", async () => {
      const { getCurrentIndianAssessmentYear, STATUTORY_TAX_PRESETS } = await import("@/utils/taxRules");

      // 2026-03-31 18:00 UTC = 2026-03-31 23:30 IST -> FY 2025-26 -> AY 2026-2027
      expect(getCurrentIndianAssessmentYear(new Date("2026-03-31T18:00:00.000Z"))).toBe("2026-2027");
      // 2026-03-31 19:00 UTC = 2026-04-01 00:30 IST -> FY 2026-27 -> AY 2027-2028
      expect(getCurrentIndianAssessmentYear(new Date("2026-03-31T19:00:00.000Z"))).toBe("2027-2028");

      // AY 2027-2028 uses its own decoupled newRegime object
      expect(STATUTORY_TAX_PRESETS["2027-2028"].rules.newRegime).not.toBe(
        STATUTORY_TAX_PRESETS["2026-2027"].rules.newRegime
      );
    });
  });

  describe("6. Zerodha OAuth Callback CSRF State Binding", () => {
    it("rejects callback without signed OAuth state parameter or matching cookie", async () => {
      const userId = "11111111-1111-4111-8111-111111111111";
      vi.doMock("@/utils/auth", () => ({
        getAuthenticatedUser: vi.fn().mockResolvedValue({
          user: { id: userId },
          userId,
          error: null,
          authTime: Math.floor(Date.now() / 1000) - 30,
        }),
      }));

      vi.doMock("@/utils/rateLimit", () => ({
        rateLimit: vi.fn().mockResolvedValue({ success: true, remaining: 29 }),
      }));

      const { GET } = await import("@/app/api/v1/integrations/zerodha/callback/route");
      const req = new NextRequest(
        "https://arthax.vercel.app/api/v1/integrations/zerodha/callback?status=success&request_token=evil_req_tok"
      );

      const res = await GET(req);
      expect(res.status).toBe(307);
      const location = res.headers.get("location") || "";
      expect(location).toContain("zerodha_error=");
      expect(decodeURIComponent(location)).toMatch(/OAuth state/i);
    });
  });

  describe("7. MCP API Key Isolation", () => {
    it("rejects TELEGRAM_WEBHOOK_SECRET and INTERNAL_SERVICE_KEY on /api/v1/mcp", async () => {
      vi.doMock("@/utils/auth", () => ({
        getAuthenticatedUser: vi.fn().mockResolvedValue({ user: null, userId: null, error: "Unauthorized" }),
      }));

      vi.stubEnv("TELEGRAM_WEBHOOK_SECRET", "telegram-secret-123");
      vi.stubEnv("INTERNAL_SERVICE_KEY", "internal-secret-123");
      vi.stubEnv("TELEGRAM_AUTHORIZED_USER_ID", "11111111-1111-4111-8111-111111111111");

      const { POST } = await import("@/app/api/v1/mcp/route");
      for (const badKey of ["telegram-secret-123", "internal-secret-123"]) {
        const req = new NextRequest("http://localhost:3000/api/v1/mcp", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "x-api-key": badKey,
          },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
        });
        const res = await POST(req);
        expect(res.status).toBe(401);
      }
    });
  });

  describe("8. Transactional job_outbox worker", () => {
    it("recovers stale leases, claims queued jobs, dispatches RECONCILIATION, and marks completion", async () => {
      const rpcMock = vi.fn(async (fnName: string) => {
        if (fnName === "fn_recover_stale_outbox_jobs") return { data: 1, error: null };
        if (fnName === "fn_claim_outbox_jobs") {
          return {
            data: [
              {
                id: "job-1",
                user_id: "11111111-1111-4111-8111-111111111111",
                job_type: "RECONCILIATION",
                payload: { toleranceDays: 3 },
                priority: 5,
                attempts: 1,
              },
            ],
            error: null,
          };
        }
        if (fnName === "fn_reconcile_internal_transfers") return { data: { matched: 2 }, error: null };
        if (fnName === "fn_complete_outbox_job") return { data: null, error: null };
        return { data: null, error: null };
      });

      vi.doMock("@/utils/supabase/admin", () => ({
        supabaseAdmin: { rpc: rpcMock, from: vi.fn() },
      }));

      const { processOutboxBatch } = await import("@/utils/outboxWorker");
      const summary = await processOutboxBatch({ batchSize: 5 });

      expect(summary.success).toBe(true);
      expect(summary.recovered).toBe(1);
      expect(summary.claimed).toBe(1);
      expect(summary.completed).toBe(1);
      expect(summary.failed).toBe(0);
      expect(rpcMock).toHaveBeenCalledWith("fn_complete_outbox_job", expect.objectContaining({ p_job_id: "job-1" }));
    });

    it("fails batch reporting when fn_recover_stale_outbox_jobs errors even if no claimed job fails", async () => {
      const rpcMock = vi.fn(async (fnName: string) => {
        if (fnName === "fn_recover_stale_outbox_jobs") {
          return { data: null, error: { message: "lock timeout during recovery" } };
        }
        if (fnName === "fn_claim_outbox_jobs") return { data: [], error: null };
        return { data: null, error: null };
      });

      vi.doMock("@/utils/supabase/admin", () => ({
        supabaseAdmin: { rpc: rpcMock, from: vi.fn() },
      }));

      const { processOutboxBatch } = await import("@/utils/outboxWorker");
      const summary = await processOutboxBatch({ batchSize: 5 });

      expect(summary.success).toBe(false);
      expect(summary.status).toBe("failed");
      expect(summary.errors[0]).toContain("lock timeout during recovery");
    });

    it("rejects unimplemented job types (e.g. NETWORTH_SNAPSHOT) via fn_fail_outbox_job instead of fake completion", async () => {
      const rpcMock = vi.fn(async (fnName: string) => {
        if (fnName === "fn_recover_stale_outbox_jobs") return { data: 0, error: null };
        if (fnName === "fn_claim_outbox_jobs") {
          return {
            data: [
              {
                id: "job-noop",
                user_id: "11111111-1111-4111-8111-111111111111",
                job_type: "NETWORTH_SNAPSHOT",
                payload: {},
                priority: 5,
                attempts: 1,
              },
            ],
            error: null,
          };
        }
        return { data: null, error: null };
      });

      vi.doMock("@/utils/supabase/admin", () => ({
        supabaseAdmin: { rpc: rpcMock, from: vi.fn() },
      }));

      const { processOutboxBatch } = await import("@/utils/outboxWorker");
      const summary = await processOutboxBatch({ batchSize: 5 });

      expect(summary.success).toBe(false);
      expect(summary.failed).toBe(1);
      expect(summary.completed).toBe(0);
      expect(rpcMock).toHaveBeenCalledWith(
        "fn_fail_outbox_job",
        expect.objectContaining({ p_job_id: "job-noop" })
      );
      expect(rpcMock).not.toHaveBeenCalledWith("fn_complete_outbox_job", expect.anything());
    });
  });

  describe("9. Production fail-closed ingestion & workspace wipe verification", () => {
    it("fails closed with 503 when fn_ingest_bank_statement_atomic is missing in production (never falls back to non-atomic writes)", async () => {
      const userId = "11111111-1111-4111-8111-111111111111";
      vi.stubEnv("NODE_ENV", "production");

      vi.doMock("@/utils/auth", () => ({
        getAuthenticatedUser: vi.fn().mockResolvedValue({
          user: { id: userId },
          userId,
          error: null,
          authTime: Math.floor(Date.now() / 1000) - 30,
        }),
      }));

      vi.doMock("@/utils/rateLimit", () => ({
        rateLimit: vi.fn().mockResolvedValue({ success: true, remaining: 19 }),
      }));

      const insertSpy = vi.fn();
      vi.doMock("@/utils/supabase/admin", () => ({
        supabaseAdmin: {
          rpc: vi.fn().mockResolvedValue({
            data: null,
            error: { code: "PGRST202", message: "Could not find the function public.fn_ingest_bank_statement_atomic" },
          }),
          from: vi.fn((table: string) => {
            if (table === "bank_statements") {
              return {
                select: vi.fn().mockReturnValue({
                  eq: vi.fn().mockReturnValue({
                    eq: vi.fn().mockReturnValue({
                      maybeSingle: vi.fn().mockResolvedValue({ data: null, error: null }),
                    }),
                  }),
                }),
                insert: insertSpy,
              };
            }
            if (table === "accounts" || table === "statement_password_hints") {
              return {
                select: vi.fn().mockReturnValue({
                  eq: vi.fn().mockResolvedValue({ data: [], error: null }),
                }),
                insert: insertSpy,
              };
            }
            return { insert: insertSpy };
          }),
        },
      }));

      const origFetch = global.fetch;
      global.fetch = vi.fn().mockResolvedValue({
        ok: true,
        json: async () => ({
          result: {
            bank_name: "HDFC",
            parser_version: "2.0.0",
            metadata: {
              statement_period_start: "2026-04-01",
              statement_period_end: "2026-04-30",
              opening_balance: 10000,
              closing_balance: 9500,
            },
            validation: { is_valid: true, total_credits: 0, total_debits: 500, errors: [] },
            transactions: [
              {
                transaction_date: "2026-04-05",
                amount: 500,
                direction: "DEBIT",
                original_narration: "Coffee",
                normalized_narration: "Coffee",
              },
            ],
          },
        }),
      }) as unknown as typeof fetch;

      try {
        const { POST } = await import("@/app/api/v1/statements/upload/route");
        const formData = new FormData();
        formData.append("file", new File([Buffer.from("%PDF-1.4\n1 0 obj")], "prod.pdf", { type: "application/pdf" }));

        const req = new NextRequest("http://localhost:3000/api/v1/statements/upload", {
          method: "POST",
          body: formData,
        });

        const res = await POST(req);
        expect(res.status).toBe(503);
        expect(insertSpy).not.toHaveBeenCalled();
      } finally {
        global.fetch = origFetch;
      }
    });

    it("returns 503 SERVICE_UNAVAILABLE when failClosed distributed rate limit blocks sensitive financial mutations", async () => {
      const userId = "11111111-1111-4111-8111-111111111111";
      vi.doMock("@/utils/auth", () => ({
        getAuthenticatedUser: vi.fn().mockResolvedValue({
          user: { id: userId },
          userId,
          error: null,
          authTime: Math.floor(Date.now() / 1000) - 30,
        }),
      }));

      vi.doMock("@/utils/rateLimit", () => ({
        rateLimit: vi.fn().mockResolvedValue({
          success: false,
          limit: 60,
          remaining: 0,
          reset: 9999999999,
          backend: "fail_closed",
        }),
        checkAndSetIdempotency: vi.fn().mockResolvedValue(true),
      }));

      const { POST: bullionPost } = await import("@/app/api/v1/bullion/transactions/route");
      const req = new NextRequest("http://localhost:3000/api/v1/bullion/transactions", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          holding_id: "22222222-2222-4222-8222-222222222222",
          metal: "GOLD",
          type: "BUY",
          weight_grams: 1,
          price_per_gram: 7500,
        }),
      });

      const res = await bullionPost(req);
      expect(res.status).toBe(503);
    });

    it("verifies all user tables after workspace wipe while tolerating missing optional tables", async () => {
      const userId = "11111111-1111-4111-8111-111111111111";
      vi.doMock("@/utils/auth", () => ({
        getAuthenticatedUser: vi.fn().mockResolvedValue({
          user: { id: userId },
          userId,
          error: null,
          authTime: Math.floor(Date.now() / 1000) - 30,
        }),
      }));

      vi.doMock("@/utils/rateLimit", () => ({
        rateLimit: vi.fn().mockResolvedValue({ success: true, remaining: 4 }),
      }));

      vi.doMock("@/utils/redis", () => ({
        invalidateCachedData: vi.fn().mockResolvedValue(undefined),
        getUserCacheKey: vi.fn((u: string, k: string) => `${u}:${k}`),
        CACHE_KEYS: {
          ACCOUNTS: "accounts",
          INCOME: "income",
          EXPENSES: "expenses",
          TRANSFERS: "transfers",
          SETTINGS: "settings",
          PORTFOLIO: "portfolio",
          LEDGER: "ledger",
          BUDGETS: "budgets",
          FAMILY_MEMBERS: "family_members",
          FAMILY_RESPONSIBILITIES: "family_responsibilities",
          STOCKS: "stocks",
          MUTUAL_FUNDS: "mutual_funds",
          BONDS: "bonds",
          BULLION: "bullion",
          GOALS: "goals",
          ZERODHA: "zerodha",
          TELEGRAM: "telegram",
        },
      }));

      vi.doMock("@/utils/supabase/admin", () => ({
        supabaseAdmin: {
          rpc: vi.fn().mockResolvedValue({ data: { success: true }, error: null }),
          from: vi.fn((table: string) => {
            if (table === "net_worth_snapshots" || table === "user_classification_rules") {
              return {
                select: vi.fn().mockReturnValue({
                  eq: vi.fn().mockResolvedValue({
                    count: null,
                    error: { code: "42P01", message: `relation "public.${table}" does not exist` },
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
                    maybeSingle: vi.fn().mockResolvedValue({
                      data: { telegram_chat_id: null, telegram_link_token: null, tax_rule_overrides: {} },
                      error: null,
                    }),
                  }),
                }),
              };
            }
            return {
              select: vi.fn().mockReturnValue({
                eq: vi.fn().mockResolvedValue({ count: 0, error: null }),
              }),
            };
          }),
        },
      }));

      const { POST } = await import("@/app/api/v1/workspace/wipe/route");
      const req = new NextRequest("http://localhost:3000/api/v1/workspace/wipe", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ confirmation: "DELETE" }),
      });

      const res = await POST(req);
      expect(res.status).toBe(200);
      const json = await res.json();
      expect(json.success).toBe(true);
      expect(json.verifiedEmptyTables).toBeGreaterThanOrEqual(35);
      expect(json.skippedOptionalTables).toEqual(["net_worth_snapshots", "user_classification_rules"]);
    });
  });

  describe("10. P0 Statement upload RPC response status correctness & P1 Gmail atomic alignment", () => {
    it("NEVER returns HTTP 200 when fn_ingest_bank_statement_atomic returns success:false, blocked:true", async () => {
      const userId = "11111111-1111-4111-8111-111111111111";
      const accountId = "99999999-9999-4999-8999-999999999999";

      vi.doMock("@/utils/auth", () => ({
        getAuthenticatedUser: vi.fn().mockResolvedValue({
          user: { id: userId },
          userId,
          error: null,
          authTime: Math.floor(Date.now() / 1000) - 30,
        }),
      }));

      vi.doMock("@/utils/rateLimit", () => ({
        rateLimit: vi.fn().mockResolvedValue({ success: true, remaining: 19 }),
      }));

      vi.doMock("@/utils/supabase/admin", () => ({
        supabaseAdmin: {
          rpc: vi.fn().mockResolvedValue({
            data: {
              success: false,
              duplicate: false,
              blocked: true,
              statement_id: "stmt-blocked-rpc-1",
              reconciliation_status: "REVIEW_REQUIRED",
            },
            error: null,
          }),
          from: vi.fn((table: string) => {
            if (table === "accounts") {
              return {
                select: vi.fn().mockReturnValue({
                  eq: vi.fn().mockReturnValue({
                    eq: vi.fn().mockReturnValue({
                      maybeSingle: vi.fn().mockResolvedValue({ data: { id: accountId }, error: null }),
                    }),
                  }),
                }),
              };
            }
            if (table === "bank_statements") {
              return {
                select: vi.fn().mockReturnValue({
                  eq: vi.fn().mockReturnValue({
                    eq: vi.fn().mockReturnValue({
                      maybeSingle: vi.fn().mockResolvedValue({ data: null, error: null }),
                    }),
                  }),
                }),
              };
            }
            return {
              select: vi.fn().mockReturnValue({
                eq: vi.fn().mockResolvedValue({ data: [], error: null }),
              }),
            };
          }),
        },
      }));

      const origFetch = global.fetch;
      global.fetch = vi.fn().mockResolvedValue({
        ok: true,
        json: async () => ({
          result: {
            bank_name: "HDFC",
            parser_version: "2.0.0",
            metadata: {
              statement_period_start: "2026-04-01",
              statement_period_end: "2026-04-30",
              opening_balance: 10000,
              closing_balance: 9500,
            },
            validation: { is_valid: true, total_credits: 0, total_debits: 500, errors: [] },
            transactions: [
              {
                transaction_date: "2026-04-05",
                amount: 500,
                direction: "DEBIT",
                original_narration: "Coffee",
                normalized_narration: "Coffee",
              },
            ],
          },
        }),
      }) as unknown as typeof fetch;

      try {
        const { POST } = await import("@/app/api/v1/statements/upload/route");
        const formData = new FormData();
        formData.append("file", new File([Buffer.from("%PDF-1.4\n1 0 obj")], "blocked.pdf", { type: "application/pdf" }));
        formData.append("account_id", accountId);

        const req = new NextRequest("http://localhost:3000/api/v1/statements/upload", {
          method: "POST",
          body: formData,
        });

        const res = await POST(req);
        expect(res.status).toBe(422);
        const body = await res.json();
        expect(body.success).toBe(false);
        expect(body.importEligible).toBe(false);
        expect(body.statementId).toBe("stmt-blocked-rpc-1");
        expect(body.code).toBe("REVIEW_REQUIRED");
      } finally {
        global.fetch = origFetch;
      }
    });

    it("returns 200 on auto-created account upload without passing placeholder new: hashes in p_transactions", async () => {
      const userId = "11111111-1111-4111-8111-111111111111";
      const createdAccountId = "aaaa1111-1111-4111-8111-111111111111";
      let capturedRpcArgs: Record<string, unknown> | null = null;

      vi.doMock("@/utils/auth", () => ({
        getAuthenticatedUser: vi.fn().mockResolvedValue({
          user: { id: userId },
          userId,
          error: null,
          authTime: Math.floor(Date.now() / 1000) - 30,
        }),
      }));

      vi.doMock("@/utils/rateLimit", () => ({
        rateLimit: vi.fn().mockResolvedValue({ success: true, remaining: 19 }),
      }));

      vi.doMock("@/utils/transfers", () => ({
        reconcileInternalTransfers: vi.fn().mockResolvedValue({ transfersReconciled: 0 }),
      }));

      vi.doMock("@/lib/backend/cacheInvalidation", () => ({
        invalidateUserCaches: vi.fn().mockResolvedValue(undefined),
      }));

      vi.doMock("@/utils/supabase/admin", () => ({
        supabaseAdmin: {
          rpc: vi.fn(async (_name: string, args: Record<string, unknown>) => {
            capturedRpcArgs = args;
            return {
              data: {
                success: true,
                duplicate: false,
                account_id: createdAccountId,
                statement: { id: "stmt-new-acc-1" },
                imported_count: 1,
                duplicate_count: 0,
              },
              error: null,
            };
          }),
          from: vi.fn((table: string) => {
            if (table === "bank_statements") {
              return {
                select: vi.fn().mockReturnValue({
                  eq: vi.fn().mockReturnValue({
                    eq: vi.fn().mockReturnValue({
                      maybeSingle: vi.fn().mockResolvedValue({ data: null, error: null }),
                    }),
                  }),
                }),
              };
            }
            return {
              select: vi.fn().mockReturnValue({
                eq: vi.fn().mockResolvedValue({ data: [], error: null }),
              }),
            };
          }),
        },
      }));

      const origFetch = global.fetch;
      global.fetch = vi.fn().mockResolvedValue({
        ok: true,
        json: async () => ({
          result: {
            bank_name: "HDFC",
            parser_version: "2.0.0",
            metadata: {
              statement_period_start: "2026-04-01",
              statement_period_end: "2026-04-30",
              opening_balance: 10000,
              closing_balance: 9500,
              account_number_masked: "XXXX4421",
            },
            validation: { is_valid: true, total_credits: 0, total_debits: 500, errors: [] },
            transactions: [
              {
                transaction_date: "2026-04-05",
                amount: 500,
                direction: "DEBIT",
                original_narration: "Coffee",
                normalized_narration: "Coffee",
              },
            ],
          },
        }),
      }) as unknown as typeof fetch;

      try {
        const { POST } = await import("@/app/api/v1/statements/upload/route");
        const formData = new FormData();
        formData.append("file", new File([Buffer.from("%PDF-1.4\n1 0 obj")], "hdfc_new.pdf", { type: "application/pdf" }));

        const req = new NextRequest("http://localhost:3000/api/v1/statements/upload", {
          method: "POST",
          body: formData,
        });

        const res = await POST(req);
        expect(res.status).toBe(200);
        const body = await res.json();
        expect(body.success).toBe(true);
        expect(body.data.importedCount).toBe(1);
        expect(capturedRpcArgs).not.toBeNull();
        expect(capturedRpcArgs!.p_account_id).toBeNull();
        expect(capturedRpcArgs!.p_new_account_last_four).toBe("4421");
        const txs = capturedRpcArgs!.p_transactions as Array<Record<string, unknown>>;
        expect(txs[0]).not.toHaveProperty("dedup_hash");
      } finally {
        global.fetch = origFetch;
      }
    });

    it("routes Gmail statement sync through fn_ingest_bank_statement_atomic when SQL RPC is available", async () => {
      const userId = "11111111-1111-4111-8111-111111111111";
      const rpcCalls: string[] = [];
      const attachmentUpdates: Array<Record<string, unknown>> = [];
      const accountInsertSpy = vi.fn();

      vi.doMock("@/utils/transfers", () => ({
        reconcileInternalTransfers: vi.fn().mockResolvedValue({ transfersReconciled: 0 }),
      }));

      vi.doMock("@/utils/redis", () => ({
        invalidateCachedData: vi.fn().mockResolvedValue(undefined),
        getUserCacheKey: vi.fn((u: string, k: string) => `${u}:${k}`),
        CACHE_KEYS: {
          ACCOUNTS: "accounts",
          EXPENSES: "expenses",
          INCOME: "income",
          PORTFOLIO: "portfolio",
          LEDGER: "ledger",
          TRANSFERS: "transfers",
        },
      }));

      vi.doMock("@/utils/crypto", async () => {
        const actual = await vi.importActual<typeof import("@/utils/crypto")>("@/utils/crypto");
        return {
          ...actual,
          decryptSensitiveData: vi.fn().mockReturnValue("decrypted-token"),
          encryptSensitiveData: vi.fn((v: string) => `enc:v1:${v}`),
        };
      });

      const makeUpdateEqChain = () => {
        const chain: {
          eq: ReturnType<typeof vi.fn>;
          then: (onFulfilled: (v: { data: null; error: null }) => unknown) => Promise<unknown>;
        } = {
          eq: vi.fn(),
          then: (onFulfilled) => Promise.resolve({ data: null, error: null }).then(onFulfilled),
        };
        chain.eq.mockReturnValue(chain);
        return chain;
      };

      vi.doMock("@/utils/supabase/admin", () => ({
        supabaseAdmin: {
          rpc: vi.fn(async (name: string) => {
            rpcCalls.push(name);
            return {
              data: {
                success: true,
                duplicate: false,
                account_id: "aaaa2222-2222-4222-8222-222222222222",
                statement: { id: "gmail-stmt-1" },
                imported_count: 1,
                duplicate_count: 0,
              },
              error: null,
            };
          }),
          from: vi.fn((table: string) => {
            if (table === "gmail_integrations") {
              return {
                select: vi.fn().mockReturnValue({
                  eq: vi.fn().mockReturnValue({
                    maybeSingle: vi.fn().mockResolvedValue({
                      data: {
                        user_id: userId,
                        email_address: "user@gmail.com",
                        access_token_encrypted: "enc:v1:tok",
                        refresh_token_encrypted: "enc:v1:ref",
                        token_expiry: new Date(Date.now() + 3600000).toISOString(),
                        sync_status: "ACTIVE",
                        last_sync_at: "2026-04-01T00:00:00.000Z",
                      },
                      error: null,
                    }),
                  }),
                }),
                update: vi.fn().mockReturnValue(makeUpdateEqChain()),
              };
            }
            if (table === "statement_attachment_jobs") {
              return {
                select: vi.fn().mockReturnValue({
                  eq: vi.fn().mockReturnValue({
                    eq: vi.fn().mockResolvedValue({ data: [], error: null }),
                  }),
                }),
                upsert: vi.fn(async (payload: Record<string, unknown>) => {
                  attachmentUpdates.push(payload);
                  return { data: null, error: null };
                }),
              };
            }
            if (table === "accounts") {
              return {
                select: vi.fn().mockReturnValue({
                  eq: vi.fn().mockResolvedValue({ data: [], error: null }),
                }),
                insert: accountInsertSpy,
              };
            }
            return {
              select: vi.fn().mockReturnValue({
                eq: vi.fn().mockResolvedValue({ data: [], error: null }),
              }),
              insert: vi.fn().mockReturnValue({
                select: vi.fn().mockReturnValue({
                  single: vi.fn().mockResolvedValue({ data: { id: "job-1" }, error: null }),
                }),
              }),
              update: vi.fn().mockReturnValue(makeUpdateEqChain()),
            };
          }),
        },
      }));

      const origFetch = global.fetch;
      global.fetch = vi.fn().mockResolvedValue({
        ok: true,
        json: async () => ({
          success: true,
          messages_scanned: 1,
          skipped_non_financial: 0,
          failed_count: 0,
          statements: [
            {
              bank_name: "HDFC",
              file_name: "hdfc_gmail.pdf",
              file_hash: "gmail-file-hash-1",
              message_id: "msg-1",
              attachment_id: "att-1",
              parser_version: "2.0.0",
              metadata: {
                statement_period_start: "2026-04-01",
                statement_period_end: "2026-04-30",
                opening_balance: 1000,
                closing_balance: 1500,
              },
              validation: { is_valid: true, total_credits: 500, total_debits: 0, errors: [] },
              transactions: [
                {
                  transaction_date: "2026-04-10",
                  amount: 500,
                  direction: "CREDIT",
                  original_narration: "NEFT-SALARY",
                  normalized_narration: "Salary",
                },
              ],
            },
          ],
        }),
      }) as unknown as typeof fetch;

      try {
        const { syncUserGmailStatements } = await import("@/utils/gmail");
        const res = await syncUserGmailStatements(userId);
        expect(res.success).toBe(true);
        expect(res.transactionsImported).toBe(1);
        expect(rpcCalls).toContain("fn_ingest_bank_statement_atomic");
        expect(accountInsertSpy).not.toHaveBeenCalled();
        expect(attachmentUpdates.some((a) => a.status === "RECONCILED" && a.statement_id === "gmail-stmt-1")).toBe(true);
      } finally {
        global.fetch = origFetch;
      }
    });
  });
});
