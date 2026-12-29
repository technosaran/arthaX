import { supabaseAdmin } from "@/utils/supabase/admin";
import { toCents } from "@/utils/money";
import { isMissingRelationError, isMissingRpcError } from "@/utils/supabaseErrors";
import { logger } from "@/utils/logger";
import { getLocalDateString } from "@/utils/monthUtils";

export interface LedgerPostingInput {
  accountCode: string;
  direction: "DEBIT" | "CREDIT";
  amountPaise: number;
  memo?: string;
}

export interface PostDoubleEntryParams {
  userId: string;
  entryDate: string;
  description: string;
  entryType?: "ORIGINAL" | "REVERSAL" | "ADJUSTMENT";
  sourceTable: string;
  sourceId: string;
  reversesJournalId?: string | null;
  idempotencyKey?: string;
  currency?: string;
  metadata?: Record<string, unknown>;
  postings: LedgerPostingInput[];
  db?: unknown;
}

interface UntypedTableClient {
  from: (table: string) => {
    select: (cols: string) => {
      eq: (col: string, val: unknown) => {
        eq?: (col2: string, val2: unknown) => unknown;
        in?: (col2: string, vals: unknown[]) => unknown;
        order?: (col2: string, opts: { ascending: boolean }) => unknown;
        limit?: (n: number) => unknown;
        maybeSingle?: () => Promise<{ data: Record<string, unknown> | null; error: { code?: string; message?: string } | null }>;
      };
    };
    upsert: (
      rows: Array<Record<string, unknown>>,
      opts?: { onConflict?: string; ignoreDuplicates?: boolean }
    ) => Promise<{ error: { code?: string; message?: string } | null }>;
  };
  rpc: (
    fn: string,
    args: Record<string, unknown>
  ) => Promise<{ data: unknown; error: { code?: string; message?: string } | null }>;
}

function getUntypedDb(dbOverride?: unknown): UntypedTableClient | null {
  const isTest = process.env.NODE_ENV === "test" || Boolean(process.env.VITEST);
  if (dbOverride !== undefined) {
    const candidate = dbOverride as { from?: unknown; rpc?: unknown } | null;
    if (!candidate || typeof candidate.from !== "function" || typeof candidate.rpc !== "function") {
      return null;
    }
    return candidate as UntypedTableClient;
  }
  if (isTest && process.env.ALLOW_TEST_LEDGER_NETWORK !== "1") {
    return null;
  }
  if (
    !supabaseAdmin ||
    typeof (supabaseAdmin as unknown as { from?: unknown }).from !== "function" ||
    typeof (supabaseAdmin as unknown as { rpc?: unknown }).rpc !== "function"
  ) {
    return null;
  }
  return supabaseAdmin as unknown as UntypedTableClient;
}

export function accountLedgerCode(accountId?: string | null, isLiability = false): string {
  if (!accountId) return isLiability ? "2000_LIABILITY" : "1000_CASH";
  return `${isLiability ? "LIAB" : "ASSET"}:${accountId}`;
}

