/**
 * Month Stepper & Boundary Utilities
 * Ensures no navigation into future months and prevents going back to months where no data exists.
 */

export function getLocalDateString(date: Date = new Date(), timezone: string = "Asia/Kolkata"): string {
  try {
    return new Intl.DateTimeFormat("en-CA", {
      timeZone: timezone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    }).format(date);
  } catch {
    const y = date.getFullYear();
    const m = String(date.getMonth() + 1).padStart(2, "0");
    const d = String(date.getDate()).padStart(2, "0");
    return `${y}-${m}-${d}`;
  }
}

export function getCurrentMonthYear(date: Date = new Date()): string {
  return getLocalDateString(date, "Asia/Kolkata").slice(0, 7);
}

/**
 * Computes ISO month boundaries (`start` inclusive YYYY-MM-01, `end` inclusive YYYY-MM-DD,
 * `nextMonthStart` exclusive YYYY-MM-01) cleanly in UTC calendar math.
 */
export function getMonthDateRange(monthYear: string): {
  start: string;
  end: string;
  nextMonthStart: string;
  lastDay: number;
} {
  const [yStr, mStr] = (monthYear || getCurrentMonthYear()).split("-");
  const y = Number(yStr);
  const m = Number(mStr);
  const lastDay = new Date(Date.UTC(y, m, 0)).getUTCDate();
  const nextY = m === 12 ? y + 1 : y;
  const nextM = m === 12 ? 1 : m + 1;
  return {
    start: `${yStr}-${mStr}-01`,
    end: `${yStr}-${mStr}-${String(lastDay).padStart(2, "0")}`,
    nextMonthStart: `${nextY}-${String(nextM).padStart(2, "0")}-01`,
    lastDay,
  };
}

export function formatMonthDisplay(monthYear: string): string {
  if (!monthYear || !monthYear.includes("-")) {
    return formatMonthDisplay(getCurrentMonthYear());
  }
  const [yearStr, monthStr] = monthYear.split("-");
  const year = parseInt(yearStr, 10);
  const month = parseInt(monthStr, 10) - 1;
  if (isNaN(year) || isNaN(month) || month < 0 || month > 11) {
    return formatMonthDisplay(getCurrentMonthYear());
  }
  const date = new Date(Date.UTC(year, month, 1));
  return new Intl.DateTimeFormat("en-IN", {
    timeZone: "UTC",
    month: "long",
    year: "numeric",
  }).format(date);
}

/**
 * Unified IST/UTC-safe date formatter across all UI tabs.
 * Date-only YYYY-MM-DD strings format in UTC so midnight IST never shifts the calendar day.
 */
export function formatDisplayDate(
  dateInput: string | Date | null | undefined,
  options?: { includeYear?: boolean; weekday?: boolean; timeZone?: string }
): string {
  if (!dateInput) return "—";
  const includeYear = options?.includeYear ?? true;
  const rawStr = typeof dateInput === "string" ? dateInput.trim() : "";
  const isDateOnly = /^\d{4}-\d{2}-\d{2}$/.test(rawStr);
  const d =
    dateInput instanceof Date
      ? dateInput
      : new Date(isDateOnly ? `${rawStr}T00:00:00Z` : rawStr);
  if (Number.isNaN(d.getTime())) return rawStr || "—";

  const timeZone = isDateOnly ? "UTC" : options?.timeZone || "Asia/Kolkata";
  return new Intl.DateTimeFormat("en-IN", {
    timeZone,
    ...(options?.weekday ? { weekday: "short" as const } : {}),
    day: "numeric",
    month: "short",
    ...(includeYear ? { year: "numeric" as const } : {}),
  }).format(d);
}

/**
 * Formats a timestamp in IST ("en-IN", Asia/Kolkata) for activity & sync stamps.
 */
