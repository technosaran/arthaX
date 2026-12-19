/**
 * Shared client-side API response helpers.
 * Prevents unguarded `res.json()` crashes on non-JSON 502/504 responses and
 * avoids `"[object Object]"` errors when endpoints return structured `{ error: { code, message } }`.
 */

export async function readJsonSafe<T = Record<string, unknown>>(res: Response): Promise<T | null> {
  try {
    return (await res.json()) as T;
  } catch {
    return null;
  }
}

export function extractApiErrorMessage(payload: unknown, fallback: string): string {
  if (!payload || typeof payload !== "object") {
    return fallback;
  }
  const obj = payload as Record<string, unknown>;
  const err = obj.error;
  if (typeof err === "string" && err.trim()) {
    return err.trim();
  }
  if (err && typeof err === "object") {
    const msg = (err as Record<string, unknown>).message;
    if (typeof msg === "string" && msg.trim()) {
      return msg.trim();
    }
  }
  if (typeof obj.message === "string" && obj.message.trim()) {
    return obj.message.trim();
  }
  if (typeof obj.detail === "string" && obj.detail.trim()) {
    return obj.detail.trim();
  }
  return fallback;
}

const TRANSIENT_FETCH_RE = /failed to fetch|fetch failed|networkerror|load failed|network request failed|err_http2|err_connection|err_network/i;

export function isTransientFetchError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err ?? "");
  return TRANSIENT_FETCH_RE.test(msg);
}

/**
 * Executes `fetch` with `credentials: "same-origin"`, `cache: "no-store"`, and a single
 * retry on transport-level network errors (e.g. stale HTTP/2 sockets after deploy cutover).
 */
export async function fetchWithNetworkRetry(
  input: RequestInfo | URL,
  init?: RequestInit,
  retries: number = 1
): Promise<Response> {
  const reqInit: RequestInit = {
    credentials: "same-origin",
    cache: "no-store",
    ...init,
  };

  let lastErr: unknown;
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      return await fetch(input, reqInit);
    } catch (err) {
      lastErr = err;
      if (attempt >= retries || !isTransientFetchError(err)) {
        throw err;
      }
      const isTestEnv = typeof process !== "undefined" && (process.env.NODE_ENV === "test" || Boolean(process.env.VITEST));
      if (!isTestEnv) {
        await new Promise((r) => setTimeout(r, 350));
      }
    }
  }
  throw lastErr;
}

/**
 * Fetches all cursor-paginated transaction rows of a given type ("expense" | "income")
 * from the authenticated BFF `/api/v1/transactions` endpoint without row truncation.
 */
export async function fetchAllTransactionsByType<T = Record<string, unknown>>(
  type: "expense" | "income",
  options?: { maxPages?: number }
): Promise<{ ok: true; data: T[] } | { ok: false; error: string }> {
  const maxPages = options?.maxPages ?? 50;
  const collected: T[] = [];
  let cursor: string | null = null;
  let pageCount = 0;

  while (pageCount < maxPages) {
    const qs = new URLSearchParams({ type, limit: "100" });
    if (cursor) qs.set("cursor", cursor);

    const res = await fetchWithNetworkRetry(`/api/v1/transactions?${qs.toString()}`);
    const json = await readJsonSafe<{
      success?: boolean;
      data?: T[];
      meta?: { nextCursor?: string | null };
    }>(res);

    if (!res.ok || !json?.success || !Array.isArray(json.data)) {
      return {
        ok: false,
        error: extractApiErrorMessage(json, `Failed to load ${type} records.`),
      };
    }

    collected.push(...json.data);
    const nextCursor = json.meta?.nextCursor || null;
    if (!nextCursor || nextCursor === cursor || json.data.length === 0) {
      break;
    }
    cursor = nextCursor;
    pageCount += 1;
  }

  return { ok: true, data: collected };
}

/**
 * Fetches all cursor-paginated transfer rows from the authenticated BFF `/api/v1/transfers`
 * endpoint without truncating histories beyond 200 entries.
 */
export async function fetchAllTransfers<T = Record<string, unknown>>(
  options?: { maxPages?: number }
): Promise<{ ok: true; data: T[] } | { ok: false; error: string }> {
  const maxPages = options?.maxPages ?? 50;
  const collected: T[] = [];
  let cursor: string | null = null;
  let pageCount = 0;

  while (pageCount < maxPages) {
    const qs = new URLSearchParams({ limit: "200" });
    if (cursor) qs.set("cursor", cursor);

    const res = await fetchWithNetworkRetry(`/api/v1/transfers?${qs.toString()}`);
    const json = await readJsonSafe<{
      success?: boolean;
      data?: { transfers?: T[] };
      meta?: { nextCursor?: string | null };
    }>(res);

    const rows = json?.data?.transfers;
    if (!res.ok || !json?.success || !Array.isArray(rows)) {
      return {
        ok: false,
        error: extractApiErrorMessage(json, "Failed to load transfer records."),
      };
    }

    collected.push(...rows);
    const nextCursor = json.meta?.nextCursor || null;
    if (!nextCursor || nextCursor === cursor || rows.length === 0) {
      break;
    }
    cursor = nextCursor;
    pageCount += 1;
  }

  return { ok: true, data: collected };
}
