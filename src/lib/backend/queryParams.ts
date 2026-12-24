export const UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isValidUuid(value: string | null | undefined): value is string {
  return Boolean(value && UUID_REGEX.test(value.trim()));
}

/**
 * Safely parses an integer query parameter within [min, max], returning `fallback`
 * whenever the input is missing, non-numeric, or non-finite (preventing NaN ranges).
 */
export function parseIntParam(
  raw: string | null | undefined,
  fallback: number,
  min: number,
  max: number
): number {
  if (!raw || !raw.trim()) return fallback;
  const parsed = Number.parseInt(raw.trim(), 10);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(Math.max(parsed, min), max);
}

/**
 * Validates and parses a YYYY-MM month query parameter (months 01..12).
 */
export function parseMonthParam(
  raw: string | null | undefined
): { valid: boolean; value: string | null } {
  if (!raw || !raw.trim()) return { valid: true, value: null };
  const trimmed = raw.trim();
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(trimmed)) {
    return { valid: false, value: null };
  }
  return { valid: true, value: trimmed };
}

/**
 * Computes inclusive start/end and exclusive next-month start ISO date bounds for YYYY-MM.
 */
export function getMonthBounds(monthStr: string): {
  start: string;
  end: string;
  nextMonthStart: string;
  lastDay: number;
} {
  const [yearStr, monthNumStr] = monthStr.split("-");
  const year = Number.parseInt(yearStr, 10);
  const month = Number.parseInt(monthNumStr, 10);
  const lastDay = new Date(year, month, 0).getDate();
  const start = `${monthStr}-01`;
  const end = `${monthStr}-${String(lastDay).padStart(2, "0")}`;
  const nextMonthStart =
    month === 12
      ? `${year + 1}-01-01`
      : `${year}-${String(month + 1).padStart(2, "0")}-01`;

  return { start, end, nextMonthStart, lastDay };
}

export interface SupabasePagedResult<T> {
  data: T[] | null;
  error: { code?: string | null; message: string } | null;
  pagination?: {
    pagesFetched: number;
    rowsFetched: number;
    exhaustedLimit: boolean;
  };
}

export interface FetchPagedRowsOptions {
  pageSize?: number;
  maxPages?: number;
  overlap?: number;
}

/**
 * Fetches all rows across PostgREST row limits via overlapping `.range(from, to)` paging,
 * deduplicating rows by `id` across concurrent inserts, rewinding if concurrent deletions shift
 * rows past the boundary overlap, and failing loudly when `maxPages * pageSize` is exceeded.
 * Falls back cleanly to a single awaited query when running under minimal unit-test mocks without `.range()`.
 */
export async function fetchAllPagedRows<T>(
  buildQuery: () => unknown,
  pageSizeOrOptions: number | FetchPagedRowsOptions = 1000,
  legacyMaxPages: number = 25
): Promise<SupabasePagedResult<T>> {
  const opts: FetchPagedRowsOptions =
    typeof pageSizeOrOptions === "number"
      ? { pageSize: pageSizeOrOptions, maxPages: legacyMaxPages }
      : pageSizeOrOptions;

  const pageSize = Math.max(1, opts.pageSize ?? 1000);
  const maxPages = Math.max(1, opts.maxPages ?? 25);
  const overlapSize = pageSize > 1 ? Math.min(Math.max(0, opts.overlap ?? 10), pageSize - 1) : 0;
  const maxRows = pageSize * maxPages;
  const effectiveStep = Math.max(1, pageSize - overlapSize);
  const maxIterations = Math.ceil(maxRows / effectiveStep) + 5;

  const probe = buildQuery() as {
    range?: (from: number, to: number) => PromiseLike<SupabasePagedResult<T>>;
  } & PromiseLike<SupabasePagedResult<T>>;

  if (typeof probe.range !== "function") {
    return await probe;
  }

  const allRows: T[] = [];
  const seenIds = new Set<string>();
  let lastPageTailIds: string[] = [];
  let offset = 0;
  let iterations = 0;
  let backfillRetries = 0;

  while (iterations < maxIterations) {
    const q = buildQuery() as {
      range: (from: number, to: number) => PromiseLike<SupabasePagedResult<T>>;
    };
    const effectiveOverlap = offset > 0 ? Math.min(overlapSize, offset) : 0;
    const from = offset - effectiveOverlap;
    const to = from + pageSize - 1;
    const { data, error } = await q.range(from, to);

    if (error) {
      return { data: null, error };
    }

    const batch = Array.isArray(data) ? data : [];

    // Continuity check across overlap windows to protect against concurrent deletes skipping rows
    if (effectiveOverlap > 0 && batch.length > 0 && lastPageTailIds.length > 0) {
      const batchIdSet = new Set<string>();
      for (const row of batch) {
        if (row && typeof row === "object" && "id" in row) {
          const idVal = (row as { id?: unknown }).id;
          if (idVal !== undefined && idVal !== null) {
            batchIdSet.add(String(idVal));
          }
        }
      }
      if (batchIdSet.size > 0) {
        const hasOverlapAnchor =
          lastPageTailIds.some((id) => batchIdSet.has(id)) ||
          (backfillRetries > 0 && Array.from(batchIdSet).some((id) => seenIds.has(id)));
        if (!hasOverlapAnchor) {
          if (backfillRetries < 3 && offset > 0) {
            backfillRetries += 1;
            offset = Math.max(0, offset - pageSize);
            iterations += 1;
            continue;
          }
          return {
            data: null,
            error: {
              code: "PAGINATION_CONCURRENCY_ERROR",
              message: "Concurrent deletions shifted rows beyond safe pagination overlap; retry request.",
            },
          };
        }
        backfillRetries = 0;
      }
    }

    for (const row of batch) {
      if (row && typeof row === "object" && "id" in row) {
        const rawId = (row as { id?: unknown }).id;
        if (rawId !== undefined && rawId !== null) {
          const key = String(rawId);
          if (seenIds.has(key)) {
            continue;
          }
          seenIds.add(key);
        }
      }
      allRows.push(row);
      if (allRows.length > maxRows) {
        return {
          data: null,
          error: {
            code: "PAGINATION_LIMIT_EXCEEDED",
            message: `Dataset exceeds maximum pagination limit (${maxRows} rows).`,
          },
          pagination: {
            pagesFetched: iterations + 1,
            rowsFetched: allRows.length,
            exhaustedLimit: true,
          },
        };
      }
    }

    if (batch.length < pageSize) {
      return {
        data: allRows,
        error: null,
        pagination: {
          pagesFetched: iterations + 1,
          rowsFetched: allRows.length,
          exhaustedLimit: false,
        },
      };
    }

    // Track tail IDs for continuity verification on next window
    if (overlapSize > 0) {
      const tailSlice = batch.slice(-overlapSize);
      lastPageTailIds = tailSlice
        .map((row) =>
          row && typeof row === "object" && "id" in row && (row as { id?: unknown }).id != null
            ? String((row as { id?: unknown }).id)
            : null
        )
        .filter((v): v is string => v !== null);
    }

    offset = from + batch.length;
    iterations += 1;
  }

  return {
    data: null,
    error: {
      code: "PAGINATION_LIMIT_EXCEEDED",
      message: `Dataset exceeds maximum pagination pages (${maxPages}).`,
    },
    pagination: {
      pagesFetched: iterations,
      rowsFetched: allRows.length,
      exhaustedLimit: true,
    },
  };
}
