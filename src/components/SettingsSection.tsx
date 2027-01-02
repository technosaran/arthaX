"use client";

import React, { useState, useEffect, useRef, useCallback, useMemo, useSyncExternalStore } from "react";
import { useRouter } from "next/navigation";
import dynamic from "next/dynamic";
import {
  Download,
  TrendingDown,
  TrendingUp,
  Target,
  Landmark,
  Receipt,
  FileText,
  User,
  ShieldCheck,
  AlertTriangle,
  Bot,
} from "lucide-react";
import { createClient, getFreshAccessToken } from "@/utils/supabase/client";
import { useAuth } from "@/context/AuthContext";
import { useTheme } from "@/context/ThemeContext";
import { useToast } from "@/context/ToastContext";
import {
  runWorkspaceExport,
  type WorkspaceExportTarget,
} from "@/utils/workspaceExportClient";
import {
  invalidateCacheKeys,
  invalidateAllFinancialCache,
  clearLocalFinancialCache,
  getFromLocalCache,
  saveToLocalCache,
} from "@/utils/cacheClient";
import { CACHE_KEYS, getUserCacheKey } from "@/utils/cacheKeys";
import { readJsonSafe, extractApiErrorMessage, fetchWithNetworkRetry } from "@/utils/apiClient";
import { Button } from "@/components/ui/Button";
import { Badge } from "@/components/ui/Badge";
import { Modal } from "@/components/ui/Modal";
import { PageHeader } from "@/components/ui/PageHeader";
import { SegmentedControl } from "@/components/ui/SegmentedControl";
import { Skeleton } from "@/components/ui/Skeleton";

const McpIntegrationCard = dynamic(() =>
  import("@/components/McpIntegrationCard").then((mod) => mod.McpIntegrationCard)
);
const EmailAlertsCard = dynamic(() =>
  import("@/components/EmailAlertsCard").then((mod) => mod.EmailAlertsCard)
);
const StatementPasswordModal = dynamic(() =>
  import("@/components/StatementPasswordModal").then((mod) => mod.StatementPasswordModal)
);
import { SettingsStatementsTab } from "@/components/settings/SettingsStatementsTab";
import { SettingsDangerTab, SettingsDangerModals } from "@/components/settings/SettingsDangerTab";
import { SettingsTelegramCard } from "@/components/settings/SettingsTelegramCard";
import { SettingsIntegrationsHeader } from "@/components/settings/SettingsIntegrationsHeader";
import { SettingsSecurityCentreTab } from "@/components/settings/SettingsSecurityCentreTab";
import { StepUpReauthModal } from "@/components/settings/StepUpReauthModal";
import { SettingsProfileTab } from "@/components/settings/SettingsProfileTab";
import { SettingsGmailCard } from "@/components/settings/SettingsGmailCard";
import { SettingsZerodhaCard } from "@/components/settings/SettingsZerodhaCard";
import { SettingsBinanceCard } from "@/components/settings/SettingsBinanceCard";
import {
  getDeferredInstallPrompt,
  isIosSafariBrowser,
  isStandalonePwa,
  triggerPwaInstallPrompt,
} from "@/utils/pwaInstall";

import {
  safeDecodeParam,
  isSafeExternalRedirectUrl,
  type DataCounts,
  type SettingsTab,
  type SettingsSectionProps,
  type TelegramData,
  type ZerodhaStatus,
} from "@/components/settings/settingsTypes";

