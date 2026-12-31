import { supabaseAdmin } from "@/utils/supabase/admin";
import { redis } from "@/utils/redis";
import { logger } from "@/utils/logger";
import { getCurrentMonthYear, formatMonthDisplay } from "@/utils/monthUtils";
import { buildCategoryCards, normalizeCategoryName } from "@/utils/budgetUtils";
import { computeCreditCardMetrics } from "@/utils/creditCardMetrics";
import { getUserAccountCreditMetaMap, mergeAccountRowWithCreditMeta } from "@/lib/backend/accountCreditMeta";
import { invokePythonAfce, unwrapPythonAfceData } from "@/lib/backend/pythonAfceClient";
import { isFamilyTransfer } from "@/utils/expenseFilter";
import { expandExpenseCategoryAllocations, getSignedNetExpenseAmount, parseExpenseSemantics } from "@/utils/transactionSemantics";
import {
  AnomalyAlertItem,
  BudgetAlertItem,
  CreditCardDueAlertItem,
  FinancialDigestEmailPayload,
  isResendConfigured,
  renderFinancialAlertsEmailHtml,
  sendResendEmail,
} from "@/utils/resendMailer";

export interface EmailAlertPreferences {
  enabled: boolean;
  emailOverride?: string | null;
  creditCardDue: boolean;
  budgetAlerts: boolean;
  anomalyAlerts: boolean;
  weeklyDigest: boolean;
  lastSentAt?: string | null;
}

const PREFS_KEY_PREFIX = "arthax:email_alert_prefs:v1";
const REGISTRY_KEY = "arthax:email_alert_users:v1";
const ALERT_DEDUP_PREFIX = "arthax:email_alert_dedup:v1";

export const DEFAULT_EMAIL_ALERT_PREFERENCES: EmailAlertPreferences = {
  enabled: false,
  emailOverride: null,
  creditCardDue: true,
  budgetAlerts: true,
  anomalyAlerts: true,
  weeklyDigest: true,
  lastSentAt: null,
};

function prefsKey(userId: string): string {
  return `${PREFS_KEY_PREFIX}:${userId}`;
}

export async function getUserEmailAlertPreferences(userId: string): Promise<EmailAlertPreferences> {
  if (!redis) return { ...DEFAULT_EMAIL_ALERT_PREFERENCES };
  try {
    const raw = await redis.get<Partial<EmailAlertPreferences>>(prefsKey(userId));
    if (!raw || typeof raw !== "object") return { ...DEFAULT_EMAIL_ALERT_PREFERENCES };
    return {
      ...DEFAULT_EMAIL_ALERT_PREFERENCES,
      ...raw,
    };
  } catch {
    return { ...DEFAULT_EMAIL_ALERT_PREFERENCES };
  }
}

export async function saveUserEmailAlertPreferences(
  userId: string,
  patch: Partial<EmailAlertPreferences>
): Promise<EmailAlertPreferences> {
  const existing = await getUserEmailAlertPreferences(userId);
  const next: EmailAlertPreferences = {
    ...existing,
    ...patch,
  };

  if (redis) {
    try {
      await redis.set(prefsKey(userId), next, { ex: 60 * 60 * 24 * 365 });
      const users = (await redis.get<string[]>(REGISTRY_KEY)) || [];
      const set = new Set(Array.isArray(users) ? users : []);
      if (next.enabled) set.add(userId);
      else set.delete(userId);
      await redis.set(REGISTRY_KEY, Array.from(set).slice(0, 500), { ex: 60 * 60 * 24 * 365 });
    } catch {
      // Non-fatal fallback
    }
  }

  return next;
}

export async function resolveUserNotificationEmail(userId: string): Promise<{
  email: string | null;
  userName?: string;
}> {
  const [prefs, settingsRes] = await Promise.all([
    getUserEmailAlertPreferences(userId),
    supabaseAdmin
      .from("user_settings")
      .select("name")
      .eq("id", userId)
      .maybeSingle(),
  ]);

  const userName = typeof settingsRes.data?.name === "string" ? settingsRes.data.name : undefined;
  if (prefs.emailOverride && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(prefs.emailOverride.trim())) {
    return { email: prefs.emailOverride.trim(), userName };
  }

  try {
    const { data: userData } = await supabaseAdmin.auth.admin.getUserById(userId);
    const email = userData?.user?.email || null;
    if (email) return { email, userName };
  } catch {
    // Fallback to gmail_integrations connected email if auth admin isn't mocked/available
  }

  try {
    const { data: gmailRow } = await supabaseAdmin
      .from("gmail_integrations")
      .select("email_address")
      .eq("user_id", userId)
      .neq("sync_status", "DISCONNECTED")
      .maybeSingle();
    if (typeof gmailRow?.email_address === "string" && gmailRow.email_address) {
      return { email: gmailRow.email_address, userName };
    }
  } catch {
    // Ignore
  }

  return { email: null, userName };
}