async function ensureLedgerAccountsExist(
  userId: string,
  accountCodes: string[],
  currency = "INR",
  dbOverride?: unknown
): Promise<{ ok: boolean; schemaMissing?: boolean }> {
  const db = getUntypedDb(dbOverride);
  if (!db) return { ok: false, schemaMissing: true };

  const uniqueCodes = Array.from(new Set(accountCodes.filter(Boolean)));
  const rows: Array<Record<string, unknown>> = [];

  for (const code of uniqueCodes) {
    if (code === "1000_CASH") {
      rows.push({
        user_id: userId,
        account_code: code,
        name: "Liquid Cash & Bank Pool",
        account_type: "ASSET",
        normal_balance: "DEBIT",
        currency,
        is_system: true,
      });
    } else if (code === "2000_LIABILITY") {
      rows.push({
        user_id: userId,
        account_code: code,
        name: "General Liabilities",
        account_type: "LIABILITY",
        normal_balance: "CREDIT",
        currency,
        is_system: true,
      });
    } else if (code === "3000_EQUITY") {
      rows.push({
        user_id: userId,
        account_code: code,
        name: "Opening Balance & Adjustments Equity",
        account_type: "EQUITY",
        normal_balance: "CREDIT",
        currency,
        is_system: true,
      });
    } else if (code === "4000_INCOME") {
      rows.push({
        user_id: userId,
        account_code: code,
        name: "Income & Revenue",
        account_type: "INCOME",
        normal_balance: "CREDIT",
        currency,
        is_system: true,
      });
    } else if (code === "5000_EXPENSE") {
      rows.push({
        user_id: userId,
        account_code: code,
        name: "Expenses",
        account_type: "EXPENSE",
        normal_balance: "DEBIT",
        currency,
        is_system: true,
      });
    } else if (code.startsWith("ASSET:") || code.startsWith("LIAB:")) {
      const isLiab = code.startsWith("LIAB:");
      const linkedId = code.slice(code.indexOf(":") + 1);
      let displayName = isLiab ? `Liability (${linkedId.slice(0, 8)})` : `Account (${linkedId.slice(0, 8)})`;
      try {
        const res = await db
          .from("accounts")
          .select("name")
          .eq("id", linkedId)
          .eq?.("user_id", userId);
        const accRes =
          res && typeof (res as { maybeSingle?: () => Promise<unknown> }).maybeSingle === "function"
            ? ((await (res as { maybeSingle: () => Promise<{ data?: { name?: string } | null }> }).maybeSingle()) as {
                data?: { name?: string } | null;
              })
            : null;
        if (accRes?.data?.name) displayName = String(accRes.data.name);
      } catch {
        // Optional display name enrichment
      }
      rows.push({
        user_id: userId,
        account_code: code,
        name: displayName,
        account_type: isLiab ? "LIABILITY" : "ASSET",
        normal_balance: isLiab ? "CREDIT" : "DEBIT",
        currency,
        linked_account_id: linkedId,
        is_system: false,
      });
    }
  }

  if (rows.length === 0) return { ok: true };

  try {
    const { error } = await db
      .from("ledger_accounts")
      .upsert(rows, { onConflict: "user_id,account_code", ignoreDuplicates: true });

    if (error) {
      if (isMissingRelationError(error)) return { ok: false, schemaMissing: true };
      logger.warn("Failed ensuring ledger_accounts rows", "LedgerJournal", { userId, error: error.message });
      return { ok: false };
    }
  } catch {
    return { ok: false };
  }

  return { ok: true };
}

async function isAccountLiability(
  userId: string,
  accountId?: string | null,
  dbOverride?: unknown
): Promise<boolean> {
  if (!accountId) return false;
  const db = getUntypedDb(dbOverride);
  if (!db) return false;
  try {
    const res = db
      .from("accounts")
      .select("classification, type")
      .eq("id", accountId)
      .eq?.("user_id", userId);
    const accRes =
      res && typeof (res as { maybeSingle?: () => Promise<unknown> }).maybeSingle === "function"
        ? ((await (res as {
            maybeSingle: () => Promise<{ data?: { classification?: string; type?: string } | null }>;
          }).maybeSingle()) as { data?: { classification?: string; type?: string } | null })
        : null;
    const data = accRes?.data;
    if (!data) return false;
    const cls = String(data.classification || "").toLowerCase();
    const typ = String(data.type || "").toLowerCase();
    return cls === "liability" || (cls !== "asset" && /credit|loan|borrow/.test(typ));
  } catch {
    return false;
  }
}

