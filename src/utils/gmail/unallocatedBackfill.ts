import { supabaseAdmin } from "@/utils/supabase/admin";
import { logger } from "@/utils/logger";
import { isCashAccount } from "@/utils/accountGuards";
import { isGenericBankIdentifier, normalizeBankName } from "@/utils/gmailHelpers";
import type { CachedGmailAccount } from "@/utils/gmail/types";

export function isLiabilityAccount(acc: Pick<CachedGmailAccount, "classification" | "type" | "name">): boolean {
  const cls = String(acc.classification || "").trim().toLowerCase();
  const type = String(acc.type || "").trim().toLowerCase();
  const name = String(acc.name || "").trim().toLowerCase();
  return (
    cls === "liability" ||
    type.includes("credit") ||
    type.includes("overdraft") ||
    type.includes("loan") ||
    name.includes("credit card")
  );
}

function getBankToken(bankName?: string | null): string {
  if (!bankName || isGenericBankIdentifier(bankName)) return "";
  const norm = normalizeBankName(String(bankName)).key.toLowerCase();
  if (!norm || norm === "generic" || norm === "bank") return "";
  if (norm.includes("state_bank") || norm === "sbi") return "sbi";
  if (norm === "indian_bank") return "indian";
  return norm.split(/[_\s]+/)[0] || "";
}

function accountMatchesBankToken(accName: string, bankToken: string): boolean {
  if (!bankToken) return false;
  const lower = accName.toLowerCase();
  if (bankToken === "sbi") {
    return lower.includes("sbi") || lower.includes("state bank");
  }
  if (bankToken === "indian") {
    return (
      lower.includes("indian bank") ||
      lower.includes("indianbank") ||
      lower.includes("indbank") ||
      lower.includes("idib")
    );
  }
  if (bankToken === "baroda") {
    return lower.includes("baroda") || /\bbob\b/.test(lower);
  }
  return lower.includes(bankToken);
}

export interface AlertAccountHints {
  bankName?: string | null;
  isCard?: boolean;
  cardType?: string | null;
  channel?: string | null;
  accountLastFour?: string | null;
  cardLastFour?: string | null;
}

/**
 * Matches a bank/card transaction alert to an existing non-cash user account.
 * Returns null if no safe match exists (never assigns bank/card alerts to Cash in Hand).
 */
export function resolveAlertAccountMatch(
  userAccounts: CachedGmailAccount[],
  hints: AlertAccountHints
): string | null {
  const nonCashAccounts = (userAccounts || []).filter((a) => !isCashAccount(a));
  if (nonCashAccounts.length === 0) return null;

  const isCard = Boolean(hints.isCard);
  const cardType = String(hints.cardType || hints.channel || "").toUpperCase();
  const acctLast4 = isCard ? "" : String(hints.accountLastFour || "").trim();
  const cardLast4 = String(
    hints.cardLastFour || (isCard ? hints.accountLastFour || "" : "")
  ).trim();
  const bankToken = getBankToken(hints.bankName);

  if (cardType === "CREDIT_CARD" && cardLast4) {
    const cardMatch =
      nonCashAccounts.find((a) => a.last_four === cardLast4 && isLiabilityAccount(a)) ||
      nonCashAccounts.find((a) => a.last_four === cardLast4);
    if (cardMatch) return cardMatch.id;
  }

  if (acctLast4) {
    const acctMatch =
      nonCashAccounts.find(
        (a) =>
          a.last_four === acctLast4 &&
          !isLiabilityAccount(a) &&
          bankToken &&
          accountMatchesBankToken(a.name, bankToken)
      ) ||
      nonCashAccounts.find((a) => a.last_four === acctLast4 && !isLiabilityAccount(a)) ||
      nonCashAccounts.find((a) => a.last_four === acctLast4);
    if (acctMatch) return acctMatch.id;
  }

  if (cardLast4) {
    const exactCardAcc = nonCashAccounts.find((a) => a.last_four === cardLast4);
    if (exactCardAcc) return exactCardAcc.id;
  }

  if (cardType === "CREDIT_CARD") {
    const liabilityAccounts = nonCashAccounts.filter((a) => isLiabilityAccount(a));
    if (bankToken) {
      const bankCardMatches = liabilityAccounts.filter((a) => accountMatchesBankToken(a.name, bankToken));
      if (bankCardMatches.length === 1) return bankCardMatches[0].id;
    }
    if (!bankToken && liabilityAccounts.length === 1) {
      return liabilityAccounts[0].id;
    }
    return null;
  }

  const nonCashAssetAccounts = nonCashAccounts.filter((a) => !isLiabilityAccount(a));
  if (bankToken) {
    const bankMatches = nonCashAssetAccounts.filter((a) => accountMatchesBankToken(a.name, bankToken));
    if (bankMatches.length === 1) return bankMatches[0].id;
    // Do not cross-link a known bank (e.g. HDFC) to a different bank's single account (e.g. SBI)
    return null;
  }

  if (nonCashAssetAccounts.length === 1) {
    return nonCashAssetAccounts[0].id;
  }

  return null;
}

