export const PRODUCTION_SUPABASE_PROJECT_REF = "fvpfzbuoizzjwgekuhot" as const;
export const STAGING_SUPABASE_PROJECT_REF = "vpqsjvnfiilxxqpnfbqb" as const;

export const PRODUCTION_SUPABASE_URL = `https://${PRODUCTION_SUPABASE_PROJECT_REF}.supabase.co` as const;
export const STAGING_SUPABASE_URL = `https://${STAGING_SUPABASE_PROJECT_REF}.supabase.co` as const;

export const PRODUCTION_APP_HOSTS = new Set<string>([
  "arthax.vercel.app",
  "arthax.technosaran.me",
]);

export const TEST_PLACEHOLDER_SUPABASE_HOSTS = new Set<string>([
  "example.supabase.co",
  "dummy-supabase-project.supabase.co",
  "test.supabase.co",
]);

export const VALID_ARTHAX_ENVS = ["development", "test", "staging", "production"] as const;
export type ArthaxEnv = (typeof VALID_ARTHAX_ENVS)[number];

export type EnvSource = Record<string, string | undefined>;

export interface EnvironmentValidationOptions {
  env?: EnvSource;
  context?: "server" | "client" | "middleware";
  requireSupabaseConfig?: boolean;
}

export interface SupabaseKeyInspection {
  kind: "empty" | "jwt" | "sb_publishable" | "sb_secret" | "opaque";
  role?: string;
  ref?: string;
}

export interface EnvironmentValidationResult {
  arthaxEnv: ArthaxEnv;
  supabaseUrl: string;
  projectRef: string | null;
  isBuildPhase: boolean;
  isUnitTest: boolean;
}

const VALID_ARTHAX_ENV_SET = new Set<string>(VALID_ARTHAX_ENVS);

function normalizeString(val: string | undefined | null): string {
  return typeof val === "string" ? val.trim() : "";
}

function isLocalhostHost(hostname: string): boolean {
  const host = hostname.toLowerCase();
  return host === "localhost" || host === "127.0.0.1" || host === "::1" || host === "[::1]";
}

function decodeBase64UrlToUtf8(segment: string): string | null {
  try {
    const padded = segment.replace(/-/g, "+").replace(/_/g, "/");
    const padLen = (4 - (padded.length % 4)) % 4;
    const b64 = padded + "=".repeat(padLen);
    if (typeof Buffer !== "undefined") {
      return Buffer.from(b64, "base64").toString("utf8");
    }
    if (typeof atob === "function") {
      const binary = atob(b64);
      const bytes = new Uint8Array(binary.length);
      for (let i = 0; i < binary.length; i += 1) {
        bytes[i] = binary.charCodeAt(i);
      }
      return new TextDecoder().decode(bytes);
    }
  } catch {
    return null;
  }
  return null;
}

export function extractSupabaseProjectRef(rawUrl: string | undefined | null): string | null {
  const clean = normalizeString(rawUrl);
  if (!clean) return null;
  try {
    const parsed = new URL(clean);
    const host = parsed.hostname.toLowerCase();
    if (host.endsWith(".supabase.co")) {
      const ref = host.slice(0, -".supabase.co".length);
      return ref || null;
    }
  } catch {
    return null;
  }
  return null;
}

export function inspectSupabaseKeyClaims(rawKey: string | undefined | null): SupabaseKeyInspection {
  const key = normalizeString(rawKey);
  if (!key) {
    return { kind: "empty" };
  }
  if (key.startsWith("sb_secret_")) {
    return { kind: "sb_secret", role: "service_role" };
  }
  if (key.startsWith("sb_publishable_")) {
    return { kind: "sb_publishable", role: "anon" };
  }
  const parts = key.split(".");
  if (parts.length === 3 && parts[0] && parts[1]) {
    const decoded = decodeBase64UrlToUtf8(parts[1]);
    if (decoded) {
      try {
        const claims = JSON.parse(decoded) as Record<string, unknown>;
        return {
          kind: "jwt",
          role: typeof claims.role === "string" ? claims.role.trim().toLowerCase() : undefined,
          ref: typeof claims.ref === "string" ? claims.ref.trim().toLowerCase() : undefined,
        };
      } catch {
        return { kind: "opaque" };
      }
    }
  }
  return { kind: "opaque" };
}

function parseUrlOrigin(rawUrl: string, label: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error(`[Env Isolation] ${label} is not a valid URL.`);
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw new Error(`[Env Isolation] ${label} must use http or https protocol.`);
  }
  return parsed;
}

