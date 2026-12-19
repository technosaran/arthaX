import { escapeCsvCell } from "@/utils/csvExport";
import { getLocalDateString } from "@/utils/monthUtils";
import {
  exportAccountsPDF,
  exportBudgetsPDF,
  exportExpensesPDF,
  exportIncomePDF,
  exportLedgerPDF,
  exportMasterPortfolioPDF,
  type PdfAccountItem,
  type PdfBudgetItem,
  type PdfExpenseItem,
  type PdfIncomeItem,
} from "@/utils/pdfExport";

export interface ExportAccountRow extends PdfAccountItem {
  created_at?: string | null;
}

export interface ExportExpenseRow extends PdfExpenseItem {
  created_at?: string | null;
}

export interface ExportIncomeRow extends PdfIncomeItem {
  created_at?: string | null;
}

export interface ExportTransferRow {
  id?: string;
  from_account_id?: string | null;
  to_account_id?: string | null;
  amount: number | string;
  transfer_date: string;
  notes?: string | null;
  created_at?: string | null;
}

export interface ExportBudgetRow extends PdfBudgetItem {
  notes?: string | null;
}

export interface WorkspaceExportDataset {
  accounts: ExportAccountRow[];
  income: ExportIncomeRow[];
  expenses: ExportExpenseRow[];
  budgets: ExportBudgetRow[];
  transfers: ExportTransferRow[];
  settings: Record<string, unknown> | null;
}

interface CsvLedgerEntry {
  id?: string;
  date: string;
  type: "DEBIT" | "CREDIT" | "TRANSFER";
  title: string;
  category: string;
  account_id?: string | null;
  amount: number;
  notes?: string | null;
  created_at?: string | null;
}

function formatCsvMoney(val: unknown): string {
  const num = Number(val);
  return Number.isFinite(num) ? num.toFixed(2) : "0.00";
}

function triggerFileDownload(content: string, fileName: string, mimeType: string = "text/csv;charset=utf-8;") {
  const isCSV = fileName.endsWith(".csv");
  const payload = isCSV && !content.startsWith("\uFEFF") ? "\uFEFF" + content : content;
  const blob = new Blob([payload], { type: mimeType });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.setAttribute("href", url);
  link.setAttribute("download", fileName);
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  setTimeout(() => URL.revokeObjectURL(url), 2000);
}

export function buildExpensesCSV(expenses: ExportExpenseRow[], accounts: ExportAccountRow[]): string {
  const headers = ["Expense Title", "Amount (INR)", "Category", "Expense Date", "Paid From Account", "Notes", "Voucher ID"];
  const rows = expenses.map((item) => {
    const acc = accounts.find((a) => a.id === item.account_id);
    return [
      escapeCsvCell(item.title),
      formatCsvMoney(item.amount),
      escapeCsvCell(item.category),
      escapeCsvCell(item.expense_date),
      escapeCsvCell(acc ? acc.name : "Unlinked"),
      escapeCsvCell(item.notes || ""),
      escapeCsvCell(item.id),
    ];
  });
  return [headers.map((h) => escapeCsvCell(h)).join(","), ...rows.map((r) => r.join(","))].join("\r\n");
}

export function buildIncomeCSV(income: ExportIncomeRow[], accounts: ExportAccountRow[]): string {
  const headers = ["Income Stream", "Amount (INR)", "Category", "Frequency", "Received Date", "Deposited Into Account", "Notes", "Voucher ID"];
  const rows = income.map((item) => {
    const acc = accounts.find((a) => a.id === item.account_id);
    return [
      escapeCsvCell(item.title),
      formatCsvMoney(item.amount),
      escapeCsvCell(item.category),
      escapeCsvCell(item.frequency),
      escapeCsvCell(item.received_date),
      escapeCsvCell(acc ? acc.name : "Unlinked"),
      escapeCsvCell(item.notes || ""),
      escapeCsvCell(item.id),
    ];
  });
  return [headers.map((h) => escapeCsvCell(h)).join(","), ...rows.map((r) => r.join(","))].join("\r\n");
}

