import { getCachedData, setCachedData } from "@/utils/redis";
import { coalesceInFlight } from "@/utils/coalesce";
import { logger } from "@/utils/logger";
import {
  TaxRuleOverride,
  TaxRuleOverrideSchema,
  TaxRuleSet,
  TaxSlab,
  getCurrentIndianAssessmentYear,
  getFiscalYearDateRange,
  resolveTaxYearPreset,
} from "@/utils/taxRules";

export interface AutoTaxUpdateRecord {
  assessmentYear: string;
  financialYear: string;
  source: "feed" | "gemini_search" | "builtin";
  checkedAt: string;
  updated: boolean;
  approvalStatus: "BUILTIN" | "PENDING_APPROVAL";
  requiresApproval: boolean;
  autoActivated: false;
  rulesVersion: string;
  statuteReference: string;
  citations: string[];
  authoritativeCitations: string[];
  proposedOverride: TaxRuleOverride | null;
  /** Always null: auto-discovered rules require explicit user/admin approval before affecting calculations. */
  override: null;
}

const AUTO_CHECK_TTL_SECONDS = 24 * 60 * 60; // Check at most once per day automatically
const autoMemoryCache = new Map<string, { expiresAt: number; record: AutoTaxUpdateRecord }>();

export function resetAutoTaxCache(): void {
  autoMemoryCache.clear();
}

function getAutoCacheKey(ay: string): string {
  return `arthax:tax_rules:auto:v1:${ay}`;
}

function isValidProgressiveSlabs(slabs: TaxSlab[] | undefined): boolean {
  if (!slabs || slabs.length < 2) return false;
  let prev = 0;
  for (let i = 0; i < slabs.length; i++) {
    const s = slabs[i];
    if (s.rate < 0 || s.rate > 0.6) return false;
    if (i === slabs.length - 1) {
      if (s.upTo !== null) return false;
    } else {
      if (s.upTo === null || s.upTo <= prev) return false;
      prev = s.upTo;
    }
  }
  return true;
}

function validateSafeOverride(raw: unknown): TaxRuleOverride | null {
  const parsed = TaxRuleOverrideSchema.safeParse(raw);
  if (!parsed.success) return null;
  const ov = parsed.data;
  if (ov.newRegime?.slabs && !isValidProgressiveSlabs(ov.newRegime.slabs)) return null;
  if (ov.oldRegime?.slabs && !isValidProgressiveSlabs(ov.oldRegime.slabs)) return null;
  return ov;
}

function rulesDifferMaterially(base: TaxRuleSet, merged: TaxRuleSet): boolean {
  return JSON.stringify(base) !== JSON.stringify(merged);
}

function isSafeExternalHttpsUrl(rawUrl: string): string | null {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== "https:" || parsed.username || parsed.password) {
      return null;
    }
    const host = parsed.hostname.toLowerCase();
    if (
      host === "localhost" ||
      host.endsWith(".local") ||
      host.endsWith(".internal") ||
      /^127\./.test(host) ||
      /^10\./.test(host) ||
      /^192\.168\./.test(host) ||
      /^169\.254\./.test(host) ||
      /^172\.(1[6-9]|2\d|3[01])\./.test(host) ||
      host === "::1" ||
      host.startsWith("fc") ||
      host.startsWith("fd") ||
      host.startsWith("fe80")
    ) {
      return null;
    }
    return parsed.toString();
  } catch {
    return null;
  }
}

function isAuthoritativeGovTaxUrl(rawUrl: string): boolean {
  const safeUrl = isSafeExternalHttpsUrl(rawUrl);
  if (!safeUrl) return false;
  try {
    const host = new URL(safeUrl).hostname.toLowerCase().replace(/\.$/, "");
    return (
      host === "gov.in" ||
      host.endsWith(".gov.in") ||
      host === "nic.in" ||
      host.endsWith(".nic.in") ||
      host === "rbi.org.in" ||
      host.endsWith(".rbi.org.in")
    );
  } catch {
    return false;
  }
}

