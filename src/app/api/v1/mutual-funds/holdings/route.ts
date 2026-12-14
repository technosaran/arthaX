import { supabaseAdmin } from "@/utils/supabase/admin";
import { apiError, apiNotFound, safeServerErrorMessage } from "@/utils/apiResponse";
import { createApiRoute } from "@/lib/backend/routeHandler";
import { invalidateUserCaches } from "@/lib/backend/cacheInvalidation";
import { verifyUserAccountOwnership } from "@/lib/backend/accountOwnership";
import { executeOptimisticHoldingWrite } from "@/lib/backend/optimisticWrite";
import { isValidUuid } from "@/lib/backend/queryParams";
import { logger } from "@/utils/logger";
import {
  addMoney,
  divMoney,
  roundMoney,
  mulMoney,
} from "@/utils/money";
import { z } from "zod";

const AddMutualFundSchema = z
  .object({
    scheme_code: z.string().min(1, "Scheme code is required"),
    scheme_name: z.string().min(1, "Scheme name is required").max(300),
    fund_house: z.string().default("Other"),
    category: z.string().default("Equity"),
    sub_category: z.string().optional().nullable(),
    plan_type: z.enum(["Direct", "Regular"]).default("Direct"),
    dividend_option: z.enum(["Growth", "IDCW", "Bonus"]).default("Growth"),
    folio_number: z.string().default("COIN_DEMAT"),
    units: z.number().positive("Units must be greater than 0"),
    avg_nav: z.number().nonnegative("NAV must be non-negative"),
    invested_amount: z.number().nonnegative().optional(),
    current_nav: z.number().nonnegative().optional(),
    nav_date: z.string().optional().nullable(),
    isin: z.string().optional().nullable(),
    is_sip_active: z.boolean().default(false),
    sip_amount: z.number().min(0).default(0),
    sip_frequency: z.enum(["WEEKLY", "MONTHLY", "QUARTERLY"]).default("MONTHLY"),
    sip_day: z.number().min(1).max(31).default(1),
    sip_step_up_percent: z.number().min(0).default(0),
    account_id: z.string().uuid().optional().nullable(),
    notes: z.string().max(500).optional().nullable(),
    transaction_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  })
  .strict();

const UpdateMutualFundSchema = z
  .object({
    id: z.string().uuid("Invalid holding ID"),
    scheme_code: z.string().min(1).optional(),
    scheme_name: z.string().min(1).max(300).optional(),
    fund_house: z.string().optional(),
    category: z.string().optional(),
    sub_category: z.string().optional().nullable(),
    folio_number: z.string().optional(),
    units: z.number().min(0).optional(),
    avg_nav: z.number().min(0).optional(),
    invested_amount: z.number().min(0).optional(),
    current_nav: z.number().min(0).optional(),
    equity_allocation_pct: z.number().min(0).max(100).optional().nullable(),
    is_sip_active: z.boolean().optional(),
    sip_amount: z.number().min(0).optional(),
    sip_frequency: z.enum(["WEEKLY", "MONTHLY", "QUARTERLY"]).optional(),
    sip_day: z.number().min(1).max(31).optional(),
    sip_step_up_percent: z.number().min(0).optional(),
    account_id: z.string().uuid().optional().nullable(),
    notes: z.string().max(500).optional().nullable(),
  })
  .strict();

// GET: Fetch all mutual fund holdings and transactions for the authenticated user
export const GET = createApiRoute({
  rateLimit: { limit: 120, windowSeconds: 60 },
  handler: async ({ userId, req }) => {
    const [holdingsRes, transactionsRes] = await Promise.all([
      supabaseAdmin
        .from("mutual_fund_holdings")
        .select("*")
        .eq("user_id", userId!)
        .order("created_at", { ascending: false }),
      supabaseAdmin
        .from("mutual_fund_transactions")
        .select("*")
        .eq("user_id", userId!)
        .order("transaction_date", { ascending: false })
        .limit(100),
    ]);

    if (holdingsRes.error) {
      logger.error("Failed to fetch mutual fund holdings", "MutualFundsAPI", { error: holdingsRes.error.message });
      return apiError("Failed to fetch mutual fund holdings.", "INTERNAL_SERVER_ERROR", 500, undefined, req);
    }
    if (transactionsRes.error) {
      logger.error("Failed to fetch mutual fund transactions", "MutualFundsAPI", { error: transactionsRes.error.message });
      return apiError("Failed to fetch mutual fund transactions.", "INTERNAL_SERVER_ERROR", 500, undefined, req);
    }

    return {
      holdings: holdingsRes.data || [],
      transactions: transactionsRes.data || [],
    };
  },
});