export function buildLedgerCSV(
  income: ExportIncomeRow[],
  expenses: ExportExpenseRow[],
  accounts: ExportAccountRow[],
  transfers: ExportTransferRow[] = []
): string {
  const headers = ["Voucher ID", "Date", "Type", "Title", "Category", "Account Name", "Account Type", "Debit (INR)", "Credit (INR)", "Notes", "Created At"];
  const entries: CsvLedgerEntry[] = [
    ...expenses.map((e) => ({
      id: e.id,
      date: e.expense_date,
      type: "DEBIT" as const,
      title: e.title || "",
      category: e.category || "",
      account_id: e.account_id,
      amount: Number(e.amount) || 0,
      notes: e.notes,
      created_at: e.created_at,
    })),
    ...income.map((i) => ({
      id: i.id,
      date: i.received_date,
      type: "CREDIT" as const,
      title: i.title || "",
      category: i.category || "",
      account_id: i.account_id,
      amount: Number(i.amount) || 0,
      notes: i.notes,
      created_at: i.created_at,
    })),
    ...transfers.map((tr) => {
      const fromAcc = accounts.find((a) => a.id === tr.from_account_id);
      const toAcc = accounts.find((a) => a.id === tr.to_account_id);
      return {
        id: tr.id,
        date: tr.transfer_date,
        type: "TRANSFER" as const,
        title: `Transfer: ${fromAcc?.name || "Source"} -> ${toAcc?.name || "Destination"}`,
        category: "Transfer",
        account_id: tr.from_account_id,
        amount: Number(tr.amount) || 0,
        notes: tr.notes,
        created_at: tr.created_at,
      };
    }),
  ];
  entries.sort((a, b) => new Date(b.date).getTime() - new Date(a.date).getTime());

  const rows = entries.map((item) => {
    const acc = accounts.find((a) => a.id === item.account_id);
    const debitVal = item.type === "DEBIT" ? formatCsvMoney(item.amount) : "";
    const creditVal = item.type === "CREDIT" ? formatCsvMoney(item.amount) : "";
    return [
      escapeCsvCell(item.id),
      escapeCsvCell(item.date),
      escapeCsvCell(item.type),
      escapeCsvCell(item.title),
      escapeCsvCell(item.category),
      escapeCsvCell(acc ? acc.name : "Unlinked"),
      escapeCsvCell(acc ? acc.type : "-"),
      debitVal,
      creditVal,
      escapeCsvCell(item.notes || ""),
      escapeCsvCell(item.created_at),
    ];
  });
  return [headers.map((h) => escapeCsvCell(h)).join(","), ...rows.map((r) => r.join(","))].join("\r\n");
}

export function buildBudgetsCSV(budgets: ExportBudgetRow[]): string {
  const headers = ["Category", "Month / Year", "Budget Limit (INR)", "Period", "Alert Threshold (%)", "Notes", "Budget ID"];
  const rows = budgets.map((b) => [
    escapeCsvCell(b.category),
    escapeCsvCell(b.month_year),
    formatCsvMoney(b.amount),
    escapeCsvCell(b.period || "monthly"),
    escapeCsvCell(Number.isFinite(Number(b.alert_threshold)) ? Number(b.alert_threshold) : 80),
    escapeCsvCell(b.notes || ""),
    escapeCsvCell(b.id),
  ]);
  return [headers.map((h) => escapeCsvCell(h)).join(","), ...rows.map((r) => r.join(","))].join("\r\n");
}

export function buildAccountsCSV(accounts: ExportAccountRow[]): string {
  const headers = ["Account Name", "Account Type", "Current Balance (INR)", "Last 4 Digits / Ref", "Created At", "Account ID"];
  const rows = accounts.map((a) => [
    escapeCsvCell(a.name),
    escapeCsvCell(a.type),
    formatCsvMoney(a.balance),
    escapeCsvCell(a.last_four || ""),
    escapeCsvCell(a.created_at),
    escapeCsvCell(a.id),
  ]);
  return [headers.map((h) => escapeCsvCell(h)).join(","), ...rows.map((r) => r.join(","))].join("\r\n");
}

