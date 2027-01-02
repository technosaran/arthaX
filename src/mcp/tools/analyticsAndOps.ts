/**
 * Analytics, Intelligence, Double-Entry Ledger, Reconciliation & Advisory Tools for arthaX MCP Server
 */

import crypto from "node:crypto";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { Database } from "../../types/database.types";
import { getMonthBounds } from "../../lib/backend/queryParams";
import { getCurrentMonthYear, getLocalDateString } from "../../utils/monthUtils";
import {
  computeMonthlyCashflowTotals,
  isTransferOrExcludedExpense,
  isTransferOrExcludedIncome,
  type CashflowExpenseLike,
  type CashflowIncomeLike,
} from "../../utils/expenseFilter";
import {
  getSignedNetExpenseAmount,
  parseExpenseSemantics,
  type ExpenseSemanticInput,
} from "../../utils/transactionSemantics";
import { normalizeCategoryName } from "../../utils/budgetUtils";
import {
  computeMoneyInsights,
  type InsightExpenseEntry,
  type InsightIncomeEntry,
  type InsightInvestmentEntry,
  type InsightsPeriodKey,
} from "../../utils/moneyInsightsEngine";
import { addMoney, mulMoney, roundMoney, subMoney, sumMoney } from "../../utils/money";
import { isMissingRelationError } from "../../utils/supabaseErrors";
import { getUserAccountCreditMetaMap } from "../../lib/backend/accountCreditMeta";
import { postBalancedLedgerJournal } from "../../lib/backend/ledgerJournal";
import {
  recordReconciliationIssueEvent,
  syncUserReconciliationIssues,
} from "../../lib/backend/reconciliationScanner";
import { detectAndParseWhatIfQuery, runDeterministicNlWhatIf } from "../../lib/backend/nlWhatIfEngine";
import { buildLiveUserRagContext, retrieveFinancialRagHybridAsync } from "../../utils/financialRag";
import {
  getCurrentIndianAssessmentYear,
  getFiscalYearDateRange,
  normalizeAssessmentYear,
  resolveTaxYearPreset,
} from "../../utils/taxRules";
import { MONTH_YEAR_REGEX, validateUuid } from "./helpers";

/* -------------------------------------------------------------------------- */
/* 1. DASHBOARD SUMMARY                                                       */
/* -------------------------------------------------------------------------- */
export async function handleGetDashboardSummary(
  db: SupabaseClient<Database>,
  userId: string,
  month?: string
) {
  if (month && !MONTH_YEAR_REGEX.test(month)) {
    throw new Error("Invalid month format: expected YYYY-MM.");
  }
  const activeMonth = month || getCurrentMonthYear();
  const { start: monthStart, nextMonthStart } = getMonthBounds(activeMonth);

  const [accountsRes, expensesRes, incomeRes, transfersRes, goalsRes] = await Promise.all([
    db.from("accounts").select("id, name, type, balance, last_four, classification").eq("user_id", userId),
    db
      .from("expenses")
      .select("id, title, amount, category, account_id, expense_date, notes, tags, transaction_type, transfer_id")
      .eq("user_id", userId)
      .gte("expense_date", monthStart)
      .lt("expense_date", nextMonthStart)
      .order("expense_date", { ascending: false })
      .limit(500),
    db
      .from("income")
      .select("id, title, amount, category, account_id, received_date, notes, tags, transaction_type, transfer_id")
      .eq("user_id", userId)
      .gte("received_date", monthStart)
      .lt("received_date", nextMonthStart)
      .order("received_date", { ascending: false })
      .limit(500),
    db
      .from("transfers")
      .select("id, from_account_id, to_account_id, amount, transfer_date, notes")
      .eq("user_id", userId)
      .gte("transfer_date", monthStart)
      .lt("transfer_date", nextMonthStart)
      .order("transfer_date", { ascending: false })
      .limit(100),
    db
      .from("family_goals")
      .select("id, title, current_amount, target_amount, target_date, status")
      .eq("user_id", userId)
      .order("created_at", { ascending: false })
      .limit(10),
  ]);

  if (accountsRes.error) throw new Error(`Failed to fetch accounts: ${accountsRes.error.message}`);
  if (expensesRes.error) throw new Error(`Failed to fetch expenses: ${expensesRes.error.message}`);
  if (incomeRes.error) throw new Error(`Failed to fetch income: ${incomeRes.error.message}`);

  const expensesData = (expensesRes.data || []) as unknown as CashflowExpenseLike[];
  const incomeData = (incomeRes.data || []) as unknown as CashflowIncomeLike[];
  const monthlySummary = computeMonthlyCashflowTotals(expensesData, incomeData);

  return {
    month: activeMonth,
    monthlySummary,
    accounts: accountsRes.data || [],
    recentExpenses: (expensesRes.data || []).slice(0, 10),
    recentIncome: (incomeRes.data || []).slice(0, 10),
    recentTransfers: (transfersRes.data || []).slice(0, 10),
    goals: goalsRes.data || [],
  };
}

