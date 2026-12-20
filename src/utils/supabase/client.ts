import { createBrowserClient } from "@supabase/ssr";
import { validateEnvironmentIsolation } from "@/utils/envIsolation";

function getClient() {
  validateEnvironmentIsolation({ context: "client" });
  const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL!;
  const supabaseKey = (
    process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY ||
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY
  )!;
  return createBrowserClient(supabaseUrl, supabaseKey);
}

let clientInstance: ReturnType<typeof getClient> | undefined;

export const createClient = () => {
  if (typeof window === "undefined") {
    return getClient();
  }
  if (!clientInstance) {
    clientInstance = getClient();
  }
  return clientInstance;
};

/**
 * Resolves the active Supabase access token for client API requests, refreshing
 * proactively when the JWT is within 60 seconds of expiry.
 */
export async function getFreshAccessToken(): Promise<string | null> {
  try {
    const supabase = createClient();
    const {
      data: { session },
    } = await supabase.auth.getSession();
    if (!session) return null;

    const expiresAtSec = typeof session.expires_at === "number" ? session.expires_at : 0;
    const nowSec = Math.floor(Date.now() / 1000);
    if (expiresAtSec > 0 && expiresAtSec - nowSec <= 60) {
      const refreshed = await supabase.auth.refreshSession().catch(() => null);
      if (refreshed?.data?.session?.access_token) {
        return refreshed.data.session.access_token;
      }
      if (expiresAtSec <= nowSec) {
        return null;
      }
    }
    return session.access_token || null;
  } catch {
    return null;
  }
}
