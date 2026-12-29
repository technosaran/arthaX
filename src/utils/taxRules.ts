import { z } from "zod";
import { getLocalDateString } from "@/utils/monthUtils";
import { roundMoney } from "@/utils/money";
import taxPolicyConfig from "../../calculation_engine/config/tax_policy.json";

export interface TaxSlab {
  /** Upper limit in INR for this slab, or null for the top open-ended bracket. */
  upTo: number | null;
  /** Marginal tax rate as decimal (e.g., 0.05 for 5%). */
  rate: number;
}

export interface TaxRegimeRules {
  standardDeduction: number;
  rebate87aMaxIncome: number;
  rebate87aMaxAmount: number;
  marginalRelief87a: boolean;
  slabs: TaxSlab[];
}

export interface TaxRuleSet {
  equity: {
    ltcgThresholdDays: number;
    stcgRate: number;
    ltcgRate: number;
    ltcgExemptionLimit: number;
  };
  bullion: {
    ltcgThresholdDays: number;
    ltcgRate: number;
  };
  bondsListed: {
    ltcgThresholdDays: number;
    ltcgRate: number;
  };
  cryptoVda: {
    flatRate: number;
    cessRate: number;
    effectiveRate: number;
    allowLossSetoff: boolean;
  };
  debtMutualFunds?: {
    taxTreatment: string;
  };
  fnoDerivatives?: {
    taxTreatment: string;
  };
  newRegime: TaxRegimeRules;
  oldRegime: TaxRegimeRules;
}

export interface TaxYearPreset {
  assessmentYear: string;
  financialYear: string;
  label: string;
  shortLabel: string;
  rulesVersion: string;
  statuteReference: string;
  effectiveFrom: string;
  isProjected?: boolean;
  statutoryVerificationStatus?: "VERIFIED_ENACTED" | "PENDING_EXTERNAL_CA_REVIEW" | "PROJECTED_CARRY_FORWARD";
  isAdvisoryOnly?: boolean;
  officialSourceUrls?: string[];
  rules: TaxRuleSet;
}

export interface TaxRuleOverride {
  label?: string;
  rulesVersion?: string;
  statuteReference?: string;
  equity?: Partial<TaxRuleSet["equity"]>;
  bullion?: Partial<TaxRuleSet["bullion"]>;
  bondsListed?: Partial<TaxRuleSet["bondsListed"]>;
  cryptoVda?: Partial<TaxRuleSet["cryptoVda"]>;
  newRegime?: Partial<TaxRegimeRules>;
  oldRegime?: Partial<TaxRegimeRules>;
}

export type TaxRuleOverridesMap = Record<string, TaxRuleOverride>;

export const TaxSlabSchema = z.object({
  upTo: z.number().positive().nullable(),
  rate: z.number().min(0).max(1),
});

export const TaxRegimeOverrideSchema = z.object({
  standardDeduction: z.number().min(0).max(10_000_000).optional(),
  rebate87aMaxIncome: z.number().min(0).max(100_000_000).optional(),
  rebate87aMaxAmount: z.number().min(0).max(10_000_000).optional(),
  marginalRelief87a: z.boolean().optional(),
  slabs: z.array(TaxSlabSchema).min(1).max(20).optional(),
});

const rateField = z.number().min(0).max(1).optional();
const daysField = z.number().int().min(1).max(3650).optional();

export const TaxRuleOverrideSchema = z.object({
  label: z.string().max(120).optional(),
  rulesVersion: z.string().max(160).optional(),
  statuteReference: z.string().max(200).optional(),
  equity: z
    .object({
      ltcgThresholdDays: daysField,
      stcgRate: rateField,
      ltcgRate: rateField,
      ltcgExemptionLimit: z.number().min(0).max(100_000_000).optional(),
    })
    .optional(),
  bullion: z.object({ ltcgThresholdDays: daysField, ltcgRate: rateField }).optional(),
  bondsListed: z.object({ ltcgThresholdDays: daysField, ltcgRate: rateField }).optional(),
  cryptoVda: z
    .object({
      flatRate: rateField,
      cessRate: z.number().min(0).max(0.5).optional(),
      effectiveRate: rateField,
      allowLossSetoff: z.boolean().optional(),
    })
    .optional(),
  newRegime: TaxRegimeOverrideSchema.optional(),
  oldRegime: TaxRegimeOverrideSchema.optional(),
});

export const TaxRuleOverridesMapSchema = z.record(z.string(), TaxRuleOverrideSchema);

interface RawRegimePolicy {
  standard_deduction: string;
  rebate_87a_max_income: string;
  rebate_87a_max_amount: string;
  marginal_relief_87a: boolean;
  slabs: ReadonlyArray<ReadonlyArray<string | null>>;
}

function decodeRegimePolicy(raw: RawRegimePolicy): TaxRegimeRules {
  return {
    standardDeduction: Number(raw.standard_deduction),
    rebate87aMaxIncome: Number(raw.rebate_87a_max_income),
    rebate87aMaxAmount: Number(raw.rebate_87a_max_amount),
    marginalRelief87a: Boolean(raw.marginal_relief_87a),
    slabs: raw.slabs.map(([limit, rate]) => ({
      upTo: limit === null ? null : Number(limit),
      rate: Number(rate),
    })),
  };
}

const OLD_REGIME_STANDARD = decodeRegimePolicy(taxPolicyConfig.old_regime_standard as RawRegimePolicy);

const CRYPTO_VDA_DEFAULT: TaxRuleSet["cryptoVda"] = {
  flatRate: Number(taxPolicyConfig.crypto_vda_default.flat_rate),
  cessRate: Number(taxPolicyConfig.crypto_vda_default.cess_rate),
  effectiveRate: Number(taxPolicyConfig.crypto_vda_default.effective_rate),
  allowLossSetoff: Boolean(taxPolicyConfig.crypto_vda_default.allow_loss_setoff),
};

