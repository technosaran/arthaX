import { describe, it, expect, vi, beforeEach } from "vitest";
import { NextRequest } from "next/server";
import { GET as getAutomationStatus } from "@/app/api/v1/automation/status/route";

vi.mock("@/utils/auth", () => ({
  getAuthenticatedUser: vi.fn(),
}));

vi.mock("@/utils/supabase/admin", () => ({
  supabaseAdmin: {
    from: vi.fn().mockReturnValue({
      select: vi.fn().mockReturnThis(),
      insert: vi.fn().mockReturnThis(),
      update: vi.fn().mockReturnThis(),
      eq: vi.fn().mockReturnThis(),
      order: vi.fn().mockReturnThis(),
      limit: vi.fn().mockReturnThis(),
      maybeSingle: vi.fn().mockResolvedValue({ data: null, error: null }),
      single: vi.fn().mockResolvedValue({ data: { id: "test-stmt-id" }, error: null }),
    }),
  },
}));

vi.mock("@/utils/rateLimit", () => ({
  rateLimit: vi.fn().mockResolvedValue({ success: true }),
}));

describe("Automation Status API Route Suite", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  describe("GET /api/v1/automation/status", () => {
    it("returns 401 when unauthenticated", async () => {
      const { getAuthenticatedUser } = await import("@/utils/auth");
      vi.mocked(getAuthenticatedUser).mockResolvedValueOnce({
        user: null,
        userId: null,
        error: "Unauthorized",
      });

      const req = new NextRequest("http://localhost:3000/api/v1/automation/status");
      const res = await getAutomationStatus(req);
      expect(res.status).toBe(401);
    });

    it("returns comprehensive automation telemetry when authenticated", async () => {
      const { getAuthenticatedUser } = await import("@/utils/auth");
      vi.mocked(getAuthenticatedUser).mockResolvedValueOnce({
        user: { id: "user-123" } as unknown as import("@supabase/supabase-js").User,
        userId: "user-123",
        error: null,
      });

      const req = new NextRequest("http://localhost:3000/api/v1/automation/status");
      const res = await getAutomationStatus(req);
      expect(res.status).toBe(200);
      const json = await res.json();
      expect(json.success).toBe(true);
      expect(json.automation).toBeDefined();
      expect(json.automation.gmail).toBeDefined();
      expect(json.automation.statements).toBeDefined();
      expect(json.automation.transactions).toBeDefined();
      expect(json.automation.zerodha).toBeDefined();
    });
  });
});
