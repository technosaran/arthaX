// Shared F&O domain types and interfaces

export type FnoSttScheduleVersion = "PRE_OCT_2024" | "FINANCE_ACT_2_2024" | "FINANCE_ACT_2026";
export type FnoChargeSource = "BROKER_CONTRACT_NOTE" | "ESTIMATED_STATUTORY_FALLBACK";

export interface ZerodhaChargesBreakdown {
  brokerage: number;
  stt: number;
  exchangeCharges: number;
  sebiCharges: number;
  stampDuty: number;
  gst: number;
  totalCharges: number;
  turnover: number;
  sttScheduleVersion?: FnoSttScheduleVersion;
  sttEffectiveDate?: string;
  chargeSource?: FnoChargeSource;
}

export type InstrumentType = "CE" | "PE" | "FUT";
export type TradeSide = "BUY" | "SELL";
export type Moneyness = "ITM" | "ATM" | "OTM";

export interface BrokerGreeksInput {
  delta?: number | null;
  gamma?: number | null;
  theta?: number | null;
  theta_per_day?: number | null;
  vega?: number | null;
  vega_per_1pct?: number | null;
  rho?: number | null;
  iv?: number | null;
  source?: string | null;
  is_position_scaled?: boolean;
}

export interface OptionChainQuote {
  symbol?: string;
  instrument_type?: InstrumentType;
  strike?: number | null;
  strike_price?: number | null;
  expiry_date?: string | null;
  spot?: number | null;
  underlying_spot?: number | null;
  ltp?: number | null;
  last_price?: number | null;
  mark_price?: number | null;
  bid?: number | null;
  ask?: number | null;
  iv?: number | null;
  iv_pct?: number | null;
  implied_volatility?: number | null;
  risk_free_rate?: number | null;
  dividend_yield?: number | null;
  broker_greeks?: BrokerGreeksInput | null;
  delta?: number | null;
  gamma?: number | null;
  theta?: number | null;
  theta_per_day?: number | null;
  vega?: number | null;
  vega_per_1pct?: number | null;
  rho?: number | null;
  source?: string | null;
}

export interface MissingMarketDataLeg {
  index: number;
  symbol?: string;
  missingFields: string[];
}

export interface PortfolioGreeksSummary {
  available: boolean;
  status: "COMPUTED" | "INCOMPLETE_MARKET_DATA";
  methodology: "BSM_THEORETICAL";
  missingReasons: string[];
  missingLegs: MissingMarketDataLeg[];
  netDelta: number | null;
  netGamma: number | null;
  netThetaPerDay: number | null;
  netVegaPer1Pct: number | null;
  netRho: number | null;
}

export interface BrokerGreeksSummary {
  available: boolean;
  status: "REPORTED" | "PARTIAL" | "UNAVAILABLE";
  methodology: "BROKER_REPORTED";
  coveredLegsCount: number;
  missingLegsCount: number;
  sources: string[];
  netDelta: number | null;
  netGamma: number | null;
  netThetaPerDay: number | null;
  netVegaPer1Pct: number | null;
  netRho: number | null;
}

export type FnoCostBasisMethod = "FIFO" | "WEIGHTED_AVERAGE";
export type FnoExecutionAction = "ENTRY" | "ADD" | "PARTIAL_EXIT" | "EXIT" | "ROLLOVER";
export type FnoMarginSource = "BROKER_REPORTED" | "USER_SUPPLIED" | "PREMIUM_PAID" | "UNAVAILABLE";

export interface FnoExecutionRecordInput {
  id?: string | null;
  execution_id?: string | null;
  position_id?: string | null;
  symbol?: string;
  instrument_type?: InstrumentType;
  strike_price?: number | null;
  expiry_date?: string | null;
  side: TradeSide;
  action: FnoExecutionAction | string;
  quantity: number;
  price: number;
  brokerage?: number | null;
  exchange_charges?: number | null;
  sebi_charges?: number | null;
  stamp_duty?: number | null;
  gst?: number | null;
  stt?: number | null;
  total_charges?: number | null;
  charges?: number | null;
  allocated_entry_charges?: number | null;
  gross_pnl?: number | null;
  net_pnl?: number | null;
  pnl?: number | null;
  executed_at?: string | null;
  trade_date?: string | null;
  created_at?: string | null;
}

export interface ReconciledExecutionBreakdown {
  executionId: string;
  positionId: string | null;
  action: string;
  side: TradeSide;
  quantity: number;
  price: number;
  charges: number;
  allocatedEntryCharges: number;
  grossPnl: number;
  netPnl: number;
  executedAt: string | null;
  unmatchedExitQuantity: number;
}

