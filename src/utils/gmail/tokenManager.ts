import { supabaseAdmin } from "@/utils/supabase/admin";
import { encryptSensitiveData, decryptSensitiveData } from "@/utils/crypto";
import { refreshGoogleAccessTokenDetailed } from "@/utils/gmailHelpers";
import { upsertStatementPasswordHint } from "@/lib/backend/passwordHints";
import { logger } from "@/utils/logger";
import type { GmailSyncOptions, GmailSyncResult } from "@/utils/gmail/types";

export interface GmailIntegrationRow {
  id: string;
  sync_status?: string | null;
  access_token_encrypted?: string | null;
  refresh_token_encrypted?: string | null;
  token_expiry?: string | null;
  last_sync_at?: string | null;
  last_cas_sync_at?: string | null;
}

export type ResolvedTokenResult =
  | { ok: true; accessToken: string; refreshedInThisSync: boolean }
  | { ok: false; failure: GmailSyncResult };

export async function resolveGmailAccessToken(
  userId: string,
  integration: GmailIntegrationRow
): Promise<ResolvedTokenResult> {
  let accessToken: string | null = null;
  let refreshedInThisSync = false;
  const isExpired =
    !integration.token_expiry ||
    new Date(integration.token_expiry) <= new Date(Date.now() + 60000);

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
        ok: false,
        failure: {
          success: false,
          statementsCount: 0,
          transactionsImported: 0,
          duplicatesSkipped: 0,
          transfersMatched: 0,
          failedCount: 0,
          status: "FAILED",
          error: "Google OAuth token expired",
        },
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
        ok: false,
        failure: {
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
        },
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
      ok: false,
      failure: {
        success: false,
        statementsCount: 0,
        transactionsImported: 0,
        duplicatesSkipped: 0,
        transfersMatched: 0,
        failedCount: 0,
        status: "FAILED",
        error: "No valid access token available",
      },
    };
  }

  return { ok: true, accessToken, refreshedInThisSync };
}

export async function refreshGmailTokenMidSync(
  userId: string,
  integration: GmailIntegrationRow
): Promise<string | null> {
  if (!integration.refresh_token_encrypted) return null;
  const midRefresh = await refreshGoogleAccessTokenDetailed(integration.refresh_token_encrypted);
  if (midRefresh.ok && midRefresh.accessToken) {
    const newExpiry = new Date(Date.now() + (midRefresh.expiresIn || 3600) * 1000).toISOString();
    await supabaseAdmin
      .from("gmail_integrations")
      .update({
        access_token_encrypted: encryptSensitiveData(midRefresh.accessToken, "gmail-tokens"),
        token_expiry: newExpiry,
        sync_status: "ACTIVE",
        error_details: null,
        updated_at: new Date().toISOString(),
      })
      .eq("id", integration.id)
      .eq("user_id", userId);
    return midRefresh.accessToken;
  }
  if (midRefresh.revoked) {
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
  return null;
}

export async function persistProvidedBankPasswords(
  userId: string,
  options?: GmailSyncOptions
): Promise<string[]> {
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
            logger.warn(`Failed to store password hint for bank ${normBank}`, "GmailService", {
              error: saveRes.error.message,
            });
          }
        } catch (saveErr) {
          logger.warn(`Failed to store password hint for bank ${normBank}`, "GmailService", {
            error: String(saveErr),
          });
        }
      }
    }
  }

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
  return providedPasswords;
}