export async function collectUserFinancialAlerts(userId: string): Promise<FinancialDigestEmailPayload> {
  const currentMonth = getCurrentMonthYear();
  const monthLabel = formatMonthDisplay(currentMonth);
  const startDate = `${currentMonth}-01`;

  const [accountsRes, ccMetaMap, expensesRes, incomeRes, budgetsRes, settingsRes] = await Promise.all([
    supabaseAdmin
      .from("accounts")
      .select("id, name, type, classification, balance, last_four, credit_limit, billing_cycle_day, payment_due_day, reward_points")
      .eq("user_id", userId),
    getUserAccountCreditMetaMap(userId).catch(() => ({})),
    supabaseAdmin
      .from("expenses")
      .select("id, title, amount, category, expense_date, notes, tags, transaction_type, transfer_id")
      .eq("user_id", userId)
      .gte("expense_date", startDate)
      .order("expense_date", { ascending: false })
      .limit(500),
    supabaseAdmin
      .from("income")
      .select("amount, received_date")
      .eq("user_id", userId)
      .gte("received_date", startDate)
      .limit(300),
    supabaseAdmin
      .from("budgets")
      .select("id, category, amount, period, month_year, alert_threshold")
      .eq("user_id", userId)
      .eq("month_year", currentMonth),
    supabaseAdmin
      .from("user_settings")
      .select("name")
      .eq("id", userId)
      .maybeSingle(),
  ]);

  const rawAccounts = Array.isArray(accountsRes.data) ? accountsRes.data : [];
  const rawExpenses = Array.isArray(expensesRes.data) ? expensesRes.data : [];
  const rawIncome = Array.isArray(incomeRes.data) ? incomeRes.data : [];
  const rawBudgets = Array.isArray(budgetsRes.data) ? budgetsRes.data : [];

  // 1. Credit Card Due-Soon Alerts (<= 5 days with positive due balance or due today)
  const ccDueAlerts: CreditCardDueAlertItem[] = [];
  for (const acc of rawAccounts) {
    const merged = mergeAccountRowWithCreditMeta(
      acc as Record<string, unknown>,
      (ccMetaMap as Record<string, Record<string, unknown>>)[String(acc.id)]
    );
    const metrics = computeCreditCardMetrics(merged);
    if (
      metrics.isCreditCard &&
      metrics.nextDueDate &&
      metrics.daysUntilDue !== null &&
      metrics.daysUntilDue <= 5 &&
      (metrics.outstanding > 0 || metrics.dueStatus === "due-today")
    ) {
      ccDueAlerts.push({
        accountName: String(acc.name || "Credit Card"),
        outstanding: metrics.outstanding,
        creditLimit: metrics.creditLimit,
        utilizationPercent: metrics.utilizationPercent,
        nextDueDate: metrics.nextDueDate,
        daysUntilDue: metrics.daysUntilDue,
      });
    }
  }

  // 2. Clean Expenses + Budgets + Cashflow totals (respecting split, refund & excludeFromCashflow)
  const cleanExpenses = rawExpenses.filter((e) => {
    if (isFamilyTransfer(e)) return false;
    const txType = String((e as { transaction_type?: string | null }).transaction_type || "").toLowerCase();
    if (/transfer/.test(txType) || (e as { transfer_id?: string | null }).transfer_id) return false;
    if (parseExpenseSemantics(e).excludeFromCashflow) return false;
    return true;
  });

  const totalExpense = cleanExpenses.reduce(
    (sum, e) => sum + Math.max(0, getSignedNetExpenseAmount(e)),
    0
  );
  const totalIncome = rawIncome.reduce(
    (sum, i) => sum + Math.max(0, Number(i.amount || 0)),
    0
  );
  const savingsRatePercent =
    totalIncome > 0
      ? Math.max(0, Math.min(100, ((totalIncome - totalExpense) / totalIncome) * 100))
      : 0;

  const catTotals = new Map<string, number>();
  for (const e of cleanExpenses) {
    for (const alloc of expandExpenseCategoryAllocations(e)) {
      catTotals.set(alloc.category, (catTotals.get(alloc.category) || 0) + Math.max(0, alloc.amount));
    }
  }
  const topCategories = Array.from(catTotals.entries())
    .sort((a, b) => b[1] - a[1])
    .slice(0, 4)
    .map(([category, amount]) => ({ category, amount }));

  // 3. Budget Warning / Overrun Alerts
  const budgetCards = buildCategoryCards(
    rawBudgets.map((b) => ({
      id: String(b.id),
      category: normalizeCategoryName(String(b.category || "Other")),
      amount: Number(b.amount || 0),
      period: String(b.period || "monthly"),
      month_year: String(b.month_year || currentMonth),
      alert_threshold: Number(b.alert_threshold || 80),
    })),
    cleanExpenses.map((e) => ({
      id: String(e.id),
      title: String(e.title || ""),
      amount: Number(e.amount || 0),
      category: String(e.category || "Other"),
      expense_date: String(e.expense_date || startDate),
      notes: e.notes as string | null,
      tags: Array.isArray(e.tags) ? e.tags.map(String) : [],
    }))
  );

  const budgetAlerts: BudgetAlertItem[] = budgetCards
    .filter((c) => c.isBudgeted && (c.isOverBudget || c.isWarning))
    .sort((a, b) => b.percentUsed - a.percentUsed)
    .slice(0, 6)
    .map((c) => ({
      category: c.category,
      spent: c.spentAmount,
      limit: c.budgetAmount,
      percentUsed: c.percentUsed,
      isOverBudget: c.isOverBudget,
    }));

  // 4. Anomaly Spikes & Duplicate Charges via canonical Python AFCE /analytics/anomalies
  const anomalyAlerts: AnomalyAlertItem[] = [];
  if (cleanExpenses.length >= 4) {
    const anomalyCall = await invokePythonAfce<{ items?: Array<Record<string, unknown>> }>({
      path: "/api/py/analytics/anomalies",
      userId,
      method: "POST",
      body: {
        transactions: cleanExpenses.slice(0, 150).map((e) => ({
          id: e.id,
          title: e.title,
          amount: Math.max(0, getSignedNetExpenseAmount(e)),
          date: e.expense_date,
          category: e.category,
        })),
      },
      timeoutMs: 3500,
    });
    if (anomalyCall.ok && anomalyCall.data) {
      const unwrapped = unwrapPythonAfceData<{ items?: Array<Record<string, unknown>> }>(
        anomalyCall.data as Record<string, unknown>
      );
      const items = Array.isArray(unwrapped.items)
        ? unwrapped.items
        : Array.isArray((anomalyCall.data as { items?: Array<Record<string, unknown>> }).items)
          ? (anomalyCall.data as { items: Array<Record<string, unknown>> }).items
          : [];
      for (const item of items.slice(0, 5)) {
        anomalyAlerts.push({
          title: String(item.title || "Transaction"),
          category: String(item.category || "Expense"),
          amount: Number(item.amount || 0),
          date: String(item.date || ""),
          reason: String(item.anomaly_reason || "Unusual spend detected"),
          anomalyType: String(item.anomaly_type || "spike"),
        });
      }
    } else {
      logger.warn("Skipping anomaly alerts in digest: Python AFCE unavailable", "EmailAlerts", {
        userId,
        status: anomalyCall.status,
        error: anomalyCall.error,
      });
    }
  }

  return {
    userName: typeof settingsRes.data?.name === "string" ? settingsRes.data.name : undefined,
    monthLabel,
    totalIncome,
    totalExpense,
    savingsRatePercent,
    topCategories,
    ccDueAlerts,
    budgetAlerts,
    anomalyAlerts,
  };
}

