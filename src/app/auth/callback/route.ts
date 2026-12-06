import { NextResponse } from "next/server";
import { createServerClient } from "@supabase/ssr";
import { cookies } from "next/headers";
import { getTrustedOrigin } from "@/utils/oauthSecurity";

export async function GET(request: Request) {
  const { searchParams } = new URL(request.url);
  const code = searchParams.get("code");
  const rawNext = searchParams.get("next") ?? "/";
  const authError = searchParams.get("error");
  const authErrorDescription = searchParams.get("error_description");

  // Prevent CWE-601 Open Redirect (disallow protocol-relative, backslash, or control chars)
  const safeNext = /^\/(?![/\\])[^\r\n]*$/.test(rawNext) ? rawNext : "/";

  // Strictly resolve trusted public origin to prevent Host Header Poisoning
  const baseOrigin = getTrustedOrigin(request);

  if (authError) {
    console.error("[Auth Callback] OAuth provider error received:", authError, authErrorDescription);
    const target = safeNext.includes("tab=settings") ? "/?tab=settings" : "/login";
    const sep = target.includes("?") ? "&" : "?";
    return NextResponse.redirect(
      `${baseOrigin}${target}${sep}error=${encodeURIComponent(authErrorDescription || authError)}`
    );
  }

  if (code) {
    const cookieStore = await cookies();
    const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL!;
    const supabaseKey =
      process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY ||
      process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY ||
      "";

    if (!supabaseUrl || !supabaseKey) {
      console.error("[Auth Callback] Missing Supabase environment configuration.");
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
      const session = authData.session;
      const sessionWithProviders = session as typeof session & {
        provider_token?: string | null;
        provider_refresh_token?: string | null;
      };
      const providerToken = sessionWithProviders.provider_token;
      const providerRefreshToken = sessionWithProviders.provider_refresh_token;
      const user = session.user;

      if (providerToken && user?.id) {
        try {
          const { supabaseAdmin } = await import("@/utils/supabase/admin");
          const { encryptSensitiveData } = await import("@/utils/crypto");
          const encAccess = encryptSensitiveData(providerToken, "gmail-tokens");
          const encRefresh = providerRefreshToken ? encryptSensitiveData(providerRefreshToken, "gmail-tokens") : null;

          const payload: Record<string, unknown> = {
            user_id: user.id,
            email_address: user.email?.toLowerCase() || "",
            access_token_encrypted: encAccess,
            token_expiry: new Date(Date.now() + 3500 * 1000).toISOString(),
            sync_status: "ACTIVE",
            error_details: null,
            updated_at: new Date().toISOString(),
          };

          // Only update refresh token if Google provided a new one (prevents wiping existing refresh token on re-login)
          if (encRefresh) {
            payload.refresh_token_encrypted = encRefresh;
          }

          await supabaseAdmin.from("gmail_integrations").upsert(
            payload,
            { onConflict: "user_id" }
          );
        } catch (tokenErr) {
          console.warn("[Auth Callback] Failed to store Google provider tokens:", tokenErr);
        }
      }

      const redirectResponse = NextResponse.redirect(`${baseOrigin}${safeNext}`);
      pendingCookies.forEach(({ name, value, options }) => {
        redirectResponse.cookies.set(name, value, options);
      });
      return redirectResponse;
    }

    const exchangeErrMsg = error?.message || "No session returned";
    console.error("[Auth Callback] Error exchanging code for session:", exchangeErrMsg);
    if (process.env.NODE_ENV === "development") {
      const fallbackTarget = safeNext.includes("tab=settings") ? "/?tab=settings" : "/login";
      const fallbackSep = fallbackTarget.includes("?") ? "&" : "?";
      return NextResponse.redirect(
        `${baseOrigin}${fallbackTarget}${fallbackSep}error=${encodeURIComponent(exchangeErrMsg)}`
      );
    }
  }

  const fallbackTarget = safeNext.includes("tab=settings") ? "/?tab=settings" : "/login";
  const fallbackSep = fallbackTarget.includes("?") ? "&" : "?";
  return NextResponse.redirect(`${baseOrigin}${fallbackTarget}${fallbackSep}error=auth_callback_failed`);
}
