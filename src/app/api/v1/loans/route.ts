import { z } from "zod";
import { createApiRoute } from "@/lib/backend/routeHandler";
import { apiError, apiNotFound, apiSuccess } from "@/utils/apiResponse";
import { supabaseAdmin } from "@/utils/supabase/admin";
import { isValidUuid } from "@/lib/backend/queryParams";
import { roundMoney, sumMoney } from "@/utils/money";
import { invalidateUserCaches } from "@/lib/backend/cacheInvalidation";
import { isMissingRelationError } from "@/utils/supabaseErrors";
import { coalesceInFlight } from "@/utils/coalesce";
import { getTenantVersionedCache, setTenantVersionedCache } from "@/utils/tenantCache";

const CreateLoanSchema = z.object({
  name: z.string().trim().min(1).max(160),
  loan_type: z.enum(["HOME", "VEHICLE", "PERSONAL", "EDUCATION", "BUSINESS", "OTHER"]).default("PERSONAL"),
  lender: z.string().trim().max(120).default(""),
  original_principal: z.number().finite().positive(),
  outstanding_principal: z.number().finite().nonnegative(),
  annual_interest_rate: z.number().finite().min(0).max(100),
  rate_type: z.enum(["FIXED", "FLOATING"]).default("FLOATING"),
  tenure_months: z.number().int().min(1).max(600),
  remaining_months: z.number().int().min(0).max(600).nullable().optional(),
  emi_amount: z.number().finite().nonnegative().default(0),
  payment_frequency: z.enum(["MONTHLY", "QUARTERLY", "CUSTOM"]).default("MONTHLY"),
  emi_due_day: z.number().int().min(1).max(31).nullable().optional(),
  start_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable().optional(),
  maturity_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable().optional(),
  status: z.enum(["ACTIVE", "CLOSED", "PREPAID", "MORATORIUM"]).default("ACTIVE"),
  linked_account_id: z.string().uuid().nullable().optional(),
  notes: z.string().max(500).nullable().optional(),
});

const UpdateLoanSchema = CreateLoanSchema.partial().extend({
  id: z.string().uuid(),
});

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

function computeLoanSummaryFields(loan: Record<string, unknown>) {
  const outstanding = Number(loan.outstanding_principal ?? 0) || 0;
  const apr = Number(loan.annual_interest_rate ?? 0) || 0;
  const remainingMonths = Number(loan.remaining_months ?? loan.tenure_months ?? 12) || 12;
  const storedEmi = Number(loan.emi_amount ?? 0) || 0;

  if (outstanding <= 0 || String(loan.status || "ACTIVE") === "CLOSED") {
    return {
      computed_emi: 0,
      remaining_interest_estimate: 0,
      remaining_total_payable: 0,
    };
  }

  const amort = computeBasicLoanAmortization(
    outstanding,
    apr,
    Math.max(1, remainingMonths),
    storedEmi > 0 ? storedEmi : undefined
  );

  return {
    computed_emi: amort.monthly_emi || storedEmi,
    remaining_interest_estimate: amort.total_interest || 0,
    remaining_total_payable: amort.total_payment || outstanding,
    amortization_months_remaining: amort.tenure_months_actual ?? remainingMonths,
  };
}

export const GET = createApiRoute({
  auth: "required",
  rateLimit: { limit: 60, windowSeconds: 60, keyPrefix: "loans_get" },
  handler: async ({ userId, query, req }) => {
    const bypassCache = query.get("refresh") === "true";
    const cacheLookup = await getTenantVersionedCache<Record<string, unknown>>(
      userId!,
      "loans",
      "list",
      { bypassCache }
    );
    if (!bypassCache && cacheLookup.hit && cacheLookup.data) {
      return apiSuccess(cacheLookup.data, { cached: true }, 200, req);
    }

    const resData = await coalesceInFlight(
      bypassCache ? `${cacheLookup.coalesceKey}:refresh` : cacheLookup.coalesceKey,
      async (): Promise<
        | { ok: true; payload: Record<string, unknown> }
        | { ok: false; errorStatus: 500 | 503; code: "SCHEMA_MIGRATION_PENDING" | "DATABASE_ERROR"; message: string }
      > => {
        const { data, error } = await supabaseAdmin
          .from("loans")
          .select("*")
          .eq("user_id", userId!)
          .order("created_at", { ascending: false });

        if (error) {
          if (isMissingRelationError(error)) {
            return {
              ok: false,
              errorStatus: 503,
              code: "SCHEMA_MIGRATION_PENDING",
              message: "Loans schema migration has not been installed on this database yet.",
            };
          }
          return {
            ok: false,
            errorStatus: 500,
            code: "DATABASE_ERROR",
            message: "Failed to fetch loans.",
          };
        }

        const loans = (data || []).map((l) => ({
          ...l,
          ...computeLoanSummaryFields(l as Record<string, unknown>),
        }));

        const activeLoans = loans.filter((l) => String(l.status || "ACTIVE") === "ACTIVE");
        const totalOutstanding = sumMoney(activeLoans.map((l) => roundMoney(Number(l.outstanding_principal) || 0)));
        const unlinkedOutstanding = sumMoney(
          activeLoans
            .filter((l) => !l.linked_account_id)
            .map((l) => roundMoney(Number(l.outstanding_principal) || 0))
        );
        const totalMonthlyEmi = sumMoney(
          activeLoans.map((l) => roundMoney(Number(l.emi_amount) || Number(l.computed_emi) || 0))
        );
        const weightedNum = activeLoans.reduce(
          (acc, l) => acc + (Number(l.outstanding_principal) || 0) * (Number(l.annual_interest_rate) || 0),
          0
        );
        const weightedAvgRatePct =
          totalOutstanding > 0 ? Math.round((weightedNum / totalOutstanding) * 100) / 100 : 0;

        return {
          ok: true,
          payload: {
            loans,
            summary: {
              totalOutstanding,
              unlinkedOutstanding,
              totalMonthlyEmi,
              activeCount: activeLoans.length,
              weightedAvgRatePct,
            },
          },
        };
      }
    );

    if (!resData.ok) {
      return apiError(resData.message, resData.code, resData.errorStatus, undefined, req);
    }

    setTenantVersionedCache(userId!, "loans", "list", cacheLookup.version, cacheLookup.cacheKey, resData.payload, {
      ttlSeconds: 120,
    });
    return apiSuccess(resData.payload, undefined, 200, req);
  },
});

