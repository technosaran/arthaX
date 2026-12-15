import type { JWK } from "@supabase/supabase-js";

interface CachedJwksEntry {
  keys: JWK[];
  expiresAt: number;
}

const JWKS_CACHE_TTL_MS = 10 * 60 * 1000; // 10 minutes
const jwksCache = new Map<string, CachedJwksEntry>();
const jwksInFlight = new Map<string, Promise<{ keys: JWK[] } | undefined>>();

function normalizeSupabaseOrigin(rawUrl: string): string | null {
  try {
    return new URL(rawUrl).origin;
  } catch {
    return null;
  }
}

export function resetJwksCacheForTests(): void {
  jwksCache.clear();
  jwksInFlight.clear();
}

/**
 * Fetches and caches Supabase Auth public JWKS in module memory so per-request
 * createServerClient() instances verify ES256/RS256 JWTs locally with crypto.subtle
 * instead of making a blocking HTTP round-trip per request.
 */
export async function getCachedSupabaseJwks(
  supabaseUrl: string
): Promise<{ keys: JWK[] } | undefined> {
  const origin = normalizeSupabaseOrigin(supabaseUrl);
  if (!origin) return undefined;

  const now = Date.now();
  const cached = jwksCache.get(origin);
  if (cached && cached.expiresAt > now && cached.keys.length > 0) {
    return { keys: cached.keys };
  }

  const pending = jwksInFlight.get(origin);
  if (pending) {
    return pending;
  }

  const promise = (async (): Promise<{ keys: JWK[] } | undefined> => {
    try {
      const res = await fetch(`${origin}/auth/v1/.well-known/jwks.json`, {
        method: "GET",
        headers: { Accept: "application/json" },
        signal: AbortSignal.timeout(2500),
      });
      if (!res.ok) {
        return cached && cached.keys.length > 0 ? { keys: cached.keys } : undefined;
      }
      const data = (await res.json().catch(() => null)) as { keys?: unknown } | null;
      if (!data || !Array.isArray(data.keys) || data.keys.length === 0) {
        return cached && cached.keys.length > 0 ? { keys: cached.keys } : undefined;
      }
      const keys = data.keys as JWK[];
      jwksCache.set(origin, {
        keys,
        expiresAt: Date.now() + JWKS_CACHE_TTL_MS,
      });
      return { keys };
    } catch {
      return cached && cached.keys.length > 0 ? { keys: cached.keys } : undefined;
    } finally {
      jwksInFlight.delete(origin);
    }
  })();

  jwksInFlight.set(origin, promise);
  return promise;
}
