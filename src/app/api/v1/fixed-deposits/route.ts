import { z } from "zod";
import { createApiRoute } from "@/lib/backend/routeHandler";
import { apiError, apiNotFound, apiSuccess } from "@/utils/apiResponse";
import { supabaseAdmin } from "@/utils/supabase/admin";
import { isValidUuid } from "@/lib/backend/queryParams";
import { roundMoney, sumMoney } from "@/utils/money";
import { invalidateUserCaches } from "@/lib/backend/cacheInvalidation";
import { invokePythonAfce, unwrapPythonAfceData } from "@/lib/backend/pythonAfceClient";
import { isMissingRelationError } from "@/utils/supabaseErrors";
import { coalesceInFlight } from "@/utils/coalesce";
import { getTenantVersionedCache, setTenantVersionedCache } from "@/utils/tenantCache";

const CreateFdSchema = z.object({
  bank_name: z.string().trim().min(1).max(160),
  deposit_name: z.string().trim().max(160).default(""),
  principal_amount: z.number().finite().positive(),
  interest_rate_pct: z.number().finite().min(0).max(50),
  compounding_frequency: z.enum(["MONTHLY", "QUARTERLY", "HALF_YEARLY", "ANNUAL"]).default("QUARTERLY"),
  payout_method: z.enum(["CUMULATIVE", "MONTHLY_PAYOUT", "QUARTERLY_PAYOUT", "ANNUAL_PAYOUT"]).default("CUMULATIVE"),
  start_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  maturity_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  maturity_amount: z.number().finite().nonnegative().nullable().optional(),
  premature_penalty_pct: z.number().finite().min(0).max(10).default(1),
  tds_deducted: z.number().finite().nonnegative().default(0),
  auto_renew: z.boolean().default(false),
  status: z.enum(["ACTIVE", "MATURED", "PREMATURELY_CLOSED"]).default("ACTIVE"),
  linked_account_id: z.string().uuid().nullable().optional(),
  nominee_name: z.string().trim().max(120).nullable().optional(),
  nominee_relation: z.string().trim().max(60).nullable().optional(),
  notes: z.string().max(500).nullable().optional(),
});

const UpdateFdSchema = CreateFdSchema.partial().extend({
  id: z.string().uuid(),
});

interface PythonFdResult {
  id?: string;
  maturity: {
    maturity_value: number;
    interest_earned: number;
    periodic_payout_amount?: number;
    total_payout_received?: number;
  };
  premature: {
    effective_rate_pct: number;
    premature_value: number;
    interest_earned: number;
    full_maturity_value: number;
    penalty_foregone_interest: number;
  } | null;
}

function buildFdCalcInput(fd: Record<string, unknown>, id: string) {
  const principal = Number(fd.principal_amount ?? 0) || 0;
  const rate = Number(fd.interest_rate_pct ?? 0) || 0;
  const penalty = Number(fd.premature_penalty_pct ?? 1) || 0;
  const startMs = Date.parse(String(fd.start_date || ""));
  const matMs = Date.parse(String(fd.maturity_date || ""));
  const nowMs = Date.now();
  const totalDays =
    Number.isFinite(startMs) && Number.isFinite(matMs) && matMs > startMs
      ? Math.max(1, Math.round((matMs - startMs) / 86_400_000))
      : 365;
  const elapsedDays = Number.isFinite(startMs)
    ? Math.max(0, Math.min(totalDays, Math.round((nowMs - startMs) / 86_400_000)))
    : 0;
  const daysToMaturity = Number.isFinite(matMs) ? Math.round((matMs - nowMs) / 86_400_000) : null;
  const payoutMethod = String(fd.payout_method || "CUMULATIVE").toUpperCase();
  const compounding = String(fd.compounding_frequency || "QUARTERLY").toUpperCase();

  return {
    daysToMaturity,
    elapsedDays,
    payoutMethod,
    principal,
    input: {
      id,
      principal,
      annual_rate_pct: rate,
      tenure_days: totalDays,
      compounding_frequency: compounding,
      payout_method: payoutMethod,
      premature_penalty_pct: penalty,
      elapsed_days: elapsedDays,
    },
  };
}

