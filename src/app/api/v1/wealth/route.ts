import { z } from "zod";
import { createApiRoute } from "@/lib/backend/routeHandler";
import { apiError, apiSuccess } from "@/utils/apiResponse";
import { supabaseAdmin } from "@/utils/supabase/admin";
import { isValidUuid } from "@/lib/backend/queryParams";
import { addMoney, roundMoney, subMoney, sumMoney } from "@/utils/money";
import { invalidateUserCaches } from "@/lib/backend/cacheInvalidation";

const WealthCreateSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("real_estate"),
    name: z.string().trim().min(1).max(160),
    property_type: z.enum(["RESIDENTIAL", "COMMERCIAL", "LAND", "REIT_PHYSICAL", "OTHER"]).default("RESIDENTIAL"),
    purchase_cost: z.number().finite().nonnegative(),
    current_valuation: z.number().finite().nonnegative(),
    outstanding_loan: z.number().finite().nonnegative().default(0),
    linked_loan_account_id: z.string().uuid().nullable().optional(),
    monthly_rental_income: z.number().finite().nonnegative().default(0),
    monthly_maintenance_expense: z.number().finite().nonnegative().default(0),
    annual_property_tax: z.number().finite().nonnegative().default(0),
    purchase_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable().optional(),
    nominee_name: z.string().trim().max(120).nullable().optional(),
    nominee_relation: z.string().trim().max(60).nullable().optional(),
    notes: z.string().max(500).nullable().optional(),
  }),
  z.object({
    kind: z.literal("insurance"),
    policy_name: z.string().trim().min(1).max(160),
    provider: z.string().trim().max(120).default(""),
    policy_type: z.enum(["LIFE", "TERM", "HEALTH", "CRITICAL_ILLNESS", "MOTOR", "HOME", "OTHER"]).default("LIFE"),
    policy_number_masked: z.string().trim().max(40).nullable().optional(),
    coverage_amount: z.number().finite().nonnegative(),
    premium_amount: z.number().finite().nonnegative(),
    premium_frequency: z.enum(["MONTHLY", "QUARTERLY", "HALF_YEARLY", "ANNUAL", "SINGLE"]).default("ANNUAL"),
    renewal_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable().optional(),
    nominee_name: z.string().trim().max(120).nullable().optional(),
    nominee_relation: z.string().trim().max(60).nullable().optional(),
    nominee_share_pct: z.number().finite().min(1).max(100).nullable().optional(),
    document_url: z.string().trim().max(500).nullable().optional(),
    is_active: z.boolean().default(true),
  }),
  z.object({
    kind: z.literal("retirement"),
    account_name: z.string().trim().min(1).max(160),
    scheme_type: z.enum(["EPF", "PPF", "NPS", "VPF", "SUPERANNUATION", "OTHER"]).default("EPF"),
    current_balance: z.number().finite().nonnegative(),
    monthly_contribution: z.number().finite().nonnegative().default(0),
    expected_return_pct: z.number().finite().min(0).max(30).default(8.25),
    maturity_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable().optional(),
    nominee_name: z.string().trim().max(120).nullable().optional(),
    nominee_relation: z.string().trim().max(60).nullable().optional(),
    nominee_share_pct: z.number().finite().min(1).max(100).nullable().optional(),
  }),
]);

const WealthUpdateSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("real_estate"),
    id: z.string().uuid(),
    name: z.string().trim().min(1).max(160).optional(),
    property_type: z.enum(["RESIDENTIAL", "COMMERCIAL", "LAND", "REIT_PHYSICAL", "OTHER"]).optional(),
    purchase_cost: z.number().finite().nonnegative().optional(),
    current_valuation: z.number().finite().nonnegative().optional(),
    outstanding_loan: z.number().finite().nonnegative().optional(),
    linked_loan_account_id: z.string().uuid().nullable().optional(),
    monthly_rental_income: z.number().finite().nonnegative().optional(),
    monthly_maintenance_expense: z.number().finite().nonnegative().optional(),
    annual_property_tax: z.number().finite().nonnegative().optional(),
    purchase_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable().optional(),
    nominee_name: z.string().trim().max(120).nullable().optional(),
    nominee_relation: z.string().trim().max(60).nullable().optional(),
    notes: z.string().max(500).nullable().optional(),
  }),
  z.object({
    kind: z.literal("insurance"),
    id: z.string().uuid(),
    policy_name: z.string().trim().min(1).max(160).optional(),
    provider: z.string().trim().max(120).optional(),
    policy_type: z.enum(["LIFE", "TERM", "HEALTH", "CRITICAL_ILLNESS", "MOTOR", "HOME", "OTHER"]).optional(),
    policy_number_masked: z.string().trim().max(40).nullable().optional(),
    coverage_amount: z.number().finite().nonnegative().optional(),
    premium_amount: z.number().finite().nonnegative().optional(),
    premium_frequency: z.enum(["MONTHLY", "QUARTERLY", "HALF_YEARLY", "ANNUAL", "SINGLE"]).optional(),
    renewal_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable().optional(),
    nominee_name: z.string().trim().max(120).nullable().optional(),
    nominee_relation: z.string().trim().max(60).nullable().optional(),
    nominee_share_pct: z.number().finite().min(1).max(100).nullable().optional(),
    document_url: z.string().trim().max(500).nullable().optional(),
    is_active: z.boolean().optional(),
  }),
  z.object({
    kind: z.literal("retirement"),
    id: z.string().uuid(),
    account_name: z.string().trim().min(1).max(160).optional(),
    scheme_type: z.enum(["EPF", "PPF", "NPS", "VPF", "SUPERANNUATION", "OTHER"]).optional(),
    current_balance: z.number().finite().nonnegative().optional(),
    monthly_contribution: z.number().finite().nonnegative().optional(),
    expected_return_pct: z.number().finite().min(0).max(30).optional(),
    maturity_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable().optional(),
    nominee_name: z.string().trim().max(120).nullable().optional(),
    nominee_relation: z.string().trim().max(60).nullable().optional(),
    nominee_share_pct: z.number().finite().min(1).max(100).nullable().optional(),
  }),
]);

