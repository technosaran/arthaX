import crypto from "crypto";
import { supabaseAdmin } from "@/utils/supabase/admin";
import { apiError, apiNotFound, apiSuccess, safeServerErrorMessage } from "@/utils/apiResponse";
import type {
  FnoExecutionRecordInput,
  FnoPortfolioPositionInput,
  OptionChainQuote,
} from "@/utils/fno/types";
import {
  mapPythonChargesToCamel,
  mapPythonFnoPortfolioToCamel,
  mapPythonNextExitToCamel,
} from "@/lib/backend/fnoMapper";
import { invokePythonAfce, unwrapPythonAfceData } from "@/lib/backend/pythonAfceClient";
import { addMoney, roundMoney } from "@/utils/money";
import { createApiRoute } from "@/lib/backend/routeHandler";
import { invalidateUserCaches } from "@/lib/backend/cacheInvalidation";
import { verifyUserAccountOwnership } from "@/lib/backend/accountOwnership";
import { isValidUuid } from "@/lib/backend/queryParams";
import { isMissingRelationOrColumnError, isMissingRpcError } from "@/utils/supabaseErrors";
import { logger } from "@/utils/logger";
import { z } from "zod";

const BrokerGreeksSchema = z
  .object({
    delta: z.number().finite().optional().nullable(),
    gamma: z.number().finite().optional().nullable(),
    theta: z.number().finite().optional().nullable(),
    theta_per_day: z.number().finite().optional().nullable(),
    vega: z.number().finite().optional().nullable(),
    vega_per_1pct: z.number().finite().optional().nullable(),
    rho: z.number().finite().optional().nullable(),
    iv: z.number().finite().nonnegative().optional().nullable(),
    source: z.string().max(60).optional().nullable(),
    is_position_scaled: z.boolean().optional(),
  })
  .optional()
  .nullable();

const ContractChargeFields = {
  brokerage: z.number().nonnegative().optional().nullable(),
  stt: z.number().nonnegative().optional().nullable(),
  exchange_charges: z.number().nonnegative().optional().nullable(),
  sebi_charges: z.number().nonnegative().optional().nullable(),
  stamp_duty: z.number().nonnegative().optional().nullable(),
  gst: z.number().nonnegative().optional().nullable(),
  total_charges: z.number().nonnegative().optional().nullable(),
  charges: z.number().nonnegative().optional().nullable(),
  trade_date: z.string().max(64).optional().nullable(),
};

// Validation schemas for F&O positions
const AddFnoPositionSchema = z.object({
  ...ContractChargeFields,
  symbol: z.string().min(1, "Underlying symbol is required").max(30),
  instrument_type: z.enum(["CE", "PE", "FUT"]),
  strike_price: z.number().positive().optional().nullable(),
  expiry_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Expiry must be YYYY-MM-DD"),
  side: z.enum(["BUY", "SELL"]),
  product: z.enum(["NRML", "MIS", "CNC"]).default("NRML"),
  lot_size: z.number().int().positive().default(25),
  lots: z.number().positive().default(1),
  avg_price: z.number().nonnegative("Entry price must be non-negative"),
  ltp: z.number().nonnegative().optional().nullable(),
  broker_margin: z.number().nonnegative().optional().nullable(),
  user_margin: z.number().nonnegative().optional().nullable(),
  margin_source: z.enum(["BROKER_REPORTED", "USER_SUPPLIED", "PREMIUM_PAID", "UNAVAILABLE"]).optional(),
  underlying_spot: z.number().positive().optional().nullable(),
  implied_volatility: z.number().nonnegative().max(10).optional().nullable(),
  broker_greeks: BrokerGreeksSchema,
  execution_id: z.string().min(1).max(128).optional().nullable(),
  target_price: z.number().positive().optional().nullable(),
  stop_loss: z.number().positive().optional().nullable(),
  strategy_name: z.string().max(100).default("Naked Position"),
  account_id: z.string().uuid().optional().nullable(),
  notes: z.string().max(500).optional().nullable(),
});

const UpdateFnoPositionSchema = z.object({
  id: z.string().uuid("Invalid position ID"),
  target_price: z.number().positive().optional().nullable(),
  stop_loss: z.number().positive().optional().nullable(),
  strategy_name: z.string().max(100).optional(),
  notes: z.string().max(500).optional().nullable(),
  ltp: z.number().nonnegative().optional().nullable(),
  broker_margin: z.number().nonnegative().optional().nullable(),
  user_margin: z.number().nonnegative().optional().nullable(),
  margin_source: z.enum(["BROKER_REPORTED", "USER_SUPPLIED", "PREMIUM_PAID", "UNAVAILABLE"]).optional(),
  underlying_spot: z.number().positive().optional().nullable(),
  implied_volatility: z.number().nonnegative().max(10).optional().nullable(),
  broker_greeks: BrokerGreeksSchema,
});

const SquareOffPositionSchema = z.object({
  ...ContractChargeFields,
  id: z.string().uuid("Invalid position ID"),
  exit_price: z.number().nonnegative("Exit price must be non-negative"),
  quantity: z.number().positive("Exit quantity must be positive").optional().nullable(),
  lots: z.number().positive("Exit lots must be positive").optional().nullable(),
  execution_id: z.string().min(1).max(128).optional().nullable(),
  cost_method: z.enum(["FIFO", "WEIGHTED_AVERAGE"]).default("FIFO"),
  executed_at: z.string().max(64).optional().nullable(),
  notes: z.string().max(500).optional().nullable(),
});

