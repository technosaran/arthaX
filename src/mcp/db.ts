/**
 * arthaX MCP Supabase Database Client
 * Provides scoped database client for MCP operations.
 */

import { createClient, SupabaseClient } from "@supabase/supabase-js";
import type { Database } from "../types/database.types";
import { getMcpConfig, McpConfig } from "./config";
import * as adminModule from "../utils/supabase/admin";

const clientCache = new Map<string, SupabaseClient<Database>>();

export function getMcpDb(config?: McpConfig): SupabaseClient<Database> {
  const resolved = config || getMcpConfig();
  const sig = `${resolved.supabaseUrl}::${resolved.supabaseKey}`;
  const cached = clientCache.get(sig);
  if (cached) {
    return cached;
  }
  const hasPooledFetch = Object.prototype.hasOwnProperty.call(adminModule, "pooledSupabaseFetch");
  const candidateFetch = hasPooledFetch
    ? (adminModule as { pooledSupabaseFetch?: typeof fetch }).pooledSupabaseFetch
    : undefined;
  const pooledFetch = typeof candidateFetch === "function" ? candidateFetch : undefined;
  const client = createClient<Database>(resolved.supabaseUrl, resolved.supabaseKey, {
    auth: {
      persistSession: false,
      autoRefreshToken: false,
    },
    ...(pooledFetch ? { global: { fetch: pooledFetch } } : {}),
  });
  clientCache.set(sig, client);
  return client;
}
