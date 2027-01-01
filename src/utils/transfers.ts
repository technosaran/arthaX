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
import { validateMonetaryAmount, toCents } from "@/utils/money";
import { clampDateStringToLaunchCutoff } from "@/utils/launchCutoff";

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

const BANK_IFSC_ALIASES: Array<{ ifscPrefix: string; aliases: RegExp }> = [
  { ifscPrefix: "SBIN", aliases: /\b(?:SBI|STATE\s+BANK|SBIN)\b/i },
  { ifscPrefix: "IDIB", aliases: /\b(?:INDIAN\s+BANK|IDIB)\b/i },
  { ifscPrefix: "HDFC", aliases: /\b(?:HDFC)\b/i },
  { ifscPrefix: "ICIC", aliases: /\b(?:ICICI|ICIC)\b/i },
  { ifscPrefix: "UTIB", aliases: /\b(?:AXIS|UTIB)\b/i },
  { ifscPrefix: "KKBK", aliases: /\b(?:KOTAK|KKBK)\b/i },
  { ifscPrefix: "CNRB", aliases: /\b(?:CANARA|CNRB)\b/i },
  { ifscPrefix: "BARB", aliases: /\b(?:BARODA|BOB|BARB)\b/i },
  { ifscPrefix: "PUNB", aliases: /\b(?:PNB|PUNJAB\s+NATIONAL|PUNB)\b/i },
  { ifscPrefix: "UBIN", aliases: /\b(?:UNION\s+BANK|UBIN)\b/i },
  { ifscPrefix: "IOBA", aliases: /\b(?:IOB|INDIAN\s+OVERSEAS|IOBA)\b/i },
  { ifscPrefix: "BKID", aliases: /\b(?:BANK\s+OF\s+INDIA|BOI|BKID)\b/i },
  { ifscPrefix: "YESB", aliases: /\b(?:YES\s+BANK|YESB)\b/i },
  { ifscPrefix: "INDB", aliases: /\b(?:INDUSIND|INDB)\b/i },
  { ifscPrefix: "FDRL", aliases: /\b(?:FEDERAL|FDRL)\b/i },
  { ifscPrefix: "IDFB", aliases: /\b(?:IDFC|IDFB)\b/i },
  { ifscPrefix: "MAHB", aliases: /\b(?:BANK\s+OF\s+MAHARASHTRA|MAHB)\b/i },
  { ifscPrefix: "KVBL", aliases: /\b(?:KARUR\s+VYSYA|KVB|KVBL)\b/i },
  { ifscPrefix: "TMBL", aliases: /\b(?:TAMILNAD\s+MERCANTILE|TMB|TMBL)\b/i },
  { ifscPrefix: "CUBL", aliases: /\b(?:CITY\s+UNION|CUB|CUBL)\b/i },
];

const STOPWORD_IDENTITY_TOKENS = new Set([
  "TRANSFER", "TRANSFERS", "NEFT", "IMPS", "RTGS", "FROM", "WITH", "BANK",
  "INDIA", "INDIAN", "SAVINGS", "CREDIT", "DEBIT", "DEPOSIT", "WITHDRAWAL",
  "ACCOUNT", "PAYMENT", "SELF", "CHRG", "BRANCH", "FUNDS", "OKICICI",
  "OKAXIS", "OKHDFCBANK", "OKSBI", "PAYTM", "ICICI", "HDFC", "AXIS",
  "LANDLORD", "ACME", "VENDOR", "CASHBACK", "REWARD", "SALARY", "RENT",
]);

/**
 * Extracts a stable transaction reference or UPI RRN/UTR token from narration.
 */