const POST_BUDGET_2024_CAP_GAINS: Pick<TaxRuleSet, "equity" | "bullion" | "bondsListed" | "cryptoVda"> = {
  equity: {
    ltcgThresholdDays: Number(taxPolicyConfig.post_2024_cap_gains.equity.holding_threshold_days),
    stcgRate: Number(taxPolicyConfig.post_2024_cap_gains.equity.stcg_rate),
    ltcgRate: Number(taxPolicyConfig.post_2024_cap_gains.equity.ltcg_rate),
    ltcgExemptionLimit: Number(taxPolicyConfig.post_2024_cap_gains.equity.ltcg_exemption_limit),
  },
  bullion: {
    ltcgThresholdDays: Number(taxPolicyConfig.post_2024_cap_gains.bullion.holding_threshold_days),
    ltcgRate: Number(taxPolicyConfig.post_2024_cap_gains.bullion.ltcg_rate),
  },
  bondsListed: {
    ltcgThresholdDays: Number(taxPolicyConfig.post_2024_cap_gains.bonds_listed.holding_threshold_days),
    ltcgRate: Number(taxPolicyConfig.post_2024_cap_gains.bonds_listed.ltcg_rate),
  },
  cryptoVda: CRYPTO_VDA_DEFAULT,
};

type PolicyAyEntry = {
  assessment_year: string;
  financial_year: string;
  label: string;
  short_label: string;
  version: string;
  statute_reference: string;
  statute_reference_display?: string;
  effective_date: string;
  statutory_verification_status?: "VERIFIED_ENACTED" | "PENDING_EXTERNAL_CA_REVIEW" | "PROJECTED_CARRY_FORWARD";
  is_advisory_only?: boolean;
  official_source_urls?: string[];
  use_post_2024_cap_gains?: boolean;
  equity?: {
    holding_threshold_days: number;
    stcg_rate: string;
    ltcg_rate: string;
    ltcg_exemption_limit: string;
  };
  bullion?: { holding_threshold_days: number; ltcg_rate: string };
  bonds_listed?: { holding_threshold_days: number; ltcg_rate: string };
  new_regime_ref?: "budget_2025_new_regime" | "budget_2026_new_regime";
  new_regime?: RawRegimePolicy;
};

function buildStatutoryPreset(entry: PolicyAyEntry): TaxYearPreset {
  const newRegimeRaw = entry.new_regime_ref
    ? (taxPolicyConfig[entry.new_regime_ref] as RawRegimePolicy)
    : (entry.new_regime as RawRegimePolicy);

  const capGains: Pick<TaxRuleSet, "equity" | "bullion" | "bondsListed" | "cryptoVda"> =
    entry.use_post_2024_cap_gains
      ? POST_BUDGET_2024_CAP_GAINS
      : {
          equity: {
            ltcgThresholdDays: Number(entry.equity!.holding_threshold_days),
            stcgRate: Number(entry.equity!.stcg_rate),
            ltcgRate: Number(entry.equity!.ltcg_rate),
            ltcgExemptionLimit: Number(entry.equity!.ltcg_exemption_limit),
          },
          bullion: {
            ltcgThresholdDays: Number(entry.bullion!.holding_threshold_days),
            ltcgRate: Number(entry.bullion!.ltcg_rate),
          },
          bondsListed: {
            ltcgThresholdDays: Number(entry.bonds_listed!.holding_threshold_days),
            ltcgRate: Number(entry.bonds_listed!.ltcg_rate),
          },
          cryptoVda: CRYPTO_VDA_DEFAULT,
        };

  return {
    assessmentYear: entry.assessment_year,
    financialYear: entry.financial_year,
    label: entry.label,
    shortLabel: entry.short_label,
    rulesVersion: entry.version,
    statuteReference: entry.statute_reference_display ?? entry.statute_reference,
    effectiveFrom: entry.effective_date,
    statutoryVerificationStatus: entry.statutory_verification_status ?? "PENDING_EXTERNAL_CA_REVIEW",
    isAdvisoryOnly: entry.is_advisory_only ?? true,
    officialSourceUrls: entry.official_source_urls ?? [],
    rules: {
      ...capGains,
      debtMutualFunds: {
        taxTreatment: String(taxPolicyConfig.post_2024_cap_gains.debt_mutual_funds.tax_treatment || "SLAB_RATE"),
      },
      fnoDerivatives: {
        taxTreatment: String(taxPolicyConfig.post_2024_cap_gains.fno_derivatives.tax_treatment || "SLAB_RATE"),
      },
      newRegime: decodeRegimePolicy(newRegimeRaw),
      oldRegime: OLD_REGIME_STANDARD,
    },
  };
}

export const STATUTORY_TAX_PRESETS: Record<string, TaxYearPreset> = Object.fromEntries(
  Object.entries(taxPolicyConfig.assessment_years as unknown as Record<string, PolicyAyEntry>).map(([ay, entry]) => [
    ay,
    buildStatutoryPreset(entry),
  ])
);

export const LATEST_STATUTORY_AY = taxPolicyConfig.latest_statutory_ay;

/**
 * Normalizes strings like "2026-27", "2026-2027", or "AY 2026-27" into "2026-2027".
 */
export function normalizeAssessmentYear(
  raw?: string | null,
  options?: { strict?: boolean }
): string {
  if (!raw || !raw.trim()) return getCurrentIndianAssessmentYear();
  const cleaned = raw.replace(/^(AY|FY)\s*/i, "").trim();
  const shortMatch = cleaned.match(/^(\d{4})-(\d{2})$/);
  if (shortMatch) {
    const startYear = parseInt(shortMatch[1], 10);
    const endShort = parseInt(shortMatch[2], 10);
    if (startYear >= 2000 && startYear <= 2100 && (startYear + 1) % 100 === endShort) {
      return `${startYear}-${startYear + 1}`;
    }
    if (options?.strict) {
      throw new Error(`Invalid assessment year "${raw}": suffix must follow start year.`);
    }
    return getCurrentIndianAssessmentYear();
  }
  const fullMatch = cleaned.match(/^(\d{4})-(\d{4})$/);
  if (fullMatch) {
    const startYear = parseInt(fullMatch[1], 10);
    const endYear = parseInt(fullMatch[2], 10);
    if (startYear >= 2000 && startYear <= 2100 && endYear === startYear + 1) {
      return `${startYear}-${endYear}`;
    }
    if (options?.strict) {
      throw new Error(`Invalid assessment year "${raw}": expected consecutive years.`);
    }
    return getCurrentIndianAssessmentYear();
  }
  if (options?.strict) {
    throw new Error(`Unsupported assessment year format: "${raw}".`);
  }
  return getCurrentIndianAssessmentYear();
}