export async function postBalancedLedgerJournal(
  params: PostDoubleEntryParams
): Promise<{ posted: boolean; journalId?: string; skippedReason?: string }> {
  const debitSum = params.postings
    .filter((p) => p.direction === "DEBIT")
    .reduce((acc, p) => acc + Math.trunc(p.amountPaise), 0);
  const creditSum = params.postings
    .filter((p) => p.direction === "CREDIT")
    .reduce((acc, p) => acc + Math.trunc(p.amountPaise), 0);

  if (params.postings.length < 2 || debitSum <= 0 || debitSum !== creditSum) {
    return { posted: false, skippedReason: "UNBALANCED_POSTINGS" };
  }

  const db = getUntypedDb(params.db);
  if (!db) return { posted: false, skippedReason: "DB_UNAVAILABLE" };

  const currency = (params.currency || "INR").toUpperCase();
  const ensured = await ensureLedgerAccountsExist(
    params.userId,
    params.postings.map((p) => p.accountCode),
    currency,
    params.db
  );
  if (!ensured.ok) {
    return { posted: false, skippedReason: ensured.schemaMissing ? "SCHEMA_NOT_APPLIED" : "ACCOUNT_ENSURE_FAILED" };
  }

  const postingsJson = params.postings.map((p) => ({
    account_code: p.accountCode,
    direction: p.direction,
    amount_paise: Math.trunc(p.amountPaise),
    memo: p.memo ?? null,
  }));

  const { data, error } = await db.rpc("fn_post_ledger_journal", {
    p_user_id: params.userId,
    p_entry_date: params.entryDate,
    p_description: params.description,
    p_entry_type: params.entryType || "ORIGINAL",
    p_source_table: params.sourceTable,
    p_source_id: params.sourceId,
    p_reverses_journal_id: params.reversesJournalId ?? null,
    p_idempotency_key: params.idempotencyKey ?? null,
    p_currency: currency,
    p_metadata: params.metadata ?? {},
    p_postings: postingsJson,
  });

  if (error) {
    if (isMissingRpcError(error) || isMissingRelationError(error)) {
      return { posted: false, skippedReason: "SCHEMA_NOT_APPLIED" };
    }
    logger.warn("fn_post_ledger_journal failed (non-blocking)", "LedgerJournal", {
      userId: params.userId,
      sourceTable: params.sourceTable,
      sourceId: params.sourceId,
      error: error.message,
    });
    return { posted: false, skippedReason: error.message || "RPC_ERROR" };
  }

  return { posted: true, journalId: typeof data === "string" ? data : undefined };
}

export async function postExpenseJournal(params: {
  userId: string;
  expenseId: string;
  accountId?: string | null;
  amount: number | string;
  date: string;
  title: string;
  category: string;
  entryType?: "ORIGINAL" | "ADJUSTMENT";
  idempotencySuffix?: string;
  db?: unknown;
}) {
  const amountPaise = Math.abs(toCents(params.amount));
  if (amountPaise <= 0 || !params.expenseId) return { posted: false, skippedReason: "INVALID_AMOUNT" };
  const isLiab = await isAccountLiability(params.userId, params.accountId, params.db);
  const payCode = accountLedgerCode(params.accountId, isLiab);

  return postBalancedLedgerJournal({
    userId: params.userId,
    entryDate: params.date.slice(0, 10),
    description: `${params.title} (${params.category})`,
    entryType: params.entryType || "ORIGINAL",
    sourceTable: "expenses",
    sourceId: params.expenseId,
    idempotencyKey: `exp:${params.expenseId}:${params.idempotencySuffix || "orig"}`,
    metadata: { category: params.category },
    db: params.db,
    postings: [
      { accountCode: "5000_EXPENSE", direction: "DEBIT", amountPaise, memo: params.category },
      { accountCode: payCode, direction: "CREDIT", amountPaise, memo: params.title },
    ],
  });
}

export async function postIncomeJournal(params: {
  userId: string;
  incomeId: string;
  accountId?: string | null;
  amount: number | string;
  date: string;
  title: string;
  category: string;
  entryType?: "ORIGINAL" | "ADJUSTMENT";
  idempotencySuffix?: string;
  db?: unknown;
}) {
  const amountPaise = Math.abs(toCents(params.amount));
  if (amountPaise <= 0 || !params.incomeId) return { posted: false, skippedReason: "INVALID_AMOUNT" };
  const isLiab = await isAccountLiability(params.userId, params.accountId, params.db);
  const recvCode = accountLedgerCode(params.accountId, isLiab);

  return postBalancedLedgerJournal({
    userId: params.userId,
    entryDate: params.date.slice(0, 10),
    description: `${params.title} (${params.category})`,
    entryType: params.entryType || "ORIGINAL",
    sourceTable: "income",
    sourceId: params.incomeId,
    idempotencyKey: `inc:${params.incomeId}:${params.idempotencySuffix || "orig"}`,
    metadata: { category: params.category },
    db: params.db,
    postings: [
      { accountCode: recvCode, direction: "DEBIT", amountPaise, memo: params.title },
      { accountCode: "4000_INCOME", direction: "CREDIT", amountPaise, memo: params.category },
    ],
  });
}

