/**
 * ArthaX Central Financial Calculation Engine (AFCE Core - Mobile)
 * Implements the mathematical formulas defined in CALCULATION_ENGINE.md
 * with strict integer-paise decimal precision.
 */

import { addMoney, subMoney, mulMoney, divMoney, sumMoney, roundMoney, optionalMoney, toCents } from './money';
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

export const INDIAN_TAX_RULE_VERSION = 'IN-ITA-2025-v3';

export interface TaxHarvestingCandidate {
  name: string;
  unrealizedLoss: number;
  assetClass?:
    | 'EQUITY'
    | 'UNLISTED_EQUITY'
    | 'EQUITY_MF'
    | 'DEBT_MF'
    | 'HYBRID_MF'
    | 'INTL_MF'
    | 'GOLD_ETF'
    | 'SILVER_ETF'
    | 'COMMODITY_ETF'
    | 'CRYPTO_VDA'
    | 'UNKNOWN_MF';
  taxTreatment?:
    | 'EQUITY_112A'
    | 'EQUITY_111A'
    | 'NON_EQUITY_LTCG_12_5'
    | 'NON_EQUITY_LTCG_INDEXED_20'
    | 'SLAB_RATE'
    | 'SEC_50AA_DEEMED_STCG'
    | 'VDA_NO_LOSS_SETOFF'
    | 'REVIEW_REQUIRED';
  taxTreatmentStatus?:
    | 'CONFIRMED'
    | 'POTENTIAL_UNVERIFIED_HOLDING'
    | 'USER_DECLARED_UNVERIFIED'
    | 'INELIGIBLE'
    | 'REVIEW_REQUIRED';
  holdingPeriodStatus?: 'LONG_TERM' | 'SHORT_TERM' | 'DEEMED_SHORT_TERM_50AA' | 'UNVERIFIED';
  holdingThresholdDays?: number | null;
  applicableRule?: string;
  classificationVersion?: string;
  classificationSource?: 'AMFI_VERIFIED' | 'RTA_VERIFIED' | 'USER_DECLARED' | 'UNVERIFIED';
  sourceReference?: string;
  classificationDate?: string;
  metadataStatus?: 'VERIFIED' | 'USER_DECLARED' | 'STALE' | 'UNVERIFIED';
  eligible?: boolean;
  requiresReview?: boolean;
  reason?: string;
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
  taxBreakdown?: {
    equityLtcgTax: number;
    equityStcgTax: number;
    nonEquityLtcgTax: number;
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
  reviewRequiredRealizedTrades?: Array<{ assetClass: string; gain: number; reason: string }>;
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
    const typeUpper = String(acc.type || '').toUpperCase();
    const classLower = String(acc.classification || '').toLowerCase();
    const isLiability = classLower === 'liability' || /credit|loan/i.test(typeUpper);
    const isInvestment = classLower === 'investment' || typeUpper === 'INVESTMENT' || /demat|broker/i.test(typeUpper);

    if (isLiability) {
      if (bal < 0) {
        liquidCash = addMoney(liquidCash, Math.abs(bal));
      } else {
        totalLiabilities = addMoney(totalLiabilities, bal);
      }
    } else if (!isInvestment) {
      liquidCash = addMoney(liquidCash, bal);
    }
  }

  const stocksValuation = sumMoney(stocks.map((s) => s.currentValue));
  const mfValuation = sumMoney(mutualFunds.map((m) => m.currentValue));
  const cryptoValuation = sumMoney(crypto.map((c) => c.currentValue));
  const bondsValuation = sumMoney(bonds.map((b) => b.currentValue));
  const bullionValuation = optionalMoney(bullionTotal);

  const investmentsTotal = sumMoney([
    stocksValuation,
    mfValuation,
    cryptoValuation,
    bondsValuation,
    bullionValuation,
  ]);

  const totalAssets = addMoney(liquidCash, investmentsTotal);
  const netWorth = subMoney(totalAssets, totalLiabilities);
  const burnRate = optionalMoney(cashflowMetrics?.genuineExpense);
  const savingsRate = optionalMoney(cashflowMetrics?.savingsRate);
  const dailyBurn = burnRate > 0 ? divMoney(burnRate, 30) : 0;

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
    const rawSigned = roundMoney(tx.amount);
    const amount = roundMoney(Math.abs(rawSigned));
    const normalizedLower = (tx.normalized_narration || '').toLowerCase();
    const catLower = (tx.category || '').toLowerCase();
    const subCatLower = (tx.subcategory || '').toLowerCase();
    const tagsLower = (tx.tags || []).map((t) => t.toLowerCase());
    const hasTransferTag = tagsLower.some(
      (t) =>
        t === 'transfer' ||
        t === 'internal_transfer' ||
        t === 'family_transfer' ||
        t === 'family_support' ||
        t === 'exclude_cashflow' ||
        t.startsWith('family_member:')
    );
    const txTypeLower = String((tx as { transaction_type?: string | null }).transaction_type || '').toLowerCase();
    const hasTransferType =
      txTypeLower === 'transfer' ||
      txTypeLower === 'transfer_out' ||
      txTypeLower === 'transfer_in' ||
      txTypeLower === 'refund';
    const isExplicitSelfTransferCue =
      /\b(?:self[\s\-]*transfer|transfer\s*(?:to|from)\s*self|own\s*account|internal\s*transfer|inter[\s\-]?account|credit\s*card\s*(?:bill\s*)?pay(?:ment)?|money\s+sent\s+to|family\s+support\s+transfer|family\s+allowance)\b/i.test(
        normalizedLower
      );
    const isFamilyTx =
      Boolean(tx.family_member_id) ||
      catLower === 'family' ||
      catLower === 'family transfer' ||
      catLower === 'family & child care' ||
      tagsLower.includes('family');

    const isTransfer =
      Boolean(tx.is_transfer) ||
      Boolean(tx.excluded_from_cashflow) ||
      Boolean((tx as { transfer_id?: string | null }).transfer_id) ||
      hasTransferType ||
      isFamilyTx ||
      catLower === 'transfer' ||
      subCatLower === 'transfer' ||
      hasTransferTag ||
      isExplicitSelfTransferCue;

    if (isTransfer) {
      internalTransfersTotal = addMoney(internalTransfersTotal, amount);
      continue;
    }