function isPlaceholderSupabaseHost(hostname: string): boolean {
  const host = hostname.toLowerCase();
  return (
    TEST_PLACEHOLDER_SUPABASE_HOSTS.has(host) ||
    host.startsWith("dummy-") ||
    host.startsWith("test-")
  );
}

/**
 * Resolves the active ArthaX environment mode from explicit ARTHAX_ENV /
 * NEXT_PUBLIC_ARTHAX_ENV and runtime indicators, rejecting invalid or
 * conflicting identifiers.
 */
export function resolveArthaxEnv(env: EnvSource = process.env): ArthaxEnv {
  const explicitServer = normalizeString(env.ARTHAX_ENV).toLowerCase();
  const explicitPublic = normalizeString(env.NEXT_PUBLIC_ARTHAX_ENV).toLowerCase();
  const nodeEnv = normalizeString(env.NODE_ENV).toLowerCase();
  const vercelEnv = normalizeString(env.VERCEL_ENV).toLowerCase();
  const isVitest = Boolean(env.VITEST);
  const isE2E = normalizeString(env.E2E_TEST_MODE) === "1";

  if (explicitServer && !VALID_ARTHAX_ENV_SET.has(explicitServer)) {
    throw new Error(
      `[Env Isolation] Invalid ARTHAX_ENV="${explicitServer}". Expected one of: ${VALID_ARTHAX_ENVS.join(", ")}.`
    );
  }
  if (explicitPublic && !VALID_ARTHAX_ENV_SET.has(explicitPublic)) {
    throw new Error(
      `[Env Isolation] Invalid NEXT_PUBLIC_ARTHAX_ENV="${explicitPublic}". Expected one of: ${VALID_ARTHAX_ENVS.join(", ")}.`
    );
  }
  if (explicitServer && explicitPublic && explicitServer !== explicitPublic) {
    throw new Error(
      `[Env Isolation] Ambiguous environment: ARTHAX_ENV="${explicitServer}" conflicts with NEXT_PUBLIC_ARTHAX_ENV="${explicitPublic}".`
    );
  }

  const explicit = (explicitServer || explicitPublic) as ArthaxEnv | "";

  if (explicit) {
    if (explicit === "production" && (isVitest || isE2E || nodeEnv === "test")) {
      throw new Error(
        `[Env Isolation] Refusing ARTHAX_ENV=production inside a test runtime (NODE_ENV=${nodeEnv || "unset"}, VITEST=${String(isVitest)}, E2E_TEST_MODE=${env.E2E_TEST_MODE || "0"}).`
      );
    }
    if (vercelEnv === "production" && explicit !== "production") {
      throw new Error(
        `[Env Isolation] Environment mismatch: VERCEL_ENV=production conflicts with explicit ARTHAX_ENV=${explicit}.`
      );
    }
    if (vercelEnv === "preview" && explicit === "production") {
      throw new Error(
        `[Env Isolation] Environment mismatch: VERCEL_ENV=preview must not declare ARTHAX_ENV=production.`
      );
    }
    return explicit;
  }

  if (isE2E || nodeEnv === "test" || isVitest) {
    return "test";
  }
  if (vercelEnv === "production") {
    return "production";
  }
  if (vercelEnv === "preview") {
    return "staging";
  }
  if (nodeEnv === "production") {
    if (env.RENDER || env.RENDER_SERVICE_ID || env.NEXT_PHASE === "phase-production-build") {
      return "production";
    }
    throw new Error(
      "[Env Isolation] Ambiguous production runtime: NODE_ENV=production requires explicit ARTHAX_ENV=production (or VERCEL_ENV=production). Refusing to start without explicit target environment."
    );
  }

  return "development";
}

/**
 * Centralized environment & Supabase project-reference isolation guard.
 * Rejects production URLs/credentials in development, test, and staging,
 * prevents server-only secrets in NEXT_PUBLIC_* variables, and validates
 * JWT project references against the active environment.
 */
