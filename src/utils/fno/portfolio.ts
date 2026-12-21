import { addMoney, mulMoney, roundMoney, subMoney, sumMoney } from "@/utils/money";
import {
  calculateZerodhaCharges,
  resolveContractOrEstimatedFnoCharges,
  type ContractNoteChargeOverrides,
  type ZerodhaChargesBreakdown,
} from "./charges";
import {
  DEFAULT_RISK_FREE_RATE,
  assertFinitePositive,
  calculateOptionGreeks,
  computeExpiryDaysFromDate,
  extractQuoteIv,
  extractQuotePrice,
  matchOptionChainQuote,
  normalizeBrokerGreeksObject,
  roundTo,
  solveImpliedVolatility,
} from "./greeks";
import type {
  EvaluateFnoPortfolioResult,
  EvaluatedFnoPortfolioSummary,
  EvaluatedFnoPosition,
  FnoCostBasisMethod,
  FnoExecutionRecordInput,
  FnoMarginSource,
  FnoPortfolioPositionInput,
  IcaiTradeBreakdown,
  IcaiTradeInput,
  IcaiTurnoverAuditResult,
  InstrumentType,
  MissingMarketDataLeg,
  OptionChainQuote,
  PositionExecutionReconciliationResult,
  PositionGreeksEvaluation,
  ReconciledExecutionBreakdown,
  TradeSide,
} from "./types";

const SEC_44AB_DIGITAL_LIMIT = 100_000_000; // ₹10 Crore
const SEC_44AB_WARNING_LIMIT = 80_000_000;  // ₹8 Crore advisory threshold

/**
 * ICAI Guidance Note on Tax Audit u/s 44AB F&O Turnover & Statutory Audit Checker.
 * Turnover definition:
 *  - Futures (FUT): abs(pnl)
 *  - Option BUY legs: abs(pnl)
 *  - Option SELL legs: abs(pnl) + sell_turnover (premium received on option sales)
 * Sec 44AB digital-mode audit threshold: > ₹10,00,00,000 (₹10 Crore),
 * with advisory warning above ₹8,00,00,000 (₹8 Crore).
 */
export function calculateIcaiFnoTurnover(trades: IcaiTradeInput[]): IcaiTurnoverAuditResult {
  const turnoverParts: number[] = [];
  const futuresParts: number[] = [];
  const optionsParts: number[] = [];
  const pnlParts: number[] = [];
  const chargeParts: number[] = [];
  const tradeBreakdowns: IcaiTradeBreakdown[] = [];

  for (let i = 0; i < trades.length; i++) {
    const t = trades[i];
    const instRaw = String(t.instrument_type ?? "").trim().toUpperCase();
    if (instRaw !== "CE" && instRaw !== "PE" && instRaw !== "FUT") {
      throw new Error(`Invalid instrument_type '${t.instrument_type}'; expected 'CE', 'PE', or 'FUT'`);
    }
    const sideRaw = String(t.side ?? "BUY").trim().toUpperCase();
    if (sideRaw !== "BUY" && sideRaw !== "SELL") {
      throw new Error(`Invalid side '${t.side}'; expected 'BUY' or 'SELL'`);
    }
    const side: TradeSide = sideRaw as TradeSide;
    const qty = t.quantity ?? 0;
    const entryP = t.entry_price ?? 0;
    const exitP = t.exit_price ?? 0;

    let tradePnl: number;
    if (t.pnl !== undefined && Number.isFinite(t.pnl)) {
      tradePnl = roundMoney(t.pnl);
    } else {
      assertFinitePositive(qty, `trades[${i}].quantity`);
      const sign = side === "BUY" ? 1 : -1;
      const priceDelta = Number(((exitP - entryP) * sign).toPrecision(12));
      tradePnl = mulMoney(qty, priceDelta);
    }

    let tradeCharges = 0;
    if (t.charges !== undefined && Number.isFinite(t.charges)) {
      tradeCharges = roundMoney(t.charges);
    } else if (t.total_charges !== undefined && Number.isFinite(t.total_charges)) {
      tradeCharges = roundMoney(t.total_charges);
    } else if (qty > 0 && (entryP > 0 || exitP > 0)) {
      const exitSide: TradeSide = side === "BUY" ? "SELL" : "BUY";
      const inDate = (t as { entry_date?: string; trade_date?: string }).entry_date || (t as { trade_date?: string }).trade_date;
      const outDate = (t as { exit_date?: string; trade_date?: string }).exit_date || (t as { trade_date?: string }).trade_date;
      const cIn = calculateZerodhaCharges(t.instrument_type, side, qty, entryP, { tradeDate: inDate }).totalCharges;
      const cOut = calculateZerodhaCharges(t.instrument_type, exitSide, qty, exitP, { tradeDate: outDate }).totalCharges;
      tradeCharges = addMoney(cIn, cOut);
    }

    const absPnl = roundMoney(Math.abs(tradePnl));
    let sellTurnover = 0;
    let legTurnover: number;

    if (t.instrument_type === "FUT") {
      legTurnover = absPnl;
      futuresParts.push(legTurnover);
    } else {
      if (t.sell_turnover !== undefined && Number.isFinite(t.sell_turnover)) {
        sellTurnover = roundMoney(t.sell_turnover);
      } else if (side === "SELL") {
        if (!Number.isFinite(qty) || qty <= 0 || !Number.isFinite(entryP) || entryP <= 0) {
          throw new Error(
            `trades[${i}] short option leg requires positive quantity and entry_price or explicit sell_turnover`
          );
        }
        sellTurnover = mulMoney(qty, entryP);
      }
      legTurnover = addMoney(absPnl, sellTurnover);
      optionsParts.push(legTurnover);
    }

    turnoverParts.push(legTurnover);
    pnlParts.push(tradePnl);
    chargeParts.push(tradeCharges);

    tradeBreakdowns.push({
      index: i,
      instrumentType: t.instrument_type,
      side,
      grossPnl: tradePnl,
      charges: tradeCharges,
      netPnl: subMoney(tradePnl, tradeCharges),
      sellTurnover,
      icaiTurnover: legTurnover,
    });
  }

  const totalTurnover = sumMoney(turnoverParts);
  const futuresTurnover = sumMoney(futuresParts);
  const optionsTurnover = sumMoney(optionsParts);
  const grossPnl = sumMoney(pnlParts);
  const totalCharges = sumMoney(chargeParts);
  const netPnl = subMoney(grossPnl, totalCharges);

  const taxAuditRequired = totalTurnover > SEC_44AB_DIGITAL_LIMIT;
  const advisoryWarning = totalTurnover > SEC_44AB_WARNING_LIMIT;

  let auditStatus: "WITHIN_LIMIT" | "APPROACHING_THRESHOLD" | "AUDIT_REQUIRED";
  let auditMessage: string;

  if (taxAuditRequired) {
    auditStatus = "AUDIT_REQUIRED";
    auditMessage = `ICAI F&O turnover ₹${totalTurnover.toFixed(2)} exceeds ₹10 Cr Sec 44AB digital-mode limit; statutory tax audit u/s 44AB is mandatory.`;
  } else if (advisoryWarning) {
    auditStatus = "APPROACHING_THRESHOLD";
    auditMessage = `ICAI F&O turnover ₹${totalTurnover.toFixed(2)} exceeds ₹8 Cr advisory threshold; approaching ₹10 Cr Sec 44AB digital-mode audit limit.`;
  } else {
    auditStatus = "WITHIN_LIMIT";
    auditMessage = "ICAI F&O turnover is within the ₹10 Cr Sec 44AB digital-mode limit.";
  }

  return {
    totalTurnover,
    futuresTurnover,
    optionsTurnover,
    grossPnl,
    totalCharges,
    netPnl,
    sec44abThreshold: SEC_44AB_DIGITAL_LIMIT,
    taxAuditRequired,
    advisoryWarning,
    auditStatus,
    auditMessage,
    tradeCount: trades.length,
    tradeBreakdowns,
  };
}

