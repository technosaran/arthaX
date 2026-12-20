import { supabaseAdmin } from "@/utils/supabase/admin";
import { invalidateUserCaches } from "@/lib/backend/cacheInvalidation";
import { inferCategoryAndAsset, inferFundHouse } from "@/utils/mutualFundMetadata";
import { POPULAR_BONDS } from "@/utils/bondDirectory";
import { logger } from "@/utils/logger";
import {
  filterRowsFromLaunchCutoff,
  isBeforeLaunchCutoff,
  isLaunchCutoffActive,
} from "@/utils/launchCutoff";

const AMFI_GENERIC_TOKENS = new Set([
  "direct",
  "regular",
  "plan",
  "growth",
  "idcw",
  "dividend",
  "bonus",
  "option",
  "reinvestment",
  "payout",
  "fund",
  "scheme",
  "mutual",
  "erstwhile",
  "the",
  "and",
  "of",
  "mf",
]);

function normalizeSchemeTokens(name: string): Set<string> {
  return new Set(
    (name || "")
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, " ")
      .split(/\s+/)
      .filter((t) => t.length >= 2 && !AMFI_GENERIC_TOKENS.has(t))
  );
}

function computeTokenOverlap(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 || b.size === 0) return 0;
  let intersection = 0;
  for (const tok of a) {
    if (b.has(tok)) intersection += 1;
  }
  const union = a.size + b.size - intersection;
  return union > 0 ? intersection / union : 0;
}

interface AmfiResolutionResult {
  schemeCode: string;
  schemeCategory?: string;
  fundHouse?: string;
  isinMatched: boolean;
  ambiguous?: boolean;
  ambiguityReason?: string;
  matchMethod: "ISIN_EXACT" | "FUZZY_NAME_ONLY";
}

const amfiLookupCache = new Map<
  string,
  {
    value: AmfiResolutionResult | null;
    expiry: number;
  }
>();
const AMFI_CACHE_TTL_MS = 6 * 60 * 60 * 1000;
const AMFI_CACHE_MAX_SIZE = 500;

export function clearAmfiLookupCache(): void {
  amfiLookupCache.clear();
}

function setAmfiCache(key: string, value: AmfiResolutionResult | null): void {
  if (amfiLookupCache.size >= AMFI_CACHE_MAX_SIZE) {
    const oldest = amfiLookupCache.keys().next().value;
    if (oldest) amfiLookupCache.delete(oldest);
  }
  amfiLookupCache.set(key, { value, expiry: Date.now() + AMFI_CACHE_TTL_MS });
}

export const OFFICIAL_CAS_SOURCES = new Set(["CAMS_CAS", "KFINTECH_CAS", "NSDL_CAS", "CDSL_CAS"]);

export function evaluatePanMatch(
  savedPan?: string | null,
  casPanMasked?: string | null
): "MATCHED" | "MISMATCH" | "UNVERIFIED" {
  if (!savedPan || !casPanMasked) return "UNVERIFIED";
  const s = savedPan.replace(/[^A-Za-z0-9]/g, "").toUpperCase();
  const m = casPanMasked.replace(/[^A-Za-z0-9*X]/g, "").toUpperCase();
  if (!/^[A-Z]{5}\d{4}[A-Z]$/.test(s) || m.length !== 10) {
    return "UNVERIFIED";
  }
  let visibleChars = 0;
  for (let i = 0; i < 10; i++) {
    const chM = m[i];
    if (chM === "*" || chM === "X") continue;
    visibleChars += 1;
    if (s[i] !== chM) return "MISMATCH";
  }
  if (visibleChars < 4) return "UNVERIFIED";
  return "MATCHED";
}

export function validateIndianIsin(isin?: string | null): { formatValid: boolean; checkDigitValid: boolean; normalized: string | null } {
  if (!isin) return { formatValid: false, checkDigitValid: false, normalized: null };
  const cleaned = String(isin).replace(/\s+/g, "").toUpperCase();
  if (!/^IN[A-Z0-9]{9}[0-9]$/.test(cleaned)) {
    return { formatValid: false, checkDigitValid: false, normalized: cleaned };
  }
  let digits = "";
  for (let i = 0; i < cleaned.length - 1; i++) {
    const code = cleaned.charCodeAt(i);
    digits += code >= 65 && code <= 90 ? String(code - 55) : cleaned[i];
  }
  let total = 0;
  let alt = true;
  for (let i = digits.length - 1; i >= 0; i--) {
    let val = Number(digits[i]);
    if (alt) {
      val *= 2;
      if (val > 9) val = Math.floor(val / 10) + (val % 10);
    }
    total += val;
    alt = !alt;
  }
  const expected = (10 - (total % 10)) % 10;
  return { formatValid: true, checkDigitValid: expected === Number(cleaned[cleaned.length - 1]), normalized: cleaned };
}