/* -------------------------------------------------------------------------- */
/* 2. MONEY INSIGHTS                                                          */
/* -------------------------------------------------------------------------- */
export async function handleGetMoneyInsights(
  db: SupabaseClient<Database>,
  userId: string,
  params: {
    period?: InsightsPeriodKey;
    fromDate?: string;
    toDate?: string;
    categories?: string[];
  } = {}
) {
  const period: InsightsPeriodKey = params.period || "month";
  const [expRes, incRes, recRes, stockTxRes, mfTxRes] = await Promise.all([
    db
      .from("expenses")
      .select("id, title, amount, category, expense_date, notes, tags, transaction_type, transfer_id, recurring_rule_id")
      .eq("user_id", userId)
      .order("expense_date", { ascending: false })
      .limit(2000),
    db
      .from("income")
      .select("id, title, amount, category, received_date, transaction_type, transfer_id, recurring_rule_id")
      .eq("user_id", userId)
      .order("received_date", { ascending: false })
      .limit(1000),
    db.from("recurring_rules").select("title").eq("user_id", userId).eq("is_active", true),
    db.from("stock_transactions").select("id, symbol, type, quantity, price, amount, transaction_date").eq("user_id", userId).limit(500),
    db.from("mutual_fund_transactions").select("id, scheme_name, type, amount, transaction_date").eq("user_id", userId).limit(500),
  ]);

  if (expRes.error) throw new Error(`Failed to fetch expenses for insights: ${expRes.error.message}`);
  if (incRes.error) throw new Error(`Failed to fetch income for insights: ${incRes.error.message}`);

  const recurringTitles = new Set(
    (recRes.data || []).map((r) => String(r.title || "").trim().toLowerCase()).filter(Boolean)
  );

  const expenses: InsightExpenseEntry[] = [];
  for (const row of (expRes.data || []) as unknown as Array<
    ExpenseSemanticInput & { id: string; title?: string | null; expense_date?: string | null; recurring_rule_id?: string | null }
  >) {
    if (isTransferOrExcludedExpense(row)) continue;
    const sem = parseExpenseSemantics(row);
    if (sem.excludeFromCashflow) continue;
    const net = getSignedNetExpenseAmount(row);
    if (net <= 0) continue;
    const cat = normalizeCategoryName(String(row.category || "Other"));
    const isInv = /invest|sip|mutual\s*fund|equity|ppf|nps/i.test(cat);
    const titleLower = String(row.title || "").trim().toLowerCase();
    const hasRecTag = Array.isArray(row.tags) && row.tags.some((t) => /recurring|auto/i.test(String(t)));
    expenses.push({
      id: row.id,
      title: String(row.title || cat),
      amount: roundMoney(net),
      category: cat,
      date: String(row.expense_date || "").slice(0, 10),
      isRecurring: Boolean(row.recurring_rule_id || hasRecTag || recurringTitles.has(titleLower)),
      isInvestment: isInv,
    });
  }

  const incomes: InsightIncomeEntry[] = [];
  for (const row of (incRes.data || []) as Array<Record<string, unknown>>) {
    if (isTransferOrExcludedIncome(row as { category?: string | null; transaction_type?: string | null; transfer_id?: string | null })) {
      continue;
    }
    const amt = roundMoney(Number(row.amount) || 0);
    if (amt <= 0) continue;
    const cat = String(row.category || "Salary").trim() || "Salary";
    incomes.push({
      id: String(row.id),
      title: String(row.title || cat),
      amount: amt,
      category: cat,
      date: String(row.received_date || "").slice(0, 10),
      isRecurring: Boolean(row.recurring_rule_id || /salary/i.test(cat)),
    });
  }

  const investments: InsightInvestmentEntry[] = [];
  for (const st of stockTxRes.data || []) {
    const r = st as Record<string, unknown>;
    const t = String(r.type || "").toUpperCase();
    if (t !== "BUY" && t !== "SIP") continue;
    const amt = roundMoney(Number(r.amount || 0) || mulMoney(Number(r.quantity) || 0, Number(r.price) || 0));
    if (amt > 0) {
      investments.push({
        id: `st-${String(r.id)}`,
        title: String(r.symbol || "Stock Buy"),
        amount: amt,
        category: "Investment",
        date: String(r.transaction_date || "").slice(0, 10),
      });
    }
  }
  for (const mf of mfTxRes.data || []) {
    const r = mf as Record<string, unknown>;
    const t = String(r.type || "").toUpperCase();
    if (t !== "BUY" && t !== "SIP" && t !== "PURCHASE") continue;
    const amt = roundMoney(Number(r.amount) || 0);
    if (amt > 0) {
      investments.push({
        id: `mf-${String(r.id)}`,
        title: String(r.scheme_name || "Mutual Fund SIP"),
        amount: amt,
        category: "Investment",
        date: String(r.transaction_date || "").slice(0, 10),
      });
    }
  }

  return computeMoneyInsights({
    expenses,
    incomes,
    investments,
    period,
    customFrom: params.fromDate || null,
    customTo: params.toDate || null,
    selectedCategories: params.categories && params.categories.length > 0 ? params.categories : null,
  });
}