export const GET = createApiRoute({
  auth: "required",
  rateLimit: { limit: 60, windowSeconds: 60, keyPrefix: "wealth_get" },
  handler: async ({ userId, req }) => {
    const [propRes, insRes, retRes] = await Promise.all([
      supabaseAdmin.from("real_estate_properties").select("*").eq("user_id", userId!).order("created_at", { ascending: false }),
      supabaseAdmin.from("insurance_policies").select("*").eq("user_id", userId!).order("created_at", { ascending: false }),
      supabaseAdmin.from("retirement_accounts").select("*").eq("user_id", userId!).order("created_at", { ascending: false }),
    ]);

    if (propRes.error || insRes.error || retRes.error) {
      return apiError("Failed to fetch wealth expansion records.", "DATABASE_ERROR", 500, undefined, req);
    }

    const properties = propRes.data || [];
    const policies = insRes.data || [];
    const retirementAccounts = retRes.data || [];

    const totalPropertyValuation = sumMoney(properties.map((p) => roundMoney(Number(p.current_valuation) || 0)));
    // Prevent double-counting: loans linked to an existing `accounts` liability row are already counted in accounts liabilities.
    const unlinkedPropertyLoans = sumMoney(
      properties
        .filter((p) => !p.linked_loan_account_id)
        .map((p) => roundMoney(Number(p.outstanding_loan) || 0))
    );
    const totalPropertyLoans = sumMoney(properties.map((p) => roundMoney(Number(p.outstanding_loan) || 0)));
    const totalRetirementCorpus = sumMoney(retirementAccounts.map((r) => roundMoney(Number(r.current_balance) || 0)));

    const lifeCover = sumMoney(
      policies
        .filter((p) => p.is_active && ["LIFE", "TERM"].includes(String(p.policy_type).toUpperCase()))
        .map((p) => roundMoney(Number(p.coverage_amount) || 0))
    );
    const healthCover = sumMoney(
      policies
        .filter((p) => p.is_active && ["HEALTH", "CRITICAL_ILLNESS"].includes(String(p.policy_type).toUpperCase()))
        .map((p) => roundMoney(Number(p.coverage_amount) || 0))
    );

    return apiSuccess(
      {
        properties,
        policies,
        retirementAccounts,
        summary: {
          totalPropertyValuation,
          totalPropertyLoans,
          unlinkedPropertyLoans,
          netRealEstateEquity: subMoney(totalPropertyValuation, totalPropertyLoans),
          totalRetirementCorpus,
          netWorthAssetContribution: addMoney(totalPropertyValuation, totalRetirementCorpus),
          netWorthAdditionalLiability: unlinkedPropertyLoans,
          lifeCover,
          healthCover,
        },
      },
      undefined,
      200,
      req
    );
  },
});

