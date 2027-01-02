/**
 * MCP Resources for arthaX
 * Exposes read-only contextual snapshot URIs for portfolio, accounts, budgets, dashboard, goals, recurring, calendar, and taxonomy.
 */

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { Database } from "../../types/database.types";
import { MASTER_EXPENSE_CATEGORIES } from "../../utils/categoryTaxonomy";
import { handleGetNetWorth } from "../tools/netWorth";
import { handleListAccounts } from "../tools/accounts";
import { handleGetBudgets } from "../tools/budgets";
import { handleListGoals } from "../tools/goals";
import { handleListRecurringRules } from "../tools/recurring";
import { handleGetDashboardSummary, handleGetFinancialCalendar } from "../tools/analyticsAndOps";

export function registerMcpResources(
  server: McpServer,
  db: SupabaseClient<Database>,
  userId: string
) {
  server.resource(
    "portfolio-summary",
    "arthax://portfolio/summary",
    async (uri) => {
      const summary = await handleGetNetWorth(db, userId, "INR");
      return {
        contents: [
          {
            uri: uri.href,
            text: JSON.stringify(summary, null, 2),
            mimeType: "application/json",
          },
        ],
      };
    }
  );

  server.resource(
    "accounts-list",
    "arthax://accounts",
    async (uri) => {
      const accounts = await handleListAccounts(db, userId, false);
      return {
        contents: [
          {
            uri: uri.href,
            text: JSON.stringify(accounts, null, 2),
            mimeType: "application/json",
          },
        ],
      };
    }
  );

  server.resource(
    "budgets-status",
    "arthax://budgets",
    async (uri) => {
      const budgets = await handleGetBudgets(db, userId);
      return {
        contents: [
          {
            uri: uri.href,
            text: JSON.stringify(budgets, null, 2),
            mimeType: "application/json",
          },
        ],
      };
    }
  );

  server.resource(
    "dashboard-summary",
    "arthax://dashboard",
    async (uri) => {
      const dashboard = await handleGetDashboardSummary(db, userId);
      return {
        contents: [
          {
            uri: uri.href,
            text: JSON.stringify(dashboard, null, 2),
            mimeType: "application/json",
          },
        ],
      };
    }
  );

  server.resource(
    "goals-list",
    "arthax://goals",
    async (uri) => {
      const goals = await handleListGoals(db, userId);
      return {
        contents: [
          {
            uri: uri.href,
            text: JSON.stringify(goals, null, 2),
            mimeType: "application/json",
          },
        ],
      };
    }
  );

  server.resource(
    "recurring-rules",
    "arthax://recurring",
    async (uri) => {
      const rules = await handleListRecurringRules(db, userId, true);
      return {
        contents: [
          {
            uri: uri.href,
            text: JSON.stringify(rules, null, 2),
            mimeType: "application/json",
          },
        ],
      };
    }
  );

  server.resource(
    "financial-calendar",
    "arthax://calendar",
    async (uri) => {
      const calendar = await handleGetFinancialCalendar(db, userId, 90);
      return {
        contents: [
          {
            uri: uri.href,
            text: JSON.stringify(calendar, null, 2),
            mimeType: "application/json",
          },
        ],
      };
    }
  );

  server.resource(
    "expense-categories",
    "arthax://taxonomy/categories",
    async (uri) => ({
      contents: [
        {
          uri: uri.href,
          text: JSON.stringify({ expenseCategories: MASTER_EXPENSE_CATEGORIES }, null, 2),
          mimeType: "application/json",
        },
      ],
    })
  );
}
