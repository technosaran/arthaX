import type { SupabaseClient } from "@supabase/supabase-js";
import { normalizeCategoryName } from "@/utils/budgetUtils";
import { extractFamilyMemberIdFromTags } from "@/utils/familyMatcher";

export interface CanonicalLedgerRowInput {
  amount: number;
  category?: string | null;
  transaction_date: string;
  direction: "DEBIT" | "CREDIT" | string;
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
}

export interface SyncCanonicalLedgerParams {
  supabaseAdmin: SupabaseClient;
  userId: string;
  accountId: string | null;
  canonicalRows: CanonicalLedgerRowInput[];
  dedupToCanonicalIdMap: Map<string, string>;
  notePrefix?: string;
  defaultExpenseCategory?: string;
}

export interface SyncCanonicalLedgerResult {
  resolvedCanonicalCount: number;
  insertedExpenses: number;
  insertedIncome: number;
  errors: string[];
}

const CHUNK_SIZE = 200;

function chunkArray<T>(items: T[], size: number): T[][] {
  const chunks: T[][] = [];
  for (let i = 0; i < items.length; i += size) {
    chunks.push(items.slice(i, i + size));
  }
  return chunks;
}

async function insertWithDuplicateFallback(
  supabaseAdmin: SupabaseClient,
  table: "expenses" | "income",
  rows: Array<Record<string, unknown>>,
  errors: string[]
): Promise<number> {
  if (rows.length === 0) return 0;

  let insertedCount = 0;
  for (const batch of chunkArray(rows, CHUNK_SIZE)) {
    const { error } = await supabaseAdmin.from(table).insert(batch);
    if (!error) {
      insertedCount += batch.length;
      continue;
    }

    if (error.code === "23505") {
      // Partial-unique race: fall back row-by-row so non-conflicting rows still land
      for (const row of batch) {
        const { error: singleErr } = await supabaseAdmin.from(table).insert(row);
        if (!singleErr) {
          insertedCount += 1;
        } else if (singleErr.code !== "23505") {
          errors.push(`${table} insert failed: ${singleErr.message}`);
        }
      }
    } else {
      errors.push(`${table} insert failed: ${error.message}`);
    }
  }

  return insertedCount;
}

/**
 * Synchronizes non-transfer canonical statement transactions into `expenses` and `income`.
 *
 * Uses explicit `canonical_transaction_id` existence checks + `.insert()` instead of
 * `.upsert(..., { onConflict: "user_id,canonical_transaction_id" })` because the DB enforces
 * partial unique indexes (`WHERE canonical_transaction_id IS NOT NULL`) which PostgREST's
 * ON CONFLICT clause cannot infer (PostgreSQL 42P10). Also resolves IDs for already-existing
 * `canonical_transactions` via `dedup_hash` so previously interrupted/failed syncs self-heal.
 */