export function validateEnvironmentIsolation(
  options: EnvironmentValidationOptions = {}
): EnvironmentValidationResult {
  const env = options.env ?? process.env;
  const context = options.context ?? (typeof window !== "undefined" ? "client" : "server");
  const isBuildPhase = normalizeString(env.NEXT_PHASE) === "phase-production-build";
  const isUnitTest = Boolean(env.VITEST);

  const arthaxEnv = resolveArthaxEnv(env);

  const publicUrl = normalizeString(env.NEXT_PUBLIC_SUPABASE_URL);
  const serverUrl = context === "client" ? "" : normalizeString(env.SUPABASE_URL);
  const appUrl = normalizeString(env.NEXT_PUBLIC_APP_URL);

  const publicKey =
    normalizeString(env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY) ||
    normalizeString(env.NEXT_PUBLIC_SUPABASE_ANON_KEY);
  const serviceKey =
    context === "client"
      ? ""
      : normalizeString(env.SUPABASE_SERVICE_ROLE_KEY) ||
        normalizeString(env.SUPABASE_SERVICE_KEY) ||
        normalizeString(env.SUPABASE_SECRET_KEY);

  // 1. Ensure server-only credentials are never exposed to browser/client vars
  if (context === "client") {
    if (normalizeString(env.SUPABASE_SERVICE_ROLE_KEY) || normalizeString(env.SUPABASE_SERVICE_KEY) || normalizeString(env.SUPABASE_SECRET_KEY)) {
      throw new Error("[Env Isolation] Server-side Supabase service role key must never be exposed in client bundles.");
    }
    if (normalizeString(env.STAGING_SUPABASE_URL) || normalizeString(env.STAGING_SUPABASE_ANON_KEY)) {
      throw new Error("[Env Isolation] Staging credentials must never be exposed in client bundles.");
    }
  }

  if (publicKey) {
    const pubClaims = inspectSupabaseKeyClaims(publicKey);
    if (pubClaims.kind === "sb_secret" || pubClaims.role === "service_role") {
      throw new Error(
        "[Env Isolation] Server-only service_role / sb_secret key detected in NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY / NEXT_PUBLIC_SUPABASE_ANON_KEY. Failing closed."
      );
    }
  }

  if (serviceKey && publicKey && serviceKey === publicKey && !isUnitTest && arthaxEnv !== "test") {
    throw new Error(
      "[Env Isolation] SUPABASE_SERVICE_ROLE_KEY must not match NEXT_PUBLIC_SUPABASE_ANON_KEY / PUBLISHABLE_KEY."
    );
  }

  if (serviceKey && !isUnitTest && arthaxEnv !== "test") {
    const svcClaims = inspectSupabaseKeyClaims(serviceKey);
    if (svcClaims.kind === "sb_publishable" || svcClaims.role === "anon") {
      throw new Error(
        "[Env Isolation] SUPABASE_SERVICE_ROLE_KEY contains a public anon/publishable credential."
      );
    }
  }

  // 2. Reject conflicting Supabase URLs
  let parsedPublicUrl: URL | null = null;
  let parsedServerUrl: URL | null = null;
  if (publicUrl) parsedPublicUrl = parseUrlOrigin(publicUrl, "NEXT_PUBLIC_SUPABASE_URL");
  if (serverUrl) parsedServerUrl = parseUrlOrigin(serverUrl, "SUPABASE_URL");
  if (parsedPublicUrl && parsedServerUrl && parsedPublicUrl.origin !== parsedServerUrl.origin) {
    throw new Error(
      `[Env Isolation] Ambiguous Supabase configuration: SUPABASE_URL (${parsedServerUrl.origin}) conflicts with NEXT_PUBLIC_SUPABASE_URL (${parsedPublicUrl.origin}).`
    );
  }

  const activeParsedUrl = parsedPublicUrl || parsedServerUrl;
  const activeUrl = activeParsedUrl ? activeParsedUrl.origin : "";
  const activeRef = extractSupabaseProjectRef(activeUrl);

  if (options.requireSupabaseConfig && !activeUrl) {
    throw new Error("[Env Isolation] Missing NEXT_PUBLIC_SUPABASE_URL (or SUPABASE_URL).");
  }

  // 3. Validate STAGING_* variables on server/scripts when present
  if (context !== "client") {
    const stagingUrl = normalizeString(env.STAGING_SUPABASE_URL);
    if (stagingUrl) {
      const parsedStaging = parseUrlOrigin(stagingUrl, "STAGING_SUPABASE_URL");
      const stagingRef = extractSupabaseProjectRef(stagingUrl);
      const stagingHost = parsedStaging.hostname.toLowerCase();
      if (stagingRef === PRODUCTION_SUPABASE_PROJECT_REF || PRODUCTION_APP_HOSTS.has(stagingHost)) {
        throw new Error(
          `[Env Isolation] STAGING_SUPABASE_URL must never point to production (${PRODUCTION_SUPABASE_PROJECT_REF}).`
        );
      }
      if (
        stagingRef &&
        !isPlaceholderSupabaseHost(stagingHost) &&
        stagingRef !== STAGING_SUPABASE_PROJECT_REF
      ) {
        throw new Error(
          `[Env Isolation] STAGING_SUPABASE_URL project ref "${stagingRef}" does not match expected staging project "${STAGING_SUPABASE_PROJECT_REF}".`
        );
      }
      if (arthaxEnv === "production" && !isUnitTest && activeUrl && parsedStaging.origin === activeUrl) {
        throw new Error(
          "[Env Isolation] Production Supabase URL cannot match STAGING_SUPABASE_URL."
        );
      }
    }

    const stagingAnonKey = normalizeString(env.STAGING_SUPABASE_ANON_KEY);
    if (stagingAnonKey) {
      const stClaims = inspectSupabaseKeyClaims(stagingAnonKey);
      if (stClaims.kind === "sb_secret" || stClaims.role === "service_role") {
        throw new Error("[Env Isolation] STAGING_SUPABASE_ANON_KEY must not be a service_role key.");
      }
      if (stClaims.ref === PRODUCTION_SUPABASE_PROJECT_REF) {
        throw new Error(
          `[Env Isolation] STAGING_SUPABASE_ANON_KEY belongs to production project (${PRODUCTION_SUPABASE_PROJECT_REF}).`
        );
      }
      if (stClaims.ref && stClaims.ref !== STAGING_SUPABASE_PROJECT_REF && !isUnitTest) {
        throw new Error(
          `[Env Isolation] STAGING_SUPABASE_ANON_KEY JWT ref "${stClaims.ref}" does not match staging project "${STAGING_SUPABASE_PROJECT_REF}".`
        );
      }
    }

    const zerodhaTotp = normalizeString(env.ZERODHA_TOTP_SECRET).replace(/[\s-]+/g, "").toUpperCase();
    if (
      zerodhaTotp &&
      (arthaxEnv === "production" || arthaxEnv === "staging") &&
      !isBuildPhase &&
      !isUnitTest &&
      (zerodhaTotp === "JBSWY3DPEHPK3PXP" ||
        zerodhaTotp === "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ" ||
        zerodhaTotp.startsWith("REPLACE_WITH") ||
        zerodhaTotp.startsWith("PLACEHOLDER") ||
        zerodhaTotp.startsWith("EXAMPLE"))
    ) {
      throw new Error(
        `[Env Isolation] Known placeholder or test ZERODHA_TOTP_SECRET is forbidden in ${arthaxEnv} mode.`
      );
    }
  }

  // 4. Enforce environment-to-project-ref isolation
  const pubRef = inspectSupabaseKeyClaims(publicKey).ref;
  const svcRef = inspectSupabaseKeyClaims(serviceKey).ref;

  if (arthaxEnv === "development" || arthaxEnv === "test" || arthaxEnv === "staging") {
    if (activeRef === PRODUCTION_SUPABASE_PROJECT_REF) {
      throw new Error(
        `[Env Isolation] Production Supabase project (${PRODUCTION_SUPABASE_PROJECT_REF}) is strictly forbidden in ${arthaxEnv} mode. Point local/test/staging to staging (${STAGING_SUPABASE_PROJECT_REF}) or a local/mock endpoint.`
      );
    }
    if (pubRef === PRODUCTION_SUPABASE_PROJECT_REF) {
      throw new Error(
        `[Env Isolation] Production anon/publishable key (${PRODUCTION_SUPABASE_PROJECT_REF}) is forbidden in ${arthaxEnv} mode.`
      );
    }
    if (svcRef === PRODUCTION_SUPABASE_PROJECT_REF) {
      throw new Error(
        `[Env Isolation] Production SUPABASE_SERVICE_ROLE_KEY (${PRODUCTION_SUPABASE_PROJECT_REF}) is forbidden in ${arthaxEnv} mode.`
      );
    }

    if (arthaxEnv === "development") {
      if (appUrl) {
        const parsedApp = parseUrlOrigin(appUrl, "NEXT_PUBLIC_APP_URL");
        if (PRODUCTION_APP_HOSTS.has(parsedApp.hostname.toLowerCase())) {
          throw new Error(
            `[Env Isolation] NEXT_PUBLIC_APP_URL must not point to production domain (${parsedApp.hostname}) in development mode.`
          );
        }
      }
      if (activeParsedUrl && !isBuildPhase && !isUnitTest) {
        const host = activeParsedUrl.hostname.toLowerCase();
        const allowedDev =
          isLocalhostHost(host) ||
          activeRef === STAGING_SUPABASE_PROJECT_REF ||
          isPlaceholderSupabaseHost(host);
        if (!allowedDev) {
          throw new Error(
            `[Env Isolation] Development Supabase URL (${host}) must target staging (${STAGING_SUPABASE_PROJECT_REF}) or localhost.`
          );
        }
      }
    }

    if (arthaxEnv === "staging" && activeParsedUrl && !isBuildPhase && !isUnitTest) {
      const host = activeParsedUrl.hostname.toLowerCase();
      if (!isPlaceholderSupabaseHost(host) && activeRef !== STAGING_SUPABASE_PROJECT_REF) {
        throw new Error(
          `[Env Isolation] Staging environment must target project ref "${STAGING_SUPABASE_PROJECT_REF}", got "${activeRef || host}".`
        );
      }
    }

    if (activeRef && pubRef && pubRef !== activeRef) {
      throw new Error(
        `[Env Isolation] Credential mismatch: public key JWT ref "${pubRef}" does not match Supabase URL ref "${activeRef}".`
      );
    }
    if (activeRef && svcRef && svcRef !== activeRef) {
      throw new Error(
        `[Env Isolation] Credential mismatch: SUPABASE_SERVICE_ROLE_KEY JWT ref "${svcRef}" does not match Supabase URL ref "${activeRef}".`
      );
    }
  } else if (arthaxEnv === "production" && !isBuildPhase && !isUnitTest) {
    // Deliberate production requires explicit ARTHAX_ENV=production or VERCEL_ENV=production
    const explicitProd =
      normalizeString(env.ARTHAX_ENV).toLowerCase() === "production" ||
      normalizeString(env.VERCEL_ENV).toLowerCase() === "production";
    if (!explicitProd) {
      throw new Error(
        "[Env Isolation] Production access requires explicit ARTHAX_ENV=production or VERCEL_ENV=production."
      );
    }

    if (activeRef === STAGING_SUPABASE_PROJECT_REF) {
      throw new Error(
        `[Env Isolation] Staging Supabase project (${STAGING_SUPABASE_PROJECT_REF}) must not be used in production mode.`
      );
    }
    if (activeParsedUrl) {
      const host = activeParsedUrl.hostname.toLowerCase();
      if (isLocalhostHost(host) || isPlaceholderSupabaseHost(host) || activeRef !== PRODUCTION_SUPABASE_PROJECT_REF) {
        throw new Error(
          `[Env Isolation] Production environment must target project ref "${PRODUCTION_SUPABASE_PROJECT_REF}", got "${activeRef || host}".`
        );
      }
    }
    if (pubRef && pubRef !== PRODUCTION_SUPABASE_PROJECT_REF) {
      throw new Error(
        `[Env Isolation] Credential mismatch: public key JWT ref "${pubRef}" does not match production project "${PRODUCTION_SUPABASE_PROJECT_REF}".`
      );
    }
    if (svcRef && svcRef !== PRODUCTION_SUPABASE_PROJECT_REF) {
      throw new Error(
        `[Env Isolation] Credential mismatch: SUPABASE_SERVICE_ROLE_KEY JWT ref "${svcRef}" does not match production project "${PRODUCTION_SUPABASE_PROJECT_REF}".`
      );
    }
  }

  return {
    arthaxEnv,
    supabaseUrl: activeUrl,
    projectRef: activeRef,
    isBuildPhase,
    isUnitTest,
  };
}

