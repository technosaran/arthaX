const APP_LOCK_STORAGE_PREFIX = "arthax_app_lock_v1:";

export interface AppLockConfig {
  enabled: boolean;
  pinHash: string;
  autoLockMinutes: number;
}

function getStorageKey(userId: string): string {
  return `${APP_LOCK_STORAGE_PREFIX}${userId}`;
}

export async function hashPin(pin: string, userId: string): Promise<string> {
  const input = `${userId}:${pin}:arthax-pin-v1`;
  if (typeof crypto !== "undefined" && crypto.subtle) {
    const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(input));
    return Array.from(new Uint8Array(buf))
      .map((b) => b.toString(16).padStart(2, "0"))
      .join("");
  }
  // Deterministic fallback for non-browser test environments
  let h = 2166136261;
  for (let i = 0; i < input.length; i++) {
    h ^= input.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0).toString(16);
}

export function readAppLockConfig(userId: string | null | undefined): AppLockConfig | null {
  if (!userId || typeof window === "undefined") return null;
  try {
    const raw = window.localStorage.getItem(getStorageKey(userId));
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<AppLockConfig>;
    if (!parsed || typeof parsed.pinHash !== "string" || !parsed.enabled) return null;
    return {
      enabled: true,
      pinHash: parsed.pinHash,
      autoLockMinutes:
        typeof parsed.autoLockMinutes === "number" && parsed.autoLockMinutes >= 1
          ? parsed.autoLockMinutes
          : 1,
    };
  } catch {
    return null;
  }
}

export async function enableAppLock(
  userId: string,
  pin: string,
  autoLockMinutes = 1
): Promise<AppLockConfig> {
  const pinHash = await hashPin(pin, userId);
  const config: AppLockConfig = { enabled: true, pinHash, autoLockMinutes };
  if (typeof window !== "undefined") {
    window.localStorage.setItem(getStorageKey(userId), JSON.stringify(config));
    window.dispatchEvent(new CustomEvent("arthax:applock-changed"));
  }
  return config;
}

export function disableAppLock(userId: string): void {
  if (typeof window !== "undefined") {
    window.localStorage.removeItem(getStorageKey(userId));
    window.dispatchEvent(new CustomEvent("arthax:applock-changed"));
  }
}

export async function verifyAppLockPin(userId: string, pin: string): Promise<boolean> {
  const cfg = readAppLockConfig(userId);
  if (!cfg) return true;
  const candidate = await hashPin(pin, userId);
  return candidate === cfg.pinHash;
}