async function resolveFreeAmfiScheme(
  schemeName: string,
  isin?: string | null
): Promise<AmfiResolutionResult | null> {
  const isinCheck = validateIndianIsin(isin);
  const normIsin = isinCheck.formatValid ? isinCheck.normalized : null;

  const cleanQuery = (schemeName || "")
    .replace(/\b(Direct|Regular|Plan|Growth|IDCW|Dividend|Bonus|Option)\b/gi, " ")
    .replace(/[-–]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!cleanQuery || cleanQuery.length < 4) return null;

  const cacheKey = `${normIsin || "NO_ISIN"}:${schemeName.trim().toLowerCase()}`;
  const cachedEntry = amfiLookupCache.get(cacheKey);
  if (cachedEntry && cachedEntry.expiry > Date.now()) {
    return cachedEntry.value;
  }

  try {
    const searchQuery = cleanQuery.split(" ").slice(0, 5).join(" ");
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 3000);
    const searchRes = await fetch(
      `https://api.mfapi.in/mf/search?q=${encodeURIComponent(searchQuery)}`,
      { signal: controller.signal }
    ).finally(() => clearTimeout(timer));

    if (!searchRes.ok) {
      setAmfiCache(cacheKey, null);
      return null;
    }

    const candidates = (await searchRes.json()) as Array<{ schemeCode: number | string; schemeName: string }>;
    if (!Array.isArray(candidates) || candidates.length === 0) {
      setAmfiCache(cacheKey, null);
      return null;
    }

    const inputTokens = normalizeSchemeTokens(schemeName);
    const wantDirect = /\bdirect\b/i.test(schemeName);
    const wantRegular = /\bregular\b/i.test(schemeName);
    const wantGrowth = /\bgrowth\b/i.test(schemeName) || !/(idcw|dividend|bonus)/i.test(schemeName);

    const scoredCandidates = candidates
      .map((item) => {
        const rawCandName = item.schemeName || "";
        const s = rawCandName.toLowerCase();
        const candTokens = normalizeSchemeTokens(rawCandName);
        const tokenOverlap = computeTokenOverlap(inputTokens, candTokens);
        const isDirectCand = /\bdirect\b/i.test(s);
        const isIdcwCand = /(idcw|dividend|bonus)/i.test(s);
        const isGrowthCand = /\bgrowth\b/i.test(s) && !isIdcwCand;

        let planOptionScore = 0;
        if (wantDirect && isDirectCand) planOptionScore += 4;
        else if (wantDirect && !isDirectCand) planOptionScore -= 6;
        if (wantRegular && (!isDirectCand || /\bregular\b/i.test(s))) planOptionScore += 4;
        else if (wantRegular && isDirectCand) planOptionScore -= 6;

        if (wantGrowth && isGrowthCand) planOptionScore += 2;
        else if (wantGrowth && isIdcwCand) planOptionScore -= 4;
        if (!wantGrowth && isIdcwCand) planOptionScore += 2;

        return {
          item,
          tokenOverlap,
          totalScore: tokenOverlap * 10 + planOptionScore,
        };
      })
      .sort((a, b) => b.totalScore - a.totalScore);

    // Without a valid ISIN, guard against ambiguous multi-candidate fuzzy matches or low token overlap.
    if (!normIsin) {
      const top = scoredCandidates[0];
      const second = scoredCandidates[1];
      if (!top || top.tokenOverlap < 0.6) {
        const ambiguousResult: AmfiResolutionResult = {
          schemeCode: "",
          isinMatched: false,
          ambiguous: true,
          ambiguityReason: "NO_ISIN_LOW_NAME_OVERLAP",
          matchMethod: "FUZZY_NAME_ONLY",
        };
        setAmfiCache(cacheKey, ambiguousResult);
        return ambiguousResult;
      }
      if (second && Math.abs(top.totalScore - second.totalScore) < 0.5 && String(top.item.schemeCode) !== String(second.item.schemeCode)) {
        const ambiguousResult: AmfiResolutionResult = {
          schemeCode: "",
          isinMatched: false,
          ambiguous: true,
          ambiguityReason: "NO_ISIN_AMBIGUOUS_MULTI_CANDIDATE",
          matchMethod: "FUZZY_NAME_ONLY",
        };
        setAmfiCache(cacheKey, ambiguousResult);
        return ambiguousResult;
      }
    }

    const prioritizedCandidates = scoredCandidates.slice(0, normIsin ? 5 : 1).map((c) => c.item);

    const candidateOutcomes = await Promise.all(
      prioritizedCandidates.map(async (candidate): Promise<AmfiResolutionResult> => {
        const schemeCode = String(candidate.schemeCode);
        let schemeCategory: string | undefined;
        let fundHouse: string | undefined;
        let candidateIsinGrowth: string | null = null;
        let candidateIsinDiv: string | null = null;

        try {
          const metaController = new AbortController();
          const metaTimer = setTimeout(() => metaController.abort(), 2500);
          const metaRes = await fetch(`https://api.mfapi.in/mf/${encodeURIComponent(schemeCode)}`, {
            signal: metaController.signal,
          }).finally(() => clearTimeout(metaTimer));
          if (metaRes.ok) {
            const metaJson = (await metaRes.json()) as {
              meta?: {
                scheme_category?: string;
                fund_house?: string;
                isin_growth?: string | null;
                isin_div_reinvestment?: string | null;
              };
            };
            schemeCategory = metaJson?.meta?.scheme_category;
            fundHouse = metaJson?.meta?.fund_house;
            candidateIsinGrowth = metaJson?.meta?.isin_growth ? String(metaJson.meta.isin_growth).trim().toUpperCase() : null;
            candidateIsinDiv = metaJson?.meta?.isin_div_reinvestment
              ? String(metaJson.meta.isin_div_reinvestment).trim().toUpperCase()
              : null;
          }
        } catch {
          // Non-blocking metadata fetch
        }

        const isinExact =
          Boolean(normIsin) &&
          isinCheck.checkDigitValid &&
          (candidateIsinGrowth === normIsin || candidateIsinDiv === normIsin);

        return {
          schemeCode,
          schemeCategory,
          fundHouse,
          isinMatched: isinExact,
          matchMethod: isinExact ? "ISIN_EXACT" : "FUZZY_NAME_ONLY",
        };
      })
    );

    const exactHit = candidateOutcomes.find((c) => c.isinMatched);
    if (exactHit) {
      setAmfiCache(cacheKey, exactHit);
      return exactHit;
    }

    const fallbackMatch: AmfiResolutionResult | null = !normIsin ? candidateOutcomes[0] ?? null : null;

    if (normIsin && !fallbackMatch) {
      const unresolvedIsinResult: AmfiResolutionResult = {
        schemeCode: "",
        isinMatched: false,
        ambiguous: true,
        ambiguityReason: "AMFI_ISIN_UNVERIFIED_FUZZY_MATCH_ONLY",
        matchMethod: "FUZZY_NAME_ONLY",
      };
      setAmfiCache(cacheKey, unresolvedIsinResult);
      return unresolvedIsinResult;
    }

    if (fallbackMatch) {
      setAmfiCache(cacheKey, fallbackMatch);
    }
    return fallbackMatch;
  } catch {
    // Do not permanently cache transient network/abort errors
    return null;
  }
}

