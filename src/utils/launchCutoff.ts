/**
 * Live Launch Cutoff Guard (2027-01-01)
 *
 * Ensures that in live/dev/production operation, email scanners, statement/CAS
 * parsers, trade syncs, and transaction ingestion never fetch or store records
 * dated before the January 1, 2027 launch date.
 */

export const LAUNCH_CUTOFF_DATE = "2027-01-01";
export const LAUNCH_CUTOFF_GMAIL_DATE = "2027/01/01";
export const LAUNCH_CUTOFF_IST_ISO = "2027-01-01T00:00:00+05:30";

/**
 * Active in production, preview, and local development.
 * Skipped in automated unit/E2E test runtimes unless ENFORCE_LAUNCH_CUTOFF=1.
 */
export function isLaunchCutoffActive(): boolean {
  const explicit = (process.env.ENFORCE_LAUNCH_CUTOFF || "").trim();
  if (explicit === "1") return true;
  if (explicit === "0") return false;

  const isTestEnv =
    process.env.NODE_ENV === "test" ||
    Boolean(process.env.VITEST) ||
    process.env.E2E_TEST_MODE === "1" ||
    process.env.ARTHAX_ENV === "test";

  return !isTestEnv;
}

/**
 * Extracts a normalized YYYY-MM-DD date string (in IST for timestamps) when possible.
 */
export function extractIsoDatePrefix(value: string | Date | null | undefined): string | null {
  if (!value) return null;
  if (value instanceof Date) {
    if (!Number.isFinite(value.getTime())) return null;
    return new Intl.DateTimeFormat("en-CA", {
      timeZone: "Asia/Kolkata",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    }).format(value);
  }

  const raw = String(value).trim();
  if (!raw) return null;

  const directMatch = raw.match(/^(\d{4})[-/](\d{2})[-/](\d{2})(?:$|T|\s)/);
  if (directMatch && !/[zZ]$|[+-]\d{2}:?\d{2}$/.test(raw)) {
    return `${directMatch[1]}-${directMatch[2]}-${directMatch[3]}`;
  }

  const parsedMs = Date.parse(raw);
  if (Number.isFinite(parsedMs)) {
    return new Intl.DateTimeFormat("en-CA", {
      timeZone: "Asia/Kolkata",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    }).format(new Date(parsedMs));
  }

  if (directMatch) {
    return `${directMatch[1]}-${directMatch[2]}-${directMatch[3]}`;
  }

  return null;
}

/**
 * Returns true if the given date/timestamp falls strictly before 2027-01-01 (when active).
 */
export function isBeforeLaunchCutoff(value: string | Date | null | undefined): boolean {
  if (!isLaunchCutoffActive()) return false;
  const isoDate = extractIsoDatePrefix(value);
  if (!isoDate) return false;
  return isoDate < LAUNCH_CUTOFF_DATE;
}

/**
 * Clamps a Date to at least 2027-01-01 00:00:00 IST when launch cutoff is active.
 */
export function clampDateToLaunchCutoff(date: Date): Date {
  if (!isLaunchCutoffActive()) return date;
  const cutoffMs = Date.parse(LAUNCH_CUTOFF_IST_ISO);
  if (!Number.isFinite(date.getTime()) || date.getTime() < cutoffMs) {
    return new Date(cutoffMs);
  }
  return date;
}

/**
 * Clamps a YYYY-MM-DD or YYYY/MM/DD date string to at least 2027-01-01 when active.
 */
export function clampDateStringToLaunchCutoff(dateStr: string): string {
  if (!isLaunchCutoffActive()) return dateStr;
  const usesSlash = dateStr.includes("/");
  const iso = extractIsoDatePrefix(dateStr);
  if (!iso || iso < LAUNCH_CUTOFF_DATE) {
    return usesSlash ? LAUNCH_CUTOFF_GMAIL_DATE : LAUNCH_CUTOFF_DATE;
  }
  return dateStr;
}

/**
 * Filters out records dated strictly before 2027-01-01 when launch cutoff is active.
 */
export function filterRowsFromLaunchCutoff<T>(
  rows: T[],
  getDate: (row: T) => string | Date | null | undefined
): { kept: T[]; skippedCount: number } {
  if (!isLaunchCutoffActive() || rows.length === 0) {
    return { kept: rows, skippedCount: 0 };
  }
  const kept: T[] = [];
  let skippedCount = 0;
  for (const row of rows) {
    if (isBeforeLaunchCutoff(getDate(row))) {
      skippedCount += 1;
    } else {
      kept.push(row);
    }
  }
  return { kept, skippedCount };
}
