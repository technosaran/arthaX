import {
  getSignedNetExpenseAmount,
  parseExpenseSemantics,
  type ExpenseSemanticInput,
} from "@/utils/transactionSemantics";
import { subMoney, sumMoney } from "@/utils/money";

export interface TransactionLike {
  title?: string | null;
  notes?: string | null;
  tags?: string[] | null;
  category?: string | null;
}

export interface CashflowExpenseLike extends TransactionLike, ExpenseSemanticInput {
  transaction_type?: string | null;
  transfer_id?: string | null;
}

export interface CashflowIncomeLike {
  amount?: number | string | null;
  transaction_type?: string | null;
  transfer_id?: string | null;
}

/**
 * Identifies if a transaction is a family support / allowance transfer.
 * Family transfers are managed exclusively within the Family section and
 * excluded from regular personal expenses and budgets.
 */
export function isFamilyTransfer(item: TransactionLike): boolean {
  if (!item) return false;

  // 1. Check tags array (case-insensitive)
  if (item.tags && Array.isArray(item.tags)) {
    const hasFamilyTag = item.tags.some((t) => {
      const lower = String(t || "").trim().toLowerCase();
      return (
        lower === "family" ||
        lower === "family_support" ||
        lower.startsWith("family_member:")
      );
    });
    if (hasFamilyTag) {
      return true;
    }
  }

  // 2. Check category
  const cat = (item.category || "").toLowerCase().trim();
  if (cat === "family & child care" || cat === "family support" || cat === "family") {
    return true;
  }

  // 3. Check title prefix or patterns
  const title = (item.title || "").toLowerCase().trim();
  if (title.startsWith("money sent to") || title.includes("money sent to")) {
    return true;
  }

  // 4. Check notes for family transfer indicators
  const notes = (item.notes || "").toLowerCase().trim();
  if (notes.includes("family support transfer") || notes.includes("family allowance")) {
    return true;
  }

  return false;
}

/**
 * Authoritative cashflow exclusion check shared by Dashboard and Analytics.
 * Excludes internal transfers, family support transfers, and explicit cashflow exclusions.
 */
export function isTransferOrExcludedExpense(e: CashflowExpenseLike): boolean {
  if (!e) return true;
  const txType = (e.transaction_type || "").toLowerCase();
  if (txType === "transfer_out" || txType === "transfer_in" || txType === "transfer") {
    return true;
  }
  if (e.transfer_id) {
    return true;
  }
  if (isFamilyTransfer(e)) {
    return true;
  }
  const tags = Array.isArray(e.tags) ? e.tags : [];
  if (
    tags.some((t) =>
      ["family", "family_support", "transfer", "internal_transfer"].includes(
        String(t || "").trim().toLowerCase()
      )
    )
  ) {
    return true;
  }
  const cat = (e.category || "").toLowerCase();
  const title = (e.title || "").toLowerCase();
  const notes = (e.notes || "").toLowerCase();
  if (cat.includes("family") && (title.includes("sent") || notes.includes("family transfer"))) {
    return true;
  }
  if (
    title.includes("money sent to") ||
    notes.includes("family support transfer") ||
    notes.includes("family allowance")
  ) {
    return true;
  }
  if (cat === "transfer" || title.startsWith("transfer to") || title.startsWith("transfer from")) {
    return true;
  }
  if (parseExpenseSemantics(e).excludeFromCashflow) {
    return true;
  }
  return false;
}

/**
 * Authoritative income exclusion check shared by Dashboard and Analytics.
 * Excludes internal transfers and refund credits linked as income transfers.
 */
export function isTransferOrExcludedIncome(inc: CashflowIncomeLike): boolean {
  if (!inc) return true;
  const txType = String(inc.transaction_type || "").toLowerCase();
  if (txType === "transfer" || txType === "transfer_in" || txType === "transfer_out" || txType === "refund") {
    return true;
  }
  if (inc.transfer_id) {
    return true;
  }
  return false;
}

/**
 * Computes canonical monthly cashflow totals (totalIncome, totalExpense, netSavings)
 * with identical transfer, family-transfer, and refund semantics.
 */
export function computeMonthlyCashflowTotals(
  expenses: CashflowExpenseLike[],
  incomes: CashflowIncomeLike[]
): { totalIncome: number; totalExpense: number; netSavings: number } {
  const cleanExpenses = expenses.filter((e) => !isTransferOrExcludedExpense(e));
  const cleanIncomes = incomes.filter((i) => !isTransferOrExcludedIncome(i));

  const totalExpense = Math.max(0, sumMoney(cleanExpenses.map((e) => getSignedNetExpenseAmount(e))));
  const totalIncome = sumMoney(cleanIncomes.map((i) => Number(i.amount) || 0));
  const netSavings = subMoney(totalIncome, totalExpense);
  return { totalIncome, totalExpense, netSavings };
}
