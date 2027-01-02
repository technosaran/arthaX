/**
 * MCP Tools Registry for arthaX
 * Registers full-spectrum financial intelligence, query, and atomic mutation tools on McpServer.
 */

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { Database } from "../../types/database.types";
import { safeServerErrorMessage } from "../../utils/apiResponse";
import { handleGetNetWorth } from "./netWorth";
import {
  handleCreateAccount,
  handleDeleteAccount,
  handleListAccounts,
  handleUpdateAccount,
} from "./accounts";
import { handleGetHoldings } from "./holdings";
import { handleGetBudgets, handleManageBudget } from "./budgets";
import { handleQueryTransactions } from "./transactions";
import {
  handleDeleteTransaction,
  handleRecordExpense,
  handleRecordIncome,
  handleRecordTransfer,
  handleUpdateTransaction,
} from "./recordAction";
import { handleGetCashFlowForecast } from "./forecast";
import { handleListGoals, handleManageGoal } from "./goals";
import {
  handleListRecurringRules,
  handleManageRecurringRule,
  RECURRING_FREQUENCIES,
} from "./recurring";
import { handleManageFamily } from "./family";
import { handleManageClassificationRules } from "./classification";
import { handleManageFixedDeposits, handleManageLoans } from "./loansAndFds";
import {
  handleGetPassiveIncomeSummary,
  handleManageVehicles,
  handleManageWealthVault,
} from "./wealthAndVehicles";
import {
  handleManageBonds,
  handleManageBullion,
  handleManageFnoPositions,
  handleManageForexPositions,
  handleManageMutualFunds,
  handleManageStocks,
} from "./investments";
import {
  handleAskFinancialAdvisor,
  handleGetDashboardSummary,
  handleGetFinancialCalendar,
  handleGetMoneyInsights,
  handleGetTaxAnalysis,
  handleManageLedgerJournals,
  handleManageReconciliation,
} from "./analyticsAndOps";

const ISO_DATE_SCHEMA = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Expected YYYY-MM-DD date");
const MONTH_YEAR_SCHEMA = z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/, "Expected YYYY-MM month");
const ACCOUNT_ID_SCHEMA = z
  .string()
  .trim()
  .min(1)
  .max(128)
  .regex(/^[a-zA-Z0-9_-]+$/, "Invalid account ID format");

function mcpSuccessResponse(result: unknown) {
  return {
    content: [
      {
        type: "text" as const,
        text: JSON.stringify(result, null, 2),
      },
    ],
  };
}

function mcpErrorResponse(err: unknown, fallback: string) {
  return {
    content: [{ type: "text" as const, text: `Error: ${safeServerErrorMessage(err, fallback)}` }],
    isError: true,
  };
}