export function extractTransferReference(
  narration: string,
  explicitRef?: string | null
): string | null {
  const refPattern = /(?:UPI|UTR|RRN|REF|IMPS|NEFT|RTGS)(?:\/[A-Z0-9]+)?[\/:#\s-]+([0-9A-Za-z]{8,22})/gi;
  if (explicitRef) {
    const trimmedRef = explicitRef.trim();
    if (trimmedRef.length >= 6 && /\d/.test(trimmedRef)) {
      for (const m of trimmedRef.matchAll(refPattern)) {
        if (m[1] && /\d/.test(m[1])) {
          return m[1].toUpperCase();
        }
      }
      if (/[\/:#\s-]/.test(trimmedRef)) {
        const numericTokens = extractNumericRrnTokens(trimmedRef.toUpperCase());
        if (numericTokens.size === 1) {
          return Array.from(numericTokens)[0];
        }
      }
      return trimmedRef.toUpperCase();
    }
  }
  if (!narration) return null;
  for (const m of narration.matchAll(refPattern)) {
    if (m[1] && /\d/.test(m[1])) {
      return m[1].toUpperCase();
    }
  }
  return null;
}

function extractNumericRrnTokens(textUpper: string): Set<string> {
  if (!textUpper || !/(?:\b(?:UPI|IMPS|NEFT|RTGS|TFR|UTR|RRN)\b|[A-Z]{4}0[A-Z0-9]{6})/i.test(textUpper)) {
    return new Set();
  }
  const matches = textUpper.match(/(?:^|[^0-9A-Z])([0-9]{10,16})(?![0-9A-Z])/g) || [];
  const out = new Set<string>();
  for (const m of matches) {
    const digits = m.replace(/[^0-9]/g, "");
    if (digits.length >= 10 && digits.length <= 16) out.add(digits);
  }
  return out;
}

function extractIfscPrefixes(textUpper: string): Set<string> {
  const out = new Set<string>();
  const re = /\b([A-Z]{4})0[A-Z0-9]{6}\b/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(textUpper)) !== null) {
    if (m[1]) out.add(m[1]);
  }
  return out;
}

function inferAccountBankIfscPrefix(account?: { name?: string; last_four?: string }): string | null {
  if (!account?.name) return null;
  for (const entry of BANK_IFSC_ALIASES) {
    if (entry.aliases.test(account.name)) {
      return entry.ifscPrefix;
    }
  }
  return null;
}

function buildOwnerIdentityTokens(ownerNames?: string[]): string[] {
  if (!ownerNames || ownerNames.length === 0) return [];
  const tokens = new Set<string>();
  for (const raw of ownerNames) {
    if (!raw) continue;
    const parts = (raw.toUpperCase().match(/[A-Z]{2,}/g) || []).filter(
      (p) => !["MR", "MRS", "MISS", "MS", "DR", "SHRI", "SMT"].includes(p) && !STOPWORD_IDENTITY_TOKENS.has(p)
    );
    for (const p of parts) {
      if (p.length >= 4) tokens.add(p);
    }
    const joined = parts.join("");
    if (joined.length >= 5) tokens.add(joined);
  }
  return Array.from(tokens);
}

function extractVpaLocals(textUpper: string): string[] {
  const out: string[] = [];
  const re = /([A-Z0-9._+-]{2,64})@[A-Z0-9.-]{2,32}/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(textUpper)) !== null) {
    if (m[1]) out.push(m[1].replace(/[^A-Z0-9]/g, ""));
  }
  return out;
}

function textContainsOwnerToken(textUpper: string, ownerTokens: string[]): boolean {
  if (ownerTokens.length === 0 || !textUpper) return false;
  const vpaLocals = extractVpaLocals(textUpper);
  for (const tok of ownerTokens) {
    const wordRe = new RegExp(`\\b${tok}\\b`);
    if (wordRe.test(textUpper)) return true;
    if (vpaLocals.some((local) => local.includes(tok))) return true;
  }
  return false;
}

function extractPersonTokens(textUpper: string): Set<string> {
  const tokens = new Set<string>();
  for (const w of textUpper.match(/\b[A-Z]{4,}\b/g) || []) {
    if (!STOPWORD_IDENTITY_TOKENS.has(w)) tokens.add(w);
  }
  for (const local of extractVpaLocals(textUpper)) {
    for (const w of local.match(/[A-Z]{4,}/g) || []) {
      if (!STOPWORD_IDENTITY_TOKENS.has(w)) tokens.add(w);
    }
  }
  return tokens;
}

