/**
 * arthaX MCP Supabase Database Client
 * Provides scoped database client for MCP operations.
 */

import { createClient, SupabaseClient } from "@supabase/supabase-js";
import type { Database } from "../types/database.types";
import { getMcpConfig, McpConfig } from "./config";

const clientCache = new Map<string, SupabaseClient<Database>>();

export function getMcpDb(config?: McpConfig): SupabaseClient<Database> {
  const resolved = config || getMcpConfig();
  const sig = `${resolved.supabaseUrl}::${resolved.supabaseKey}`;
  const cached = clientCache.get(sig);
  if (cached) {
    return cached;
  }
  const client = createClient<Database>(resolved.supabaseUrl, resolved.supabaseKey, {
    auth: {
      persistSession: false,
      autoRefreshToken: false,
    },
  });
  clientCache.set(sig, client);
  return client;
}
