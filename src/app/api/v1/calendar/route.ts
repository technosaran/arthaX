import { createApiRoute } from "@/lib/backend/routeHandler";
import { apiError, apiSuccess } from "@/utils/apiResponse";
import { supabaseAdmin } from "@/utils/supabase/admin";
import { getUserAccountCreditMetaMap } from "@/lib/backend/accountCreditMeta";
import { isMissingRelationError } from "@/utils/supabaseErrors";
import { getLocalDateString } from "@/utils/monthUtils";

export interface FinancialCalendarEvent {
  id: string;
  date: string;
  category:
    | "EMI_OR_LOAN"
    | "CREDIT_CARD_DUE"
    | "RECURRING_BILL"
    | "SIP_OR_INVESTMENT"
    | "EXPECTED_INCOME"
    | "BOND_MATURITY"
    | "BOND_COUPON"
    | "FD_MATURITY"
    | "INSURANCE_RENEWAL"
    | "RETIREMENT_MATURITY"
    | "DOCUMENT_EXPIRY"
    | "TAX_DEADLINE";
  title: string;
  amount: number | null;
  classification: "ACTUAL_SCHEDULED" | "ESTIMATED" | "STATUTORY";
  source: string;
  frequency?: string;
}

function addDaysIso(isoDate: string, days: number): string {
  const [y, m, d] = isoDate.split("-").map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + days));
  return dt.toISOString().slice(0, 10);
}

function nextMonthlyDate(todayIso: string, dayOfMonth: number): string {
  const clampedDay = Math.max(1, Math.min(28, Math.trunc(dayOfMonth)));
  const [y, m, d] = todayIso.split("-").map(Number);
  let targetY = y;
  let targetM = m;
  if (d > clampedDay) {
    targetM += 1;
    if (targetM > 12) {
      targetM = 1;
      targetY += 1;
    }
  }
  return `${targetY}-${String(targetM).padStart(2, "0")}-${String(clampedDay).padStart(2, "0")}`;
}

function classifyRecurringEvent(row: {
  transaction_type?: string | null;
  category?: string | null;
  title?: string | null;
}): FinancialCalendarEvent["category"] {
  if (String(row.transaction_type || "").toLowerCase() === "income") {
    return "EXPECTED_INCOME";
  }
  const text = `${row.category || ""} ${row.title || ""}`.toLowerCase();
  if (/\b(emi|loan|mortgage|installment)\b/.test(text)) return "EMI_OR_LOAN";
  if (/\b(sip|mutual fund|ppf|nps|rd|recurring deposit|investment)\b/.test(text)) {
    return "SIP_OR_INVESTMENT";
  }
  return "RECURRING_BILL";
}

function getAdvanceTaxDeadlines(todayIso: string, endIso: string): FinancialCalendarEvent[] {
  const startYear = Number(todayIso.slice(0, 4));
  const endYear = Number(endIso.slice(0, 4));
  const milestones = [
    { mmdd: "06-15", label: "Indian Advance Tax Q1 Installment (15%)", pct: 15 },
    { mmdd: "09-15", label: "Indian Advance Tax Q2 Installment (45% cumulative)", pct: 45 },
    { mmdd: "12-15", label: "Indian Advance Tax Q3 Installment (75% cumulative)", pct: 75 },
    { mmdd: "03-15", label: "Indian Advance Tax Q4 Installment (100% cumulative)", pct: 100 },
    { mmdd: "07-31", label: "ITR Statutory Filing Deadline (Non-Audit)", pct: 0 },
  ];

  const events: FinancialCalendarEvent[] = [];
  for (let yr = startYear; yr <= endYear; yr++) {
    for (const m of milestones) {
      const iso = `${yr}-${m.mmdd}`;
      if (iso >= todayIso && iso <= endIso) {
        events.push({
          id: `tax_${iso}_${m.pct}`,
          date: iso,
          category: "TAX_DEADLINE",
          title: m.label,
          amount: null,
          classification: "STATUTORY",
          source: "Income Tax Act (Sec 234C / 139)",
        });
      }
    }
  }
  return events;
}

