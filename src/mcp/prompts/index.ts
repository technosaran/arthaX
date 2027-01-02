/**
 * MCP Prompts for arthaX
 * Provides structured financial audit, rebalancing, tax planning, and transaction logging prompt templates.
 */

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";

export function registerMcpPrompts(server: McpServer) {
  server.prompt(
    "financial_health_audit",
    "Run an end-to-end sovereign wealth and financial health diagnostic on the user's arthaX portfolio.",
    {
      riskTolerance: z
        .enum(["conservative", "moderate", "aggressive"])
        .optional()
        .default("moderate")
        .describe("User's risk tolerance profile"),
    },
    ({ riskTolerance }) => ({
      messages: [
        {
          role: "user" as const,
          content: {
            type: "text" as const,
            text: `Please conduct a comprehensive financial health audit for my arthaX portfolio with a ${riskTolerance} risk profile.
Follow these steps:
1. Call 'get_net_worth' and 'get_dashboard_summary' to evaluate my total net worth, liquid cash, liabilities, and monthly cashflow.
2. Call 'list_accounts' and 'manage_loans' (action='list') to check emergency reserves and high-interest debt.
3. Call 'get_budget_status', 'get_cash_flow_forecast', and 'list_goals' to inspect spending velocity, runway, and goal progress.
4. Provide actionable recommendations categorized into: Immediate Liquidity & Safety, Budget Optimization, Debt Strategy, and Long-Term Asset Allocation.`,
          },
        },
      ],
    })
  );

  server.prompt(
    "portfolio_risk_rebalance",
    "Analyze multi-asset allocation (stocks, mutual funds, bullion, bonds, crypto) against target diversification.",
    {
      targetEquityPercent: z
        .number()
        .min(0)
        .max(100)
        .optional()
        .default(60)
        .describe("Target percentage for equities (stocks + mutual funds)"),
    },
    ({ targetEquityPercent }) => ({
      messages: [
        {
          role: "user" as const,
          content: {
            type: "text" as const,
            text: `Please analyze my arthaX investment portfolio against a target equity allocation of ${targetEquityPercent}%.
Follow these steps:
1. Call 'get_portfolio_holdings' with assetClass='all' and 'manage_wealth_vault' (action='list') to review all holdings.
2. Call 'get_net_worth' to see the exact current percentage allocation across each asset class.
3. Call 'get_tax_analysis' to understand LTCG/STCG implications before suggesting sales.
4. Outline a tax-efficient rebalancing plan to align the portfolio with the target weights.`,
          },
        },
      ],
    })
  );

  server.prompt(
    "monthly_close_and_reconcile",
    "Review month-end cashflow, budget variances, upcoming obligations, and reconciliation issues.",
    {
      month: z.string().optional().describe("Target month YYYY-MM (optional)"),
    },
    ({ month }) => ({
      messages: [
        {
          role: "user" as const,
          content: {
            type: "text" as const,
            text: `Help me close and review my finances${month ? ` for ${month}` : " for this month"}:
1. Call 'get_dashboard_summary' and 'get_money_insights' to inspect cashflow, top categories, and top merchants.
2. Call 'get_budget_status' to check over-budget categories.
3. Call 'get_financial_calendar' (days=45) to preview upcoming bills, EMIs, SIPs, and renewals.
4. Call 'manage_reconciliation' (action='list') and 'manage_ledger_journals' (action='list') to verify ledger balance and open issues.`,
          },
        },
      ],
    })
  );

  server.prompt(
    "log_financial_entry",
    "Guided workflow to log an expense, income, transfer, or investment accurately in arthaX.",
    {
      description: z.string().describe("Plain-English description of what to log (e.g. 'Spent 450 on Swiggy from HDFC')"),
    },
    ({ description }) => ({
      messages: [
        {
          role: "user" as const,
          content: {
            type: "text" as const,
            text: `Log this financial action in my arthaX workspace: "${description}"
1. If needed, call 'list_accounts' to confirm the exact account name/ID (note that 'record_expense', 'record_income', and 'record_transfer' also accept accountName directly).
2. Read 'arthax://taxonomy/categories' or pick the closest master category.
3. Execute the appropriate atomic mutation tool ('record_expense', 'record_income', 'record_transfer', 'manage_stocks', 'manage_mutual_funds', etc.).
4. Confirm the recorded amount, account, category, and date back to me.`,
          },
        },
      ],
    })
  );
}