/* -------------------------------------------------------------------------- */
/* 3. FINANCIAL CALENDAR                                                      */
/* -------------------------------------------------------------------------- */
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

export async function handleGetFinancialCalendar(
  db: SupabaseClient<Database>,
  userId: string,
  days: number = 90
) {
  const horizonDays = Number.isFinite(days) ? Math.max(7, Math.min(365, Math.trunc(days))) : 90;
  const todayIso = getLocalDateString(new Date(), "Asia/Kolkata");
  const endIso = addDaysIso(todayIso, horizonDays);

  const [accRes, ccMetaMap, recurringRes, bondsRes, insuranceRes, loansRes, fdRes, mfSipRes] = await Promise.all([
    db.from("accounts").select("*").eq("user_id", userId),
    getUserAccountCreditMetaMap(userId).catch(() => ({} as Record<string, Record<string, unknown>>)),
    db.from("recurring_rules").select("id, title, amount, transaction_type, category, frequency, next_run_date, is_active").eq("user_id", userId).eq("is_active", true),
    db.from("bond_holdings").select("*").eq("user_id", userId),
    db.from("insurance_policies").select("id, policy_name, provider, policy_type, premium_amount, premium_frequency, renewal_date, is_active").eq("user_id", userId).eq("is_active", true),
    db.from("loans").select("id, name, emi_amount, emi_due_day, status").eq("user_id", userId),
    db.from("fixed_deposits").select("id, bank_name, deposit_name, principal_amount, maturity_amount, maturity_date, status").eq("user_id", userId),
    db.from("mutual_fund_holdings").select("id, scheme_name, sip_amount, sip_frequency, sip_day, is_sip_active").eq("user_id", userId).eq("is_sip_active", true),
  ]);

  if (accRes.error) throw new Error(`Failed to load calendar accounts: ${accRes.error.message}`);

  const events: Array<{
    id: string;
    date: string;
    category: string;
    title: string;
    amount: number | null;
    source: string;
    frequency?: string;
  }> = [];

  for (const acc of accRes.data || []) {
    const meta = ccMetaMap[acc.id] as { payment_due_day?: number | null } | undefined;
    const dueDay = (acc as Record<string, unknown>).payment_due_day ?? meta?.payment_due_day ?? null;
    if (dueDay && Number.isFinite(Number(dueDay))) {
      const dueIso = nextMonthlyDate(todayIso, Number(dueDay));
      if (dueIso >= todayIso && dueIso <= endIso) {
        events.push({
          id: `cc_${acc.id}_${dueIso}`,
          date: dueIso,
          category: "CREDIT_CARD_DUE",
          title: `${acc.name} Payment Due`,
          amount: Math.abs(Number(acc.balance) || 0) || null,
          source: "Credit Card",
          frequency: "monthly",
        });
      }
    }
  }

  for (const rule of recurringRes.data || []) {
    const nextDate = typeof rule.next_run_date === "string" ? rule.next_run_date.slice(0, 10) : "";
    if (nextDate && nextDate >= todayIso && nextDate <= endIso) {
      events.push({
        id: `rec_${rule.id}_${nextDate}`,
        date: nextDate,
        category: rule.transaction_type === "income" ? "EXPECTED_INCOME" : "RECURRING_BILL",
        title: rule.title || "Recurring Obligation",
        amount: Number(rule.amount) || null,
        source: "Recurring Rules",
        frequency: rule.frequency || undefined,
      });
    }
  }

  for (const bond of bondsRes.data || []) {
    const mat = typeof bond.maturity_date === "string" ? bond.maturity_date.slice(0, 10) : "";
    if (mat && mat >= todayIso && mat <= endIso) {
      events.push({
        id: `bond_${bond.id}_${mat}`,
        date: mat,
        category: "BOND_MATURITY",
        title: `${bond.name || bond.isin || "Bond"} Maturity`,
        amount: mulMoney(Number(bond.quantity || 1), Number(bond.face_value || bond.current_price || 0)) || null,
        source: "Bonds",
      });
    }
    const nextCpn = typeof bond.next_coupon_date === "string" ? bond.next_coupon_date.slice(0, 10) : "";
    if (nextCpn && nextCpn >= todayIso && nextCpn <= endIso) {
      events.push({
        id: `bond_cpn_${bond.id}_${nextCpn}`,
        date: nextCpn,
        category: "BOND_COUPON",
        title: `${bond.name || bond.isin || "Bond"} Coupon Payout`,
        amount: null,
        source: "Bonds",
      });
    }
  }

  for (const fd of fdRes.data || []) {
    if (String(fd.status || "ACTIVE").toUpperCase() !== "ACTIVE") continue;
    const mat = typeof fd.maturity_date === "string" ? fd.maturity_date.slice(0, 10) : "";
    if (mat && mat >= todayIso && mat <= endIso) {
      events.push({
        id: `fd_${fd.id}_${mat}`,
        date: mat,
        category: "FD_MATURITY",
        title: `${fd.deposit_name || fd.bank_name} FD Maturity`,
        amount: Number(fd.maturity_amount ?? fd.principal_amount ?? 0) || null,
        source: "Fixed Deposits",
      });
    }
  }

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
          source: "Loans",
          frequency: "monthly",
        });
      }
    }
  }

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
          source: "Mutual Funds",
        });
      }
    }
  }

  for (const pol of insuranceRes.data || []) {
    const ren = typeof pol.renewal_date === "string" ? pol.renewal_date.slice(0, 10) : "";
    if (ren && ren >= todayIso && ren <= endIso) {
      events.push({
        id: `ins_${pol.id}_${ren}`,
        date: ren,
        category: "INSURANCE_RENEWAL",
        title: `${pol.policy_name}${pol.provider ? ` (${pol.provider})` : ""} Renewal`,
        amount: Number(pol.premium_amount) || null,
        source: "Insurance",
      });
    }
  }

  const startYr = Number(todayIso.slice(0, 4));
  const endYr = Number(endIso.slice(0, 4));
  const taxMilestones = [
    { mmdd: "06-15", label: "Indian Advance Tax Q1 Installment (15%)" },
    { mmdd: "09-15", label: "Indian Advance Tax Q2 Installment (45%)" },
    { mmdd: "12-15", label: "Indian Advance Tax Q3 Installment (75%)" },
    { mmdd: "03-15", label: "Indian Advance Tax Q4 Installment (100%)" },
    { mmdd: "07-31", label: "ITR Statutory Filing Deadline (Non-Audit)" },
  ];
  for (let yr = startYr; yr <= endYr; yr++) {
    for (const m of taxMilestones) {
      const iso = `${yr}-${m.mmdd}`;
      if (iso >= todayIso && iso <= endIso) {
        events.push({ id: `tax_${iso}`, date: iso, category: "TAX_DEADLINE", title: m.label, amount: null, source: "Income Tax Act" });
      }
    }
  }

  events.sort((a, b) => a.date.localeCompare(b.date));

  return {
    window: { startDate: todayIso, endDate: endIso, horizonDays },
    totalEvents: events.length,
    events,
  };
}

