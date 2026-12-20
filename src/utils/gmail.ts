import { supabaseAdmin } from "@/utils/supabase/admin";
import { encryptSensitiveData, decryptSensitiveData, createServiceDelegationToken } from "@/utils/crypto";
import { logger } from "@/utils/logger";
import { invalidateCachedData, getUserCacheKey, CACHE_KEYS } from "@/utils/redis";
import { upsertStatementPasswordHint } from "@/lib/backend/passwordHints";
import { reconcileInternalTransfers } from "@/utils/transfers";
import { syncCanonicalRowsToLedger, deduplicateUnlinkedExpensesAfterStatementImport, hasConflictingMerchantSignals } from "@/utils/canonicalLedgerSync";
import { normalizeCategoryName } from "@/utils/budgetUtils";
import { validateMonetaryAmount } from "@/utils/money";
import { generateBankPasswordPermutations, BankingIdentityDetails, getBankPasswordFormatDescription } from "@/utils/bankPasswords";
import {
  checkPythonServiceReadiness,
  ensurePythonServiceOnline,
  getCalculationEngineUnreachableMessage,
  getPythonProtectionBypassHeaders,
  getPythonServiceUrl,
  getVercelPythonFallbackUrl,
} from "@/utils/pythonService";
import { fetchUserClassificationContext } from "@/lib/backend/classificationContext";
import { enrichAmbiguousTransactions, type EnrichableTransaction } from "@/utils/statementEnricher";
import { enrichAndIngestInvestmentStatement } from "@/utils/investmentIngestor";
import { reclassifyUserTransactions } from "@/lib/backend/reclassifyTransactions";
import {
  clampDateStringToLaunchCutoff,
  clampDateToLaunchCutoff,
  filterRowsFromLaunchCutoff,
  isBeforeLaunchCutoff,
  isLaunchCutoffActive,
} from "@/utils/launchCutoff";
import crypto from "crypto";

interface GoogleTokenRefreshDetailed {
  ok: boolean;
  accessToken?: string;
  expiresIn?: number;
  revoked?: boolean;
  error?: string;
}

async function refreshGoogleAccessTokenDetailed(
  encryptedRefreshToken: string
): Promise<GoogleTokenRefreshDetailed> {
  let refreshToken: string | null = null;
  try {
    refreshToken = decryptSensitiveData(encryptedRefreshToken, "gmail-tokens");
  } catch {
    refreshToken = null;
  }
  if (!refreshToken) {
    logger.warn("No refresh token available to refresh Google access token", "GmailService");
    return { ok: false, revoked: true, error: "Missing or undecryptable Google refresh token" };
  }

  const clientId = process.env.GOOGLE_CLIENT_ID || process.env.GMAIL_CLIENT_ID;
  const clientSecret = process.env.GOOGLE_CLIENT_SECRET || process.env.GMAIL_CLIENT_SECRET;

  if (!clientId || !clientSecret) {
    logger.warn("GOOGLE_CLIENT_ID or GOOGLE_CLIENT_SECRET not configured", "GmailService");
    return { ok: false, revoked: false, error: "Google OAuth client credentials not configured" };
  }

  try {
    const res = await fetch("https://oauth2.googleapis.com/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        client_id: clientId,
        client_secret: clientSecret,
        refresh_token: refreshToken,
        grant_type: "refresh_token",
      }),
      signal: AbortSignal.timeout(8_000),
    });

    if (!res.ok) {
      const errText = await res.text().catch(() => "");
      const isRevoked =
        res.status === 400 ||
        res.status === 401 ||
        errText.includes("invalid_grant") ||
        errText.includes("unauthorized_client");
      logger.error("Failed to refresh Google OAuth token", "GmailService", undefined, {
        status: res.status,
        revoked: isRevoked,
        error: errText.slice(0, 300),
      });
      return { ok: false, revoked: isRevoked, error: `Google OAuth refresh HTTP ${res.status}` };
    }

    const data = (await res.json().catch(() => null)) as { access_token?: string; expires_in?: number } | null;
    if (!data?.access_token) {
      logger.error("Google OAuth refresh returned empty access_token", "GmailService");
      return { ok: false, revoked: false, error: "Google OAuth refresh returned no access token" };
    }
    return {
      ok: true,
      accessToken: data.access_token,
      expiresIn: data.expires_in || 3600,
    };
  } catch (err: unknown) {
    logger.error("Exception during Google OAuth token refresh", "GmailService", err);
    return { ok: false, revoked: false, error: err instanceof Error ? err.message : "Network error" };
  }
}

/**
 * Resolves password candidates for a user strictly from user-authorized hints.
 * Enforces zero guessing from personal info or account numbers, in-memory decryption,
 * preserves specific candidate passwords first, and bounds candidates up to 20 attempts.
 * Secrets are decrypted securely in memory and never logged or exposed.
 */
export async function fetchUserPasswordCandidates(userId: string): Promise<string[]> {
  const specificCandidates: string[] = [];
  const permutationCandidates: string[] = [];

  let userName: string | null = null;
  try {
    const userQuery = supabaseAdmin.from("user_settings");
    if (userQuery && typeof userQuery.select === "function") {
      const { data: userSettings } = await userQuery
        .select("name")
        .eq("id", userId)
        .maybeSingle();
      userName = userSettings?.name || null;
    }
  } catch {
    // Ignore if user_settings is unmocked or table not ready
  }

  try {
    // Fetch encrypted hints strictly from statement_password_hints
    const { data: hints } = await supabaseAdmin
      .from("statement_password_hints")
      .select("encrypted_secret, hint_pattern")
      .eq("user_id", userId);

    if (hints && hints.length > 0) {
      for (const h of hints) {
        if (h.encrypted_secret) {
          const decrypted = decryptSensitiveData(h.encrypted_secret, "statement-passwords");
          if (decrypted && typeof decrypted === "string") {
            const trimmed = decrypted.trim();
            // If stored as structured banking identity JSON (PAN, DOB, Phone)
            if (trimmed.startsWith("{") && trimmed.endsWith("}")) {
              try {
                const parsed: BankingIdentityDetails = JSON.parse(trimmed);
                if (!parsed.name && userName) {
                  parsed.name = userName;
                }
                const perms = generateBankPasswordPermutations(parsed);
                for (const p of perms) {
                  if (p && !permutationCandidates.includes(p)) {
                    permutationCandidates.push(p);
                  }
                }
              } catch {
                if (trimmed && !specificCandidates.includes(trimmed)) {
                  specificCandidates.push(trimmed);
                }
              }
            } else if (trimmed) {
              if (h.hint_pattern === "AUTO_PERMUTATION") {
                if (!permutationCandidates.includes(trimmed)) {
                  permutationCandidates.push(trimmed);
                }
              } else {
                if (!specificCandidates.includes(trimmed)) {
                  specificCandidates.push(trimmed);
                }
              }
            }
          }
        }
      }
    }
  } catch {
    logger.warn("Could not load authorized password hints for user", "GmailService", { userId });
  }

  // Preserve specific candidate passwords first, followed by permutations
  const combined: string[] = [];
  for (const c of specificCandidates) {
    if (!combined.includes(c)) {
      combined.push(c);
    }
  }
  for (const c of permutationCandidates) {
    if (!combined.includes(c)) {
      combined.push(c);
    }
  }

  // Bound candidates up to 20 candidates
  return combined.slice(0, 20);
}

export async function fetchUserSavedPan(userId: string): Promise<string | undefined> {
  try {
    const { data: hints } = await supabaseAdmin
      .from("statement_password_hints")
      .select("encrypted_secret")
      .eq("user_id", userId);
    if (!hints) return undefined;
    for (const h of hints) {
      if (!h.encrypted_secret) continue;
      const decrypted = decryptSensitiveData(h.encrypted_secret, "statement-passwords");
      if (decrypted && decrypted.trim().startsWith("{")) {
        try {
          const parsed = JSON.parse(decrypted.trim()) as BankingIdentityDetails;
          if (parsed.pan && /^[A-Z]{5}\d{4}[A-Z]$/i.test(parsed.pan.trim())) {
            return parsed.pan.trim().toUpperCase();
          }
        } catch {}
      }
    }
  } catch {
    // Non-blocking PAN lookup
  }
  return undefined;
}

export interface GmailSyncOptions {
  maxMessages?: number;
  afterDate?: string;
  lookbackDays?: number;
  customQuery?: string;
  baseUrl?: string;
  passwords?: string[];
  bankPasswords?: Record<string, string>;
  storePasswords?: boolean;
  timeBudgetSeconds?: number;
}

export interface GmailSyncResult {
  success: boolean;
  statementsCount: number;
  casStatementsCount?: number;
  investmentTransactionsImported?: number;
  alertTransactionsImported?: number;
  reclassifiedCount?: number;
  skippedPanMismatchCount?: number;
  messagesScanned?: number;
  skippedNonFinancial?: number;
  transactionsImported: number;
  transactionsExtracted?: number;
  duplicatesSkipped: number;
  transfersMatched?: number;
  failedCount?: number;
  accountsCreated?: string[];
  status?: "COMPLETED" | "PARTIAL" | "FAILED";
  error?: string;
  passwordRequired?: boolean;
  passwordBanks?: string[];
  passwordHints?: Record<string, string>;
  passwordRequiredStatements?: Array<{
    fileName: string;
    bankName: string;
    formatHint?: string;
    errorCode?: string;
  }>;
  rateLimited?: boolean;
  retryAfterSeconds?: number;
  timeBudgetExceeded?: boolean;
  serviceUnavailable?: boolean;
  details?: Record<string, unknown>;
}

const inFlightUserSyncs = new Map<string, Promise<GmailSyncResult>>();
const gmailQuotaCooldownUntil = new Map<string, number>();

export function resetGmailSyncGuardsForTests(): void {
  inFlightUserSyncs.clear();
  gmailQuotaCooldownUntil.clear();
}

function getGmailCooldownRemainingSeconds(userId: string): number {
  const until = gmailQuotaCooldownUntil.get(userId);
  if (!until) return 0;
  const remainingMs = until - Date.now();
  if (remainingMs <= 0) {
    gmailQuotaCooldownUntil.delete(userId);
    return 0;
  }
  return Math.ceil(remainingMs / 1000);
}

function setGmailQuotaCooldown(userId: string, seconds: number): number {
  const clamped = Math.max(30, Math.min(300, Math.round(seconds || 65)));
  gmailQuotaCooldownUntil.set(userId, Date.now() + clamped * 1000);
  return clamped;
}

export const MAX_ATTACHMENT_PARSE_RETRIES = 3;

export const ACTIVE_STATEMENT_PARSER_VERSIONS: Record<string, string> = {
  SBI: "2.1.0",
  GENERIC_CSV: "2.1.0",
  DEFAULT: "2.0.0",
};

export function getExpectedStatementParserVersion(bankName?: string | null): string {
  const norm = String(bankName || "").trim().toUpperCase();
  if (norm.includes("SBI") || norm.includes("STATE BANK")) {
    return ACTIVE_STATEMENT_PARSER_VERSIONS.SBI;
  }
  if (norm === "GENERIC_CSV") {
    return ACTIVE_STATEMENT_PARSER_VERSIONS.GENERIC_CSV;
  }
  return ACTIVE_STATEMENT_PARSER_VERSIONS.DEFAULT;
}

export function computeAttachmentRetryBackoffMs(retryCount: number): number {
  const exp = Math.max(0, Math.min(4, retryCount - 1));
  return Math.min(24, Math.pow(4, exp)) * 60 * 60 * 1000;
}

interface PriorAttachmentJobState {
  retryCount: number;
  parserVersion: string | null;
}

const PYTHON_GATEWAY_RETRY_DELAY_MS = 3500;

function sanitizePythonHttpErrorText(status: number, rawText: string): string {
  const trimmed = String(rawText || "").trim();
  if (!trimmed) return `HTTP ${status}`;
  if (/^\s*<(?:!doctype|html)\b/i.test(trimmed) || /<\/html>/i.test(trimmed)) {
    return `HTTP ${status}: Calculation engine gateway error`;
  }
  return trimmed.slice(0, 500);
}

