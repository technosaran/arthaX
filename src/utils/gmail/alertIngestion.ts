import { supabaseAdmin } from "@/utils/supabase/admin";
import { logger } from "@/utils/logger";
import { hasConflictingMerchantSignals } from "@/utils/canonicalLedgerSync";
import { normalizeCategoryName } from "@/utils/budgetUtils";
import { validateMonetaryAmount } from "@/utils/money";
import { normalizeBankName } from "@/utils/gmailHelpers";
import { enrichAmbiguousTransactions } from "@/utils/statementEnricher";
import { isBeforeLaunchCutoff } from "@/utils/launchCutoff";
import type { CachedGmailAccount, GmailTransactionPayload } from "@/utils/gmail/types";

export async function ingestBankAlertTransactionsFromGmail(params: {
  userId: string;
  pyAlertTransactions: GmailTransactionPayload[];
  getOrLoadUserAccounts: () => Promise<CachedGmailAccount[]>;
}): Promise<{
  alertTransactionsImported: number;
  importedCount: number;
  duplicatesSkipped: number;
}> {
  const { userId, pyAlertTransactions, getOrLoadUserAccounts } = params;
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

      const targetAccountId = resolveAlertAccountId(tx);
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

  return { alertTransactionsImported, importedCount, duplicatesSkipped };
}
