"use client";

import { fetchWithNetworkRetry, isTransientFetchError } from "@/utils/apiClient";

export const AUTO_SYNC_COOLDOWNS_MS = {
  gmail: 20 * 60 * 1000, // 20 minutes
  gmailPasswordPending: 60 * 60 * 1000, // 60 minutes when encrypted PDF already awaiting password
  zerodha: 30 * 60 * 1000, // 30 minutes
  binance: 20 * 60 * 1000, // 20 minutes
} as const;

export type AutoSyncProvider = "gmail" | "zerodha" | "binance";

export interface SyncProviderError {
  provider: AutoSyncProvider;
  message: string;
}

export interface SilentAutoSyncResult {
  syncedProviders: AutoSyncProvider[];
  gmailStatementsCount: number;
  casStatementsCount: number;
  gmailTransactionsImported: number;
  passwordRequiredDetected: boolean;
  anyDataChanged: boolean;
}

export interface MasterSyncResult extends SilentAutoSyncResult {
  zerodhaItemsSynced: number;
  errors: SyncProviderError[];
  statusFetchFailed: boolean;
}

const STORAGE_PREFIX = "arthax:autosync";
let inFlightAutoSync: Promise<SilentAutoSyncResult> | null = null;
let inFlightMasterSync: Promise<MasterSyncResult> | null = null;

function storageKey(userId: string, provider: AutoSyncProvider): string {
  return `${STORAGE_PREFIX}:${userId}:${provider}`;
}

export function getLastClientAutoSyncMs(userId: string, provider: AutoSyncProvider): number {
  if (typeof window === "undefined" || !userId) return 0;
  try {
    const raw = window.localStorage.getItem(storageKey(userId, provider));
    const parsed = raw ? Number(raw) : 0;
    return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
  } catch {
    return 0;
  }
}

export function markClientAutoSyncNow(userId: string, provider: AutoSyncProvider, nowMs = Date.now()): void {
  if (typeof window === "undefined" || !userId) return;
  try {
    window.localStorage.setItem(storageKey(userId, provider), String(nowMs));
  } catch {
    // Ignore storage quota or private-mode failures
  }
}

export function isProviderSyncDue(params: {
  userId: string;
  provider: AutoSyncProvider;
  serverLastSyncAt?: string | null;
  cooldownMs: number;
  nowMs?: number;
}): boolean {
  const { userId, provider, serverLastSyncAt, cooldownMs, nowMs = Date.now() } = params;
  const serverMs = serverLastSyncAt ? Date.parse(serverLastSyncAt) : 0;
  const validServerMs = Number.isFinite(serverMs) && serverMs > 0 ? serverMs : 0;
  const clientMs = getLastClientAutoSyncMs(userId, provider);
  const latestMs = Math.max(validServerMs, clientMs);
  if (latestMs <= 0) return true;
  return nowMs - latestMs >= cooldownMs;
}

export function resetAutoSyncInFlightForTests(): void {
  inFlightAutoSync = null;
  inFlightMasterSync = null;
}

function extractSyncErrorMessage(json: unknown, fallback: string): string {
  if (!json || typeof json !== "object") return fallback;
  const record = json as Record<string, unknown>;
  const errObj = record.error;
  if (errObj && typeof errObj === "object" && "message" in errObj) {
    const msg = (errObj as { message?: unknown }).message;
    if (typeof msg === "string" && msg.trim()) return msg.trim();
  }
  if (typeof errObj === "string" && errObj.trim()) return errObj.trim();
  if (typeof record.message === "string" && record.message.trim()) return record.message.trim();
  return fallback;
}

function formatSyncCatchError(err: unknown, fallback: string): string {
  if (isTransientFetchError(err)) {
    return "Network connection interrupted reaching server. Please refresh and try again.";
  }
  return err instanceof Error && err.message ? err.message : fallback;
}

