import { supabaseAdmin } from "@/utils/supabase/admin";

export interface OptimisticWriteResult {
  conflict: boolean;
  error: { message?: string } | null;
}

/**
 * Executes a Supabase `.update(...)` or `.delete(...)` query that appends
 * `.select("id")` and `.maybeSingle()` when available, handling mocked test
 * query builders that resolve directly without `.maybeSingle()`.
 */
export async function executeOptimisticHoldingWrite(
  queryBuilder: unknown
): Promise<OptimisticWriteResult> {
  const withSelect = (queryBuilder as { select: (cols: string) => unknown }).select("id");
  if (typeof (withSelect as { maybeSingle?: unknown }).maybeSingle === "function") {
    const { data, error } = await (
      withSelect as {
        maybeSingle: () => Promise<{ data: unknown; error: { message?: string } | null }>;
      }
    ).maybeSingle();
    return {
      conflict: !error && !data,
      error: error ?? null,
    };
  }

  const { error } = (await withSelect) as { error: { message?: string } | null };
  return {
    conflict: false,
    error: error ?? null,
  };
}

/**
 * Compensating rollback helper for ledger rows when an optimistic holding update conflicts or fails.
 */
export async function rollbackTransactionRow(
  table: "bullion_transactions" | "bond_transactions" | "stock_transactions" | "mutual_fund_transactions",
  txId: string,
  userId: string
): Promise<void> {
  const { error } = await supabaseAdmin.from(table).delete().eq("id", txId).eq("user_id", userId);
  if (error) {
    console.error(`[OptimisticWrite] Compensating rollback delete failed for ${table}/${txId}:`, error.message);
  }
}
