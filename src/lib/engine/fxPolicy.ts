/**
 * Shared USD/INR FX Policy Loader & Resolver (TypeScript).
 * Imports the single canonical config from calculation_engine/config/fx_policy.json
 * so TypeScript and Python engines enforce identical unavailable/staleness semantics.
 */

import fxPolicyConfig from "../../../calculation_engine/config/fx_policy.json";

export interface FxPolicyConfig {
  pair: string;
  fallback_policy: string;
  allow_hardcoded_fallback: boolean;
  hardcoded_fallback_rate: number | null;
  stale_threshold_hours: number;
  sources: {
    unavailable: string;
    explicit: string;
    live_verified: string;
  };
}

export const FX_POLICY: FxPolicyConfig = fxPolicyConfig as FxPolicyConfig;

export interface FxResolutionTS {
  rate: number | null;
  rateStr: string | null;
  available: boolean;
  source: string;
  timestamp: string | null;
  ageHours: number | null;
  isStale: boolean;
  fallbackPolicy: string;
  warning: string | null;
}

/**
 * Resolve USD/INR FX rate according to the shared fx_policy.json contract.
 * When no valid positive rate is supplied (or source is explicitly UNAVAILABLE),
 * marks FX as unavailable rather than substituting a stale hardcoded rate.
 */
export function resolveUsdInrFxTS(
  rawFx: unknown,
  rawSource?: unknown,
  rawTimestamp?: unknown,
  hasCrypto = false
): FxResolutionTS {
  const unavailableSource = FX_POLICY.sources?.unavailable || "UNAVAILABLE";
  const explicitSource = FX_POLICY.sources?.explicit || "EXPLICIT";
  const fallbackPolicy = FX_POLICY.fallback_policy || "UNAVAILABLE";
  const staleThresholdHours = Number(FX_POLICY.stale_threshold_hours || 24);

  const sourceStr =
    rawSource !== null && rawSource !== undefined && String(rawSource).trim() !== ""
      ? String(rawSource).trim()
      : "";

  const cleanedFx =
    typeof rawFx === "string"
      ? rawFx.trim().replace(/[,₹$€£]/g, "")
      : rawFx;
  const parsedRate =
    cleanedFx === null || cleanedFx === undefined || cleanedFx === "" || typeof cleanedFx === "boolean"
      ? NaN
      : Number(cleanedFx);

  const explicitlyUnavailable = sourceStr.toUpperCase() === unavailableSource.toUpperCase();

  if (explicitlyUnavailable || !Number.isFinite(parsedRate) || parsedRate <= 0) {
    const hardcoded = FX_POLICY.hardcoded_fallback_rate;
    if (FX_POLICY.allow_hardcoded_fallback && typeof hardcoded === "number" && hardcoded > 0) {
      return {
        rate: hardcoded,
        rateStr: hardcoded.toFixed(2),
        available: false,
        source: unavailableSource,
        timestamp: null,
        ageHours: null,
        isStale: true,
        fallbackPolicy,
        warning: hasCrypto
          ? "Crypto INR valuation uses a configured fallback USD-INR rate and may not reflect live market FX."
          : null,
      };
    }

    return {
      rate: null,
      rateStr: null,
      available: false,
      source: unavailableSource,
      timestamp: null,
      ageHours: null,
      isStale: true,
      fallbackPolicy,
      warning: hasCrypto
        ? "USD-INR FX rate is unavailable; crypto holdings are reported in USD only and excluded from INR totals."
        : null,
    };
  }

  const fxSource = sourceStr || explicitSource;
  const fxTimestampRaw =
    rawTimestamp !== null && rawTimestamp !== undefined && String(rawTimestamp).trim() !== ""
      ? String(rawTimestamp).trim()
      : null;

  let fxIsStale = false;
  let fxAgeHours: number | null = null;

  if (fxTimestampRaw) {
    const hasTz = /(?:Z|[+-]\d{2}:?\d{2})$/i.test(fxTimestampRaw);
    const normalizedTs = hasTz ? fxTimestampRaw : `${fxTimestampRaw}Z`;
    const parsedMs = Date.parse(normalizedTs);
    if (Number.isFinite(parsedMs)) {
      fxAgeHours = Math.round(((Date.now() - parsedMs) / 3_600_000) * 100) / 100;
      if (fxAgeHours > staleThresholdHours) {
        fxIsStale = true;
      }
    } else {
      fxIsStale = true;
    }
  }

  let warning: string | null = null;
  if (hasCrypto && fxIsStale) {
    warning =
      fxAgeHours !== null
        ? `Crypto USD-INR FX rate is stale (${fxAgeHours}h old).`
        : "Crypto USD-INR FX rate timestamp is invalid or stale.";
  }

  return {
    rate: parsedRate,
    rateStr: parsedRate.toFixed(2),
    available: true,
    source: fxSource,
    timestamp: fxTimestampRaw,
    ageHours: fxAgeHours,
    isStale: fxIsStale,
    fallbackPolicy,
    warning,
  };
}