/**
 * Returns the current Indian Assessment Year based on the April-March fiscal calendar.
 */
export function getCurrentIndianAssessmentYear(now: Date = new Date()): string {
  const istDateStr = getLocalDateString(now, "Asia/Kolkata");
  const year = Number(istDateStr.slice(0, 4));
  const month = Number(istDateStr.slice(5, 7));
  const fyStart = month >= 4 ? year : year - 1;
  const ayStart = fyStart + 1;
  return `${ayStart}-${ayStart + 1}`;
}

/**
 * Returns inclusive YYYY-MM-DD fiscal year window corresponding to an Assessment Year.
 */
export function getFiscalYearDateRange(assessmentYear: string): {
  financialYear: string;
  start: string;
  end: string;
} {
  const ayStart = parseInt(normalizeAssessmentYear(assessmentYear).slice(0, 4), 10);
  const fyStart = ayStart - 1;
  return {
    financialYear: `${fyStart}-${ayStart}`,
    start: `${fyStart}-04-01`,
    end: `${ayStart}-03-31`,
  };
}

function mergeRegimeRules(
  base: TaxRegimeRules,
  override?: Partial<TaxRegimeRules>
): TaxRegimeRules {
  return {
    ...base,
    ...override,
    slabs: (override?.slabs ?? base.slabs).map((s) => ({ ...s })),
  };
}

export function mergeTaxRules(base: TaxRuleSet, override?: TaxRuleOverride | null): TaxRuleSet {
  const cryptoMerged = { ...base.cryptoVda, ...override?.cryptoVda };
  if (
    override?.cryptoVda &&
    (override.cryptoVda.flatRate !== undefined || override.cryptoVda.cessRate !== undefined) &&
    override.cryptoVda.effectiveRate === undefined
  ) {
    cryptoMerged.effectiveRate = Number(
      (cryptoMerged.flatRate * (1 + cryptoMerged.cessRate)).toFixed(4)
    );
  }

  return {
    equity: { ...base.equity, ...override?.equity },
    bullion: { ...base.bullion, ...override?.bullion },
    bondsListed: { ...base.bondsListed, ...override?.bondsListed },
    cryptoVda: cryptoMerged,
    debtMutualFunds: base.debtMutualFunds ? { ...base.debtMutualFunds } : undefined,
    fnoDerivatives: base.fnoDerivatives ? { ...base.fnoDerivatives } : undefined,
    newRegime: mergeRegimeRules(base.newRegime, override?.newRegime),
    oldRegime: mergeRegimeRules(base.oldRegime, override?.oldRegime),
  };
}

/**
 * Resolves the active statutory or carried-forward preset for any Assessment Year,
 * merging optional user-customized overrides on top.
 */
export function resolveTaxYearPreset(
  assessmentYear?: string | null,
  customOverride?: TaxRuleOverride | null
): TaxYearPreset & { isCustomized: boolean } {
  const normalizedAy = normalizeAssessmentYear(assessmentYear);
  const direct = STATUTORY_TAX_PRESETS[normalizedAy];

  let basePreset: TaxYearPreset;
  if (direct) {
    basePreset = direct;
  } else {
    const ayStart = parseInt(normalizedAy.slice(0, 4), 10);
    const template =
      ayStart < 2024 ? STATUTORY_TAX_PRESETS["2024-2025"] : STATUTORY_TAX_PRESETS[LATEST_STATUTORY_AY];
    const fyStart = ayStart - 1;
    const fyShort = `${fyStart}–${String(ayStart).slice(-2)}`;
    const ayShort = `${ayStart}–${String(ayStart + 1).slice(-2)}`;

    basePreset = {
      assessmentYear: normalizedAy,
      financialYear: `${fyStart}-${ayStart}`,
      label: `Tax Year ${fyShort} (AY ${ayShort})`,
      shortLabel: `FY ${String(fyStart).slice(-2)}–${String(ayStart).slice(-2)}`,
      rulesVersion: `${template.rulesVersion} (Auto-carried forward, editable)`,
      statuteReference: template.statuteReference,
      effectiveFrom: `${fyStart}-04-01`,
      isProjected: true,
      statutoryVerificationStatus: "PROJECTED_CARRY_FORWARD",
      isAdvisoryOnly: true,
      officialSourceUrls: template.officialSourceUrls ?? [],
      rules: template.rules,
    };
  }

  const isCustomized = Boolean(customOverride && Object.keys(customOverride).length > 0);
  return {
    ...basePreset,
    label: customOverride?.label?.trim() || basePreset.label,
    statuteReference: customOverride?.statuteReference?.trim() || basePreset.statuteReference,
    rulesVersion: customOverride?.rulesVersion?.trim()
      ? customOverride.rulesVersion.trim()
      : isCustomized
      ? `${basePreset.rulesVersion} + Auto-Updated`
      : basePreset.rulesVersion,
    rules: mergeTaxRules(basePreset.rules, customOverride),
    isCustomized,
  };
}

/**
 * Resolves ONLY the active current Indian fiscal/assessment year preset (auto-rolling over every April 1).
 */
export function getCurrentTaxYearPreset(
  customOverride?: TaxRuleOverride | null,
  now: Date = new Date()
): TaxYearPreset & { isCustomized: boolean } {
  return resolveTaxYearPreset(getCurrentIndianAssessmentYear(now), customOverride);
}

/**
 * Computes progressive income tax across ordered slab brackets.
 */
export function calculateProgressiveSlabTax(taxableIncome: number, slabs: TaxSlab[]): number {
  if (taxableIncome <= 0 || !slabs.length) return 0;

  let totalTax = 0;
  let prevCap = 0;

  for (const slab of slabs) {
    if (taxableIncome <= prevCap) break;
    const upper = slab.upTo === null ? Infinity : slab.upTo;
    totalTax += Math.max(0, Math.min(taxableIncome, upper) - prevCap) * slab.rate;
    if (slab.upTo === null) break;
    prevCap = slab.upTo;
  }

  return roundMoney(totalTax);
}

// ---------------------------------------------------------------------------
// Surcharge + Marginal Relief Engine (with Statutory 15% Equity 111A/112A Cap)
// ---------------------------------------------------------------------------