interface InternalLot {
  remainingQty: number;
  price: number;
  remainingCharges: number;
}

function resolveExecutionTimestampMs(exec: FnoExecutionRecordInput): number {
  const raw = exec.executed_at || exec.trade_date || exec.created_at;
  if (!raw || typeof raw !== "string") return Number.MAX_SAFE_INTEGER;
  const ms = Date.parse(raw);
  return Number.isFinite(ms) ? ms : Number.MAX_SAFE_INTEGER;
}

function resolveExecutionChargesAmount(
  exec: FnoExecutionRecordInput,
  fallbackInstrumentType: InstrumentType = "CE",
  autoComputeCharges = false
): number {
  const parts = [
    exec.brokerage,
    exec.exchange_charges,
    exec.sebi_charges,
    exec.stamp_duty,
    exec.gst,
    exec.stt,
  ];
  const hasBreakdown = parts.some((v) => v !== null && v !== undefined && Number.isFinite(Number(v)));
  if (hasBreakdown) {
    return sumMoney(parts.map((v) => (v !== null && v !== undefined && Number.isFinite(Number(v)) ? Number(v) : 0)));
  }
  const explicitTotal = exec.total_charges ?? exec.charges;
  if (explicitTotal !== null && explicitTotal !== undefined && Number.isFinite(Number(explicitTotal))) {
    return roundMoney(Number(explicitTotal));
  }
  if (autoComputeCharges) {
    return calculateZerodhaCharges(
      exec.instrument_type || fallbackInstrumentType,
      exec.side,
      Number(exec.quantity) || 0,
      Number(exec.price) || 0,
      { tradeDate: exec.executed_at || exec.created_at || null }
    ).totalCharges;
  }
  return 0;
}

function resolveExecutionUniqueKey(exec: FnoExecutionRecordInput, fallbackIdx: number): {
  key: string;
  explicitId: string | null;
} {
  const execId = typeof exec.execution_id === "string" ? exec.execution_id.trim() : "";
  if (execId) {
    return { key: `exec:${execId}`, explicitId: execId };
  }
  const rowId = typeof exec.id === "string" ? exec.id.trim() : "";
  if (rowId) {
    return { key: `id:${rowId}`, explicitId: rowId };
  }
  return { key: `__row:${fallbackIdx}`, explicitId: null };
}

/**
 * Reconciles executions for a single F&O position using execution_id deduplication
 * and FIFO or weighted-average lot consumption, supporting multiple entries and partial exits.
 */
