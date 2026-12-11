import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { NextRequest } from "next/server";
import { GET as handleGmailCronGet } from "@/app/api/v1/integrations/gmail/cron/route";
import {
  AUTO_SYNC_COOLDOWNS_MS,
  isProviderSyncDue,
  markClientAutoSyncNow,
  resetAutoSyncInFlightForTests,
  runSilentBackgroundAutoSync,
} from "@/utils/autoSyncClient";
import { supabaseAdmin } from "@/utils/supabase/admin";
import { syncUserGmailStatements } from "@/utils/gmail";

vi.mock("@/utils/supabase/admin", () => ({
  supabaseAdmin: {
    from: vi.fn(),
    rpc: vi.fn(),
  },
}));

vi.mock("@/utils/rateLimit", () => ({
  checkAndSetIdempotency: vi.fn().mockResolvedValue(true),
  releaseIdempotency: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("@/utils/gmail", () => ({
  syncUserGmailStatements: vi.fn(),
}));

describe("Gmail Periodic Cron & Silent Cooldown Auto-Sync", () => {
  const originalEnv = process.env;
  const originalWindow = globalThis.window;

  beforeEach(() => {
    vi.clearAllMocks();
    resetAutoSyncInFlightForTests();
    process.env = { ...originalEnv, CRON_SECRET: "test-cron-secret-12345" };

    const store = new Map<string, string>();
    globalThis.window = {
      localStorage: {
        getItem: (k: string) => store.get(k) ?? null,
        setItem: (k: string, v: string) => {
          store.set(k, v);
        },
        removeItem: (k: string) => {
          store.delete(k);
        },
      },
    } as unknown as Window & typeof globalThis;

    global.fetch = vi.fn();
  });

  afterEach(() => {
    process.env = originalEnv;
    globalThis.window = originalWindow;
  });

  it("rejects unauthorized Gmail cron triggers with 401 in production", async () => {
    (process.env as Record<string, string>).NODE_ENV = "production";
    delete (process.env as Record<string, unknown>).VITEST;

    const req = new NextRequest("http://localhost:3000/api/v1/integrations/gmail/cron", {
      method: "GET",
      headers: { authorization: "Bearer invalid-secret" },
    });

    const res = await handleGmailCronGet(req);
    expect(res.status).toBe(401);
  });

  it("skips fresh Gmail integrations (< 2h) and syncs stale active integrations", async () => {
    const freshIso = new Date(Date.now() - 30 * 60 * 1000).toISOString();
    const staleIso = new Date(Date.now() - 4 * 60 * 60 * 1000).toISOString();

    vi.mocked(supabaseAdmin.from).mockReturnValue({
      select: vi.fn().mockReturnThis(),
      neq: vi.fn().mockReturnThis(),
      order: vi.fn().mockReturnThis(),
      limit: vi.fn().mockResolvedValue({
        data: [
          {
            user_id: "usr-fresh",
            email_address: "fresh@example.com",
            sync_status: "ACTIVE",
            last_sync_at: freshIso,
          },
          {
            user_id: "usr-stale",
            email_address: "stale@example.com",
            sync_status: "ACTIVE",
            last_sync_at: staleIso,
          },
        ],
        error: null,
      }),
    } as never);

    vi.mocked(syncUserGmailStatements).mockResolvedValueOnce({
      success: true,
      statementsCount: 1,
      casStatementsCount: 1,
      transactionsImported: 8,
      duplicatesSkipped: 0,
      status: "COMPLETED",
    });

    const req = new NextRequest("http://localhost:3000/api/v1/integrations/gmail/cron", {
      method: "GET",
      headers: { authorization: "Bearer test-cron-secret-12345" },
    });

    const res = await handleGmailCronGet(req);
    expect(res.status).toBe(200);
    const json = await res.json();

    expect(syncUserGmailStatements).toHaveBeenCalledTimes(1);
    expect(syncUserGmailStatements).toHaveBeenCalledWith("usr-stale", {
      maxMessages: 15,
      lookbackDays: 14,
    });
    expect(json.processedUsers).toBe(1);
    expect(json.skippedFreshCount).toBe(1);
    expect(json.results[0].casStatementsCount).toBe(1);
  });

  it("enforces client and server cooldowns in isProviderSyncDue", () => {
    const now = 1_700_000_000_000;
    expect(
      isProviderSyncDue({
        userId: "u1",
        provider: "gmail",
        serverLastSyncAt: new Date(now - 5 * 60 * 1000).toISOString(),
        cooldownMs: AUTO_SYNC_COOLDOWNS_MS.gmail,
        nowMs: now,
      })
    ).toBe(false);

    expect(
      isProviderSyncDue({
        userId: "u1",
        provider: "gmail",
        serverLastSyncAt: new Date(now - 25 * 60 * 1000).toISOString(),
        cooldownMs: AUTO_SYNC_COOLDOWNS_MS.gmail,
        nowMs: now,
      })
    ).toBe(true);

    markClientAutoSyncNow("u1", "gmail", now - 2 * 60 * 1000);
    expect(
      isProviderSyncDue({
        userId: "u1",
        provider: "gmail",
        serverLastSyncAt: new Date(now - 25 * 60 * 1000).toISOString(),
        cooldownMs: AUTO_SYNC_COOLDOWNS_MS.gmail,
        nowMs: now,
      })
    ).toBe(false);
  });

  it("silently auto-syncs stale Gmail/Zerodha/Binance, detects password-required PDFs, and prevents immediate re-runs", async () => {
    const now = 1_700_000_000_000;
    const staleIso = new Date(now - 45 * 60 * 1000).toISOString();

    vi.mocked(global.fetch).mockImplementation(async (url: RequestInfo | URL) => {
      const s = String(url);
      if (s.includes("/api/v1/automation/status")) {
        return {
          ok: true,
          json: async () => ({
            automation: {
              gmail: { connected: true, syncStatus: "ACTIVE", lastSyncAt: staleIso },
              zerodha: { configured: true, active: true, lastSyncAt: staleIso },
              binance: { connected: true, lastSyncAt: staleIso },
              pendingAttachments: { passwordRequiredCount: 0 },
            },
          }),
        } as Response;
      }
      if (s.includes("/api/v1/integrations/gmail/sync")) {
        return {
          ok: false,
          status: 422,
          json: async () => ({
            success: false,
            error: { code: "PASSWORD_REQUIRED", message: "Password required for NSDL e-CAS statement(s)." },
          }),
        } as Response;
      }
      if (s.includes("/api/v1/integrations/zerodha/sync") || s.includes("/api/v1/crypto/binance/sync")) {
        return {
          ok: true,
          json: async () => ({ success: true }),
        } as Response;
      }
      return { ok: true, json: async () => ({}) } as Response;
    });

    const first = await runSilentBackgroundAutoSync({
      userId: "usr-auto-1",
      accessToken: "tok",
      nowMs: now,
    });

    expect(first.syncedProviders).toEqual(["gmail", "zerodha", "binance"]);
    expect(first.passwordRequiredDetected).toBe(true);
    expect(first.anyDataChanged).toBe(true);

    // Second call 1 minute later should skip all 3 sync POSTs because of client cooldown
    vi.mocked(global.fetch).mockClear();
    const second = await runSilentBackgroundAutoSync({
      userId: "usr-auto-1",
      accessToken: "tok",
      nowMs: now + 60_000,
    });

    expect(second.syncedProviders).toEqual([]);
    expect(global.fetch).toHaveBeenCalledTimes(1); // Only automation/status check, 0 sync POSTs
  });
});
