"use client";

/**
 * Silently checks whether the authenticated user has an active Zerodha integration
 * before triggering a portfolio sync, avoiding unnecessary 400 Bad Request errors
 * on unlinked accounts.
 */
export async function autoSyncZerodhaIfConnected(accessToken?: string | null): Promise<boolean> {
  try {
    const headers: Record<string, string> = {};
    if (accessToken) {
      headers["Authorization"] = `Bearer ${accessToken}`;
    }

    const statusRes = await fetch("/api/v1/integrations/zerodha", {
      method: "GET",
      headers,
    });
    if (!statusRes.ok) return false;

    const statusJson = await statusRes.json().catch(() => null);
    const isConnected = Boolean(statusJson?.data?.connected ?? statusJson?.connected);
    if (!isConnected) return false;

    const syncRes = await fetch("/api/v1/integrations/zerodha/sync", {
      method: "POST",
      headers,
    });
    if (!syncRes.ok) return false;

    const syncJson = await syncRes.json().catch(() => null);
    return Boolean(syncJson?.success);
  } catch {
    return false;
  }
}
