import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const mocks = vi.hoisted(() => ({
  getAuthenticatedUser: vi.fn(),
  from: vi.fn(),
  invalidateUserCaches: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("@/utils/auth", () => ({
  getAuthenticatedUser: mocks.getAuthenticatedUser,
}));

vi.mock("@/utils/supabase/admin", () => ({
  supabaseAdmin: {
    from: mocks.from,
  },
}));

vi.mock("@/utils/rateLimit", () => ({
  rateLimit: vi.fn().mockResolvedValue({ success: true, remaining: 59, reset: 12345 }),
  checkAndSetIdempotency: vi.fn().mockResolvedValue(true),
  releaseIdempotency: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("@/lib/backend/databaseIdempotency", () => ({
  claimDatabaseIdempotency: vi.fn().mockResolvedValue({ action: "FALLBACK", isFirstAttempt: true }),
  completeDatabaseIdempotency: vi.fn().mockResolvedValue(undefined),
  releaseDatabaseIdempotency: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("@/lib/backend/cacheInvalidation", () => ({
  invalidateUserCaches: mocks.invalidateUserCaches,
}));

import {
  GET as getBudgets,
  POST as postBudgets,
  PATCH as patchBudgets,
  DELETE as deleteBudgets,
} from "@/app/api/v1/budgets/route";

import {
  GET as getGoals,
  POST as postGoals,
  PATCH as patchGoals,
  DELETE as deleteGoals,
} from "@/app/api/v1/goals/route";

type SupabaseResult = { data: unknown; error: { code?: string; message: string } | null };

interface ChainRecorder {
  table: string;
  inserted?: unknown;
  updated?: unknown;
  deleted?: boolean;
  eqFilters: Array<[string, unknown]>;
  ilikeFilters: Array<[string, string]>;
  limitValue?: number;
}

function createTableChain(
  table: string,
  result: SupabaseResult,
  recorders: ChainRecorder[]
) {
  const rec: ChainRecorder = { table, eqFilters: [], ilikeFilters: [] };
  recorders.push(rec);

  const chain: Record<string, unknown> = {};
  chain.select = vi.fn(() => chain);
  chain.insert = vi.fn((payload: unknown) => {
    rec.inserted = payload;
    return chain;
  });
  chain.update = vi.fn((payload: unknown) => {
    rec.updated = payload;
    return chain;
  });
  chain.delete = vi.fn(() => {
    rec.deleted = true;
    return chain;
  });
  chain.eq = vi.fn((col: string, val: unknown) => {
    rec.eqFilters.push([col, val]);
    return chain;
  });
  chain.ilike = vi.fn((col: string, val: string) => {
    rec.ilikeFilters.push([col, val]);
    return chain;
  });
  chain.order = vi.fn(() => chain);
  chain.limit = vi.fn((n: number) => {
    rec.limitValue = n;
    return chain;
  });
  chain.single = vi.fn(() => Promise.resolve(result));
  chain.maybeSingle = vi.fn(() => Promise.resolve(result));
  chain.then = (resolve: (val: unknown) => unknown, reject: (err: unknown) => unknown) =>
    Promise.resolve(result).then(resolve, reject);
  return chain;
}

const VALID_UUID_1 = "11111111-1111-4111-8111-111111111111";
const VALID_UUID_2 = "22222222-2222-4222-8222-222222222222";

describe("/api/v1/budgets & /api/v1/goals BFF Routes", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.getAuthenticatedUser.mockResolvedValue({
      user: { id: "user-auth-1" },
      userId: "user-auth-1",
      error: null,
    });
  });

  describe("/api/v1/budgets", () => {
    it("rejects unauthenticated requests with 401", async () => {
      mocks.getAuthenticatedUser.mockResolvedValueOnce({
        user: null,
        userId: null,
        error: "No session",
      });

      const res = await getBudgets(new NextRequest("http://localhost:3000/api/v1/budgets"));
      expect(res.status).toBe(401);
      const json = await res.json();
      expect(json.success).toBe(false);
    });

    it("lists user-scoped budgets and validates optional month filter", async () => {
      const recorders: ChainRecorder[] = [];
      mocks.from.mockImplementation((table: string) =>
        createTableChain(
          table,
          {
            data: [
              {
                id: VALID_UUID_1,
                user_id: "user-auth-1",
                category: "Groceries",
                amount: "12000",
                period: "monthly",
                month_year: "2026-12",
                alert_threshold: 80,
                notes: "Weekly produce",
                created_at: "2026-12-01T00:00:00Z",
              },
            ],
            error: null,
          },
          recorders
        )
      );

      const badRes = await getBudgets(new NextRequest("http://localhost:3000/api/v1/budgets?month=2026-13"));
      expect(badRes.status).toBe(400);

      const res = await getBudgets(new NextRequest("http://localhost:3000/api/v1/budgets?month=2026-12"));
      expect(res.status).toBe(200);
      const json = await res.json();
      expect(json.success).toBe(true);
      expect(json.data).toHaveLength(1);
      expect(json.data[0].amount).toBe(12000);
      expect(recorders[0].eqFilters).toContainEqual(["user_id", "user-auth-1"]);
      expect(recorders[0].eqFilters).toContainEqual(["month_year", "2026-12"]);
    });

    it("creates a single budget while forcing authenticated user_id and invalidating caches", async () => {
      const recorders: ChainRecorder[] = [];
      mocks.from.mockImplementation((table: string) =>
        createTableChain(
          table,
          {
            data: [
              {
                id: VALID_UUID_1,
                user_id: "user-auth-1",
                category: "Dining Out",
                amount: 6000,
                period: "monthly",
                month_year: "2026-12",
                alert_threshold: 85,
                notes: null,
              },
            ],
            error: null,
          },
          recorders
        )
      );

      const res = await postBudgets(
        new NextRequest("http://localhost:3000/api/v1/budgets", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            user_id: "attacker-user",
            category: "Dining Out",
            amount: 6000,
            period: "monthly",
            month_year: "2026-12",
            alert_threshold: 85,
          }),
        })
      );

      expect(res.status).toBe(201);
      const inserted = recorders[0].inserted as Array<Record<string, unknown>>;
      expect(inserted).toHaveLength(1);
      expect(inserted[0].user_id).toBe("user-auth-1");
      expect(mocks.invalidateUserCaches).toHaveBeenCalledWith(
        "user-auth-1",
        ["BUDGETS", "ANALYTICS"],
        { monthPrefix: "2026-12" }
      );
    });

    it("supports batch rollover insert via { items } and maps duplicate unique constraint to 409", async () => {
      const recorders: ChainRecorder[] = [];
      mocks.from.mockImplementationOnce((table: string) =>
        createTableChain(
          table,
          {
            data: [
              {
                id: VALID_UUID_1,
                user_id: "user-auth-1",
                category: "Groceries",
                amount: 10000,
                period: "monthly",
                month_year: "2027-01",
                alert_threshold: 80,
                notes: null,
              },
              {
                id: VALID_UUID_2,
                user_id: "user-auth-1",
                category: "Utilities",
                amount: 4500,
                period: "monthly",
                month_year: "2027-01",
                alert_threshold: 80,
                notes: null,
              },
            ],
            error: null,
          },
          recorders
        )
      );

      const batchRes = await postBudgets(
        new NextRequest("http://localhost:3000/api/v1/budgets", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            items: [
              { category: "Groceries", amount: 10000, month_year: "2027-01" },
              { category: "Utilities", amount: 4500, month_year: "2027-01" },
            ],
          }),
        })
      );

      expect(batchRes.status).toBe(201);
      const batchJson = await batchRes.json();
      expect(batchJson.data.insertedCount).toBe(2);

      mocks.from.mockImplementationOnce((table: string) =>
        createTableChain(
          table,
          {
            data: null,
            error: { code: "23505", message: "duplicate key value violates unique constraint" },
          },
          recorders
        )
      );

      const conflictRes = await postBudgets(
        new NextRequest("http://localhost:3000/api/v1/budgets", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            category: "Groceries",
            amount: 10000,
            month_year: "2027-01",
          }),
        })
      );
      expect(conflictRes.status).toBe(409);
    });

    it("enforces user_id ownership on PATCH and DELETE", async () => {
      const recorders: ChainRecorder[] = [];
      mocks.from.mockImplementationOnce((table: string) =>
        createTableChain(table, { data: null, error: null }, recorders)
      );

      const patchMissing = await patchBudgets(
        new NextRequest("http://localhost:3000/api/v1/budgets", {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ id: VALID_UUID_1, amount: 15000 }),
        })
      );
      expect(patchMissing.status).toBe(404);
      expect(recorders[0].eqFilters).toContainEqual(["id", VALID_UUID_1]);
      expect(recorders[0].eqFilters).toContainEqual(["user_id", "user-auth-1"]);

      const badDelete = await deleteBudgets(
        new NextRequest("http://localhost:3000/api/v1/budgets?id=not-a-uuid", { method: "DELETE" })
      );
      expect(badDelete.status).toBe(400);

      mocks.from.mockImplementationOnce((table: string) =>
        createTableChain(table, { data: { id: VALID_UUID_1, month_year: "2026-12" }, error: null }, recorders)
      );
      const okDelete = await deleteBudgets(
        new NextRequest(`http://localhost:3000/api/v1/budgets?id=${VALID_UUID_1}`, { method: "DELETE" })
      );
      expect(okDelete.status).toBe(200);
      expect(recorders[1].deleted).toBe(true);
      expect(recorders[1].eqFilters).toContainEqual(["user_id", "user-auth-1"]);
    });
  });

  describe("/api/v1/goals", () => {
    it("supports search and limit query filters scoped to authenticated user_id", async () => {
      const recorders: ChainRecorder[] = [];
      mocks.from.mockImplementation((table: string) =>
        createTableChain(
          table,
          {
            data: [
              {
                id: VALID_UUID_1,
                user_id: "user-auth-1",
                title: "Emergency Reserve",
                target_amount: "300000",
                current_amount: "125000",
                target_date: "2027-06-01",
                category: "Emergency Fund",
                icon: "ShieldCheck",
                assigned_members: ["Self"],
                status: "active",
                notes: null,
              },
            ],
            error: null,
          },
          recorders
        )
      );

      const res = await getGoals(
        new NextRequest("http://localhost:3000/api/v1/goals?search=Emerg%25&limit=4")
      );
      expect(res.status).toBe(200);
      const json = await res.json();
      expect(json.success).toBe(true);
      expect(json.data[0].title).toBe("Emergency Reserve");
      expect(recorders[0].eqFilters).toContainEqual(["user_id", "user-auth-1"]);
      expect(recorders[0].ilikeFilters).toContainEqual(["title", "%Emerg%"]);
      expect(recorders[0].limitValue).toBe(4);
    });

    it("rejects empty goal title via Zod 422 and derives completed status on POST", async () => {
      const badRes = await postGoals(
        new NextRequest("http://localhost:3000/api/v1/goals", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ title: "   ", target_amount: 10000 }),
        })
      );
      expect(badRes.status).toBe(422);

      const recorders: ChainRecorder[] = [];
      mocks.from.mockImplementation((table: string) =>
        createTableChain(
          table,
          {
            data: {
              id: VALID_UUID_1,
              user_id: "user-auth-1",
              title: "MacBook Pro",
              target_amount: 150000,
              current_amount: 150000,
              target_date: null,
              category: "Gadgets & Tech",
              icon: "Laptop",
              assigned_members: null,
              status: "completed",
              notes: null,
            },
            error: null,
          },
          recorders
        )
      );

      const okRes = await postGoals(
        new NextRequest("http://localhost:3000/api/v1/goals", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            title: "MacBook Pro",
            target_amount: 150000,
            current_amount: 150000,
            status: "active",
            category: "Gadgets & Tech",
            icon: "Laptop",
          }),
        })
      );
      expect(okRes.status).toBe(201);
      const inserted = recorders[0].inserted as Array<Record<string, unknown>>;
      expect(inserted[0].user_id).toBe("user-auth-1");
      expect(inserted[0].status).toBe("completed");
      expect(mocks.invalidateUserCaches).toHaveBeenCalledWith("user-auth-1", ["GOALS", "ANALYTICS"]);
    });

    it("handles deposit/withdraw adjustments atomically and rejects overdrafts with 422", async () => {
      const recorders: ChainRecorder[] = [];
      const existingGoal = {
        id: VALID_UUID_1,
        user_id: "user-auth-1",
        title: "Europe Trip",
        target_amount: 200000,
        current_amount: 180000,
        target_date: null,
        category: "Vacation & Travel",
        icon: "Plane",
        assigned_members: null,
        status: "active",
        notes: null,
      };

      mocks.from.mockImplementationOnce((table: string) =>
        createTableChain(table, { data: existingGoal, error: null }, recorders)
      );

      const overdraftRes = await patchGoals(
        new NextRequest("http://localhost:3000/api/v1/goals", {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            id: VALID_UUID_1,
            deposit: { type: "withdraw", amount: 190000 },
          }),
        })
      );
      expect(overdraftRes.status).toBe(422);

      mocks.from
        .mockImplementationOnce((table: string) =>
          createTableChain(table, { data: existingGoal, error: null }, recorders)
        )
        .mockImplementationOnce((table: string) =>
          createTableChain(
            table,
            { data: { ...existingGoal, current_amount: 200000, status: "completed" }, error: null },
            recorders
          )
        );

      const depositRes = await patchGoals(
        new NextRequest("http://localhost:3000/api/v1/goals", {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            id: VALID_UUID_1,
            deposit: { type: "add", amount: 20000, note: "Year-end bonus" },
          }),
        })
      );

      expect(depositRes.status).toBe(200);
      const depositJson = await depositRes.json();
      expect(depositJson.data.status).toBe("completed");
      expect(recorders[2].updated).toMatchObject({
        current_amount: 200000,
        status: "completed",
      });
      expect(String((recorders[2].updated as { notes?: string }).notes)).toContain("Year-end bonus");
    });

    it("enforces user_id scoping on DELETE", async () => {
      const recorders: ChainRecorder[] = [];
      mocks.from.mockImplementationOnce((table: string) =>
        createTableChain(table, { data: { id: VALID_UUID_2 }, error: null }, recorders)
      );

      const res = await deleteGoals(
        new NextRequest(`http://localhost:3000/api/v1/goals?id=${VALID_UUID_2}`, { method: "DELETE" })
      );
      expect(res.status).toBe(200);
      expect(recorders[0].deleted).toBe(true);
      expect(recorders[0].eqFilters).toContainEqual(["id", VALID_UUID_2]);
      expect(recorders[0].eqFilters).toContainEqual(["user_id", "user-auth-1"]);
    });
  });
});
