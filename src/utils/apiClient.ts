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
      const isAborted =
        Boolean(reqInit.signal?.aborted) ||
        (err instanceof DOMException && err.name === "AbortError");
      if (isAborted || attempt >= retries || !isTransientFetchError(err)) {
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

export interface PaginatedTransactionsOptions {
  type: "expense" | "income" | "all";
  limit?: number;
  cursor?: string | null;
  month?: string | null;
  category?: string | null;
  search?: string | null;
  accountId?: string | null;
  signal?: AbortSignal;
}

export interface PaginatedTransactionsResult<T> {
  ok: true;
  data: T[];
  nextCursor: string | null;
  total?: number;
  earliestMonth?: string | null;
}

/**
 * Fetches a single cursor-paginated page of transactions from `/api/v1/transactions`.
 */
export async function fetchTransactionsPage<T = Record<string, unknown>>(
  options: PaginatedTransactionsOptions
): Promise<PaginatedTransactionsResult<T> | { ok: false; error: string }> {
  const qs = new URLSearchParams({
    type: options.type,
    limit: String(Math.min(100, Math.max(1, options.limit ?? 100))),
  });
  if (options.cursor) qs.set("cursor", options.cursor);
  if (options.month) qs.set("month", options.month);
  if (options.category && options.category !== "all") qs.set("category", options.category);
  if (options.search?.trim()) qs.set("search", options.search.trim());
  if (options.accountId) qs.set("account_id", options.accountId);

  const res = await fetchWithNetworkRetry(
    `/api/v1/transactions?${qs.toString()}`,
    options.signal ? { signal: options.signal } : undefined
  );
  const json = await readJsonSafe<{
    success?: boolean;
    data?: T[];
    meta?: { nextCursor?: string | null; total?: number; earliestMonth?: string | null };
  }>(res);

  if (!res.ok || !json?.success || !Array.isArray(json.data)) {
    return {
      ok: false,
      error: extractApiErrorMessage(json, `Failed to load ${options.type} records.`),
    };
  }

  const earliestMonth =
    json.meta && "earliestMonth" in json.meta ? json.meta.earliestMonth ?? null : undefined;

  return {
    ok: true,
    data: json.data,
    nextCursor: json.meta?.nextCursor || null,
    total: typeof json.meta?.total === "number" ? json.meta.total : undefined,
    ...(earliestMonth !== undefined ? { earliestMonth } : {}),
  };
}

export interface PaginatedTransfersOptions {
  limit?: number;
  cursor?: string | null;
  month?: string | null;
  accountId?: string | null;
  signal?: AbortSignal;
}

/**
 * Fetches a single cursor-paginated page of transfers from `/api/v1/transfers`.
 */
export async function fetchTransfersPage<T = Record<string, unknown>>(
  options?: PaginatedTransfersOptions
): Promise<
  | { ok: true; data: T[]; nextCursor: string | null; earliestMonth?: string | null }
  | { ok: false; error: string }
> {
  const qs = new URLSearchParams({
    limit: String(Math.min(200, Math.max(1, options?.limit ?? 100))),
  });
  if (options?.cursor) qs.set("cursor", options.cursor);
  if (options?.month) qs.set("month", options.month);
  if (options?.accountId) qs.set("account_id", options.accountId);

  const res = await fetchWithNetworkRetry(
    `/api/v1/transfers?${qs.toString()}`,
    options?.signal ? { signal: options.signal } : undefined
  );
  const json = await readJsonSafe<{
    success?: boolean;
    data?: { transfers?: T[] };
    meta?: { nextCursor?: string | null; earliestMonth?: string | null };
  }>(res);

  const rows = json?.data?.transfers;
  if (!res.ok || !json?.success || !Array.isArray(rows)) {
    return {
      ok: false,
      error: extractApiErrorMessage(json, "Failed to load transfer records."),
    };
  }

  const earliestMonth =
    json.meta && "earliestMonth" in json.meta ? json.meta.earliestMonth ?? null : undefined;

  return {
    ok: true,
    data: rows,
    nextCursor: json.meta?.nextCursor || null,
    ...(earliestMonth !== undefined ? { earliestMonth } : {}),
  };
}

/**
 * Fetches all cursor-paginated transaction rows of a given type ("expense" | "income")
 * from the authenticated BFF `/api/v1/transactions` endpoint without row truncation.
 */
export async function fetchAllTransactionsByType<T = Record<string, unknown>>(
  type: "expense" | "income",
  options?: { maxPages?: number; signal?: AbortSignal }
): Promise<{ ok: true; data: T[] } | { ok: false; error: string }> {
  const maxPages = options?.maxPages ?? 50;
  const collected: T[] = [];
  let cursor: string | null = null;
  let pageCount = 0;

  while (pageCount < maxPages) {
    const qs = new URLSearchParams({ type, limit: "100" });
    if (cursor) qs.set("cursor", cursor);

    const res = await fetchWithNetworkRetry(
      `/api/v1/transactions?${qs.toString()}`,
      options?.signal ? { signal: options.signal } : undefined
    );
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
  options?: { maxPages?: number; signal?: AbortSignal }
): Promise<{ ok: true; data: T[] } | { ok: false; error: string }> {
  const maxPages = options?.maxPages ?? 50;
  const collected: T[] = [];
  let cursor: string | null = null;
  let pageCount = 0;

  while (pageCount < maxPages) {
    const qs = new URLSearchParams({ limit: "200" });
    if (cursor) qs.set("cursor", cursor);

    const res = await fetchWithNetworkRetry(
    `/api/v1/transfers?${qs.toString()}`,
    options?.signal ? { signal: options.signal } : undefined
  );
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