/* -------------------------------------------------------------------------- */
/* 4. TAX ANALYSIS                                                            */
/* -------------------------------------------------------------------------- */
export async function handleGetTaxAnalysis(
  db: SupabaseClient<Database>,
  userId: string,
  params: { assessmentYear?: string; taxSlabRate?: number } = {}
) {
  const assessmentYear = normalizeAssessmentYear(params.assessmentYear || getCurrentIndianAssessmentYear());
  const slabRate = Math.min(Math.max(Number.isFinite(params.taxSlabRate) ? params.taxSlabRate! : 0.3, 0), 0.45);
  const { financialYear, start: fyStart, end: fyEnd } = getFiscalYearDateRange(assessmentYear);
  const preset = resolveTaxYearPreset(assessmentYear, null);
  const rules = preset.rules;

  const [stockTxRes, mfTxRes, fnoTradesRes, cryptoTradesRes, retRes, insRes, loansRes] = await Promise.all([
    db.from("stock_transactions").select("symbol, type, quantity, price, brokerage_charges, transaction_date").eq("user_id", userId).order("transaction_date", { ascending: true }).limit(2000),
    db.from("mutual_fund_transactions").select("scheme_code, scheme_name, type, units, nav, transaction_date").eq("user_id", userId).order("transaction_date", { ascending: true }).limit(2000),
    db.from("fno_trades").select("pnl, trade_date").eq("user_id", userId).gte("trade_date", fyStart).lte("trade_date", fyEnd),
    db.from("crypto_trades").select("symbol, side, is_buyer, qty, price, executed_at").eq("user_id", userId).order("executed_at", { ascending: true }).limit(2000),
    db.from("retirement_accounts").select("scheme_type, monthly_contribution").eq("user_id", userId),
    db.from("insurance_policies").select("policy_type, premium_amount, premium_frequency, is_active").eq("user_id", userId),
    db.from("loans").select("loan_type, outstanding_principal, annual_interest_rate, status").eq("user_id", userId),
  ]);

  if (stockTxRes.error) throw new Error(`Failed to fetch stock transactions: ${stockTxRes.error.message}`);

  // FIFO realized equity gains
  const stockLots = new Map<string, Array<{ qty: number; price: number; ms: number }>>();
  let equityLtcgGain = 0;
  let equityStcgGain = 0;
  for (const tx of stockTxRes.data || []) {
    const sym = String(tx.symbol || "").toUpperCase();
    const dt = String(tx.transaction_date || "").slice(0, 10);
    const qty = Number(tx.quantity || 0);
    const price = Number(tx.price || 0);
    const t = String(tx.type || "").toUpperCase();
    if (!sym || !dt || dt > fyEnd || qty <= 0) continue;

    if (t === "BUY" || t === "BONUS" || t === "RIGHTS") {
      const lots = stockLots.get(sym) || [];
      lots.push({ qty, price: t === "BONUS" ? 0 : price, ms: Date.parse(`${dt}T00:00:00Z`) });
      stockLots.set(sym, lots);
    } else if (t === "SELL") {
      const lots = stockLots.get(sym) || [];
      let rem = qty;
      const sellMs = Date.parse(`${dt}T00:00:00Z`);
      while (rem > 0.0001 && lots.length > 0) {
        const lot = lots[0];
        const m = Math.min(rem, lot.qty);
        if (dt >= fyStart) {
          const gain = subMoney(mulMoney(m, price), mulMoney(m, lot.price));
          const days = Math.max(0, Math.floor((sellMs - lot.ms) / 86_400_000));
          if (days >= rules.equity.ltcgThresholdDays) equityLtcgGain = addMoney(equityLtcgGain, gain);
          else equityStcgGain = addMoney(equityStcgGain, gain);
        }
        lot.qty -= m;
        rem -= m;
        if (lot.qty <= 0.0001) lots.shift();
      }
    }
  }

  // FIFO realized MF gains
  const mfLots = new Map<string, Array<{ qty: number; nav: number; ms: number }>>();
  let mfLtcgGain = 0;
  let mfStcgGain = 0;
  for (const tx of mfTxRes.data || []) {
    const code = String(tx.scheme_code || tx.scheme_name || "").toUpperCase();
    const dt = String(tx.transaction_date || "").slice(0, 10);
    const units = Number(tx.units || 0);
    const nav = Number(tx.nav || 0);
    const t = String(tx.type || "").toUpperCase();
    if (!code || !dt || dt > fyEnd || units <= 0) continue;

    if (t === "BUY" || t === "SIP" || t === "PURCHASE" || t === "SWITCH_IN") {
      const lots = mfLots.get(code) || [];
      lots.push({ qty: units, nav, ms: Date.parse(`${dt}T00:00:00Z`) });
      mfLots.set(code, lots);
    } else if (t === "SELL" || t === "REDEEM" || t === "SWITCH_OUT") {
      const lots = mfLots.get(code) || [];
      let rem = units;
      const sellMs = Date.parse(`${dt}T00:00:00Z`);
      while (rem > 0.0001 && lots.length > 0) {
        const lot = lots[0];
        const m = Math.min(rem, lot.qty);
        if (dt >= fyStart) {
          const gain = subMoney(mulMoney(m, nav), mulMoney(m, lot.nav));
          const days = Math.max(0, Math.floor((sellMs - lot.ms) / 86_400_000));
          if (days >= rules.equity.ltcgThresholdDays) mfLtcgGain = addMoney(mfLtcgGain, gain);
          else mfStcgGain = addMoney(mfStcgGain, gain);
        }
        lot.qty -= m;
        rem -= m;
        if (lot.qty <= 0.0001) lots.shift();
      }
    }
  }

  const fnoIncome = sumMoney((fnoTradesRes.data || []).map((t) => roundMoney(Number(t.pnl || 0))));
  const totalEquityLtcg = addMoney(equityLtcgGain, mfLtcgGain);
  const totalEquityStcg = addMoney(equityStcgGain, mfStcgGain);
  const ltcgExemption = rules.equity.ltcgExemptionLimit ?? 125000;
  const taxableLtcg = Math.max(0, subMoney(totalEquityLtcg, ltcgExemption));
  const equityLtcgTax = roundMoney(mulMoney(taxableLtcg, rules.equity.ltcgRate));
  const equityStcgTax = roundMoney(mulMoney(Math.max(0, totalEquityStcg), rules.equity.stcgRate));
  const fnoTax = roundMoney(mulMoney(Math.max(0, fnoIncome), slabRate));

  const cryptoCount = (cryptoTradesRes.data || []).length;
  const totalEstimatedTax = sumMoney([equityLtcgTax, equityStcgTax, fnoTax]);
  const cess = roundMoney(mulMoney(totalEstimatedTax, 0.04));

  const epfPpf80c = Math.min(
    150000,
    roundMoney(
      (retRes.data || [])
        .filter((r) => ["EPF", "PPF", "VPF"].includes(String(r.scheme_type || "").toUpperCase()))
        .reduce((a, r) => a + (Number(r.monthly_contribution) || 0) * 12, 0)
    )
  );
  const nps80ccd1b = Math.min(
    50000,
    roundMoney(
      (retRes.data || [])
        .filter((r) => String(r.scheme_type || "").toUpperCase() === "NPS")
        .reduce((a, r) => a + (Number(r.monthly_contribution) || 0) * 12, 0)
    )
  );
  const annFactor = (f: unknown) => (f === "MONTHLY" ? 12 : f === "QUARTERLY" ? 4 : f === "HALF_YEARLY" ? 2 : 1);
  const health80d = roundMoney(
    (insRes.data || [])
      .filter((i) => i.is_active !== false && ["HEALTH", "CRITICAL_ILLNESS"].includes(String(i.policy_type || "").toUpperCase()))
      .reduce((a, i) => a + (Number(i.premium_amount) || 0) * annFactor(i.premium_frequency), 0)
  );
  const homeLoan24b = Math.min(
    200000,
    roundMoney(
      (loansRes.data || [])
        .filter((l) => String(l.status || "ACTIVE") === "ACTIVE" && String(l.loan_type || "") === "HOME")
        .reduce((a, l) => a + ((Number(l.outstanding_principal) || 0) * (Number(l.annual_interest_rate) || 0)) / 100, 0)
    )
  );

  return {
    assessmentYear: preset.assessmentYear,
    financialYear,
    fiscalYearStart: fyStart,
    fiscalYearEnd: fyEnd,
    taxSlabRate: slabRate,
    rulesVersion: preset.rulesVersion,
    statuteReference: preset.statuteReference,
    realized: {
      equityLtcgGain: roundMoney(totalEquityLtcg),
      equityLtcgExemption: ltcgExemption,
      equityLtcgTaxable: roundMoney(taxableLtcg),
      equityLtcgTax,
      equityStcgGain: roundMoney(totalEquityStcg),
      equityStcgTax,
      fnoIncome: roundMoney(fnoIncome),
      fnoTax,
      cryptoTradesAnalyzed: cryptoCount,
      totalEstimatedTax,
      healthEducationCess: cess,
      totalEstimatedTaxWithCess: addMoney(totalEstimatedTax, cess),
    },
    suggestedDeductions: { epfPpf80c, nps80ccd1b, health80d, homeLoan24bEstimate: homeLoan24b },
  };
}