async function fetchFromFeedUrl(
  feedUrl: string,
  assessmentYear: string
): Promise<{ override: TaxRuleOverride; citations: string[]; authoritativeCitations: string[] } | null> {
  const safeUrl = isSafeExternalHttpsUrl(feedUrl);
  if (!safeUrl) {
    logger.warn("Blocked unsafe TAX_RULES_FEED_URL (requires public HTTPS endpoint)", "TaxAutoUpdater");
    return null;
  }
  try {
    const res = await fetch(safeUrl, {
      headers: { Accept: "application/json" },
      redirect: "error",
      signal: AbortSignal.timeout(5000),
    });
    if (!res.ok) return null;
    const json = (await res.json()) as Record<string, unknown>;
    const candidate =
      (json?.years && typeof json.years === "object"
        ? (json.years as Record<string, unknown>)[assessmentYear]
        : undefined) ??
      (json?.[assessmentYear] !== undefined ? json[assessmentYear] : undefined) ??
      json?.current ??
      json;
    const valid = validateSafeOverride(candidate);
    if (!valid) return null;

    const rawFeedCitations = Array.isArray((json as { citations?: unknown }).citations)
      ? ((json as { citations: unknown[] }).citations as unknown[])
      : Array.isArray((candidate as { citations?: unknown })?.citations)
        ? (((candidate as { citations: unknown[] }).citations) as unknown[])
        : [];
    const citations = [
      safeUrl,
      ...rawFeedCitations.filter((u): u is string => typeof u === "string" && isSafeExternalHttpsUrl(u) !== null),
    ].slice(0, 6);
    const authoritativeCitations = citations.filter(isAuthoritativeGovTaxUrl);

    if (authoritativeCitations.length === 0) {
      logger.warn(
        "Rejected TAX_RULES_FEED_URL candidate lacking authoritative Government of India citations (*.gov.in / *.nic.in / rbi.org.in)",
        "TaxAutoUpdater"
      );
      return null;
    }

    return { override: valid, citations, authoritativeCitations };
  } catch {
    return null;
  }
}

async function fetchFromGeminiGroundedSearch(
  assessmentYear: string,
  financialYear: string
): Promise<{ override: TaxRuleOverride; citations: string[]; authoritativeCitations: string[] } | null> {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) return null;

  const prompt = `Search official Government of India Income Tax Department / Union Budget / Finance Act announcements for Indian financial year ${financialYear} (Assessment Year ${assessmentYear}).
Return ONLY a valid JSON object (no markdown fences) matching this exact structure for ${financialYear} individual resident rules:
{
  "rulesVersion": "string naming latest Finance Act / Budget / Income-tax Act in force for FY ${financialYear}",
  "statuteReference": "string citation",
  "equity": { "ltcgThresholdDays": 365, "stcgRate": 0.20, "ltcgRate": 0.125, "ltcgExemptionLimit": 125000 },
  "bullion": { "ltcgThresholdDays": 730, "ltcgRate": 0.125 },
  "bondsListed": { "ltcgThresholdDays": 365, "ltcgRate": 0.125 },
  "cryptoVda": { "flatRate": 0.30, "cessRate": 0.04, "allowLossSetoff": false },
  "newRegime": {
    "standardDeduction": 75000,
    "rebate87aMaxIncome": 1200000,
    "rebate87aMaxAmount": 60000,
    "marginalRelief87a": true,
    "slabs": [
      { "upTo": 400000, "rate": 0 },
      { "upTo": 800000, "rate": 0.05 },
      { "upTo": 1200000, "rate": 0.10 },
      { "upTo": 1600000, "rate": 0.15 },
      { "upTo": 2000000, "rate": 0.20 },
      { "upTo": 2400000, "rate": 0.25 },
      { "upTo": null, "rate": 0.30 }
    ]
  }
}
All rates must be decimals (e.g. 0.125 for 12.5%, 0.20 for 20%) and amounts in INR.`;

  try {
    const res = await fetch(
      "https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent",
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-goog-api-key": apiKey,
        },
        signal: AbortSignal.timeout(10000),
        body: JSON.stringify({
          contents: [{ parts: [{ text: prompt }] }],
          tools: [{ google_search: {} }],
          generationConfig: { temperature: 0.1, maxOutputTokens: 1200 },
        }),
      }
    );
    if (!res.ok) return null;

    const data = await res.json();
    const rawText: string | undefined = data?.candidates?.[0]?.content?.parts?.[0]?.text;
    if (!rawText) return null;

    const cleaned = rawText
      .replace(/^```(?:json)?\s*/i, "")
      .replace(/\s*```$/i, "")
      .trim();
    const startIdx = cleaned.indexOf("{");
    const endIdx = cleaned.lastIndexOf("}");
    if (startIdx === -1 || endIdx <= startIdx) return null;

    const parsedJson = JSON.parse(cleaned.slice(startIdx, endIdx + 1));
    const valid = validateSafeOverride(parsedJson);
    if (!valid) return null;

    const chunks = data?.candidates?.[0]?.groundingMetadata?.groundingChunks;
    const citations: string[] = Array.isArray(chunks)
      ? chunks
          .map((c: { web?: { uri?: string } }) => c?.web?.uri)
          .filter((u: unknown): u is string => typeof u === "string" && isSafeExternalHttpsUrl(u) !== null)
          .slice(0, 5)
      : [];
    const authoritativeCitations = citations.filter(isAuthoritativeGovTaxUrl);

    if (authoritativeCitations.length === 0) {
      logger.warn(
        "Rejected grounded tax rule proposal without authoritative *.gov.in / *.nic.in citations",
        "TaxAutoUpdater"
      );
      return null;
    }

    return { override: valid, citations, authoritativeCitations };
  } catch (err) {
    logger.warn("Grounded tax rule auto-check failed, keeping statutory rules", "TaxAutoUpdater", {
      error: err instanceof Error ? err.message : String(err),
    });
    return null;
  }
}