export function reconcilePositionExecutions(options: {
  positionId?: string | null;
  positionSide?: TradeSide;
  instrumentType?: InstrumentType;
  executions: FnoExecutionRecordInput[];
  costMethod?: FnoCostBasisMethod;
  autoComputeCharges?: boolean;
  seedEntryLot?: {
    quantity: number;
    avgPrice: number;
    entryCharges?: number;
  } | null;
}): PositionExecutionReconciliationResult {
  const costMethod: FnoCostBasisMethod = options.costMethod ?? "FIFO";
  const fallbackInst: InstrumentType = options.instrumentType ?? "CE";
  const autoCompute = options.autoComputeCharges ?? false;

  const seenKeys = new Set<string>();
  const duplicateIds: string[] = [];
  const indexedUnique: Array<{ exec: FnoExecutionRecordInput; origIdx: number; ts: number; keyId: string }> = [];

  for (let i = 0; i < options.executions.length; i++) {
    const exec = options.executions[i];
    const { key, explicitId } = resolveExecutionUniqueKey(exec, i);
    if (seenKeys.has(key)) {
      if (explicitId) duplicateIds.push(explicitId);
      continue;
    }
    seenKeys.add(key);
    indexedUnique.push({
      exec,
      origIdx: i,
      ts: resolveExecutionTimestampMs(exec),
      keyId: explicitId || key,
    });
  }

  indexedUnique.sort((a, b) => (a.ts !== b.ts ? a.ts - b.ts : a.origIdx - b.origIdx));

  const lots: InternalLot[] = [];
  let totalCharges = 0;
  let grossRealizedPnl = 0;
  let netRealizedPnl = 0;
  let closedQuantity = 0;
  let overExitDetected = false;
  let overExitQuantity = 0;
  const breakdowns: ReconciledExecutionBreakdown[] = [];

  if (options.seedEntryLot && options.seedEntryLot.quantity > 0) {
    const seedCharges = roundMoney(options.seedEntryLot.entryCharges ?? 0);
    lots.push({
      remainingQty: options.seedEntryLot.quantity,
      price: options.seedEntryLot.avgPrice,
      remainingCharges: seedCharges,
    });
    totalCharges = addMoney(totalCharges, seedCharges);
  }

  let inferredOpenSide: TradeSide | undefined = options.positionSide;
  if (!inferredOpenSide) {
    const firstEntry = indexedUnique.find((item) => {
      const act = String(item.exec.action || "ENTRY").toUpperCase();
      return act === "ENTRY" || act === "ADD";
    });
    inferredOpenSide = firstEntry?.exec.side ?? indexedUnique[0]?.exec.side ?? "BUY";
  }

  const isExitAction = (exec: FnoExecutionRecordInput): boolean => {
    const act = String(exec.action || "").toUpperCase();
    if (act === "EXIT" || act === "PARTIAL_EXIT") return true;
    if (act === "ENTRY" || act === "ADD") return false;
    return exec.side !== inferredOpenSide;
  };

  for (const item of indexedUnique) {
    const exec = item.exec;
    const qty = Number(exec.quantity);
    const price = Number(exec.price);
    if (!Number.isFinite(qty) || qty <= 0 || !Number.isFinite(price) || price < 0) {
      continue;
    }

    const execCharges = resolveExecutionChargesAmount(exec, fallbackInst, autoCompute);
    totalCharges = addMoney(totalCharges, execCharges);

    if (!isExitAction(exec)) {
      if (costMethod === "WEIGHTED_AVERAGE" && lots.length > 0) {
        const pool = lots[0];
        const newQty = +(pool.remainingQty + qty).toFixed(4);
        const weightedPx = (pool.remainingQty * pool.price + qty * price) / newQty;
        pool.remainingQty = newQty;
        pool.price = weightedPx;
        pool.remainingCharges = addMoney(pool.remainingCharges, execCharges);
      } else {
        lots.push({
          remainingQty: qty,
          price,
          remainingCharges: execCharges,
        });
      }
      breakdowns.push({
        executionId: item.keyId,
        positionId: exec.position_id ?? options.positionId ?? null,
        action: String(exec.action || "ENTRY").toUpperCase(),
        side: exec.side,
        quantity: qty,
        price,
        charges: execCharges,
        allocatedEntryCharges: 0,
        grossPnl: 0,
        netPnl: 0,
        executedAt: exec.executed_at ?? exec.trade_date ?? exec.created_at ?? null,
        unmatchedExitQuantity: 0,
      });
      continue;
    }

    // Exit / Partial Exit consumption
    let qtyToClose = qty;
    let execGross = 0;
    let execAllocEntryCharges = 0;

    while (qtyToClose > 1e-8 && lots.length > 0) {
      const lot = lots[0];
      const matchQty = Math.min(qtyToClose, lot.remainingQty);
      const unitDiff = inferredOpenSide === "BUY" ? price - lot.price : lot.price - price;
      const lotGross = mulMoney(matchQty, Number(unitDiff.toPrecision(12)));
      const allocCharges =
        Math.abs(matchQty - lot.remainingQty) <= 1e-8
          ? lot.remainingCharges
          : roundMoney((lot.remainingCharges * matchQty) / lot.remainingQty);

      execGross = addMoney(execGross, lotGross);
      execAllocEntryCharges = addMoney(execAllocEntryCharges, allocCharges);

      lot.remainingQty = +(lot.remainingQty - matchQty).toFixed(4);
      lot.remainingCharges = subMoney(lot.remainingCharges, allocCharges);
      qtyToClose = +(qtyToClose - matchQty).toFixed(4);
      closedQuantity = +(closedQuantity + matchQty).toFixed(4);

      if (lot.remainingQty <= 1e-8) {
        lots.shift();
      }
    }

    let unmatchedQty = 0;
    if (qtyToClose > 1e-6) {
      overExitDetected = true;
      unmatchedQty = qtyToClose;
      overExitQuantity = +(overExitQuantity + qtyToClose).toFixed(4);
    }

    const execNet = subMoney(subMoney(execGross, execAllocEntryCharges), execCharges);
    grossRealizedPnl = addMoney(grossRealizedPnl, execGross);
    netRealizedPnl = addMoney(netRealizedPnl, execNet);

    breakdowns.push({
      executionId: item.keyId,
      positionId: exec.position_id ?? options.positionId ?? null,
      action: String(exec.action || "EXIT").toUpperCase(),
      side: exec.side,
      quantity: qty,
      price,
      charges: execCharges,
      allocatedEntryCharges: execAllocEntryCharges,
      grossPnl: execGross,
      netPnl: execNet,
      executedAt: exec.executed_at ?? exec.trade_date ?? exec.created_at ?? null,
      unmatchedExitQuantity: unmatchedQty,
    });
  }

  const openQuantity = +lots.reduce((sum, l) => sum + l.remainingQty, 0).toFixed(4);
  const remainingCharges = sumMoney(lots.map((l) => l.remainingCharges));
  let avgEntryPrice = 0;
  if (openQuantity > 0) {
    avgEntryPrice = roundTo(
      lots.reduce((sum, l) => sum + l.remainingQty * l.price, 0) / openQuantity,
      4
    );
  } else {
    const entryExecs = breakdowns.filter((b) => b.action === "ENTRY" || b.action === "ADD");
    const entryQty = entryExecs.reduce((sum, b) => sum + b.quantity, 0);
    if (entryQty > 0) {
      avgEntryPrice = roundTo(
        entryExecs.reduce((sum, b) => sum + b.quantity * b.price, 0) / entryQty,
        4
      );
    } else if (options.seedEntryLot) {
      avgEntryPrice = options.seedEntryLot.avgPrice;
    }
  }

  const reconciliationStatus: PositionExecutionReconciliationResult["reconciliationStatus"] =
    indexedUnique.length === 0 && !options.seedEntryLot
      ? "NO_EXECUTIONS"
      : overExitDetected
        ? "OVER_EXIT_MISMATCH"
        : "RECONCILED";

  return {
    positionId: options.positionId ?? null,
    costMethod,
    openQuantity,
    closedQuantity,
    avgEntryPrice,
    remainingUnallocatedEntryCharges: remainingCharges,
    grossRealizedPnl,
    netRealizedPnl,
    totalCharges,
    status: openQuantity > 0 ? "OPEN" : "CLOSED",
    executionCount: indexedUnique.length,
    duplicateExecutionCount: duplicateIds.length,
    duplicateExecutionIds: duplicateIds,
    overExitDetected,
    overExitQuantity,
    reconciliationStatus,
    executions: breakdowns,
  };
}

/**
 * Computes exact realized P&L and proportional entry charge allocation for a new exit/partial-exit
 * execution against a position and its prior executions.
 */
