import crypto from "crypto";

export type CanonicalMfCategory =
  | "EQUITY_MF"
  | "DEBT_MF"
  | "HYBRID_MF"
  | "INTL_MF"
  | "GOLD_ETF"
  | "SILVER_ETF"
  | "COMMODITY_ETF"
  | "UNKNOWN_MF";

export type ClassificationSource = "AMFI_VERIFIED" | "RTA_VERIFIED" | "USER_DECLARED" | "UNVERIFIED";
export type MetadataStatus = "VERIFIED" | "USER_DECLARED" | "STALE" | "UNVERIFIED";

export interface MfProvenanceAssessment {
  mappedCategory: CanonicalMfCategory;
  metadataStatus: MetadataStatus;
  classificationSource: ClassificationSource;
  sourceReference?: string;
  classificationDate?: string;
  classificationVersion?: string;
  verifiedBy?: string;
  equityAllocationPct?: number;
  provenanceAttested: boolean;
  reason?: string;
}

const MS_PER_DAY = 1000 * 60 * 60 * 24;
const AMFI_CODE_RE = /^\d{5,7}$/;
const PLACEHOLDER_REF_RE = /^(unknown|n\/a|na|none|null|undefined|-|0+)$/i;
const UNTRUSTED_VERIFIER_RE = /^(user|client|self|manual|browser)$/i;

function getProvenanceSigningKey(): string | null {
  const secret = (
    process.env.PROVENANCE_SIGNING_SECRET ||
    process.env.INTERNAL_SERVICE_KEY ||
    process.env.ENCRYPTION_MASTER_KEY ||
    ""
  ).trim();
  return secret || null;
}

/**
 * Generates an HMAC-SHA256 provenance signature for server-verified MF metadata.
 */
export function signMfProvenanceRecord(params: {
  schemeCode: string;
  classificationSource: "AMFI_VERIFIED" | "RTA_VERIFIED";
  mappedCategory: CanonicalMfCategory;
  classificationDate: string;
  verifiedBy: string;
}): string | null {
  const key = getProvenanceSigningKey();
  if (!key) return null;
  const payload = [
    params.schemeCode.trim().toUpperCase(),
    params.classificationSource,
    params.mappedCategory,
    params.classificationDate.slice(0, 10),
    params.verifiedBy.trim().toUpperCase(),
  ].join("|");
  return crypto.createHmac("sha256", key).update(payload).digest("hex");
}

export function verifyMfProvenanceSignature(params: {
  schemeCode: string;
  classificationSource: "AMFI_VERIFIED" | "RTA_VERIFIED";
  mappedCategory: CanonicalMfCategory;
  classificationDate: string;
  verifiedBy: string;
  signature: string;
}): boolean {
  const expected = signMfProvenanceRecord(params);
  if (!expected) return false;
  const actualBuf = Buffer.from(params.signature.trim(), "utf8");
  const expectedBuf = Buffer.from(expected, "utf8");
  if (actualBuf.length !== expectedBuf.length) return false;
  return crypto.timingSafeEqual(actualBuf, expectedBuf);
}

/**
 * Classifies authoritative instrument metadata (category / sub_category / asset_class)
 * without ever classifying generic "ETF" text as Gold ETF or trusting fund names.
 */