async function loadProcessedGmailSkips(
  userId: string,
  options?: { hasUserProvidedPasswords?: boolean }
): Promise<{
  skipMessageIds: string[];
  skipAttachmentKeys: string[];
  priorJobStates: Map<string, PriorAttachmentJobState>;
}> {
  const skipAttachmentKeys: string[] = [];
  const skipAttachmentKeySet = new Set<string>();
  const priorJobStates = new Map<string, PriorAttachmentJobState>();
  const msgStatus = new Map<string, { allSettled: boolean }>();
  const hasUserProvidedPasswords = Boolean(options?.hasUserProvidedPasswords);
  try {
    const table = supabaseAdmin.from("statement_attachment_jobs");
    if (!table || typeof table.select !== "function") {
      return { skipMessageIds: [], skipAttachmentKeys: [], priorJobStates };
    }
    interface PriorAttachmentQueryRow {
      message_id?: string | null;
      attachment_id?: string | null;
      filename?: string | null;
      status?: string | null;
      error_code?: string | null;
      bank_name?: string | null;
      retry_count?: number | null;
      updated_at?: string | null;
      metadata?: Record<string, unknown> | null;
    }

    const baseQuery = table
      .select("message_id, attachment_id, filename, status, error_code, bank_name, retry_count, updated_at, metadata")
      .eq("user_id", userId);
    type ChainableQuery = typeof baseQuery & {
      order?: (col: string, opts?: { ascending?: boolean }) => ChainableQuery;
      limit?: (n: number) => ChainableQuery;
    };
    let query: ChainableQuery = baseQuery as ChainableQuery;
    if (typeof query?.order === "function") {
      query = query.order("updated_at", { ascending: false });
    }
    if (typeof query?.limit === "function") {
      query = query.limit(1000);
    }
    const res = await query;
    const rawRows: PriorAttachmentQueryRow[] = Array.isArray(res?.data) ? (res.data as PriorAttachmentQueryRow[]) : [];
    const sortedRows = rawRows
      .map((r, idx) => ({
        row: r,
        idx,
        ts: r?.updated_at ? Date.parse(String(r.updated_at)) : NaN,
      }))
      .sort((a, b) => {
        const aOk = Number.isFinite(a.ts);
        const bOk = Number.isFinite(b.ts);
        if (aOk && bOk && a.ts !== b.ts) return b.ts - a.ts;
        return a.idx - b.idx;
      });

    // Deduplicate historical rows per (message_id, filename) so a newer RECONCILED run
    // overrides prior FAILED rows whose rotating Gmail attachment_id caused duplicates.
    const seenAttachments = new Set<string>();
    const nowMs = Date.now();
    for (const { row } of sortedRows) {
      const msgId = String(row?.message_id || "").trim();
      const attId = String(row?.attachment_id || "").trim();
      const fnLower = String(row?.filename || "").trim().toLowerCase();
      const dedupKey = msgId
        ? fnLower
          ? `${msgId}::fn:${fnLower}`
          : attId
            ? `${msgId}::att:${attId}`
            : ""
        : "";
      if (dedupKey) {
        if (seenAttachments.has(dedupKey)) {
          continue;
        }
        seenAttachments.add(dedupKey);
      }

      const status = String(row?.status || "").toUpperCase();
      const errCode = String(row?.error_code || "").toUpperCase();
      const meta =
        row?.metadata && typeof row.metadata === "object"
          ? (row.metadata as Record<string, unknown>)
          : {};
      const isDismissed = Boolean(meta.dismissed === true);
      const retryCount = Number.isFinite(Number(row?.retry_count)) ? Math.max(0, Number(row.retry_count)) : 0;
      const recordedParserVer = typeof meta.parser_version === "string" && meta.parser_version.trim()
        ? meta.parser_version.trim()
        : null;
      const expectedParserVer = getExpectedStatementParserVersion(row?.bank_name);

      if (msgId && (attId || fnLower)) {
        const stateObj = {
          retryCount,
          parserVersion: recordedParserVer,
        };
        if (attId) {
          priorJobStates.set(`${msgId}:${attId}`, stateObj);
        }
        if (fnLower) {
          priorJobStates.set(`${msgId}::fn:${fnLower}`, stateObj);
        }
      }

      const isTerminalSettled =
        status === "RECONCILED" ||
        status === "COMPLETED" ||
        status === "IMPORTED" ||
        status === "PARSED" ||
        isDismissed ||
        errCode === "NON_FINANCIAL_DOCUMENT" ||
        errCode === "NON_BANK_INVESTMENT_DOCUMENT" ||
        errCode === "PAN_MISMATCH" ||
        errCode === "SKIPPED_PAN_MISMATCH" ||
        errCode === "EMPTY_DOCUMENT_TEXT" ||
        errCode === "DISMISSED";

      let isRetryDeferredOrCapped = false;
      if (!isTerminalSettled && (status === "FAILED" || status === "RETRY_PENDING") && retryCount >= 1) {
        const isPasswordFailure = errCode === "PASSWORD_REQUIRED" || errCode === "PASSWORD_INCORRECT";
        const parserUpgraded = recordedParserVer !== expectedParserVer;
        if (hasUserProvidedPasswords && isPasswordFailure) {
          isRetryDeferredOrCapped = false;
        } else if (parserUpgraded) {
          isRetryDeferredOrCapped = false;
        } else if (retryCount >= MAX_ATTACHMENT_PARSE_RETRIES) {
          isRetryDeferredOrCapped = true;
        } else {
          const updatedAtMs = row?.updated_at ? Date.parse(String(row.updated_at)) : NaN;
          if (Number.isFinite(updatedAtMs)) {
            const backoffMs = computeAttachmentRetryBackoffMs(retryCount);
            if (nowMs - updatedAtMs < backoffMs) {
              isRetryDeferredOrCapped = true;
            }
          }
        }
      }

      const isSettled = isTerminalSettled || isRetryDeferredOrCapped;

      if (msgId && isSettled) {
        if (attId) {
          const attKey = `${msgId}:${attId}`;
          if (!skipAttachmentKeySet.has(attKey)) {
            skipAttachmentKeySet.add(attKey);
            skipAttachmentKeys.push(attKey);
          }
        }
        if (fnLower) {
          const fnKey = `${msgId}::filename:${fnLower}`;
          if (!skipAttachmentKeySet.has(fnKey)) {
            skipAttachmentKeySet.add(fnKey);
            skipAttachmentKeys.push(fnKey);
          }
        }
      }
      if (msgId && !msgId.startsWith("msg_")) {
        const prev = msgStatus.get(msgId);
        msgStatus.set(msgId, {
          allSettled: prev ? prev.allSettled && isSettled : isSettled,
        });
      }
    }
  } catch {
    // Non-blocking optimization; safe to fall back to full scan if table query unavailable
  }

  const skipMessageIds: string[] = [];
  for (const [msgId, info] of msgStatus.entries()) {
    if (info.allSettled) {
      skipMessageIds.push(msgId);
      if (skipMessageIds.length >= 500) break;
    }
  }

  return {
    skipMessageIds,
    skipAttachmentKeys: skipAttachmentKeys.slice(0, 1000),
    priorJobStates,
  };
}

export function isGenericBankIdentifier(bankName?: string | null): boolean {
  const normalized = String(bankName || "")
    .trim()
    .toUpperCase()
    .replace(/[\s-]+/g, "_");
  return (
    !normalized ||
    normalized === "BANK" ||
    normalized === "GENERIC" ||
    normalized === "GENERIC_PDF" ||
    normalized === "GENERIC_CSV" ||
    normalized === "UNKNOWN" ||
    normalized === "UNKNOWN_BANK" ||
    normalized === "MUTUAL_FUND_CAS"
  );
}

export function normalizeBankName(bankName: string): { key: string; displayName: string } {
  const lower = (bankName || "").toLowerCase().trim();
  if (lower.includes("sbi") || lower.includes("state bank")) {
    return { key: "sbi", displayName: "SBI Savings Account" };
  }
  if (lower.includes("hdfc")) {
    return { key: "hdfc", displayName: "HDFC Bank Account" };
  }
  if (lower.includes("icici")) {
    return { key: "icici", displayName: "ICICI Bank Account" };
  }
  if (lower.includes("axis") || lower.includes("utib")) {
    return { key: "axis", displayName: "Axis Bank Account" };
  }
  if (lower.includes("kotak")) {
    return { key: "kotak", displayName: "Kotak Mahindra Bank" };
  }
  if (lower.includes("pnb") || lower.includes("punjab national")) {
    return { key: "pnb", displayName: "PNB Savings Account" };
  }
  if (lower.includes("baroda") || lower.includes("bob")) {
    return { key: "baroda", displayName: "Bank of Baroda" };
  }
  if (lower.includes("canara")) {
    return { key: "canara", displayName: "Canara Bank" };
  }
  if (lower.includes("union")) {
    return { key: "union", displayName: "Union Bank of India" };
  }
  if (lower.includes("indian_bank") || lower.includes("indian bank") || lower.includes("indianbank") || lower.includes("indbank") || lower === "idib") {
    return { key: "indian_bank", displayName: "Indian Bank Account" };
  }
  if (lower.includes("indusind") || lower.includes("indus")) {
    return { key: "indusind", displayName: "IndusInd Bank Account" };
  }
  if (lower.includes("yes bank") || lower.includes("yesbank")) {
    return { key: "yes_bank", displayName: "Yes Bank Account" };
  }
  if (lower.includes("idfc")) {
    return { key: "idfc", displayName: "IDFC FIRST Bank Account" };
  }
  if (lower.includes("federal")) {
    return { key: "federal", displayName: "Federal Bank Account" };
  }
  if (lower.includes("bank of india") || lower.includes("boi")) {
    return { key: "boi", displayName: "Bank of India Account" };
  }
  if (lower.includes("central bank")) {
    return { key: "central_bank", displayName: "Central Bank of India" };
  }
  if (lower.includes("rbl")) {
    return { key: "rbl", displayName: "RBL Bank Account" };
  }
  if (lower.includes("standard chartered") || lower.includes("scb")) {
    return { key: "scb", displayName: "Standard Chartered Bank" };
  }
  if (lower.includes("hsbc")) {
    return { key: "hsbc", displayName: "HSBC Bank Account" };
  }
  if (lower.includes("citibank") || lower.includes("citi")) {
    return { key: "citibank", displayName: "Citibank Account" };
  }
  const rawClean = (bankName || "Unknown Bank").replace(/_/g, " ").trim();
  const cleanName = rawClean.length > 0 ? rawClean : "Unknown Bank";
  const title = cleanName.charAt(0).toUpperCase() + cleanName.slice(1);
  return { key: lower || "bank", displayName: title.endsWith("Account") || title.endsWith("Bank") ? title : `${title} Account` };
}

/**
 * Executes statement sync and financial ingestion pipeline for a given user.
 */
export async function syncUserGmailStatements(
  userId: string,
  options?: GmailSyncOptions
): Promise<GmailSyncResult> {
  const cooldownRemaining = getGmailCooldownRemainingSeconds(userId);
  if (cooldownRemaining > 0) {
    return {
      success: false,
      statementsCount: 0,
      transactionsImported: 0,
      duplicatesSkipped: 0,
      transfersMatched: 0,
      failedCount: 0,
      status: "FAILED",
      rateLimited: true,
      retryAfterSeconds: cooldownRemaining,
      error: `Gmail API rate limit cooldown active. Please wait ${cooldownRemaining}s before syncing again.`,
    };
  }

  const existingInFlight = inFlightUserSyncs.get(userId);
  if (existingInFlight) {
    return existingInFlight;
  }

  const runPromise = executeSyncUserGmailStatements(userId, options).finally(() => {
    if (inFlightUserSyncs.get(userId) === runPromise) {
      inFlightUserSyncs.delete(userId);
    }
  });
  inFlightUserSyncs.set(userId, runPromise);
  return runPromise;
}