export function formatDisplayTime(dateInput: string | Date | number | null | undefined): string {
  if (dateInput === null || dateInput === undefined) return "—";
  const d = dateInput instanceof Date ? dateInput : new Date(dateInput);
  if (Number.isNaN(d.getTime())) return "—";
  return new Intl.DateTimeFormat("en-IN", {
    timeZone: "Asia/Kolkata",
    hour: "2-digit",
    minute: "2-digit",
    hour12: true,
  }).format(d);
}

/**
 * Formats a date+time timestamp in IST ("en-IN", Asia/Kolkata).
 */
export function formatDisplayDateTime(dateInput: string | Date | number | null | undefined): string {
  if (dateInput === null || dateInput === undefined) return "—";
  const d = dateInput instanceof Date ? dateInput : new Date(dateInput);
  if (Number.isNaN(d.getTime())) return "—";
  return new Intl.DateTimeFormat("en-IN", {
    timeZone: "Asia/Kolkata",
    day: "numeric",
    month: "short",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    hour12: true,
  }).format(d);
}

/**
 * Formats month chart labels consistently in IST ("en-IN").
 */
export function formatChartMonthLabels(date: Date): { short: string; long: string } {
  return {
    short: new Intl.DateTimeFormat("en-IN", { timeZone: "Asia/Kolkata", month: "short" }).format(date),
    long: new Intl.DateTimeFormat("en-IN", {
      timeZone: "Asia/Kolkata",
      month: "long",
      year: "numeric",
    }).format(date),
  };
}

/**
 * Formats a human-readable "Last updated ..." stamp for stale/cached data banners.
 */
export function formatLastUpdatedStamp(timestamp: number | string | Date | null | undefined): string | null {
  if (timestamp === null || timestamp === undefined) return null;
  const d = timestamp instanceof Date ? timestamp : new Date(timestamp);
  if (Number.isNaN(d.getTime())) return null;
  const todayIst = getLocalDateString(new Date(), "Asia/Kolkata");
  const stampIst = getLocalDateString(d, "Asia/Kolkata");
  if (todayIst === stampIst) {
    return `Last updated ${formatDisplayTime(d)}`;
  }
  return `Last updated ${formatDisplayDate(d, { includeYear: false })}, ${formatDisplayTime(d)}`;
}

export function getEarliestDataMonth(
  dataDates: (string | null | undefined)[],
  currentMonthYear: string = getCurrentMonthYear()
): string {
  const validMonths = dataDates
    .map((d) => (d ? d.slice(0, 7) : null))
    .filter((m): m is string => Boolean(m && /^\d{4}-\d{2}$/.test(m)));

  if (validMonths.length === 0) {
    return currentMonthYear;
  }

  validMonths.sort();
  const earliest = validMonths[0];
  return earliest < currentMonthYear ? earliest : currentMonthYear;
}

export function computeNextMonth(monthYear: string, currentMonthYear: string = getCurrentMonthYear()): string {
  if (!monthYear || monthYear >= currentMonthYear) {
    return currentMonthYear;
  }
  const [yearStr, monthStr] = monthYear.split("-");
  let year = parseInt(yearStr, 10);
  let month = parseInt(monthStr, 10) - 1;
  if (isNaN(year) || isNaN(month)) {
    return currentMonthYear;
  }
  month += 1;
  if (month > 11) {
    month = 0;
    year += 1;
  }
  const next = `${year}-${String(month + 1).padStart(2, "0")}`;
  return next <= currentMonthYear ? next : currentMonthYear;
}

export function computePrevMonth(monthYear: string, earliestMonthYear: string): string {
  if (!monthYear || monthYear <= earliestMonthYear) {
    return earliestMonthYear;
  }
  const [yearStr, monthStr] = monthYear.split("-");
  let year = parseInt(yearStr, 10);
  let month = parseInt(monthStr, 10) - 1;
  if (isNaN(year) || isNaN(month)) {
    return earliestMonthYear;
  }
  month -= 1;
  if (month < 0) {
    month = 11;
    year -= 1;
  }
  const prev = `${year}-${String(month + 1).padStart(2, "0")}`;
  return prev >= earliestMonthYear ? prev : earliestMonthYear;
}
