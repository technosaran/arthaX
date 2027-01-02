import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const mocks = vi.hoisted(() => ({
  getAuthenticatedUser: vi.fn(),
  from: vi.fn(),
  rpc: vi.fn(),
  invalidateUserCaches: vi.fn().mockResolvedValue(undefined),
  verifyUserAccountOwnership: vi.fn(),
}));

vi.mock("@/utils/auth", () => ({
  getAuthenticatedUser: mocks.getAuthenticatedUser,
}));

vi.mock("@/utils/supabase/admin", () => ({
  supabaseAdmin: {
    from: mocks.from,
    rpc: mocks.rpc,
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

vi.mock("@/lib/backend/accountOwnership", () => ({
  verifyUserAccountOwnership: mocks.verifyUserAccountOwnership,
}));

import { GET as getDashboard } from "@/app/api/v1/dashboard/route";
import {
  GET as getFamily,
  POST as postFamily,
  PATCH as patchFamily,
  DELETE as deleteFamily,
} from "@/app/api/v1/family/route";
import {
  GET as getUserSettings,
  PATCH as patchUserSettings,
} from "@/app/api/v1/user/settings/route";

type SupabaseResult = { data: unknown; error: { code?: string; message: string } | null; count?: number };

interface ChainRecorder {
  table: string;
  inserted?: unknown;
  updated?: unknown;
  upserted?: unknown;
  deleted?: boolean;
  eqFilters: Array<[string, unknown]>;
}

function createChain(table: string, result: SupabaseResult, recorders: ChainRecorder[]) {
  const rec: ChainRecorder = { table, eqFilters: [] };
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
  chain.upsert = vi.fn((payload: unknown) => {
    rec.upserted = payload;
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
  chain.gte = vi.fn(() => chain);
  chain.lte = vi.fn(() => chain);
  chain.lt = vi.fn(() => chain);
  chain.or = vi.fn(() => chain);
  chain.order = vi.fn(() => chain);
  chain.limit = vi.fn(() => chain);
  chain.single = vi.fn(() => Promise.resolve(result));
  chain.maybeSingle = vi.fn(() => Promise.resolve(result));
  chain.then = (resolve: (val: unknown) => unknown, reject: (err: unknown) => unknown) =>
    Promise.resolve(result).then(resolve, reject);
  return chain;
}

const UUID_1 = "11111111-1111-4111-8111-111111111111";
const UUID_2 = "22222222-2222-4222-8222-222222222222";

describe("Dashboard, Family & User Settings BFF API Routes", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.getAuthenticatedUser.mockResolvedValue({
      user: { id: "user-123" },
      userId: "user-123",
      error: null,
    });
    mocks.verifyUserAccountOwnership.mockResolvedValue({ valid: true });
  });

  describe("GET /api/v1/dashboard", () => {
    it("enforces auth and month format validation", async () => {
      mocks.getAuthenticatedUser.mockResolvedValueOnce({ user: null, userId: null, error: "No session" });
      const unauth = await getDashboard(new NextRequest("http://localhost:3000/api/v1/dashboard"));
      expect(unauth.status).toBe(401);

      const badMonth = await getDashboard(
        new NextRequest("http://localhost:3000/api/v1/dashboard?month=2026-99")
      );
      expect(badMonth.status).toBe(400);
    });

    it("returns user-scoped dashboard aggregates and isolates optional missing relations", async () => {
      const recorders: ChainRecorder[] = [];
      mocks.from.mockImplementation((table: string) => {
        if (table === "accounts") {
          return createChain(
            table,
            { data: [{ id: UUID_1, name: "HDFC", type: "Savings", balance: 50000 }], error: null },
            recorders
          );
        }
        if (table === "bullion_holdings") {
          return createChain(
            table,
            { data: null, error: { code: "42P01", message: 'relation "bullion_holdings" does not exist' } },
            recorders
          );
        }
        return createChain(table, { data: [], error: null }, recorders);
      });

      const res = await getDashboard(new NextRequest("http://localhost:3000/api/v1/dashboard?month=2026-12"));
      expect(res.status).toBe(200);
      const json = await res.json();
      expect(json.success).toBe(true);
      expect(json.data.accounts).toHaveLength(1);
      expect(json.data.bullion_holdings).toBeNull();
      expect(json.data.sliceErrors.bullion).toBe(false);
      for (const rec of recorders) {
        expect(rec.eqFilters).toContainEqual(["user_id", "user-123"]);
      }
    });
  });

  describe("/api/v1/family", () => {
    it("loads family members, accounts, and family-filtered expenses scoped to user_id", async () => {
      const recorders: ChainRecorder[] = [];
      mocks.from.mockImplementation((table: string) => {
        if (table === "family_members") {
          return createChain(
            table,
            {
              data: [{ id: UUID_1, name: "Aarav", monthly_allowance: "10000", current_spending: "2500" }],
              error: null,
            },
            recorders
          );
        }
        if (table === "accounts") {
          return createChain(
            table,
            { data: [{ id: UUID_2, name: "ICICI", type: "Bank", balance: "90000" }], error: null },
            recorders
          );
        }
        return createChain(
          table,
          {
            data: [
              { id: "e1", amount: 2500, expense_date: "2026-12-10", title: "Money sent to Aarav", category: "Family & Child Care", tags: ["family"] },
            ],
            error: null,
          },
          recorders
        );
      });

      const res = await getFamily(new NextRequest("http://localhost:3000/api/v1/family"));
      expect(res.status).toBe(200);
      const json = await res.json();
      expect(json.data.members[0].monthly_allowance).toBe(10000);
      expect(json.data.expenses).toHaveLength(1);
      for (const rec of recorders) {
        expect(rec.eqFilters).toContainEqual(["user_id", "user-123"]);
      }
    });

    it("falls back when optional upi_vpa/aliases columns are missing on member insert and logs atomic transfer", async () => {
      const recorders: ChainRecorder[] = [];
      mocks.from
        .mockImplementationOnce((table: string) =>
          createChain(
            table,
            { data: null, error: { code: "42703", message: 'column "upi_vpa" does not exist' } },
            recorders
          )
        )
        .mockImplementationOnce((table: string) =>
          createChain(table, { data: { id: UUID_1, name: "Meera" }, error: null }, recorders)
        );

      const createRes = await postFamily(
        new NextRequest("http://localhost:3000/api/v1/family", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ name: "Meera", relationship: "Mother", monthly_allowance: 15000, upi_vpa: "meera@okicici" }),
        })
      );
      expect(createRes.status).toBe(201);
      expect((recorders[1].inserted as Record<string, unknown>).user_id).toBe("user-123");
      expect((recorders[1].inserted as Record<string, unknown>).upi_vpa).toBeUndefined();

      mocks.from
        .mockImplementationOnce((table: string) =>
          createChain(
            table,
            { data: { id: UUID_1, name: "Meera", relationship: "Mother", current_spending: 1000 }, error: null },
            recorders
          )
        )
        .mockImplementationOnce((table: string) =>
          createChain(
            table,
            { data: [{ id: UUID_1, name: "Meera", phone: null, upi_vpa: null, aliases: [], current_spending: 1000 }], error: null },
            recorders
          )
        )
        .mockImplementationOnce((table: string) =>
          createChain(
            table,
            {
              data: [
                {
                  id: "exp-prev",
                  amount: 1000,
                  title: "Money sent to Meera",
                  category: "Family & Child Care",
                  tags: ["family", `family_member:${UUID_1}`],
                },
                {
                  id: "exp-new",
                  amount: 5000,
                  title: "Money sent to Meera",
                  category: "Family & Child Care",
                  tags: ["family", `family_member:${UUID_1}`],
                },
              ],
              error: null,
            },
            recorders
          )
        )
        .mockImplementationOnce((table: string) =>
          createChain(table, { data: { id: UUID_1, current_spending: 6000 }, error: null }, recorders)
        );
      mocks.rpc.mockResolvedValueOnce({ data: { id: "exp-new" }, error: null });

      const transferRes = await postFamily(
        new NextRequest("http://localhost:3000/api/v1/family", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            action: "log_transfer",
            member_id: UUID_1,
            amount: 5000,
            account_id: UUID_2,
            transfer_date: "2026-12-19",
          }),
        })
      );
      expect(transferRes.status).toBe(201);
      expect(mocks.verifyUserAccountOwnership).toHaveBeenCalledWith("user-123", UUID_2);
      expect(mocks.rpc).toHaveBeenCalledWith(
        "fn_record_expense_atomic",
        expect.objectContaining({ p_user_id: "user-123", p_amount: 5000, p_account_id: UUID_2 })
      );
    });

    it("supports PATCH cycle reset and DELETE transfer reversal", async () => {
      const recorders: ChainRecorder[] = [];
      mocks.from.mockImplementationOnce((table: string) =>
        createChain(table, { data: { id: UUID_1, current_spending: 0 }, error: null }, recorders)
      );

      const resetRes = await patchFamily(
        new NextRequest("http://localhost:3000/api/v1/family", {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ id: UUID_1, current_spending: 0 }),
        })
      );
      expect(resetRes.status).toBe(200);
      expect(recorders[0].eqFilters).toContainEqual(["user_id", "user-123"]);

      mocks.from
        .mockImplementationOnce((table: string) =>
          createChain(
            table,
            { data: { id: UUID_2, amount: 2500, expense_date: "2026-12-10" }, error: null },
            recorders
          )
        )
        .mockImplementationOnce((table: string) =>
          createChain(
            table,
            { data: [{ id: UUID_1, name: "Meera", phone: null, upi_vpa: null, aliases: [], current_spending: 5000 }], error: null },
            recorders
          )
        )
        .mockImplementationOnce((table: string) =>
          createChain(
            table,
            {
              data: [
                {
                  id: "exp-remain",
                  amount: 2500,
                  title: "Money sent to Meera",
                  category: "Family & Child Care",
                  tags: ["family", `family_member:${UUID_1}`],
                },
              ],
              error: null,
            },
            recorders
          )
        )
        .mockImplementationOnce((table: string) =>
          createChain(table, { data: { id: UUID_1, current_spending: 2500 }, error: null }, recorders)
        );
      mocks.rpc.mockResolvedValueOnce({ data: { success: true }, error: null });

      const delRes = await deleteFamily(
        new NextRequest(`http://localhost:3000/api/v1/family?id=${UUID_2}&type=transfer&member_id=${UUID_1}`, {
          method: "DELETE",
        })
      );
      expect(delRes.status).toBe(200);
      expect(mocks.rpc).toHaveBeenCalledWith("fn_delete_expense_atomic", {
        p_expense_id: UUID_2,
        p_user_id: "user-123",
      });
      expect((recorders[4].updated as { current_spending: number }).current_spending).toBe(2500);
    });

    it("preserves category on GET /api/v1/family and supports assign_transfer linking", async () => {
      const recorders: ChainRecorder[] = [];
      mocks.from.mockImplementation((table: string) => {
        if (table === "family_members") {
          return createChain(
            table,
            { data: [{ id: UUID_1, name: "Mom", monthly_allowance: 5000, current_spending: 0 }], error: null },
            recorders
          );
        }
        if (table === "accounts") {
          return createChain(table, { data: [], error: null }, recorders);
        }
        return createChain(
          table,
          {
            data: [
              {
                id: UUID_2,
                amount: 3700,
                expense_date: "2026-11-18",
                title: "UPI Transfer",
                category: "Family & Child Care",
                tags: [],
              },
            ],
            error: null,
          },
          recorders
        );
      });

      const getRes = await getFamily(new NextRequest("http://localhost:3000/api/v1/family"));
      expect(getRes.status).toBe(200);
      const getJson = await getRes.json();
      expect(getJson.data.expenses).toHaveLength(1);
      expect(getJson.data.expenses[0].category).toBe("Family & Child Care");

      mocks.from
        .mockImplementationOnce((table: string) =>
          createChain(table, { data: { id: UUID_1, name: "Mom", relationship: "Parent" }, error: null }, recorders)
        )
        .mockImplementationOnce((table: string) =>
          createChain(
            table,
            { data: { id: UUID_2, title: "UPI Transfer", notes: null, tags: [], expense_date: "2026-11-18" }, error: null },
            recorders
          )
        )
        .mockImplementationOnce((table: string) =>
          createChain(table, { data: { id: UUID_2 }, error: null }, recorders)
        )
        .mockImplementationOnce((table: string) =>
          createChain(
            table,
            { data: [{ id: UUID_1, name: "Mom", phone: null, upi_vpa: null, aliases: [], current_spending: 0 }], error: null },
            recorders
          )
        )
        .mockImplementationOnce((table: string) =>
          createChain(table, { data: [], error: null }, recorders)
        );

      const assignRes = await postFamily(
        new NextRequest("http://localhost:3000/api/v1/family", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            action: "assign_transfer",
            expense_id: UUID_2,
            member_id: UUID_1,
          }),
        })
      );
      expect(assignRes.status).toBe(200);
      const assignJson = await assignRes.json();
      expect(assignJson.data.assigned).toBe(true);
      expect(assignJson.data.member_id).toBe(UUID_1);
    });
  });

  describe("/api/v1/user/settings", () => {
    it("returns entity counts and user_settings row scoped by user_id, and updates settings via PATCH", async () => {
      const recorders: ChainRecorder[] = [];
      mocks.from.mockImplementation((table: string) => {
        if (table === "user_settings") {
          return createChain(
            table,
            { data: [{ id: "user-123", name: "Saran", theme: "dark" }], error: null },
            recorders
          );
        }
        return createChain(table, { data: null, count: 4, error: null }, recorders);
      });

      const getRes = await getUserSettings(new NextRequest("http://localhost:3000/api/v1/user/settings"));
      expect(getRes.status).toBe(200);
      const getJson = await getRes.json();
      expect(getJson.data.counts.accounts).toBe(4);
      expect(getJson.data.counts.ledger).toBe(8);
      expect(getJson.data.settings.name).toBe("Saran");

      const badPatch = await patchUserSettings(
        new NextRequest("http://localhost:3000/api/v1/user/settings", {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ name: "   " }),
        })
      );
      expect(badPatch.status).toBe(422);

      mocks.from.mockImplementationOnce((table: string) =>
        createChain(table, { data: { id: "user-123", name: "ArthaX Pro", theme: "dark" }, error: null }, recorders)
      );
      const okPatch = await patchUserSettings(
        new NextRequest("http://localhost:3000/api/v1/user/settings", {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ name: "ArthaX Pro", theme: "dark" }),
        })
      );
      expect(okPatch.status).toBe(200);
      expect(mocks.invalidateUserCaches).toHaveBeenCalledWith("user-123", ["PORTFOLIO"]);
    });
  });
});
