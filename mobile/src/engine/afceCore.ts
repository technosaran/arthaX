/**
 * ArthaX Central Financial Calculation Engine (AFCE Core - Mobile)
 * Implements the mathematical formulas defined in CALCULATION_ENGINE.md
 * with strict integer-paise decimal precision.
 */

import { addMoney, subMoney, mulMoney, sumMoney, roundMoney, fromCents, toCents } from './money';
import {
  Account,
  CanonicalTransaction,
  NetWorthSummary,
  StockHolding,
  MutualFundHolding,
  CryptoHolding,
  BondHolding,
} from '../types';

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
  status: 'SAFE' | 'ON_TRACK' | 'OVERPACING' | 'EXCEEDED';
  alertMessage?: string;
}

export interface TaxHarvestingCandidate {
  name: string;
  unrealizedLoss: number;
  assetClass?: 'EQUITY' | 'EQUITY_MF' | 'DEBT_MF' | 'HYBRID_MF' | 'CRYPTO_VDA' | 'UNKNOWN_MF';
  taxTreatment?: 'EQUITY_112A' | 'EQUITY_111A' | 'SLAB_RATE' | 'VDA_NO_LOSS_SETOFF' | 'REVIEW_REQUIRED';
  taxTreatmentStatus?: 'CONFIRMED' | 'POTENTIAL_UNVERIFIED_HOLDING' | 'INELIGIBLE' | 'REVIEW_REQUIRED';
  holdingPeriodStatus?: 'LONG_TERM' | 'SHORT_TERM' | 'UNVERIFIED';
  classificationSource?: 'AMFI_VERIFIED' | 'RTA_VERIFIED' | 'USER_DECLARED' | 'UNVERIFIED';
  classificationDate?: string;
  eligible?: boolean;
  requiresReview?: boolean;
  reason?: string;
}

export interface TaxHarvestingMetrics {
  ltcgRealized: number;
  ltcgExemptionLimit: number;
  ltcgExemptionRemaining: number;
  ltcgTaxable: number;
  stcgRealized: number;
  nonEquityRealizedGain?: number;
  cryptoVdaGain?: number;
  estimatedTaxPayable: number;
  taxBreakdown?: {
    equityLtcgTax: number;
    equityStcgTax: number;
    nonEquityTax: number;
    cryptoVdaTax: number;
    baseTaxPayable: number;
    surchargeAmount: number;
    healthAndEducationCess: number;
    totalTaxWithCess: number;
  };
  taxLossHarvestingPotential: number;
  confirmedHarvestingLoss?: number;
  potentialUnverifiedHoldingLoss?: number;
  unrealizedHarvestingLoss?: number;
  realizedLegallyUsableLoss?: number;
  lossClassificationNote?: string;
  harvestingCandidates: Array<TaxHarvestingCandidate>;
  confirmedHarvestingCandidates?: Array<TaxHarvestingCandidate>;
  potentialUnverifiedHoldingCandidates?: Array<TaxHarvestingCandidate>;
  ineligibleCandidates?: Array<TaxHarvestingCandidate>;
  reviewRequiredCandidates?: Array<TaxHarvestingCandidate>;
}

export interface ReconciliationChecksumResult {
  openingBalance: number;
  closingBalance: number;
  totalCredits: number;
  totalDebits: number;
  expectedClosing: number;
  variance: number;
  isBalanced: boolean;
}

/**
 * 1. Precision Net Worth Engine
 * Formula: Net Worth = Liquid + Invested Assets (Stocks, MF, Bullion, Crypto, Bonds) - Liabilities
 */