export function classifyAuthoritativeInstrumentCategory(params: {
  assetClass?: unknown;
  category?: unknown;
  subCategory?: unknown;
}): CanonicalMfCategory {
  const rawCat = `${String(params.assetClass || "")} ${String(params.category || "")} ${String(params.subCategory || "")}`
    .trim()
    .toLowerCase();

  if (!rawCat || /^(other|etf|unknown|misc|general)$/i.test(rawCat)) {
    return "UNKNOWN_MF";
  }

  // 1. Explicit International / Overseas / Global equity or FoF (never domestic equity)
  if (
    rawCat.includes("intl") ||
    rawCat.includes("international") ||
    rawCat.includes("overseas") ||
    rawCat.includes("global") ||
    rawCat.includes("nasdaq") ||
    rawCat.includes("s&p 500") ||
    rawCat.includes("us equity")
  ) {
    return "INTL_MF";
  }

  // 2. Explicit Commodity / Gold / Silver ETFs (never match generic "etf" alone!)
  if (rawCat.includes("silver")) {
    return "SILVER_ETF";
  }
  if (rawCat.includes("gold")) {
    return "GOLD_ETF";
  }
  if (rawCat.includes("commodity")) {
    return "COMMODITY_ETF";
  }

  // 3. Explicit Debt / Fixed-Income / Money Market / Debt ETFs
  if (
    rawCat.includes("debt") ||
    rawCat.includes("liquid") ||
    rawCat.includes("gilt") ||
    rawCat.includes("overnight") ||
    rawCat.includes("money market") ||
    rawCat.includes("ultra short") ||
    rawCat.includes("corporate bond") ||
    rawCat.includes("bharat bond") ||
    rawCat.includes("target maturity") ||
    rawCat.includes("fixed income")
  ) {
    return "DEBT_MF";
  }

  // 4. Explicit Hybrid / Balanced / Multi-Asset / Arbitrage (requires equityAllocationPct)
  if (
    rawCat.includes("hybrid") ||
    rawCat.includes("balanced") ||
    rawCat.includes("multi asset") ||
    rawCat.includes("dynamic asset") ||
    rawCat.includes("equity savings") ||
    rawCat.includes("arbitrage")
  ) {
    return "HYBRID_MF";
  }

  // 5. Explicit Domestic Equity / Equity ETFs / Index Funds / ELSS
  if (
    rawCat.includes("equity") ||
    rawCat.includes("elss") ||
    rawCat.includes("flexi cap") ||
    rawCat.includes("flexicap") ||
    rawCat.includes("large cap") ||
    rawCat.includes("mid cap") ||
    rawCat.includes("small cap") ||
    rawCat.includes("multi cap") ||
    rawCat.includes("nifty") ||
    rawCat.includes("sensex") ||
    rawCat.includes("index fund") ||
    rawCat.includes("sectoral") ||
    rawCat.includes("thematic") ||
    rawCat.includes("value & contra") ||
    rawCat.includes("focused")
  ) {
    return "EQUITY_MF";
  }

  // Generic "ETF" or unrecognized category must always require manual/registry review
  return "UNKNOWN_MF";
}

