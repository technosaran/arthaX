/**
 * Loans & Fixed Deposits Management Tools for arthaX MCP Server
 */

import type { SupabaseClient } from "@supabase/supabase-js";
import type { Database } from "../../types/database.types";
import { roundMoney, sumMoney } from "../../utils/money";
import { invokePythonAfce, unwrapPythonAfceData } from "../../lib/backend/pythonAfceClient";
import {
  ISO_DATE_REGEX,
  safeInvalidateCaches,
  validatePositiveFiniteAmount,
  validateUuid,
  verifyOwnedAccount,
} from "./helpers";

function computeBasicLoanAmortization(
  principal: number,
  aprPct: number,
  tenureMonths: number,
  explicitEmi?: number
) {
  const n = Math.max(1, Math.trunc(tenureMonths));
  const monthlyRate = Math.max(0, aprPct) / 100 / 12;
  let emi = explicitEmi && explicitEmi > 0 ? explicitEmi : 0;
  if (emi <= 0) {
    if (monthlyRate === 0) {
      emi = roundMoney(principal / n);
    } else {
      const factor = Math.pow(1 + monthlyRate, n);
      emi = roundMoney((principal * monthlyRate * factor) / (factor - 1));
    }
  }
  let balance = principal;
  let totalInterest = 0;
  let months = 0;
  while (balance > 0.005 && months < 600) {
    months += 1;
    const interest = roundMoney(balance * monthlyRate);
    let payment = emi;
    if (payment <= interest && monthlyRate > 0) {
      payment = roundMoney(interest + Math.min(balance, 1));
    }
    if (payment >= balance + interest) {
      totalInterest = roundMoney(totalInterest + interest);
      balance = 0;
      break;
    }
    totalInterest = roundMoney(totalInterest + interest);
    balance = roundMoney(balance + interest - payment);
  }
  return {
    monthly_emi: emi,
    total_interest: totalInterest,
    total_payment: roundMoney(principal + totalInterest),
    tenure_months_actual: months,
  };
}

function enrichLoanRow(loan: Record<string, unknown>) {
  const outstanding = Number(loan.outstanding_principal ?? 0) || 0;
  const apr = Number(loan.annual_interest_rate ?? 0) || 0;
  const remainingMonths = Number(loan.remaining_months ?? loan.tenure_months ?? 12) || 12;
  const storedEmi = Number(loan.emi_amount ?? 0) || 0;
  if (outstanding <= 0 || String(loan.status || "ACTIVE") === "CLOSED") {
    return { ...loan, computed_emi: 0, remaining_interest_estimate: 0, remaining_total_payable: 0 };
  }
  const amort = computeBasicLoanAmortization(
    outstanding,
    apr,
    Math.max(1, remainingMonths),
    storedEmi > 0 ? storedEmi : undefined
  );
  return {
    ...loan,
    computed_emi: amort.monthly_emi || storedEmi,
    remaining_interest_estimate: amort.total_interest || 0,
    remaining_total_payable: amort.total_payment || outstanding,
    amortization_months_remaining: amort.tenure_months_actual ?? remainingMonths,
  };
}

export interface ManageLoansParams {
  action: "list" | "create" | "update" | "delete";
  id?: string;
  name?: string;
  loanType?: "HOME" | "VEHICLE" | "PERSONAL" | "EDUCATION" | "BUSINESS" | "OTHER";
  lender?: string;
  originalPrincipal?: number;
  outstandingPrincipal?: number;
  annualInterestRate?: number;
  rateType?: "FIXED" | "FLOATING";
  tenureMonths?: number;
  remainingMonths?: number | null;
  emiAmount?: number;
  paymentFrequency?: "MONTHLY" | "QUARTERLY" | "CUSTOM";
  emiDueDay?: number | null;
  startDate?: string | null;
  maturityDate?: string | null;
  status?: "ACTIVE" | "CLOSED" | "PREPAID" | "MORATORIUM";
  linkedAccountId?: string | null;
  notes?: string | null;
}