/**
 * Builds the new account specification when a non-generic bank/card alert arrives
 * and no matching account exists yet.
 */
export function buildAccountSpecForAlert(hints: AlertAccountHints): {
  name: string;
  type: string;
  classification: "asset" | "liability";
  last_four: string | null;
} | null {
  const bankName = String(hints.bankName || "").trim();
  if (!bankName || isGenericBankIdentifier(bankName)) return null;

  const cardType = String(hints.cardType || hints.channel || "").toUpperCase();
  const isCreditCard = cardType === "CREDIT_CARD";
  const bankNorm = normalizeBankName(bankName);
  const rawLast4 = isCreditCard
    ? String(hints.cardLastFour || hints.accountLastFour || "").trim()
    : String(hints.accountLastFour || "").trim();
  const validLast4 = /^\d{4}$/.test(rawLast4) && !hints.isCard ? rawLast4 : isCreditCard && /^\d{4}$/.test(rawLast4) ? rawLast4 : null;

  if (isCreditCard) {
    let cardName = bankNorm.displayName
      .replace(/Savings\s*Account/i, "Credit Card")
      .replace(/Bank\s*Account/i, "Credit Card");
    if (!cardName.toLowerCase().includes("card")) {
      cardName = `${cardName} Credit Card`;
    }
    return {
      name: cardName,
      type: "Credit Card",
      classification: "liability",
      last_four: validLast4,
    };
  }

  return {
    name: bankNorm.displayName,
    type: "Savings Account",
    classification: "asset",
    last_four: validLast4,
  };
}

function detectBankHintFromAlertText(text: string): string | null {
  const lower = (text || "").toLowerCase();
  if (!lower) return null;
  if (lower.includes("state bank") || /\bsbi\b/.test(lower) || /\bs5nl\d+/i.test(lower)) return "SBI";
  if (lower.includes("indian bank") || lower.includes("indianbank") || /\bidib\b/.test(lower)) return "INDIAN_BANK";
  if (lower.includes("hdfc")) return "HDFC";
  if (lower.includes("icici")) return "ICICI";
  if (lower.includes("axis") || /\butib\b/.test(lower)) return "AXIS";
  if (lower.includes("kotak")) return "KOTAK";
  if (lower.includes("punjab national") || /\bpnb\b/.test(lower)) return "PNB";
  if (lower.includes("canara")) return "CANARA";
  if (lower.includes("bank of baroda")) return "BOB";
  if (lower.includes("union bank")) return "UNION";
  if (lower.includes("idfc")) return "IDFC";
  if (lower.includes("indusind")) return "INDUSIND";
  if (lower.includes("yes bank")) return "YES_BANK";
  if (lower.includes("federal bank")) return "FEDERAL";
  return null;
}