export function registerMcpTools(
  server: McpServer,
  db: SupabaseClient<Database>,
  userId: string
) {
  /* ======================================================================== */
  /* 1. WEALTH, DASHBOARD, INSIGHTS & FORECASTING                             */
  /* ======================================================================== */
  server.tool(
    "get_net_worth",
    "Calculate comprehensive net worth across all asset classes (cash, stocks, mutual funds, bonds, bullion, crypto) and liabilities using arthaX's precision calculation engine.",
    {
      currency: z.string().optional().default("INR").describe("Currency code for valuation (INR or USD, default: INR)"),
    },
    async ({ currency }) => {
      try {
        return mcpSuccessResponse(await handleGetNetWorth(db, userId, currency));
      } catch (err: unknown) {
        return mcpErrorResponse(err, "Tool execution failed.");
      }
    }
  );

  server.tool(
    "get_dashboard_summary",
    "Get the monthly financial overview including total income, total expenses, savings rate, active accounts, goals, and recent transactions.",
    {
      month: MONTH_YEAR_SCHEMA.optional().describe("Target month in YYYY-MM format (defaults to current month)"),
    },
    async ({ month }) => {
      try {
        return mcpSuccessResponse(await handleGetDashboardSummary(db, userId, month));
      } catch (err: unknown) {
        return mcpErrorResponse(err, "Failed to load dashboard summary.");
      }
    }
  );

  server.tool(
    "get_cash_flow_forecast",
    "Analyze historical cash burn, net monthly savings, liquidity runway months, and upcoming active recurring schedules.",
    {
      monthsHistory: z.number().int().min(1).max(24).optional().default(6).describe("Historical months to analyze (1-24)"),
    },
    async ({ monthsHistory }) => {
      try {
        return mcpSuccessResponse(await handleGetCashFlowForecast(db, userId, monthsHistory));
      } catch (err: unknown) {
        return mcpErrorResponse(err, "Tool execution failed.");
      }
    }
  );

  server.tool(
    "get_money_insights",
    "Compute spending analytics, top categories, top merchants, monthly trends, recurring vs discretionary split, and AI insight callouts.",
    {
      period: z.enum(["month", "last_month", "12m", "ytd", "custom"]).optional().default("month"),
      fromDate: ISO_DATE_SCHEMA.optional().describe("Required when period is 'custom' (YYYY-MM-DD)"),
      toDate: ISO_DATE_SCHEMA.optional().describe("Required when period is 'custom' (YYYY-MM-DD)"),
      categories: z.array(z.string().max(100)).optional().describe("Optional category filter list"),
    },
    async (params) => {
      try {
        return mcpSuccessResponse(await handleGetMoneyInsights(db, userId, params));
      } catch (err: unknown) {
        return mcpErrorResponse(err, "Failed to compute money insights.");
      }
    }
  );

  server.tool(
    "get_financial_calendar",
    "List upcoming financial obligations and milestones: EMIs, credit card due dates, recurring bills, SIPs, FD/bond maturities, insurance renewals, and statutory tax deadlines.",
    {
      days: z.number().int().min(7).max(365).optional().default(90).describe("Lookahead window in days (7-365)"),
    },
    async ({ days }) => {
      try {
        return mcpSuccessResponse(await handleGetFinancialCalendar(db, userId, days));
      } catch (err: unknown) {
        return mcpErrorResponse(err, "Failed to load financial calendar.");
      }
    }
  );

  server.tool(
    "get_passive_income_summary",
    "Summarize confirmed dividends, interest/bond coupons, rental income, declared upcoming payouts, and annualized passive income run-rate.",
    {},
    async () => {
      try {
        return mcpSuccessResponse(await handleGetPassiveIncomeSummary(db, userId));
      } catch (err: unknown) {
        return mcpErrorResponse(err, "Failed to compute passive income summary.");
      }
    }
  );

  server.tool(
    "get_tax_analysis",
    "Compute Indian FY/AY realized capital gains (LTCG/STCG across stocks & mutual funds), F&O income, estimated tax liability + cess, and 80C/80CCD/80D/24b deduction estimates.",
    {
      assessmentYear: z.string().optional().describe("Assessment year e.g. '2026-2027' or '2027-2028'"),
      taxSlabRate: z.number().min(0).max(0.45).optional().default(0.3).describe("Marginal slab rate (0 to 0.45)"),
    },
    async (params) => {
      try {
        return mcpSuccessResponse(await handleGetTaxAnalysis(db, userId, params));
      } catch (err: unknown) {
        return mcpErrorResponse(err, "Failed to compute tax analysis.");
      }
    }
  );

  server.tool(
    "ask_financial_advisor",
    "Ask natural-language financial questions or run deterministic What-If simulations (e.g. 'What if I buy a ₹15 lakh car with ₹3 lakh down payment?'). Never mutates live data.",
    {
      question: z.string().min(2).max(1000).describe("Financial question or hypothetical What-If scenario"),
    },
    async ({ question }) => {
      try {
        return mcpSuccessResponse(await handleAskFinancialAdvisor(db, userId, question));
      } catch (err: unknown) {
        return mcpErrorResponse(err, "Failed to evaluate financial advisory query.");
      }
    }
  );

  /* ======================================================================== */
  /* 2. TRANSACTIONS (QUERY, RECORD, UPDATE, DELETE, RULES)                   */
  /* ======================================================================== */
  server.tool(
    "query_transactions",
    "Search and filter ledger transactions (expenses, incomes, transfers) across accounts, dates, month, keyword search, and categories.",
    {
      type: z.enum(["all", "expense", "income", "transfer"]).optional().default("all").describe("Transaction type filter"),
      accountId: z.string().uuid().optional().describe("Filter by specific account ID"),
      category: z.string().optional().describe("Filter by transaction category"),
      month: MONTH_YEAR_SCHEMA.optional().describe("Filter by month YYYY-MM"),
      search: z.string().max(120).optional().describe("Keyword search across title, notes, and category"),
      startDate: ISO_DATE_SCHEMA.optional().describe("Start date YYYY-MM-DD"),
      endDate: ISO_DATE_SCHEMA.optional().describe("End date YYYY-MM-DD"),
      limit: z.number().min(1).max(100).optional().default(20).describe("Max records to return"),
    },
    async (filters) => {
      try {
        return mcpSuccessResponse(await handleQueryTransactions(db, userId, filters));
      } catch (err: unknown) {
        return mcpErrorResponse(err, "Failed to query transactions.");
      }
    }
  );

  server.tool(
    "record_expense",
    "Atomically record an expense and decrement the associated account balance via PostgreSQL stored procedure. Accepts accountId OR accountName (e.g. 'HDFC').",
    {
      accountId: ACCOUNT_ID_SCHEMA.optional().nullable().describe("ID of the account paying for the expense"),
      accountName: z.string().max(120).optional().nullable().describe("Account name or last-4 digits if accountId is omitted"),
      amount: z.number().positive().describe("Expense amount strictly > 0"),
      category: z.string().min(1).max(100).describe("Expense category (e.g., Food & Dining, Groceries & Essentials, Shopping & Lifestyle)"),
      title: z.string().min(1).max(200).describe("Brief title/merchant of the expense"),
      date: ISO_DATE_SCHEMA.optional().describe("Date of expense (YYYY-MM-DD, defaults to today IST)"),
      notes: z.string().max(500).optional().describe("Optional context or notes"),
      tags: z.array(z.string().max(64)).max(20).optional().describe("Optional categorization tags"),
      excludeFromCashflow: z.boolean().optional().describe("Exclude from monthly cashflow analytics"),
      refundAmount: z.number().min(0).optional().describe("Partial refund offset in INR"),
      refundIncomeId: z.string().uuid().optional().nullable().describe("Optional linked refund income UUID"),
      splits: z
        .array(
          z.object({
            category: z.string().min(1).max(80),
            amount: z.number().positive(),
            note: z.string().max(120).optional(),
          })
        )
        .max(20)
        .optional()
        .describe("Optional multi-category expense splits"),
      idempotencyKey: z.string().min(4).max(128).optional().describe("Optional idempotency key"),
    },
    async (params) => {
      try {
        return mcpSuccessResponse(await handleRecordExpense(db, userId, params));
      } catch (err: unknown) {
        return mcpErrorResponse(err, "Failed to record expense.");
      }
    }
  );

  server.tool(
    "record_income",
    "Atomically record income and increment the receiving account balance via PostgreSQL stored procedure. Accepts accountId OR accountName.",
    {
      accountId: ACCOUNT_ID_SCHEMA.optional().nullable().describe("ID of the account receiving the funds"),
      accountName: z.string().max(120).optional().nullable().describe("Account name or last-4 digits if accountId is omitted"),
      amount: z.number().positive().describe("Income amount strictly > 0"),
      category: z.string().min(1).max(100).describe("Income category (e.g., Salary, Dividend, Freelance, Rental, Bonus)"),
      title: z.string().min(1).max(200).describe("Brief title/source of the income"),
      date: ISO_DATE_SCHEMA.optional().describe("Date received (YYYY-MM-DD, defaults to today IST)"),
      frequency: z.string().max(40).optional().default("ONE_TIME").describe("Frequency (e.g. ONE_TIME, MONTHLY)"),
      notes: z.string().max(500).optional().describe("Optional notes"),
      tags: z.array(z.string().max(64)).max(20).optional().describe("Optional tags"),
      idempotencyKey: z.string().min(4).max(128).optional().describe("Optional idempotency key"),
    },
    async (params) => {
      try {
        return mcpSuccessResponse(await handleRecordIncome(db, userId, params));
      } catch (err: unknown) {
        return mcpErrorResponse(err, "Failed to record income.");
      }
    }
  );

  server.tool(
    "record_transfer",
    "Atomically record an internal fund transfer between two accounts, updating both balances simultaneously. Accepts IDs or account names.",
    {
      fromAccountId: ACCOUNT_ID_SCHEMA.optional().describe("Source account ID"),
      fromAccountName: z.string().max(120).optional().describe("Source account name if fromAccountId is omitted"),
      toAccountId: ACCOUNT_ID_SCHEMA.optional().describe("Destination account ID"),
      toAccountName: z.string().max(120).optional().describe("Destination account name if toAccountId is omitted"),
      amount: z.number().positive().describe("Transfer amount strictly > 0"),
      date: ISO_DATE_SCHEMA.optional().describe("Date of transfer (YYYY-MM-DD, defaults to today IST)"),
      notes: z.string().max(500).optional().describe("Optional transfer notes"),
      idempotencyKey: z.string().min(4).max(128).optional().describe("Optional idempotency key"),
    },
    async (params) => {
      try {
        return mcpSuccessResponse(await handleRecordTransfer(db, userId, params));
      } catch (err: unknown) {
        return mcpErrorResponse(err, "Failed to record transfer.");
      }
    }
  );

  server.tool(
    "update_transaction",
    "Atomically edit an existing expense or income transaction (title, amount, category, account, date, notes, tags, splits) and adjust account balance & ledger journal.",
    {
      id: z.string().uuid().describe("Transaction UUID to update"),
      type: z.enum(["expense", "income"]).describe("Transaction type"),
      title: z.string().min(1).max(200).optional(),
      amount: z.number().positive().optional(),
      category: z.string().min(1).max(100).optional(),
      accountId: z.string().uuid().optional().nullable(),
      accountName: z.string().max(120).optional().nullable(),
      date: ISO_DATE_SCHEMA.optional(),
      frequency: z.string().max(40).optional(),
      notes: z.string().max(500).optional().nullable(),
      tags: z.array(z.string().max(64)).max(20).optional(),
      excludeFromCashflow: z.boolean().optional(),
      refundAmount: z.number().min(0).optional().nullable(),
      splits: z
        .array(z.object({ category: z.string().min(1).max(80), amount: z.number().positive(), note: z.string().max(120).optional() }))
        .max(20)
        .optional()
        .nullable(),
    },
    async (params) => {
      try {
        return mcpSuccessResponse(await handleUpdateTransaction(db, userId, params));
      } catch (err: unknown) {
        return mcpErrorResponse(err, "Failed to update transaction.");
      }
    }
  );

  server.tool(
    "delete_transaction",
    "Atomically delete/reverse an expense, income, or transfer transaction, restoring account balances and posting a reversal ledger journal.",
    {
      id: z.string().uuid().describe("Transaction UUID to delete"),
      type: z.enum(["expense", "income", "transfer"]).describe("Transaction type"),
    },
    async (params) => {
      try {
        return mcpSuccessResponse(await handleDeleteTransaction(db, userId, params));
      } catch (err: unknown) {
        return mcpErrorResponse(err, "Failed to delete transaction.");
      }
    }
  );

  server.tool(
    "manage_classification_rules",
    "List, create, or delete auto-classification rules for bank narrations/UPI VPAs, or trigger bulk transaction reclassification.",
    {
      action: z.enum(["list", "create", "delete", "reclassify_all"]),
      ruleId: z.string().max(128).optional().describe("Required for 'delete'"),
      matchField: z.enum(["NARATION_CONTAINS", "COUNTERPARTY", "UPI_VPA"]).optional(),
      matchPattern: z.string().min(2).max(100).optional(),
      assignedCategory: z.string().min(2).max(50).optional(),
      assignedType: z.enum(["EXPENSE", "INCOME", "TRANSFER", "INVESTMENT", "REFUND"]).optional(),
    },
    async (params) => {
      try {
        return mcpSuccessResponse(await handleManageClassificationRules(db, userId, params));
      } catch (err: unknown) {
        return mcpErrorResponse(err, "Failed to manage classification rules.");
      }
    }
  );

  /* ======================================================================== */
  /* 3. ACCOUNTS & BUDGETS                                                    */
  /* ======================================================================== */
  server.tool(
    "list_accounts",
    "List all bank accounts, credit cards, cash wallets, and investment accounts with current balances and asset/liability classifications.",
    {
      includeArchived: z.boolean().optional().default(false).describe("Whether to include archived or closed accounts"),
    },
    async ({ includeArchived }) => {
      try {
        return mcpSuccessResponse(await handleListAccounts(db, userId, includeArchived));
      } catch (err: unknown) {
        return mcpErrorResponse(err, "Tool execution failed.");
      }
    }
  );

  server.tool(
    "create_account",
    "Create a new bank account, credit card, wallet, or investment account.",
    {
      name: z.string().min(1).max(120),
      type: z.string().min(1).max(60).describe("e.g. SAVINGS, CURRENT, CREDIT, WALLET, CASH, INVESTMENT"),
      classification: z.enum(["asset", "liability"]).optional().default("asset"),
      balance: z.number().min(0).optional().default(0),
      lastFour: z.string().regex(/^(?:\d{1,4}|CASH)$/).optional().nullable(),
      creditLimit: z.number().min(0).optional().nullable(),
      billingCycleDay: z.number().int().min(1).max(31).optional().nullable(),
      paymentDueDay: z.number().int().min(1).max(31).optional().nullable(),
      rewardPoints: z.number().int().min(0).optional().nullable(),
      aprPct: z.number().min(0).max(100).optional().nullable(),
      nomineeName: z.string().max(120).optional().nullable(),
      nomineeRelation: z.string().max(60).optional().nullable(),
    },
    async (params) => {
      try {
        return mcpSuccessResponse(await handleCreateAccount(db, userId, params));
      } catch (err: unknown) {
        return mcpErrorResponse(err, "Failed to create account.");
      }
    }
  );

  server.tool(
    "update_account",
    "Update account name, type, balance (or credit/debit/set balanceAdjustment), or credit card metadata (credit limit, due day, reward points).",
    {
      accountId: z.string().uuid().describe("Account UUID"),
      name: z.string().min(1).max(120).optional(),
      type: z.string().min(1).max(60).optional(),
      classification: z.enum(["asset", "liability"]).optional(),
      balance: z.number().optional(),
      balanceAdjustment: z
        .object({
          operation: z.enum(["credit", "debit", "set"]),
          amount: z.number().min(0),
        })
        .optional(),
      lastFour: z.string().regex(/^\d{1,4}$/).optional().nullable(),
      creditLimit: z.number().min(0).optional().nullable(),
      billingCycleDay: z.number().int().min(1).max(31).optional().nullable(),
      paymentDueDay: z.number().int().min(1).max(31).optional().nullable(),
      rewardPoints: z.number().int().min(0).optional().nullable(),
      aprPct: z.number().min(0).max(100).optional().nullable(),
      nomineeName: z.string().max(120).optional().nullable(),
      nomineeRelation: z.string().max(60).optional().nullable(),
    },
    async (params) => {
      try {
        return mcpSuccessResponse(await handleUpdateAccount(db, userId, params));
      } catch (err: unknown) {
        return mcpErrorResponse(err, "Failed to update account.");
      }
    }
  );

  server.tool(
    "delete_account",
    "Delete an account card. Requires force=true if linked transfers exist.",
    {
      accountId: z.string().uuid().describe("Account UUID"),
      force: z.boolean().optional().default(false).describe("Cascade-delete linked transfers/statements if true"),
    },
    async ({ accountId, force }) => {
      try {
        return mcpSuccessResponse(await handleDeleteAccount(db, userId, accountId, force));
      } catch (err: unknown) {
        return mcpErrorResponse(err, "Failed to delete account.");
      }
    }
  );

  server.tool(
    "get_budget_status",
    "Inspect current monthly budgets, category spending limits, actual expenditure, remaining balance, and over-budget warnings.",
    {
      month: z.string().optional().describe("Target month in YYYY-MM format (defaults to current month)"),
    },
    async ({ month }) => {
      try {
        return mcpSuccessResponse(await handleGetBudgets(db, userId, month));
      } catch (err: unknown) {
        return mcpErrorResponse(err, "Tool execution failed.");
      }
    }
  );

  server.tool(
    "manage_budget",
    "Create, batch-create, update, or delete monthly/quarterly/yearly category budgets.",
    {
      action: z.enum(["create", "batch_create", "update", "delete"]),
      id: z.string().uuid().optional().describe("Required for 'update' and 'delete'"),
      category: z.string().min(1).max(100).optional(),
      amount: z.number().positive().optional(),
      period: z.enum(["monthly", "quarterly", "yearly"]).optional(),
      monthYear: MONTH_YEAR_SCHEMA.optional(),
      alertThreshold: z.number().int().min(1).max(100).optional(),
      notes: z.string().max(500).optional().nullable(),
      items: z
        .array(
          z.object({
            category: z.string().min(1).max(100),
            amount: z.number().positive(),
            period: z.enum(["monthly", "quarterly", "yearly"]).optional(),
            monthYear: MONTH_YEAR_SCHEMA.optional(),
            alertThreshold: z.number().int().min(1).max(100).optional(),
            notes: z.string().max(500).optional().nullable(),
          })
        )
        .max(100)
        .optional(),
    },
    async (params) => {
      try {
        return mcpSuccessResponse(await handleManageBudget(db, userId, params));
      } catch (err: unknown) {
        return mcpErrorResponse(err, "Failed to manage budget.");
      }
    }
  );

  /* ======================================================================== */
  /* 4. GOALS, RECURRING RULES & FAMILY                                       */
  /* ======================================================================== */
  server.tool(
    "list_goals",
    "List all financial & family goals with saved amounts, remaining targets, progress %, priority, and status.",
    {
      status: z.enum(["active", "completed", "paused"]).optional(),
      search: z.string().max(120).optional(),
      limit: z.number().int().min(1).max(200).optional(),
    },
    async (filters) => {
      try {
        return mcpSuccessResponse(await handleListGoals(db, userId, filters));
      } catch (err: unknown) {
        return mcpErrorResponse(err, "Failed to list goals.");
      }
    }
  );

  server.tool(
    "manage_goal",
    "Create, update, deposit/withdraw contributions, or delete a financial goal.",
    {
      action: z.enum(["create", "update", "deposit", "delete"]),
      id: z.string().uuid().optional().describe("Goal UUID (required for update, deposit, delete)"),
      title: z.string().min(1).max(150).optional(),
      targetAmount: z.number().positive().optional(),
      currentAmount: z.number().min(0).optional(),
      targetDate: ISO_DATE_SCHEMA.optional().nullable(),
      category: z.string().max(80).optional(),
      icon: z.string().max(50).optional(),
      priority: z.enum(["CRITICAL", "HIGH", "MEDIUM", "LOW"]).optional(),
      monthlySip: z.number().min(0).optional(),
      linkedAccountIds: z.array(z.string().uuid()).max(20).optional(),
      assignedMembers: z.array(z.string().max(80)).max(30).optional().nullable(),
      status: z.enum(["active", "completed", "paused"]).optional(),
      notes: z.string().max(1000).optional().nullable(),
      depositType: z.enum(["add", "withdraw"]).optional(),
      depositAmount: z.number().positive().optional(),
      depositNote: z.string().max(300).optional().nullable(),
    },
    async (params) => {
      try {
        return mcpSuccessResponse(await handleManageGoal(db, userId, params));
      } catch (err: unknown) {
        return mcpErrorResponse(err, "Failed to manage goal.");
      }
    }
  );

  server.tool(
    "list_recurring_rules",
    "List recurring bills, subscriptions, EMIs, SIPs, and automated income or transfer schedules.",
    {
      activeOnly: z.boolean().optional().default(false),
    },
    async ({ activeOnly }) => {
      try {
        return mcpSuccessResponse(await handleListRecurringRules(db, userId, activeOnly));
      } catch (err: unknown) {
        return mcpErrorResponse(err, "Failed to list recurring rules.");
      }
    }
  );

  server.tool(
    "manage_recurring_rule",
    "Create, update, toggle active state, execute immediately (run_now), or delete a recurring rule.",
    {
      action: z.enum(["create", "update", "toggle_active", "run_now", "delete"]),
      id: z.string().uuid().optional(),
      title: z.string().min(1).max(150).optional(),
      amount: z.number().positive().optional(),
      transactionType: z.enum(["expense", "income", "transfer"]).optional(),
      category: z.string().max(80).optional(),
      fromAccountId: z.string().uuid().optional().nullable(),
      fromAccountName: z.string().max(120).optional().nullable(),
      toAccountId: z.string().uuid().optional().nullable(),
      toAccountName: z.string().max(120).optional().nullable(),
      frequency: z.enum(RECURRING_FREQUENCIES).optional(),
      startDate: ISO_DATE_SCHEMA.optional(),
      nextRunDate: ISO_DATE_SCHEMA.optional(),
      isActive: z.boolean().optional(),
      notes: z.string().max(500).optional().nullable(),
      runNow: z.boolean().optional(),
    },
    async (params) => {
      try {
        return mcpSuccessResponse(await handleManageRecurringRule(db, userId, params));
      } catch (err: unknown) {
        return mcpErrorResponse(err, "Failed to manage recurring rule.");
      }
    }
  );

  server.tool(
    "manage_family",
    "Manage family members, monthly allowances, and log or assign family support transfers.",
    {
      action: z.enum(["list", "create_member", "update_member", "delete_member", "log_transfer", "assign_transfer"]),
      memberId: z.string().uuid().optional(),
      expenseId: z.string().uuid().optional(),
      name: z.string().max(100).optional(),
      relationship: z.string().max(60).optional(),
      role: z.enum(["admin", "member", "dependent", "viewer"]).optional(),
      monthlyAllowance: z.number().min(0).optional(),
      currentSpending: z.number().min(0).optional(),
      avatarColor: z.string().max(30).optional(),
      phone: z.string().max(30).optional().nullable(),
      email: z.string().max(120).optional().nullable(),
      upiVpa: z.string().max(200).optional().nullable(),
      aliases: z.array(z.string().max(100)).max(20).optional().nullable(),
      amount: z.number().positive().optional(),
      accountId: z.string().uuid().optional().nullable(),
      accountName: z.string().max(120).optional().nullable(),
      transferDate: ISO_DATE_SCHEMA.optional(),
      notes: z.string().max(500).optional().nullable(),
    },
    async (params) => {
      try {
        return mcpSuccessResponse(await handleManageFamily(db, userId, params));
      } catch (err: unknown) {
        return mcpErrorResponse(err, "Failed to manage family records.");
      }
    }
  );

  /* ======================================================================== */
  /* 5. INVESTMENTS, LOANS, FIXED DEPOSITS, WEALTH VAULT & VEHICLES           */
  /* ======================================================================== */
  server.tool(
    "get_portfolio_holdings",
    "Retrieve granular investment holdings across stocks, mutual funds, bullion (gold/silver), corporate/PSU bonds, and crypto.",
    {
      assetClass: z.enum(["all", "stocks", "mutual_funds", "bullion", "bonds", "crypto"]).optional().default("all"),
    },
    async ({ assetClass }) => {
      try {
        return mcpSuccessResponse(await handleGetHoldings(db, userId, assetClass));
      } catch (err: unknown) {
        return mcpErrorResponse(err, "Tool execution failed.");
      }
    }
  );

  server.tool(
    "manage_loans",
    "List, create, update, or delete loans (Home, Vehicle, Personal, Education, Business) with automatic EMI and amortization calculations.",
    {
      action: z.enum(["list", "create", "update", "delete"]),
      id: z.string().uuid().optional(),
      name: z.string().max(160).optional(),
      loanType: z.enum(["HOME", "VEHICLE", "PERSONAL", "EDUCATION", "BUSINESS", "OTHER"]).optional(),
      lender: z.string().max(120).optional(),
      originalPrincipal: z.number().positive().optional(),
      outstandingPrincipal: z.number().min(0).optional(),
      annualInterestRate: z.number().min(0).max(100).optional(),
      rateType: z.enum(["FIXED", "FLOATING"]).optional(),
      tenureMonths: z.number().int().min(1).max(600).optional(),
      remainingMonths: z.number().int().min(0).max(600).optional().nullable(),
      emiAmount: z.number().min(0).optional(),
      paymentFrequency: z.enum(["MONTHLY", "QUARTERLY", "CUSTOM"]).optional(),
      emiDueDay: z.number().int().min(1).max(31).optional().nullable(),
      startDate: ISO_DATE_SCHEMA.optional().nullable(),
      maturityDate: ISO_DATE_SCHEMA.optional().nullable(),
      status: z.enum(["ACTIVE", "CLOSED", "PREPAID", "MORATORIUM"]).optional(),
      linkedAccountId: z.string().uuid().optional().nullable(),
      notes: z.string().max(500).optional().nullable(),
    },
    async (params) => {
      try {
        return mcpSuccessResponse(await handleManageLoans(db, userId, params));
      } catch (err: unknown) {
        return mcpErrorResponse(err, "Failed to manage loans.");
      }
    }
  );

  server.tool(
    "manage_fixed_deposits",
    "List, create, update, or delete fixed deposits (FDs) with Python AFCE maturity and premature withdrawal valuations.",
    {
      action: z.enum(["list", "create", "update", "delete"]),
      id: z.string().uuid().optional(),
      bankName: z.string().max(160).optional(),
      depositName: z.string().max(160).optional(),
      principalAmount: z.number().positive().optional(),
      interestRatePct: z.number().min(0).max(50).optional(),
      compoundingFrequency: z.enum(["MONTHLY", "QUARTERLY", "HALF_YEARLY", "ANNUAL"]).optional(),
      payoutMethod: z.enum(["CUMULATIVE", "MONTHLY_PAYOUT", "QUARTERLY_PAYOUT", "ANNUAL_PAYOUT"]).optional(),
      startDate: ISO_DATE_SCHEMA.optional(),
      maturityDate: ISO_DATE_SCHEMA.optional(),
      maturityAmount: z.number().min(0).optional().nullable(),
      prematurePenaltyPct: z.number().min(0).max(10).optional(),
      tdsDeducted: z.number().min(0).optional(),
      autoRenew: z.boolean().optional(),
      status: z.enum(["ACTIVE", "MATURED", "PREMATURELY_CLOSED"]).optional(),
      linkedAccountId: z.string().uuid().optional().nullable(),
      nomineeName: z.string().max(120).optional().nullable(),
      nomineeRelation: z.string().max(60).optional().nullable(),
      notes: z.string().max(500).optional().nullable(),
    },
    async (params) => {
      try {
        return mcpSuccessResponse(await handleManageFixedDeposits(db, userId, params));
      } catch (err: unknown) {
        return mcpErrorResponse(err, "Failed to manage fixed deposits.");
      }
    }
  );

  server.tool(
    "manage_wealth_vault",
    "List, create, update, or delete Wealth Vault records across Real Estate properties, Insurance policies, and Retirement accounts (EPF, PPF, NPS, VPF).",
    {
      action: z.enum(["list", "create", "update", "delete"]),
      kind: z.enum(["real_estate", "insurance", "retirement"]).optional(),
      id: z.string().uuid().optional(),
      name: z.string().max(160).optional(),
      propertyType: z.enum(["RESIDENTIAL", "COMMERCIAL", "LAND", "REIT_PHYSICAL", "OTHER"]).optional(),
      purchaseCost: z.number().min(0).optional(),
      currentValuation: z.number().min(0).optional(),
      outstandingLoan: z.number().min(0).optional(),
      linkedLoanAccountId: z.string().uuid().optional().nullable(),
      monthlyRentalIncome: z.number().min(0).optional(),
      monthlyMaintenanceExpense: z.number().min(0).optional(),
      annualPropertyTax: z.number().min(0).optional(),
      purchaseDate: ISO_DATE_SCHEMA.optional().nullable(),
      policyName: z.string().max(160).optional(),
      provider: z.string().max(120).optional(),
      policyType: z.enum(["LIFE", "TERM", "HEALTH", "CRITICAL_ILLNESS", "MOTOR", "HOME", "OTHER"]).optional(),
      policyNumberMasked: z.string().max(40).optional().nullable(),
      coverageAmount: z.number().min(0).optional(),
      premiumAmount: z.number().min(0).optional(),
      premiumFrequency: z.enum(["MONTHLY", "QUARTERLY", "HALF_YEARLY", "ANNUAL", "SINGLE"]).optional(),
      renewalDate: ISO_DATE_SCHEMA.optional().nullable(),
      isActive: z.boolean().optional(),
      accountName: z.string().max(160).optional(),
      schemeType: z.enum(["EPF", "PPF", "NPS", "VPF", "SUPERANNUATION", "OTHER"]).optional(),
      currentBalance: z.number().min(0).optional(),
      monthlyContribution: z.number().min(0).optional(),
      expectedReturnPct: z.number().min(0).max(30).optional(),
      maturityDate: ISO_DATE_SCHEMA.optional().nullable(),
      nomineeName: z.string().max(120).optional().nullable(),
      nomineeRelation: z.string().max(60).optional().nullable(),
      nomineeSharePct: z.number().min(1).max(100).optional().nullable(),
      notes: z.string().max(500).optional().nullable(),
    },
    async (params) => {
      try {
        return mcpSuccessResponse(await handleManageWealthVault(db, userId, params));
      } catch (err: unknown) {
        return mcpErrorResponse(err, "Failed to manage wealth vault.");
      }
    }
  );

  server.tool(
    "manage_vehicles",
    "List, create, update, or delete vehicle assets with automatic annual depreciation modeling.",
    {
      action: z.enum(["list", "create", "update", "delete"]),
      id: z.string().uuid().optional(),
      name: z.string().max(160).optional(),
      vehicleType: z.enum(["CAR", "TWO_WHEELER", "EV", "OTHER"]).optional(),
      registrationMasked: z.string().max(32).optional().nullable(),
      purchaseCost: z.number().min(0).optional(),
      currentEstimatedValue: z.number().min(0).optional(),
      annualDepreciationPct: z.number().min(0).max(100).optional(),
      purchaseDate: ISO_DATE_SCHEMA.optional().nullable(),
      linkedLoanId: z.string().uuid().optional().nullable(),
      linkedInsuranceId: z.string().uuid().optional().nullable(),
      notes: z.string().max(500).optional().nullable(),
    },
    async (params) => {
      try {
        return mcpSuccessResponse(await handleManageVehicles(db, userId, params));
      } catch (err: unknown) {
        return mcpErrorResponse(err, "Failed to manage vehicles.");
      }
    }
  );

  server.tool(
    "manage_stocks",
    "Buy stocks, log corporate actions or sales (SELL, DIVIDEND, BONUS, SPLIT, RIGHTS, BUYBACK), update/delete holdings, or list stock transactions.",
    {
      action: z.enum(["buy", "corporate_action", "update_holding", "delete_holding", "list_transactions"]),
      holdingId: z.string().uuid().optional(),
      symbol: z.string().max(30).optional(),
      exchange: z.enum(["NSE", "BSE"]).optional(),
      companyName: z.string().max(200).optional(),
      sector: z.string().max(80).optional(),
      quantity: z.number().nonnegative().optional(),
      price: z.number().nonnegative().optional(),
      amount: z.number().nonnegative().optional(),
      charges: z.number().nonnegative().optional(),
      splitRatio: z.number().positive().optional().nullable(),
      txType: z
        .enum(["BUY", "SELL", "DIVIDEND", "DIVIDEND_REINVEST", "SPLIT", "BONUS", "RIGHTS", "DEMERGER", "MERGER_IN", "MERGER_OUT", "BUYBACK"])
        .optional(),
      transactionDate: ISO_DATE_SCHEMA.optional(),
      accountId: z.string().uuid().optional().nullable(),
      targetPrice: z.number().positive().optional().nullable(),
      stopLoss: z.number().positive().optional().nullable(),
      notes: z.string().max(500).optional().nullable(),
    },
    async (params) => {
      try {
        return mcpSuccessResponse(await handleManageStocks(db, userId, params));
      } catch (err: unknown) {
        return mcpErrorResponse(err, "Failed to manage stocks.");
      }
    }
  );

  server.tool(
    "manage_mutual_funds",
    "Add lumpsum/SIP mutual fund holdings, record redemptions/switches/dividends, update/delete holdings, or list MF transactions.",
    {
      action: z.enum(["buy_or_sip", "transaction", "update_holding", "delete_holding", "list_transactions"]),
      holdingId: z.string().uuid().optional(),
      schemeCode: z.string().max(60).optional(),
      schemeName: z.string().max(300).optional(),
      fundHouse: z.string().max(120).optional(),
      category: z.string().max(80).optional(),
      folioNumber: z.string().max(80).optional(),
      units: z.number().nonnegative().optional(),
      nav: z.number().nonnegative().optional(),
      amount: z.number().nonnegative().optional(),
      isSipActive: z.boolean().optional(),
      sipAmount: z.number().min(0).optional(),
      sipFrequency: z.enum(["WEEKLY", "MONTHLY", "QUARTERLY"]).optional(),
      sipDay: z.number().int().min(1).max(31).optional(),
      txType: z.enum(["BUY", "SELL", "REDEEM", "SIP", "SWITCH_IN", "SWITCH_OUT", "DIVIDEND", "DIVIDEND_REINVEST", "BONUS", "SPLIT"]).optional(),
      transactionDate: ISO_DATE_SCHEMA.optional(),
      accountId: z.string().uuid().optional().nullable(),
      notes: z.string().max(500).optional().nullable(),
    },
    async (params) => {
      try {
        return mcpSuccessResponse(await handleManageMutualFunds(db, userId, params));
      } catch (err: unknown) {
        return mcpErrorResponse(err, "Failed to manage mutual funds.");
      }
    }
  );

  server.tool(
    "manage_bullion",
    "Add gold/silver holdings, record BUY/SELL transactions, update/delete holdings, or list bullion transactions.",
    {
      action: z.enum(["add_holding", "record_transaction", "update_holding", "delete_holding", "list_transactions"]),
      holdingId: z.string().uuid().optional(),
      metal: z.enum(["GOLD", "SILVER"]).optional(),
      name: z.string().max(200).optional(),
      itemType: z.enum(["COIN", "BAR", "JEWELRY", "SOVEREIGN", "BULLION", "UTENSIL", "OTHER"]).optional(),
      purity: z.string().max(20).optional(),
      purityPercentage: z.number().min(0.1).max(100).optional(),
      weightGrams: z.number().positive().optional(),
      quantity: z.number().positive().optional(),
      pricePerGram: z.number().min(0).optional(),
      makingCharges: z.number().min(0).optional(),
      taxGst: z.number().min(0).optional(),
      totalAmount: z.number().min(0).optional(),
      txType: z.enum(["BUY", "SELL"]).optional(),
      transactionDate: ISO_DATE_SCHEMA.optional(),
      storageLocation: z.string().max(120).optional(),
      notes: z.string().max(1000).optional().nullable(),
    },
    async (params) => {
      try {
        return mcpSuccessResponse(await handleManageBullion(db, userId, params));
      } catch (err: unknown) {
        return mcpErrorResponse(err, "Failed to manage bullion.");
      }
    }
  );

  server.tool(
    "manage_bonds",
    "Add bond/SGB holdings, log BUY/SELL/COUPON_PAYOUT/MATURITY_REDEMPTION transactions, update/delete holdings, or list bond transactions.",
    {
      action: z.enum(["add_holding", "record_transaction", "update_holding", "delete_holding", "list_transactions"]),
      holdingId: z.string().uuid().optional(),
      isin: z.string().max(16).optional(),
      name: z.string().max(200).optional(),
      issuerName: z.string().max(200).optional(),
      bondType: z.enum(["CORPORATE", "GOVERNMENT", "STATE_DEVELOPMENT", "SGB", "TAX_FREE", "OTHER"]).optional(),
      platform: z.enum(["INDIABONDS", "GOLDENPI", "ZERODHA", "WINT_WEALTH", "OTHER"]).optional(),
      faceValue: z.number().positive().optional(),
      quantity: z.number().positive().optional(),
      price: z.number().min(0).optional(),
      amount: z.number().positive().optional(),
      couponRate: z.number().min(0).optional(),
      couponFrequency: z.enum(["MONTHLY", "QUARTERLY", "SEMI_ANNUAL", "ANNUAL", "CUMULATIVE_AT_MATURITY"]).optional(),
      nextCouponDate: ISO_DATE_SCHEMA.optional().nullable(),
      maturityDate: ISO_DATE_SCHEMA.optional(),
      creditRating: z.string().max(50).optional(),
      txType: z.enum(["BUY", "SELL", "COUPON_PAYOUT", "MATURITY_REDEMPTION"]).optional(),
      transactionDate: ISO_DATE_SCHEMA.optional(),
      notes: z.string().max(1000).optional().nullable(),
    },
    async (params) => {
      try {
        return mcpSuccessResponse(await handleManageBonds(db, userId, params));
      } catch (err: unknown) {
        return mcpErrorResponse(err, "Failed to manage bonds.");
      }
    }
  );

  server.tool(
    "manage_fno_positions",
    "List F&O positions & Greeks/charges valuation, open new CE/PE/FUT positions, square off (full or partial), or update targets/LTP.",
    {
      action: z.enum(["list", "open_position", "square_off", "update_position"]),
      id: z.string().uuid().optional(),
      symbol: z.string().max(30).optional(),
      instrumentType: z.enum(["CE", "PE", "FUT"]).optional(),
      strikePrice: z.number().positive().optional().nullable(),
      expiryDate: ISO_DATE_SCHEMA.optional(),
      side: z.enum(["BUY", "SELL"]).optional(),
      product: z.enum(["NRML", "MIS", "CNC"]).optional(),
      lotSize: z.number().int().positive().optional(),
      lots: z.number().positive().optional(),
      avgPrice: z.number().min(0).optional(),
      ltp: z.number().min(0).optional().nullable(),
      exitPrice: z.number().min(0).optional(),
      quantity: z.number().positive().optional().nullable(),
      targetPrice: z.number().positive().optional().nullable(),
      stopLoss: z.number().positive().optional().nullable(),
      strategyName: z.string().max(100).optional(),
      notes: z.string().max(500).optional().nullable(),
    },
    async (params) => {
      try {
        return mcpSuccessResponse(await handleManageFnoPositions(db, userId, params));
      } catch (err: unknown) {
        return mcpErrorResponse(err, "Failed to manage F&O positions.");
      }
    }
  );

  server.tool(
    "manage_forex_positions",
    "List Forex positions with live FX valuations, open new positions, square off (full or partial), update, or delete positions.",
    {
      action: z.enum(["list", "open_position", "square_off", "update_position", "delete_position"]),
      id: z.string().uuid().optional(),
      pair: z.string().max(15).optional(),
      direction: z.enum(["LONG", "SHORT"]).optional(),
      marketType: z.enum(["SPOT", "CURRENCY_FUTURES", "CURRENCY_OPTIONS", "FORWARD"]).optional(),
      units: z.number().positive().optional(),
      entryRate: z.number().positive().optional(),
      currentRate: z.number().positive().optional().nullable(),
      exitRate: z.number().positive().optional(),
      marginUsed: z.number().min(0).optional(),
      marginCurrency: z.string().length(3).optional(),
      fees: z.number().min(0).optional(),
      feeCurrency: z.string().length(3).optional(),
      broker: z.string().max(80).optional().nullable(),
      openedAt: ISO_DATE_SCHEMA.optional(),
      exitDate: ISO_DATE_SCHEMA.optional(),
      notes: z.string().max(500).optional().nullable(),
    },
    async (params) => {
      try {
        return mcpSuccessResponse(await handleManageForexPositions(db, userId, params));
      } catch (err: unknown) {
        return mcpErrorResponse(err, "Failed to manage forex positions.");
      }
    }
  );

  /* ======================================================================== */
  /* 6. DOUBLE-ENTRY LEDGER & RECONCILIATION                                  */
  /* ======================================================================== */
  server.tool(
    "manage_ledger_journals",
    "Inspect double-entry ledger journals & trial balance, or post a balanced manual adjustment/reversal journal.",
    {
      action: z.enum(["list", "post_manual"]),
      limit: z.number().int().min(1).max(200).optional().default(50),
      entryDate: ISO_DATE_SCHEMA.optional(),
      description: z.string().min(2).max(250).optional(),
      entryType: z.enum(["ORIGINAL", "REVERSAL", "ADJUSTMENT"]).optional(),
      currency: z.string().length(3).optional(),
      postings: z
        .array(
          z.object({
            accountCode: z.string().min(1).max(80),
            direction: z.enum(["DEBIT", "CREDIT"]),
            amount: z.number().positive(),
            memo: z.string().max(200).optional(),
          })
        )
        .min(2)
        .max(20)
        .optional(),
    },
    async (params) => {
      try {
        return mcpSuccessResponse(await handleManageLedgerJournals(db, userId, params));
      } catch (err: unknown) {
        return mcpErrorResponse(err, "Failed to manage ledger journals.");
      }
    }
  );

  server.tool(
    "manage_reconciliation",
    "List data/balance reconciliation issues, trigger a fresh workspace reconciliation scan, or approve/resolve/dismiss an issue.",
    {
      action: z.enum(["list", "refresh", "approve", "resolve", "dismiss"]),
      issueId: z.string().uuid().optional().describe("Required for approve, resolve, or dismiss"),
      resolutionNote: z.string().max(500).optional(),
    },
    async (params) => {
      try {
        return mcpSuccessResponse(await handleManageReconciliation(db, userId, params));
      } catch (err: unknown) {
        return mcpErrorResponse(err, "Failed to manage reconciliation issues.");
      }
    }
  );
}