/**
 * Reads cached auto-updated tax rule overrides for the current fiscal year (0ms if in memory).
 */
export async function getCachedAutoTaxRecord(
  assessmentYear: string = getCurrentIndianAssessmentYear()
): Promise<AutoTaxUpdateRecord | null> {
  const normAy = resolveTaxYearPreset(assessmentYear).assessmentYear;
  const mem = autoMemoryCache.get(normAy);
  if (mem && mem.expiresAt > Date.now()) {
    return mem.record;
  }

  const redisCached = await getCachedData<AutoTaxUpdateRecord>(getAutoCacheKey(normAy));
  if (redisCached) {
    autoMemoryCache.set(normAy, {
      expiresAt: Date.now() + AUTO_CHECK_TTL_SECONDS * 1000,
      record: redisCached,
    });
    return redisCached;
  }
  return null;
}

/**
 * Automatically checks for updated Indian statutory tax rates/slabs for the current fiscal year
 * from either TAX_RULES_FEED_URL or Gemini Google Search Grounding (cached 24h in Redis/memory).
 */
export async function checkAndAutoUpdateTaxRules(options?: {
  force?: boolean;
  assessmentYear?: string;
}): Promise<AutoTaxUpdateRecord> {
  const ay = resolveTaxYearPreset(options?.assessmentYear || getCurrentIndianAssessmentYear()).assessmentYear;
  const { financialYear } = getFiscalYearDateRange(ay);
  const baselinePreset = resolveTaxYearPreset(ay);

  if (!options?.force) {
    const cached = await getCachedAutoTaxRecord(ay);
    if (cached) return cached;
  }

  return coalesceInFlight(`tax_auto_update:${ay}:${options?.force ? "force" : "normal"}`, async () => {
    if (!options?.force) {
      const rechecked = await getCachedAutoTaxRecord(ay);
      if (rechecked) return rechecked;
    }

    let candidate: {
      override: TaxRuleOverride;
      citations: string[];
      authoritativeCitations: string[];
      source: "feed" | "gemini_search";
    } | null = null;

    if (process.env.TAX_RULES_FEED_URL) {
      const feedRes = await fetchFromFeedUrl(process.env.TAX_RULES_FEED_URL, ay);
      if (feedRes) candidate = { ...feedRes, source: "feed" };
    }

    if (!candidate && process.env.GEMINI_API_KEY) {
      const geminiRes = await fetchFromGeminiGroundedSearch(ay, financialYear);
      if (geminiRes) candidate = { ...geminiRes, source: "gemini_search" };
    }

    const nowIso = new Date().toISOString();
    let record: AutoTaxUpdateRecord;

    if (candidate) {
      const mergedPreset = resolveTaxYearPreset(ay, candidate.override);
      const updated = rulesDifferMaterially(baselinePreset.rules, mergedPreset.rules);
      record = {
        assessmentYear: ay,
        financialYear,
        source: candidate.source,
        checkedAt: nowIso,
        updated,
        approvalStatus: updated ? "PENDING_APPROVAL" : "BUILTIN",
        requiresApproval: updated,
        autoActivated: false,
        rulesVersion: mergedPreset.rulesVersion,
        statuteReference: mergedPreset.statuteReference,
        citations: candidate.citations,
        authoritativeCitations: candidate.authoritativeCitations,
        proposedOverride: updated ? candidate.override : null,
        override: null,
      };
    } else {
      record = {
        assessmentYear: ay,
        financialYear,
        source: "builtin",
        checkedAt: nowIso,
        updated: false,
        approvalStatus: "BUILTIN",
        requiresApproval: false,
        autoActivated: false,
        rulesVersion: baselinePreset.rulesVersion,
        statuteReference: baselinePreset.statuteReference,
        citations: [],
        authoritativeCitations: [],
        proposedOverride: null,
        override: null,
      };
    }

    autoMemoryCache.set(ay, {
      expiresAt: Date.now() + AUTO_CHECK_TTL_SECONDS * 1000,
      record,
    });
    await setCachedData(getAutoCacheKey(ay), record, AUTO_CHECK_TTL_SECONDS);

    if (record.updated) {
      logger.info(`Staged pending Indian tax rule proposal for AY ${ay} (awaiting explicit approval)`, "TaxAutoUpdater", {
        source: record.source,
        rulesVersion: record.rulesVersion,
        authoritativeCitations: record.authoritativeCitations,
      });
    }

    return record;
  });
}
