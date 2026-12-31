import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { NextRequest } from "next/server";
import {
  formatINRClean,
  formatINRWhole,
  summarizeAccountBalances,
  sumMoney,
} from "@/utils/money";
import {
  formatChartMonthLabels,
  formatDisplayDate,
  formatLastUpdatedStamp,
} from "@/utils/monthUtils";
import { getAccountAllocationLabel } from "@/utils/accountGuards";
import { callPythonAfceAsgi } from "./helpers/pythonAfceTestBridge";
import {
  formatPlainLanguageBannerReason,
  getBannerSnoozeKey,
  isBannerSnoozed,
  persistBannerSnooze,
} from "@/components/EmailStatementStatusBanner";

describe("Portfolio Data Audit Remediation (H2, H10, M5, M9, Low)", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.resetModules();
  });

  describe("H2: Zerodha Cash-Only Margin & Broker Cash Labeling", () => {
    it("excludes pledged collateral from Zerodha broker margin cash", async () => {
      const { computeZerodhaCashMarginBalance } = await import("@/utils/zerodha");

      // Case 1: live_balance present alongside collateral -> uses live_balance only
      expect(
        computeZerodhaCashMarginBalance({
          equity: {
            net: 125000,
            available: { cash: 25000, collateral: 100000, live_balance: 25000 },
          },
          commodity: {
            net: 5000,
            available: { cash: 5000, collateral: 0, live_balance: 5000 },
          },
        })
      ).toBe(30000);

      // Case 2: only net & collateral present -> subtracts pledged collateral
      expect(
        computeZerodhaCashMarginBalance({
          equity: {
            net: 108500.5,
            available: { collateral: 100000 },
          },
        })
      ).toBe(8500.5);

      // Case 3: legacy cash-only payload
      expect(
        computeZerodhaCashMarginBalance({
          equity: { available: { cash: 1234.56 } },
        })
      ).toBe(1234.56);
    });

    it("labels Zerodha and INVESTMENT accounts as Broker Cash separate from Stocks", () => {
      expect(
        getAccountAllocationLabel({ name: "Zerodha Trading & Demat", type: "INVESTMENT" })
      ).toBe("Broker Cash (Zerodha margin)");
      expect(getAccountAllocationLabel({ name: "Kite Wallet", type: "INVESTMENT" })).toBe(
        "Broker Cash (Zerodha margin)"
      );
      expect(getAccountAllocationLabel({ name: "Groww Balance", type: "INVESTMENT" })).toBe(
        "Broker Cash"
      );
      expect(getAccountAllocationLabel({ name: "HDFC Bank", type: "Savings Account" })).toBe(
        "Savings Account"
      );
    });

    it("invalidates ANALYTICS and STOCKS caches via invalidateUserCaches during Zerodha sync", async () => {
      vi.resetModules();
      const invalidateMock = vi.fn<(userId: string, targets: string[]) => Promise<void>>(async () => {});
      vi.doMock("@/lib/backend/cacheInvalidation", () => ({
        invalidateUserCaches: invalidateMock,
      }));
      vi.doMock("@/utils/supabase/admin", () => ({
        supabaseAdmin: {
          from: vi.fn((table: string) => {
            if (table === "zerodha_integrations") {
              return {
                select: () => ({
                  eq: () => ({
                    maybeSingle: async () => ({
                      data: {
                        user_id: "u-h2",
                        api_key: "k1",
                        api_secret: "s1",
                        access_token: "t1",
                        token_generated_at: new Date().toISOString(),
                      },
                      error: null,
                    }),
                  }),
                }),
                update: () => ({ eq: async () => ({ error: null }) }),
              };
            }
            if (table === "accounts") {
              return {
                select: () => ({
                  eq: () => ({
                    or: () => ({
                      order: () => ({
                        limit: async () => ({ data: [{ id: "acc-z", balance: 0 }], error: null }),
                      }),
                    }),
                  }),
                }),
                update: () => ({ eq: () => ({ eq: async () => ({ error: null }) }) }),
              };
            }
            return {
              select: () => ({
                eq: () => ({
                  or: async () => ({ data: [], error: null }),
                  then: (resolve: (v: unknown) => void) => resolve({ data: [], error: null }),
                }),
              }),
              upsert: async () => ({ error: null }),
              delete: () => ({
                eq: () => ({
                  eq: async () => ({ error: null }),
                  in: async () => ({ error: null }),
                }),
              }),
            };
          }),
        },
      }));
      vi.doMock("@/utils/crypto", () => ({
        decryptSensitiveData: (v: string) => v,
        encryptSensitiveData: (v: string) => v,
      }));
      vi.doMock("@/utils/logger", () => ({
        logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
      }));
      vi.stubGlobal(
        "fetch",
        vi.fn(async (url: string) => {
          if (url.includes("/portfolio/holdings") || url.includes("/mf/holdings")) {
            return { ok: true, text: async () => JSON.stringify({ data: [] }) };
          }
          if (url.includes("/portfolio/positions")) {
            return { ok: true, text: async () => JSON.stringify({ data: { net: [] } }) };
          }
          if (url.includes("/user/margins")) {
            return {
              ok: true,
              text: async () =>
                JSON.stringify({
                  data: {
                    equity: {
                      net: 55000,
                      available: { live_balance: 5000, collateral: 50000 },
                    },
                  },
                }),
            };
          }
          return { ok: true, text: async () => JSON.stringify({ data: {} }) };
        })
      );

      const { syncAllZerodhaSections } = await import("@/utils/zerodha");
      const res = await syncAllZerodhaSections("u-h2");
      expect(res.success).toBe(true);
      expect(res.walletBalance).toBe(5000);
      expect(invalidateMock).toHaveBeenCalledTimes(1);
      expect(invalidateMock.mock.calls[0][0]).toBe("u-h2");
      expect(invalidateMock.mock.calls[0][1]).toEqual(
        expect.arrayContaining(["ANALYTICS", "STOCKS", "ACCOUNTS"])
      );
    });
  });

  describe("H10: Banner Plain-Language Reasons & 7-Day Snooze", () => {
    it("translates raw parser error codes into calm plain-language reasons", () => {
      expect(
        formatPlainLanguageBannerReason({
          id: "1",
          filename: "sbi.pdf",
          bank_name: "SBI",
          status: "DISCREPANCY",
          error_code: "DISCREPANCY",
          error_message: "Decimal mismatch total_debits=987654321",
        })
      ).toBe("Statement totals did not match the PDF summary, so nothing was imported yet.");

      expect(
        formatPlainLanguageBannerReason({
          id: "2",
          filename: "hdfc.pdf",
          bank_name: "HDFC",
          status: "FAILED",
          error_code: "EMPTY_DOCUMENT_TEXT",
          error_message: "PyMuPDF returned 0 chars",
        })
      ).toBe("We could not read transactions from this PDF format automatically.");
    });

    it("persists and honors 7-day snooze scoped across Accounts & Expenses", () => {
      const store = new Map<string, string>();
      vi.stubGlobal("window", {
        localStorage: {
          getItem: (k: string) => store.get(k) ?? null,
          setItem: (k: string, v: string) => store.set(k, v),
          removeItem: (k: string) => store.delete(k),
        },
      });

      const now = 1_765_800_000_000;
      expect(isBannerSnoozed("u1", "accounts", "pending_error", now)).toBe(false);
      persistBannerSnooze("u1", "accounts", "pending_error", now);
      expect(store.has(getBannerSnoozeKey("u1", "accounts", "pending_error"))).toBe(true);
      expect(isBannerSnoozed("u1", "accounts", "pending_error", now + 6 * 86400_000)).toBe(true);
      expect(isBannerSnoozed("u1", "accounts", "pending_error", now + 8 * 86400_000)).toBe(false);
    });
  });

  describe("M5 & M9: Liability Credit Balance, Money Precision & Unified Dates", () => {
    it("treats negative liability balances (credit card overpayments) as credit surplus instead of debt", async () => {
      const accounts = [
        { name: "HDFC Savings", type: "Savings Account", classification: "asset", balance: 10000 },
        { name: "ICICI Credit Card", type: "Credit Card", classification: "liability", balance: -500 },
        { name: "Axis Credit Card", type: "Credit Card", classification: "liability", balance: 2000 },
      ];

      const summary = summarizeAccountBalances(accounts);
      expect(summary.liquidAssets).toBe(10500);
      expect(summary.totalLiabilities).toBe(2000);
      expect(summary.netAccountBalance).toBe(8500);

      const engineRes = await callPythonAfceAsgi<{
        total_liquid_accounts: string;
        total_liabilities: string;
        net_worth: string;
      }>("/api/py/calculations/networth", { accounts });
      expect(Number(engineRes.total_liquid_accounts)).toBe(10500);
      expect(Number(engineRes.total_liabilities)).toBe(2000);
      expect(Number(engineRes.net_worth)).toBe(8500);
    });

    it("eliminates float-reduce drift and formats INR & dates consistently", () => {
      expect(sumMoney([0.1, 0.2, 19.99, 5.01])).toBe(25.3);
      expect(formatINRClean(150000)).toBe("₹1,50,000");
      expect(formatINRClean(150000.5)).toBe("₹1,50,000.50");
      expect(formatINRWhole(150000)).toBe("₹1,50,000");

      // Date-only YYYY-MM-DD stays on exact calendar date regardless of local timezone
      expect(formatDisplayDate("2026-12-15")).toContain("15");
      expect(formatDisplayDate("2026-12-15")).toContain("Dec");
      expect(formatChartMonthLabels(new Date(Date.UTC(2026, 11, 15))).short).toBe("Dec");
      expect(formatLastUpdatedStamp(Date.now())).toMatch(/^Last updated /);
    });
  });

  describe("Low: Public Market-Data Proxies ?refresh=true Auth Guard", () => {
    beforeEach(() => {
      vi.resetModules();
    });

    it("ignores ?refresh=true for unauthenticated callers on /api/v1/stocks/quote and honors it for authenticated callers", async () => {
      const fetchBatchMock = vi.fn(async () => ({
        quotes: {},
        cachedCount: 0,
        fetchedCount: 0,
        anyFallback: false,
      }));
      const getAuthMock = vi.fn();

      vi.doMock("@/lib/backend/marketValuation", () => ({
        fetchBatchStockQuotes: fetchBatchMock,
        getIndianMarketStatus: () => ({
          isOpen: false,
          phase: "CLOSED",
          message: "Closed",
          istTime: "08:00 PM",
        }),
      }));
      vi.doMock("@/utils/auth", () => ({
        getAuthenticatedUser: getAuthMock,
      }));
      vi.doMock("@/utils/rateLimit", () => ({
        rateLimit: vi.fn(async () => ({ success: true, remaining: 100 })),
      }));

      const { GET } = await import("@/app/api/v1/stocks/quote/route");

      // Unauthenticated ?refresh=true -> forceRefresh must be false
      getAuthMock.mockResolvedValueOnce({ user: null, userId: null, error: "Unauthorized" });
      const anonReq = new NextRequest("https://arthax.vercel.app/api/v1/stocks/quote?symbols=TCS:NSE&refresh=true");
      const anonRes = await GET(anonReq);
      expect(anonRes.status).toBe(200);
      expect(fetchBatchMock).toHaveBeenLastCalledWith(
        [{ symbol: "TCS", exchange: "NSE" }],
        { forceRefresh: false }
      );

      // Authenticated ?refresh=true -> forceRefresh must be true
      getAuthMock.mockResolvedValueOnce({ user: { id: "u1" }, userId: "u1", error: null });
      const authReq = new NextRequest("https://arthax.vercel.app/api/v1/stocks/quote?symbols=TCS:NSE&refresh=true");
      const authRes = await GET(authReq);
      expect(authRes.status).toBe(200);
      expect(fetchBatchMock).toHaveBeenLastCalledWith(
        [{ symbol: "TCS", exchange: "NSE" }],
        { forceRefresh: true }
      );
    });

    it("ignores ?refresh=true for unauthenticated callers on /api/v1/bullion/rates and honors it for authenticated callers", async () => {
      const fetchBullionMock = vi.fn(async () => ({
        rates: { usdinr: 85.0 },
        cached: true,
        source: "redis",
        isFallback: false,
      }));
      const getAuthMock = vi.fn();

      vi.doMock("@/lib/backend/marketValuation", () => ({
        fetchLiveBullionRates: fetchBullionMock,
      }));
      vi.doMock("@/utils/auth", () => ({
        getAuthenticatedUser: getAuthMock,
      }));
      vi.doMock("@/utils/rateLimit", () => ({
        rateLimit: vi.fn(async () => ({ success: true, remaining: 100 })),
      }));

      const { GET } = await import("@/app/api/v1/bullion/rates/route");

      getAuthMock.mockResolvedValueOnce({ user: null, userId: null, error: "Unauthorized" });
      const anonRes = await GET(
        new NextRequest("https://arthax.vercel.app/api/v1/bullion/rates?refresh=true")
      );
      expect(anonRes.status).toBe(200);
      expect(fetchBullionMock).toHaveBeenLastCalledWith({
        forceRefresh: false,
        allowEmergencyFallback: true,
      });

      getAuthMock.mockResolvedValueOnce({ user: { id: "u1" }, userId: "u1", error: null });
      const authRes = await GET(
        new NextRequest("https://arthax.vercel.app/api/v1/bullion/rates?refresh=true")
      );
      expect(authRes.status).toBe(200);
      expect(fetchBullionMock).toHaveBeenLastCalledWith({
        forceRefresh: true,
        allowEmergencyFallback: true,
      });
    });
  });
});