export interface ParsedInvestmentStatementPayload {
  source_type: string;
  status?: string;
  parsing_status?: string;
  completeness_status?: string;
  import_status?: string;
  reconciliation_status?: string;
  status_reasons?: string[];
  file_name: string;
  file_hash: string;
  statement_date?: string | null;
  period_start?: string | null;
  period_end?: string | null;
  pan_masked?: string | null;
  pan_verification_status?: string;
  identity_verification_status?: string;
  require_approval_for_unverified?: boolean;
  is_partial_snapshot?: boolean;
  rejected_count?: number;
  rejected_rows?: Array<Record<string, unknown>>;
  warnings?: string[];
  errors?: string[];
  holdings?: Array<Record<string, unknown>>;
  transactions?: Array<Record<string, unknown>>;
  raw_metadata?: Record<string, unknown>;
}

export interface IngestedInvestmentResult {
  success: boolean;
  status: string;
  parsingStatus?: string;
  completenessStatus?: string;
  identityVerificationStatus?: string;
  importStatus?: string;
  reconciliationStatus?: string;
  quarantined?: boolean;
  blocked?: boolean;
  conflict?: boolean;
  conflicts?: Array<Record<string, unknown>>;
  statusReasons?: string[];
  alreadyIngested: boolean;
  statementId: string | null;
  sourceType: string;
  holdingsAdded: number;
  holdingsUpdated: number;
  transactionsImported: number;
  duplicatesSkipped: number;
  rejectedCount: number;
  rejectedRows?: Array<Record<string, unknown>>;
  warnings: string[];
  error?: string;
}