/**
 * GET /api/v1/calendar?days=90
 * Aggregates upcoming financial events strictly from real user records + statutory tax deadlines.
 */
export const GET = createApiRoute({
  auth: "required",
  rateLimit: { limit: 60, windowSeconds: 60, keyPrefix: "financial_calendar_get" },
  handler: async ({ userId, query, req }) => {
    const rawDays = Number(query.get("days") || "90");
    const horizonDays = Number.isFinite(rawDays) ? Math.max(7, Math.min(365, Math.trunc(rawDays))) : 90;

    const todayIso = getLocalDateString(new Date(), "Asia/Kolkata");
    const endIso = addDaysIso(todayIso, horizonDays);

    const [accRes, ccMetaMap, recurringRes, bondsRes, insuranceRes, retirementRes, loansRes, fdRes, docsRes, mfSipRes] =
      await Promise.all([
        supabaseAdmin.from("accounts").select("*").eq("user_id", userId!),
        getUserAccountCreditMetaMap(userId!).catch(() => ({})),
        supabaseAdmin
          .from("recurring_rules")
          .select("id, title, amount, transaction_type, category, frequency, next_run_date, is_active")
          .eq("user_id", userId!)
          .eq("is_active", true),
        supabaseAdmin.from("bond_holdings").select("*").eq("user_id", userId!),
        supabaseAdmin
          .from("insurance_policies")
          .select("id, policy_name, provider, policy_type, premium_amount, premium_frequency, renewal_date, is_active")
          .eq("user_id", userId!)
          .eq("is_active", true),
        supabaseAdmin
          .from("retirement_accounts")
          .select("id, account_name, scheme_type, current_balance, maturity_date")
          .eq("user_id", userId!),
        supabaseAdmin
          .from("loans")
          .select("id, name, emi_amount, emi_due_day, status")
          .eq("user_id", userId!),
        supabaseAdmin
          .from("fixed_deposits")
          .select("id, bank_name, deposit_name, principal_amount, maturity_amount, maturity_date, status")
          .eq("user_id", userId!),
        supabaseAdmin
          .from("financial_document_vault")
          .select("id, title, document_type, expiry_date")
          .eq("user_id", userId!),
        supabaseAdmin
          .from("mutual_fund_holdings")
          .select("id, scheme_name, sip_amount, sip_frequency, sip_day, is_sip_active")
          .eq("user_id", userId!)
          .eq("is_sip_active", true),
      ]);

    const firstFatalError = [accRes.error].find(Boolean);
    if (firstFatalError) {
      return apiError("Failed to load financial calendar accounts.", "DATABASE_ERROR", 500, undefined, req);
    }

    const optionalErrors = [
      recurringRes.error,
      bondsRes.error,
      insuranceRes.error,
      retirementRes.error,
      loansRes.error,
      fdRes.error,
      docsRes.error,
      mfSipRes.error,
    ].find((err) => err && !isMissingRelationError(err));
    if (optionalErrors) {
      return apiError("Failed to load financial calendar events.", "DATABASE_ERROR", 500, undefined, req);
    }

    const events: FinancialCalendarEvent[] = [];

    // 1. Credit Card payment due dates
    for (const acc of accRes.data || []) {
      const meta = (ccMetaMap as Record<string, { payment_due_day?: number | null } | undefined>)[acc.id];
      const dueDay = acc.payment_due_day ?? meta?.payment_due_day ?? null;
      if (dueDay && Number.isFinite(Number(dueDay))) {
        const dueIso = nextMonthlyDate(todayIso, Number(dueDay));
        if (dueIso >= todayIso && dueIso <= endIso) {
          const bal = Math.abs(Number(acc.balance) || 0);
          events.push({
            id: `cc_${acc.id}_${dueIso}`,
            date: dueIso,
            category: "CREDIT_CARD_DUE",
            title: `${acc.name} Payment Due`,
            amount: bal > 0 ? bal : null,
            classification: "ACTUAL_SCHEDULED",
            source: "Credit Card Profile",
            frequency: "monthly",
          });
        }
      }
    }

    // 2. Recurring bills, EMIs, SIPs, and expected income
    for (const rule of recurringRes.data || []) {
      const nextDate = typeof rule.next_run_date === "string" ? rule.next_run_date.slice(0, 10) : "";
      if (nextDate && nextDate >= todayIso && nextDate <= endIso) {
        events.push({
          id: `rec_${rule.id}_${nextDate}`,
          date: nextDate,
          category: classifyRecurringEvent(rule),
          title: rule.title || "Recurring Obligation",
          amount: Number.isFinite(Number(rule.amount)) ? Number(rule.amount) : null,
          classification: "ACTUAL_SCHEDULED",
          source: "Recurring Rules",
          frequency: rule.frequency || undefined,
        });
      }
    }

    // 3. Bond & Sovereign maturity + coupon dates
    for (const bond of bondsRes.data || []) {
      const mat = typeof bond.maturity_date === "string" ? bond.maturity_date.slice(0, 10) : "";
      const units = Number(bond.units ?? bond.quantity ?? 1) || 1;
      const faceVal = Number(bond.face_value ?? bond.current_price ?? 0) || 0;
      if (mat && mat >= todayIso && mat <= endIso) {
        const total = units * faceVal;
        events.push({
          id: `bond_${bond.id}_${mat}`,
          date: mat,
          category: "BOND_MATURITY",
          title: `${bond.bond_name || bond.name || bond.isin || "Bond"} Maturity`,
          amount: total > 0 ? Math.round(total * 100) / 100 : null,
          classification: "ACTUAL_SCHEDULED",
          source: "Fixed Income / Bonds",
        });
      }
      const nextCpn = typeof bond.next_coupon_date === "string" ? bond.next_coupon_date.slice(0, 10) : "";
      if (nextCpn && nextCpn >= todayIso && nextCpn <= endIso) {
        const cpnPct = Number(bond.coupon_rate ?? 0) || 0;
        const freqStr = String(bond.coupon_frequency || "ANNUAL").toUpperCase();
        const divFactor = freqStr === "MONTHLY" ? 12 : freqStr === "QUARTERLY" ? 4 : freqStr === "SEMI_ANNUAL" || freqStr === "HALF_YEARLY" ? 2 : 1;
        const cpnAmt = units > 0 && faceVal > 0 && cpnPct > 0 ? Math.round(((units * faceVal * (cpnPct / 100)) / divFactor) * 100) / 100 : null;
        events.push({
          id: `bond_cpn_${bond.id}_${nextCpn}`,
          date: nextCpn,
          category: "BOND_COUPON",
          title: `${bond.bond_name || bond.name || bond.isin || "Bond"} Coupon Payout`,
          amount: cpnAmt,
          classification: "ESTIMATED",
          source: "Fixed Income / Bonds",
          frequency: freqStr.toLowerCase(),
        });
      }
    }

    // 3b. Active Fixed Deposit maturities
    for (const fd of fdRes.data || []) {
      if (String(fd.status || "ACTIVE").toUpperCase() !== "ACTIVE") continue;
      const mat = typeof fd.maturity_date === "string" ? fd.maturity_date.slice(0, 10) : "";
      if (mat && mat >= todayIso && mat <= endIso) {
        const amt = Number(fd.maturity_amount ?? fd.principal_amount ?? 0) || null;
        events.push({
          id: `fd_${fd.id}_${mat}`,
          date: mat,
          category: "FD_MATURITY",
          title: `${fd.deposit_name || fd.bank_name} FD Maturity`,
          amount: amt,
          classification: "ACTUAL_SCHEDULED",
          source: "Fixed Deposits",
        });
      }
    }

    // 3c. Active Loan EMIs
    for (const loan of loansRes.data || []) {
      if (String(loan.status || "ACTIVE").toUpperCase() !== "ACTIVE") continue;
      if (loan.emi_due_day && Number.isFinite(Number(loan.emi_due_day))) {
        const emiIso = nextMonthlyDate(todayIso, Number(loan.emi_due_day));
        if (emiIso >= todayIso && emiIso <= endIso) {
          events.push({
            id: `loan_${loan.id}_${emiIso}`,
            date: emiIso,
            category: "EMI_OR_LOAN",
            title: `${loan.name} EMI Due`,
            amount: Number(loan.emi_amount) > 0 ? Number(loan.emi_amount) : null,
            classification: "ACTUAL_SCHEDULED",
            source: "Loans",
            frequency: "monthly",
          });
        }
      }
    }

    // 3d. Active Mutual Fund SIPs
    for (const mf of mfSipRes.data || []) {
      if (mf.sip_day && Number.isFinite(Number(mf.sip_day))) {
        const sipIso = nextMonthlyDate(todayIso, Number(mf.sip_day));
        if (sipIso >= todayIso && sipIso <= endIso) {
          events.push({
            id: `mf_sip_${mf.id}_${sipIso}`,
            date: sipIso,
            category: "SIP_OR_INVESTMENT",
            title: `${mf.scheme_name || "Mutual Fund"} SIP`,
            amount: Number(mf.sip_amount) > 0 ? Number(mf.sip_amount) : null,
            classification: "ACTUAL_SCHEDULED",
            source: "Mutual Funds",
            frequency: String(mf.sip_frequency || "monthly").toLowerCase(),
          });
        }
      }
    }

    // 3e. Vault document expiry dates
    for (const doc of docsRes.data || []) {
      const exp = typeof doc.expiry_date === "string" ? doc.expiry_date.slice(0, 10) : "";
      if (exp && exp >= todayIso && exp <= endIso) {
        events.push({
          id: `doc_exp_${doc.id}_${exp}`,
          date: exp,
          category: "DOCUMENT_EXPIRY",
          title: `${doc.title} (${doc.document_type}) Expires`,
          amount: null,
          classification: "ACTUAL_SCHEDULED",
          source: "Financial Document Vault",
        });
      }
    }

    // 4. Insurance policy renewals
    for (const pol of insuranceRes.data || []) {
      const ren = typeof pol.renewal_date === "string" ? pol.renewal_date.slice(0, 10) : "";
      if (ren && ren >= todayIso && ren <= endIso) {
        events.push({
          id: `ins_${pol.id}_${ren}`,
          date: ren,
          category: "INSURANCE_RENEWAL",
          title: `${pol.policy_name}${pol.provider ? ` (${pol.provider})` : ""} Renewal`,
          amount: Number.isFinite(Number(pol.premium_amount)) ? Number(pol.premium_amount) : null,
          classification: "ACTUAL_SCHEDULED",
          source: "Wealth Vault · Insurance",
          frequency: pol.premium_frequency || undefined,
        });
      }
    }

    // 5. Retirement account maturity dates
    for (const ret of retirementRes.data || []) {
      const mat = typeof ret.maturity_date === "string" ? ret.maturity_date.slice(0, 10) : "";
      if (mat && mat >= todayIso && mat <= endIso) {
        events.push({
          id: `ret_${ret.id}_${mat}`,
          date: mat,
          category: "RETIREMENT_MATURITY",
          title: `${ret.account_name} (${ret.scheme_type}) Maturity`,
          amount: Number.isFinite(Number(ret.current_balance)) ? Number(ret.current_balance) : null,
          classification: "ACTUAL_SCHEDULED",
          source: "Wealth Vault · Retirement",
        });
      }
    }

    // 6. Statutory Advance Tax / ITR deadlines
    events.push(...getAdvanceTaxDeadlines(todayIso, endIso));

    events.sort((a, b) => a.date.localeCompare(b.date));

    const upcomingOutflowTotal = Math.round(
      events
        .filter((e) => e.amount !== null && e.category !== "EXPECTED_INCOME" && e.category !== "BOND_MATURITY" && e.category !== "BOND_COUPON" && e.category !== "FD_MATURITY" && e.category !== "RETIREMENT_MATURITY")
        .reduce((acc, e) => acc + (e.amount || 0), 0) * 100
    ) / 100;

    return apiSuccess(
      {
        window: { startDate: todayIso, endDate: endIso, horizonDays },
        totalEvents: events.length,
        upcomingOutflowTotal,
        events,
      },
      undefined,
      200,
      req
    );
  },
});