export async function syncCanonicalRowsToLedger({
  supabaseAdmin,
  userId,
  accountId,
  canonicalRows,
  dedupToCanonicalIdMap,
  notePrefix = "Bank statement import",
  defaultExpenseCategory = "Other & Contingency",
}: SyncCanonicalLedgerParams): Promise<SyncCanonicalLedgerResult> {
  const errors: string[] = [];
  const resolvedMap = new Map<string, string>(dedupToCanonicalIdMap);

  const nonTransferRows = canonicalRows.filter((row) => !row.is_transfer);
  if (nonTransferRows.length === 0) {
    return { resolvedCanonicalCount: 0, insertedExpenses: 0, insertedIncome: 0, errors };
  }

  // Backfill canonical IDs for any rows that already existed in canonical_transactions
  const missingHashes = nonTransferRows
    .map((r) => r.dedup_hash)
    .filter((hash) => Boolean(hash) && !resolvedMap.has(hash));

  if (missingHashes.length > 0) {
    for (const hashBatch of chunkArray(Array.from(new Set(missingHashes)), CHUNK_SIZE)) {
      const { data: existingCanonical, error: lookupErr } = await supabaseAdmin
        .from("canonical_transactions")
        .select("id, dedup_hash")
        .eq("user_id", userId)
        .in("dedup_hash", hashBatch);

      if (lookupErr) {
        errors.push(`canonical lookup failed: ${lookupErr.message}`);
        continue;
      }

      for (const rec of (existingCanonical || []) as Array<{ id: string; dedup_hash: string }>) {
        if (rec.id && rec.dedup_hash) {
          resolvedMap.set(rec.dedup_hash, rec.id);
        }
      }
    }
  }

  const candidateExpenseRows: Array<Record<string, unknown>> = [];
  const candidateIncomeRows: Array<Record<string, unknown>> = [];
  const expenseCanonicalIds: string[] = [];
  const incomeCanonicalIds: string[] = [];

  for (const row of nonTransferRows) {
    const canonicalId = resolvedMap.get(row.dedup_hash);
    if (!canonicalId) continue;

    const dir = String(row.direction || "").toUpperCase();
    const baseTags = new Set<string>(["statement_import", "verified"]);
    if (Array.isArray(row.tags)) {
      for (const t of row.tags) {
        if (typeof t === "string" && t.trim()) baseTags.add(t.trim());
      }
    }

    if (dir === "DEBIT") {
      const resolvedCategory = row.category
        ? normalizeCategoryName(row.category)
        : defaultExpenseCategory;
      const isFamilyDebit =
        resolvedCategory === "Family & Child Care" ||
        String(row.counterparty_type || "").toUpperCase() === "FAMILY_MEMBER" ||
        baseTags.has("family") ||
        baseTags.has("family_support");

      if (isFamilyDebit) {
        baseTags.add("family");
        baseTags.add("family_support");
        if (row.matched_family_member_id && String(row.matched_family_member_id).trim()) {
          baseTags.add(`family_member:${String(row.matched_family_member_id).trim()}`);
        }
      }

      const memberDisplayName = (row.matched_family_member_name || row.counterparty_name || "").trim();
      const rawTitle = row.merchant_name || row.counterparty_name || row.normalized_narration || "Bank Debit";
      const finalTitle =
        isFamilyDebit && memberDisplayName && !rawTitle.toLowerCase().startsWith("money sent to ")
          ? `Money sent to ${memberDisplayName}`
          : rawTitle;

      expenseCanonicalIds.push(canonicalId);
      candidateExpenseRows.push({
        user_id: userId,
        account_id: accountId,
        amount: row.amount,
        category: resolvedCategory,
        expense_date: row.transaction_date,
        title: finalTitle,
        notes: `${notePrefix}: ${row.original_narration || row.normalized_narration || ""}`,
        tags: Array.from(baseTags),
        canonical_transaction_id: canonicalId,
      });
    } else if (dir === "CREDIT") {
      const resolvedCategory =
        row.category && String(row.category).trim() ? String(row.category).trim() : "Other Income";
      const isRecurringIncome = /^(salary|payroll|rental|rent)$/i.test(resolvedCategory);
      incomeCanonicalIds.push(canonicalId);
      candidateIncomeRows.push({
        user_id: userId,
        account_id: accountId,
        amount: row.amount,
        category: resolvedCategory,
        frequency: isRecurringIncome ? "Monthly" : "One-time",
        received_date: row.transaction_date,
        title: row.counterparty_name || row.normalized_narration || "Bank Credit",
        notes: `${notePrefix}: ${row.original_narration || row.normalized_narration || ""}`,
        tags: Array.from(baseTags),
        canonical_transaction_id: canonicalId,
      });
    }
  }

  const existingExpenseIds = new Set<string>();
  for (const idBatch of chunkArray(Array.from(new Set(expenseCanonicalIds)), CHUNK_SIZE)) {
    const { data, error } = await supabaseAdmin
      .from("expenses")
      .select("canonical_transaction_id")
      .eq("user_id", userId)
      .in("canonical_transaction_id", idBatch);

    if (error) {
      errors.push(`expenses lookup failed: ${error.message}`);
    } else {
      for (const r of (data || []) as Array<{ canonical_transaction_id: string | null }>) {
        if (r.canonical_transaction_id) existingExpenseIds.add(r.canonical_transaction_id);
      }
    }
  }

  const existingIncomeIds = new Set<string>();
  for (const idBatch of chunkArray(Array.from(new Set(incomeCanonicalIds)), CHUNK_SIZE)) {
    const { data, error } = await supabaseAdmin
      .from("income")
      .select("canonical_transaction_id")
      .eq("user_id", userId)
      .in("canonical_transaction_id", idBatch);

    if (error) {
      errors.push(`income lookup failed: ${error.message}`);
    } else {
      for (const r of (data || []) as Array<{ canonical_transaction_id: string | null }>) {
        if (r.canonical_transaction_id) existingIncomeIds.add(r.canonical_transaction_id);
      }
    }
  }

  const missingExpenses = candidateExpenseRows.filter(
    (r) => !existingExpenseIds.has(String(r.canonical_transaction_id))
  );
  const missingIncome = candidateIncomeRows.filter(
    (r) => !existingIncomeIds.has(String(r.canonical_transaction_id))
  );

  const [insertedExpenses, insertedIncome] = await Promise.all([
    insertWithDuplicateFallback(supabaseAdmin, "expenses", missingExpenses, errors),
    insertWithDuplicateFallback(supabaseAdmin, "income", missingIncome, errors),
  ]);

  return {
    resolvedCanonicalCount: expenseCanonicalIds.length + incomeCanonicalIds.length,
    insertedExpenses,
    insertedIncome,
    errors,
  };
}