export async function dispatchUserEmailNotification(
  userId: string,
  options?: {
    mode?: "alerts_only" | "digest" | "test";
    recipientEmail?: string | null;
    force?: boolean;
  }
): Promise<{
  success: boolean;
  sent: boolean;
  emailId?: string;
  recipient?: string;
  alertsCount: number;
  error?: string;
  skippedReason?: string;
}> {
  if (!isResendConfigured()) {
    return {
      success: false,
      sent: false,
      alertsCount: 0,
      skippedReason: "RESEND_API_KEY not configured",
    };
  }

  const prefs = await getUserEmailAlertPreferences(userId);
  if (!options?.force && !prefs.enabled) {
    return { success: true, sent: false, alertsCount: 0, skippedReason: "Notifications disabled by user" };
  }

  const mode = options?.mode || "alerts_only";
  const resolved = await resolveUserNotificationEmail(userId);
  const recipient = options?.recipientEmail?.trim() || resolved.email;
  if (!recipient) {
    return { success: false, sent: false, alertsCount: 0, error: "No verified recipient email found for account." };
  }

  const payload = await collectUserFinancialAlerts(userId);
  const filteredPayload: FinancialDigestEmailPayload = {
    ...payload,
    userName: payload.userName || resolved.userName,
    ccDueAlerts: prefs.creditCardDue ? payload.ccDueAlerts : [],
    budgetAlerts: prefs.budgetAlerts ? payload.budgetAlerts : [],
    anomalyAlerts: prefs.anomalyAlerts ? payload.anomalyAlerts : [],
    isTest: mode === "test",
  };

  const alertsCount =
    filteredPayload.ccDueAlerts.length +
    filteredPayload.budgetAlerts.length +
    filteredPayload.anomalyAlerts.length;

  if (mode === "alerts_only" && alertsCount === 0) {
    return { success: true, sent: false, alertsCount: 0, skippedReason: "No active alerts triggered" };
  }

  if (!options?.force && redis) {
    const dedupKey = `${ALERT_DEDUP_PREFIX}:${mode}:${userId}`;
    const alreadySent = await redis.get(dedupKey).catch(() => null);
    if (alreadySent) {
      return { success: true, sent: false, alertsCount, skippedReason: "Already notified in cooldown window" };
    }
  }

  const rendered = renderFinancialAlertsEmailHtml(filteredPayload);
  const sendRes = await sendResendEmail({
    to: recipient,
    subject: rendered.subject,
    html: rendered.html,
    text: rendered.text,
  });

  if (!sendRes.success) {
    return {
      success: false,
      sent: false,
      recipient,
      alertsCount,
      error: sendRes.error || "Email delivery failed",
    };
  }

  const nowIso = new Date().toISOString();
  await saveUserEmailAlertPreferences(userId, { lastSentAt: nowIso });
  if (redis) {
    const ttlSeconds = mode === "digest" ? 60 * 60 * 24 * 6 : 60 * 60 * 20;
    await redis.set(`${ALERT_DEDUP_PREFIX}:${mode}:${userId}`, nowIso, { ex: ttlSeconds }).catch(() => null);
  }

  return {
    success: true,
    sent: true,
    emailId: sendRes.id,
    recipient,
    alertsCount,
  };
}

