import { describe, it, expect, vi, beforeEach } from "vitest";
import fs from "fs";
import path from "path";
import { NextRequest } from "next/server";

const rootDir = path.resolve(__dirname, "..");

function readRel(relPath: string): string {
  return fs.readFileSync(path.join(rootDir, relPath), "utf8");
}

describe("Auth, Public Pages, Accessibility & Health Audit Fixes (2026-12-15)", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it("C4: LoginClient uses minimal OAuth scopes (email profile openid) without gmail.readonly/offline/consent", () => {
    const loginClient = readRel("src/app/login/LoginClient.tsx");
    expect(loginClient).toContain('scopes: "email profile openid"');
    expect(loginClient).not.toContain("gmail.readonly");
    expect(loginClient).not.toContain("access_type");
    expect(loginClient).not.toContain('prompt: "consent"');

    // Gmail scope stays strictly in the Settings connect OAuth route
    const gmailOauth = readRel("src/app/api/v1/integrations/gmail/oauth/route.ts");
    expect(gmailOauth).toContain("https://www.googleapis.com/auth/gmail.readonly");
  });

  it("C4: /auth/callback does not mark gmail_integrations ACTIVE on Google login", () => {
    const authCallback = readRel("src/app/auth/callback/route.ts");
    expect(authCallback).not.toContain("gmail_integrations");
    expect(authCallback).not.toContain("provider_token");
  });

  it("C5: HomePage serves PublicLandingView directly when signed out, and LoginClient has no authLoading/toast gate", () => {
    const homePage = readRel("src/app/page.tsx");
    expect(homePage).toContain("if (!hasAuthCookie)");
    expect(homePage).toContain("return <PublicLandingView />");

    const loginClient = readRel("src/app/login/LoginClient.tsx");
    expect(loginClient).not.toContain("if (authLoading)");
    expect(loginClient).not.toContain("Signing you in...");
    expect(loginClient).not.toContain("useToast");
    expect(loginClient).not.toContain("showToast");
  });

  it("H8: public pages and auth/settings copy omit overbroad 100%/zero/completely/Free forever claims", () => {
    const files = [
      "src/components/PublicLandingView.tsx",
      "src/app/privacy/page.tsx",
      "src/app/terms/page.tsx",
      "src/app/login/LoginClient.tsx",
    ];
    for (const rel of files) {
      const src = readRel(rel);
      expect(src, `${rel} should not claim 100%`).not.toContain("100%");
      expect(src, `${rel} should not claim Free forever`).not.toMatch(/free forever/i);
      expect(src, `${rel} should not claim completely`).not.toMatch(/\bcompletely\b/i);
      expect(src, `${rel} should not use overbroad zero claims`).not.toMatch(/\bzero\b/i);
    }

    const landing = readRel("src/components/PublicLandingView.tsx");
    expect(landing).toContain("Free for Personal Use");
    expect(landing).toContain("AES-256-GCM");

    const privacy = readRel("src/app/privacy/page.tsx");
    expect(privacy).toContain("Vercel Python");
    expect(privacy).toContain("Sentry");
    expect(privacy).toContain("Supabase");
    expect(privacy).toContain("Vercel");
  });

  it("H11 & M10: enforces >=4.5:1 subtle tokens, semantic light status overrides, 40px toast dismiss, password placeholder, and error focus move", () => {
    const css = readRel("src/app/globals.css");
    expect(css).toContain("--app-fg-subtle: #8091a8");
    expect(css).toContain("--app-fg-subtle: #55657a");
    expect(css).toContain(".text-amber-200");

    const toast = readRel("src/context/ToastContext.tsx");
    expect(toast).toContain("w-10 h-10");
    expect(toast).not.toContain("w-6 h-6");

    const loginClient = readRel("src/app/login/LoginClient.tsx");
    expect(loginClient).toContain('placeholder="Enter your password"');
    expect(loginClient).toContain('placeholder="Re-enter your password"');
    expect(loginClient).not.toContain("••••••••");
    expect(loginClient).toContain("errorBannerRef");
    expect(loginClient).toContain("errorBannerRef.current.focus()");
    expect(loginClient).toContain("fieldErrors");
  });

  it("M12: /api/health returns minimal fast ok without hitting external services for public callers", async () => {
    const fetchSpy = vi.fn();
    global.fetch = fetchSpy;
    const { GET } = await import("@/app/api/health/route");

    const res = await GET(new NextRequest("https://arthax.vercel.app/api/health"));
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toMatchObject({
      success: true,
      status: "ok",
      version: "2.0.0",
    });
    expect(body.services).toBeUndefined();
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("Launch Readiness: LoginClient surfaces email confirmation guidance and Settings/Zerodha UI omits .env.local instructions", () => {
    const loginClient = readRel("src/app/login/LoginClient.tsx");
    expect(loginClient).toContain("verification link sent to your inbox");
    expect(loginClient).toContain("check your email inbox and click the verification link");

    const settings = readRel("src/components/SettingsSection.tsx");
    expect(settings).not.toContain(".env.local");
    expect(settings).not.toContain("ZERODHA_TOTP_SECRET=");

    const autoLoginRoute = readRel("src/app/api/v1/integrations/zerodha/auto-login/route.ts");
    expect(autoLoginRoute).not.toContain(".env.local");

    const authContext = readRel("src/context/AuthContext.tsx");
    expect(authContext).toContain("Sentry.setUser(currentUser ? { id: currentUser.id } : null)");
  });
});