async function executeSyncUserGmailStatements(
  userId: string,
  options?: GmailSyncOptions
): Promise<GmailSyncResult> {
  // 1. Fetch user's Gmail integration
  const { data: integration, error: intErr } = await supabaseAdmin
    .from("gmail_integrations")
    .select("*")
    .eq("user_id", userId)
    .maybeSingle();

  if (intErr || !integration) {
    return {
      success: false,
      statementsCount: 0,
      transactionsImported: 0,
      duplicatesSkipped: 0,
      transfersMatched: 0,
      failedCount: 0,
      status: "FAILED",
      error: "Gmail integration not configured",
    };
  }

  if (integration.sync_status === "DISCONNECTED" || integration.sync_status === "PENDING_AUTH") {
    return {
      success: false,
      statementsCount: 0,
      transactionsImported: 0,
      duplicatesSkipped: 0,
      transfersMatched: 0,
      failedCount: 0,
      status: "FAILED",
      error: "Gmail integration is not connected",
    };
  }

  // 2. Token refresh check
  let accessToken: string | null = null;
  let refreshedInThisSync = false;
  const isExpired = !integration.token_expiry || new Date(integration.token_expiry) <= new Date(Date.now() + 60000);

  if (isExpired) {
    if (!integration.refresh_token_encrypted) {
      await supabaseAdmin
        .from("gmail_integrations")
        .update({
          sync_status: "EXPIRED",
          error_details: "Google OAuth token expired and no refresh token is stored. Please reconnect Google.",
          updated_at: new Date().toISOString(),
        })
        .eq("id", integration.id)
        .eq("user_id", userId);
      return {
        success: false,
        statementsCount: 0,
        transactionsImported: 0,
        duplicatesSkipped: 0,
        transfersMatched: 0,
        failedCount: 0,
        status: "FAILED",
        error: "Google OAuth token expired",
      };
    }

    const refreshed = await refreshGoogleAccessTokenDetailed(integration.refresh_token_encrypted);
    if (refreshed.ok && refreshed.accessToken) {
      accessToken = refreshed.accessToken;
      refreshedInThisSync = true;
      const newExpiry = new Date(Date.now() + (refreshed.expiresIn || 3600) * 1000).toISOString();
      const encAccess = encryptSensitiveData(accessToken, "gmail-tokens");

      await supabaseAdmin
        .from("gmail_integrations")
        .update({
          access_token_encrypted: encAccess,
          token_expiry: newExpiry,
          sync_status: "ACTIVE",
          error_details: null,
          updated_at: new Date().toISOString(),
        })
        .eq("id", integration.id)
        .eq("user_id", userId);
    } else {
      if (refreshed.revoked) {
        await supabaseAdmin
          .from("gmail_integrations")
          .update({
            sync_status: "EXPIRED",
            error_details: "OAuth token expired and refresh failed",
            updated_at: new Date().toISOString(),
          })
          .eq("id", integration.id)
          .eq("user_id", userId);
      }
      return {
        success: false,
        statementsCount: 0,
        transactionsImported: 0,
        duplicatesSkipped: 0,
        transfersMatched: 0,
        failedCount: 0,
        status: "FAILED",
        error: refreshed.revoked
          ? "Google OAuth token expired"
          : refreshed.error || "Temporary error refreshing Google OAuth token",
      };
    }
  } else if (integration.access_token_encrypted) {
    try {
      accessToken = decryptSensitiveData(integration.access_token_encrypted, "gmail-tokens");
    } catch {
      accessToken = null;
    }
  }

  if (!accessToken) {
    return {
      success: false,
      statementsCount: 0,
      transactionsImported: 0,
      duplicatesSkipped: 0,
      transfersMatched: 0,
      failedCount: 0,
      status: "FAILED",
      error: "No valid access token available",
    };
  }

  // 3. Store user-provided bank passwords if requested for future automated statements
  if (options?.bankPasswords && Object.keys(options.bankPasswords).length > 0) {
    for (const [bank, pwd] of Object.entries(options.bankPasswords)) {
      if (!pwd || typeof pwd !== "string" || !pwd.trim()) continue;
      const cleanPwd = pwd.trim();
      const normBank = bank.trim().toUpperCase();

      if (options.storePasswords !== false) {
        try {
          const encSecret = encryptSensitiveData(cleanPwd, "statement-passwords");
          const saveRes = await upsertStatementPasswordHint({
            userId,
            bankName: normBank,
            hintPattern: "BANK_PASSWORD",
            encryptedSecret: encSecret,
          });
          if (saveRes.error) {
            logger.warn(`Failed to store password hint for bank ${normBank}`, "GmailService", { error: saveRes.error.message });
          }
        } catch (saveErr) {
          logger.warn(`Failed to store password hint for bank ${normBank}`, "GmailService", { error: String(saveErr) });
        }
      }
    }
  }

  const hasUserProvidedPasswords = Boolean(
    (options?.passwords && options.passwords.length > 0) ||
      (options?.bankPasswords && Object.keys(options.bankPasswords).length > 0)
  );

  // 4. Fetch password hints, saved PAN, classification context, processed skips, and create running job concurrently
  const [
    rawCandidates,
    { data: jobRecord },
    savedPan,
    classificationCtx,
    { skipMessageIds, skipAttachmentKeys, priorJobStates },
  ] = await Promise.all([
    fetchUserPasswordCandidates(userId),
    supabaseAdmin
      .from("automation_jobs")
      .insert({
        user_id: userId,
        job_type: "GMAIL_SYNC",
        status: "RUNNING",
        started_at: new Date().toISOString(),
      })
      .select("id")
      .single(),
    fetchUserSavedPan(userId),
    fetchUserClassificationContext(userId).catch(() => ({
      familyMembers: [],
      userRules: [],
      labeledExamples: [],
    })),
    loadProcessedGmailSkips(userId, { hasUserProvidedPasswords }),
  ]);

  const providedPasswords: string[] = [];
  if (options?.passwords) {
    for (const p of options.passwords) {
      if (p && typeof p === "string" && p.trim() && !providedPasswords.includes(p.trim())) {
        providedPasswords.push(p.trim());
      }
    }
  }
  if (options?.bankPasswords) {
    for (const p of Object.values(options.bankPasswords)) {
      if (p && typeof p === "string" && p.trim() && !providedPasswords.includes(p.trim())) {
        providedPasswords.push(p.trim());
      }
    }
  }

  const mergedCandidates: string[] = [...providedPasswords];
  for (const c of rawCandidates) {
    if (!mergedCandidates.includes(c)) {
      mergedCandidates.push(c);
    }
  }
  const passwordCandidates = mergedCandidates.slice(0, 25);

  const pythonServiceUrl = options?.baseUrl || getPythonServiceUrl();

  const internalKey = (process.env.INTERNAL_SERVICE_KEY || "").trim();
  const delegationToken = createServiceDelegationToken(userId);

  // Determine bounded batch size (min 5, max 50, default 20) to respect Gmail API minute quota
  const batchLimit = Math.min(Math.max(options?.maxMessages ?? 20, 5), 50);

  // Determine checkpoint after_date in IST (Asia/Kolkata), honoring last_sync_at and 2027-01-01 launch cutoff
  let afterDateStr: string | undefined = options?.afterDate
    ? clampDateStringToLaunchCutoff(options.afterDate)
    : undefined;
  if (!afterDateStr) {
    let checkpointDate: Date;
    const lastSyncMs = integration.last_sync_at ? Date.parse(integration.last_sync_at) : NaN;
    if (options?.lookbackDays === undefined && Number.isFinite(lastSyncMs) && lastSyncMs > 86400000) {
      // Overlap by 1 day to avoid missing messages across boundary
      checkpointDate = new Date(lastSyncMs - 86400000);
    } else {
      const lookbackDays = options?.lookbackDays ?? 30;
      checkpointDate = new Date(Date.now() - lookbackDays * 86400000);
    }
    checkpointDate = clampDateToLaunchCutoff(checkpointDate);
    afterDateStr = new Intl.DateTimeFormat("en-CA", {
      timeZone: "Asia/Kolkata",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    })
      .format(checkpointDate)
      .replace(/-/g, "/");
  }

  // CAS checkpoint: 365-day one-time backfill when last_cas_sync_at is null, clamped to 2027-01-01 launch cutoff
  const lastCasSyncMs = integration.last_cas_sync_at ? Date.parse(integration.last_cas_sync_at) : NaN;
  const casCheckpointDate = clampDateToLaunchCutoff(
    Number.isFinite(lastCasSyncMs) && lastCasSyncMs > 86400000
      ? new Date(lastCasSyncMs - 86400000)
      : new Date(Date.now() - 365 * 86400000)
  );
  const casAfterDateStr = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Kolkata",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  })
    .format(casCheckpointDate)
    .replace(/-/g, "/");

  const markJobFailed = async (errMsg: string) => {
    if (!jobRecord) return;
    try {
      await supabaseAdmin
        .from("automation_jobs")
        .update({
          status: "FAILED",
          completed_at: new Date().toISOString(),
          error_message: errMsg,
        })
        .eq("id", jobRecord.id)
        .eq("user_id", userId);
    } catch {
      // Non-fatal job status update
    }
  };

  try {
    const { familyMembers, userRules, labeledExamples } = classificationCtx;
    const classificationContext = { familyMembers, userRules, labeledExamples };

    const requestedTimeBudget = options?.timeBudgetSeconds ?? 50;
    const pyPayload = {
      user_id: userId,
      access_token: accessToken,
      password_candidates: passwordCandidates,
      after_date: afterDateStr,
      max_messages: batchLimit,
      custom_query: options?.customQuery,
      family_members: classificationContext.familyMembers,
      user_rules: classificationContext.userRules,
      ...(classificationContext.labeledExamples && classificationContext.labeledExamples.length > 0
        ? { labeled_examples: classificationContext.labeledExamples }
        : {}),
      include_cas: !options?.customQuery,
      include_alerts: !options?.customQuery,
      cas_after_date: casAfterDateStr,
      saved_pan: savedPan,
      time_budget_seconds: requestedTimeBudget,
      ...(skipMessageIds.length > 0 ? { skip_message_ids: skipMessageIds } : {}),
      ...(skipAttachmentKeys.length > 0 ? { skip_attachment_keys: skipAttachmentKeys } : {}),
    };

    const isTestRuntime = process.env.NODE_ENV === "test" || Boolean(process.env.VITEST);
    const vercelFallbackUrl =
      !options?.baseUrl && typeof getVercelPythonFallbackUrl === "function"
        ? getVercelPythonFallbackUrl(pythonServiceUrl)
        : null;
    let activePythonUrl = pythonServiceUrl;
    let activeBudgetSeconds = requestedTimeBudget;
    let activeTimeoutMs = 75_000;

    if (!isTestRuntime && vercelFallbackUrl) {
      const readiness = await checkPythonServiceReadiness(pythonServiceUrl, {
        timeoutMs: 25_000,
        skipCircuitBreaker: true,
      });
      if (!readiness.healthy) {
        logger.warn("Primary Python engine not ready for Gmail sync; failing over to Vercel Python serverless endpoint", "GmailService", {
          primaryUrl: pythonServiceUrl,
          fallbackUrl: vercelFallbackUrl,
          status: readiness.status,
          error: readiness.error,
        });
        activePythonUrl = vercelFallbackUrl;
        activeBudgetSeconds = Math.min(requestedTimeBudget, 38);
        activeTimeoutMs = 52_000;
      }
    }

    interface GmailTransactionPayload extends EnrichableTransaction {
      transaction_date?: string | null;
      value_date?: string | null;
      transaction_reference?: string | null;
      matched_family_member_id?: string | null;
      matched_family_member_name?: string | null;
      channel?: string | null;
      requires_review?: boolean | null;
      tags?: string[] | null;
      raw_metadata?: Record<string, unknown> | null;
      email_metadata?: Record<string, unknown> | null;
      is_card?: boolean | null;
      card_type?: string | null;
      account_last_four?: string | null;
      account_last4?: string | null;
      card_last_four?: string | null;
      card_last4?: string | null;
      bank_name?: string | null;
      message_id?: string | null;
      subject?: string | null;
    }

    interface GmailStatementPayload {
      success?: boolean;
      is_cas?: boolean;
      file_name?: string;
      file_hash?: string;
      message_id?: string;
      attachment_id?: string;
      bank_name?: string;
      detected_bank?: string;
      error_code?: string;
      errors?: unknown[];
      parser_version?: string;
      reconciliation_status?: string;
      import_eligible?: boolean;
      email_metadata?: Record<string, unknown> & { message_id?: string; date?: string };
      raw_metadata?: Record<string, unknown>;
      metadata?: Record<string, unknown> & {
        account_number?: string;
        account_number_masked?: string | null;
        account_last_four?: string;
        account_last4?: string;
        account_type?: string;
        statement_period_start?: string;
        statement_period_end?: string;
        opening_balance?: number | string | null;
        closing_balance?: number | string | null;
      };
      validation?: {
        is_valid?: boolean;
        reconciliation_tier?: string;
        ambiguous_rows_count?: number;
        total_credits?: number | string;
        total_debits?: number | string;
        errors?: unknown[];
        warnings?: unknown[];
      };
      transactions?: GmailTransactionPayload[];
      password_hints?: unknown;
      [key: string]: unknown;
    }

    type InvestmentStatementArg = Parameters<typeof enrichAndIngestInvestmentStatement>[1];

    interface GmailCasItem extends Omit<InvestmentStatementArg, "source_type" | "file_name" | "file_hash"> {
      is_cas?: boolean;
      file_name?: string;
      file_hash?: string;
      message_id?: string;
      attachment_id?: string;
      detected_bank?: string;
      bank_name?: string;
      source_type?: string;
      error_code?: string;
      errors?: string[];
      email_date?: string;
      email_metadata?: Record<string, unknown> & { message_id?: string; date?: string };
      pan_masked?: string;
      password_hints?: unknown;
      statement_payload?: InvestmentStatementArg & Record<string, unknown>;
      quarantined?: boolean;
      statement_id?: string;
      import_status?: string;
      [key: string]: unknown;
    }

    interface PythonGmailSyncResponse {
      rate_limited?: boolean;
      retry_after_seconds?: number;
      time_budget_exceeded?: boolean;
      messages_scanned?: number;
      skipped_non_financial?: number;
      statements?: GmailStatementPayload[];
      investment_statements?: GmailCasItem[];
      alert_transactions?: GmailTransactionPayload[];
      failed_statements?: Array<GmailStatementPayload & { is_cas?: boolean; password_hints?: unknown }>;
      skipped_pan_mismatch?: GmailCasItem[];
      review_required_cas?: GmailCasItem[];
      password_required?: Array<Record<string, unknown>>;
      password_required_count?: number;
      error?: string;
      message?: string;
    }

    let pyData: PythonGmailSyncResponse | null = null;
    const callPythonGmailSync = async (
      tokenToUse: string,
      targetBaseUrl = activePythonUrl,
      budgetSecs = activeBudgetSeconds,
      timeoutMs = activeTimeoutMs
    ) =>
      fetch(`${targetBaseUrl}/api/py/statements/gmail/sync`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json",
          "X-User-Id": userId,
          ...(typeof getPythonProtectionBypassHeaders === "function" ? getPythonProtectionBypassHeaders() : {}),
          ...(internalKey ? { "X-Internal-Service-Key": internalKey } : {}),
          ...(delegationToken ? { "X-Service-Delegation-Token": delegationToken } : {}),
        },
        body: JSON.stringify({ ...pyPayload, access_token: tokenToUse, time_budget_seconds: budgetSecs }),
        signal: AbortSignal.timeout(timeoutMs),
      });

    try {
      let pyRes: Response;
      try {
        pyRes = await callPythonGmailSync(accessToken);
      } catch (primaryFetchErr) {
        if (!isTestRuntime && vercelFallbackUrl && activePythonUrl !== vercelFallbackUrl) {
          logger.warn("Primary Python Gmail sync request failed; retrying via Vercel Python serverless endpoint", "GmailService", {
            primaryUrl: activePythonUrl,
            fallbackUrl: vercelFallbackUrl,
            error: String(primaryFetchErr),
          });
          activePythonUrl = vercelFallbackUrl;
          activeBudgetSeconds = Math.min(requestedTimeBudget, 38);
          activeTimeoutMs = 52_000;
          pyRes = await callPythonGmailSync(accessToken);
        } else {
          throw primaryFetchErr;
        }
      }

      if (!pyRes.ok && (pyRes.status === 502 || pyRes.status === 503 || pyRes.status === 504)) {
        if (!isTestRuntime) {
          await new Promise((r) => setTimeout(r, PYTHON_GATEWAY_RETRY_DELAY_MS));
        }
        if (!isTestRuntime && vercelFallbackUrl && activePythonUrl !== vercelFallbackUrl) {
          logger.warn(`Primary Python Gmail sync returned HTTP ${pyRes.status}; failing over to Vercel Python serverless endpoint`, "GmailService", {
            primaryUrl: activePythonUrl,
            fallbackUrl: vercelFallbackUrl,
          });
          activePythonUrl = vercelFallbackUrl;
          activeBudgetSeconds = Math.min(requestedTimeBudget, 38);
          activeTimeoutMs = 52_000;
        }
        pyRes = await callPythonGmailSync(accessToken);
      }

      if (!pyRes.ok) {
        let errText = await pyRes.text().catch(() => "");
        const looksUnauthorized =
          pyRes.status === 401 ||
          /invalid credentials|unauthenticated|invalid authentication credentials|token.*expired/i.test(errText);

        if (looksUnauthorized && !refreshedInThisSync && integration.refresh_token_encrypted) {
          const midRefresh = await refreshGoogleAccessTokenDetailed(integration.refresh_token_encrypted);
          if (midRefresh.ok && midRefresh.accessToken) {
            accessToken = midRefresh.accessToken;
            refreshedInThisSync = true;
            const newExpiry = new Date(Date.now() + (midRefresh.expiresIn || 3600) * 1000).toISOString();
            await supabaseAdmin
              .from("gmail_integrations")
              .update({
                access_token_encrypted: encryptSensitiveData(accessToken, "gmail-tokens"),
                token_expiry: newExpiry,
                sync_status: "ACTIVE",
                error_details: null,
                updated_at: new Date().toISOString(),
              })
              .eq("id", integration.id)
              .eq("user_id", userId);
            pyRes = await callPythonGmailSync(accessToken);
            if (!pyRes.ok) {
              errText = await pyRes.text().catch(() => "");
            }
          } else if (midRefresh.revoked) {
            await supabaseAdmin
              .from("gmail_integrations")
              .update({
                sync_status: "EXPIRED",
                error_details: "Google OAuth token revoked or expired. Please reconnect Google.",
                updated_at: new Date().toISOString(),
              })
              .eq("id", integration.id)
              .eq("user_id", userId);
          }
        }

        if (pyRes.ok) {
          pyData = await pyRes.json().catch(() => null);
        } else {
          const safeErrSnippet = sanitizePythonHttpErrorText(pyRes.status, errText);
          logger.warn(`Calculation engine Gmail sync returned ${pyRes.status}`, "GmailService", {
            status: pyRes.status,
            detail: safeErrSnippet,
          });
          let parsedDetail = safeErrSnippet;
          let parsedRetryAfter = 65;
          try {
            const parsed = JSON.parse(errText);
            parsedDetail = parsed.detail || parsed.message || parsed.error || safeErrSnippet;
            if (Number.isFinite(Number(parsed.retry_after_seconds))) {
              parsedRetryAfter = Number(parsed.retry_after_seconds);
            }
          } catch {}

          const isQuotaError =
            pyRes.status === 429 ||
            parsedDetail.includes("totalQueryCostPerMinutePerUser") ||
            parsedDetail.includes("rateLimitExceeded") ||
            parsedDetail.includes("userRateLimitExceeded") ||
            parsedDetail.includes("quotaExceeded") ||
            parsedDetail.toLowerCase().includes("quota temporarily exceeded");

          if (isQuotaError) {
            const retryHeader = typeof pyRes.headers?.get === "function" ? Number(pyRes.headers.get("retry-after")) : NaN;
            const cooldownSecs = setGmailQuotaCooldown(
              userId,
              Number.isFinite(retryHeader) && retryHeader > 0 ? retryHeader : parsedRetryAfter
            );
            const rateMsg = `Gmail API rate limit reached. Waiting ${cooldownSecs}s before next sync.`;
            await markJobFailed(rateMsg);
            return {
              success: false,
              statementsCount: 0,
              transactionsImported: 0,
              duplicatesSkipped: 0,
              transfersMatched: 0,
              failedCount: 0,
              status: "FAILED",
              rateLimited: true,
              retryAfterSeconds: cooldownSecs,
              error: rateMsg,
            };
          }

          const isPermissionScopeError =
            (parsedDetail.toLowerCase().includes("insufficient") ||
              parsedDetail.includes("SCOPE") ||
              parsedDetail.includes("invalid_grant") ||
              parsedDetail.includes("ACCESS_TOKEN_SCOPE_INSUFFICIENT") ||
              parsedDetail.includes("insufficientPermissions")) &&
            !parsedDetail.includes("userRateLimitExceeded") &&
            !parsedDetail.includes("rateLimitExceeded");

          if (isPermissionScopeError) {
            await supabaseAdmin
              .from("gmail_integrations")
              .update({
                sync_status: "EXPIRED",
                error_details: "Insufficient Gmail permissions. Please click 'Reconnect Google' to grant statement read access.",
                updated_at: new Date().toISOString(),
              })
              .eq("id", integration.id)
              .eq("user_id", userId);
            const msg = "Gmail read permission not granted. Please click 'Reconnect Google' to authorize statement access.";
            await markJobFailed(msg);
            return {
              success: false,
              statementsCount: 0,
              transactionsImported: 0,
              duplicatesSkipped: 0,
              transfersMatched: 0,
              failedCount: 1,
              status: "FAILED",
              error: msg,
            };
          }

          const failMsg = `Bank statement sync failed: ${parsedDetail}`;
          await markJobFailed(failMsg);
          return {
            success: false,
            statementsCount: 0,
            transactionsImported: 0,
            duplicatesSkipped: 0,
            transfersMatched: 0,
            failedCount: 1,
            status: "FAILED",
            error: failMsg,
          };
        }
      } else {
        pyData = await pyRes.json().catch(() => null);
      }
    } catch (fetchErr) {
      logger.warn("Calculation engine service unreachable during Gmail sync, checking auto-start...", "GmailService", { error: String(fetchErr) });

      const isProdRuntime =
        process.env.NODE_ENV === "production" ||
        Boolean(process.env.VERCEL) ||
        Boolean(process.env.VERCEL_ENV);
      const isTimeoutAbort =
        fetchErr instanceof Error &&
        (fetchErr.name === "TimeoutError" || fetchErr.name === "AbortError" || /timed?\s*out|aborted/i.test(fetchErr.message));

      // In local development, attempt to auto-start Python service and retry once (skip redundant health probe after a prod timeout)
      const recovered = !isProdRuntime && !isTimeoutAbort
        ? await ensurePythonServiceOnline(pythonServiceUrl)
        : false;
      if (recovered) {
        try {
          const retryRes = await callPythonGmailSync(accessToken);
          if (retryRes.ok) {
            pyData = await retryRes.json().catch(() => null);
          }
        } catch (retryErr) {
          logger.warn("Retry after auto-start failed", "GmailService", { error: String(retryErr) });
        }
      }

      if (!pyData && process.env.NODE_ENV !== "test" && !process.env.VITEST) {
        const unreachableMsg = isTimeoutAbort
          ? "Gmail statement scan timed out while processing a large mailbox window. Try a shorter range (e.g., Last 30 days) or click Sync again—completed statements are saved automatically."
          : getCalculationEngineUnreachableMessage(activePythonUrl);
        await markJobFailed(unreachableMsg);
        return {
          success: false,
          statementsCount: 0,
          transactionsImported: 0,
          duplicatesSkipped: 0,
          transfersMatched: 0,
          failedCount: 1,
          status: "FAILED",
          serviceUnavailable: true,
          error: unreachableMsg,
        };
      }
    }

    const pyRateLimited = Boolean(pyData?.rate_limited);
    const pyBudgetExhausted = Boolean(pyData?.time_budget_exceeded);
    let pyRetryAfterSeconds: number | undefined;
    if (pyRateLimited) {
      pyRetryAfterSeconds = setGmailQuotaCooldown(userId, Number(pyData?.retry_after_seconds || 65));
    }

    const statements: GmailStatementPayload[] = pyData?.statements || [];
    const pyInvestmentStatements: GmailCasItem[] = pyData?.investment_statements || [];
    const pyAlertTransactions: GmailTransactionPayload[] = Array.isArray(pyData?.alert_transactions) ? pyData.alert_transactions : [];
    const pyFailedStatements: GmailStatementPayload[] = pyData?.failed_statements || [];
    const pySkippedPanMismatch: GmailCasItem[] = pyData?.skipped_pan_mismatch || [];
    const pyReviewRequiredCas: GmailCasItem[] = pyData?.review_required_cas || [];

    let casStatementsCount = 0;
    let investmentTransactionsImported = 0;
    const casFailedStatements: Array<GmailStatementPayload | GmailCasItem> = [
      ...pyFailedStatements.filter((f) => Boolean(f?.is_cas)),
    ];

    const resolveCasIds = (item: GmailCasItem | GmailStatementPayload, fallbackFileName: string) => {
      const fileName = item?.file_name || fallbackFileName;
      const messageId =
        item?.email_metadata?.message_id ||
        item?.message_id ||
        (item?.file_hash
          ? `msg_${String(item.file_hash).substring(0, 16)}`
          : `msg_${Buffer.from(fileName).toString("hex").substring(0, 16)}`);
      const attachmentId =
        item?.attachment_id ||
        item?.file_hash ||
        crypto.createHash("sha256").update(`${messageId}:${fileName}`).digest("hex");
      return { fileName, messageId, attachmentId };
    };

    const upsertCasAttachmentJob = async (params: {
      item: GmailCasItem | GmailStatementPayload;
      fallbackFileName: string;
      status: "PARSED" | "RECONCILED" | "FAILED";
      errorCode?: string | null;
      errorMessage?: string | null;
      investmentStatementId?: string | null;
      extraMeta?: Record<string, unknown>;
    }) => {
      const {
        item,
        fallbackFileName,
        status,
        errorCode = null,
        errorMessage = null,
        investmentStatementId = null,
        extraMeta,
      } = params;
      const { fileName, messageId, attachmentId } = resolveCasIds(item, fallbackFileName);
      const bankLabel = String(item?.detected_bank || item?.bank_name || item?.source_type || "CAS Statement");
      try {
        const attTable = supabaseAdmin.from("statement_attachment_jobs");
        if (!attTable || typeof attTable.upsert !== "function") return;
        const { error: attErr } = await attTable.upsert(
          {
            user_id: userId,
            message_id: messageId,
            attachment_id: attachmentId,
            filename: fileName,
            file_hash: item?.file_hash || null,
            bank_name: bankLabel,
            status,
            error_code: errorCode,
            error_message: errorMessage,
            statement_id: null,
            metadata: {
              ...(item?.email_metadata || {}),
              is_cas: true,
              source_type: item?.source_type || null,
              investment_statement_id: investmentStatementId,
              ...(extraMeta || {}),
            },
            updated_at: new Date().toISOString(),
          },
          { onConflict: "user_id,message_id,attachment_id" }
        );
        if (attErr) {
          logger.warn("Failed to persist CAS statement attachment job", "GmailService", {
            userId,
            messageId,
            attachmentId,
            error: attErr.message,
          });
        }
      } catch (jobErr) {
        logger.warn("Exception persisting CAS statement attachment job", "GmailService", {
          userId,
          error: String(jobErr),
        });
      }
    };

    for (const panMismatchItem of pySkippedPanMismatch) {
      await upsertCasAttachmentJob({
        item: panMismatchItem,
        fallbackFileName: "CAS.pdf",
        status: "FAILED",
        errorCode: "SKIPPED_PAN_MISMATCH",
        errorMessage: `CAS PAN (${panMismatchItem?.pan_masked || "unknown"}) does not match your saved profile PAN.`,
        extraMeta: { pan_masked: panMismatchItem?.pan_masked || null },
      });
    }

    for (const failedCas of casFailedStatements) {
      const errMsgs = Array.isArray(failedCas?.errors) ? failedCas.errors.map(String) : [];
      await upsertCasAttachmentJob({
        item: failedCas,
        fallbackFileName: "CAS.pdf",
        status: "FAILED",
        errorCode: failedCas?.error_code || "PARSE_FAILED",
        errorMessage: errMsgs.join("; ") || "CAS statement parsing failed",
        extraMeta: failedCas?.password_hints ? { password_hints: failedCas.password_hints } : undefined,
      });
    }

    for (const revCas of pyReviewRequiredCas) {
      if (revCas?.statement_payload && typeof revCas.statement_payload === "object") {
        try {
          const quarantineRes = await enrichAndIngestInvestmentStatement(userId, revCas.statement_payload);
          const isQ = Boolean(quarantineRes.quarantined);
          await upsertCasAttachmentJob({
            item: revCas,
            fallbackFileName: "CAS.pdf",
            status: isQ ? "PARSED" : quarantineRes.success ? "RECONCILED" : "FAILED",
            errorCode: isQ ? "PAN_UNVERIFIED_REVIEW_REQUIRED" : quarantineRes.success ? null : "REVIEW_REQUIRED",
            errorMessage: isQ
              ? (Array.isArray(revCas?.errors) && typeof revCas.errors[0] === "string" ? revCas.errors[0] : null) ||
                "CAS PAN could not be verified; review & approve to import."
              : null,
            investmentStatementId: quarantineRes.statementId || null,
            extraMeta: { quarantined: isQ },
          });
          casFailedStatements.push({
            ...revCas,
            quarantined: isQ,
            statement_id: quarantineRes.statementId,
            import_status: quarantineRes.importStatus || "QUARANTINED",
          });
        } catch {
          await upsertCasAttachmentJob({
            item: revCas,
            fallbackFileName: "CAS.pdf",
            status: "FAILED",
            errorCode: revCas?.error_code || "REVIEW_REQUIRED",
            errorMessage: "CAS statement requires review before import.",
          });
          casFailedStatements.push(revCas);
        }
      } else {
        await upsertCasAttachmentJob({
          item: revCas,
          fallbackFileName: "CAS.pdf",
          status: "FAILED",
          errorCode: revCas?.error_code || "REVIEW_REQUIRED",
          errorMessage: "CAS statement requires review before import.",
        });
        casFailedStatements.push(revCas);
      }
    }

    for (const casStmt of pyInvestmentStatements) {
      try {
        const ingestRes = await enrichAndIngestInvestmentStatement(
          userId,
          {
            ...casStmt,
            source_type: casStmt.source_type || "CAMS_CAS",
            file_name: casStmt.file_name || "CAS.pdf",
            file_hash: casStmt.file_hash || "",
          } as InvestmentStatementArg
        );
        if (ingestRes.quarantined) {
          const quarantineMsg = ingestRes.conflict
            ? "Holdings reconciliation conflict detected; statement quarantined for review."
            : "Statement quarantined for manual review before holdings import.";
          await upsertCasAttachmentJob({
            item: casStmt,
            fallbackFileName: "CAS.pdf",
            status: "PARSED",
            errorCode: ingestRes.conflict ? "HOLDING_RECONCILIATION_CONFLICT" : "REVIEW_REQUIRED",
            errorMessage: quarantineMsg,
            investmentStatementId: ingestRes.statementId || null,
            extraMeta: { quarantined: true, conflict: Boolean(ingestRes.conflict) },
          });
          casFailedStatements.push({
            success: false,
            is_cas: true,
            quarantined: true,
            statement_id: ingestRes.statementId,
            import_status: ingestRes.importStatus || "QUARANTINED",
            reconciliation_status: ingestRes.reconciliationStatus,
            conflicts: ingestRes.conflicts,
            file_name: casStmt?.file_name || "CAS.pdf",
            errors: [quarantineMsg],
            email_metadata: { date: casStmt?.email_date },
          });
        } else if (ingestRes.success) {
          await upsertCasAttachmentJob({
            item: casStmt,
            fallbackFileName: "CAS.pdf",
            status: "RECONCILED",
            errorCode: null,
            errorMessage: null,
            investmentStatementId: ingestRes.statementId || null,
          });
          casStatementsCount++;
          investmentTransactionsImported += ingestRes.transactionsImported;
        } else {
          const failErr = ingestRes.error || "Failed to persist CAS statement";
          await upsertCasAttachmentJob({
            item: casStmt,
            fallbackFileName: "CAS.pdf",
            status: "FAILED",
            errorCode: "CAS_INGEST_FAILED",
            errorMessage: failErr,
          });
          casFailedStatements.push({
            success: false,
            is_cas: true,
            file_name: casStmt?.file_name || "CAS.pdf",
            errors: [failErr],
            email_metadata: { date: casStmt?.email_date },
          });
        }
      } catch (casErr) {
        const errMsg = casErr instanceof Error ? casErr.message : String(casErr);
        await upsertCasAttachmentJob({
          item: casStmt,
          fallbackFileName: "CAS.pdf",
          status: "FAILED",
          errorCode: "CAS_INGEST_FAILED",
          errorMessage: errMsg,
        });
        casFailedStatements.push({
          success: false,
          is_cas: true,
          file_name: casStmt?.file_name || "CAS.pdf",
          errors: [errMsg],
          email_metadata: { date: casStmt?.email_date },
        });
      }
    }

    const isStatementFatalFailure = (s: GmailStatementPayload): boolean => {
      if (s?.success) return false;
      const stmtErrors = Array.isArray(s?.errors) ? s.errors.map(String) : [];
      const hasFatalError =
        s?.error_code === "PASSWORD_REQUIRED" ||
        s?.error_code === "PASSWORD_INCORRECT" ||
        s?.error_code === "CORRUPTED_PDF" ||
        s?.error_code === "UNSUPPORTED_FORMAT" ||
        s?.error_code === "NON_FINANCIAL_DOCUMENT" ||
        stmtErrors.some((e: string) =>
          /password|corrupt|unsupported|non-financial|informational|no valid transactions/i.test(e)
        );
      const hasExtracted = Array.isArray(s?.transactions) && s.transactions.length > 0;
      return hasFatalError || !hasExtracted;
    };

    const accountsCreated: string[] = [];
    const persistenceFailedStatements: GmailStatementPayload[] = [];
    let totalImported = 0;
    let totalDuplicates = 0;

    // Fetch user accounts ONCE for the entire Gmail sync cycle (avoids N redundant DB queries)
    type CachedGmailAccount = {
      id: string;
      name: string;
      type: string;
      last_four?: string | null;
      classification?: string | null;
    };
    let cachedAccounts: CachedGmailAccount[] | null = null;
    const getOrLoadUserAccounts = async (): Promise<CachedGmailAccount[]> => {
      if (cachedAccounts !== null) return cachedAccounts;
      const { data: accounts, error: accErr } = await supabaseAdmin
        .from("accounts")
        .select("id, name, type, last_four, classification")
        .eq("user_id", userId);
      if (accErr) {
        logger.error("Failed to query accounts during Gmail sync", "GmailService", accErr, { userId });
      }
      const loaded: CachedGmailAccount[] = Array.isArray(accounts)
        ? (accounts as CachedGmailAccount[])
        : [];
      cachedAccounts = loaded;
      return loaded;
    };
    const appendCachedAccount = (acc: CachedGmailAccount) => {
      if (cachedAccounts) {
        cachedAccounts.push(acc);
      }
    };

    const resolveNextFailureMeta = (
      messageId: string,
      attachmentId: string,
      bankName: string,
      stmtParserVersion?: unknown,
      baseMeta?: Record<string, unknown>,
      fileNameHint?: string
    ) => {
      const parserVer =
        typeof stmtParserVersion === "string" && stmtParserVersion.trim()
          ? stmtParserVersion.trim()
          : getExpectedStatementParserVersion(bankName);
      const normalizedFn = String(fileNameHint || "").trim().toLowerCase();
      const prev =
        (normalizedFn ? priorJobStates.get(`${messageId}::fn:${normalizedFn}`) : undefined) ||
        priorJobStates.get(`${messageId}:${attachmentId}`);
      const nextRetryCount =
        prev && prev.parserVersion === parserVer
          ? Math.min(MAX_ATTACHMENT_PARSE_RETRIES + 1, prev.retryCount + 1)
          : 1;
      return {
        retryCount: nextRetryCount,
        metadata: {
          ...(baseMeta || {}),
          parser_version: parserVer,
          last_error_at: new Date().toISOString(),
        },
      };
    };

    for (const stmt of statements) {
      // Compute stable, deterministic message and attachment IDs (no random strings)
      const messageId =
        stmt.email_metadata?.message_id ||
        stmt.message_id ||
        (stmt.file_hash ? `msg_${stmt.file_hash.substring(0, 16)}` : `msg_${Buffer.from(stmt.file_name || 'statement').toString('hex').substring(0, 16)}`);
      const attachmentId =
        stmt.attachment_id ||
        stmt.file_hash ||
        crypto.createHash("sha256").update(`${messageId}:${stmt.file_name || 'statement.pdf'}`).digest("hex");
      const fileName = stmt.file_name || "gmail_statement.pdf";
      const bankName = stmt.bank_name || stmt.detected_bank || "BANK";

      // If statement failed due to fatal/decryption error or extracted zero transactions, record failed attachment job
      if (isStatementFatalFailure(stmt)) {
        const stmtErrList = Array.isArray(stmt.errors) ? stmt.errors.map(String) : [];
        const resolvedErrorCode =
          stmt.error_code ||
          stmtErrList.find((e: string) => /^[A-Z0-9_]{3,50}$/.test(e)) ||
          null;
        const failMeta = resolveNextFailureMeta(
          messageId,
          attachmentId,
          bankName,
          stmt.parser_version,
          stmt.email_metadata || {},
          fileName
        );
        const { error: failJobErr } = await supabaseAdmin.from("statement_attachment_jobs").upsert(
          {
            user_id: userId,
            message_id: messageId,
            attachment_id: attachmentId,
            filename: fileName,
            file_hash: stmt.file_hash || null,
            bank_name: bankName,
            status: "FAILED",
            error_code: resolvedErrorCode,
            error_message: stmtErrList.join("; ") || "Statement ingestion failed",
            retry_count: failMeta.retryCount,
            metadata: failMeta.metadata,
            updated_at: new Date().toISOString(),
          },
          { onConflict: "user_id,message_id,attachment_id" }
        );
        if (failJobErr) {
          logger.error("Failed to persist failed statement attachment job", "GmailService", failJobErr, {
            userId,
            messageId,
            attachmentId,
          });
        }
        continue;
      }

      const meta = stmt.metadata || {};
      const validation = stmt.validation || {};
      const txs = stmt.transactions || [];
      const fileHash = stmt.file_hash;

      const reconciliationTier = String(
        validation?.reconciliation_tier ||
          stmt?.reconciliation_status ||
          (validation?.is_valid ? "RECONCILED" : "DISCREPANCY")
      ).toUpperCase();
      const explicitEligible = stmt?.import_eligible;
      const isImportEligible = Boolean(
        (explicitEligible !== undefined ? explicitEligible : true) &&
          validation?.is_valid === true &&
          reconciliationTier !== "REVIEW_REQUIRED" &&
          reconciliationTier !== "DISCREPANCY" &&
          reconciliationTier !== "FAILED" &&
          Number(validation?.ambiguous_rows_count ?? 0) === 0
      );

      // Guardrail: REVIEW_REQUIRED and DISCREPANCY statements must NEVER be silently
      // imported into accounts, canonical_transactions, or ledger tables.
      if (!isImportEligible) {
        const blockCode = reconciliationTier === "REVIEW_REQUIRED" ? "REVIEW_REQUIRED" : "DISCREPANCY";
        const errList = Array.isArray(validation?.errors) && validation.errors.length > 0
          ? validation.errors.map(String)
          : Array.isArray(stmt.errors) && stmt.errors.length > 0
          ? stmt.errors.map(String)
          : [`Statement requires manual review (${blockCode})`];

        const blockMeta = resolveNextFailureMeta(
          messageId,
          attachmentId,
          bankName,
          stmt.parser_version,
          {
            ...(stmt.email_metadata || {}),
            reconciliation_status: blockCode,
            import_eligible: false,
          },
          fileName
        );
        const { error: blockJobErr } = await supabaseAdmin.from("statement_attachment_jobs").upsert(
          {
            user_id: userId,
            message_id: messageId,
            attachment_id: attachmentId,
            filename: fileName,
            file_hash: fileHash || null,
            bank_name: bankName,
            status: "FAILED",
            error_code: blockCode,
            error_message: errList.join("; "),
            retry_count: blockMeta.retryCount,
            metadata: blockMeta.metadata,
            updated_at: new Date().toISOString(),
          },
          { onConflict: "user_id,message_id,attachment_id" }
        );
        if (blockJobErr) {
          logger.error("Failed to record blocked statement attachment job", "GmailService", blockJobErr, {
            userId,
            messageId,
            attachmentId,
          });
        }
        persistenceFailedStatements.push({
          file_name: fileName,
          bank_name: bankName,
          error_code: blockCode,
          errors: errList,
          email_metadata: stmt.email_metadata || {},
        });
        continue;
      }

      // Guardrail: Never let unidentified/generic statements ("BANK", "GENERIC_PDF", etc.)
      // silently auto-create a bogus "Bank Account" card or hijack an existing real bank card.
      if (isGenericBankIdentifier(bankName)) {
        const unidentifiedMsg = `Could not identify a specific bank for "${fileName}" (${bankName}); skipped automatic import to prevent creating a generic Bank Account card.`;
        const unidMeta = resolveNextFailureMeta(
          messageId,
          attachmentId,
          bankName,
          stmt.parser_version,
          {
            ...(stmt.email_metadata || {}),
            reconciliation_status: "REVIEW_REQUIRED",
            import_eligible: false,
          }
        );
        const { error: unidJobErr } = await supabaseAdmin.from("statement_attachment_jobs").upsert(
          {
            user_id: userId,
            message_id: messageId,
            attachment_id: attachmentId,
            filename: fileName,
            file_hash: fileHash || null,
            bank_name: bankName,
            status: "FAILED",
            error_code: "BANK_UNIDENTIFIED",
            error_message: unidentifiedMsg,
            retry_count: unidMeta.retryCount,
            metadata: unidMeta.metadata,
            updated_at: new Date().toISOString(),
          },
          { onConflict: "user_id,message_id,attachment_id" }
        );
        if (unidJobErr) {
          logger.error("Failed to record unidentified-bank statement attachment job", "GmailService", unidJobErr, {
            userId,
            messageId,
            attachmentId,
          });
        }
        persistenceFailedStatements.push({
          file_name: fileName,
          bank_name: bankName,
          error_code: "BANK_UNIDENTIFIED",
          errors: [unidentifiedMsg],
          email_metadata: stmt.email_metadata || {},
        });
        continue;
      }

      // Match or resolve user account using preloaded accounts list
      const accounts = await getOrLoadUserAccounts();

      const bankNorm = normalizeBankName(bankName);
      const maskedLastFour = meta.account_number_masked?.replace(/\D/g, "").slice(-4) || null;

      const rawAccType = String(meta.account_type || "").toUpperCase();
      const bankNameLower = (bankName || "").toLowerCase();
      const isCreditCard = rawAccType === "CREDIT_CARD" || bankNameLower.includes("card");

      // Match existing account by last_four & bank keyword, or non-conflicting bank name
      const bankSpaceKey = bankNorm.key.replace(/_/g, " ");
      const matchesBankKeyword = (accName: string) => {
        if (isGenericBankIdentifier(bankName)) return false;
        const aLower = accName.toLowerCase().trim();
        if (!aLower) return false;
        return (
          (bankNorm.key.length >= 3 && aLower.includes(bankNorm.key)) ||
          (bankSpaceKey.length >= 3 && aLower.includes(bankSpaceKey)) ||
          aLower.includes(bankNorm.displayName.toLowerCase()) ||
          (bankNorm.key === "sbi" && (aLower.includes("sbi") || aLower.includes("state bank"))) ||
          (bankNorm.key === "indian_bank" && (aLower.includes("indian bank") || aLower.includes("indianbank") || aLower.includes("indbank") || aLower.includes("idib"))) ||
          (bankNorm.key === "hdfc" && aLower.includes("hdfc")) ||
          (bankNorm.key === "icici" && aLower.includes("icici")) ||
          (bankNorm.key === "axis" && aLower.includes("axis")) ||
          (bankNorm.key === "kotak" && aLower.includes("kotak"))
        );
      };

      let targetAccountId = (accounts || []).find((a) => {
        if (maskedLastFour && a.last_four && a.last_four === maskedLastFour) {
          return matchesBankKeyword(a.name);
        }
        return false;
      })?.id;

      if (!targetAccountId) {
        // Find matching accounts by bank keywords ONLY when last_four does not conflict
        // so a brand-new account with a different account number creates a separate card
        const candidates = (accounts || []).filter((a) => {
          if (maskedLastFour && a.last_four && a.last_four !== maskedLastFour) {
            return false;
          }
          return matchesBankKeyword(a.name);
        });

        if (isCreditCard) {
          targetAccountId = candidates.find(
            (a) => a.type === "Credit Card" || a.classification === "liability" || a.name.toLowerCase().includes("card")
          )?.id || candidates[0]?.id;
        } else {
          targetAccountId = candidates.find(
            (a) => a.type !== "Credit Card" && a.classification !== "liability"
          )?.id || candidates[0]?.id;
        }
      }

      // Prepare new account metadata cleanly if no matching account exists
      let newAccountSpec: {
        name: string;
        type: string;
        classification: "asset" | "liability";
        initialBalance: number;
        lastFour: string | null;
      } | null = null;

      if (!targetAccountId) {
        const initialBal = validateMonetaryAmount(meta.closing_balance || 0, {
          fieldName: "Initial statement balance",
          allowNegative: true,
        });

        let accountType: string = "Savings Account";
        let classification: "asset" | "liability" = "asset";

        if (rawAccType === "CREDIT_CARD" || bankNameLower.includes("card")) {
          accountType = "Credit Card";
          classification = "liability";
        } else if (rawAccType === "CURRENT") {
          accountType = "Current Account";
          classification = "asset";
        } else if (rawAccType === "SALARY") {
          accountType = "Salary Account";
          classification = "asset";
        } else if (rawAccType === "OVERDRAFT") {
          accountType = "Overdraft Account";
          classification = "liability";
        } else if (rawAccType === "LOAN") {
          accountType = "Loan Account";
          classification = "liability";
        } else {
          accountType = "Savings Account";
          classification = "asset";
        }

        const finalLastFour = maskedLastFour || (meta.account_number_masked ? meta.account_number_masked.slice(-4) : null);

        let accountName = bankNorm.displayName;
        if (accountType === "Credit Card") {
          accountName = accountName
            .replace(/Savings\s*Account/i, "Credit Card")
            .replace(/Bank\s*Account/i, "Credit Card");
          if (!accountName.toLowerCase().includes("card")) {
            accountName = `${accountName} Credit Card`;
          }
        } else if (accountType === "Current Account") {
          accountName = accountName.replace(/Savings\s*Account/i, "Current Account");
        } else if (accountType === "Salary Account") {
          accountName = accountName.replace(/Savings\s*Account/i, "Salary Account");
        } else if (accountType === "Overdraft Account") {
          accountName = accountName.replace(/Savings\s*Account/i, "Overdraft Account");
        } else if (accountType === "Loan Account") {
          accountName = accountName.replace(/Savings\s*Account/i, "Loan Account");
        }

        newAccountSpec = {
          name: accountName,
          type: accountType,
          classification,
          initialBalance: initialBal,
          lastFour: finalLastFour,
        };
      }

      // Attempt atomic SQL ingestion via fn_ingest_bank_statement_atomic first (single-txn account + statement + canonical + ledger + balance)
      const allEnrichedTxs = await enrichAmbiguousTransactions(
        txs.map((t) => ({
          ...t,
          amount: t.amount ?? 0,
          transaction_date: String(t.transaction_date || ""),
          direction: t.direction || "DEBIT",
        }))
      );
      const { kept: enrichedTxs } = filterRowsFromLaunchCutoff(allEnrichedTxs, (t) => t.transaction_date);
      if (
        isLaunchCutoffActive() &&
        ((meta.statement_period_end && isBeforeLaunchCutoff(meta.statement_period_end)) ||
          (allEnrichedTxs.length > 0 && enrichedTxs.length === 0))
      ) {
        await supabaseAdmin.from("statement_attachment_jobs").upsert(
          {
            user_id: userId,
            message_id: messageId,
            attachment_id: attachmentId,
            filename: fileName,
            file_hash: fileHash,
            bank_name: bankName,
            status: "RECONCILED",
            metadata: {
              ...(stmt.email_metadata || {}),
              skipped_reason: "PRE_LAUNCH_CUTOFF_2027_01_01",
            },
            updated_at: new Date().toISOString(),
          },
          { onConflict: "user_id,message_id,attachment_id" }
        );
        totalDuplicates += allEnrichedTxs.length;
        continue;
      }
      const isProdRuntime =
        process.env.NODE_ENV === "production" || process.env.VERCEL_ENV === "production";
      const rpcTxPayload = enrichedTxs.map((t) => {
        const parsedAmount = validateMonetaryAmount(t.amount, {
          fieldName: "Gmail transaction amount",
          allowNegative: false,
        });
        const normalizedCat =
          !t.is_transfer && String(t.direction || "").toUpperCase() === "DEBIT" && t.category
            ? normalizeCategoryName(t.category)
            : t.category || "Unknown";
        const resolvedMerchant = t.merchant_name || t.counterparty_name || undefined;
        return {
          transaction_date: t.transaction_date,
          value_date: t.value_date || t.transaction_date,
          amount: parsedAmount,
          currency: "INR",
          direction: t.direction,
          original_narration: t.original_narration,
          normalized_narration: t.normalized_narration,
          transaction_reference: t.transaction_reference,
          counterparty_name: t.counterparty_name,
          counterparty_identifier: t.counterparty_identifier,
          counterparty_type: t.counterparty_type,
          matched_family_member_id: t.matched_family_member_id,
          matched_family_member_name: t.matched_family_member_name,
          merchant_name: resolvedMerchant,
          merchant_category: normalizedCat,
          channel: t.channel || "OTHER",
          category: normalizedCat,
          transaction_type: t.transaction_type || "UNKNOWN",
          classification_confidence: t.classification_confidence || 0.85,
          classification_reason: t.classification_reason,
          is_transfer: t.is_transfer || false,
          needs_review: Boolean(t.requires_review || (t.classification_confidence ?? 0.85) < 0.78),
          tags: t.tags,
          raw_data: t.raw_metadata || {},
        };
      });

      let handledAtomically = false;
      if (typeof supabaseAdmin.rpc === "function") {
        const rpcRes = (await supabaseAdmin.rpc("fn_ingest_bank_statement_atomic", {
          p_user_id: userId,
          p_account_id: targetAccountId || null,
          p_bank_name: bankName,
          p_statement_source: "GMAIL_AUTO",
          p_file_name: fileName,
          p_file_hash: fileHash,
          p_period_start: meta.statement_period_start || null,
          p_period_end: meta.statement_period_end || null,
          p_opening_balance:
            meta.opening_balance !== null && meta.opening_balance !== undefined && Number.isFinite(Number(meta.opening_balance))
              ? Number(meta.opening_balance)
              : null,
          p_closing_balance:
            meta.closing_balance !== null && meta.closing_balance !== undefined && Number.isFinite(Number(meta.closing_balance))
              ? Number(meta.closing_balance)
              : null,
          p_total_credits: Number(validation.total_credits || 0),
          p_total_debits: Number(validation.total_debits || 0),
          p_reconciliation_status: validation.is_valid ? "RECONCILED" : "DISCREPANCY",
          p_reconciliation_error: validation.errors?.length ? validation.errors.join("; ") : null,
          p_parser_version: stmt.parser_version || "2.0.0",
          p_raw_metadata: {
            ...(stmt.email_metadata || {}),
            ...(stmt.raw_metadata && typeof stmt.raw_metadata === "object" ? stmt.raw_metadata : {}),
            validation_errors: Array.isArray(validation?.errors) ? validation.errors : [],
            validation_warnings: Array.isArray(validation?.warnings) ? validation.warnings : [],
          },
          p_transactions: rpcTxPayload,
          p_note_prefix: "Bank statement import",
          p_default_expense_category: "Other & Contingency",
          p_new_account_name: newAccountSpec?.name || null,
          p_new_account_type: newAccountSpec?.type || null,
          p_new_account_classification: newAccountSpec?.classification || null,
          p_new_account_last_four: newAccountSpec?.lastFour || null,
        })) as {
          data?: {
            success?: boolean;
            blocked?: boolean;
            duplicate?: boolean;
            statement?: { id?: string } | null;
            statement_id?: string;
            imported?: number;
            imported_count?: number;
            duplicates?: number;
            duplicate_count?: number;
            account_id?: string;
            balance_conflict?: boolean;
            balance_conflict_error?: string;
          } | null;
          error?: { code?: string; message?: string } | null;
        } | undefined;

        if (rpcRes && typeof rpcRes === "object" && ("data" in rpcRes || "error" in rpcRes)) {
          const { data: atomicData, error: atomicErr } = rpcRes;
          if (!atomicErr && atomicData) {
            if (atomicData.duplicate) {
              await supabaseAdmin.from("statement_attachment_jobs").upsert(
                {
                  user_id: userId,
                  message_id: messageId,
                  attachment_id: attachmentId,
                  filename: fileName,
                  file_hash: fileHash,
                  bank_name: bankName,
                  status: "RECONCILED",
                  statement_id: atomicData.statement_id || null,
                  metadata: stmt.email_metadata || {},
                  updated_at: new Date().toISOString(),
                },
                { onConflict: "user_id,message_id,attachment_id" }
              );
              continue;
            }
            if (atomicData.success === true && !atomicData.blocked) {
              handledAtomically = true;
              if (!targetAccountId && newAccountSpec?.name) {
                accountsCreated.push(newAccountSpec.name);
                if (typeof atomicData.account_id === "string") {
                  appendCachedAccount({
                    id: atomicData.account_id,
                    name: newAccountSpec.name,
                    type: newAccountSpec.type,
                    last_four: newAccountSpec.lastFour,
                    classification: newAccountSpec.classification,
                  });
                }
              }
              const stmtId = (atomicData.statement as { id?: string } | null)?.id || atomicData.statement_id;
              const importedCnt = Number(atomicData.imported_count || 0);
              const dupCnt = Number(atomicData.duplicate_count || 0);
              totalImported += importedCnt;
              totalDuplicates += dupCnt;
              if (importedCnt > 0) {
                await deduplicateUnlinkedExpensesAfterStatementImport({
                  supabaseAdmin,
                  userId,
                  accountId: (atomicData.account_id as string | null) || targetAccountId || null,
                  transactions: enrichedTxs,
                });
              }
              const balanceConflictMessage =
                typeof atomicData.balance_conflict_error === "string"
                  ? atomicData.balance_conflict_error
                  : "A reconciled statement for this period has a different closing balance. Review the statement versions.";

              if (atomicData.balance_conflict === true) {
                persistenceFailedStatements.push({
                  file_name: fileName,
                  bank_name: bankName,
                  error_code: "STATEMENT_BALANCE_CONFLICT",
                  errors: [balanceConflictMessage],
                  email_metadata: stmt.email_metadata || {},
                });
              }

              const { error: attJobErr } = await supabaseAdmin.from("statement_attachment_jobs").upsert(
                {
                  user_id: userId,
                  message_id: messageId,
                  attachment_id: attachmentId,
                  filename: fileName,
                  file_hash: fileHash,
                  bank_name: bankName,
                  status: atomicData.balance_conflict === true ? "FAILED" : "RECONCILED",
                  error_code: atomicData.balance_conflict === true ? "STATEMENT_BALANCE_CONFLICT" : null,
                  error_message: atomicData.balance_conflict === true ? balanceConflictMessage : null,
                  statement_id: stmtId,
                  metadata: stmt.email_metadata || {},
                  updated_at: new Date().toISOString(),
                },
                { onConflict: "user_id,message_id,attachment_id" }
              );
              if (attJobErr) {
                logger.error("Failed to update statement attachment job status", "GmailService", attJobErr, {
                  userId,
                  messageId,
                  attachmentId,
                });
              }
              continue;
            }
            // Atomic procedure blocked statement
            const blockedError =
              atomicData.balance_conflict === true && typeof atomicData.balance_conflict_error === "string"
                ? atomicData.balance_conflict_error
                : "Statement was blocked from automatic import by atomic verification.";
            const blockedCode =
              atomicData.balance_conflict === true ? "STATEMENT_BALANCE_CONFLICT" : "STATEMENT_BLOCKED";
            const { error: blockedJobErr } = await supabaseAdmin.from("statement_attachment_jobs").upsert(
              {
                user_id: userId,
                message_id: messageId,
                attachment_id: attachmentId,
                filename: fileName,
                file_hash: fileHash,
                bank_name: bankName,
                status: "FAILED",
                error_code: blockedCode,
                error_message: blockedError,
                metadata: stmt.email_metadata || {},
                updated_at: new Date().toISOString(),
              },
              { onConflict: "user_id,message_id,attachment_id" }
            );
            if (blockedJobErr) {
              logger.error("Failed to record blocked statement attachment job", "GmailService", blockedJobErr, {
                userId,
                messageId,
                attachmentId,
              });
            }
            persistenceFailedStatements.push({
              file_name: fileName,
              bank_name: bankName,
              error_code: blockedCode,
              errors: [blockedError],
              email_metadata: stmt.email_metadata || {},
            });
            continue;
          }

          if (atomicErr) {
            const msg = String(atomicErr.message || "").toLowerCase();
            const isMissing = atomicErr.code === "PGRST202" || atomicErr.code === "42883" || msg.includes("does not exist") || msg.includes("could not find the function");
            if (!isMissing || isProdRuntime) {
              logger.error("Atomic Gmail statement ingestion failed", "GmailService", atomicErr, { userId, fileHash });
              persistenceFailedStatements.push({
                file_name: fileName,
                bank_name: bankName,
                error_code: "STATEMENT_SAVE_FAILED",
                errors: [atomicErr.message || "Atomic Gmail statement ingestion failed"],
                email_metadata: stmt.email_metadata || {},
              });
              continue;
            }
          }
        }
      }

      if (handledAtomically) {
        continue;
      }

      // Non-production / legacy test fallback when atomic RPC mock is absent
      if (!targetAccountId && newAccountSpec) {
        const { name: accountName, type: accountType, classification, initialBalance: initialBal, lastFour: finalLastFour } = newAccountSpec;
        const { data: newAcc, error: createAccErr } = await supabaseAdmin
          .from("accounts")
          .insert({
            user_id: userId,
            name: accountName,
            type: accountType,
            classification,
            balance: initialBal,
            last_four: finalLastFour,
          })
          .select("id, name")
          .single();

        if (createAccErr) {
          logger.error("Failed to auto-create bank account during statement ingestion", "GmailService", createAccErr, {
            userId,
            bankName,
          });
          persistenceFailedStatements.push({
            file_name: fileName,
            bank_name: bankName,
            error_code: "ACCOUNT_CREATE_FAILED",
            errors: [createAccErr.message || "Failed to auto-create bank account"],
            email_metadata: stmt.email_metadata || {},
          });
          continue;
        }
        targetAccountId = newAcc?.id;
        if (newAcc?.name) {
          accountsCreated.push(newAcc.name);
          if (targetAccountId) {
            appendCachedAccount({
              id: targetAccountId,
              name: newAcc.name,
              type: accountType,
              last_four: finalLastFour,
              classification,
            });
          }
        }
        logger.info(`Auto-created account card "${accountName}" from ${bankName} statement`, "GmailService", {
          userId,
          accountId: targetAccountId,
          type: accountType,
          classification,
          balance: initialBal,
          lastFour: finalLastFour,
        });
      }

      // Insert statement record
      const { data: stmtRecord, error: stmtErr } = await supabaseAdmin
        .from("bank_statements")
        .upsert(
          {
            user_id: userId,
            account_id: targetAccountId,
            bank_name: bankName,
            statement_source: "GMAIL_AUTO",
            file_name: fileName,
            file_hash: fileHash,
            period_start: meta.statement_period_start || new Date().toISOString().split("T")[0],
            period_end: meta.statement_period_end || new Date().toISOString().split("T")[0],
            opening_balance: Number(meta.opening_balance || 0),
            closing_balance: Number(meta.closing_balance || 0),
            total_credits: Number(validation.total_credits || 0),
            total_debits: Number(validation.total_debits || 0),
            transaction_count: txs.length,
            reconciliation_status: validation.is_valid ? "RECONCILED" : "DISCREPANCY",
            reconciliation_error: validation.errors?.length ? validation.errors.join("; ") : null,
            parser_version: stmt.parser_version || "2.0.0",
            raw_metadata: stmt.email_metadata || {},
          },
          { onConflict: "user_id,file_hash" }
        )
        .select("id")
        .single();

      if (stmtErr) {
        logger.error("Failed to record bank statement in database", "GmailService", stmtErr, {
          userId,
          fileHash,
        });
        persistenceFailedStatements.push({
          file_name: fileName,
          bank_name: bankName,
          error_code: "STATEMENT_SAVE_FAILED",
          errors: [stmtErr.message || "Failed to record bank statement in database"],
          email_metadata: stmt.email_metadata || {},
        });
        continue;
      }

      const stmtId = stmtRecord?.id;

      // Record attachment job state
      const { error: attJobErr } = await supabaseAdmin.from("statement_attachment_jobs").upsert(
        {
          user_id: userId,
          message_id: messageId,
          attachment_id: attachmentId,
          filename: fileName,
          file_hash: fileHash,
          bank_name: bankName,
          status: validation.is_valid ? "RECONCILED" : "IMPORTED",
          statement_id: stmtId,
          metadata: stmt.email_metadata || {},
          updated_at: new Date().toISOString(),
        },
        { onConflict: "user_id,message_id,attachment_id" }
      );

      if (attJobErr) {
        logger.error("Failed to update statement attachment job status", "GmailService", attJobErr, {
          userId,
          messageId,
          attachmentId,
        });
      }

      // Prepare canonical transactions with strict monetary validation
      // Track occurrence index per key within the statement so legitimate repeated
      // same-day purchases without an external RRN are never collapsed as false duplicates
      const occurrenceCounter = new Map<string, number>();
      const canonicalRows: Array<Record<string, unknown>> = [];
      const ledgerRows: Array<{
        amount: number;
        category?: string | null;
        transaction_date: string;
        direction: string;
        original_narration?: string | null;
        normalized_narration?: string | null;
        counterparty_name?: string | null;
        counterparty_type?: string | null;
        matched_family_member_id?: string | null;
        matched_family_member_name?: string | null;
        merchant_name?: string | null;
        tags?: string[] | null;
        is_transfer?: boolean;
        dedup_hash: string;
      }> = [];

      for (const t of enrichedTxs) {
        const parsedAmount = validateMonetaryAmount(t.amount, {
          fieldName: "Gmail transaction amount",
          allowNegative: false,
        });
        const baseKey = `${targetAccountId}:${t.transaction_date}:${parsedAmount}:${t.direction}:${t.transaction_reference || t.normalized_narration}`;
        const occIndex = occurrenceCounter.get(baseKey) || 0;
        occurrenceCounter.set(baseKey, occIndex + 1);
        const dedupRaw = occIndex === 0 ? baseKey : `${baseKey}#${occIndex}`;
        const dedupHash = crypto.createHash("sha256").update(dedupRaw).digest("hex");

        const normalizedCat =
          !t.is_transfer && String(t.direction || "").toUpperCase() === "DEBIT" && t.category
            ? normalizeCategoryName(t.category)
            : t.category || "Unknown";
        const resolvedMerchant = t.merchant_name || t.counterparty_name || undefined;

        canonicalRows.push({
          user_id: userId,
          account_id: targetAccountId,
          statement_id: stmtId,
          transaction_date: t.transaction_date,
          value_date: t.value_date || t.transaction_date,
          amount: parsedAmount,
          currency: "INR",
          direction: t.direction,
          original_narration: t.original_narration,
          normalized_narration: t.normalized_narration,
          transaction_reference: t.transaction_reference,
          counterparty_name: t.counterparty_name,
          counterparty_identifier: t.counterparty_identifier,
          merchant_name: resolvedMerchant,
          merchant_category: normalizedCat,
          channel: t.channel || "OTHER",
          category: normalizedCat,
          transaction_type: t.transaction_type || "UNKNOWN",
          classification_confidence: t.classification_confidence || 0.8500,
          classification_reason: t.classification_reason,
          is_transfer: t.is_transfer || false,
          raw_data: t.raw_metadata || {},
          dedup_hash: dedupHash,
        });

        ledgerRows.push({
          amount: parsedAmount,
          category: normalizedCat,
          transaction_date: String(t.transaction_date || ""),
          direction: t.direction || "DEBIT",
          original_narration: t.original_narration,
          normalized_narration: t.normalized_narration,
          counterparty_name: t.counterparty_name,
          counterparty_type: t.counterparty_type,
          matched_family_member_id: t.matched_family_member_id,
          matched_family_member_name: t.matched_family_member_name,
          merchant_name: resolvedMerchant,
          tags: t.tags,
          is_transfer: t.is_transfer || false,
          dedup_hash: dedupHash,
        });
      }

      if (canonicalRows.length > 0) {
        const { data: inserted, error: txErr } = await supabaseAdmin
          .from("canonical_transactions")
          .upsert(canonicalRows, { onConflict: "user_id,dedup_hash", ignoreDuplicates: true })
          .select("id, dedup_hash");

        if (txErr) {
          logger.error("Failed to upsert canonical transactions", "GmailService", txErr, {
            userId,
            statementId: stmtId,
          });
          await supabaseAdmin.from("statement_attachment_jobs").upsert(
            {
              user_id: userId,
              message_id: messageId,
              attachment_id: attachmentId,
              filename: fileName,
              file_hash: fileHash,
              bank_name: bankName,
              status: "FAILED",
              error_code: "CANONICAL_TX_SAVE_FAILED",
              error_message: txErr.message || "Failed to persist statement transactions",
              statement_id: stmtId,
              metadata: stmt.email_metadata || {},
              updated_at: new Date().toISOString(),
            },
            { onConflict: "user_id,message_id,attachment_id" }
          );
          persistenceFailedStatements.push({
            file_name: fileName,
            bank_name: bankName,
            error_code: "CANONICAL_TX_SAVE_FAILED",
            errors: [txErr.message || "Failed to persist statement transactions"],
            email_metadata: stmt.email_metadata || {},
          });
          continue;
        }

        const insertedList = (inserted || []) as Array<{ id: string; dedup_hash: string }>;
        const newCanonicalMap = new Map(insertedList.map((r) => [r.dedup_hash, r.id]));
        const insertedCount = insertedList.length;
        totalImported += insertedCount;
        totalDuplicates += canonicalRows.length - insertedCount;

        // Synchronize non-transfer canonical records (including previously imported ones
        // whose income/expense sync may have been skipped or interrupted) into ledger tables
        const syncResult = await syncCanonicalRowsToLedger({
          supabaseAdmin,
          userId,
          accountId: targetAccountId || null,
          canonicalRows: ledgerRows,
          dedupToCanonicalIdMap: newCanonicalMap,
          notePrefix: "Bank statement import",
          defaultExpenseCategory: "Other & Contingency",
        });

        if (syncResult.errors.length > 0) {
          logger.error("Failed to sync canonical transactions into income/expenses", "GmailService", undefined, {
            userId,
            statementId: stmtId,
            errors: syncResult.errors,
          });
          if (insertedCount > 0) {
            await supabaseAdmin.from("statement_attachment_jobs").upsert(
              {
                user_id: userId,
                message_id: messageId,
                attachment_id: attachmentId,
                filename: fileName,
                file_hash: fileHash,
                bank_name: bankName,
                status: "FAILED",
                error_code: "LEDGER_SYNC_FAILED",
                error_message: syncResult.errors.join("; "),
                statement_id: stmtId,
                metadata: stmt.email_metadata || {},
                updated_at: new Date().toISOString(),
              },
              { onConflict: "user_id,message_id,attachment_id" }
            );
            persistenceFailedStatements.push({
              file_name: fileName,
              bank_name: bankName,
              error_code: "LEDGER_SYNC_FAILED",
              errors: syncResult.errors,
              email_metadata: stmt.email_metadata || {},
            });
          }
        } else if (insertedCount > 0) {
          await deduplicateUnlinkedExpensesAfterStatementImport({
            supabaseAdmin,
            userId,
            accountId: targetAccountId || null,
            transactions: enrichedTxs,
          });
        }
      }

      // Update account balance only if this statement represents the latest verified period (and not pre-launch)
      if (
        validation.is_valid &&
        targetAccountId &&
        meta.closing_balance !== undefined &&
        !isBeforeLaunchCutoff(meta.statement_period_end)
      ) {
        const stmtPeriodEnd = meta.statement_period_end;
        let isLatestStatement = true;

        if (stmtPeriodEnd) {
          const { data: newerStatements } = await supabaseAdmin
            .from("bank_statements")
            .select("id, period_end")
            .eq("user_id", userId)
            .eq("account_id", targetAccountId)
            .eq("reconciliation_status", "RECONCILED")
            .gt("period_end", stmtPeriodEnd)
            .limit(1);

          if (newerStatements && newerStatements.length > 0) {
            isLatestStatement = false;
            logger.info("Preserving newer account balance; gmail statement is older than existing verified statement", "GmailService", {
              accountId: targetAccountId,
              statementPeriodEnd: stmtPeriodEnd,
              newerPeriodEnd: newerStatements[0].period_end,
            });
          }
        }

        if (isLatestStatement) {
          const validClosingBalance = validateMonetaryAmount(meta.closing_balance, {
            fieldName: "Closing balance",
            allowNegative: true,
          });
          await supabaseAdmin
            .from("accounts")
            .update({ balance: validClosingBalance })
            .eq("id", targetAccountId)
            .eq("user_id", userId);
        }
      }
    }

    // Persist real-time bank transaction alert emails (debit/credit card swipes, CDM/UPI alerts)
    // as immediate ledger entries so POS/local spends appear even before the monthly PDF arrives.
    let alertTransactionsImported = 0;
    if (pyAlertTransactions.length > 0) {
      let enrichedAlerts: GmailTransactionPayload[] = pyAlertTransactions;
      try {
        enrichedAlerts = await enrichAmbiguousTransactions(pyAlertTransactions);
      } catch (enrichAlertErr) {
        logger.warn("Alert enrichment fallback triggered", "GmailService", { error: String(enrichAlertErr) });
      }

      const userAccounts = await getOrLoadUserAccounts();
      const resolveAlertAccountId = (alertTx: GmailTransactionPayload): string | null => {
        const isCard = Boolean(alertTx.is_card);
        const cardType = String(alertTx.card_type || alertTx.channel || "").toUpperCase();
        const acctLast4 = isCard ? "" : String(alertTx.account_last_four || alertTx.account_last4 || "").trim();
        const cardLast4 = String(
          alertTx.card_last_four || alertTx.card_last4 || (isCard ? alertTx.account_last_four || "" : "")
        ).trim();
        const bankNorm = normalizeBankName(String(alertTx.bank_name || "BANK")).key.toLowerCase();
        const bankToken = bankNorm.includes("state_bank") || bankNorm === "sbi" ? "sbi" : bankNorm.split(/[_\s]+/)[0];

        if (cardType === "CREDIT_CARD" && cardLast4) {
          const cardMatch =
            userAccounts.find(
              (a) =>
                a.last_four === cardLast4 &&
                (String(a.type || "").toUpperCase() === "CREDIT_CARD" ||
                  String(a.classification || "").toUpperCase() === "LIABILITY")
            ) || userAccounts.find((a) => a.last_four === cardLast4);
          if (cardMatch) return cardMatch.id;
        }

        if (acctLast4) {
          const acctMatch =
            userAccounts.find(
              (a) => a.last_four === acctLast4 && bankToken && a.name.toLowerCase().includes(bankToken)
            ) || userAccounts.find((a) => a.last_four === acctLast4);
          if (acctMatch) return acctMatch.id;
        }

        if (cardLast4) {
          const exactCardAcc = userAccounts.find((a) => a.last_four === cardLast4);
          if (exactCardAcc) return exactCardAcc.id;
        }

        const nonLiabilityAccounts = userAccounts.filter(
          (a) =>
            String(a.type || "").toUpperCase() !== "CREDIT_CARD" &&
            String(a.classification || "").toUpperCase() !== "LIABILITY"
        );
        if (bankToken) {
          const bankMatches = nonLiabilityAccounts.filter((a) => a.name.toLowerCase().includes(bankToken));
          if (bankMatches.length === 1) return bankMatches[0].id;
        }
        if (nonLiabilityAccounts.length === 1) {
          return nonLiabilityAccounts[0].id;
        }
        return null;
      };

      const validAlertDates = enrichedAlerts
        .map((t) => String(t.transaction_date || "").slice(0, 10))
        .filter((d) => /^\d{4}-\d{2}-\d{2}$/.test(d))
        .sort();

      let existingExpensesWindow: Array<{
        id?: string;
        amount: number | string;
        expense_date: string;
        account_id?: string | null;
        notes?: string | null;
        canonical_transaction_id?: string | null;
        tags?: string[] | null;
      }> = [];
      let existingIncomeWindow: Array<{
        id?: string;
        amount: number | string;
        received_date: string;
        account_id?: string | null;
        notes?: string | null;
        canonical_transaction_id?: string | null;
        tags?: string[] | null;
      }> = [];

      if (validAlertDates.length > 0) {
        const minDate = new Date(`${validAlertDates[0]}T00:00:00Z`);
        minDate.setUTCDate(minDate.getUTCDate() - 1);
        const maxDate = new Date(`${validAlertDates[validAlertDates.length - 1]}T00:00:00Z`);
        maxDate.setUTCDate(maxDate.getUTCDate() + 1);
        const minStr = minDate.toISOString().slice(0, 10);
        const maxStr = maxDate.toISOString().slice(0, 10);

        const expBase = supabaseAdmin
          .from("expenses")
          .select("id, amount, expense_date, account_id, notes, canonical_transaction_id, tags")
          .eq("user_id", userId);
        const incBase = supabaseAdmin
          .from("income")
          .select("id, amount, received_date, account_id, notes, canonical_transaction_id, tags")
          .eq("user_id", userId);
        type DateFilterQuery<Q> = Q & { gte?: (col: string, val: string) => Q & { lte: (col: string, val: string) => Q } };
        const expQuery = expBase as DateFilterQuery<typeof expBase>;
        const incQuery = incBase as DateFilterQuery<typeof incBase>;

        const [expRes, incRes] = await Promise.all([
          typeof expQuery.gte === "function" && typeof expQuery.lte === "function"
            ? expQuery.gte("expense_date", minStr).lte("expense_date", maxStr)
            : expQuery,
          typeof incQuery.gte === "function" && typeof incQuery.lte === "function"
            ? incQuery.gte("received_date", minStr).lte("received_date", maxStr)
            : incQuery,
        ]);
        if (!expRes?.error && Array.isArray(expRes?.data)) {
          existingExpensesWindow = expRes.data as typeof existingExpensesWindow;
        }
        if (!incRes?.error && Array.isArray(incRes?.data)) {
          existingIncomeWindow = incRes.data as typeof existingIncomeWindow;
        }
      }

      const processedAlertMessages = new Map<string, { bankName: string; subject: string; emailMeta: Record<string, unknown> }>();

      for (const tx of enrichedAlerts) {
        try {
          if (tx.is_transfer) continue;
          const txDate = String(tx.transaction_date || "").slice(0, 10);
          if (!/^\d{4}-\d{2}-\d{2}$/.test(txDate)) continue;
          if (isBeforeLaunchCutoff(txDate)) continue;

          const parsedAmount = validateMonetaryAmount(tx.amount, {
            fieldName: "Gmail alert amount",
            allowNegative: false,
          });
          if (parsedAmount <= 0) continue;

          const targetAccountId = resolveAlertAccountId(tx);
          const dir = String(tx.direction || "DEBIT").toUpperCase() === "CREDIT" ? "CREDIT" : "DEBIT";
          const ref = String(tx.transaction_reference || "").trim().toLowerCase();
          const txPaise = Math.round(parsedAmount * 100);
          const msgId = String(
            tx.message_id || tx.raw_metadata?.message_id || tx.email_metadata?.message_id || ""
          ).trim();
          const bankName = String(tx.bank_name || "BANK");
          const alertSubject = String(
            tx.subject || tx.raw_metadata?.subject || tx.email_metadata?.subject || `${bankName} Transaction Alert`
          );
          const alertMeta = (
            tx.raw_metadata && typeof tx.raw_metadata === "object"
              ? tx.raw_metadata
              : tx.email_metadata && typeof tx.email_metadata === "object"
              ? tx.email_metadata
              : {}
          ) as Record<string, unknown>;

          const alertMerchantText = [
            tx.merchant_name,
            tx.counterparty_name,
            tx.normalized_narration,
            tx.original_narration,
          ]
            .filter((v) => typeof v === "string" && v.trim())
            .join(" ");
          const txDateMs = Date.parse(`${txDate}T00:00:00Z`);
          const isDup =
            dir === "DEBIT"
              ? existingExpensesWindow.some((row) => {
                  const rowPaise = Math.round((Number(row.amount) || 0) * 100);
                  if (rowPaise <= 0 || rowPaise !== txPaise) return false;
                  const rowNotes = String(row.notes || "").toLowerCase();
                  if (ref.length >= 8 && rowNotes.includes(ref)) return true;
                  if (hasConflictingMerchantSignals(rowNotes, alertMerchantText)) return false;
                  const acctOk = !row.account_id || !targetAccountId || row.account_id === targetAccountId;
                  if (!acctOk) return false;
                  if (row.expense_date === txDate) return true;
                  const isStmtBacked =
                    Boolean(row.canonical_transaction_id) ||
                    (Array.isArray(row.tags) && row.tags.includes("statement_import"));
                  if (isStmtBacked && row.expense_date) {
                    const rowDateMs = Date.parse(`${row.expense_date}T00:00:00Z`);
                    if (Number.isFinite(rowDateMs) && Math.abs(rowDateMs - txDateMs) <= 86_400_000) {
                      return true;
                    }
                  }
                  return false;
                })
              : existingIncomeWindow.some((row) => {
                  const rowPaise = Math.round((Number(row.amount) || 0) * 100);
                  if (rowPaise <= 0 || rowPaise !== txPaise) return false;
                  const rowNotes = String(row.notes || "").toLowerCase();
                  if (ref.length >= 8 && rowNotes.includes(ref)) return true;
                  if (hasConflictingMerchantSignals(rowNotes, alertMerchantText)) return false;
                  const acctOk = !row.account_id || !targetAccountId || row.account_id === targetAccountId;
                  if (!acctOk) return false;
                  if (row.received_date === txDate) return true;
                  const isStmtBacked =
                    Boolean(row.canonical_transaction_id) ||
                    (Array.isArray(row.tags) && row.tags.includes("statement_import"));
                  if (isStmtBacked && row.received_date) {
                    const rowDateMs = Date.parse(`${row.received_date}T00:00:00Z`);
                    if (Number.isFinite(rowDateMs) && Math.abs(rowDateMs - txDateMs) <= 86_400_000) {
                      return true;
                    }
                  }
                  return false;
                });

          if (isDup) {
            totalDuplicates += 1;
            if (msgId) {
              processedAlertMessages.set(msgId, {
                bankName,
                subject: alertSubject,
                emailMeta: alertMeta,
              });
            }
            continue;
          }

          const resolvedTitle =
            String(tx.merchant_name || tx.counterparty_name || tx.normalized_narration || "").trim() ||
            (dir === "CREDIT" ? "Bank Credit" : "Card Purchase");
          const rawNarration = String(tx.original_narration || tx.normalized_narration || "").trim();
          const refSuffix =
            tx.transaction_reference && !rawNarration.toLowerCase().includes(ref)
              ? ` [Ref ${tx.transaction_reference}]`
              : "";
          const notes = `Gmail alert import: ${rawNarration}${refSuffix}`.trim();

          const tagSet = new Set<string>(["gmail_alert"]);
          if (Array.isArray(tx.tags)) {
            for (const tag of tx.tags) {
              if (typeof tag === "string" && tag.trim()) tagSet.add(tag.trim());
            }
          }
          if (tx.card_type && typeof tx.card_type === "string") {
            tagSet.add(tx.card_type.toLowerCase());
          } else if (tx.channel && typeof tx.channel === "string") {
            tagSet.add(tx.channel.toLowerCase());
          }
          if (tx.matched_family_member_id && String(tx.matched_family_member_id).trim()) {
            tagSet.add("family");
            tagSet.add("family_support");
            tagSet.add(`family_member:${String(tx.matched_family_member_id).trim()}`);
          }
          const finalTags = Array.from(tagSet);

          let insertedOk = false;
          if (dir === "DEBIT") {
            const resolvedCategory = normalizeCategoryName(String(tx.category || "Other & Contingency"));
            const rpcRes =
              typeof supabaseAdmin.rpc === "function"
                ? await supabaseAdmin.rpc("fn_record_expense_atomic", {
                    p_user_id: userId,
                    p_title: resolvedTitle,
                    p_amount: parsedAmount,
                    p_category: resolvedCategory,
                    p_account_id: targetAccountId,
                    p_expense_date: txDate,
                    p_notes: notes,
                    p_tags: finalTags,
                  })
                : undefined;

            if (rpcRes && typeof rpcRes === "object" && !rpcRes.error && rpcRes.data) {
              insertedOk = true;
            } else {
              const { error: insErr } = await supabaseAdmin.from("expenses").insert({
                user_id: userId,
                account_id: targetAccountId,
                amount: parsedAmount,
                category: resolvedCategory,
                expense_date: txDate,
                title: resolvedTitle,
                notes,
                tags: finalTags,
              });
              if (!insErr) {
                insertedOk = true;
              } else {
                logger.error("Failed to insert Gmail alert expense", "GmailService", insErr, { userId, msgId });
              }
            }

            if (insertedOk) {
              existingExpensesWindow.push({
                amount: parsedAmount,
                expense_date: txDate,
                account_id: targetAccountId,
                notes,
              });
            }
          } else {
            const resolvedCategory =
              tx.category && String(tx.category).trim() ? String(tx.category).trim() : "Other Income";
            const frequency = /^(salary|payroll|rental|rent)$/i.test(resolvedCategory) ? "Monthly" : "One-time";
            const rpcRes =
              typeof supabaseAdmin.rpc === "function"
                ? await supabaseAdmin.rpc("fn_record_income_atomic", {
                    p_user_id: userId,
                    p_title: resolvedTitle,
                    p_amount: parsedAmount,
                    p_category: resolvedCategory,
                    p_frequency: frequency,
                    p_account_id: targetAccountId,
                    p_received_date: txDate,
                    p_notes: notes,
                    p_tags: finalTags,
                  })
                : undefined;

            if (rpcRes && typeof rpcRes === "object" && !rpcRes.error && rpcRes.data) {
              insertedOk = true;
            } else {
              const { error: insErr } = await supabaseAdmin.from("income").insert({
                user_id: userId,
                account_id: targetAccountId,
                amount: parsedAmount,
                category: resolvedCategory,
                frequency,
                received_date: txDate,
                title: resolvedTitle,
                notes,
                tags: finalTags,
              });
              if (!insErr) {
                insertedOk = true;
              } else {
                logger.error("Failed to insert Gmail alert income", "GmailService", insErr, { userId, msgId });
              }
            }

            if (insertedOk) {
              existingIncomeWindow.push({
                amount: parsedAmount,
                received_date: txDate,
                account_id: targetAccountId,
                notes,
              });
            }
          }

          if (insertedOk) {
            totalImported += 1;
            alertTransactionsImported += 1;
            if (msgId) {
              processedAlertMessages.set(msgId, {
                bankName,
                subject: alertSubject,
                emailMeta: alertMeta,
              });
            }
          }
        } catch (alertErr) {
          logger.warn("Skipped malformed Gmail alert transaction", "GmailService", { error: String(alertErr) });
        }
      }

      for (const [msgId, info] of processedAlertMessages.entries()) {
        await supabaseAdmin.from("statement_attachment_jobs").upsert(
          {
            user_id: userId,
            message_id: msgId,
            attachment_id: "email_alert",
            filename: info.subject,
            bank_name: info.bankName,
            status: "RECONCILED",
            metadata: info.emailMeta,
            updated_at: new Date().toISOString(),
          },
          { onConflict: "user_id,message_id,attachment_id" }
        );
      }
    }

    // Reconcile internal transfers across accounts (cover ingested statement period)
    let transfersMatchedCount = 0;
    try {
      let recLookbackDays = 60;
      for (const s of statements) {
        const earliestStr = s?.metadata?.statement_period_start || s?.transactions?.[0]?.transaction_date;
        if (earliestStr) {
          const earliestMs = Date.parse(String(earliestStr));
          if (Number.isFinite(earliestMs)) {
            const diffDays = Math.ceil((Date.now() - earliestMs) / 86400000) + 7;
            if (diffDays > recLookbackDays) {
              recLookbackDays = Math.min(3650, diffDays);
            }
          }
        }
      }
      const recResult = await reconcileInternalTransfers(userId, recLookbackDays);
      transfersMatchedCount = recResult.transfersReconciled;
    } catch (recErr) {
      logger.warn("Transfer reconciliation notice during Gmail sync", "GmailService", { error: String(recErr) });
    }

    const isNonFinancialFailure = (f: GmailStatementPayload | GmailCasItem) => {
      const errsStr = (f.errors || []).map(String).join(" ").toLowerCase();
      return (
        f.error_code === "NON_FINANCIAL_DOCUMENT" ||
        f.error_code === "NON_BANK_INVESTMENT_DOCUMENT" ||
        errsStr.includes("non-financial") ||
        errsStr.includes("non-bank demat") ||
        errsStr.includes("informational")
      );
    };

    const failedStatements: Array<GmailStatementPayload | GmailCasItem> = [
      ...statements.filter((s) => isStatementFatalFailure(s)),
      ...persistenceFailedStatements,
      ...casFailedStatements,
    ];
    const actionableFailedStatements = failedStatements.filter((f) => !isNonFinancialFailure(f));
    const financialStatements = statements.filter((s) => !isNonFinancialFailure(s));
    const totalActionableSources = financialStatements.length + casStatementsCount + casFailedStatements.length;
    const hasFailures = actionableFailedStatements.length > 0;
    const allSourcesFailed =
      hasFailures &&
      totalActionableSources > 0 &&
      actionableFailedStatements.length >= totalActionableSources &&
      totalImported === 0 &&
      investmentTransactionsImported === 0 &&
      accountsCreated.length === 0;
    const finalJobStatus: "COMPLETED" | "PARTIAL" | "FAILED" = hasFailures
      ? (allSourcesFailed ? "FAILED" : "PARTIAL")
      : "COMPLETED";

    const isRateLimited = pyRateLimited;
    const effectiveHasFailures = hasFailures || isRateLimited;
    const effectiveFinalStatus: "COMPLETED" | "PARTIAL" | "FAILED" = isRateLimited
      ? (totalImported > 0 || casStatementsCount > 0 ? "PARTIAL" : "FAILED")
      : pyBudgetExhausted && !hasFailures
        ? "PARTIAL"
        : finalJobStatus;

    let failureSummary: string | null = null;
    if (isRateLimited) {
      failureSummary = `Gmail API rate limit reached; saved available items and paused remaining downloads for ${pyRetryAfterSeconds || 65}s.`;
    } else if (pyBudgetExhausted && !hasFailures) {
      failureSummary = "Synced a partial Gmail batch within the per-run time budget; run Sync again to process remaining messages.";
    }
    const passwordBanks: string[] = [];
    const passwordRequiredStatements: Array<{
      fileName: string;
      bankName: string;
      formatHint?: string;
      errorCode?: string;
    }> = [];
    const passwordHintsMap: Record<string, string> = {};

    if (hasFailures || failedStatements.length > 0) {
      const unparseableFiles: string[] = [];
      const otherErrors: string[] = [];

      for (const f of failedStatements) {
        const errsStr = (f.errors || []).join(" ").toLowerCase();
        const fName = f.file_name || "Statement";

        // Non-financial leaflets/brochures: skip from unparseable files and log
        if (isNonFinancialFailure(f)) {
          logger.info(`Skipped non-financial attachment "${fName}" from statement error summary`, "GmailService", {
            userId,
            fileName: fName,
            errorCode: f.error_code,
          });
          continue;
        }

        if (errsStr.includes("password") || f.error_code === "PASSWORD_REQUIRED" || f.error_code === "PASSWORD_INCORRECT") {
          const rawDetected = f.detected_bank?.toUpperCase();
          const isGenericDetected = !rawDetected || rawDetected === "GENERIC" || rawDetected === "BANK" || rawDetected === "GENERIC_PDF";
          const rawBankName = f.bank_name?.toUpperCase();
          const isGenericBankName = !rawBankName || rawBankName === "GENERIC" || rawBankName === "BANK" || rawBankName === "GENERIC_PDF";

          let bank = "Bank";
          if (!isGenericDetected) {
            bank = f.detected_bank!;
          } else if (!isGenericBankName) {
            bank = f.bank_name!;
          }

          if (!passwordBanks.includes(bank)) passwordBanks.push(bank);

          let hint = getBankPasswordFormatDescription(bank);
          if (bank.toUpperCase().includes("SBI") || bank.toUpperCase().includes("STATE BANK")) {
            hint = "YONO uses DDMM@last 4 digits of mobile (e.g. 0101@9876); NetBanking uses DDMM + last 5 digits of mobile, or PAN";
          } else if (bank.toUpperCase().includes("INDIAN") || bank.toUpperCase() === "INDIAN_BANK") {
            hint = "Indian Bank uses your full Account Number (e.g. 10-16 digits), or DDMMYYYY + last 4 digits of mobile";
          }

          passwordHintsMap[bank] = hint ? hint.replace(/\.$/, "") : "";

          passwordRequiredStatements.push({
            fileName: fName,
            bankName: bank,
            formatHint: hint,
            errorCode: f.error_code || "PASSWORD_REQUIRED",
          });
        } else if (errsStr.includes("unsupported") || f.error_code === "UNSUPPORTED_FORMAT") {
          unparseableFiles.push(fName);
        } else {
          otherErrors.push(fName);
        }
      }

      const summaryParts: string[] = [];
      if (passwordBanks.length > 0) {
        const hints = passwordBanks
          .map((b) => {
            const desc = getBankPasswordFormatDescription(b);
            if (b.toUpperCase().includes("SBI") || b.toUpperCase().includes("STATE BANK")) {
              return "YONO uses DDMM@last 4 digits of mobile (e.g. 0101@9876); NetBanking uses DDMM + last 5 digits of mobile, or PAN";
            }
            if (b.toUpperCase().includes("INDIAN") || b.toUpperCase() === "INDIAN_BANK") {
              return "Indian Bank uses your full Account Number (e.g. 10-16 digits), or DDMMYYYY + last 4 digits of mobile";
            }
            return desc ? desc.replace(/\.$/, "") : null;
          })
          .filter(Boolean);
        const hintStr = hints.length > 0 ? ` Hint: ${hints.join("; ")}.` : "";
        const cta = "Enter the password to unlock and parse, or save your details in Settings > Identity Vault.";
        summaryParts.push(
          `Password required for ${passwordBanks.join(", ")} statement(s).${hintStr} ${cta}`
        );
      }
      if (unparseableFiles.length > 0) {
        const uniqueFiles = [...new Set(unparseableFiles)];
        const filePreview = uniqueFiles.slice(0, 2).join(", ");
        const suffix = uniqueFiles.length > 2 ? ` (+${uniqueFiles.length - 2} more)` : "";
        summaryParts.push(
          `${uniqueFiles.length} statement(s) could not be parsed (${filePreview}${suffix}).`
        );
      }
      if (otherErrors.length > 0) {
        summaryParts.push(`${otherErrors.length} file(s) encountered processing issues.`);
      }

      failureSummary = [failureSummary, summaryParts.length > 0 ? summaryParts.join(" ") : null].filter(Boolean).join(" ") || null;
    }

    // Durable Checkpoint Determination:
    // If statements failed, quota was reached, or time budget cut off scanning early,
    // do not advance last_sync_at past skipped/unscanned items.
    let nextSyncTimestamp: string;
    if (!effectiveHasFailures && !pyBudgetExhausted) {
      nextSyncTimestamp = new Date().toISOString();
    } else if (!hasFailures && pyBudgetExhausted) {
      nextSyncTimestamp = integration.last_sync_at || new Date(0).toISOString();
    } else if (actionableFailedStatements.length === financialStatements.length) {
      nextSyncTimestamp = integration.last_sync_at || new Date(0).toISOString();
    } else {
      let earliestFailedDate: Date | null = null;
      for (const f of actionableFailedStatements) {
        const dateStr = f.email_metadata?.date;
        if (dateStr) {
          const parsedD = new Date(dateStr);
          if (!isNaN(parsedD.getTime())) {
            if (!earliestFailedDate || parsedD < earliestFailedDate) {
              earliestFailedDate = parsedD;
            }
          }
        }
      }

      if (earliestFailedDate) {
        earliestFailedDate.setDate(earliestFailedDate.getDate() - 1);
        nextSyncTimestamp = earliestFailedDate.toISOString();
      } else {
        nextSyncTimestamp = integration.last_sync_at || new Date(0).toISOString();
      }
    }

    // Invalidate affected caches
    await invalidateCachedData([
      getUserCacheKey(userId, CACHE_KEYS.ACCOUNTS),
      getUserCacheKey(userId, CACHE_KEYS.EXPENSES),
      getUserCacheKey(userId, CACHE_KEYS.INCOME),
      getUserCacheKey(userId, CACHE_KEYS.PORTFOLIO),
      getUserCacheKey(userId, CACHE_KEYS.STOCKS),
      getUserCacheKey(userId, CACHE_KEYS.MUTUAL_FUNDS),
      getUserCacheKey(userId, CACHE_KEYS.BONDS),
      getUserCacheKey(userId, CACHE_KEYS.LEDGER),
      getUserCacheKey(userId, CACHE_KEYS.TRANSFERS),
      getUserCacheKey(userId, CACHE_KEYS.BUDGETS),
      getUserCacheKey(
        userId,
        `analytics:${new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Kolkata", year: "numeric", month: "2-digit" }).format(new Date()).slice(0, 7)}`
      ),
    ]);

    // Self-heal any previously imported misclassified rows only when this sync imported new activity
    let reclassifiedCount = 0;
    if (totalImported > 0 || alertTransactionsImported > 0) {
      try {
        const healRes = await reclassifyUserTransactions(supabaseAdmin, userId);
        reclassifiedCount = healRes.updated;
      } catch {
        reclassifiedCount = 0;
      }
    }

    const totalExtracted =
      statements.reduce((acc: number, s) => acc + (s.transactions?.length || 0), 0) +
      pyAlertTransactions.length;

    // Update job record
    if (jobRecord) {
      await supabaseAdmin
        .from("automation_jobs")
        .update({
          status: effectiveFinalStatus,
          completed_at: new Date().toISOString(),
          error_message: failureSummary,
          stats: {
            statementsCount: statements.length,
            casStatementsCount,
            investmentTransactionsImported,
            alertTransactionsImported,
            reclassifiedCount,
            skippedPanMismatchCount: pySkippedPanMismatch.length,
            skipped_pan_mismatch: pySkippedPanMismatch,
            reviewRequiredCasCount: pyReviewRequiredCas.length,
            review_required_cas: pyReviewRequiredCas,
            failedCount: actionableFailedStatements.length,
            transactionsExtracted: totalExtracted,
            transactionsImported: totalImported,
            duplicatesSkipped: totalDuplicates,
            transfersMatched: transfersMatchedCount,
            accountsCreated,
          },
        })
        .eq("id", jobRecord.id)
        .eq("user_id", userId);
    }

    const nextCasSyncTimestamp =
      casFailedStatements.length === 0 && !isRateLimited
        ? new Date().toISOString()
        : (integration.last_cas_sync_at || null);

    // Update integration last sync timestamp with durable checkpoint
    const { error: intUpdErr } = await supabaseAdmin
      .from("gmail_integrations")
      .update({
        last_sync_at: nextSyncTimestamp,
        ...(nextCasSyncTimestamp ? { last_cas_sync_at: nextCasSyncTimestamp } : {}),
        sync_status: allSourcesFailed ? "FAILED" : "ACTIVE",
        error_details: failureSummary,
      })
      .eq("id", integration.id)
      .eq("user_id", userId);
    if (intUpdErr) {
      logger.warn("Failed updating Gmail integration checkpoint", "GmailService", {
        userId,
        error: intUpdErr.message,
      });
    }

    return {
      success: !effectiveHasFailures,
      statementsCount: statements.length,
      casStatementsCount,
      investmentTransactionsImported,
      alertTransactionsImported,
      reclassifiedCount,
      skippedPanMismatchCount: pySkippedPanMismatch.length,
      messagesScanned: typeof pyData?.messages_scanned === "number" ? pyData.messages_scanned : statements.length,
      skippedNonFinancial: failedStatements.filter(isNonFinancialFailure).length,
      transactionsImported: totalImported,
      transactionsExtracted: totalExtracted,
      duplicatesSkipped: totalDuplicates,
      transfersMatched: transfersMatchedCount,
      accountsCreated,
      failedCount: actionableFailedStatements.length,
      status: effectiveFinalStatus,
      ...(pyBudgetExhausted ? { timeBudgetExceeded: true } : {}),
      ...(isRateLimited ? { rateLimited: true, retryAfterSeconds: pyRetryAfterSeconds } : {}),
      error: failureSummary || undefined,
      passwordRequired: passwordBanks.length > 0,
      passwordBanks,
      passwordHints: passwordHintsMap,
      passwordRequiredStatements,
    };
  } catch (err: unknown) {
    const errorMsg = err instanceof Error ? err.message : String(err);
    logger.error("Error during Gmail statement ingestion", "GmailService", err, { userId });

    if (jobRecord) {
      await supabaseAdmin
        .from("automation_jobs")
        .update({
          status: "FAILED",
          completed_at: new Date().toISOString(),
          error_message: errorMsg,
          retry_count: 1,
        })
        .eq("id", jobRecord.id)
        .eq("user_id", userId);
    }

    return {
      success: false,
      statementsCount: 0,
      transactionsImported: 0,
      duplicatesSkipped: 0,
      transfersMatched: 0,
      failedCount: 0,
      status: "FAILED",
      error: errorMsg,
    };
  }
}