async function computeFdsWithPythonAfce(
  rows: Array<Record<string, unknown>>,
  userId: string
): Promise<{ ok: true; enriched: Array<Record<string, unknown>> } | { ok: false; error: string }> {
  if (rows.length === 0) return { ok: true, enriched: [] };

  const specs = rows.map((row, idx) => buildFdCalcInput(row, String(row.id || idx)));
  const fiCall = await invokePythonAfce<Record<string, unknown>>({
    path: "/api/py/calculations/fixed-income",
    userId,
    method: "POST",
    body: {
      currency: "INR",
      instruments: [],
      fd_calculations: specs.flatMap((s) => {
        const list = [s.input];
        if (s.payoutMethod === "CUMULATIVE" && s.elapsedDays > 0) {
          list.push({
            ...s.input,
            id: `${s.input.id}:accrued`,
            tenure_days: s.elapsedDays,
            elapsed_days: s.elapsedDays,
          });
        }
        return list;
      }),
    },
    timeoutMs: 4500,
  });

  if (!fiCall.ok || !fiCall.data) {
    return { ok: false, error: fiCall.error || "Fixed-income calculation engine (Python AFCE) is unavailable." };
  }

  const unwrapped = unwrapPythonAfceData<{ fd_results?: PythonFdResult[] }>(fiCall.data);
  const byId = new Map<string, PythonFdResult>();
  for (const r of unwrapped.fd_results || []) {
    if (r.id) byId.set(String(r.id), r);
  }

  const enriched = rows.map((fd, idx) => {
    const spec = specs[idx];
    const mainRes = byId.get(spec.input.id);
    if (!mainRes) {
      throw new Error(`Missing Python AFCE result for FD ${spec.input.id}`);
    }
    const accruedRes = byId.get(`${spec.input.id}:accrued`);
    const storedMatAmt = Number(fd.maturity_amount ?? 0) || 0;
    const effectiveMaturityAmt = storedMatAmt > 0 ? storedMatAmt : mainRes.maturity.maturity_value;
    const projectedInterest =
      spec.payoutMethod === "CUMULATIVE"
        ? roundMoney(Math.max(0, effectiveMaturityAmt - spec.principal))
        : mainRes.maturity.interest_earned;

    return {
      ...fd,
      computed_maturity_amount: effectiveMaturityAmt,
      projected_interest_earned: projectedInterest,
      periodic_payout_amount: mainRes.maturity.periodic_payout_amount ?? 0,
      compounding_applied: spec.payoutMethod === "CUMULATIVE",
      current_accrued_value:
        spec.payoutMethod === "CUMULATIVE" && spec.elapsedDays > 0 && accruedRes
          ? accruedRes.maturity.maturity_value
          : roundMoney(spec.principal),
      days_to_maturity: spec.daysToMaturity,
      premature_withdrawal_estimate: mainRes.premature,
    };
  });

  return { ok: true, enriched };
}

export const GET = createApiRoute({
  auth: "required",
  rateLimit: { limit: 60, windowSeconds: 60, keyPrefix: "fd_get" },
  handler: async ({ userId, query, req }) => {
    const bypassCache = query.get("refresh") === "true";
    const cacheLookup = await getTenantVersionedCache<Record<string, unknown>>(
      userId!,
      "fixed_deposits",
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
        | { ok: false; errorStatus: 500 | 503; code: "SCHEMA_MIGRATION_PENDING" | "DATABASE_ERROR" | "SERVICE_UNAVAILABLE"; message: string }
      > => {
        const { data, error } = await supabaseAdmin
          .from("fixed_deposits")
          .select("*")
          .eq("user_id", userId!)
          .order("maturity_date", { ascending: true });

        if (error) {
          if (isMissingRelationError(error)) {
            return {
              ok: false,
              errorStatus: 503,
              code: "SCHEMA_MIGRATION_PENDING",
              message: "Fixed deposits schema migration has not been installed on this database yet.",
            };
          }
          return {
            ok: false,
            errorStatus: 500,
            code: "DATABASE_ERROR",
            message: "Failed to fetch fixed deposits.",
          };
        }

        const fdCalcRes = await computeFdsWithPythonAfce(
          (data || []) as Array<Record<string, unknown>>,
          userId!
        );
        if (!fdCalcRes.ok) {
          return {
            ok: false,
            errorStatus: 503,
            code: "SERVICE_UNAVAILABLE",
            message: "Fixed-income calculation engine (Python AFCE) is temporarily unavailable.",
          };
        }
        const enriched = fdCalcRes.enriched;
        const active = enriched.filter(
          (f) => String(f.status || "ACTIVE") === "ACTIVE"
        );

        return {
          ok: true,
          payload: {
            fixedDeposits: enriched,
            summary: {
              totalPrincipal: sumMoney(active.map((f) => roundMoney(Number(f.principal_amount) || 0))),
              unlinkedPrincipal: sumMoney(
                active
                  .filter((f) => !f.linked_account_id)
                  .map((f) => roundMoney(Number(f.principal_amount) || 0))
              ),
              totalAccruedValue: sumMoney(active.map((f) => roundMoney(Number(f.current_accrued_value || 0)))),
              totalMaturityValue: sumMoney(active.map((f) => roundMoney(Number(f.computed_maturity_amount || 0)))),
              activeCount: active.length,
              maturingWithin60d: active.filter(
                (f) => typeof f.days_to_maturity === "number" && f.days_to_maturity >= 0 && f.days_to_maturity <= 60
              ).length,
            },
          },
        };
      }
    );

    if (!resData.ok) {
      return apiError(resData.message, resData.code, resData.errorStatus, undefined, req);
    }

    setTenantVersionedCache(
      userId!,
      "fixed_deposits",
      "list",
      cacheLookup.version,
      cacheLookup.cacheKey,
      resData.payload,
      { ttlSeconds: 120 }
    );
    return apiSuccess(resData.payload, undefined, 200, req);
  },
});

