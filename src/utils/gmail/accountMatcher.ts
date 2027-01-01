import { validateMonetaryAmount } from "@/utils/money";
import { isCashAccount } from "@/utils/accountGuards";
import { isGenericBankIdentifier, normalizeBankName } from "@/utils/gmailHelpers";
import type { CachedGmailAccount, GmailStatementPayload } from "@/utils/gmail/types";

export interface NewAccountSpec {
  name: string;
  type: string;
  classification: "asset" | "liability";
  initialBalance: number;
  lastFour: string | null;
}

function isLiabilityOrCardAccount(acc: CachedGmailAccount): boolean {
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

export function resolveStatementAccountMatch(params: {
  accounts: CachedGmailAccount[];
  bankName: string;
  meta: NonNullable<GmailStatementPayload["metadata"]>;
}): { targetAccountId: string | undefined; newAccountSpec: NewAccountSpec | null } {
  const { accounts, bankName, meta } = params;
  const bankNorm = normalizeBankName(bankName);
  const maskedLastFour = meta.account_number_masked?.replace(/\D/g, "").slice(-4) || null;
  const rawAccType = String(meta.account_type || "").toUpperCase();
  const bankNameLower = (bankName || "").toLowerCase();
  const isCreditCard = rawAccType === "CREDIT_CARD" || bankNameLower.includes("card");
  const isLiabilityStmt =
    isCreditCard || rawAccType === "OVERDRAFT" || rawAccType === "LOAN";

  const bankSpaceKey = bankNorm.key.replace(/_/g, " ");
  const matchesBankKeyword = (accName: string) => {
    if (isGenericBankIdentifier(bankName)) return false;
    const aLower = accName.toLowerCase().trim();
    if (!aLower) return false;
    return (
      (bankNorm.key.length >= 3 && aLower.includes(bankNorm.key)) ||
      (bankSpaceKey.length >= 3 && aLower.includes(bankSpaceKey)) ||
      aLower.includes(bankNorm.displayName.toLowerCase()) ||
      (bankNorm.key === "sbi" && (aLower.includes("sbi") || aLower.includes("state bank"))) ||
      (bankNorm.key === "indian_bank" &&
        (aLower.includes("indian bank") || aLower.includes("indianbank") || aLower.includes("indbank") || aLower.includes("idib"))) ||
      (bankNorm.key === "hdfc" && aLower.includes("hdfc")) ||
      (bankNorm.key === "icici" && aLower.includes("icici")) ||
      (bankNorm.key === "axis" && aLower.includes("axis")) ||
      (bankNorm.key === "kotak" && aLower.includes("kotak"))
    );
  };

  const compatibleAccounts = (accounts || []).filter((a) => {
    if (isCashAccount(a)) return false;
    return isLiabilityStmt ? isLiabilityOrCardAccount(a) : !isLiabilityOrCardAccount(a);
  });

  let targetAccountId = compatibleAccounts.find((a) => {
    if (maskedLastFour && a.last_four && a.last_four === maskedLastFour) {
      return matchesBankKeyword(a.name);
    }
    return false;
  })?.id;

  if (!targetAccountId) {
    const candidates = compatibleAccounts.filter((a) => {
      if (maskedLastFour && a.last_four && a.last_four !== maskedLastFour) {
        return false;
      }
      return matchesBankKeyword(a.name);
    });

    if (isCreditCard) {
      targetAccountId =
        candidates.find(
          (a) => a.type === "Credit Card" || a.classification === "liability" || a.name.toLowerCase().includes("card")
        )?.id || candidates[0]?.id;
    } else {
      targetAccountId =
        candidates.find((a) => a.type !== "Credit Card" && a.classification !== "liability")?.id ||
        candidates[0]?.id;
    }
  }

  let newAccountSpec: NewAccountSpec | null = null;
  if (!targetAccountId) {
    const initialBal = validateMonetaryAmount(meta.closing_balance || 0, {
      fieldName: "Initial statement balance",
      allowNegative: true,
    });

    let accountType = "Savings Account";
    let classification: "asset" | "liability" = "asset";

    if (rawAccType === "CREDIT_CARD" || bankNameLower.includes("card")) {
      accountType = "Credit Card";
      classification = "liability";
    } else if (rawAccType === "CURRENT") {
      accountType = "Current Account";
    } else if (rawAccType === "SALARY") {
      accountType = "Salary Account";
    } else if (rawAccType === "OVERDRAFT") {
      accountType = "Overdraft Account";
      classification = "liability";
    } else if (rawAccType === "LOAN") {
      accountType = "Loan Account";
      classification = "liability";
    }

    const finalLastFour = maskedLastFour || (meta.account_number_masked ? meta.account_number_masked.slice(-4) : null);

    let accountName = bankNorm.displayName;
    if (accountType === "Credit Card") {
      accountName = accountName
        .replace(/Savings\s*Account/i, "Credit Card")
        .replace(/Bank\s*Account/i, "Credit Card");
      if (!accountName.toLowerCase().includes("card")) {
        accountName = `${accountName} Credit Card`;
      }
    } else if (accountType === "Current Account") {
      accountName = accountName.replace(/Savings\s*Account/i, "Current Account");
    } else if (accountType === "Salary Account") {
      accountName = accountName.replace(/Savings\s*Account/i, "Salary Account");
    } else if (accountType === "Overdraft Account") {
      accountName = accountName.replace(/Savings\s*Account/i, "Overdraft Account");
    } else if (accountType === "Loan Account") {
      accountName = accountName.replace(/Savings\s*Account/i, "Loan Account");
    }

    newAccountSpec = {
      name: accountName,
      type: accountType,
      classification,
      initialBalance: initialBal,
      lastFour: finalLastFour,
    };
  }

  return { targetAccountId, newAccountSpec };
}