/**
 * Removes redundant unlinked manual/Telegram/Siri expense rows (`canonical_transaction_id IS NULL`)
 * that duplicate an imported bank statement DEBIT row (matched strictly by exact amount +
 * UTR/RRN reference or exact amount + date + account + family_member:<id> tag).
 */
export function hasConflictingMerchantSignals(existingText: string, candidateText: string): boolean {
  const STOP_TOKENS = new Set([
    "gmail", "alert", "import", "statement", "upi", "neft", "imps", "rtgs", "pos",
    "atm", "ref", "debited", "credited", "paid", "transfer", "bank", "card",
    "account", "payment", "the", "for", "and", "from", "with", "inr", "rs",
    "transaction", "purchase", "expense", "income", "via", "sent", "received",
    "p2p", "p2m", "p2a", "okicici", "okaxis", "oksbi", "okhdfcbank", "ybl", "ibl",
  ]);
  const extractTokens = (raw: string): string[] =>
    (raw || "")
      .toLowerCase()
      .replace(/\[ref[^\]]*\]/gi, " ")
      .replace(/[^a-z]+/g, " ")
      .split(/\s+/)
      .filter((t) => t.length >= 3 && !STOP_TOKENS.has(t));

  const left = extractTokens(existingText);
  const right = extractTokens(candidateText);
  if (left.length === 0 || right.length === 0) return false;

  for (const a of left) {
    for (const b of right) {
      if (a === b || (a.length >= 4 && b.includes(a)) || (b.length >= 4 && a.includes(b))) {
        return false;
      }
    }
  }
  return true;
}