export async function handleManageLoans(
  db: SupabaseClient<Database>,
  userId: string,
  params: ManageLoansParams
) {
  if (params.action === "list") {
    const { data, error } = await db
      .from("loans")
      .select("*")
      .eq("user_id", userId)
      .order("created_at", { ascending: false });
    if (error) throw new Error(`Failed to fetch loans: ${error.message}`);

    const loans = (data || []).map((l) => enrichLoanRow(l as Record<string, unknown>));
    const activeLoans = loans.filter((l) => String((l as Record<string, unknown>).status || "ACTIVE") === "ACTIVE");
    const totalOutstanding = sumMoney(
      activeLoans.map((l) => roundMoney(Number((l as Record<string, unknown>).outstanding_principal) || 0))
    );
    const totalMonthlyEmi = sumMoney(
      activeLoans.map((l) =>
        roundMoney(Number((l as Record<string, unknown>).emi_amount) || Number(l.computed_emi) || 0)
      )
    );

    return {
      loans,
      summary: {
        totalOutstanding,
        totalMonthlyEmi,
        activeCount: activeLoans.length,
        totalCount: loans.length,
      },
    };
  }

  if (params.action === "create") {
    if (!params.name?.trim()) throw new Error("Loan name is required.");
    validatePositiveFiniteAmount(params.originalPrincipal ?? 0, "originalPrincipal");
    const outstanding = params.outstandingPrincipal ?? params.originalPrincipal!;
    if (outstanding < 0) throw new Error("outstandingPrincipal cannot be negative.");
    const apr = params.annualInterestRate ?? 0;
    const tenure = Math.max(1, Math.trunc(params.tenureMonths ?? 12));
    if (params.linkedAccountId) await verifyOwnedAccount(db, userId, params.linkedAccountId, "linkedAccountId");

    let resolvedEmi = params.emiAmount ?? 0;
    if (resolvedEmi <= 0) {
      const amort = computeBasicLoanAmortization(
        outstanding > 0 ? outstanding : params.originalPrincipal!,
        apr,
        params.remainingMonths && params.remainingMonths > 0 ? params.remainingMonths : tenure
      );
      resolvedEmi = amort.monthly_emi || 0;
    }

    const { data, error } = await db
      .from("loans")
      .insert({
        user_id: userId,
        name: params.name.trim(),
        loan_type: params.loanType || "PERSONAL",
        lender: params.lender?.trim() || "",
        original_principal: params.originalPrincipal!,
        outstanding_principal: outstanding,
        annual_interest_rate: apr,
        rate_type: params.rateType || "FLOATING",
        tenure_months: tenure,
        remaining_months: params.remainingMonths ?? tenure,
        emi_amount: resolvedEmi,
        payment_frequency: params.paymentFrequency || "MONTHLY",
        emi_due_day: params.emiDueDay ?? null,
        start_date: params.startDate ?? null,
        maturity_date: params.maturityDate ?? null,
        status: params.status || "ACTIVE",
        linked_account_id: params.linkedAccountId ?? null,
        notes: params.notes ?? null,
      })
      .select("*")
      .single();

    if (error || !data) throw new Error(`Failed to create loan: ${error?.message || "unknown error"}`);
    await safeInvalidateCaches(userId, ["LOANS", "ANALYTICS", "PORTFOLIO"]);
    return { success: true, loan: enrichLoanRow(data as Record<string, unknown>) };
  }

  const loanId = validateUuid(params.id, "loan id");

  if (params.action === "delete") {
    const { data, error } = await db
      .from("loans")
      .delete()
      .eq("id", loanId)
      .eq("user_id", userId)
      .select("id")
      .maybeSingle();
    if (error) throw new Error(`Failed to delete loan: ${error.message}`);
    if (!data) throw new Error("Loan not found or unauthorized.");
    await safeInvalidateCaches(userId, ["LOANS", "ANALYTICS", "PORTFOLIO"]);
    return { success: true, deleted: true, id: loanId };
  }

  if (params.linkedAccountId) await verifyOwnedAccount(db, userId, params.linkedAccountId, "linkedAccountId");

  const patch: Record<string, unknown> = { updated_at: new Date().toISOString() };
  if (params.name !== undefined) patch.name = params.name.trim();
  if (params.loanType !== undefined) patch.loan_type = params.loanType;
  if (params.lender !== undefined) patch.lender = params.lender.trim();
  if (params.originalPrincipal !== undefined) patch.original_principal = params.originalPrincipal;
  if (params.outstandingPrincipal !== undefined) patch.outstanding_principal = params.outstandingPrincipal;
  if (params.annualInterestRate !== undefined) patch.annual_interest_rate = params.annualInterestRate;
  if (params.rateType !== undefined) patch.rate_type = params.rateType;
  if (params.tenureMonths !== undefined) patch.tenure_months = params.tenureMonths;
  if (params.remainingMonths !== undefined) patch.remaining_months = params.remainingMonths;
  if (params.emiAmount !== undefined) patch.emi_amount = params.emiAmount;
  if (params.paymentFrequency !== undefined) patch.payment_frequency = params.paymentFrequency;
  if (params.emiDueDay !== undefined) patch.emi_due_day = params.emiDueDay;
  if (params.startDate !== undefined) patch.start_date = params.startDate;
  if (params.maturityDate !== undefined) patch.maturity_date = params.maturityDate;
  if (params.status !== undefined) patch.status = params.status;
  if (params.linkedAccountId !== undefined) patch.linked_account_id = params.linkedAccountId;
  if (params.notes !== undefined) patch.notes = params.notes;

  const { data, error } = await db
    .from("loans")
    .update(patch as never)
    .eq("id", loanId)
    .eq("user_id", userId)
    .select("*")
    .maybeSingle();

  if (error) throw new Error(`Failed to update loan: ${error.message}`);
  if (!data) throw new Error("Loan not found or unauthorized.");
  await safeInvalidateCaches(userId, ["LOANS", "ANALYTICS", "PORTFOLIO"]);
  return { success: true, loan: enrichLoanRow(data as Record<string, unknown>) };
}

