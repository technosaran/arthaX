/**
 * arthaX Model Context Protocol (MCP) Server Entry Point
 * Implements McpServer with stdio transport for local AI assistants (Claude Desktop, Antigravity, Cursor).
 */

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { getMcpConfig, McpConfig } from "./config";
import { getMcpDb } from "./db";
import { registerMcpTools } from "./tools";
import { registerMcpResources } from "./resources";
import { registerMcpPrompts } from "./prompts";

const ARTHAX_MCP_INSTRUCTIONS = [
  "arthaX is a full-spectrum personal wealth, accounting, and portfolio management platform.",
  "Use 'list_accounts' to inspect bank accounts, credit cards, and wallets, or pass 'accountName' directly to 'record_expense', 'record_income', and 'record_transfer'.",
  "All dates use YYYY-MM-DD (Asia/Kolkata IST) and amounts are in INR unless otherwise noted (crypto holdings are tracked in USD).",
  "You can manage the complete workspace via MCP: expenses/income/transfers (create, query, update, delete), accounts, budgets, financial goals, recurring bills/SIPs, family members & transfers, classification rules, loans, fixed deposits, real estate/insurance/retirement vault, vehicles, stocks, mutual funds, bullion, bonds, F&O, forex, double-entry ledger journals, reconciliation issues, tax analysis, and What-If simulations.",
].join(" ");

export function createMcpServer(customConfig?: McpConfig) {
  const config = customConfig || getMcpConfig();
  const db = getMcpDb(config);

  const server = new McpServer(
    {
      name: "arthaX",
      version: "2.0.0",
    },
    {
      instructions: ARTHAX_MCP_INSTRUCTIONS,
    }
  );

  // Register domain tools, resources, and prompts
  registerMcpTools(server, db, config.userId);
  registerMcpResources(server, db, config.userId);
  registerMcpPrompts(server);

  return server;
}

export async function startStdioServer() {
  try {
    const server = createMcpServer();
    const transport = new StdioServerTransport();

    // Standard log to stderr so stdout remains clean for MCP JSON-RPC protocol
    process.stderr.write("[arthaX MCP] Starting server over stdio transport...\n");

    await server.connect(transport);
    process.stderr.write("[arthaX MCP] Server connected and ready for requests.\n");
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    process.stderr.write(`[arthaX MCP] Fatal startup error: ${msg}\n`);
    process.exit(1);
  }
}

// When executed directly as CLI script
if (
  process.argv[1] &&
  (process.argv[1].endsWith("server.ts") || process.argv[1].endsWith("server.js"))
) {
  startStdioServer();
}
