import { describe, it, expect, vi, beforeEach } from "vitest";
import { NextRequest } from "next/server";

const { mockReconcile, mockInvalidate } = vi.hoisted(() => ({
  mockReconcile: vi.fn(),
  mockInvalidate: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("@/utils/auth", () => ({
  getAuthenticatedUser: vi.fn().mockResolvedValue({
    user: { id: "user-rec-1" },
    userId: "user-rec-1",
    error: null,
  }),
}));

vi.mock("@/utils/rateLimit", () => ({
  rateLimit: vi.fn().mockResolvedValue({ success: true, remaining: 19, reset: 12345 }),
  checkAndSetIdempotency: vi.fn().mockResolvedValue(true),
}));

vi.mock("@/utils/transfers", () => ({
  reconcileInternalTransfers: mockReconcile,
}));

vi.mock("@/lib/backend/cacheInvalidation", () => ({
  invalidateUserCaches: mockInvalidate,
}));

import { POST as reconcilePost } from "@/app/api/v1/transfers/reconcile/route";

describe("POST /api/v1/transfers/reconcile", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("reconciles transfers with default 3650-day lookback and invalidates caches when matches are found", async () => {
    mockReconcile.mockResolvedValueOnce({
      success: true,
      transfersReconciled: 5,
      expensesCleaned: 5,
      incomeCleaned: 5,
    });

    const req = new NextRequest("http://localhost:3000/api/v1/transfers/reconcile", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({}),
    });

    const res = await reconcilePost(req);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.success).toBe(true);
    expect(body.data.transfersReconciled).toBe(5);
    expect(mockReconcile).toHaveBeenCalledWith("user-rec-1", 3650);
    expect(mockInvalidate).toHaveBeenCalledWith(
      "user-rec-1",
      expect.arrayContaining(["ACCOUNTS", "TRANSFERS", "EXPENSES", "INCOME", "LEDGER"])
    );
  });

  it("returns 500 when reconciliation fails", async () => {
    mockReconcile.mockResolvedValueOnce({
      success: false,
      transfersReconciled: 0,
      expensesCleaned: 0,
      incomeCleaned: 0,
      error: "DB unavailable",
    });

    const req = new NextRequest("http://localhost:3000/api/v1/transfers/reconcile", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ lookback_days: 90 }),
    });

    const res = await reconcilePost(req);
    expect(res.status).toBe(500);
    const body = await res.json();
    expect(body.success).toBe(false);
    expect(mockReconcile).toHaveBeenCalledWith("user-rec-1", 90);
    expect(mockInvalidate).not.toHaveBeenCalled();
  });
});
