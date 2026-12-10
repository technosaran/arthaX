/**
 * ArthaX Enterprise Internal Transfer Reconciliation & Ledger Synchronization Service
 * 
 * Enforces:
 * 1. Two-sided transfer matching across accounts within a 72-hour (3-day) settlement window.
 * 2. 1-to-1 uniqueness: one debit matches at most one credit, and one credit matches at most one debit.
 * 3. Evidence-based matching: uses reference IDs, UPI identifiers, and narration evidence with confidence thresholds.
 * 4. Ambiguous matches without evidence remain strictly unmatched.
 * 5. Safe atomic database operations under concurrent execution.
 * 6. Hardened authorization and input validation.
 * 7. Prevention of income and expense inflation from internal transfers.
 * 8. Cleanup of premature expense/income records if matched transfer counterpart arrives later.
 * 9. Retention of unmatched canonical transactions.
 */

import { supabaseAdmin } from "@/utils/supabase/admin";
import { logger } from "@/utils/logger";
import { validateMonetaryAmount } from "@/utils/money";

export interface TransferReconciliationResult {
  success: boolean;
  transfersReconciled: number;
  expensesCleaned: number;
  incomeCleaned: number;
  error?: string;
}

export interface SyncCanonicalToLedgerInput {
  userId: string;
  canonicalTxId?: string;
  accountId: string;
  direction: "DEBIT" | "CREDIT";
  amount: number | string;
  transactionDate: string;
  title: string;
  category?: string;
  originalNarration?: string;
  isTransfer?: boolean;
  transferToAccountId?: string;
}

const TRANSFER_KEYWORD_REGEX =
  /\b(?:TRANSFER|TRF|SWEEP|NEFT|RTGS|IMPS|SELF|OWN\s*A\/?C|TO\s*A\/?C|FROM\s*A\/?C|OWN\s+ACCOUNT|FUNDS\s+TRF)\b/i;
const STRONG_SELF_TRANSFER_REGEX =
  /\b(?:SELF\s+TRANSFER|OWN\s*A\/?C|TO\s+OWN\s+ACCOUNT|FROM\s+OWN\s+ACCOUNT|INTERNAL\s+TRANSFER|CC\s+BILL\s+PAY|CREDIT\s+CARD\s+PAYMENT|AUTOSWEEP|SWEEP\s+TRANSFER)\b/i;

/**
 * Extracts a stable transaction reference or UPI RRN/UTR token from narration.
 */