export interface PositionExecutionReconciliationResult {
  positionId: string | null;
  costMethod: FnoCostBasisMethod;
  openQuantity: number;
  closedQuantity: number;
  avgEntryPrice: number;
  remainingUnallocatedEntryCharges: number;
  grossRealizedPnl: number;
  netRealizedPnl: number;
  totalCharges: number;
  status: "OPEN" | "CLOSED";
  executionCount: number;
  duplicateExecutionCount: number;
  duplicateExecutionIds: string[];
  overExitDetected: boolean;
  overExitQuantity: number;
  reconciliationStatus: "RECONCILED" | "OVER_EXIT_MISMATCH" | "NO_EXECUTIONS";
  executions: ReconciledExecutionBreakdown[];
}

export interface FnoPortfolioPositionInput {
  id: string;
  symbol: string;
  instrument_type: InstrumentType;
  strike_price?: number | null;
  expiry_date?: string | null;
  side: TradeSide;
  product?: string | null;
  lot_size?: number | null;
  lots?: number | null;
  quantity: number;
  original_quantity?: number | null;
  closed_quantity?: number | null;
  avg_price: number;
  ltp?: number | null;
  status: "OPEN" | "CLOSED";
  entry_date?: string | null;
  created_at?: string | null;
  exit_price?: number | null;
  exit_date?: string | null;
  realized_pnl?: number | null;
  broker_margin?: number | null;
  user_margin?: number | null;
  margin_used?: number | null;
  margin_source?: string | null;
  underlying_spot?: number | null;
  spot?: number | null;
  implied_volatility?: number | null;
  iv?: number | null;
  broker_greeks?: BrokerGreeksInput | null;
  strategy_name?: string | null;
}

export interface PositionGreeksEvaluation {
  status: "COMPUTED" | "INCOMPLETE_MARKET_DATA" | "NOT_APPLICABLE";
  methodology: "BSM_THEORETICAL";
  missingFields: string[];
  spotUsed: number | null;
  ivUsed: number | null;
  ivSource: string | null;
  timeToExpiryYears: number | null;
  theoreticalPrice: number | null;
  delta: number | null;
  unitDelta: number | null;
  gamma: number | null;
  thetaPerDay: number | null;
  vegaPer1Pct: number | null;
  rho: number | null;
  moneyness: Moneyness | null;
}

export interface EvaluatedFnoPosition {
  positionId: string;
  symbol: string;
  instrumentType: InstrumentType;
  side: TradeSide;
  status: "OPEN" | "CLOSED";
  openQuantity: number;
  closedQuantity: number;
  avgEntryPrice: number;
  liveLtp: number | null;
  mtmStatus: "LIVE_LTP" | "UNAVAILABLE_LTP" | "CLOSED";
  unrealizedPnl: number | null;
  realizedPnl: number;
  realizedPnlSource: "EXECUTION_LEDGER" | "POSITION_REPORTED" | "ESTIMATED_GROSS_CLOSED" | "NONE";
  capitalDeployed: number | null;
  marginSource: FnoMarginSource;
  marginVerified: boolean;
  pnlPercent: number | null;
  theoreticalGreeks: PositionGreeksEvaluation;
  brokerGreeks: {
    status: "REPORTED" | "UNAVAILABLE";
    source: string | null;
    delta: number | null;
    gamma: number | null;
    thetaPerDay: number | null;
    vegaPer1Pct: number | null;
    rho: number | null;
    iv: number | null;
  };
  reconciliation: PositionExecutionReconciliationResult;
}

export interface EvaluatedFnoPortfolioSummary {
  openCount: number;
  closedCount: number;
  totalOpenLots: number;
  totalUnrealizedPnL: number | null;
  knownUnrealizedPnL: number;
  pricedOpenPositionsCount: number;
  unpricedOpenPositionsCount: number;
  unrealizedPnlStatus: "COMPLETE" | "PARTIAL" | "UNAVAILABLE" | "NO_OPEN_POSITIONS";
  totalRealizedPnL: number;
  netTotalPnL: number | null;
  totalCapitalDeployed: number | null;
  verifiedCapitalDeployed: number;
  unverifiedMarginPositionsCount: number;
  marginStatus: "VERIFIED" | "PARTIAL" | "UNAVAILABLE" | "NO_OPEN_POSITIONS";
  longOptionPremiumDeployed: number;
  brokerMarginTotal: number | null;
  userSuppliedMarginTotal: number | null;
  theoreticalBsmGreeks: PortfolioGreeksSummary;
  brokerReportedGreeks: BrokerGreeksSummary;
  winRate: number;
  winningTrades: number;
  losingTrades: number;
}

export interface EvaluateFnoPortfolioResult {
  positions: EvaluatedFnoPosition[];
  summary: EvaluatedFnoPortfolioSummary;
  reconciliation: {
    costMethod: FnoCostBasisMethod;
    duplicateExecutionsSkipped: number;
    duplicateExecutionIds: string[];
    overExitPositionIds: string[];
    unlinkedExecutionsRealizedPnl: number;
  };
}