const RecordExecutionSchema = z.object({
  ...ContractChargeFields,
  action: z.literal("RECORD_EXECUTION"),
  position_id: z.string().uuid("Invalid position ID"),
  execution_id: z.string().min(1, "execution_id is required").max(128),
  exec_action: z.enum(["ENTRY", "ADD", "PARTIAL_EXIT", "EXIT", "ROLLOVER"]),
  side: z.enum(["BUY", "SELL"]).optional(),
  quantity: z.number().positive("Quantity must be positive").optional(),
  lots: z.number().positive("Lots must be positive").optional(),
  price: z.number().nonnegative("Execution price must be non-negative"),
  cost_method: z.enum(["FIFO", "WEIGHTED_AVERAGE"]).default("FIFO"),
  executed_at: z.string().max(64).optional().nullable(),
  notes: z.string().max(500).optional().nullable(),
});

function parseOptionChainParam(raw: string | null): OptionChainQuote[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as OptionChainQuote[]) : [];
  } catch {
    return [];
  }
}

// GET: Fetch all open & closed F&O positions, execution ledger, and portfolio valuation
export const GET = createApiRoute({
  auth: "required",
  rateLimit: { limit: 60, windowSeconds: 60 },
  handler: async ({ userId, req }) => {
    const [positionsRes, tradesRes, executionsRes] = await Promise.all([
      supabaseAdmin
        .from("fno_positions")
        .select("*")
        .eq("user_id", userId!)
        .order("created_at", { ascending: false }),
      supabaseAdmin
        .from("fno_trades")
        .select("*")
        .eq("user_id", userId!)
        .order("trade_date", { ascending: false })
        .limit(200),
      supabaseAdmin
        .from("fno_executions")
        .select("*")
        .eq("user_id", userId!)
        .order("executed_at", { ascending: true })
        .limit(500),
    ]);

    if (positionsRes.error || tradesRes.error) {
      logger.error("Error fetching F&O data", "FnoAPI", {
        posError: positionsRes.error?.message,
        tradesError: tradesRes.error?.message,
      });
      return apiError("Failed to fetch F&O positions.", "INTERNAL_SERVER_ERROR", 500, undefined, req);
    }

    if (executionsRes.error && !isMissingRelationOrColumnError(executionsRes.error)) {
      logger.error("Error fetching F&O executions", "FnoAPI", {
        execError: executionsRes.error.message,
      });
      return apiError("Failed to fetch F&O executions.", "INTERNAL_SERVER_ERROR", 500, undefined, req);
    }

    const positions = (positionsRes.data || []) as FnoPortfolioPositionInput[];
    const trades = (tradesRes.data || []) as FnoExecutionRecordInput[];
    const executions = (!executionsRes.error && Array.isArray(executionsRes.data)
      ? executionsRes.data
      : []) as FnoExecutionRecordInput[];

    const url = new URL(req.url);
    const optionChain = parseOptionChainParam(url.searchParams.get("option_chain"));
    const costMethod = url.searchParams.get("cost_method") === "WEIGHTED_AVERAGE" ? "WEIGHTED_AVERAGE" : "FIFO";

    const fnoCall = await invokePythonAfce<Record<string, unknown>>({
      path: "/api/py/calculations/fno",
      userId: userId!,
      method: "POST",
      body: {
        positions,
        executions,
        trades,
        ...(optionChain ? { option_chain: optionChain } : {}),
        cost_method: costMethod,
        include_icai_audit: false,
      },
      timeoutMs: 4500,
    });

    if (!fnoCall.ok || !fnoCall.data) {
      return apiError(
        "F&O calculation engine (Python AFCE) is temporarily unavailable.",
        "SERVICE_UNAVAILABLE",
        503,
        undefined,
        req
      );
    }

    const unwrappedFno = unwrapPythonAfceData<{ portfolio_valuation?: Record<string, unknown> }>(fnoCall.data);
    const valuation = mapPythonFnoPortfolioToCamel(unwrappedFno.portfolio_valuation || {});

    return apiSuccess(
      {
        positions,
        trades,
        executions,
        valuation,
      },
      undefined,
      200,
      req
    );
  },
});

