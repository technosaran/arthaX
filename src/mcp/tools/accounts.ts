/**
 * Accounts Tool for arthaX MCP Server
 * Lists active and archived bank accounts, credit cards, and cash wallets.
 */

import type { SupabaseClient } from "@supabase/supabase-js";
import type { Database } from "../../types/database.types";
import { addMoney, subMoney } from "../../utils/money";

export async function handleListAccounts(
  db: SupabaseClient<Database>,
  userId: string,
  includeArchived: boolean = false
) {
  let query = db
    .from("accounts")
    .select("id, name, type, classification, balance, currency, is_active, last_four, archived_at, created_at")
    .eq("user_id", userId);

  if (!includeArchived) {
    query = query.is("archived_at", null);
  }

  const { data, error } = await query;
  if (error) throw new Error(`Failed to list accounts: ${error.message}`);

  const visibleRows = includeArchived
    ? data || []
    : (data || []).filter((acc) => acc.is_active !== false);

  const accounts = visibleRows.map((acc) => ({
    id: acc.id,
    name: acc.name,
    type: acc.type,
    classification: acc.classification,
    balance: Number(acc.balance),
    currency: acc.currency,
    isActive: acc.is_active,
    lastFour: acc.last_four,
    archivedAt: acc.archived_at,
  }));

  const isLiability = (a: { classification?: string | null; type?: string | null }) =>
    a.classification === "liability" || /credit|loan/i.test(a.type || "");

  let totalAssets = 0;
  let totalLiabilities = 0;
  for (const a of accounts) {
    if (isLiability(a)) {
      totalLiabilities = addMoney(totalLiabilities, Math.abs(a.balance));
    } else {
      totalAssets = addMoney(totalAssets, a.balance);
    }
  }

  return {
    accounts,
    totalAccounts: accounts.length,
    summary: {
      totalAssets,
      totalLiabilities,
      netCash: subMoney(totalAssets, totalLiabilities),
    },
  };
}
