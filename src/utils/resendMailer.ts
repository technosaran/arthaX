import { formatINRFlex as formatINR } from "@/utils/money";

export interface SendResendEmailInput {
  to: string | string[];
  subject: string;
  html: string;
  text?: string;
  from?: string;
}

export interface SendResendEmailResult {
  success: boolean;
  id?: string;
  error?: string;
  skipped?: boolean;
}

export interface CreditCardDueAlertItem {
  accountName: string;
  outstanding: number;
  creditLimit: number | null;
  utilizationPercent: number | null;
  nextDueDate: string;
  daysUntilDue: number;
}

export interface BudgetAlertItem {
  category: string;
  spent: number;
  limit: number;
  percentUsed: number;
  isOverBudget: boolean;
}

export interface AnomalyAlertItem {
  title: string;
  category: string;
  amount: number;
  date: string;
  reason: string;
  anomalyType: string;
}

export interface FinancialDigestEmailPayload {
  userName?: string;
  monthLabel: string;
  totalIncome: number;
  totalExpense: number;
  savingsRatePercent: number;
  topCategories: Array<{ category: string; amount: number }>;
  ccDueAlerts: CreditCardDueAlertItem[];
  budgetAlerts: BudgetAlertItem[];
  anomalyAlerts: AnomalyAlertItem[];
  isTest?: boolean;
}

export function escapeHtml(input: unknown): string {
  return String(input ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

export function isResendConfigured(): boolean {
  return Boolean(process.env.RESEND_API_KEY?.trim());
}

export async function sendResendEmail(input: SendResendEmailInput): Promise<SendResendEmailResult> {
  const apiKey = process.env.RESEND_API_KEY?.trim();
  if (!apiKey) {
    return { success: false, skipped: true, error: "RESEND_API_KEY is not configured." };
  }

  const from =
    (input.from || process.env.RESEND_FROM_EMAIL || "").trim() ||
    "arthaX Alerts <onboarding@resend.dev>";

  const recipients = Array.isArray(input.to) ? input.to.filter(Boolean) : [input.to].filter(Boolean);
  if (recipients.length === 0) {
    return { success: false, error: "At least one recipient email is required." };
  }

  try {
    const res = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
      },
      signal: AbortSignal.timeout(10000),
      body: JSON.stringify({
        from,
        to: recipients,
        subject: input.subject.slice(0, 200),
        html: input.html,
        ...(input.text ? { text: input.text } : {}),
      }),
    });

    const json = (await res.json().catch(() => ({}))) as {
      id?: string;
      message?: string;
      name?: string;
    };

    if (!res.ok) {
      return {
        success: false,
        error: json?.message || json?.name || `Resend HTTP ${res.status}`,
      };
    }

    return {
      success: true,
      id: typeof json.id === "string" ? json.id : undefined,
    };
  } catch (err: unknown) {
    return {
      success: false,
      error: err instanceof Error ? err.message : "Failed to call Resend API",
    };
  }
}

