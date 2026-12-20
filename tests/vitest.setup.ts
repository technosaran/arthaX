import { assertNonProductionTarget, validateEnvironmentIsolation } from "@/utils/envIsolation";

// Ensure automated Vitest suites never inherit live production Supabase credentials.
validateEnvironmentIsolation({ context: "server", requireSupabaseConfig: false });

const rawSupabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL || process.env.SUPABASE_URL;
if (rawSupabaseUrl) {
  assertNonProductionTarget(rawSupabaseUrl, "Vitest Supabase URL");
}
if (process.env.STAGING_SUPABASE_URL) {
  assertNonProductionTarget(process.env.STAGING_SUPABASE_URL, "Vitest STAGING_SUPABASE_URL");
}
