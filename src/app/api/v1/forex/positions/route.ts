import { z } from "zod";
import { createApiRoute } from "@/lib/backend/routeHandler";
import { apiError, apiNotFound, apiSuccess, safeServerErrorMessage } from "@/utils/apiResponse";
import { supabaseAdmin } from "@/utils/supabase/admin";
import { isMissingRelationError, isMissingRpcError } from "@/utils/supabaseErrors";
import { invalidateUserCaches } from "@/lib/backend/cacheInvalidation";
import { getForexWriteGateStatus } from "@/lib/backend/forexWriteGate";
import { fetchBatchForexRates } from "@/lib/backend/marketValuation";
import { invokePythonAfce, unwrapPythonAfceData } from "@/lib/backend/pythonAfceClient";
import {
  DEFAULT_FOREX_PAIRS,
  normalizeForexPair,
  type EvaluatedForexPosition,
  type ForexPortfolioSummary,
  type ForexPositionRecord,
} from "@/utils/forexCalculations";
import { getLocalDateString } from "@/utils/monthUtils";
import { roundMoney } from "@/utils/money";
import { isProductionOrPreviewEnv } from "@/utils/crypto";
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
  fee_currency: z.string().trim().length(3).default("INR"),
  notes: z.string().trim().max(500).optional().nullable(),
});

