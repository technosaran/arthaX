import { describe, it, expect, vi, beforeEach } from "vitest";
import { NextRequest } from "next/server";
import type { User } from "@supabase/supabase-js";
import fs from "fs";
import path from "path";

vi.mock("@/utils/auth", () => ({
  getAuthenticatedUser: vi.fn(),
}));

vi.mock("@/utils/rateLimit", () => ({
  rateLimit: vi.fn().mockResolvedValue({ success: true, remaining: 59, limit: 60, reset: 12345 }),
  checkAndSetIdempotency: vi.fn().mockResolvedValue(true),
}));

vi.mock("@/utils/supabase/admin", () => ({
  supabaseAdmin: {
    from: vi.fn(),
    rpc: vi.fn(),
  },
}));

vi.mock("@/lib/backend/cacheInvalidation", () => ({
  invalidateUserCaches: vi.fn().mockResolvedValue(undefined),
}));

import { getAuthenticatedUser } from "@/utils/auth";
import { supabaseAdmin } from "@/utils/supabase/admin";
import {
  GET as getMfHoldings,
  POST as postMfHoldings,
  PUT as putMfHoldings,
  DELETE as deleteMfHoldings,
} from "@/app/api/v1/mutual-funds/holdings/route";
import { DELETE as deleteAccount } from "@/app/api/v1/accounts/[id]/route";