export const POST = createApiRoute({
  auth: "required",
  rateLimit: { limit: 30, windowSeconds: 60, failClosed: true, keyPrefix: "fd_post" },
  idempotent: true,
  schema: CreateFdSchema,
  handler: async ({ userId, body, req }) => {
    if (body.maturity_date < body.start_date) {
      return apiError("Maturity date cannot precede start date.", "VALIDATION_ERROR", 400, undefined, req);
    }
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

    const totalDays = Math.max(
      1,
      Math.round((Date.parse(body.maturity_date) - Date.parse(body.start_date)) / 86_400_000)
    );
    let computedMaturity = body.maturity_amount;
    if (computedMaturity === undefined || computedMaturity === null) {
      const matCall = await invokePythonAfce<Record<string, unknown>>({
        path: "/api/py/calculations/fixed-income",
        userId: userId!,
        method: "POST",
        body: {
          currency: "INR",
          instruments: [],
          fd_calculations: [
            {
              id: "new_fd",
              principal: body.principal_amount,
              annual_rate_pct: body.interest_rate_pct,
              tenure_days: totalDays,
              compounding_frequency: body.compounding_frequency,
              payout_method: body.payout_method,
            },
          ],
        },
        timeoutMs: 4000,
      });
      if (!matCall.ok || !matCall.data) {
        return apiError(
          "Fixed-income calculation engine (Python AFCE) is temporarily unavailable.",
          "SERVICE_UNAVAILABLE",
          503,
          undefined,
          req
        );
      }
      const unwrapped = unwrapPythonAfceData<{ fd_results?: PythonFdResult[] }>(matCall.data);
      computedMaturity = unwrapped.fd_results?.[0]?.maturity?.maturity_value;
      if (computedMaturity === undefined) {
        return apiError("Failed to compute FD maturity via Python AFCE.", "SERVICE_UNAVAILABLE", 503, undefined, req);
      }
    }

    const { data, error } = await supabaseAdmin
      .from("fixed_deposits")
      .insert({
        ...body,
        maturity_amount: computedMaturity,
        user_id: userId!,
      })
      .select("*")
      .single();

    if (error) {
      return apiError("Failed to create fixed deposit.", "DATABASE_ERROR", 500, undefined, req);
    }

    await invalidateUserCaches(userId!, ["FIXED_DEPOSITS", "ANALYTICS", "PORTFOLIO"]);
    const enrichedRes = await computeFdsWithPythonAfce([data as Record<string, unknown>], userId!);
    const item = enrichedRes.ok ? enrichedRes.enriched[0] : data;
    return apiSuccess({ item }, undefined, 201, req);
  },
});

