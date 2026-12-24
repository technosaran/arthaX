import { test, expect } from "@playwright/test";

test.describe("HTTP Response Security Headers E2E Verification", () => {
  test("serves security headers on pages, APIs, and static assets without CSP violations", async ({
    page,
    request,
  }) => {
    const cspViolations: string[] = [];
    const pageErrors: string[] = [];
    page.on("pageerror", (err) => pageErrors.push(err.message));
    page.on("console", (msg) => {
      if (msg.type() === "error" && /content security policy|csp|refused to/i.test(msg.text())) {
        cspViolations.push(msg.text());
      }
    });

    // 1. Dynamic App Router pages (proxy + next.config.ts)
    for (const routePath of ["/", "/login", "/privacy"]) {
      const res = await page.goto(routePath, { waitUntil: "networkidle" });
      expect(res, `Expected response for ${routePath}`).not.toBeNull();
      expect(res!.status()).toBe(200);

      const headers = res!.headers();
      expect(headers["x-frame-options"]).toBe("DENY");
      expect(headers["x-content-type-options"]).toBe("nosniff");
      expect(headers["referrer-policy"]).toBe("strict-origin-when-cross-origin");
      expect(headers["permissions-policy"]).toContain("camera=()");
      expect(headers["cross-origin-opener-policy"]).toBe("same-origin");

      const csp = headers["content-security-policy"] || "";
      expect(csp).toContain("default-src 'self'");
      expect(csp).toContain("script-src 'self' 'nonce-");
      expect(csp).toContain("'strict-dynamic'");
      expect(csp).toContain("frame-ancestors 'none'");
      expect(csp).toContain("object-src 'none'");
    }

    // 2. API endpoints
    const healthRes = await request.get("/api/health");
    expect(healthRes.status()).toBe(200);
    expect(healthRes.headers()["x-frame-options"]).toBe("DENY");
    expect(healthRes.headers()["x-content-type-options"]).toBe("nosniff");
    expect(healthRes.headers()["referrer-policy"]).toBe("strict-origin-when-cross-origin");
    expect(healthRes.headers()["cache-control"]).toContain("no-store");
    expect(healthRes.headers()["content-security-policy"]).toContain("default-src 'none'");
    expect(healthRes.headers()["content-security-policy"]).toContain("frame-ancestors 'none'");

    // 3. Static HTML / manifest / image / service worker routes (next.config.ts)
    const offlineRes = await request.get("/offline.html");
    expect(offlineRes.status()).toBe(200);
    expect(offlineRes.headers()["x-frame-options"]).toBe("DENY");
    expect(offlineRes.headers()["x-content-type-options"]).toBe("nosniff");
    expect(offlineRes.headers()["content-security-policy"]).toContain("script-src 'self'");

    const manifestRes = await request.get("/manifest.webmanifest");
    expect(manifestRes.status()).toBe(200);
    expect(manifestRes.headers()["x-content-type-options"]).toBe("nosniff");
    expect(manifestRes.headers()["cross-origin-resource-policy"]).toBe("cross-origin");

    const iconRes = await request.get("/icon-192x192.png");
    expect(iconRes.status()).toBe(200);
    expect(iconRes.headers()["x-content-type-options"]).toBe("nosniff");
    expect(iconRes.headers()["cross-origin-resource-policy"]).toBe("cross-origin");

    const swRes = await request.get("/sw.js");
    expect(swRes.status()).toBe(200);
    expect(swRes.headers()["x-content-type-options"]).toBe("nosniff");
    expect(swRes.headers()["cache-control"]).toContain("no-store");

    expect(cspViolations).toEqual([]);
    expect(pageErrors).toEqual([]);
  });
});
