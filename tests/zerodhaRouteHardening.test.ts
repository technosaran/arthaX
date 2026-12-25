import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const mocks = vi.hoisted(() => ({
  getAuthenticatedUser: vi.fn(),
  getZerodhaIntegration: vi.fn(),
  performZerodhaAutoLogin: vi.fn(),
  syncAllZerodhaSections: vi.fn(),
  exchangeRequestToken: vi.fn(),
  from: vi.fn(),
  nonceInsert: vi.fn(),
  integrationUpdate: vi.fn(),
}));

vi.mock("@/utils/auth", () => ({
  getAuthenticatedUser: mocks.getAuthenticatedUser,
}));

vi.mock("@/utils/rateLimit", () => ({
  rateLimit: vi.fn().mockResolvedValue({ success: true, remaining: 59, limit: 60, reset: 12345 }),
}));

vi.mock("@/lib/backend/requestSecurity", () => ({
  verifyMutationCsrfOrigin: vi.fn().mockReturnValue(null),
  validateMutationContentType: vi.fn().mockReturnValue({ errorResponse: null }),
}));

vi.mock("@/utils/supabase/admin", () => ({
  supabaseAdmin: {
    from: mocks.from,
  },
}));

vi.mock("@/utils/zerodha", () => ({
  getZerodhaIntegration: mocks.getZerodhaIntegration,
  exchangeRequestToken: mocks.exchangeRequestToken,
  syncAllZerodhaSections: mocks.syncAllZerodhaSections,
}));

vi.mock("@/utils/zerodhaAutoLogin", async () => {
  const actual = await vi.importActual<typeof import("@/utils/zerodhaAutoLogin")>("@/utils/zerodhaAutoLogin");
  return {
    ...actual,
    performZerodhaAutoLogin: mocks.performZerodhaAutoLogin,
  };
});

describe("Phase 2 Security Hardening — Zerodha Route & TOTP Validation", () => {
  const userId = "11111111-1111-4111-8111-111111111111";

  beforeEach(() => {
    vi.clearAllMocks();
    process.env.OAUTH_STATE_SECRET = "test-oauth-state-signing-secret-32b";
    process.env.ENCRYPTION_MASTER_KEY = "test-master-encryption-key-32-chars-long!";
    process.env.ZERODHA_AUTHORIZED_USER_ID = userId;
    process.env.ZERODHA_USER_ID = "AB1234";
    process.env.ZERODHA_PASSWORD = "pw";
    process.env.ZERODHA_TOTP_SECRET = "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ";
    process.env.ZERODHA_API_KEY = "kite-api-key";
    process.env.ZERODHA_API_SECRET = "kite-api-secret";

    mocks.getAuthenticatedUser.mockResolvedValue({
      user: { id: userId },
      userId,
      error: null,
    });
    mocks.nonceInsert.mockResolvedValue({ error: null });
    mocks.integrationUpdate.mockResolvedValue({ error: null });
    mocks.from.mockImplementation((table: string) => {
      if (table === "oauth_state_nonces") {
        return { insert: mocks.nonceInsert };
      }
      if (table === "zerodha_integrations") {
        return {
          update: () => ({ eq: mocks.integrationUpdate }),
        };
      }
      return {};
    });
    mocks.getZerodhaIntegration.mockResolvedValue({
      configured: true,
      connected: false,
      isTokenExpired: true,
      integration: {
        id: "int-1",
        user_id: userId,
        api_key: "kite-api-key",
        api_secret: "kite-api-secret",
      },
    });
    mocks.performZerodhaAutoLogin.mockResolvedValue({
      success: true,
      accessToken: "fresh-access-tok",
      publicToken: "pub-tok",
      requestToken: "req-tok",
      profile: { user_name: "Demo User", client_id: "AB1234" },
    });
    mocks.syncAllZerodhaSections.mockResolvedValue({ success: true });
  });

  it("keeps GET /api/v1/integrations/zerodha strictly read-only with no auto-login, DB writes, or OAuth nonce inserts", async () => {
    const { GET } = await import("@/app/api/v1/integrations/zerodha/route");
    const req = new NextRequest("https://arthax.vercel.app/api/v1/integrations/zerodha?init_oauth=true");
    const res = await GET(req);
    const body = await res.json();

    expect(res.status).toBe(200);
    expect(body.success).toBe(true);
    expect(body.data.loginUrl).toBeNull();
    expect(body.data.connected).toBe(false);
    expect(mocks.performZerodhaAutoLogin).not.toHaveBeenCalled();
    expect(mocks.nonceInsert).not.toHaveBeenCalled();
    expect(mocks.integrationUpdate).not.toHaveBeenCalled();
    expect(mocks.syncAllZerodhaSections).not.toHaveBeenCalled();
  });

  it("handles POST init_oauth and POST renew explicitly", async () => {
    const { POST } = await import("@/app/api/v1/integrations/zerodha/route");

    const oauthReq = new NextRequest("https://arthax.vercel.app/api/v1/integrations/zerodha", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ action: "init_oauth" }),
    });
    const oauthRes = await POST(oauthReq);
    const oauthBody = await oauthRes.json();
    expect(oauthRes.status).toBe(200);
    expect(oauthBody.data.loginUrl).toContain("https://kite.zerodha.com/connect/login");
    expect(mocks.nonceInsert).toHaveBeenCalledTimes(1);

    const renewReq = new NextRequest("https://arthax.vercel.app/api/v1/integrations/zerodha", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ action: "renew" }),
    });
    const renewRes = await POST(renewReq);
    const renewBody = await renewRes.json();
    expect(renewRes.status).toBe(200);
    expect(renewBody.data.connected).toBe(true);
    expect(mocks.performZerodhaAutoLogin).toHaveBeenCalledTimes(1);
    expect(mocks.integrationUpdate).toHaveBeenCalledTimes(1);
  });

  it("flags and rejects known placeholder/test ZERODHA_TOTP_SECRET seeds in production/staging", async () => {
    const { isKnownPlaceholderTotpSecret } = await import("@/utils/zerodhaAutoLogin");
    const { validateEnvironmentIsolation } = await import("@/utils/envIsolation");

    expect(isKnownPlaceholderTotpSecret("JBSWY3DPEHPK3PXP")).toBe(true);
    expect(isKnownPlaceholderTotpSecret("REPLACE_WITH_YOUR_ZERODHA_TOTP_BASE32_SECRET")).toBe(true);
    expect(isKnownPlaceholderTotpSecret("ABCDEFGHIJKLMNOPQRSTUVWXYZ234567")).toBe(false);

    expect(() =>
      validateEnvironmentIsolation({
        env: {
          NODE_ENV: "production",
          ARTHAX_ENV: "staging",
          NEXT_PUBLIC_SUPABASE_URL: "https://vpqsjvnfiilxxqpnfbqb.supabase.co",
          ZERODHA_TOTP_SECRET: "JBSWY3DPEHPK3PXP",
        },
        context: "server",
      })
    ).toThrow(/ZERODHA_TOTP_SECRET/);
  });
});