    if (tx.direction === 'CREDIT') {
      genuineIncome = addMoney(genuineIncome, rawSigned);
    } else {
      genuineExpense = addMoney(genuineExpense, rawSigned);
    }
  }

  const netSurplus = subMoney(genuineIncome, genuineExpense);
  const savingsRate = genuineIncome > 0 ? Number(((toCents(netSurplus) * 100) / toCents(genuineIncome)).toFixed(1)) : 0;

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
  const istParts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Kolkata',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(now);
  const istYear = Number(istParts.find((p) => p.type === 'year')?.value ?? now.getUTCFullYear());
  const istMonth = Number(istParts.find((p) => p.type === 'month')?.value ?? now.getUTCMonth() + 1);
  const currentDay = Number(istParts.find((p) => p.type === 'day')?.value ?? now.getUTCDate());
  const daysInMonth = new Date(Date.UTC(istYear, istMonth, 0)).getUTCDate();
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

const SEC_50AA_EFFECTIVE_DATE = '2023-04-01';
const FINANCE_ACT_2024_EFFECTIVE_DATE = '2024-07-23';
const SEC_50AA_AMENDMENT_EFFECTIVE_DATE = '2025-04-01';

const PLACEHOLDER_SOURCE_RE = /^(unknown|n\/a|na|none|null|undefined|-|0+)$/i;
const AMFI_SCHEME_CODE_RE = /^\d{5,7}$/;
const UNTRUSTED_VERIFIER_RE = /^(user|client|self|manual|browser)$/i;

function parseIsoDayMs(iso?: string): number | null {
  if (!iso || typeof iso !== 'string') return null;
  const trimmed = iso.trim().slice(0, 10);
  const m = trimmed.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) return null;
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  if (month < 1 || month > 12 || day < 1 || day > 31) return null;
  const dt = new Date(Date.UTC(year, month - 1, day));
  if (dt.getUTCFullYear() !== year || dt.getUTCMonth() !== month - 1 || dt.getUTCDate() !== day) {
    return null;
  }
  return dt.getTime();
}

function isoDateOnOrAfter(aIso?: string, bIso?: string): boolean | null {
  const a = parseIsoDayMs(aIso);
  const b = parseIsoDayMs(bIso);
  if (a === null || b === null) return null;
  return a >= b;
}

/**
 * Date-aware Indian Income Tax capital-gains holding period & rule classifier.
 */
