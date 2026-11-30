import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const mocks = vi.hoisted(() => ({
  getBearerUser: vi.fn(),
  getCookieUser: vi.fn(),
  getCookies: vi.fn(),
}));

vi.mock("@/utils/supabase/admin", () => ({
  supabaseAdmin: {
    auth: { getUser: mocks.getBearerUser },
  },
}));

vi.mock("@supabase/ssr", () => ({
  createServerClient: vi.fn(() => ({
    auth: { getUser: mocks.getCookieUser },
  })),
}));

vi.mock("next/headers", () => ({
  cookies: mocks.getCookies,
}));

import { getAuthenticatedUser } from "@/utils/auth";

describe("authentication credential precedence", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    process.env.NEXT_PUBLIC_SUPABASE_URL = "https://example.supabase.co";
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = "test-anon-key";
    mocks.getCookies.mockResolvedValue({ getAll: () => [] });
  });

  it("does not fall back to a cookie session after an invalid explicit bearer token", async () => {
    mocks.getBearerUser.mockResolvedValue({
      data: { user: null },
      error: { message: "Invalid JWT" },
    });
    mocks.getCookieUser.mockResolvedValue({
      data: { user: { id: "cookie-user" } },
      error: null,
    });

    const result = await getAuthenticatedUser(
      new NextRequest("https://example.test/api", {
        headers: { authorization: "Bearer invalid-token" },
      })
    );

    expect(result.userId).toBeNull();
    expect(result.error).toBe("Invalid JWT");
    expect(mocks.getCookieUser).not.toHaveBeenCalled();
  });

  it("uses the cookie session only when no Authorization credential is supplied", async () => {
    mocks.getCookieUser.mockResolvedValue({
      data: { user: { id: "cookie-user" } },
      error: null,
    });

    const result = await getAuthenticatedUser(new NextRequest("https://example.test/api"));

    expect(result.userId).toBe("cookie-user");
    expect(mocks.getBearerUser).not.toHaveBeenCalled();
  });
});