export async function enrichAndIngestInvestmentStatement(
  userId: string,
  parsed: ParsedInvestmentStatementPayload
): Promise<IngestedInvestmentResult> {
  const sourceType = (parsed.source_type || "UNKNOWN").toUpperCase();
  const isOfficialCas = OFFICIAL_CAS_SOURCES.has(sourceType);
  const bondByIsin = new Map(POPULAR_BONDS.map((b) => [b.isin.toUpperCase(), b]));

  const rawHoldings = Array.isArray(parsed.holdings) ? parsed.holdings : [];
  const allRawTxs = Array.isArray(parsed.transactions) ? parsed.transactions : [];
  if (
    isLaunchCutoffActive() &&
    ((parsed.statement_date && isBeforeLaunchCutoff(parsed.statement_date)) ||
      (parsed.period_end && isBeforeLaunchCutoff(parsed.period_end)))
  ) {
    return {
      success: false,
      status: "PRE_LAUNCH_BLOCKED",
      parsingStatus: parsed.parsing_status || parsed.status || "SUCCESS",
      completenessStatus: "COMPLETE",
      identityVerificationStatus:
        parsed.identity_verification_status || parsed.pan_verification_status || "UNVERIFIED",
      importStatus: "FAILED",
      reconciliationStatus: "NONE",
      blocked: true,
      alreadyIngested: false,
      statementId: null,
      sourceType,
      holdingsAdded: 0,
      holdingsUpdated: 0,
      transactionsImported: 0,
      duplicatesSkipped: 0,
      rejectedCount: Number(parsed.rejected_count || 0),
      rejectedRows: Array.isArray(parsed.rejected_rows) ? parsed.rejected_rows : [],
      warnings: Array.isArray(parsed.warnings) ? parsed.warnings : [],
      error: "Investment statements prior to January 1, 2027 cannot be imported (live launch cutoff).",
    };
  }
  const { kept: rawTxs } = filterRowsFromLaunchCutoff(
    allRawTxs,
    (t) => (t.transaction_date || t.trade_date || t.date || null) as string | null
  );
  const resolvedSchemeByIsin = new Map<string, string>();
  const classificationDate = (parsed.statement_date || parsed.period_end || new Date().toISOString().slice(0, 10)).slice(0, 10);

  const enrichSingleHolding = async (h: Record<string, unknown>) => {
    const copy = { ...h };
    const assetClass = String(copy.asset_class || "").toUpperCase();
    const isin = typeof copy.isin === "string" ? copy.isin.toUpperCase().trim() : "";

    if (assetClass === "MUTUAL_FUND") {
      const name = String(copy.name || "");
      const inferred = inferCategoryAndAsset(name);
      copy.fund_house = copy.fund_house || inferFundHouse(name);
      copy.category = copy.category || inferred.category;
      copy.asset_class_inferred = inferred.assetClass;

      const amfi = await resolveFreeAmfiScheme(name, isin);
      if (amfi && amfi.ambiguous) {
        copy.rta_verified = false;
        copy.classification_source = "USER_DECLARED";
        copy.verification_reason = amfi.ambiguityReason || "AMBIGUOUS_SCHEME_NAME_MANUAL_REVIEW";
      } else if (amfi && amfi.schemeCode) {
        copy.scheme_code = amfi.schemeCode;
        if (isin) resolvedSchemeByIsin.set(isin, amfi.schemeCode);
        if (amfi.fundHouse) copy.fund_house = amfi.fundHouse;
        if (amfi.schemeCategory) {
          copy.category = inferCategoryAndAsset(name, amfi.schemeCategory).category;
          copy.sub_category = amfi.schemeCategory;
        }
        // Only grant RTA_VERIFIED provenance when an official CAS matches an exact AMFI ISIN record.
        // Never stamp verified provenance solely from a fuzzy scheme-name search.
        if (isOfficialCas && amfi.isinMatched) {
          const verifiedAt = new Date().toISOString();
          copy.rta_verified = true;
          copy.classification_source = "RTA_VERIFIED";
          copy.source_reference = amfi.schemeCode;
          copy.classification_date = classificationDate;
          copy.classification_version = "CAS_AMFI_V1";
          copy.verified_at = verifiedAt;
          copy.provenance_record = {
            source_type: sourceType,
            file_hash: parsed.file_hash,
            isin: isin || null,
            amfi_scheme_code: amfi.schemeCode,
            amfi_scheme_category: amfi.schemeCategory || null,
            match_method: amfi.matchMethod,
            verified_at: verifiedAt,
          };
        } else {
          copy.rta_verified = false;
          copy.classification_source = "USER_DECLARED";
          copy.verification_reason = amfi.isinMatched ? "NON_CAS_SOURCE" : "AMFI_ISIN_UNVERIFIED_FUZZY_MATCH_ONLY";
        }
      }
    } else if (assetClass === "BOND" && isin) {
      const bondIsinCheck = validateIndianIsin(isin);
      const preset = bondByIsin.get(isin);
      if (preset) {
        copy.name = copy.name || preset.name;
        copy.issuer_name = copy.issuer_name || preset.issuer_name;
        copy.bond_type = copy.bond_type || preset.bond_type;
        copy.face_value = copy.face_value ?? preset.face_value;
        copy.coupon_rate = copy.coupon_rate ?? preset.coupon_rate;
        copy.maturity_date = copy.maturity_date || preset.maturity_date;
      }
      const couponVal = Number(copy.coupon_rate ?? 0);
      const faceVal = Number(copy.face_value ?? 1000);
      const matDate = String(copy.maturity_date || "");
      copy.bond_metadata_verified =
        bondIsinCheck.formatValid &&
        bondIsinCheck.checkDigitValid &&
        Number.isFinite(couponVal) &&
        couponVal >= 0 &&
        couponVal <= 30 &&
        Number.isFinite(faceVal) &&
        faceVal > 0 &&
        /^\d{4}-\d{2}-\d{2}$/.test(matDate) &&
        Boolean(String(copy.issuer_name || "").trim());
    }

    return copy;
  };

  // Bound concurrent free AMFI lookups to batches of 4
  const enrichedHoldings: Array<Record<string, unknown>> = [];
  for (let i = 0; i < rawHoldings.length; i += 4) {
    const batch = rawHoldings.slice(i, i + 4);
    const batchOut = await Promise.all(batch.map(enrichSingleHolding));
    enrichedHoldings.push(...batchOut);
  }

  const enrichedTransactions = rawTxs.map((t) => {
    const copy = { ...t };
    const isin = typeof copy.isin === "string" ? copy.isin.toUpperCase().trim() : "";
    if (String(copy.asset_class || "").toUpperCase() === "MUTUAL_FUND" && isin && resolvedSchemeByIsin.has(isin)) {
      copy.scheme_code = resolvedSchemeByIsin.get(isin);
    }
    return copy;
  });

  const identityVerificationStatus =
    parsed.identity_verification_status || parsed.pan_verification_status || "UNVERIFIED";
  const parsingStatus = parsed.parsing_status || parsed.status || "SUCCESS";
  const completenessStatus =
    parsed.completeness_status ||
    (parsed.is_partial_snapshot ? "PARTIAL" : Number(parsed.rejected_count || 0) > 0 ? "INCOMPLETE" : "COMPLETE");
  const statusReasons = Array.isArray(parsed.status_reasons) ? parsed.status_reasons : [];
  const rejectedRows = Array.isArray(parsed.rejected_rows) ? parsed.rejected_rows : [];

  const { data: rpcData, error: rpcErr } = await supabaseAdmin.rpc("fn_ingest_investment_statement_atomic", {
    p_user_id: userId,
    p_source_type: sourceType,
    p_file_name: parsed.file_name || "statement",
    p_file_hash: parsed.file_hash,
    p_statement_date: parsed.statement_date || parsed.period_end || null,
    p_period_start: parsed.period_start || null,
    p_period_end: parsed.period_end || null,
    p_holdings: enrichedHoldings,
    p_transactions: enrichedTransactions,
    p_raw_metadata: {
      ...(parsed.raw_metadata || {}),
      pan_masked: parsed.pan_masked || null,
      pan_verification_status: identityVerificationStatus,
      identity_verification_status: identityVerificationStatus,
      parse_status: parsed.status || "SUCCESS",
      parsing_status: parsingStatus,
      completeness_status: completenessStatus,
      require_approval_for_unverified: Boolean(parsed.require_approval_for_unverified),
      status_reasons: statusReasons,
      rejected_rows: rejectedRows,
      errors: Array.isArray(parsed.errors) ? parsed.errors : [],
      is_partial_snapshot: Boolean(parsed.is_partial_snapshot),
      rejected_count: Number(parsed.rejected_count || 0),
      warnings: Array.isArray(parsed.warnings) ? parsed.warnings : [],
    },
  });

  if (rpcErr) {
    logger.error("Investment statement ingestion RPC failed", "InvestmentIngestor", { error: rpcErr.message });
    return {
      success: false,
      status: "FAILED",
      parsingStatus,
      completenessStatus,
      identityVerificationStatus,
      importStatus: "FAILED",
      reconciliationStatus: "NONE",
      alreadyIngested: false,
      statementId: null,
      sourceType,
      holdingsAdded: 0,
      holdingsUpdated: 0,
      transactionsImported: 0,
      duplicatesSkipped: 0,
      rejectedCount: Number(parsed.rejected_count || 0),
      rejectedRows,
      warnings: Array.isArray(parsed.warnings) ? parsed.warnings : [],
      statusReasons,
      error: rpcErr.message,
    };
  }

  const out = (rpcData || {}) as Record<string, unknown>;
  const quarantined = Boolean(out.quarantined);
  const blocked = Boolean(out.blocked);
  const conflict = Boolean(out.conflict);
  const conflicts = Array.isArray(out.conflicts) ? (out.conflicts as Array<Record<string, unknown>>) : [];
  const importStatus = String(
    out.import_status || (blocked ? "FAILED" : quarantined ? "QUARANTINED" : "IMPORTED")
  );
  const reconciliationStatus = String(
    out.reconciliation_status || (conflict ? "CONFLICT" : quarantined ? "PENDING" : "RECONCILED")
  );

  if (!blocked && !quarantined && (Number(out.holdings_added || 0) > 0 || Number(out.holdings_updated || 0) > 0 || Number(out.transactions_imported || 0) > 0)) {
    await invalidateUserCaches(userId, ["STOCKS", "MUTUAL_FUNDS", "BONDS", "PORTFOLIO", "ANALYTICS"]);
  }

  const effectiveSuccess = blocked ? false : Boolean(out.success ?? true);
  return {
    success: effectiveSuccess,
    status: String(out.parse_status || parsed.status || "SUCCESS"),
    parsingStatus,
    completenessStatus,
    identityVerificationStatus,
    importStatus,
    reconciliationStatus,
    quarantined,
    blocked,
    conflict,
    conflicts,
    statusReasons,
    alreadyIngested: Boolean(out.already_ingested),
    statementId: (out.statement_id as string | null) ?? null,
    sourceType,
    holdingsAdded: Number(out.holdings_added || 0),
    holdingsUpdated: Number(out.holdings_updated || 0),
    transactionsImported: Number(out.transactions_imported || 0),
    duplicatesSkipped: Number(out.duplicates_skipped || 0),
    rejectedCount: Number(parsed.rejected_count || 0),
    rejectedRows,
    warnings: Array.isArray(parsed.warnings) ? parsed.warnings : [],
    error: typeof out.error === "string" ? out.error : undefined,
  };
}
