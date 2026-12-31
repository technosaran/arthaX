import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { NextRequest } from "next/server";
import http from "node:http";
import fs from "node:fs";
import path from "node:path";

describe("Security Hardening Regression Suite (2026-12)", () => {
  beforeEach(() => {
    vi.doUnmock("@/utils/auth");
    vi.doUnmock("@/utils/rateLimit");
    vi.doUnmock("@/utils/logger");
    vi.doUnmock("@/utils/supabase/admin");
    vi.doUnmock("@/utils/telegram");
    vi.doUnmock("@/lib/backend/marketValuation");
    vi.restoreAllMocks();
    vi.resetModules();
    vi.unstubAllEnvs();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    if (process.env.VERCEL_ENV === "production" || process.env.VERCEL_ENV === "preview") {
      delete (process.env as Record<string, string | undefined>).VERCEL_ENV;
    }
  });

  describe("1. MCP HTTP Server & mcpRouteAuth Hardening", () => {
    it("restricts localhost CORS in production and always emits Vary: Origin", async () => {
      const { isAllowedMcpOrigin, getCorsHeaders } = await import("@/lib/backend/mcpRouteAuth");

      expect(isAllowedMcpOrigin("http://localhost:3000")).toBe(true);
      vi.stubEnv("NODE_ENV", "production");
      vi.stubEnv("ARTHAX_ENV", "test");
      vi.stubEnv("NEXT_PUBLIC_ARTHAX_ENV", "test");
      vi.stubEnv("VERCEL_ENV", "");
      expect(isAllowedMcpOrigin("http://localhost:3000")).toBe(false);
      expect(isAllowedMcpOrigin("http://127.0.0.1:8080")).toBe(false);

      vi.stubEnv("MCP_ALLOWED_ORIGINS", "http://localhost:3000");
      expect(isAllowedMcpOrigin("http://localhost:3000")).toBe(true);

      const noOriginHeaders = getCorsHeaders();
      expect(noOriginHeaders["Access-Control-Allow-Origin"]).toBe("*");
      expect(noOriginHeaders.Vary).toBe("Origin");

      const blockedHeaders = getCorsHeaders(
        new NextRequest("https://arthax.vercel.app/api/v1/mcp", {
          headers: { origin: "https://evil.example" },
        })
      );
      expect(blockedHeaders["Access-Control-Allow-Origin"]).toBeUndefined();
      expect(blockedHeaders.Vary).toBe("Origin");
    });

    it("fails closed on ADMIN_API_KEY impersonation without allowlist, validates Host/URL, and emits Vary: Origin", async () => {
      vi.stubEnv("MCP_API_KEY", "mcp-secret-test-key");
      vi.stubEnv("ADMIN_API_KEY", "mcp-admin-test-key");
      vi.stubEnv("MCP_ADMIN_ALLOWED_USER_IDS", "");
      vi.stubEnv("NEXT_PUBLIC_SUPABASE_URL", "https://example.supabase.co");
      vi.stubEnv("SUPABASE_SERVICE_ROLE_KEY", "test-service-role-key");
      vi.stubEnv("ARTHAX_USER_ID", "11111111-1111-4111-8111-111111111111");
      vi.stubEnv("NODE_ENV", "production");
      vi.stubEnv("ARTHAX_ENV", "test");
      vi.stubEnv("NEXT_PUBLIC_ARTHAX_ENV", "test");
      vi.stubEnv("VERCEL_ENV", "");

      const { startHttpServer } = await import("@/mcp/httpServer");
      const server = startHttpServer(0);
      await new Promise<void>((resolve) => {
        if (server.listening) resolve();
        else server.once("listening", () => resolve());
      });

      try {
        const addr = server.address();
        const port = typeof addr === "object" && addr ? addr.port : 0;

        // 1. Fail-closed impersonation when MCP_ADMIN_ALLOWED_USER_IDS is empty
        const impRes = await fetch(`http://127.0.0.1:${port}/sse`, {
          headers: {
            Authorization: "Bearer mcp-admin-test-key",
            "X-User-Id": "22222222-2222-4222-8222-222222222222",
            Origin: "http://localhost:3000",
            Connection: "close",
          },
        });
        expect(impRes.status).toBe(403);
        expect(impRes.headers.get("vary")).toBe("Origin");
        expect(impRes.headers.get("access-control-allow-origin")).toBeNull();

        // 2. Invalid Host header rejected safely with 400
        const badHostStatus = await new Promise<number>((resolve, reject) => {
          const req = http.request(
            {
              hostname: "127.0.0.1",
              port,
              path: "/health",
              method: "GET",
              headers: { Host: "evil host/slash" },
            },
            (res) => {
              res.resume();
              resolve(res.statusCode || 0);
            }
          );
          req.on("error", reject);
          req.end();
        });
        expect(badHostStatus).toBe(400);

        // 3. Bracketed IPv6 Host header is permitted
        const ipv6HostStatus = await new Promise<number>((resolve, reject) => {
          const req = http.request(
            {
              hostname: "127.0.0.1",
              port,
              path: "/health",
              method: "GET",
              headers: { Host: "[::1]:3005" },
            },
            (res) => {
              res.resume();
              resolve(res.statusCode || 0);
            }
          );
          req.on("error", reject);
          req.end();
        });
        expect(ipv6HostStatus).toBe(200);

        // 4. /messages enforces the same fail-closed MCP_ADMIN_ALLOWED_USER_IDS allowlist as /sse
        const msgImpRes = await fetch(`http://127.0.0.1:${port}/messages?sessionId=nonexistent`, {
          method: "POST",
          headers: {
            Authorization: "Bearer mcp-admin-test-key",
            "X-User-Id": "22222222-2222-4222-8222-222222222222",
            "Content-Type": "application/json",
            Connection: "close",
          },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
        });
        expect(msgImpRes.status).toBe(403);
      } finally {
        server.closeAllConnections?.();
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    }, 15000);
  });

  describe("2. Email Notifications Recipient Restriction", () => {
    it("returns 403 when POST recipientEmail or PATCH emailOverride mismatches user.email", async () => {
      const userId = "11111111-1111-4111-8111-111111111111";
      vi.doMock("@/utils/auth", () => ({
        getAuthenticatedUser: vi.fn().mockResolvedValue({
          user: { id: userId, email: "owner@arthax.in" },
          userId,
          error: null,
        }),
      }));
      vi.doMock("@/utils/rateLimit", () => ({
        rateLimit: vi.fn().mockResolvedValue({ success: true, remaining: 10 }),
      }));

      const { POST, PATCH } = await import("@/app/api/v1/notifications/email/route");

      const postMismatch = await POST(
        new NextRequest("https://arthax.vercel.app/api/v1/notifications/email", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ action: "send_test", recipientEmail: "victim@external.com" }),
        })
      );
      expect(postMismatch.status).toBe(403);

      const patchMismatch = await PATCH(
        new NextRequest("https://arthax.vercel.app/api/v1/notifications/email", {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ emailOverride: "victim@external.com" }),
        })
      );
      expect(patchMismatch.status).toBe(403);
    });
  });

  describe("3. Crypto Icon Sandboxing, Path Traversal & IP Rate Limit", () => {
    it("sets sandbox CSP on SVG responses, rejects '..' in symbol, and rate-limits by x-real-ip", async () => {
      const rlMock = vi.fn().mockResolvedValue({ success: true, remaining: 119 });
      vi.doMock("@/utils/rateLimit", () => ({
        rateLimit: rlMock,
      }));
      vi.stubGlobal(
        "fetch",
        vi.fn().mockResolvedValue(new Response("Not Found", { status: 404 }))
      );

      const { GET } = await import("@/app/api/v1/crypto/icon/route");

      const traversalRes = await GET(
        new NextRequest("https://arthax.vercel.app/api/v1/crypto/icon?symbol=..%2Fbtc", {
          headers: { "x-real-ip": "198.51.100.10", "x-forwarded-for": "203.0.113.1" },
        })
      );
      expect(traversalRes.status).toBe(200);
      expect(traversalRes.headers.get("Content-Security-Policy")).toBe("default-src 'none'; sandbox");
      expect(traversalRes.headers.get("X-Content-Type-Options")).toBe("nosniff");
      expect(await traversalRes.text()).toContain("CRY");
      expect(rlMock).toHaveBeenCalledWith("crypto_icon:198.51.100.10", 120, 60);

      const dotDotRes = await GET(
        new NextRequest("https://arthax.vercel.app/api/v1/crypto/icon?symbol=BTC..ETH", {
          headers: { "x-real-ip": "198.51.100.10" },
        })
      );
      expect(await dotDotRes.text()).toContain("CRY");

      rlMock.mockResolvedValueOnce({ success: false, remaining: 0 });
      const limitedRes = await GET(
        new NextRequest("https://arthax.vercel.app/api/v1/crypto/icon?symbol=BTC", {
          headers: { "x-real-ip": "198.51.100.10" },
        })
      );
      expect(limitedRes.status).toBe(429);
    });
  });

  describe("4. Statement Upload Validation & Filename Sanitization", () => {
    it("enforces extension, MIME, magic bytes, UTF-8 CSV checks, and sanitizes filenames", async () => {
      const { sanitizeUploadFilename, validateUploadedStatementFile } = await import(
        "@/lib/backend/uploadValidation"
      );

      expect(sanitizeUploadFilename("../../dir/evil\x00name.pdf")).toBe("evilname.pdf");

      const badExt = await validateUploadedStatementFile(
        new File(["<html><script>alert(1)</script></html>"], "xss.html", { type: "text/html" })
      );
      expect(badExt.ok).toBe(false);

      const badMime = await validateUploadedStatementFile(
        new File([Buffer.from("%PDF-1.4\n")], "stmt.pdf", { type: "text/html" })
      );
      expect(badMime.ok).toBe(false);

      const fakePdf = await validateUploadedStatementFile(
        new File(["NOT_A_PDF"], "fake.pdf", { type: "application/pdf" })
      );
      expect(fakePdf.ok).toBe(false);

      const nullByteCsv = await validateUploadedStatementFile(
        new File([new Uint8Array([97, 44, 98, 0, 10])], "bad.csv", { type: "text/csv" })
      );
      expect(nullByteCsv.ok).toBe(false);

      const invalidUtf8Csv = await validateUploadedStatementFile(
        new File([new Uint8Array([0xff, 0xfe, 0x00])], "badutf8.csv", { type: "text/csv" })
      );
      expect(invalidUtf8Csv.ok).toBe(false);

      const validPdf = await validateUploadedStatementFile(
        new File([Buffer.from("%PDF-1.7\n")], "../path/stmt\x07.pdf", { type: "application/pdf" })
      );
      expect(validPdf.ok).toBe(true);
      if (validPdf.ok) {
        expect(validPdf.sanitizedFilename).toBe("stmt.pdf");
      }
    });

    it("rejects spoofed PDFs with 400 in both bank and investment upload routes", async () => {
      const userId = "11111111-1111-4111-8111-111111111111";
      vi.doMock("@/utils/auth", () => ({
        getAuthenticatedUser: vi.fn().mockResolvedValue({ user: { id: userId }, userId, error: null }),
      }));
      vi.doMock("@/utils/rateLimit", () => ({
        rateLimit: vi.fn().mockResolvedValue({ success: true, remaining: 19 }),
      }));

      const { POST: bankUpload } = await import("@/app/api/v1/statements/upload/route");
      const { POST: invUpload } = await import("@/app/api/v1/investments/statements/upload/route");

      const form1 = new FormData();
      form1.append("file", new File(["<svg onload=alert(1)>"], "evil.pdf", { type: "application/pdf" }));
      const bankRes = await bankUpload(
        new NextRequest("https://arthax.vercel.app/api/v1/statements/upload", {
          method: "POST",
          body: form1,
        })
      );
      expect(bankRes.status).toBe(400);

      const form2 = new FormData();
      form2.append("file", new File(["<svg onload=alert(1)>"], "evil.pdf", { type: "application/pdf" }));
      const invRes = await invUpload(
        new NextRequest("https://arthax.vercel.app/api/v1/investments/statements/upload", {
          method: "POST",
          body: form2,
        })
      );
      expect(invRes.status).toBe(400);
    });
  });

  describe("5. RouteHandler Content-Type, CSRF Origin & Structured Security Logging", () => {
    it("blocks text/plain with 415, blocks untrusted Origin on cookie mutations with 403, and logs 401/403/429", async () => {
      const warnSpy = vi.fn();
      const authMock = vi.fn();
      const rlMock = vi.fn().mockResolvedValue({ success: true, remaining: 59 });

      vi.doMock("@/utils/logger", () => ({
        logger: { info: vi.fn(), warn: warnSpy, error: vi.fn(), debug: vi.fn() },
      }));
      vi.doMock("@/utils/auth", () => ({
        getAuthenticatedUser: authMock,
      }));
      vi.doMock("@/utils/rateLimit", () => ({
        rateLimit: rlMock,
        checkAndSetIdempotency: vi.fn().mockResolvedValue(true),
        releaseIdempotency: vi.fn().mockResolvedValue(undefined),
      }));

      const { createApiRoute } = await import("@/lib/backend/routeHandler");
      const handler = createApiRoute({
        auth: "required",
        handler: async () => ({ ok: true }),
      });

      // 401 logs warn
      authMock.mockResolvedValueOnce({ user: null, userId: null, error: "No session" });
      const unauthRes = await handler(new NextRequest("https://arthax.vercel.app/api/v1/test", { method: "POST" }));
      expect(unauthRes.status).toBe(401);
      expect(warnSpy).toHaveBeenCalled();

      // Cookie auth + untrusted Origin -> 403
      authMock.mockResolvedValue({ user: { id: "u1" }, userId: "u1", error: null });
      const csrfRes = await handler(
        new NextRequest("https://arthax.vercel.app/api/v1/test", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Origin: "https://attacker.evil",
          },
          body: JSON.stringify({ x: 1 }),
        })
      );
      expect(csrfRes.status).toBe(403);

      // text/plain CORS CSRF -> 415
      const textPlainRes = await handler(
        new NextRequest("https://arthax.vercel.app/api/v1/test", {
          method: "POST",
          headers: {
            "Content-Type": "text/plain",
            Origin: "https://arthax.vercel.app",
          },
          body: '{"x":1}',
        })
      );
      expect(textPlainRes.status).toBe(415);

      // Trusted Origin + empty body (omitted Content-Type) -> 200
      const okRes = await handler(
        new NextRequest("https://arthax.vercel.app/api/v1/test", {
          method: "POST",
          headers: { Origin: "https://arthax.vercel.app" },
        })
      );
      expect(okRes.status).toBe(200);

      // Schema-validated JSON route must reject multipart/form-data with 415
      const { z } = await import("zod");
      const schemaHandler = createApiRoute({
        auth: "required",
        schema: z.object({ name: z.string() }),
        handler: async ({ body }) => ({ name: body.name }),
      });
      const multipartOnSchemaRes = await schemaHandler(
        new NextRequest("https://arthax.vercel.app/api/v1/test-schema", {
          method: "POST",
          headers: {
            "Content-Type": "multipart/form-data; boundary=----arthaxBoundary",
            Origin: "https://arthax.vercel.app",
          },
          body: "------arthaxBoundary--\r\n",
        })
      );
      expect(multipartOnSchemaRes.status).toBe(415);
    });
  });

  describe("6. Public Market Routes Client IP Spoofing Prevention", () => {
    it("prefers x-real-ip over x-forwarded-for across all 5 public market routes", async () => {
      const rlMock = vi.fn().mockResolvedValue({ success: true, remaining: 50 });
      vi.doMock("@/utils/rateLimit", () => ({
        rateLimit: rlMock,
      }));
      vi.doMock("@/lib/backend/marketValuation", () => ({
        fetchLiveBullionRates: vi.fn().mockResolvedValue({ rates: {}, cached: true, source: "cache" }),
        fetchBatchStockQuotes: vi.fn().mockResolvedValue({ quotes: {}, cachedCount: 0, fetchedCount: 0 }),
        getIndianMarketStatus: vi.fn().mockReturnValue({ isOpen: false }),
      }));

      const { GET: bondsGet } = await import("@/app/api/v1/bonds/directory/route");
      const { GET: bullionGet } = await import("@/app/api/v1/bullion/rates/route");
      const { GET: mfNavGet } = await import("@/app/api/v1/mutual-funds/nav/route");
      const { GET: mfSearchGet } = await import("@/app/api/v1/mutual-funds/search/route");
      const { GET: stocksGet } = await import("@/app/api/v1/stocks/quote/route");

      const headers = { "x-real-ip": "198.51.100.77", "x-forwarded-for": "1.2.3.4, 5.6.7.8" };

      await bondsGet(new NextRequest("https://arthax.vercel.app/api/v1/bonds/directory", { headers }));
      await bullionGet(new NextRequest("https://arthax.vercel.app/api/v1/bullion/rates", { headers }));
      await mfNavGet(new NextRequest("https://arthax.vercel.app/api/v1/mutual-funds/nav", { headers }));
      await mfSearchGet(new NextRequest("https://arthax.vercel.app/api/v1/mutual-funds/search", { headers }));
      await stocksGet(new NextRequest("https://arthax.vercel.app/api/v1/stocks/quote", { headers }));

      const keys = rlMock.mock.calls.map((c) => c[0]);
      expect(keys).toEqual([
        "bonds_dir:198.51.100.77",
        "bullion_rates:198.51.100.77",
        "mf_nav:198.51.100.77",
        "mf_search:198.51.100.77",
        "stocks_quote:198.51.100.77",
      ]);
    });
  });

  describe("7. Calculations Proxy Allowlist & Direct Route Zod Validation", () => {
    it("blocks internal Python routes and validates direct route payloads with Zod", async () => {
      const userId = "11111111-1111-4111-8111-111111111111";
      vi.doMock("@/utils/auth", () => ({
        getAuthenticatedUser: vi.fn().mockResolvedValue({ user: { id: userId }, userId, error: null }),
      }));
      vi.doMock("@/utils/rateLimit", () => ({
        rateLimit: vi.fn().mockResolvedValue({ success: true, remaining: 50 }),
      }));
      const fetchMock = vi.fn().mockRejectedValue(new Error("Offline"));
      vi.stubGlobal("fetch", fetchMock);

      const { GET, POST } = await import("@/app/api/v1/calculations/[...path]/route");

      const blockedPost = await POST(
        new NextRequest("https://arthax.vercel.app/api/v1/calculations/statements/parse", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ content_base64: "abc" }),
        }),
        { params: Promise.resolve({ path: ["statements", "parse"] }) }
      );
      expect(blockedPost.status).toBe(403);
      expect(fetchMock).not.toHaveBeenCalled();

      const blockedGet = await GET(
        new NextRequest("https://arthax.vercel.app/api/v1/calculations/internal/config"),
        { params: Promise.resolve({ path: ["internal", "config"] }) }
      );
      expect(blockedGet.status).toBe(403);

      // networth is POST-only and must not be permitted on GET
      const blockedNetworthGet = await GET(
        new NextRequest("https://arthax.vercel.app/api/v1/calculations/networth"),
        { params: Promise.resolve({ path: ["networth"] }) }
      );
      expect(blockedNetworthGet.status).toBe(403);

      // Non-JSON Content-Type rejected with 415
      const nonJsonPost = await POST(
        new NextRequest("https://arthax.vercel.app/api/v1/calculations/networth", {
          method: "POST",
          headers: { "Content-Type": "text/plain", Origin: "https://arthax.vercel.app" },
          body: JSON.stringify({ accounts: [] }),
        }),
        { params: Promise.resolve({ path: ["networth"] }) }
      );
      expect(nonJsonPost.status).toBe(415);

      // Cookie-authenticated POST with untrusted Origin rejected with 403
      const csrfBlockedPost = await POST(
        new NextRequest("https://arthax.vercel.app/api/v1/calculations/networth", {
          method: "POST",
          headers: { "Content-Type": "application/json", Origin: "https://attacker.evil" },
          body: JSON.stringify({ accounts: [] }),
        }),
        { params: Promise.resolve({ path: ["networth"] }) }
      );
      expect(csrfBlockedPost.status).toBe(403);

      const badDirectPayload = await POST(
        new NextRequest("https://arthax.vercel.app/api/v1/calculations/forecast/runway", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ liquid_cash: -500, unexpected: true }),
        }),
        { params: Promise.resolve({ path: ["forecast", "runway"] }) }
      );
      expect(badDirectPayload.status).toBe(422);

      fetchMock.mockResolvedValueOnce(
        new Response(
          JSON.stringify({ success: true, runway_months: 4, average_monthly_burn: 25000 }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        )
      );
      const validDirect = await POST(
        new NextRequest("https://arthax.vercel.app/api/v1/calculations/forecast/runway", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ liquid_cash: 100000, monthly_expenses: [25000] }),
        }),
        { params: Promise.resolve({ path: ["forecast", "runway"] }) }
      );
      expect(validDirect.status).toBe(200);
      expect(fetchMock).toHaveBeenCalledTimes(1);

      const offlineDirect = await POST(
        new NextRequest("https://arthax.vercel.app/api/v1/calculations/forecast/runway", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ liquid_cash: 100000, monthly_expenses: [25000] }),
        }),
        { params: Promise.resolve({ path: ["forecast", "runway"] }) }
      );
      expect(offlineDirect.status).toBe(503);
    });
  });

  describe("8. Low-Severity Hardening & Runtime Proxy Headers", () => {
    it("masks errors on VERCEL_ENV=preview and redacts *key* metadata in logger", async () => {
      vi.stubEnv("NODE_ENV", "development");
      vi.stubEnv("VERCEL_ENV", "preview");
      vi.stubEnv("ARTHAX_ENV", "staging");
      vi.stubEnv("NEXT_PUBLIC_ARTHAX_ENV", "staging");

      const { safeServerErrorMessage } = await import("@/utils/apiResponse");
      expect(safeServerErrorMessage(new Error("raw postgres detail"), "Fallback error")).toBe(
        "Fallback error"
      );

      const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
      const { logger } = await import("@/utils/logger");
      logger.warn("Auth failure", "SecurityGuard", {
        "x-api-key": "super-secret-header",
        apiKey: "another-secret",
        safeField: "visible",
      });
      const logged = warnSpy.mock.calls[0]?.[0] as string;
      expect(logged).not.toContain("super-secret-header");
      expect(logged).not.toContain("another-secret");
      expect(logged).toContain("[REDACTED]");
      expect(logged).toContain("visible");
    });

    it("rejects non-UUID jobId in automation/status and invalid body in telegram/link", async () => {
      const userId = "11111111-1111-4111-8111-111111111111";
      vi.doMock("@/utils/auth", () => ({
        getAuthenticatedUser: vi.fn().mockResolvedValue({ user: { id: userId }, userId, error: null }),
      }));
      vi.doMock("@/utils/rateLimit", () => ({
        rateLimit: vi.fn().mockResolvedValue({ success: true, remaining: 50 }),
      }));

      const { POST: statusPost } = await import("@/app/api/v1/automation/status/route");
      const badJobRes = await statusPost(
        new NextRequest("https://arthax.vercel.app/api/v1/automation/status", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ action: "dismiss_attachment", jobId: "not-a-uuid" }),
        })
      );
      expect(badJobRes.status).toBe(400);

      const { POST: linkPost } = await import("@/app/api/v1/integrations/telegram/link/route");
      const badLinkRes = await linkPost(
        new NextRequest("https://arthax.vercel.app/api/v1/integrations/telegram/link", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ action: "generate_token", extraField: "bad" }),
        })
      );
      expect(badLinkRes.status).toBe(400);
    });

    it("fails fast without service role key in non-test env and decouples crypto/logos fallbacks", async () => {
      vi.stubEnv("NODE_ENV", "production");
      vi.stubEnv("ARTHAX_ENV", "production");
      vi.stubEnv("NEXT_PUBLIC_ARTHAX_ENV", "production");
      vi.stubEnv("VERCEL_ENV", "production");
      vi.stubEnv("VITEST", "");
      vi.stubEnv("NEXT_PUBLIC_SUPABASE_URL", "https://example.supabase.co");
      vi.stubEnv("NEXT_PUBLIC_SUPABASE_ANON_KEY", "anon-key-only");
      vi.stubEnv("SUPABASE_SERVICE_ROLE_KEY", "");
      vi.stubEnv("SUPABASE_SERVICE_KEY", "");
      vi.stubEnv("SUPABASE_SECRET_KEY", "");
      vi.stubEnv("ARTHAX_USER_ID", "11111111-1111-4111-8111-111111111111");

      const { getSupabaseAdmin } = await import("@/utils/supabase/admin");
      expect(() => getSupabaseAdmin()).toThrow(/SUPABASE_SERVICE_ROLE_KEY/);

      const { getMcpConfig } = await import("@/mcp/config");
      expect(() => getMcpConfig()).toThrow(/Supabase configuration missing/);

      vi.stubEnv("NODE_ENV", "development");
      vi.stubEnv("ARTHAX_ENV", "development");
      vi.stubEnv("NEXT_PUBLIC_ARTHAX_ENV", "development");
      vi.stubEnv("VERCEL_ENV", "");
      vi.stubEnv("ENCRYPTION_MASTER_KEY", "");
      vi.stubEnv("SUPABASE_SERVICE_ROLE_KEY", "some-db-service-role-key");
      const cryptoMod = await import("@/utils/crypto");
      const enc1 = cryptoMod.encryptSensitiveData("hello", "ctx")!;
      vi.stubEnv("SUPABASE_SERVICE_ROLE_KEY", "different-db-service-role-key");
      expect(cryptoMod.decryptSensitiveData(enc1, "ctx")).toBe("hello");

      vi.stubEnv("NEXT_PUBLIC_LOGOS_DEV_API_KEY", "");
      const { getLogosDevUrl } = await import("@/utils/bankLogos");
      const { getEntityLogoDev } = await import("@/utils/entityLogos");
      expect(getLogosDevUrl("hdfcbank.com")).toBeNull();
      expect(getEntityLogoDev("swiggy.com")).toBeNull();
    });

    it("configures static asset security headers in next.config.ts, 8-char min in LoginClient, and runtime proxy() headers", async () => {
      const nextCfg = (await import("../next.config")).default;
      const headerRules = await nextCfg.headers!();
      const staticRule = headerRules.find((r) => r.source.includes("html|svg|webmanifest"));
      expect(staticRule?.headers).toContainEqual({ key: "X-Frame-Options", value: "DENY" });
      const cspHeader = staticRule?.headers.find((h) => h.key === "Content-Security-Policy");
      expect(cspHeader?.value).toContain("script-src 'self'");
      expect(cspHeader?.value).not.toMatch(/script-src[^;]*'unsafe-inline'/);

      const offlineHtml = fs.readFileSync(path.resolve(process.cwd(), "public/offline.html"), "utf8");
      expect(offlineHtml).toContain('src="/offline.js"');
      expect(offlineHtml).not.toMatch(/<script(?![^>]*\bsrc=)[^>]*>/i);
      expect(offlineHtml).not.toMatch(/\bonclick=/i);

      const cryptoIconSrc = fs.readFileSync(
        path.resolve(process.cwd(), "src/app/api/v1/crypto/icon/route.ts"),
        "utf8"
      );
      expect(cryptoIconSrc).toContain('redirect: "error"');
      expect(cryptoIconSrc).not.toContain('redirect: "follow"');

      const loginSrc = fs.readFileSync(
        path.resolve(process.cwd(), "src/app/login/LoginClient.tsx"),
        "utf8"
      );
      expect(loginSrc).toContain("password.length < 8");
      expect(loginSrc).toContain("8+ characters");

      const { proxy } = await import("@/proxy");
      const apiRes = await proxy(new NextRequest("https://arthax.vercel.app/api/v1/accounts"));
      expect(apiRes.headers.get("X-Frame-Options")).toBe("DENY");
      expect(apiRes.headers.get("X-Content-Type-Options")).toBe("nosniff");
      expect(apiRes.headers.get("Cross-Origin-Opener-Policy")).toBe("same-origin");
      expect(apiRes.headers.get("Cross-Origin-Resource-Policy")).toBe("same-origin");
      expect(apiRes.headers.get("Cache-Control")).toContain("no-store");
      expect(apiRes.headers.get("Content-Security-Policy")).toContain("frame-ancestors 'none'");

      const ogRes = await proxy(new NextRequest("https://arthax.vercel.app/opengraph-image"));
      expect(ogRes.headers.get("Cross-Origin-Resource-Policy")).toBe("cross-origin");
    });

    it("logs Telegram webhook secret rejections with logger.warn and masks RPC errors", async () => {
      vi.stubEnv("TELEGRAM_WEBHOOK_SECRET", "expected-tg-secret");
      const warnSpy = vi.fn();
      const errorSpy = vi.fn();
      const sendMsgSpy = vi.fn().mockResolvedValue(true);

      vi.doMock("@/utils/logger", () => ({
        logger: { info: vi.fn(), warn: warnSpy, error: errorSpy, debug: vi.fn() },
      }));
      vi.doMock("@/utils/rateLimit", () => ({
        rateLimit: vi.fn().mockResolvedValue({ success: true, remaining: 50 }),
        checkAndSetIdempotency: vi.fn().mockResolvedValue(true),
        releaseIdempotency: vi.fn().mockResolvedValue(undefined),
      }));
      vi.doMock("@/utils/telegram", async (importOriginal) => {
        const orig = await importOriginal<typeof import("@/utils/telegram")>();
        return {
          ...orig,
          sendTelegramMessage: sendMsgSpy,
        };
      });
      vi.doMock("@/utils/supabase/admin", () => ({
        supabaseAdmin: {
          from: vi.fn((table: string) => {
            if (table === "user_settings") {
              return {
                select: vi.fn().mockReturnThis(),
                eq: vi.fn().mockReturnThis(),
                limit: vi.fn().mockReturnThis(),
                maybeSingle: vi.fn().mockResolvedValue({
                  data: { id: "11111111-1111-4111-8111-111111111111", name: "Test" },
                  error: null,
                }),
              };
            }
            if (table === "accounts") {
              return {
                select: vi.fn().mockReturnThis(),
                eq: vi.fn().mockResolvedValue({
                  data: [{ id: "acc-1", name: "HDFC", balance: 10000, type: "Savings Account" }],
                  error: null,
                }),
              };
            }
            return {
              select: vi.fn().mockReturnThis(),
              eq: vi.fn().mockReturnThis(),
              limit: vi.fn().mockReturnThis(),
              order: vi.fn().mockResolvedValue({ data: [], error: null }),
              maybeSingle: vi.fn().mockResolvedValue({ data: null, error: null }),
            };
          }),
          rpc: vi.fn().mockResolvedValue({
            data: null,
            error: { message: "duplicate key value violates unique constraint idx_internal_secret_pg" },
          }),
        },
      }));

      const { POST } = await import("@/app/api/webhooks/telegram/route");

      const badSecretRes = await POST(
        new NextRequest("https://arthax.vercel.app/api/webhooks/telegram", {
          method: "POST",
          headers: { "x-telegram-bot-api-secret-token": "wrong-secret" },
          body: JSON.stringify({}),
        })
      );
      expect(badSecretRes.status).toBe(401);
      expect(warnSpy).toHaveBeenCalled();

      const rpcFailRes = await POST(
        new NextRequest("https://arthax.vercel.app/api/webhooks/telegram", {
          method: "POST",
          headers: { "x-telegram-bot-api-secret-token": "expected-tg-secret" },
          body: JSON.stringify({
            update_id: 9991,
            message: {
              message_id: 12,
              chat: { id: 123456 },
              from: { first_name: "Test" },
              text: "Coffee 150",
            },
          }),
        })
      );
      expect(rpcFailRes.status).toBe(500);
      const rpcJson = await rpcFailRes.json();
      expect(JSON.stringify(rpcJson)).not.toContain("idx_internal_secret_pg");
      const sentTexts = sendMsgSpy.mock.calls.map((c) => JSON.stringify(c)).join("\n");
      expect(sentTexts).not.toContain("idx_internal_secret_pg");
    });
  });

  describe("9. Manual Mutation Routes CSRF Origin & Content-Type Enforcement", () => {
    it("blocks cross-origin cookie mutations (403) and text/plain bodies (415) on manual Binance, Zerodha, Telegram, Bond, and Bullion routes", async () => {
      const userId = "11111111-1111-4111-8111-111111111111";
      vi.doMock("@/utils/auth", () => ({
        getAuthenticatedUser: vi.fn().mockResolvedValue({ user: { id: userId }, userId, error: null }),
      }));
      vi.doMock("@/utils/rateLimit", () => ({
        rateLimit: vi.fn().mockResolvedValue({ success: true, remaining: 50 }),
      }));

      const [
        binanceConnect,
        binanceDisconnect,
        binanceSync,
        zerodhaRoute,
        zerodhaAutoLogin,
        zerodhaSync,
        telegramLink,
        bondsTx,
        bullionTx,
      ] = await Promise.all([
        import("@/app/api/v1/crypto/binance/connect/route"),
        import("@/app/api/v1/crypto/binance/disconnect/route"),
        import("@/app/api/v1/crypto/binance/sync/route"),
        import("@/app/api/v1/integrations/zerodha/route"),
        import("@/app/api/v1/integrations/zerodha/auto-login/route"),
        import("@/app/api/v1/integrations/zerodha/sync/route"),
        import("@/app/api/v1/integrations/telegram/link/route"),
        import("@/app/api/v1/bonds/transactions/route"),
        import("@/app/api/v1/bullion/transactions/route"),
      ]);

      const csrfChecks: Array<{
        name: string;
        fn: (req: NextRequest) => Promise<Response>;
        url: string;
        method: string;
        hasJsonBody?: boolean;
      }> = [
        { name: "binance/connect POST", fn: binanceConnect.POST, url: "https://arthax.vercel.app/api/v1/crypto/binance/connect", method: "POST", hasJsonBody: true },
        { name: "binance/disconnect POST", fn: binanceDisconnect.POST, url: "https://arthax.vercel.app/api/v1/crypto/binance/disconnect", method: "POST" },
        { name: "binance/disconnect DELETE", fn: binanceDisconnect.DELETE, url: "https://arthax.vercel.app/api/v1/crypto/binance/disconnect", method: "DELETE" },
        { name: "binance/sync POST", fn: binanceSync.POST, url: "https://arthax.vercel.app/api/v1/crypto/binance/sync", method: "POST" },
        { name: "zerodha POST", fn: zerodhaRoute.POST, url: "https://arthax.vercel.app/api/v1/integrations/zerodha", method: "POST", hasJsonBody: true },
        { name: "zerodha DELETE", fn: zerodhaRoute.DELETE, url: "https://arthax.vercel.app/api/v1/integrations/zerodha", method: "DELETE" },
        { name: "zerodha/auto-login POST", fn: zerodhaAutoLogin.POST, url: "https://arthax.vercel.app/api/v1/integrations/zerodha/auto-login", method: "POST", hasJsonBody: true },
        { name: "zerodha/sync POST", fn: zerodhaSync.POST, url: "https://arthax.vercel.app/api/v1/integrations/zerodha/sync", method: "POST" },
        { name: "telegram/link POST", fn: telegramLink.POST, url: "https://arthax.vercel.app/api/v1/integrations/telegram/link", method: "POST", hasJsonBody: true },
        { name: "bonds/transactions POST", fn: bondsTx.POST, url: "https://arthax.vercel.app/api/v1/bonds/transactions", method: "POST", hasJsonBody: true },
        { name: "bullion/transactions POST", fn: bullionTx.POST, url: "https://arthax.vercel.app/api/v1/bullion/transactions", method: "POST", hasJsonBody: true },
      ];

      for (const check of csrfChecks) {
        const res = await check.fn(
          new NextRequest(check.url, {
            method: check.method,
            headers: {
              Origin: "https://attacker.evil",
              ...(check.hasJsonBody ? { "Content-Type": "application/json" } : {}),
            },
            ...(check.hasJsonBody ? { body: JSON.stringify({}) } : {}),
          })
        );
        expect(res.status, `${check.name} should reject cross-origin cookie request with 403`).toBe(403);

        if (check.hasJsonBody) {
          const mediaRes = await check.fn(
            new NextRequest(check.url, {
              method: check.method,
              headers: {
                Origin: "https://arthax.vercel.app",
                "Content-Type": "text/plain",
              },
              body: "{}",
            })
          );
          expect(mediaRes.status, `${check.name} should reject text/plain body with 415`).toBe(415);
        }
      }
    });

    it("enforces read-only GET behavior, foreign cache key 403 rejection, Content-Type with Content-Length, and technosaran MCP origin", async () => {
      const { isAllowedMcpOrigin } = await import("@/lib/backend/mcpRouteAuth");
      expect(isAllowedMcpOrigin("https://arthax.technosaran.me")).toBe(true);
      expect(isAllowedMcpOrigin("https://evil.example.com")).toBe(false);

      const { validateMutationContentType } = await import("@/lib/backend/requestSecurity");
      const missingCtWithBody = new NextRequest("https://arthax.vercel.app/api/v1/transfers", {
        method: "POST",
        headers: { "Content-Length": "42" },
      });
      expect(validateMutationContentType(missingCtWithBody).errorResponse?.status).toBe(415);

      const emptyPost = new NextRequest("https://arthax.vercel.app/api/v1/integrations/zerodha/sync", {
        method: "POST",
      });
      expect(validateMutationContentType(emptyPost).errorResponse).toBeNull();

      vi.resetModules();
      const userId = "11111111-1111-4111-8111-111111111111";
      vi.doMock("@/utils/auth", () => ({
        getAuthenticatedUser: vi.fn().mockResolvedValue({ user: { id: userId }, userId, error: null }),
      }));
      vi.doMock("@/utils/rateLimit", () => ({
        rateLimit: vi.fn().mockResolvedValue({ success: true, remaining: 50 }),
        checkAndSetIdempotency: vi.fn().mockResolvedValue(true),
        releaseIdempotency: vi.fn().mockResolvedValue(undefined),
      }));

      const { DELETE: deleteCache } = await import("@/app/api/cache/route");
      const foreignDelRes = await deleteCache(
        new NextRequest(
          `https://arthax.vercel.app/api/cache?keys=${encodeURIComponent(`arthax:cache:${userId}:ok,arthax:cache:other-user:secret`)}`,
          { method: "DELETE" }
        )
      );
      expect(foreignDelRes.status).toBe(403);

      // Verify GET /api/v1/integrations/telegram/link does not write when token absent
      const upsertSpy = vi.fn();
      vi.doMock("@/utils/supabase/admin", () => ({
        supabaseAdmin: {
          from: vi.fn().mockReturnValue({
            select: vi.fn().mockReturnThis(),
            eq: vi.fn().mockReturnThis(),
            order: vi.fn().mockReturnThis(),
            limit: vi.fn().mockReturnThis(),
            maybeSingle: vi.fn().mockResolvedValue({ data: null, error: null }),
            upsert: upsertSpy,
          }),
        },
      }));
      const { GET: getTgLink } = await import("@/app/api/v1/integrations/telegram/link/route");
      const tgGetRes = await getTgLink(new NextRequest("https://arthax.vercel.app/api/v1/integrations/telegram/link"));
      expect(tgGetRes.status).toBe(200);
      expect(upsertSpy).not.toHaveBeenCalled();
    });
  });
});