export interface SurchargeTier {
  minIncome: number;
  maxIncome: number | null;
  oldRegimeRate: number;
  newRegimeRate: number;
  equity111a112aRate: number;
}

export const SURCHARGE_TIERS: SurchargeTier[] = [
  { minIncome: 0, maxIncome: 5_000_000, oldRegimeRate: 0, newRegimeRate: 0, equity111a112aRate: 0 },
  { minIncome: 5_000_000, maxIncome: 10_000_000, oldRegimeRate: 0.1, newRegimeRate: 0.1, equity111a112aRate: 0.1 },
  { minIncome: 10_000_000, maxIncome: 20_000_000, oldRegimeRate: 0.15, newRegimeRate: 0.15, equity111a112aRate: 0.15 },
  { minIncome: 20_000_000, maxIncome: 50_000_000, oldRegimeRate: 0.25, newRegimeRate: 0.25, equity111a112aRate: 0.15 },
  { minIncome: 50_000_000, maxIncome: null, oldRegimeRate: 0.37, newRegimeRate: 0.25, equity111a112aRate: 0.15 },
];

export interface SurchargeCalculationInput {
  taxableIncome: number;
  normalIncome?: number;
  equityStcgIncome?: number;
  equityLtcgTaxable?: number;
  baseTax?: number;
  equityStcgTax?: number;
  equityLtcgTax?: number;
  isNewRegime?: boolean;
  assessmentYear?: string | null;
  slabs?: TaxSlab[];
  customOverride?: TaxRuleOverride | null;
}

export interface SurchargeCalculationResult {
  totalIncome: number;
  normalIncome: number;
  equitySpecialIncome: number;
  normalTax: number;
  equitySpecialTax: number;
  normalSurchargeRate: number;
  equitySurchargeRate: number;
  nominalSurcharge: number;
  surchargeMarginalRelief: number;
  surcharge: number;
  cess: number;
  totalTaxWithSurchargeAndCess: number;
  capApplied: boolean;
}

export function calculateSurchargeWithMarginalRelief(
  input: SurchargeCalculationInput
): SurchargeCalculationResult {
  const isNewRegime = input.isNewRegime ?? true;
  const preset = resolveTaxYearPreset(input.assessmentYear, input.customOverride);
  const regimeCfg = isNewRegime ? preset.rules.newRegime : preset.rules.oldRegime;
  const activeSlabs = input.slabs ?? regimeCfg.slabs;
  const eqRules = preset.rules.equity;

  const stcgInc = Math.max(0, input.equityStcgIncome ?? 0);
  const ltcgInc = Math.max(0, input.equityLtcgTaxable ?? 0);
  const specialInc = stcgInc + ltcgInc;

  const normInc =
    input.normalIncome !== undefined
      ? Math.max(0, input.normalIncome)
      : Math.max(0, Math.max(0, input.taxableIncome) - specialInc);
  const totalIncome = input.normalIncome !== undefined ? normInc + specialInc : Math.max(0, input.taxableIncome);

  const stcgTaxVal =
    input.equityStcgTax !== undefined ? Math.max(0, input.equityStcgTax) : stcgInc * eqRules.stcgRate;
  const ltcgTaxVal =
    input.equityLtcgTax !== undefined ? Math.max(0, input.equityLtcgTax) : ltcgInc * eqRules.ltcgRate;
  const specialTax = stcgTaxVal + ltcgTaxVal;

  const totalBaseTax =
    input.baseTax !== undefined
      ? Math.max(0, input.baseTax)
      : calculateProgressiveSlabTax(normInc, activeSlabs) + specialTax;
  const normalTax = Math.max(0, totalBaseTax - specialTax);

  const C50L = 5_000_000;
  const C1CR = 10_000_000;
  const C2CR = 20_000_000;
  const C5CR = 50_000_000;

  if (totalIncome <= C50L) {
    const cess = roundMoney(totalBaseTax * 0.04);
    return {
      totalIncome: roundMoney(totalIncome),
      normalIncome: roundMoney(normInc),
      equitySpecialIncome: roundMoney(specialInc),
      normalTax: roundMoney(normalTax),
      equitySpecialTax: roundMoney(specialTax),
      normalSurchargeRate: 0,
      equitySurchargeRate: 0,
      nominalSurcharge: 0,
      surchargeMarginalRelief: 0,
      surcharge: 0,
      cess,
      totalTaxWithSurchargeAndCess: roundMoney(totalBaseTax + cess),
      capApplied: false,
    };
  }

  let normalRate = 0;
  let equityRate = 0;

  if (totalIncome <= C1CR) {
    normalRate = 0.1;
    equityRate = 0.1;
  } else if (totalIncome <= C2CR) {
    normalRate = 0.15;
    equityRate = 0.15;
  } else if (totalIncome <= C5CR) {
    equityRate = 0.15;
    normalRate = normInc > C2CR ? 0.25 : 0.15;
  } else {
    equityRate = 0.15;
    if (normInc <= C2CR) {
      normalRate = 0.15;
    } else if (normInc <= C5CR) {
      normalRate = 0.25;
    } else {
      normalRate = isNewRegime ? 0.25 : 0.37;
    }
  }

  const nominalSurcharge = normalTax * normalRate + specialTax * equityRate;
  const totalUnderNominal = totalBaseTax + nominalSurcharge;

  const computeTaxAtThreshold = (threshold: number): number => {
    let rem = totalIncome - threshold;
    const redLtcg = Math.min(ltcgInc, rem);
    rem -= redLtcg;
    const redStcg = Math.min(stcgInc, rem);
    rem -= redStcg;
    const normAtT = Math.max(0, normInc - rem);
    const stcgTaxAtT =
      input.equityStcgTax !== undefined
        ? stcgInc > 0
          ? stcgTaxVal * ((stcgInc - redStcg) / stcgInc)
          : 0
        : (stcgInc - redStcg) * eqRules.stcgRate;
    const ltcgTaxAtT =
      input.equityLtcgTax !== undefined
        ? ltcgInc > 0
          ? ltcgTaxVal * ((ltcgInc - redLtcg) / ltcgInc)
          : 0
        : (ltcgInc - redLtcg) * eqRules.ltcgRate;
    return calculateProgressiveSlabTax(normAtT, activeSlabs) + stcgTaxAtT + ltcgTaxAtT;
  };

  let maxPayable: number | null = null;
  if (totalIncome <= C1CR) {
    maxPayable = computeTaxAtThreshold(C50L) + (totalIncome - C50L);
  } else if (totalIncome <= C2CR) {
    maxPayable = computeTaxAtThreshold(C1CR) * 1.1 + (totalIncome - C1CR);
  } else if (normInc > C2CR && normInc <= C5CR) {
    maxPayable =
      calculateProgressiveSlabTax(C2CR, activeSlabs) * 1.15 + specialTax * 1.15 + (normInc - C2CR);
  } else if (normInc > C5CR && !isNewRegime) {
    maxPayable =
      calculateProgressiveSlabTax(C5CR, activeSlabs) * 1.25 + specialTax * 1.15 + (normInc - C5CR);
  }

  let surchargeRelief = 0;
  let finalSurcharge = nominalSurcharge;
  if (maxPayable !== null && totalUnderNominal > maxPayable) {
    surchargeRelief = totalUnderNominal - maxPayable;
    finalSurcharge = Math.max(0, nominalSurcharge - surchargeRelief);
  }

  const finalSurchargeQ = roundMoney(finalSurcharge);
  const reliefQ = roundMoney(surchargeRelief);
  const cessQ = roundMoney((totalBaseTax + finalSurchargeQ) * 0.04);
  const totalTaxQ = roundMoney(totalBaseTax + finalSurchargeQ + cessQ);

  return {
    totalIncome: roundMoney(totalIncome),
    normalIncome: roundMoney(normInc),
    equitySpecialIncome: roundMoney(specialInc),
    normalTax: roundMoney(normalTax),
    equitySpecialTax: roundMoney(specialTax),
    normalSurchargeRate: normalRate,
    equitySurchargeRate: equityRate,
    nominalSurcharge: roundMoney(nominalSurcharge),
    surchargeMarginalRelief: reliefQ,
    surcharge: finalSurchargeQ,
    cess: cessQ,
    totalTaxWithSurchargeAndCess: totalTaxQ,
    capApplied: totalIncome > C2CR && (specialTax > 0 || normInc <= C2CR),
  };
}