async function deduplicateUnlinkedDirectionAlerts(params: {
  supabaseAdmin: SupabaseClient;
  userId: string;
  accountId: string | null;
  table: "expenses" | "income";
  dateColumn: "expense_date" | "received_date";
  rows: Array<{
    amount: unknown;
    transaction_date: string;
    direction?: string | null;
    transaction_reference?: string | null;
    matched_family_member_id?: string | null;
    is_transfer?: boolean | null;
    merchant_name?: string | null;
    counterparty_name?: string | null;
    normalized_narration?: string | null;
    original_narration?: string | null;
  }>;
  gmailAlertOnly: boolean;
}): Promise<number> {
  const { supabaseAdmin, userId, accountId, table, dateColumn, rows, gmailAlertOnly } = params;
  if (rows.length === 0) return 0;

  const dates = rows.map((d) => d.transaction_date).sort();
  const minDate = new Date(`${dates[0]}T00:00:00Z`);
  minDate.setUTCDate(minDate.getUTCDate() - 1);
  const maxDate = new Date(`${dates[dates.length - 1]}T00:00:00Z`);
  maxDate.setUTCDate(maxDate.getUTCDate() + 1);

  const query = supabaseAdmin
    .from(table)
    .select(`id, amount, ${dateColumn}, account_id, title, notes, tags`)
    .eq("user_id", userId)
    .gte(dateColumn, minDate.toISOString().slice(0, 10))
    .lte(dateColumn, maxDate.toISOString().slice(0, 10));

  if (typeof (query as unknown as { is?: unknown }).is !== "function") {
    return 0;
  }

  const { data: unlinkedRows, error } = await query.is("canonical_transaction_id", null);
  if (error || !Array.isArray(unlinkedRows) || unlinkedRows.length === 0) {
    return 0;
  }

  const duplicateRows = new Map<string, { accountId: string | null }>();
  const consumedTxIndices = new Set<number>();
  for (const row of unlinkedRows as unknown as Array<Record<string, unknown>>) {
    const rowAmt = Math.round((Number(row.amount) || 0) * 100);
    const rowNotes = String(row.notes || "").toLowerCase();
    const rowTags = Array.isArray(row.tags) ? (row.tags as string[]) : null;
    const hasGmailAlertTag = Boolean(rowTags && rowTags.includes("gmail_alert"));
    if (gmailAlertOnly && !hasGmailAlertTag) continue;

    const rowFamId = extractFamilyMemberIdFromTags(rowTags);
    const rowDateStr = String(row[dateColumn] || "");
    const rowDateMs = rowDateStr ? Date.parse(`${rowDateStr}T00:00:00Z`) : NaN;
    const rowAccountId = typeof row.account_id === "string" && row.account_id.trim() ? row.account_id : null;

    for (let txIdx = 0; txIdx < rows.length; txIdx += 1) {
      if (consumedTxIndices.has(txIdx)) continue;
      const tx = rows[txIdx];
      const txAmt = Math.round((Number(tx.amount) || 0) * 100);
      if (rowAmt <= 0 || rowAmt !== txAmt) continue;

      const ref = (tx.transaction_reference || "").trim().toLowerCase();
      const refMatch = ref.length >= 8 && rowNotes.includes(ref);

      const merchantText = [
        tx.merchant_name,
        tx.counterparty_name,
        tx.normalized_narration,
        tx.original_narration,
      ]
        .filter((v) => typeof v === "string" && v.trim())
        .join(" ");
      const conflictMerchant = hasConflictingMerchantSignals(
        `${String(row.title || "")} ${String(row.notes || "")}`,
        merchantText
      );
      if (!refMatch && conflictMerchant) continue;

      const sameDate = rowDateStr === tx.transaction_date;
      const txDateMs = tx.transaction_date ? Date.parse(`${tx.transaction_date}T00:00:00Z`) : NaN;
      const dayDiff =
        Number.isFinite(rowDateMs) && Number.isFinite(txDateMs)
          ? Math.abs(rowDateMs - txDateMs) / 86_400_000
          : Infinity;
      const accountMatch = !rowAccountId || !accountId || rowAccountId === accountId;
      const famMatch =
        !gmailAlertOnly &&
        Boolean(tx.matched_family_member_id) &&
        rowFamId === tx.matched_family_member_id &&
        sameDate &&
        accountMatch;
      const gmailAlertMatch = hasGmailAlertTag && dayDiff <= 1 && accountMatch;

      if (refMatch || famMatch || gmailAlertMatch) {
        duplicateRows.set(String(row.id), { accountId: rowAccountId });
        consumedTxIndices.add(txIdx);
        break;
      }
    }
  }

  if (duplicateRows.size === 0) return 0;

  // If a duplicate alert was previously charged to a different account (e.g. Cash in Hand),
  // reverse its balance effect atomically before removing it. Rows on the statement's own
  // account already have their balance overwritten by the statement closing_balance.
  const crossAccountIds: string[] = [];
  const directDeleteIds: string[] = [];
  for (const [id, meta] of duplicateRows.entries()) {
    if (meta.accountId && accountId && meta.accountId !== accountId) {
      crossAccountIds.push(id);
    } else {
      directDeleteIds.push(id);
    }
  }

  let removedCount = 0;
  const rpcFn = (supabaseAdmin as unknown as { rpc?: unknown }).rpc;
  if (crossAccountIds.length > 0 && typeof rpcFn === "function") {
    const rpcName = table === "expenses" ? "fn_delete_expense_atomic" : "fn_delete_income_atomic";
    const idParam = table === "expenses" ? "p_expense_id" : "p_income_id";
    for (const id of crossAccountIds) {
      try {
        const { error: rpcErr } = await supabaseAdmin.rpc(rpcName, {
          [idParam]: id,
          p_user_id: userId,
        });
        if (!rpcErr) {
          removedCount += 1;
        } else {
          directDeleteIds.push(id);
        }
      } catch {
        directDeleteIds.push(id);
      }
    }
  } else {
    directDeleteIds.push(...crossAccountIds);
  }

  if (directDeleteIds.length > 0) {
    const { error: delErr } = await supabaseAdmin
      .from(table)
      .delete()
      .eq("user_id", userId)
      .is("canonical_transaction_id", null)
      .in("id", directDeleteIds);

    if (!delErr) {
      removedCount += directDeleteIds.length;
    }
  }

  return removedCount;
}