export function calculateNextExitExecutionMetrics(params: {
  position: {
    id: string;
    instrument_type: InstrumentType;
    side: TradeSide;
    quantity: number;
    original_quantity?: number | null;
    closed_quantity?: number | null;
    avg_price: number;
    entry_date?: string | null;
    created_at?: string | null;
  };
  existingExecutions: FnoExecutionRecordInput[];
  exitQuantity: number;
  exitPrice: number;
  executionId?: string | null;
  costMethod?: FnoCostBasisMethod;
  executedAt?: string | null;
  contractCharges?: ContractNoteChargeOverrides | null;
}): {
  isDuplicateExecutionId: boolean;
  exitSide: TradeSide;
  exitCharges: ZerodhaChargesBreakdown;
  allocatedEntryCharges: number;
  grossPnl: number;
  netPnl: number;
  remainingQuantity: number;
  isFullClose: boolean;
  exceedsOpenQuantity: boolean;
} {
  const { position, existingExecutions, exitQuantity, exitPrice, executionId, costMethod, executedAt, contractCharges } = params;
  const exitSide: TradeSide = position.side === "BUY" ? "SELL" : "BUY";
  const exitCharges = resolveContractOrEstimatedFnoCharges({
    instrumentType: position.instrument_type,
    side: exitSide,
    quantity: exitQuantity,
    price: exitPrice,
    tradeDate: executedAt,
    contractCharges,
  });

  const normalizedExecId = executionId?.trim() || null;
  if (
    normalizedExecId &&
    existingExecutions.some((e) => (e.execution_id || "").trim() === normalizedExecId)
  ) {
    return {
      isDuplicateExecutionId: true,
      exitSide,
      exitCharges,
      allocatedEntryCharges: 0,
      grossPnl: 0,
      netPnl: 0,
      remainingQuantity: Number(position.quantity),
      isFullClose: false,
      exceedsOpenQuantity: false,
    };
  }

  const hasEntryExec = existingExecutions.some((e) => {
    const act = String(e.action || "").toUpperCase();
    return act === "ENTRY" || act === "ADD";
  });

  const seededOriginalQty =
    position.original_quantity != null && Number(position.original_quantity) > 0
      ? Number(position.original_quantity)
      : +(Number(position.quantity) + Number(position.closed_quantity ?? 0)).toFixed(4);

  const seedEntryLot = hasEntryExec
    ? null
    : {
        quantity: seededOriginalQty,
        avgPrice: Number(position.avg_price),
        entryCharges: calculateZerodhaCharges(
          position.instrument_type,
          position.side,
          seededOriginalQty,
          Number(position.avg_price),
          { tradeDate: position.entry_date || position.created_at || null }
        ).totalCharges,
      };

  const beforeState = reconcilePositionExecutions({
    positionId: position.id,
    positionSide: position.side,
    instrumentType: position.instrument_type,
    executions: existingExecutions,
    costMethod,
    autoComputeCharges: true,
    seedEntryLot,
  });

  const currentOpenQty = beforeState.openQuantity > 0 ? beforeState.openQuantity : Number(position.quantity);
  if (exitQuantity > currentOpenQty + 1e-6) {
    return {
      isDuplicateExecutionId: false,
      exitSide,
      exitCharges,
      allocatedEntryCharges: 0,
      grossPnl: 0,
      netPnl: 0,
      remainingQuantity: currentOpenQty,
      isFullClose: false,
      exceedsOpenQuantity: true,
    };
  }

  const syntheticExec: FnoExecutionRecordInput = {
    execution_id: normalizedExecId || "__pending_exit__",
    position_id: position.id,
    instrument_type: position.instrument_type,
    side: exitSide,
    action: Math.abs(currentOpenQty - exitQuantity) <= 1e-6 ? "EXIT" : "PARTIAL_EXIT",
    quantity: exitQuantity,
    price: exitPrice,
    brokerage: exitCharges.brokerage,
    exchange_charges: exitCharges.exchangeCharges,
    sebi_charges: exitCharges.sebiCharges,
    stamp_duty: exitCharges.stampDuty,
    gst: exitCharges.gst,
    stt: exitCharges.stt,
    executed_at: executedAt || new Date(Date.now() + 1000).toISOString(),
  };

  const afterState = reconcilePositionExecutions({
    positionId: position.id,
    positionSide: position.side,
    instrumentType: position.instrument_type,
    executions: [...existingExecutions, syntheticExec],
    costMethod,
    autoComputeCharges: true,
    seedEntryLot,
  });

  const latest = afterState.executions[afterState.executions.length - 1];
  const remainingQuantity = +Math.max(0, currentOpenQty - exitQuantity).toFixed(4);

  return {
    isDuplicateExecutionId: false,
    exitSide,
    exitCharges,
    allocatedEntryCharges: latest ? latest.allocatedEntryCharges : 0,
    grossPnl: latest ? latest.grossPnl : 0,
    netPnl: latest ? latest.netPnl : 0,
    remainingQuantity,
    isFullClose: remainingQuantity <= 1e-6,
    exceedsOpenQuantity: false,
  };
}

/**
 * Evaluates an F&O portfolio with zero hardcoded Greeks or ₹1.1L/lot margin assumptions.
 * Cleanly distinguishes theoretical BSM Greeks from broker-reported Greeks, reconciles realized P&L
 * across partial exits and deduplicated execution IDs, and fails closed with null on incomplete data.
 */
