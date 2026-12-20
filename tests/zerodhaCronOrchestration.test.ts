import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { NextRequest } from "next/server";

describe("Zerodha Multi-Owner Session Deduplication & Unified Automation Cron", () => {
  const originalEnv = process.env;

  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
    process.env = { ...originalEnv };
    (process.env as Record<string, string>).NODE_ENV = "test";
  });

  afterEach(() => {
    process.env = originalEnv;
    vi.doUnmock("@/utils/rateLimit");
    vi.doUnmock("@/utils/recurringJobs");
    vi.doUnmock("@/utils/zerodhaCron");
    vi.doUnmock("@/utils/zerodha");
    vi.doUnmock("@/utils/zerodhaAutoLogin");
    vi.doUnmock("@/utils/supabase/admin");
    vi.doUnmock("@/utils/auth");
    vi.restoreAllMocks();
  });

  it("calls performZerodhaAutoLogin only once when multiple authorized users share the same Kite account", async () => {
    process.env.ZERODHA_AUTHORIZED_USER_ID = "user-one,user-two";
    process.env.ZERODHA_USER_ID = "AB1234";
    process.env.ZERODHA_PASSWORD = "pw";
    process.env.ZERODHA_TOTP_SECRET = "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ";
    process.env.ZERODHA_API_KEY = "kite_key_1";
    process.env.ZERODHA_API_SECRET = "kite_secret_1";

    const performMock = vi.fn().mockResolvedValue({
      success: true,
      accessToken: "fresh-token-xyz",
      publicToken: "pub-token",
      requestToken: "req-token",
      profile: { client_id: "AB1234", user_name: "Test User" },
    });

    const syncMock = vi.fn().mockResolvedValue({
      success: true,
      stocksSynced: 3,
      bondsSynced: 1,
      fnoSynced: 0,
      mfSynced: 2,
      walletBalance: 500,
    });

    const upsertMock = vi.fn().mockResolvedValue({ error: null });

    vi.doMock("@/utils/supabase/admin", () => ({
      supabaseAdmin: {
        from: vi.fn().mockReturnValue({
          upsert: upsertMock,
          update: vi.fn().mockReturnValue({
            eq: vi.fn().mockResolvedValue({ error: null }),
          }),
        }),
      },
    }));

    vi.doMock("@/utils/zerodha", () => ({
      getZerodhaIntegration: vi.fn().mockResolvedValue({
        configured: true,
        connected: false,
        isTokenExpired: true,
        integration: {
          id: "int-1",
          user_id: "user-one",
          api_key: "kite_key_1",
          api_secret: "kite_secret_1",
          access_token: null,
          public_token: null,
          request_token: null,
          token_generated_at: null,
          user_profile: null,
          last_sync_at: null,
          last_sync_status: null,
          last_sync_error: null,
          last_sync_summary: null,
          is_active: true,
          created_at: "",
          updated_at: "",
        },
      }),
      syncAllZerodhaSections: syncMock,
    }));

    vi.doMock("@/utils/zerodhaAutoLogin", async () => {
      const actual = await vi.importActual<typeof import("@/utils/zerodhaAutoLogin")>("@/utils/zerodhaAutoLogin");
      return {
        ...actual,
        performZerodhaAutoLogin: performMock,
      };
    });

    const { runZerodhaCronSync } = await import("@/utils/zerodhaCron");
    const summary = await runZerodhaCronSync({ skipLock: true });

    expect(summary.success).toBe(true);
    expect(summary.status).toBe("completed");
    expect(summary.results).toHaveLength(2);
    expect(summary.results.every((r) => r.autoLoginSuccess && r.syncSuccess)).toBe(true);
    expect(performMock).toHaveBeenCalledTimes(1);
    expect(upsertMock).toHaveBeenCalledTimes(2);
    expect(syncMock).toHaveBeenCalledTimes(2);
    expect(syncMock).toHaveBeenNthCalledWith(1, "user-one");
    expect(syncMock).toHaveBeenNthCalledWith(2, "user-two");
  });

  it("awaits runRecurringJobs and runZerodhaCronSync in-process during unified automation cron", async () => {
    process.env.CRON_SECRET = "cron-secret-123";
    process.env.RUN_SUB_CRONS_IN_TEST = "1";

    const runRecurringMock = vi.fn().mockResolvedValue({
      success: true,
      processed: 2,
    });
    const runZerodhaMock = vi.fn().mockResolvedValue({
      status: "completed",
      success: true,
      results: [{ userId: "user-one", autoLoginSuccess: true, syncSuccess: true, stocksSynced: 5 }],
      timestamp: new Date().toISOString(),
    });

    vi.doMock("@/utils/recurringJobs", () => ({
      runRecurringJobs: runRecurringMock,
      computeNextRunDate: vi.fn(),
    }));

    vi.doMock("@/utils/zerodhaCron", () => ({
      runZerodhaCronSync: runZerodhaMock,
    }));

    vi.doMock("@/utils/supabase/admin", () => ({
      supabaseAdmin: {
        from: vi.fn().mockReturnValue({
          select: vi.fn().mockReturnThis(),
          eq: vi.fn().mockReturnThis(),
          lt: vi.fn().mockResolvedValue({ data: [], error: null }),
          neq: vi.fn().mockResolvedValue({ data: [], error: null }),
        }),
      },
    }));

    vi.doMock("@/utils/rateLimit", () => ({
      checkAndSetIdempotency: vi.fn().mockResolvedValue(true),
    }));

    const { GET } = await import("@/app/api/v1/automation/cron/route");
    const req = new NextRequest("https://arthax.vercel.app/api/v1/automation/cron", {
      method: "GET",
      headers: { authorization: "Bearer cron-secret-123" },
    });

    const res = await GET(req);
    expect(res.status).toBe(200);
    const body = await res.json();

    expect(runRecurringMock).toHaveBeenCalledTimes(1);
    expect(runZerodhaMock).toHaveBeenCalledTimes(1);
    expect(body.recurringJobs).toEqual({ success: true, processed: 2 });
    expect(body.zerodhaSync.success).toBe(true);
    expect(body.zerodhaSync.results[0].stocksSynced).toBe(5);
  });

  it("reports partial or failed overallStatus when recurringJobs or zerodhaSync fails", async () => {
    process.env.CRON_SECRET = "cron-secret-123";
    process.env.RUN_SUB_CRONS_IN_TEST = "1";

    vi.doMock("@/utils/recurringJobs", () => ({
      runRecurringJobs: vi.fn().mockResolvedValue({ success: false, processed: 0, errors: ["DB timeout"] }),
      computeNextRunDate: vi.fn(),
    }));

    vi.doMock("@/utils/zerodhaCron", () => ({
      runZerodhaCronSync: vi.fn().mockResolvedValue({ status: "completed", success: true, results: [] }),
    }));

    vi.doMock("@/utils/taxAutoUpdater", () => ({
      checkAndAutoUpdateTaxRules: vi.fn().mockResolvedValue({ updated: false }),
    }));

    vi.doMock("@/utils/supabase/admin", () => ({
      supabaseAdmin: {
        from: vi.fn().mockReturnValue({
          select: vi.fn().mockReturnThis(),
          eq: vi.fn().mockReturnThis(),
          lt: vi.fn().mockResolvedValue({ data: [], error: null }),
          neq: vi.fn().mockResolvedValue({ data: [], error: null }),
        }),
      },
    }));

    vi.doMock("@/utils/rateLimit", () => ({
      checkAndSetIdempotency: vi.fn().mockResolvedValue(true),
    }));

    const { GET } = await import("@/app/api/v1/automation/cron/route");
    const req = new NextRequest("https://arthax.vercel.app/api/v1/automation/cron", {
      method: "GET",
      headers: { authorization: "Bearer cron-secret-123" },
    });

    const res = await GET(req);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.status).toBe("partial");
  });

  it("queries api_key (not api_key_encrypted) in /api/v1/automation/status", async () => {
    const selectedCols: string[] = [];

    vi.doMock("@/utils/auth", () => ({
      getAuthenticatedUser: vi.fn().mockResolvedValue({
        user: { id: "user-1" },
        userId: "user-1",
        error: null,
      }),
    }));

    vi.doMock("@/utils/supabase/admin", () => ({
      supabaseAdmin: {
        from: vi.fn().mockImplementation((table: string) => ({
          select: vi.fn().mockImplementation((cols: string) => {
            if (table === "zerodha_integrations") selectedCols.push(cols);
            return {
              eq: vi.fn().mockReturnValue({
                maybeSingle: vi.fn().mockResolvedValue({ data: { id: "z-1", api_key: "key" }, error: null }),
                order: vi.fn().mockReturnValue({
                  limit: vi.fn().mockResolvedValue({ data: [], error: null }),
                }),
                then: (resolve: (v: { data: never[]; count: number }) => void) =>
                  resolve({ data: [], count: 0 }),
              }),
            };
          }),
        })),
      },
    }));

    const { GET } = await import("@/app/api/v1/automation/status/route");
    const req = new NextRequest("https://arthax.vercel.app/api/v1/automation/status");
    const res = await GET(req);
    expect(res.status).toBe(200);
    expect(selectedCols[0]).toContain("api_key");
    expect(selectedCols[0]).not.toContain("api_key_encrypted");
  });

  it("skips deleted/nonexistent auth users without creating orphan zerodha_integrations or accounts rows", async () => {
    process.env.ZERODHA_AUTHORIZED_USER_ID = "deleted-user-1";
    process.env.ZERODHA_API_KEY = "kite_key_1";
    process.env.ZERODHA_API_SECRET = "kite_secret_1";

    const upsertMock = vi.fn().mockResolvedValue({ error: null });
    const getUserByIdMock = vi.fn().mockResolvedValue({
      data: { user: null },
      error: { message: "User not found" },
    });

    vi.doMock("@/utils/supabase/admin", () => ({
      supabaseAdmin: {
        auth: {
          admin: {
            getUserById: getUserByIdMock,
          },
        },
        from: vi.fn().mockReturnValue({
          select: vi.fn().mockReturnThis(),
          eq: vi.fn().mockReturnThis(),
          maybeSingle: vi.fn().mockResolvedValue({ data: null, error: null }),
          upsert: upsertMock,
        }),
      },
    }));

    const { getZerodhaIntegration } = await import("@/utils/zerodha");
    const integrationRes = await getZerodhaIntegration("deleted-user-1");
    expect(integrationRes.integration).toBeNull();
    expect(upsertMock).not.toHaveBeenCalled();

    const { runZerodhaCronSync } = await import("@/utils/zerodhaCron");
    const cronSummary = await runZerodhaCronSync({ skipLock: true });
    expect(cronSummary.status).toBe("failed");
    expect(cronSummary.results[0]).toEqual({
      userId: "deleted-user-1",
      autoLoginSuccess: false,
      syncSuccess: false,
      error: "Authorized user does not exist in auth.users",
    });
    expect(getUserByIdMock).toHaveBeenCalledWith("deleted-user-1");
    expect(upsertMock).not.toHaveBeenCalled();
  });

  it("distinguishes transient Auth service outage from user-not-found: avoids provisioning orphans while continuing sync for already-persisted users", async () => {
    process.env.ZERODHA_AUTHORIZED_USER_ID = "valid-user-1,unprovisioned-user-2";
    process.env.ZERODHA_API_KEY = "kite_key_1";
    process.env.ZERODHA_API_SECRET = "kite_secret_1";
    process.env.ZERODHA_USER_ID = "AB1234";
    process.env.ZERODHA_PASSWORD = "pw";
    process.env.ZERODHA_TOTP_SECRET = "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ";

    const upsertMock = vi.fn().mockResolvedValue({ error: null });
    const getUserByIdMock = vi.fn().mockResolvedValue({
      data: { user: null },
      error: { status: 503, message: "Auth upstream temporarily unavailable" },
    });

    vi.doMock("@/utils/supabase/admin", () => ({
      supabaseAdmin: {
        auth: {
          admin: {
            getUserById: getUserByIdMock,
          },
        },
        from: vi.fn().mockImplementation((table: string) => ({
          select: vi.fn().mockReturnThis(),
          eq: vi.fn().mockImplementation((_col: string, val: unknown) => ({
            maybeSingle: vi.fn().mockResolvedValue({
              data:
                table === "zerodha_integrations" && val === "valid-user-1"
                  ? {
                      id: "int-existing",
                      user_id: "valid-user-1",
                      api_key: "kite_key_1",
                      api_secret: "kite_secret_1",
                      access_token: "token-today",
                      token_generated_at: new Date().toISOString(),
                    }
                  : null,
              error: null,
            }),
          })),
          upsert: upsertMock,
          update: vi.fn().mockReturnValue({
            eq: vi.fn().mockResolvedValue({ error: null }),
          }),
        })),
      },
    }));

    vi.doMock("@/utils/crypto", async (importOriginal) => {
      const orig = await importOriginal<typeof import("@/utils/crypto")>();
      return {
        ...orig,
        decryptSensitiveData: (v: string | null) => v,
        encryptSensitiveData: (v: string) => v,
      };
    });

    // Spy fetch inside syncAllZerodhaSections to fail cleanly without external HTTP while still proving valid-user-1 reached sync path
    const fetchSpy = vi.fn().mockRejectedValue(new Error("Offline test stub"));
    vi.stubGlobal("fetch", fetchSpy);

    const { runZerodhaCronSync } = await import("@/utils/zerodhaCron");
    const cronSummary = await runZerodhaCronSync({ skipLock: true });

    // Valid existing user reached sync flow despite 503 Auth outage (was NOT misclassified as deleted user);
    // Unprovisioned user refused to auto-create an orphan DB row and explicitly reported Auth outage.
    expect(upsertMock).not.toHaveBeenCalled();
    expect(cronSummary.results).toHaveLength(2);
    expect(cronSummary.results[0].userId).toBe("valid-user-1");
    expect(cronSummary.results[0].error).not.toContain("does not exist in auth.users");
    expect(cronSummary.results[1]).toEqual({
      userId: "unprovisioned-user-2",
      autoLoginSuccess: false,
      syncSuccess: false,
      error: "Auth service unavailable; skipped provisioning new integration",
    });
  });
});