export function extractTransferReference(
  narration: string,
  explicitRef?: string | null
): string | null {
  if (explicitRef && explicitRef.trim().length >= 6) {
    return explicitRef.trim().toUpperCase();
  }
  if (!narration) return null;
  const match = narration.match(/(?:UPI|UTR|RRN|REF|IMPS)[\/:#\s-]*([0-9A-Za-z]{8,22})/i);
  if (match && match[1]) {
    return match[1].toUpperCase();
  }
  return null;
}

/**
 * Evaluates evidence and confidence between a candidate debit and credit transaction.
 * Returns { isMatch: boolean; confidence: number; reason: string }.
 */
export function evaluateTransferEvidence(
  debit: { original_narration?: string; normalized_narration?: string; transaction_reference?: string; account_id?: string },
  credit: { original_narration?: string; normalized_narration?: string; transaction_reference?: string; account_id?: string },
  accountsMap?: Map<string, { name?: string; last_four?: string }>
): { isMatch: boolean; confidence: number; reason: string } {
  const dNarr = `${debit.original_narration || ""} ${debit.normalized_narration || ""}`.toUpperCase();
  const cNarr = `${credit.original_narration || ""} ${credit.normalized_narration || ""}`.toUpperCase();

  const dRef = extractTransferReference(dNarr, debit.transaction_reference);
  const cRef = extractTransferReference(cNarr, credit.transaction_reference);

  // 1. Exact Reference Match (highest confidence)
  if (dRef && cRef && dRef === cRef) {
    return { isMatch: true, confidence: 0.99, reason: `Exact reference identifier match (${dRef})` };
  }

  // 2. Cross-account hints (e.g. debit narration contains destination account last_four or name)
  if (accountsMap && credit.account_id && debit.account_id) {
    const destAccount = accountsMap.get(credit.account_id);
    const srcAccount = accountsMap.get(debit.account_id);

    const hasBoundedLastFour = (text: string, lastFour?: string) => {
      if (!lastFour || lastFour === "0000" || !/^\d{4}$/.test(lastFour)) return false;
      const re = new RegExp(`(?:^|[^\\d])${lastFour}(?:$|[^\\d])`);
      return re.test(text);
    };
    const destHint = hasBoundedLastFour(dNarr, destAccount?.last_four);
    const srcHint = hasBoundedLastFour(cNarr, srcAccount?.last_four);

    if (destHint || srcHint) {
      return { isMatch: true, confidence: 0.95, reason: "Account identifier cross-reference evidence in narration" };
    }
  }

  const hasDKeyword = TRANSFER_KEYWORD_REGEX.test(dNarr);
  const hasCKeyword = TRANSFER_KEYWORD_REGEX.test(cNarr);

  // 3. Both legs have explicit transfer narration keywords
  if (hasDKeyword && hasCKeyword) {
    return { isMatch: true, confidence: 0.92, reason: "Dual-leg transfer narration confirmation" };
  }

  // 4. Strong single-leg self-transfer / card bill-pay evidence
  if (STRONG_SELF_TRANSFER_REGEX.test(dNarr) || STRONG_SELF_TRANSFER_REGEX.test(cNarr)) {
    return { isMatch: true, confidence: 0.85, reason: "Strong self-transfer narration confirmation" };
  }

  // 5. Ambiguous: No reference match and no transfer narration keywords
  // Coincidental amounts (e.g. two separate ₹500 purchases or unrelated bills) MUST NOT be falsely matched
  return { isMatch: false, confidence: 0.0, reason: "Insufficient evidence: coincidental amount without transfer identifiers" };
}

/**
 * Reconciles internal transfers for a given user.
 * First delegates to the hardened atomic PostgreSQL database function fn_reconcile_internal_transfers.
 * If running in an environment without the RPC, uses a safe transactional client-side fallback.
 */
export async function reconcileInternalTransfers(
  userId: string,
  lookbackDays: number = 60
): Promise<TransferReconciliationResult> {
  if (!userId || userId.trim() === "" || userId === "default_user") {
    return {
      success: false,
      transfersReconciled: 0,
      expensesCleaned: 0,
      incomeCleaned: 0,
      error: "Invalid user ID provided for transfer reconciliation",
    };
  }

  // 1. Primary: Execute hardened Supabase RPC
  try {
    const { data, error } = await supabaseAdmin.rpc("fn_reconcile_internal_transfers", {
      p_user_id: userId,
      p_lookback_days: lookbackDays,
    });

    if (!error && data) {
      return {
        success: Boolean(data.success),
        transfersReconciled: Number(data.transfers_reconciled || 0),
        expensesCleaned: Number(data.expenses_cleaned || 0),
        incomeCleaned: Number(data.income_cleaned || 0),
      };
    }

    if (error) {
      logger.info("fn_reconcile_internal_transfers RPC returned error or not installed, falling back to application matching", "TransferService", {
        message: error.message,
      });
    }
  } catch (rpcErr) {
    logger.info("Transfer reconciliation RPC invocation notice, running fallback matcher", "TransferService", {
      error: String(rpcErr),
    });
  }

  // 2. Application Fallback Matching Engine
  try {
    const lookbackDate = new Date();
    lookbackDate.setDate(lookbackDate.getDate() - lookbackDays);
    const lookbackDateStr = lookbackDate.toISOString().split("T")[0];

    // Fetch user accounts and unmatched canonical transactions concurrently
    const [{ data: userAccounts }, { data: unmatchedTxs, error: fetchErr }] = await Promise.all([
      supabaseAdmin.from("accounts").select("id, name, last_four").eq("user_id", userId),
      supabaseAdmin
        .from("canonical_transactions")
        .select(
          "id, account_id, direction, amount, transaction_date, original_narration, normalized_narration, transaction_reference, is_transfer, transfer_counterpart_id"
        )
        .eq("user_id", userId)
        .is("transfer_counterpart_id", null)
        .gte("transaction_date", lookbackDateStr),
    ]);

    const accountsMap = new Map<string, { name?: string; last_four?: string }>();
    if (userAccounts) {
      for (const acc of userAccounts) {
        accountsMap.set(acc.id, { name: acc.name, last_four: acc.last_four });
      }
    }

    if (fetchErr || !unmatchedTxs || unmatchedTxs.length === 0) {
      return { success: true, transfersReconciled: 0, expensesCleaned: 0, incomeCleaned: 0 };
    }

    type TxRow = (typeof unmatchedTxs)[number];
    const debits: TxRow[] = [];
    const creditsByAmountCents = new Map<number, Array<TxRow & { ts: number }>>();

    for (const tx of unmatchedTxs) {
      if (tx.direction === "DEBIT") {
        debits.push(tx);
      } else if (tx.direction === "CREDIT") {
        const amtCents = Math.round(Number(tx.amount) * 100);
        const list = creditsByAmountCents.get(amtCents) || [];
        list.push({ ...tx, ts: Date.parse(tx.transaction_date) });
        creditsByAmountCents.set(amtCents, list);
      }
    }

    let matchedCount = 0;
    let cleanedExpenses = 0;
    let cleanedIncome = 0;

    // Strict 1-to-1 tracking: a credit can match only 1 debit, and a debit can match only 1 credit
    const matchedCreditIds = new Set<string>();
    const matchedDebitIds = new Set<string>();

    for (const debit of debits) {
      if (matchedDebitIds.has(debit.id)) continue;

      const debitDate = Date.parse(debit.transaction_date);
      const debitAmount = Number(debit.amount);
      const debitAmountCents = Math.round(debitAmount * 100);
      const candidates = creditsByAmountCents.get(debitAmountCents);
      if (!candidates) continue;

      let bestCredit: TxRow | null = null;
      let highestConfidence = 0;
      let minDiff = Infinity;

      for (const credit of candidates) {
        if (matchedCreditIds.has(credit.id)) continue;
        if (credit.account_id === debit.account_id) continue; // Same account is not a transfer

        const diffDays = Math.abs(debitDate - credit.ts) / (1000 * 60 * 60 * 24);
        if (diffDays > 3) continue; // Must be within 3-day (72-hour) settlement window

        const evidence = evaluateTransferEvidence(debit, credit, accountsMap);
        if (!evidence.isMatch || evidence.confidence < 0.80) continue;

        if (evidence.confidence > highestConfidence || (evidence.confidence === highestConfidence && diffDays < minDiff)) {
          highestConfidence = evidence.confidence;
          minDiff = diffDays;
          bestCredit = credit;
        }
      }

      if (bestCredit) {
        matchedCreditIds.add(bestCredit.id);
        matchedDebitIds.add(debit.id);

        // 1. Mark both canonical transactions as internal transfers
        // Safe concurrency: ensure transfer_counterpart_id is still null before claiming when supported
        let debQ: any = supabaseAdmin
          .from("canonical_transactions")
          .update({
            is_transfer: true,
            transfer_counterpart_id: bestCredit.id,
            updated_at: new Date().toISOString(),
          })
          .eq("id", debit.id)
          .eq("user_id", userId);
        if (typeof debQ.is === "function") {
          debQ = debQ.is("transfer_counterpart_id", null);
        }
        const { error: updDebErr } = await debQ;

        if (updDebErr) {
          matchedCreditIds.delete(bestCredit.id);
          matchedDebitIds.delete(debit.id);
          continue;
        }

        let credQ: any = supabaseAdmin
          .from("canonical_transactions")
          .update({
            is_transfer: true,
            transfer_counterpart_id: debit.id,
            updated_at: new Date().toISOString(),
          })
          .eq("id", bestCredit.id)
          .eq("user_id", userId);
        if (typeof credQ.is === "function") {
          credQ = credQ.is("transfer_counterpart_id", null);
        }
        const { error: updCredErr } = await credQ;

        if (updCredErr) {
          // Revert debit update if credit update failed
          await supabaseAdmin
            .from("canonical_transactions")
            .update({ is_transfer: false, transfer_counterpart_id: null })
            .eq("id", debit.id)
            .eq("user_id", userId);
          matchedCreditIds.delete(bestCredit.id);
          matchedDebitIds.delete(debit.id);
          continue;
        }

        // 2. Persist in public.transfers table (check errors before deleting ledger rows)
        const transferRow = {
          user_id: userId,
          from_account_id: debit.account_id,
          to_account_id: bestCredit.account_id,
          amount: debitAmount,
          currency: (debit as { currency?: string | null }).currency || "INR",
          transfer_date: debit.transaction_date,
          notes: `Reconciled transfer (${Math.round(minDiff)}d window, confidence ${(highestConfidence * 100).toFixed(0)}%): ${debit.original_narration || debit.normalized_narration || "Account transfer"}`,
          canonical_transfer_id: debit.id,
        };
        let transferErr: { code?: string; message?: string } | null = null;
        const upsertRes = await supabaseAdmin.from("transfers").upsert(
          transferRow,
          { onConflict: "user_id,canonical_transfer_id", ignoreDuplicates: true }
        );
        transferErr = upsertRes?.error || null;

        // Handle PostgreSQL 42P10 when partial unique index is not inferred by PostgREST ON CONFLICT
        if (transferErr && transferErr.code === "42P10") {
          const { data: existingTransfer } = await supabaseAdmin
            .from("transfers")
            .select("id")
            .eq("user_id", userId)
            .eq("canonical_transfer_id", debit.id)
            .maybeSingle();

          if (existingTransfer) {
            transferErr = null;
          } else {
            const { error: insErr } = await supabaseAdmin.from("transfers").insert(transferRow);
            transferErr = insErr && insErr.code !== "23505" ? insErr : null;
          }
        }

        if (transferErr) {
          // Roll back canonical transfer links so ledger rows are never orphaned
          await supabaseAdmin
            .from("canonical_transactions")
            .update({ is_transfer: false, transfer_counterpart_id: null })
            .eq("id", debit.id)
            .eq("user_id", userId);
          await supabaseAdmin
            .from("canonical_transactions")
            .update({ is_transfer: false, transfer_counterpart_id: null })
            .eq("id", bestCredit.id)
            .eq("user_id", userId);
          matchedCreditIds.delete(bestCredit.id);
          matchedDebitIds.delete(debit.id);
          continue;
        }

        // 3. Clean up any premature expense or income generated prior to match
        const { error: delExpErr } = await supabaseAdmin
          .from("expenses")
          .delete()
          .eq("user_id", userId)
          .eq("canonical_transaction_id", debit.id);

        if (!delExpErr) cleanedExpenses++;

        const { error: delIncErr } = await supabaseAdmin
          .from("income")
          .delete()
          .eq("user_id", userId)
          .eq("canonical_transaction_id", bestCredit.id);

        if (!delIncErr) cleanedIncome++;

        matchedCount++;
      }
    }

    return {
      success: true,
      transfersReconciled: matchedCount,
      expensesCleaned: cleanedExpenses,
      incomeCleaned: cleanedIncome,
    };
  } catch (err) {
    logger.error("Failed to run fallback transfer reconciliation", "TransferService", err, { userId });
    return {
      success: false,
      transfersReconciled: 0,
      expensesCleaned: 0,
      incomeCleaned: 0,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

/**
 * Synchronizes an individual canonical transaction into the appropriate ledger destination.
 * Validates monetary amounts strictly, enforces ownership checks, and delegates to atomic SQL function.
 * 
 * Strict safety rules:
 * - If isTransfer is true, transferToAccountId is mandatory.
 * - Source and destination accounts must be distinct.
 * - An invalid transfer will NEVER fall through into expense or income creation.
 */
export async function syncCanonicalTransactionToLedger(
  input: SyncCanonicalToLedgerInput
): Promise<{ success: boolean; type?: string; ledgerId?: string; isNew?: boolean; error?: string }> {
  try {
    const validAmount = validateMonetaryAmount(input.amount, {
      fieldName: "Transaction amount",
      allowNegative: false,
    });

    if (!input.userId || input.userId.trim() === "") {
      return { success: false, error: "Invalid user ID" };
    }

    if (!input.accountId) {
      return { success: false, error: "Source account ID is required" };
    }

    // Strict Transfer Validation: NEVER allow an invalid transfer to fall through into expense or income!
    if (input.isTransfer) {
      if (!input.transferToAccountId) {
        return { success: false, error: "Destination transfer account must be provided when transaction is marked as transfer" };
      }
      if (input.accountId === input.transferToAccountId) {
        return { success: false, error: "Transfer source account and destination account must be distinct" };
      }
    }

    // Try atomic database RPC
    const { data, error } = await supabaseAdmin.rpc("fn_sync_canonical_transaction_to_ledger", {
      p_user_id: input.userId,
      p_canonical_tx_id: input.canonicalTxId || null,
      p_account_id: input.accountId,
      p_direction: input.direction,
      p_amount: validAmount,
      p_transaction_date: input.transactionDate,
      p_title: input.title,
      p_category: input.category || null,
      p_original_narration: input.originalNarration || null,
      p_is_transfer: input.isTransfer || false,
      p_transfer_to_account_id: input.transferToAccountId || null,
    });

    if (!error && data) {
      return {
        success: Boolean(data.success),
        type: data.type,
        ledgerId: data.ledger_id,
        isNew: Boolean(data.is_new),
        error: data.error,
      };
    }

    // If RPC failed due to security/validation violation, return that error
    if (error && (error.code === "42501" || error.code === "22023")) {
      return { success: false, error: error.message };
    }

    // Application fallback for test or un-migrated setups
    if (input.isTransfer) {
      // Destination account already verified above
      if (input.canonicalTxId) {
        const { data: existingTrans } = await supabaseAdmin
          .from("transfers")
          .select("id")
          .eq("user_id", input.userId)
          .eq("canonical_transfer_id", input.canonicalTxId)
          .maybeSingle();
        if (existingTrans) {
          return { success: true, type: "transfer", ledgerId: existingTrans.id, isNew: false };
        }
      }

      const { data: transRec, error: transErr } = await supabaseAdmin
        .from("transfers")
        .insert({
          user_id: input.userId,
          from_account_id: input.accountId,
          to_account_id: input.transferToAccountId,
          amount: validAmount,
          currency: "INR",
          transfer_date: input.transactionDate,
          notes: input.originalNarration || input.title,
          canonical_transfer_id: input.canonicalTxId || null,
        })
        .select("id")
        .maybeSingle();

      if (transErr) {
        if (transErr.code === "23505") return { success: true, type: "transfer", isNew: false };
        return { success: false, error: transErr.message };
      }
      return { success: true, type: "transfer", ledgerId: transRec?.id, isNew: Boolean(transRec?.id) };
    }

    // ONLY non-transfer transactions can reach expense or income creation!
    if (input.direction === "DEBIT") {
      if (input.canonicalTxId) {
        const { data: existingExp } = await supabaseAdmin
          .from("expenses")
          .select("id")
          .eq("user_id", input.userId)
          .eq("canonical_transaction_id", input.canonicalTxId)
          .maybeSingle();
        if (existingExp) {
          return { success: true, type: "expense", ledgerId: existingExp.id, isNew: false };
        }
      }

      const { data: expRec, error: expErr } = await supabaseAdmin
        .from("expenses")
        .insert({
          user_id: input.userId,
          account_id: input.accountId,
          amount: validAmount,
          category: input.category || "General",
          expense_date: input.transactionDate,
          title: input.title,
          notes: input.originalNarration || input.title,
          tags: ["statement_import", "verified"],
          canonical_transaction_id: input.canonicalTxId || null,
        })
        .select("id")
        .maybeSingle();

      if (expErr) {
        if (expErr.code === "23505") return { success: true, type: "expense", isNew: false };
        return { success: false, error: expErr.message };
      }
      return { success: true, type: "expense", ledgerId: expRec?.id, isNew: Boolean(expRec?.id) };
    } else {
      if (input.canonicalTxId) {
        const { data: existingInc } = await supabaseAdmin
          .from("income")
          .select("id")
          .eq("user_id", input.userId)
          .eq("canonical_transaction_id", input.canonicalTxId)
          .maybeSingle();
        if (existingInc) {
          return { success: true, type: "income", ledgerId: existingInc.id, isNew: false };
        }
      }

      const { data: incRec, error: incErr } = await supabaseAdmin
        .from("income")
        .insert({
          user_id: input.userId,
          account_id: input.accountId,
          amount: validAmount,
          category: input.category === "Salary" ? "Salary" : "Other Income",
          received_date: input.transactionDate,
          title: input.title,
          notes: input.originalNarration || input.title,
          tags: ["statement_import", "verified"],
          canonical_transaction_id: input.canonicalTxId || null,
        })
        .select("id")
        .maybeSingle();

      if (incErr) {
        if (incErr.code === "23505") return { success: true, type: "income", isNew: false };
        return { success: false, error: incErr.message };
      }
      return { success: true, type: "income", ledgerId: incRec?.id, isNew: Boolean(incRec?.id) };
    }
  } catch (err) {
    return {
      success: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}