export interface ManageFixedDepositsParams {
  action: "list" | "create" | "update" | "delete";
  id?: string;
  bankName?: string;
  depositName?: string;
  principalAmount?: number;
  interestRatePct?: number;
  compoundingFrequency?: "MONTHLY" | "QUARTERLY" | "HALF_YEARLY" | "ANNUAL";
  payoutMethod?: "CUMULATIVE" | "MONTHLY_PAYOUT" | "QUARTERLY_PAYOUT" | "ANNUAL_PAYOUT";
  startDate?: string;
  maturityDate?: string;
  maturityAmount?: number | null;
  prematurePenaltyPct?: number;
  tdsDeducted?: number;
  autoRenew?: boolean;
  status?: "ACTIVE" | "MATURED" | "PREMATURELY_CLOSED";
  linkedAccountId?: string | null;
  nomineeName?: string | null;
  nomineeRelation?: string | null;
  notes?: string | null;
}

interface PythonFdResult {
  id?: string;
  maturity: {
    maturity_value: number;
    interest_earned: number;
    periodic_payout_amount?: number;
  };
  premature: Record<string, unknown> | null;
}

export async function handleManageFixedDeposits(
  db: SupabaseClient<Database>,
  userId: string,
  params: ManageFixedDepositsParams
) {
  if (params.action === "list") {
    const { data, error } = await db
      .from("fixed_deposits")
      .select("*")
      .eq("user_id", userId)
      .order("maturity_date", { ascending: true });
    if (error) throw new Error(`Failed to fetch fixed deposits: ${error.message}`);

    const rows = (data || []) as Array<Record<string, unknown>>;
    let enriched = rows;

    if (rows.length > 0) {
      const specs = rows.map((fd, idx) => {
        const principal = Number(fd.principal_amount ?? 0) || 0;
        const rate = Number(fd.interest_rate_pct ?? 0) || 0;
        const startMs = Date.parse(String(fd.start_date || ""));
        const matMs = Date.parse(String(fd.maturity_date || ""));
        const totalDays =
          Number.isFinite(startMs) && Number.isFinite(matMs) && matMs > startMs
            ? Math.max(1, Math.round((matMs - startMs) / 86_400_000))
            : 365;
        const elapsedDays = Number.isFinite(startMs)
          ? Math.max(0, Math.min(totalDays, Math.round((Date.now() - startMs) / 86_400_000)))
          : 0;
        return {
          id: String(fd.id || idx),
          principal,
          annual_rate_pct: rate,
          tenure_days: totalDays,
          compounding_frequency: String(fd.compounding_frequency || "QUARTERLY").toUpperCase(),
          payout_method: String(fd.payout_method || "CUMULATIVE").toUpperCase(),
          premature_penalty_pct: Number(fd.premature_penalty_pct ?? 1) || 0,
          elapsed_days: elapsedDays,
          daysToMaturity: Number.isFinite(matMs) ? Math.round((matMs - Date.now()) / 86_400_000) : null,
        };
      });

      const fiCall = await invokePythonAfce<Record<string, unknown>>({
        path: "/api/py/calculations/fixed-income",
        userId,
        method: "POST",
        body: { currency: "INR", instruments: [], fd_calculations: specs },
        timeoutMs: 4000,
      }).catch(() => ({ ok: false as const, data: null }));

      if (fiCall.ok && fiCall.data) {
        const unwrapped = unwrapPythonAfceData<{ fd_results?: PythonFdResult[] }>(fiCall.data);
        const byId = new Map((unwrapped.fd_results || []).map((r) => [String(r.id), r]));
        enriched = rows.map((fd, idx) => {
          const spec = specs[idx];
          const res = byId.get(spec.id);
          const storedMat = Number(fd.maturity_amount ?? 0) || 0;
          return {
            ...fd,
            computed_maturity_amount: storedMat > 0 ? storedMat : res?.maturity?.maturity_value ?? spec.principal,
            projected_interest_earned: res?.maturity?.interest_earned ?? 0,
            days_to_maturity: spec.daysToMaturity,
            premature_withdrawal_estimate: res?.premature ?? null,
          };
        });
      }
    }

    const active = enriched.filter((f) => String(f.status || "ACTIVE") === "ACTIVE");
    return {
      fixedDeposits: enriched,
      summary: {
        totalPrincipal: sumMoney(active.map((f) => roundMoney(Number(f.principal_amount) || 0))),
        totalMaturityValue: sumMoney(
          active.map((f) => roundMoney(Number(f.computed_maturity_amount || f.maturity_amount || f.principal_amount) || 0))
        ),
        activeCount: active.length,
        totalCount: enriched.length,
      },
    };
  }

  if (params.action === "create") {
    if (!params.bankName?.trim()) throw new Error("bankName is required.");
    validatePositiveFiniteAmount(params.principalAmount ?? 0, "principalAmount");
    if (params.interestRatePct === undefined || params.interestRatePct < 0) {
      throw new Error("interestRatePct is required and must be >= 0.");
    }
    if (!params.startDate || !ISO_DATE_REGEX.test(params.startDate)) throw new Error("Valid startDate (YYYY-MM-DD) is required.");
    if (!params.maturityDate || !ISO_DATE_REGEX.test(params.maturityDate)) throw new Error("Valid maturityDate (YYYY-MM-DD) is required.");
    if (params.maturityDate < params.startDate) throw new Error("maturityDate cannot precede startDate.");
    if (params.linkedAccountId) await verifyOwnedAccount(db, userId, params.linkedAccountId, "linkedAccountId");

    let maturityAmt = params.maturityAmount;
    if (maturityAmt === undefined || maturityAmt === null) {
      const totalDays = Math.max(1, Math.round((Date.parse(params.maturityDate) - Date.parse(params.startDate)) / 86_400_000));
      const fiCall = await invokePythonAfce<Record<string, unknown>>({
        path: "/api/py/calculations/fixed-income",
        userId,
        method: "POST",
        body: {
          currency: "INR",
          instruments: [],
          fd_calculations: [
            {
              id: "new_fd",
              principal: params.principalAmount!,
              annual_rate_pct: params.interestRatePct,
              tenure_days: totalDays,
              compounding_frequency: params.compoundingFrequency || "QUARTERLY",
              payout_method: params.payoutMethod || "CUMULATIVE",
            },
          ],
        },
        timeoutMs: 4000,
      }).catch(() => ({ ok: false as const, data: null }));

      if (fiCall.ok && fiCall.data) {
        const unwrapped = unwrapPythonAfceData<{ fd_results?: PythonFdResult[] }>(fiCall.data);
        maturityAmt = unwrapped.fd_results?.[0]?.maturity?.maturity_value ?? null;
      }
    }

    const { data, error } = await db
      .from("fixed_deposits")
      .insert({
        user_id: userId,
        bank_name: params.bankName.trim(),
        deposit_name: params.depositName?.trim() || `${params.bankName.trim()} FD`,
        principal_amount: params.principalAmount!,
        interest_rate_pct: params.interestRatePct,
        compounding_frequency: params.compoundingFrequency || "QUARTERLY",
        payout_method: params.payoutMethod || "CUMULATIVE",
        start_date: params.startDate,
        maturity_date: params.maturityDate,
        maturity_amount: maturityAmt ?? null,
        premature_penalty_pct: params.prematurePenaltyPct ?? 1,
        tds_deducted: params.tdsDeducted ?? 0,
        auto_renew: params.autoRenew ?? false,
        status: params.status || "ACTIVE",
        linked_account_id: params.linkedAccountId ?? null,
        nominee_name: params.nomineeName ?? null,
        nominee_relation: params.nomineeRelation ?? null,
        notes: params.notes ?? null,
      })
      .select("*")
      .single();

    if (error || !data) throw new Error(`Failed to create fixed deposit: ${error?.message || "unknown error"}`);
    await safeInvalidateCaches(userId, ["FIXED_DEPOSITS", "ANALYTICS", "PORTFOLIO"]);
    return { success: true, fixedDeposit: data };
  }

  const fdId = validateUuid(params.id, "fixed deposit id");

  if (params.action === "delete") {
    const { data, error } = await db
      .from("fixed_deposits")
      .delete()
      .eq("id", fdId)
      .eq("user_id", userId)
      .select("id")
      .maybeSingle();
    if (error) throw new Error(`Failed to delete fixed deposit: ${error.message}`);
    if (!data) throw new Error("Fixed deposit not found or unauthorized.");
    await safeInvalidateCaches(userId, ["FIXED_DEPOSITS", "ANALYTICS", "PORTFOLIO"]);
    return { success: true, deleted: true, id: fdId };
  }

  if (params.linkedAccountId) await verifyOwnedAccount(db, userId, params.linkedAccountId, "linkedAccountId");

  const patch: Record<string, unknown> = { updated_at: new Date().toISOString() };
  if (params.bankName !== undefined) patch.bank_name = params.bankName.trim();
  if (params.depositName !== undefined) patch.deposit_name = params.depositName.trim();
  if (params.principalAmount !== undefined) patch.principal_amount = params.principalAmount;
  if (params.interestRatePct !== undefined) patch.interest_rate_pct = params.interestRatePct;
  if (params.compoundingFrequency !== undefined) patch.compounding_frequency = params.compoundingFrequency;
  if (params.payoutMethod !== undefined) patch.payout_method = params.payoutMethod;
  if (params.startDate !== undefined) patch.start_date = params.startDate;
  if (params.maturityDate !== undefined) patch.maturity_date = params.maturityDate;
  if (params.maturityAmount !== undefined) patch.maturity_amount = params.maturityAmount;
  if (params.prematurePenaltyPct !== undefined) patch.premature_penalty_pct = params.prematurePenaltyPct;
  if (params.tdsDeducted !== undefined) patch.tds_deducted = params.tdsDeducted;
  if (params.autoRenew !== undefined) patch.auto_renew = params.autoRenew;
  if (params.status !== undefined) patch.status = params.status;
  if (params.linkedAccountId !== undefined) patch.linked_account_id = params.linkedAccountId;
  if (params.nomineeName !== undefined) patch.nominee_name = params.nomineeName;
  if (params.nomineeRelation !== undefined) patch.nominee_relation = params.nomineeRelation;
  if (params.notes !== undefined) patch.notes = params.notes;

  const { data, error } = await db
    .from("fixed_deposits")
    .update(patch as never)
    .eq("id", fdId)
    .eq("user_id", userId)
    .select("*")
    .maybeSingle();

  if (error) throw new Error(`Failed to update fixed deposit: ${error.message}`);
  if (!data) throw new Error("Fixed deposit not found or unauthorized.");
  await safeInvalidateCaches(userId, ["FIXED_DEPOSITS", "ANALYTICS", "PORTFOLIO"]);
  return { success: true, fixedDeposit: data };
}