function resolveIndianTaxHoldingOutcome(params: {
  assetClass:
    | 'EQUITY'
    | 'UNLISTED_EQUITY'
    | 'EQUITY_MF'
    | 'DEBT_MF'
    | 'HYBRID_MF'
    | 'INTL_MF'
    | 'GOLD_ETF'
    | 'SILVER_ETF'
    | 'COMMODITY_ETF';
  equityAllocationPct?: number;
  acquisitionDate?: string;
  saleDate?: string;
  holdingDays?: number;
  isLongTerm?: boolean;
}): {
  holdingPeriodStatus: 'LONG_TERM' | 'SHORT_TERM' | 'DEEMED_SHORT_TERM_50AA' | 'UNVERIFIED';
  holdingThresholdDays: number | null;
  taxTreatment: TaxHarvestingCandidate['taxTreatment'];
  applicableRule: string;
  equityCgEligible: boolean;
} {
  const { assetClass, equityAllocationPct, acquisitionDate, saleDate, holdingDays, isLongTerm } = params;
  const effectiveEvalDate = saleDate || new Date(Date.now() + 19_800_000).toISOString().slice(0, 10);
  const evalMs = parseIsoDayMs(effectiveEvalDate);
  if (evalMs === null) {
    return {
      holdingPeriodStatus: 'UNVERIFIED',
      holdingThresholdDays: null,
      taxTreatment: 'REVIEW_REQUIRED',
      applicableRule: 'INVALID_SALE_DATE_REVIEW_REQUIRED',
      equityCgEligible: false,
    };
  }

  let resolvedDays: number | undefined;
  const rawHoldingDays =
    typeof holdingDays === 'number' && !Number.isNaN(holdingDays) ? holdingDays : undefined;

  if (acquisitionDate !== undefined && String(acquisitionDate).trim() !== '') {
    const acqMs = parseIsoDayMs(acquisitionDate);
    if (acqMs === null) {
      return {
        holdingPeriodStatus: 'UNVERIFIED',
        holdingThresholdDays: null,
        taxTreatment: 'REVIEW_REQUIRED',
        applicableRule: 'INVALID_ACQUISITION_DATE_REVIEW_REQUIRED',
        equityCgEligible: false,
      };
    }
    if (evalMs < acqMs) {
      return {
        holdingPeriodStatus: 'UNVERIFIED',
        holdingThresholdDays: null,
        taxTreatment: 'REVIEW_REQUIRED',
        applicableRule: 'CHRONOLOGICAL_DATE_INVERSION_REVIEW_REQUIRED',
        equityCgEligible: false,
      };
    }
    const dateDerivedDays = Math.floor((evalMs - acqMs) / (1000 * 60 * 60 * 24));
    if (rawHoldingDays !== undefined && Math.abs(rawHoldingDays - dateDerivedDays) > 1) {
      return {
        holdingPeriodStatus: 'UNVERIFIED',
        holdingThresholdDays: null,
        taxTreatment: 'REVIEW_REQUIRED',
        applicableRule: 'HOLDING_PERIOD_CONFLICT_REVIEW_REQUIRED',
        equityCgEligible: false,
      };
    }
    resolvedDays = dateDerivedDays;
  } else if (rawHoldingDays !== undefined) {
    if (rawHoldingDays < 0) {
      return {
        holdingPeriodStatus: 'UNVERIFIED',
        holdingThresholdDays: null,
        taxTreatment: 'REVIEW_REQUIRED',
        applicableRule: 'INVALID_HOLDING_DAYS_REVIEW_REQUIRED',
        equityCgEligible: false,
      };
    }
    resolvedDays = rawHoldingDays;
  }

  const soldPostFa2024 = isoDateOnOrAfter(effectiveEvalDate, FINANCE_ACT_2024_EFFECTIVE_DATE);
  const soldPost50aaAmendment = isoDateOnOrAfter(effectiveEvalDate, SEC_50AA_AMENDMENT_EFFECTIVE_DATE);
  const isPostFa24 = soldPostFa2024 !== false;

  if (
    assetClass === 'EQUITY' ||
    assetClass === 'EQUITY_MF' ||
    (assetClass === 'HYBRID_MF' && typeof equityAllocationPct === 'number' && equityAllocationPct >= 65)
  ) {
    const threshold = 365;
    if (resolvedDays !== undefined) {
      const lt = resolvedDays >= threshold;
      return {
        holdingPeriodStatus: lt ? 'LONG_TERM' : 'SHORT_TERM',
        holdingThresholdDays: threshold,
        taxTreatment: lt ? 'EQUITY_112A' : 'EQUITY_111A',
        applicableRule: lt
          ? isPostFa24
            ? 'ITA_SEC_112A_EQUITY_12_5PCT'
            : 'ITA_SEC_112A_PRE_FA2_10PCT'
          : isPostFa24
            ? 'ITA_SEC_111A_EQUITY_20PCT'
            : 'ITA_SEC_111A_PRE_FA2_15PCT',
        equityCgEligible: true,
      };
    }
    if (typeof isLongTerm === 'boolean') {
      return {
        holdingPeriodStatus: isLongTerm ? 'LONG_TERM' : 'SHORT_TERM',
        holdingThresholdDays: threshold,
        taxTreatment: isLongTerm ? 'EQUITY_112A' : 'EQUITY_111A',
        applicableRule: isLongTerm
          ? isPostFa24
            ? 'ITA_SEC_112A_EQUITY_12_5PCT'
            : 'ITA_SEC_112A_PRE_FA2_10PCT'
          : isPostFa24
            ? 'ITA_SEC_111A_EQUITY_20PCT'
            : 'ITA_SEC_111A_PRE_FA2_15PCT',
        equityCgEligible: true,
      };
    }
    return {
      holdingPeriodStatus: 'UNVERIFIED',
      holdingThresholdDays: threshold,
      taxTreatment: 'REVIEW_REQUIRED',
      applicableRule: 'ITA_SEC_111A_112A_HOLDING_REQUIRED',
      equityCgEligible: false,
    };
  }

  if (assetClass === 'UNLISTED_EQUITY') {
    const threshold = 730;
    if (resolvedDays === undefined) {
      return {
        holdingPeriodStatus: 'UNVERIFIED',
        holdingThresholdDays: threshold,
        taxTreatment: 'REVIEW_REQUIRED',
        applicableRule: 'ITA_UNLISTED_24M_HOLDING_REQUIRED',
        equityCgEligible: false,
      };
    }
    const lt = resolvedDays >= threshold;
    return {
      holdingPeriodStatus: lt ? 'LONG_TERM' : 'SHORT_TERM',
      holdingThresholdDays: threshold,
      taxTreatment: lt ? (isPostFa24 ? 'NON_EQUITY_LTCG_12_5' : 'NON_EQUITY_LTCG_INDEXED_20') : 'SLAB_RATE',
      applicableRule: lt
        ? isPostFa24
          ? 'ITA_SEC_112_FA2_UNLISTED_24M_12_5PCT'
          : 'ITA_SEC_112_PRE_FA2_UNLISTED_24M_20PCT_INDEXED'
        : 'ITA_STCG_SLAB_RATE',
      equityCgEligible: false,
    };
  }

  if (assetClass === 'GOLD_ETF' || assetClass === 'SILVER_ETF') {
    const metalTag = assetClass === 'SILVER_ETF' ? 'SILVER_ETF' : 'GOLD_ETF';
    if (soldPost50aaAmendment === false) {
      const acqPost50AA = isoDateOnOrAfter(acquisitionDate, SEC_50AA_EFFECTIVE_DATE);
      if (acqPost50AA === null) {
        return {
          holdingPeriodStatus: 'UNVERIFIED',
          holdingThresholdDays: null,
          taxTreatment: 'REVIEW_REQUIRED',
          applicableRule: 'ITA_SEC_50AA_ACQUISITION_DATE_REQUIRED',
          equityCgEligible: false,
        };
      }
      if (acqPost50AA === true) {
        return {
          holdingPeriodStatus: 'DEEMED_SHORT_TERM_50AA',
          holdingThresholdDays: null,
          taxTreatment: 'SEC_50AA_DEEMED_STCG',
          applicableRule: `ITA_SEC_50AA_${metalTag}_PRE_2025_SLAB_RATE`,
          equityCgEligible: false,
        };
      }
    }

    const threshold = isPostFa24 ? 365 : 1095;
    if (resolvedDays === undefined) {
      return {
        holdingPeriodStatus: 'UNVERIFIED',
        holdingThresholdDays: threshold,
        taxTreatment: 'REVIEW_REQUIRED',
        applicableRule: `ITA_${metalTag}_HOLDING_REQUIRED`,
        equityCgEligible: false,
      };
    }
    const lt = resolvedDays >= threshold;
    return {
      holdingPeriodStatus: lt ? 'LONG_TERM' : 'SHORT_TERM',
      holdingThresholdDays: threshold,
      taxTreatment: lt ? (isPostFa24 ? 'NON_EQUITY_LTCG_12_5' : 'NON_EQUITY_LTCG_INDEXED_20') : 'SLAB_RATE',
      applicableRule: lt
        ? isPostFa24
          ? `ITA_FA2_2024_LISTED_${metalTag}_12M`
          : `ITA_PRE_FA2_${metalTag}_36M`
        : 'ITA_STCG_SLAB_RATE',
      equityCgEligible: false,
    };
  }

  if (assetClass === 'COMMODITY_ETF') {
    if (soldPost50aaAmendment === false) {
      const acqPost50AA = isoDateOnOrAfter(acquisitionDate, SEC_50AA_EFFECTIVE_DATE);
      if (acqPost50AA === null) {
        return {
          holdingPeriodStatus: 'UNVERIFIED',
          holdingThresholdDays: null,
          taxTreatment: 'REVIEW_REQUIRED',
          applicableRule: 'ITA_SEC_50AA_ACQUISITION_DATE_REQUIRED',
          equityCgEligible: false,
        };
      }
      if (acqPost50AA === true) {
        return {
          holdingPeriodStatus: 'DEEMED_SHORT_TERM_50AA',
          holdingThresholdDays: null,
          taxTreatment: 'SEC_50AA_DEEMED_STCG',
          applicableRule: 'ITA_SEC_50AA_COMMODITY_ETF_PRE_2025_SLAB_RATE',
          equityCgEligible: false,
        };
      }
    }

    const threshold = isPostFa24 ? 730 : 1095;
    if (resolvedDays === undefined) {
      return {
        holdingPeriodStatus: 'UNVERIFIED',
        holdingThresholdDays: threshold,
        taxTreatment: 'REVIEW_REQUIRED',
        applicableRule: 'ITA_COMMODITY_ETF_HOLDING_REQUIRED',
        equityCgEligible: false,
      };
    }
    const lt = resolvedDays >= threshold;
    return {
      holdingPeriodStatus: lt ? 'LONG_TERM' : 'SHORT_TERM',
      holdingThresholdDays: threshold,
      taxTreatment: lt ? (isPostFa24 ? 'NON_EQUITY_LTCG_12_5' : 'NON_EQUITY_LTCG_INDEXED_20') : 'SLAB_RATE',
      applicableRule: lt
        ? isPostFa24
          ? 'ITA_FA2_2024_COMMODITY_ETF_24M_12_5PCT'
          : 'ITA_PRE_FA2_COMMODITY_ETF_36M'
        : 'ITA_STCG_SLAB_RATE',
      equityCgEligible: false,
    };
  }

  if (
    assetClass === 'HYBRID_MF' &&
    typeof equityAllocationPct === 'number' &&
    equityAllocationPct >= 35 &&
    equityAllocationPct < 65
  ) {
    const threshold = isPostFa24 ? 730 : 1095;
    if (resolvedDays === undefined) {
      return {
        holdingPeriodStatus: 'UNVERIFIED',
        holdingThresholdDays: threshold,
        taxTreatment: 'REVIEW_REQUIRED',
        applicableRule: 'ITA_HYBRID_24M_HOLDING_REQUIRED',
        equityCgEligible: false,
      };
    }
    const lt = resolvedDays >= threshold;
    return {
      holdingPeriodStatus: lt ? 'LONG_TERM' : 'SHORT_TERM',
      holdingThresholdDays: threshold,
      taxTreatment: lt ? (isPostFa24 ? 'NON_EQUITY_LTCG_12_5' : 'NON_EQUITY_LTCG_INDEXED_20') : 'SLAB_RATE',
      applicableRule: lt
        ? isPostFa24
          ? 'ITA_FA2_2024_BALANCED_HYBRID_24M'
          : 'ITA_PRE_FA2_BALANCED_HYBRID_36M'
        : 'ITA_STCG_SLAB_RATE',
      equityCgEligible: false,
    };
  }

  // DEBT_MF / INTL_MF / HYBRID_MF (< 35% equity): Section 50AA cutoff 2023-04-01 & 2025-04-01 amendment
  const acqPost50AA = isoDateOnOrAfter(acquisitionDate, SEC_50AA_EFFECTIVE_DATE);
  if (acqPost50AA === null) {
    return {
      holdingPeriodStatus: 'UNVERIFIED',
      holdingThresholdDays: null,
      taxTreatment: 'REVIEW_REQUIRED',
      applicableRule: 'ITA_SEC_50AA_ACQUISITION_DATE_REQUIRED',
      equityCgEligible: false,
    };
  }

  if (acqPost50AA === true) {
    if (assetClass === 'INTL_MF' && soldPost50aaAmendment === true) {
      const intlThreshold = 730;
      if (resolvedDays === undefined) {
        return {
          holdingPeriodStatus: 'UNVERIFIED',
          holdingThresholdDays: intlThreshold,
          taxTreatment: 'REVIEW_REQUIRED',
          applicableRule: 'ITA_INTL_MF_24M_HOLDING_REQUIRED',
          equityCgEligible: false,
        };
      }
      const lt = resolvedDays >= intlThreshold;
      return {
        holdingPeriodStatus: lt ? 'LONG_TERM' : 'SHORT_TERM',
        holdingThresholdDays: intlThreshold,
        taxTreatment: lt ? 'NON_EQUITY_LTCG_12_5' : 'SLAB_RATE',
        applicableRule: lt ? 'ITA_FA2_2024_INTL_MF_POST_2025_24M_12_5PCT' : 'ITA_STCG_SLAB_RATE',
        equityCgEligible: false,
      };
    }

    return {
      holdingPeriodStatus: 'DEEMED_SHORT_TERM_50AA',
      holdingThresholdDays: null,
      taxTreatment: 'SEC_50AA_DEEMED_STCG',
      applicableRule: 'ITA_SEC_50AA_SPECIFIED_MF_SLAB_RATE',
      equityCgEligible: false,
    };
  }

  const grandfatheredThreshold = isPostFa24 ? 730 : 1095;
  if (resolvedDays === undefined) {
    return {
      holdingPeriodStatus: 'UNVERIFIED',
      holdingThresholdDays: grandfatheredThreshold,
      taxTreatment: 'REVIEW_REQUIRED',
      applicableRule: 'ITA_PRE_50AA_HOLDING_REQUIRED',
      equityCgEligible: false,
    };
  }
  const lt = resolvedDays >= grandfatheredThreshold;
  return {
    holdingPeriodStatus: lt ? 'LONG_TERM' : 'SHORT_TERM',
    holdingThresholdDays: grandfatheredThreshold,
    taxTreatment: lt ? (isPostFa24 ? 'NON_EQUITY_LTCG_12_5' : 'NON_EQUITY_LTCG_INDEXED_20') : 'SLAB_RATE',
    applicableRule: lt
      ? isPostFa24
        ? 'ITA_PRE_50AA_FA2_24M_12_5PCT'
        : 'ITA_PRE_50AA_36M_INDEXED_20PCT'
      : 'ITA_STCG_SLAB_RATE',
    equityCgEligible: false,
  };
}

