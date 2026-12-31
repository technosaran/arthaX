import { buildXlsxWorkbook, type XlsxSheetSpec } from "@/utils/xlsxExport";
import { getLocalDateString } from "@/utils/monthUtils";
import type { AutoTaxUpdateRecord } from "@/utils/taxAutoUpdater";
import type { TaxRuleSet } from "@/utils/taxRules";

export interface TaxHarvestingOpportunity {
  id: string;
  symbol: string;
  assetClass: "equity" | "mutual_fund" | "debt_fund" | "bullion" | "crypto";
  buyDate: string;
  investedAmount: number;
  currentValue: number;
  unrealizedLoss: number;
  holdingPeriodMonths: number;
  gainType: "LTCG" | "STCG" | "VDA_LOSS_UNOFFSETTABLE" | "REVIEW_REQUIRED";
  potentialTaxSavings: number;
  effectiveTaxRate: number;
  recommendation: string;
  holdingPeriodVerified?: boolean;
  metadataStatus?: "VERIFIED" | "USER_DECLARED" | "STALE" | "UNVERIFIED";
  classificationSource?: string;
  sourceReference?: string;
  classificationDate?: string;
  applicableRule?: string;
  requiresReview?: boolean;
  reason?: string;
}

export interface TaxAnalysisPayload {
  assessmentYear: string;
  financialYear: string;
  fiscalYearStart: string;
  fiscalYearEnd: string;
  taxSlabRate: number;
  taxRulesVersion: string;
  statuteReference: string;
  statutoryVerificationStatus?: string;
  isAdvisoryOnly?: boolean;
  officialSourceUrls?: string[];
  isCustomized: boolean;
  rulesUsed: TaxRuleSet;
  disclaimer: string;
  realized: {
    equityLtcgGain: number;
    equityLtcgTaxable: number;
    equityLtcgTax: number;
    equityStcgGain: number;
    equityStcgTax: number;
    debtGain: number;
    debtTax: number;
    nonEquityLtcgGain?: number;
    nonEquityLtcgTax?: number;
    bullionLtcgGain: number;
    bullionLtcgTax: number;
    bullionStcgGain: number;
    bullionStcgTax: number;
    bondsLtcgGain: number;
    bondsLtcgTax: number;
    bondsStcgGain: number;
    bondsStcgTax: number;
    cryptoGain: number;
    cryptoLosses: number;
    cryptoTax: number;
    fnoIncome: number;
    fnoTax: number;
    totalRealizedGains: number;
    totalEstimatedTax: number;
    healthEducationCess?: number;
    totalEstimatedTaxWithCess?: number;
  };
  harvestingOpportunities: TaxHarvestingOpportunity[];
  potentialUnverifiedOpportunities?: TaxHarvestingOpportunity[];
  reviewRequiredOpportunities?: TaxHarvestingOpportunity[];
  reviewRequiredRealizedTrades?: Array<{ symbol: string; assetClass: string; gain: number; reason: string }>;
  unmatchedSellLots?: Array<{
    assetClass: string;
    symbol: string;
    unmatchedQty: number;
    salePrice: number;
    saleDate: string;
    reason: string;
  }>;
  costBasisStatus?: "COMPLETE" | "INCOMPLETE_COST_BASIS";
  totalHarvestableLoss: number;
  totalPotentialTaxSavings: number;
  autoUpdateStatus?: Pick<
    AutoTaxUpdateRecord,
    | "source"
    | "checkedAt"
    | "updated"
    | "approvalStatus"
    | "requiresApproval"
    | "autoActivated"
    | "rulesVersion"
    | "statuteReference"
    | "citations"
    | "authoritativeCitations"
    | "proposedOverride"
  >;
  openTaxLots?: Array<{
    assetClass: "STOCK" | "MUTUAL_FUND";
    symbolOrName: string;
    buyDate: string;
    quantity: number;
    buyPrice: number;
    daysHeld: number;
    ltcgThresholdDays: number;
    daysUntilLtcg: number;
    classification: "LONG_TERM" | "SHORT_TERM";
  }>;
  regimeComparison?: Record<string, unknown>;
  dividendAndInterestSummary?: {
    dividendIncomeFy: number;
    interestAndCouponIncomeFy: number;
    fdEstimatedAnnualInterest: number | null;
    fdInterestStatus?: "CALCULATED" | "NO_ACTIVE_FDS" | "UNAVAILABLE";
    totalOtherSourcesTaxableIncome: number;
    estimatedSlabTaxOnOtherSources: number;
  };
  suggestedDeductions?: {
    epfPpf80c: number;
    insurance80c: number;
    health80d: number;
    nps80ccd1b: number;
    homeLoan24bEstimate: number;
  };
  calculationExplanation?: {
    formulaVersion: string;
    statuteReference: string;
    roundingMethodology: "ROUND_HALF_UP_PAISE";
    calculatedAt: string;
    dataCompletenessStatus: "COMPLETE" | "INCOMPLETE_COST_BASIS" | "REVIEW_REQUIRED";
    reconciliationStatus: "VERIFIED" | "REVIEW_REQUIRED";
    sourceTransactionCounts: Record<string, number>;
    inputsSummary: {
      assessmentYear: string;
      financialYear: string;
      taxSlabRate: number;
      isCustomized: boolean;
    };
  };
  advice: string[];
}