async function executeSyncCycle(params: {
  userId: string;
  accessToken?: string | null;
  nowMs?: number;
  bypassCooldowns: boolean;
}): Promise<MasterSyncResult> {
  const { userId, accessToken, nowMs = Date.now(), bypassCooldowns } = params;
  const result: MasterSyncResult = {
    syncedProviders: [],
    gmailStatementsCount: 0,
    casStatementsCount: 0,
    gmailTransactionsImported: 0,
    passwordRequiredDetected: false,
    anyDataChanged: false,
    zerodhaItemsSynced: 0,
    errors: [],
    statusFetchFailed: false,
  };

  if (!userId) return result;

  const baseHeaders: Record<string, string> = {};
  if (accessToken) {
    baseHeaders["Authorization"] = `Bearer ${accessToken}`;
  }

  let auto: Record<string, unknown> | null = null;
  try {
    const statusRes = await fetchWithNetworkRetry("/api/v1/automation/status", {
      method: "GET",
      headers: baseHeaders,
      cache: "no-store",
    });
    if (!statusRes.ok) {
      result.statusFetchFailed = true;
      return result;
    }
    const statusJson = await statusRes.json().catch(() => null);
    auto = (statusJson?.data?.automation || statusJson?.automation || null) as Record<string, unknown> | null;
  } catch {
    result.statusFetchFailed = true;
    return result;
  }

  if (!auto) return result;

  const gmailInfo = (auto.gmail || {}) as {
    connected?: boolean;
    syncStatus?: string;
    autoSyncEnabled?: boolean;
    lastSyncAt?: string | null;
  };
  const zerodhaInfo = (auto.zerodha || {}) as {
    configured?: boolean;
    active?: boolean;
    lastSyncAt?: string | null;
  };
  const binanceInfo = (auto.binance || {}) as {
    connected?: boolean;
    lastSyncAt?: string | null;
  };
  const pendingAttachments = (auto.pendingAttachments || {}) as {
    passwordRequiredCount?: number;
  };

  const syncGmail = async (): Promise<void> => {
    const gmailEligible =
      Boolean(gmailInfo.connected) &&
      String(gmailInfo.syncStatus || "").toUpperCase() !== "EXPIRED" &&
      String(gmailInfo.syncStatus || "").toUpperCase() !== "DISCONNECTED" &&
      (bypassCooldowns || gmailInfo.autoSyncEnabled === true);
    if (!gmailEligible) return;

    const gmailCooldown =
      Number(pendingAttachments.passwordRequiredCount || 0) > 0
        ? AUTO_SYNC_COOLDOWNS_MS.gmailPasswordPending
        : AUTO_SYNC_COOLDOWNS_MS.gmail;

    if (
      !bypassCooldowns &&
      !isProviderSyncDue({
        userId,
        provider: "gmail",
        serverLastSyncAt: gmailInfo.lastSyncAt,
        cooldownMs: gmailCooldown,
        nowMs,
      })
    ) {
      return;
    }

    markClientAutoSyncNow(userId, "gmail", nowMs);
    try {
      const res = await fetchWithNetworkRetry("/api/v1/integrations/gmail/sync", {
        method: "POST",
        headers: { ...baseHeaders, "Content-Type": "application/json" },
        body: JSON.stringify(
          bypassCooldowns
            ? { maxMessages: 25, lookbackDays: gmailInfo.lastSyncAt ? 30 : 90 }
            : { maxMessages: 15, lookbackDays: gmailInfo.lastSyncAt ? 14 : 30 }
        ),
      });
      const json = await res.json().catch(() => ({}));
      const d = (json?.data || json || {}) as Record<string, unknown>;
      const rawErr =
        String((json?.error as { message?: string } | undefined)?.message || json?.error || d?.error || "");
      const isPwd = Boolean(
        d.passwordRequired ||
          (json?.error as { details?: { passwordRequired?: boolean }; code?: string } | undefined)?.details
            ?.passwordRequired ||
          (json?.error as { code?: string } | undefined)?.code === "PASSWORD_REQUIRED" ||
          rawErr.toLowerCase().includes("password required")
      );

      const bankCount = Number(d.statementsCount || 0);
      const casCount = Number(d.casStatementsCount || 0);
      const txCount = Number(d.transactionsImported || 0);
      const invTxCount = Number(d.investmentTransactionsImported || 0);
      const alertTxCount = Number(d.alertTransactionsImported || 0);
      const reclassifiedCount = Number(d.reclassifiedCount || 0);

      result.gmailStatementsCount = bankCount;
      result.casStatementsCount = casCount;
      result.gmailTransactionsImported = txCount + invTxCount + alertTxCount;
      if (isPwd) {
        result.passwordRequiredDetected = true;
      }
      if (res.ok || isPwd) {
        result.syncedProviders.push("gmail");
      } else {
        result.errors.push({
          provider: "gmail",
          message: extractSyncErrorMessage(json, `Gmail sync failed (HTTP ${res.status})`),
        });
      }
      if (txCount > 0 || invTxCount > 0 || alertTxCount > 0 || casCount > 0 || bankCount > 0 || reclassifiedCount > 0) {
        result.anyDataChanged = true;
      }
    } catch (err) {
      result.errors.push({
        provider: "gmail",
        message: formatSyncCatchError(err, "Gmail sync failed"),
      });
    }
  };

  const syncZerodha = async (): Promise<void> => {
    if (!zerodhaInfo.configured || !zerodhaInfo.active) return;
    if (
      !bypassCooldowns &&
      !isProviderSyncDue({
        userId,
        provider: "zerodha",
        serverLastSyncAt: zerodhaInfo.lastSyncAt,
        cooldownMs: AUTO_SYNC_COOLDOWNS_MS.zerodha,
        nowMs,
      })
    ) {
      return;
    }

    markClientAutoSyncNow(userId, "zerodha", nowMs);
    try {
      const res = await fetchWithNetworkRetry("/api/v1/integrations/zerodha/sync", {
        method: "POST",
        headers: baseHeaders,
      });
      const json = await res.json().catch(() => null);
      if (res.ok && json?.success) {
        const d = (json.data || {}) as Record<string, unknown>;
        const itemsCount =
          Number(d.stocksSynced || 0) +
          Number(d.bondsSynced || 0) +
          Number(d.fnoSynced || 0) +
          Number(d.mfSynced || 0);
        result.zerodhaItemsSynced = itemsCount;
        result.syncedProviders.push("zerodha");
        result.anyDataChanged = true;
      } else {
        result.errors.push({
          provider: "zerodha",
          message: extractSyncErrorMessage(json, `Zerodha sync failed (HTTP ${res.status})`),
        });
      }
    } catch (err) {
      result.errors.push({
        provider: "zerodha",
        message: formatSyncCatchError(err, "Zerodha sync failed"),
      });
    }
  };

  const syncBinance = async (): Promise<void> => {
    if (!binanceInfo.connected) return;
    if (
      !bypassCooldowns &&
      !isProviderSyncDue({
        userId,
        provider: "binance",
        serverLastSyncAt: binanceInfo.lastSyncAt,
        cooldownMs: AUTO_SYNC_COOLDOWNS_MS.binance,
        nowMs,
      })
    ) {
      return;
    }

    markClientAutoSyncNow(userId, "binance", nowMs);
    try {
      const res = await fetchWithNetworkRetry("/api/v1/crypto/binance/sync", {
        method: "POST",
        headers: baseHeaders,
      });
      const json = await res.json().catch(() => null);
      if (res.ok && json?.success) {
        result.syncedProviders.push("binance");
        result.anyDataChanged = true;
      } else {
        result.errors.push({
          provider: "binance",
          message: extractSyncErrorMessage(json, `Binance sync failed (HTTP ${res.status})`),
        });
      }
    } catch (err) {
      result.errors.push({
        provider: "binance",
        message: formatSyncCatchError(err, "Binance sync failed"),
      });
    }
  };

  if (bypassCooldowns) {
    // Master sync runs all connected providers concurrently for minimal wait time
    await Promise.allSettled([syncGmail(), syncZerodha(), syncBinance()]);
  } else {
    await syncGmail();
    await syncZerodha();
    await syncBinance();
  }

  return result;
}

export async function runSilentBackgroundAutoSync(params: {
  userId: string;
  accessToken?: string | null;
  nowMs?: number;
}): Promise<SilentAutoSyncResult> {
  if (inFlightAutoSync) {
    return inFlightAutoSync;
  }
  const promise = executeSyncCycle({ ...params, bypassCooldowns: false }).finally(() => {
    if (inFlightAutoSync === promise) {
      inFlightAutoSync = null;
    }
  });
  inFlightAutoSync = promise;
  return promise;
}

/**
 * Manual Master Sync triggered from the global header refresh button.
 * Bypasses background auto-sync cooldowns and syncs all connected providers concurrently.
 */
export async function runMasterSync(params: {
  userId: string;
  accessToken?: string | null;
  nowMs?: number;
}): Promise<MasterSyncResult> {
  if (inFlightMasterSync) {
    return inFlightMasterSync;
  }
  const promise = executeSyncCycle({ ...params, bypassCooldowns: true }).finally(() => {
    if (inFlightMasterSync === promise) {
      inFlightMasterSync = null;
    }
  });
  inFlightMasterSync = promise;
  return promise;
}
