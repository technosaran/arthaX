import { supabaseAdmin } from "@/utils/supabase/admin";
import { getLocalDateString } from "@/utils/monthUtils";
import { isMissingRelationError } from "@/utils/supabaseErrors";
import { computeCreditCardMetrics } from "@/utils/creditCardMetrics";
import { getUserAccountCreditMetaMap, mergeAccountRowWithCreditMeta } from "@/lib/backend/accountCreditMeta";

export interface NotificationPreferenceRecord {
  user_id: string;
  email_enabled: boolean;
  in_app_enabled: boolean;
  cc_due_days_before: number;
  cc_utilization_threshold_pct: number;
  emi_due_days_before: number;
  insurance_renewal_days_before: number;
  fd_maturity_days_before: number;
  document_expiry_days_before: number;
  missed_payment_alerts: boolean;
  weekly_digest: boolean;
}

export const DEFAULT_NOTIFICATION_PREFS: Omit<NotificationPreferenceRecord, "user_id"> = {
  email_enabled: false,
  in_app_enabled: true,
  cc_due_days_before: 5,
  cc_utilization_threshold_pct: 30,
  emi_due_days_before: 5,
  insurance_renewal_days_before: 30,
  fd_maturity_days_before: 30,
  document_expiry_days_before: 30,
  missed_payment_alerts: true,
  weekly_digest: false,
};

interface GeneratedAlertCandidate {
  category:
    | "CC_DUE"
    | "CC_UTILIZATION"
    | "EMI_DUE"
    | "MISSED_PAYMENT"
    | "INSURANCE_RENEWAL"
    | "FD_MATURITY"
    | "BOND_COUPON"
    | "SIP_UPCOMING"
    | "DOCUMENT_EXPIRY"
    | "TAX_DEADLINE"
    | "BUDGET_ALERT"
    | "ANOMALY"
    | "SYSTEM";
  severity: "INFO" | "WARNING" | "CRITICAL";
  title: string;
  message: string;
  dedup_key: string;
  action_tab?: string;
  source_entity_type?: string;
  source_entity_id?: string;
}

function daysBetweenIso(laterIso: string, earlierIso: string): number {
  const a = Date.parse(`${laterIso.slice(0, 10)}T00:00:00Z`);
  const b = Date.parse(`${earlierIso.slice(0, 10)}T00:00:00Z`);
  if (!Number.isFinite(a) || !Number.isFinite(b)) return 9999;
  return Math.round((a - b) / 86_400_000);
}

export async function getOrDefaultNotificationPreferences(
  userId: string
): Promise<NotificationPreferenceRecord> {
  try {
    const { data, error } = await supabaseAdmin
      .from("notification_preferences")
      .select("*")
      .eq("user_id", userId)
      .maybeSingle();
    if (error || !data) {
      return { user_id: userId, ...DEFAULT_NOTIFICATION_PREFS };
    }
    return {
      user_id: userId,
      email_enabled: Boolean(data.email_enabled),
      in_app_enabled: data.in_app_enabled !== false,
      cc_due_days_before: Number(data.cc_due_days_before ?? 5),
      cc_utilization_threshold_pct: Number(data.cc_utilization_threshold_pct ?? 30),
      emi_due_days_before: Number(data.emi_due_days_before ?? 5),
      insurance_renewal_days_before: Number(data.insurance_renewal_days_before ?? 30),
      fd_maturity_days_before: Number(data.fd_maturity_days_before ?? 30),
      document_expiry_days_before: Number(data.document_expiry_days_before ?? 30),
      missed_payment_alerts: data.missed_payment_alerts !== false,
      weekly_digest: Boolean(data.weekly_digest),
    };
  } catch {
    return { user_id: userId, ...DEFAULT_NOTIFICATION_PREFS };
  }
}

/**
 * Generates idempotent in-app notifications for upcoming/missed obligations,
 * utilization breaches, FD maturities, insurance renewals, and document expiries.
 */
