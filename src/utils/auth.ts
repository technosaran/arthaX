import { cookies } from "next/headers";
import { createServerClient } from "@supabase/ssr";
import { NextRequest } from "next/server";
import { createClient, type JWK, User } from "@supabase/supabase-js";
import { supabaseAdmin } from "@/utils/supabase/admin";
import { getCachedSupabaseJwks } from "@/utils/supabase/jwksCache";
import { validateEnvironmentIsolation } from "@/utils/envIsolation";

export interface AuthResult {
  user: User | null;
  userId: string | null;
  error: string | null;
  authTime?: number;
}

/**
 * Validates the authenticated user from cookies or Bearer Authorization header.
 * Uses cryptographic local JWKS verification (getClaims) when supported, falling
 * back cleanly to Supabase Auth getUser() when needed.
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

async function resolveWithRetry<T extends { error: { message?: string } | null }>(
  fetcher: () => Promise<T>
): Promise<T> {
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

type ClaimsClient = {
  getClaims?: (
    jwt?: string,
    options?: { jwks?: { keys: JWK[] } }
  ) => Promise<{
    data: { claims: Record<string, unknown> } | null;
    error: { message?: string } | null;
  }>;
};

function claimsToUser(claims: Record<string, unknown> | undefined | null): User | null {
  if (!claims || typeof claims.sub !== "string") {
    return null;
  }
  const sub = claims.sub.trim();
  if (!sub || sub === "default_user" || sub === "anonymous") {
    return null;
  }
  // Fail closed when symmetric/JWKS claims carry a non-user role (e.g. anon/service_role) or anonymous flag.
  const role = typeof claims.role === "string" ? claims.role.trim().toLowerCase() : "";
  if (role !== "authenticated" || claims.is_anonymous === true) {
    return null;
  }
  if (claims.aud !== undefined) {
    const validAud =
      typeof claims.aud === "string"
        ? claims.aud === "authenticated"
        : Array.isArray(claims.aud) && claims.aud.includes("authenticated");
    if (!validAud) {
      return null;
    }
  }
  if (typeof claims.nbf === "number" && Number.isFinite(claims.nbf)) {
    if (Math.floor(Date.now() / 1000) < claims.nbf) {
      return null;
    }
  }
  return {
    id: sub,
    aud: "authenticated",
    role: "authenticated",
    email: typeof claims.email === "string" ? claims.email : undefined,
    phone: typeof claims.phone === "string" ? claims.phone : undefined,
    app_metadata:
      claims.app_metadata && typeof claims.app_metadata === "object"
        ? (claims.app_metadata as User["app_metadata"])
        : {},
    user_metadata:
      claims.user_metadata && typeof claims.user_metadata === "object"
        ? (claims.user_metadata as User["user_metadata"])
        : {},
    created_at: "",
  } as User;
}

function extractAuthTimeSeconds(
  claims?: Record<string, unknown> | null,
  user?: User | null
): number | undefined {
  if (claims) {
    if (typeof claims.auth_time === "number" && Number.isFinite(claims.auth_time)) {
      return claims.auth_time;
    }
    if (typeof claims.iat === "number" && Number.isFinite(claims.iat)) {
      return claims.iat;
    }
  }
  const lastSignIn = user?.last_sign_in_at;
  if (typeof lastSignIn === "string" && lastSignIn.trim()) {
    const ms = Date.parse(lastSignIn);
    if (Number.isFinite(ms)) {
      return Math.floor(ms / 1000);
    }
  }
  return undefined;
}

export function isRecentAuthentication(
  auth: Pick<AuthResult, "authTime" | "user">,
  maxAgeSeconds = 900
): boolean {
  const authTime = auth.authTime ?? extractAuthTimeSeconds(null, auth.user);
  if (authTime === undefined) {
    return true;
  }
  const nowSec = Math.floor(Date.now() / 1000);
  return nowSec - authTime <= maxAgeSeconds;
}

export async function verifyUserPasswordForStepUp(
  email: string | undefined,
  password: string
): Promise<boolean> {
  const cleanEmail = (email || "").trim();
  if (!cleanEmail || !password) return false;
  const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const supabaseKey =
    process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY ||
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
  if (!supabaseUrl || !supabaseKey) return false;
  try {
    const disposable = createClient(supabaseUrl, supabaseKey, {
      auth: { persistSession: false, autoRefreshToken: false },
    });
    const { data, error } = await disposable.auth.signInWithPassword({
      email: cleanEmail,
      password,
    });
    return Boolean(!error && data?.user);
  } catch {
    return false;
  }
}

export async function getAuthenticatedUser(req?: NextRequest): Promise<AuthResult> {
  validateEnvironmentIsolation({ context: "server" });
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
      const adminAuth = supabaseAdmin.auth as unknown as ClaimsClient & typeof supabaseAdmin.auth;
      if (typeof adminAuth.getClaims === "function") {
        const jwks = await getCachedSupabaseJwks(supabaseUrl);
        const claimsRes = await resolveWithRetry(() =>
          adminAuth.getClaims!(bearerMatch[1], jwks ? { jwks } : undefined)
        );
        const claimedUser = claimsToUser(claimsRes.data?.claims);
        if (claimedUser && !claimsRes.error) {
          return {
            user: claimedUser,
            userId: claimedUser.id,
            error: null,
            authTime: extractAuthTimeSeconds(claimsRes.data?.claims, claimedUser),
          };
        }
        return {
          user: null,
          userId: null,
          error: claimsRes.error?.message || "Invalid bearer token",
        };
      }

      const {
        data: { user },
        error: jwtErr,
      } = await resolveWithRetry(() => supabaseAdmin.auth.getUser(bearerMatch[1]));
      if (user && !jwtErr) {
        return {
          user,
          userId: user.id,
          error: null,
          authTime: extractAuthTimeSeconds(null, user),
        };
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

    const cookieAuth = supabase.auth as unknown as ClaimsClient & typeof supabase.auth;
    if (typeof cookieAuth.getClaims === "function") {
      const jwks = await getCachedSupabaseJwks(supabaseUrl);
      const claimsRes = await resolveWithRetry(() =>
        cookieAuth.getClaims!(undefined, jwks ? { jwks } : undefined)
      );
      const claimedUser = claimsToUser(claimsRes.data?.claims);
      if (claimedUser && !claimsRes.error) {
        return {
          user: claimedUser,
          userId: claimedUser.id,
          error: null,
          authTime: extractAuthTimeSeconds(claimsRes.data?.claims, claimedUser),
        };
      }
      return { user: null, userId: null, error: claimsRes.error?.message || "Unauthorized" };
    }

    const {
      data: { user },
      error,
    } = await resolveWithRetry(() => supabase.auth.getUser());

    if (user && !error) {
      return {
        user,
        userId: user.id,
        error: null,
        authTime: extractAuthTimeSeconds(null, user),
      };
    }

    return { user: null, userId: null, error: error?.message || "Unauthorized" };
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : "Authentication failed";
    return { user: null, userId: null, error: msg };
  }
}