export function renderFinancialAlertsEmailHtml(payload: FinancialDigestEmailPayload): {
  subject: string;
  html: string;
  text: string;
} {
  const ccCount = payload.ccDueAlerts.length;
  const budgetCount = payload.budgetAlerts.length;
  const anomalyCount = payload.anomalyAlerts.length;
  const totalAlertCount = ccCount + budgetCount + anomalyCount;

  const subjectPrefix = payload.isTest ? "[Test] " : "";
  const subject =
    totalAlertCount > 0
      ? `${subjectPrefix}arthaX Alert: ${totalAlertCount} item${totalAlertCount === 1 ? "" : "s"} need attention (${payload.monthLabel})`
      : `${subjectPrefix}arthaX Weekly Digest — ${payload.monthLabel} Financial Snapshot`;

  const greetingName = escapeHtml(payload.userName || "there");

  const ccSection =
    ccCount > 0
      ? `
      <div style="margin-top:20px;padding:16px;border-radius:12px;background:#18181b;border:1px solid #f59e0b44;">
        <h3 style="margin:0 0 10px 0;font-size:14px;color:#fbbf24;">Credit Card Due Alerts (${ccCount})</h3>
        ${payload.ccDueAlerts
          .map(
            (c) => `
          <div style="padding:8px 0;border-top:1px solid #27272a;font-size:13px;color:#e4e4e7;">
            <strong>${escapeHtml(c.accountName)}</strong> &bull; Due <strong>${escapeHtml(c.nextDueDate)}</strong> (${c.daysUntilDue === 0 ? "Today" : `in ${c.daysUntilDue}d`})<br/>
            <span style="color:#a1a1aa;">Outstanding: ${escapeHtml(formatINR(c.outstanding))}${c.utilizationPercent !== null ? ` &bull; Utilization: ${c.utilizationPercent.toFixed(1)}%` : ""}</span>
          </div>`
          )
          .join("")}
      </div>`
      : "";

  const budgetSection =
    budgetCount > 0
      ? `
      <div style="margin-top:16px;padding:16px;border-radius:12px;background:#18181b;border:1px solid #f43f5e44;">
        <h3 style="margin:0 0 10px 0;font-size:14px;color:#fb7185;">Budget Threshold Alerts (${budgetCount})</h3>
        ${payload.budgetAlerts
          .map(
            (b) => `
          <div style="padding:8px 0;border-top:1px solid #27272a;font-size:13px;color:#e4e4e7;">
            <strong>${escapeHtml(b.category)}</strong>: ${b.percentUsed.toFixed(0)}% used
            <span style="float:right;color:${b.isOverBudget ? "#fb7185" : "#fbbf24"};">${escapeHtml(formatINR(b.spent))} / ${escapeHtml(formatINR(b.limit))}</span>
          </div>`
          )
          .join("")}
      </div>`
      : "";

  const anomalySection =
    anomalyCount > 0
      ? `
      <div style="margin-top:16px;padding:16px;border-radius:12px;background:#18181b;border:1px solid #38bdf844;">
        <h3 style="margin:0 0 10px 0;font-size:14px;color:#38bdf8;">Unusual Spend &amp; Duplicate Alerts (${anomalyCount})</h3>
        ${payload.anomalyAlerts
          .map(
            (a) => `
          <div style="padding:8px 0;border-top:1px solid #27272a;font-size:13px;color:#e4e4e7;">
            <strong>${escapeHtml(a.title)}</strong> &mdash; ${escapeHtml(formatINR(a.amount))} (${escapeHtml(a.date)})<br/>
            <span style="color:#a1a1aa;">${escapeHtml(a.reason)}</span>
          </div>`
          )
          .join("")}
      </div>`
      : "";

  const topCatRows = payload.topCategories
    .map(
      (c) =>
        `<li style="margin:4px 0;color:#d4d4d8;"><strong>${escapeHtml(c.category)}</strong>: ${escapeHtml(formatINR(c.amount))}</li>`
    )
    .join("");

  const html = `
  <div style="font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;max-width:600px;margin:0 auto;padding:24px;background:#09090b;color:#f4f4f5;border-radius:16px;">
    <div style="display:flex;align-items:center;justify-content:space-between;border-bottom:1px solid #27272a;padding-bottom:16px;">
      <div>
        <div style="font-size:18px;font-weight:800;letter-spacing:-0.02em;color:#10b981;">arthaX</div>
        <div style="font-size:12px;color:#a1a1aa;">Automated Financial Intelligence &bull; ${escapeHtml(payload.monthLabel)}</div>
      </div>
    </div>

    <p style="font-size:14px;color:#e4e4e7;margin-top:18px;">Hi ${greetingName}, here is your live cashflow snapshot &amp; alerts:</p>

    <div style="display:grid;grid-template-columns:repeat(3,1fr);gap:10px;margin-top:12px;">
      <div style="padding:12px;border-radius:10px;background:#18181b;border:1px solid #27272a;">
        <div style="font-size:11px;color:#a1a1aa;text-transform:uppercase;">Income</div>
        <div style="font-size:16px;font-weight:700;color:#34d399;margin-top:4px;">${escapeHtml(formatINR(payload.totalIncome))}</div>
      </div>
      <div style="padding:12px;border-radius:10px;background:#18181b;border:1px solid #27272a;">
        <div style="font-size:11px;color:#a1a1aa;text-transform:uppercase;">Net Expense</div>
        <div style="font-size:16px;font-weight:700;color:#fb7185;margin-top:4px;">${escapeHtml(formatINR(payload.totalExpense))}</div>
      </div>
      <div style="padding:12px;border-radius:10px;background:#18181b;border:1px solid #27272a;">
        <div style="font-size:11px;color:#a1a1aa;text-transform:uppercase;">Savings Rate</div>
        <div style="font-size:16px;font-weight:700;color:#38bdf8;margin-top:4px;">${payload.savingsRatePercent.toFixed(0)}%</div>
      </div>
    </div>

    ${
      topCatRows
        ? `<div style="margin-top:16px;padding:14px 16px;border-radius:12px;background:#18181b;border:1px solid #27272a;">
             <div style="font-size:12px;color:#a1a1aa;text-transform:uppercase;margin-bottom:6px;">Top Spend Categories</div>
             <ul style="margin:0;padding-left:18px;font-size:13px;">${topCatRows}</ul>
           </div>`
        : ""
    }

    ${ccSection}
    ${budgetSection}
    ${anomalySection}

    <p style="margin-top:24px;font-size:11px;color:#71717a;border-top:1px solid #27272a;padding-top:14px;">
      Manage or pause email alerts anytime under Settings &rarr; Integrations in arthaX.
    </p>
  </div>`;

  const textLines = [
    `arthaX Financial Snapshot (${payload.monthLabel})`,
    `Income: ${formatINR(payload.totalIncome)} | Net Expense: ${formatINR(payload.totalExpense)} | Savings Rate: ${payload.savingsRatePercent.toFixed(0)}%`,
    ...(ccCount > 0
      ? ["", "Credit Card Due Alerts:", ...payload.ccDueAlerts.map((c) => `- ${c.accountName}: ${formatINR(c.outstanding)} due ${c.nextDueDate} (${c.daysUntilDue}d)`)]
      : []),
    ...(budgetCount > 0
      ? ["", "Budget Alerts:", ...payload.budgetAlerts.map((b) => `- ${b.category}: ${formatINR(b.spent)} / ${formatINR(b.limit)} (${b.percentUsed.toFixed(0)}%)`)]
      : []),
    ...(anomalyCount > 0
      ? ["", "Anomaly Alerts:", ...payload.anomalyAlerts.map((a) => `- ${a.title} (${formatINR(a.amount)} on ${a.date}): ${a.reason}`)]
      : []),
  ];

  return { subject, html, text: textLines.join("\n") };
}
