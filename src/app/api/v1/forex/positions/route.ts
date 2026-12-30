import { z } from "zod";
import { createApiRoute } from "@/lib/backend/routeHandler";
import { apiError, apiNotFound, apiSuccess, safeServerErrorMessage } from "@/utils/apiResponse";
import { supabaseAdmin } from "@/utils/supabase/admin";
import { isMissingRelationError } from "@/utils/supabaseErrors";
import { invalidateUserCaches } from "@/lib/backend/cacheInvalidation";
import { fetchBatchForexRates } from "@/lib/backend/marketValuation";
import {
  calculateForexRealizedPnl,
  DEFAULT_FOREX_PAIRS,
  evaluateForexPortfolio,
  normalizeForexPair,
  type ForexPositionRecord,
} from "@/utils/forexCalculations";
import { getLocalDateString } from "@/utils/monthUtils";
import { roundMoney } from "@/utils/money";
import { logger } from "@/utils/logger";

const AddForexPositionSchema = z.object({
  pair: z.string().min(6).max(15),
  direction: z.enum(["LONG", "SHORT"]),
  market_type: z
    .enum(["SPOT", "CURRENCY_FUTURES", "CURRENCY_OPTIONS", "FORWARD"])
    .default("SPOT"),
  units: z.number().finite().positive("Units must be strictly positive"),
  entry_rate: z.number().finite().positive("Entry rate must be strictly positive"),
  current_rate: z.number().finite().positive().optional().nullable(),
  margin_used: z.number().finite().nonnegative().default(0),
  margin_currency: z.string().trim().length(3).default("INR"),
  broker: z.string().trim().max(80).optional().nullable(),
  opened_at: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Expected YYYY-MM-DD").optional(),
  fees: z.number().finite().nonnegative().default(0),
  notes: z.string().trim().max(500).optional().nullable(),
});

const SquareOffForexPositionSchema = z.object({
  action: z.literal("SQUARE_OFF"),
  id: z.string().uuid("Invalid position ID"),
  exit_rate: z.number().finite().positive("Exit rate must be strictly positive"),
  units: z.number().finite().positive().optional().nullable(),
  fees: z.number().finite().nonnegative().default(0),
  exit_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  notes: z.string().trim().max(500).optional().nullable(),
});

const UpdateForexPositionSchema = z.object({
  id: z.string().uuid("Invalid position ID"),
  current_rate: z.number().finite().positive().optional().nullable(),
  margin_used: z.number().finite().nonnegative().optional(),
  broker: z.string().trim().max(80).optional().nullable(),
  notes: z.string().trim().max(500).optional().nullable(),
});

export const GET = createApiRoute({
  auth: "required",
  rateLimit: { limit: 90, windowSeconds: 60, keyPrefix: "forex_positions_get" },
  handler: async ({ userId, query, req }) => {
    const refreshRates = query.get("refresh") === "true";

    const [positionsRes, tradesRes] = await Promise.all([
      supabaseAdmin
        .from("forex_positions")
        .select("*")
        .eq("user_id", userId!)
        .order("opened_at", { ascending: false })
        .order("created_at", { ascending: false })
        .limit(500),
      supabaseAdmin
        .from("forex_trades")
        .select("*")
        .eq("user_id", userId!)
        .order("trade_date", { ascending: false })
        .order("created_at", { ascending: false })
        .limit(500),
    ]);

    if (positionsRes.error) {
      if (isMissingRelationError(positionsRes.error)) {
        const ratesRes = await fetchBatchForexRates(DEFAULT_FOREX_PAIRS, {
          forceRefresh: refreshRates,
        });
        return apiSuccess(
          {
            positions: [],
            trades: [],
            quotes: ratesRes.quotes,
            summary: {
              openCount: 0,
              closedCount: 0,
              totalMarginUsedInr: 0,
              totalNotionalInr: 0,
              totalUnrealizedPnlInr: 0,
              totalRealizedPnlInr: 0,
              totalNetPnlInr: 0,
              hasUnconvertedQuotes: false,
              pairBreakdown: [],
            },
            migrationPending: true,
          },
          undefined,
          200,
          req
        );
      }
      logger.error("Failed to fetch forex positions", "ForexAPI", positionsRes.error, { userId });
      return apiError(
        safeServerErrorMessage(positionsRes.error, "Failed to fetch forex positions."),
        "DATABASE_ERROR",
        500,
        undefined,
        req
      );
    }

    const rawPositions = (positionsRes.data || []) as unknown as ForexPositionRecord[];
    const trades = tradesRes.error && isMissingRelationError(tradesRes.error) ? [] : tradesRes.data || [];

    const pairSet = new Set<string>(DEFAULT_FOREX_PAIRS);
    for (const p of rawPositions) {
      if (p.pair) pairSet.add(p.pair);
      if (p.quote_currency && p.quote_currency !== "INR") {
        pairSet.add(`${p.quote_currency}/INR`);
      }
    }

    const ratesRes = await fetchBatchForexRates(Array.from(pairSet), {
      forceRefresh: refreshRates,
    });
    const { evaluated, summary } = evaluateForexPortfolio(rawPositions, ratesRes.quotes);

    return apiSuccess(
      {
        positions: evaluated,
        trades,
        quotes: ratesRes.quotes,
        summary,
        migrationPending: false,
      },
      undefined,
      200,
      req
    );
  },
});

