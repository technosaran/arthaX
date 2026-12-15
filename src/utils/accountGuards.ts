export const DEFAULT_CASH_ID = "00000000-0000-0000-0000-000000000001";

export interface AccountGuardCandidate {
  id?: string | null;
  name?: string | null;
  type?: string | null;
  last_four?: string | null;
}

/**
 * Returns true if the account represents the built-in Liquid Cash / Cash in Hand wallet.
 */
export function isCashAccount(acc: AccountGuardCandidate): boolean {
  const cleanName = (acc.name || "").trim().toLowerCase();
  const cleanType = (acc.type || "").trim().toLowerCase();
  const cleanLastFour = (acc.last_four || "").trim().toUpperCase();

  return (
    acc.id === DEFAULT_CASH_ID ||
    cleanType === "liquid cash" ||
    cleanType === "cash" ||
    cleanName === "cash in hand" ||
    cleanName === "cash wallet" ||
    cleanLastFour === "CASH"
  );
}

/**
 * Returns true if the account is an investment / demat / brokerage card.
 */
export function isDematAccount(acc: AccountGuardCandidate): boolean {
  const cleanName = (acc.name || "").trim().toLowerCase();
  const cleanType = (acc.type || "").trim().toLowerCase();

  return (
    cleanType.toUpperCase() === "INVESTMENT" ||
    cleanType.includes("demat") ||
    cleanType.includes("trading") ||
    cleanName.includes("zerodha") ||
    cleanName.includes("demat") ||
    cleanName.includes("trading")
  );
}

/**
 * Returns true if the account is the integrated Zerodha / Kite brokerage card.
 */
export function isZerodhaAccount(acc: AccountGuardCandidate): boolean {
  const cleanName = (acc.name || "").trim().toLowerCase();
  return cleanName.includes("zerodha") || cleanName.includes("kite");
}

/**
 * Returns true if the account stores broker / demat cash margin rather than holdings.
 */
export function isBrokerCashAccount(acc: AccountGuardCandidate): boolean {
  const cleanType = (acc.type || "").trim().toLowerCase();
  return (
    isZerodhaAccount(acc) ||
    cleanType === "investment" ||
    cleanType.includes("demat") ||
    cleanType.includes("broker")
  );
}

/**
 * Returns a human-accurate asset allocation label for an account so broker margin cash
 * is never mislabeled as an equity/investment holding slice in charts.
 */
export function getAccountAllocationLabel(acc: AccountGuardCandidate): string {
  if (isZerodhaAccount(acc)) {
    return "Broker Cash (Zerodha margin)";
  }
  const cleanType = (acc.type || "").trim();
  if (cleanType.toUpperCase() === "INVESTMENT") {
    return "Broker Cash";
  }
  return cleanType || (acc.name || "").trim() || "Other";
}

/**
 * Returns a user-facing protection reason if the account cannot be deleted, or null if deletable.
 */
export function getProtectedAccountReason(acc: AccountGuardCandidate): string | null {
  if (isCashAccount(acc)) {
    return "Cash in Hand is a permanent built-in card and cannot be deleted.";
  }
  if (isZerodhaAccount(acc)) {
    return "Zerodha Trading & Demat is an integrated account and cannot be deleted here.";
  }
  return null;
}