export default function SettingsSection({ initialTab, navigationSeq = 0, isActive = true }: SettingsSectionProps = {}) {
  const router = useRouter();
  const { user, profile, refreshProfile, updateProfileLocally, signOut } = useAuth();
  const { theme } = useTheme();
  const { showToast } = useToast();

  const userId = user?.id || "";
  const activeUserIdRef = useRef(userId);
  const isMountedRef = useRef(true);
  const zerodhaCacheKey = useMemo(() => (userId ? getUserCacheKey(userId, CACHE_KEYS.ZERODHA) : ""), [userId]);
  const telegramCacheKey = useMemo(() => (userId ? getUserCacheKey(userId, CACHE_KEYS.TELEGRAM) : ""), [userId]);

  const subscribeNoop = useCallback(() => () => {}, []);
  const initialUrlSection = useSyncExternalStore(
    subscribeNoop,
    (): SettingsTab | null => {
      const sectionParam = new URLSearchParams(window.location.search).get("section") as SettingsTab;
      return ["profile", "statements", "integrations", "security", "danger"].includes(sectionParam) ? sectionParam : null;
    },
    (): SettingsTab | null => null
  );
  const [manualActiveTab, setActiveTab] = useState<SettingsTab | null>(null);
  const activeTab: SettingsTab = manualActiveTab ?? initialTab ?? initialUrlSection ?? "profile";
  const lastFocusSyncAtRef = useRef<number>(0);
  const [greetingName, setGreetingName] = useState(profile?.name || "");
  const [saveStatus, setSaveStatus] = useState<"idle" | "saving" | "saved">("idle");
  const [copiedAccountId, setCopiedAccountId] = useState(false);
  const [failedAvatarUrl, setFailedAvatarUrl] = useState<string | null>(null);
  const clientOrigin = useSyncExternalStore(
    subscribeNoop,
    () => (typeof window !== "undefined" && window.location?.origin ? window.location.origin : "https://arthax.vercel.app"),
    () => "https://arthax.vercel.app"
  );
  const isStandalone = useSyncExternalStore(subscribeNoop, isStandalonePwa, () => false);
  const isIosPwa = useSyncExternalStore(subscribeNoop, isIosSafariBrowser, () => false);
  const hasNativePwaPrompt = useSyncExternalStore(
    useCallback((onChange: () => void) => {
      if (typeof window === "undefined") return () => {};
      window.addEventListener("arthax:pwa-installable", onChange);
      window.addEventListener("arthax:pwa-installed", onChange);
      return () => {
        window.removeEventListener("arthax:pwa-installable", onChange);
        window.removeEventListener("arthax:pwa-installed", onChange);
      };
    }, []),
    () => Boolean(getDeferredInstallPrompt()),
    () => false
  );
  const [installedViaEvent, setInstalledViaEvent] = useState(false);
  const [promptConsumed, setPromptConsumed] = useState(false);
  const [installingPwa, setInstallingPwa] = useState(false);
  const isPwaInstalled = isStandalone || installedViaEvent;
  const canPromptNativePwa = hasNativePwaPrompt && !promptConsumed;

  useEffect(() => {
    if (typeof window === "undefined") return;
    const handleInstallable = () => setPromptConsumed(false);
    const handleInstalled = () => setInstalledViaEvent(true);
    window.addEventListener("arthax:pwa-installable", handleInstallable);
    window.addEventListener("arthax:pwa-installed", handleInstalled);
    return () => {
      window.removeEventListener("arthax:pwa-installable", handleInstallable);
      window.removeEventListener("arthax:pwa-installed", handleInstalled);
    };
  }, []);

  const handleInstallPwaFromSettings = useCallback(async () => {
    setInstallingPwa(true);
    try {
      const outcome = await triggerPwaInstallPrompt();
      setPromptConsumed(!getDeferredInstallPrompt());
      if (outcome === "accepted") {
        setInstalledViaEvent(true);
        showToast("ArthaX App Installed", "ArthaX has been installed on your device.", "success");
      }
    } finally {
      setInstallingPwa(false);
    }
  }, [showToast]);

  const lastNavSeqRef = useRef(navigationSeq);
  useEffect(() => {
    const navChanged = lastNavSeqRef.current !== navigationSeq;
    lastNavSeqRef.current = navigationSeq;
    if (initialTab && (navChanged || initialTab !== activeTab)) {
      setActiveTab(initialTab);
    }
    // Intentionally sync only when navigation sequence or initialTab changes
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [initialTab, navigationSeq]);

  // Telegram Integration State - link tokens stay in memory only (never localStorage)
  const [telegramData, setTelegramData] = useState<TelegramData>(() => {
    const cached = user?.id ? getFromLocalCache<TelegramData>(getUserCacheKey(user.id, CACHE_KEYS.TELEGRAM)) : null;
    if (cached) {
      return {
        ...cached,
        link_token: null,
        loading: false,
      };
    }
    const hasProfileChatId = Boolean(profile?.telegram_chat_id);
    return {
      is_linked: hasProfileChatId,
      telegram_username: profile?.telegram_username || null,
      telegram_chat_id: profile?.telegram_chat_id || null,
      link_token: null,
      bot_username: "Artha_X_bot",
      loading: false,
    };
  });
  const [loadingTelegram, setLoadingTelegram] = useState<boolean>(() => {
    const cached = user?.id ? getFromLocalCache<TelegramData>(getUserCacheKey(user.id, CACHE_KEYS.TELEGRAM)) : null;
    if (cached) return false;
    if (profile?.telegram_chat_id) return false;
    return true;
  });
  const [refreshingTelegram, setRefreshingTelegram] = useState(false);

  // Zerodha Kite Integration State - hydrated instantly from cache to prevent empty state flash
  const [zerodhaStatus, setZerodhaStatus] = useState<ZerodhaStatus>(() => {
    const cached = user?.id ? getFromLocalCache<ZerodhaStatus>(getUserCacheKey(user.id, CACHE_KEYS.ZERODHA)) : null;
    if (cached) {
      return cached;
    }
    return {
      configured: false,
      connected: false,
      isTokenExpired: true,
      autoLoginConfigured: false,
      autoLoginUserIdMasked: null,
      apiKeyMasked: null,
      userProfile: null,
      lastSyncAt: null,
      lastSyncStatus: null,
      lastSyncSummary: null,
      lastSyncError: null,
      loginUrl: null,
    };
  });
  const [loadingZerodha, setLoadingZerodha] = useState<boolean>(() => {
    const cached = user?.id ? getFromLocalCache<ZerodhaStatus>(getUserCacheKey(user.id, CACHE_KEYS.ZERODHA)) : null;
    return !cached;
  });
  const [zerodhaApiKey, setZerodhaApiKey] = useState("");
  const [zerodhaApiSecret, setZerodhaApiSecret] = useState("");
  const [zerodhaRequestToken, setZerodhaRequestToken] = useState("");
  const [savingZerodha, setSavingZerodha] = useState(false);
  const [syncingZerodha, setSyncingZerodha] = useState(false);
  const [autoLoggingInZerodha, setAutoLoggingInZerodha] = useState(false);
  const [connectingZerodhaOAuth, setConnectingZerodhaOAuth] = useState(false);

  // Binance Spot Integration State
  const [binanceStatus, setBinanceStatus] = useState<{
    connected: boolean;
    lastSyncedAt: string | null;
    syncError: string | null;
    assetsCount: number;
    totalPortfolioUsd: number;
  }>({
    connected: false,
    lastSyncedAt: null,
    syncError: null,
    assetsCount: 0,
    totalPortfolioUsd: 0,
  });
  const [loadingBinance, setLoadingBinance] = useState(true);
  const [binanceApiKey, setBinanceApiKey] = useState("");
  const [binanceApiSecret, setBinanceApiSecret] = useState("");
  const [savingBinance, setSavingBinance] = useState(false);
  const [syncingBinance, setSyncingBinance] = useState(false);
  const inFlightBinanceRef = useRef(false);

  // Gmail Bank Statement Integration State
  const [gmailStatus, setGmailStatus] = useState<{
    connected: boolean;
    email: string | null;
    syncStatus: string;
    lastSyncAt: string | null;
    errorDetails: string | null;
    passwordHintsCount: number;
    bankingIdentity?: {
      hasPan: boolean;
      panMasked: string | null;
      hasDob: boolean;
      dobMasked: string | null;
      hasPhone: boolean;
      phoneMasked: string | null;
      hasAccountNumber?: boolean;
      accountNumberMasked?: string | null;
    };
    latestJob: {
      created_at?: string | null;
      status?: string | null;
      completed_at?: string | null;
      error_message?: string | null;
      stats?: {
        statementsCount?: number;
        casStatementsCount?: number;
        transactionsExtracted?: number;
        transactionsImported?: number;
        duplicatesSkipped?: number;
        accountsCreated?: string[];
        failedCount?: number;
        messagesScanned?: number;
        skippedNonFinancial?: number;
      } | null;
    } | null;
  }>({
    connected: false,
    email: null,
    syncStatus: "DISCONNECTED",
    lastSyncAt: null,
    errorDetails: null,
    passwordHintsCount: 0,
    latestJob: null,
  });
  const [loadingGmail, setLoadingGmail] = useState(true);
  const [syncingGmail, setSyncingGmail] = useState(false);
  const [gmailLookbackDays, setGmailLookbackDays] = useState<number>(30);
  const [automationStatus, setAutomationStatus] = useState<{
    statements?: {
      totalIngested: number;
      reconciled: number;
      discrepancies?: number;
      reconciliationPassRate: string;
      supportedBanks: string[];
    };
    transactions?: {
      totalCanonical: number;
      transfersMatched: number;
      averageConfidence: number;
    };
    pendingAttachments?: {
      totalPending: number;
      passwordRequiredCount: number;
      banksRequiringPassword: string[];
      items: Array<{
        id?: string;
        file_name?: string;
        detected_bank?: string;
        status?: string;
        error_code?: string;
        error_message?: string;
        updated_at?: string;
      }>;
    };
    recentJobs?: Array<{
      id: string;
      job_type: string;
      status: string;
      started_at?: string;
      completed_at?: string;
      error_message?: string;
    }>;
  } | null>(null);
  const [panInput, setPanInput] = useState("");
  const [dobInput, setDobInput] = useState("");
  const [phoneInput, setPhoneInput] = useState("");
  const [accountNumberInput, setAccountNumberInput] = useState("");
  const [savingIdentity, setSavingIdentity] = useState(false);
  const [lastSyncResult, setLastSyncResult] = useState<{
    statementsCount: number;
    casStatementsCount?: number;
    investmentTransactionsImported?: number;
    messagesScanned?: number;
    skippedNonFinancial?: number;
    transactionsExtracted: number;
    transactionsImported?: number;
    duplicatesSkipped?: number;
    accountsCreated: string[];
    failedCount?: number;
    status?: string;
    error?: string;
    message?: string;
  } | null>(null);
  const inFlightGmailRef = useRef(false);

  // Statement Password Decryption Modal State
  const [passwordModalState, setPasswordModalState] = useState<{
    isOpen: boolean;
    banks: string[];
    hints: Record<string, string>;
    detectedFiles?: Record<string, string[]>;
    noticeMessage?: string;
  }>({
    isOpen: false,
    banks: [],
    hints: {},
    detectedFiles: {},
  });
  const [decryptingModal, setDecryptingModal] = useState(false);

  // Stored Bank Passwords State (for Profile & Identity Vault)
  const [storedBankPasswords, setStoredBankPasswords] = useState<Array<{
    id?: string;
    bank: string;
    hintPattern?: string;
    configured: boolean;
    formatHint?: string;
    updatedAt?: string;
  }>>([]);
  const [newBankName, setNewBankName] = useState("INDIAN_BANK");
  const [newBankPassword, setNewBankPassword] = useState("");
  const [savingBankPassword, setSavingBankPassword] = useState(false);
  const [showNewBankPassword, setShowNewBankPassword] = useState(false);

  // In-app destructive action confirmation modal state (replacing native window.confirm)
  const [confirmModalState, setConfirmModalState] = useState<{
    title: string;
    description: string;
    confirmLabel: string;
    onConfirm: () => Promise<void>;
  } | null>(null);
  const [runningConfirmAction, setRunningConfirmAction] = useState(false);

  // Master Data Wipe State
  const [wipeModalOpen, setWipeModalOpen] = useState(false);
  const [wipeConfirmationInput, setWipeConfirmationInput] = useState("");
  const [isWiping, setIsWiping] = useState(false);

  // Full Account Deletion State
  const [deleteAccountModalOpen, setDeleteAccountModalOpen] = useState(false);
  const [deleteAccountConfirmationInput, setDeleteAccountConfirmationInput] = useState("");
  const [isDeletingAccount, setIsDeletingAccount] = useState(false);
  const [stepUpPendingAction, setStepUpPendingAction] = useState<"wipe" | "delete_account" | null>(null);

  const [counts, setCounts] = useState<DataCounts>({
    accounts: 0,
    income: 0,
    expenses: 0,
    budgets: 0,
    ledger: 0,
    total: 0,
  });
  const [loadingCounts, setLoadingCounts] = useState(true);
  const [exportingTarget, setExportingTarget] = useState<string | null>(null);
  const [importedStatements, setImportedStatements] = useState<Array<{
    id: string;
    bank_name?: string;
    account_number_last4?: string | null;
    file_name?: string | null;
    status?: string;
    transactions_count?: number;
    imported_at?: string;
  }>>([]);
  const [rollingBackStmtId, setRollingBackStmtId] = useState<string | null>(null);
  const [notifPrefs, setNotifPrefs] = useState<{
    in_app_enabled: boolean;
    email_enabled: boolean;
    cc_due_days_before: number;
    cc_utilization_threshold_pct: number;
    emi_due_days_before: number;
    insurance_renewal_days_before: number;
    fd_maturity_days_before: number;
    document_expiry_days_before: number;
    missed_payment_alerts: boolean;
    weekly_digest: boolean;
  }>({
    in_app_enabled: true,
    email_enabled: false,
    cc_due_days_before: 5,
    cc_utilization_threshold_pct: 30,
    emi_due_days_before: 3,
    insurance_renewal_days_before: 30,
    fd_maturity_days_before: 14,
    document_expiry_days_before: 30,
    missed_payment_alerts: true,
    weekly_digest: true,
  });
  const [savingNotifPrefs, setSavingNotifPrefs] = useState(false);

  const loadImportedStatements = useCallback(async () => {
    try {
      const res = await fetch("/api/v1/statements");
      const j = await readJsonSafe<{ success?: boolean; data?: { statements?: typeof importedStatements } }>(res);
      if (res.ok && j?.success && Array.isArray(j.data?.statements)) {
        setImportedStatements(j.data.statements);
      }
    } catch {
      // Non-fatal
    }
  }, []);

  const handleRollbackStatement = (stmtId: string) => {
    setConfirmModalState({
      title: "Roll Back Statement Import",
      description:
        "This will permanently delete the selected imported statement and purge all transactions created from it. This action cannot be undone.",
      confirmLabel: "Roll Back Statement",
      onConfirm: async () => {
        setRollingBackStmtId(stmtId);
        try {
          const headers = await getSettingsAuthHeaders();
          const res = await fetch(`/api/v1/statements?id=${encodeURIComponent(stmtId)}&purge_transactions=true`, {
            method: "DELETE",
            headers,
          });
          const j = await readJsonSafe<{ success?: boolean; error?: unknown }>(res);
          if (!res.ok || !j?.success) {
            showToast("Rollback Failed", extractApiErrorMessage(j, "Could not roll back imported statement."), "error");
            return;
          }
          showToast("Statement Rolled Back", "Imported statement and linked transactions were safely removed.", "success");
          await loadImportedStatements();
        } catch {
          showToast("Rollback Failed", "Network error rolling back statement.", "error");
        } finally {
          setRollingBackStmtId(null);
        }
      },
    });
  };

  const loadNotificationPrefs = useCallback(async () => {
    try {
      const res = await fetch("/api/v1/notifications");
      const j = await readJsonSafe<{ success?: boolean; data?: { preferences?: typeof notifPrefs } }>(res);
      if (res.ok && j?.success && j.data?.preferences) {
        setNotifPrefs((prev) => ({ ...prev, ...j.data!.preferences }));
      }
    } catch {
      // Non-fatal
    }
  }, []);

  const saveNotificationPrefs = async () => {
    setSavingNotifPrefs(true);
    try {
      const headers = await getSettingsAuthHeaders(true);
      const res = await fetch("/api/v1/notifications", {
        method: "PUT",
        headers,
        body: JSON.stringify(notifPrefs),
      });
      const json = await readJsonSafe<{ success?: boolean; error?: unknown }>(res);
      if (res.ok && json?.success !== false) {
        showToast("Preferences Saved", "In-app alert thresholds and reminder windows updated.", "success");
      } else {
        showToast("Save Failed", extractApiErrorMessage(json, "Could not update notification preferences."), "error");
      }
    } catch {
      showToast("Save Failed", "Could not update notification preferences.", "error");
    } finally {
      setSavingNotifPrefs(false);
    }
  };
  const inFlightTelegramRef = useRef<boolean>(false);
  const inFlightZerodhaRef = useRef<boolean>(false);

  const nameInputRef = useRef(greetingName);
  useEffect(() => {
    nameInputRef.current = greetingName;
  }, [greetingName]);
  const isDirtyRef = useRef(false);

  const rawProfileName = profile?.name?.trim();
  const validProfileName =
    rawProfileName && rawProfileName.toLowerCase() !== "user" ? rawProfileName : null;

  const isGoogleUser =
    user?.app_metadata?.provider === "google" ||
    user?.app_metadata?.providers?.includes("google") ||
    user?.identities?.some((i) => i.provider === "google") ||
    user?.user_metadata?.iss === "https://accounts.google.com" ||
    Boolean(user?.user_metadata?.avatar_url?.includes("googleusercontent.com"));

  const googleAvatarUrl =
    user?.user_metadata?.avatar_url ||
    user?.user_metadata?.picture ||
    user?.identities?.find((i) => i.provider === "google")?.identity_data?.avatar_url ||
    user?.identities?.find((i) => i.provider === "google")?.identity_data?.picture ||
    (user?.email && !isGoogleUser && !/\.(test|local|localhost|invalid)$/i.test(user.email)
      ? `https://unavatar.io/${encodeURIComponent(user.email)}?fallback=false`
      : null) ||
    null;

  const avatarError = Boolean(googleAvatarUrl && failedAvatarUrl === googleAvatarUrl);

  const initials = useMemo(() => {
    const source =
      greetingName ||
      validProfileName ||
      user?.user_metadata?.full_name ||
      user?.user_metadata?.name ||
      user?.email ||
      "";
    if (!source) return "U";
    const parts = source.trim().split(" ");
    if (parts.length >= 2) {
      return `${parts[0][0]}${parts[1][0]}`.toUpperCase();
    }
    return source.substring(0, 2).toUpperCase();
  }, [greetingName, validProfileName, user]);

  // Sync greetingName when profile arrives from AuthContext
  const lastProfileSyncKeyRef = useRef<string>("");
  useEffect(() => {
    const nextProfileSyncKey = `${profile?.name || ""}|${user?.user_metadata?.full_name || ""}|${user?.user_metadata?.name || ""}`;
    if (lastProfileSyncKeyRef.current === nextProfileSyncKey) return;
    lastProfileSyncKeyRef.current = nextProfileSyncKey;
    const syncTimer = setTimeout(() => {
      if (profile?.name && !isDirtyRef.current) {
        const pName = profile.name.trim();
        if (pName.toLowerCase() !== "user") {
          setGreetingName(pName);
        } else if (user?.user_metadata?.full_name) {
          setGreetingName(user.user_metadata.full_name);
        } else if (user?.user_metadata?.name) {
          setGreetingName(user.user_metadata.name);
        }
      }
    }, 0);
    return () => clearTimeout(syncTimer);
  }, [profile?.name, user?.user_metadata?.full_name, user?.user_metadata?.name]);

  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
    };
  }, []);

  // Reset per-user state whenever authenticated user changes or signs out
  const [trackedSettingsUserKey, setTrackedSettingsUserKey] = useState<string>("");
  const currentSettingsUserKey = `${userId}|${zerodhaCacheKey}|${telegramCacheKey}`;
  if (currentSettingsUserKey !== trackedSettingsUserKey) {
    setTrackedSettingsUserKey(currentSettingsUserKey);
    if (!userId) {
      setGreetingName("");
      setCounts({ accounts: 0, income: 0, expenses: 0, budgets: 0, ledger: 0, total: 0 });
      setLoadingCounts(false);
      setTelegramData({
        is_linked: false,
        telegram_username: null,
        telegram_chat_id: null,
        link_token: null,
        bot_username: "Artha_X_bot",
        loading: false,
      });
      setZerodhaStatus({
        configured: false,
        connected: false,
        isTokenExpired: true,
        autoLoginConfigured: false,
        autoLoginUserIdMasked: null,
        apiKeyMasked: null,
        userProfile: null,
        lastSyncAt: null,
        lastSyncStatus: null,
        lastSyncSummary: null,
        lastSyncError: null,
        loginUrl: null,
      });
      setBinanceStatus({
        connected: false,
        lastSyncedAt: null,
        syncError: null,
        assetsCount: 0,
        totalPortfolioUsd: 0,
      });
      setGmailStatus({
        connected: false,
        email: null,
        syncStatus: "DISCONNECTED",
        lastSyncAt: null,
        errorDetails: null,
        passwordHintsCount: 0,
        latestJob: null,
      });
      setStoredBankPasswords([]);
      setAutomationStatus(null);
      setLastSyncResult(null);
      setZerodhaApiKey("");
      setZerodhaApiSecret("");
      setZerodhaRequestToken("");
      setBinanceApiKey("");
      setBinanceApiSecret("");
      setPanInput("");
      setDobInput("");
      setPhoneInput("");
      setAccountNumberInput("");
      setConfirmModalState(null);
    } else {
      const cachedZ = zerodhaCacheKey ? getFromLocalCache<ZerodhaStatus>(zerodhaCacheKey) : null;
      if (cachedZ) {
        setZerodhaStatus(cachedZ);
        setLoadingZerodha(false);
      }
      const cachedT = telegramCacheKey ? getFromLocalCache<TelegramData>(telegramCacheKey) : null;
      if (cachedT) {
        setTelegramData({ ...cachedT, loading: false });
        setLoadingTelegram(false);
      }
    }
  }

  useEffect(() => {
    activeUserIdRef.current = userId;
  }, [userId]);

  // Fetch telemetry counts from Supabase
  const refreshCounts = useCallback(async () => {
    if (!userId) {
      if (isMountedRef.current) setLoadingCounts(false);
      return;
    }
    const fetchUserId = userId;
    try {
      const res = await fetchWithNetworkRetry("/api/v1/user/settings");
      const json = await readJsonSafe<{
        success?: boolean;
        data?: {
          counts?: {
            accounts: number;
            income: number;
            expenses: number;
            budgets: number;
            ledger: number;
            total: number;
          };
        };
      }>(res);

      if (!res.ok || !json?.success || !json.data?.counts) {
        throw new Error(extractApiErrorMessage(json, "Failed to load settings counts."));
      }

      if (!isMountedRef.current || activeUserIdRef.current !== fetchUserId) return;
      setCounts(json.data.counts);
    } catch (err) {
      console.warn("Failed to fetch settings telemetry counts:", err);
    } finally {
      if (isMountedRef.current) setLoadingCounts(false);
    }
  }, [userId]);

  const getSettingsAuthHeaders = useCallback(async (includeJson = false): Promise<Record<string, string>> => {
    const token = await getFreshAccessToken();
    const headers: Record<string, string> = includeJson ? { "Content-Type": "application/json" } : {};
    if (token) {
      headers["Authorization"] = `Bearer ${token}`;
    }
    return headers;
  }, []);

  // Fetch Telegram Integration Status with Bearer token authentication
  const fetchTelegramStatus = useCallback(async (showLoading = false) => {
    if (!userId || inFlightTelegramRef.current) return;
    const fetchUserId = userId;
    inFlightTelegramRef.current = true;
    if (showLoading) {
      setLoadingTelegram(true);
    }
    try {
      const headers = await getSettingsAuthHeaders();

      const res = await fetch("/api/v1/integrations/telegram/link", { headers });
      const data = await readJsonSafe<{
        success?: boolean;
        is_linked?: boolean;
        telegram_username?: string | null;
        telegram_chat_id?: string | null;
        link_token?: string | null;
        bot_username?: string | null;
      }>(res);
      if (!isMountedRef.current || activeUserIdRef.current !== fetchUserId) return;
      if (res.ok && data?.success) {
        setTelegramData((prev) => {
          const freshData: TelegramData = {
            is_linked: Boolean(data.is_linked),
            telegram_username: data.telegram_username || null,
            telegram_chat_id: data.telegram_chat_id || null,
            link_token: data.is_linked ? null : (data.link_token || prev.link_token || null),
            bot_username: data.bot_username || "Artha_X_bot",
            loading: false,
          };
          saveToLocalCache(telegramCacheKey, { ...freshData, link_token: null }, 86400);
          return freshData;
        });
      }
    } catch (err) {
      console.warn("Failed to fetch Telegram link status:", err);
    } finally {
      if (isMountedRef.current) setLoadingTelegram(false);
      inFlightTelegramRef.current = false;
    }
  }, [userId, telegramCacheKey, getSettingsAuthHeaders]);

  // Fetch Zerodha Integration Status
  const fetchZerodhaStatus = useCallback(async (showLoading = false) => {
    if (!userId || inFlightZerodhaRef.current) return;
    const fetchUserId = userId;
    inFlightZerodhaRef.current = true;
    if (showLoading) {
      setLoadingZerodha(true);
    }
    try {
      const headers = await getSettingsAuthHeaders();

      const res = await fetch("/api/v1/integrations/zerodha", { headers });
      const json = await readJsonSafe<{ success?: boolean; data?: ZerodhaStatus }>(res);
      if (!isMountedRef.current || activeUserIdRef.current !== fetchUserId) return;
      if (res.ok && json?.success && json.data) {
        setZerodhaStatus(json.data);
        saveToLocalCache(zerodhaCacheKey, json.data, 86400);
      }
    } catch (err) {
      console.warn("Failed to fetch Zerodha status:", err);
    } finally {
      if (isMountedRef.current) setLoadingZerodha(false);
      inFlightZerodhaRef.current = false;
    }
  }, [userId, zerodhaCacheKey, getSettingsAuthHeaders]);

  const fetchBinanceStatus = useCallback(async (showLoading = false) => {
    if (!userId || inFlightBinanceRef.current) return;
    const fetchUserId = userId;
    inFlightBinanceRef.current = true;
    if (showLoading) setLoadingBinance(true);
    try {
      const headers = await getSettingsAuthHeaders();
      const res = await fetch("/api/v1/crypto/holdings", { headers });
      const json = await readJsonSafe<{
        success?: boolean;
        data?: {
          isBinanceConnected?: boolean;
          lastSyncedAt?: string | null;
          syncError?: string | null;
          assetsCount?: number;
          totalPortfolioUsd?: number;
        };
      }>(res);
      if (!isMountedRef.current || activeUserIdRef.current !== fetchUserId) return;
      if (res.ok && json?.success && json.data) {
        setBinanceStatus({
          connected: Boolean(json.data.isBinanceConnected),
          lastSyncedAt: json.data.lastSyncedAt || null,
          syncError: json.data.syncError || null,
          assetsCount: json.data.assetsCount || 0,
          totalPortfolioUsd: json.data.totalPortfolioUsd || 0,
        });
      }
    } catch (err) {
      console.warn("Failed to fetch Binance status:", err);
    } finally {
      inFlightBinanceRef.current = false;
      if (isMountedRef.current) setLoadingBinance(false);
    }
  }, [userId, getSettingsAuthHeaders]);

  const fetchGmailStatus = useCallback(async (showLoading = false) => {
    if (!userId || inFlightGmailRef.current) return;
    const fetchUserId = userId;
    inFlightGmailRef.current = true;
    if (showLoading) setLoadingGmail(true);
    try {
      const headers = await getSettingsAuthHeaders();

      const res = await fetch("/api/v1/integrations/gmail", { headers });
      const json = await readJsonSafe<{ success?: boolean; data?: typeof gmailStatus }>(res);
      if (!isMountedRef.current || activeUserIdRef.current !== fetchUserId) return;
      if (res.ok && json?.success && json.data) {
        setGmailStatus(json.data);
      }
    } catch (err) {
      console.warn("Failed to fetch Gmail status:", err);
    } finally {
      inFlightGmailRef.current = false;
      if (isMountedRef.current) setLoadingGmail(false);
    }
  }, [userId, getSettingsAuthHeaders]);

  const fetchStoredBankPasswords = useCallback(async () => {
    if (!userId) return;
    const fetchUserId = userId;
    try {
      const headers = await getSettingsAuthHeaders();
      const res = await fetch("/api/v1/user/bank-passwords", { headers });
      const json = await readJsonSafe<{ success?: boolean; data?: { bankPasswords?: typeof storedBankPasswords } }>(res);
      if (!isMountedRef.current || activeUserIdRef.current !== fetchUserId) return;
      if (res.ok && json?.success && Array.isArray(json.data?.bankPasswords)) {
        setStoredBankPasswords(json.data.bankPasswords);
      }
    } catch {
      // Safe fallback
    }
  }, [userId, getSettingsAuthHeaders]);

  const fetchAutomationStatus = useCallback(async (notify = false, forceRefresh = false) => {
    try {
      const headers = await getSettingsAuthHeaders();
      const url = notify || forceRefresh ? "/api/v1/automation/status?refresh=true" : "/api/v1/automation/status";
      const res = await fetch(url, { headers, cache: "no-store" });
      if (!res.ok) {
        throw new Error(`HTTP ${res.status}`);
      }
      const json = await res.json();
      const autoData = json.automation || json.data?.automation;
      if (json.success && autoData) {
        setAutomationStatus(autoData);
        if (notify) {
          showToast("Automation Health Refreshed", "Parser and ingestion metrics updated.", "success");
        }
      } else if (notify) {
        throw new Error("Automation metrics unavailable");
      }
    } catch {
      if (notify) {
        showToast("Health Refresh Failed", "Could not retrieve automation engine telemetry.", "error");
      }
    }
  }, [showToast, getSettingsAuthHeaders]);

  useEffect(() => {
    const initTimer = setTimeout(() => {
      void refreshCounts();
    }, 0);

    if (!user?.id) return () => clearTimeout(initTimer);
    const supabase = createClient();
    const channel = supabase
      .channel(`realtime-settings-${user.id}`)
      .on(
        "postgres_changes",
        { event: "UPDATE", schema: "public", table: "user_settings", filter: `id=eq.${user.id}` },
        (payload: { new?: { name?: string; telegram_chat_id?: string | null; telegram_username?: string | null } }) => {
          if (payload.new?.name && !isDirtyRef.current && payload.new.name !== nameInputRef.current) {
            setGreetingName(payload.new.name);
            updateProfileLocally?.({ name: payload.new.name });
          }
          if (payload.new?.telegram_chat_id !== undefined || payload.new?.telegram_username !== undefined) {
            fetchTelegramStatus(false);
          }
        }
      )
      .on("postgres_changes", { event: "*", schema: "public", table: "accounts", filter: `user_id=eq.${userId}` }, () => refreshCounts())
      .on("postgres_changes", { event: "*", schema: "public", table: "income", filter: `user_id=eq.${userId}` }, () => refreshCounts())
      .on("postgres_changes", { event: "*", schema: "public", table: "expenses", filter: `user_id=eq.${userId}` }, () => refreshCounts())
      .on("postgres_changes", { event: "*", schema: "public", table: "budgets", filter: `user_id=eq.${userId}` }, () => refreshCounts())
      .subscribe();

    return () => {
      clearTimeout(initTimer);
      supabase.removeChannel(channel);
    };
  }, [userId, user, refreshCounts, updateProfileLocally, fetchTelegramStatus]);

  // Sync profile telegram changes if profile arrives after mount
  const [trackedProfileTgKey, setTrackedProfileTgKey] = useState<string>("");
  const currentProfileTgKey = `${profile?.telegram_chat_id || ""}|${profile?.telegram_username || ""}`;
  if (currentProfileTgKey !== trackedProfileTgKey) {
    setTrackedProfileTgKey(currentProfileTgKey);
    if (profile?.telegram_chat_id && !telegramData.is_linked) {
      setTelegramData((prev) => ({
        ...prev,
        is_linked: true,
        telegram_chat_id: profile.telegram_chat_id || prev.telegram_chat_id,
        telegram_username: profile.telegram_username || prev.telegram_username,
        link_token: null,
      }));
      setLoadingTelegram(false);
    }
  }

  const telegramLinkedRef = useRef(telegramData.is_linked);
  useEffect(() => {
    telegramLinkedRef.current = telegramData.is_linked;
  }, [telegramData.is_linked]);

  useEffect(() => {
    if (!isActive) return;
    if (activeTab === "statements") {
      const t = setTimeout(() => {
        void loadImportedStatements();
      }, 0);
      return () => clearTimeout(t);
    }
    if (activeTab === "integrations") {
      const initTimer = setTimeout(() => {
        void fetchTelegramStatus(false);
        void fetchZerodhaStatus(false);
        void fetchBinanceStatus(false);
        void fetchGmailStatus(false);
        void fetchStoredBankPasswords();
        void fetchAutomationStatus();
        void loadNotificationPrefs();
      }, 0);

      const onFocus = () => {
        if (document.visibilityState !== "visible") return;
        const now = Date.now();
        if (now - lastFocusSyncAtRef.current < 15_000) {
          return;
        }
        lastFocusSyncAtRef.current = now;
        fetchTelegramStatus(false);
        fetchZerodhaStatus(false);
        fetchBinanceStatus(false);
        fetchGmailStatus(false);
        fetchStoredBankPasswords();
        fetchAutomationStatus();
      };
      window.addEventListener("focus", onFocus);

      const interval = setInterval(() => {
        if (!telegramLinkedRef.current && document.visibilityState === "visible") {
          fetchTelegramStatus(false);
        }
      }, 15_000);

      return () => {
        clearTimeout(initTimer);
        window.removeEventListener("focus", onFocus);
        clearInterval(interval);
      };
    }
  }, [isActive, activeTab, fetchTelegramStatus, fetchZerodhaStatus, fetchBinanceStatus, fetchGmailStatus, fetchStoredBankPasswords, fetchAutomationStatus, loadImportedStatements, loadNotificationPrefs]);

  // Handle Zerodha URL Redirects / Callbacks and section deep links
  useEffect(() => {
    if (typeof window === "undefined") return;
    const t = setTimeout(() => {
      const url = new URL(window.location.href);
      const zerodhaConnected = url.searchParams.get("zerodha_connected");
      const zerodhaError = url.searchParams.get("zerodha_error");
      const reqToken = url.searchParams.get("request_token");
      const section = url.searchParams.get("section");
      const gmailConnected = url.searchParams.get("connected") === "gmail" || url.searchParams.get("gmail_connected") === "true";
      const authError = url.searchParams.get("error") || url.searchParams.get("auth_error");

      if (gmailConnected) {
        showToast("Gmail Connected!", "Google statement discovery is active. Scanning for bank statements...", "success");
        void fetchGmailStatus(true);
        url.searchParams.delete("connected");
        url.searchParams.delete("gmail_connected");
        window.history.replaceState({}, "", url.toString());
      } else if (authError) {
        showToast("Authentication Error", safeDecodeParam(authError), "error");
        url.searchParams.delete("error");
        url.searchParams.delete("auth_error");
        window.history.replaceState({}, "", url.toString());
      }

      if (section && ["profile", "statements", "integrations", "danger"].includes(section)) {
        setActiveTab(section as SettingsTab);
        url.searchParams.delete("section");
        window.history.replaceState({}, "", url.toString());
      }

      if (zerodhaConnected === "true") {
        showToast("Zerodha Connected!", "Your Zerodha Kite session is active and ready to sync.", "success");
        void fetchZerodhaStatus(false);
        url.searchParams.delete("zerodha_connected");
        url.searchParams.delete("section");
        window.history.replaceState({}, "", url.toString());
      } else if (zerodhaError) {
        showToast("Zerodha Connection Error", safeDecodeParam(zerodhaError), "error");
        url.searchParams.delete("zerodha_error");
        url.searchParams.delete("section");
        window.history.replaceState({}, "", url.toString());
      } else if (reqToken) {
        setZerodhaRequestToken(reqToken);
        showToast("Request Token Captured", "Click 'Save Credentials' to complete authentication.", "info");
        url.searchParams.delete("request_token");
        url.searchParams.delete("section");
        window.history.replaceState({}, "", url.toString());
      }
    }, 0);
    return () => clearTimeout(t);
  }, [showToast, fetchZerodhaStatus, fetchGmailStatus]);

  const handleSaveZerodha = async () => {
    if (!zerodhaApiKey.trim() || !zerodhaApiSecret.trim()) {
      showToast("Credentials Required", "Please provide both Zerodha API Key and API Secret.", "warning");
      return;
    }

    setSavingZerodha(true);
    try {
      const headers = await getSettingsAuthHeaders(true);

      const res = await fetch("/api/v1/integrations/zerodha", {
        method: "POST",
        headers,
        body: JSON.stringify({
          apiKey: zerodhaApiKey.trim(),
          apiSecret: zerodhaApiSecret.trim(),
          requestToken: zerodhaRequestToken.trim() || null,
        }),
      });

      const json = await readJsonSafe<{
        success?: boolean;
        data?: { message?: string; loginUrl?: string; connected?: boolean };
        error?: unknown;
      }>(res);
      if (!res.ok || !json?.success) {
        throw new Error(extractApiErrorMessage(json, "Failed to save Zerodha credentials"));
      }

      showToast("Zerodha Connected", json.data?.message || "Credentials and API keys saved successfully.", "success");
      await fetchZerodhaStatus();

      // If login URL provided and not yet connected, open validated Kite login in new tab securely
      if (json.data?.loginUrl && !json.data?.connected && isSafeExternalRedirectUrl(json.data.loginUrl)) {
        window.open(json.data.loginUrl, "_blank", "noopener,noreferrer");
      }
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : null;
      showToast("Zerodha Setup Failed", msg || "Failed to save Zerodha settings.", "error");
    } finally {
      setSavingZerodha(false);
    }
  };

  const handleSyncZerodha = async () => {
    setSyncingZerodha(true);
    try {
      const headers = await getSettingsAuthHeaders(true);

      const res = await fetch("/api/v1/integrations/zerodha/sync", {
        method: "POST",
        headers,
      });

      const json = await readJsonSafe<{
        success?: boolean;
        data?: { walletBalance?: number; stocksSynced?: number; fnoSynced?: number; mfSynced?: number };
        error?: unknown;
      }>(res);
      if (!res.ok || !json?.success) {
        throw new Error(extractApiErrorMessage(json, "Sync failed"));
      }

      const d = json.data;
      showToast(
        "Zerodha Portfolio Synced",
        `Trading cash margin: ₹${d?.walletBalance ?? 0} • Synced ${d?.stocksSynced ?? 0} Stocks, ${d?.fnoSynced ?? 0} F&O Positions, and ${d?.mfSynced ?? 0} Mutual Funds.`,
        "success"
      );
      if (userId) {
        await invalidateAllFinancialCache(userId);
      }
      if (typeof window !== "undefined") {
        window.dispatchEvent(new CustomEvent("arthax:financial_data_updated"));
      }
      await fetchZerodhaStatus();
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : null;
      showToast("Zerodha Sync Failed", msg || "Failed to sync Zerodha portfolio.", "error");
    } finally {
      setSyncingZerodha(false);
    }
  };

  const handleConnectZerodhaOAuth = async () => {
    setConnectingZerodhaOAuth(true);
    try {
      const headers = await getSettingsAuthHeaders(true);
      const res = await fetch("/api/v1/integrations/zerodha", {
        method: "POST",
        headers,
        body: JSON.stringify({ action: "init_oauth" }),
      });
      const json = await readJsonSafe<{ success?: boolean; data?: { loginUrl?: string }; error?: unknown }>(res);
      if (!res.ok || !json?.success || !json.data?.loginUrl) {
        throw new Error(extractApiErrorMessage(json, "Failed to initiate Kite login"));
      }
      if (!isSafeExternalRedirectUrl(json.data.loginUrl)) {
        throw new Error("Untrusted Kite login redirect URL");
      }
      const opened = window.open(json.data.loginUrl, "_blank", "noopener,noreferrer");
      if (!opened) {
        window.location.assign(json.data.loginUrl);
      }
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : null;
      showToast("Kite Login Failed", msg || "Unable to initiate Zerodha Kite OAuth flow.", "error");
    } finally {
      setConnectingZerodhaOAuth(false);
    }
  };

  const handleAutoLoginZerodha = async () => {
    setAutoLoggingInZerodha(true);
    try {
      const headers = await getSettingsAuthHeaders(true);

      const res = await fetch("/api/v1/integrations/zerodha/auto-login", {
        method: "POST",
        headers,
      });

      const json = await readJsonSafe<{ success?: boolean; error?: unknown }>(res);
      if (!res.ok || !json?.success) {
        throw new Error(extractApiErrorMessage(json, "Auto-login failed"));
      }

      showToast(
        "Auto-Login Successful",
        "Kite Connect session renewed and portfolio synced automatically.",
        "success"
      );
      if (userId) {
        await invalidateAllFinancialCache(userId);
      }
      if (typeof window !== "undefined") {
        window.dispatchEvent(new CustomEvent("arthax:financial_data_updated"));
      }
      await fetchZerodhaStatus();
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : null;
      showToast("Auto-Login Failed", msg || "Failed to auto-login to Zerodha.", "error");
    } finally {
      setAutoLoggingInZerodha(false);
    }
  };

  const executeDisconnectZerodha = async () => {
    try {
      const headers = await getSettingsAuthHeaders();

      const res = await fetch("/api/v1/integrations/zerodha", {
        method: "DELETE",
        headers,
      });

      const json = await readJsonSafe<{ success?: boolean; error?: unknown }>(res);
      if (!res.ok || json?.success === false) {
        throw new Error(extractApiErrorMessage(json, "Failed to disconnect Zerodha credentials."));
      }

      showToast("Zerodha Disconnected", "Credentials and active session removed.", "info");
      setZerodhaApiKey("");
      setZerodhaApiSecret("");
      setZerodhaRequestToken("");
      const resetStatus: ZerodhaStatus = {
        configured: false,
        connected: false,
        isTokenExpired: true,
        autoLoginConfigured: false,
        autoLoginUserIdMasked: null,
        apiKeyMasked: null,
        userProfile: null,
        lastSyncAt: null,
        lastSyncStatus: null,
        lastSyncSummary: null,
        lastSyncError: null,
        loginUrl: null,
      };
      setZerodhaStatus(resetStatus);
      saveToLocalCache(zerodhaCacheKey, resetStatus, 86400);
      if (userId) {
        await invalidateAllFinancialCache(userId);
      }
      if (user?.id) {
        await invalidateAllFinancialCache(user.id);
      }
      if (typeof window !== "undefined") {
        window.dispatchEvent(new CustomEvent("arthax:financial_data_updated"));
      }
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : null;
      showToast("Disconnect Failed", msg || "Failed to disconnect Zerodha credentials.", "error");
    }
  };

  const handleDisconnectZerodha = () => {
    setConfirmModalState({
      title: "Disconnect Zerodha Kite",
      description: "Remove your stored Zerodha API keys and active Kite session? Synced holdings already in your workspace will remain until cleared.",
      confirmLabel: "Disconnect Zerodha",
      onConfirm: executeDisconnectZerodha,
    });
  };

  const handleSaveBinance = async () => {
    if (!binanceApiKey.trim() || !binanceApiSecret.trim()) {
      showToast("Missing Fields", "Please enter both Binance API Key and Secret.", "error");
      return;
    }
    setSavingBinance(true);
    try {
      const res = await fetch("/api/v1/crypto/binance/connect", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          apiKey: binanceApiKey.trim(),
          apiSecret: binanceApiSecret.trim(),
        }),
      });
      const json = await res.json();
      if (!res.ok || !json.success) {
        showToast("Binance Connection Error", json.error?.message || "Invalid API Key or Secret.", "error");
        return;
      }
      showToast("Binance Connected!", "Credentials verified and saved. Syncing spot balances...", "success");
      setBinanceApiKey("");
      setBinanceApiSecret("");
      await handleSyncBinance();
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : null;
      showToast("Connection Error", msg || "Error connecting to Binance", "error");
    } finally {
      setSavingBinance(false);
    }
  };

  const handleSyncBinance = async () => {
    setSyncingBinance(true);
    try {
      const res = await fetch("/api/v1/crypto/binance/sync", { method: "POST" });
      const json = await res.json();
      if (!res.ok || !json.success) {
        showToast("Binance Sync Failed", json.error?.message || "Failed to sync Binance spot wallet.", "error");
        return;
      }
      showToast(
        "Binance Synced Successfully",
        `Updated ${json.data.assetsCount} spot assets ($${Number(json.data.totalPortfolioUsd || 0).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}).`,
        "success"
      );
      if (user?.id) {
        await invalidateAllFinancialCache(user.id);
      }
      if (typeof window !== "undefined") {
        window.dispatchEvent(new CustomEvent("arthax:financial_data_updated"));
      }
      await fetchBinanceStatus();
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : null;
      showToast("Sync Error", msg || "Error syncing Binance", "error");
    } finally {
      setSyncingBinance(false);
    }
  };

  const executeDisconnectBinance = async () => {
    try {
      const res = await fetch("/api/v1/crypto/binance/disconnect", { method: "DELETE" });
      const json = await readJsonSafe<{ success?: boolean; error?: unknown }>(res);
      if (!res.ok || !json?.success) {
        throw new Error(extractApiErrorMessage(json, "Failed to disconnect Binance."));
      }
      showToast("Binance Disconnected", "Credentials removed.", "info");
      setBinanceStatus({
        connected: false,
        lastSyncedAt: null,
        syncError: null,
        assetsCount: 0,
        totalPortfolioUsd: 0,
      });
      if (userId) {
        await invalidateAllFinancialCache(userId);
      }
      if (user?.id) {
        await invalidateAllFinancialCache(user.id);
      }
      if (typeof window !== "undefined") {
        window.dispatchEvent(new CustomEvent("arthax:financial_data_updated"));
      }
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : null;
      showToast("Disconnect Error", msg || "Failed to disconnect Binance.", "error");
    }
  };

  const handleDisconnectBinance = () => {
    setConfirmModalState({
      title: "Disconnect Binance Spot",
      description: "Are you sure you want to disconnect Binance? Your stored API credentials will be removed.",
      confirmLabel: "Disconnect Binance",
      onConfirm: executeDisconnectBinance,
    });
  };

  const handleSyncGmail = async (overrideOptions?: {
    bankPasswords?: Record<string, string>;
    storePasswords?: boolean;
    retrySavedPasswords?: boolean;
    lookbackDays?: number;
  }) => {
    setSyncingGmail(true);
    setLastSyncResult(null);
    try {
      const headers = await getSettingsAuthHeaders(true);

      const shouldRetrySaved = Boolean(
        overrideOptions?.retrySavedPasswords ||
          (automationStatus?.pendingAttachments?.passwordRequiredCount ?? 0) > 0
      );
      const bodyPayload: Record<string, unknown> = {
        lookbackDays: overrideOptions?.lookbackDays ?? gmailLookbackDays,
      };
      if (overrideOptions?.bankPasswords) {
        bodyPayload.bankPasswords = overrideOptions.bankPasswords;
      }
      if (overrideOptions?.storePasswords !== undefined) {
        bodyPayload.storePasswords = overrideOptions.storePasswords;
      }
      if (shouldRetrySaved) {
        bodyPayload.retrySavedPasswords = true;
        bodyPayload.maxMessages = 50;
      }

      const res = await fetch("/api/v1/integrations/gmail/sync", {
        method: "POST",
        headers,
        body: JSON.stringify(bodyPayload),
      });

      const json = await res.json().catch(() => ({}));

      // Check if statement decryption requires a password
      const rawErrMsg = json.error?.message || (typeof json.error === "string" ? json.error : "");
      const isPasswordRequired = Boolean(
        json.passwordRequired ||
        json.data?.passwordRequired ||
        json.error?.details?.passwordRequired ||
        json.error?.code === "PASSWORD_REQUIRED" ||
        rawErrMsg.toLowerCase().includes("password required")
      );

      if (isPasswordRequired) {
        let detectedBanks: string[] =
          json.data?.passwordBanks ||
          json.error?.details?.passwordBanks ||
          json.passwordBanks ||
          [];

        if (!detectedBanks.length && rawErrMsg) {
          const match = rawErrMsg.match(/Password required for (.*?) statement\(s\)/i);
          if (match && match[1]) {
            detectedBanks = match[1].split(/,\s*/).map((s: string) => s.trim()).filter(Boolean);
          }
        }

        if (!detectedBanks.length) {
          detectedBanks = ["BANK"];
        }

        const hintsMap =
          json.data?.passwordHints ||
          json.error?.details?.passwordHints ||
          json.passwordHints ||
          {};

        const reqStmts: Array<{ fileName?: string; bankName?: string }> =
          json.data?.passwordRequiredStatements ||
          json.error?.details?.passwordRequiredStatements ||
          json.passwordRequiredStatements ||
          [];
        const detectedFilesMap: Record<string, string[]> = {};
        for (const rs of reqStmts) {
          const k = rs.bankName || "Statement";
          if (!detectedFilesMap[k]) detectedFilesMap[k] = [];
          if (rs.fileName && !detectedFilesMap[k].includes(rs.fileName)) {
            detectedFilesMap[k].push(rs.fileName);
          }
        }

        // Open Statement Password Decryption Modal
        setPasswordModalState({
          isOpen: true,
          banks: detectedBanks,
          hints: hintsMap,
          detectedFiles: detectedFilesMap,
          noticeMessage: rawErrMsg || undefined,
        });
        await fetchAutomationStatus(false, true);
        return;
      }

      if (!res.ok || !json.success) {
        const cleanErr = rawErrMsg.length > 250 ? `${rawErrMsg.slice(0, 247)}...` : rawErrMsg || "Failed to sync Gmail bank statements.";
        showToast("Gmail Sync Notice", cleanErr, "error");
        return;
      }

      const syncData = json.data || json;
      const statementsFound = syncData.statementsCount || 0;
      const casFound = syncData.casStatementsCount || 0;
      const invTxImported = syncData.investmentTransactionsImported || 0;
      const totalStatementsFound = statementsFound + casFound;
      const scannedCount = typeof syncData.messagesScanned === "number" ? syncData.messagesScanned : totalStatementsFound;
      const skippedNonFin = typeof syncData.skippedNonFinancial === "number" ? syncData.skippedNonFinancial : 0;
      const extractedCount =
        typeof syncData.transactionsExtracted === "number" && syncData.transactionsExtracted > 0
          ? syncData.transactionsExtracted
          : (syncData.transactionsImported ?? 0);
      const importedCount = syncData.transactionsImported ?? 0;
      const duplicatesCount = syncData.duplicatesSkipped ?? 0;
      const accountsCreatedList: string[] = Array.isArray(syncData.accountsCreated) ? syncData.accountsCreated : [];
      const failedCount = typeof syncData.failedCount === "number" ? syncData.failedCount : 0;
      const syncStatus = syncData.status as string | undefined;
      const syncError = typeof syncData.error === "string" ? syncData.error : undefined;
      const hasPartialFailures = syncStatus === "PARTIAL" || failedCount > 0;

      setLastSyncResult({
        statementsCount: statementsFound,
        casStatementsCount: casFound,
        investmentTransactionsImported: invTxImported,
        messagesScanned: scannedCount,
        skippedNonFinancial: skippedNonFin,
        transactionsExtracted: extractedCount,
        transactionsImported: importedCount,
        duplicatesSkipped: duplicatesCount,
        accountsCreated: accountsCreatedList,
        failedCount,
        status: syncStatus,
        error: syncError,
        message: syncData.message,
      });

      if (totalStatementsFound === 0) {
        const rangeLabel =
          gmailLookbackDays > 0 ? `in the last ${gmailLookbackDays} day(s)` : "across all mail";
        if (syncStatus === "PARTIAL" || syncData.timeBudgetExceeded) {
          showToast(
            "Mailbox Scan Partially Completed",
            `Scanned ${scannedCount} message(s) ${rangeLabel} before reaching the time limit. Click Sync again to continue scanning.`,
            "warning"
          );
        } else {
          showToast(
            "No New Statements Found",
            `Scanned ${scannedCount} message(s) ${rangeLabel}, found 0 PDF/CSV statements.`,
            "info"
          );
        }
      } else if (hasPartialFailures && importedCount === 0 && invTxImported === 0 && casFound === 0 && accountsCreatedList.length === 0) {
        showToast(
          "Statement Parsing Failed",
          syncError || `${failedCount} statement(s) could not be parsed; no new transactions or account cards were created.`,
          "error"
        );
      } else if (extractedCount === 0 && importedCount === 0 && casFound === 0 && accountsCreatedList.length === 0) {
        showToast(
          "No Transactions Extracted",
          skippedNonFin > 0
            ? `Found ${totalStatementsFound} PDF(s), skipped ${skippedNonFin} non-statement or image-only PDF(s).`
            : `Processed ${totalStatementsFound} statement(s) but extracted 0 transactions.`,
          "info"
        );
      } else if (hasPartialFailures) {
        let partialDetail = `Imported ${importedCount} bank tx(s) & ${casFound} CAS statement(s).`;
        if (accountsCreatedList.length > 0) {
          partialDetail += ` Auto-created: ${accountsCreatedList.join(", ")}.`;
        }
        if (syncError) {
          partialDetail += ` Issue: ${syncError}`;
        }
        showToast("Statements Partially Synced", partialDetail, "warning");
      } else if (importedCount === 0 && casFound === 0 && accountsCreatedList.length === 0 && duplicatesCount > 0) {
        showToast(
          "Statements Already Up to Date",
          `Processed ${statementsFound} statement(s); all ${duplicatesCount} extracted transaction(s) were already imported.`,
          "info"
        );
      } else {
        let successDetail = `Processed ${statementsFound} bank & ${casFound} CAS statement(s), imported ${importedCount + invTxImported} transaction(s).`;
        if (accountsCreatedList.length > 0) {
          successDetail += ` Auto-created accounts: ${accountsCreatedList.join(", ")}.`;
        }
        if (overrideOptions?.bankPasswords && Object.keys(overrideOptions.bankPasswords).length > 0) {
          successDetail += ` Password(s) saved for future statements.`;
        }
        showToast("Statements Synced!", successDetail, "success");
      }

      // Dismiss password modal if it was open
      setPasswordModalState((prev) => ({ ...prev, isOpen: false }));

      if (user?.id) {
        await invalidateAllFinancialCache(user.id);
      }
      if (user?.id) {
        await invalidateAllFinancialCache(user.id);
      }
      if (typeof window !== "undefined") {
        window.dispatchEvent(new CustomEvent("arthax:financial_data_updated"));
      }

      refreshCounts();
      await fetchGmailStatus(false);
      await fetchStoredBankPasswords();
      await fetchAutomationStatus(false, true);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : null;
      showToast("Sync Error", msg || "Error syncing Gmail statements", "error");
    } finally {
      setSyncingGmail(false);
    }
  };

  const handleDecryptModalSubmit = async (
    passwords: Record<string, string>,
    storeForFuture: boolean
  ) => {
    setDecryptingModal(true);
    try {
      await handleSyncGmail({
        bankPasswords: passwords,
        storePasswords: storeForFuture,
      });
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : null;
      showToast("Decryption Error", msg || "Failed to process encrypted statement.", "error");
    } finally {
      setDecryptingModal(false);
    }
  };

  const executeDisconnectGmail = async () => {
    try {
      const headers = await getSettingsAuthHeaders();

      const res = await fetch("/api/v1/integrations/gmail", {
        method: "DELETE",
        headers,
      });

      const json = await readJsonSafe<{ success?: boolean; error?: unknown }>(res);
      if (!res.ok || !json?.success) {
        throw new Error(extractApiErrorMessage(json, "Failed to disconnect Gmail."));
      }

      showToast("Gmail Disconnected", "Statement discovery integration removed.", "info");
      setGmailStatus({
        connected: false,
        email: null,
        syncStatus: "DISCONNECTED",
        lastSyncAt: null,
        errorDetails: null,
        passwordHintsCount: 0,
        latestJob: null,
      });
      setLastSyncResult(null);
      if (userId) {
        await invalidateAllFinancialCache(userId);
      }
      if (user?.id) {
        await invalidateAllFinancialCache(user.id);
      }
      if (typeof window !== "undefined") {
        window.dispatchEvent(new CustomEvent("arthax:financial_data_updated"));
      }
    } catch (err) {
      showToast(
        "Disconnect Error",
        err instanceof Error ? err.message : "Failed to disconnect Gmail.",
        "error"
      );
    }
  };

  const handleDisconnectGmail = () => {
    setConfirmModalState({
      title: "Disconnect Gmail Statement Reader",
      description: "Are you sure you want to disconnect Gmail statement discovery? Already imported transactions remain untouched.",
      confirmLabel: "Disconnect Gmail",
      onConfirm: executeDisconnectGmail,
    });
  };

  const handleSaveBankingIdentity = async () => {
    if (!panInput.trim() && !dobInput.trim() && !phoneInput.trim() && !accountNumberInput.trim()) {
      showToast("Missing Details", "Please enter your PAN, DOB, Mobile Number, or Account Number to save your identity details.", "error");
      return;
    }
    setSavingIdentity(true);
    try {
      const headers = await getSettingsAuthHeaders(true);

      const res = await fetch("/api/v1/user/identity", {
        method: "POST",
        headers,
        body: JSON.stringify({
          name: greetingName.trim() || undefined,
          pan: panInput.trim().toUpperCase() || undefined,
          dob: dobInput.trim() || undefined,
          phone: phoneInput.trim() || undefined,
          accountNumber: accountNumberInput.trim() || undefined,
        }),
      });

      const json = await res.json();
      if (!res.ok || !json.success) {
        showToast("Error Saving Details", json.error?.message || "Failed to save identity details.", "error");
        return;
      }

      showToast(
        "Basic Profile Details Saved!",
        "Identity details encrypted & saved. Bank statement decryption passwords automatically configured for Indian Bank, SBI, HDFC, ICICI, Axis, Kotak, PNB & Canara Bank.",
        "success"
      );
      setPanInput("");
      setDobInput("");
      setPhoneInput("");
      setAccountNumberInput("");
      await fetchGmailStatus(true);
      await fetchStoredBankPasswords();
      await fetchAutomationStatus(false, true);
      if (typeof window !== "undefined") {
        window.dispatchEvent(new CustomEvent("arthax:financial_data_updated"));
      }
      if (gmailStatus.connected && (automationStatus?.pendingAttachments?.passwordRequiredCount ?? 0) > 0) {
        void handleSyncGmail({
          retrySavedPasswords: true,
          lookbackDays: gmailLookbackDays === 0 ? 0 : Math.max(gmailLookbackDays || 0, 365),
        });
      }
    } catch (err: unknown) {
      showToast("Error", err instanceof Error ? err.message : "Failed to save identity.", "error");
    } finally {
      setSavingIdentity(false);
    }
  };

  const handleSaveCustomBankPassword = async () => {
    if (!newBankPassword.trim()) {
      showToast("Validation Error", "Please enter a statement password for the selected bank.", "error");
      return;
    }
    setSavingBankPassword(true);
    try {
      const headers = await getSettingsAuthHeaders(true);

      const res = await fetch("/api/v1/user/bank-passwords", {
        method: "POST",
        headers,
        body: JSON.stringify({
          bank: newBankName,
          password: newBankPassword.trim(),
        }),
      });

      const json = await res.json();
      if (!res.ok || !json.success) {
        throw new Error(json.error?.message || "Failed to save bank password.");
      }

      showToast("Password Saved", `Statement decryption password for ${newBankName} encrypted & saved for future statements.`, "success");
      setNewBankPassword("");
      await fetchStoredBankPasswords();
      await fetchGmailStatus(false);
      await fetchAutomationStatus(false, true);
      if (typeof window !== "undefined") {
        window.dispatchEvent(new CustomEvent("arthax:financial_data_updated"));
      }
      if (gmailStatus.connected && (automationStatus?.pendingAttachments?.passwordRequiredCount ?? 0) > 0) {
        void handleSyncGmail({
          retrySavedPasswords: true,
          lookbackDays: gmailLookbackDays === 0 ? 0 : Math.max(gmailLookbackDays || 0, 365),
        });
      }
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : null;
      showToast("Error", msg || "Failed to save bank password.", "error");
    } finally {
      setSavingBankPassword(false);
    }
  };

  const executeDeleteCustomBankPassword = async (bank: string, hintPattern?: string) => {
    try {
      const headers = await getSettingsAuthHeaders();

      const params = new URLSearchParams({ bank });
      if (hintPattern) params.set("hintPattern", hintPattern);

      const res = await fetch(`/api/v1/user/bank-passwords?${params.toString()}`, {
        method: "DELETE",
        headers,
      });

      const json = await readJsonSafe<{ success?: boolean; error?: unknown }>(res);
      if (!res.ok || !json?.success) {
        throw new Error(extractApiErrorMessage(json, "Failed to delete bank password."));
      }

      showToast("Password Removed", `Removed stored key for ${bank.replace(/_/g, " ")}.`, "success");
      await fetchStoredBankPasswords();
      await fetchGmailStatus(false);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : null;
      showToast("Error", msg || "Failed to remove bank password.", "error");
    }
  };

  const handleDeleteCustomBankPassword = (bank: string, hintPattern?: string) => {
    setConfirmModalState({
      title: "Remove Stored Decryption Key",
      description: `Remove the encrypted ${hintPattern === "ACCOUNT_NUMBER" ? "account number hint" : "statement password"} saved for ${bank.replace(/_/g, " ")}?`,
      confirmLabel: "Remove Key",
      onConfirm: () => executeDeleteCustomBankPassword(bank, hintPattern),
    });
  };

  const handleGoogleOAuthConnect = async () => {
    try {
      const oauthUrl = new URL("/api/v1/integrations/gmail/oauth", window.location.origin).toString();
      showToast("Connecting to Google", "Redirecting to Google secure authentication...", "info");
      window.location.assign(oauthUrl);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : "Failed to initiate Google authentication.";
      showToast("Google Auth Error", msg, "error");
    }
  };

  const handleRegenerateToken = async () => {
    setRefreshingTelegram(true);
    try {
      const headers = await getSettingsAuthHeaders(true);

      const res = await fetch("/api/v1/integrations/telegram/link", {
        method: "POST",
        headers,
        body: JSON.stringify({ action: "generate_token" }),
      });
      if (!res.ok) {
        throw new Error(`HTTP ${res.status}`);
      }
      const data = await res.json();
      if (data.link_token) {
        setTelegramData((prev) => {
          const updated = { ...prev, link_token: data.link_token };
          saveToLocalCache(telegramCacheKey, { ...updated, link_token: null }, 86400);
          return updated;
        });
        showToast("Telegram Link Code Generated", "Use this code with /link in Telegram bot (valid for 15 minutes).", "success");
      } else {
        throw new Error("Missing link token");
      }
    } catch {
      showToast("Code Generation Failed", "Failed to generate new Telegram link code.", "error");
    } finally {
      setRefreshingTelegram(false);
    }
  };

  const handleUnlinkTelegram = async () => {
    setRefreshingTelegram(true);
    try {
      const headers = await getSettingsAuthHeaders(true);

      const res = await fetch("/api/v1/integrations/telegram/link", {
        method: "POST",
        headers,
        body: JSON.stringify({ action: "unlink" }),
      });
      if (!res.ok) {
        throw new Error(`HTTP ${res.status}`);
      }
      const resetTg: TelegramData = {
        is_linked: false,
        telegram_username: null,
        telegram_chat_id: null,
        link_token: null,
        bot_username: "Artha_X_bot",
        loading: false,
      };
      setTelegramData(resetTg);
      updateProfileLocally({
        telegram_chat_id: null,
        telegram_username: null,
      });
      saveToLocalCache(telegramCacheKey, resetTg, 86400);
      showToast("Telegram Disconnected", "Your Telegram chat is no longer linked to arthaX.", "info");
    } catch {
      showToast("Disconnect Failed", "Failed to disconnect Telegram integration.", "error");
    } finally {
      setRefreshingTelegram(false);
    }
  };

  // Save Greeting Name
  const handleSaveName = async (customName?: string) => {
    if (saveStatus === "saving") return;
    if (!user?.id) {
      showToast("Session Error", "User session is still connecting. Please try again.", "error");
      return;
    }

    const nameToSave = (customName !== undefined ? customName : greetingName).trim();
    if (!nameToSave) {
      showToast("Name Required", "Greeting name cannot be empty.", "warning");
      return;
    }

    setSaveStatus("saving");

    try {
      const res = await fetchWithNetworkRetry("/api/v1/user/settings", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          name: nameToSave,
          theme: theme || "dark",
        }),
      });
      const json = await readJsonSafe<{ success?: boolean }>(res);

      if (res.ok && json?.success) {
        setSaveStatus("saved");
        isDirtyRef.current = false;

        if (updateProfileLocally) {
          updateProfileLocally({ name: nameToSave });
        }

        const portfolioKey = getUserCacheKey(user.id, CACHE_KEYS.PORTFOLIO);
        const cachedPortfolio = getFromLocalCache<Record<string, unknown>>(portfolioKey);
        if (cachedPortfolio) {
          saveToLocalCache(portfolioKey, { ...cachedPortfolio, name: nameToSave });
        }

        showToast("Profile Updated", `Workspace greeting name set to "${nameToSave}".`, "success");
        if (refreshProfile) refreshProfile();
        setTimeout(() => setSaveStatus("idle"), 2500);
      } else {
        setSaveStatus("idle");
        showToast("Save Failed", extractApiErrorMessage(json, "Could not save name."), "error");
      }
    } catch {
      setSaveStatus("idle");
      showToast("Connection Error", "Please check your network connection.", "error");
    }
  };

  const handleNameInputChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    isDirtyRef.current = true;
    setGreetingName(e.target.value);
  };

  const handleNameKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === "Enter") {
      e.preventDefault();
      handleSaveName();
    }
  };

  const handleNameBlur = () => {
    const trimmed = greetingName.trim();
    if (isDirtyRef.current && trimmed && trimmed !== (profile?.name || "")) {
      handleSaveName();
    }
  };

  const handleCopyAccountId = async () => {
    if (!user?.id) return;
    try {
      await navigator.clipboard.writeText(user.id);
      setCopiedAccountId(true);
      showToast("Copied to Clipboard", "Account ID copied to clipboard.", "success");
      setTimeout(() => setCopiedAccountId(false), 2000);
    } catch {
      showToast("Copy Failed", "Could not copy Account ID to clipboard. Please copy it manually.", "error");
    }
  };

  // Master Wipe Entire Workspace Data Handler
  const handleMasterWipe = async () => {
    if (isWiping) return;
    if (wipeConfirmationInput.trim().toUpperCase() !== "DELETE") {
      showToast("Confirmation Required", 'Please type "DELETE" exactly to confirm data wipe.', "warning");
      return;
    }

    setIsWiping(true);
    try {
      const headers = await getSettingsAuthHeaders(true);

      const res = await fetch("/api/v1/workspace/wipe", {
        method: "POST",
        headers,
        body: JSON.stringify({ confirmation: "DELETE" }),
      });

      const result = await readJsonSafe<{
        success?: boolean;
        error?: { code?: string; message?: string } | unknown;
      }>(res);

      const errCode =
        result?.error && typeof result.error === "object"
          ? (result.error as { code?: string }).code
          : undefined;
      if (
        res.status === 403 &&
        (errCode === "STEP_UP_AUTH_REQUIRED" || errCode === "RECENT_AUTH_REQUIRED")
      ) {
        setStepUpPendingAction("wipe");
        return;
      }

      if (!res.ok || !result?.success) {
        throw new Error(extractApiErrorMessage(result, "Failed to wipe workspace data"));
      }

      if (userId) {
        await invalidateAllFinancialCache(userId);
      }
      await invalidateCacheKeys([
        getUserCacheKey(userId, CACHE_KEYS.SETTINGS),
        getUserCacheKey(userId, CACHE_KEYS.ZERODHA),
        getUserCacheKey(userId, CACHE_KEYS.TELEGRAM),
        getUserCacheKey(userId, CACHE_KEYS.GOALS),
        "arthax:cache:accounts",
        "arthax:cache:ledger",
        "arthax:cache:portfolio",
      ]);

      clearLocalFinancialCache();
      try {
        if (typeof window !== "undefined") {
          if (userId) {
            window.localStorage.removeItem(`arthax_cached_profile_${userId}`);
          }
          window.localStorage.removeItem("arthax_cached_profile");
        }
      } catch {}

      setLastSyncResult(null);
      setAutomationStatus(null);
      setCounts({
        accounts: 0,
        income: 0,
        expenses: 0,
        budgets: 0,
        ledger: 0,
        total: 0,
      });

      setWipeModalOpen(false);
      setWipeConfirmationInput("");

      showToast("Workspace Wiped", "All financial records and accounts have been permanently erased.", "success");

      await refreshCounts();
      if (refreshProfile) await refreshProfile();

      if (typeof window !== "undefined") {
        window.dispatchEvent(new Event("arthax:workspace_wiped"));
      }
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : "Could not complete master wipe.";
      console.error("Master wipe failed:", err);
      showToast("Wipe Failed", msg, "error");
    } finally {
      setIsWiping(false);
    }
  };

  const handleDeleteAccount = async () => {
    if (isDeletingAccount) return;
    if (deleteAccountConfirmationInput.trim().toUpperCase() !== "DELETE MY ACCOUNT") {
      showToast("Confirmation Required", 'Please type "DELETE MY ACCOUNT" exactly to confirm.', "warning");
      return;
    }

    setIsDeletingAccount(true);
    try {
      const res = await fetch("/api/v1/user/account", {
        method: "DELETE",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ confirmation: "DELETE MY ACCOUNT" }),
      });
      const result = await readJsonSafe<{
        success?: boolean;
        error?: { code?: string; message?: string } | unknown;
      }>(res);
      const errCode =
        result?.error && typeof result.error === "object"
          ? (result.error as { code?: string }).code
          : undefined;
      if (
        res.status === 403 &&
        (errCode === "STEP_UP_AUTH_REQUIRED" || errCode === "RECENT_AUTH_REQUIRED")
      ) {
        setStepUpPendingAction("delete_account");
        return;
      }
      if (!res.ok || !result?.success) {
        throw new Error(extractApiErrorMessage(result, "Failed to permanently delete account"));
      }

      if (userId) {
        await invalidateAllFinancialCache(userId);
      }
      clearLocalFinancialCache();
      setDeleteAccountModalOpen(false);
      setDeleteAccountConfirmationInput("");
      showToast("Account Deleted", "Your account and all financial records have been deleted.", "success");
      if (signOut) {
        await signOut();
      }
      router.push("/login");
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : "Could not permanently delete account.";
      showToast("Deletion Failed", msg, "error");
    } finally {
      setIsDeletingAccount(false);
    }
  };

  // Helper to fetch full records for exports via authenticated BFF routes
  const fetchAllData = async () => {
    if (!user?.id) {
      throw new Error("Please sign in to export workspace data.");
    }
    const [exportRes, budgetsRes, settingsRes] = await Promise.all([
      fetchWithNetworkRetry("/api/v1/workspace/export?format=json"),
      fetchWithNetworkRetry("/api/v1/budgets"),
      fetchWithNetworkRetry("/api/v1/user/settings"),
    ]);

    const [exportJson, budgetsJson, settingsJson] = await Promise.all([
      readJsonSafe<{
        success?: boolean;
        data?: {
          accounts?: [];
          income?: [];
          expenses?: [];
          transfers?: [];
        };
      }>(exportRes),
      readJsonSafe<{ success?: boolean; data?: [] }>(budgetsRes),
      readJsonSafe<{ success?: boolean; data?: { settings?: Record<string, unknown> | null } }>(settingsRes),
    ]);

    if (!exportRes.ok || !exportJson?.success || !exportJson.data) {
      throw new Error(extractApiErrorMessage(exportJson, "Failed to load workspace export data."));
    }
    if (!budgetsRes.ok || !budgetsJson?.success) {
      throw new Error(extractApiErrorMessage(budgetsJson, "Failed to load budgets for export."));
    }
    if (!settingsRes.ok || !settingsJson?.success) {
      throw new Error(extractApiErrorMessage(settingsJson, "Failed to load settings for export."));
    }

    return {
      accounts: exportJson.data.accounts || [],
      income: exportJson.data.income || [],
      expenses: exportJson.data.expenses || [],
      budgets: budgetsJson.data || [],
      transfers: exportJson.data.transfers || [],
      settings: settingsJson.data?.settings || null,
    };
  };

  const handleExport = async (target: WorkspaceExportTarget) => {
    setExportingTarget(target);
    try {
      const outcome = await runWorkspaceExport(target, {
        fetchAllData,
        getFreshAccessToken,
      });
      showToast(outcome.title, outcome.message, outcome.variant);
      if (outcome.shouldRefreshCounts) {
        refreshCounts();
      }
    } finally {
      setExportingTarget(null);
    }
  };

  const handleExportAllJSON = () => handleExport("all_json");
  const handleExportExpensesCSV = () => handleExport("expenses");
  const handleExportIncomeCSV = () => handleExport("income");
  const handleExportLedgerCSV = () => handleExport("ledger");
  const handleExportBudgetsCSV = () => handleExport("budgets");
  const handleExportAccountsCSV = () => handleExport("accounts");
  const handleExportAllCSVs = () => handleExport("all_csv");
  const handleExportLedgerPDF = () => handleExport("ledger_pdf");
  const handleExportExpensesPDF = () => handleExport("expenses_pdf");
  const handleExportIncomePDF = () => handleExport("income_pdf");
  const handleExportBudgetsPDF = () => handleExport("budgets_pdf");
  const handleExportAccountsPDF = () => handleExport("accounts_pdf");
  const handleExportMasterPDF = () => handleExport("master_pdf");

  const DATASET_ROWS = [
    {
      id: "ledger",
      name: "Consolidated General Ledger",
      desc: "Complete double-entry statement of all credits and debits",
      count: counts.ledger,
      icon: Receipt,
      iconColor: "text-sky-400 bg-sky-500/10 border-sky-500/20",
      pdfFn: handleExportLedgerPDF,
      csvFn: handleExportLedgerCSV,
      pdfTarget: "ledger_pdf",
      csvTarget: "ledger",
    },
    {
      id: "expenses",
      name: "Expenses & Outflows",
      desc: "Detailed record of category expenditures and paid accounts",
      count: counts.expenses,
      icon: TrendingDown,
      iconColor: "text-rose-400 bg-rose-500/10 border-rose-500/20",
      pdfFn: handleExportExpensesPDF,
      csvFn: handleExportExpensesCSV,
      pdfTarget: "expenses_pdf",
      csvTarget: "expenses",
    },
    {
      id: "income",
      name: "Income Streams & Inflows",
      desc: "Salaries, consulting, dividends, and interest deposits",
      count: counts.income,
      icon: TrendingUp,
      iconColor: "text-emerald-400 bg-emerald-500/10 border-emerald-500/20",
      pdfFn: handleExportIncomePDF,
      csvFn: handleExportIncomeCSV,
      pdfTarget: "income_pdf",
      csvTarget: "income",
    },
    {
      id: "budgets",
      name: "Category Budgets",
      desc: "Configured monthly limits and spending progress",
      count: counts.budgets,
      icon: Target,
      iconColor: "text-amber-400 bg-amber-500/10 border-amber-500/20",
      pdfFn: handleExportBudgetsPDF,
      csvFn: handleExportBudgetsCSV,
      pdfTarget: "budgets_pdf",
      csvTarget: "budgets",
    },
    {
      id: "accounts",
      name: "Bank & Cash Accounts",
      desc: "Connected accounts, cash balance, and statements",
      count: counts.accounts,
      icon: Landmark,
      iconColor: "text-sky-400 bg-sky-500/10 border-sky-500/20",
      pdfFn: handleExportAccountsPDF,
      csvFn: handleExportAccountsCSV,
      pdfTarget: "accounts_pdf",
      csvTarget: "accounts",
    },
  ];

  return (
    <div
      className="app-section-scroll flex-1 h-full p-4 sm:p-6 md:p-8 overflow-y-auto transition-colors select-none"
      style={{ backgroundColor: "var(--app-bg)", color: "var(--app-fg)" }}
    >
      <div className="w-full space-y-6 sm:space-y-8 pb-16">
        {/* TOP HEADER */}
        <PageHeader
          title="Settings"
          description="Personalize your workspace identity, export statements, and manage integrations."
          actions={
            !isPwaInstalled ? (
              <Button
                variant="outline"
                size="sm"
                loading={installingPwa}
                onClick={handleInstallPwaFromSettings}
                icon={installingPwa ? undefined : <Download size={14} />}
                className="border-emerald-500/30 bg-emerald-500/10 hover:bg-emerald-500/20 text-emerald-600 dark:text-emerald-400 font-semibold whitespace-nowrap"
                title="Install ArthaX App"
              >
                {isIosPwa ? "Add to Home Screen" : "Install App"}
              </Button>
            ) : undefined
          }
        />

        {/* SUB-NAV TABS */}
        <SegmentedControl
          ariaLabel="Settings sections"
          wrap={true}
          className="w-full sm:w-auto"
          options={[
            {
              value: "profile",
              label: (
                <span className="flex items-center gap-2">
                  <User size={14} />
                  <span>Profile & Identity</span>
                </span>
              ),
            },
            {
              value: "statements",
              label: (
                <span className="flex items-center gap-2">
                  <FileText size={14} />
                  <span>Statements & Data</span>
                  {loadingCounts ? (
                    <Skeleton className="h-4 w-7 rounded-md ml-1" />
                  ) : (
                    <Badge variant="neutral" className="ml-1">
                      {counts.total}
                    </Badge>
                  )}
                </span>
              ),
            },
            {
              value: "integrations",
              label: (
                <span className="flex items-center gap-2">
                  <Bot size={14} />
                  <span>Integrations & Bots</span>
                </span>
              ),
            },
            {
              value: "security",
              label: (
                <span className="flex items-center gap-2">
                  <ShieldCheck size={14} />
                  <span>Security Centre</span>
                </span>
              ),
            },
            {
              value: "danger",
              label: (
                <span className="flex items-center gap-2 text-rose-400">
                  <AlertTriangle size={14} />
                  <span>Danger Zone</span>
                </span>
              ),
            },
          ]}
          value={activeTab}
          onChange={(val) => setActiveTab(val as SettingsTab)}
        />

        {/* TAB 1: PROFILE & IDENTITY */}
        {activeTab === "profile" && (
          <SettingsProfileTab
            isGoogleUser={isGoogleUser}
            googleAvatarUrl={googleAvatarUrl}
            avatarError={avatarError}
            setFailedAvatarUrl={setFailedAvatarUrl}
            greetingName={greetingName}
            initials={initials}
            validProfileName={validProfileName}
            user={user}
            profile={profile}
            copiedAccountId={copiedAccountId}
            handleCopyAccountId={handleCopyAccountId}
            handleNameInputChange={handleNameInputChange}
            handleNameKeyDown={handleNameKeyDown}
            handleNameBlur={handleNameBlur}
            saveStatus={saveStatus}
            handleSaveName={handleSaveName}
            bankingIdentity={gmailStatus.bankingIdentity}
            panInput={panInput}
            setPanInput={setPanInput}
            dobInput={dobInput}
            setDobInput={setDobInput}
            phoneInput={phoneInput}
            setPhoneInput={setPhoneInput}
            accountNumberInput={accountNumberInput}
            setAccountNumberInput={setAccountNumberInput}
            storedBankPasswords={storedBankPasswords}
            handleDeleteCustomBankPassword={handleDeleteCustomBankPassword}
            newBankName={newBankName}
            setNewBankName={setNewBankName}
            showNewBankPassword={showNewBankPassword}
            setShowNewBankPassword={setShowNewBankPassword}
            newBankPassword={newBankPassword}
            setNewBankPassword={setNewBankPassword}
            savingBankPassword={savingBankPassword}
            handleSaveCustomBankPassword={handleSaveCustomBankPassword}
            savingIdentity={savingIdentity}
            handleSaveBankingIdentity={handleSaveBankingIdentity}
            isPwaInstalled={isPwaInstalled}
            installingPwa={installingPwa}
            isIosPwa={isIosPwa}
            canPromptNativePwa={canPromptNativePwa}
            handleInstallPwaFromSettings={handleInstallPwaFromSettings}
          />
        )}

        {/* TAB 2: STATEMENTS & DATA REPORTS */}
        {activeTab === "statements" && (
          <SettingsStatementsTab
            loadingCounts={loadingCounts}
            totalCount={counts.total}
            exportingTarget={exportingTarget}
            datasetRows={DATASET_ROWS}
            importedStatements={importedStatements}
            rollingBackStmtId={rollingBackStmtId}
            onExportMasterPDF={handleExportMasterPDF}
            onExportAllCSVs={handleExportAllCSVs}
            onExportAllJSON={handleExportAllJSON}
            onRollbackStatement={handleRollbackStatement}
          />
        )}

        {/* TAB 3: INTEGRATIONS & BOTS */}
        {activeTab === "integrations" && (
          <div className="space-y-2.5 animate-in fade-in duration-200">
            <SettingsIntegrationsHeader
              gmailConnected={gmailStatus.connected}
              zerodhaConnected={zerodhaStatus.connected}
              zerodhaConfigured={zerodhaStatus.configured}
              binanceConnected={binanceStatus.connected}
              binanceAssetsCount={binanceStatus.assetsCount}
              telegramLinked={telegramData.is_linked}
              recentJobs={automationStatus?.recentJobs}
              notifPrefs={notifPrefs}
              savingNotifPrefs={savingNotifPrefs}
              onChangeNotifPrefs={setNotifPrefs}
              onSaveNotifPrefs={saveNotificationPrefs}
            />

            <McpIntegrationCard userId={userId} />

            <EmailAlertsCard />

            <SettingsTelegramCard
              telegramData={telegramData}
              loadingTelegram={loadingTelegram}
              refreshingTelegram={refreshingTelegram}
              onRegenerateToken={handleRegenerateToken}
              onUnlinkTelegram={handleUnlinkTelegram}
              onNotify={showToast}
            />

            <SettingsGmailCard
              loadingGmail={loadingGmail}
              gmailStatus={gmailStatus}
              syncingGmail={syncingGmail}
              gmailLookbackDays={gmailLookbackDays}
              setGmailLookbackDays={setGmailLookbackDays}
              handleGoogleOAuthConnect={handleGoogleOAuthConnect}
              handleSyncGmail={() => handleSyncGmail()}
              handleDisconnectGmail={handleDisconnectGmail}
              lastSyncResult={lastSyncResult}
              pendingAttachments={automationStatus?.pendingAttachments}
              onOpenPasswordUnlock={({ banks, hints, detectedFiles }) => {
                setPasswordModalState({
                  isOpen: true,
                  banks,
                  hints,
                  detectedFiles,
                  noticeMessage: "Provide decryption password(s) to unlock pending Gmail statements.",
                });
              }}
            />

            <SettingsZerodhaCard
              loadingZerodha={loadingZerodha}
              zerodhaStatus={zerodhaStatus}
              syncingZerodha={syncingZerodha}
              handleSyncZerodha={handleSyncZerodha}
              handleDisconnectZerodha={handleDisconnectZerodha}
              autoLoggingInZerodha={autoLoggingInZerodha}
              handleAutoLoginZerodha={handleAutoLoginZerodha}
              connectingZerodhaOAuth={connectingZerodhaOAuth}
              handleConnectZerodhaOAuth={handleConnectZerodhaOAuth}
              zerodhaApiKey={zerodhaApiKey}
              setZerodhaApiKey={setZerodhaApiKey}
              zerodhaApiSecret={zerodhaApiSecret}
              setZerodhaApiSecret={setZerodhaApiSecret}
              zerodhaRequestToken={zerodhaRequestToken}
              setZerodhaRequestToken={setZerodhaRequestToken}
              clientOrigin={clientOrigin}
              savingZerodha={savingZerodha}
              handleSaveZerodha={handleSaveZerodha}
            />

            <SettingsBinanceCard
              loadingBinance={loadingBinance}
              binanceStatus={binanceStatus}
              syncingBinance={syncingBinance}
              handleSyncBinance={handleSyncBinance}
              handleDisconnectBinance={handleDisconnectBinance}
              binanceApiKey={binanceApiKey}
              setBinanceApiKey={setBinanceApiKey}
              binanceApiSecret={binanceApiSecret}
              setBinanceApiSecret={setBinanceApiSecret}
              savingBinance={savingBinance}
              handleSaveBinance={handleSaveBinance}
            />

          </div>
        )}

        {/* TAB 4: SECURITY CENTRE */}
        {activeTab === "security" && (
          <SettingsSecurityCentreTab
            onNotify={showToast}
            onSignedOutAll={async () => {
              if (signOut) await signOut();
              router.push("/login");
            }}
          />
        )}

        {/* TAB 5: DANGER ZONE (MASTER DATA WIPE) */}
        {activeTab === "danger" && (
          <SettingsDangerTab
            loadingCounts={loadingCounts}
            counts={counts}
            exportingTarget={exportingTarget}
            onExportAllJSON={handleExportAllJSON}
            onExportMasterPDF={handleExportMasterPDF}
            onOpenWipeModal={() => {
              setWipeConfirmationInput("");
              setWipeModalOpen(true);
            }}
            onOpenDeleteAccountModal={() => {
              setDeleteAccountConfirmationInput("");
              setDeleteAccountModalOpen(true);
            }}
          />
        )}
      </div>

      <SettingsDangerModals
        counts={counts}
        exportingTarget={exportingTarget}
        wipeModalOpen={wipeModalOpen}
        setWipeModalOpen={setWipeModalOpen}
        wipeConfirmationInput={wipeConfirmationInput}
        setWipeConfirmationInput={setWipeConfirmationInput}
        isWiping={isWiping}
        onMasterWipe={handleMasterWipe}
        deleteAccountModalOpen={deleteAccountModalOpen}
        setDeleteAccountModalOpen={setDeleteAccountModalOpen}
        deleteAccountConfirmationInput={deleteAccountConfirmationInput}
        setDeleteAccountConfirmationInput={setDeleteAccountConfirmationInput}
        isDeletingAccount={isDeletingAccount}
        onDeleteAccount={handleDeleteAccount}
        onExportAllJSON={handleExportAllJSON}
      />

      {/* DESTRUCTIVE INTEGRATION / KEY CONFIRMATION MODAL */}
      <Modal
        isOpen={!!confirmModalState}
        onClose={() => {
          if (!runningConfirmAction) setConfirmModalState(null);
        }}
        title={confirmModalState?.title || "Confirm Action"}
        description={confirmModalState?.description}
        size="sm"
      >
        <div className="flex items-center justify-end gap-2 pt-3 border-t border-[var(--app-border-subtle)]">
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={runningConfirmAction}
            onClick={() => setConfirmModalState(null)}
          >
            Cancel
          </Button>
          <Button
            type="button"
            variant="danger"
            size="sm"
            loading={runningConfirmAction}
            onClick={async () => {
              if (!confirmModalState || runningConfirmAction) return;
              setRunningConfirmAction(true);
              try {
                await confirmModalState.onConfirm();
                setConfirmModalState(null);
              } finally {
                setRunningConfirmAction(false);
              }
            }}
          >
            {confirmModalState?.confirmLabel || "Confirm"}
          </Button>
        </div>
      </Modal>

      {/* POPUP STATEMENT PASSWORD DECRYPTION MODAL */}
      <StatementPasswordModal
        isOpen={passwordModalState.isOpen}
        onClose={() => !decryptingModal && setPasswordModalState((prev) => ({ ...prev, isOpen: false }))}
        banks={passwordModalState.banks}
        hints={passwordModalState.hints}
        detectedFiles={passwordModalState.detectedFiles}
        noticeMessage={passwordModalState.noticeMessage}
        isSubmitting={decryptingModal}
        onDecrypt={handleDecryptModalSubmit}
      />

      <StepUpReauthModal
        isOpen={stepUpPendingAction !== null}
        onClose={() => setStepUpPendingAction(null)}
        userEmail={user?.email}
        actionLabel={
          stepUpPendingAction === "delete_account"
            ? "permanently delete your ArthaX account"
            : "permanently wipe all workspace data"
        }
        onVerified={async () => {
          const action = stepUpPendingAction;
          setStepUpPendingAction(null);
          if (action === "wipe") {
            await handleMasterWipe();
          } else if (action === "delete_account") {
            await handleDeleteAccount();
          }
        }}
      />

    </div>
  );
}
