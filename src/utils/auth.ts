import { cookies } from "next/headers";
import { createServerClient } from "@supabase/ssr";
import { NextRequest } from "next/server";
import { User } from "@supabase/supabase-js";
import { supabaseAdmin } from "@/utils/supabase/admin";

export interface AuthResult {
  user: User | null;
  userId: string | null;
  error: string | null;
}

/**
 * Validates the authenticated user from cookies or Bearer Authorization header.
 * Always verifies cryptographically with Supabase Auth (getUser).
 */
const TRANSIENT_NETWORK_RE = /fetch failed|econnreset|etimedout|enotfound|eai_again|und_err_|socket hang up|network/i;

function isTransientNetworkError(err: unknown): boolean {
  const msg =
    err instanceof Error
      ? err.message
      : typeof err === "object" && err !== null && "message" in err && typeof (err as { message: unknown }).message === "string"
        ? (err as { message: string }).message
        : String(err ?? "");
  return TRANSIENT_NETWORK_RE.test(msg);
}

async function resolveUserWithRetry<
  T extends { data: { user: AuthResult["user"] }; error: { message?: string } | null },
>(fetcher: () => Promise<T>): Promise<T> {
  try {
    const res = await fetcher();
    if (!res.error || !isTransientNetworkError(res.error)) {
      return res;
    }
  } catch (err) {
    if (!isTransientNetworkError(err)) {
      throw err;
    }
  }
  await new Promise((r) => setTimeout(r, 150));
  return fetcher();
}

export async function getAuthenticatedUser(req?: NextRequest): Promise<AuthResult> {
  const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const supabaseKey =
    process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY ||
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;

  if (!supabaseUrl || !supabaseKey) {
    return { user: null, userId: null, error: "Supabase configuration missing" };
  }

  // An explicit Authorization credential takes precedence; invalid credentials must not
  // fall back to a different identity supplied by the browser's session cookie.
  const authHeader = req?.headers.get("authorization")?.trim();
  if (authHeader) {
    const bearerMatch = /^Bearer\s+(\S+)$/i.exec(authHeader);
    if (!bearerMatch) {
      return { user: null, userId: null, error: "Invalid Authorization header" };
    }

    try {
      const {
        data: { user },
        error: jwtErr,
      } = await resolveUserWithRetry(() => supabaseAdmin.auth.getUser(bearerMatch[1]));
      if (user && !jwtErr) {
        return { user, userId: user.id, error: null };
      }
      return { user: null, userId: null, error: jwtErr?.message || "Invalid bearer token" };
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : "Bearer token verification failed";
      return { user: null, userId: null, error: msg };
    }
  }

  // 2. Check HTTP-only session cookies
  try {
    const cookieStore = await cookies();
    const supabase = createServerClient(supabaseUrl, supabaseKey, {
      cookies: {
        getAll() {
          return cookieStore.getAll();
        },
        setAll() {
          // No-op for read-only user resolution
        },
      },
    });

    const {
      data: { user },
      error,
    } = await resolveUserWithRetry(() => supabase.auth.getUser());

    if (user && !error) {
      return { user, userId: user.id, error: null };
    }

    return { user: null, userId: null, error: error?.message || "Unauthorized" };
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : "Authentication failed";
    return { user: null, userId: null, error: msg };
  }
}