// ---------------------------------------------------------------------------
// Advance Tax Quarterly Schedule (Sec 234C)
// ---------------------------------------------------------------------------

export type AdvanceTaxQuarterKey = "Q1" | "Q2" | "Q3" | "Q4";

export const ADVANCE_TAX_INSTALLMENTS: ReadonlyArray<{
  quarter: AdvanceTaxQuarterKey;
  dueLabel: string;
  cumulativePct: number;
  safeHarborPct: number;
  interestMonths: number;
}> = [
  { quarter: "Q1", dueLabel: "Jun 15", cumulativePct: 0.15, safeHarborPct: 0.12, interestMonths: 3 },
  { quarter: "Q2", dueLabel: "Sep 15", cumulativePct: 0.45, safeHarborPct: 0.36, interestMonths: 3 },
  { quarter: "Q3", dueLabel: "Dec 15", cumulativePct: 0.75, safeHarborPct: 0.75, interestMonths: 3 },
  { quarter: "Q4", dueLabel: "Mar 15", cumulativePct: 1.0, safeHarborPct: 1.0, interestMonths: 1 },
];

export interface AdvanceTaxScheduleInput {
  netTaxPayable: number;
  tdsTcsPaid?: number;
  advanceTaxPaidByQuarter?: Partial<Record<AdvanceTaxQuarterKey, number>>;
  isCumulativePaid?: boolean;
  capitalGainsTaxByQuarter?: Partial<Record<AdvanceTaxQuarterKey | "POST_Q4", number>>;
  assessmentYear?: string | null;
  applySafeHarbor?: boolean;
}

export interface AdvanceTaxQuarterRow {
  quarter: AdvanceTaxQuarterKey;
  dueDate: string;
  cumulativePercent: number;
  quarterTaxBase: number;
  cumulativeRequired: number;
  installmentRequired: number;
  paidInQuarter: number;
  cumulativePaid: number;
  shortfall: number;
  interestMonths: number;
  interest234c: number;
}

export interface AdvanceTaxScheduleResult {
  assessmentYear: string;
  financialYear: string;
  grossTaxLiability: number;
  tdsTcsPaid: number;
  netTaxPayable: number;
  isAdvanceTaxApplicable: boolean;
  minimumThreshold: number;
  totalInterest234c: number;
  quarters: AdvanceTaxQuarterRow[];
  capitalGainsExemptionNote: string;
}

