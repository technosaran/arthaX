import { describe, it, expect, vi, beforeEach } from "vitest";
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { NextRequest } from "next/server";
import { PGlite } from "@electric-sql/pglite";
import type { User } from "@supabase/supabase-js";
import {
  STEP_UP_COOKIE_NAME,
  issueStepUpCookieValue,
  verifyStepUpCookie,
} from "@/lib/backend/stepUpAuth";
import { verifyMutationCsrfOrigin } from "@/lib/backend/requestSecurity";
import { getClientIp } from "@/lib/backend/requestIp";

function buildZipBuffer(entries: Array<{ name: string; content: Buffer; declaredUncompressedSize?: number }>): Buffer {
  const localParts: Buffer[] = [];
  const cdParts: Buffer[] = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, "utf8");
    const compressed = zlib.deflateRawSync(entry.content);
    const uncompSize = entry.declaredUncompressedSize ?? entry.content.length;

    const local = Buffer.alloc(30 + nameBuf.length);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0, 6);
    local.writeUInt16LE(8, 8); // deflate
    local.writeUInt16LE(0, 10);
    local.writeUInt16LE(0, 12);
    local.writeUInt32LE(0, 14);
    local.writeUInt32LE(compressed.length, 18);
    local.writeUInt32LE(uncompSize, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);
    nameBuf.copy(local, 30);

    const cd = Buffer.alloc(46 + nameBuf.length);
    cd.writeUInt32LE(0x02014b50, 0);
    cd.writeUInt16LE(20, 4);
    cd.writeUInt16LE(20, 6);
    cd.writeUInt16LE(0, 8);
    cd.writeUInt16LE(8, 10);
    cd.writeUInt16LE(0, 12);
    cd.writeUInt16LE(0, 14);
    cd.writeUInt32LE(0, 16);
    cd.writeUInt32LE(compressed.length, 20);
    cd.writeUInt32LE(uncompSize, 24);
    cd.writeUInt16LE(nameBuf.length, 28);
    cd.writeUInt16LE(0, 30);
    cd.writeUInt16LE(0, 32);
    cd.writeUInt16LE(0, 34);
    cd.writeUInt16LE(0, 36);
    cd.writeUInt32LE(0, 38);
    cd.writeUInt32LE(offset, 42);
    nameBuf.copy(cd, 46);

    localParts.push(local, compressed);
    cdParts.push(cd);
    offset += local.length + compressed.length;
  }

  const cdBuf = Buffer.concat(cdParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cdBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, cdBuf, eocd]);
}

function makeChainBuilder(result: { data?: unknown; error?: unknown; count?: number | null }) {
  const resolved = {
    data: result.data ?? null,
    error: result.error ?? null,
    count: result.count ?? null,
  };
  const builder: Record<string, unknown> = {};
  const chainFn = () => builder;
  for (const m of [
    "select",
    "insert",
    "update",
    "delete",
    "upsert",
    "eq",
    "neq",
    "gt",
    "lt",
    "in",
    "order",
    "limit",
    "range",
  ]) {
    builder[m] = vi.fn(chainFn);
  }
  builder.maybeSingle = vi.fn().mockResolvedValue(resolved);
  builder.single = vi.fn().mockResolvedValue(resolved);
  builder.then = (resolve: (v: unknown) => void) => Promise.resolve(resolved).then(resolve);
  return builder;
}