// POST: Add a new holding or average into an existing scheme holding
export const POST = createApiRoute({
  rateLimit: { limit: 60, windowSeconds: 60, failClosed: true },
  idempotent: true,
  schema: AddMutualFundSchema,
  handler: async ({ userId, body, req }) => {
    const {
      scheme_code,
      scheme_name,
      fund_house,
      category,
      sub_category,
      plan_type,
      dividend_option,
      folio_number,
      units,
      avg_nav,
      invested_amount: reqInvested,
      current_nav: reqCurrentNav,
      nav_date,
      isin,
      is_sip_active,
      sip_amount,
      sip_frequency,
      sip_day,
      sip_step_up_percent,
      account_id,
      notes,
      transaction_date,
    } = body;

    if (account_id) {
      const own = await verifyUserAccountOwnership(userId!, account_id);
      if (!own.valid) {
        return apiError(own.message || "Forbidden account_id", "FORBIDDEN", own.reason === "DATABASE_ERROR" ? 500 : 403, undefined, req);
      }
    }

    const actualInvested = reqInvested !== undefined ? roundMoney(reqInvested) : roundMoney(mulMoney(units, avg_nav));
    const actualCurrentNav = reqCurrentNav !== undefined ? reqCurrentNav : avg_nav;

    const { data: existingHolding, error: existingHoldingErr } = await supabaseAdmin
      .from("mutual_fund_holdings")
      .select("*")
      .eq("user_id", userId!)
      .eq("scheme_code", scheme_code)
      .eq("folio_number", folio_number)
      .maybeSingle();

    if (existingHoldingErr) {
      logger.error("Failed to check existing mutual fund holding", "MutualFundsAPI", existingHoldingErr, { userId });
      return apiError(
        safeServerErrorMessage(existingHoldingErr, "Failed to look up mutual fund holding."),
        "DATABASE_ERROR",
        500,
        undefined,
        req
      );
    }

    let holdingId: string;
    let finalHolding: Record<string, unknown>;
    let createdNewHolding = false;

    if (existingHolding) {
      const existingUnits = Number(existingHolding.units) || 0;
      const existingAvgNav = Number(existingHolding.avg_nav) || 0;
      const existingInvested = Number(existingHolding.invested_amount) > 0
        ? Number(existingHolding.invested_amount)
        : roundMoney(mulMoney(existingUnits, existingAvgNav));
      const newPurchaseInvested = actualInvested;
      const totalUnits = Number(addMoney(existingUnits, units).toFixed(4));

      const totalInvested = addMoney(existingInvested, newPurchaseInvested);
      const newAvgNav =
        totalUnits > 0
          ? Number(divMoney(totalInvested, totalUnits).toFixed(4))
          : avg_nav;

      const updateFields = {
        units: totalUnits,
        avg_nav: newAvgNav,
        invested_amount: totalInvested,
        current_nav: actualCurrentNav,
        nav_date: nav_date || existingHolding.nav_date,
        is_sip_active: is_sip_active !== undefined ? is_sip_active : existingHolding.is_sip_active,
        sip_amount: sip_amount > 0 ? sip_amount : existingHolding.sip_amount,
        sip_frequency: sip_frequency || existingHolding.sip_frequency,
        sip_day: sip_day || existingHolding.sip_day,
        sip_step_up_percent: sip_step_up_percent || existingHolding.sip_step_up_percent,
        account_id: account_id || existingHolding.account_id,
        notes: notes || existingHolding.notes,
        updated_at: new Date().toISOString(),
      };

      const { conflict, error: updateErr } = await executeOptimisticHoldingWrite(
        supabaseAdmin
          .from("mutual_fund_holdings")
          .update(updateFields)
          .eq("id", existingHolding.id)
          .eq("user_id", userId!)
          .eq("units", existingHolding.units)
      );

      if (conflict) {
        return apiError("Concurrent mutual fund holding update detected. Please retry.", "CONFLICT", 409, undefined, req);
      }
      if (updateErr) {
        logger.error("Failed updating MF holding", "MutualFundsAPI", updateErr, { userId });
        return apiError(safeServerErrorMessage(updateErr, "Failed to update mutual fund holding."), "INTERNAL_SERVER_ERROR", 500, undefined, req);
      }

      holdingId = existingHolding.id;
      finalHolding = { ...existingHolding, ...updateFields };
    } else {
      const { data: inserted, error: insertErr } = await supabaseAdmin
        .from("mutual_fund_holdings")
        .insert({
          user_id: userId!,
          scheme_code,
          scheme_name,
          fund_house,
          category,
          sub_category: sub_category || null,
          plan_type,
          dividend_option,
          folio_number,
          units,
          avg_nav,
          invested_amount: actualInvested,
          current_nav: actualCurrentNav,
          previous_nav: actualCurrentNav,
          nav_date: nav_date || new Date().toISOString().split("T")[0],
          isin: isin || null,
          is_sip_active,
          sip_amount,
          sip_frequency,
          sip_day,
          sip_step_up_percent,
          account_id: account_id || null,
          notes: notes || null,
          classification_source: "USER_DECLARED",
          verified_by: "USER",
          verified_at: null,
          source_reference: null,
          classification_date: null,
          classification_version: null,
          provenance_record: null,
        })
        .select()
        .single();

      if (insertErr) {
        logger.error("Failed inserting MF holding", "MutualFundsAPI", insertErr, { userId });
        return apiError(safeServerErrorMessage(insertErr, "Failed to create mutual fund holding."), "INTERNAL_SERVER_ERROR", 500, undefined, req);
      }

      holdingId = inserted.id;
      finalHolding = inserted;
      createdNewHolding = true;
    }

    // Automatically record investment transaction (compensating rollback on failure)
    const txType = is_sip_active ? "SIP" : "BUY";
    const { error: txErr } = await supabaseAdmin.from("mutual_fund_transactions").insert({
      user_id: userId!,
      holding_id: holdingId,
      scheme_code,
      scheme_name,
      type: txType,
      units,
      nav: avg_nav,
      amount: actualInvested,
      transaction_date: transaction_date || new Date().toISOString().split("T")[0],
      notes: notes || (is_sip_active ? "Initial SIP investment" : "Lumpsum investment"),
    });
    if (txErr) {
      logger.error("Failed to record MF BUY transaction; rolling back holding mutation", "MutualFundsAPI", txErr, {
        userId,
        holdingId,
      });
      if (createdNewHolding) {
        await supabaseAdmin.from("mutual_fund_holdings").delete().eq("id", holdingId).eq("user_id", userId!);
      } else if (existingHolding) {
        await supabaseAdmin
          .from("mutual_fund_holdings")
          .update({
            units: existingHolding.units,
            avg_nav: existingHolding.avg_nav,
            invested_amount: existingHolding.invested_amount,
            current_nav: existingHolding.current_nav,
            nav_date: existingHolding.nav_date,
            is_sip_active: existingHolding.is_sip_active,
            sip_amount: existingHolding.sip_amount,
            sip_frequency: existingHolding.sip_frequency,
            sip_day: existingHolding.sip_day,
            sip_step_up_percent: existingHolding.sip_step_up_percent,
            account_id: existingHolding.account_id,
            notes: existingHolding.notes,
            updated_at: existingHolding.updated_at,
          })
          .eq("id", holdingId)
          .eq("user_id", userId!);
      }
      return apiError(
        safeServerErrorMessage(txErr, "Failed to record mutual fund transaction; holding change rolled back."),
        "DATABASE_ERROR",
        500,
        undefined,
        req
      );
    }

    await invalidateUserCaches(userId, ["MUTUAL_FUNDS", "PORTFOLIO", "ANALYTICS"]);

    return finalHolding;
  },
});