export function evaluateFnoPortfolio(params: {
  positions: FnoPortfolioPositionInput[];
  executions?: FnoExecutionRecordInput[];
  trades?: FnoExecutionRecordInput[];
  optionChain?: OptionChainQuote[];
  valuationDate?: string;
  riskFreeRate?: number;
  dividendYield?: number;
  costMethod?: FnoCostBasisMethod;
}): EvaluateFnoPortfolioResult {
  const r = params.riskFreeRate ?? DEFAULT_RISK_FREE_RATE;
  const q = params.dividendYield ?? 0;
  const costMethod: FnoCostBasisMethod = params.costMethod ?? "FIFO";
  const optionChain = params.optionChain ?? [];

  // Deduplicate execution_ids cleanly across executions and legacy trades.
  // Mirrors between fno_executions and fno_trades share execution_id and are collapsed cleanly;
  // duplicates within the same source are counted as skipped duplicates.
  const execRows = params.executions ?? [];
  const tradeRows = params.trades ?? [];
  const duplicateExecutionIds: string[] = [];
  const seenPrimaryExecIds = new Set<string>();
  const primaryExecs: FnoExecutionRecordInput[] = [];

  for (const ex of execRows) {
    const eid = typeof ex.execution_id === "string" ? ex.execution_id.trim() : "";
    if (eid) {
      if (seenPrimaryExecIds.has(eid)) {
        duplicateExecutionIds.push(eid);
        continue;
      }
      seenPrimaryExecIds.add(eid);
    }
    primaryExecs.push(ex);
  }

  const seenTradeExecIds = new Set<string>();
  const mergedExecs: FnoExecutionRecordInput[] = [...primaryExecs];
  for (const tr of tradeRows) {
    const eid = typeof tr.execution_id === "string" ? tr.execution_id.trim() : "";
    if (eid) {
      if (seenPrimaryExecIds.has(eid)) {
        // Mirror row in fno_trades for an already-loaded fno_executions row
        continue;
      }
      if (seenTradeExecIds.has(eid)) {
        duplicateExecutionIds.push(eid);
        continue;
      }
      seenTradeExecIds.add(eid);
    }
    mergedExecs.push(tr);
  }

  const execsByPosId = new Map<string, FnoExecutionRecordInput[]>();
  const unlinkedExecs: FnoExecutionRecordInput[] = [];
  const posIds = new Set(params.positions.map((p) => p.id));

  for (const ex of mergedExecs) {
    if (ex.position_id && posIds.has(ex.position_id)) {
      const list = execsByPosId.get(ex.position_id) ?? [];
      list.push(ex);
      execsByPosId.set(ex.position_id, list);
    } else {
      unlinkedExecs.push(ex);
    }
  }

  // Build symbol spot lookup from option chain quotes if available
  const spotBySymbol = new Map<string, number>();
  for (const quote of optionChain) {
    const sym = quote.symbol?.trim().toUpperCase();
    const s = quote.spot ?? quote.underlying_spot;
    if (sym && s !== null && s !== undefined && Number.isFinite(Number(s)) && Number(s) > 0) {
      spotBySymbol.set(sym, Number(s));
    }
  }

  const evaluatedPositions: EvaluatedFnoPosition[] = [];
  const overExitPositionIds: string[] = [];

  let openCount = 0;
  let closedCount = 0;
  let totalOpenLots = 0;
  let knownUnrealizedPnL = 0;
  let pricedOpenCount = 0;
  let unpricedOpenCount = 0;
  let totalRealizedPnL = 0;

  let verifiedCapitalDeployed = 0;
  let unverifiedMarginCount = 0;
  let longOptionPremiumDeployed = 0;
  let brokerMarginSum = 0;
  let hasBrokerMargin = false;
  let userMarginSum = 0;
  let hasUserMargin = false;

  let winningTrades = 0;
  let losingTrades = 0;

  // Portfolio theoretical Greeks accumulators
  let theoAllComplete = true;
  let theoNetDelta = 0;
  let theoNetGamma = 0;
  let theoNetTheta = 0;
  let theoNetVega = 0;
  let theoNetRho = 0;
  const theoMissingLegs: MissingMarketDataLeg[] = [];
  const theoMissingReasons = new Set<string>();

  // Portfolio broker Greeks accumulators
  let brokerCoveredCount = 0;
  let brokerOpenCount = 0;
  let brokerNetDelta = 0;
  let brokerNetGamma = 0;
  let brokerNetTheta = 0;
  let brokerNetVega = 0;
  let brokerNetRho = 0;
  let hasAllBrokerDelta = true;
  let hasAllBrokerGamma = true;
  let hasAllBrokerTheta = true;
  let hasAllBrokerVega = true;
  let hasAllBrokerRho = true;
  const brokerSources = new Set<string>();

  for (let idx = 0; idx < params.positions.length; idx++) {
    const pos = params.positions[idx];
    const posExecs = execsByPosId.get(pos.id) ?? [];
    const hasEntryExec = posExecs.some((e) => {
      const act = String(e.action || "").toUpperCase();
      return act === "ENTRY" || act === "ADD";
    });
    const hasAnyExitExec = posExecs.some((e) => {
      const act = String(e.action || "").toUpperCase();
      return act === "EXIT" || act === "PARTIAL_EXIT" || e.side !== pos.side;
    });

    const seededQty =
      pos.original_quantity != null && Number(pos.original_quantity) > 0
        ? Number(pos.original_quantity)
        : +(Number(pos.quantity) + Number(pos.closed_quantity ?? 0)).toFixed(4);

    const recon = reconcilePositionExecutions({
      positionId: pos.id,
      positionSide: pos.side,
      instrumentType: pos.instrument_type,
      executions: posExecs,
      costMethod,
      autoComputeCharges: true,
      seedEntryLot:
        !hasEntryExec && hasAnyExitExec && seededQty > 0
          ? {
              quantity: seededQty,
              avgPrice: Number(pos.avg_price) || 0,
              entryCharges: calculateZerodhaCharges(
                pos.instrument_type,
                pos.side,
                seededQty,
                Number(pos.avg_price) || 0,
                { tradeDate: pos.entry_date || pos.created_at || null }
              ).totalCharges,
            }
          : null,
    });

    if (recon.duplicateExecutionIds.length > 0) {
      duplicateExecutionIds.push(...recon.duplicateExecutionIds);
    }
    if (recon.overExitDetected) {
      overExitPositionIds.push(pos.id);
    }

    const isClosed = pos.status === "CLOSED";
    const openQty = isClosed
      ? 0
      : hasEntryExec && recon.openQuantity >= 0
        ? recon.openQuantity
        : Number(pos.quantity) || 0;
    const closedQty = recon.closedQuantity > 0
      ? recon.closedQuantity
      : isClosed
        ? Number(pos.quantity) || 0
        : Number(pos.closed_quantity ?? 0) || 0;
    const avgEntryPrice = recon.avgEntryPrice > 0 ? recon.avgEntryPrice : Number(pos.avg_price) || 0;

    // Reconciled Realized P&L (strictly from execution ledger when exits exist; fallback to position-level only when no exit executions)
    let posRealizedPnl = 0;
    let realizedSource: EvaluatedFnoPosition["realizedPnlSource"] = "NONE";
    if (hasAnyExitExec) {
      posRealizedPnl = recon.netRealizedPnl;
      realizedSource = "EXECUTION_LEDGER";
    } else if (pos.realized_pnl !== null && pos.realized_pnl !== undefined && Number.isFinite(Number(pos.realized_pnl))) {
      posRealizedPnl = roundMoney(Number(pos.realized_pnl));
      realizedSource = "POSITION_REPORTED";
    } else if (isClosed && pos.exit_price !== null && pos.exit_price !== undefined) {
      const exitPx = Number(pos.exit_price);
      const unitDiff = pos.side === "BUY" ? exitPx - avgEntryPrice : avgEntryPrice - exitPx;
      posRealizedPnl = mulMoney(closedQty, Number(unitDiff.toPrecision(12)));
      realizedSource = "ESTIMATED_GROSS_CLOSED";
    }
    totalRealizedPnL = addMoney(totalRealizedPnL, posRealizedPnl);

    if (isClosed || hasAnyExitExec) {
      if (posRealizedPnl > 0) winningTrades++;
      else if (posRealizedPnl < 0) losingTrades++;
    }

    const chainQuote = matchOptionChainQuote(optionChain, {
      symbol: pos.symbol,
      instrument_type: pos.instrument_type,
      strike: pos.instrument_type === "FUT" ? null : pos.strike_price,
      expiry_date: pos.expiry_date,
    });

    const liveLtpRaw =
      pos.ltp !== null && pos.ltp !== undefined && Number.isFinite(Number(pos.ltp))
        ? Number(pos.ltp)
        : extractQuotePrice(chainQuote);
    const liveLtp = liveLtpRaw !== null && liveLtpRaw >= 0 ? liveLtpRaw : null;

    let unrealizedPnl: number | null = 0;
    let mtmStatus: EvaluatedFnoPosition["mtmStatus"] = "CLOSED";
    if (!isClosed && openQty > 0) {
      if (liveLtp !== null) {
        const diff = pos.side === "BUY" ? liveLtp - avgEntryPrice : avgEntryPrice - liveLtp;
        unrealizedPnl = mulMoney(openQty, Number(diff.toPrecision(12)));
        mtmStatus = "LIVE_LTP";
        knownUnrealizedPnL = addMoney(knownUnrealizedPnL, unrealizedPnl);
        pricedOpenCount++;
      } else {
        unrealizedPnl = null;
        mtmStatus = "UNAVAILABLE_LTP";
        unpricedOpenCount++;
      }
    }

    // Capital / Margin Deployed (zero ₹1.1L fabrication!)
    const rawBrokerMargin =
      pos.broker_margin !== null && pos.broker_margin !== undefined && Number.isFinite(Number(pos.broker_margin))
        ? Number(pos.broker_margin)
        : null;
    const rawUserMargin =
      (pos.user_margin ?? pos.margin_used) !== null &&
      (pos.user_margin ?? pos.margin_used) !== undefined &&
      Number.isFinite(Number(pos.user_margin ?? pos.margin_used))
        ? Number(pos.user_margin ?? pos.margin_used)
        : null;

    let capitalDeployed: number | null = 0;
    let marginSource: FnoMarginSource = "UNAVAILABLE";
    let marginVerified = false;
    const isLongOption = pos.instrument_type !== "FUT" && pos.side === "BUY";

    if (!isClosed && openQty > 0) {
      if (rawBrokerMargin !== null && rawBrokerMargin >= 0) {
        capitalDeployed = roundMoney(rawBrokerMargin);
        marginSource = pos.margin_source === "USER_SUPPLIED" ? "USER_SUPPLIED" : "BROKER_REPORTED";
        marginVerified = true;
        verifiedCapitalDeployed = addMoney(verifiedCapitalDeployed, capitalDeployed);
        if (marginSource === "USER_SUPPLIED") {
          userMarginSum = addMoney(userMarginSum, capitalDeployed);
          hasUserMargin = true;
        } else {
          brokerMarginSum = addMoney(brokerMarginSum, capitalDeployed);
          hasBrokerMargin = true;
        }
      } else if (rawUserMargin !== null && rawUserMargin >= 0) {
        capitalDeployed = roundMoney(rawUserMargin);
        marginSource = "USER_SUPPLIED";
        marginVerified = true;
        verifiedCapitalDeployed = addMoney(verifiedCapitalDeployed, capitalDeployed);
        userMarginSum = addMoney(userMarginSum, capitalDeployed);
        hasUserMargin = true;
      } else if (isLongOption) {
        capitalDeployed = mulMoney(avgEntryPrice, openQty);
        marginSource = "PREMIUM_PAID";
        marginVerified = true;
        verifiedCapitalDeployed = addMoney(verifiedCapitalDeployed, capitalDeployed);
        longOptionPremiumDeployed = addMoney(longOptionPremiumDeployed, capitalDeployed);
      } else {
        capitalDeployed = null;
        marginSource = "UNAVAILABLE";
        marginVerified = false;
        unverifiedMarginCount++;
      }
    } else {
      // Closed position: compute invested basis only for closed ROI display, 0 currently deployed
      capitalDeployed = 0;
      if (rawBrokerMargin !== null) {
        marginSource = pos.margin_source === "USER_SUPPLIED" ? "USER_SUPPLIED" : "BROKER_REPORTED";
        marginVerified = true;
      } else if (rawUserMargin !== null) {
        marginSource = "USER_SUPPLIED";
        marginVerified = true;
      } else if (isLongOption) {
        marginSource = "PREMIUM_PAID";
        marginVerified = true;
      } else {
        marginSource = "UNAVAILABLE";
        marginVerified = false;
      }
    }

    const roiBasis = isClosed
      ? rawBrokerMargin ?? rawUserMargin ?? (isLongOption ? mulMoney(avgEntryPrice, closedQty) : null)
      : capitalDeployed;
    const activePnl = isClosed ? posRealizedPnl : unrealizedPnl;
    const pnlPercent =
      activePnl !== null && roiBasis !== null && roiBasis > 0
        ? roundTo((activePnl / roiBasis) * 100, 2)
        : null;

    // Theoretical BSM Greeks & Broker Greeks (strictly separated)
    let theoEval: PositionGreeksEvaluation = {
      status: "NOT_APPLICABLE",
      methodology: "BSM_THEORETICAL",
      missingFields: [],
      spotUsed: null,
      ivUsed: null,
      ivSource: null,
      timeToExpiryYears: null,
      theoreticalPrice: null,
      delta: null,
      unitDelta: null,
      gamma: null,
      thetaPerDay: null,
      vegaPer1Pct: null,
      rho: null,
      moneyness: null,
    };

    const rawBrokerGreeks =
      normalizeBrokerGreeksObject(pos.broker_greeks) ?? normalizeBrokerGreeksObject(chainQuote);
    let brokerEval: EvaluatedFnoPosition["brokerGreeks"] = {
      status: "UNAVAILABLE",
      source: null,
      delta: null,
      gamma: null,
      thetaPerDay: null,
      vegaPer1Pct: null,
      rho: null,
      iv: null,
    };

    if (!isClosed && openQty > 0) {
      openCount++;
      brokerOpenCount++;
      const lotSize = Number(pos.lot_size) > 0 ? Number(pos.lot_size) : 1;
      const openLots =
        pos.lots !== null && pos.lots !== undefined && !hasAnyExitExec && !hasEntryExec
          ? Number(pos.lots)
          : roundTo(openQty / lotSize, 2);
      totalOpenLots = +(totalOpenLots + openLots).toFixed(2);

      const sign = pos.side === "BUY" ? 1 : -1;

      if (rawBrokerGreeks) {
        brokerCoveredCount++;
        const scale = rawBrokerGreeks.is_position_scaled ? 1 : sign * openQty;
        const bSource = rawBrokerGreeks.source || "BROKER_REPORTED";
        brokerSources.add(bSource);
        const bDelta = rawBrokerGreeks.delta !== null && rawBrokerGreeks.delta !== undefined ? roundTo(scale * rawBrokerGreeks.delta, 4) : null;
        const bGamma = rawBrokerGreeks.gamma !== null && rawBrokerGreeks.gamma !== undefined ? roundTo(scale * rawBrokerGreeks.gamma, 6) : null;
        const bTheta = rawBrokerGreeks.theta_per_day !== null && rawBrokerGreeks.theta_per_day !== undefined ? roundTo(scale * rawBrokerGreeks.theta_per_day, 4) : null;
        const bVega = rawBrokerGreeks.vega_per_1pct !== null && rawBrokerGreeks.vega_per_1pct !== undefined ? roundTo(scale * rawBrokerGreeks.vega_per_1pct, 4) : null;
        const bRho = rawBrokerGreeks.rho !== null && rawBrokerGreeks.rho !== undefined ? roundTo(scale * rawBrokerGreeks.rho, 4) : null;

        brokerEval = {
          status: "REPORTED",
          source: bSource,
          delta: bDelta,
          gamma: bGamma,
          thetaPerDay: bTheta,
          vegaPer1Pct: bVega,
          rho: bRho,
          iv: rawBrokerGreeks.iv ?? null,
        };

        if (bDelta !== null) brokerNetDelta += bDelta;
        else hasAllBrokerDelta = false;
        if (bGamma !== null) brokerNetGamma += bGamma;
        else hasAllBrokerGamma = false;
        if (bTheta !== null) brokerNetTheta += bTheta;
        else hasAllBrokerTheta = false;
        if (bVega !== null) brokerNetVega += bVega;
        else hasAllBrokerVega = false;
        if (bRho !== null) brokerNetRho += bRho;
        else hasAllBrokerRho = false;
      }

      if (pos.instrument_type === "FUT") {
        const posDelta = roundTo(sign * openQty, 4);
        theoEval = {
          status: "COMPUTED",
          methodology: "BSM_THEORETICAL",
          missingFields: [],
          spotUsed:
            pos.underlying_spot ??
            pos.spot ??
            chainQuote?.spot ??
            chainQuote?.underlying_spot ??
            spotBySymbol.get(pos.symbol.trim().toUpperCase()) ??
            null,
          ivUsed: null,
          ivSource: "FUTURES_LINEAR",
          timeToExpiryYears: computeExpiryDaysFromDate(pos.expiry_date, params.valuationDate) !== null
            ? roundTo(computeExpiryDaysFromDate(pos.expiry_date, params.valuationDate)! / 365, 6)
            : null,
          theoreticalPrice: null,
          delta: posDelta,
          unitDelta: 1,
          gamma: 0,
          thetaPerDay: 0,
          vegaPer1Pct: 0,
          rho: 0,
          moneyness: null,
        };
        theoNetDelta += posDelta;
      } else {
        const missingFields: string[] = [];
        const symUpper = pos.symbol.trim().toUpperCase();
        const spotRaw =
          pos.underlying_spot ??
          pos.spot ??
          chainQuote?.spot ??
          chainQuote?.underlying_spot ??
          spotBySymbol.get(symUpper) ??
          null;
        const spotVal =
          spotRaw !== null && spotRaw !== undefined && Number.isFinite(Number(spotRaw)) && Number(spotRaw) > 0
            ? Number(spotRaw)
            : null;
        if (spotVal === null) missingFields.push("spot");

        const strikeVal =
          pos.strike_price !== null &&
          pos.strike_price !== undefined &&
          Number.isFinite(Number(pos.strike_price)) &&
          Number(pos.strike_price) > 0
            ? Number(pos.strike_price)
            : null;
        if (strikeVal === null) missingFields.push("strike");

        const expiryDays = computeExpiryDaysFromDate(
          pos.expiry_date ?? chainQuote?.expiry_date,
          params.valuationDate
        );
        if (expiryDays === null) missingFields.push("expiry");

        let ivVal: number | null = null;
        let ivSource: string | null = null;
        const explicitIv = pos.implied_volatility ?? pos.iv ?? extractQuoteIv(chainQuote);
        if (explicitIv !== null && explicitIv !== undefined && Number.isFinite(Number(explicitIv)) && Number(explicitIv) >= 0) {
          ivVal = Number(explicitIv);
          ivSource =
            pos.implied_volatility != null || pos.iv != null ? "POSITION_IV" : "OPTION_CHAIN_IV";
        } else if (expiryDays !== null && expiryDays <= 0) {
          ivVal = 0;
          ivSource = "EXPIRED";
        } else if (liveLtp !== null && liveLtp > 0 && spotVal !== null && strikeVal !== null && expiryDays !== null && expiryDays > 0) {
          const solved = solveImpliedVolatility(
            liveLtp,
            spotVal,
            strikeVal,
            expiryDays / 365,
            r,
            pos.instrument_type,
            q
          );
          if (solved.converged && solved.iv !== null) {
            ivVal = solved.iv;
            ivSource = chainQuote ? "SOLVED_FROM_OPTION_CHAIN" : "SOLVED_FROM_LTP";
          } else {
            missingFields.push(`iv_solve_failed:${solved.reason}`);
          }
        } else {
          missingFields.push("iv_or_option_price");
        }

        if (missingFields.length === 0 && spotVal !== null && strikeVal !== null && expiryDays !== null && ivVal !== null) {
          const tYears = Math.max(0, expiryDays) / 365;
          const g = calculateOptionGreeks(
            spotVal,
            strikeVal,
            tYears,
            r,
            ivVal,
            pos.instrument_type,
            q
          );
          const posDelta = roundTo(sign * openQty * g.delta, 4);
          const posGamma = roundTo(sign * openQty * g.gamma, 6);
          const posTheta = roundTo(sign * openQty * g.thetaPerDay, 4);
          const posVega = roundTo(sign * openQty * g.vegaPer1Pct, 4);
          const posRho = roundTo(sign * openQty * g.rho, 4);

          theoEval = {
            status: "COMPUTED",
            methodology: "BSM_THEORETICAL",
            missingFields: [],
            spotUsed: spotVal,
            ivUsed: ivVal,
            ivSource,
            timeToExpiryYears: roundTo(tYears, 6),
            theoreticalPrice: g.theoreticalPrice,
            delta: posDelta,
            unitDelta: g.delta,
            gamma: posGamma,
            thetaPerDay: posTheta,
            vegaPer1Pct: posVega,
            rho: posRho,
            moneyness: g.moneyness,
          };

          theoNetDelta += posDelta;
          theoNetGamma += posGamma;
          theoNetTheta += posTheta;
          theoNetVega += posVega;
          theoNetRho += posRho;
        } else {
          theoAllComplete = false;
          for (const mf of missingFields) theoMissingReasons.add(mf);
          theoMissingLegs.push({ index: idx, symbol: pos.symbol, missingFields });
          theoEval = {
            status: "INCOMPLETE_MARKET_DATA",
            methodology: "BSM_THEORETICAL",
            missingFields,
            spotUsed: spotVal,
            ivUsed: ivVal,
            ivSource,
            timeToExpiryYears: expiryDays !== null ? roundTo(Math.max(0, expiryDays) / 365, 6) : null,
            theoreticalPrice: null,
            delta: null,
            unitDelta: null,
            gamma: null,
            thetaPerDay: null,
            vegaPer1Pct: null,
            rho: null,
            moneyness: null,
          };
        }
      }
    } else {
      closedCount++;
    }

    evaluatedPositions.push({
      positionId: pos.id,
      symbol: pos.symbol,
      instrumentType: pos.instrument_type,
      side: pos.side,
      status: pos.status,
      openQuantity: openQty,
      closedQuantity: closedQty,
      avgEntryPrice,
      liveLtp,
      mtmStatus,
      unrealizedPnl,
      realizedPnl: posRealizedPnl,
      realizedPnlSource: realizedSource,
      capitalDeployed,
      marginSource,
      marginVerified,
      pnlPercent,
      theoreticalGreeks: theoEval,
      brokerGreeks: brokerEval,
      reconciliation: recon,
    });
  }

  // Reconcile any unlinked executions (orphaned or standalone execution list) deduplicated by execution_id
  let unlinkedRealizedPnl = 0;
  if (unlinkedExecs.length > 0) {
    const unlinkedByKey = new Map<string, FnoExecutionRecordInput[]>();
    for (const ex of unlinkedExecs) {
      const k = ex.position_id || `${ex.symbol || ""}:${ex.instrument_type || ""}:${ex.strike_price || ""}:${ex.expiry_date || ""}`;
      const list = unlinkedByKey.get(k) ?? [];
      list.push(ex);
      unlinkedByKey.set(k, list);
    }
    for (const [k, group] of unlinkedByKey.entries()) {
      const hasExit = group.some((e) => {
        const act = String(e.action || "").toUpperCase();
        return act === "EXIT" || act === "PARTIAL_EXIT";
      });
      const hasEntry = group.some((e) => {
        const act = String(e.action || "").toUpperCase();
        return act === "ENTRY" || act === "ADD";
      });
      if (hasEntry && hasExit) {
        const uRecon = reconcilePositionExecutions({
          positionId: k,
          executions: group,
          costMethod,
          autoComputeCharges: true,
        });
        unlinkedRealizedPnl = addMoney(unlinkedRealizedPnl, uRecon.netRealizedPnl);
        if (uRecon.duplicateExecutionIds.length > 0) {
          duplicateExecutionIds.push(...uRecon.duplicateExecutionIds);
        }
      } else if (hasExit) {
        for (const ex of group) {
          const act = String(ex.action || "").toUpperCase();
          if (act === "EXIT" || act === "PARTIAL_EXIT") {
            const pVal = ex.net_pnl ?? ex.pnl ?? 0;
            unlinkedRealizedPnl = addMoney(unlinkedRealizedPnl, Number(pVal) || 0);
          }
        }
      }
    }
    totalRealizedPnL = addMoney(totalRealizedPnL, unlinkedRealizedPnl);
  }

  const unrealizedPnlStatus: EvaluatedFnoPortfolioSummary["unrealizedPnlStatus"] =
    openCount === 0
      ? "NO_OPEN_POSITIONS"
      : unpricedOpenCount === 0
        ? "COMPLETE"
        : pricedOpenCount > 0
          ? "PARTIAL"
          : "UNAVAILABLE";

  const totalUnrealizedPnL =
    openCount === 0 ? 0 : unpricedOpenCount === 0 ? knownUnrealizedPnL : null;

  const marginStatus: EvaluatedFnoPortfolioSummary["marginStatus"] =
    openCount === 0
      ? "NO_OPEN_POSITIONS"
      : unverifiedMarginCount === 0
        ? "VERIFIED"
        : verifiedCapitalDeployed > 0
          ? "PARTIAL"
          : "UNAVAILABLE";

  const totalCapitalDeployed =
    openCount === 0 ? 0 : unverifiedMarginCount === 0 ? verifiedCapitalDeployed : null;

  const totalTradesCount = winningTrades + losingTrades;
  const winRate = totalTradesCount > 0 ? roundTo((winningTrades / totalTradesCount) * 100, 1) : 0;

  const brokerAllCovered = brokerOpenCount > 0 && brokerCoveredCount === brokerOpenCount;

  const dedupedDuplicateIds = Array.from(new Set(duplicateExecutionIds));

  return {
    positions: evaluatedPositions,
    summary: {
      openCount,
      closedCount,
      totalOpenLots,
      totalUnrealizedPnL,
      knownUnrealizedPnL,
      pricedOpenPositionsCount: pricedOpenCount,
      unpricedOpenPositionsCount: unpricedOpenCount,
      unrealizedPnlStatus,
      totalRealizedPnL,
      netTotalPnL: totalUnrealizedPnL !== null ? addMoney(totalUnrealizedPnL, totalRealizedPnL) : null,
      totalCapitalDeployed,
      verifiedCapitalDeployed,
      unverifiedMarginPositionsCount: unverifiedMarginCount,
      marginStatus,
      longOptionPremiumDeployed,
      brokerMarginTotal: hasBrokerMargin ? brokerMarginSum : null,
      userSuppliedMarginTotal: hasUserMargin ? userMarginSum : null,
      theoreticalBsmGreeks: {
        available: openCount === 0 ? true : theoAllComplete,
        status: openCount === 0 || theoAllComplete ? "COMPUTED" : "INCOMPLETE_MARKET_DATA",
        methodology: "BSM_THEORETICAL",
        missingReasons: Array.from(theoMissingReasons),
        missingLegs: theoMissingLegs,
        netDelta: openCount === 0 ? 0 : theoAllComplete ? roundTo(theoNetDelta, 4) : null,
        netGamma: openCount === 0 ? 0 : theoAllComplete ? roundTo(theoNetGamma, 6) : null,
        netThetaPerDay: openCount === 0 ? 0 : theoAllComplete ? roundTo(theoNetTheta, 4) : null,
        netVegaPer1Pct: openCount === 0 ? 0 : theoAllComplete ? roundTo(theoNetVega, 4) : null,
        netRho: openCount === 0 ? 0 : theoAllComplete ? roundTo(theoNetRho, 4) : null,
      },
      brokerReportedGreeks: {
        available: brokerAllCovered,
        status: brokerAllCovered ? "REPORTED" : brokerCoveredCount > 0 ? "PARTIAL" : "UNAVAILABLE",
        methodology: "BROKER_REPORTED",
        coveredLegsCount: brokerCoveredCount,
        missingLegsCount: brokerOpenCount - brokerCoveredCount,
        sources: Array.from(brokerSources),
        netDelta: brokerAllCovered && hasAllBrokerDelta ? roundTo(brokerNetDelta, 4) : null,
        netGamma: brokerAllCovered && hasAllBrokerGamma ? roundTo(brokerNetGamma, 6) : null,
        netThetaPerDay: brokerAllCovered && hasAllBrokerTheta ? roundTo(brokerNetTheta, 4) : null,
        netVegaPer1Pct: brokerAllCovered && hasAllBrokerVega ? roundTo(brokerNetVega, 4) : null,
        netRho: brokerAllCovered && hasAllBrokerRho ? roundTo(brokerNetRho, 4) : null,
      },
      winRate,
      winningTrades,
      losingTrades,
    },
    reconciliation: {
      costMethod,
      duplicateExecutionsSkipped: duplicateExecutionIds.length,
      duplicateExecutionIds: dedupedDuplicateIds,
      overExitPositionIds,
      unlinkedExecutionsRealizedPnl: unlinkedRealizedPnl,
    },
  };
}
