import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const mocks = vi.hoisted(() => ({
  rpc: vi.fn(),
  from: vi.fn(),
  exchangeRequestToken: vi.fn(),
  getAuthenticatedUser: vi.fn(),
}));

vi.mock("@/utils/supabase/admin", () => ({
  supabaseAdmin: {
    rpc: mocks.rpc,
    from: mocks.from,
  },
}));

vi.mock("@/utils/auth", () => ({
  getAuthenticatedUser: mocks.getAuthenticatedUser,
}));

vi.mock("@/utils/rateLimit", () => ({
  rateLimit: vi.fn().mockResolvedValue({ success: true, remaining: 29 }),
}));

vi.mock("@/utils/zerodha", () => ({
  exchangeRequestToken: mocks.exchangeRequestToken,
}));

vi.mock("@/utils/crypto", () => ({
  constantTimeCompare: (left: string, right: string) => left === right,
  decryptSensitiveData: (value: string) => value,
  encryptSensitiveData: (value: string | null) => value,
}));

import { createSignedOAuthState } from "@/utils/oauthSecurity";

describe("Zerodha OAuth one-time state", () => {
  const userId = "11111111-1111-4111-8111-111111111111";

  beforeEach(() => {
    vi.clearAllMocks();
    process.env.OAUTH_STATE_SECRET = "test-oauth-state-signing-secret";
    mocks.getAuthenticatedUser.mockResolvedValue({
      user: { id: userId },
      userId,
      error: null,
    });
    mocks.from.mockImplementation(() => ({
      select: () => ({
        eq: () => ({
          maybeSingle: async () => ({
            data: { api_key: "test-api-key", api_secret: "test-api-secret" },
            error: null,
          }),
        }),
      }),
      update: () => ({
        eq: async () => ({ error: null }),
      }),
    }));
    mocks.exchangeRequestToken.mockResolvedValue({
      success: true,
      accessToken: "test-access-token",
      publicToken: "test-public-token",
      profile: null,
    });
  });

  it("consumes the state nonce once and rejects replay before exchanging another token", async () => {
    const nonce = "one-time-random-nonce";
    const state = createSignedOAuthState({ userId, nonce, expiresInSeconds: 600 });
    mocks.rpc
      .mockResolvedValueOnce({ data: true, error: null })
      .mockResolvedValueOnce({ data: false, error: null });
    const { GET } = await import("@/app/api/v1/integrations/zerodha/callback/route");

    const makeRequest = () =>
      new NextRequest(
        `https://arthax.vercel.app/api/v1/integrations/zerodha/callback?status=success&request_token=request-token&state=${encodeURIComponent(state)}`,
        { headers: { cookie: `ax_zerodha_oauth_state=${state}` } }
      );

    const first = await GET(makeRequest());
    const replay = await GET(makeRequest());

    expect(first.headers.get("location")).toContain("zerodha_connected=true");
    const replayError = new URL(replay.headers.get("location")!).searchParams.get("zerodha_error");
    expect(replayError).toContain("already been used or expired");
    expect(mocks.rpc).toHaveBeenCalledTimes(2);
    expect(mocks.rpc).toHaveBeenCalledWith("fn_consume_oauth_nonce", {
      p_user_id: userId,
      p_nonce: nonce,
    });
    expect(mocks.exchangeRequestToken).toHaveBeenCalledTimes(1);
  });
});