export const PATCH = createApiRoute({
  auth: "required",
  rateLimit: { limit: 30, windowSeconds: 60, failClosed: true, keyPrefix: "fd_patch" },
  schema: UpdateFdSchema,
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

    const { data: existing, error: fetchError } = await supabaseAdmin
      .from("fixed_deposits")
      .select("*")
      .eq("id", id)
      .eq("user_id", userId!)
      .maybeSingle();

    if (fetchError) {
      return apiError("Failed to fetch fixed deposit.", "DATABASE_ERROR", 500, undefined, req);
    }
    if (!existing) {
      return apiNotFound("Fixed deposit not found.", req);
    }

    const nextStartDate = String(updates.start_date ?? existing.start_date ?? "");
    const nextMaturityDate = String(updates.maturity_date ?? existing.maturity_date ?? "");
    if (nextMaturityDate && nextStartDate && nextMaturityDate < nextStartDate) {
      return apiError("Maturity date cannot precede start date.", "VALIDATION_ERROR", 400, undefined, req);
    }

    const termFieldChanged =
      updates.principal_amount !== undefined ||
      updates.interest_rate_pct !== undefined ||
      updates.compounding_frequency !== undefined ||
      updates.payout_method !== undefined ||
      updates.start_date !== undefined ||
      updates.maturity_date !== undefined;

    let resolvedMaturityAmount = updates.maturity_amount;
    if (termFieldChanged && updates.maturity_amount === undefined && nextStartDate && nextMaturityDate) {
      const totalDays = Math.max(
        1,
        Math.round((Date.parse(nextMaturityDate) - Date.parse(nextStartDate)) / 86_400_000)
      );
      const patchCall = await invokePythonAfce<Record<string, unknown>>({
        path: "/api/py/calculations/fixed-income",
        userId: userId!,
        method: "POST",
        body: {
          currency: "INR",
          instruments: [],
          fd_calculations: [
            {
              id: "patch_fd",
              principal: Number(updates.principal_amount ?? existing.principal_amount ?? 0),
              annual_rate_pct: Number(updates.interest_rate_pct ?? existing.interest_rate_pct ?? 0),
              tenure_days: totalDays,
              compounding_frequency: String(
                updates.compounding_frequency ?? existing.compounding_frequency ?? "QUARTERLY"
              ),
              payout_method: String(updates.payout_method ?? existing.payout_method ?? "CUMULATIVE"),
            },
          ],
        },
        timeoutMs: 4000,
      });
      if (!patchCall.ok || !patchCall.data) {
        return apiError(
          "Fixed-income calculation engine (Python AFCE) is temporarily unavailable.",
          "SERVICE_UNAVAILABLE",
          503,
          undefined,
          req
        );
      }
      const unwrapped = unwrapPythonAfceData<{ fd_results?: PythonFdResult[] }>(patchCall.data);
      resolvedMaturityAmount = unwrapped.fd_results?.[0]?.maturity?.maturity_value;
    }

    const { data, error } = await supabaseAdmin
      .from("fixed_deposits")
      .update({
        ...updates,
        ...(resolvedMaturityAmount !== undefined ? { maturity_amount: resolvedMaturityAmount } : {}),
        updated_at: new Date().toISOString(),
      })
      .eq("id", id)
      .eq("user_id", userId!)
      .select("*")
      .maybeSingle();

    if (error) {
      return apiError("Failed to update fixed deposit.", "DATABASE_ERROR", 500, undefined, req);
    }
    if (!data) {
      return apiNotFound("Fixed deposit not found.", req);
    }

    await invalidateUserCaches(userId!, ["FIXED_DEPOSITS", "ANALYTICS", "PORTFOLIO"]);
    const enrichedRes = await computeFdsWithPythonAfce([data as Record<string, unknown>], userId!);
    const item = enrichedRes.ok ? enrichedRes.enriched[0] : data;
    return apiSuccess({ item }, undefined, 200, req);
  },
});

export const DELETE = createApiRoute({
  auth: "required",
  rateLimit: { limit: 30, windowSeconds: 60, failClosed: true, keyPrefix: "fd_delete" },
  handler: async ({ userId, req }) => {
    const { searchParams } = new URL(req.url);
    const id = searchParams.get("id");
    if (!id || !isValidUuid(id)) {
      return apiError("Valid UUID id is required.", "VALIDATION_ERROR", 400, undefined, req);
    }

    const { error } = await supabaseAdmin.from("fixed_deposits").delete().eq("id", id).eq("user_id", userId!);
    if (error) {
      return apiError("Failed to delete fixed deposit.", "DATABASE_ERROR", 500, undefined, req);
    }

    await invalidateUserCaches(userId!, ["FIXED_DEPOSITS", "ANALYTICS", "PORTFOLIO"]);
    return apiSuccess({ deleted: true, id }, undefined, 200, req);
  },
});