export const POST = createApiRoute({
  auth: "required",
  rateLimit: { limit: 30, windowSeconds: 60, failClosed: true, keyPrefix: "loans_post" },
  idempotent: true,
  schema: CreateLoanSchema,
  handler: async ({ userId, body, req }) => {
    if (body.linked_account_id) {
      const { data: acc } = await supabaseAdmin
        .from("accounts")
        .select("id")
        .eq("id", body.linked_account_id)
        .eq("user_id", userId!)
        .maybeSingle();
      if (!acc) {
        return apiError("Linked account not found.", "NOT_FOUND", 404, undefined, req);
      }
    }

    let resolvedEmi = body.emi_amount;
    if (!resolvedEmi || resolvedEmi <= 0) {
      const amort = computeBasicLoanAmortization(
        body.outstanding_principal > 0 ? body.outstanding_principal : body.original_principal,
        body.annual_interest_rate,
        body.remaining_months && body.remaining_months > 0 ? body.remaining_months : body.tenure_months
      );
      resolvedEmi = amort.monthly_emi || 0;
    }

    const { data, error } = await supabaseAdmin
      .from("loans")
      .insert({
        ...body,
        emi_amount: resolvedEmi,
        remaining_months: body.remaining_months ?? body.tenure_months,
        user_id: userId!,
      })
      .select("*")
      .single();

    if (error) {
      return apiError("Failed to create loan record.", "DATABASE_ERROR", 500, undefined, req);
    }

    await invalidateUserCaches(userId!, ["LOANS", "ANALYTICS", "PORTFOLIO"]);
    return apiSuccess(
      { item: { ...data, ...computeLoanSummaryFields(data as Record<string, unknown>) } },
      undefined,
      201,
      req
    );
  },
});

export const PATCH = createApiRoute({
  auth: "required",
  rateLimit: { limit: 30, windowSeconds: 60, failClosed: true, keyPrefix: "loans_patch" },
  schema: UpdateLoanSchema,
  handler: async ({ userId, body, req }) => {
    const { id, ...updates } = body;
    if (updates.linked_account_id) {
      const { data: acc } = await supabaseAdmin
        .from("accounts")
        .select("id")
        .eq("id", updates.linked_account_id)
        .eq("user_id", userId!)
        .maybeSingle();
      if (!acc) {
        return apiError("Linked account not found.", "NOT_FOUND", 404, undefined, req);
      }
    }

    const { data, error } = await supabaseAdmin
      .from("loans")
      .update({ ...updates, updated_at: new Date().toISOString() })
      .eq("id", id)
      .eq("user_id", userId!)
      .select("*")
      .maybeSingle();

    if (error) {
      return apiError("Failed to update loan record.", "DATABASE_ERROR", 500, undefined, req);
    }
    if (!data) {
      return apiNotFound("Loan not found.", req);
    }

    await invalidateUserCaches(userId!, ["LOANS", "ANALYTICS", "PORTFOLIO"]);
    return apiSuccess(
      { item: { ...data, ...computeLoanSummaryFields(data as Record<string, unknown>) } },
      undefined,
      200,
      req
    );
  },
});

export const DELETE = createApiRoute({
  auth: "required",
  rateLimit: { limit: 30, windowSeconds: 60, failClosed: true, keyPrefix: "loans_delete" },
  handler: async ({ userId, req }) => {
    const { searchParams } = new URL(req.url);
    const id = searchParams.get("id");
    if (!id || !isValidUuid(id)) {
      return apiError("Valid UUID id is required.", "VALIDATION_ERROR", 400, undefined, req);
    }

    const { error } = await supabaseAdmin.from("loans").delete().eq("id", id).eq("user_id", userId!);
    if (error) {
      return apiError("Failed to delete loan.", "DATABASE_ERROR", 500, undefined, req);
    }

    await invalidateUserCaches(userId!, ["LOANS", "ANALYTICS", "PORTFOLIO"]);
    return apiSuccess({ deleted: true, id }, undefined, 200, req);
  },
});
