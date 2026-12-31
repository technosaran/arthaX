export interface Account {
  id: string;
  user_id: string;
  name: string;
  type: 'SAVINGS' | 'CURRENT' | 'CREDIT_CARD' | 'WALLET' | 'INVESTMENT' | 'LOAN';
  institution: string;
  account_number_mask?: string;
  current_balance: number;
  currency: string;
  is_active: boolean;
  classification?: string;
  color?: string;
  updated_at: string;
}

export interface CanonicalTransaction {
  id: string;
  user_id: string;
  account_id: string;
  account_name?: string;
  transaction_date: string;
  value_date?: string;
  amount: number;
  currency: string;
  direction: 'DEBIT' | 'CREDIT';
  original_narration: string;
  normalized_narration: string;
  clean_merchant?: string;
  upi_vpa?: string;
  category?: string;
  subcategory?: string;
  transaction_reference?: string;
  is_transfer?: boolean;
  excluded_from_cashflow?: boolean;
  family_member_id?: string | null;
  notes?: string;
  tags?: string[];
}

export interface NetWorthSummary {
  totalAssets: number;
  totalLiabilities: number;
  netWorth: number;
  liquidCash: number;
  investmentsTotal: number;
  creditOutstanding: number;
  currency: string;
  monthlySavingsRate?: number;
  monthlyBurnRate?: number;
  projectedRunwayDays?: number | null;
  runwaySource?: 'SERVER_AFCE' | 'UNAVAILABLE' | 'DEMO';
}

export interface InvestmentAsset {
  id: string;
  name: string;
  symbol?: string;
  assetClass: 'STOCKS' | 'MUTUAL_FUNDS' | 'GOLD_SILVER' | 'CRYPTO' | 'BONDS' | 'FNO';
  investedValue: number;
  currentValue: number;
  pnl: number;
  pnlPercentage: number;
  quantity?: number;
  lastUpdated: string;
}

export interface StockHolding {
  id: string;
  symbol: string;
  name: string;
  quantity: number;
  avgPrice: number;
  ltp: number;
  currentValue: number;
  totalPnl: number;
  pnlPercentage: number;
  dayChangePercentage: number;
}

export interface MutualFundHolding {
  id: string;
  fundName: string;
  amfiCode: string;
  investedValue: number;
  currentValue: number;
  pnl: number;
  xirr: number;
  nav: number;
  folioNumber: string;
}

export interface BullionRate {
  asset: 'GOLD_24K' | 'SILVER';
  name: string;
  pricePerUnit: number;
  unit: string;
  dayChange: number;
  dayChangePercentage: number;
  investedValue?: number;
  currentValue?: number;
  totalWeightGrams?: number;
}

export interface CryptoHolding {
  id: string;
  symbol: string;
  name: string;
  holdings: number;
  currentPrice: number;
  currentValue: number;
  avgBuyPrice: number;
  totalPnl: number;
  pnlPercentage: number;
  dayChangePercentage: number;
  currency?: 'INR' | 'USD';
}

export interface NetWorthSnapshotPoint {
  snapshot_date: string;
  net_worth: number;
  total_assets?: number;
  total_liabilities?: number;
}

export interface BudgetCategoryItem {
  id: string;
  name: string;
  spent: number;
  limit: number;
  color: string;
}

export interface BondHolding {
  id: string;
  name: string;
  issuer: string;
  bondType: 'GOVERNMENT' | 'CORPORATE' | 'SGB' | 'TAX_FREE';
  couponRate: number;
  investedAmount: number;
  currentValue: number;
  maturityDate: string;
  creditRating: string;
}

export interface FnoPosition {
  id: string;
  symbol: string;
  instrumentType: 'CE' | 'PE' | 'FUT';
  strikePrice: number;
  expiryDate: string;
  side: 'BUY' | 'SELL';
  quantity: number;
  lots: number;
  avgPrice: number;
  ltp: number;
  pnl: number;
  pnlPercentage: number;
}