export const POST = createApiRoute({
  auth: "required",
  rateLimit: { limit: 30, windowSeconds: 60, failClosed: true, keyPrefix: "wealth_post" },
  idempotent: true,
  schema: WealthCreateSchema,
  handler: async ({ userId, body, req }) => {
    if (body.kind === "real_estate") {
      if (body.linked_loan_account_id) {
        const { data: acc } = await supabaseAdmin
          .from("accounts")
          .select("id")
          .eq("id", body.linked_loan_account_id)
          .eq("user_id", userId!)
          .maybeSingle();
        if (!acc) {
          return apiError("Linked loan account not found.", "NOT_FOUND", 404, undefined, req);
        }
      }
      const { kind: _kind, ...row } = body;
      const { data, error } = await supabaseAdmin
        .from("real_estate_properties")
        .insert({ ...row, user_id: userId! })
        .select("*")
        .single();
      if (error) return apiError("Failed to create property record.", "DATABASE_ERROR", 500, undefined, req);
      await invalidateUserCaches(userId!, ["ANALYTICS", "PORTFOLIO"]);
      return apiSuccess({ item: data }, undefined, 201, req);
    }

    if (body.kind === "insurance") {
      const { kind: _kind, ...row } = body;
      const { data, error } = await supabaseAdmin
        .from("insurance_policies")
        .insert({ ...row, user_id: userId! })
        .select("*")
        .single();
      if (error) return apiError("Failed to create insurance policy.", "DATABASE_ERROR", 500, undefined, req);
      await invalidateUserCaches(userId!, ["TAX", "ANALYTICS", "PORTFOLIO"]);
      return apiSuccess({ item: data }, undefined, 201, req);
    }

    const { kind: _kind, ...row } = body;
    const { data, error } = await supabaseAdmin
      .from("retirement_accounts")
      .insert({ ...row, user_id: userId! })
      .select("*")
      .single();
    if (error) return apiError("Failed to create retirement account.", "DATABASE_ERROR", 500, undefined, req);
    await invalidateUserCaches(userId!, ["ANALYTICS", "PORTFOLIO"]);
    return apiSuccess({ item: data }, undefined, 201, req);
  },
});

export const PATCH = createApiRoute({
  auth: "required",
  rateLimit: { limit: 30, windowSeconds: 60, failClosed: true, keyPrefix: "wealth_patch" },
  schema: WealthUpdateSchema,
  handler: async ({ userId, body, req }) => {
    const tableMap = {
      real_estate: "real_estate_properties",
      insurance: "insurance_policies",
      retirement: "retirement_accounts",
    } as const;

    if (body.kind === "real_estate" && body.linked_loan_account_id) {
      const { data: acc } = await supabaseAdmin
        .from("accounts")
        .select("id")
        .eq("id", body.linked_loan_account_id)
        .eq("user_id", userId!)
        .maybeSingle();
      if (!acc) {
        return apiError("Linked loan account not found.", "NOT_FOUND", 404, undefined, req);
      }
    }

    const table = tableMap[body.kind];
    const { kind: _kind, id, ...updates } = body;
    const { data, error } = await supabaseAdmin
      .from(table)
      .update({ ...updates, updated_at: new Date().toISOString() })
      .eq("id", id)
      .eq("user_id", userId!)
      .select("*")
      .maybeSingle();

    if (error) {
      return apiError("Failed to update wealth record.", "DATABASE_ERROR", 500, undefined, req);
    }
    if (!data) {
      return apiError("Record not found or unauthorized.", "NOT_FOUND", 404, undefined, req);
    }
    await invalidateUserCaches(
      userId!,
      body.kind === "insurance" ? ["TAX", "ANALYTICS", "PORTFOLIO"] : ["ANALYTICS", "PORTFOLIO"]
    );
    return apiSuccess({ item: data }, undefined, 200, req);
  },
});

export const DELETE = createApiRoute({
  auth: "required",
  rateLimit: { limit: 30, windowSeconds: 60, failClosed: true, keyPrefix: "wealth_delete" },
  handler: async ({ userId, req }) => {
    const { searchParams } = new URL(req.url);
    const kind = searchParams.get("kind");
    const id = searchParams.get("id");
    if (!id || !isValidUuid(id)) {
      return apiError("Valid UUID id is required.", "VALIDATION_ERROR", 400, undefined, req);
    }
    const tableMap: Record<string, string> = {
      real_estate: "real_estate_properties",
      insurance: "insurance_policies",
      retirement: "retirement_accounts",
    };
    const table = kind ? tableMap[kind] : undefined;
    if (!table) {
      return apiError("Valid kind (real_estate, insurance, retirement) is required.", "VALIDATION_ERROR", 400, undefined, req);
    }

    const { error } = await supabaseAdmin.from(table).delete().eq("id", id).eq("user_id", userId!);
    if (error) {
      return apiError("Failed to delete record.", "DATABASE_ERROR", 500, undefined, req);
    }
    await invalidateUserCaches(
      userId!,
      kind === "insurance" ? ["TAX", "ANALYTICS", "PORTFOLIO"] : ["ANALYTICS", "PORTFOLIO"]
    );
    return apiSuccess({ deleted: true, id }, undefined, 200, req);
  },
});
