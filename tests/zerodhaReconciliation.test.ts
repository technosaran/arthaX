import { describe, it, expect, vi, beforeEach } from "vitest";

const mockFrom = vi.fn();
const mockFetch = vi.fn();

vi.mock("@/utils/supabase/admin", () => ({
  supabaseAdmin: {
    from: (...args: unknown[]) => mockFrom(...args),
  },
}));

vi.mock("@/utils/crypto", () => ({
  decryptSensitiveData: (v: string) => v,
  encryptSensitiveData: (v: string) => v,
}));

vi.mock("@/utils/logger", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

vi.mock("@/utils/redis", () => ({
  invalidateCachedData: vi.fn(async () => {}),
  getUserCacheKey: (u: string, k: string) => `${u}:${k}`,
  CACHE_KEYS: {
    ACCOUNTS: "accounts",
    STOCKS: "stocks",
    BONDS: "bonds",
    MUTUAL_FUNDS: "mutual_funds",
    PORTFOLIO: "portfolio",
  },
}));

vi.stubGlobal("fetch", mockFetch);

import { syncAllZerodhaSections } from "@/utils/zerodha";

describe("Zerodha Multi-Demat Isolation & ISIN Sync", () => {
  const upsertedCalls: Array<{ table: string; rows: any[]; opts: any }> = [];
  const deletedCalls: Array<{ table: string; ids: string[] }> = [];

  beforeEach(() => {
    vi.clearAllMocks();
    upsertedCalls.length = 0;
    deletedCalls.length = 0;
  });

  it("persists isin, source='zerodha_api', demat_account='ZERODHA', and preserves Groww/CAS holdings on cleanup", async () => {
    mockFetch.mockImplementation(async (url: string) => {
      if (url.includes("/portfolio/holdings")) {
        return {
          ok: true,
          json: async () => ({
            data: [
              {
                tradingsymbol: "RELIANCE",
                exchange: "NSE",
                isin: "INE002A01018",
                quantity: 10,
                t1_quantity: 0,
                average_price: 2500,
                last_price: 2900,
              },
            ],
          }),
        };
      }
      if (url.includes("/mf/holdings")) {
        return {
          ok: true,
          json: async () => ({
            data: [
              {
                tradingsymbol: "INF879O01027",
                fund: "Parag Parikh Flexi Cap",
                folio: "COIN_DEMAT",
                quantity: 20,
                average_price: 80,
                last_price: 86,
              },
            ],
          }),
        };
      }
      if (url.includes("/portfolio/positions")) {
        return { ok: true, json: async () => ({ data: { net: [] } }) };
      }
      if (url.includes("/user/margins")) {
        return { ok: true, json: async () => ({ data: { equity: { available: { cash: 1000 } } } }) };
      }
      return { ok: true, json: async () => ({ data: {} }) };
    });

    mockFrom.mockImplementation((table: string) => {
      if (table === "zerodha_integrations") {
        return {
          select: () => ({
            eq: () => ({
              maybeSingle: async () => ({
                data: {
                  user_id: "u1",
                  api_key: "k1",
                  api_secret: "s1",
                  access_token: "t1",
                  token_generated_at: new Date().toISOString(),
                  status: "ACTIVE",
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
                maybeSingle: async () => ({ data: { id: "acc-z", balance: 1000 }, error: null }),
              }),
            }),
          }),
          update: () => ({ eq: () => ({ eq: async () => ({ error: null }) }) }),
        };
      }
      if (table === "mutual_fund_holdings") {
        return {
          upsert: async (rows: any[], opts: any) => {
            upsertedCalls.push({ table, rows, opts });
            return { error: null };
          },
          select: () => ({
            eq: () => ({
              or: async () => ({ data: [], error: null }),
            }),
          }),
          delete: () => ({
            eq: () => ({ in: async () => ({ error: null }) }),
          }),
        };
      }
      if (table === "stock_holdings") {
        return {
          upsert: async (rows: any[], opts: any) => {
            upsertedCalls.push({ table, rows, opts });
            return { error: null };
          },
          select: () => ({
            eq: () => ({
              or: async () => ({
                data: [
                  { id: "groww-1", symbol: "TCS", exchange: "NSE", source: "cas_statement", demat_account: "12088700-99887766", notes: "Imported via NSDL_CAS" },
                  { id: "old-z-1", symbol: "INFY", exchange: "NSE", source: "zerodha_api", demat_account: "ZERODHA", notes: "Synced from Zerodha Kite" },
                ],
                error: null,
              }),
              ilike: async () => ({
                data: [
                  { id: "old-z-1", symbol: "INFY", exchange: "NSE", notes: "Synced from Zerodha Kite" },
                ],
                error: null,
              }),
            }),
          }),
          delete: () => ({
            eq: () => ({
              in: async (_col: string, ids: string[]) => {
                deletedCalls.push({ table, ids });
                return { error: null };
              },
            }),
          }),
        };
      }
      return {
        select: () => ({
          eq: async () => ({ data: [], error: null }),
          ilike: async () => ({ data: [], error: null }),
        }),
        upsert: async (rows: any[], opts: any) => {
          upsertedCalls.push({ table, rows, opts });
          return { error: null };
        },
        delete: () => {
          const delChain: any = {
            eq: () => delChain,
            then: (resolve: (v: unknown) => void) => resolve({ error: null }),
          };
          return delChain;
        },
      };
    });

    const res = await syncAllZerodhaSections("u1");
    expect(res.error).toBeUndefined();
    expect(res.success).toBe(true);

    const stockUpsert = upsertedCalls.find((c) => c.table === "stock_holdings");
    expect(stockUpsert?.opts?.onConflict).toBe("user_id,symbol,exchange,demat_account");
    expect(stockUpsert?.rows[0].isin).toBe("INE002A01018");
    expect(stockUpsert?.rows[0].demat_account).toBe("ZERODHA");
    expect(stockUpsert?.rows[0].source).toBe("zerodha_api");

    const mfUpsert = upsertedCalls.find((c) => c.table === "mutual_fund_holdings");
    expect(mfUpsert?.rows[0].isin).toBe("INF879O01027");
    expect(mfUpsert?.rows[0].source).toBe("zerodha_api");

    const stockDel = deletedCalls.find((c) => c.table === "stock_holdings");
    expect(stockDel?.ids).toEqual(["old-z-1"]);
  });
});
