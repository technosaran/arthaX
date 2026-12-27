import fs from "node:fs";
import path from "node:path";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { NextRequest } from "next/server";
import { GET as handleGmailCronGet } from "@/app/api/v1/integrations/gmail/cron/route";
import {
  AUTO_SYNC_COOLDOWNS_MS,
  isProviderSyncDue,
  markClientAutoSyncNow,
  resetAutoSyncInFlightForTests,
  runMasterSync,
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
            auto_sync_enabled: true,
            last_sync_at: freshIso,
          },
          {
            user_id: "usr-stale",
            email_address: "stale@example.com",
            sync_status: "ACTIVE",
            auto_sync_enabled: true,
            last_sync_at: staleIso,
          },
          {
            user_id: "usr-optout",
            email_address: "optout@example.com",
            sync_status: "ACTIVE",
            auto_sync_enabled: false,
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
    expect(json.skippedFreshCount).toBe(2);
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
              gmail: { connected: true, syncStatus: "ACTIVE", autoSyncEnabled: true, lastSyncAt: staleIso },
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

  it("runMasterSync bypasses cooldowns, syncs all active providers concurrently, and isolates partial errors", async () => {
    const now = 1_700_000_000_000;
    const recentIso = new Date(now - 30_000).toISOString();
    markClientAutoSyncNow("usr-master-1", "gmail", now - 10_000);
    markClientAutoSyncNow("usr-master-1", "zerodha", now - 10_000);
    markClientAutoSyncNow("usr-master-1", "binance", now - 10_000);

    vi.mocked(global.fetch).mockImplementation(async (url: RequestInfo | URL) => {
      const s = String(url);
      if (s.includes("/api/v1/automation/status")) {
        return {
          ok: true,
          json: async () => ({
            automation: {
              gmail: { connected: true, syncStatus: "ACTIVE", lastSyncAt: recentIso },
              zerodha: { configured: true, active: true, lastSyncAt: recentIso },
              binance: { connected: true, lastSyncAt: recentIso },
              pendingAttachments: { passwordRequiredCount: 0 },
            },
          }),
        } as Response;
      }
      if (s.includes("/api/v1/integrations/gmail/sync")) {
        return {
          ok: true,
          json: async () => ({
            success: true,
            data: { statementsCount: 2, casStatementsCount: 1, transactionsImported: 5, investmentTransactionsImported: 3 },
          }),
        } as Response;
      }
      if (s.includes("/api/v1/integrations/zerodha/sync")) {
        return {
          ok: false,
          status: 400,
          json: async () => ({
            success: false,
            error: { message: "Zerodha session expired. Re-login required." },
          }),
        } as Response;
      }
      if (s.includes("/api/v1/crypto/binance/sync")) {
        return {
          ok: true,
          json: async () => ({ success: true }),
        } as Response;
      }
      return { ok: true, json: async () => ({}) } as Response;
    });

    const outcome = await runMasterSync({
      userId: "usr-master-1",
      accessToken: "tok",
      nowMs: now,
    });

    expect(outcome.statusFetchFailed).toBe(false);
    expect(outcome.syncedProviders).toEqual(expect.arrayContaining(["gmail", "binance"]));
    expect(outcome.syncedProviders).not.toContain("zerodha");
    expect(outcome.gmailStatementsCount).toBe(2);
    expect(outcome.casStatementsCount).toBe(1);
    expect(outcome.gmailTransactionsImported).toBe(8);
    expect(outcome.anyDataChanged).toBe(true);
    expect(outcome.errors).toEqual([
      { provider: "zerodha", message: "Zerodha session expired. Re-login required." },
    ]);
  });

  it("removes Sync Email & Sync Zerodha buttons from AccountsSection header and places single Master Sync button in TopNav header", () => {
    const accountsSrc = fs.readFileSync(
      path.resolve(process.cwd(), "src/components/AccountsSection.tsx"),
      "utf8"
    );
    const topNavSrc = fs.readFileSync(
      path.resolve(process.cwd(), "src/components/TopNav.tsx"),
      "utf8"
    );

    expect(accountsSrc).not.toContain('"Sync Email"');
    expect(accountsSrc).not.toContain('"Sync Zerodha"');
    expect(topNavSrc).toContain('aria-label="Master sync all accounts and data"');
    expect(topNavSrc).toContain("runMasterSync");
  });

  it("removes Sync Email / Sync Mail buttons from all other section headers", () => {
    const sections = [
      "BondsSection.tsx",
      "ExpensesSection.tsx",
      "MutualFundsSection.tsx",
      "StocksSection.tsx",
    ];
    for (const file of sections) {
      const src = fs.readFileSync(
        path.resolve(process.cwd(), "src/components", file),
        "utf8"
      );
      expect(src).not.toContain('"Sync Email"');
      expect(src).not.toContain("Sync Mail");
    }
  });

  it("runMasterSync retries transient 'Failed to fetch' network errors and formats persistent failures cleanly", async () => {
    const now = 1_700_000_000_000;
    const recentIso = new Date(now - 30_000).toISOString();
    let gmailAttempts = 0;

    vi.mocked(global.fetch).mockImplementation(async (url: RequestInfo | URL) => {
      const s = String(url);
      if (s.includes("/api/v1/automation/status")) {
        return {
          ok: true,
          json: async () => ({
            automation: {
              gmail: { connected: true, syncStatus: "ACTIVE", lastSyncAt: recentIso },
              zerodha: { configured: true, active: true, lastSyncAt: recentIso },
              binance: { connected: true, lastSyncAt: recentIso },
              pendingAttachments: { passwordRequiredCount: 0 },
            },
          }),
        } as Response;
      }
      if (s.includes("/api/v1/integrations/gmail/sync")) {
        gmailAttempts += 1;
        if (gmailAttempts === 1) {
          throw new TypeError("Failed to fetch (arthax.vercel.app)");
        }
        return {
          ok: true,
          json: async () => ({ success: true, data: { statementsCount: 1, transactionsImported: 2 } }),
        } as Response;
      }
      if (s.includes("/api/v1/integrations/zerodha/sync")) {
        throw new TypeError("Failed to fetch (arthax.vercel.app)");
      }
      if (s.includes("/api/v1/crypto/binance/sync")) {
        return { ok: true, json: async () => ({ success: true }) } as Response;
      }
      return { ok: true, json: async () => ({}) } as Response;
    });

    const outcome = await runMasterSync({
      userId: "usr-retry-1",
      accessToken: "tok",
      nowMs: now,
    });

    expect(gmailAttempts).toBe(2);
    expect(outcome.syncedProviders).toEqual(expect.arrayContaining(["gmail", "binance"]));
    expect(outcome.errors).toEqual([
      {
        provider: "zerodha",
        message: "Network connection interrupted reaching server. Please refresh and try again.",
      },
    ]);
  });

  it("keeps silent background Gmail sync disabled unless autoSyncEnabled is explicitly true", async () => {
    const now = 1_700_000_000_000;
    const staleIso = new Date(now - 45 * 60 * 1000).toISOString();
    let gmailSyncCalled = false;

    vi.mocked(global.fetch).mockImplementation(async (url: RequestInfo | URL) => {
      const s = String(url);
      if (s.includes("/api/v1/automation/status")) {
        return {
          ok: true,
          json: async () => ({
            automation: {
              gmail: { connected: true, syncStatus: "ACTIVE", autoSyncEnabled: false, lastSyncAt: staleIso },
              zerodha: { configured: false, active: false },
              binance: { connected: false },
              pendingAttachments: { passwordRequiredCount: 0 },
            },
          }),
        } as Response;
      }
      if (s.includes("/api/v1/integrations/gmail/sync")) {
        gmailSyncCalled = true;
        return { ok: true, json: async () => ({ success: true, data: {} }) } as Response;
      }
      return { ok: true, json: async () => ({}) } as Response;
    });

    const outcome = await runSilentBackgroundAutoSync({
      userId: "usr-gmail-optout-1",
      accessToken: "tok",
      nowMs: now,
    });

    expect(gmailSyncCalled).toBe(false);
    expect(outcome.syncedProviders).not.toContain("gmail");
  });
});
