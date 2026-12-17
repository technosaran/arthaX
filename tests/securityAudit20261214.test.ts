import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { NextRequest } from "next/server";
import { PGlite } from "@electric-sql/pglite";
import fs from "fs";
import path from "path";

const { ilikeCalls, mockSupabaseClient } = vi.hoisted(() => {
  const ilikeCalls: Array<{ table: string; column: string; pattern: string }> = [];

  function makeChainableBuilder(table: string) {
    const result = { data: [], error: null, count: 0 };
    const builder: Record<string, unknown> = {
      select: () => builder,
      insert: () => builder,
      update: () => builder,
      delete: () => builder,
      upsert: () => builder,
      eq: () => builder,
      neq: () => builder,
      gt: () => builder,
      gte: () => builder,
      lt: () => builder,
      lte: () => builder,
      or: () => builder,
      in: () => builder,
      order: () => builder,
      limit: () => builder,
      range: () => builder,
      single: async () => ({ data: null, error: null }),
      maybeSingle: async () => ({ data: null, error: null }),
      ilike: (column: string, pattern: string) => {
        ilikeCalls.push({ table, column, pattern });
        return builder;
      },
      then: (resolve: (val: typeof result) => unknown) => Promise.resolve(result).then(resolve),
    };
    return builder;
  }

  const mockSupabaseClient = {
    from: (table: string) => makeChainableBuilder(table),
    rpc: vi.fn().mockResolvedValue({ data: null, error: null }),
    auth: {
      getUser: vi.fn().mockResolvedValue({ data: { user: null }, error: null }),
    },
    storage: {
      listBuckets: vi.fn().mockResolvedValue({ data: [], error: null }),
    },
  };

  return { ilikeCalls, mockSupabaseClient };
});

vi.mock("@/utils/auth", () => ({
  getAuthenticatedUser: vi.fn(),
}));

vi.mock("@/utils/rateLimit", () => ({
  rateLimit: vi.fn().mockResolvedValue({ success: true, remaining: 59, reset: 12345 }),
  checkAndSetIdempotency: vi.fn().mockResolvedValue(true),
}));