// POST: Add new F&O position (or log contract entry)
export const POST = createApiRoute({
  auth: "required",
  rateLimit: { limit: 30, windowSeconds: 60, failClosed: true },
  idempotent: true,
  handler: async ({ userId, req }) => {
    let body: unknown;
    try {
      body = await req.json();
    } catch {
      return apiError("Malformed JSON request body", "BAD_REQUEST", 400, undefined, req);
    }
    const parsed = AddFnoPositionSchema.safeParse(body);

    if (!parsed.success) {
      return apiError(
        parsed.error.issues[0]?.message || "Validation failed",
        "BAD_REQUEST",
        400,
        parsed.error.format(),
        req
      );
    }

    const data = parsed.data;
    const cleanSymbol = data.symbol.trim().toUpperCase();
    const totalQuantity = +(data.lots * data.lot_size).toFixed(2);

    if (data.account_id) {
      const own = await verifyUserAccountOwnership(userId!, data.account_id);
      if (!own.valid) {
        return apiError(own.message || "Forbidden account_id", "FORBIDDEN", own.reason === "DATABASE_ERROR" ? 500 : 403, undefined, req);
      }
    }

    if (data.instrument_type !== "FUT" && (!data.strike_price || data.strike_price <= 0)) {
      return apiError("Option contracts (CE/PE) require a valid strike price", "BAD_REQUEST", 400, undefined, req);
    }

    // 1. Resolve broker contract-note or date-effective statutory charges via Python AFCE
    const chargesCall = await invokePythonAfce<Record<string, unknown>>({
      path: "/api/py/calculations/fno",
      userId: userId!,
      method: "POST",
      body: {
        charges: {
          instrument_type: data.instrument_type,
          side: data.side,
          quantity: totalQuantity,
          price: data.avg_price,
          trade_date: data.trade_date,
          brokerage: data.brokerage,
          stt: data.stt,
          exchange_charges: data.exchange_charges,
          sebi_charges: data.sebi_charges,
          stamp_duty: data.stamp_duty,
          gst: data.gst,
          total_charges: data.total_charges,
          charges: data.charges,
        },
      },
      timeoutMs: 4000,
    });

    if (!chargesCall.ok || !chargesCall.data) {
      return apiError(
        "F&O calculation engine (Python AFCE) is temporarily unavailable.",
        "SERVICE_UNAVAILABLE",
        503,
        undefined,
        req
      );
    }

    const entryCharges = mapPythonChargesToCamel(
      unwrapPythonAfceData<{ zerodha_charges?: Record<string, unknown> }>(chargesCall.data)
        .zerodha_charges || {}
    );

    const suppliedMargin = data.broker_margin ?? data.user_margin ?? null;
    const isLongOption = data.instrument_type !== "FUT" && data.side === "BUY";
    const resolvedMarginSource =
      data.margin_source ??
      (data.broker_margin != null
        ? "BROKER_REPORTED"
        : data.user_margin != null
          ? "USER_SUPPLIED"
          : isLongOption
            ? "PREMIUM_PAID"
            : "UNAVAILABLE");
    const executionId = data.execution_id?.trim() || `entry_${crypto.randomUUID()}`;

    // 2. Insert position into fno_positions (resilient if optional additive columns are absent in older schemas)
    const baseInsert: Record<string, unknown> = {
      user_id: userId!,
      symbol: cleanSymbol,
      instrument_type: data.instrument_type,
      strike_price: data.instrument_type === "FUT" ? null : data.strike_price,
      expiry_date: data.expiry_date,
      side: data.side,
      product: data.product,
      lot_size: data.lot_size,
      lots: data.lots,
      quantity: totalQuantity,
      avg_price: data.avg_price,
      ltp: data.ltp ?? null,
      status: "OPEN",
      target_price: data.target_price || null,
      stop_loss: data.stop_loss || null,
      strategy_name: data.strategy_name || "Naked Position",
      account_id: data.account_id || null,
      notes: data.notes || null,
    };

    const extendedInsert: Record<string, unknown> = {
      ...baseInsert,
      original_quantity: totalQuantity,
      closed_quantity: 0,
      realized_pnl: 0,
      broker_margin: suppliedMargin,
      margin_source: resolvedMarginSource,
      underlying_spot: data.underlying_spot ?? null,
      implied_volatility: data.implied_volatility ?? null,
      broker_greeks: data.broker_greeks ?? null,
    };

    let posRes = await supabaseAdmin
      .from("fno_positions")
      .insert(extendedInsert)
      .select()
      .single();

    if (posRes.error && isMissingRelationOrColumnError(posRes.error)) {
      posRes = await supabaseAdmin
        .from("fno_positions")
        .insert(baseInsert)
        .select()
        .single();
    }

    const { data: newPosition, error: posError } = posRes;

    if (posError || !newPosition) {
      logger.error("Failed to create F&O position", "FnoPositionsAPI", posError, { userId });
      return apiError(safeServerErrorMessage(posError, "Failed to create F&O position."), "INTERNAL_SERVER_ERROR", 500, undefined, req);
    }

    // 3. Log initial entry in fno_trades and fno_executions (roll back position if trade insert fails)
    const baseTradeRow: Record<string, unknown> = {
      user_id: userId!,
      position_id: newPosition.id,
      symbol: cleanSymbol,
      instrument_type: data.instrument_type,
      strike_price: data.instrument_type === "FUT" ? null : data.strike_price,
      expiry_date: data.expiry_date,
      side: data.side,
      action: "ENTRY",
      quantity: totalQuantity,
      price: data.avg_price,
      brokerage: entryCharges.brokerage,
      exchange_charges: entryCharges.exchangeCharges,
      gst: entryCharges.gst,
      stt: entryCharges.stt,
      pnl: 0,
      notes: data.notes || `Initial ${data.side} entry`,
    };

    let tradeRes = await supabaseAdmin.from("fno_trades").insert({
      ...baseTradeRow,
      execution_id: executionId,
      sebi_charges: entryCharges.sebiCharges,
      stamp_duty: entryCharges.stampDuty,
      gross_pnl: 0,
      allocated_entry_charges: 0,
    });
    if (tradeRes.error && isMissingRelationOrColumnError(tradeRes.error)) {
      tradeRes = await supabaseAdmin.from("fno_trades").insert(baseTradeRow);
    }
    if (tradeRes.error) {
      await supabaseAdmin.from("fno_positions").delete().eq("id", newPosition.id).eq("user_id", userId!);
      return apiError(safeServerErrorMessage(tradeRes.error, "Failed to log F&O entry trade."), "INTERNAL_SERVER_ERROR", 500, undefined, req);
    }

    // Best-effort insert into canonical fno_executions (succeeds cleanly when migration is applied)
    const execInsertRes = await supabaseAdmin.from("fno_executions").insert({
      user_id: userId!,
      position_id: newPosition.id,
      execution_id: executionId,
      symbol: cleanSymbol,
      instrument_type: data.instrument_type,
      strike_price: data.instrument_type === "FUT" ? null : data.strike_price,
      expiry_date: data.expiry_date,
      side: data.side,
      action: "ENTRY",
      quantity: totalQuantity,
      price: data.avg_price,
      brokerage: entryCharges.brokerage,
      exchange_charges: entryCharges.exchangeCharges,
      sebi_charges: entryCharges.sebiCharges,
      stamp_duty: entryCharges.stampDuty,
      gst: entryCharges.gst,
      stt: entryCharges.stt,
      total_charges: entryCharges.totalCharges,
      allocated_entry_charges: 0,
      gross_pnl: 0,
      net_pnl: 0,
      source: "MANUAL",
      notes: data.notes || `Initial ${data.side} entry`,
    });
    if (execInsertRes.error && !isMissingRelationOrColumnError(execInsertRes.error)) {
      await supabaseAdmin.from("fno_positions").delete().eq("id", newPosition.id).eq("user_id", userId!);
      return apiError(safeServerErrorMessage(execInsertRes.error, "Failed to log F&O entry execution."), "INTERNAL_SERVER_ERROR", 500, undefined, req);
    }

    await invalidateUserCaches(userId!, ["PORTFOLIO", "ANALYTICS"]);

    return apiSuccess(
      {
        position: newPosition,
        executionId,
        charges: entryCharges,
        message: `F&O contract ${cleanSymbol} ${data.instrument_type} logged successfully`,
      },
      undefined,
      201,
      req
    );
  },
});