/* -------------------------------------------------------------------------- */
/* 5. DOUBLE-ENTRY LEDGER JOURNALS                                            */
/* -------------------------------------------------------------------------- */
export interface ManageLedgerJournalsParams {
  action: "list" | "post_manual";
  limit?: number;
  entryDate?: string;
  description?: string;
  entryType?: "ORIGINAL" | "REVERSAL" | "ADJUSTMENT";
  currency?: string;
  postings?: Array<{
    accountCode: string;
    direction: "DEBIT" | "CREDIT";
    amount: number;
    memo?: string;
  }>;
}

export async function handleManageLedgerJournals(
  db: SupabaseClient<Database>,
  userId: string,
  params: ManageLedgerJournalsParams
) {
  if (params.action === "list") {
    const limit = Math.min(200, Math.max(1, params.limit || 50));
    const [journalsRes, accountsRes] = await Promise.all([
      db.from("ledger_journals").select("*").eq("user_id", userId).order("entry_date", { ascending: false }).limit(limit),
      db.from("ledger_accounts").select("*").eq("user_id", userId),
    ]);
    if (journalsRes.error) {
      if (isMissingRelationError(journalsRes.error)) {
        return { journals: [], accounts: [], trialBalance: [], isBalanced: true, migrationPending: true };
      }
      throw new Error(`Failed to fetch ledger journals: ${journalsRes.error.message}`);
    }

    const journals = journalsRes.data || [];
    const accounts = accountsRes.data || [];
    let postings: Array<Record<string, unknown>> = [];
    if (journals.length > 0) {
      const { data: pData } = await db
        .from("ledger_postings")
        .select("*")
        .eq("user_id", userId)
        .in("journal_id", journals.map((j) => j.id));
      postings = (pData || []) as Array<Record<string, unknown>>;
    }

    let totalDebitsPaise = 0;
    let totalCreditsPaise = 0;
    for (const p of postings) {
      const amt = Number(p.amount_paise || 0);
      if (p.direction === "DEBIT") totalDebitsPaise += amt;
      else totalCreditsPaise += amt;
    }

    return {
      journals,
      accounts,
      postingsCount: postings.length,
      totalDebitsInr: totalDebitsPaise / 100,
      totalCreditsInr: totalCreditsPaise / 100,
      isBalanced: totalDebitsPaise === totalCreditsPaise,
    };
  }

  // post_manual
  if (!params.entryDate || !params.description?.trim() || !params.postings || params.postings.length < 2) {
    throw new Error("entryDate, description, and at least 2 balanced postings are required.");
  }
  const postings = params.postings.map((p) => ({
    accountCode: p.accountCode.trim(),
    direction: p.direction,
    amountPaise: Math.round(p.amount * 100),
    memo: p.memo,
  }));
  const debits = postings.filter((p) => p.direction === "DEBIT").reduce((s, p) => s + p.amountPaise, 0);
  const credits = postings.filter((p) => p.direction === "CREDIT").reduce((s, p) => s + p.amountPaise, 0);
  if (debits <= 0 || debits !== credits) {
    throw new Error(`Unbalanced journal: debits (${debits / 100}) must equal credits (${credits / 100}).`);
  }

  const res = await postBalancedLedgerJournal({
    userId,
    entryDate: params.entryDate,
    description: params.description.trim(),
    entryType: params.entryType || "ADJUSTMENT",
    sourceTable: "manual_journal",
    sourceId: crypto.randomUUID(),
    currency: params.currency || "INR",
    postings,
    db,
  });

  if (!res.posted) {
    throw new Error(`Failed to post ledger journal: ${res.skippedReason || "unknown"}`);
  }
  return { success: true, journalId: res.journalId, balanced: true };
}