const PostForexBodySchema = z.union([SquareOffForexPositionSchema, AddForexPositionSchema]);

export const POST = createApiRoute({
  auth: "required",
  rateLimit: { limit: 45, windowSeconds: 60, failClosed: true, keyPrefix: "forex_positions_post" },
  idempotent: true,
  schema: PostForexBodySchema,
  handler: async ({ userId, body, req }) => {
    const todayIso = getLocalDateString(new Date(), "Asia/Kolkata");

    if ("action" in body && body.action === "SQUARE_OFF") {
      const { data: existing, error: fetchErr } = await supabaseAdmin
        .from("forex_positions")
        .select("*")
        .eq("id", body.id)
        .eq("user_id", userId!)
        .maybeSingle();

      if (fetchErr) {
        if (isMissingRelationError(fetchErr)) {
          return apiError("Forex schema migration is pending.", "SERVICE_UNAVAILABLE", 503, undefined, req);
        }
        return apiError("Failed to fetch forex position.", "DATABASE_ERROR", 500, undefined, req);
      }
      if (!existing) {
        return apiNotFound("Forex position not found.", req);
      }
      if (existing.status === "CLOSED") {
        return apiError("Position is already closed.", "VALIDATION_ERROR", 422, undefined, req);
      }

      const openUnits = Number(existing.units);
      const exitUnits = body.units ? Math.min(openUnits, body.units) : openUnits;
      const isPartial = exitUnits < openUnits - 1e-6;
      const exitDate = body.exit_date || todayIso;

      const pairRates = await fetchBatchForexRates([
        existing.pair,
        ...(existing.quote_currency !== "INR" ? [`${existing.quote_currency}/INR`, "USD/INR"] : ["USD/INR"]),
      ]);

      const realized = calculateForexRealizedPnl({
        direction: existing.direction as "LONG" | "SHORT",
        units: exitUnits,
        entryRate: Number(existing.entry_rate),
        exitRate: body.exit_rate,
        quoteCurrency: existing.quote_currency,
        feesQuoteOrInr: body.fees,
        quotes: pairRates.quotes,
      });

      const pnlValue = realized.pnlInr !== null ? realized.pnlInr : realized.pnlQuote;
      const pnlCurrency = realized.pnlInr !== null ? "INR" : existing.quote_currency;
      const priorRealized = Number(existing.realized_pnl || 0);
      const updatedRealized = roundMoney(priorRealized + pnlValue);
      const remainingUnits = isPartial ? roundMoney(openUnits - exitUnits) : openUnits;

      const { data: updatedPos, error: updErr } = await supabaseAdmin
        .from("forex_positions")
        .update({
          units: isPartial ? remainingUnits : openUnits,
          status: isPartial ? "OPEN" : "CLOSED",
          exit_rate: isPartial ? existing.exit_rate : body.exit_rate,
          exit_date: isPartial ? existing.exit_date : exitDate,
          current_rate: body.exit_rate,
          realized_pnl: updatedRealized,
          realized_pnl_currency: pnlCurrency,
          updated_at: new Date().toISOString(),
        })
        .eq("id", existing.id)
        .eq("user_id", userId!)
        .select("*")
        .single();

      if (updErr || !updatedPos) {
        return apiError("Failed to square off forex position.", "DATABASE_ERROR", 500, undefined, req);
      }

      const closeSide = existing.direction === "LONG" ? "SELL" : "BUY";
      await supabaseAdmin.from("forex_trades").insert({
        user_id: userId!,
        position_id: existing.id,
        pair: existing.pair,
        side: closeSide,
        action: isPartial ? "PARTIAL_EXIT" : "EXIT",
        units: exitUnits,
        rate: body.exit_rate,
        fees: body.fees,
        fee_currency: "INR",
        pnl: pnlValue,
        pnl_currency: pnlCurrency,
        trade_date: exitDate,
        broker: existing.broker || null,
        notes: body.notes || null,
      });

      await invalidateUserCaches(userId!, ["FOREX", "ANALYTICS", "SEARCH"]);

      return apiSuccess(
        {
          position: updatedPos,
          realizedPnl: pnlValue,
          realizedPnlCurrency: pnlCurrency,
          pipsDelta: realized.pipsDelta,
        },
        undefined,
        200,
        req
      );
    }

    const addBody = body as z.infer<typeof AddForexPositionSchema>;
    let normalizedPair: { pair: string; baseCurrency: string; quoteCurrency: string };
    try {
      normalizedPair = normalizeForexPair(addBody.pair);
    } catch (err) {
      return apiError(
        err instanceof Error ? err.message : "Invalid currency pair.",
        "VALIDATION_ERROR",
        400,
        undefined,
        req
      );
    }

    const openedAt = addBody.opened_at || todayIso;
    const { data: insertedPos, error: insErr } = await supabaseAdmin
      .from("forex_positions")
      .insert({
        user_id: userId!,
        pair: normalizedPair.pair,
        base_currency: normalizedPair.baseCurrency,
        quote_currency: normalizedPair.quoteCurrency,
        direction: addBody.direction,
        market_type: addBody.market_type,
        units: addBody.units,
        entry_rate: addBody.entry_rate,
        current_rate: addBody.current_rate ?? addBody.entry_rate,
        margin_used: addBody.margin_used,
        margin_currency: addBody.margin_currency.toUpperCase(),
        broker: addBody.broker || null,
        status: "OPEN",
        opened_at: openedAt,
        notes: addBody.notes || null,
      })
      .select("*")
      .single();

    if (insErr || !insertedPos) {
      if (insErr && isMissingRelationError(insErr)) {
        return apiError("Forex schema migration is pending.", "SERVICE_UNAVAILABLE", 503, undefined, req);
      }
      logger.error("Failed to create forex position", "ForexAPI", insErr, { userId });
      return apiError("Failed to create forex position.", "DATABASE_ERROR", 500, undefined, req);
    }

    await supabaseAdmin.from("forex_trades").insert({
      user_id: userId!,
      position_id: insertedPos.id,
      pair: normalizedPair.pair,
      side: addBody.direction === "LONG" ? "BUY" : "SELL",
      action: "ENTRY",
      units: addBody.units,
      rate: addBody.entry_rate,
      fees: addBody.fees,
      fee_currency: "INR",
      pnl: 0,
      pnl_currency: "INR",
      trade_date: openedAt,
      broker: addBody.broker || null,
      notes: addBody.notes || null,
    });

    await invalidateUserCaches(userId!, ["FOREX", "ANALYTICS", "SEARCH"]);

    return apiSuccess({ position: insertedPos }, undefined, 201, req);
  },
});

