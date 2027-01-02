import { describe, it, expect, vi, beforeEach } from "vitest";
import fs from "fs";
import path from "path";
import { NextRequest } from "next/server";
import {
  DEFAULT_HIDDEN_SIDEBAR_TABS,
  SIDEBAR_MODULES,
  isSidebarTabVisible,
  sanitizeHiddenSidebarTabs,
} from "@/utils/sidebarPreferences";
import { NAV_ITEMS, resolveSidebarNavId } from "@/components/Sidebar";

describe("Sidebar Tab Unpacking & Visibility Preferences", () => {
  it("unpacks all previously consolidated hub sub-tabs into separate NAV_ITEMS entries", () => {
    const navIds = new Set(NAV_ITEMS.map((item) => item.id));
    const expectedIds = [
      "dashboard",
      "accounts",
      "income",
      "expenses",
      "budgets",
      "money-insights",
      "ledger",
      "stocks",
      "mutual-funds",
      "bonds",
      "gold-silver",
      "wealth-vault",
      "fno",
      "forex",
      "goals",
      "loans",
      "family",
      "tax",
      "tax-harvesting",
      "settings",
    ];

    for (const id of expectedIds) {
      expect(navIds.has(id)).toBe(true);
      expect(resolveSidebarNavId(id)).toBe(id);
    }
    expect(resolveSidebarNavId("profile")).toBe("settings");
  });

  it("removes HubSectionShell wrapper from HomeClient so sections render as standalone tabs", () => {
    const homeClient = fs.readFileSync(
      path.resolve(process.cwd(), "src/app/HomeClient.tsx"),
      "utf-8"
    );
    expect(homeClient).not.toContain("HubSectionShell");
    expect(homeClient).not.toContain("CASHFLOW_HUB_TABS");
    expect(homeClient).not.toContain("PORTFOLIO_HUB_TABS");
    expect(homeClient).not.toContain("STOCKS_HUB_TABS");
    expect(homeClient).not.toContain("BONDS_HUB_TABS");
    expect(homeClient).not.toContain("VAULT_HUB_TABS");
  });

  it("hides rarely used modules like Forex, F&O, Gold & Silver, and Tax Harvesting by default", () => {
    expect(DEFAULT_HIDDEN_SIDEBAR_TABS).toContain("forex");
    expect(DEFAULT_HIDDEN_SIDEBAR_TABS).toContain("fno");
    expect(DEFAULT_HIDDEN_SIDEBAR_TABS).toContain("gold-silver");
    expect(DEFAULT_HIDDEN_SIDEBAR_TABS).toContain("tax-harvesting");

    // Core & everyday tabs remain visible by default
    expect(isSidebarTabVisible("dashboard", DEFAULT_HIDDEN_SIDEBAR_TABS)).toBe(true);
    expect(isSidebarTabVisible("settings", DEFAULT_HIDDEN_SIDEBAR_TABS)).toBe(true);
    expect(isSidebarTabVisible("ledger", DEFAULT_HIDDEN_SIDEBAR_TABS)).toBe(true);
    expect(isSidebarTabVisible("expenses", DEFAULT_HIDDEN_SIDEBAR_TABS)).toBe(true);
    expect(isSidebarTabVisible("income", DEFAULT_HIDDEN_SIDEBAR_TABS)).toBe(true);
    expect(isSidebarTabVisible("stocks", DEFAULT_HIDDEN_SIDEBAR_TABS)).toBe(true);
    expect(isSidebarTabVisible("forex", DEFAULT_HIDDEN_SIDEBAR_TABS)).toBe(false);
    expect(isSidebarTabVisible("fno", DEFAULT_HIDDEN_SIDEBAR_TABS)).toBe(false);
  });

  it("never allows core tabs (dashboard, accounts, income, expenses, ledger, stocks, mutual-funds, settings) to be hidden", () => {
    const lockedIds = [
      "dashboard",
      "accounts",
      "income",
      "expenses",
      "ledger",
      "stocks",
      "mutual-funds",
      "settings",
    ];
    const sanitized = sanitizeHiddenSidebarTabs([...lockedIds, "fno", "forex", "unknown-id", 123]);
    expect(sanitized).toEqual(["fno", "forex"]);
    for (const id of lockedIds) {
      expect(isSidebarTabVisible(id, lockedIds)).toBe(true);
    }

    const modulesTabSrc = fs.readFileSync(
      path.resolve(process.cwd(), "src/components/settings/SettingsModulesTab.tsx"),
      "utf-8"
    );
    expect(modulesTabSrc).toContain("SIDEBAR_MODULES.filter((m) => !m.alwaysVisible)");
    expect(modulesTabSrc).not.toContain("Always On");
  });

  it("keeps SIDEBAR_MODULES in 1-to-1 sync with NAV_ITEMS", () => {
    const moduleIds = SIDEBAR_MODULES.map((m) => m.id);
    const navIds = NAV_ITEMS.map((n) => n.id);
    expect(moduleIds).toEqual(navIds);
  });
});

