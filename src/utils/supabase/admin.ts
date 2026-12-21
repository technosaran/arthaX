import { createClient, SupabaseClient } from "@supabase/supabase-js";
import { validateEnvironmentIsolation } from "@/utils/envIsolation";

const MAX_CONCURRENT_SUPABASE_REQUESTS = 32;
let activeSupabaseRequests = 0;
const supabaseQueue: Array<() => void> = [];

function acquireSupabaseSlot(): Promise<void> {
  if (activeSupabaseRequests < MAX_CONCURRENT_SUPABASE_REQUESTS) {
    activeSupabaseRequests += 1;
    return Promise.resolve();
  }
  return new Promise<void>((resolve) => {
    supabaseQueue.push(() => {
      activeSupabaseRequests += 1;
      resolve();
    });
  });
}

function releaseSupabaseSlot(): void {
  activeSupabaseRequests = Math.max(0, activeSupabaseRequests - 1);
  const next = supabaseQueue.shift();
  if (next) next();
}

function isTransientConnectError(err: unknown): boolean {
  const msg = err instanceof Error ? `${err.message} ${String((err as { cause?: unknown }).cause ?? "")}` : String(err ?? "");
  return /UND_ERR_CONNECT_TIMEOUT|ConnectTimeoutError|ECONNRESET|ETIMEDOUT|fetch failed/i.test(msg);
}

/**
 * Bounds concurrent PostgREST TLS handshakes so multi-user bursts reuse warm keep-alive
 * sockets instead of triggering OS/NAT SYN backlog timeouts (UND_ERR_CONNECT_TIMEOUT).
 * Retries idempotent GET/HEAD requests at most once on transient connect timeouts.
 */
const pooledSupabaseFetch: typeof fetch = async (input, init) => {
  const isTest = process.env.NODE_ENV === "test" || Boolean(process.env.VITEST);
  if (isTest) {
    return globalThis.fetch(input, init);
  }
  const method = (init?.method || (input instanceof Request ? input.method : "GET")).toUpperCase();
  const canRetry = method === "GET" || method === "HEAD";

  await acquireSupabaseSlot();
  try {
    return await globalThis.fetch(input, init);
  } catch (err) {
    if (canRetry && isTransientConnectError(err) && !init?.signal?.aborted) {
      await new Promise((r) => setTimeout(r, 75));
      return await globalThis.fetch(input, init);
    }
    throw err;
  } finally {
    releaseSupabaseSlot();
  }
};

function resolveSupabaseAdminConfig() {
  const isTest = process.env.NODE_ENV === "test" || Boolean(process.env.VITEST);

  const supabaseUrl =
    process.env.NEXT_PUBLIC_SUPABASE_URL ||
    process.env.SUPABASE_URL ||
    (isTest ? "https://example.supabase.co" : "");

  const supabaseServiceKey =
    process.env.SUPABASE_SERVICE_ROLE_KEY ||
    process.env.SUPABASE_SERVICE_KEY ||
    process.env.SUPABASE_SECRET_KEY ||
    (isTest
      ? process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY ||
        process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY ||
        "test-dummy-service-role-key"
      : "");

  return { supabaseUrl, supabaseServiceKey, isTest };
}

let cachedClient: SupabaseClient | null = null;
let cachedConfigSignature = "";

/**
 * Lazily creates the server-side Supabase admin client on first runtime access
 * so build-time module evaluation (e.g. `next build`) succeeds without live env vars.
 */
export function getSupabaseAdmin(): SupabaseClient {
  const { supabaseUrl, supabaseServiceKey, isTest } = resolveSupabaseAdminConfig();
  if (!supabaseUrl || !supabaseServiceKey) {
    throw new Error(
      isTest
        ? "[Supabase Admin] NEXT_PUBLIC_SUPABASE_URL and a Supabase API key are required at runtime."
        : "[Supabase Admin] NEXT_PUBLIC_SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY are required in non-test environments."
    );
  }

  validateEnvironmentIsolation({
    context: "server",
    requireSupabaseConfig: !isTest,
  });

  const sig = `${supabaseUrl}::${supabaseServiceKey}`;
  if (cachedClient && cachedConfigSignature === sig) {
    return cachedClient;
  }

  cachedClient = createClient(supabaseUrl, supabaseServiceKey, {
    auth: {
      persistSession: false,
      autoRefreshToken: false,
    },
    global: {
      fetch: pooledSupabaseFetch,
    },
  });
  cachedConfigSignature = sig;
  return cachedClient;
}

/**
 * Server-side Supabase client with elevated service privileges for automated webhooks and background jobs.
 * Bypasses RLS when SUPABASE_SERVICE_ROLE_KEY is provided in environment variables.
 */
export const supabaseAdmin: SupabaseClient = new Proxy({} as SupabaseClient, {
  get(_target, prop, receiver) {
    const client = getSupabaseAdmin();
    const value = Reflect.get(client, prop, receiver);
    return typeof value === "function" ? value.bind(client) : value;
  },
});