export function calculateAdvanceTaxSchedule(
  input: AdvanceTaxScheduleInput
): AdvanceTaxScheduleResult {
  const preset = resolveTaxYearPreset(input.assessmentYear);
  const fyStartYr = parseInt(preset.financialYear.slice(0, 4), 10);

  const grossTax = Math.max(0, input.netTaxPayable);
  const tdsTcs = Math.max(0, input.tdsTcsPaid ?? 0);
  const netPayable = Math.max(0, grossTax - tdsTcs);
  const isApplicable = netPayable >= 10_000;

  const cg = input.capitalGainsTaxByQuarter ?? {};
  const cgQ1 = Math.max(0, cg.Q1 ?? 0);
  const cgQ2 = Math.max(0, cg.Q2 ?? 0);
  const cgQ3 = Math.max(0, cg.Q3 ?? 0);
  const cgQ4 = Math.max(0, cg.Q4 ?? 0);
  const cgPostQ4 = Math.max(0, cg.POST_Q4 ?? 0);
  const totalCgTax = Math.min(netPayable, cgQ1 + cgQ2 + cgQ3 + cgQ4 + cgPostQ4);
  const nonCgTax = Math.max(0, netPayable - totalCgTax);
  const cgList: Record<AdvanceTaxQuarterKey, number> = {
    Q1: cgQ1,
    Q2: cgQ2,
    Q3: cgQ3,
    Q4: cgQ4,
  };

  const dueDates: Record<AdvanceTaxQuarterKey, string> = {
    Q1: `${fyStartYr}-06-15`,
    Q2: `${fyStartYr}-09-15`,
    Q3: `${fyStartYr}-12-15`,
    Q4: `${fyStartYr + 1}-03-15`,
  };

  const paid = input.advanceTaxPaidByQuarter ?? {};
  const isCumulative = Boolean(input.isCumulativePaid);
  const applySafeHarbor = Boolean(input.applySafeHarbor);

  let cumPaid = 0;
  let prevCumPaid = 0;
  let cumCg = 0;
  let prevCumReq = 0;
  let total234c = 0;

  const quarters: AdvanceTaxQuarterRow[] = ADVANCE_TAX_INSTALLMENTS.map((spec) => {
    cumCg = Math.min(totalCgTax, cumCg + cgList[spec.quarter]);
    const quarterTaxBase = nonCgTax + cumCg;
    const statutoryCumReq = isApplicable ? roundMoney(quarterTaxBase * spec.cumulativePct) : 0;
    const installmentReq = Math.max(0, roundMoney(statutoryCumReq - prevCumReq));
    prevCumReq = statutoryCumReq;

    const rawPaid = Math.max(0, paid[spec.quarter] ?? 0);
    let paidInQ = 0;
    if (isCumulative) {
      cumPaid = rawPaid;
      paidInQ = Math.max(0, roundMoney(cumPaid - prevCumPaid));
      prevCumPaid = cumPaid;
    } else {
      paidInQ = rawPaid;
      cumPaid = roundMoney(cumPaid + paidInQ);
    }

    let shortfall = 0;
    let interest = 0;
    if (isApplicable) {
      const threshold = applySafeHarbor ? quarterTaxBase * spec.safeHarborPct : statutoryCumReq;
      if (cumPaid < threshold) {
        shortfall = Math.max(0, roundMoney(statutoryCumReq - cumPaid));
        interest = roundMoney(shortfall * 0.01 * spec.interestMonths);
        total234c = roundMoney(total234c + interest);
      }
    }

    return {
      quarter: spec.quarter,
      dueDate: dueDates[spec.quarter],
      cumulativePercent: spec.cumulativePct * 100,
      quarterTaxBase: roundMoney(quarterTaxBase),
      cumulativeRequired: statutoryCumReq,
      installmentRequired: installmentReq,
      paidInQuarter: roundMoney(paidInQ),
      cumulativePaid: roundMoney(cumPaid),
      shortfall,
      interestMonths: shortfall > 0 ? spec.interestMonths : 0,
      interest234c: interest,
    };
  });

  return {
    assessmentYear: preset.assessmentYear,
    financialYear: preset.financialYear,
    grossTaxLiability: roundMoney(grossTax),
    tdsTcsPaid: roundMoney(tdsTcs),
    netTaxPayable: roundMoney(netPayable),
    isAdvanceTaxApplicable: isApplicable,
    minimumThreshold: 10_000,
    totalInterest234c: roundMoney(total234c),
    quarters,
    capitalGainsExemptionNote:
      "Under the proviso to Section 234C(1), capital gains realized in a later quarter are exempt from prior-quarter advance tax shortfall interest, provided the tax due on those gains is paid in remaining installments (or by March 31 for post-March 15 gains).",
  };
}

// ---------------------------------------------------------------------------
// Tax-Gain Harvesting Optimizer (Sec 112A ₹1.25L Annual Exemption)
// ---------------------------------------------------------------------------

export interface TaxGainHarvestingHoldingInput {
  id?: string;
  symbol?: string;
  name?: string;
  assetClass?: string;
  asset_class?: string;
  buyDate?: string;
  buy_date?: string;
  holdingDays?: number;
  holding_days?: number;
  investedAmount?: number;
  invested_amount?: number;
  currentValue?: number;
  current_value?: number;
  quantity?: number;
  units?: number;
  currentPrice?: number;
  current_price?: number;
  ltp?: number;
  currentNav?: number;
  current_nav?: number;
  equityAllocationPct?: number;
  equity_allocation_pct?: number;
  classificationSource?: string;
  classification_source?: string;
  serverVerified?: boolean;
  server_verified?: boolean;
  isUserDeclared?: boolean;
  is_user_declared?: boolean;
  verifiedBy?: string;
  verified_by?: string;
  sourceReference?: string;
  source_reference?: string;
  amfiCode?: string;
  amfi_code?: string;
  classificationDate?: string;
  classification_date?: string;
}

const UNTRUSTED_MF_VERIFIERS = new Set(["user", "client", "self", "manual", "browser"]);
const PLACEHOLDER_MF_REFS = new Set(["", "unknown", "n/a", "na", "none", "null", "undefined", "-", "0", "000000"]);
const AMFI_CODE_REGEX = /^\d{5,7}$/;

function isVerifiedHarvestingMfProvenance(h: TaxGainHarvestingHoldingInput, refTimeMs: number): boolean {
  const verifiedBy = String(h.verifiedBy ?? h.verified_by ?? "").trim().toLowerCase();
  if (
    h.serverVerified === false ||
    h.server_verified === false ||
    h.isUserDeclared === true ||
    h.is_user_declared === true ||
    (verifiedBy && UNTRUSTED_MF_VERIFIERS.has(verifiedBy))
  ) {
    return false;
  }
  const rawSource = String(h.classificationSource ?? h.classification_source ?? "").trim().toUpperCase();
  if (rawSource !== "AMFI_VERIFIED" && rawSource !== "RTA_VERIFIED") {
    return false;
  }
  const srcRef = String(
    h.sourceReference ?? h.source_reference ?? (rawSource === "AMFI_VERIFIED" ? (h.amfiCode ?? h.amfi_code ?? "") : "")
  ).trim();
  if (PLACEHOLDER_MF_REFS.has(srcRef.toLowerCase())) {
    return false;
  }
  if (rawSource === "AMFI_VERIFIED" && !AMFI_CODE_REGEX.test(srcRef)) {
    return false;
  }
  const clsDateStr = h.classificationDate ?? h.classification_date;
  if (!clsDateStr) return false;
  const clsTimeMs = Date.parse(`${String(clsDateStr).slice(0, 10)}T00:00:00Z`);
  if (!Number.isFinite(clsTimeMs) || !Number.isFinite(refTimeMs)) return false;
  const ageDays = Math.floor((refTimeMs - clsTimeMs) / 86_400_000);
  return ageDays >= -1 && ageDays <= 365;
}