/**
 * Invoked by /api/v1/automation/cron to notify opted-in users when CC dues, budget overruns,
 * anomaly spikes, or Monday weekly digests are due.
 */
export async function runScheduledEmailAlertsBatch(): Promise<{
  success: boolean;
  checkedUsers: number;
  emailsSent: number;
  errors: string[];
}> {
  if (!isResendConfigured()) {
    return { success: true, checkedUsers: 0, emailsSent: 0, errors: [] };
  }

  try {
    const userIds = new Set<string>();
    if (redis) {
      const regUsers = await redis.get<string[]>(REGISTRY_KEY).catch(() => null);
      if (Array.isArray(regUsers)) {
        for (const id of regUsers) {
          if (id) userIds.add(String(id));
        }
      }
    }

    const istWeekday = new Intl.DateTimeFormat("en-US", {
      timeZone: "Asia/Kolkata",
      weekday: "short",
    }).format(new Date());
    const isWeeklyDigestDay = istWeekday === "Mon";

    let emailsSent = 0;
    const errors: string[] = [];
    const targetList = Array.from(userIds).slice(0, 40);

    for (const uid of targetList) {
      try {
        const prefs = await getUserEmailAlertPreferences(uid);
        if (!prefs.enabled) continue;
        const mode = isWeeklyDigestDay && prefs.weeklyDigest ? "digest" : "alerts_only";
        const out = await dispatchUserEmailNotification(uid, { mode });
        if (out.sent) emailsSent += 1;
        else if (!out.success && out.error) errors.push(`${uid}: ${out.error}`);
      } catch (err: unknown) {
        errors.push(`${uid}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }

    logger.info(`Scheduled email alert batch complete: checked=${targetList.length}, sent=${emailsSent}`, "EmailAlerts");
    return {
      success: errors.length === 0 || emailsSent > 0,
      checkedUsers: targetList.length,
      emailsSent,
      errors,
    };
  } catch (err: unknown) {
    return {
      success: false,
      checkedUsers: 0,
      emailsSent: 0,
      errors: [err instanceof Error ? err.message : String(err)],
    };
  }
}