export function isValidCalendarIsoDate(raw?: string | null): boolean {
  if (!raw || typeof raw !== "string") return false;
  const trimmed = raw.trim().slice(0, 10);
  const m = trimmed.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) return false;
  const y = Number(m[1]);
  const mo = Number(m[2]);
  const d = Number(m[3]);
  if (mo < 1 || mo > 12 || d < 1 || d > 31) return false;
  const dt = new Date(Date.UTC(y, mo - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === mo - 1 && dt.getUTCDate() === d;
}

/**
 * Evaluates mutual fund / ETF classification provenance without trusting
 * user-controlled self-attestation or generic ETF strings.
 */
export function assessMutualFundProvenance(
  fund: Record<string, unknown>,
  evalIso: string
): MfProvenanceAssessment {
  const rawSource = String(fund.classification_source || "UNVERIFIED").trim().toUpperCase();
  const classificationSource: ClassificationSource =
    rawSource === "AMFI_VERIFIED" || rawSource === "RTA_VERIFIED" || rawSource === "USER_DECLARED"
      ? rawSource
      : "UNVERIFIED";

  const verifiedBy = fund.verified_by ? String(fund.verified_by).trim() : undefined;
  const explicitUntrusted =
    fund.server_verified === false ||
    fund.is_user_declared === true ||
    (verifiedBy !== undefined && UNTRUSTED_VERIFIER_RE.test(verifiedBy));

  const schemeCode = String(fund.scheme_code || "").trim();
  const sourceRef = String(
    fund.source_reference || (classificationSource === "AMFI_VERIFIED" ? schemeCode : "")
  ).trim();
  const hasValidRef =
    Boolean(sourceRef) &&
    !PLACEHOLDER_REF_RE.test(sourceRef) &&
    (classificationSource !== "AMFI_VERIFIED" || AMFI_CODE_RE.test(sourceRef));

  const clsDateRaw = fund.classification_date ? String(fund.classification_date).slice(0, 10) : undefined;
  const validClsDate = isValidCalendarIsoDate(clsDateRaw);
  const clsDateMs = validClsDate ? Date.parse(`${clsDateRaw}T00:00:00Z`) : NaN;
  const evalMs = isValidCalendarIsoDate(evalIso) ? Date.parse(`${evalIso}T00:00:00Z`) : Date.now();
  const ageMs = !Number.isNaN(clsDateMs) ? evalMs - clsDateMs : NaN;
  const isFresh = !Number.isNaN(ageMs) && ageMs <= 365 * MS_PER_DAY && ageMs >= -MS_PER_DAY;
  const isStale = !Number.isNaN(ageMs) && ageMs > 365 * MS_PER_DAY;

  const mappedCategory = classifyAuthoritativeInstrumentCategory({
    assetClass: fund.asset_class,
    category: fund.category,
    subCategory: fund.sub_category,
  });

  const equityPct =
    typeof fund.equity_allocation_pct === "number" &&
    !Number.isNaN(fund.equity_allocation_pct) &&
    fund.equity_allocation_pct >= 0 &&
    fund.equity_allocation_pct <= 100
      ? fund.equity_allocation_pct
      : undefined;

  // Check optional cryptographic provenance signature if supplied
  const provSig = fund.provenance_signature ? String(fund.provenance_signature).trim() : undefined;
  let signatureValid = true;
  if (provSig && (classificationSource === "AMFI_VERIFIED" || classificationSource === "RTA_VERIFIED")) {
    signatureValid = validClsDate
      ? verifyMfProvenanceSignature({
          schemeCode: schemeCode || sourceRef,
          classificationSource,
          mappedCategory,
          classificationDate: clsDateRaw!,
          verifiedBy: verifiedBy || classificationSource,
          signature: provSig,
        })
      : false;
  }

  let metadataStatus: MetadataStatus = "UNVERIFIED";
  if (classificationSource === "USER_DECLARED" || explicitUntrusted) {
    metadataStatus = "USER_DECLARED";
  } else if (classificationSource === "AMFI_VERIFIED" || classificationSource === "RTA_VERIFIED") {
    if (hasValidRef && isFresh && signatureValid) {
      metadataStatus = "VERIFIED";
    } else if (isStale) {
      metadataStatus = "STALE";
    } else {
      metadataStatus = "UNVERIFIED";
    }
  }

  if (metadataStatus !== "VERIFIED") {
    return {
      mappedCategory: "UNKNOWN_MF",
      metadataStatus,
      classificationSource: explicitUntrusted ? "USER_DECLARED" : classificationSource,
      ...(hasValidRef ? { sourceReference: sourceRef } : {}),
      ...(validClsDate ? { classificationDate: clsDateRaw } : {}),
      ...(verifiedBy ? { verifiedBy } : {}),
      ...(equityPct !== undefined ? { equityAllocationPct: equityPct } : {}),
      provenanceAttested: false,
      reason: !signatureValid
        ? "PROVENANCE_SIGNATURE_INVALID_REVIEW_REQUIRED"
        : metadataStatus === "USER_DECLARED"
          ? "USER_DECLARED_METADATA_REQUIRES_VERIFICATION"
          : metadataStatus === "STALE"
            ? "STALE_FUND_METADATA_REQUIRES_REFRESH"
            : "UNVERIFIED_SOURCE_METADATA_REVIEW_REQUIRED",
    };
  }

  if (mappedCategory === "UNKNOWN_MF") {
    return {
      mappedCategory,
      metadataStatus: "UNVERIFIED",
      classificationSource,
      sourceReference: sourceRef,
      ...(validClsDate ? { classificationDate: clsDateRaw } : {}),
      ...(verifiedBy ? { verifiedBy } : {}),
      provenanceAttested: false,
      reason: "UNKNOWN_FUND_CATEGORY_REVIEW_REQUIRED",
    };
  }

  if (mappedCategory === "HYBRID_MF" && equityPct === undefined) {
    return {
      mappedCategory,
      metadataStatus,
      classificationSource,
      sourceReference: sourceRef,
      ...(validClsDate ? { classificationDate: clsDateRaw } : {}),
      ...(verifiedBy ? { verifiedBy } : {}),
      provenanceAttested: Boolean(provSig && signatureValid),
      reason: "HYBRID_EQUITY_ALLOCATION_UNVERIFIED_REVIEW_REQUIRED",
    };
  }

  return {
    mappedCategory,
    metadataStatus,
    classificationSource,
    sourceReference: sourceRef,
    ...(validClsDate ? { classificationDate: clsDateRaw } : {}),
    ...(fund.classification_version ? { classificationVersion: String(fund.classification_version) } : {}),
    ...(verifiedBy ? { verifiedBy } : {}),
    ...(equityPct !== undefined ? { equityAllocationPct: equityPct } : {}),
    provenanceAttested: Boolean(provSig && signatureValid),
  };
}