describe("Phase 2-3 Database, Auth & Security Remediation", () => {
  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
    process.env.NEXT_PUBLIC_SUPABASE_URL = "https://mock.supabase.co";
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = "mock-anon-key-placeholder-for-tests";
    process.env.SUPABASE_SERVICE_ROLE_KEY = "mock-service-role-key-for-tests-only-1234";
    process.env.STEP_UP_TOKEN_SECRET = "test-step-up-signing-secret-at-least-32-chars!!";
  });

  it("1. blocks claims.iat fallback for step-up authTime and binds step-up cookies to user + session", async () => {
    const nowSec = Math.floor(Date.now() / 1000);
    const getClaimsMock = vi.fn().mockResolvedValue({
      data: {
        claims: {
          sub: "11111111-1111-4111-8111-111111111111",
          role: "authenticated",
          aud: "authenticated",
          email: "owner@arthax.test",
          iat: nowSec, // Refreshed JWT iat must NOT count as auth_time
          session_id: "sess_abc_123",
          aal: "aal1",
        },
      },
      error: null,
    });

    vi.doMock("@/utils/supabase/admin", () => ({
      supabaseAdmin: {
        auth: {
          getClaims: getClaimsMock,
          admin: {},
        },
      },
    }));
    vi.doMock("@/utils/supabase/jwksCache", () => ({
      getCachedSupabaseJwks: vi.fn().mockResolvedValue(null),
    }));
    vi.doMock("@/utils/envIsolation", () => ({
      validateEnvironmentIsolation: vi.fn(),
    }));

    const { getAuthenticatedUser } = await import("@/utils/auth");
    const req = new NextRequest("https://arthax.vercel.app/api/v1/security/status", {
      headers: { authorization: "Bearer fake-jwt-token" },
    });
    const authRes = await getAuthenticatedUser(req);
    expect(authRes.userId).toBe("11111111-1111-4111-8111-111111111111");
    expect(authRes.authTime).toBeUndefined();
    expect(authRes.sessionId).toBe("sess_abc_123");
    expect(authRes.aal).toBe("aal1");

    // Step-up cookie binding checks
    const issued = issueStepUpCookieValue({
      userId: "11111111-1111-4111-8111-111111111111",
      sessionId: "sess_abc_123",
      method: "password",
      nowSeconds: nowSec,
    });

    const validReq = new NextRequest("https://arthax.vercel.app/api/v1/user/account", {
      headers: { cookie: `${STEP_UP_COOKIE_NAME}=${issued.value}` },
    });
    expect(verifyStepUpCookie(validReq, "11111111-1111-4111-8111-111111111111", "sess_abc_123").valid).toBe(true);
    expect(verifyStepUpCookie(validReq, "22222222-2222-4222-8222-222222222222", "sess_abc_123").valid).toBe(false);
    expect(verifyStepUpCookie(validReq, "11111111-1111-4111-8111-111111111111", "sess_different").valid).toBe(false);

    const expiredIssued = issueStepUpCookieValue({
      userId: "11111111-1111-4111-8111-111111111111",
      sessionId: "sess_abc_123",
      method: "password",
      nowSeconds: nowSec - 3600,
    });
    const expiredReq = new NextRequest("https://arthax.vercel.app/api/v1/user/account", {
      headers: { cookie: `${STEP_UP_COOKIE_NAME}=${expiredIssued.value}` },
    });
    expect(verifyStepUpCookie(expiredReq, "11111111-1111-4111-8111-111111111111", "sess_abc_123").valid).toBe(false);
  });

  it("2. serves GET /api/v1/security/status, POST /security/reauth cookie flow, and POST /security/sessions/revoke", async () => {
    const userId = "11111111-1111-4111-8111-111111111111";
    const recentIso = new Date().toISOString();
    const signOutMock = vi.fn().mockResolvedValue({ error: null });
    const revokeMcpMock = vi.fn().mockResolvedValue(undefined);
    const rpcMock = vi.fn().mockResolvedValue({ data: "evt-1", error: null });

    vi.doMock("@/utils/auth", () => ({
      getAuthenticatedUser: vi.fn().mockResolvedValue({
        user: { id: userId, email: "owner@arthax.test", last_sign_in_at: recentIso } as User,
        userId,
        error: null,
        authTime: Math.floor(Date.now() / 1000),
        sessionId: "sess_1",
        aal: "aal1",
      }),
    }));
    vi.doMock("@/utils/rateLimit", () => ({
      rateLimit: vi.fn().mockResolvedValue({ success: true, backend: "memory" }),
    }));
    vi.doMock("@/utils/mcpAuth", () => ({
      revokeUserMcpTokens: revokeMcpMock,
    }));
    vi.doMock("@/utils/supabase/admin", () => ({
      supabaseAdmin: {
        auth: {
          admin: {
            signOut: signOutMock,
            mfa: {
              listFactors: vi.fn().mockResolvedValue({
                data: { factors: [{ id: "f1", factor_type: "totp", friendly_name: "Auth", status: "verified" }] },
              }),
            },
          },
        },
        rpc: rpcMock,
        from: vi.fn((table: string) => {
          if (table === "gmail_integrations") return makeChainBuilder({ count: 1 });
          if (table === "zerodha_integrations") return makeChainBuilder({ count: 0 });
          if (table === "user_settings") return makeChainBuilder({ data: { telegram_chat_id: "999", telegram_username: "owner", telegram_linked_at: recentIso } });
          if (table === "security_events") return makeChainBuilder({ data: [{ id: "ev1", event_type: "STEP_UP_VERIFIED", severity: "INFO", ip_address: "1.2.3.4", metadata: {}, created_at: recentIso }] });
          return makeChainBuilder({ data: [] });
        }),
      },
    }));

    const { POST: reauthPost } = await import("@/app/api/v1/security/reauth/route");
    const { GET: statusGet } = await import("@/app/api/v1/security/status/route");
    const { POST: revokePost } = await import("@/app/api/v1/security/sessions/revoke/route");

    const reauthRes = await reauthPost(
      new NextRequest("https://arthax.vercel.app/api/v1/security/reauth", {
        method: "POST",
        headers: { origin: "https://arthax.vercel.app", "content-type": "application/json" },
        body: JSON.stringify({ method: "recent_session" }),
      })
    );
    expect(reauthRes.status).toBe(200);
    const setCookieHeader = reauthRes.headers.get("set-cookie") || "";
    expect(setCookieHeader).toContain(`${STEP_UP_COOKIE_NAME}=`);
    expect(setCookieHeader.toLowerCase()).toContain("httponly");

    const cookieMatch = setCookieHeader.match(new RegExp(`${STEP_UP_COOKIE_NAME}=([^;]+)`));
    const statusRes = await statusGet(
      new NextRequest("https://arthax.vercel.app/api/v1/security/status", {
        headers: cookieMatch ? { cookie: `${STEP_UP_COOKIE_NAME}=${cookieMatch[1]}` } : {},
      })
    );
    expect(statusRes.status).toBe(200);
    const statusBody = await statusRes.json();
    expect(statusBody.data.stepUp.verified).toBe(true);
    expect(statusBody.data.stepUp.via).toBe("cookie");
    expect(statusBody.data.mfa.enrolled).toBe(true);
    expect(statusBody.data.integrations.gmailConnected).toBe(true);
    expect(statusBody.data.integrations.telegramLinked).toBe(true);

    const revokeRes = await revokePost(
      new NextRequest("https://arthax.vercel.app/api/v1/security/sessions/revoke", {
        method: "POST",
        headers: {
          origin: "https://arthax.vercel.app",
          authorization: "Bearer user-jwt-123",
          "content-type": "application/json",
        },
        body: JSON.stringify({ scope: "global", revokeMcpTokens: true }),
      })
    );
    expect(revokeRes.status).toBe(200);
    expect(signOutMock).toHaveBeenCalledWith("user-jwt-123", "global");
    expect(revokeMcpMock).toHaveBeenCalledWith(userId, expect.any(Object));
    expect(revokeRes.headers.get("set-cookie") || "").toContain("Max-Age=0");
  });

  it("3. accepts signed step-up cookie on DELETE /user/account and fails closed on non-missing revision RPC errors", async () => {
    const userId = "11111111-1111-4111-8111-111111111111";
    const issued = issueStepUpCookieValue({ userId, sessionId: "sess_1", method: "password" });

    vi.doMock("@/utils/auth", () => ({
      getAuthenticatedUser: vi.fn().mockResolvedValue({
        user: { id: userId, email: "owner@arthax.test" } as User,
        userId,
        error: null,
        authTime: undefined, // Stale/missing authTime
      }),
    }));
    vi.doMock("@/utils/rateLimit", () => ({
      rateLimit: vi.fn().mockResolvedValue({ success: true, backend: "memory" }),
    }));
    vi.doMock("@/lib/backend/storageCleanup", () => ({
      VAULT_BUCKET: "financial-vault",
      bestEffortRevokeExternalIntegrations: vi.fn().mockResolvedValue(undefined),
      removeAllUserStorageObjects: vi.fn().mockResolvedValue({ status: "completed" }),
    }));
    vi.doMock("@/lib/backend/redisStrictBridge", () => ({
      getSafeRedisStrictBridge: vi.fn().mockReturnValue({ configured: false, redisClient: null }),
    }));
    vi.doMock("@/utils/supabase/admin", () => ({
      supabaseAdmin: {
        auth: { admin: { getUserById: vi.fn().mockResolvedValue({ data: { user: null } }) } },
        rpc: vi.fn((fn: string) => {
          if (fn === "fn_wipe_user_data") return Promise.resolve({ data: { success: true }, error: null });
          if (fn === "fn_purge_user_revisions_for_account_deletion") {
            return Promise.resolve({ data: null, error: { code: "42501", message: "permission denied" } });
          }
          return Promise.resolve({ data: null, error: null });
        }),
        from: vi.fn(() => makeChainBuilder({ data: null, error: null })),
      },
    }));

    const { DELETE: deleteAccount } = await import("@/app/api/v1/user/account/route");
    const res = await deleteAccount(
      new NextRequest("https://arthax.vercel.app/api/v1/user/account", {
        method: "DELETE",
        headers: {
          origin: "https://arthax.vercel.app",
          "content-type": "application/json",
          cookie: `${STEP_UP_COOKIE_NAME}=${issued.value}`,
        },
        body: JSON.stringify({ confirmation: "DELETE MY ACCOUNT" }),
      })
    );
    // Passes step-up via cookie (not 403), then fails closed on 42501 DB error (500, not silently swallowed)
    expect(res.status).toBe(500);
    const body = await res.json();
    expect(body.error?.code).toBe("DATABASE_ERROR");
  });

  it("4. supports user GET/POST retry on /api/v1/jobs/outbox while enforcing ownership and status guards", async () => {
    const userId = "11111111-1111-4111-8111-111111111111";
    const otherJobId = "22222222-2222-4222-8222-222222222222";
    const ownedFailedJobId = "33333333-3333-4333-8333-333333333333";

    vi.doMock("@/utils/auth", () => ({
      getAuthenticatedUser: vi.fn().mockResolvedValue({
        user: { id: userId } as User,
        userId,
        error: null,
      }),
    }));
    vi.doMock("@/utils/rateLimit", () => ({
      rateLimit: vi.fn().mockResolvedValue({ success: true, backend: "memory" }),
    }));
    vi.doMock("@/utils/supabase/admin", () => ({
      supabaseAdmin: {
        from: vi.fn((table: string) => {
          if (table === "job_outbox") {
            return {
              select: vi.fn(() => ({
                eq: vi.fn((col: string, val: string) => {
                  if (col === "id") {
                    return {
                      maybeSingle: vi.fn().mockResolvedValue({
                        data:
                          val === otherJobId
                            ? { id: otherJobId, user_id: "99999999-9999-4999-8999-999999999999", status: "FAILED", job_type: "RECONCILIATION" }
                            : { id: ownedFailedJobId, user_id: userId, status: "FAILED", job_type: "RECONCILIATION" },
                        error: null,
                      }),
                    };
                  }
                  return {
                    order: vi.fn(() => ({
                      limit: vi.fn().mockResolvedValue({
                        data: [{ id: ownedFailedJobId, job_type: "RECONCILIATION", status: "FAILED", attempts: 3, max_attempts: 5 }],
                        error: null,
                      }),
                    })),
                  };
                }),
              })),
              update: vi.fn(() => ({
                eq: vi.fn(() => ({
                  eq: vi.fn(() => ({
                    select: vi.fn(() => ({
                      single: vi.fn().mockResolvedValue({
                        data: { id: ownedFailedJobId, job_type: "RECONCILIATION", status: "QUEUED", attempts: 0 },
                        error: null,
                      }),
                    })),
                  })),
                })),
              })),
            };
          }
          return makeChainBuilder({ data: [] });
        }),
      },
    }));

    const { GET: outboxGet, POST: outboxPost } = await import("@/app/api/v1/jobs/outbox/route");
    const getRes = await outboxGet(new NextRequest("https://arthax.vercel.app/api/v1/jobs/outbox?scope=user"));
    expect(getRes.status).toBe(200);
    const getJson = await getRes.json();
    expect(getJson.data.summary.failed).toBe(1);

    const crossUserRetry = await outboxPost(
      new NextRequest("https://arthax.vercel.app/api/v1/jobs/outbox", {
        method: "POST",
        headers: { origin: "https://arthax.vercel.app", "content-type": "application/json" },
        body: JSON.stringify({ jobId: otherJobId }),
      })
    );
    expect(crossUserRetry.status).toBe(403);

    const badUuidRetry = await outboxPost(
      new NextRequest("https://arthax.vercel.app/api/v1/jobs/outbox", {
        method: "POST",
        headers: { origin: "https://arthax.vercel.app", "content-type": "application/json" },
        body: JSON.stringify({ jobId: "not-a-uuid" }),
      })
    );
    expect(badUuidRetry.status).toBe(400);

    const okRetry = await outboxPost(
      new NextRequest("https://arthax.vercel.app/api/v1/jobs/outbox", {
        method: "POST",
        headers: { origin: "https://arthax.vercel.app", "content-type": "application/json" },
        body: JSON.stringify({ jobId: ownedFailedJobId }),
      })
    );
    expect(okRetry.status).toBe(200);
    const okJson = await okRetry.json();
    expect(okJson.data.retried).toBe(true);
    expect(okJson.data.job.status).toBe("QUEUED");
  });

  it("5. blocks family-member Telegram chats from /unlink, /balance, /portfolio, /stocks, /mf, /bullion, /ai, owner income & owner bank expenses", async () => {
    process.env.TELEGRAM_WEBHOOK_SECRET = "test-tg-webhook-secret-32chars-minimum!";
    const sendTelegramMock = vi.fn().mockResolvedValue(true);

    vi.doMock("@/utils/telegram", async () => {
      const actual = await vi.importActual<typeof import("@/utils/telegram")>("@/utils/telegram");
      return {
        ...actual,
        verifyTelegramSecret: vi.fn().mockReturnValue(true),
        sendTelegramMessage: sendTelegramMock,
        sendTelegramChatAction: vi.fn().mockResolvedValue(true),
      };
    });
    vi.doMock("@/utils/rateLimit", () => ({
      rateLimit: vi.fn().mockResolvedValue({ success: true, backend: "memory" }),
      checkAndSetIdempotencyStrict: vi.fn().mockResolvedValue({ acquired: true, backend: "memory" }),
    }));
    vi.doMock("@/utils/supabase/admin", () => ({
      supabaseAdmin: {
        from: vi.fn((table: string) => {
          if (table === "user_settings") return makeChainBuilder({ data: null });
          if (table === "family_members") return makeChainBuilder({ data: { user_id: "owner-1", name: "Spouse" } });
          if (table === "accounts") {
            return makeChainBuilder({
              data: [{ id: "acc-hdfc", name: "HDFC Savings", balance: 150000, type: "Bank", classification: "asset", is_active: true }],
            });
          }
          return makeChainBuilder({ data: [] });
        }),
        rpc: vi.fn(),
      },
    }));

    const { POST: telegramPost } = await import("@/app/api/webhooks/telegram/route");

    const blockedMessages = [
      "/unlink",
      "/balance",
      "/portfolio",
      "/stocks",
      "/mf",
      "/bullion",
      "/status",
      "/ai How much money do I have?",
      "/income Salary 50000 HDFC",
      "500",
      "/expense Coffee 200 HDFC",
    ];

    for (let idx = 0; idx < blockedMessages.length; idx += 1) {
      const res = await telegramPost(
        new NextRequest("https://arthax.vercel.app/api/webhooks/telegram", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-telegram-bot-api-secret-token": process.env.TELEGRAM_WEBHOOK_SECRET!,
          },
          body: JSON.stringify({
            update_id: 9000 + idx,
            message: {
              message_id: 500 + idx,
              chat: { id: 777888, type: "private" },
              from: { id: 777888, first_name: "Spouse" },
              text: blockedMessages[idx],
            },
          }),
        })
      );
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.status, `Command "${blockedMessages[idx]}" must be forbidden for family chat`).toBe("forbidden_family_scope");
    }
  });

  it("6. tightens CSRF fail-closed for cookie requests, enforces MCP cookie CSRF + Content-Type, and picks rightmost public IP", async () => {
    const cookieNoOriginReq = new NextRequest("https://arthax.vercel.app/api/v1/accounts", {
      method: "POST",
      headers: { cookie: "sb-access-token=mock-cookie" },
    });
    expect(verifyMutationCsrfOrigin(cookieNoOriginReq, "user-1")?.status).toBe(403);

    const bearerNoOriginReq = new NextRequest("https://arthax.vercel.app/api/v1/accounts", {
      method: "POST",
      headers: { authorization: "Bearer token-123" },
    });
    expect(verifyMutationCsrfOrigin(bearerNoOriginReq, "user-1")).toBeNull();

    const ipReq = new NextRequest("https://arthax.vercel.app/api/v1/accounts", {
      headers: { "x-forwarded-for": "1.2.3.4, 198.51.100.77, 10.0.0.1" },
    });
    expect(getClientIp(ipReq)).toBe("198.51.100.77");

    // MCP missing Content-Type + cookie CSRF block
    vi.doMock("@/utils/rateLimit", () => ({
      rateLimit: vi.fn().mockResolvedValue({ success: true, backend: "memory" }),
    }));
    vi.doMock("@/utils/auth", () => ({
      getAuthenticatedUser: vi.fn().mockResolvedValue({ user: { id: "user-1" } as User, userId: "user-1", error: null }),
    }));
    const { POST: mcpPost } = await import("@/app/api/v1/mcp/route");
    const noCtRes = await mcpPost(
      new NextRequest("https://arthax.vercel.app/api/v1/mcp", {
        method: "POST",
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize" }),
      })
    );
    expect(noCtRes.status).toBe(415);

    const cookieCsrfMcpRes = await mcpPost(
      new NextRequest("https://arthax.vercel.app/api/v1/mcp", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          cookie: "sb-access-token=mock",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize" }),
      })
    );
    expect(cookieCsrfMcpRes.status).toBe(403);
  });

  it("7. validates XLSX OOXML/zip-bomb/XXE + linked_entity_id IDOR, revisions UUID, and Zerodha Base32 secret", async () => {
    const userId = "11111111-1111-4111-8111-111111111111";
    const missingAccountId = "44444444-4444-4444-8444-444444444444";

    vi.doMock("@/utils/auth", () => ({
      getAuthenticatedUser: vi.fn().mockResolvedValue({ user: { id: userId } as User, userId, error: null }),
    }));
    vi.doMock("@/utils/rateLimit", () => ({
      rateLimit: vi.fn().mockResolvedValue({ success: true, backend: "memory" }),
    }));
    vi.doMock("@/utils/zerodha", () => ({
      getZerodhaIntegration: vi.fn().mockResolvedValue({ integration: null }),
      syncAllZerodhaSections: vi.fn(),
    }));
    vi.doMock("@/utils/supabase/admin", () => ({
      supabaseAdmin: {
        from: vi.fn(() => makeChainBuilder({ data: null, error: null })),
      },
    }));

    const { POST: docsPost } = await import("@/app/api/v1/wealth/documents/route");
    const { GET: revisionsGet } = await import("@/app/api/v1/transactions/revisions/route");
    const { POST: autoLoginPost } = await import("@/app/api/v1/integrations/zerodha/auto-login/route");

    // Non-OOXML zip disguised as .xlsx
    const fakeXlsx = buildZipBuffer([{ name: "evil.txt", content: Buffer.from("not-ooxml") }]);
    const fdFake = new FormData();
    fdFake.set("title", "Fake Sheet");
    fdFake.set("document_type", "TAX_DOCUMENT");
    fdFake.set(
      "file",
      new File([new Uint8Array(fakeXlsx)], "fake.xlsx", {
        type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      })
    );
    const fakeRes = await docsPost(
      new NextRequest("https://arthax.vercel.app/api/v1/wealth/documents", {
        method: "POST",
        headers: { origin: "https://arthax.vercel.app" },
        body: fdFake,
      })
    );
    expect(fakeRes.status).toBe(400);

    // Zip bomb (excessive compression ratio)
    const zipBomb = buildZipBuffer([
      { name: "[Content_Types].xml", content: Buffer.from("<Types/>"), declaredUncompressedSize: 20 * 1024 * 1024 },
      { name: "xl/workbook.xml", content: Buffer.from("<workbook/>") },
    ]);
    const fdBomb = new FormData();
    fdBomb.set("title", "Bomb Sheet");
    fdBomb.set("document_type", "TAX_DOCUMENT");
    fdBomb.set(
      "file",
      new File([new Uint8Array(zipBomb)], "bomb.xlsx", {
        type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      })
    );
    const bombRes = await docsPost(
      new NextRequest("https://arthax.vercel.app/api/v1/wealth/documents", {
        method: "POST",
        headers: { origin: "https://arthax.vercel.app" },
        body: fdBomb,
      })
    );
    expect(bombRes.status).toBe(400);

    // Valid OOXML XLSX + unowned linked_entity_id -> fails 404 ownership check (proving XLSX passed & IDOR blocked)
    const validXlsx = buildZipBuffer([
      { name: "[Content_Types].xml", content: Buffer.from("<Types/>") },
      { name: "xl/workbook.xml", content: Buffer.from("<workbook/>") },
    ]);
    const fdValid = new FormData();
    fdValid.set("title", "Valid Sheet");
    fdValid.set("document_type", "TAX_DOCUMENT");
    fdValid.set("linked_entity_type", "ACCOUNT");
    fdValid.set("linked_entity_id", missingAccountId);
    fdValid.set(
      "file",
      new File([new Uint8Array(validXlsx)], "valid.xlsx", {
        type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      })
    );
    const idorRes = await docsPost(
      new NextRequest("https://arthax.vercel.app/api/v1/wealth/documents", {
        method: "POST",
        headers: { origin: "https://arthax.vercel.app" },
        body: fdValid,
      })
    );
    expect(idorRes.status).toBe(404);

    // Invalid UUID on revisions endpoint
    const revRes = await revisionsGet(
      new NextRequest("https://arthax.vercel.app/api/v1/transactions/revisions?record_id=not-a-uuid")
    );
    expect(revRes.status).toBe(400);

    // Invalid Base32 TOTP secret on Zerodha auto-login
    const totpRes = await autoLoginPost(
      new NextRequest("https://arthax.vercel.app/api/v1/integrations/zerodha/auto-login", {
        method: "POST",
        headers: { origin: "https://arthax.vercel.app", "content-type": "application/json" },
        body: JSON.stringify({
          userId: "AB1234",
          password: "secret-password",
          totpSecret: "INVALID-NOT-BASE32-0189!",
          apiKey: "kite-key",
          apiSecret: "kite-secret",
        }),
      })
    );
    expect(totpRes.status).toBe(400);
  });

  it("8. verifies 20261229000002 double-entry ledger, deferred balance constraint, transfer/investment triggers, and GDPR erasure in PGlite", async () => {
    const db = new PGlite();
    await db.exec(`
      DO $$ BEGIN
        IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN CREATE ROLE anon; END IF;
        IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN CREATE ROLE authenticated; END IF;
        IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN CREATE ROLE service_role; END IF;
      END $$;
      DO $$ BEGIN
        IF NOT EXISTS (SELECT 1 FROM pg_publication WHERE pubname = 'supabase_realtime') THEN CREATE PUBLICATION supabase_realtime; END IF;
      END $$;
      CREATE SCHEMA IF NOT EXISTS auth;
      CREATE TABLE IF NOT EXISTS auth.users (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), email text, raw_user_meta_data jsonb DEFAULT '{}'::jsonb, email_confirmed_at timestamptz, created_at timestamptz DEFAULT now(), updated_at timestamptz DEFAULT now());
      CREATE OR REPLACE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS $$ SELECT nullif(current_setting('request.jwt.claim.sub', true), '')::uuid; $$;
      CREATE OR REPLACE FUNCTION auth.role() RETURNS text LANGUAGE sql STABLE AS $$ SELECT coalesce(nullif(current_setting('request.jwt.claim.role', true), ''), ''); $$;
      CREATE OR REPLACE FUNCTION auth.jwt() RETURNS jsonb LANGUAGE sql STABLE AS $$ SELECT coalesce(nullif(current_setting('request.jwt.claims', true), '')::jsonb, '{}'::jsonb); $$;
    `);

    const migrationsDir = path.join(process.cwd(), "supabase/migrations");
    const files = fs.readdirSync(migrationsDir).filter((f) => f.endsWith(".sql")).sort();
    for (const file of files) {
      await db.exec(fs.readFileSync(path.join(migrationsDir, file), "utf8"));
    }

    const uid = "11111111-1111-4111-8111-111111111111";
    await db.query(`SELECT set_config('request.jwt.claim.role', 'service_role', false)`);
    await db.query(`SELECT set_config('request.jwt.claim.sub', $1, false)`, [uid]);

    const accRes = await db.query<{ id: string }>(
      `INSERT INTO public.ledger_accounts (user_id, account_code, name, account_type, normal_balance)
       VALUES ($1, '1000_CASH', 'Cash', 'ASSET', 'DEBIT'),
              ($1, '5000_EXP', 'Expenses', 'EXPENSE', 'DEBIT')
       RETURNING id`,
      [uid]
    );
    const cashId = accRes.rows[0].id;
    const expId = accRes.rows[1].id;

    // 1. Atomic balanced posting + idempotency
    const j1 = await db.query<{ id: string }>(
      `SELECT public.fn_post_ledger_journal(
        $1, current_date, 'Coffee', 'ORIGINAL', 'expenses', NULL, NULL, 'idem-1', 'INR', '{}'::jsonb,
        jsonb_build_array(
          jsonb_build_object('ledger_account_id', $2::text, 'direction', 'DEBIT', 'amount_paise', 25000),
          jsonb_build_object('ledger_account_id', $3::text, 'direction', 'CREDIT', 'amount_paise', 25000)
        )
      ) AS id`,
      [uid, expId, cashId]
    );
    const j1Dup = await db.query<{ id: string }>(
      `SELECT public.fn_post_ledger_journal(
        $1, current_date, 'Coffee', 'ORIGINAL', 'expenses', NULL, NULL, 'idem-1', 'INR', '{}'::jsonb,
        jsonb_build_array(
          jsonb_build_object('ledger_account_id', $2::text, 'direction', 'DEBIT', 'amount_paise', 25000),
          jsonb_build_object('ledger_account_id', $3::text, 'direction', 'CREDIT', 'amount_paise', 25000)
        )
      ) AS id`,
      [uid, expId, cashId]
    );
    expect(j1Dup.rows[0].id).toBe(j1.rows[0].id);

    // 2. Append-only immutability on ledger_journals & security_events
    await expect(db.query(`DELETE FROM public.ledger_journals WHERE id = $1`, [j1.rows[0].id])).rejects.toThrow(/append-only/i);
    await db.query(`SELECT public.fn_record_security_event($1, 'LOGIN_SUCCESS', 'INFO', '1.2.3.4', 'vitest', '{}'::jsonb)`, [uid]);
    await expect(db.query(`DELETE FROM public.security_events WHERE user_id = $1`, [uid])).rejects.toThrow(/append-only/i);

    // 3. DEFERRED balance constraint rejects unbalanced direct insert at COMMIT
    await db.exec("BEGIN");
    const rawJ = await db.query<{ id: string }>(
      `INSERT INTO public.ledger_journals (user_id, description) VALUES ($1, 'Unbalanced') RETURNING id`,
      [uid]
    );
    await db.query(
      `INSERT INTO public.ledger_postings (journal_id, ledger_account_id, user_id, direction, amount_paise)
       VALUES ($1, $2, $3, 'DEBIT', 1000)`,
      [rawJ.rows[0].id, expId, uid]
    );
    await expect(db.exec("COMMIT")).rejects.toThrow(/unbalanced/i);
    await db.exec("ROLLBACK");

    // 4. Transfer & stock_transactions trigger immutable transaction_revisions
    const bankRes = await db.query<{ id: string }>(
      `INSERT INTO public.accounts (user_id, name, type, balance) VALUES ($1, 'HDFC', 'Bank', 50000), ($1, 'ICICI', 'Bank', 10000) RETURNING id`,
      [uid]
    );
    const tRes = await db.query<{ id: string }>(
      `INSERT INTO public.transfers (user_id, from_account_id, to_account_id, amount) VALUES ($1, $2, $3, 5000) RETURNING id`,
      [uid, bankRes.rows[0].id, bankRes.rows[1].id]
    );
    const sRes = await db.query<{ id: string }>(
      `INSERT INTO public.stock_transactions (user_id, symbol, exchange, type, quantity, price) VALUES ($1, 'TCS', 'NSE', 'BUY', 2, 4000) RETURNING id`,
      [uid]
    );
    const revRows = await db.query<{ entity_type: string; entity_id: string }>(
      `SELECT entity_type, entity_id FROM public.transaction_revisions WHERE user_id = $1 ORDER BY created_at`,
      [uid]
    );
    expect(revRows.rows.some((r) => r.entity_type === "transfer" && r.entity_id === tRes.rows[0].id)).toBe(true);
    expect(revRows.rows.some((r) => r.entity_type === "stock_transaction" && r.entity_id === sRes.rows[0].id)).toBe(true);

    // 5. GDPR erasure removes all immutable security, ledger, recon, and revision records for user
    await db.query(`SELECT public.fn_purge_user_revisions_for_account_deletion($1)`, [uid]);
    const leftJournals = await db.query<{ cnt: string }>(`SELECT count(*)::text AS cnt FROM public.ledger_journals WHERE user_id = $1`, [uid]);
    const leftEvents = await db.query<{ cnt: string }>(`SELECT count(*)::text AS cnt FROM public.security_events WHERE user_id = $1`, [uid]);
    const leftRevs = await db.query<{ cnt: string }>(`SELECT count(*)::text AS cnt FROM public.transaction_revisions WHERE user_id = $1`, [uid]);
    expect(leftJournals.rows[0].cnt).toBe("0");
    expect(leftEvents.rows[0].cnt).toBe("0");
    expect(leftRevs.rows[0].cnt).toBe("0");
  }, 30_000);
});
