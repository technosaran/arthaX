import type {
  EvaluateFnoPortfolioResult,
  EvaluatedFnoPosition,
  FnoChargeSource,
  FnoCostBasisMethod,
  FnoMarginSource,
  FnoSttScheduleVersion,
  InstrumentType,
  Moneyness,
  PositionExecutionReconciliationResult,
  PositionGreeksEvaluation,
  TradeSide,
  ZerodhaChargesBreakdown,
} from "@/utils/fno/types";

function toNum(v: unknown, fallback = 0): number {
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
}

function toNullableNum(v: unknown): number | null {
  if (v === null || v === undefined || v === "") return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

export function mapPythonChargesToCamel(raw: Record<string, unknown>): ZerodhaChargesBreakdown {
  return {
    brokerage: toNum(raw.brokerage),
    stt: toNum(raw.stt),
    exchangeCharges: toNum(raw.exchange_charges ?? raw.exchangeCharges),
    sebiCharges: toNum(raw.sebi_charges ?? raw.sebiCharges),
    stampDuty: toNum(raw.stamp_duty ?? raw.stampDuty),
    gst: toNum(raw.gst),
    totalCharges: toNum(raw.total_charges ?? raw.totalCharges),
    turnover: toNum(raw.turnover),
    sttScheduleVersion: (raw.stt_schedule_version ?? raw.sttScheduleVersion) as
      | FnoSttScheduleVersion
      | undefined,
    sttEffectiveDate: (raw.stt_effective_date ?? raw.sttEffectiveDate) as string | undefined,
    chargeSource: (raw.charge_source ?? raw.chargeSource) as FnoChargeSource | undefined,
  };
}

export function mapPythonNextExitToCamel(raw: Record<string, unknown>) {
  return {
    isDuplicateExecutionId: Boolean(raw.is_duplicate_execution_id),
    exitSide: String(raw.exit_side || "SELL") as TradeSide,
    exitCharges: mapPythonChargesToCamel((raw.exit_charges || {}) as Record<string, unknown>),
    allocatedEntryCharges: toNum(raw.allocated_entry_charges),
    grossPnl: toNum(raw.gross_pnl),
    netPnl: toNum(raw.net_pnl),
    remainingQuantity: toNum(raw.remaining_quantity),
    isFullClose: Boolean(raw.is_full_close),
    exceedsOpenQuantity: Boolean(raw.exceeds_open_quantity),
  };
}

function mapPositionReconciliation(raw: Record<string, unknown>): PositionExecutionReconciliationResult {
  const execs = Array.isArray(raw.executions) ? raw.executions : [];
  return {
    positionId: (raw.position_id as string | null) ?? null,
    costMethod: (raw.cost_method || "FIFO") as FnoCostBasisMethod,
    openQuantity: toNum(raw.open_quantity),
    closedQuantity: toNum(raw.closed_quantity),
    avgEntryPrice: toNum(raw.avg_entry_price),
    remainingUnallocatedEntryCharges: toNum(raw.remaining_unallocated_entry_charges),
    grossRealizedPnl: toNum(raw.gross_realized_pnl),
    netRealizedPnl: toNum(raw.net_realized_pnl),
    totalCharges: toNum(raw.total_charges),
    status: (raw.status || "OPEN") as "OPEN" | "CLOSED",
    executionCount: toNum(raw.execution_count),
    duplicateExecutionCount: toNum(raw.duplicate_execution_count),
    duplicateExecutionIds: Array.isArray(raw.duplicate_execution_ids)
      ? raw.duplicate_execution_ids.map(String)
      : [],
    overExitDetected: Boolean(raw.over_exit_detected),
    overExitQuantity: toNum(raw.over_exit_quantity),
    reconciliationStatus: (raw.reconciliation_status || "RECONCILED") as
      | "RECONCILED"
      | "OVER_EXIT_MISMATCH"
      | "NO_EXECUTIONS",
    executions: execs.map((e: Record<string, unknown>) => ({
      executionId: String(e.execution_id || ""),
      positionId: (e.position_id as string | null) ?? null,
      action: String(e.action || ""),
      side: String(e.side || "BUY") as TradeSide,
      quantity: toNum(e.quantity),
      price: toNum(e.price),
      charges: toNum(e.charges),
      allocatedEntryCharges: toNum(e.allocated_entry_charges),
      grossPnl: toNum(e.gross_pnl),
      netPnl: toNum(e.net_pnl),
      executedAt: (e.executed_at as string | null) ?? null,
      unmatchedExitQuantity: toNum(e.unmatched_exit_quantity),
    })),
  };
}

function mapTheoreticalGreeks(raw: Record<string, unknown>): PositionGreeksEvaluation {
  return {
    status: (raw.status || "NOT_APPLICABLE") as PositionGreeksEvaluation["status"],
    methodology: "BSM_THEORETICAL",
    missingFields: Array.isArray(raw.missing_fields) ? raw.missing_fields.map(String) : [],
    spotUsed: toNullableNum(raw.spot_used),
    ivUsed: toNullableNum(raw.iv_used),
    ivSource: (raw.iv_source as string | null) ?? null,
    timeToExpiryYears: toNullableNum(raw.time_to_expiry_years),
    theoreticalPrice: toNullableNum(raw.theoretical_price),
    delta: toNullableNum(raw.delta),
    unitDelta: toNullableNum(raw.unit_delta),
    gamma: toNullableNum(raw.gamma),
    thetaPerDay: toNullableNum(raw.theta_per_day),
    vegaPer1Pct: toNullableNum(raw.vega_per_1pct),
    rho: toNullableNum(raw.rho),
    moneyness: (raw.moneyness as Moneyness | null) ?? null,
  };
}

/**
 * Maps Python AFCE FnoQuantEngine `portfolio_valuation` snake_case output into the exact
 * TypeScript `EvaluateFnoPortfolioResult` camelCase contract consumed by API/UI components.
 */
export function mapPythonFnoPortfolioToCamel(raw: Record<string, unknown>): EvaluateFnoPortfolioResult {
  const rawPositions = Array.isArray(raw.positions) ? (raw.positions as Array<Record<string, unknown>>) : [];
  const rawSummary = (raw.summary || {}) as Record<string, unknown>;
  const rawTheo = (rawSummary.theoretical_bsm_greeks || {}) as Record<string, unknown>;
  const rawBroker = (rawSummary.broker_reported_greeks || {}) as Record<string, unknown>;
  const rawRecon = (raw.reconciliation || {}) as Record<string, unknown>;

  const positions: EvaluatedFnoPosition[] = rawPositions.map((p) => {
    const bg = (p.broker_greeks || {}) as Record<string, unknown>;
    return {
      positionId: String(p.position_id || ""),
      symbol: String(p.symbol || ""),
      instrumentType: String(p.instrument_type || "CE") as InstrumentType,
      side: String(p.side || "BUY") as TradeSide,
      status: String(p.status || "OPEN") as "OPEN" | "CLOSED",
      openQuantity: toNum(p.open_quantity),
      closedQuantity: toNum(p.closed_quantity),
      avgEntryPrice: toNum(p.avg_entry_price),
      liveLtp: toNullableNum(p.live_ltp),
      mtmStatus: (p.mtm_status || "UNAVAILABLE_LTP") as EvaluatedFnoPosition["mtmStatus"],
      unrealizedPnl: toNullableNum(p.unrealized_pnl),
      realizedPnl: toNum(p.realized_pnl),
      realizedPnlSource: (p.realized_pnl_source || "NONE") as EvaluatedFnoPosition["realizedPnlSource"],
      capitalDeployed: toNullableNum(p.capital_deployed),
      marginSource: (p.margin_source || "UNAVAILABLE") as FnoMarginSource,
      marginVerified: Boolean(p.margin_verified),
      pnlPercent: toNullableNum(p.pnl_percent),
      theoreticalGreeks: mapTheoreticalGreeks((p.theoretical_greeks || {}) as Record<string, unknown>),
      brokerGreeks: {
        status: (bg.status || "UNAVAILABLE") as "REPORTED" | "UNAVAILABLE",
        source: (bg.source as string | null) ?? null,
        delta: toNullableNum(bg.delta),
        gamma: toNullableNum(bg.gamma),
        thetaPerDay: toNullableNum(bg.theta_per_day),
        vegaPer1Pct: toNullableNum(bg.vega_per_1pct),
        rho: toNullableNum(bg.rho),
        iv: toNullableNum(bg.iv),
      },
      reconciliation: mapPositionReconciliation((p.reconciliation || {}) as Record<string, unknown>),
    };
  });

  return {
    positions,
    summary: {
      openCount: toNum(rawSummary.open_count),
      closedCount: toNum(rawSummary.closed_count),
      totalOpenLots: toNum(rawSummary.total_open_lots),
      totalUnrealizedPnL: toNullableNum(rawSummary.total_unrealized_pnl),
      knownUnrealizedPnL: toNum(rawSummary.known_unrealized_pnl),
      pricedOpenPositionsCount: toNum(rawSummary.priced_open_positions_count),
      unpricedOpenPositionsCount: toNum(rawSummary.unpriced_open_positions_count),
      unrealizedPnlStatus: (rawSummary.unrealized_pnl_status ||
        "NO_OPEN_POSITIONS") as EvaluateFnoPortfolioResult["summary"]["unrealizedPnlStatus"],
      totalRealizedPnL: toNum(rawSummary.total_realized_pnl),
      netTotalPnL: toNullableNum(rawSummary.net_total_pnl),
      totalCapitalDeployed: toNullableNum(rawSummary.total_capital_deployed),
      verifiedCapitalDeployed: toNum(rawSummary.verified_capital_deployed),
      unverifiedMarginPositionsCount: toNum(rawSummary.unverified_margin_positions_count),
      marginStatus: (rawSummary.margin_status ||
        "NO_OPEN_POSITIONS") as EvaluateFnoPortfolioResult["summary"]["marginStatus"],
      longOptionPremiumDeployed: toNum(rawSummary.long_option_premium_deployed),
      brokerMarginTotal: toNullableNum(rawSummary.broker_margin_total),
      userSuppliedMarginTotal: toNullableNum(rawSummary.user_supplied_margin_total),
      theoreticalBsmGreeks: {
        available: Boolean(rawTheo.available),
        status: (rawTheo.status || "INCOMPLETE_MARKET_DATA") as "COMPUTED" | "INCOMPLETE_MARKET_DATA",
        methodology: "BSM_THEORETICAL",
        missingReasons: Array.isArray(rawTheo.missing_reasons) ? rawTheo.missing_reasons.map(String) : [],
        missingLegs: Array.isArray(rawTheo.missing_legs)
          ? (rawTheo.missing_legs as Array<Record<string, unknown>>).map((m) => ({
              index: toNum(m.index),
              symbol: String(m.symbol || ""),
              missingFields: Array.isArray(m.missing_fields) ? m.missing_fields.map(String) : [],
            }))
          : [],
        netDelta: toNullableNum(rawTheo.net_delta),
        netGamma: toNullableNum(rawTheo.net_gamma),
        netThetaPerDay: toNullableNum(rawTheo.net_theta_per_day),
        netVegaPer1Pct: toNullableNum(rawTheo.net_vega_per_1pct),
        netRho: toNullableNum(rawTheo.net_rho),
      },
      brokerReportedGreeks: {
        available: Boolean(rawBroker.available),
        status: (rawBroker.status || "UNAVAILABLE") as "REPORTED" | "UNAVAILABLE",
        methodology: "BROKER_REPORTED",
        coveredLegsCount: toNum(rawBroker.covered_legs_count),
        missingLegsCount: toNum(rawBroker.missing_legs_count),
        sources: Array.isArray(rawBroker.sources) ? rawBroker.sources.map(String) : [],
        netDelta: toNullableNum(rawBroker.net_delta),
        netGamma: toNullableNum(rawBroker.net_gamma),
        netThetaPerDay: toNullableNum(rawBroker.net_theta_per_day),
        netVegaPer1Pct: toNullableNum(rawBroker.net_vega_per_1pct),
        netRho: toNullableNum(rawBroker.net_rho),
      },
      winRate: toNum(rawSummary.win_rate),
      winningTrades: toNum(rawSummary.winning_trades),
      losingTrades: toNum(rawSummary.losing_trades),
    },
    reconciliation: {
      costMethod: (rawRecon.cost_method || "FIFO") as FnoCostBasisMethod,
      duplicateExecutionsSkipped: toNum(rawRecon.duplicate_executions_skipped),
      duplicateExecutionIds: Array.isArray(rawRecon.duplicate_execution_ids)
        ? rawRecon.duplicate_execution_ids.map(String)
        : [],
      overExitPositionIds: Array.isArray(rawRecon.over_exit_position_ids)
        ? rawRecon.over_exit_position_ids.map(String)
        : [],
      unlinkedExecutionsRealizedPnl: toNum(rawRecon.unlinked_executions_realized_pnl),
    },
  };
}