describe("Multi-Tenant Isolation, Auth Fail-Closed, & DB RLS Security Verification", () => {
  const mockedAuth = vi.mocked(getAuthenticatedUser);
  const mockedSupabase = vi.mocked(supabaseAdmin);

  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("blocks unauthenticated requests on protected holdings & account routes with 401", async () => {
    mockedAuth.mockResolvedValue({ user: null, userId: null, error: "Missing token" });

    const getRes = await getMfHoldings(new NextRequest("http://localhost:3000/api/v1/mutual-funds/holdings"));
    expect(getRes.status).toBe(401);

    const delRes = await deleteAccount(
      new NextRequest("http://localhost:3000/api/v1/accounts/acc-1", { method: "DELETE" }),
      { params: Promise.resolve({ id: "acc-1" }) }
    );
    expect(delRes.status).toBe(401);
  });

  it("enforces user_id scoping on reads/deletes and strips client self-attestation on MF POST/PUT", async () => {
    const USER_A = "11111111-1111-4111-8111-111111111111";
    const USER_B_HOLDING_ID = "22222222-2222-4222-8222-222222222222";
    mockedAuth.mockResolvedValue({ user: { id: USER_A } as User, userId: USER_A, error: null });

    const insertPayloads: Array<Record<string, unknown>> = [];
    const updatePayloads: Array<Record<string, unknown>> = [];
    const eqCalls: Array<[string, unknown]> = [];

    mockedSupabase.from.mockImplementation((table: string) => {
      if (table === "mutual_fund_holdings") {
        return {
          select: vi.fn(() => {
            const chain: Record<string, unknown> = {
              eq: vi.fn((col: string, val: unknown) => {
                eqCalls.push([col, val]);
                return chain;
              }),
              order: vi.fn(() => Promise.resolve({ data: [], error: null })),
              maybeSingle: vi.fn(() => Promise.resolve({ data: null, error: null })),
            };
            return chain;
          }),
          insert: vi.fn((payload: Record<string, unknown>) => {
            insertPayloads.push(payload);
            return {
              select: vi.fn(() => ({
                single: vi.fn().mockResolvedValue({
                  data: { id: "new-id", ...payload },
                  error: null,
                }),
              })),
            };
          }),
          update: vi.fn((payload: Record<string, unknown>) => {
            updatePayloads.push(payload);
            const chain: Record<string, unknown> = {
              eq: vi.fn((col: string, val: unknown) => {
                eqCalls.push([col, val]);
                return chain;
              }),
              select: vi.fn(() => ({
                single: vi.fn().mockResolvedValue({ data: null, error: { message: "Not found" } }),
              })),
            };
            return chain;
          }),
          delete: vi.fn(() => {
            const chain: Record<string, unknown> = {
              eq: vi.fn((col: string, val: unknown) => {
                eqCalls.push([col, val]);
                return chain;
              }),
              then: (onFulfilled: (v: { error: null }) => unknown) =>
                Promise.resolve({ error: null }).then(onFulfilled),
            };
            return chain;
          }),
        } as unknown as ReturnType<typeof supabaseAdmin.from>;
      }
      return {
        insert: vi.fn().mockResolvedValue({ error: null }),
      } as unknown as ReturnType<typeof supabaseAdmin.from>;
    });

    // POST tries to submit client-claimed Equity category — server MUST force USER_DECLARED / USER
    const postReq = new NextRequest("http://localhost:3000/api/v1/mutual-funds/holdings", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        scheme_code: "120716",
        scheme_name: "Test Equity Scheme",
        category: "Equity",
        units: 10,
        avg_nav: 100,
      }),
    });
    const postRes = await postMfHoldings(postReq);
    expect(postRes.status).toBe(200);
    expect(insertPayloads).toHaveLength(1);
    expect(insertPayloads[0].user_id).toBe(USER_A);
    expect(insertPayloads[0].classification_source).toBe("USER_DECLARED");
    expect(insertPayloads[0].verified_by).toBe("USER");

    // PUT on another user's holding ID must query BOTH id AND user_id = USER_A, and downgrade verification
    const putReq = new NextRequest("http://localhost:3000/api/v1/mutual-funds/holdings", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        id: USER_B_HOLDING_ID,
        category: "Equity",
      }),
    });
    await putMfHoldings(putReq);
    expect(updatePayloads).toHaveLength(1);
    expect(updatePayloads[0].classification_source).toBe("USER_DECLARED");
    expect(updatePayloads[0].verified_by).toBe("USER");
    expect(eqCalls).toContainEqual(["user_id", USER_A]);

    // DELETE on another user's holding ID must scope by user_id = USER_A
    eqCalls.length = 0;
    const delReq = new NextRequest(`http://localhost:3000/api/v1/mutual-funds/holdings?id=${USER_B_HOLDING_ID}`, {
      method: "DELETE",
    });
    await deleteMfHoldings(delReq);
    expect(eqCalls).toContainEqual(["id", USER_B_HOLDING_ID]);
    expect(eqCalls).toContainEqual(["user_id", USER_A]);

    // Adversarial POST/PUT attempting to inject server-only provenance fields must fail strict Zod validation (400)
    const advPost = await postMfHoldings(
      new NextRequest("http://localhost:3000/api/v1/mutual-funds/holdings", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          scheme_code: "120716",
          scheme_name: "Injected Provenance Scheme",
          units: 10,
          avg_nav: 100,
          classification_source: "AMFI_VERIFIED",
          source_reference: "120716",
          verified_by: "AMFI",
        }),
      })
    );
    expect(advPost.status).toBe(422);

    const advPut = await putMfHoldings(
      new NextRequest("http://localhost:3000/api/v1/mutual-funds/holdings", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          id: USER_B_HOLDING_ID,
          classification_source: "RTA_VERIFIED",
          provenance_record: { forged: true },
        }),
      })
    );
    expect(advPut.status).toBe(422);
  });

  it("verifies SQL hardening migrations enable RLS and install mutual-fund provenance guard trigger", () => {
    const rlsBaseMig = fs.readFileSync(
      path.join(process.cwd(), "supabase/migrations/20261116000000_database_security_hardening.sql"),
      "utf8"
    );
    expect(rlsBaseMig).toMatch(/ENABLE ROW LEVEL SECURITY/i);

    const rlsRemMig = fs.readFileSync(
      path.join(process.cwd(), "supabase/migrations/20261126000000_database_and_rls_security_remediation.sql"),
      "utf8"
    );
    expect(rlsRemMig).not.toMatch(/TO anon\s+USING\s*\(\s*true\s*\)/i);

    const provMig = fs.readFileSync(
      path.join(process.cwd(), "supabase/migrations/20261130000008_harden_mf_provenance_and_catchup_status.sql"),
      "utf8"
    );
    expect(provMig).toMatch(/CREATE OR REPLACE FUNCTION public\.fn_guard_mf_provenance\(\)/i);
    expect(provMig).toMatch(/CREATE TRIGGER trg_guard_mf_provenance/i);
    expect(provMig).toMatch(/NEW\.classification_source := 'USER_DECLARED'/i);
  });
});