// PUT: Update holding details
export const PUT = createApiRoute({
  rateLimit: { limit: 60, windowSeconds: 60, failClosed: true },
  schema: UpdateMutualFundSchema,
  handler: async ({ userId, body, req }) => {
    const { id, ...updates } = body;

    if (updates.account_id) {
      const own = await verifyUserAccountOwnership(userId!, updates.account_id);
      if (!own.valid) {
        return apiError(own.message || "Forbidden account_id", "FORBIDDEN", own.reason === "DATABASE_ERROR" ? 500 : 403, undefined, req);
      }
    }

    const updatePayload: Record<string, unknown> = {
      ...updates,
      updated_at: new Date().toISOString(),
    };
    if (
      updates.category !== undefined ||
      updates.sub_category !== undefined ||
      updates.scheme_code !== undefined ||
      updates.scheme_name !== undefined ||
      updates.equity_allocation_pct !== undefined
    ) {
      updatePayload.classification_source = "USER_DECLARED";
      updatePayload.verified_by = "USER";
      updatePayload.verified_at = null;
      updatePayload.source_reference = null;
      updatePayload.classification_date = null;
      updatePayload.classification_version = null;
      updatePayload.provenance_record = null;
    }

    if ((updates.units !== undefined || updates.avg_nav !== undefined) && updates.invested_amount === undefined) {
      if (updates.units !== undefined && updates.avg_nav !== undefined) {
        updatePayload.invested_amount = roundMoney(mulMoney(updates.units, updates.avg_nav));
      } else {
        const { data: currentMf, error: currMfErr } = await supabaseAdmin
          .from("mutual_fund_holdings")
          .select("units, avg_nav")
          .eq("id", id)
          .eq("user_id", userId!)
          .maybeSingle();
        if (currMfErr) {
          logger.error("Failed fetching MF holding for update", "MutualFundsAPI", currMfErr, { userId });
          return apiError(safeServerErrorMessage(currMfErr, "Failed to load mutual fund holding."), "INTERNAL_SERVER_ERROR", 500, undefined, req);
        }
        if (!currentMf) {
          return apiNotFound("Mutual fund holding not found", req);
        }
        const nextUnits = updates.units ?? Number(currentMf.units);
        const nextAvgNav = updates.avg_nav ?? Number(currentMf.avg_nav);
        updatePayload.invested_amount = roundMoney(mulMoney(nextUnits, nextAvgNav));
      }
    }

    const { data: updated, error: updateErr } = await supabaseAdmin
      .from("mutual_fund_holdings")
      .update(updatePayload)
      .eq("id", id)
      .eq("user_id", userId!)
      .select()
      .maybeSingle();

    if (updateErr) {
      logger.error("Failed patching MF holding", "MutualFundsAPI", updateErr, { userId });
      return apiError(safeServerErrorMessage(updateErr, "Failed to update mutual fund holding."), "INTERNAL_SERVER_ERROR", 500, undefined, req);
    }
    if (!updated) {
      return apiNotFound("Mutual fund holding not found", req);
    }

    await invalidateUserCaches(userId, ["MUTUAL_FUNDS", "PORTFOLIO", "ANALYTICS"]);

    return updated;
  },
});

// DELETE: Delete a mutual fund holding
export const DELETE = createApiRoute({
  rateLimit: { limit: 60, windowSeconds: 60, failClosed: true },
  handler: async ({ userId, query, req }) => {
    const id = query.get("id");

    if (!isValidUuid(id)) {
      return apiError("Valid holding ID is required", "BAD_REQUEST", 400, undefined, req);
    }

    const { data: deleted, error: delErr } = await supabaseAdmin
      .from("mutual_fund_holdings")
      .delete()
      .eq("id", id)
      .eq("user_id", userId!)
      .select("id")
      .maybeSingle();

    if (delErr) {
      logger.error("Failed deleting MF holding", "MutualFundsAPI", delErr, { userId });
      return apiError(safeServerErrorMessage(delErr, "Failed to delete mutual fund holding."), "INTERNAL_SERVER_ERROR", 500, undefined, req);
    }
    if (!deleted) {
      return apiNotFound("Mutual fund holding not found", req);
    }

    await invalidateUserCaches(userId, ["MUTUAL_FUNDS", "PORTFOLIO", "ANALYTICS"]);

    return { deletedId: id };
  },
});