export interface ForexQuote {
  pair: string;
  baseCurrency: string;
  quoteCurrency: string;
  rate: number;
  previousClose: number;
  change: number;
  changePercent: number;
  lastUpdated: string;
  isStale?: boolean;
}

export interface ForexPosition {
  id: string;
  pair: string;
  base_currency: string;
  quote_currency: string;
  direction: 'LONG' | 'SHORT';
  market_type: 'SPOT' | 'CURRENCY_FUTURES' | 'CURRENCY_OPTIONS' | 'FORWARD';
  units: number;
  entry_rate: number;
  effectiveRate: number;
  rateSource: 'live' | 'manual' | 'entry';
  pipsDelta: number;
  unrealizedPnlQuote: number;
  unrealizedPnlInr: number | null;
  notionalQuote: number;
  notionalInr: number | null;
  status: 'OPEN' | 'CLOSED';
  realized_pnl?: number | null;
  realized_pnl_currency?: string | null;
  broker?: string | null;
}

export interface ForexSummary {
  openCount: number;
  closedCount: number;
  totalMarginUsedInr: number;
  totalNotionalInr: number;
  totalUnrealizedPnlInr: number;
  totalRealizedPnlInr: number;
  totalNetPnlInr: number;
  hasUnconvertedQuotes: boolean;
}

export interface SavingsGoal {
  id: string;
  title: string;
  targetAmount: number;
  currentAmount: number;
  category: 'EMERGENCY' | 'TRAVEL' | 'HOME' | 'RETIREMENT' | 'LUXURY';
  deadline: string;
}

export interface FinancialInsight {
  id: string;
  title: string;
  description: string;
  type: 'BILL' | 'ALERT' | 'GROWTH' | 'TAX';
  actionLabel?: string;
}

export interface UserProfile {
  id: string;
  email: string;
  name: string;
  currency: string;
  avatar_url?: string;
  telegram_connected?: boolean;
  created_at: string;
}

export interface CashFlowMetrics {
  genuineIncome: number;
  genuineExpense: number;
  netSurplus: number;
  savingsRate: number;
  internalTransfersTotal: number;
  totalTransactionCount: number;
}

export interface BudgetPacingResult {
  spent: number;
  limit: number;
  remaining: number;
  utilizationPercentage: number;
  daysPassedInMonth: number;
  totalDaysInMonth: number;
  expectedPacingPercentage: number;
  status: 'SAFE' | 'ON_TRACK' | 'OVERPACING' | 'EXCEEDED' | 'UNAVAILABLE';
  source?: 'LIVE_BFF' | 'UNAVAILABLE' | 'DEMO';
  alertMessage?: string;
}

export interface TaxHarvestingCandidate {
  name: string;
  unrealizedLoss: number;
  applicableRule?: string;
  eligible?: boolean;
  requiresReview?: boolean;
}

export interface TaxHarvestingMetrics {
  ruleVersion?: string;
  offlineSubsetOnly?: boolean;
  authoritativeSource?: string;
  ltcgRealized: number;
  ltcgExemptionLimit: number;
  ltcgExemptionRemaining: number;
  ltcgTaxable: number;
  stcgRealized: number;
  nonEquityRealizedGain?: number;
  nonEquityLtcgRealized?: number;
  cryptoVdaGain?: number;
  estimatedTaxPayable: number;
  taxLossHarvestingPotential: number;
  confirmedHarvestingLoss?: number;
  harvestingCandidates: TaxHarvestingCandidate[];
}

export interface ReconciliationChecksumResult {
  openingBalance: number;
  closingBalance: number;
  totalCredits: number;
  totalDebits: number;
  expectedClosing: number | null;
  variance: number | null;
  isBalanced: boolean;
  source?: 'SERVER_STATEMENT' | 'UNAVAILABLE' | 'DEMO';
  reconciliationStatus?: string;
  reconciliationError?: string | null;
}