const SquareOffForexPositionSchema = z.object({
  action: z.literal("SQUARE_OFF"),
  id: z.string().uuid("Invalid position ID"),
  exit_rate: z.number().finite().positive("Exit rate must be strictly positive"),
  units: z.number().finite().positive().optional().nullable(),
  fees: z.number().finite().nonnegative().default(0),
  fee_currency: z.string().trim().length(3).default("INR"),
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
    const writeGate = getForexWriteGateStatus();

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
            writesEnabled: writeGate.enabled,
            ...(writeGate.reason ? { writesDisabledReason: writeGate.reason } : {}),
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

    const fxCall = await invokePythonAfce<Record<string, unknown>>({
      path: "/api/py/calculations/forex",
      userId: userId!,
      method: "POST",
      body: {
        mode: "evaluate",
        positions: rawPositions,
        quotes: ratesRes.quotes,
      },
      timeoutMs: 4500,
    });

    if (!fxCall.ok || !fxCall.data) {
      return apiError(
        "Forex calculation engine (Python AFCE) is temporarily unavailable.",
        "SERVICE_UNAVAILABLE",
        503,
        undefined,
        req
      );
    }

    const fxData = unwrapPythonAfceData<{
      evaluated?: EvaluatedForexPosition[];
      summary?: ForexPortfolioSummary;
    }>(fxCall.data);

    return apiSuccess(
      {
        positions: fxData.evaluated || [],
        trades,
        quotes: ratesRes.quotes,
        summary: fxData.summary,
        migrationPending: false,
        writesEnabled: writeGate.enabled,
        ...(writeGate.reason ? { writesDisabledReason: writeGate.reason } : {}),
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
    const writeGate = getForexWriteGateStatus();
    if (!writeGate.enabled) {
      return apiError(
        writeGate.reason || "Forex write operations are currently disabled.",
        writeGate.code || "FOREX_WRITES_DISABLED",
        503,
        undefined,
        req
      );
    }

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
      if (body.units && body.units > openUnits + 1e-6) {
        return apiError(
          "Exit units cannot exceed remaining open position units.",
          "VALIDATION_ERROR",
          422,
          undefined,
          req
        );
      }
      const exitUnits = body.units ? Math.min(openUnits, body.units) : openUnits;
      const isPartial = exitUnits < openUnits - 1e-6;
      const exitDate = body.exit_date || todayIso;
      const feeCurrency = (body.fee_currency || "INR").toUpperCase();
      const priorCurrency = (existing.realized_pnl_currency || "").toUpperCase();

      const ratePairs = new Set<string>([existing.pair, "USD/INR"]);
      for (const ccy of [existing.quote_currency, feeCurrency, priorCurrency]) {
        const clean = ccy.trim().toUpperCase();
        if (clean && clean !== "INR") {
          ratePairs.add(`${clean}/INR`);
          if (clean !== "USD") ratePairs.add(`${clean}/USD`);
        }
      }
      const pairRates = await fetchBatchForexRates(Array.from(ratePairs));

      const sqCall = await invokePythonAfce<Record<string, unknown>>({
        path: "/api/py/calculations/forex",
        userId: userId!,
        method: "POST",
        body: {
          mode: "square_off",
          quotes: pairRates.quotes,
          square_off: {
            direction: existing.direction,
            units: exitUnits,
            entryRate: Number(existing.entry_rate),
            exitRate: body.exit_rate,
            quoteCurrency: existing.quote_currency,
            fees: body.fees,
            feeCurrency,
            priorRealizedPnl: Number(existing.realized_pnl || 0),
            priorRealizedCurrency: existing.realized_pnl_currency,
          },
        },
        timeoutMs: 4500,
      });

      if (!sqCall.ok || !sqCall.data) {
        return apiError(
          "Forex calculation engine (Python AFCE) is temporarily unavailable.",
          "SERVICE_UNAVAILABLE",
          503,
          undefined,
          req
        );
      }

      const sqData = unwrapPythonAfceData<{
        leg?: { feeConversionMissing?: boolean; pipsDelta?: number };
        combined?: {
          ok: boolean;
          code?: string;
          error?: string;
          legPnl?: number;
          totalRealizedPnl?: number;
          currency?: string;
        };
      }>(sqCall.data);

      if (body.fees > 0 && sqData.leg?.feeConversionMissing) {
        return apiError(
          `Cannot convert exit fee (${feeCurrency}) with current FX rates; retry when live quotes are available.`,
          "FX_CONVERSION_UNAVAILABLE",
          422,
          undefined,
          req
        );
      }

      const combined = sqData.combined;
      if (!combined || !combined.ok || combined.legPnl === undefined || combined.totalRealizedPnl === undefined || !combined.currency) {
        return apiError(
          combined?.error || "Unable to aggregate Forex realized P&L without live FX conversion rates.",
          combined?.code || "FX_CONVERSION_UNAVAILABLE",
          422,
          undefined,
          req
        );
      }

      const pnlValue = combined.legPnl;
      const pnlCurrency = combined.currency;
      const updatedRealized = combined.totalRealizedPnl;
      const remainingUnits = isPartial ? roundMoney(openUnits - exitUnits) : openUnits;

      let updatedPos: Record<string, unknown> | null = null;
      let handledAtomically = false;

      if (typeof (supabaseAdmin as unknown as { rpc?: unknown }).rpc === "function") {
        const { data: rpcRes, error: rpcErr } = await supabaseAdmin.rpc(
          "fn_square_off_forex_position_atomic",
          {
            p_position_id: existing.id,
            p_user_id: userId!,
            p_exit_rate: body.exit_rate,
            p_exit_units: exitUnits,
            p_fees: body.fees,
            p_fee_currency: feeCurrency,
            p_leg_pnl: pnlValue,
            p_updated_realized_pnl: updatedRealized,
            p_pnl_currency: pnlCurrency,
            p_exit_date: exitDate,
            p_expected_open_units: openUnits,
            p_notes: body.notes || null,
          }
        );

        if (!rpcErr && rpcRes && typeof rpcRes === "object") {
          handledAtomically = true;
          const payload = rpcRes as {
            success?: boolean;
            code?: string;
            error?: string;
            position?: Record<string, unknown>;
          };
          if (!payload.success) {
            const status =
              payload.code === "NOT_FOUND"
                ? 404
                : payload.code === "CONCURRENT_MODIFICATION"
                ? 409
                : 422;
            return apiError(
              payload.error || "Unable to square off forex position.",
              payload.code || "VALIDATION_ERROR",
              status,
              undefined,
              req
            );
          }
          updatedPos = payload.position || null;
        } else if (rpcErr && !isMissingRpcError(rpcErr)) {
          logger.error("Atomic forex square-off RPC failed", "ForexAPI", rpcErr, { userId });
          return apiError("Failed to square off forex position.", "DATABASE_ERROR", 500, undefined, req);
        }
      }

      if (!handledAtomically) {
        if (isProductionOrPreviewEnv()) {
          return apiError(
            "Atomic Forex square-off service is currently unavailable. Please retry.",
            "SERVICE_UNAVAILABLE",
            503,
            undefined,
            req
          );
        }

        const { data: fallbackPos, error: updErr } = await supabaseAdmin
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

        if (updErr || !fallbackPos) {
          return apiError("Failed to square off forex position.", "DATABASE_ERROR", 500, undefined, req);
        }

        const closeSide = existing.direction === "LONG" ? "SELL" : "BUY";
        const { error: tradeErr } = await supabaseAdmin.from("forex_trades").insert({
          user_id: userId!,
          position_id: existing.id,
          pair: existing.pair,
          side: closeSide,
          action: isPartial ? "PARTIAL_EXIT" : "EXIT",
          units: exitUnits,
          rate: body.exit_rate,
          fees: body.fees,
          fee_currency: feeCurrency,
          pnl: pnlValue,
          pnl_currency: pnlCurrency,
          trade_date: exitDate,
          broker: existing.broker || null,
          notes: body.notes || null,
        });

        if (tradeErr) {
          // Compensating rollback so position state never diverges from missing trade log
          await supabaseAdmin
            .from("forex_positions")
            .update({
              units: existing.units,
              status: existing.status,
              exit_rate: existing.exit_rate,
              exit_date: existing.exit_date,
              current_rate: existing.current_rate,
              realized_pnl: existing.realized_pnl,
              realized_pnl_currency: existing.realized_pnl_currency,
              updated_at: existing.updated_at || new Date().toISOString(),
            })
            .eq("id", existing.id)
            .eq("user_id", userId!);
          logger.error("Forex trade insert failed during square-off; rolled back position", "ForexAPI", tradeErr, { userId });
          return apiError("Failed to record Forex execution trade.", "DATABASE_ERROR", 500, undefined, req);
        }

        updatedPos = fallbackPos as unknown as Record<string, unknown>;
      }

      await invalidateUserCaches(userId!, ["FOREX", "ANALYTICS", "SEARCH"]);

      return apiSuccess(
        {
          position: updatedPos,
          realizedPnl: pnlValue,
          realizedPnlCurrency: pnlCurrency,
          totalRealizedPnl: updatedRealized,
          pipsDelta: sqData.leg?.pipsDelta ?? 0,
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
    const feeCurrency = (addBody.fee_currency || "INR").toUpperCase();
    let insertedPos: Record<string, unknown> | null = null;
    let createdAtomically = false;

    if (typeof (supabaseAdmin as unknown as { rpc?: unknown }).rpc === "function") {
      const { data: rpcRes, error: rpcErr } = await supabaseAdmin.rpc(
        "fn_create_forex_position_atomic",
        {
          p_user_id: userId!,
          p_pair: normalizedPair.pair,
          p_base_currency: normalizedPair.baseCurrency,
          p_quote_currency: normalizedPair.quoteCurrency,
          p_direction: addBody.direction,
          p_market_type: addBody.market_type,
          p_units: addBody.units,
          p_entry_rate: addBody.entry_rate,
          p_current_rate: addBody.current_rate ?? addBody.entry_rate,
          p_margin_used: addBody.margin_used,
          p_margin_currency: addBody.margin_currency.toUpperCase(),
          p_broker: addBody.broker || null,
          p_opened_at: openedAt,
          p_fees: addBody.fees,
          p_fee_currency: feeCurrency,
          p_notes: addBody.notes || null,
        }
      );

      if (!rpcErr && rpcRes && typeof rpcRes === "object") {
        createdAtomically = true;
        insertedPos = (rpcRes as { position?: Record<string, unknown> }).position || null;
      } else if (rpcErr) {
        if (isMissingRelationError(rpcErr)) {
          return apiError("Forex schema migration is pending.", "SERVICE_UNAVAILABLE", 503, undefined, req);
        }
        if (!isMissingRpcError(rpcErr)) {
          logger.error("Atomic create forex position RPC failed", "ForexAPI", rpcErr, { userId });
          return apiError("Failed to create forex position.", "DATABASE_ERROR", 500, undefined, req);
        }
      }
    }

    if (!createdAtomically) {
      if (isProductionOrPreviewEnv()) {
        return apiError(
          "Atomic Forex creation service is currently unavailable. Please retry.",
          "SERVICE_UNAVAILABLE",
          503,
          undefined,
          req
        );
      }

      const { data: fallbackPos, error: insErr } = await supabaseAdmin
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

      if (insErr || !fallbackPos) {
        if (insErr && isMissingRelationError(insErr)) {
          return apiError("Forex schema migration is pending.", "SERVICE_UNAVAILABLE", 503, undefined, req);
        }
        logger.error("Failed to create forex position", "ForexAPI", insErr, { userId });
        return apiError("Failed to create forex position.", "DATABASE_ERROR", 500, undefined, req);
      }

      const { error: tradeInsErr } = await supabaseAdmin.from("forex_trades").insert({
        user_id: userId!,
        position_id: fallbackPos.id,
        pair: normalizedPair.pair,
        side: addBody.direction === "LONG" ? "BUY" : "SELL",
        action: "ENTRY",
        units: addBody.units,
        rate: addBody.entry_rate,
        fees: addBody.fees,
        fee_currency: feeCurrency,
        pnl: 0,
        pnl_currency: "INR",
        trade_date: openedAt,
        broker: addBody.broker || null,
        notes: addBody.notes || null,
      });

      if (tradeInsErr) {
        await supabaseAdmin
          .from("forex_positions")
          .delete()
          .eq("id", fallbackPos.id)
          .eq("user_id", userId!);
        logger.error("Forex entry trade insert failed; rolled back created position", "ForexAPI", tradeInsErr, { userId });
        return apiError("Failed to record Forex entry trade.", "DATABASE_ERROR", 500, undefined, req);
      }

      insertedPos = fallbackPos as unknown as Record<string, unknown>;
    }

    await invalidateUserCaches(userId!, ["FOREX", "ANALYTICS", "SEARCH"]);

    return apiSuccess({ position: insertedPos }, undefined, 201, req);
  },
});

export const PATCH = createApiRoute({
  auth: "required",
  rateLimit: { limit: 45, windowSeconds: 60, failClosed: true, keyPrefix: "forex_positions_patch" },
  schema: UpdateForexPositionSchema,
  handler: async ({ userId, body, req }) => {
    const writeGate = getForexWriteGateStatus();
    if (!writeGate.enabled) {
      return apiError(
        writeGate.reason || "Forex write operations are currently disabled.",
        writeGate.code || "FOREX_WRITES_DISABLED",
        503,
        undefined,
        req
      );
    }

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
    const writeGate = getForexWriteGateStatus();
    if (!writeGate.enabled) {
      return apiError(
        writeGate.reason || "Forex write operations are currently disabled.",
        writeGate.code || "FOREX_WRITES_DISABLED",
        503,
        undefined,
        req
      );
    }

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
