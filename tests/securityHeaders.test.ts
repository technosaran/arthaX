import { afterEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

describe("Security Headers Configuration & Proxy Enforcement", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.resetModules();
  });

  it("configures baseline and route-specific security headers in next.config.ts for pages, APIs, and static assets", async () => {
    vi.stubEnv("NODE_ENV", "production");
    vi.resetModules();

    const nextConfig = (await import("../next.config")).default;
    const rules = await nextConfig.headers!();

    const globalRule = rules.find((r) => r.source === "/(.*)");
    expect(globalRule).toBeDefined();
    expect(globalRule?.headers).toContainEqual({ key: "X-Frame-Options", value: "DENY" });
    expect(globalRule?.headers).toContainEqual({ key: "X-Content-Type-Options", value: "nosniff" });
    expect(globalRule?.headers).toContainEqual({
      key: "Referrer-Policy",
      value: "strict-origin-when-cross-origin",
    });
    const permPolicy = globalRule?.headers.find((h) => h.key === "Permissions-Policy");
    expect(permPolicy?.value).toContain("camera=()");
    expect(permPolicy?.value).toContain("microphone=()");
    expect(permPolicy?.value).toContain("geolocation=()");
    expect(globalRule?.headers).toContainEqual({
      key: "Strict-Transport-Security",
      value: "max-age=63072000; includeSubDomains; preload",
    });

    const apiRule = rules.find((r) => r.source === "/api/:path*");
    expect(apiRule).toBeDefined();
    expect(apiRule?.headers).toContainEqual({ key: "X-Frame-Options", value: "DENY" });
    expect(apiRule?.headers).toContainEqual({ key: "X-Content-Type-Options", value: "nosniff" });
    const apiCsp = apiRule?.headers.find((h) => h.key === "Content-Security-Policy");
    expect(apiCsp?.value).toContain("default-src 'none'");
    expect(apiCsp?.value).toContain("frame-ancestors 'none'");

    const staticAssetRule = rules.find((r) => r.source.includes("txt|png|jpg|jpeg|gif|webp|ico"));
    expect(staticAssetRule).toBeDefined();
    expect(staticAssetRule?.headers).toContainEqual({
      key: "Cross-Origin-Resource-Policy",
      value: "cross-origin",
    });

    const swRule = rules.find((r) => r.source === "/sw.js");
    expect(swRule).toBeDefined();
    expect(swRule?.headers).toContainEqual({
      key: "Cache-Control",
      value: "no-cache, no-store, must-revalidate",
    });
  });

  it("emits compatible CSP, OAuth/Supabase/font/image directives, and security headers across routes in proxy()", async () => {
    vi.stubEnv("NODE_ENV", "production");
    vi.resetModules();
    const { proxy } = await import("@/proxy");

    const pageRes = await proxy(new NextRequest("https://arthax.vercel.app/login"));
    expect(pageRes.status).toBe(200);
    expect(pageRes.headers.get("X-Frame-Options")).toBe("DENY");
    expect(pageRes.headers.get("X-Content-Type-Options")).toBe("nosniff");
    expect(pageRes.headers.get("Referrer-Policy")).toBe("strict-origin-when-cross-origin");
    expect(pageRes.headers.get("Permissions-Policy")).toContain("camera=()");
    expect(pageRes.headers.get("Strict-Transport-Security")).toBe(
      "max-age=63072000; includeSubDomains; preload"
    );

    const csp = pageRes.headers.get("Content-Security-Policy") || "";
    const nonce = pageRes.headers.get("x-middleware-request-x-nonce") || "";
    expect(nonce.length).toBeGreaterThanOrEqual(16);
    expect(csp).toContain(`'nonce-${nonce}'`);
    expect(csp).toContain("'strict-dynamic'");
    expect(csp).toContain("style-src 'self' 'unsafe-inline' https://fonts.googleapis.com");
    expect(csp).toContain("font-src 'self' https://fonts.gstatic.com data:");
    expect(csp).toContain("https://*.googleusercontent.com");
    expect(csp).toContain("https://img.logo.dev");
    expect(csp).toContain("https://unavatar.io");
    expect(csp).toContain("https://*.gravatar.com");
    expect(csp).toContain("https://*.supabase.co");
    expect(csp).toContain("wss://*.supabase.co");
    expect(csp).toContain("https://accounts.google.com");
    expect(csp).toContain("https://api.kite.trade");
    expect(csp).toContain("https://vitals.vercel-insights.com");
    expect(csp).toContain("frame-src 'none'");
    expect(csp).toContain("frame-ancestors 'none'");
    expect(csp).toContain("object-src 'none'");
    expect(csp).toContain("base-uri 'self'");
    expect(csp).toContain("form-action 'self'");

    // OAuth code redirect retains security headers and redirects to /auth/callback
    const oauthCodeRes = await proxy(
      new NextRequest("https://arthax.vercel.app/?code=oauth-auth-code-123")
    );
    expect(oauthCodeRes.status).toBe(307);
    expect(oauthCodeRes.headers.get("location")).toContain("/auth/callback?code=oauth-auth-code-123");
    expect(oauthCodeRes.headers.get("X-Frame-Options")).toBe("DENY");
    expect(oauthCodeRes.headers.get("X-Content-Type-Options")).toBe("nosniff");
    expect(oauthCodeRes.headers.get("Content-Security-Policy")).toContain("frame-ancestors 'none'");

    // Private API route enforces no-store cache headers + strict API CSP + frame/MIME protection
    const privateApiRes = await proxy(
      new NextRequest("https://arthax.vercel.app/api/v1/transactions")
    );
    expect(privateApiRes.headers.get("Cache-Control")).toContain("no-store");
    expect(privateApiRes.headers.get("Content-Security-Policy")).toBe(
      "default-src 'none'; frame-ancestors 'none'; base-uri 'none'"
    );
    expect(privateApiRes.headers.get("X-Frame-Options")).toBe("DENY");
    expect(privateApiRes.headers.get("X-Content-Type-Options")).toBe("nosniff");

    // Public market data API omits private no-store override while keeping API security headers
    const publicApiRes = await proxy(
      new NextRequest("https://arthax.vercel.app/api/v1/stocks/quote?symbol=INFY")
    );
    expect(publicApiRes.headers.get("Cache-Control")).toBeNull();
    expect(publicApiRes.headers.get("Content-Security-Policy")).toBe(
      "default-src 'none'; frame-ancestors 'none'; base-uri 'none'"
    );
    expect(publicApiRes.headers.get("X-Frame-Options")).toBe("DENY");
    expect(publicApiRes.headers.get("X-Content-Type-Options")).toBe("nosniff");
  });
});