/**
 * Asserts the runtime environment is safe and non-production for local/test scripts.
 */
export function assertNonProductionTarget(
  rawUrl: string | undefined | null,
  label: string = "Target URL",
  env: EnvSource = process.env
): void {
  const clean = normalizeString(rawUrl);
  if (!clean) {
    throw new Error(`[Env Isolation] ${label} is required and cannot be empty.`);
  }
  const parsed = parseUrlOrigin(clean, label);
  const host = parsed.hostname.toLowerCase();
  const ref = extractSupabaseProjectRef(clean);
  if (ref === PRODUCTION_SUPABASE_PROJECT_REF || PRODUCTION_APP_HOSTS.has(host)) {
    throw new Error(
      `[Env Isolation] Refusing ${label} targeting production (${host}).`
    );
  }
  const activeUrl = normalizeString(env.NEXT_PUBLIC_SUPABASE_URL) || normalizeString(env.SUPABASE_URL);
  if (activeUrl) {
    const activeParsed = parseUrlOrigin(activeUrl, "NEXT_PUBLIC_SUPABASE_URL");
    if (
      activeParsed.origin === parsed.origin &&
      normalizeString(env.CONFIRM_DISTINCT_STAGING_PROJECT) !== "YES"
    ) {
      throw new Error(
        `[Env Isolation] ${label} matches NEXT_PUBLIC_SUPABASE_URL without CONFIRM_DISTINCT_STAGING_PROJECT=YES.`
      );
    }
  }
}
