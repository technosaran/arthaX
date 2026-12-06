import { supabaseAdmin } from "@/utils/supabase/admin";
import { invalidateUserCaches } from "@/lib/backend/cacheInvalidation";
import { inferCategoryAndAsset, inferFundHouse } from "@/utils/mutualFundMetadata";
import { POPULAR_BONDS } from "@/utils/bondDirectory";
import { logger } from "@/utils/logger";

const amfiLookupCache = new Map<
  string,
  { schemeCode: string; schemeCategory?: string; fundHouse?: string } | null
>();

const OFFICIAL_CAS_SOURCES = new Set(["CAMS_CAS", "KFINTECH_CAS", "NSDL_CAS", "CDSL_CAS"]);

async function resolveFreeAmfiScheme(
  schemeName: string
): Promise<{ schemeCode: string; schemeCategory?: string; fundHouse?: string } | null> {
  const cleanQuery = (schemeName || "")
    .replace(/\b(Direct|Regular|Plan|Growth|IDCW|Dividend|Bonus|Option)\b/gi, " ")
    .replace(/[-–]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!cleanQuery || cleanQuery.length < 4) return null;

  const cacheKey = cleanQuery.toLowerCase();
  if (amfiLookupCache.has(cacheKey)) {
    return amfiLookupCache.get(cacheKey) || null;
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
      amfiLookupCache.set(cacheKey, null);
      return null;
    }

    const candidates = (await searchRes.json()) as Array<{ schemeCode: number | string; schemeName: string }>;
    if (!Array.isArray(candidates) || candidates.length === 0) {
      amfiLookupCache.set(cacheKey, null);
      return null;
    }

    const wantDirect = /direct/i.test(schemeName);
    const wantGrowth = !/(idcw|dividend|bonus)/i.test(schemeName);
    const best =
      candidates.find((c) => {
        const s = (c.schemeName || "").toLowerCase();
        const dirOk = wantDirect ? s.includes("direct") : !s.includes("direct");
        const optOk = wantGrowth ? s.includes("growth") : !s.includes("growth");
        return dirOk && optOk;
      }) || candidates[0];

    const schemeCode = String(best.schemeCode);
    let schemeCategory: string | undefined;
    let fundHouse: string | undefined;

    try {
      const metaController = new AbortController();
      const metaTimer = setTimeout(() => metaController.abort(), 2500);
      const metaRes = await fetch(`https://api.mfapi.in/mf/${encodeURIComponent(schemeCode)}`, {
        signal: metaController.signal,
      }).finally(() => clearTimeout(metaTimer));
      if (metaRes.ok) {
        const metaJson = (await metaRes.json()) as {
          meta?: { scheme_category?: string; fund_house?: string };
        };
        schemeCategory = metaJson?.meta?.scheme_category;
        fundHouse = metaJson?.meta?.fund_house;
      }
    } catch {
      // Non-blocking metadata fetch
    }

    const resolved = { schemeCode, schemeCategory, fundHouse };
    amfiLookupCache.set(cacheKey, resolved);
    return resolved;
  } catch {
    // Do not permanently cache transient network/abort errors
    return null;
  }
}

export interface ParsedInvestmentStatementPayload {
  source_type: string;
  file_name: string;
  file_hash: string;
  statement_date?: string | null;
  period_start?: string | null;
  period_end?: string | null;
  pan_masked?: string | null;
  holdings?: Array<Record<string, unknown>>;
  transactions?: Array<Record<string, unknown>>;
  raw_metadata?: Record<string, unknown>;
}

export interface IngestedInvestmentResult {
  success: boolean;
  alreadyIngested: boolean;
  statementId: string | null;
  sourceType: string;
  holdingsAdded: number;
  holdingsUpdated: number;
  transactionsImported: number;
  duplicatesSkipped: number;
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
  const rawTxs = Array.isArray(parsed.transactions) ? parsed.transactions : [];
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

      const amfi = await resolveFreeAmfiScheme(name);
      if (amfi) {
        copy.scheme_code = amfi.schemeCode;
        if (isin) resolvedSchemeByIsin.set(isin, amfi.schemeCode);
        if (amfi.fundHouse) copy.fund_house = amfi.fundHouse;
        if (amfi.schemeCategory) {
          copy.category = inferCategoryAndAsset(name, amfi.schemeCategory).category;
          copy.sub_category = amfi.schemeCategory;
        }
        if (isOfficialCas) {
          copy.rta_verified = true;
          copy.classification_source = "RTA_VERIFIED";
          copy.source_reference = amfi.schemeCode;
          copy.classification_date = classificationDate;
          copy.classification_version = "CAS_AMFI_V1";
          copy.provenance_record = {
            source_type: sourceType,
            file_hash: parsed.file_hash,
            isin: isin || null,
            amfi_scheme_code: amfi.schemeCode,
            amfi_scheme_category: amfi.schemeCategory || null,
          };
        }
      }
    } else if (assetClass === "BOND" && isin) {
      const preset = bondByIsin.get(isin);
      if (preset) {
        copy.name = copy.name || preset.name;
        copy.issuer_name = copy.issuer_name || preset.issuer_name;
        copy.bond_type = copy.bond_type || preset.bond_type;
        copy.face_value = copy.face_value ?? preset.face_value;
        copy.coupon_rate = copy.coupon_rate ?? preset.coupon_rate;
        copy.maturity_date = copy.maturity_date || preset.maturity_date;
      }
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
    },
  });

  if (rpcErr) {
    logger.error("Investment statement ingestion RPC failed", "InvestmentIngestor", { error: rpcErr.message });
    return {
      success: false,
      alreadyIngested: false,
      statementId: null,
      sourceType,
      holdingsAdded: 0,
      holdingsUpdated: 0,
      transactionsImported: 0,
      duplicatesSkipped: 0,
      error: rpcErr.message,
    };
  }

  await invalidateUserCaches(userId, ["STOCKS", "MUTUAL_FUNDS", "BONDS", "PORTFOLIO", "ANALYTICS"]);

  const out = (rpcData || {}) as Record<string, unknown>;
  return {
    success: Boolean(out.success ?? true),
    alreadyIngested: Boolean(out.already_ingested),
    statementId: (out.statement_id as string | null) ?? null,
    sourceType,
    holdingsAdded: Number(out.holdings_added || 0),
    holdingsUpdated: Number(out.holdings_updated || 0),
    transactionsImported: Number(out.transactions_imported || 0),
    duplicatesSkipped: Number(out.duplicates_skipped || 0),
  };
}