export async function deduplicateUnlinkedExpensesAfterStatementImport(params: {
  supabaseAdmin: SupabaseClient;
  userId: string;
  accountId: string | null;
  transactions: Array<{
    amount: unknown;
    transaction_date: string;
    direction?: string | null;
    transaction_reference?: string | null;
    matched_family_member_id?: string | null;
    merchant_name?: string | null;
    counterparty_name?: string | null;
    normalized_narration?: string | null;
    original_narration?: string | null;
    is_transfer?: boolean | null;
  }>;
}): Promise<number> {
  const { supabaseAdmin, userId, accountId, transactions } = params;
  const debits = transactions.filter(
    (t) =>
      String(t.direction || "").toUpperCase() === "DEBIT" &&
      !t.is_transfer &&
      Boolean(t.transaction_date)
  );
  const credits = transactions.filter(
    (t) =>
      String(t.direction || "").toUpperCase() === "CREDIT" &&
      !t.is_transfer &&
      Boolean(t.transaction_date)
  );
  if (debits.length === 0 && credits.length === 0) return 0;

  try {
    let removed = 0;
    if (debits.length > 0) {
      removed += await deduplicateUnlinkedDirectionAlerts({
        supabaseAdmin,
        userId,
        accountId,
        table: "expenses",
        dateColumn: "expense_date",
        rows: debits,
        gmailAlertOnly: false,
      });
    }
    if (credits.length > 0) {
      removed += await deduplicateUnlinkedDirectionAlerts({
        supabaseAdmin,
        userId,
        accountId,
        table: "income",
        dateColumn: "received_date",
        rows: credits,
        gmailAlertOnly: true,
      });
    }
    return removed;
  } catch {
    return 0;
  }
}