export function calculateNetWorth(
  accounts: Account[],
  stocks: StockHolding[],
  mutualFunds: MutualFundHolding[],
  crypto: CryptoHolding[],
  bonds: BondHolding[],
  bullionTotal: number = 0,
  cashflowMetrics?: Partial<Pick<CashFlowMetrics, 'savingsRate' | 'genuineExpense'>>
): NetWorthSummary {
  let liquidCash = 0;
  let totalLiabilities = 0;

  for (const acc of accounts) {
    const bal = roundMoney(acc.current_balance);
    if (acc.type === 'CREDIT_CARD' || acc.type === 'LOAN') {
      totalLiabilities = addMoney(totalLiabilities, Math.abs(bal));
    } else if (acc.type !== 'INVESTMENT') {
      liquidCash = addMoney(liquidCash, bal);
    }
  }

  const stocksValuation = sumMoney(stocks.map((s) => s.currentValue));
  const mfValuation = sumMoney(mutualFunds.map((m) => m.currentValue));
  const cryptoValuation = sumMoney(crypto.map((c) => c.currentValue));
  const bondsValuation = sumMoney(bonds.map((b) => b.currentValue));
  const bullionValuation = roundMoney(bullionTotal);

  const investmentsTotal = sumMoney([
    stocksValuation,
    mfValuation,
    cryptoValuation,
    bondsValuation,
    bullionValuation,
  ]);

  const totalAssets = addMoney(liquidCash, investmentsTotal);
  const netWorth = subMoney(totalAssets, totalLiabilities);
  const burnRate = roundMoney(cashflowMetrics?.genuineExpense ?? 0);
  const savingsRate = roundMoney(cashflowMetrics?.savingsRate ?? 0);
  const dailyBurn = burnRate > 0 ? burnRate / 30 : 0;

  return {
    totalAssets,
    totalLiabilities,
    netWorth,
    liquidCash,
    investmentsTotal,
    creditOutstanding: totalLiabilities,
    currency: 'INR',
    monthlySavingsRate: savingsRate,
    monthlyBurnRate: burnRate,
    projectedRunwayDays: liquidCash > 0 && dailyBurn > 0 ? Math.round(liquidCash / dailyBurn) : 0,
  };
}

/**
 * 2. Genuine Cash Flow Engine
 * Excludes internal transfers and self-transfers between user accounts
 */
export function calculateGenuineCashFlow(transactions: CanonicalTransaction[]): CashFlowMetrics {
  let genuineIncome = 0;
  let genuineExpense = 0;
  let internalTransfersTotal = 0;

  for (const tx of transactions) {
    const amount = roundMoney(Math.abs(roundMoney(tx.amount)));
    const normalizedLower = (tx.normalized_narration || '').toLowerCase();
    const catLower = (tx.category || '').toLowerCase();
    const subCatLower = (tx.subcategory || '').toLowerCase();
    const hasTransferTag = (tx.tags || []).some((t) => t.toLowerCase() === 'transfer' || t.toLowerCase() === 'internal_transfer');
    const isExplicitSelfTransferCue =
      /\b(?:self[\s\-]*transfer|transfer\s*(?:to|from)\s*self|own\s*account|internal\s*transfer|inter[\s\-]?account|credit\s*card\s*(?:bill\s*)?pay(?:ment)?)\b/i.test(
        normalizedLower
      );

    const isTransfer =
      Boolean(tx.is_transfer) ||
      catLower === 'transfer' ||
      subCatLower === 'transfer' ||
      hasTransferTag ||
      isExplicitSelfTransferCue;

    if (isTransfer) {
      internalTransfersTotal = addMoney(internalTransfersTotal, amount);
      continue;
    }

    if (tx.direction === 'CREDIT') {
      genuineIncome = addMoney(genuineIncome, amount);
    } else {
      genuineExpense = addMoney(genuineExpense, amount);
    }
  }

  const netSurplus = subMoney(genuineIncome, genuineExpense);
  const savingsRate = genuineIncome > 0 ? Number(((netSurplus / genuineIncome) * 100).toFixed(1)) : 0;

  return {
    genuineIncome,
    genuineExpense,
    netSurplus,
    savingsRate,
    internalTransfersTotal,
    totalTransactionCount: transactions.length,
  };
}

/**
 * 3. Budget Utilization & Day-of-Month Overrun Detection
 * Trigger early warning if pacing exceeds calendar days passed in month
 */
export function calculateBudgetPacing(spentAmount: number, budgetLimit: number): BudgetPacingResult {
  const spent = roundMoney(spentAmount);
  const limit = roundMoney(budgetLimit);
  const remaining = subMoney(limit, spent);
  const utilizationPercentage = limit > 0 ? Number(((spent / limit) * 100).toFixed(1)) : 0;

  const now = new Date();
  const currentDay = now.getDate();
  const daysInMonth = new Date(now.getFullYear(), now.getMonth() + 1, 0).getDate();
  const expectedPacingPercentage = Number(((currentDay / daysInMonth) * 100).toFixed(1));

  let status: BudgetPacingResult['status'] = 'ON_TRACK';
  let alertMessage: string | undefined;

  if (utilizationPercentage >= 100) {
    status = 'EXCEEDED';
    alertMessage = `Monthly budget exceeded by ₹${Math.abs(remaining).toLocaleString('en-IN')}`;
  } else if (utilizationPercentage > expectedPacingPercentage + 15) {
    status = 'OVERPACING';
    alertMessage = `You've spent ${utilizationPercentage}% on Day ${currentDay}. Pace is faster than target ${expectedPacingPercentage}%.`;
  } else if (utilizationPercentage < expectedPacingPercentage - 10) {
    status = 'SAFE';
    alertMessage = `Spending is safely below pace (+₹${remaining.toLocaleString('en-IN')} buffer).`;
  }

  return {
    spent,
    limit,
    remaining,
    utilizationPercentage,
    daysPassedInMonth: currentDay,
    totalDaysInMonth: daysInMonth,
    expectedPacingPercentage,
    status,
    alertMessage,
  };
}

