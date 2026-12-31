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
        order: vi.fn().mockReturnThis(),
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
  it("completes capability negotiation, lists tools/resources/prompts, and executes tools", async () => {
    // Instantiate McpServer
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

    // 1. Verify Tools
    const toolList = await client.listTools();
    const toolNames = toolList.tools.map((t) => t.name);
    expect(toolNames).toContain("get_net_worth");
    expect(toolNames).toContain("list_accounts");
    expect(toolNames).toContain("get_portfolio_holdings");
    expect(toolNames).toContain("get_budget_status");
    expect(toolNames).toContain("query_transactions");
    expect(toolNames).toContain("get_cash_flow_forecast");
    expect(toolNames).toContain("record_expense");
    expect(toolNames).toContain("record_income");
    expect(toolNames).toContain("record_transfer");

    // 2. Verify Prompts
    const promptList = await client.listPrompts();
    const promptNames = promptList.prompts.map((p) => p.name);
    expect(promptNames).toContain("financial_health_audit");
    expect(promptNames).toContain("portfolio_risk_rebalance");

    // 3. Verify Resources
    const resourceList = await client.listResources();
    const resourceUris = resourceList.resources.map((r) => r.uri);
    expect(resourceUris).toContain("arthax://portfolio/summary");
    expect(resourceUris).toContain("arthax://accounts");
    expect(resourceUris).toContain("arthax://budgets");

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

    // Clean up
    await client.close();
    await server.close();
  });
});
