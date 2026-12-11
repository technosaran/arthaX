"use client";

import { AUTO_SYNC_COOLDOWNS_MS } from "@/utils/autoSyncClient";

const ZERODHA_CLIENT_SYNC_KEY = "arthax:autosync:zerodha_tab";

/**
 * Silently checks whether the authenticated user has an active Zerodha integration
 * before triggering a portfolio sync, avoiding unnecessary 400 Bad Request errors
 * on unlinked accounts and respecting the 30-minute cooldown across tab switches.
 */
export async function autoSyncZerodhaIfConnected(accessToken?: string | null): Promise<boolean> {
  try {
    if (typeof window !== "undefined") {
      try {
        const lastRaw = window.localStorage.getItem(ZERODHA_CLIENT_SYNC_KEY);
        const lastMs = lastRaw ? Number(lastRaw) : 0;
        if (Number.isFinite(lastMs) && lastMs > 0 && Date.now() - lastMs < AUTO_SYNC_COOLDOWNS_MS.zerodha) {
          return false;
        }
      } catch {
        // Ignore storage errors
      }
    }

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

    if (typeof window !== "undefined") {
      try {
        window.localStorage.setItem(ZERODHA_CLIENT_SYNC_KEY, String(Date.now()));
      } catch {
        // Ignore storage errors
      }
    }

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
