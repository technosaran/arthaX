import { createServerClient } from "@supabase/ssr";
import { type NextRequest, NextResponse } from "next/server";
import { getCachedSupabaseJwks } from "@/utils/supabase/jwksCache";
import { validateEnvironmentIsolation } from "@/utils/envIsolation";

export const updateSession = async (request: NextRequest) => {
  const url = request.nextUrl.clone();
  const pathname = url.pathname;

  // Fast bypass for API routes, auth callbacks, metadata/OG images, legal pages, and static files
  if (
    pathname.startsWith("/api") ||
    pathname.startsWith("/auth/callback") ||
    pathname.startsWith("/privacy") ||
    pathname.startsWith("/terms") ||
    pathname.startsWith("/opengraph-image") ||
    pathname.startsWith("/twitter-image") ||
    pathname.startsWith("/apple-icon") ||
    pathname.startsWith("/icon") ||
    pathname === "/manifest.webmanifest" ||
    pathname === "/robots.txt" ||
    pathname === "/sitemap.xml" ||
    pathname.startsWith("/_next") ||
    /\.(?:png|jpg|jpeg|gif|webp|svg|ico|woff|woff2|ttf|css|js|map|json|txt|xml|webmanifest|html)$/i.test(pathname)
  ) {
    return NextResponse.next();
  }

  // Handle OAuth code landing on any route (e.g. root /?code=...)
  if (url.searchParams.has("code")) {
    const code = url.searchParams.get("code")!;
    const callbackUrl = new URL("/auth/callback", request.url);
    callbackUrl.searchParams.set("code", code);
    callbackUrl.searchParams.set("next", pathname === "/login" ? "/" : pathname);
    return NextResponse.redirect(callbackUrl);
  }

  // Forward OAuth errors landing on / to /login so the error message is surfaced clearly
  if (pathname === "/" && (url.searchParams.has("error") || url.searchParams.has("error_description"))) {
    const loginErrUrl = new URL("/login", request.url);
    const errMsg = url.searchParams.get("error_description") || url.searchParams.get("error")!;
    loginErrUrl.searchParams.set("error", errMsg);
    return NextResponse.redirect(loginErrUrl);
  }

  let supabaseResponse = NextResponse.next({
    request: {
      headers: request.headers,
    },
  });

  validateEnvironmentIsolation({ context: "middleware" });

  const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const supabaseKey =
    process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY ||
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;

  if (!supabaseUrl || !supabaseKey) {
    return supabaseResponse;
  }

  const allCookies = request.cookies.getAll();
  const hasAuthCookie = allCookies.some(
    (cookie) => cookie.name.startsWith("sb-") && cookie.name.includes("-auth-token")
  );

  const isAuthRoute = pathname.startsWith("/login") || pathname.startsWith("/auth");
  const isProtectedAppRoute = pathname === "/settings" || pathname.startsWith("/settings/");
  const isPublicRoute =
    pathname === "/" ||
    pathname.startsWith("/privacy") ||
    pathname.startsWith("/terms");

  // Fast-path 1: Unauthenticated request to private app routes (e.g. /settings) without any auth cookies.
  // Unknown routes fall through to Next.js App Router so not-found.tsx renders HTTP 404 properly.
  if (!hasAuthCookie && isProtectedAppRoute) {
    const loginUrl = new URL("/login", request.url);
    loginUrl.searchParams.set("next", "/?tab=settings");
    return NextResponse.redirect(loginUrl);
  }

  // Fast-path 2: Unauthenticated request without any auth cookies proceeds immediately without Supabase round-trip
  if (!hasAuthCookie && (isAuthRoute || isPublicRoute || !isProtectedAppRoute)) {
    return supabaseResponse;
  }

  const supabase = createServerClient(supabaseUrl, supabaseKey, {
    cookies: {
      getAll() {
        return request.cookies.getAll();
      },
      setAll(cookiesToSet) {
        cookiesToSet.forEach(({ name, value }) => request.cookies.set(name, value));
        supabaseResponse = NextResponse.next({
          request,
        });
        cookiesToSet.forEach(({ name, value, options }) =>
          supabaseResponse.cookies.set(name, value, options)
        );
      },
    },
  });

  // IMPORTANT: Do NOT run code between createServerClient and auth verification.
  // A simple mistake could compromise user sessions.
  // Verify JWT locally with cached JWKS when getClaims is available (still refreshes
  // expiring sessions via getSession() inside getClaims), avoiding a blocking /auth/v1/user
  // HTTP round-trip on every navigation.
  let user: { id: string } | null = null;
  const authClient = supabase.auth as unknown as {
    getClaims?: (
      jwt?: string,
      options?: { jwks?: { keys: Array<Record<string, unknown>> } }
    ) => Promise<{ data?: { claims?: { sub?: string } } | null; error?: unknown }>;
    getUser: typeof supabase.auth.getUser;
  };
  try {
    if (typeof authClient.getClaims === "function") {
      const jwks = await getCachedSupabaseJwks(supabaseUrl);
      const { data: claimsData, error: claimsError } = await authClient.getClaims(
        undefined,
        jwks ? { jwks: jwks as { keys: Array<Record<string, unknown>> } } : undefined
      );
      if (!claimsError && typeof claimsData?.claims?.sub === "string" && claimsData.claims.sub) {
        user = { id: claimsData.claims.sub };
      }
    } else {
      const {
        data: { user: fetchedUser },
      } = await authClient.getUser();
      if (fetchedUser) {
        user = { id: fetchedUser.id };
      }
    }
  } catch {
    user = null;
  }

  // If user is not authenticated and trying to access private application routes (e.g. /settings)
  if (!user && isProtectedAppRoute) {
    const loginUrl = new URL("/login", request.url);
    loginUrl.searchParams.set("next", "/?tab=settings");
    const redirectResponse = NextResponse.redirect(loginUrl);
    // Forward any session cookies refreshed during getUser() preserving all cookie flags
    supabaseResponse.cookies.getAll().forEach((cookie) => {
      redirectResponse.cookies.set(cookie);
    });
    return redirectResponse;
  }

  // If user is already authenticated and visits /login, redirect directly to dashboard /
  if (user && pathname === "/login") {
    url.pathname = "/";
    const redirectResponse = NextResponse.redirect(url);
    supabaseResponse.cookies.getAll().forEach((cookie) => {
      redirectResponse.cookies.set(cookie);
    });
    return redirectResponse;
  }

  return supabaseResponse;
};