export interface TaxGainHarvestingOpportunity {
  id: string;
  symbol: string;
  assetClass: string;
  holdingDays: number;
  investedAmount: number;
  currentValue: number;
  unrealizedGain: number;
  unitsAvailable: number | null;
  unitsToHarvest: number | null;
  sellValueToHarvest: number;
  gainToHarvest: number;
  newCostBasis: number;
  futureTaxSaved: number;
}

export interface TaxGainHarvestingResult {
  assessmentYear: string;
  ltcgExemptionLimit: number;
  realizedEquityLtcg: number;
  remainingLtcgExemption: number;
  tax_free_gain_harvestable: number;
  future_tax_saved: number;
  ltcgRatePercent: number;
  opportunities: TaxGainHarvestingOpportunity[];
}

export function analyzeTaxGainHarvesting(input: {
  unrealizedHoldings: TaxGainHarvestingHoldingInput[];
  realizedEquityLtcg?: number;
  assessmentYear?: string | null;
  customOverride?: TaxRuleOverride | null;
  referenceDate?: string;
}): TaxGainHarvestingResult {
  const preset = resolveTaxYearPreset(input.assessmentYear, input.customOverride);
  const eqRules = preset.rules.equity;
  const refDateStr = input.referenceDate ?? getLocalDateString(new Date(), "Asia/Kolkata");
  const refTime = Date.parse(`${refDateStr.slice(0, 10)}T00:00:00Z`);

  const realizedLtcg = Math.max(0, input.realizedEquityLtcg ?? 0);
  const remainingExemption = Math.max(0, eqRules.ltcgExemptionLimit - realizedLtcg);

  const candidates: Array<{
    id: string;
    symbol: string;
    assetClass: string;
    holdingDays: number;
    investedAmount: number;
    currentValue: number;
    unrealizedGain: number;
    units: number;
    currentPrice: number;
  }> = [];

  for (const h of input.unrealizedHoldings ?? []) {
    const inv = h.investedAmount ?? h.invested_amount ?? 0;
    const cur = h.currentValue ?? h.current_value ?? 0;
    if (cur <= inv || inv <= 0) continue;

    const asset = (h.assetClass ?? h.asset_class ?? "equity").trim().toLowerCase();
    if (!["equity", "stock", "equity_mf", "equity_etf", "hybrid_mf"].includes(asset)) continue;
    if (asset === "hybrid_mf") {
      const eqPct = h.equityAllocationPct ?? h.equity_allocation_pct;
      if (eqPct === undefined || eqPct < 65) continue;
    }
    const hasProvenanceMetadata =
      h.classificationSource !== undefined ||
      h.classification_source !== undefined ||
      h.serverVerified !== undefined ||
      h.server_verified !== undefined ||
      h.isUserDeclared !== undefined ||
      h.is_user_declared !== undefined ||
      h.verifiedBy !== undefined ||
      h.verified_by !== undefined;
    if (["equity_mf", "equity_etf", "hybrid_mf"].includes(asset) && hasProvenanceMetadata) {
      if (!isVerifiedHarvestingMfProvenance(h, refTime)) continue;
    }

    let holdingDays = h.holdingDays ?? h.holding_days;
    const buyDate = h.buyDate ?? h.buy_date;
    if (buyDate) {
      const buyTime = Date.parse(`${buyDate.slice(0, 10)}T00:00:00Z`);
      if (!Number.isNaN(buyTime) && !Number.isNaN(refTime)) {
        if (refTime < buyTime) continue;
        holdingDays = Math.floor((refTime - buyTime) / 86_400_000);
      }
    }
    if (holdingDays === undefined || holdingDays < eqRules.ltcgThresholdDays) continue;

    const units = h.quantity ?? h.units ?? 0;
    let currentPrice = h.currentPrice ?? h.current_price ?? h.ltp ?? h.currentNav ?? h.current_nav ?? 0;
    if (units > 0 && currentPrice <= 0) {
      currentPrice = cur / units;
    }

    candidates.push({
      id: String(h.id ?? h.symbol ?? "holding"),
      symbol: String(h.symbol ?? h.name ?? "Asset"),
      assetClass: h.assetClass ?? h.asset_class ?? "equity",
      holdingDays,
      investedAmount: inv,
      currentValue: cur,
      unrealizedGain: cur - inv,
      units,
      currentPrice,
    });
  }

  candidates.sort((a, b) => b.unrealizedGain - a.unrealizedGain);

  let budget = remainingExemption;
  let totalHarvested = 0;
  const opportunities: TaxGainHarvestingOpportunity[] = [];

  for (const c of candidates) {
    if (budget <= 0) break;
    const fraction = Math.min(1, budget / c.unrealizedGain);
    let unitsToHarvest: number | null = null;
    let gainHarvested = 0;
    let sellValue = 0;

    if (c.units > 0) {
      const gainPerUnit = c.unrealizedGain / c.units;
      const rawUnits = gainPerUnit > 0 ? Math.min(c.units, budget / gainPerUnit) : 0;
      unitsToHarvest = Math.min(c.units, Math.round(rawUnits * 10000) / 10000);
      gainHarvested = Math.min(budget, roundMoney(unitsToHarvest * gainPerUnit));
      sellValue = roundMoney(unitsToHarvest * c.currentPrice);
    } else {
      gainHarvested = Math.min(budget, roundMoney(c.unrealizedGain * fraction));
      sellValue = roundMoney(c.currentValue * fraction);
    }

    if (gainHarvested <= 0) continue;
    const futureTaxSaved = roundMoney(gainHarvested * eqRules.ltcgRate);
    budget = Math.max(0, roundMoney(budget - gainHarvested));
    totalHarvested = roundMoney(totalHarvested + gainHarvested);

    opportunities.push({
      id: c.id,
      symbol: c.symbol,
      assetClass: c.assetClass,
      holdingDays: c.holdingDays,
      investedAmount: roundMoney(c.investedAmount),
      currentValue: roundMoney(c.currentValue),
      unrealizedGain: roundMoney(c.unrealizedGain),
      unitsAvailable: c.units > 0 ? Math.round(c.units * 10000) / 10000 : null,
      unitsToHarvest,
      sellValueToHarvest: sellValue,
      gainToHarvest: gainHarvested,
      newCostBasis: sellValue,
      futureTaxSaved,
    });
  }

  return {
    assessmentYear: preset.assessmentYear,
    ltcgExemptionLimit: roundMoney(eqRules.ltcgExemptionLimit),
    realizedEquityLtcg: roundMoney(realizedLtcg),
    remainingLtcgExemption: roundMoney(remainingExemption),
    tax_free_gain_harvestable: roundMoney(totalHarvested),
    future_tax_saved: roundMoney(totalHarvested * eqRules.ltcgRate),
    ltcgRatePercent: roundMoney(eqRules.ltcgRate * 100),
    opportunities,
  };
}

