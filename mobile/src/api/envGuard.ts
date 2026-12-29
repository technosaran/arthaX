export const MOBILE_PRODUCTION_SUPABASE_REF = 'fvpfzbuoizzjwgekuhot';
export const MOBILE_STAGING_SUPABASE_REF = 'vpqsjvnfiilxxqpnfbqb';
export const MOBILE_PRODUCTION_API_HOST = 'arthax.vercel.app';

export type MobileArthaxEnv = 'development' | 'test' | 'staging' | 'production';
const VALID_MOBILE_ENVS = new Set<string>(['development', 'test', 'staging', 'production']);

function extractRef(rawUrl: string): string | null {
  try {
    const parsed = new URL(rawUrl.trim());
    const host = parsed.hostname.toLowerCase();
    if (host.endsWith('.supabase.co')) {
      return host.slice(0, -'.supabase.co'.length) || null;
    }
  } catch {
    return null;
  }
  return null;
}

function decodeBase64Url(segment: string): string {
  const padded = segment.replace(/-/g, '+').replace(/_/g, '/');
  const padLen = (4 - (padded.length % 4)) % 4;
  const b64 = padded + '='.repeat(padLen);
  if (typeof globalThis.atob === 'function') {
    return globalThis.atob(b64);
  }
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
  let out = '';
  for (let i = 0; i < b64.length; i += 4) {
    const c1 = alphabet.indexOf(b64[i]);
    const c2 = alphabet.indexOf(b64[i + 1]);
    const c3 = b64[i + 2] === '=' ? -1 : alphabet.indexOf(b64[i + 2]);
    const c4 = b64[i + 3] === '=' ? -1 : alphabet.indexOf(b64[i + 3]);
    if (c1 < 0 || c2 < 0) return '';
    const bits = (c1 << 18) | (c2 << 12) | ((c3 < 0 ? 0 : c3) << 6) | (c4 < 0 ? 0 : c4);
    out += String.fromCharCode((bits >> 16) & 0xff);
    if (c3 >= 0) out += String.fromCharCode((bits >> 8) & 0xff);
    if (c4 >= 0) out += String.fromCharCode(bits & 0xff);
  }
  return out;
}

function decodeJwtPayload(key: string): { role?: string; ref?: string } {
  const clean = key.trim();
  if (clean.startsWith('sb_secret_')) return { role: 'service_role' };
  const parts = clean.split('.');
  if (parts.length !== 3 || !parts[1]) return {};
  try {
    const jsonStr = decodeBase64Url(parts[1]);
    if (!jsonStr) return {};
    const parsed = JSON.parse(jsonStr) as Record<string, unknown>;
    return {
      role: typeof parsed.role === 'string' ? parsed.role.trim().toLowerCase() : undefined,
      ref: typeof parsed.ref === 'string' ? parsed.ref.trim().toLowerCase() : undefined,
    };
  } catch {
    return {};
  }
}

export function resolveMobileArthaxEnv(
  env: Record<string, string | undefined> = process.env,
  isDevFlag?: boolean
): MobileArthaxEnv {
  const explicit = (env.EXPO_PUBLIC_ARTHAX_ENV || env.ARTHAX_ENV || '').trim().toLowerCase();
  if (explicit) {
    if (!VALID_MOBILE_ENVS.has(explicit)) {
      throw new Error(`[Mobile Env Isolation] Invalid EXPO_PUBLIC_ARTHAX_ENV="${explicit}".`);
    }
    if (explicit === 'production' && (env.NODE_ENV === 'test' || env.VITEST)) {
      throw new Error('[Mobile Env Isolation] Refusing production mode inside test runtime.');
    }
    return explicit as MobileArthaxEnv;
  }
  if (env.NODE_ENV === 'test' || env.VITEST) return 'test';
  const devActive =
    typeof isDevFlag === 'boolean'
      ? isDevFlag
      : typeof (globalThis as { __DEV__?: boolean }).__DEV__ === 'boolean'
        ? Boolean((globalThis as { __DEV__?: boolean }).__DEV__)
        : env.NODE_ENV === 'development';
  if (devActive) return 'development';
  if (env.NODE_ENV === 'production') return 'production';
  return 'development';
}

export function validateMobileApiUrl(
  apiBaseUrl: string,
  env: Record<string, string | undefined> = process.env,
  isDevFlag?: boolean
): MobileArthaxEnv {
  const mode = resolveMobileArthaxEnv(env, isDevFlag);
  let parsed: URL;
  try {
    parsed = new URL(apiBaseUrl.trim());
  } catch {
    throw new Error(`[Mobile Env Isolation] Invalid API base URL: "${apiBaseUrl}".`);
  }
  const host = parsed.hostname.toLowerCase();
  const isLoopback = host === 'localhost' || host === '127.0.0.1' || host === '::1' || host === '10.0.2.2';
  if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && isLoopback)) {
    throw new Error(
      `[Mobile Env Isolation] Remote API base URL must use HTTPS (received "${parsed.protocol}//${host}").`
    );
  }
  if (mode === 'development' && host === MOBILE_PRODUCTION_API_HOST) {
    throw new Error(
      `[Mobile Env Isolation] Production API host (${MOBILE_PRODUCTION_API_HOST}) is forbidden in development mode. Set EXPO_PUBLIC_API_URL to local/staging.`
    );
  }
  return mode;
}

export function validateMobileSupabaseConfig(params: {
  supabaseUrl: string;
  supabaseAnonKey: string;
  apiBaseUrl?: string;
  env?: Record<string, string | undefined>;
  isDevFlag?: boolean;
}): MobileArthaxEnv {
  const mode = resolveMobileArthaxEnv(params.env, params.isDevFlag);
  const claims = decodeJwtPayload(params.supabaseAnonKey);

  if (claims.role === 'service_role') {
    throw new Error(
      '[Mobile Env Isolation] Server service_role / sb_secret key must never be used in mobile EXPO_PUBLIC_SUPABASE_ANON_KEY.'
    );
  }

  const ref = extractRef(params.supabaseUrl);
  if (mode !== 'production') {
    if (ref === MOBILE_PRODUCTION_SUPABASE_REF || claims.ref === MOBILE_PRODUCTION_SUPABASE_REF) {
      throw new Error(
        `[Mobile Env Isolation] Production Supabase project (${MOBILE_PRODUCTION_SUPABASE_REF}) is forbidden in ${mode} mode.`
      );
    }
    if (params.apiBaseUrl) {
      validateMobileApiUrl(params.apiBaseUrl, params.env, params.isDevFlag);
    }
  } else {
    if (ref === MOBILE_STAGING_SUPABASE_REF || claims.ref === MOBILE_STAGING_SUPABASE_REF) {
      throw new Error(
        `[Mobile Env Isolation] Staging Supabase project (${MOBILE_STAGING_SUPABASE_REF}) must not be used in mobile production builds.`
      );
    }
  }

  if (ref && claims.ref && ref !== claims.ref) {
    throw new Error(
      `[Mobile Env Isolation] EXPO_PUBLIC_SUPABASE_ANON_KEY JWT ref (${claims.ref}) does not match URL ref (${ref}).`
    );
  }

  return mode;
}
