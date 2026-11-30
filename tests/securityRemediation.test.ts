import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { NextRequest } from "next/server";

describe("ArthaX Audit Remediation Regression Suite", () => {
  beforeEach(() => {
    vi.doUnmock("@/utils/rateLimit");
    vi.doUnmock("@/utils/redis");
    vi.doUnmock("@/utils/auth");
    vi.doUnmock("@/utils/supabase/admin");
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
    it("rejects SHORTCUTS_API_KEY and INTERNAL_SERVICE_KEY on /api/v1/mcp", async () => {
      vi.doMock("@/utils/auth", () => ({
        getAuthenticatedUser: vi.fn().mockResolvedValue({ user: null, userId: null, error: "Unauthorized" }),
      }));

      vi.stubEnv("SHORTCUTS_API_KEY", "shortcuts-secret-123");
      vi.stubEnv("INTERNAL_SERVICE_KEY", "internal-secret-123");
      vi.stubEnv("SHORTCUTS_AUTHORIZED_USER_ID", "11111111-1111-4111-8111-111111111111");

      const { POST } = await import("@/app/api/v1/mcp/route");
      for (const badKey of ["shortcuts-secret-123", "internal-secret-123"]) {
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
  });
});