function extractLastFourFromAlertText(text: string): string | null {
  const match = (text || "").match(
    /(?:a\/c|acct|account|card|ending(?:\s+with)?|xx+|x{2,})\s*(?:no\.?\s*)?(?:[*xX]+)?(\d{4})\b/i
  );
  return match?.[1] || null;
}

function isGmailAlertRow(row: { notes?: string | null; tags?: unknown }): boolean {
  if (Array.isArray(row.tags) && row.tags.some((t) => String(t) === "gmail_alert")) {
    return true;
  }
  const notes = String(row.notes || "");
  return notes.startsWith("Gmail alert import:") || notes.startsWith("Bank statement import:");
}

/**
 * Retroactively attaches `account_id` to unallocated Gmail alert rows (`account_id IS NULL`)
 * once a matching non-cash account exists, without mutating account balances.
 */
export async function backfillUnallocatedGmailAlerts(params: {
  userId: string;
  accounts: CachedGmailAccount[];
}): Promise<{ linkedExpenses: number; linkedIncome: number }> {
  const { userId, accounts } = params;
  const nonCash = (accounts || []).filter((a) => !isCashAccount(a));
  if (!userId || nonCash.length === 0) {
    return { linkedExpenses: 0, linkedIncome: 0 };
  }

  let linkedExpenses = 0;
  let linkedIncome = 0;

  const processTable = async (tableName: "expenses" | "income") => {
    try {
      const table = supabaseAdmin.from(tableName);
      if (!table || typeof table.select !== "function" || typeof table.update !== "function") {
        return 0;
      }
      const q = table.select("id, title, notes, tags, account_id").eq("user_id", userId) as unknown as {
        is?: (col: string, val: null) => { limit?: (n: number) => Promise<{ data?: unknown[]; error?: unknown }> };
        limit?: (n: number) => Promise<{ data?: unknown[]; error?: unknown }>;
      };
      if (typeof q.is !== "function") return 0;
      const scoped = q.is("account_id", null);
      const res = typeof scoped.limit === "function" ? await scoped.limit(200) : await (scoped as unknown as Promise<{ data?: unknown[]; error?: unknown }>);
      if (res?.error || !Array.isArray(res?.data)) return 0;

      let updatedCount = 0;
      for (const raw of res.data as Array<{
        id?: string;
        title?: string | null;
        notes?: string | null;
        tags?: unknown;
        account_id?: string | null;
      }>) {
        if (!raw?.id || raw.account_id) continue;
        if (!isGmailAlertRow(raw)) continue;

        const combinedText = `${raw.title || ""} ${raw.notes || ""}`;
        const tagSet = new Set(Array.isArray(raw.tags) ? raw.tags.map((t) => String(t).toLowerCase()) : []);
        const isCreditCard = tagSet.has("credit_card") || /\bcredit\s*card\b/i.test(combinedText);
        const isCard = isCreditCard || tagSet.has("debit_card") || tagSet.has("card");
        const last4 = extractLastFourFromAlertText(combinedText);
        const bankHint = detectBankHintFromAlertText(combinedText);

        const matchedId = resolveAlertAccountMatch(accounts, {
          bankName: bankHint,
          isCard,
          cardType: isCreditCard ? "CREDIT_CARD" : isCard ? "DEBIT_CARD" : null,
          accountLastFour: isCard ? null : last4,
          cardLastFour: isCard ? last4 : null,
        });

        if (!matchedId) continue;

        const { error: updErr } = await supabaseAdmin
          .from(tableName)
          .update({ account_id: matchedId })
          .eq("id", raw.id)
          .eq("user_id", userId)
          .is("account_id", null);

        if (!updErr) {
          updatedCount += 1;
        }
      }
      return updatedCount;
    } catch (err) {
      logger.warn(`Non-fatal backfill skip for ${tableName}`, "GmailService", {
        userId,
        error: err instanceof Error ? err.message : String(err),
      });
      return 0;
    }
  };

  [linkedExpenses, linkedIncome] = await Promise.all([
    processTable("expenses"),
    processTable("income"),
  ]);

  return { linkedExpenses, linkedIncome };
}
