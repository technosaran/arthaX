import { type NextRequest } from "next/server";
import { updateSession } from "@/utils/supabase/middleware";

function generateCspNonce(): string {
  return Buffer.from(crypto.randomUUID()).toString("base64");
}

function forwardNonceRequestHeaders(
  response: Response,
  originalRequestHeaders: Headers,
  nonce: string,
  cspValue: string
): void {
  if (response.headers.get("x-middleware-next") !== "1") {
    return;
  }

  const existingOverride = response.headers.get("x-middleware-override-headers");
  if (existingOverride) {
    const keys = new Set(
      existingOverride
        .split(",")
        .map((k) => k.trim().toLowerCase())
        .filter(Boolean)
    );
    keys.add("x-nonce");
    keys.add("content-security-policy");
    response.headers.set("x-middleware-override-headers", Array.from(keys).join(","));
  } else {
    const keys: string[] = [];
    for (const [key, value] of originalRequestHeaders.entries()) {
      const lower = key.toLowerCase();
      response.headers.set(`x-middleware-request-${lower}`, value);
      keys.push(lower);
    }
    if (!keys.includes("x-nonce")) keys.push("x-nonce");
    if (!keys.includes("content-security-policy")) keys.push("content-security-policy");
    response.headers.set("x-middleware-override-headers", keys.join(","));
  }

  response.headers.set("x-middleware-request-x-nonce", nonce);
  response.headers.set("x-middleware-request-content-security-policy", cspValue);
}

export async function proxy(request: NextRequest) {
  const nonce = generateCspNonce();
  const isDev = process.env.NODE_ENV === "development";
  const allowLocalConnect = isDev || process.env.E2E_TEST_MODE === "1";

  // Content Security Policy (CSP): per-request cryptographic nonce for scripts, never unsafe-eval in production
  const cspDirectives = [
    "default-src 'self'",
    `script-src 'self' 'nonce-${nonce}' 'strict-dynamic'${isDev ? " 'unsafe-eval'" : ""}`,
    "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
    "font-src 'self' https://fonts.gstatic.com data:",
    "img-src 'self' data: blob: https://*.supabase.co https://*.githubusercontent.com https://raw.githubusercontent.com https://*.googleusercontent.com https://lh3.googleusercontent.com https://*.google.com https://img.logo.dev https://unavatar.io https://t3.gstatic.com https://*.gravatar.com https://secure.gravatar.com https://cdn.jsdelivr.net https://assets.coincap.io",
    `connect-src 'self' https://*.supabase.co wss://*.supabase.co https://*.upstash.io https://api.kite.trade https://*.googleapis.com https://accounts.google.com https://*.ingest.sentry.io https://*.ingest.us.sentry.io https://vitals.vercel-insights.com${allowLocalConnect ? " http://127.0.0.1:* http://localhost:*" : ""}`,
    "worker-src 'self' blob:",
    "object-src 'none'",
    "frame-src 'none'",
    "frame-ancestors 'none'",
    "base-uri 'self'",
    "form-action 'self'",
    ...(!isDev ? ["upgrade-insecure-requests"] : []),
  ];
  const cspHeaderValue = cspDirectives.join("; ");

  // 1. Process Supabase Edge session validation and redirection
  const response = await updateSession(request);

  // Propagate x-nonce & CSP onto upstream Server Component request headers
  forwardNonceRequestHeaders(response, request.headers, nonce, cspHeaderValue);

  // 2. Apply Enterprise-Grade Security Headers (OWASP Top 10 & FinTech Compliance)
  const headers = response.headers;

  // Anti-Clickjacking: Disallow framing entirely
  headers.set("X-Frame-Options", "DENY");

  // MIME type sniffing prevention
  headers.set("X-Content-Type-Options", "nosniff");

  // XSS Protection for legacy browsers
  headers.set("X-XSS-Protection", "1; mode=block");

  // Cross-Origin Isolation (allow public OG/Twitter preview & icon assets to be fetched by link-preview crawlers)
  const pathname = request.nextUrl.pathname;
  const isPublicMetadataAsset =
    pathname.startsWith("/opengraph-image") ||
    pathname.startsWith("/twitter-image") ||
    pathname.startsWith("/apple-icon") ||
    pathname.startsWith("/icon") ||
    pathname === "/manifest.webmanifest";
  headers.set("Cross-Origin-Opener-Policy", "same-origin");
  headers.set("Cross-Origin-Resource-Policy", isPublicMetadataAsset ? "cross-origin" : "same-origin");

  // Referrer leakage prevention
  headers.set("Referrer-Policy", "strict-origin-when-cross-origin");

  // Restrict sensitive browser APIs
  headers.set(
    "Permissions-Policy",
    "camera=(), microphone=(), geolocation=(), payment=(), usb=(), screen-wake-lock=()"
  );

  // Strict Transport Security (HSTS) with 2-year duration and preload (production HTTPS only)
  if (!isDev) {
    headers.set(
      "Strict-Transport-Security",
      "max-age=63072000; includeSubDomains; preload"
    );
  }

  headers.set(
    "Content-Security-Policy",
    pathname.startsWith("/api/")
      ? "default-src 'none'; frame-ancestors 'none'; base-uri 'none'"
      : cspHeaderValue
  );

  // 3. Cache Restrictions for Sensitive Financial API Responses
  const isPublicMarketDataApi =
    pathname === "/api/v1/stocks/quote" ||
    pathname === "/api/v1/mutual-funds/nav" ||
    pathname === "/api/v1/bullion/rates" ||
    pathname === "/api/v1/bonds/directory" ||
    pathname === "/api/v1/crypto/icon";
  if (pathname.startsWith("/api/") && !isPublicMarketDataApi) {
    headers.set("Cache-Control", "no-store, no-cache, must-revalidate, proxy-revalidate");
    headers.set("Pragma", "no-cache");
    headers.set("Expires", "0");
  }

  return response;
}

export const config = {
  matcher: [
    /*
     * Match all request paths except for:
     * - _next/static (static files)
     * - _next/image (image optimization files)
     * - favicon.ico (favicon file)
     * - static image file extensions
     */
    "/((?!_next/static|_next/image|favicon.ico|.*\\.(?:svg|png|jpg|jpeg|gif|webp|txt|html)$).*)",
  ],
};