vi.mock("@/lib/backend/databaseIdempotency", () => ({
  claimDatabaseIdempotency: vi.fn().mockResolvedValue({ action: "CLAIMED", isFirstAttempt: true }),
  completeDatabaseIdempotency: vi.fn().mockResolvedValue(undefined),
  releaseDatabaseIdempotency: vi.fn().mockResolvedValue(undefined),
  failDatabaseIdempotency: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("@/utils/supabase/admin", () => ({
  supabaseAdmin: mockSupabaseClient,
  createAdminClient: vi.fn(() => mockSupabaseClient),
}));

vi.mock("@/utils/redis", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/utils/redis")>();
  return {
    ...actual,
    getCachedData: vi.fn().mockResolvedValue(null),
    setCachedData: vi.fn().mockResolvedValue(true),
    invalidateCachedData: vi.fn().mockResolvedValue(true),
  };
});

import { getAuthenticatedUser } from "@/utils/auth";
import {
  claimDatabaseIdempotency,
  completeDatabaseIdempotency,
  releaseDatabaseIdempotency,
} from "@/lib/backend/databaseIdempotency";
import { verifyMutationCsrfOrigin } from "@/lib/backend/requestSecurity";
import { validateUploadedStatementFile } from "@/lib/backend/uploadValidation";
import { createApiRoute } from "@/lib/backend/routeHandler";
import { createPersonalMcpToken } from "@/utils/mcpAuth";
import { resolveMcpUser } from "@/lib/backend/mcpRouteAuth";
import { POST as wipePost, DELETE as wipeDelete } from "@/app/api/v1/workspace/wipe/route";
import { POST as cachePost, DELETE as cacheDelete } from "@/app/api/cache/route";
import { GET as healthGet } from "@/app/api/health/route";
import { POST as cronPost } from "@/app/api/v1/automation/cron/route";
import { POST as outboxPost } from "@/app/api/v1/jobs/outbox/route";
import { POST as recurringJobsPost } from "@/app/api/v1/jobs/recurring/route";
import { POST as shortcutsPost } from "@/app/api/shortcuts/expense/route";
import { GET as transactionsGet } from "@/app/api/v1/transactions/route";
import { POST as mcpPost } from "@/app/api/v1/mcp/route";

describe("2026-12-14 Security, Auth & DB Audit Regressions", () => {
  const originalEnv = { ...process.env };

  beforeEach(() => {
    vi.clearAllMocks();
    ilikeCalls.length = 0;
    vi.mocked(getAuthenticatedUser).mockResolvedValue({
      user: null,
      userId: null,
      error: "No active session",
    });
  });

  afterEach(() => {
    process.env = { ...originalEnv };
  });

  describe("1. CSRF & Content-Type Hardening", () => {
    it("blocks Sec-Fetch-Site: cross-site even when Origin and Referer headers are absent", () => {
      const req = new NextRequest("https://arthax.app/api/v1/accounts", {
        method: "POST",
        headers: {
          "sec-fetch-site": "cross-site",
        },
      });
      const res = verifyMutationCsrfOrigin(req, "user_1");
      expect(res).not.toBeNull();
      expect(res?.status).toBe(403);
    });

    it("allows Sec-Fetch-Site: same-origin without Origin header", () => {
      const req = new NextRequest("https://arthax.app/api/v1/accounts", {
        method: "POST",
        headers: {
          "sec-fetch-site": "same-origin",
        },
      });
      expect(verifyMutationCsrfOrigin(req, "user_1")).toBeNull();
    });

    it("blocks cross-origin and text/plain CSRF attempts on /api/v1/workspace/wipe", async () => {
      type AuthUser = import("@supabase/supabase-js").User;
      vi.mocked(getAuthenticatedUser).mockResolvedValue({
        user: { id: "user_wipe_1" } as unknown as AuthUser,
        userId: "user_wipe_1",
        error: null,
      });

      const crossOriginPost = new NextRequest("https://arthax.app/api/v1/workspace/wipe", {
        method: "POST",
        headers: {
          origin: "https://evil.example",
          "content-type": "application/json",
        },
        body: JSON.stringify({ confirmation: "DELETE" }),
      });
      expect((await wipePost(crossOriginPost)).status).toBe(403);

      const textPlainPost = new NextRequest("https://arthax.app/api/v1/workspace/wipe", {
        method: "POST",
        headers: {
          origin: "https://arthax.app",
          "content-type": "text/plain",
        },
        body: JSON.stringify({ confirmation: "DELETE" }),
      });
      expect((await wipePost(textPlainPost)).status).toBe(415);

      const crossSiteDelete = new NextRequest("https://arthax.app/api/v1/workspace/wipe", {
        method: "DELETE",
        headers: {
          "sec-fetch-site": "cross-site",
        },
      });
      expect((await wipeDelete(crossSiteDelete)).status).toBe(403);
    });

    it("blocks cross-origin, text/plain CSRF, and control/whitespace keys on /api/cache", async () => {
      type AuthUser = import("@supabase/supabase-js").User;
      vi.mocked(getAuthenticatedUser).mockResolvedValue({
        user: { id: "user_cache_1" } as unknown as AuthUser,
        userId: "user_cache_1",
        error: null,
      });

      const crossOriginPost = new NextRequest("https://arthax.app/api/cache", {
        method: "POST",
        headers: {
          origin: "https://evil.example",
          "content-type": "application/json",
        },
        body: JSON.stringify({ key: "arthax:cache:user_cache_1:accounts", value: {} }),
      });
      expect((await cachePost(crossOriginPost)).status).toBe(403);

      const textPlainPost = new NextRequest("https://arthax.app/api/cache", {
        method: "POST",
        headers: {
          origin: "https://arthax.app",
          "content-type": "text/plain",
        },
        body: JSON.stringify({ key: "arthax:cache:user_cache_1:accounts", value: {} }),
      });
      expect((await cachePost(textPlainPost)).status).toBe(415);

      const newlineKeyPost = new NextRequest("https://arthax.app/api/cache", {
        method: "POST",
        headers: {
          origin: "https://arthax.app",
          "content-type": "application/json",
        },
        body: JSON.stringify({ key: "arthax:cache:user_cache_1:accounts\nadmin", value: {} }),
      });
      expect((await cachePost(newlineKeyPost)).status).toBe(403);

      const crossSiteDelete = new NextRequest(
        "https://arthax.app/api/cache?key=arthax:cache:user_cache_1:accounts",
        {
          method: "DELETE",
          headers: {
            "sec-fetch-site": "cross-site",
          },
        }
      );
      expect((await cacheDelete(crossSiteDelete)).status).toBe(403);
    });
  });

  describe("2. Placeholder Secret Rejection in Production/Preview", () => {
    it("rejects placeholder MCP_TOKEN_SECRET in production", () => {
      (process.env as Record<string, string | undefined>).NODE_ENV = "production";
      process.env.MCP_TOKEN_SECRET = "your-secret-here-change-in-production";
      delete process.env.ADMIN_API_KEY;
      delete process.env.GMAIL_TOKEN_ENCRYPTION_KEY;

      expect(() => createPersonalMcpToken("user_123")).toThrow(/MCP_TOKEN_SECRET/i);
    });

    it("rejects placeholder ADMIN_API_KEY / MCP_API_KEY in resolveMcpUser in production", async () => {
      (process.env as Record<string, string | undefined>).NODE_ENV = "production";
      process.env.MCP_API_KEY = "placeholder-secret";
      process.env.ADMIN_API_KEY = "changeme";
      process.env.MCP_DEFAULT_USER_ID = "user_123";

      const req1 = new NextRequest("https://arthax.app/api/v1/mcp", {
        method: "POST",
        headers: { authorization: "Bearer placeholder-secret" },
      });
      const res1 = await resolveMcpUser(req1);
      expect(res1.userId).toBeNull();

      const req2 = new NextRequest("https://arthax.app/api/v1/mcp", {
        method: "POST",
        headers: { "x-mcp-key": "changeme" },
      });
      const res2 = await resolveMcpUser(req2);
      expect(res2.userId).toBeNull();
    });

    it("rejects placeholder ADMIN_API_KEY and CRON_SECRET in createApiRoute", async () => {
      (process.env as Record<string, string | undefined>).NODE_ENV = "production";
      process.env.ADMIN_API_KEY = "your-admin-api-key";
      process.env.CRON_SECRET = "your-cron-secret";

      const adminRoute = createApiRoute({
        auth: "admin",
        handler: async () => ({ ok: true }),
      });
      const cronRoute = createApiRoute({
        auth: "cron",
        handler: async () => ({ ok: true }),
      });

      const resAdmin = await adminRoute(
        new NextRequest("https://arthax.app/api/admin", {
          headers: { authorization: "Bearer your-admin-api-key" },
        })
      );
      expect(resAdmin.status).toBe(403);

      const resCron = await cronRoute(
        new NextRequest("https://arthax.app/api/cron", {
          headers: { authorization: "Bearer your-cron-secret" },
        })
      );
      expect(resCron.status).toBe(401);
    });

    it("does not elevate /api/health with a placeholder ADMIN_API_KEY in production", async () => {
      (process.env as Record<string, string | undefined>).NODE_ENV = "production";
      process.env.ADMIN_API_KEY = "changeme";

      const res = await healthGet(
        new NextRequest("https://arthax.app/api/health", {
          headers: { authorization: "Bearer changeme" },
        })
      );
      const body = await res.json();
      expect(body.accessLevel).toBeUndefined();
      expect(body.durationMs).toBeUndefined();
      expect(body.services?.redis).toBeUndefined();
      expect(body.services?.database?.latencyMs).toBeUndefined();
    });

    it("rejects placeholder secrets in cron, outbox, recurring jobs, and shortcuts routes in production", async () => {
      (process.env as Record<string, string | undefined>).NODE_ENV = "production";
      delete (process.env as Record<string, string | undefined>).VITEST;
      process.env.CRON_SECRET = "placeholder";
      process.env.SHORTCUTS_API_KEY = "your-secret-here";
      process.env.SHORTCUTS_AUTHORIZED_USER_ID = "user_shortcut_1";

      const cronRes = await cronPost(
        new NextRequest("https://arthax.app/api/v1/automation/cron", {
          method: "POST",
          headers: { authorization: "Bearer placeholder" },
        })
      );
      expect(cronRes.status).toBe(500);

      const outboxRes = await outboxPost(
        new NextRequest("https://arthax.app/api/v1/jobs/outbox", {
          method: "POST",
          headers: { authorization: "Bearer placeholder" },
        })
      );
      expect(outboxRes.status).toBe(500);

      const recurringRes = await recurringJobsPost(
        new NextRequest("https://arthax.app/api/v1/jobs/recurring", {
          method: "POST",
          headers: { authorization: "Bearer placeholder" },
        })
      );
      expect(recurringRes.status).toBe(500);

      const shortcutRes = await shortcutsPost(
        new NextRequest("https://arthax.app/api/shortcuts/expense", {
          method: "POST",
          headers: {
            "x-api-key": "your-secret-here",
            "content-type": "application/json",
          },
          body: JSON.stringify({ text: "Coffee 100" }),
        })
      );
      expect(shortcutRes.status).toBe(401);
    });
  });

  describe("3. Route Handler Idempotency Scope, Search Escaping & MCP Batching", () => {
    it("passes consistent idempScope for anonymous routes across claim, complete, and release", async () => {
      const okRoute = createApiRoute({
        auth: "none",
        idempotent: true,
        handler: async () => ({ saved: true }),
      });

      const reqOk = new NextRequest("http://localhost:3000/api/public-op", {
        method: "POST",
        headers: {
          "x-forwarded-for": "203.0.113.10",
          "idempotency-key": "idem-anon-1",
          "content-type": "application/json",
        },
        body: JSON.stringify({ a: 1 }),
      });

      const resOk = await okRoute(reqOk);
      expect(resOk.status).toBe(200);

      const claimScope = vi.mocked(claimDatabaseIdempotency).mock.calls[0][0];
      const completeScope = vi.mocked(completeDatabaseIdempotency).mock.calls[0][0];
      expect(claimScope).toMatch(/^anon:/);
      expect(completeScope).toBe(claimScope);

      vi.clearAllMocks();
      vi.mocked(claimDatabaseIdempotency).mockResolvedValue({ action: "CLAIMED", isFirstAttempt: true });

      const errRoute = createApiRoute({
        auth: "none",
        idempotent: true,
        handler: async () => {
          throw new Error("boom");
        },
      });

      const reqErr = new NextRequest("http://localhost:3000/api/public-op", {
        method: "POST",
        headers: {
          "x-forwarded-for": "203.0.113.10",
          "idempotency-key": "idem-anon-2",
          "content-type": "application/json",
        },
        body: JSON.stringify({ a: 2 }),
      });

      const resErr = await errRoute(reqErr);
      expect(resErr.status).toBe(500);

      const errClaimScope = vi.mocked(claimDatabaseIdempotency).mock.calls[0][0];
      const errReleaseScope = vi.mocked(releaseDatabaseIdempotency).mock.calls[0][0];
      expect(errReleaseScope).toBe(errClaimScope);
    });

    it("escapes LIKE wildcards (_, \\) in GET /api/v1/transactions search", async () => {
      type AuthUser = import("@supabase/supabase-js").User;
      vi.mocked(getAuthenticatedUser).mockResolvedValue({
        user: { id: "user_tx_1" } as unknown as AuthUser,
        userId: "user_tx_1",
        error: null,
      });

      const req = new NextRequest(
        "http://localhost:3000/api/v1/transactions?search=" + encodeURIComponent("salary_2026\\bonus")
      );
      const res = await transactionsGet(req);
      expect(res.status).toBe(200);
      expect(ilikeCalls.length).toBeGreaterThanOrEqual(1);
      for (const call of ilikeCalls) {
        expect(call.pattern).toBe("%salary\\_2026\\\\bonus%");
      }
    });

    it("rejects duplicate JSON-RPC ids inside an MCP batch request", async () => {
      process.env.MCP_TOKEN_SECRET = "test-mcp-signing-secret-20261214-valid";
      const token = createPersonalMcpToken("user_mcp_batch");

      const req = new NextRequest("http://localhost:3000/api/v1/mcp", {
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify([
          { jsonrpc: "2.0", id: 42, method: "tools/list", params: {} },
          { jsonrpc: "2.0", id: 42, method: "resources/list", params: {} },
        ]),
      });

      const res = await mcpPost(req);
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(Array.isArray(body)).toBe(true);
      const duplicateErr = (body as Array<{ error?: { code?: number; message?: string } }>).find(
        (item) => item?.error?.code === -32600
      );
      expect(duplicateErr).toBeDefined();
      expect(duplicateErr?.error?.message).toMatch(/duplicate/i);
    });
  });

  describe("4. Live PGlite Verification of 20261214000000 Migration", () => {
    it("enforces schema alignment, RLS cross-tenant account checks, and hardened RPC guards", async () => {
      const db = new PGlite();

      await db.exec(`
        CREATE SCHEMA IF NOT EXISTS auth;
        CREATE SCHEMA IF NOT EXISTS storage;
        DO $$ BEGIN
          IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN CREATE ROLE anon; END IF;
          IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN CREATE ROLE authenticated; END IF;
          IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN CREATE ROLE service_role; END IF;
          IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'supabase_realtime_admin') THEN CREATE ROLE supabase_realtime_admin; END IF;
        END $$;

        CREATE TABLE IF NOT EXISTS auth.users (
          id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
          email text UNIQUE,
          raw_user_meta_data jsonb DEFAULT '{}'::jsonb,
          raw_app_meta_data jsonb DEFAULT '{}'::jsonb,
          email_confirmed_at timestamptz,
          confirmed_at timestamptz,
          created_at timestamptz DEFAULT now()
        );
        CREATE OR REPLACE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS $$
          SELECT nullif(current_setting('request.jwt.claim.sub', true), '')::uuid;
        $$;
        CREATE OR REPLACE FUNCTION auth.role() RETURNS text LANGUAGE sql STABLE AS $$
          SELECT coalesce(nullif(current_setting('request.jwt.claim.role', true), ''), '');
        $$;
        CREATE OR REPLACE FUNCTION auth.jwt() RETURNS jsonb LANGUAGE sql STABLE AS $$
          SELECT '{}'::jsonb;
        $$;

        CREATE TABLE IF NOT EXISTS storage.buckets (
          id text PRIMARY KEY,
          name text NOT NULL,
          public boolean DEFAULT false
        );
        CREATE TABLE IF NOT EXISTS storage.objects (
          id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
          bucket_id text REFERENCES storage.buckets(id),
          name text,
          owner uuid,
          created_at timestamptz DEFAULT now()
        );
      `);

      const migrationsDir = path.join(process.cwd(), "supabase", "migrations");
      const files = fs
        .readdirSync(migrationsDir)
        .filter((f) => f.endsWith(".sql"))
        .sort();

      for (const file of files) {
        const sql = fs.readFileSync(path.join(migrationsDir, file), "utf-8");
        await db.exec(sql);
      }

      // 1. updated_at columns exist on accounts, income, recurring_rules
      const updatedAtCols = await db.query<{ table_name: string }>(
        `SELECT table_name
         FROM information_schema.columns
         WHERE table_schema = 'public'
           AND table_name IN ('accounts', 'income', 'recurring_rules')
           AND column_name = 'updated_at'
         ORDER BY table_name`
      );
      expect(updatedAtCols.rows.map((r) => r.table_name)).toEqual([
        "accounts",
        "income",
        "recurring_rules",
      ]);

      // 2. user_settings.id has no default_user default
      const settingsDefault = await db.query<{ column_default: string | null }>(
        `SELECT column_default
         FROM information_schema.columns
         WHERE table_schema = 'public'
           AND table_name = 'user_settings'
           AND column_name = 'id'`
      );
      expect(settingsDefault.rows[0]?.column_default).toBeNull();

      // Seed two users and accounts via service_role
      const userA = "11111111-1111-4111-8111-111111111111";
      const userB = "22222222-2222-4222-8222-222222222222";
      const accA = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
      const accB = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";

      await db.exec(`
        INSERT INTO auth.users (id, email) VALUES ('${userA}', 'a@example.com'), ('${userB}', 'b@example.com');
        INSERT INTO public.accounts (id, user_id, name, type, balance)
        VALUES ('${accA}', '${userA}', 'User A Bank', 'Savings Account', 10000),
               ('${accB}', '${userB}', 'User B Bank', 'Savings Account', 5000);
      `);

      // 3. RLS blocks User A from linking User B's account in recurring_rules & bank_statements
      await db.exec(`
        SET ROLE authenticated;
        SELECT set_config('request.jwt.claim.role', 'authenticated', false);
        SELECT set_config('request.jwt.claim.sub', '${userA}', false);
      `);

      await expect(
        db.exec(`
          INSERT INTO public.recurring_rules (user_id, title, amount, transaction_type, from_account_id, frequency, next_run_date)
          VALUES ('${userA}', 'Cross Tenant Rule', 100, 'expense', '${accB}', 'monthly', current_date);
        `)
      ).rejects.toThrow(/row-level security/i);

      await expect(
        db.exec(`
          INSERT INTO public.bank_statements (user_id, account_id, bank_name, file_name, file_hash, period_start, period_end, opening_balance, closing_balance)
          VALUES ('${userA}', '${accB}', 'HDFC', 'stmt.pdf', 'hash_cross_1', current_date - 30, current_date, 1000, 1200);
        `)
      ).rejects.toThrow(/row-level security/i);

      // Own account succeeds
      await expect(
        db.exec(`
          INSERT INTO public.recurring_rules (user_id, title, amount, transaction_type, from_account_id, frequency, next_run_date)
          VALUES ('${userA}', 'Own Rule', 100, 'expense', '${accA}', 'monthly', current_date);
        `)
      ).resolves.toBeDefined();

      // 4. Hardened RPC guards
      await db.exec(`RESET ROLE; SELECT set_config('request.jwt.claim.role', 'service_role', false);`);

      await expect(
        db.query(`SELECT public.fn_claim_idempotency_key('default_user', 'k1', 'op', 'fp', 60)`)
      ).rejects.toThrow(/Invalid user_id/i);

      // Excessive lease_seconds clamped to <= 3600s
      await db.query(
        `SELECT public.fn_claim_idempotency_key($1, 'k-clamped', 'op', 'fp', 999999)`,
        [userA]
      );
      const leaseRes = await db.query<{ secs: number }>(
        `SELECT EXTRACT(EPOCH FROM (locked_until - created_at))::int AS secs
         FROM public.idempotency_keys WHERE user_id = $1 AND idempotency_key = 'k-clamped'`,
        [userA]
      );
      expect(leaseRes.rows[0].secs).toBeLessThanOrEqual(3600);

      // fn_square_off_fno_position_atomic rejects invalid inputs
      await expect(
        db.query(
          `SELECT public.fn_square_off_fno_position_atomic($1::uuid, 'default_user', 100, 'SELL', 0, 0, 0, 0, 0)`,
          ["cccccccc-cccc-4ccc-8ccc-cccccccccccc"]
        )
      ).rejects.toThrow(/Invalid user_id/i);

      await expect(
        db.query(
          `SELECT public.fn_square_off_fno_position_atomic($1::uuid, $2, 0, 'SELL', 0, 0, 0, 0, 0)`,
          ["cccccccc-cccc-4ccc-8ccc-cccccccccccc", userA]
        )
      ).rejects.toThrow(/Exit price/i);

      await expect(
        db.query(
          `SELECT public.fn_square_off_fno_position_atomic($1::uuid, $2, 120, 'INVALID', 0, 0, 0, 0, 0)`,
          ["cccccccc-cccc-4ccc-8ccc-cccccccccccc", userA]
        )
      ).rejects.toThrow(/Invalid exit side/i);

      // fn_update_expense_atomic raises P0002 when missing
      let errCode = "";
      try {
        await db.query(
          `SELECT public.fn_update_expense_atomic($1::uuid, $2, 'Missing', 50, 'Food', $3::uuid, current_date)`,
          ["dddddddd-dddd-4ddd-8ddd-dddddddddddd", userA, accA]
        );
      } catch (err: unknown) {
        errCode = (err as { code?: string } | null)?.code || "";
      }
      expect(errCode).toBe("P0002");

      await db.close();
    }, 60000);
  });

  describe("5. Statement Upload Encoding & Binary Safety", () => {
    it("accepts Windows-1252 / Latin-1 and UTF-8 BOM bank CSVs while rejecting binary streams and Excel binaries", async () => {
      // Windows-1252 CSV containing 0xE9 ('é') and 0x96 ('–') with application/vnd.ms-excel MIME
      const win1252Bytes = Buffer.from(
        "Date,Narration,Debit\r\n01/04/2026,Caf\xe9 \x96 Coffee,250.00\r\n",
        "latin1"
      );
      const win1252File = new File([win1252Bytes], "hdfc_export.csv", {
        type: "application/vnd.ms-excel",
      });
      const win1252Res = await validateUploadedStatementFile(win1252File);
      expect(win1252Res.ok).toBe(true);

      // UTF-8 BOM CSV with INR symbol
      const utf8BomBytes = Buffer.concat([
        Buffer.from([0xef, 0xbb, 0xbf]),
        Buffer.from("Date,Narration,Credit\n02/04/2026,Salary ₹50000,50000.00\n", "utf8"),
      ]);
      const utf8BomRes = await validateUploadedStatementFile(
        new File([utf8BomBytes], "salary.csv", { type: "text/csv" })
      );
      expect(utf8BomRes.ok).toBe(true);

      // UTF-16 LE BOM even without null bytes must be rejected
      const utf16Res = await validateUploadedStatementFile(
        new File([new Uint8Array([0xff, 0xfe, 0x41, 0x42])], "utf16.csv", { type: "text/csv" })
      );
      expect(utf16Res.ok).toBe(false);

      // Disallowed control byte (BEL 0x07) must be rejected
      const ctrlRes = await validateUploadedStatementFile(
        new File([Buffer.from("Date,Amt\n01/04/2026,\x07100\n", "latin1")], "ctrl.csv", {
          type: "text/csv",
        })
      );
      expect(ctrlRes.ok).toBe(false);

      // High-entropy random non-ASCII binary blob without nulls must be rejected
      const binaryBlob = Buffer.from(Array.from({ length: 64 }, (_, i) => 0x80 + (i % 120)));
      const binRes = await validateUploadedStatementFile(
        new File([binaryBlob], "binary.csv", { type: "text/csv" })
      );
      expect(binRes.ok).toBe(false);

      // .xlsx / .xls containers remain blocked (no Excel parser exists in pipeline)
      const xlsxRes = await validateUploadedStatementFile(
        new File([Buffer.from("PK\x03\x04dummy")], "stmt.xlsx", {
          type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        })
      );
      expect(xlsxRes.ok).toBe(false);
    });
  });
});
