import { NextResponse } from "next/server";
import { createServerClient } from "@supabase/ssr";
import { cookies } from "next/headers";
import { getTrustedOrigin } from "@/utils/oauthSecurity";
import { validateEnvironmentIsolation } from "@/utils/envIsolation";
import { logger } from "@/utils/logger";

export async function GET(request: Request) {
  const { searchParams } = new URL(request.url);
  const code = searchParams.get("code");
  const rawNext = searchParams.get("next") ?? "/";
  const authError = searchParams.get("error");
  const authErrorDescription = searchParams.get("error_description");

  // Prevent CWE-601 Open Redirect (disallow protocol-relative, backslash, or control chars)
  const safeNext = /^\/(?![/\\])[^\r\n]*$/.test(rawNext) ? rawNext : "/";

  // Strictly resolve trusted public origin to prevent Host Header Poisoning
  let baseOrigin: string;
  try {
    baseOrigin = getTrustedOrigin(request);
  } catch {
    return NextResponse.json({ error: "Untrusted host or origin" }, { status: 400 });
  }

  // Re-verify safeNext against baseOrigin so encoded/backslash open redirects are impossible
  const originSafeNext = (() => {
    try {
      const resolved = new URL(safeNext, baseOrigin);
      if (resolved.origin !== baseOrigin || safeNext.includes("\\")) return "/";
      return `${resolved.pathname}${resolved.search}${resolved.hash}`;
    } catch {
      return "/";
    }
  })();

  if (authError) {
    logger.error("OAuth provider error received", "AuthCallback", undefined, {
      authError,
      hasDescription: Boolean(authErrorDescription),
    });
    const target = originSafeNext.includes("tab=settings") ? "/?tab=settings" : "/login";
    const sep = target.includes("?") ? "&" : "?";
    return NextResponse.redirect(
      `${baseOrigin}${target}${sep}error=${encodeURIComponent(authErrorDescription || authError)}`
    );
  }

  if (code) {
    validateEnvironmentIsolation({ context: "server" });
    const cookieStore = await cookies();
    const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL!;
    const supabaseKey =
      process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY ||
      process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY ||
      "";

    if (!supabaseUrl || !supabaseKey) {
      logger.error("Missing Supabase environment configuration", "AuthCallback");
      return NextResponse.redirect(`${baseOrigin}/login?error=missing_config`);
    }

    const pendingCookies: Array<{
      name: string;
      value: string;
      options: Parameters<typeof cookieStore.set>[2];
    }> = [];

    const supabase = createServerClient(supabaseUrl, supabaseKey, {
      cookies: {
        getAll() {
          return cookieStore.getAll();
        },
        setAll(cookiesToSet) {
          pendingCookies.push(...cookiesToSet);
          try {
            cookiesToSet.forEach(({ name, value, options }) =>
              cookieStore.set(name, value, options)
            );
          } catch {
            // Handled via redirect response cookies below
          }
        },
      },
    });

    const { data: authData, error } = await supabase.auth.exchangeCodeForSession(code);
    if (!error && authData?.session) {
      const redirectResponse = NextResponse.redirect(`${baseOrigin}${originSafeNext}`);
      pendingCookies.forEach(({ name, value, options }) => {
        redirectResponse.cookies.set(name, value, options);
      });
      return redirectResponse;
    }

    const exchangeErrMsg = error?.message || "No session returned";
    logger.error("Error exchanging code for session", "AuthCallback", error);
    if (process.env.NODE_ENV === "development") {
      const fallbackTarget = originSafeNext.includes("tab=settings") ? "/?tab=settings" : "/login";
      const fallbackSep = fallbackTarget.includes("?") ? "&" : "?";
      return NextResponse.redirect(
        `${baseOrigin}${fallbackTarget}${fallbackSep}error=${encodeURIComponent(exchangeErrMsg)}`
      );
    }
  }

  const fallbackTarget = originSafeNext.includes("tab=settings") ? "/?tab=settings" : "/login";
  const fallbackSep = fallbackTarget.includes("?") ? "&" : "?";
  return NextResponse.redirect(`${baseOrigin}${fallbackTarget}${fallbackSep}error=auth_callback_failed`);
}