/* -------------------------------------------------------------------------- */
/* 6. RECONCILIATION ISSUES                                                   */
/* -------------------------------------------------------------------------- */
export async function handleManageReconciliation(
  db: SupabaseClient<Database>,
  userId: string,
  params: {
    action: "list" | "refresh" | "approve" | "resolve" | "dismiss";
    issueId?: string;
    resolutionNote?: string;
  }
) {
  if (params.action === "refresh") {
    await syncUserReconciliationIssues(userId);
  }

  if (params.action === "list" || params.action === "refresh") {
    const { data, error } = await db
      .from("reconciliation_issues")
      .select("*")
      .eq("user_id", userId)
      .order("created_at", { ascending: false })
      .limit(100);
    if (error) throw new Error(`Failed to fetch reconciliation issues: ${error.message}`);
    const issues = data || [];
    return {
      issues,
      summary: {
        total: issues.length,
        open: issues.filter((i) => i.status === "OPEN").length,
        resolved: issues.filter((i) => i.status === "RESOLVED" || i.status === "APPROVED").length,
        dismissed: issues.filter((i) => i.status === "DISMISSED").length,
      },
    };
  }

  const issueId = validateUuid(params.issueId, "issueId");
  const statusMap = { approve: "APPROVED", resolve: "RESOLVED", dismiss: "DISMISSED" } as const;
  const nextStatus = statusMap[params.action];

  const { data: existing } = await db
    .from("reconciliation_issues")
    .select("id, status")
    .eq("id", issueId)
    .eq("user_id", userId)
    .maybeSingle();
  if (!existing) throw new Error("Reconciliation issue not found.");

  const { data, error } = await db
    .from("reconciliation_issues")
    .update({
      status: nextStatus,
      resolution_note: params.resolutionNote || null,
      resolved_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    })
    .eq("id", issueId)
    .eq("user_id", userId)
    .select("*")
    .maybeSingle();
  if (error || !data) throw new Error(`Failed to update reconciliation issue: ${error?.message || "unknown"}`);

  await recordReconciliationIssueEvent({
    userId,
    issueId,
    eventType: nextStatus,
    previousStatus: String(existing.status || "OPEN"),
    newStatus: nextStatus,
    actorRole: "user",
    note: params.resolutionNote || null,
  }).catch(() => {});

  return { success: true, issue: data };
}

