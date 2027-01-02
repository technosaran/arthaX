import { supabaseAdmin } from "@/utils/supabase/admin";
import { logger } from "@/utils/logger";
import { normalizeCategoryName } from "@/utils/budgetUtils";
import { validateMonetaryAmount } from "@/utils/money";
import { enrichAmbiguousTransactions } from "@/utils/statementEnricher";
import { isBeforeLaunchCutoff } from "@/utils/launchCutoff";
import {
  resolveAlertAccountMatch,
  buildAccountSpecForAlert,
  backfillUnallocatedGmailAlerts,
} from "@/utils/gmail/unallocatedBackfill";
import type { CachedGmailAccount, GmailTransactionPayload } from "@/utils/gmail/types";

const MERCHANT_STOP_TOKENS = new Set([
  "gmail", "alert", "import", "statement", "upi", "neft", "imps", "rtgs", "pos",
  "atm", "ref", "debited", "credited", "paid", "transfer", "bank", "card",
  "account", "payment", "the", "for", "and", "from", "with", "inr", "rs",
  "transaction", "purchase", "expense", "income", "via", "sent", "received",
  "p2p", "p2m", "p2a", "okicici", "okaxis", "oksbi", "okhdfcbank", "ybl", "ibl",
]);

function hasConflictingMerchantSignals(existingText: string, candidateText: string): boolean {
  const extractTokens = (raw: string): string[] =>
    (raw || "")
      .toLowerCase()
      .replace(/\[ref[^\]]*\]/gi, " ")
      .replace(/[^a-z]+/g, " ")
      .split(/\s+/)
      .filter((t) => t.length >= 3 && !MERCHANT_STOP_TOKENS.has(t));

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

export async function ingestBankAlertTransactionsFromGmail(params: {
  userId: string;
  pyAlertTransactions: GmailTransactionPayload[];
  getOrLoadUserAccounts: () => Promise<CachedGmailAccount[]>;
  appendCachedAccount?: (acc: CachedGmailAccount) => void;
}): Promise<{
  alertTransactionsImported: number;
  importedCount: number;
  duplicatesSkipped: number;
}> {
  const { userId, pyAlertTransactions, getOrLoadUserAccounts, appendCachedAccount } = params;
  let alertTransactionsImported = 0;
  let importedCount = 0;
  let duplicatesSkipped = 0;

  if (pyAlertTransactions.length === 0) {
    return { alertTransactionsImported, importedCount, duplicatesSkipped };
  }

  let enrichedAlerts: GmailTransactionPayload[] = pyAlertTransactions;
  try {
    enrichedAlerts = await enrichAmbiguousTransactions(pyAlertTransactions);
  } catch (enrichAlertErr) {
    logger.warn("Alert enrichment fallback triggered", "GmailService", { error: String(enrichAlertErr) });
  }

  const userAccounts = [...(await getOrLoadUserAccounts())];

  const resolveOrCreateAlertAccountId = async (alertTx: GmailTransactionPayload): Promise<string | null> => {
    const hints = {
      bankName: alertTx.bank_name,
      isCard: Boolean(alertTx.is_card),
      cardType: alertTx.card_type,
      channel: alertTx.channel,
      accountLastFour: alertTx.account_last_four || alertTx.account_last4,
      cardLastFour: alertTx.card_last_four || alertTx.card_last4,
    };
    const matched = resolveAlertAccountMatch(userAccounts, hints);
    if (matched) return matched;

    const spec = buildAccountSpecForAlert(hints);
    if (!spec) return null;

    try {
      const accTable = supabaseAdmin.from("accounts");
      if (!accTable || typeof accTable.insert !== "function") return null;
      const insertAttempt = accTable.insert({
        user_id: userId,
        name: spec.name,
        type: spec.type,
        classification: spec.classification,
        balance: 0,
        last_four: spec.last_four,
      });
      if (!insertAttempt || typeof insertAttempt.select !== "function") return null;
      const { data: createdAcc, error: createErr } = await insertAttempt
        .select("id, name, type, last_four, classification")
        .single();
      if (createErr || !createdAcc?.id) return null;

      const cachedAcc: CachedGmailAccount = {
        id: String(createdAcc.id),
        name: String(createdAcc.name || spec.name),
        type: String(createdAcc.type || spec.type),
        last_four: (createdAcc.last_four as string | null | undefined) ?? spec.last_four,
        classification: (createdAcc.classification as string | null | undefined) ?? spec.classification,
      };
      userAccounts.push(cachedAcc);
      appendCachedAccount?.(cachedAcc);
      return cachedAcc.id;
    } catch {
      return null;
    }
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
    type DateFilterQuery<Q> = Q & {
      gte?: (col: string, val: string) => Q & { lte: (col: string, val: string) => Q };
    };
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

  const processedAlertMessages = new Map<
    string,
    { bankName: string; subject: string; emailMeta: Record<string, unknown> }
  >();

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

      const targetAccountId = await resolveOrCreateAlertAccountId(tx);
      const dir = String(tx.direction || "DEBIT").toUpperCase() === "CREDIT" ? "CREDIT" : "DEBIT";
      const ref = String(tx.transaction_reference || "").trim().toLowerCase();
      const txPaise = Math.round(parsedAmount * 100);
      const msgId = String(tx.message_id || tx.raw_metadata?.message_id || tx.email_metadata?.message_id || "").trim();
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
      const matchingDupExpense =
        dir === "DEBIT"
          ? existingExpensesWindow.find((row) => {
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
          : undefined;
      const matchingDupIncome =
        dir === "CREDIT"
          ? existingIncomeWindow.find((row) => {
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
            })
          : undefined;
      const isDup = Boolean(matchingDupExpense || matchingDupIncome);

      if (isDup) {
        const dupRow = matchingDupExpense || matchingDupIncome;
        if (dupRow?.id && !dupRow.account_id && targetAccountId) {
          const tblName = dir === "DEBIT" ? "expenses" : "income";
          const tbl = supabaseAdmin.from(tblName);
          if (tbl && typeof tbl.update === "function") {
            await tbl.update({ account_id: targetAccountId }).eq("id", dupRow.id).eq("user_id", userId);
            dupRow.account_id = targetAccountId;
          }
        }
        duplicatesSkipped += 1;
        if (msgId) {
          processedAlertMessages.set(msgId, { bankName, subject: alertSubject, emailMeta: alertMeta });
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
          existingExpensesWindow.push({ amount: parsedAmount, expense_date: txDate, account_id: targetAccountId, notes });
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
          existingIncomeWindow.push({ amount: parsedAmount, received_date: txDate, account_id: targetAccountId, notes });
        }
      }

      if (insertedOk) {
        importedCount += 1;
        alertTransactionsImported += 1;
        if (msgId) {
          processedAlertMessages.set(msgId, { bankName, subject: alertSubject, emailMeta: alertMeta });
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

  await backfillUnallocatedGmailAlerts({ userId, accounts: userAccounts });

  return { alertTransactionsImported, importedCount, duplicatesSkipped };
}
