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
  assetClass?: 'EQUITY' | 'EQUITY_MF' | 'DEBT_MF' | 'CRYPTO_VDA';
  taxTreatment?: 'EQUITY_112A' | 'SLAB_RATE' | 'VDA_NO_LOSS_SETOFF';
  eligible?: boolean;
  reason?: string;
}

export interface TaxHarvestingMetrics {
  ltcgRealized: number;
  ltcgExemptionLimit: number;
  ltcgExemptionRemaining: number;
  ltcgTaxable: number;
  stcgRealized: number;
  estimatedTaxPayable: number;
  taxLossHarvestingPotential: number;
  harvestingCandidates: Array<TaxHarvestingCandidate>;
  ineligibleCandidates?: Array<TaxHarvestingCandidate>;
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
 * 4. Tax Harvesting & Capital Gains Engine (Section 112A)
 * Indian Income Tax Act: LTCG equity exempt up to ₹1,25,000, 12.5% thereafter.
 * Short-term losses can be booked to offset capital gains.
 */
export function calculateTaxHarvesting(
  stocks: Array<StockHolding & { isLongTerm?: boolean }>,
  mutualFunds: Array<MutualFundHolding & { fundCategory?: 'EQUITY' | 'DEBT' | 'HYBRID'; taxTreatment?: 'EQUITY_112A' | 'SLAB_RATE'; isLongTerm?: boolean }>,
  realized?: { ltcgRealized?: number; stcgRealized?: number },
  options?: { crypto?: CryptoHolding[] }
): TaxHarvestingMetrics {
  const ltcgExemptionLimit = 125000; // Section 112A annual exemption (Equity / Equity MF)
  const ltcgRealized = roundMoney(Math.max(0, roundMoney(realized?.ltcgRealized ?? 0)));
  const stcgRealized = roundMoney(Math.max(0, roundMoney(realized?.stcgRealized ?? 0)));

  const ltcgExemptionRemaining = Math.max(0, subMoney(ltcgExemptionLimit, ltcgRealized));
  const ltcgTaxable = Math.max(0, subMoney(ltcgRealized, ltcgExemptionLimit));

  // 12.5% on Equity LTCG above 1.25L, 20% on Equity STCG (Sec 111A / Budget 2024+)
  const ltcgTax = mulMoney(ltcgTaxable, 0.125);
  const stcgTax = mulMoney(stcgRealized, 0.2);
  const estimatedTaxPayable = addMoney(ltcgTax, stcgTax);

  // Identify loss harvesting candidates separated by asset tax treatment:
  // - Equities & Equity MFs: eligible against capital gains (LTCG/STCG offset rules)
  // - Debt MFs (post-April 2023): SLAB_RATE (cannot harvest under Section 112A/111A capital-gains basket, tracked separately)
  // - Crypto / VDA (Section 115BBH): strictly ineligible for loss harvesting/set-off
  const harvestingCandidates: Array<TaxHarvestingCandidate> = [];
  const ineligibleCandidates: Array<TaxHarvestingCandidate> = [];
  let potentialLoss = 0;

  for (const s of stocks) {
    const pnl = roundMoney(s.totalPnl);
    if (pnl < 0) {
      const loss = Math.abs(pnl);
      potentialLoss = addMoney(potentialLoss, loss);
      harvestingCandidates.push({
        name: s.symbol,
        unrealizedLoss: loss,
        assetClass: 'EQUITY',
        taxTreatment: 'EQUITY_112A',
        eligible: true,
      });
    }
  }

  for (const mf of mutualFunds) {
    const pnl = roundMoney(mf.pnl);
    if (pnl < 0) {
      const loss = Math.abs(pnl);
      const isDebtByMeta =
        mf.fundCategory === 'DEBT' ||
        mf.taxTreatment === 'SLAB_RATE' ||
        /\b(?:debt|liquid|overnight|gilt|money market|corporate bond|ultra short)\b/i.test(mf.fundName || '');

      if (isDebtByMeta) {
        ineligibleCandidates.push({
          name: mf.fundName,
          unrealizedLoss: loss,
          assetClass: 'DEBT_MF',
          taxTreatment: 'SLAB_RATE',
          eligible: false,
          reason: 'DEBT_MF_SLAB_RATE_SEPARATE_BUCKET',
        });
      } else {
        potentialLoss = addMoney(potentialLoss, loss);
        harvestingCandidates.push({
          name: mf.fundName,
          unrealizedLoss: loss,
          assetClass: 'EQUITY_MF',
          taxTreatment: 'EQUITY_112A',
          eligible: true,
        });
      }
    }
  }

  for (const c of options?.crypto || []) {
    const pnl = roundMoney(c.totalPnl);
    if (pnl < 0) {
      ineligibleCandidates.push({
        name: c.symbol || c.name,
        unrealizedLoss: Math.abs(pnl),
        assetClass: 'CRYPTO_VDA',
        taxTreatment: 'VDA_NO_LOSS_SETOFF',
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
    estimatedTaxPayable,
    taxLossHarvestingPotential: potentialLoss,
    harvestingCandidates,
    ineligibleCandidates,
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
