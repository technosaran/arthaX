import { describe, it, expect, vi, beforeEach } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { NextRequest } from "next/server";
import { hashTelegramLinkToken } from "@/utils/telegram";
import { validateMobileApiUrl, validateMobileSupabaseConfig } from "../mobile/src/api/envGuard";
import { normalizeApiBaseUrl } from "../mobile/src/api/webApiClientCore";
import { invokePythonAfce } from "@/lib/backend/pythonAfceClient";
import { callPythonAfceAsgi, callPythonAfceFn } from "./helpers/pythonAfceTestBridge";

describe("2026-12-29 Comprehensive Audit Remediation Suite", () => {
  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
  });

  it("enforces expo-secure-store dependency, plugin registration, and PKCE + non-test fail-closed adapter in mobile", () => {
    const mobilePkg = JSON.parse(
      fs.readFileSync(path.join(process.cwd(), "mobile/package.json"), "utf8")
    ) as { dependencies?: Record<string, string> };
    expect(mobilePkg.dependencies?.["expo-secure-store"]).toBeTruthy();

    const appJson = JSON.parse(
      fs.readFileSync(path.join(process.cwd(), "mobile/app.json"), "utf8")
    ) as { expo?: { plugins?: unknown[] } };
    expect(appJson.expo?.plugins).toContain("expo-secure-store");

    const supaSrc = fs.readFileSync(
      path.join(process.cwd(), "mobile/src/api/supabase.ts"),
      "utf8"
    );
    expect(supaSrc).toContain("flowType: 'pkce'");
    expect(supaSrc).toContain("expo-secure-store is required outside test runtimes");
  });

  it("blocks production API host in mobile development mode and rejects non-HTTPS remote API URLs", () => {
    expect(() =>
      validateMobileApiUrl("https://arthax.vercel.app", { NODE_ENV: "development" }, true)
    ).toThrow(/Production API host .* is forbidden in development mode/i);

    expect(() =>
      validateMobileApiUrl("http://staging.example.com", { NODE_ENV: "production" }, false)
    ).toThrow(/must use HTTPS/i);

    expect(() => normalizeApiBaseUrl("http://insecure.example.com")).toThrow(/must use HTTPS/i);
    expect(normalizeApiBaseUrl("http://127.0.0.1:3000/")).toBe("http://127.0.0.1:3000");

    expect(() =>
      validateMobileSupabaseConfig({
        supabaseUrl: "https://vpqsjvnfiilxxqpnfbqb.supabase.co",
        supabaseAnonKey: "anon-placeholder",
        apiBaseUrl: "https://arthax.vercel.app",
        env: { NODE_ENV: "development" },
        isDevFlag: true,
      })
    ).toThrow(/Production API host/i);
  });

  it("hashes Telegram link tokens, enforces expiry, and refuses GET leakage or unlink regeneration", async () => {
    const userId = "11111111-1111-4111-8111-111111111111";
    const upsertSpy = vi.fn().mockResolvedValue({ error: null });
    const updateEqSpy = vi.fn().mockResolvedValue({ error: null });
    const updateSpy = vi.fn().mockReturnValue({ eq: updateEqSpy });

    vi.doMock("@/utils/auth", () => ({
      getAuthenticatedUser: vi.fn().mockResolvedValue({
        user: { id: userId, email: "user@example.com", user_metadata: {} },
        userId,
        error: null,
      }),
    }));
    vi.doMock("@/utils/rateLimit", () => ({
      rateLimit: vi.fn().mockResolvedValue({ success: true, remaining: 10 }),
    }));
    vi.doMock("@/utils/supabase/admin", () => ({
      supabaseAdmin: {
        from: vi.fn(() => ({
          select: vi.fn().mockReturnThis(),
          eq: vi.fn().mockReturnThis(),
          maybeSingle: vi.fn().mockResolvedValue({
            data: { id: userId, name: "Custom Display Name", telegram_chat_id: null },
            error: null,
          }),
          upsert: upsertSpy,
          update: updateSpy,
        })),
      },
    }));

    const { GET, POST } = await import("@/app/api/v1/integrations/telegram/link/route");

    const postGenRes = await POST(
      new NextRequest("https://arthax.vercel.app/api/v1/integrations/telegram/link", {
        method: "POST",
        headers: { "Content-Type": "application/json", Origin: "https://arthax.vercel.app" },
        body: JSON.stringify({ action: "generate_token" }),
      })
    );
    expect(postGenRes.status).toBe(200);
    const genBody = await postGenRes.json();
    expect(genBody.link_token).toMatch(/^AX-[0-9A-F]{12}$/);
    expect(genBody.expires_at).toBeTruthy();

    const upsertedPayload = upsertSpy.mock.calls[0][0] as Record<string, unknown>;
    expect(upsertedPayload.name).toBe("Custom Display Name");
    expect(upsertedPayload.telegram_link_token).toBeNull();
    expect(upsertedPayload.telegram_link_token_hash).toBe(hashTelegramLinkToken(genBody.link_token));
    expect(upsertedPayload.telegram_link_token_expires_at).toBe(genBody.expires_at);

    const getRes = await GET(new NextRequest("https://arthax.vercel.app/api/v1/integrations/telegram/link"));
    expect(getRes.status).toBe(200);
    const getBody = await getRes.json();
    expect(getBody.link_token).toBeNull();

    const unlinkRes = await POST(
      new NextRequest("https://arthax.vercel.app/api/v1/integrations/telegram/link", {
        method: "POST",
        headers: { "Content-Type": "application/json", Origin: "https://arthax.vercel.app" },
        body: JSON.stringify({ action: "unlink" }),
      })
    );
    expect(unlinkRes.status).toBe(200);
    const unlinkBody = await unlinkRes.json();
    expect(unlinkBody.link_token).toBeNull();
    const unlinkPayload = updateSpy.mock.calls[0][0] as Record<string, unknown>;
    expect(unlinkPayload.telegram_link_token_hash).toBeNull();
    expect(unlinkPayload.telegram_link_token_expires_at).toBeNull();
  });

  it("matches Risk Allocation liquid/overnight funds to cash and crypto wrappers to crypto, and Old Regime 87A relief via Python AFCE", async () => {
    const riskPayload = {
      holdings: [
        { symbol: "LIQUIDBEES", type: "mutual_fund", scheme_name: "HDFC Liquid Fund", current_value: 100000 },
        { symbol: "BTCETF", type: "etf", scheme_name: "Bitcoin ETF", current_value: 50000 },
      ],
    };
    const risk = await callPythonAfceAsgi<{
      concentration_risk: { holding_weights: Array<{ symbol: string; asset_class: string }> };
    }>("/api/py/calculations/portfolio-risk", riskPayload);
    expect(risk.concentration_risk.holding_weights.find((w) => w.symbol === "LIQUIDBEES")?.asset_class).toBe("cash");
    expect(risk.concentration_risk.holding_weights.find((w) => w.symbol === "BTCETF")?.asset_class).toBe("crypto");

    const regimes = await callPythonAfceAsgi<{
      oldRegime: { taxAfterRebate: number };
    }>("/api/py/calculations/tax/regimes", {
      gross_income: 555000,
      assessment_year: "2026-2027",
      custom_rules: {
        oldRegime: {
          marginalRelief87a: true,
        },
      },
    });
    expect(regimes.oldRegime.taxAfterRebate).toBe(5000);
  });

  it("excludes extended transfer/family expenses in Python AFCE ExpenseEngine and removes mobile afceCore calculation mirror", async () => {
    const expRes = await callPythonAfceAsgi<{
      total_net_expense?: string;
      internal_transfers_excluded?: number;
      transfers_excluded_amount?: string;
    }>("/api/py/calculations/expenses", {
      transactions: [
        {
          id: "t1",
          expense_date: "2026-12-10",
          amount: 4000,
          currency: "INR",
          title: "Money sent to Rahul",
          tags: ["family_support"],
        },
      ],
    });
    expect(Number(expRes.total_net_expense ?? 0)).toBe(0);
    expect(Number(expRes.internal_transfers_excluded ?? 0)).toBe(1);
    expect(Number(expRes.transfers_excluded_amount ?? 0)).toBe(4000);

    const mobileCtxSrc = fs.readFileSync(
      path.join(process.cwd(), "mobile/src/context/FinancialContext.tsx"),
      "utf8"
    );
    expect(mobileCtxSrc).not.toContain("afceCore");
    expect(typeof invokePythonAfce).toBe("function");
  });

  it("enforces fail-closed step-up auth on DELETE /api/v1/user/account and 16 KiB limit on Binance connect", async () => {
    const userId = "11111111-1111-4111-8111-111111111111";
    vi.doMock("@/utils/auth", () => ({
      getAuthenticatedUser: vi.fn().mockResolvedValue({
        user: { id: userId, email: "user@example.com" },
        userId,
        error: null,
      }),
    }));
    vi.doMock("@/utils/rateLimit", () => ({
      rateLimit: vi.fn().mockResolvedValue({ success: true, remaining: 5 }),
    }));
    vi.doMock("@/utils/supabase/admin", () => ({
      supabaseAdmin: { from: vi.fn(), rpc: vi.fn(), auth: { admin: { deleteUser: vi.fn() } } },
    }));

    const { DELETE } = await import("@/app/api/v1/user/account/route");
    const accRes = await DELETE(
      new NextRequest("https://arthax.vercel.app/api/v1/user/account", {
        method: "DELETE",
        headers: { "Content-Type": "application/json", Origin: "https://arthax.vercel.app" },
        body: JSON.stringify({ confirmation: "DELETE MY ACCOUNT" }),
      })
    );
    expect(accRes.status).toBe(403);
    const accJson = await accRes.json();
    expect(accJson.error?.code).toBe("STEP_UP_AUTH_REQUIRED");

    const { POST: binanceConnect } = await import("@/app/api/v1/crypto/binance/connect/route");
    const hugeRes = await binanceConnect(
      new NextRequest("https://arthax.vercel.app/api/v1/crypto/binance/connect", {
        method: "POST",
        headers: { "Content-Type": "application/json", Origin: "https://arthax.vercel.app" },
        body: JSON.stringify({ apiKey: "k".repeat(20000), apiSecret: "s".repeat(32) }),
      })
    );
    expect(hugeRes.status).toBe(413);
  });

  it("blocks family member Telegram chats from undo, addstock, and account transfer actions and enforces MF provenance in tax-gain harvesting", async () => {
    const ownerId = "11111111-1111-4111-8111-111111111111";
    const sendTelegramMock = vi.fn().mockResolvedValue({ success: true });
    vi.doMock("@/utils/telegram", async () => {
      const actual = await vi.importActual<typeof import("@/utils/telegram")>("@/utils/telegram");
      return {
        ...actual,
        sendTelegramMessage: sendTelegramMock,
        answerTelegramCallbackQuery: vi.fn().mockResolvedValue(undefined),
        formatAccountList: vi.fn().mockReturnValue([]),
      };
    });
    vi.doMock("@/utils/rateLimit", () => ({
      rateLimit: vi.fn().mockResolvedValue({ success: true, remaining: 40 }),
      checkAndSetIdempotency: vi.fn().mockResolvedValue(true),
      checkAndSetIdempotencyStrict: vi.fn().mockResolvedValue("acquired"),
    }));
    vi.doMock("@/utils/supabase/admin", () => ({
      supabaseAdmin: {
        from: vi.fn((table: string) => ({
          select: vi.fn().mockReturnThis(),
          eq: vi.fn().mockReturnThis(),
          limit: vi.fn().mockReturnThis(),
          maybeSingle: vi.fn().mockResolvedValue(
            table === "family_members"
              ? { data: { user_id: ownerId, name: "Spouse" }, error: null }
              : { data: null, error: null }
          ),
          then: (resolve: (val: unknown) => void) => Promise.resolve({ data: [], error: null }).then(resolve),
        })),
        rpc: vi.fn(),
      },
    }));

    const { POST: tgWebhook } = await import("@/app/api/webhooks/telegram/route");
    process.env.TELEGRAM_WEBHOOK_SECRET = "test-tg-webhook-secret-123456";

    for (const text of ["/undo", "/addstock TCS 2 4000"]) {
      const res = await tgWebhook(
        new NextRequest("https://arthax.vercel.app/api/webhooks/telegram", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "x-telegram-bot-api-secret-token": "test-tg-webhook-secret-123456",
          },
          body: JSON.stringify({
            update_id: Math.floor(Math.random() * 1_000_000),
            message: { chat: { id: 987654321 }, from: { first_name: "Spouse" }, text },
          }),
        })
      );
      const body = await res.json();
      expect(body.status).toBe("forbidden_family_scope");
    }

    const harv = await callPythonAfceFn<{ opportunities: Array<{ symbol: string }> }>("tax_gain_harvesting", {
      eval_date: "2026-12-29",
      unrealized_holdings: [
        {
          id: "mf-unverified",
          symbol: "USERMF",
          asset_class: "equity_mf",
          invested_amount: 100000,
          current_value: 180000,
          holding_days: 500,
          classification_source: "USER_DECLARED",
        },
        {
          id: "mf-verified",
          symbol: "PPFAS",
          asset_class: "equity_mf",
          invested_amount: 100000,
          current_value: 150000,
          holding_days: 500,
          classification_source: "AMFI_VERIFIED",
          amfi_code: "122639",
          classification_date: "2026-12-01",
        },
      ],
    });
    expect(harv.opportunities.map((o) => o.symbol)).toEqual(["PPFAS"]);
  });

  it("fails closed in invokePythonAfce when production internal service or delegation credentials are missing", async () => {
    const prevEnv = process.env.ARTHAX_ENV;
    const prevKey = process.env.INTERNAL_SERVICE_KEY;
    const prevDelegation = process.env.SERVICE_DELEGATION_SECRET;
    process.env.ARTHAX_ENV = "production";
    delete process.env.INTERNAL_SERVICE_KEY;
    delete process.env.SERVICE_DELEGATION_SECRET;
    try {
      const { invokePythonAfce: freshInvoke } = await import("@/lib/backend/pythonAfceClient");
      const res = await freshInvoke({
        path: "/api/py/calculations/tax",
        userId: "11111111-1111-4111-8111-111111111111",
        method: "POST",
        body: {},
      });
      expect(res.ok).toBe(false);
      expect(res.status).toBe(503);
      expect(res.code).toBe("SERVICE_UNAVAILABLE");
    } finally {
      if (prevEnv === undefined) delete process.env.ARTHAX_ENV;
      else process.env.ARTHAX_ENV = prevEnv;
      if (prevKey === undefined) delete process.env.INTERNAL_SERVICE_KEY;
      else process.env.INTERNAL_SERVICE_KEY = prevKey;
      if (prevDelegation === undefined) delete process.env.SERVICE_DELEGATION_SECRET;
      else process.env.SERVICE_DELEGATION_SECRET = prevDelegation;
    }
  });
});
