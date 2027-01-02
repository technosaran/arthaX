import { supabaseAdmin } from "@/utils/supabase/admin";
import { decryptSensitiveData } from "@/utils/crypto";
import { logger } from "@/utils/logger";
import { generateBankPasswordPermutations, BankingIdentityDetails } from "@/utils/bankPasswords";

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

export const MAX_ATTACHMENT_PARSE_RETRIES = 3;

export const ACTIVE_STATEMENT_PARSER_VERSIONS: Record<string, string> = {
  SBI: "2.2.0",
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

export interface GoogleTokenRefreshDetailed {
  ok: boolean;
  accessToken?: string;
  expiresIn?: number;
  revoked?: boolean;
  error?: string;
}

export async function refreshGoogleAccessTokenDetailed(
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

export function sanitizePythonHttpErrorText(status: number, rawText: string): string {
  const trimmed = String(rawText || "").trim();
  if (!trimmed) return `HTTP ${status}`;
  if (/^\s*<(?:!doctype|html)\b/i.test(trimmed) || /<\/html>/i.test(trimmed)) {
    return `HTTP ${status}: Calculation engine gateway error`;
  }
  return trimmed.slice(0, 500);
}