export type WorkspaceExportTarget =
  | "all_json"
  | "all_csv"
  | "expenses"
  | "income"
  | "ledger"
  | "budgets"
  | "accounts"
  | "ledger_pdf"
  | "expenses_pdf"
  | "income_pdf"
  | "budgets_pdf"
  | "accounts_pdf"
  | "master_pdf";

export interface ExportOutcomeToast {
  title: string;
  message: string;
  variant: "success" | "info" | "error";
  shouldRefreshCounts?: boolean;
}

export async function runWorkspaceExport(
  target: WorkspaceExportTarget,
  deps: {
    fetchAllData: () => Promise<WorkspaceExportDataset>;
    getFreshAccessToken: () => Promise<string | null>;
  }
): Promise<ExportOutcomeToast> {
  const dateStr = getLocalDateString(new Date(), "Asia/Kolkata");

  try {
    if (target === "all_json") {
      let serverBundle: Record<string, unknown> | null = null;
      try {
        const token = await deps.getFreshAccessToken();
        const headers: Record<string, string> = {};
        if (token) headers["Authorization"] = `Bearer ${token}`;
        const exportRes = await fetch("/api/v1/workspace/export?format=json", { headers });
        if (exportRes.ok) {
          const json = await exportRes.json();
          serverBundle = (json.data ?? json) as Record<string, unknown>;
        }
      } catch {
        // Fallback to direct client fetch below
      }

      const { accounts, income, expenses, budgets, settings } = await deps.fetchAllData();
      const serverTransfers = serverBundle?.transfers;
      const totalItems =
        accounts.length +
        income.length +
        expenses.length +
        budgets.length +
        (Array.isArray(serverTransfers) ? serverTransfers.length : 0);

      if (totalItems === 0 && !serverBundle) {
        return { title: "No Data", message: "No records found in database to export.", variant: "info" };
      }

      const backupObject = serverBundle
        ? {
            app: "arthaX",
            version: "2.0",
            export_timestamp: new Date().toISOString(),
            ...serverBundle,
            budgets,
            user_settings: settings,
          }
        : {
            app: "arthaX",
            version: "1.0",
            export_timestamp: new Date().toISOString(),
            summary: {
              accounts_count: accounts.length,
              income_count: income.length,
              expenses_count: expenses.length,
              budgets_count: budgets.length,
              total_transactions: income.length + expenses.length,
              total_records: totalItems,
            },
            user_settings: settings,
            accounts,
            income,
            expenses,
            budgets,
          };

      triggerFileDownload(JSON.stringify(backupObject, null, 2), `arthaX_backup_${dateStr}.json`, "application/json");
      return {
        title: "Backup Ready",
        message: `Complete JSON backup (${totalItems} items) downloaded.`,
        variant: "success",
        shouldRefreshCounts: true,
      };
    }

    const data = await deps.fetchAllData();
    const { accounts, income, expenses, budgets, transfers } = data;

    switch (target) {
      case "expenses":
        if (expenses.length === 0) return { title: "No Data", message: "There are no expenses to export.", variant: "info" };
        triggerFileDownload(buildExpensesCSV(expenses, accounts), `arthaX_expenses_${dateStr}.csv`);
        return { title: "Export Ready", message: `${expenses.length} expenses exported to CSV.`, variant: "success" };

      case "income":
        if (income.length === 0) return { title: "No Data", message: "There are no income records to export.", variant: "info" };
        triggerFileDownload(buildIncomeCSV(income, accounts), `arthaX_income_${dateStr}.csv`);
        return { title: "Export Ready", message: `${income.length} income records exported to CSV.`, variant: "success" };

      case "ledger": {
        const totalTx = income.length + expenses.length + transfers.length;
        if (totalTx === 0) return { title: "No Data", message: "There are no transactions in ledger to export.", variant: "info" };
        triggerFileDownload(buildLedgerCSV(income, expenses, accounts, transfers), `arthaX_Consolidated_Ledger_${dateStr}.csv`);
        return { title: "Export Ready", message: `${totalTx} transactions exported to CSV.`, variant: "success" };
      }

      case "budgets":
        if (budgets.length === 0) return { title: "No Data", message: "There are no budget targets to export.", variant: "info" };
        triggerFileDownload(buildBudgetsCSV(budgets), `arthaX_budgets_${dateStr}.csv`);
        return { title: "Export Ready", message: `${budgets.length} budget limits exported to CSV.`, variant: "success" };

      case "accounts":
        if (accounts.length === 0) return { title: "No Data", message: "There are no accounts to export.", variant: "info" };
        triggerFileDownload(buildAccountsCSV(accounts), `arthaX_accounts_${dateStr}.csv`);
        return { title: "Export Ready", message: `${accounts.length} accounts exported to CSV.`, variant: "success" };

      case "all_csv": {
        const tasks: Array<() => void> = [];
        if (income.length > 0 || expenses.length > 0 || transfers.length > 0) {
          tasks.push(() => triggerFileDownload(buildLedgerCSV(income, expenses, accounts, transfers), `arthaX_Consolidated_Ledger_${dateStr}.csv`));
        }
        if (expenses.length > 0) {
          tasks.push(() => triggerFileDownload(buildExpensesCSV(expenses, accounts), `arthaX_expenses_${dateStr}.csv`));
        }
        if (income.length > 0) {
          tasks.push(() => triggerFileDownload(buildIncomeCSV(income, accounts), `arthaX_income_${dateStr}.csv`));
        }
        if (budgets.length > 0) {
          tasks.push(() => triggerFileDownload(buildBudgetsCSV(budgets), `arthaX_budgets_${dateStr}.csv`));
        }
        if (accounts.length > 0) {
          tasks.push(() => triggerFileDownload(buildAccountsCSV(accounts), `arthaX_accounts_${dateStr}.csv`));
        }
        if (tasks.length === 0) return { title: "No Data", message: "No records found in database to export.", variant: "info" };

        for (let i = 0; i < tasks.length; i += 1) {
          tasks[i]();
          if (i < tasks.length - 1) {
            await new Promise((resolve) => setTimeout(resolve, 300));
          }
        }
        return { title: "Bulk Export Complete", message: `${tasks.length} CSV files downloaded.`, variant: "success" };
      }

      case "ledger_pdf":
        if (income.length === 0 && expenses.length === 0) return { title: "No Data", message: "There are no transactions to export.", variant: "info" };
        await exportLedgerPDF(income, expenses, accounts);
        return { title: "PDF Ready", message: "Consolidated Ledger Statement downloaded.", variant: "success" };

      case "expenses_pdf":
        if (expenses.length === 0) return { title: "No Data", message: "There are no expenses to export.", variant: "info" };
        await exportExpensesPDF(expenses, accounts);
        return { title: "PDF Ready", message: "Expenses Statement downloaded.", variant: "success" };

      case "income_pdf":
        if (income.length === 0) return { title: "No Data", message: "There are no income records to export.", variant: "info" };
        await exportIncomePDF(income, accounts);
        return { title: "PDF Ready", message: "Income Streams Statement downloaded.", variant: "success" };

      case "budgets_pdf":
        if (budgets.length === 0) return { title: "No Data", message: "There are no budgets configured to export.", variant: "info" };
        await exportBudgetsPDF(budgets, expenses);
        return { title: "PDF Ready", message: "Category Budgets Statement downloaded.", variant: "success" };

      case "accounts_pdf":
        if (accounts.length === 0) return { title: "No Data", message: "There are no accounts to export.", variant: "info" };
        await exportAccountsPDF(accounts);
        return { title: "PDF Ready", message: "Bank & Liquid Accounts Statement downloaded.", variant: "success" };

      case "master_pdf": {
        const total = accounts.length + income.length + expenses.length + budgets.length;
        if (total === 0) return { title: "No Data", message: "No records found in database to export.", variant: "info" };
        await exportMasterPortfolioPDF(accounts, income, expenses, budgets);
        return { title: "PDF Ready", message: "Comprehensive Portfolio Statement downloaded.", variant: "success" };
      }
    }
  } catch (err) {
    console.error(`Workspace export (${target}) failed:`, err);
    return { title: "Export Failed", message: "Could not complete workspace export.", variant: "error" };
  }
}
