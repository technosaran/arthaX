import { createClient, SupabaseClient } from "@supabase/supabase-js";
import { validateEnvironmentIsolation } from "@/utils/envIsolation";

const MAX_CONCURRENT_SUPABASE_REQUESTS = 32;
const MAX_QUEUED_SUPABASE_REQUESTS = 256;
const DEFAULT_QUEUE_TIMEOUT_MS = 10_000;

export interface SupabasePoolOptions {
  maxConcurrent?: number;
  maxQueued?: number;
  queueTimeoutMs?: number;
  retryDelayMs?: number;
  enableInTest?: boolean;
  fetcher?: typeof fetch;
}

interface QueueWaiter {
  grant: () => void;
  cancel: (reason: Error) => void;
}

function isTransientConnectError(err: unknown): boolean {
  const msg =
    err instanceof Error
      ? `${err.message} ${String((err as { cause?: unknown }).cause ?? "")}`
      : String(err ?? "");
  return /UND_ERR_CONNECT_TIMEOUT|ConnectTimeoutError|ECONNRESET|ETIMEDOUT|fetch failed/i.test(msg);
}

/**
 * Creates a bounded concurrency + bounded queue + queue-timeout + AbortSignal-aware fetch wrapper
 * so multi-user bursts reuse warm keep-alive sockets without unbounded memory growth or hung waiters.
 * Only retries idempotent GET/HEAD requests once on transient connection errors.
 */
export function createPooledSupabaseFetch(options: SupabasePoolOptions = {}) {
  const maxConcurrent = Math.max(1, options.maxConcurrent ?? MAX_CONCURRENT_SUPABASE_REQUESTS);
  const maxQueued = Math.max(0, options.maxQueued ?? MAX_QUEUED_SUPABASE_REQUESTS);
  const queueTimeoutMs = Math.max(1, options.queueTimeoutMs ?? DEFAULT_QUEUE_TIMEOUT_MS);
  const retryDelayMs = Math.max(0, options.retryDelayMs ?? 75);
  const enableInTest = Boolean(options.enableInTest);

  let active = 0;
  const queue: QueueWaiter[] = [];

  const releaseSlot = () => {
    active = Math.max(0, active - 1);
    while (queue.length > 0 && active < maxConcurrent) {
      const next = queue.shift();
      if (next) {
        active += 1;
        next.grant();
        break;
      }
    }
  };

  const acquireSlot = (signal?: AbortSignal | null): Promise<void> => {
    if (signal?.aborted) {
      const abortErr =
        signal.reason instanceof Error
          ? signal.reason
          : new DOMException("The operation was aborted.", "AbortError");
      return Promise.reject(abortErr);
    }

    if (active < maxConcurrent) {
      active += 1;
      return Promise.resolve();
    }

    if (queue.length >= maxQueued) {
      return Promise.reject(
        new Error(`Supabase request queue overloaded (${queue.length}/${maxQueued} waiting)`)
      );
    }

    return new Promise<void>((resolve, reject) => {
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | undefined;

      const cleanup = () => {
        if (timer) {
          clearTimeout(timer);
          timer = undefined;
        }
        if (signal) {
          signal.removeEventListener("abort", onAbort);
        }
      };

      const removeFromQueue = () => {
        const idx = queue.indexOf(waiter);
        if (idx !== -1) queue.splice(idx, 1);
      };

      const onAbort = () => {
        if (settled) return;
        settled = true;
        removeFromQueue();
        cleanup();
        const abortErr =
          signal?.reason instanceof Error
            ? signal.reason
            : new DOMException("The operation was aborted.", "AbortError");
        reject(abortErr);
      };

      const waiter: QueueWaiter = {
        grant: () => {
          if (settled) {
            // Defensive guard if granted in the same tick as cancellation
            releaseSlot();
            return;
          }
          settled = true;
          cleanup();
          resolve();
        },
        cancel: (err: Error) => {
          if (settled) return;
          settled = true;
          removeFromQueue();
          cleanup();
          reject(err);
        },
      };

      queue.push(waiter);
      if (signal) {
        signal.addEventListener("abort", onAbort, { once: true });
      }
      timer = setTimeout(() => {
        waiter.cancel(
          new Error(`Supabase request queue wait timed out after ${queueTimeoutMs}ms`)
        );
      }, queueTimeoutMs);
    });
  };

  const pooledFetch: typeof fetch = async (input, init) => {
    const baseFetch = options.fetcher || globalThis.fetch;
    const isTest = process.env.NODE_ENV === "test" || Boolean(process.env.VITEST);
    if (isTest && !enableInTest) {
      return baseFetch(input, init);
    }

    const signal = init?.signal ?? (input instanceof Request ? input.signal : undefined);
    const method = (init?.method || (input instanceof Request ? input.method : "GET")).toUpperCase();
    const canRetry = method === "GET" || method === "HEAD";

    await acquireSlot(signal);
    try {
      return await baseFetch(input, init);
    } catch (err) {
      if (canRetry && isTransientConnectError(err) && !signal?.aborted) {
        if (retryDelayMs > 0) {
          await new Promise((r) => setTimeout(r, retryDelayMs));
        }
        if (signal?.aborted) {
          throw err;
        }
        return await baseFetch(input, init);
      }
      throw err;
    } finally {
      releaseSlot();
    }
  };

  const getStats = () => ({
    active,
    queued: queue.length,
    maxConcurrent,
    maxQueued,
    queueTimeoutMs,
  });

  return { fetch: pooledFetch, getStats };
}

const defaultPool = createPooledSupabaseFetch();
export const pooledSupabaseFetch = defaultPool.fetch;

export function getSupabasePoolStats() {
  return defaultPool.getStats();
}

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
