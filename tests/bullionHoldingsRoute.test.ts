import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const mocks = vi.hoisted(() => ({
  getAuthenticatedUser: vi.fn(),
  from: vi.fn(),
}));

vi.mock("@/utils/auth", () => ({
  getAuthenticatedUser: mocks.getAuthenticatedUser,
}));

vi.mock("@/utils/supabase/admin", () => ({
  supabaseAdmin: {
    from: mocks.from,
  },
}));

vi.mock("@/utils/rateLimiter", () => ({
  checkRateLimit: vi.fn().mockResolvedValue({ allowed: true, headers: {} }),
}));

import { GET } from "@/app/api/v1/bullion/holdings/route";

function createQueryChain(result: { data: unknown; error: { message: string } | null }) {
  const chain: Record<string, unknown> = {};
  chain.select = vi.fn(() => chain);
  chain.eq = vi.fn(() => chain);
  chain.order = vi.fn(() => chain);
  chain.limit = vi.fn(() => Promise.resolve(result));
  chain.then = (resolve: (val: unknown) => unknown, reject: (err: unknown) => unknown) =>
    Promise.resolve(result).then(resolve, reject);
  return chain;
}

describe("GET /api/v1/bullion/holdings", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.getAuthenticatedUser.mockResolvedValue({
      user: { id: "user-123" },
      userId: "user-123",
      error: null,
    });
  });

  it("retries once on transient fetch failed Supabase errors and succeeds", async () => {
    let holdingsCalls = 0;
    mocks.from.mockImplementation((table: string) => {
      if (table === "bullion_holdings") {
        holdingsCalls++;
        if (holdingsCalls === 1) {
          return createQueryChain({ data: null, error: { message: "TypeError: fetch failed" } });
        }
        return createQueryChain({ data: [{ id: "h1", metal: "GOLD" }], error: null });
      }
      return createQueryChain({ data: [{ id: "t1", action: "BUY" }], error: null });
    });

    const res = await GET(new NextRequest("https://example.test/api/v1/bullion/holdings"));
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.success).toBe(true);
    expect(body.holdings).toHaveLength(1);
    expect(holdingsCalls).toBe(2);
  });

  it("returns 503 SERVICE_UNAVAILABLE when transient upstream failure persists after retry", async () => {
    mocks.from.mockImplementation(() =>
      createQueryChain({ data: null, error: { message: "TypeError: fetch failed" } })
    );

    const res = await GET(new NextRequest("https://example.test/api/v1/bullion/holdings"));
    expect(res.status).toBe(503);
    const body = await res.json();
    expect(body.success).toBe(false);
    expect(body.error?.code).toBe("SERVICE_UNAVAILABLE");
  });
});
