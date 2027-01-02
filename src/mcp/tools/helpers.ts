/**
 * Shared validation, account-resolution, and cache helpers for arthaX MCP tools.
 */

import type { SupabaseClient } from "@supabase/supabase-js";
import type { Database } from "../../types/database.types";
import { getLocalDateString } from "../../utils/monthUtils";
import { isBeforeLaunchCutoff } from "../../utils/launchCutoff";
import { invalidateUserCaches } from "../../lib/backend/cacheInvalidation";

export const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const ISO_DATE_REGEX = /^\d{4}-\d{2}-\d{2}$/;
export const MONTH_YEAR_REGEX = /^\d{4}-(0[1-9]|1[0-2])$/;

export function validatePositiveFiniteAmount(amount: number, label = "Amount") {
  if (!Number.isFinite(amount) || amount <= 0) {
    throw new Error(`${label} must be greater than zero.`);
  }
}

export function validateUuid(value: string | undefined | null, label = "ID"): string {
  const clean = (value || "").trim();
  if (!UUID_REGEX.test(clean)) {
    throw new Error(`Invalid ${label}: expected a valid UUID.`);
  }
  return clean;
}

export function resolveIstOrValidatedDate(dateStr?: string, enforceCutoff = true): string {
  const resolved = !dateStr ? getLocalDateString(new Date(), "Asia/Kolkata") : dateStr.trim();
  if (!ISO_DATE_REGEX.test(resolved)) {
    throw new Error("Invalid date format: expected YYYY-MM-DD.");
  }
  if (enforceCutoff && isBeforeLaunchCutoff(resolved)) {
    throw new Error("Transactions prior to January 1, 2027 are not permitted (live launch cutoff).");
  }
  return resolved;
}

export function extractRpcField(data: unknown, key: string): unknown {
  if (data && typeof data === "object" && key in (data as Record<string, unknown>)) {
    return (data as Record<string, unknown>)[key];
  }
  return data;
}

export async function safeInvalidateCaches(
  userId: string,
  domains: Parameters<typeof invalidateUserCaches>[1],
  opts?: { monthPrefix?: string }
) {
  try {
    await invalidateUserCaches(userId, domains, opts);
  } catch {
    // Non-fatal in minimal test/CLI environments without Redis
  }
}

export async function verifyOwnedAccount(
  db: SupabaseClient<Database>,
  userId: string,
  accountId: string,
  label = "accountId"
): Promise<void> {
  const cleanId = validateUuid(accountId, label);
  const { data, error } = await db
    .from("accounts")
    .select("id")
    .eq("id", cleanId)
    .eq("user_id", userId)
    .maybeSingle();

  if (error) {
    throw new Error(`Failed to verify ${label}: ${error.message}`);
  }
  if (!data) {
    throw new Error(`Referenced ${label} (${cleanId}) was not found in your workspace.`);
  }
}

export async function resolveAccountIdOrName(
  db: SupabaseClient<Database>,
  userId: string,
  opts: { accountId?: string | null; accountName?: string | null; required?: boolean; label?: string }
): Promise<string | null> {
  const label = opts.label || "account";
  const explicitId = opts.accountId?.trim();
  if (explicitId) {
    return explicitId;
  }

  const nameQuery = opts.accountName?.trim();
  if (!nameQuery) {
    if (opts.required !== false) {
      throw new Error(`Either ${label}Id or ${label}Name is required.`);
    }
    return null;
  }

  const { data, error } = await db
    .from("accounts")
    .select("id, name, type, last_four, balance, is_active, archived_at")
    .eq("user_id", userId);

  if (error) {
    throw new Error(`Failed to look up ${label} by name: ${error.message}`);
  }

  const activeAccounts = (data || []).filter((a) => a.is_active !== false && !a.archived_at);
  const needle = nameQuery.toLowerCase();

  const exactMatches = activeAccounts.filter(
    (a) =>
      String(a.name || "").trim().toLowerCase() === needle ||
      (a.last_four && String(a.last_four).toLowerCase() === needle)
  );
  if (exactMatches.length === 1) {
    return String(exactMatches[0].id);
  }

  const partialMatches = activeAccounts.filter((a) => {
    const nm = String(a.name || "").toLowerCase();
    const l4 = String(a.last_four || "").toLowerCase();
    return nm.includes(needle) || (needle.length >= 3 && l4.includes(needle));
  });

  if (partialMatches.length === 1) {
    return String(partialMatches[0].id);
  }

  if (partialMatches.length > 1) {
    const list = partialMatches
      .map((a) => `${a.name} (${a.type}${a.last_four ? ` ••${a.last_four}` : ""}) [${a.id}]`)
      .join(", ");
    throw new Error(`Multiple accounts match "${nameQuery}": ${list}. Please specify the exact accountId.`);
  }

  const available = activeAccounts
    .map((a) => `${a.name} (${a.type}${a.last_four ? ` ••${a.last_four}` : ""}) [${a.id}]`)
    .join(", ");
  throw new Error(
    `No active account matching "${nameQuery}" was found.${available ? ` Available accounts: ${available}` : ""}`
  );
}
