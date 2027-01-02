export interface DataCounts {
  accounts: number;
  income: number;
  expenses: number;
  budgets: number;
  ledger: number;
  total: number;
}

export type SettingsTab = "profile" | "modules" | "statements" | "integrations" | "security" | "danger";

export interface SettingsSectionProps {
  initialTab?: SettingsTab;
  navigationSeq?: number;
  isActive?: boolean;
}

export function safeDecodeParam(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

export function isSafeExternalRedirectUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl, typeof window !== "undefined" ? window.location.origin : "https://arthax.vercel.app");
    if (parsed.protocol === "https:") return true;
    if (typeof window !== "undefined" && parsed.origin === window.location.origin) return true;
    return false;
  } catch {
    return false;
  }
}

export interface TelegramData {
  is_linked: boolean;
  telegram_username: string | null;
  telegram_chat_id: string | null;
  link_token: string | null;
  bot_username: string;
  loading: boolean;
}

export interface ZerodhaStatus {
  configured: boolean;
  connected: boolean;
  isTokenExpired: boolean;
  autoLoginConfigured?: boolean;
  autoLoginUserIdMasked?: string | null;
  apiKeyMasked: string | null;
  userProfile: {
    user_name?: string | null;
    client_id?: string | null;
    email?: string | null;
  } | null;
  lastSyncAt: string | null;
  lastSyncStatus: string | null;
  lastSyncSummary: Record<string, unknown> | null;
  lastSyncError: string | null;
  loginUrl: string | null;
}

