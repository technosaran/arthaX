import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import type { User } from "@supabase/supabase-js";
import {
  computeTradeAmounts,
  formatInvestmentSourceLabel,
  getAssetClassMeta,
  getInvestmentTxTypeMeta,
} from "@/utils/investmentLedger";

const mocks = vi.hoisted(() => ({
  getAuthenticatedUser: vi.fn(),
  from: vi.fn(),
}));

vi.mock("@/utils/auth", () => ({
  getAuthenticatedUser: mocks.getAuthenticatedUser,
}));

vi.mock("@/utils/rateLimit", () => ({
  rateLimit: vi.fn().mockResolvedValue({ success: true, remaining: 59, limit: 60, reset: 12345 }),
}));

vi.mock("@/utils/supabase/admin", () => ({
  supabaseAdmin: {
    from: mocks.from,
  },
}));

import { GET as getInvestmentLedger } from "@/app/api/v1/investments/ledger/route";

function makeChain(result: unknown) {
  const chain: Record<string, unknown> = {};
  const methods = ["select", "eq", "limit", "order"];
  for (const m of methods) {
    chain[m] = vi.fn(() => chain);
  }
  chain.then = (resolve: (v: unknown) => void) => resolve(result);
  return chain;
}

describe("investmentLedger utilities", () => {
  it("subtracts brokerage and taxes for SELL proceeds instead of adding them", () => {
    const jplSell = computeTradeAmounts({
      type: "SELL",
      quantity: 12,
      price: 1357.4,
      charges: 16.75,
    });
    expect(jplSell.direction).toBe("INFLOW");
    expect(jplSell.grossAmount).toBe(16288.8);
    expect(jplSell.charges).toBe(16.75);
    expect(jplSell.netAmount).toBe(16272.05);

    const bonfigSell = computeTradeAmounts({
      type: "SELL",
      quantity: 25,
      price: 528.45,
      charges: 13.61,
    });
    expect(bonfigSell.grossAmount).toBe(13211.25);
    expect(bonfigSell.netAmount).toBe(13197.64);
  });

  it("adds brokerage and taxes for BUY outflows", () => {
    const buy = computeTradeAmounts({
      type: "BUY",
      quantity: 10,
      price: 1500,
      charges: 24.5,
    });
    expect(buy.direction).toBe("OUTFLOW");
    expect(buy.grossAmount).toBe(15000);
    expect(buy.netAmount).toBe(15024.5);
  });

  it("handles flat-amount DIVIDEND and non-cash corporate actions cleanly", () => {
    const dividend = computeTradeAmounts({
      type: "DIVIDEND",
      quantity: 0,
      price: 0,
      amount: 450,
      charges: 45,
    });
    expect(dividend.direction).toBe("INFLOW");
    expect(dividend.grossAmount).toBe(450);
    expect(dividend.netAmount).toBe(405);

    const bonus = computeTradeAmounts({
      type: "BONUS",
      quantity: 10,
      price: 0,
      charges: 0,
    });
    expect(bonus.direction).toBe("CORPORATE");
    expect(bonus.grossAmount).toBe(0);
    expect(bonus.netAmount).toBe(0);
  });

  it("formats source labels and metadata badges consistently", () => {
    expect(formatInvestmentSourceLabel("ZERODHA_CONTRACT_NOTE", "Zerodha Contract Note SELL")).toBe("Zerodha Note");
    expect(formatInvestmentSourceLabel("CAMS_CAS")).toBe("CAS Statement");
    expect(formatInvestmentSourceLabel("manual")).toBe("Manual");
    expect(formatInvestmentSourceLabel(null, "Zerodha Contract Note SELL")).toBe("Zerodha Note");

    expect(getInvestmentTxTypeMeta("SELL").badgeClass).toContain("rose");
    expect(getInvestmentTxTypeMeta("BUY").badgeClass).toContain("emerald");
    expect(getAssetClassMeta("MUTUAL_FUND").label).toBe("Mutual Fund");
    expect(getAssetClassMeta("FNO").label).toBe("F&O");
  });
});

describe("GET /api/v1/investments/ledger", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.getAuthenticatedUser.mockResolvedValue({
      user: { id: "11111111-1111-4111-8111-111111111111" } as User,
      userId: "11111111-1111-4111-8111-111111111111",
      error: null,
    });
  });

  it("returns consistent gross amount, charges, and netAmount across asset classes", async () => {
    mocks.from.mockImplementation((table: string) => {
      if (table === "stock_transactions") {
        return makeChain({
          data: [
            {
              id: "s1",
              symbol: "JPL",
              exchange: "NSE",
              type: "SELL",
              quantity: 12,
              price: 1357.4,
              amount: 16288.8,
              brokerage_charges: 16.75,
              transaction_date: "2026-10-28",
              notes: "Zerodha Contract Note SELL",
            },
            {
              id: "s2",
              symbol: "TCS",
              exchange: "NSE",
              type: "BUY",
              quantity: 2,
              price: 4000,
              amount: 8000,
              brokerage_charges: 18.5,
              transaction_date: "2026-10-20",
              notes: "Manual BUY",
            },
          ],
          error: null,
        });
      }
      if (table === "crypto_trades") {
        return makeChain({
          data: [
            {
              id: "c1",
              symbol: "BTCUSDT",
              is_buyer: false,
              qty: 0.1,
              price: 60000,
              commission: 6,
              executed_at: "2026-10-25T10:00:00Z",
            },
          ],
          error: null,
        });
      }
      return makeChain({ data: [], error: null });
    });

    const res = await getInvestmentLedger(new NextRequest("http://localhost:3000/api/v1/investments/ledger?limit=10"));
    expect(res.status).toBe(200);
    const json = await res.json();
    const entries = json.data.entries as Array<{
      id: string;
      assetClass: string;
      amount: number;
      charges: number;
      netAmount: number;
      currency: string;
    }>;

    expect(entries).toHaveLength(3);
    const jpl = entries.find((e) => e.id === "stk_s1")!;
    expect(jpl.amount).toBe(16288.8);
    expect(jpl.charges).toBe(16.75);
    expect(jpl.netAmount).toBe(16272.05);

    const tcs = entries.find((e) => e.id === "stk_s2")!;
    expect(tcs.amount).toBe(8000);
    expect(tcs.charges).toBe(18.5);
    expect(tcs.netAmount).toBe(8018.5);

    const btc = entries.find((e) => e.id === "cry_c1")!;
    expect(btc.currency).toBe("USD");
    expect(btc.amount).toBe(6000);
    expect(btc.netAmount).toBe(5994);
  });
});