export function buildTaxDisclaimer(rulesVersion: string, statuteReference: string): string {
  return (
    `Estimated Indian capital gains tax analysis based on ${rulesVersion} (${statuteReference}). ` +
    "Calculations are simulated for personal portfolio planning and tax-loss harvesting only. " +
    "They do not constitute certified tax filings under the Income Tax Department. " +
    "Please consult a certified Chartered Accountant or tax advisor before filing ITR."
  );
}

export function buildTaxAnalysisXlsxBuffer(result: TaxAnalysisPayload): {
  buffer: Buffer;
  filename: string;
} {
  const r = result.realized;
  const sheets: XlsxSheetSpec[] = [
    {
      name: "Tax Summary",
      columns: ["Metric", "Value"],
      rows: [
        ["Assessment Year", result.assessmentYear],
        ["Financial Year", result.financialYear],
        ["Tax Rules Version", result.taxRulesVersion],
        ["Equity LTCG Gain", r.equityLtcgGain],
        ["Equity LTCG Taxable", r.equityLtcgTaxable],
        ["Equity LTCG Tax", r.equityLtcgTax],
        ["Equity STCG Gain", r.equityStcgGain],
        ["Equity STCG Tax", r.equityStcgTax],
        ["Debt / Slab Gain", r.debtGain],
        ["Debt / Slab Tax", r.debtTax],
        ["Bullion LTCG Gain", r.bullionLtcgGain],
        ["Bullion STCG Gain", r.bullionStcgGain],
        ["Bonds LTCG Gain", r.bondsLtcgGain],
        ["Bonds STCG Gain", r.bondsStcgGain],
        ["Crypto VDA Gain", r.cryptoGain],
        ["Crypto Tax (Sec 115BBH)", r.cryptoTax],
        ["F&O Business P&L", r.fnoIncome],
        ["F&O Tax", r.fnoTax],
        ["Total Realized Gains", r.totalRealizedGains],
        ["Total Base Tax", r.totalEstimatedTax],
        ["Health & Education Cess (4%)", r.healthEducationCess ?? 0],
        ["Total Estimated Tax With Cess", r.totalEstimatedTaxWithCess ?? r.totalEstimatedTax],
      ],
    },
    {
      name: "Open Tax Lots",
      columns: [
        "Asset Class",
        "Instrument",
        "Buy Date",
        "Qty/Units",
        "Buy Price",
        "Days Held",
        "LTCG Threshold",
        "Days Until LTCG",
        "Classification",
      ],
      rows: (result.openTaxLots || []).map((l) => [
        l.assetClass,
        l.symbolOrName,
        l.buyDate,
        l.quantity,
        l.buyPrice,
        l.daysHeld,
        l.ltcgThresholdDays,
        l.daysUntilLtcg,
        l.classification,
      ]),
    },
    {
      name: "Dividend & Interest",
      columns: ["Source", "Amount (INR)"],
      rows: [
        ["Dividends (FY Confirmed)", result.dividendAndInterestSummary?.dividendIncomeFy ?? 0],
        ["Interest & Coupons (FY Confirmed)", result.dividendAndInterestSummary?.interestAndCouponIncomeFy ?? 0],
        ["FD Estimated Annual Interest", result.dividendAndInterestSummary?.fdEstimatedAnnualInterest ?? "UNAVAILABLE"],
        ["Total Other Sources Taxable Income", result.dividendAndInterestSummary?.totalOtherSourcesTaxableIncome ?? 0],
        ["Estimated Slab Tax (+4% Cess)", result.dividendAndInterestSummary?.estimatedSlabTaxOnOtherSources ?? 0],
      ],
    },
    {
      name: "Harvesting Opportunities",
      columns: [
        "Symbol",
        "Asset Class",
        "Buy Date",
        "Invested",
        "Current Value",
        "Unrealized Loss",
        "Gain Type",
        "Potential Tax Savings",
      ],
      rows: result.harvestingOpportunities.map((h) => [
        h.symbol,
        h.assetClass,
        h.buyDate,
        h.investedAmount,
        h.currentValue,
        h.unrealizedLoss,
        h.gainType,
        h.potentialTaxSavings,
      ]),
    },
  ];
  const bytes = buildXlsxWorkbook(sheets);
  const today = getLocalDateString(new Date(), "Asia/Kolkata");
  return {
    buffer: Buffer.from(bytes),
    filename: `arthax-tax-workbook-AY-${result.assessmentYear}-${today}.xlsx`,
  };
}