describe("/api/v1/user/settings sidebar_hidden_tabs persistence", () => {
  beforeEach(() => {
    vi.resetModules();
  });

  it("persists sidebar_hidden_tabs into retirement_assumptions while stripping locked core tabs", async () => {
    const upsertedPayloads: Array<Record<string, unknown>> = [];
    const mockSupabase = {
      from: vi.fn((table: string) => {
        if (table !== "user_settings") throw new Error(`Unexpected table: ${table}`);
        return {
          select: vi.fn(() => ({
            eq: vi.fn(() => ({
              limit: vi.fn().mockResolvedValue({
                data: [
                  {
                    name: "Saran",
                    theme: "dark",
                    retirement_assumptions: { target_corpus: 50000000 },
                  },
                ],
                error: null,
              }),
            })),
          })),
          upsert: vi.fn((payload: Record<string, unknown>) => {
            upsertedPayloads.push(payload);
            return {
              select: vi.fn(() => ({
                single: vi.fn().mockResolvedValue({
                  data: { id: "user-1", ...payload },
                  error: null,
                }),
              })),
            };
          }),
        };
      }),
    };

    vi.doMock("@/utils/auth", () => ({
      getAuthenticatedUser: vi.fn().mockResolvedValue({ user: { id: "user-1" }, userId: "user-1", error: null }),
    }));
    vi.doMock("@/utils/rateLimit", () => ({
      rateLimit: vi.fn().mockResolvedValue({ success: true, remaining: 39, limit: 40, reset: 12345 }),
      checkAndSetIdempotency: vi.fn().mockResolvedValue(true),
      releaseIdempotency: vi.fn().mockResolvedValue(undefined),
    }));
    vi.doMock("@/lib/backend/databaseIdempotency", () => ({
      claimDatabaseIdempotency: vi.fn().mockResolvedValue({ action: "FALLBACK", isFirstAttempt: true }),
      completeDatabaseIdempotency: vi.fn().mockResolvedValue(undefined),
      releaseDatabaseIdempotency: vi.fn().mockResolvedValue(undefined),
    }));
    vi.doMock("@/utils/supabase/admin", () => ({
      supabaseAdmin: mockSupabase,
    }));
    vi.doMock("@/lib/backend/cacheInvalidation", () => ({
      invalidateUserCaches: vi.fn().mockResolvedValue(undefined),
    }));

    const { PATCH } = await import("@/app/api/v1/user/settings/route");
    const res = await PATCH(
      new NextRequest("http://localhost:3000/api/v1/user/settings", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          sidebar_hidden_tabs: [
            "fno",
            "forex",
            "dashboard",
            "accounts",
            "income",
            "expenses",
            "ledger",
            "stocks",
            "mutual-funds",
            "settings",
          ],
        }),
      })
    );

    expect(res.status).toBe(200);
    expect(upsertedPayloads).toHaveLength(1);
    expect(upsertedPayloads[0].name).toBe("Saran");
    expect(upsertedPayloads[0].retirement_assumptions).toEqual({
      target_corpus: 50000000,
      sidebar_hidden_tabs: ["fno", "forex"],
    });
  });
});