function sharesCounterpartyIdentity(dUpper: string, cUpper: string): boolean {
  const dTokens = extractPersonTokens(dUpper);
  const cTokens = extractPersonTokens(cUpper);
  if (dTokens.size === 0 || cTokens.size === 0) return false;
  for (const tok of dTokens) {
    if (cTokens.has(tok)) return true;
  }
  const dVpas = extractVpaLocals(dUpper);
  const cVpas = extractVpaLocals(cUpper);
  for (const tok of cTokens) {
    if (dVpas.some((v) => v.includes(tok))) return true;
  }
  for (const tok of dTokens) {
    if (cVpas.some((v) => v.includes(tok))) return true;
  }
  return false;
}

/**
 * Evaluates evidence and confidence between a candidate debit and credit transaction.
 * Returns { isMatch: boolean; confidence: number; reason: string }.
 */
export function evaluateTransferEvidence(
  debit: { original_narration?: string; normalized_narration?: string; transaction_reference?: string; account_id?: string },
  credit: { original_narration?: string; normalized_narration?: string; transaction_reference?: string; account_id?: string },
  accountsMap?: Map<string, { name?: string; last_four?: string }>,
  ownerNames?: string[]
): { isMatch: boolean; confidence: number; reason: string } {
  const dNarr = `${debit.original_narration || ""} ${debit.normalized_narration || ""}`.toUpperCase();
  const cNarr = `${credit.original_narration || ""} ${credit.normalized_narration || ""}`.toUpperCase();
  const dCombined = `${dNarr} ${debit.transaction_reference || ""}`.toUpperCase();
  const cCombined = `${cNarr} ${credit.transaction_reference || ""}`.toUpperCase();

  const dRrns = extractNumericRrnTokens(dCombined);
  const cRrns = extractNumericRrnTokens(cCombined);
  for (const rrn of dRrns) {
    if (cRrns.has(rrn)) {
      return { isMatch: true, confidence: 0.99, reason: `Shared numeric RRN identifier match (${rrn})` };
    }
  }

  const dRef = extractTransferReference(dNarr, debit.transaction_reference);
  const cRef = extractTransferReference(cNarr, credit.transaction_reference);

  // 1. Exact Reference Match (highest confidence)
  if (dRef && cRef) {
    const normDRef = dRef.replace(/[^A-Z0-9]/gi, "").toUpperCase();
    const normCRef = cRef.replace(/[^A-Z0-9]/gi, "").toUpperCase();
    if (normDRef === normCRef) {
      return { isMatch: true, confidence: 0.99, reason: `Exact reference identifier match (${dRef})` };
    }
    if (normDRef.length >= 6 && normCRef.length >= 6) {
      return {
        isMatch: false,
        confidence: 0.0,
        reason: `Mismatched transfer references (${dRef} != ${cRef})`,
      };
    }
  }

  const destAccount = credit.account_id ? accountsMap?.get(credit.account_id) : undefined;
  const srcAccount = debit.account_id ? accountsMap?.get(debit.account_id) : undefined;

  // 2. Cross-account hints (e.g. debit narration contains destination account last_four or credit narration contains source last_four)
  if (accountsMap && credit.account_id && debit.account_id) {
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

  const ownerTokens = buildOwnerIdentityTokens(ownerNames);
  const dHasOwner = textContainsOwnerToken(dNarr, ownerTokens);
  const cHasOwner = textContainsOwnerToken(cNarr, ownerTokens);

  // 3. Cross-bank IFSC prefix reference + account holder or shared counterparty identity
  if (accountsMap && credit.account_id && debit.account_id) {
    const srcIfsc = inferAccountBankIfscPrefix(srcAccount);
    const destIfsc = inferAccountBankIfscPrefix(destAccount);
    const dIfscs = extractIfscPrefixes(dNarr);
    const cIfscs = extractIfscPrefixes(cNarr);
    const crossBankIfscHit = Boolean((destIfsc && dIfscs.has(destIfsc)) || (srcIfsc && cIfscs.has(srcIfsc)));

    if (crossBankIfscHit && (dHasOwner || cHasOwner || sharesCounterpartyIdentity(dNarr, cNarr))) {
      return { isMatch: true, confidence: 0.94, reason: "Cross-bank IFSC and account-holder identity match" };
    }
  }

  // 4. Dual-leg UPI/TFR confirmation naming the account owner on both legs
  const hasDChannel = /\b(?:UPI|TFR|TRANSFER|IMPS|NEFT|RTGS)\b/.test(dNarr);
  const hasCChannel = /\b(?:UPI|TFR|TRANSFER|IMPS|NEFT|RTGS)\b/.test(cNarr);
  if (ownerTokens.length > 0 && hasDChannel && hasCChannel && dHasOwner && cHasOwner) {
    return { isMatch: true, confidence: 0.91, reason: "Dual-leg UPI/transfer account-holder confirmation" };
  }

  const hasDKeyword = TRANSFER_KEYWORD_REGEX.test(dNarr);
  const hasCKeyword = TRANSFER_KEYWORD_REGEX.test(cNarr);

  // 5. Both legs have explicit transfer narration keywords
  if (hasDKeyword && hasCKeyword) {
    return { isMatch: true, confidence: 0.92, reason: "Dual-leg transfer narration confirmation" };
  }

  // 6. Strong single-leg self-transfer / card bill-pay evidence
  if (STRONG_SELF_TRANSFER_REGEX.test(dNarr) || STRONG_SELF_TRANSFER_REGEX.test(cNarr)) {
    return { isMatch: true, confidence: 0.85, reason: "Strong self-transfer narration confirmation" };
  }

  // 7. Ambiguous: No reference match and no transfer narration keywords
  // Coincidental amounts (e.g. two separate ₹500 purchases or unrelated bills) MUST NOT be falsely matched
  return { isMatch: false, confidence: 0.0, reason: "Insufficient evidence: coincidental amount without transfer identifiers" };
}

/**
 * Reconciles internal transfers for a given user.
 * First delegates to the hardened atomic PostgreSQL database function fn_reconcile_internal_transfers.
 * Then runs the enriched TypeScript evidence matcher (IFSC + owner identity + RRN) on any remaining
 * unmatched pairs so cross-bank transfers across user-owned accounts are reconciled reliably.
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

  let rpcSucceeded = false;
  let rpcTransfers = 0;
  let rpcExpenses = 0;
  let rpcIncome = 0;

  // 1. Primary: Execute hardened Supabase RPC
  try {
    const { data, error } = await supabaseAdmin.rpc("fn_reconcile_internal_transfers", {
      p_user_id: userId,
      p_lookback_days: lookbackDays,
    });

    if (!error && data) {
      rpcSucceeded = true;
      rpcTransfers = Number(data.transfers_reconciled || 0);
      rpcExpenses = Number(data.expenses_cleaned || 0);
      rpcIncome = Number(data.income_cleaned || 0);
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

  // 2. Application Matching Pass (catches cross-bank IFSC + owner-identity + RRN pairs and acts as RPC fallback)
  try {
    const lookbackDate = new Date();
    lookbackDate.setDate(lookbackDate.getDate() - lookbackDays);
    const lookbackDateStr = clampDateStringToLaunchCutoff(lookbackDate.toISOString().split("T")[0]);

    const ownerNames: string[] = [];
    try {
      const settingsTable = supabaseAdmin.from("user_settings");
      if (settingsTable && typeof settingsTable.select === "function") {
        const settingsRes = await settingsTable.select("name").eq("id", userId).maybeSingle();
        if (settingsRes?.data?.name) {
          ownerNames.push(String(settingsRes.data.name));
        }
      }
    } catch {
      // Optional owner profile lookup must not block reconciliation
    }

    const accountsTable = supabaseAdmin.from("accounts");
    const canonTable = supabaseAdmin.from("canonical_transactions");
    if (!accountsTable || typeof accountsTable.select !== "function" || !canonTable || typeof canonTable.select !== "function") {
      return {
        success: true,
        transfersReconciled: rpcTransfers,
        expensesCleaned: rpcExpenses,
        incomeCleaned: rpcIncome,
      };
    }

    // Fetch user accounts and remaining unmatched canonical transactions concurrently
    const [accountsRes, canonRes] = await Promise.all([
      accountsTable.select("id, name, last_four").eq("user_id", userId),
      canonTable
        .select(
          "id, account_id, direction, amount, transaction_date, original_narration, normalized_narration, transaction_reference, is_transfer, transfer_counterpart_id"
        )
        .eq("user_id", userId)
        .is("transfer_counterpart_id", null)
        .gte("transaction_date", lookbackDateStr),
    ]);

    const userAccounts = accountsRes?.data;
    const unmatchedTxs = canonRes?.data;
    const fetchErr = canonRes?.error;

    const accountsMap = new Map<string, { name?: string; last_four?: string }>();
    if (userAccounts) {
      for (const acc of userAccounts) {
        accountsMap.set(acc.id, { name: acc.name, last_four: acc.last_four });
      }
    }

    if (fetchErr || !unmatchedTxs || unmatchedTxs.length === 0) {
      return {
        success: true,
        transfersReconciled: rpcTransfers,
        expensesCleaned: rpcExpenses,
        incomeCleaned: rpcIncome,
      };
    }

    type TxRow = (typeof unmatchedTxs)[number];
    const debits: TxRow[] = [];
    const creditsByAmountCents = new Map<number, Array<TxRow & { ts: number }>>();

    for (const tx of unmatchedTxs) {
      if (tx.direction === "DEBIT") {
        debits.push(tx);
      } else if (tx.direction === "CREDIT") {
        let amtCents = 0;
        try {
          amtCents = Number(toCents(tx.amount));
        } catch {
          amtCents = Math.round(Number(tx.amount) * 100);
        }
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
      let debitAmountCents = 0;
      try {
        debitAmountCents = Number(toCents(debit.amount));
      } catch {
        debitAmountCents = Math.round(debitAmount * 100);
      }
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

        const evidence = evaluateTransferEvidence(debit, credit, accountsMap, ownerNames);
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
        // Safe concurrency: ensure transfer_counterpart_id is still null and verify updated row count when supported
        const debBase = supabaseAdmin
          .from("canonical_transactions")
          .update({
            is_transfer: true,
            transfer_counterpart_id: bestCredit.id,
            updated_at: new Date().toISOString(),
          })
          .eq("id", debit.id)
          .eq("user_id", userId);
        const debWithIs = debBase as unknown as {
          is?: (col: string, val: null) => typeof debBase & { select?: (cols: string) => Promise<{ data?: unknown[] | null; error?: unknown }> };
          select?: (cols: string) => Promise<{ data?: unknown[] | null; error?: unknown }>;
        };
        const debFilterStep = typeof debWithIs.is === "function" ? debWithIs.is("transfer_counterpart_id", null) : debBase;
        const debSelectStep = debFilterStep as unknown as { select?: (cols: string) => Promise<{ data?: unknown[] | null; error?: unknown }> };
        const debResult = await (typeof debSelectStep.select === "function" ? debSelectStep.select("id") : debFilterStep);
        const updDebErr = debResult?.error;
        const debUpdatedNone =
          typeof debSelectStep.select === "function" &&
          (!Array.isArray((debResult as { data?: unknown[] | null })?.data) ||
            ((debResult as { data?: unknown[] | null })?.data?.length ?? 0) === 0);

        if (updDebErr || debUpdatedNone) {
          matchedCreditIds.delete(bestCredit.id);
          matchedDebitIds.delete(debit.id);
          continue;
        }

        const credBase = supabaseAdmin
          .from("canonical_transactions")
          .update({
            is_transfer: true,
            transfer_counterpart_id: debit.id,
            updated_at: new Date().toISOString(),
          })
          .eq("id", bestCredit.id)
          .eq("user_id", userId);
        const credWithIs = credBase as unknown as {
          is?: (col: string, val: null) => typeof credBase & { select?: (cols: string) => Promise<{ data?: unknown[] | null; error?: unknown }> };
          select?: (cols: string) => Promise<{ data?: unknown[] | null; error?: unknown }>;
        };
        const credFilterStep = typeof credWithIs.is === "function" ? credWithIs.is("transfer_counterpart_id", null) : credBase;
        const credSelectStep = credFilterStep as unknown as { select?: (cols: string) => Promise<{ data?: unknown[] | null; error?: unknown }> };
        const credResult = await (typeof credSelectStep.select === "function" ? credSelectStep.select("id") : credFilterStep);
        const updCredErr = credResult?.error;
        const credUpdatedNone =
          typeof credSelectStep.select === "function" &&
          (!Array.isArray((credResult as { data?: unknown[] | null })?.data) ||
            ((credResult as { data?: unknown[] | null })?.data?.length ?? 0) === 0);

        if (updCredErr || credUpdatedNone) {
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
        const dRawNarr = (debit.original_narration || debit.normalized_narration || "").trim();
        const cRawNarr = (bestCredit.original_narration || bestCredit.normalized_narration || "").trim();
        const isGenericNarr = (s: string) => !s || /^(?:bank\s+(?:debit|credit)|account\s+transfer)$/i.test(s);
        const preferredNarr = !isGenericNarr(dRawNarr)
          ? dRawNarr
          : !isGenericNarr(cRawNarr)
            ? cRawNarr
            : debit.transaction_reference || bestCredit.transaction_reference || "Account transfer";
        const transferRow = {
          user_id: userId,
          from_account_id: debit.account_id,
          to_account_id: bestCredit.account_id,
          amount: debitAmount,
          currency: (debit as { currency?: string | null }).currency || "INR",
          transfer_date: debit.transaction_date,
          notes: `Reconciled transfer (${Math.round(minDiff)}d window, confidence ${(highestConfidence * 100).toFixed(0)}%): ${preferredNarr}`,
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
        const expDelQuery = supabaseAdmin
          .from("expenses")
          .delete()
          .eq("user_id", userId)
          .eq("canonical_transaction_id", debit.id);
        const expDelSelectable = expDelQuery as unknown as { select?: (cols: string) => Promise<{ data?: unknown[] | null; error?: unknown }> };
        const expDelRes = await (typeof expDelSelectable.select === "function" ? expDelSelectable.select("id") : expDelQuery);

        if (!expDelRes?.error) {
          if (typeof expDelSelectable.select === "function") {
            cleanedExpenses += Array.isArray((expDelRes as { data?: unknown[] | null })?.data)
              ? (expDelRes as { data: unknown[] }).data.length
              : 0;
          } else {
            cleanedExpenses++;
          }
        }

        const incDelQuery = supabaseAdmin
          .from("income")
          .delete()
          .eq("user_id", userId)
          .eq("canonical_transaction_id", bestCredit.id);
        const incDelSelectable = incDelQuery as unknown as { select?: (cols: string) => Promise<{ data?: unknown[] | null; error?: unknown }> };
        const incDelRes = await (typeof incDelSelectable.select === "function" ? incDelSelectable.select("id") : incDelQuery);

        if (!incDelRes?.error) {
          if (typeof incDelSelectable.select === "function") {
            cleanedIncome += Array.isArray((incDelRes as { data?: unknown[] | null })?.data)
              ? (incDelRes as { data: unknown[] }).data.length
              : 0;
          } else {
            cleanedIncome++;
          }
        }

        matchedCount++;
      }
    }

    return {
      success: true,
      transfersReconciled: rpcTransfers + matchedCount,
      expensesCleaned: rpcExpenses + cleanedExpenses,
      incomeCleaned: rpcIncome + cleanedIncome,
    };
  } catch (err) {
    if (rpcSucceeded) {
      logger.warn("Secondary transfer matching pass failed after RPC reconciliation", "TransferService", {
        userId,
        error: err instanceof Error ? err.message : String(err),
      });
      return {
        success: true,
        transfersReconciled: rpcTransfers,
        expensesCleaned: rpcExpenses,
        incomeCleaned: rpcIncome,
      };
    }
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