/* -------------------------------------------------------------------------- */
/* 7. FINANCIAL ADVISOR & DETERMINISTIC WHAT-IF SIMULATOR                     */
/* -------------------------------------------------------------------------- */
export async function handleAskFinancialAdvisor(
  db: SupabaseClient<Database>,
  userId: string,
  question: string
) {
  const cleanQ = question.trim();
  if (cleanQ.length < 2) throw new Error("Question must be at least 2 characters.");

  const whatIf = detectAndParseWhatIfQuery(cleanQ);
  if (whatIf.isWhatIf) {
    const activeMonth = getCurrentMonthYear();
    const { start: monthStart, nextMonthStart } = getMonthBounds(activeMonth);
    const [accRes, incRes, expRes, stocksRes, mfRes] = await Promise.all([
      db.from("accounts").select("balance, type, classification").eq("user_id", userId),
      db.from("income").select("amount, category, transaction_type, transfer_id").eq("user_id", userId).gte("received_date", monthStart).lt("received_date", nextMonthStart),
      db.from("expenses").select("amount, category, notes, tags, transaction_type, transfer_id").eq("user_id", userId).gte("expense_date", monthStart).lt("expense_date", nextMonthStart),
      db.from("stock_holdings").select("quantity, avg_buy_price").eq("user_id", userId),
      db.from("mutual_fund_holdings").select("units, current_nav, avg_nav, sip_amount").eq("user_id", userId),
    ]);

    let liquidCash = 0;
    let totalLiabilities = 0;
    for (const a of accRes.data || []) {
      const bal = roundMoney(Number(a.balance || 0));
      const isLiab = a.classification === "liability" || /credit|loan/i.test(String(a.type || ""));
      if (isLiab) totalLiabilities = addMoney(totalLiabilities, Math.max(0, bal));
      else liquidCash = addMoney(liquidCash, Math.max(0, bal));
    }
    const cashflow = computeMonthlyCashflowTotals(
      (expRes.data || []) as unknown as CashflowExpenseLike[],
      (incRes.data || []) as unknown as CashflowIncomeLike[]
    );
    const stocksVal = sumMoney(
      (stocksRes.data || []).map((s) => mulMoney(Number(s.quantity || 0), Number(s.avg_buy_price || 0)))
    );
    const mfVal = sumMoney(
      (mfRes.data || []).map((m) => mulMoney(Number(m.units || 0), Number(m.current_nav || m.avg_nav || 0)))
    );

    const simulation = await runDeterministicNlWhatIf(
      whatIf,
      {
        liquidCash,
        investedMarketAssets: addMoney(stocksVal, mfVal),
        otherAssets: 0,
        totalLiabilities,
        monthlyIncome: cashflow.totalIncome,
        monthlyExpense: cashflow.totalExpense,
        hasAccountsData: (accRes.data || []).length > 0,
        hasCashflowData: (incRes.data || []).length > 0 || (expRes.data || []).length > 0,
      },
      userId
    );
    return { mode: "WHAT_IF_SIMULATION", question: cleanQ, simulation };
  }

  const liveCtx = await buildLiveUserRagContext(userId, cleanQ).catch(() => ({
    liveSummary: "",
    ragContext: "",
    sources: [] as Array<{ id: string; title: string; source: string; score: number }>,
  }));
  const rag = await retrieveFinancialRagHybridAsync(cleanQ, [], 5).catch(() => ({
    chunks: [],
    formattedContext: "",
  }));

  return {
    mode: "RAG_ADVISORY_CONTEXT",
    question: cleanQ,
    liveSummary: liveCtx.liveSummary,
    ragContext: liveCtx.ragContext,
    liveSources: liveCtx.sources,
    knowledgeChunks: rag.chunks.map((c) => ({
      id: c.id,
      title: c.title,
      source: c.source,
      score: c.score,
      content: c.content,
    })),
    formattedContext: [liveCtx.ragContext, rag.formattedContext].filter(Boolean).join("\n\n"),
  };
}