/**
 * 4. Tax Harvesting & Capital Gains Engine (Section 112A / 111A / 50AA / 115BBH)
 * - Strictly requires verified equity classification for Mutual Funds (unknown -> REVIEW_REQUIRED, not eligible).
 * - Hybrid MFs are classified by verified equityAllocationPct (>= 65% = Equity 112A, < 65% = non-equity, unverified = REVIEW_REQUIRED).
 * - Separates equity (112A/111A), non-equity slab gains, and Crypto VDA (115BBH) realized gains & includes optional surcharge/cess.
 * - Explicitly distinguishes unrealized harvesting losses from legally usable realized tax losses.
 */
export function calculateTaxHarvesting(
  stocks: Array<StockHolding & { isLongTerm?: boolean; holdingDays?: number; purchaseDate?: string }>,
  mutualFunds: Array<
    MutualFundHolding & {
      fundCategory?: 'EQUITY' | 'DEBT' | 'HYBRID' | 'UNKNOWN';
      taxTreatment?: 'EQUITY_112A' | 'EQUITY_111A' | 'SLAB_RATE' | 'SPECIFIED_50AA' | 'HYBRID_EQUITY' | 'HYBRID_DEBT' | 'REVIEW_REQUIRED';
      classificationSource?: 'AMFI_VERIFIED' | 'RTA_VERIFIED' | 'USER_DECLARED' | 'UNVERIFIED';
      classificationDate?: string;
      equityAllocationPct?: number;
      isLongTerm?: boolean;
      holdingDays?: number;
      purchaseDate?: string;
    }
  >,
  realized?: {
    ltcgRealized?: number;
    stcgRealized?: number;
    equityLtcgRealized?: number;
    equityStcgRealized?: number;
    nonEquityRealizedGain?: number;
    cryptoVdaGain?: number;
    realizedCapitalLossUsable?: number;
    realizedTrades?: Array<{
      assetClass: 'EQUITY' | 'EQUITY_MF' | 'DEBT_MF' | 'HYBRID_MF' | 'CRYPTO_VDA' | 'UNKNOWN';
      gain: number;
      holdingDays?: number;
      equityAllocationPct?: number;
    }>;
  },
  options?: {
    crypto?: CryptoHolding[];
    taxSlabRate?: number;
    surchargeRate?: number;
    includeCess?: boolean;
  }
): TaxHarvestingMetrics {
  const ltcgExemptionLimit = 125000; // Section 112A annual exemption (Equity / Equity MF)

  let equityLtcgNet = roundMoney(realized?.equityLtcgRealized ?? realized?.ltcgRealized ?? 0);
  let equityStcgNet = roundMoney(realized?.equityStcgRealized ?? realized?.stcgRealized ?? 0);
  let nonEquityNet = roundMoney(realized?.nonEquityRealizedGain ?? 0);
  let cryptoVdaGain = roundMoney(Math.max(0, roundMoney(realized?.cryptoVdaGain ?? 0)));
  let realizedLegallyUsableLoss = roundMoney(Math.max(0, roundMoney(realized?.realizedCapitalLossUsable ?? 0)));

  if (Array.isArray(realized?.realizedTrades) && realized.realizedTrades.length > 0) {
    for (const trade of realized.realizedTrades) {
      const gain = roundMoney(trade.gain);
      const cls = trade.assetClass;
      const days = typeof trade.holdingDays === 'number' ? trade.holdingDays : undefined;

      if (cls === 'CRYPTO_VDA') {
        // Section 115BBH: gains taxed flat 30%, losses cannot set off any gain
        if (gain > 0) cryptoVdaGain = addMoney(cryptoVdaGain, gain);
        continue;
      }

      if (cls === 'DEBT_MF') {
        if (gain >= 0) nonEquityNet = addMoney(nonEquityNet, gain);
        else realizedLegallyUsableLoss = addMoney(realizedLegallyUsableLoss, Math.abs(gain));
        continue;
      }

      const isHybridEquity =
        cls === 'HYBRID_MF' && typeof trade.equityAllocationPct === 'number' && trade.equityAllocationPct >= 65;

      if (cls === 'EQUITY' || cls === 'EQUITY_MF' || isHybridEquity) {
        const isLongTerm = days !== undefined ? days >= 365 : true;
        if (isLongTerm) {
          if (gain >= 0) equityLtcgNet = addMoney(equityLtcgNet, gain);
          else realizedLegallyUsableLoss = addMoney(realizedLegallyUsableLoss, Math.abs(gain));
        } else {
          if (gain >= 0) equityStcgNet = addMoney(equityStcgNet, gain);
          else realizedLegallyUsableLoss = addMoney(realizedLegallyUsableLoss, Math.abs(gain));
        }
        continue;
      }

      if (cls === 'HYBRID_MF' && typeof trade.equityAllocationPct === 'number' && trade.equityAllocationPct < 65) {
        if (gain >= 0) nonEquityNet = addMoney(nonEquityNet, gain);
        else realizedLegallyUsableLoss = addMoney(realizedLegallyUsableLoss, Math.abs(gain));
      }
      // UNKNOWN assetClass trades are intentionally not folded into Section 111A/112A buckets
    }
  }

  const ltcgRealized = roundMoney(Math.max(0, equityLtcgNet));
  const stcgRealized = roundMoney(Math.max(0, equityStcgNet));
  const nonEquityRealizedGain = roundMoney(Math.max(0, nonEquityNet));

  const ltcgExemptionRemaining = Math.max(0, subMoney(ltcgExemptionLimit, ltcgRealized));
  const ltcgTaxable = Math.max(0, subMoney(ltcgRealized, ltcgExemptionLimit));

  const slabRate = typeof options?.taxSlabRate === 'number' ? Math.max(0, Math.min(0.45, options.taxSlabRate)) : 0.3;
  const surchargeRate = typeof options?.surchargeRate === 'number' ? Math.max(0, Math.min(0.37, options.surchargeRate)) : 0;

  // 12.5% on Equity LTCG above 1.25L, 20% on Equity STCG (Sec 111A), slab on Debt/Non-Equity, 30% flat on Crypto VDA
  const equityLtcgTax = mulMoney(ltcgTaxable, 0.125);
  const equityStcgTax = mulMoney(stcgRealized, 0.2);
  const nonEquityTax = mulMoney(nonEquityRealizedGain, slabRate);
  const cryptoVdaTax = mulMoney(cryptoVdaGain, 0.3);
  const baseTaxPayable = sumMoney([equityLtcgTax, equityStcgTax, nonEquityTax, cryptoVdaTax]);
  const surchargeAmount = surchargeRate > 0 ? mulMoney(baseTaxPayable, surchargeRate) : 0;
  const taxPlusSurcharge = addMoney(baseTaxPayable, surchargeAmount);
  const healthAndEducationCess = mulMoney(taxPlusSurcharge, 0.04);
  const totalTaxWithCess = addMoney(taxPlusSurcharge, healthAndEducationCess);

  const estimatedTaxPayable =
    options?.includeCess || surchargeRate > 0 ? totalTaxWithCess : baseTaxPayable;

  // Identify unrealized loss harvesting candidates strictly from verified metadata & holding period
  const resolveHoldingStatus = (
    holdingDays?: number,
    purchaseDate?: string,
    isLongTerm?: boolean
  ): TaxHarvestingCandidate['holdingPeriodStatus'] => {
    if (typeof holdingDays === 'number' && !Number.isNaN(holdingDays) && holdingDays >= 0) {
      return holdingDays >= 365 ? 'LONG_TERM' : 'SHORT_TERM';
    }
    if (purchaseDate && typeof purchaseDate === 'string') {
      const parsed = Date.parse(purchaseDate);
      if (!Number.isNaN(parsed)) {
        const diffDays = Math.floor((Date.now() - parsed) / (1000 * 60 * 60 * 24));
        if (diffDays >= 0) return diffDays >= 365 ? 'LONG_TERM' : 'SHORT_TERM';
      }
    }
    if (typeof isLongTerm === 'boolean') {
      return isLongTerm ? 'LONG_TERM' : 'SHORT_TERM';
    }
    return 'UNVERIFIED';
  };

  const harvestingCandidates: Array<TaxHarvestingCandidate> = [];
  const potentialUnverifiedHoldingCandidates: Array<TaxHarvestingCandidate> = [];
  const ineligibleCandidates: Array<TaxHarvestingCandidate> = [];
  const reviewRequiredCandidates: Array<TaxHarvestingCandidate> = [];
  let confirmedHarvestingLoss = 0;
  let potentialUnverifiedHoldingLoss = 0;

  for (const s of stocks) {
    const pnl = roundMoney(s.totalPnl);
    if (pnl >= 0) continue;

    const loss = Math.abs(pnl);
    const holdingPeriodStatus = resolveHoldingStatus(s.holdingDays, s.purchaseDate, s.isLongTerm);

    if (holdingPeriodStatus === 'UNVERIFIED') {
      potentialUnverifiedHoldingLoss = addMoney(potentialUnverifiedHoldingLoss, loss);
      const rev: TaxHarvestingCandidate = {
        name: s.symbol,
        unrealizedLoss: loss,
        assetClass: 'EQUITY',
        taxTreatment: 'REVIEW_REQUIRED',
        taxTreatmentStatus: 'POTENTIAL_UNVERIFIED_HOLDING',
        holdingPeriodStatus: 'UNVERIFIED',
        classificationSource: 'AMFI_VERIFIED',
        eligible: false,
        requiresReview: true,
        reason: 'HOLDING_PERIOD_UNVERIFIED_POTENTIAL_ONLY',
      };
      potentialUnverifiedHoldingCandidates.push(rev);
      reviewRequiredCandidates.push(rev);
      continue;
    }

    confirmedHarvestingLoss = addMoney(confirmedHarvestingLoss, loss);
    harvestingCandidates.push({
      name: s.symbol,
      unrealizedLoss: loss,
      assetClass: 'EQUITY',
      taxTreatment: holdingPeriodStatus === 'LONG_TERM' ? 'EQUITY_112A' : 'EQUITY_111A',
      taxTreatmentStatus: 'CONFIRMED',
      holdingPeriodStatus,
      classificationSource: 'AMFI_VERIFIED',
      eligible: true,
    });
  }

  for (const mf of mutualFunds) {
    const pnl = roundMoney(mf.pnl);
    if (pnl >= 0) continue;

    const loss = Math.abs(pnl);
    const holdingPeriodStatus = resolveHoldingStatus(mf.holdingDays, mf.purchaseDate, mf.isLongTerm);
    const clsSource = mf.classificationSource || (mf.fundCategory || mf.taxTreatment ? 'AMFI_VERIFIED' : 'UNVERIFIED');
    const clsDate = mf.classificationDate;

    // Never classify from fund name strings! Require verified AMFI/RTA metadata.
    if (clsSource === 'UNVERIFIED' || mf.fundCategory === 'UNKNOWN' || mf.taxTreatment === 'REVIEW_REQUIRED') {
      const unknownRev: TaxHarvestingCandidate = {
        name: mf.fundName,
        unrealizedLoss: loss,
        assetClass: 'UNKNOWN_MF',
        taxTreatment: 'REVIEW_REQUIRED',
        taxTreatmentStatus: 'REVIEW_REQUIRED',
        holdingPeriodStatus,
        classificationSource: 'UNVERIFIED',
        ...(clsDate ? { classificationDate: clsDate } : {}),
        eligible: false,
        requiresReview: true,
        reason: 'UNVERIFIED_FUND_METADATA_REVIEW_REQUIRED',
      };
      ineligibleCandidates.push(unknownRev);
      reviewRequiredCandidates.push(unknownRev);
      continue;
    }

    const isDebtByMeta =
      mf.fundCategory === 'DEBT' ||
      mf.taxTreatment === 'SLAB_RATE' ||
      mf.taxTreatment === 'SPECIFIED_50AA';

    if (isDebtByMeta) {
      ineligibleCandidates.push({
        name: mf.fundName,
        unrealizedLoss: loss,
        assetClass: 'DEBT_MF',
        taxTreatment: 'SLAB_RATE',
        taxTreatmentStatus: 'INELIGIBLE',
        holdingPeriodStatus,
        classificationSource: clsSource,
        ...(clsDate ? { classificationDate: clsDate } : {}),
        eligible: false,
        reason: 'DEBT_MF_SLAB_RATE_SEPARATE_BUCKET',
      });
      continue;
    }

    const isHybridByMeta =
      mf.fundCategory === 'HYBRID' ||
      mf.taxTreatment === 'HYBRID_EQUITY' ||
      mf.taxTreatment === 'HYBRID_DEBT';

    if (isHybridByMeta) {
      const hasEquityPct = typeof mf.equityAllocationPct === 'number' && !Number.isNaN(mf.equityAllocationPct);
      if (mf.taxTreatment === 'HYBRID_EQUITY' || (hasEquityPct && mf.equityAllocationPct! >= 65)) {
        if (holdingPeriodStatus === 'UNVERIFIED') {
          potentialUnverifiedHoldingLoss = addMoney(potentialUnverifiedHoldingLoss, loss);
          const rev: TaxHarvestingCandidate = {
            name: mf.fundName,
            unrealizedLoss: loss,
            assetClass: 'HYBRID_MF',
            taxTreatment: 'REVIEW_REQUIRED',
            taxTreatmentStatus: 'POTENTIAL_UNVERIFIED_HOLDING',
            holdingPeriodStatus: 'UNVERIFIED',
            classificationSource: clsSource,
            ...(clsDate ? { classificationDate: clsDate } : {}),
            eligible: false,
            requiresReview: true,
            reason: 'HOLDING_PERIOD_UNVERIFIED_POTENTIAL_ONLY',
          };
          potentialUnverifiedHoldingCandidates.push(rev);
          reviewRequiredCandidates.push(rev);
          continue;
        }
        confirmedHarvestingLoss = addMoney(confirmedHarvestingLoss, loss);
        harvestingCandidates.push({
          name: mf.fundName,
          unrealizedLoss: loss,
          assetClass: 'HYBRID_MF',
          taxTreatment: holdingPeriodStatus === 'LONG_TERM' ? 'EQUITY_112A' : 'EQUITY_111A',
          taxTreatmentStatus: 'CONFIRMED',
          holdingPeriodStatus,
          classificationSource: clsSource,
          ...(clsDate ? { classificationDate: clsDate } : {}),
          eligible: true,
        });
      } else if (mf.taxTreatment === 'HYBRID_DEBT' || (hasEquityPct && mf.equityAllocationPct! < 65)) {
        ineligibleCandidates.push({
          name: mf.fundName,
          unrealizedLoss: loss,
          assetClass: 'HYBRID_MF',
          taxTreatment: 'SLAB_RATE',
          taxTreatmentStatus: 'INELIGIBLE',
          holdingPeriodStatus,
          classificationSource: clsSource,
          ...(clsDate ? { classificationDate: clsDate } : {}),
          eligible: false,
          reason: 'HYBRID_NON_EQUITY_ALLOCATION_UNDER_65_PCT',
        });
      } else {
        const rev: TaxHarvestingCandidate = {
          name: mf.fundName,
          unrealizedLoss: loss,
          assetClass: 'HYBRID_MF',
          taxTreatment: 'REVIEW_REQUIRED',
          taxTreatmentStatus: 'REVIEW_REQUIRED',
          holdingPeriodStatus,
          classificationSource: clsSource,
          ...(clsDate ? { classificationDate: clsDate } : {}),
          eligible: false,
          requiresReview: true,
          reason: 'HYBRID_EQUITY_ALLOCATION_UNVERIFIED_REVIEW_REQUIRED',
        };
        ineligibleCandidates.push(rev);
        reviewRequiredCandidates.push(rev);
      }
      continue;
    }

    const isVerifiedEquity =
      mf.fundCategory === 'EQUITY' ||
      mf.taxTreatment === 'EQUITY_112A' ||
      mf.taxTreatment === 'EQUITY_111A';

    if (isVerifiedEquity) {
      if (holdingPeriodStatus === 'UNVERIFIED') {
        potentialUnverifiedHoldingLoss = addMoney(potentialUnverifiedHoldingLoss, loss);
        const rev: TaxHarvestingCandidate = {
          name: mf.fundName,
          unrealizedLoss: loss,
          assetClass: 'EQUITY_MF',
          taxTreatment: 'REVIEW_REQUIRED',
          taxTreatmentStatus: 'POTENTIAL_UNVERIFIED_HOLDING',
          holdingPeriodStatus: 'UNVERIFIED',
          classificationSource: clsSource,
          ...(clsDate ? { classificationDate: clsDate } : {}),
          eligible: false,
          requiresReview: true,
          reason: 'HOLDING_PERIOD_UNVERIFIED_POTENTIAL_ONLY',
        };
        potentialUnverifiedHoldingCandidates.push(rev);
        reviewRequiredCandidates.push(rev);
        continue;
      }
      confirmedHarvestingLoss = addMoney(confirmedHarvestingLoss, loss);
      harvestingCandidates.push({
        name: mf.fundName,
        unrealizedLoss: loss,
        assetClass: 'EQUITY_MF',
        taxTreatment: holdingPeriodStatus === 'LONG_TERM' ? 'EQUITY_112A' : 'EQUITY_111A',
        taxTreatmentStatus: 'CONFIRMED',
        holdingPeriodStatus,
        classificationSource: clsSource,
        ...(clsDate ? { classificationDate: clsDate } : {}),
        eligible: true,
      });
      continue;
    }

    // Fallback: require manual classification review
    const unknownRev: TaxHarvestingCandidate = {
      name: mf.fundName,
      unrealizedLoss: loss,
      assetClass: 'UNKNOWN_MF',
      taxTreatment: 'REVIEW_REQUIRED',
      taxTreatmentStatus: 'REVIEW_REQUIRED',
      holdingPeriodStatus,
      classificationSource: 'UNVERIFIED',
      ...(clsDate ? { classificationDate: clsDate } : {}),
      eligible: false,
      requiresReview: true,
      reason: 'UNVERIFIED_FUND_METADATA_REVIEW_REQUIRED',
    };
    ineligibleCandidates.push(unknownRev);
    reviewRequiredCandidates.push(unknownRev);
  }

  for (const c of options?.crypto || []) {
    const pnl = roundMoney(c.totalPnl);
    if (pnl < 0) {
      ineligibleCandidates.push({
        name: c.symbol || c.name,
        unrealizedLoss: Math.abs(pnl),
        assetClass: 'CRYPTO_VDA',
        taxTreatment: 'VDA_NO_LOSS_SETOFF',
        taxTreatmentStatus: 'INELIGIBLE',
        eligible: false,
        reason: 'SEC_115BBH_VDA_NO_LOSS_HARVEST',
      });
    }
  }

  return {
    ltcgRealized,
    ltcgExemptionLimit,
    ltcgExemptionRemaining,
    ltcgTaxable,
    stcgRealized,
    nonEquityRealizedGain,
    cryptoVdaGain,
    estimatedTaxPayable,
    taxBreakdown: {
      equityLtcgTax,
      equityStcgTax,
      nonEquityTax,
      cryptoVdaTax,
      baseTaxPayable,
      surchargeAmount,
      healthAndEducationCess,
      totalTaxWithCess,
    },
    taxLossHarvestingPotential: confirmedHarvestingLoss,
    confirmedHarvestingLoss,
    potentialUnverifiedHoldingLoss,
    unrealizedHarvestingLoss: addMoney(confirmedHarvestingLoss, potentialUnverifiedHoldingLoss),
    realizedLegallyUsableLoss,
    lossClassificationNote:
      'Unrealized harvesting losses require verified AMFI/RTA classification, verified holding periods, and an executed sale before March 31 to become legally usable tax losses; Crypto VDA losses cannot set off any gains.',
    harvestingCandidates,
    confirmedHarvestingCandidates: harvestingCandidates,
    potentialUnverifiedHoldingCandidates,
    ineligibleCandidates,
    reviewRequiredCandidates,
  };
}

/**
 * 5. Mathematical Statement Balance Reconciliation Validator
 * Opening + Credits - Debits === Closing
 */
export function verifyStatementChecksum(
  openingBalance: number,
  closingBalance: number,
  totalCredits: number,
  totalDebits: number
): ReconciliationChecksumResult {
  const expectedClosing = subMoney(addMoney(openingBalance, totalCredits), totalDebits);
  const variance = Math.abs(subMoney(closingBalance, expectedClosing));
  const isBalanced = variance === 0;

  return {
    openingBalance: roundMoney(openingBalance),
    closingBalance: roundMoney(closingBalance),
    totalCredits: roundMoney(totalCredits),
    totalDebits: roundMoney(totalDebits),
    expectedClosing,
    variance,
    isBalanced,
  };
}
