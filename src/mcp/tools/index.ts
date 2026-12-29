/**
 * MCP Tools Registry for arthaX
 * Registers all financial intelligence, query, and atomic mutation tools on McpServer.
 */

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { Database } from "../../types/database.types";
import { handleGetNetWorth } from "./netWorth";
import { handleListAccounts } from "./accounts";
import { handleGetHoldings } from "./holdings";
import { handleGetBudgets } from "./budgets";
import { handleQueryTransactions } from "./transactions";
import {
  handleRecordExpense,
  handleRecordIncome,
  handleRecordTransfer,
} from "./recordAction";
import { handleGetCashFlowForecast } from "./forecast";
import { safeServerErrorMessage } from "../../utils/apiResponse";

const ISO_DATE_SCHEMA = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Expected YYYY-MM-DD date");
const ACCOUNT_ID_SCHEMA = z
  .string()
  .trim()
  .min(1)
  .max(128)
  .regex(/^[a-zA-Z0-9_-]+$/, "Invalid account ID format");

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
  // 1. Net Worth Tool
  server.tool(
    "get_net_worth",
    "Calculate comprehensive net worth across all asset classes (cash, stocks, mutual funds, bonds, bullion, crypto) and liabilities using arthaX's precision calculation engine.",
    {
      currency: z
        .string()
        .optional()
        .default("INR")
        .describe("Currency code for valuation (default: INR)"),
    },
    async ({ currency }) => {
      try {
        const result = await handleGetNetWorth(db, userId, currency);
        return {
          content: [
            {
              type: "text" as const,
              text: JSON.stringify(result, null, 2),
            },
          ],
        };
      } catch (err: unknown) {
        return mcpErrorResponse(err, "Tool execution failed.");
      }
    }
  );

  // 2. List Accounts Tool
  server.tool(
    "list_accounts",
    "List all bank accounts, credit cards, cash wallets, and investment accounts with current balances and asset/liability classifications.",
    {
      includeArchived: z
        .boolean()
        .optional()
        .default(false)
        .describe("Whether to include archived or closed accounts"),
    },
    async ({ includeArchived }) => {
      try {
        const result = await handleListAccounts(db, userId, includeArchived);
        return {
          content: [
            {
              type: "text" as const,
              text: JSON.stringify(result, null, 2),
            },
          ],
        };
      } catch (err: unknown) {
        return mcpErrorResponse(err, "Tool execution failed.");
      }
    }
  );

  // 3. Portfolio Holdings Tool
  server.tool(
    "get_portfolio_holdings",
    "Retrieve granular investment holdings across stocks, mutual funds, bullion (gold/silver), corporate/PSU bonds, and crypto.",
    {
      assetClass: z
        .enum(["all", "stocks", "mutual_funds", "bullion", "bonds", "crypto"])
        .optional()
        .default("all")
        .describe("Specific asset class to filter by or 'all'"),
    },
    async ({ assetClass }) => {
      try {
        const result = await handleGetHoldings(db, userId, assetClass);
        return {
          content: [
            {
              type: "text" as const,
              text: JSON.stringify(result, null, 2),
            },
          ],
        };
      } catch (err: unknown) {
        return mcpErrorResponse(err, "Tool execution failed.");
      }
    }
  );

  // 4. Budget Status Tool
  server.tool(
    "get_budget_status",
    "Inspect current monthly budgets, category spending limits, actual expenditure, remaining balance, and over-budget warnings.",
    {
      month: z
        .string()
        .optional()
        .describe("Target month in YYYY-MM format (defaults to current month)"),
    },
    async ({ month }) => {
      try {
        const result = await handleGetBudgets(db, userId, month);
        return {
          content: [
            {
              type: "text" as const,
              text: JSON.stringify(result, null, 2),
            },
          ],
        };
      } catch (err: unknown) {
        return mcpErrorResponse(err, "Tool execution failed.");
      }
    }
  );

  // 6. Query Transactions Tool
  server.tool(
    "query_transactions",
    "Search and filter ledger transactions (expenses, incomes, transfers) across accounts, dates, and categories.",
    {
      type: z
        .enum(["all", "expense", "income", "transfer"])
        .optional()
        .default("all")
        .describe("Transaction type filter"),
      accountId: z.string().uuid().optional().describe("Filter by specific account ID"),
      category: z.string().optional().describe("Filter by transaction category"),
      startDate: ISO_DATE_SCHEMA.optional().describe("Start date YYYY-MM-DD"),
      endDate: ISO_DATE_SCHEMA.optional().describe("End date YYYY-MM-DD"),
      limit: z.number().min(1).max(100).optional().default(20).describe("Max records to return"),
    },
    async (filters) => {
      try {
        const result = await handleQueryTransactions(db, userId, filters);
        return {
          content: [
            {
              type: "text" as const,
              text: JSON.stringify(result, null, 2),
            },
          ],
        };
      } catch (err: unknown) {
        return mcpErrorResponse(err, "Failed to query transactions.");
      }
    }
  );

  // 7. Record Expense Tool (Atomic)
  server.tool(
    "record_expense",
    "Atomically record an expense and decrement the associated account balance via PostgreSQL stored procedure.",
    {
      accountId: ACCOUNT_ID_SCHEMA.describe("ID of the account paying for the expense"),
      amount: z.number().positive().describe("Expense amount strictly > 0"),
      category: z.string().min(1).max(100).describe("Expense category (e.g., Food & Dining, Shopping, Utilities)"),
      title: z.string().min(1).max(200).describe("Brief title/merchant of the expense"),
      date: ISO_DATE_SCHEMA.optional().describe("Date of expense (YYYY-MM-DD, defaults to today)"),
      notes: z.string().max(500).optional().describe("Optional context or notes"),
      tags: z.array(z.string().max(64)).max(20).optional().describe("Optional categorization tags"),
      excludeFromCashflow: z.boolean().optional().describe("Exclude from monthly cashflow analytics"),
      refundAmount: z.number().min(0).optional().describe("Partial refund offset in INR"),
      idempotencyKey: z.string().min(4).max(128).optional().describe("Optional idempotency key"),
    },
    async (params) => {
      try {
        const result = await handleRecordExpense(db, userId, params);
        return {
          content: [
            {
              type: "text" as const,
              text: JSON.stringify(result, null, 2),
            },
          ],
        };
      } catch (err: unknown) {
        return mcpErrorResponse(err, "Failed to record expense.");
      }
    }
  );

  // 8. Record Income Tool (Atomic)
  server.tool(
    "record_income",
    "Atomically record income and increment the receiving account balance via PostgreSQL stored procedure.",
    {
      accountId: ACCOUNT_ID_SCHEMA.describe("ID of the account receiving the funds"),
      amount: z.number().positive().describe("Income amount strictly > 0"),
      category: z.string().min(1).max(100).describe("Income category (e.g., Salary, Dividend, Freelance, Rental)"),
      title: z.string().min(1).max(200).describe("Brief title/source of the income"),
      date: ISO_DATE_SCHEMA.optional().describe("Date received (YYYY-MM-DD, defaults to today)"),
      frequency: z.string().max(40).optional().default("ONE_TIME").describe("Frequency (e.g. ONE_TIME, MONTHLY)"),
      notes: z.string().max(500).optional().describe("Optional notes"),
      tags: z.array(z.string().max(64)).max(20).optional().describe("Optional tags"),
      idempotencyKey: z.string().min(4).max(128).optional().describe("Optional idempotency key"),
    },
    async (params) => {
      try {
        const result = await handleRecordIncome(db, userId, params);
        return {
          content: [
            {
              type: "text" as const,
              text: JSON.stringify(result, null, 2),
            },
          ],
        };
      } catch (err: unknown) {
        return mcpErrorResponse(err, "Failed to record income.");
      }
    }
  );

  // 9. Record Transfer Tool (Atomic)
  server.tool(
    "record_transfer",
    "Atomically record an internal fund transfer between two accounts, updating both account balances simultaneously.",
    {
      fromAccountId: ACCOUNT_ID_SCHEMA.describe("Source account ID"),
      toAccountId: ACCOUNT_ID_SCHEMA.describe("Destination account ID"),
      amount: z.number().positive().describe("Transfer amount strictly > 0"),
      date: ISO_DATE_SCHEMA.optional().describe("Date of transfer (YYYY-MM-DD, defaults to today)"),
      notes: z.string().max(500).optional().describe("Optional transfer notes"),
      idempotencyKey: z.string().min(4).max(128).optional().describe("Optional idempotency key"),
    },
    async (params) => {
      try {
        const result = await handleRecordTransfer(db, userId, params);
        return {
          content: [
            {
              type: "text" as const,
              text: JSON.stringify(result, null, 2),
            },
          ],
        };
      } catch (err: unknown) {
        return mcpErrorResponse(err, "Failed to record transfer.");
      }
    }
  );

  // 10. Cash Flow Forecast & Liquidity Runway Tool
  server.tool(
    "get_cash_flow_forecast",
    "Analyze historical cash burn, net monthly savings, liquidity runway months, and upcoming active recurring schedules.",
    {
      monthsHistory: z
        .number()
        .int()
        .min(1)
        .max(24)
        .optional()
        .default(6)
        .describe("Number of historical months to analyze (1-24, defaults to 6)"),
    },
    async ({ monthsHistory }) => {
      try {
        const result = await handleGetCashFlowForecast(db, userId, monthsHistory);
        return {
          content: [
            {
              type: "text" as const,
              text: JSON.stringify(result, null, 2),
            },
          ],
        };
      } catch (err: unknown) {
        return mcpErrorResponse(err, "Tool execution failed.");
      }
    }
  );
}
