import { describe, it, expect, vi } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";

vi.mock("../../src/mcp/db", () => ({
  getMcpDb: () => ({
    from: vi.fn(() => {
      const builder: Record<string, unknown> = {
        select: vi.fn().mockReturnThis(),
        eq: vi.fn().mockReturnThis(),
        gte: vi.fn().mockReturnThis(),
        lte: vi.fn().mockReturnThis(),
        lt: vi.fn().mockReturnThis(),
        order: vi.fn().mockReturnThis(),
        limit: vi.fn().mockReturnThis(),
        is: vi.fn().mockResolvedValue({ data: [], error: null }),
        then: (resolve: (v: { data: unknown[]; error: null }) => void) =>
          Promise.resolve({ data: [], error: null }).then(resolve),
      };
      return builder;
    }),
    rpc: vi.fn().mockResolvedValue({ data: "ok", error: null }),
  }),
}));

vi.mock("../../src/lib/backend/pythonAfceClient", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/lib/backend/pythonAfceClient")>();
  const { invokePythonAfceViaTestBridge } = await import("../helpers/pythonAfceTestBridge");
  return {
    ...actual,
    invokePythonAfce: invokePythonAfceViaTestBridge,
  };
});

import { createMcpServer } from "../../src/mcp/server";

describe("ArthaX MCP Server Protocol E2E", () => {
  it("completes capability negotiation, lists all tools/resources/prompts, and executes tools", async () => {
    const server = createMcpServer({
      supabaseUrl: "https://example.supabase.co",
      supabaseKey: "test-key",
      userId: "test-user-id",
    });

    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();

    await server.connect(serverTransport);

    const client = new Client(
      {
        name: "test-ai-agent",
        version: "1.0.0",
      },
      {
        capabilities: {},
      }
    );

    await client.connect(clientTransport);

    // 1. Verify full-spectrum Tools
    const toolList = await client.listTools();
    const toolNames = toolList.tools.map((t) => t.name);
    const expectedTools = [
      "get_net_worth",
      "get_dashboard_summary",
      "get_cash_flow_forecast",
      "get_money_insights",
      "get_financial_calendar",
      "get_passive_income_summary",
      "get_tax_analysis",
      "ask_financial_advisor",
      "query_transactions",
      "record_expense",
      "record_income",
      "record_transfer",
      "update_transaction",
      "delete_transaction",
      "manage_classification_rules",
      "list_accounts",
      "create_account",
      "update_account",
      "delete_account",
      "get_budget_status",
      "manage_budget",
      "list_goals",
      "manage_goal",
      "list_recurring_rules",
      "manage_recurring_rule",
      "manage_family",
      "get_portfolio_holdings",
      "manage_loans",
      "manage_fixed_deposits",
      "manage_wealth_vault",
      "manage_vehicles",
      "manage_stocks",
      "manage_mutual_funds",
      "manage_bullion",
      "manage_bonds",
      "manage_fno_positions",
      "manage_forex_positions",
      "manage_ledger_journals",
      "manage_reconciliation",
    ];
    for (const expected of expectedTools) {
      expect(toolNames).toContain(expected);
    }

    // 2. Verify Prompts
    const promptList = await client.listPrompts();
    const promptNames = promptList.prompts.map((p) => p.name);
    expect(promptNames).toContain("financial_health_audit");
    expect(promptNames).toContain("portfolio_risk_rebalance");
    expect(promptNames).toContain("monthly_close_and_reconcile");
    expect(promptNames).toContain("log_financial_entry");

    // 3. Verify Resources
    const resourceList = await client.listResources();
    const resourceUris = resourceList.resources.map((r) => r.uri);
    expect(resourceUris).toContain("arthax://portfolio/summary");
    expect(resourceUris).toContain("arthax://accounts");
    expect(resourceUris).toContain("arthax://budgets");
    expect(resourceUris).toContain("arthax://dashboard");
    expect(resourceUris).toContain("arthax://goals");
    expect(resourceUris).toContain("arthax://recurring");
    expect(resourceUris).toContain("arthax://calendar");
    expect(resourceUris).toContain("arthax://taxonomy/categories");

    // 4. Verify Tool Execution over Protocol
    const toolCallRes = await client.callTool({
      name: "get_net_worth",
      arguments: { currency: "INR" },
    });
    expect(toolCallRes).toHaveProperty("content");
    const toolContent = toolCallRes.content as Array<{ text: string }>;
    expect(Array.isArray(toolContent)).toBe(true);
    const parsedNetWorth = JSON.parse(toolContent[0].text);
    expect(parsedNetWorth).toHaveProperty("totalNetWorth");
    expect(parsedNetWorth).toHaveProperty("currency", "INR");

    const forecastRes = await client.callTool({
      name: "get_cash_flow_forecast",
      arguments: { monthsHistory: 6 },
    });
    expect(forecastRes.isError).not.toBe(true);
    const forecastContent = forecastRes.content as Array<{ text: string }>;
    const parsedForecast = JSON.parse(forecastContent[0].text);
    expect(parsedForecast).toHaveProperty("runway");
    expect(parsedForecast).toHaveProperty("currency", "INR");

    // 5. Verify Resource Read over Protocol
    const resourceReadRes = await client.readResource({
      uri: "arthax://portfolio/summary",
    });
    expect(resourceReadRes).toHaveProperty("contents");
    const resourceContents = resourceReadRes.contents as Array<{ uri: string }>;
    expect(resourceContents[0].uri).toBe("arthax://portfolio/summary");

    const categoriesReadRes = await client.readResource({
      uri: "arthax://taxonomy/categories",
    });
    const categoriesContents = categoriesReadRes.contents as Array<{ text: string }>;
    expect(JSON.parse(categoriesContents[0].text).expenseCategories).toContain("Food & Dining");

    await client.close();
    await server.close();
  });
});
