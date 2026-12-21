import { parseCleanNumber, roundMoney, subMoney } from "@/utils/money";

export interface CreditCardAccountLike {
  name?: string | null;
  type?: string | null;
  classification?: "asset" | "liability" | string | null;
  balance?: number | string | null;
  credit_limit?: number | string | null;
  billing_cycle_day?: number | string | null;
  payment_due_day?: number | string | null;
  reward_points?: number | string | null;
  apr_pct?: number | string | null;
  min_due_pct?: number | string | null;
  min_due_floor?: number | string | null;
  annual_fee?: number | string | null;
  late_fee?: number | string | null;
  fee_waiver_spend?: number | string | null;
  reward_point_value_inr?: number | string | null;
  utilization_alert_pct?: number | string | null;
}

export interface CreditCardMetrics {
  isCreditCard: boolean;
  outstanding: number;
  creditLimit: number | null;
  availableCredit: number | null;
  utilizationPercent: number | null;
  utilizationLevel: "low" | "moderate" | "high" | null;
  billingCycleDay: number | null;
  paymentDueDay: number | null;
  rewardPoints: number | null;
  rewardValueInr: number | null;
  aprPct: number;
  minimumAmountDue: number;
  annualFee: number | null;
  lateFee: number | null;
  feeWaiverSpend: number | null;
  utilizationAlertPct: number;
  utilizationAlertTriggered: boolean;
  nextStatementDate: string | null;
  nextDueDate: string | null;
  daysUntilDue: number | null;
  dueStatus: "due-today" | "due-soon" | "upcoming" | null;
}

function clampDayOfMonth(year: number, monthIndex0: number, targetDay: number): Date {
  const maxDay = new Date(Date.UTC(year, monthIndex0 + 1, 0)).getUTCDate();
  const safeDay = Math.min(Math.max(1, Math.trunc(targetDay)), maxDay);
  return new Date(Date.UTC(year, monthIndex0, safeDay));
}