export async function postTransferJournal(params: {
  userId: string;
  transferId: string;
  fromAccountId: string;
  toAccountId: string;
  amount: number | string;
  date: string;
  notes?: string | null;
  db?: unknown;
}) {
  const amountPaise = Math.abs(toCents(params.amount));
  if (amountPaise <= 0 || !params.transferId) return { posted: false, skippedReason: "INVALID_AMOUNT" };
  const [fromLiab, toLiab] = await Promise.all([
    isAccountLiability(params.userId, params.fromAccountId, params.db),
    isAccountLiability(params.userId, params.toAccountId, params.db),
  ]);

  return postBalancedLedgerJournal({
    userId: params.userId,
    entryDate: params.date.slice(0, 10),
    description: params.notes || "Internal Account Transfer",
    entryType: "ORIGINAL",
    sourceTable: "transfers",
    sourceId: params.transferId,
    idempotencyKey: `trf:${params.transferId}:orig`,
    db: params.db,
    postings: [
      { accountCode: accountLedgerCode(params.toAccountId, toLiab), direction: "DEBIT", amountPaise, memo: "Transfer In" },
      { accountCode: accountLedgerCode(params.fromAccountId, fromLiab), direction: "CREDIT", amountPaise, memo: "Transfer Out" },
    ],
  });
}

export async function postReversalJournalForSource(params: {
  userId: string;
  sourceTable: string;
  sourceId: string;
  reversalDate: string;
  reason: string;
  idempotencySuffix?: string;
  db?: unknown;
}): Promise<{ posted: boolean; journalId?: string; skippedReason?: string }> {
  try {
    const rawAdmin = getUntypedDb(params.db) as unknown as {
      from?: (t: string) => {
        select: (c: string) => {
          eq: (c: string, v: unknown) => {
            eq: (c: string, v: unknown) => {
              eq: (c: string, v: unknown) => {
                order: (c: string, o: { ascending: boolean }) => {
                  limit: (n: number) => Promise<{ data: Array<Record<string, unknown>> | null; error: { code?: string; message?: string } | null }>;
                };
              };
            };
          };
        };
      };
    } | null;
    if (!rawAdmin || typeof rawAdmin.from !== "function") {
      return { posted: false, skippedReason: "DB_UNAVAILABLE" };
    }

    const { data: journals, error: jErr } = await rawAdmin
      .from("ledger_journals")
      .select("id, description, currency")
      .eq("user_id", params.userId)
      .eq("source_table", params.sourceTable)
      .eq("source_id", params.sourceId)
      .order("created_at", { ascending: false })
      .limit(1);

    if (jErr) {
      return { posted: false, skippedReason: isMissingRelationError(jErr) ? "SCHEMA_NOT_APPLIED" : jErr.message };
    }
    const orig = journals?.[0];
    if (!orig?.id) return { posted: false, skippedReason: "NO_PRIOR_JOURNAL" };

    const { data: postings, error: pErr } = await (rawAdmin as unknown as {
      from: (t: string) => {
        select: (c: string) => {
          eq: (c: string, v: unknown) => {
            eq: (c: string, v: unknown) => Promise<{
              data: Array<{ direction: string; amount_paise: number; memo?: string | null; ledger_account?: { account_code?: string } | null }> | null;
              error: { message?: string } | null;
            }>;
          };
        };
      };
    })
      .from("ledger_postings")
      .select("direction, amount_paise, memo, ledger_account:ledger_accounts(account_code)")
      .eq("user_id", params.userId)
      .eq("journal_id", String(orig.id));

    if (pErr || !Array.isArray(postings) || postings.length < 2) {
      return { posted: false, skippedReason: "POSTINGS_UNAVAILABLE" };
    }

    const inverted: LedgerPostingInput[] = postings
      .filter((p) => p.ledger_account?.account_code && Number(p.amount_paise) > 0)
      .map((p) => ({
        accountCode: String(p.ledger_account!.account_code),
        direction: p.direction === "DEBIT" ? "CREDIT" : "DEBIT",
        amountPaise: Number(p.amount_paise),
        memo: `Reversal: ${p.memo || params.reason}`,
      }));

    if (inverted.length < 2) return { posted: false, skippedReason: "POSTINGS_INCOMPLETE" };

    return postBalancedLedgerJournal({
      userId: params.userId,
      entryDate: params.reversalDate.slice(0, 10),
      description: `Reversal (${params.reason}): ${String(orig.description || params.sourceTable)}`,
      entryType: "REVERSAL",
      sourceTable: params.sourceTable,
      sourceId: params.sourceId,
      reversesJournalId: String(orig.id),
      idempotencyKey: `rev:${params.sourceTable}:${params.sourceId}:${params.idempotencySuffix || String(orig.id)}`,
      currency: String(orig.currency || "INR"),
      db: params.db,
      postings: inverted,
    });
  } catch (err) {
    logger.warn("postReversalJournalForSource failed", "LedgerJournal", {
      error: err instanceof Error ? err.message : String(err),
    });
    return { posted: false, skippedReason: "UNEXPECTED_ERROR" };
  }
}