// PUT: Square off position or update notes/targets
export const PUT = createApiRoute({
  auth: "required",
  rateLimit: { limit: 30, windowSeconds: 60, failClosed: true },
  handler: async ({ userId, req }) => {
    let body: Record<string, unknown>;
    try {
      const raw = await req.json();
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
        return apiError("Request body must be a JSON object", "BAD_REQUEST", 400, undefined, req);
      }
      body = raw as Record<string, unknown>;
    } catch {
      return apiError("Malformed JSON request body", "BAD_REQUEST", 400, undefined, req);
    }

    // Check if this is a Square-Off / Partial Exit / Execution Recording action
    if (body.action === "SQUARE_OFF" || body.action === "PARTIAL_EXIT") {
      const parsedSquareOff = SquareOffPositionSchema.safeParse(body);
      if (!parsedSquareOff.success) {
        return apiError(
          parsedSquareOff.error.issues[0]?.message || "Validation failed",
          "BAD_REQUEST",
          400,
          parsedSquareOff.error.format(),
          req
        );
      }

      const { id, exit_price, quantity: reqQty, lots: reqLots, execution_id, cost_method, executed_at, notes } =
        parsedSquareOff.data;

      // Fetch existing position
      const { data: pos, error: fetchErr } = await supabaseAdmin
        .from("fno_positions")
        .select("*")
        .eq("id", id)
        .eq("user_id", userId!)
        .single();

      if (fetchErr || !pos) {
        return apiError("Position not found or unauthorized", "NOT_FOUND", 404, undefined, req);
      }

      if (pos.status === "CLOSED") {
        return apiError("Position is already squared off and closed", "BAD_REQUEST", 400, undefined, req);
      }

      const openQty = Number(pos.quantity);
      const lotSize = Number(pos.lot_size) > 0 ? Number(pos.lot_size) : 1;
      const exitQty =
        reqQty != null
          ? +Number(reqQty).toFixed(4)
          : reqLots != null
            ? +(Number(reqLots) * lotSize).toFixed(4)
            : openQty;

      if (!Number.isFinite(exitQty) || exitQty <= 0) {
        return apiError("Exit quantity must be strictly positive", "BAD_REQUEST", 400, undefined, req);
      }
      if (exitQty > openQty + 1e-6) {
        return apiError(
          `Exit quantity (${exitQty}) exceeds open quantity (${openQty})`,
          "BAD_REQUEST",
          400,
          undefined,
          req
        );
      }

      // Load prior executions/trades for exact reconciled FIFO/Weighted Average partial exit P&L & deduplication
      const [priorExecRes, priorTradesRes] = await Promise.all([
        supabaseAdmin
          .from("fno_executions")
          .select("*")
          .eq("user_id", userId!)
          .eq("position_id", id)
          .order("executed_at", { ascending: true }),
        supabaseAdmin
          .from("fno_trades")
          .select("*")
          .eq("user_id", userId!)
          .eq("position_id", id)
          .order("trade_date", { ascending: true }),
      ]);

      const existingExecs: FnoExecutionRecordInput[] =
        !priorExecRes.error && Array.isArray(priorExecRes.data) && priorExecRes.data.length > 0
          ? (priorExecRes.data as FnoExecutionRecordInput[])
          : Array.isArray(priorTradesRes.data)
            ? (priorTradesRes.data as FnoExecutionRecordInput[])
            : [];

      const effectiveExecId =
        execution_id?.trim() || `exit_${id}_${crypto.randomUUID()}`;

      const execTimestamp = executed_at || new Date().toISOString();
      const nextExitCall = await invokePythonAfce<Record<string, unknown>>({
        path: "/api/py/calculations/fno",
        userId: userId!,
        method: "POST",
        body: {
          next_exit: {
            position: {
              id: pos.id,
              instrument_type: pos.instrument_type,
              side: pos.side,
              quantity: openQty,
              original_quantity: pos.original_quantity != null ? Number(pos.original_quantity) : null,
              closed_quantity: pos.closed_quantity != null ? Number(pos.closed_quantity) : null,
              avg_price: Number(pos.avg_price),
              entry_date: pos.entry_date ?? null,
              created_at: pos.created_at ?? null,
            },
            existing_executions: existingExecs,
            exit_quantity: exitQty,
            exit_price,
            execution_id: effectiveExecId,
            cost_method,
            executed_at: parsedSquareOff.data.trade_date || execTimestamp,
            contract_charges: parsedSquareOff.data,
          },
        },
        timeoutMs: 4000,
      });

      if (!nextExitCall.ok || !nextExitCall.data) {
        return apiError(
          "F&O calculation engine (Python AFCE) is temporarily unavailable.",
          "SERVICE_UNAVAILABLE",
          503,
          undefined,
          req
        );
      }

      const exitCalc = mapPythonNextExitToCamel(
        unwrapPythonAfceData<{ next_exit?: Record<string, unknown> }>(nextExitCall.data).next_exit || {}
      );

      if (exitCalc.isDuplicateExecutionId) {
        return apiSuccess(
          {
            position: pos,
            deduplicated: true,
            executionId: effectiveExecId,
            realizedPnL: 0,
            message: `Execution ${effectiveExecId} was already recorded (idempotent deduplication).`,
          },
          undefined,
          200,
          req
        );
      }

      if (exitCalc.exceedsOpenQuantity) {
        return apiError("Exit quantity exceeds open position quantity", "BAD_REQUEST", 400, undefined, req);
      }

      const exitSide = exitCalc.exitSide;
      const exitCharges = exitCalc.exitCharges;
      const netPnL = exitCalc.netPnl;
      const execAction = exitCalc.isFullClose ? "EXIT" : "PARTIAL_EXIT";

      // Prefer fn_record_fno_execution_atomic (supports partial exits + execution_id dedup + full close)
      let updatedPos: Record<string, unknown> | null = null;
      let usedAtomicRpc = false;
      let deduplicated = false;

      if (typeof supabaseAdmin.rpc === "function") {
        const { data: rpcExecRes, error: rpcExecErr } = await supabaseAdmin.rpc("fn_record_fno_execution_atomic", {
          p_position_id: id,
          p_user_id: userId!,
          p_execution_id: effectiveExecId,
          p_action: execAction,
          p_side: exitSide,
          p_quantity: exitQty,
          p_price: exit_price,
          p_brokerage: exitCharges.brokerage,
          p_exchange_charges: exitCharges.exchangeCharges,
          p_sebi_charges: exitCharges.sebiCharges,
          p_stamp_duty: exitCharges.stampDuty,
          p_gst: exitCharges.gst,
          p_stt: exitCharges.stt,
          p_allocated_entry_charges: exitCalc.allocatedEntryCharges,
          p_gross_pnl: exitCalc.grossPnl,
          p_net_pnl: netPnL,
          p_new_avg_price: null,
          p_source: "API",
          p_executed_at: execTimestamp,
          p_notes: notes || null,
        });

        if (!rpcExecErr && rpcExecRes) {
          usedAtomicRpc = true;
          if (!rpcExecRes.success) {
            const status = rpcExecRes.code === "NOT_FOUND" ? 404 : 400;
            return apiError(rpcExecRes.error || "Position cannot be squared off", rpcExecRes.code || "BAD_REQUEST", status, undefined, req);
          }
          deduplicated = Boolean(rpcExecRes.deduplicated);
          updatedPos = rpcExecRes.position as Record<string, unknown>;
        } else if (rpcExecErr && !isMissingRpcError(rpcExecErr)) {
          logger.error("F&O execution RPC failed", "FnoAPI", rpcExecErr, { userId });
          return apiError(safeServerErrorMessage(rpcExecErr, "Failed to record F&O exit execution."), "INTERNAL_SERVER_ERROR", 500, undefined, req);
        } else if (exitCalc.isFullClose) {
          // Legacy fallback RPC for full close only when new migration isn't deployed yet
          const { data: rpcRes, error: rpcErr } = await supabaseAdmin.rpc("fn_square_off_fno_position_atomic", {
            p_position_id: id,
            p_user_id: userId!,
            p_exit_price: exit_price,
            p_exit_side: exitSide,
            p_brokerage: exitCharges.brokerage,
            p_exchange_charges: exitCharges.exchangeCharges,
            p_gst: exitCharges.gst,
            p_stt: exitCharges.stt,
            p_net_pnl: netPnL,
            p_notes: notes || null,
          });
          if (!rpcErr && rpcRes) {
            usedAtomicRpc = true;
            if (!rpcRes.success) {
              const status = rpcRes.code === "NOT_FOUND" ? 404 : 400;
              return apiError(rpcRes.error || "Position cannot be squared off", rpcRes.code || "BAD_REQUEST", status, undefined, req);
            }
            updatedPos = rpcRes.position as Record<string, unknown>;
          } else if (rpcErr && !isMissingRpcError(rpcErr)) {
            logger.error("F&O square-off RPC failed", "FnoAPI", rpcErr, { userId });
            return apiError(safeServerErrorMessage(rpcErr, "Failed to square off F&O position."), "INTERNAL_SERVER_ERROR", 500, undefined, req);
          }
        }
      }

      if (!usedAtomicRpc) {
        const remainingQty = exitCalc.remainingQuantity;
        const remainingLots = Math.max(0.01, +(remainingQty / lotSize).toFixed(2));
        const nextRealizedPnl = addMoney(Number(pos.realized_pnl || 0), netPnL);
        const nextClosedQty = +(Number(pos.closed_quantity || 0) + exitQty).toFixed(4);

        const posUpdatePayload: Record<string, unknown> = exitCalc.isFullClose
          ? {
              status: "CLOSED",
              exit_price,
              exit_date: execTimestamp,
              ltp: exit_price,
              notes: notes || pos.notes,
              updated_at: new Date().toISOString(),
            }
          : {
              status: "OPEN",
              quantity: remainingQty,
              lots: remainingLots,
              ltp: exit_price,
              notes: notes || pos.notes,
              updated_at: new Date().toISOString(),
            };

        let updateRes = await supabaseAdmin
          .from("fno_positions")
          .update({
            ...posUpdatePayload,
            closed_quantity: nextClosedQty,
            realized_pnl: nextRealizedPnl,
          })
          .eq("id", id)
          .eq("user_id", userId!)
          .eq("status", "OPEN")
          .select()
          .maybeSingle();

        if (updateRes.error && isMissingRelationOrColumnError(updateRes.error)) {
          updateRes = await supabaseAdmin
            .from("fno_positions")
            .update(posUpdatePayload)
            .eq("id", id)
            .eq("user_id", userId!)
            .eq("status", "OPEN")
            .select()
            .maybeSingle();
        }

        if (updateRes.error) {
          logger.error("Failed updating F&O position", "FnoAPI", updateRes.error, { userId });
          return apiError(safeServerErrorMessage(updateRes.error, "Failed to update F&O position."), "INTERNAL_SERVER_ERROR", 500, undefined, req);
        }
        if (!updateRes.data) {
          return apiError("Position is already squared off and closed", "BAD_REQUEST", 400, undefined, req);
        }
        updatedPos = updateRes.data;

        const baseExitTrade: Record<string, unknown> = {
          user_id: userId!,
          position_id: pos.id,
          symbol: pos.symbol,
          instrument_type: pos.instrument_type,
          strike_price: pos.strike_price,
          expiry_date: pos.expiry_date,
          side: exitSide,
          action: execAction,
          quantity: exitQty,
          price: exit_price,
          brokerage: exitCharges.brokerage,
          exchange_charges: exitCharges.exchangeCharges,
          gst: exitCharges.gst,
          stt: exitCharges.stt,
          pnl: netPnL,
          notes: notes || `${execAction} at ₹${exit_price}`,
        };

        let exitTradeRes = await supabaseAdmin.from("fno_trades").insert({
          ...baseExitTrade,
          execution_id: effectiveExecId,
          sebi_charges: exitCharges.sebiCharges,
          stamp_duty: exitCharges.stampDuty,
          gross_pnl: exitCalc.grossPnl,
          allocated_entry_charges: exitCalc.allocatedEntryCharges,
        });
        if (exitTradeRes.error && isMissingRelationOrColumnError(exitTradeRes.error)) {
          exitTradeRes = await supabaseAdmin.from("fno_trades").insert(baseExitTrade);
        }
        if (exitTradeRes.error) {
          logger.error("Failed logging F&O exit trade, rolling back position status", "FnoAPI", exitTradeRes.error, { userId });
          await supabaseAdmin
            .from("fno_positions")
            .update({
              status: "OPEN",
              quantity: pos.quantity,
              lots: pos.lots,
              exit_price: pos.exit_price ?? null,
              exit_date: pos.exit_date ?? null,
              ltp: pos.ltp ?? null,
              notes: pos.notes ?? null,
              updated_at: new Date().toISOString(),
            })
            .eq("id", id)
            .eq("user_id", userId!);
          return apiError(safeServerErrorMessage(exitTradeRes.error, "Failed to log F&O exit trade."), "INTERNAL_SERVER_ERROR", 500, undefined, req);
        }

        const execFallbackRes = await supabaseAdmin.from("fno_executions").insert({
          user_id: userId!,
          position_id: pos.id,
          execution_id: effectiveExecId,
          symbol: pos.symbol,
          instrument_type: pos.instrument_type,
          strike_price: pos.strike_price,
          expiry_date: pos.expiry_date,
          side: exitSide,
          action: execAction,
          quantity: exitQty,
          price: exit_price,
          brokerage: exitCharges.brokerage,
          exchange_charges: exitCharges.exchangeCharges,
          sebi_charges: exitCharges.sebiCharges,
          stamp_duty: exitCharges.stampDuty,
          gst: exitCharges.gst,
          stt: exitCharges.stt,
          total_charges: exitCharges.totalCharges,
          allocated_entry_charges: exitCalc.allocatedEntryCharges,
          gross_pnl: exitCalc.grossPnl,
          net_pnl: netPnL,
          source: "API",
          executed_at: execTimestamp,
          notes: notes || `${execAction} at ₹${exit_price}`,
        });
        if (execFallbackRes.error && !isMissingRelationOrColumnError(execFallbackRes.error)) {
          logger.warn("Non-fatal fno_executions mirror insert error", "FnoAPI", {
            error: execFallbackRes.error.message,
          });
        }
      }

      await invalidateUserCaches(userId!, ["PORTFOLIO", "ANALYTICS"]);

      return apiSuccess(
        {
          position: updatedPos,
          executionId: effectiveExecId,
          deduplicated,
          action: execAction,
          quantity: exitQty,
          remainingQuantity: exitCalc.remainingQuantity,
          grossPnL: exitCalc.grossPnl,
          allocatedEntryCharges: exitCalc.allocatedEntryCharges,
          realizedPnL: netPnL,
          charges: exitCharges,
          message: exitCalc.isFullClose
            ? `Position squared off successfully. Realized Net P&L: ₹${netPnL >= 0 ? "+" : ""}${netPnL}`
            : `Partial exit (${exitQty} qty) recorded. Remaining: ${exitCalc.remainingQuantity}. Realized Net P&L: ₹${netPnL >= 0 ? "+" : ""}${netPnL}`,
        },
        undefined,
        200,
        req
      );
    }

    // Support explicit multi-execution ADD / ENTRY / EXIT recording with idempotent execution_id
    if (body.action === "RECORD_EXECUTION") {
      const parsedExec = RecordExecutionSchema.safeParse(body);
      if (!parsedExec.success) {
        return apiError(
          parsedExec.error.issues[0]?.message || "Validation failed",
          "BAD_REQUEST",
          400,
          parsedExec.error.format(),
          req
        );
      }

      const {
        position_id,
        execution_id,
        exec_action,
        side: explicitSide,
        quantity: reqQty,
        lots: reqLots,
        price,
        cost_method,
        executed_at,
        notes,
      } = parsedExec.data;

      const { data: pos, error: fetchErr } = await supabaseAdmin
        .from("fno_positions")
        .select("*")
        .eq("id", position_id)
        .eq("user_id", userId!)
        .single();

      if (fetchErr || !pos) {
        return apiError("Position not found or unauthorized", "NOT_FOUND", 404, undefined, req);
      }

      const lotSize = Number(pos.lot_size) > 0 ? Number(pos.lot_size) : 1;
      const execQty =
        reqQty != null
          ? +Number(reqQty).toFixed(4)
          : reqLots != null
            ? +(Number(reqLots) * lotSize).toFixed(4)
            : Number(pos.quantity);
      if (!Number.isFinite(execQty) || execQty <= 0) {
        return apiError("Execution quantity must be positive", "BAD_REQUEST", 400, undefined, req);
      }

      const isExit = exec_action === "EXIT" || exec_action === "PARTIAL_EXIT";
      const execSide = explicitSide || (isExit ? (pos.side === "BUY" ? "SELL" : "BUY") : pos.side);
      const execTimestamp = executed_at || new Date().toISOString();

      let grossPnl = 0;
      let netPnl = 0;
      let allocatedEntryCharges = 0;
      const execChargesCall = await invokePythonAfce<Record<string, unknown>>({
        path: "/api/py/calculations/fno",
        userId: userId!,
        method: "POST",
        body: {
          charges: {
            instrument_type: pos.instrument_type,
            side: execSide,
            quantity: execQty,
            price,
            trade_date: parsedExec.data.trade_date || execTimestamp,
            brokerage: parsedExec.data.brokerage,
            stt: parsedExec.data.stt,
            exchange_charges: parsedExec.data.exchange_charges,
            sebi_charges: parsedExec.data.sebi_charges,
            stamp_duty: parsedExec.data.stamp_duty,
            gst: parsedExec.data.gst,
            total_charges: parsedExec.data.total_charges,
            charges: parsedExec.data.charges,
          },
        },
        timeoutMs: 4000,
      });

      if (!execChargesCall.ok || !execChargesCall.data) {
        return apiError(
          "F&O calculation engine (Python AFCE) is temporarily unavailable.",
          "SERVICE_UNAVAILABLE",
          503,
          undefined,
          req
        );
      }

      let charges = mapPythonChargesToCamel(
        unwrapPythonAfceData<{ zerodha_charges?: Record<string, unknown> }>(execChargesCall.data)
          .zerodha_charges || {}
      );
      let newAvgPrice: number | null = null;

      if (isExit) {
        const { data: priorExecData } = await supabaseAdmin
          .from("fno_executions")
          .select("*")
          .eq("user_id", userId!)
          .eq("position_id", position_id)
          .order("executed_at", { ascending: true });

        const execExitCall = await invokePythonAfce<Record<string, unknown>>({
          path: "/api/py/calculations/fno",
          userId: userId!,
          method: "POST",
          body: {
            next_exit: {
              position: {
                id: pos.id,
                instrument_type: pos.instrument_type,
                side: pos.side,
                quantity: Number(pos.quantity),
                original_quantity: pos.original_quantity != null ? Number(pos.original_quantity) : null,
                closed_quantity: pos.closed_quantity != null ? Number(pos.closed_quantity) : null,
                avg_price: Number(pos.avg_price),
                entry_date: pos.entry_date ?? null,
                created_at: pos.created_at ?? null,
              },
              existing_executions: Array.isArray(priorExecData) ? priorExecData : [],
              exit_quantity: execQty,
              exit_price: price,
              execution_id,
              cost_method,
              executed_at: parsedExec.data.trade_date || execTimestamp,
              contract_charges: parsedExec.data,
            },
          },
          timeoutMs: 4000,
        });

        if (!execExitCall.ok || !execExitCall.data) {
          return apiError(
            "F&O calculation engine (Python AFCE) is temporarily unavailable.",
            "SERVICE_UNAVAILABLE",
            503,
            undefined,
            req
          );
        }

        const exitCalc = mapPythonNextExitToCamel(
          unwrapPythonAfceData<{ next_exit?: Record<string, unknown> }>(execExitCall.data).next_exit || {}
        );

        if (exitCalc.isDuplicateExecutionId) {
          return apiSuccess(
            {
              position: pos,
              deduplicated: true,
              executionId: execution_id,
              realizedPnL: 0,
            },
            undefined,
            200,
            req
          );
        }
        if (exitCalc.exceedsOpenQuantity) {
          return apiError("Exit quantity exceeds open position quantity", "BAD_REQUEST", 400, undefined, req);
        }
        charges = exitCalc.exitCharges;
        allocatedEntryCharges = exitCalc.allocatedEntryCharges;
        grossPnl = exitCalc.grossPnl;
        netPnl = exitCalc.netPnl;
      } else if (exec_action === "ADD") {
        const existingQty = Number(pos.quantity);
        const totalQty = existingQty + execQty;
        newAvgPrice = roundMoney((Number(pos.avg_price) * existingQty + price * execQty) / totalQty);
      }

      if (typeof supabaseAdmin.rpc === "function") {
        const { data: rpcExecRes, error: rpcExecErr } = await supabaseAdmin.rpc("fn_record_fno_execution_atomic", {
          p_position_id: position_id,
          p_user_id: userId!,
          p_execution_id: execution_id,
          p_action: exec_action,
          p_side: execSide,
          p_quantity: execQty,
          p_price: price,
          p_brokerage: charges.brokerage,
          p_exchange_charges: charges.exchangeCharges,
          p_sebi_charges: charges.sebiCharges,
          p_stamp_duty: charges.stampDuty,
          p_gst: charges.gst,
          p_stt: charges.stt,
          p_allocated_entry_charges: allocatedEntryCharges,
          p_gross_pnl: grossPnl,
          p_net_pnl: netPnl,
          p_new_avg_price: newAvgPrice,
          p_source: "API",
          p_executed_at: execTimestamp,
          p_notes: notes || null,
        });

        if (!rpcExecErr && rpcExecRes) {
          if (!rpcExecRes.success) {
            const status = rpcExecRes.code === "NOT_FOUND" ? 404 : 400;
            return apiError(rpcExecRes.error || "Failed to record execution", rpcExecRes.code || "BAD_REQUEST", status, undefined, req);
          }
          await invalidateUserCaches(userId!, ["PORTFOLIO", "ANALYTICS"]);
          return apiSuccess(
            {
              position: rpcExecRes.position,
              execution: rpcExecRes.execution,
              deduplicated: Boolean(rpcExecRes.deduplicated),
              realizedPnL: netPnl,
              charges,
            },
            undefined,
            200,
            req
          );
        }
        if (rpcExecErr && rpcExecErr.code === "23505") {
          return apiSuccess(
            {
              position: pos,
              deduplicated: true,
              executionId: execution_id,
              realizedPnL: 0,
            },
            undefined,
            200,
            req
          );
        }
        if (rpcExecErr && !isMissingRpcError(rpcExecErr)) {
          logger.error("F&O record execution RPC failed", "FnoAPI", rpcExecErr, { userId });
          return apiError(safeServerErrorMessage(rpcExecErr, "Failed to record execution."), "INTERNAL_SERVER_ERROR", 500, undefined, req);
        }
      }

      return apiError("Atomic execution RPC unavailable; run latest F&O migration.", "SERVICE_UNAVAILABLE", 503, undefined, req);
    }

    // Otherwise, normal update of target/stop_loss/strategy
    const parsedUpdate = UpdateFnoPositionSchema.safeParse(body);
    if (!parsedUpdate.success) {
      return apiError("Invalid update payload", "BAD_REQUEST", 400, parsedUpdate.error.format(), req);
    }

    const { id, ...rawUpdateFields } = parsedUpdate.data;
    const updatePayload: Record<string, unknown> = {
      ...rawUpdateFields,
      updated_at: new Date().toISOString(),
    };
    if (rawUpdateFields.broker_margin !== undefined) {
      updatePayload.margin_source =
        rawUpdateFields.margin_source ??
        (rawUpdateFields.broker_margin !== null ? "BROKER_REPORTED" : "UNAVAILABLE");
    } else if (rawUpdateFields.user_margin !== undefined) {
      updatePayload.broker_margin = rawUpdateFields.user_margin;
      updatePayload.margin_source =
        rawUpdateFields.margin_source ??
        (rawUpdateFields.user_margin !== null ? "USER_SUPPLIED" : "UNAVAILABLE");
      delete updatePayload.user_margin;
    } else if (updatePayload.user_margin !== undefined) {
      delete updatePayload.user_margin;
    }

    const { data: updated, error: err } = await supabaseAdmin
      .from("fno_positions")
      .update(updatePayload)
      .eq("id", id)
      .eq("user_id", userId!)
      .select()
      .maybeSingle();

    if (err) {
      logger.error("Error updating F&O position", "FnoAPI", { error: err.message });
      return apiError("Failed to update F&O position.", "INTERNAL_SERVER_ERROR", 500, undefined, req);
    }
    if (!updated) {
      return apiNotFound("Position not found or unauthorized", req);
    }

    await invalidateUserCaches(userId!, ["PORTFOLIO", "ANALYTICS"]);

    return apiSuccess({ position: updated, message: "Position updated" }, undefined, 200, req);
  },
});

// DELETE: Delete a position and associated trades
export const DELETE = createApiRoute({
  auth: "required",
  rateLimit: { limit: 30, windowSeconds: 60, failClosed: true },
  handler: async ({ userId, req }) => {
    const { searchParams } = new URL(req.url);
    const id = searchParams.get("id");

    if (!isValidUuid(id)) {
      return apiError("Valid Position ID is required", "BAD_REQUEST", 400, undefined, req);
    }

    const { data: deleted, error: delErr } = await supabaseAdmin
      .from("fno_positions")
      .delete()
      .eq("id", id)
      .eq("user_id", userId!)
      .select("id")
      .maybeSingle();

    if (delErr) {
      logger.error("Failed deleting F&O position", "FnoAPI", delErr, { userId });
      return apiError(safeServerErrorMessage(delErr, "Failed to delete F&O position."), "INTERNAL_SERVER_ERROR", 500, undefined, req);
    }
    if (!deleted) {
      return apiNotFound("Position not found or unauthorized", req);
    }

    await invalidateUserCaches(userId!, ["PORTFOLIO", "ANALYTICS"]);

    return apiSuccess({ message: "Position deleted successfully" }, undefined, 200, req);
  },
});
