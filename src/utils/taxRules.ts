import { z } from "zod";
import { getLocalDateString } from "@/utils/monthUtils";
import taxPolicyConfig from "../../calculation_engine/config/tax_policy.json";

/**
 * Shared statutory Indian Income Tax policy presets and AY/FY validators.
 * Authoritative tax calculations (slabs, Sec 87A, surcharge + marginal relief,
 * Sec 234C advance tax, FIFO capital gains, tax-gain harvesting, and breakeven
 * solver) execute strictly in Python AFCE (`calculation_engine/modules/tax_engine.py`).
 */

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