// ---------------------------------------------------------------------------
// Old vs New Regime Breakeven Deduction Solver
// ---------------------------------------------------------------------------

export interface RegimeBreakevenResult {
  assessmentYear: string;
  grossIncome: number;
  newRegimeTax: number;
  oldRegimeMinDeductionTax: number;
  status: "SOLVED" | "NEW_ALWAYS_BETTER" | "OLD_ALWAYS_BETTER" | "EQUAL";
  breakeven_total_deductions: number | null;
  additional_deductions_above_standard: number | null;
  tie_at_zero_tax_deductions?: number;
}

export function solveRegimeBreakevenDeductions(input: {
  grossIncome: number;
  assessmentYear?: string | null;
  nps80ccd2?: number;
  customOverride?: TaxRuleOverride | null;
  maxDeductions?: number;
}): RegimeBreakevenResult {
  const preset = resolveTaxYearPreset(input.assessmentYear, input.customOverride);
  const gross = Math.max(0, input.grossIncome);
  const corpNps = Math.max(0, input.nps80ccd2 ?? 0);
  const newCfg = preset.rules.newRegime;
  const oldCfg = preset.rules.oldRegime;

  if (gross <= 0) {
    return {
      assessmentYear: preset.assessmentYear,
      grossIncome: 0,
      newRegimeTax: 0,
      oldRegimeMinDeductionTax: 0,
      status: "EQUAL",
      breakeven_total_deductions: 0,
      additional_deductions_above_standard: 0,
    };
  }

  const computeTotalTax = (taxableIncome: number, cfg: TaxRegimeRules, isNew: boolean): number => {
    const baseTax = calculateProgressiveSlabTax(taxableIncome, cfg.slabs);
    let after87a = baseTax;
    if (taxableIncome <= cfg.rebate87aMaxIncome) {
      after87a = Math.max(0, baseTax - Math.min(baseTax, cfg.rebate87aMaxAmount));
    } else if (cfg.marginalRelief87a) {
      after87a = Math.min(baseTax, taxableIncome - cfg.rebate87aMaxIncome);
    }
    const sur = calculateSurchargeWithMarginalRelief({
      taxableIncome,
      normalIncome: taxableIncome,
      baseTax: after87a,
      isNewRegime: isNew,
      slabs: cfg.slabs,
      assessmentYear: preset.assessmentYear,
      customOverride: input.customOverride,
    });
    return roundMoney(after87a + sur.surcharge + sur.cess);
  };

  const newTaxable = Math.max(0, gross - newCfg.standardDeduction - corpNps);
  const newTax = computeTotalTax(newTaxable, newCfg, true);

  const minD = Math.min(gross, oldCfg.standardDeduction + corpNps);
  const oldTaxAtMin = computeTotalTax(Math.max(0, gross - minD), oldCfg, false);

  if (oldTaxAtMin < newTax) {
    return {
      assessmentYear: preset.assessmentYear,
      grossIncome: roundMoney(gross),
      newRegimeTax: newTax,
      oldRegimeMinDeductionTax: oldTaxAtMin,
      status: "OLD_ALWAYS_BETTER",
      breakeven_total_deductions: null,
      additional_deductions_above_standard: null,
    };
  }

  if (newTax === 0 && oldTaxAtMin === 0) {
    return {
      assessmentYear: preset.assessmentYear,
      grossIncome: roundMoney(gross),
      newRegimeTax: 0,
      oldRegimeMinDeductionTax: 0,
      status: "EQUAL",
      breakeven_total_deductions: roundMoney(minD),
      additional_deductions_above_standard: 0,
    };
  }

  if (newTax === 0 && oldTaxAtMin > 0) {
    const tieThreshold = Math.max(minD, gross - oldCfg.rebate87aMaxIncome);
    return {
      assessmentYear: preset.assessmentYear,
      grossIncome: roundMoney(gross),
      newRegimeTax: 0,
      oldRegimeMinDeductionTax: oldTaxAtMin,
      status: "NEW_ALWAYS_BETTER",
      breakeven_total_deductions: null,
      additional_deductions_above_standard: null,
      tie_at_zero_tax_deductions: roundMoney(tieThreshold),
    };
  }

  if (oldTaxAtMin === newTax) {
    return {
      assessmentYear: preset.assessmentYear,
      grossIncome: roundMoney(gross),
      newRegimeTax: newTax,
      oldRegimeMinDeductionTax: oldTaxAtMin,
      status: "SOLVED",
      breakeven_total_deductions: roundMoney(minD),
      additional_deductions_above_standard: roundMoney(Math.max(0, minD - oldCfg.standardDeduction)),
    };
  }

  let lo = minD;
  let hi = gross;
  for (let i = 0; i < 80; i++) {
    const mid = (lo + hi) / 2;
    const oldTaxMid = computeTotalTax(Math.max(0, gross - mid), oldCfg, false);
    if (oldTaxMid <= newTax) {
      hi = mid;
    } else {
      lo = mid;
    }
  }

  const solvedD = roundMoney(hi);
  if (input.maxDeductions !== undefined && solvedD > input.maxDeductions) {
    return {
      assessmentYear: preset.assessmentYear,
      grossIncome: roundMoney(gross),
      newRegimeTax: newTax,
      oldRegimeMinDeductionTax: oldTaxAtMin,
      status: "NEW_ALWAYS_BETTER",
      breakeven_total_deductions: null,
      additional_deductions_above_standard: null,
    };
  }

  return {
    assessmentYear: preset.assessmentYear,
    grossIncome: roundMoney(gross),
    newRegimeTax: newTax,
    oldRegimeMinDeductionTax: oldTaxAtMin,
    status: "SOLVED",
    breakeven_total_deductions: solvedD,
    additional_deductions_above_standard: roundMoney(Math.max(0, solvedD - oldCfg.standardDeduction)),
  };
}