export async function syncInAppNotificationsForUser(userId: string): Promise<{ generated: number }> {
  const prefs = await getOrDefaultNotificationPreferences(userId);
  if (!prefs.in_app_enabled) return { generated: 0 };

  const todayIso = getLocalDateString(new Date(), "Asia/Kolkata");
  const currentMonth = todayIso.slice(0, 7);
  const currentDay = Number(todayIso.slice(8, 10));

  const [accRes, ccMetaMap, loansRes, fdRes, insRes, docsRes, recRes, bankStmtsRes, invStmtsRes, reconIssuesRes] = await Promise.all([
    supabaseAdmin.from("accounts").select("*").eq("user_id", userId),
    getUserAccountCreditMetaMap(userId).catch(() => ({})),
    supabaseAdmin.from("loans").select("id, name, emi_amount, emi_due_day, status").eq("user_id", userId),
    supabaseAdmin
      .from("fixed_deposits")
      .select("id, bank_name, deposit_name, principal_amount, maturity_date, status")
      .eq("user_id", userId),
    supabaseAdmin
      .from("insurance_policies")
      .select("id, policy_name, provider, renewal_date, premium_amount, is_active")
      .eq("user_id", userId),
    supabaseAdmin
      .from("financial_document_vault")
      .select("id, title, document_type, expiry_date")
      .eq("user_id", userId),
    supabaseAdmin
      .from("recurring_rules")
      .select("id, title, amount, transaction_type, next_run_date, is_active")
      .eq("user_id", userId)
      .eq("is_active", true),
    supabaseAdmin
      .from("bank_statements")
      .select("id, bank_name, file_name, reconciliation_status, reconciliation_error")
      .eq("user_id", userId)
      .in("reconciliation_status", ["FAILED", "DISCREPANCY", "REVIEW_REQUIRED"])
      .order("created_at", { ascending: false })
      .limit(5),
    supabaseAdmin
      .from("investment_statements")
      .select("id, file_name, source_type, import_status")
      .eq("user_id", userId)
      .in("import_status", ["FAILED", "QUARANTINED", "REVIEW_REQUIRED"])
      .order("created_at", { ascending: false })
      .limit(5),
    supabaseAdmin
      .from("reconciliation_issues")
      .select("id, title, severity, source_module")
      .eq("user_id", userId)
      .eq("status", "OPEN")
      .in("severity", ["HIGH", "CRITICAL"])
      .order("created_at", { ascending: false })
      .limit(5),
  ]);

  const candidates: GeneratedAlertCandidate[] = [];

  for (const acc of accRes.data || []) {
    const merged = mergeAccountRowWithCreditMeta(
      acc as Record<string, unknown>,
      (ccMetaMap as Record<string, Record<string, unknown>>)[String(acc.id)]
    );
    const metrics = computeCreditCardMetrics(merged);
    if (!metrics.isCreditCard) continue;

    // 1. Utilization breach alert
    const threshold = Number(merged.utilization_alert_pct ?? prefs.cc_utilization_threshold_pct ?? 30);
    if (metrics.utilizationPercent !== null && metrics.utilizationPercent >= threshold) {
      candidates.push({
        category: "CC_UTILIZATION",
        severity: metrics.utilizationPercent >= 70 ? "CRITICAL" : "WARNING",
        title: `High Utilization on ${acc.name}`,
        message: `Credit utilization is ${metrics.utilizationPercent.toFixed(1)}% (threshold ${threshold}%). Paying down ₹${Math.round(metrics.outstanding).toLocaleString("en-IN")} helps credit score.`,
        dedup_key: `cc_util:${acc.id}:${currentMonth}:${metrics.utilizationPercent >= 70 ? "high" : "mod"}`,
        action_tab: "accounts",
        source_entity_type: "account",
        source_entity_id: String(acc.id),
      });
    }

    // 2. Credit Card Due Date / Overdue check
    if (metrics.nextDueDate && metrics.daysUntilDue !== null && metrics.daysUntilDue <= prefs.cc_due_days_before && metrics.outstanding > 0) {
      candidates.push({
        category: "CC_DUE",
        severity: metrics.daysUntilDue <= 1 ? "CRITICAL" : "WARNING",
        title: `${acc.name} Bill Due ${metrics.daysUntilDue === 0 ? "Today" : `in ${metrics.daysUntilDue}d`}`,
        message: `Outstanding balance of ₹${Math.round(metrics.outstanding).toLocaleString("en-IN")} is due on ${metrics.nextDueDate}.`,
        dedup_key: `cc_due:${acc.id}:${metrics.nextDueDate}`,
        action_tab: "accounts",
        source_entity_type: "account",
        source_entity_id: String(acc.id),
      });
    }
  }

  // 3. Loan EMI due & missed payment check
  if (!loansRes.error || isMissingRelationError(loansRes.error)) {
    for (const loan of loansRes.data || []) {
      if (String(loan.status || "ACTIVE").toUpperCase() !== "ACTIVE") continue;
      const dueDay = Number(loan.emi_due_day || 0);
      if (dueDay >= 1 && dueDay <= 31) {
        const diff = dueDay - currentDay;
        if (diff >= 0 && diff <= prefs.emi_due_days_before) {
          candidates.push({
            category: "EMI_DUE",
            severity: diff <= 1 ? "WARNING" : "INFO",
            title: `${loan.name} EMI Due`,
            message: `Monthly EMI of ₹${Math.round(Number(loan.emi_amount) || 0).toLocaleString("en-IN")} is scheduled on day ${dueDay}.`,
            dedup_key: `emi_due:${loan.id}:${currentMonth}`,
            action_tab: "loans",
            source_entity_type: "loan",
            source_entity_id: String(loan.id),
          });
        }
      }
    }
  }

  // 4. Missed / Overdue Recurring Rules (EMI/SIP/Bills whose next_run_date passed without execution)
  if (prefs.missed_payment_alerts && !recRes.error) {
    for (const rec of recRes.data || []) {
      if (String(rec.transaction_type || "").toLowerCase() === "income") continue;
      const nextRun = typeof rec.next_run_date === "string" ? rec.next_run_date.slice(0, 10) : "";
      if (nextRun && nextRun < todayIso) {
        const overdueDays = daysBetweenIso(todayIso, nextRun);
        candidates.push({
          category: "MISSED_PAYMENT",
          severity: overdueDays >= 3 ? "CRITICAL" : "WARNING",
          title: `Overdue Recurring Payment: ${rec.title}`,
          message: `Scheduled run date ${nextRun} (${overdueDays}d overdue) for ₹${Math.round(Number(rec.amount) || 0).toLocaleString("en-IN")}.`,
          dedup_key: `missed_rec:${rec.id}:${nextRun}`,
          action_tab: "ledger",
          source_entity_type: "recurring_rule",
          source_entity_id: String(rec.id),
        });
      }
    }
  }

  // 5. FD Maturities
  if (!fdRes.error || isMissingRelationError(fdRes.error)) {
    for (const fd of fdRes.data || []) {
      if (String(fd.status || "ACTIVE").toUpperCase() !== "ACTIVE") continue;
      const mat = typeof fd.maturity_date === "string" ? fd.maturity_date.slice(0, 10) : "";
      if (!mat) continue;
      const daysLeft = daysBetweenIso(mat, todayIso);
      if (daysLeft >= 0 && daysLeft <= prefs.fd_maturity_days_before) {
        candidates.push({
          category: "FD_MATURITY",
          severity: daysLeft <= 7 ? "WARNING" : "INFO",
          title: `${fd.deposit_name || fd.bank_name} FD Maturing`,
          message: `Fixed Deposit (₹${Math.round(Number(fd.principal_amount) || 0).toLocaleString("en-IN")}) matures on ${mat} (${daysLeft}d remaining).`,
          dedup_key: `fd_mat:${fd.id}:${mat}`,
          action_tab: "wealth",
          source_entity_type: "fixed_deposit",
          source_entity_id: String(fd.id),
        });
      }
    }
  }

  // 6. Insurance Renewals
  if (!insRes.error || isMissingRelationError(insRes.error)) {
    for (const pol of insRes.data || []) {
      if (!pol.is_active || !pol.renewal_date) continue;
      const ren = String(pol.renewal_date).slice(0, 10);
      const daysLeft = daysBetweenIso(ren, todayIso);
      if (daysLeft >= -7 && daysLeft <= prefs.insurance_renewal_days_before) {
        candidates.push({
          category: daysLeft < 0 ? "MISSED_PAYMENT" : "INSURANCE_RENEWAL",
          severity: daysLeft <= 7 ? "CRITICAL" : "WARNING",
          title: `${pol.policy_name} Renewal ${daysLeft < 0 ? "Overdue" : `in ${daysLeft}d`}`,
          message: `Policy renewal with ${pol.provider || "insurer"} for ₹${Math.round(Number(pol.premium_amount) || 0).toLocaleString("en-IN")} on ${ren}.`,
          dedup_key: `ins_ren:${pol.id}:${ren}`,
          action_tab: "wealth",
          source_entity_type: "insurance_policy",
          source_entity_id: String(pol.id),
        });
      }
    }
  }

  // 7. Document Vault Expiry
  if (!docsRes.error || isMissingRelationError(docsRes.error)) {
    for (const doc of docsRes.data || []) {
      if (!doc.expiry_date) continue;
      const exp = String(doc.expiry_date).slice(0, 10);
      const daysLeft = daysBetweenIso(exp, todayIso);
      if (daysLeft >= 0 && daysLeft <= prefs.document_expiry_days_before) {
        candidates.push({
          category: "DOCUMENT_EXPIRY",
          severity: daysLeft <= 7 ? "WARNING" : "INFO",
          title: `Document Expiring: ${doc.title}`,
          message: `${doc.document_type} expires on ${exp} (${daysLeft}d remaining). Upload a renewed version in Wealth Vault.`,
          dedup_key: `doc_exp:${doc.id}:${exp}`,
          action_tab: "wealth",
          source_entity_type: "financial_document",
          source_entity_id: String(doc.id),
        });
      }
    }
  }

  // 8. Failed / Discrepant / Quarantined Bank Statements
  if (bankStmtsRes && !bankStmtsRes.error) {
    for (const stmt of bankStmtsRes.data || []) {
      const recStatus = String(stmt.reconciliation_status || "").toUpperCase();
      if (!["FAILED", "DISCREPANCY", "REVIEW_REQUIRED"].includes(recStatus)) continue;
      candidates.push({
        category: "SYSTEM",
        severity: recStatus === "FAILED" ? "CRITICAL" : "WARNING",
        title: `Bank Statement ${recStatus === "FAILED" ? "Import Failed" : "Needs Review"}: ${stmt.file_name}`,
        message:
          typeof stmt.reconciliation_error === "string" && stmt.reconciliation_error.trim()
            ? stmt.reconciliation_error.slice(0, 220)
            : `${stmt.bank_name || "Bank"} statement (${stmt.file_name}) could not be automatically reconciled.`,
        dedup_key: `bank_stmt_alert:${stmt.id}:${recStatus}`,
        action_tab: "accounts",
        source_entity_type: "bank_statement",
        source_entity_id: String(stmt.id),
      });
    }
  }

  // 9. Quarantined / Failed Investment Statements
  if (invStmtsRes && !invStmtsRes.error) {
    for (const inv of invStmtsRes.data || []) {
      const invStatus = String(inv.import_status || "").toUpperCase();
      if (!["FAILED", "QUARANTINED", "REVIEW_REQUIRED"].includes(invStatus)) continue;
      candidates.push({
        category: "SYSTEM",
        severity: invStatus === "FAILED" ? "CRITICAL" : "WARNING",
        title: `Investment Statement ${invStatus === "FAILED" ? "Failed" : "Awaiting Review"}`,
        message: `${inv.source_type || "Broker"} statement (${inv.file_name}) requires verification before holdings update.`,
        dedup_key: `inv_stmt_alert:${inv.id}:${invStatus}`,
        action_tab: "investments",
        source_entity_type: "investment_statement",
        source_entity_id: String(inv.id),
      });
    }
  }

  // 10. Open High / Critical Reconciliation Issues
  if (reconIssuesRes && !reconIssuesRes.error) {
    for (const iss of reconIssuesRes.data || []) {
      const sev = String(iss.severity || "HIGH").toUpperCase();
      candidates.push({
        category: "ANOMALY",
        severity: sev === "CRITICAL" ? "CRITICAL" : "WARNING",
        title: `Reconciliation Alert: ${iss.title}`,
        message: `Detected in ${iss.source_module || "ledger"}. Inspect and resolve in Reconciliation Center.`,
        dedup_key: `recon_issue_alert:${iss.id}`,
        action_tab: "reconciliation",
        source_entity_type: "reconciliation_issue",
        source_entity_id: String(iss.id),
      });
    }
  }

  if (candidates.length === 0) return { generated: 0 };

  const rows = candidates.map((c) => ({
    user_id: userId,
    category: c.category,
    severity: c.severity,
    title: c.title,
    message: c.message,
    dedup_key: c.dedup_key,
    action_tab: c.action_tab ?? null,
    source_entity_type: c.source_entity_type ?? null,
    source_entity_id: c.source_entity_id ?? null,
  }));

  const { error } = await supabaseAdmin
    .from("in_app_notifications")
    .upsert(rows, { onConflict: "user_id,dedup_key", ignoreDuplicates: true });

  if (error) {
    if (isMissingRelationError(error)) return { generated: 0 };
    return { generated: 0 };
  }

  return { generated: rows.length };
}