/**
 * 4. Tax Harvesting & Capital Gains Engine (Date-Aware Indian Income Tax Rules)
 * - Requires genuine verified source provenance (AMFI_VERIFIED / RTA_VERIFIED + fresh timestamp + sourceReference).
 * - Never infers verification merely from populated fundCategory/taxTreatment or fund name.
 * - Uses acquisition-date & sale-date aware holding period thresholds per asset category (not a flat 365-day rule).
 * - Separates confirmed harvesting losses from unverified holding periods and realized usable tax losses.
 */
export function calculateTaxHarvesting(
  stocks: Array<
    StockHolding & {
      assetClass?: 'EQUITY' | 'UNLISTED_EQUITY';
      isLongTerm?: boolean;
      holdingDays?: number;
      purchaseDate?: string;
    }
  >,
  mutualFunds: Array<
    MutualFundHolding & {
      fundCategory?: 'EQUITY' | 'DEBT' | 'HYBRID' | 'INTL_MF' | 'GOLD_ETF' | 'SILVER_ETF' | 'COMMODITY_ETF' | 'ETF' | 'UNKNOWN';
      taxTreatment?:
        | 'EQUITY_112A'
        | 'EQUITY_111A'
        | 'NON_EQUITY_LTCG_12_5'
        | 'SLAB_RATE'
        | 'SPECIFIED_50AA'
        | 'HYBRID_EQUITY'
        | 'HYBRID_DEBT'
        | 'REVIEW_REQUIRED';
      classificationSource?: 'AMFI_VERIFIED' | 'RTA_VERIFIED' | 'USER_DECLARED' | 'UNVERIFIED';
      sourceReference?: string;
      classificationDate?: string;
      classificationVersion?: string;
      verifiedBy?: string;
      serverVerified?: boolean;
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
    nonEquityLtcgRealized?: number;
    nonEquityRealizedGain?: number;
    cryptoVdaGain?: number;
    realizedCapitalLossUsable?: number;
    realizedTrades?: Array<{
      assetClass:
        | 'EQUITY'
        | 'UNLISTED_EQUITY'
        | 'EQUITY_MF'
        | 'DEBT_MF'
        | 'HYBRID_MF'
        | 'INTL_MF'
        | 'GOLD_ETF'
        | 'SILVER_ETF'
        | 'COMMODITY_ETF'
        | 'CRYPTO_VDA'
        | 'UNKNOWN';
      gain: number;
      holdingDays?: number;
      acquisitionDate?: string;
      saleDate?: string;
      equityAllocationPct?: number;
    }>;
  },
  options?: {
    crypto?: CryptoHolding[];
    taxSlabRate?: number;
    surchargeRate?: number;
    includeCess?: boolean;
    referenceDate?: string;
  }
): TaxHarvestingMetrics {
  const ltcgExemptionLimit = 125000;
  const evalDate = options?.referenceDate || new Date(Date.now() + 19_800_000).toISOString().slice(0, 10);

  let equityLtcgNet = optionalMoney(realized?.equityLtcgRealized ?? realized?.ltcgRealized);
  let equityLtcgPreFa24Net = 0;
  let equityStcgNet = optionalMoney(realized?.equityStcgRealized ?? realized?.stcgRealized);
  let equityStcgPreFa24Net = 0;
  let nonEquityLtcg12_5Net = optionalMoney(realized?.nonEquityLtcgRealized);
  let nonEquityLtcgIndexedNet = 0;
  let nonEquityNet = optionalMoney(realized?.nonEquityRealizedGain);
  let cryptoVdaGain = roundMoney(Math.max(0, optionalMoney(realized?.cryptoVdaGain)));
  let realizedStcl = 0;
  let realizedLtcl = 0;
  let realizedLegallyUsableLoss = roundMoney(Math.max(0, optionalMoney(realized?.realizedCapitalLossUsable)));
  const reviewRequiredRealizedTrades: Array<{ assetClass: string; gain: number; reason: string }> = [];

  if (Array.isArray(realized?.realizedTrades) && realized.realizedTrades.length > 0) {
    for (const trade of realized.realizedTrades) {
      const gain = roundMoney(trade.gain);
      const cls = trade.assetClass;

      if (cls === 'CRYPTO_VDA') {
        if (gain > 0) cryptoVdaGain = addMoney(cryptoVdaGain, gain);
        continue;
      }

      if (cls === 'UNKNOWN') {
        reviewRequiredRealizedTrades.push({
          assetClass: cls,
          gain,
          reason: 'UNKNOWN_ASSET_CLASS_REQUIRES_REVIEW',
        });
        continue;
      }

      const outcome = resolveIndianTaxHoldingOutcome({
        assetClass: cls,
        equityAllocationPct: trade.equityAllocationPct,
        acquisitionDate: trade.acquisitionDate,
        saleDate: trade.saleDate || evalDate,
        holdingDays: trade.holdingDays,
      });

      if (outcome.holdingPeriodStatus === 'UNVERIFIED') {
        reviewRequiredRealizedTrades.push({
          assetClass: cls,
          gain,
          reason: outcome.applicableRule,
        });
        continue;
      }

      const isLongTermLoss = outcome.holdingPeriodStatus === 'LONG_TERM';

      if (outcome.taxTreatment === 'EQUITY_112A') {
        if (gain >= 0) {
          if (outcome.applicableRule === 'ITA_SEC_112A_PRE_FA2_10PCT') {
            equityLtcgPreFa24Net = addMoney(equityLtcgPreFa24Net, gain);
          } else {
            equityLtcgNet = addMoney(equityLtcgNet, gain);
          }
        } else {
          const lossAbs = Math.abs(gain);
          realizedLegallyUsableLoss = addMoney(realizedLegallyUsableLoss, lossAbs);
          if (isLongTermLoss) realizedLtcl = addMoney(realizedLtcl, lossAbs);
          else realizedStcl = addMoney(realizedStcl, lossAbs);
        }
      } else if (outcome.taxTreatment === 'EQUITY_111A') {
        if (gain >= 0) {
          if (outcome.applicableRule === 'ITA_SEC_111A_PRE_FA2_15PCT') {
            equityStcgPreFa24Net = addMoney(equityStcgPreFa24Net, gain);
          } else {
            equityStcgNet = addMoney(equityStcgNet, gain);
          }
        } else {
          const lossAbs = Math.abs(gain);
          realizedLegallyUsableLoss = addMoney(realizedLegallyUsableLoss, lossAbs);
          realizedStcl = addMoney(realizedStcl, lossAbs);
        }
      } else if (outcome.taxTreatment === 'NON_EQUITY_LTCG_12_5') {
        if (gain >= 0) {
          nonEquityLtcg12_5Net = addMoney(nonEquityLtcg12_5Net, gain);
        } else {
          const lossAbs = Math.abs(gain);
          realizedLegallyUsableLoss = addMoney(realizedLegallyUsableLoss, lossAbs);
          if (isLongTermLoss) realizedLtcl = addMoney(realizedLtcl, lossAbs);
          else realizedStcl = addMoney(realizedStcl, lossAbs);
        }
      } else if (outcome.taxTreatment === 'NON_EQUITY_LTCG_INDEXED_20') {
        if (gain >= 0) {
          nonEquityLtcgIndexedNet = addMoney(nonEquityLtcgIndexedNet, gain);
        } else {
          const lossAbs = Math.abs(gain);
          realizedLegallyUsableLoss = addMoney(realizedLegallyUsableLoss, lossAbs);
          if (isLongTermLoss) realizedLtcl = addMoney(realizedLtcl, lossAbs);
          else realizedStcl = addMoney(realizedStcl, lossAbs);
        }
      } else {
        if (gain >= 0) {
          nonEquityNet = addMoney(nonEquityNet, gain);
        } else {
          const lossAbs = Math.abs(gain);
          realizedLegallyUsableLoss = addMoney(realizedLegallyUsableLoss, lossAbs);
          realizedStcl = addMoney(realizedStcl, lossAbs);
        }
      }
    }
  }

  let remLtcl = realizedLtcl;
  let remStcl = realizedStcl;
  const absorbLoss = (gainVal: number, lossPool: number): [number, number] => {
    if (gainVal <= 0 || lossPool <= 0) return [Math.max(0, gainVal), lossPool];
    const used = Math.min(gainVal, lossPool);
    return [subMoney(gainVal, used), subMoney(lossPool, used)];
  };

  // ITA Sec 70/71: LTCL sets off only LTCG (highest rate first); STCL sets off highest-rate gains first (STCG -> LTCG)
  let equityStcgPostFa24 = roundMoney(Math.max(0, equityStcgNet));
  let equityStcgPreFa24 = roundMoney(Math.max(0, equityStcgPreFa24Net));
  let nonEquityRealizedGain = roundMoney(Math.max(0, nonEquityNet));
  let equityLtcgPostFa24 = roundMoney(Math.max(0, equityLtcgNet));
  let equityLtcgPreFa24 = roundMoney(Math.max(0, equityLtcgPreFa24Net));
  let nonEquityLtcg12_5Realized = roundMoney(Math.max(0, nonEquityLtcg12_5Net));
  let nonEquityLtcgIndexedRealized = roundMoney(Math.max(0, nonEquityLtcgIndexedNet));

  // Step 1: STCL absorbs STCG / non-equity slab gains (highest marginal rate first)
  [nonEquityRealizedGain, remStcl] = absorbLoss(nonEquityRealizedGain, remStcl);
  [equityStcgPostFa24, remStcl] = absorbLoss(equityStcgPostFa24, remStcl);
  [equityStcgPreFa24, remStcl] = absorbLoss(equityStcgPreFa24, remStcl);

  // Step 2: LTCL + any remaining STCL absorb LTCG (20% indexed -> 12.5% -> 10%)
  const applyLtcgSetOff = (lossPool: number): number => {
    let rem = lossPool;
    [nonEquityLtcgIndexedRealized, rem] = absorbLoss(nonEquityLtcgIndexedRealized, rem);
    [nonEquityLtcg12_5Realized, rem] = absorbLoss(nonEquityLtcg12_5Realized, rem);
    [equityLtcgPostFa24, rem] = absorbLoss(equityLtcgPostFa24, rem);
    [equityLtcgPreFa24, rem] = absorbLoss(equityLtcgPreFa24, rem);
    return rem;
  };
  remLtcl = applyLtcgSetOff(remLtcl);
  remStcl = applyLtcgSetOff(remStcl);

  const ltcgRealized = addMoney(equityLtcgPostFa24, equityLtcgPreFa24);
  const stcgRealized = addMoney(equityStcgPostFa24, equityStcgPreFa24);
  const nonEquityLtcgRealized = addMoney(nonEquityLtcg12_5Realized, nonEquityLtcgIndexedRealized);

  const effectiveLtcgExemptionLimit =
    equityLtcgPreFa24 > 0 && equityLtcgPostFa24 === 0 && isoDateOnOrAfter(evalDate, FINANCE_ACT_2024_EFFECTIVE_DATE) === false
      ? 100000
      : ltcgExemptionLimit;
  const ltcgExemptionRemaining = Math.max(0, subMoney(effectiveLtcgExemptionLimit, ltcgRealized));
  const ltcgTaxable = Math.max(0, subMoney(ltcgRealized, effectiveLtcgExemptionLimit));

  // Allocate Section 112A exemption across pre-FA24 (10%) and post-FA24 (12.5%) LTCG
  const preFa24ExemptionUsed = Math.min(equityLtcgPreFa24, effectiveLtcgExemptionLimit);
  const preFa24Taxable = Math.max(0, subMoney(equityLtcgPreFa24, preFa24ExemptionUsed));
  const remainingExemption = Math.max(0, subMoney(effectiveLtcgExemptionLimit, preFa24ExemptionUsed));
  const postFa24Taxable = Math.max(0, subMoney(equityLtcgPostFa24, remainingExemption));

  const slabRate = typeof options?.taxSlabRate === 'number' ? Math.max(0, Math.min(0.45, options.taxSlabRate)) : 0.3;
  const surchargeRate = typeof options?.surchargeRate === 'number' ? Math.max(0, Math.min(0.37, options.surchargeRate)) : 0;

  const equityLtcgTax = addMoney(mulMoney(preFa24Taxable, 0.1), mulMoney(postFa24Taxable, 0.125));
  const equityStcgTax = addMoney(mulMoney(equityStcgPreFa24, 0.15), mulMoney(equityStcgPostFa24, 0.2));
  const nonEquityLtcgTax = addMoney(mulMoney(nonEquityLtcg12_5Realized, 0.125), mulMoney(nonEquityLtcgIndexedRealized, 0.2));
  const nonEquityTax = mulMoney(nonEquityRealizedGain, slabRate);
  const cryptoVdaTax = mulMoney(cryptoVdaGain, 0.3);
  const baseTaxPayable = sumMoney([equityLtcgTax, equityStcgTax, nonEquityLtcgTax, nonEquityTax, cryptoVdaTax]);
  const surchargeAmount = surchargeRate > 0 ? mulMoney(baseTaxPayable, surchargeRate) : 0;
  const taxPlusSurcharge = addMoney(baseTaxPayable, surchargeAmount);
  const healthAndEducationCess = mulMoney(taxPlusSurcharge, 0.04);
  const totalTaxWithCess = addMoney(taxPlusSurcharge, healthAndEducationCess);

  const estimatedTaxPayable =
    options?.includeCess || surchargeRate > 0 ? totalTaxWithCess : baseTaxPayable;

  const harvestingCandidates: Array<TaxHarvestingCandidate> = [];
  const potentialUnverifiedHoldingCandidates: Array<TaxHarvestingCandidate> = [];
  const ineligibleCandidates: Array<TaxHarvestingCandidate> = [];
  const reviewRequiredCandidates: Array<TaxHarvestingCandidate> = [];
  let confirmedHarvestingLoss = 0;
  let potentialUnverifiedHoldingLoss = 0;

  const evalMs = parseIsoDayMs(evalDate) ?? Date.now();

  for (const s of stocks) {
    const pnl = roundMoney(s.totalPnl);
    if (pnl >= 0) continue;

    const loss = Math.abs(pnl);
    const stockAsset = s.assetClass === 'UNLISTED_EQUITY' ? 'UNLISTED_EQUITY' : 'EQUITY';
    const outcome = resolveIndianTaxHoldingOutcome({
      assetClass: stockAsset,
      acquisitionDate: s.purchaseDate,
      saleDate: evalDate,
      holdingDays: s.holdingDays,
      isLongTerm: stockAsset === 'EQUITY' ? s.isLongTerm : undefined,
    });

    if (outcome.holdingPeriodStatus === 'UNVERIFIED') {
      potentialUnverifiedHoldingLoss = addMoney(potentialUnverifiedHoldingLoss, loss);
      const rev: TaxHarvestingCandidate = {
        name: s.symbol,
        unrealizedLoss: loss,
        assetClass: stockAsset,
        taxTreatment: 'REVIEW_REQUIRED',
        taxTreatmentStatus: 'POTENTIAL_UNVERIFIED_HOLDING',
        holdingPeriodStatus: 'UNVERIFIED',
        holdingThresholdDays: outcome.holdingThresholdDays,
        applicableRule: outcome.applicableRule,
        classificationVersion: INDIAN_TAX_RULE_VERSION,
        eligible: false,
        requiresReview: true,
        reason: 'HOLDING_PERIOD_UNVERIFIED_POTENTIAL_ONLY',
      };
      potentialUnverifiedHoldingCandidates.push(rev);
      reviewRequiredCandidates.push(rev);
      continue;
    }

    if (!outcome.equityCgEligible) {
      ineligibleCandidates.push({
        name: s.symbol,
        unrealizedLoss: loss,
        assetClass: stockAsset,
        taxTreatment: outcome.taxTreatment,
        taxTreatmentStatus: 'INELIGIBLE',
        holdingPeriodStatus: outcome.holdingPeriodStatus,
        holdingThresholdDays: outcome.holdingThresholdDays,
        applicableRule: outcome.applicableRule,
        classificationVersion: INDIAN_TAX_RULE_VERSION,
        eligible: false,
        reason: 'NON_EQUITY_CAPITAL_GAINS_SEPARATE_BUCKET',
      });
      continue;
    }

    confirmedHarvestingLoss = addMoney(confirmedHarvestingLoss, loss);
    harvestingCandidates.push({
      name: s.symbol,
      unrealizedLoss: loss,
      assetClass: stockAsset,
      taxTreatment: outcome.taxTreatment,
      taxTreatmentStatus: 'CONFIRMED',
      holdingPeriodStatus: outcome.holdingPeriodStatus,
      holdingThresholdDays: outcome.holdingThresholdDays,
      applicableRule: outcome.applicableRule,
      classificationVersion: INDIAN_TAX_RULE_VERSION,
      eligible: true,
    });
  }

  for (const mf of mutualFunds) {
    const pnl = roundMoney(mf.pnl);
    if (pnl >= 0) continue;

    const loss = Math.abs(pnl);
    const rawSource = mf.classificationSource || 'UNVERIFIED';
    const verifiedBy = mf.verifiedBy ? String(mf.verifiedBy).trim() : '';
    const explicitUntrusted =
      mf.serverVerified === false || (verifiedBy !== '' && UNTRUSTED_VERIFIER_RE.test(verifiedBy));
    const sourceRef = (mf.sourceReference || (rawSource === 'AMFI_VERIFIED' ? mf.amfiCode : '') || '').trim();
    const hasValidSourceRef =
      Boolean(sourceRef) &&
      !PLACEHOLDER_SOURCE_RE.test(sourceRef) &&
      (rawSource !== 'AMFI_VERIFIED' || AMFI_SCHEME_CODE_RE.test(sourceRef));
    const clsDateMs = parseIsoDayMs(mf.classificationDate);
    const isFresh = clsDateMs !== null && evalMs - clsDateMs <= 365 * 24 * 60 * 60 * 1000 && clsDateMs <= evalMs + 86400000;
    const isExternalSourceVerified =
      !explicitUntrusted &&
      (rawSource === 'AMFI_VERIFIED' || rawSource === 'RTA_VERIFIED') &&
      hasValidSourceRef &&
      isFresh;

    const metadataStatus: TaxHarvestingCandidate['metadataStatus'] =
      rawSource === 'USER_DECLARED' || explicitUntrusted
        ? 'USER_DECLARED'
        : rawSource === 'AMFI_VERIFIED' || rawSource === 'RTA_VERIFIED'
          ? isExternalSourceVerified
            ? 'VERIFIED'
            : clsDateMs !== null && evalMs - clsDateMs > 365 * 24 * 60 * 60 * 1000
              ? 'STALE'
              : 'UNVERIFIED'
          : 'UNVERIFIED';

    if (
      metadataStatus !== 'VERIFIED' ||
      !mf.fundCategory ||
      mf.fundCategory === 'UNKNOWN' ||
      mf.fundCategory === 'ETF' ||
      mf.taxTreatment === 'REVIEW_REQUIRED'
    ) {
      const revReason =
        metadataStatus === 'USER_DECLARED'
          ? 'USER_DECLARED_METADATA_REQUIRES_VERIFICATION'
          : metadataStatus === 'STALE'
            ? 'STALE_FUND_METADATA_REQUIRES_REFRESH'
            : mf.fundCategory === 'ETF'
              ? 'GENERIC_ETF_CLASSIFICATION_REQUIRES_REVIEW'
              : 'UNVERIFIED_SOURCE_METADATA_REVIEW_REQUIRED';
      const unknownRev: TaxHarvestingCandidate = {
        name: mf.fundName,
        unrealizedLoss: loss,
        assetClass: 'UNKNOWN_MF',
        taxTreatment: 'REVIEW_REQUIRED',
        taxTreatmentStatus: metadataStatus === 'USER_DECLARED' ? 'USER_DECLARED_UNVERIFIED' : 'REVIEW_REQUIRED',
        holdingPeriodStatus: 'UNVERIFIED',
        classificationVersion: mf.classificationVersion || INDIAN_TAX_RULE_VERSION,
        classificationSource: explicitUntrusted ? 'USER_DECLARED' : rawSource,
        ...(sourceRef ? { sourceReference: sourceRef } : {}),
        ...(mf.classificationDate ? { classificationDate: mf.classificationDate } : {}),
        metadataStatus,
        eligible: false,
        requiresReview: true,
        reason: revReason,
      };
      ineligibleCandidates.push(unknownRev);
      reviewRequiredCandidates.push(unknownRev);
      continue;
    }

    const mappedCategory: 'EQUITY_MF' | 'DEBT_MF' | 'HYBRID_MF' | 'INTL_MF' | 'GOLD_ETF' | 'SILVER_ETF' | 'COMMODITY_ETF' =
      mf.fundCategory === 'DEBT'
        ? 'DEBT_MF'
        : mf.fundCategory === 'HYBRID'
          ? 'HYBRID_MF'
          : mf.fundCategory === 'INTL_MF'
            ? 'INTL_MF'
            : mf.fundCategory === 'GOLD_ETF'
              ? 'GOLD_ETF'
              : mf.fundCategory === 'SILVER_ETF'
                ? 'SILVER_ETF'
                : mf.fundCategory === 'COMMODITY_ETF'
                  ? 'COMMODITY_ETF'
                  : 'EQUITY_MF';

    if (mappedCategory === 'HYBRID_MF' && (typeof mf.equityAllocationPct !== 'number' || Number.isNaN(mf.equityAllocationPct))) {
      const hybridRev: TaxHarvestingCandidate = {
        name: mf.fundName,
        unrealizedLoss: loss,
        assetClass: 'HYBRID_MF',
        taxTreatment: 'REVIEW_REQUIRED',
        taxTreatmentStatus: 'REVIEW_REQUIRED',
        holdingPeriodStatus: 'UNVERIFIED',
        classificationVersion: mf.classificationVersion || INDIAN_TAX_RULE_VERSION,
        classificationSource: rawSource,
        sourceReference: sourceRef,
        classificationDate: mf.classificationDate,
        metadataStatus,
        eligible: false,
        requiresReview: true,
        reason: 'HYBRID_EQUITY_ALLOCATION_UNVERIFIED_REVIEW_REQUIRED',
      };
      ineligibleCandidates.push(hybridRev);
      reviewRequiredCandidates.push(hybridRev);
      continue;
    }

    const outcome = resolveIndianTaxHoldingOutcome({
      assetClass: mappedCategory,
      equityAllocationPct: mf.equityAllocationPct,
      acquisitionDate: mf.purchaseDate,
      saleDate: evalDate,
      holdingDays: mf.holdingDays,
      isLongTerm: mappedCategory === 'EQUITY_MF' ? mf.isLongTerm : undefined,
    });

    const isEquityBucket =
      mappedCategory === 'EQUITY_MF' ||
      (mappedCategory === 'HYBRID_MF' && typeof mf.equityAllocationPct === 'number' && mf.equityAllocationPct >= 65);

    if (!isEquityBucket) {
      ineligibleCandidates.push({
        name: mf.fundName,
        unrealizedLoss: loss,
        assetClass: mappedCategory,
        taxTreatment: outcome.taxTreatment,
        taxTreatmentStatus: 'INELIGIBLE',
        holdingPeriodStatus: outcome.holdingPeriodStatus,
        holdingThresholdDays: outcome.holdingThresholdDays,
        applicableRule: outcome.applicableRule,
        classificationVersion: mf.classificationVersion || INDIAN_TAX_RULE_VERSION,
        classificationSource: rawSource,
        sourceReference: sourceRef,
        classificationDate: mf.classificationDate,
        metadataStatus,
        eligible: false,
        reason: outcome.applicableRule,
      });
      continue;
    }

    if (outcome.holdingPeriodStatus === 'UNVERIFIED') {
      potentialUnverifiedHoldingLoss = addMoney(potentialUnverifiedHoldingLoss, loss);
      const holdRev: TaxHarvestingCandidate = {
        name: mf.fundName,
        unrealizedLoss: loss,
        assetClass: mappedCategory,
        taxTreatment: 'REVIEW_REQUIRED',
        taxTreatmentStatus: 'POTENTIAL_UNVERIFIED_HOLDING',
        holdingPeriodStatus: 'UNVERIFIED',
        holdingThresholdDays: outcome.holdingThresholdDays,
        applicableRule: outcome.applicableRule,
        classificationVersion: mf.classificationVersion || INDIAN_TAX_RULE_VERSION,
        classificationSource: rawSource,
        sourceReference: sourceRef,
        classificationDate: mf.classificationDate,
        metadataStatus,
        eligible: false,
        requiresReview: true,
        reason: 'HOLDING_PERIOD_UNVERIFIED_POTENTIAL_ONLY',
      };
      potentialUnverifiedHoldingCandidates.push(holdRev);
      reviewRequiredCandidates.push(holdRev);
      continue;
    }

    confirmedHarvestingLoss = addMoney(confirmedHarvestingLoss, loss);
    harvestingCandidates.push({
      name: mf.fundName,
      unrealizedLoss: loss,
      assetClass: mappedCategory,
      taxTreatment: outcome.taxTreatment,
      taxTreatmentStatus: 'CONFIRMED',
      holdingPeriodStatus: outcome.holdingPeriodStatus,
      holdingThresholdDays: outcome.holdingThresholdDays,
      applicableRule: outcome.applicableRule,
      classificationVersion: mf.classificationVersion || INDIAN_TAX_RULE_VERSION,
      classificationSource: rawSource,
      sourceReference: sourceRef,
      classificationDate: mf.classificationDate,
      metadataStatus,
      eligible: true,
    });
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
        classificationVersion: INDIAN_TAX_RULE_VERSION,
        eligible: false,
        reason: 'SEC_115BBH_VDA_NO_LOSS_HARVEST',
      });
    }
  }

  return {
    ruleVersion: INDIAN_TAX_RULE_VERSION,
    offlineSubsetOnly: true,
    authoritativeSource: 'mobile_offline_subset_v3',
    ltcgRealized,
    ltcgExemptionLimit: effectiveLtcgExemptionLimit,
    ltcgExemptionRemaining,
    ltcgTaxable,
    stcgRealized,
    nonEquityLtcgRealized,
    nonEquityRealizedGain,
    cryptoVdaGain,
    estimatedTaxPayable,
    taxBreakdown: {
      equityLtcgTax,
      equityStcgTax,
      nonEquityLtcgTax,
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
      'Unrealized harvesting losses require verified AMFI/RTA source metadata with fresh timestamps, date-aware Indian ITA holding period verification, and an executed sale before March 31 to become legally usable tax losses; Crypto VDA losses cannot set off any gains.',
    harvestingCandidates,
    confirmedHarvestingCandidates: harvestingCandidates,
    potentialUnverifiedHoldingCandidates,
    ineligibleCandidates,
    reviewRequiredCandidates,
    reviewRequiredRealizedTrades,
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