export const PATCH = createApiRoute({
  auth: "required",
  rateLimit: { limit: 45, windowSeconds: 60, failClosed: true, keyPrefix: "forex_positions_patch" },
  schema: UpdateForexPositionSchema,
  handler: async ({ userId, body, req }) => {
    const patch: Record<string, unknown> = {
      updated_at: new Date().toISOString(),
    };
    if (body.current_rate !== undefined) patch.current_rate = body.current_rate;
    if (body.margin_used !== undefined) patch.margin_used = body.margin_used;
    if (body.broker !== undefined) patch.broker = body.broker;
    if (body.notes !== undefined) patch.notes = body.notes;

    const { data, error } = await supabaseAdmin
      .from("forex_positions")
      .update(patch)
      .eq("id", body.id)
      .eq("user_id", userId!)
      .select("*")
      .maybeSingle();

    if (error) {
      return apiError("Failed to update forex position.", "DATABASE_ERROR", 500, undefined, req);
    }
    if (!data) {
      return apiNotFound("Forex position not found.", req);
    }

    await invalidateUserCaches(userId!, ["FOREX", "ANALYTICS", "SEARCH"]);
    return apiSuccess({ position: data }, undefined, 200, req);
  },
});

export const DELETE = createApiRoute({
  auth: "required",
  rateLimit: { limit: 30, windowSeconds: 60, failClosed: true, keyPrefix: "forex_positions_delete" },
  handler: async ({ userId, query, req }) => {
    const id = query.get("id")?.trim();
    if (!id || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)) {
      return apiError("Valid position UUID is required.", "VALIDATION_ERROR", 400, undefined, req);
    }

    const { data, error } = await supabaseAdmin
      .from("forex_positions")
      .delete()
      .eq("id", id)
      .eq("user_id", userId!)
      .select("id")
      .maybeSingle();

    if (error) {
      return apiError("Failed to delete forex position.", "DATABASE_ERROR", 500, undefined, req);
    }
    if (!data) {
      return apiNotFound("Forex position not found.", req);
    }

    await invalidateUserCaches(userId!, ["FOREX", "ANALYTICS", "SEARCH"]);
    return apiSuccess({ deletedId: id }, undefined, 200, req);
  },
});