function toISODateUTC(d: Date): string {
  const y = d.getUTCFullYear();
  const m = String(d.getUTCMonth() + 1).padStart(2, "0");
  const day = String(d.getUTCDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

function getISTTodayParts(now: Date = new Date()): { year: number; monthIndex0: number; day: number } {
  const formatted = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Kolkata",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(now);
  const [y, m, d] = formatted.split("-").map((n) => parseInt(n, 10));
  return { year: y, monthIndex0: m - 1, day: d };
}

function resolveNextOccurrence(dayOfMonth: number, today: { year: number; monthIndex0: number; day: number }): {
  isoDate: string;
  daysAway: number;
} {
  const todayUtc = new Date(Date.UTC(today.year, today.monthIndex0, today.day));
  let candidate = clampDayOfMonth(today.year, today.monthIndex0, dayOfMonth);

  if (candidate.getTime() < todayUtc.getTime()) {
    const nextMonth = today.monthIndex0 + 1;
    const nextYear = today.year + Math.floor(nextMonth / 12);
    const wrappedMonth = nextMonth % 12;
    candidate = clampDayOfMonth(nextYear, wrappedMonth, dayOfMonth);
  }

  const daysAway = Math.round((candidate.getTime() - todayUtc.getTime()) / (24 * 60 * 60 * 1000));
  return {
    isoDate: toISODateUTC(candidate),
    daysAway,
  };
}

export function isCreditCardAccount(account: CreditCardAccountLike): boolean {
  const type = String(account.type || "").toLowerCase();
  const name = String(account.name || "").toLowerCase();
  if (type.includes("credit card") || type === "credit") return true;
  if (account.classification === "liability" && !type.includes("loan") && !name.includes("loan")) {
    return true;
  }
  return name.includes("credit card") || name.includes("credit");
}

function toValidDay(val: unknown): number | null {
  if (val === null || val === undefined || val === "") return null;
  const n = Number(val);
  if (!Number.isInteger(n) || n < 1 || n > 31) return null;
  return n;
}

export function computeCreditCardMetrics(
  account: CreditCardAccountLike,
  referenceDate: Date = new Date()
): CreditCardMetrics {
  const isCreditCard = isCreditCardAccount(account);
  // Canonical convention: positive liability balance = debt; negative = overpayment/credit surplus (0 debt)
  const outstanding = Math.max(0, roundMoney(parseCleanNumber(account.balance ?? 0)));

  const rawLimit = parseCleanNumber(account.credit_limit ?? 0);
  const creditLimit = Number.isFinite(rawLimit) && rawLimit > 0 ? roundMoney(rawLimit) : null;

  const availableCredit =
    creditLimit !== null ? Math.max(0, subMoney(creditLimit, outstanding)) : null;
  const utilizationPercent =
    creditLimit !== null ? Math.round((outstanding / creditLimit) * 1000 + Number.EPSILON) / 10 : null;

  let utilizationLevel: "low" | "moderate" | "high" | null = null;
  if (utilizationPercent !== null) {
    if (utilizationPercent > 70) utilizationLevel = "high";
    else if (utilizationPercent > 30) utilizationLevel = "moderate";
    else utilizationLevel = "low";
  }

  const billingCycleDay = toValidDay(account.billing_cycle_day);
  const paymentDueDay = toValidDay(account.payment_due_day);

  const rawPoints = Number(account.reward_points);
  const rewardPoints =
    account.reward_points !== null &&
    account.reward_points !== undefined &&
    account.reward_points !== "" &&
    Number.isFinite(rawPoints) &&
    rawPoints >= 0
      ? Math.round(rawPoints)
      : null;

  const today = getISTTodayParts(referenceDate);

  const nextStatement = billingCycleDay !== null ? resolveNextOccurrence(billingCycleDay, today) : null;
  const nextDue = paymentDueDay !== null ? resolveNextOccurrence(paymentDueDay, today) : null;

  let dueStatus: "due-today" | "due-soon" | "upcoming" | null = null;
  if (nextDue) {
    if (nextDue.daysAway === 0) dueStatus = "due-today";
    else if (nextDue.daysAway <= 5) dueStatus = "due-soon";
    else dueStatus = "upcoming";
  }

  const rawApr = Number(account.apr_pct);
  const aprPct = Number.isFinite(rawApr) && rawApr >= 0 ? rawApr : 42;
  const rawMinDuePct = Number(account.min_due_pct);
  const minDuePct = Number.isFinite(rawMinDuePct) && rawMinDuePct > 0 ? rawMinDuePct : 5;
  const rawMinDueFloor = Number(account.min_due_floor);
  const minDueFloor = Number.isFinite(rawMinDueFloor) && rawMinDueFloor >= 0 ? rawMinDueFloor : 200;
  const minimumAmountDue =
    outstanding > 0
      ? Math.min(outstanding, Math.max(minDueFloor, roundMoney((outstanding * minDuePct) / 100)))
      : 0;
  const rawPointVal = Number(account.reward_point_value_inr);
  const rewardPointVal = Number.isFinite(rawPointVal) && rawPointVal >= 0 ? rawPointVal : 0.25;
  const rewardValueInr = rewardPoints !== null ? roundMoney(rewardPoints * rewardPointVal) : null;
  const rawAlertPct = Number(account.utilization_alert_pct);
  const utilizationAlertPct = Number.isFinite(rawAlertPct) && rawAlertPct >= 1 ? rawAlertPct : 30;
  const utilizationAlertTriggered =
    utilizationPercent !== null && utilizationPercent >= utilizationAlertPct;

  return {
    isCreditCard,
    outstanding,
    creditLimit,
    availableCredit,
    utilizationPercent,
    utilizationLevel,
    billingCycleDay,
    paymentDueDay,
    rewardPoints,
    rewardValueInr,
    aprPct,
    minimumAmountDue,
    annualFee:
      account.annual_fee !== null && account.annual_fee !== undefined && Number.isFinite(Number(account.annual_fee))
        ? roundMoney(Number(account.annual_fee))
        : null,
    lateFee:
      account.late_fee !== null && account.late_fee !== undefined && Number.isFinite(Number(account.late_fee))
        ? roundMoney(Number(account.late_fee))
        : null,
    feeWaiverSpend:
      account.fee_waiver_spend !== null &&
      account.fee_waiver_spend !== undefined &&
      Number.isFinite(Number(account.fee_waiver_spend))
        ? roundMoney(Number(account.fee_waiver_spend))
        : null,
    utilizationAlertPct,
    utilizationAlertTriggered,
    nextStatementDate: nextStatement?.isoDate ?? null,
    nextDueDate: nextDue?.isoDate ?? null,
    daysUntilDue: nextDue?.daysAway ?? null,
    dueStatus,
  };
}

export function formatShortCycleDate(isoDate: string): string {
  const parts = isoDate.split("-").map(Number);
  if (parts.length !== 3) return isoDate;
  const d = new Date(Date.UTC(parts[0], parts[1] - 1, parts[2]));
  return d.toLocaleDateString("en-IN", {
    day: "numeric",
    month: "short",
    timeZone: "UTC",
  });
}