export async function syncCashflowShortageNotifications(params: {
  userId: string;
  horizons?: Array<{ horizon_days?: number; projected_cash_balance?: number; status?: string }>;
  shortfallWarnings?: string[];
  currency?: string;
}): Promise<{ emitted: number }> {
  try {
    const warnings = params.shortfallWarnings || [];
    const horizons = params.horizons || [];
    if (warnings.length === 0 && !horizons.some((h) => h.status === "DEFICIT" || h.status === "TIGHT")) {
      return { emitted: 0 };
    }
    const todayIso = getLocalDateString(new Date(), "Asia/Kolkata");
    const currentMonth = todayIso.slice(0, 7);
    const currency = (params.currency || "INR").toUpperCase();
    const rows: Array<Record<string, unknown>> = [];

    for (const h of horizons) {
      const days = Number(h.horizon_days || 0);
      const bal = Number(h.projected_cash_balance ?? 0);
      const st = String(h.status || "");
      if (days > 0 && (st === "DEFICIT" || st === "TIGHT")) {
        rows.push({
          user_id: params.userId,
          category: "SYSTEM",
          severity: st === "DEFICIT" ? "CRITICAL" : "WARNING",
          title: `${days}-Day Cash Flow ${st === "DEFICIT" ? "Shortage Alert" : "Tight Liquidity"}`,
          message:
            st === "DEFICIT"
              ? `Projected ${days}-day cash balance turns negative (${bal.toLocaleString("en-IN")} ${currency}). Review upcoming EMIs and bills.`
              : `Projected ${days}-day cash buffer (${bal.toLocaleString("en-IN")} ${currency}) is tight relative to scheduled obligations.`,
          dedup_key: `cashflow_shortage:${days}d:${st.toLowerCase()}:${currentMonth}`,
          action_tab: "dashboard",
          source_entity_type: "cashflow_forecast",
        });
      }
    }

    if (rows.length === 0 && warnings.length > 0) {
      rows.push({
        user_id: params.userId,
        category: "SYSTEM",
        severity: "WARNING",
        title: "Projected Cash Flow Shortage",
        message: warnings[0],
        dedup_key: `cashflow_shortage:summary:${currentMonth}`,
        action_tab: "dashboard",
        source_entity_type: "cashflow_forecast",
      });
    }

    if (rows.length === 0) return { emitted: 0 };

    const { error } = await supabaseAdmin
      .from("in_app_notifications")
      .upsert(rows as never, { onConflict: "user_id,dedup_key", ignoreDuplicates: true });

    if (error && !isMissingRelationError(error)) {
      logger.warn("Cashflow shortage notification upsert failed", "LedgerJournal", { error: error.message });
      return { emitted: 0 };
    }
    return { emitted: error ? 0 : rows.length };
  } catch {
    return { emitted: 0 };
  }
}
