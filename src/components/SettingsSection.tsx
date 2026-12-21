"use client";

import React, { useState, useEffect, useRef, useCallback, useMemo, useSyncExternalStore } from "react";
import { useRouter } from "next/navigation";
import dynamic from "next/dynamic";
import Image from "next/image";
import {
  Check,
  CheckCircle2,
  Loader2,
  Download,
  FolderDown,
  TrendingDown,
  TrendingUp,
  Target,
  Landmark,
  Receipt,
  FileText,
  FileSpreadsheet,
  User,
  ShieldCheck,
  Copy,
  AlertTriangle,
  Trash2,
  Send,
  Bot,
  ExternalLink,
  RefreshCw,
  Zap,
  Mail,
  KeyRound,
  CreditCard,
  Calendar,
  Smartphone,
  Lock,
  Plus,
  Eye,
  EyeOff,
} from "lucide-react";
import { createClient, getFreshAccessToken } from "@/utils/supabase/client";
import { useAuth } from "@/context/AuthContext";
import { useTheme } from "@/context/ThemeContext";
import { useToast } from "@/context/ToastContext";
import { getLocalDateString } from "@/utils/monthUtils";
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
import { Card } from "@/components/ui/Card";
import { Badge } from "@/components/ui/Badge";
import { Input } from "@/components/ui/Input";
import { Modal } from "@/components/ui/Modal";
import { PageHeader } from "@/components/ui/PageHeader";
import { SegmentedControl } from "@/components/ui/SegmentedControl";
import BankLogo from "@/components/BankLogo";

const McpIntegrationCard = dynamic(() =>
  import("@/components/McpIntegrationCard").then((mod) => mod.McpIntegrationCard)
);
const EmailAlertsCard = dynamic(() =>
  import("@/components/EmailAlertsCard").then((mod) => mod.EmailAlertsCard)
);
const StatementPasswordModal = dynamic(() =>
  import("@/components/StatementPasswordModal").then((mod) => mod.StatementPasswordModal)
);
import {
  getDeferredInstallPrompt,
  isIosSafariBrowser,
  isStandalonePwa,
  triggerPwaInstallPrompt,
} from "@/utils/pwaInstall";

interface DataCounts {
  accounts: number;
  income: number;
  expenses: number;
  budgets: number;
  ledger: number;
  total: number;
}

type SettingsTab = "profile" | "statements" | "integrations" | "danger";

interface SettingsSectionProps {
  initialTab?: SettingsTab;
  navigationSeq?: number;
}

interface TelegramData {
  is_linked: boolean;
  telegram_username: string | null;
  telegram_chat_id: string | null;
  link_token: string | null;
  bot_username: string;
  loading: boolean;
}

interface ZerodhaStatus {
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

export default function SettingsSection({ initialTab, navigationSeq = 0 }: SettingsSectionProps = {}) {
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
      return ["profile", "statements", "integrations", "danger"].includes(sectionParam) ? sectionParam : null;
    },
    (): SettingsTab | null => null
  );
  const [manualActiveTab, setActiveTab] = useState<SettingsTab | null>(null);
  const [prevNavSeq, setPrevNavSeq] = useState(navigationSeq);
  if (navigationSeq !== prevNavSeq) {
    setPrevNavSeq(navigationSeq);
    if (initialTab) setActiveTab(initialTab);
  }
  const activeTab: SettingsTab = manualActiveTab ?? initialTab ?? initialUrlSection ?? "profile";
  const [greetingName, setGreetingName] = useState(profile?.name || "");
  const [saveStatus, setSaveStatus] = useState<"idle" | "saving" | "saved">("idle");
  const [copiedAccountId, setCopiedAccountId] = useState(false);
  const [failedAvatarUrl, setFailedAvatarUrl] = useState<string | null>(null);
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

  // Telegram Integration State - hydrated instantly from cache to prevent empty state flash
  const [telegramData, setTelegramData] = useState<TelegramData>(() => {
    const cached = user?.id ? getFromLocalCache<TelegramData>(getUserCacheKey(user.id, CACHE_KEYS.TELEGRAM)) : null;
    if (cached) {
      return {
        ...cached,
        loading: false,
      };
    }
    const hasProfileChatId = Boolean(profile?.telegram_chat_id);
    return {
      is_linked: hasProfileChatId,
      telegram_username: profile?.telegram_username || null,
      telegram_chat_id: profile?.telegram_chat_id || null,
      link_token: profile?.telegram_link_token || null,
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
  const [copiedLinkToken, setCopiedLinkToken] = useState(false);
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

  const handleRollbackStatement = async (stmtId: string) => {
    setRollingBackStmtId(stmtId);
    try {
      const res = await fetch(`/api/v1/statements?id=${encodeURIComponent(stmtId)}&purge_transactions=true`, {
        method: "DELETE",
      });
      const j = await readJsonSafe<{ success?: boolean }>(res);
      if (!res.ok || !j?.success) {
        showToast("Rollback Failed", "Could not roll back imported statement.", "error");
        return;
      }
      showToast("Statement Rolled Back", "Imported statement and linked transactions were safely removed.", "success");
      await loadImportedStatements();
    } catch {
      showToast("Rollback Failed", "Network error rolling back statement.", "error");
    } finally {
      setRollingBackStmtId(null);
    }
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
      const res = await fetch("/api/v1/notifications", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(notifPrefs),
      });
      if (res.ok) {
        showToast("Preferences Saved", "In-app alert thresholds and reminder windows updated.", "success");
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

  // Fetch Telegram Integration Status with Bearer token authentication
  const fetchTelegramStatus = useCallback(async (showLoading = false) => {
    if (!userId || inFlightTelegramRef.current) return;
    const fetchUserId = userId;
    inFlightTelegramRef.current = true;
    if (showLoading) {
      setLoadingTelegram(true);
    }
    try {
      const supabase = createClient();
      const { data: { session } } = await supabase.auth.getSession();
      const headers: Record<string, string> = {};
      if (session?.access_token) {
        headers["Authorization"] = `Bearer ${session.access_token}`;
      }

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
        const freshData: TelegramData = {
          is_linked: Boolean(data.is_linked),
          telegram_username: data.telegram_username || null,
          telegram_chat_id: data.telegram_chat_id || null,
          link_token: data.link_token || null,
          bot_username: data.bot_username || "Artha_X_bot",
          loading: false,
        };
        setTelegramData(freshData);
        saveToLocalCache(telegramCacheKey, freshData, 86400);
      }
    } catch (err) {
      console.warn("Failed to fetch Telegram link status:", err);
    } finally {
      if (isMountedRef.current) setLoadingTelegram(false);
      inFlightTelegramRef.current = false;
    }
  }, [userId, telegramCacheKey]);

  // Fetch Zerodha Integration Status
  const fetchZerodhaStatus = useCallback(async (showLoading = false) => {
    if (!userId || inFlightZerodhaRef.current) return;
    const fetchUserId = userId;
    inFlightZerodhaRef.current = true;
    if (showLoading) {
      setLoadingZerodha(true);
    }
    try {
      const supabase = createClient();
      const { data: { session } } = await supabase.auth.getSession();
      const headers: Record<string, string> = {};
      if (session?.access_token) {
        headers["Authorization"] = `Bearer ${session.access_token}`;
      }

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
  }, [userId, zerodhaCacheKey]);

  const fetchBinanceStatus = useCallback(async (showLoading = false) => {
    if (!userId || inFlightBinanceRef.current) return;
    const fetchUserId = userId;
    inFlightBinanceRef.current = true;
    if (showLoading) setLoadingBinance(true);
    try {
      const supabase = createClient();
      const { data: { session } } = await supabase.auth.getSession();
      const headers: Record<string, string> = {};
      if (session?.access_token) {
        headers["Authorization"] = `Bearer ${session.access_token}`;
      }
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
  }, [userId]);

  const fetchGmailStatus = useCallback(async (showLoading = false) => {
    if (!userId || inFlightGmailRef.current) return;
    const fetchUserId = userId;
    inFlightGmailRef.current = true;
    if (showLoading) setLoadingGmail(true);
    try {
      const supabase = createClient();
      const { data: { session } } = await supabase.auth.getSession();
      const headers: Record<string, string> = {};
      if (session?.access_token) {
        headers["Authorization"] = `Bearer ${session.access_token}`;
      }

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
  }, [userId]);

  const fetchStoredBankPasswords = useCallback(async () => {
    if (!userId) return;
    const fetchUserId = userId;
    try {
      const supabase = createClient();
      const { data: { session } } = await supabase.auth.getSession();
      const headers: Record<string, string> = {};
      if (session?.access_token) {
        headers["Authorization"] = `Bearer ${session.access_token}`;
      }
      const res = await fetch("/api/v1/user/bank-passwords", { headers });
      const json = await readJsonSafe<{ success?: boolean; data?: { bankPasswords?: typeof storedBankPasswords } }>(res);
      if (!isMountedRef.current || activeUserIdRef.current !== fetchUserId) return;
      if (res.ok && json?.success && Array.isArray(json.data?.bankPasswords)) {
        setStoredBankPasswords(json.data.bankPasswords);
      }
    } catch {
      // Safe fallback
    }
  }, [userId]);

  const fetchAutomationStatus = useCallback(async (notify = false) => {
    try {
      const supabase = createClient();
      const { data: { session } } = await supabase.auth.getSession();
      const headers: Record<string, string> = {};
      if (session?.access_token) {
        headers["Authorization"] = `Bearer ${session.access_token}`;
      }
      const res = await fetch("/api/v1/automation/status", { headers });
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
  }, [showToast]);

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
        link_token: profile.telegram_link_token || prev.link_token,
      }));
      setLoadingTelegram(false);
    }
  }

  const telegramLinkedRef = useRef(telegramData.is_linked);
  useEffect(() => {
    telegramLinkedRef.current = telegramData.is_linked;
  }, [telegramData.is_linked]);

  useEffect(() => {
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
  }, [activeTab, fetchTelegramStatus, fetchZerodhaStatus, fetchBinanceStatus, fetchGmailStatus, fetchStoredBankPasswords, fetchAutomationStatus, loadImportedStatements, loadNotificationPrefs]);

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
        showToast("Authentication Error", decodeURIComponent(authError), "error");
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
        showToast("Zerodha Connection Error", decodeURIComponent(zerodhaError), "error");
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
      const supabase = createClient();
      const { data: { session } } = await supabase.auth.getSession();
      const headers: Record<string, string> = { "Content-Type": "application/json" };
      if (session?.access_token) {
        headers["Authorization"] = `Bearer ${session.access_token}`;
      }

      const res = await fetch("/api/v1/integrations/zerodha", {
        method: "POST",
        headers,
        body: JSON.stringify({
          apiKey: zerodhaApiKey.trim(),
          apiSecret: zerodhaApiSecret.trim(),
          requestToken: zerodhaRequestToken.trim() || null,
        }),
      });

      const json = await res.json();
      if (!res.ok || !json.success) {
        const errorMsg =
          json.error?.message ||
          (typeof json.error === "string" ? json.error : null) ||
          "Failed to save Zerodha credentials";
        throw new Error(errorMsg);
      }

      showToast("Zerodha Connected", json.data.message || "Credentials and API keys saved successfully.", "success");
      await fetchZerodhaStatus();

      // If login URL provided and not yet connected, open Kite login in new tab
      if (json.data.loginUrl && !json.data.connected) {
        window.open(json.data.loginUrl, "_blank");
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
      const supabase = createClient();
      const { data: { session } } = await supabase.auth.getSession();
      const headers: Record<string, string> = { "Content-Type": "application/json" };
      if (session?.access_token) {
        headers["Authorization"] = `Bearer ${session.access_token}`;
      }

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
      if (user?.id) {
        await invalidateAllFinancialCache(user.id);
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

  const handleAutoLoginZerodha = async () => {
    setAutoLoggingInZerodha(true);
    try {
      const supabase = createClient();
      const { data: { session } } = await supabase.auth.getSession();
      const headers: Record<string, string> = { "Content-Type": "application/json" };
      if (session?.access_token) {
        headers["Authorization"] = `Bearer ${session.access_token}`;
      }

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
      if (user?.id) {
        await invalidateAllFinancialCache(user.id);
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
      const supabase = createClient();
      const { data: { session } } = await supabase.auth.getSession();
      const headers: Record<string, string> = {};
      if (session?.access_token) {
        headers["Authorization"] = `Bearer ${session.access_token}`;
      }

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
  }) => {
    setSyncingGmail(true);
    setLastSyncResult(null);
    try {
      const supabase = createClient();
      const { data: { session } } = await supabase.auth.getSession();
      const headers: Record<string, string> = { "Content-Type": "application/json" };
      if (session?.access_token) {
        headers["Authorization"] = `Bearer ${session.access_token}`;
      }

      const bodyPayload: Record<string, unknown> = { lookbackDays: gmailLookbackDays };
      if (overrideOptions?.bankPasswords) {
        bodyPayload.bankPasswords = overrideOptions.bankPasswords;
      }
      if (overrideOptions?.storePasswords !== undefined) {
        bodyPayload.storePasswords = overrideOptions.storePasswords;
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
        await fetchAutomationStatus();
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
        if (syncStatus === "PARTIAL" || syncData.timeBudgetExceeded) {
          showToast(
            "Mailbox Scan Partially Completed",
            `Scanned ${scannedCount} message(s) in the last ${gmailLookbackDays} day(s) before reaching the time limit. Click Sync again to continue scanning.`,
            "warning"
          );
        } else {
          showToast(
            "No New Statements Found",
            `Scanned ${scannedCount} message(s) in the last ${gmailLookbackDays} day(s), found 0 PDF/CSV statements.`,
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
      await fetchAutomationStatus();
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
      const supabase = createClient();
      const { data: { session } } = await supabase.auth.getSession();
      const headers: Record<string, string> = {};
      if (session?.access_token) {
        headers["Authorization"] = `Bearer ${session.access_token}`;
      }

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
      const supabase = createClient();
      const { data: { session } } = await supabase.auth.getSession();
      const headers: Record<string, string> = { "Content-Type": "application/json" };
      if (session?.access_token) {
        headers["Authorization"] = `Bearer ${session.access_token}`;
      }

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
      const supabase = createClient();
      const { data: { session } } = await supabase.auth.getSession();
      const headers: Record<string, string> = { "Content-Type": "application/json" };
      if (session?.access_token) {
        headers["Authorization"] = `Bearer ${session.access_token}`;
      }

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
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : null;
      showToast("Error", msg || "Failed to save bank password.", "error");
    } finally {
      setSavingBankPassword(false);
    }
  };

  const executeDeleteCustomBankPassword = async (bank: string, hintPattern?: string) => {
    try {
      const supabase = createClient();
      const { data: { session } } = await supabase.auth.getSession();
      const headers: Record<string, string> = {};
      if (session?.access_token) {
        headers["Authorization"] = `Bearer ${session.access_token}`;
      }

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
      const supabase = createClient();
      const { data: { session } } = await supabase.auth.getSession();
      const headers: Record<string, string> = { "Content-Type": "application/json" };
      if (session?.access_token) {
        headers["Authorization"] = `Bearer ${session.access_token}`;
      }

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
          saveToLocalCache(telegramCacheKey, updated, 86400);
          return updated;
        });
        showToast("Telegram Link Code Generated", "Use this code with /link in Telegram bot.", "success");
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
      const supabase = createClient();
      const { data: { session } } = await supabase.auth.getSession();
      const headers: Record<string, string> = { "Content-Type": "application/json" };
      if (session?.access_token) {
        headers["Authorization"] = `Bearer ${session.access_token}`;
      }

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
        telegram_link_token: null,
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
      const supabase = createClient();
      const { data: sessionData } = await supabase.auth.getSession();
      const token = sessionData?.session?.access_token;

      const headers: Record<string, string> = {
        "Content-Type": "application/json",
      };
      if (token) {
        headers["Authorization"] = `Bearer ${token}`;
      }

      const res = await fetch("/api/v1/workspace/wipe", {
        method: "POST",
        headers,
        body: JSON.stringify({ confirmation: "DELETE" }),
      });

      const result = await readJsonSafe<{ success?: boolean; error?: unknown }>(res);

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
      const result = await readJsonSafe<{ success?: boolean; error?: unknown }>(res);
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

  const renderDangerZoneCard = () => (
    <Card
      className="p-6 sm:p-7 space-y-5 shadow-sm transition-all border-rose-500/30"
    >
      <div
        className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 pb-4 border-b border-rose-500/20"
      >
        <div className="flex items-center gap-3">
          <div className="w-9 h-9 rounded-xl bg-rose-500/10 text-rose-400 border border-rose-500/30 flex items-center justify-center flex-shrink-0">
            <AlertTriangle size={16} />
          </div>
          <div>
            <div className="flex items-center gap-2">
              <h2 className="text-sm font-bold tracking-tight text-rose-700 dark:text-rose-400">Danger Zone: Delete All Data</h2>
              <Badge variant="rose">Irreversible</Badge>
            </div>
            <p className="text-xs text-[var(--app-fg-muted)] mt-0.5">
              Permanently delete all transactions, accounts, budgets, and family data.
            </p>
          </div>
        </div>

        <Badge variant="rose" className="self-start sm:self-auto font-mono">
          {loadingCounts ? "..." : counts.total} Total Records
        </Badge>
      </div>

      <div
        className="p-4 sm:p-5 rounded-xl border border-rose-500/20 bg-[var(--app-bg)] flex flex-col sm:flex-row sm:items-center justify-between gap-4"
      >
        <div className="space-y-1.5 max-w-xl">
          <div className="font-bold text-xs text-rose-700 dark:text-rose-300">
            Delete All Data & Reset Account
          </div>
          <p className="text-xs text-[var(--app-fg-muted)] leading-relaxed">
            Deletes all expenses, income records, transfers, category budgets, family records, and custom accounts. Cash balance will reset to ₹0.00. This action cannot be undone.
          </p>

          <div className="flex items-center gap-3 pt-1 text-[11px] font-mono text-[var(--app-fg-muted)] flex-wrap">
            <span>• {counts.ledger} Transactions</span>
            <span>• {counts.accounts} Accounts</span>
            <span>• {counts.budgets} Budgets</span>
          </div>
        </div>

        <Button
          variant="danger"
          size="md"
          icon={<Trash2 size={14} />}
          onClick={() => {
            setWipeConfirmationInput("");
            setWipeModalOpen(true);
          }}
        >
          Wipe Entire Data
        </Button>
      </div>

      <div
        className="p-4 sm:p-5 rounded-xl border border-rose-500/30 bg-[var(--app-bg)] flex flex-col sm:flex-row sm:items-center justify-between gap-4"
      >
        <div className="space-y-1 max-w-xl">
          <div className="font-bold text-xs text-rose-700 dark:text-rose-300">
            Close &amp; Delete ArthaX Account Permanently
          </div>
          <p className="text-xs text-[var(--app-fg-muted)] leading-relaxed">
            Wipes all ledger, portfolio, wealth vault, and integration token records, revokes MCP keys, and deletes your ArthaX authentication profile.
          </p>
        </div>

        <Button
          variant="danger"
          size="md"
          icon={<AlertTriangle size={14} />}
          onClick={() => {
            setDeleteAccountConfirmationInput("");
            setDeleteAccountModalOpen(true);
          }}
        >
          Delete Account
        </Button>
      </div>
    </Card>
  );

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
                  <Badge variant="neutral" className="ml-1">
                    {loadingCounts ? "..." : counts.total}
                  </Badge>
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
          <div className="space-y-6 animate-in fade-in duration-200">
            <Card className="p-6 sm:p-7 space-y-6">
              <div className="flex items-center justify-between pb-4 border-b border-[var(--app-border-subtle)]">
                <div className="flex items-center gap-3">
                  <div className="w-9 h-9 rounded-xl bg-sky-500/10 text-sky-400 border border-sky-500/20 flex items-center justify-center flex-shrink-0">
                    <User size={16} />
                  </div>
                  <div>
                    <h2 className="text-sm font-bold tracking-tight">Profile & Greeting Identity</h2>
                    <p className="text-xs text-[var(--app-fg-muted)]">Personal name header and report signature</p>
                  </div>
                </div>

                {isGoogleUser && (
                  <Badge variant="sky" dot>
                    Google Account
                  </Badge>
                )}
              </div>

              {/* Visual Identity Row */}
              <div
                className="p-4 sm:p-5 rounded-xl border border-[var(--app-border-subtle)] bg-[var(--app-bg)] flex flex-col sm:flex-row sm:items-center justify-between gap-4"
              >
                <div className="flex items-center gap-4">
                  {googleAvatarUrl && !avatarError ? (
                    <Image
                      src={googleAvatarUrl}
                      alt={greetingName || "User"}
                      width={56}
                      height={56}
                      unoptimized
                      className="w-14 h-14 rounded-2xl object-cover ring-2 ring-emerald-500/30 flex-shrink-0 shadow-sm"
                      referrerPolicy="no-referrer"
                      onError={() => setFailedAvatarUrl(googleAvatarUrl)}
                    />
                  ) : (
                    <div
                      className="w-14 h-14 rounded-2xl border border-[var(--app-border)] flex items-center justify-center font-extrabold text-lg flex-shrink-0 bg-emerald-500/10 text-emerald-400"
                    >
                      {initials}
                    </div>
                  )}

                  <div className="min-w-0 space-y-0.5">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="font-bold text-sm tracking-tight truncate">
                        {greetingName.trim() || validProfileName || user?.user_metadata?.full_name || user?.user_metadata?.name || "arthaX User"}
                      </span>
                      <CheckCircle2 size={14} className="text-emerald-400 flex-shrink-0" />
                    </div>
                    <p className="text-xs font-mono text-[var(--app-fg-muted)] truncate">
                      {user?.email || "Personal Workspace"}
                    </p>
                  </div>
                </div>

                {/* Account ID with Copy Button */}
                <div className="flex items-center gap-2 self-start sm:self-center">
                  <span className="text-[11px] font-mono text-[var(--app-fg-subtle)] uppercase tracking-wider">Account ID:</span>
                  <button
                    type="button"
                    onClick={handleCopyAccountId}
                    className="min-h-10 inline-flex items-center gap-1.5 px-3 text-[11px] font-mono rounded-lg border hover:border-emerald-500/40 hover:bg-emerald-500/10 transition-colors cursor-pointer"
                    style={{
                      borderColor: "var(--app-border)",
                      backgroundColor: "var(--app-card)",
                      color: "var(--app-fg)",
                    }}
                    title="Click to copy Account ID"
                  >
                    <span>{user?.id ? `${user.id.substring(0, 8)}...` : "local_account"}</span>
                    {copiedAccountId ? (
                      <Check size={12} className="text-emerald-700 dark:text-emerald-400" />
                    ) : (
                      <Copy size={12} className="text-[var(--app-fg-muted)]" />
                    )}
                  </button>
                </div>
              </div>

              {/* Display Name Input Form */}
              <div className="space-y-3 pt-2">
                <div>
                  <label className="text-xs font-bold uppercase tracking-wider block text-[var(--app-fg-muted)] font-mono">
                    Greeting Name
                  </label>
                  <p className="text-xs text-[var(--app-fg-muted)] mt-0.5">
                    Controls your personalized dashboard greeting and report signatory name.
                  </p>
                </div>

                <div className="flex flex-col sm:flex-row items-stretch sm:items-center gap-2.5">
                  <div className="relative flex-1">
                    <Input
                      type="text"
                      name="displayName"
                      aria-label="Display name"
                      value={greetingName}
                      onChange={handleNameInputChange}
                      onKeyDown={handleNameKeyDown}
                      onBlur={handleNameBlur}
                      placeholder="Enter your display name"
                    />
                  </div>

                  <Button
                    type="button"
                    variant="primary"
                    size="md"
                    loading={saveStatus === "saving"}
                    disabled={!greetingName.trim()}
                    onClick={() => handleSaveName()}
                    icon={saveStatus === "saved" ? <Check size={13} className="text-emerald-400" /> : undefined}
                    className="min-w-[120px]"
                  >
                    {saveStatus === "saved" ? "Saved" : "Save Name"}
                  </Button>
                </div>
              </div>
            </Card>

            {/* Basic Personal & Banking Details Card */}
            {(() => {
              const hasAnySaved = Boolean(
                gmailStatus.bankingIdentity &&
                (gmailStatus.bankingIdentity.hasPan || gmailStatus.bankingIdentity.hasDob || gmailStatus.bankingIdentity.hasPhone || gmailStatus.bankingIdentity.hasAccountNumber)
              );
              const hasAnyInput = Boolean(panInput.trim() || dobInput.trim() || phoneInput.trim() || accountNumberInput.trim());
              const isPanValid = panInput.length === 10 ? /^[A-Z]{5}[0-9]{4}[A-Z]$/.test(panInput.trim()) : null;

              return (
                <Card className="p-6 sm:p-7 space-y-6 relative border border-[var(--app-border-subtle)] bg-[var(--app-card)] shadow-xs">
                  {/* Header Area */}
                  <div className="flex items-start sm:items-center justify-between pb-4 border-b border-[var(--app-border-subtle)] flex-wrap gap-3 relative">
                    <div className="flex items-center gap-3.5">
                      <div className="w-10 h-10 rounded-xl bg-emerald-500/10 text-emerald-500 border border-emerald-500/25 flex items-center justify-center flex-shrink-0">
                        <Landmark size={18} />
                      </div>
                      <div>
                        <div className="flex flex-wrap items-center gap-2">
                          <h2 className="text-sm sm:text-base font-bold tracking-tight text-[var(--app-fg)]">
                            Personal &amp; Banking Identity Vault
                          </h2>
                        </div>
                        <p className="text-xs text-[var(--app-fg-muted)] mt-0.5">
                          AES-256 encrypted identity details for tax reconciliation and e-statement decryption
                        </p>
                      </div>
                    </div>

                    <div className="flex flex-wrap items-center gap-2">
                      <div className="hidden sm:inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md bg-[var(--app-bg)] border border-[var(--app-border-subtle)] text-[11px] font-mono text-[var(--app-fg-muted)]">
                        <Lock size={11} className="text-emerald-700 dark:text-emerald-400" />
                        <span>AES-256 GCM</span>
                      </div>
                      {hasAnySaved ? (
                        <Badge variant="emerald" dot size="sm">
                          Vault Active &amp; Synced
                        </Badge>
                      ) : (
                        <Badge variant="neutral" size="sm">
                          Setup Required
                        </Badge>
                      )}
                    </div>
                  </div>

                  {/* Current Active Credentials Display */}
                  <div className="space-y-2 relative">
                    <div className="flex items-center justify-between text-xs font-semibold text-[var(--app-fg)]">
                      <span className="font-mono text-[11px] uppercase tracking-wider text-[var(--app-fg-muted)]">
                        Current Vault Status
                      </span>
                      <span className="text-[11px] text-[var(--app-fg-subtle)] font-normal">
                        {hasAnySaved ? "Active credentials are encrypted and ready" : "No credentials saved yet"}
                      </span>
                    </div>

                    <div className="grid grid-cols-1 sm:grid-cols-2 md:grid-cols-4 gap-3">
                      {/* PAN Card Status */}
                      <div className="p-3.5 rounded-xl border border-[var(--app-border-subtle)] bg-[var(--app-bg)]/80 flex flex-col justify-between gap-2.5 transition-all hover:border-[var(--app-border)]">
                        <div className="flex items-center justify-between">
                          <div className="flex flex-wrap items-center gap-2">
                            <div className="w-6 h-6 rounded-lg bg-emerald-500/10 text-emerald-700 dark:text-emerald-400 border border-emerald-500/20 flex items-center justify-center">
                              <CreditCard size={13} />
                            </div>
                            <span className="text-[11px] font-medium text-[var(--app-fg-muted)]">PAN Number</span>
                          </div>
                          {gmailStatus.bankingIdentity?.hasPan ? (
                            <Badge variant="emerald" size="sm">Encrypted</Badge>
                          ) : (
                            <Badge variant="neutral" size="sm">Not Configured</Badge>
                          )}
                        </div>
                        <div className="flex items-baseline justify-between mt-1">
                          <span className="font-mono text-xs sm:text-sm font-semibold tracking-wider text-[var(--app-fg)]">
                            {gmailStatus.bankingIdentity?.panMasked || "••••••••••"}
                          </span>
                          <span className="text-[11px] text-[var(--app-fg-subtle)] font-mono">10 chars</span>
                        </div>
                      </div>

                      {/* DOB Status */}
                      <div className="p-3.5 rounded-xl border border-[var(--app-border-subtle)] bg-[var(--app-bg)]/80 flex flex-col justify-between gap-2.5 transition-all hover:border-[var(--app-border)]">
                        <div className="flex items-center justify-between">
                          <div className="flex flex-wrap items-center gap-2">
                            <div className="w-6 h-6 rounded-lg bg-teal-500/10 text-teal-700 dark:text-teal-400 border border-teal-500/20 flex items-center justify-center">
                              <Calendar size={13} />
                            </div>
                            <span className="text-[11px] font-medium text-[var(--app-fg-muted)]">Date of Birth (DOB)</span>
                          </div>
                          {gmailStatus.bankingIdentity?.hasDob ? (
                            <Badge variant="emerald" size="sm">Configured</Badge>
                          ) : (
                            <Badge variant="neutral" size="sm">Not Configured</Badge>
                          )}
                        </div>
                        <div className="flex items-baseline justify-between mt-1">
                          <span className="font-mono text-xs sm:text-sm font-semibold tracking-wider text-[var(--app-fg)]">
                            {gmailStatus.bankingIdentity?.dobMasked || "••••-••-••"}
                          </span>
                          <span className="text-[11px] text-[var(--app-fg-subtle)] font-mono">YYYY-MM-DD</span>
                        </div>
                      </div>

                      {/* Mobile Status */}
                      <div className="p-3.5 rounded-xl border border-[var(--app-border-subtle)] bg-[var(--app-bg)]/80 flex flex-col justify-between gap-2.5 transition-all hover:border-[var(--app-border)]">
                        <div className="flex items-center justify-between">
                          <div className="flex flex-wrap items-center gap-2">
                            <div className="w-6 h-6 rounded-lg bg-cyan-500/10 text-cyan-700 dark:text-cyan-400 border border-cyan-500/20 flex items-center justify-center">
                              <Smartphone size={13} />
                            </div>
                            <span className="text-[11px] font-medium text-[var(--app-fg-muted)]">Registered Mobile</span>
                          </div>
                          {gmailStatus.bankingIdentity?.hasPhone ? (
                            <Badge variant="emerald" size="sm">Linked</Badge>
                          ) : (
                            <Badge variant="neutral" size="sm">Not Configured</Badge>
                          )}
                        </div>
                        <div className="flex items-baseline justify-between mt-1">
                          <span className="font-mono text-xs sm:text-sm font-semibold tracking-wider text-[var(--app-fg)]">
                            {gmailStatus.bankingIdentity?.phoneMasked ? `+91 ${gmailStatus.bankingIdentity.phoneMasked}` : "••••••••••"}
                          </span>
                          <span className="text-[11px] text-[var(--app-fg-subtle)] font-mono">10 digits</span>
                        </div>
                      </div>

                      {/* Account Number Status */}
                      <div className="p-3.5 rounded-xl border border-[var(--app-border-subtle)] bg-[var(--app-bg)]/80 flex flex-col justify-between gap-2.5 transition-all hover:border-[var(--app-border)]">
                        <div className="flex items-center justify-between">
                          <div className="flex flex-wrap items-center gap-2">
                            <div className="w-6 h-6 rounded-lg bg-sky-500/10 text-sky-700 dark:text-sky-400 border border-sky-500/20 flex items-center justify-center">
                              <Landmark size={13} />
                            </div>
                            <span className="text-[11px] font-medium text-[var(--app-fg-muted)]">Account Number</span>
                          </div>
                          {gmailStatus.bankingIdentity?.hasAccountNumber ? (
                            <Badge variant="emerald" size="sm">Encrypted</Badge>
                          ) : (
                            <Badge variant="neutral" size="sm">Not Configured</Badge>
                          )}
                        </div>
                        <div className="flex items-baseline justify-between mt-1">
                          <span className="font-mono text-xs sm:text-sm font-semibold tracking-wider text-[var(--app-fg)]">
                            {gmailStatus.bankingIdentity?.accountNumberMasked || "••••••••••••"}
                          </span>
                          <span className="inline-flex items-center gap-1 text-[11px] text-[var(--app-fg-muted)] font-mono">
                            <BankLogo name="Indian Bank" size={13} />
                            <span>Indian Bank</span>
                          </span>
                        </div>
                      </div>
                    </div>
                  </div>

                  {/* Automated Bank Statement Decryption Showcase */}
                  <div className="p-4 rounded-xl border border-[var(--app-border-subtle)] bg-[var(--app-bg)]/40 space-y-3 relative">
                    <div className="flex items-center justify-between flex-wrap gap-2">
                      <div className="flex items-center gap-2 text-xs font-semibold text-[var(--app-fg)]">
                        <Zap size={14} className="text-amber-700 dark:text-amber-400" />
                        <span>Automatic Statement Decryption</span>
                      </div>
                      <span className="text-[11px] text-[var(--app-fg-muted)] font-mono">In-Memory Matching</span>
                    </div>

                    <p className="text-xs text-[var(--app-fg-muted)] leading-relaxed">
                      ArthaX automatically compiles standard decryption passwords on-the-fly in memory when parsing PDF e-statements from supported banks and monthly investment CAS statements (NSDL/CDSL e-CAS, CAMS, KFintech). Saving your PAN below unlocks e-CAS PDFs automatically and filters out mismatched family PANs during Gmail sync.
                    </p>

                    {/* Supported Bank Badges */}
                    <div className="grid grid-cols-2 sm:grid-cols-4 md:grid-cols-7 gap-2 pt-1">
                      {[
                        { id: "sbi", name: "SBI", formula: "PAN/Mobile + DOB" },
                        { id: "indian_bank", name: "Indian Bank", formula: "Account Number" },
                        { id: "hdfc", name: "HDFC", formula: "PAN / Cust ID" },
                        { id: "icici", name: "ICICI", formula: "Name + DOB" },
                        { id: "axis", name: "Axis", formula: "Name + Mobile" },
                        { id: "kotak", name: "Kotak", formula: "CRN or DOB" },
                        { id: "pnb", name: "PNB", formula: "Auto-Derived" },
                      ].map((b) => (
                        <div
                          key={b.id}
                          className="flex flex-col items-center p-2 rounded-lg border border-[var(--app-border-subtle)] bg-[var(--app-card)]/80 text-center gap-1.5 hover:border-[var(--app-border)] transition-colors"
                          title={`${b.name}: ${b.formula}`}
                        >
                          <div className="w-7 h-7 flex items-center justify-center">
                            <BankLogo name={b.id} size={20} />
                          </div>
                          <span className="font-semibold text-[11px] text-[var(--app-fg)]">{b.name}</span>
                          <span className="text-[11px] font-mono text-[var(--app-fg-subtle)] truncate max-w-full">{b.formula}</span>
                        </div>
                      ))}
                    </div>

                    {/* Stored Bank Decryption Passwords */}
                    <div className="pt-3 border-t border-[var(--app-border-subtle)] space-y-2.5">
                      <div className="flex items-center justify-between text-xs font-semibold text-[var(--app-fg)]">
                        <div className="flex flex-wrap items-center gap-2">
                          <KeyRound size={13} className="text-emerald-700 dark:text-emerald-400" />
                          <span>Saved Bank Statement Passwords</span>
                        </div>
                        <span className="text-[11px] font-mono text-[var(--app-fg-muted)]">
                          {storedBankPasswords.length} custom key(s)
                        </span>
                      </div>

                      {storedBankPasswords.length > 0 && (
                        <div className="grid grid-cols-1 sm:grid-cols-2 md:grid-cols-3 gap-2">
                          {storedBankPasswords.map((sp) => (
                            <div
                              key={`${sp.bank}-${sp.hintPattern || "BANK_PASSWORD"}`}
                              className="p-2 rounded-lg border border-[var(--app-border-subtle)] bg-[var(--app-card)] flex items-center justify-between gap-2"
                            >
                              <div className="flex items-center gap-2 min-w-0">
                                <div className="w-6 h-6 rounded border border-[var(--app-border-subtle)] bg-[var(--app-bg)] flex items-center justify-center p-0.5 flex-shrink-0">
                                  <BankLogo name={sp.bank} size={15} />
                                </div>
                                <div className="min-w-0">
                                  <div className="text-xs font-medium text-[var(--app-fg)] truncate">
                                    {sp.bank.replace(/_/g, " ")}
                                    {sp.hintPattern === "ACCOUNT_NUMBER" ? " (Account #)" : ""}
                                  </div>
                                  <div className="text-[11px] text-emerald-700 dark:text-emerald-400 font-mono flex items-center gap-1">
                                    <Check size={10} /> Saved &amp; Encrypted
                                  </div>
                                </div>
                              </div>
                              <button
                                type="button"
                                onClick={() => handleDeleteCustomBankPassword(sp.bank, sp.hintPattern)}
                                className="w-10 h-10 flex items-center justify-center text-[var(--app-fg-muted)] hover:text-rose-700 dark:hover:text-rose-400 rounded-lg transition-colors cursor-pointer fintech-focus"
                                title={`Delete saved key for ${sp.bank}`}
                                aria-label={`Delete saved key for ${sp.bank}`}
                              >
                                <Trash2 size={14} />
                              </button>
                            </div>
                          ))}
                        </div>
                      )}

                      {/* Add Custom Bank Password Form */}
                      <div className="flex flex-col sm:flex-row items-stretch sm:items-center gap-2 pt-1">
                        <select
                          aria-label="Select bank or CAS provider"
                          value={newBankName}
                          onChange={(e) => setNewBankName(e.target.value)}
                          className="text-xs bg-[var(--app-card)] border border-[var(--app-border)] text-[var(--app-fg)] rounded-lg px-2.5 py-1.5 focus:outline-none focus:ring-1 focus:ring-emerald-500/50 cursor-pointer min-w-[140px]"
                        >
                          <option value="INDIAN_BANK">Indian Bank</option>
                          <option value="SBI">State Bank of India (SBI)</option>
                          <option value="HDFC">HDFC Bank</option>
                          <option value="ICICI">ICICI Bank</option>
                          <option value="AXIS">Axis Bank</option>
                          <option value="KOTAK">Kotak Mahindra Bank</option>
                          <option value="PNB">Punjab National Bank</option>
                          <option value="CANARA">Canara Bank</option>
                          <option value="BOB">Bank of Baroda</option>
                          <option value="UNION">Union Bank of India</option>
                          <option value="NSDL_ECAS">NSDL e-CAS</option>
                          <option value="CDSL_ECAS">CDSL e-CAS</option>
                          <option value="CAMS_CAS">CAMS CAS</option>
                          <option value="KFINTECH_CAS">KFintech CAS</option>
                          <option value="OTHER">Other Bank / CAS</option>
                        </select>

                        <div className="relative flex-1">
                          <input
                            type={showNewBankPassword ? "text" : "password"}
                            aria-label="Statement PDF password"
                            value={newBankPassword}
                            onChange={(e) => setNewBankPassword(e.target.value)}
                            placeholder={`Enter ${newBankName.replace(/_/g, " ")} password`}
                            className="w-full min-h-10 text-xs font-mono px-3 pr-11 py-1.5 rounded-lg border border-[var(--app-border)] bg-[var(--app-card)] text-[var(--app-fg)] placeholder:text-[var(--app-muted)] placeholder:font-sans focus:outline-none focus:ring-1 focus:ring-emerald-500/50"
                          />
                          <button
                            type="button"
                            onClick={() => setShowNewBankPassword(!showNewBankPassword)}
                            className="absolute inset-y-0 right-0 w-10 flex items-center justify-center text-[var(--app-fg-muted)] hover:text-[var(--app-fg)] cursor-pointer rounded-r-lg fintech-focus"
                            title={showNewBankPassword ? "Hide password" : "Show password"}
                            aria-label={showNewBankPassword ? "Hide password" : "Show password"}
                            aria-pressed={showNewBankPassword}
                          >
                            {showNewBankPassword ? <EyeOff aria-hidden="true" size={14} /> : <Eye aria-hidden="true" size={14} />}
                          </button>
                        </div>

                        <Button
                          variant="secondary"
                          size="sm"
                          loading={savingBankPassword}
                          disabled={savingBankPassword || !newBankPassword.trim()}
                          onClick={handleSaveCustomBankPassword}
                          icon={savingBankPassword ? undefined : <Plus size={12} />}
                          className="whitespace-nowrap text-xs shadow-xs"
                        >
                          Save Password
                        </Button>
                      </div>
                    </div>
                  </div>

                  {/* Form Section */}
                  <div className="space-y-3 pt-2 border-t border-[var(--app-border-subtle)] relative">
                    <div className="flex items-center justify-between">
                      <div>
                        <h3 className="text-xs font-bold uppercase tracking-wider font-mono text-[var(--app-fg)]">
                          {hasAnySaved ? "Update Identity Keys" : "Configure Identity Keys"}
                        </h3>
                        <p className="text-[11px] text-[var(--app-fg-muted)] mt-0.5">
                          Leave fields blank to keep their existing saved values. Only populated fields will be updated.
                        </p>
                      </div>
                      {hasAnyInput && (
                        <button
                          type="button"
                          onClick={() => {
                            setPanInput("");
                            setDobInput("");
                            setPhoneInput("");
                            setAccountNumberInput("");
                          }}
                          className="min-h-10 px-2 text-[11px] text-[var(--app-fg-muted)] hover:text-rose-700 dark:hover:text-rose-400 transition-colors cursor-pointer rounded-lg fintech-focus"
                        >
                          Clear inputs
                        </button>
                      )}
                    </div>

                    <div className="grid grid-cols-1 sm:grid-cols-2 md:grid-cols-4 gap-3.5">
                      {/* PAN Input */}
                      <div>
                        <Input
                          label={
                            <div className="flex items-center justify-between">
                              <span>PAN Number</span>
                              {panInput.length === 10 ? (
                                isPanValid ? (
                                  <span className="text-[11px] text-emerald-700 dark:text-emerald-400 font-mono font-normal flex items-center gap-0.5">
                                    <Check size={11} /> Valid PAN
                                  </span>
                                ) : (
                                  <span className="text-[11px] text-amber-800 dark:text-amber-400 font-mono font-normal">
                                    Format: 5L-4N-1L
                                  </span>
                                )
                              ) : panInput.length > 0 ? (
                                <span className="text-[11px] text-[var(--app-fg-subtle)] font-mono font-normal">
                                  {panInput.length}/10
                                </span>
                              ) : null}
                            </div>
                          }
                          type="text"
                          leftIcon={<CreditCard size={14} />}
                          placeholder={gmailStatus.bankingIdentity?.panMasked ? `Saved: ${gmailStatus.bankingIdentity.panMasked}` : "e.g. ABCDE1234F"}
                          value={panInput}
                          maxLength={10}
                          onChange={(e) => setPanInput(e.target.value.toUpperCase().replace(/[^A-Z0-9]/g, ""))}
                          className="font-mono text-xs uppercase tracking-wider"
                          helperText="10-character alphanumeric PAN"
                        />
                      </div>

                      {/* DOB Input */}
                      <div>
                        <Input
                          label="Date of Birth (DOB)"
                          type="date"
                          leftIcon={<Calendar size={14} />}
                          value={dobInput}
                          max={getLocalDateString(new Date(), "Asia/Kolkata")}
                          onChange={(e) => setDobInput(e.target.value)}
                          className="font-mono text-xs"
                          helperText={gmailStatus.bankingIdentity?.dobMasked ? `Saved: ${gmailStatus.bankingIdentity.dobMasked}` : "Used for SBI & ICICI decryption"}
                        />
                      </div>

                      {/* Mobile Input */}
                      <div>
                        <Input
                          label={
                            <div className="flex items-center justify-between">
                              <span>Registered Mobile</span>
                              {phoneInput.length === 10 ? (
                                <span className="text-[11px] text-emerald-700 dark:text-emerald-400 font-mono font-normal flex items-center gap-0.5">
                                  <Check size={11} /> 10 digits
                                </span>
                              ) : phoneInput.length > 0 ? (
                                <span className="text-[11px] text-[var(--app-fg-subtle)] font-mono font-normal">
                                  {phoneInput.length}/10
                                </span>
                              ) : null}
                            </div>
                          }
                          type="tel"
                          leftIcon={<Smartphone size={14} />}
                          placeholder={gmailStatus.bankingIdentity?.phoneMasked ? `Saved: ${gmailStatus.bankingIdentity.phoneMasked}` : "10-digit number"}
                          value={phoneInput}
                          maxLength={10}
                          onChange={(e) => setPhoneInput(e.target.value.replace(/\D/g, ""))}
                          className="font-mono text-xs tracking-wider"
                          helperText="Primary mobile linked with bank"
                        />
                      </div>

                      {/* Account Number Input */}
                      <div>
                        <Input
                          label={
                            <div className="flex items-center justify-between">
                              <span>Account Number</span>
                              {accountNumberInput.length >= 9 ? (
                                <span className="text-[11px] text-emerald-700 dark:text-emerald-400 font-mono font-normal flex items-center gap-0.5">
                                  <Check size={11} /> Valid Digits
                                </span>
                              ) : accountNumberInput.length > 0 ? (
                                <span className="text-[11px] text-[var(--app-fg-subtle)] font-mono font-normal">
                                  {accountNumberInput.length} digits
                                </span>
                              ) : null}
                            </div>
                          }
                          type="text"
                          leftIcon={<BankLogo name="Indian Bank" size={14} />}
                          placeholder={gmailStatus.bankingIdentity?.accountNumberMasked ? `Saved: ${gmailStatus.bankingIdentity.accountNumberMasked}` : "e.g. 11-16 digits"}
                          value={accountNumberInput}
                          maxLength={25}
                          onChange={(e) => setAccountNumberInput(e.target.value.replace(/[^0-9]/g, ""))}
                          className="font-mono text-xs tracking-wider"
                          helperText="Used for Indian Bank statement"
                        />
                      </div>
                    </div>
                  </div>

                  {/* Action Bar */}
                  <div className="flex items-center justify-between flex-wrap gap-3 pt-3 border-t border-[var(--app-border-subtle)] relative">
                    <div className="flex items-center gap-2 text-xs text-[var(--app-fg-muted)] max-w-md">
                      <ShieldCheck size={15} className="text-emerald-700 dark:text-emerald-400 flex-shrink-0" />
                      <span className="leading-tight text-[11px]">
                        Protected by AES-256-GCM server-side encryption at rest. Your keys are never exposed in logs or client responses.
                      </span>
                    </div>

                    <div className="flex flex-wrap items-center gap-2">
                      <Button
                        variant="primary"
                        size="md"
                        loading={savingIdentity}
                        disabled={savingIdentity || (!panInput.trim() && !dobInput.trim() && !phoneInput.trim() && !accountNumberInput.trim())}
                        onClick={handleSaveBankingIdentity}
                        icon={savingIdentity ? undefined : <Lock size={13} />}
                        className="min-w-[170px] shadow-sm font-semibold"
                      >
                        {savingIdentity ? "Encrypting & Storing..." : hasAnySaved ? "Update Identity Keys" : "Save & Encrypt Keys"}
                      </Button>
                    </div>
                  </div>
                </Card>
              );
            })()}

            {/* Comprehensive Account Profile Details & Status Card */}
            <Card className="p-6 sm:p-7 space-y-5">
              <div className="flex items-center justify-between pb-3 border-b border-[var(--app-border-subtle)] flex-wrap gap-2">
                <div className="flex items-center gap-3">
                  <div className="w-9 h-9 rounded-xl bg-emerald-500/10 text-emerald-400 border border-emerald-500/20 flex items-center justify-center flex-shrink-0">
                    <ShieldCheck size={16} />
                  </div>
                  <div>
                    <h2 className="text-sm font-bold tracking-tight">Account Profile Details</h2>
                    <p className="text-xs text-[var(--app-fg-muted)]">Verified credentials and active authentication session</p>
                  </div>
                </div>

                <Badge variant="emerald" dot>
                  Active Session
                </Badge>
              </div>

              <div className="grid grid-cols-1 md:grid-cols-2 gap-3 pt-1">
                {/* Email Item */}
                <div className="p-3.5 rounded-xl border border-[var(--app-border-subtle)] bg-[var(--app-bg)] space-y-1">
                  <div className="flex items-center justify-between">
                    <span className="text-[11px] font-mono uppercase tracking-wider text-[var(--app-fg-muted)] flex items-center gap-1.5">
                      <Mail size={11} />
                      <span>Primary Email</span>
                    </span>
                    <Badge variant="emerald" size="sm">Verified</Badge>
                  </div>
                  {user?.email ? (
                    <a
                      href={`mailto:${user.email}`}
                      className="block text-xs font-semibold font-mono truncate text-[var(--app-fg)] hover:text-emerald-700 dark:hover:text-emerald-400 transition-colors"
                    >
                      {user.email}
                    </a>
                  ) : (
                    <div className="text-xs font-semibold font-mono truncate text-[var(--app-fg)]">
                      Local Guest Mode
                    </div>
                  )}
                </div>

                {/* Full Legal / Auth Name */}
                <div className="p-3.5 rounded-xl border border-[var(--app-border-subtle)] bg-[var(--app-bg)] space-y-1">
                  <span className="text-[11px] font-mono uppercase tracking-wider text-[var(--app-fg-muted)] flex items-center gap-1.5">
                    <User size={11} />
                    <span>Auth Identity Name</span>
                  </span>
                  <div className="text-xs font-semibold truncate text-[var(--app-fg)]">
                    {user?.user_metadata?.full_name || user?.user_metadata?.name || profile?.name || "arthaX User"}
                  </div>
                </div>

                {/* Auth Provider */}
                <div className="p-3.5 rounded-xl border border-[var(--app-border-subtle)] bg-[var(--app-bg)] space-y-1">
                  <span className="text-[11px] font-mono uppercase tracking-wider text-[var(--app-fg-muted)] flex items-center gap-1.5">
                    <KeyRound size={11} />
                    <span>Authentication Provider</span>
                  </span>
                  <div className="text-xs font-semibold truncate text-[var(--app-fg)] flex items-center gap-1.5">
                    {isGoogleUser ? (
                      <>
                        <span className="text-sky-700 dark:text-sky-400">Google OAuth (SSO)</span>
                        <CheckCircle2 size={12} className="text-emerald-700 dark:text-emerald-400" />
                      </>
                    ) : (
                      <span>Email & Secure Password</span>
                    )}
                  </div>
                </div>

                {/* Account UUID */}
                <div className="p-3.5 rounded-xl border border-[var(--app-border-subtle)] bg-[var(--app-bg)] space-y-1">
                  <span className="text-[11px] font-mono uppercase tracking-wider text-[var(--app-fg-muted)]">
                    Account UUID
                  </span>
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-xs font-mono text-[var(--app-fg-muted)] truncate select-all">
                      {user?.id || "-"}
                    </span>
                    <button
                      type="button"
                      onClick={handleCopyAccountId}
                      className="w-10 h-10 flex items-center justify-center rounded-lg hover:bg-[var(--app-card-hover)] text-[var(--app-fg-muted)] hover:text-[var(--app-fg)] transition-colors cursor-pointer fintech-focus"
                      title="Copy full UUID"
                      aria-label="Copy full account UUID"
                    >
                      {copiedAccountId ? <Check size={14} className="text-emerald-700 dark:text-emerald-400" /> : <Copy size={14} />}
                    </button>
                  </div>
                </div>
              </div>
            </Card>

            {/* ArthaX Web App (PWA) Installation Card */}
            <Card className="p-6 sm:p-7 space-y-4">
              <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
                <div className="flex items-start sm:items-center gap-3.5">
                  <div className="w-10 h-10 rounded-xl bg-emerald-500/10 text-emerald-700 dark:text-emerald-400 border border-emerald-500/20 flex items-center justify-center flex-shrink-0">
                    <Smartphone size={18} />
                  </div>
                  <div className="space-y-0.5">
                    <div className="flex flex-wrap items-center gap-2">
                      <h2 className="text-sm font-bold tracking-tight">ArthaX Web App</h2>
                      {isPwaInstalled ? (
                        <Badge variant="emerald" dot size="sm">
                          Installed
                        </Badge>
                      ) : (
                        <Badge variant="neutral" size="sm">
                          Fast &amp; Offline Ready
                        </Badge>
                      )}
                    </div>
                    <p className="text-xs text-[var(--app-fg-muted)]">
                      {isPwaInstalled
                        ? "Running in standalone app mode with offline access and instant launch."
                        : "Install ArthaX to your home screen or desktop for fullscreen view, offline access, and faster navigation."}
                    </p>
                  </div>
                </div>

                {isPwaInstalled ? (
                  <div className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl border border-emerald-500/25 bg-emerald-500/10 text-emerald-700 dark:text-emerald-400 text-xs font-semibold self-start sm:self-center">
                    <CheckCircle2 size={14} />
                    <span>App Installed</span>
                  </div>
                ) : (
                  <Button
                    variant="primary"
                    size="md"
                    loading={installingPwa}
                    onClick={handleInstallPwaFromSettings}
                    icon={installingPwa ? undefined : <Download size={14} />}
                    className="self-start sm:self-center whitespace-nowrap"
                  >
                    {isIosPwa ? "Add to Home Screen" : "Install App"}
                  </Button>
                )}
              </div>

              {!isPwaInstalled && !canPromptNativePwa && (
                <p className="text-[11px] text-[var(--app-fg-muted)] pt-2 border-t border-[var(--app-border-subtle)]">
                  Click {isIosPwa ? '"Add to Home Screen"' : '"Install App"'} for step-by-step installation instructions in your browser.
                </p>
              )}
            </Card>
          </div>
        )}

        {/* TAB 2: STATEMENTS & DATA REPORTS */}
        {activeTab === "statements" && (
          <div className="animate-in fade-in duration-200">
            <Card className="p-3 sm:p-4 space-y-3">
              {/* Compact Header & Quick Bulk Actions */}
              <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2.5 pb-2.5 border-b border-[var(--app-border-subtle)]">
                <div className="flex items-center gap-2 min-w-0">
                  <div className="w-6 h-6 rounded-md bg-sky-500/10 text-sky-700 dark:text-sky-400 border border-sky-500/20 flex items-center justify-center flex-shrink-0">
                    <FileText size={13} />
                  </div>
                  <div className="flex items-center gap-2 min-w-0">
                    <h2 className="text-xs font-semibold tracking-tight text-[var(--app-fg)] truncate">Statements & Reports</h2>
                    <Badge variant="neutral" size="sm" className="font-mono text-[11px] px-2 py-0.5">
                      {loadingCounts ? "..." : `${counts.total} items`}
                    </Badge>
                  </div>
                </div>

                {/* 1-Click Master Bulk Export Bar - Compact */}
                <div className="flex items-center gap-1.5 flex-wrap sm:flex-nowrap">
                  <Button
                    variant="secondary"
                    size="xs"
                    className="h-6.5 px-2.5 text-[11px] font-medium border-[var(--app-border-subtle)] hover:border-[var(--app-border)]"
                    icon={exportingTarget === "master_pdf" ? <Loader2 size={11} className="animate-spin text-rose-400" /> : <FileText size={11} className="text-rose-400" />}
                    disabled={exportingTarget !== null}
                    onClick={handleExportMasterPDF}
                    title="Export consolidated Master Portfolio PDF"
                  >
                    Portfolio PDF
                  </Button>

                  <Button
                    variant="secondary"
                    size="xs"
                    className="h-6.5 px-2.5 text-[11px] font-medium border-[var(--app-border-subtle)] hover:border-[var(--app-border)]"
                    icon={exportingTarget === "all_csv" ? <Loader2 size={11} className="animate-spin text-emerald-400" /> : <FolderDown size={11} className="text-emerald-400" />}
                    disabled={exportingTarget !== null}
                    onClick={handleExportAllCSVs}
                    title="Export all tables into CSV files"
                  >
                    All CSVs
                  </Button>

                  <Button
                    variant="secondary"
                    size="xs"
                    className="h-6.5 px-2.5 text-[11px] font-medium border-[var(--app-border-subtle)] hover:border-[var(--app-border)]"
                    icon={exportingTarget === "all_json" ? <Loader2 size={11} className="animate-spin text-sky-400" /> : <Download size={11} className="text-sky-400" />}
                    disabled={exportingTarget !== null}
                    onClick={handleExportAllJSON}
                    title="Full workspace JSON backup"
                  >
                    Backup JSON
                  </Button>

                  <Button
                    variant="secondary"
                    size="xs"
                    className="h-6.5 px-2.5 text-[11px] font-medium border-[var(--app-border-subtle)] hover:border-[var(--app-border)]"
                    icon={<FileSpreadsheet size={11} className="text-emerald-400" />}
                    onClick={() => {
                      window.open("/api/v1/workspace/export?format=xlsx&entity=all", "_blank", "noopener,noreferrer");
                    }}
                    title="Export complete multi-sheet Excel Workbook (.xlsx)"
                  >
                    Excel (.xlsx)
                  </Button>
                </div>
              </div>

              {/* Compact Individual Datasets Table */}
              <div className="divide-y divide-[var(--app-border-subtle)] rounded-lg border border-[var(--app-border-subtle)] bg-[var(--app-bg)] overflow-hidden">
                {DATASET_ROWS.map((ds) => {
                  const Icon = ds.icon;
                  return (
                    <div
                      key={ds.id}
                      className="flex items-center justify-between px-2.5 py-1.5 sm:px-3 sm:py-2 gap-2 hover:bg-[var(--app-card-hover)] transition-colors"
                      title={ds.desc}
                    >
                      <div className="flex items-center gap-2 min-w-0">
                        <div className={`w-5 h-5 rounded border flex items-center justify-center flex-shrink-0 ${ds.iconColor}`}>
                          <Icon size={11} />
                        </div>
                        <span className="font-medium text-xs tracking-tight truncate text-[var(--app-fg)]">
                          {ds.name}
                        </span>
                        <span className="text-[11px] font-mono text-[var(--app-fg-muted)] bg-[var(--app-card)] px-2 py-0.5 rounded border border-[var(--app-border-subtle)] flex-shrink-0">
                          {ds.count} {ds.count === 1 ? "row" : "rows"}
                        </span>
                      </div>

                      {/* Compact Dual Action Buttons */}
                      <div className="flex items-center gap-1.5 flex-shrink-0">
                        <button
                          type="button"
                          className="inline-flex items-center gap-1.5 min-h-10 px-3 text-[11px] font-medium rounded-lg border border-[var(--app-border-subtle)] hover:border-[var(--app-border)] bg-[var(--app-card)] hover:bg-[var(--app-card-hover)] text-[var(--app-fg-muted)] hover:text-[var(--app-fg)] transition-all cursor-pointer disabled:opacity-50 disabled:pointer-events-none active:scale-95 fintech-focus"
                          disabled={exportingTarget !== null}
                          onClick={ds.pdfFn}
                          title={`Export ${ds.name} as PDF`}
                        >
                          {exportingTarget === ds.pdfTarget ? (
                            <Loader2 size={12} className="animate-spin text-rose-700 dark:text-rose-400" />
                          ) : (
                            <FileText size={12} className="text-rose-700 dark:text-rose-400" />
                          )}
                          <span>PDF</span>
                        </button>

                        <button
                          type="button"
                          className="inline-flex items-center gap-1.5 min-h-10 px-3 text-[11px] font-medium rounded-lg border border-[var(--app-border-subtle)] hover:border-[var(--app-border)] bg-[var(--app-card)] hover:bg-[var(--app-card-hover)] text-[var(--app-fg-muted)] hover:text-[var(--app-fg)] transition-all cursor-pointer disabled:opacity-50 disabled:pointer-events-none active:scale-95 fintech-focus"
                          disabled={exportingTarget !== null}
                          onClick={ds.csvFn}
                          title={`Export ${ds.name} as CSV`}
                        >
                          {exportingTarget === ds.csvTarget ? (
                            <Loader2 size={12} className="animate-spin text-emerald-700 dark:text-emerald-400" />
                          ) : (
                            <FileSpreadsheet size={12} className="text-emerald-700 dark:text-emerald-400" />
                          )}
                          <span>CSV</span>
                        </button>
                      </div>
                    </div>
                  );
                })}
              </div>
            </Card>

            <Card className="p-4 sm:p-5 space-y-3 mt-4">
              <div className="flex items-center justify-between gap-2 pb-2 border-b border-[var(--app-border-subtle)]">
                <div>
                  <h3 className="text-xs font-bold text-[var(--app-fg)]">Imported Statements History &amp; Rollback</h3>
                  <p className="text-[11px] text-[var(--app-muted)]">Audit ingested bank statements or roll back an import safely</p>
                </div>
                <Badge variant="neutral" size="xs">{importedStatements.length} files</Badge>
              </div>
              {importedStatements.length === 0 ? (
                <div className="text-xs text-[var(--app-muted)] py-2">No imported statements recorded yet.</div>
              ) : (
                <div className="divide-y divide-[var(--app-border-subtle)]">
                  {importedStatements.slice(0, 12).map((st) => (
                    <div key={st.id} className="py-2 flex flex-wrap items-center justify-between gap-2 text-xs">
                      <div className="min-w-0">
                        <div className="font-semibold text-[var(--app-fg)] truncate">{st.file_name || st.bank_name || "Statement"}</div>
                        <div className="text-[11px] text-[var(--app-muted)] font-mono">
                          {st.bank_name || "Bank"} {st.account_number_last4 ? `••••${st.account_number_last4}` : ""} • {st.transactions_count ?? 0} txns • {st.status || "IMPORTED"}
                        </div>
                      </div>
                      <Button
                        type="button"
                        variant="ghost"
                        size="xs"
                        loading={rollingBackStmtId === st.id}
                        onClick={() => void handleRollbackStatement(st.id)}
                      >
                        Rollback
                      </Button>
                    </div>
                  ))}
                </div>
              )}
            </Card>
          </div>
        )}

        {/* TAB 3: INTEGRATIONS & BOTS */}
        {activeTab === "integrations" && (
          <div className="space-y-6 animate-in fade-in duration-200">
            {/* UNIFIED INTEGRATION HEALTH CENTRE */}
            <Card className="p-5 sm:p-6 space-y-4">
              <div className="flex flex-wrap items-center justify-between gap-3 pb-3 border-b border-[var(--app-border-subtle)]">
                <div>
                  <h2 className="text-sm font-bold text-[var(--app-fg)]">Integration Health Centre</h2>
                  <p className="text-xs text-[var(--app-muted)]">
                    Read-only permission posture, token health, recent sync jobs, and notification schedules. Never exposes raw tokens.
                  </p>
                </div>
                <Badge variant="emerald" size="xs">READ-ONLY SCOPE VERIFIED</Badge>
              </div>
              <div className="grid grid-cols-2 lg:grid-cols-4 gap-3 text-xs">
                <div className="p-3 rounded-xl border border-[var(--app-border-subtle)] bg-[var(--app-bg)]">
                  <div className="text-[11px] text-[var(--app-muted)]">Gmail OAuth</div>
                  <div className="font-bold mt-0.5 text-[var(--app-fg)]">
                    {gmailStatus.connected ? "Connected (Read-Only)" : "Not Connected"}
                  </div>
                </div>
                <div className="p-3 rounded-xl border border-[var(--app-border-subtle)] bg-[var(--app-bg)]">
                  <div className="text-[11px] text-[var(--app-muted)]">Zerodha Kite</div>
                  <div className="font-bold mt-0.5 text-[var(--app-fg)]">
                    {zerodhaStatus.connected ? "Connected (Daily 6 AM IST Expiry)" : zerodhaStatus.configured ? "Credentials Saved" : "Disconnected"}
                  </div>
                </div>
                <div className="p-3 rounded-xl border border-[var(--app-border-subtle)] bg-[var(--app-bg)]">
                  <div className="text-[11px] text-[var(--app-muted)]">Binance Spot</div>
                  <div className="font-bold mt-0.5 text-[var(--app-fg)]">
                    {binanceStatus.connected ? `Connected (${binanceStatus.assetsCount} assets)` : "Disconnected"}
                  </div>
                </div>
                <div className="p-3 rounded-xl border border-[var(--app-border-subtle)] bg-[var(--app-bg)]">
                  <div className="text-[11px] text-[var(--app-muted)]">Telegram Bot</div>
                  <div className="font-bold mt-0.5 text-[var(--app-fg)]">
                    {telegramData.is_linked ? "Linked" : "Not Linked"}
                  </div>
                </div>
              </div>
              {Array.isArray(automationStatus?.recentJobs) && automationStatus.recentJobs.length > 0 && (
                <div className="space-y-1.5 pt-1">
                  <div className="text-[10px] font-mono uppercase text-[var(--app-muted)]">Recent Automation &amp; Sync Runs</div>
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                    {automationStatus.recentJobs.slice(0, 6).map((j) => (
                      <div key={j.id} className="px-3 py-2 rounded-lg border border-[var(--app-border-subtle)] bg-[var(--app-bg)] text-[11px] flex items-center justify-between gap-2">
                        <span className="font-mono truncate">{j.job_type}</span>
                        <Badge variant={j.status === "COMPLETED" || j.status === "SUCCESS" ? "emerald" : "warning"} size="xs">{j.status}</Badge>
                      </div>
                    ))}
                  </div>
                </div>
              )}
            </Card>

            {/* IN-APP NOTIFICATION PREFERENCES */}
            <Card className="p-5 sm:p-6 space-y-4">
              <div className="flex flex-wrap items-center justify-between gap-2 pb-3 border-b border-[var(--app-border-subtle)]">
                <div>
                  <h2 className="text-sm font-bold text-[var(--app-fg)]">Alert &amp; Reminder Preferences</h2>
                  <p className="text-xs text-[var(--app-muted)]">Configure lead days and thresholds for CC due, EMI, FD maturity, insurance renewal, and vault expiry alerts.</p>
                </div>
                <Button type="button" variant="primary" size="xs" loading={savingNotifPrefs} onClick={() => void saveNotificationPrefs()}>
                  Save Alert Rules
                </Button>
              </div>
              <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-5 gap-3 text-xs">
                <label className="space-y-1">
                  <span className="text-[11px] text-[var(--app-muted)] block">CC Due Lead (Days)</span>
                  <input type="number" min={1} max={30} value={notifPrefs.cc_due_days_before} onChange={(e) => setNotifPrefs((p) => ({ ...p, cc_due_days_before: Number(e.target.value) || 5 }))} className="w-full px-2.5 py-1.5 rounded-lg border border-[var(--app-border)] bg-[var(--app-bg)] font-mono" />
                </label>
                <label className="space-y-1">
                  <span className="text-[11px] text-[var(--app-muted)] block">CC Util Alert (%)</span>
                  <input type="number" min={5} max={100} value={notifPrefs.cc_utilization_threshold_pct} onChange={(e) => setNotifPrefs((p) => ({ ...p, cc_utilization_threshold_pct: Number(e.target.value) || 30 }))} className="w-full px-2.5 py-1.5 rounded-lg border border-[var(--app-border)] bg-[var(--app-bg)] font-mono" />
                </label>
                <label className="space-y-1">
                  <span className="text-[11px] text-[var(--app-muted)] block">EMI Lead (Days)</span>
                  <input type="number" min={1} max={30} value={notifPrefs.emi_due_days_before} onChange={(e) => setNotifPrefs((p) => ({ ...p, emi_due_days_before: Number(e.target.value) || 3 }))} className="w-full px-2.5 py-1.5 rounded-lg border border-[var(--app-border)] bg-[var(--app-bg)] font-mono" />
                </label>
                <label className="space-y-1">
                  <span className="text-[11px] text-[var(--app-muted)] block">FD Maturity (Days)</span>
                  <input type="number" min={1} max={90} value={notifPrefs.fd_maturity_days_before} onChange={(e) => setNotifPrefs((p) => ({ ...p, fd_maturity_days_before: Number(e.target.value) || 14 }))} className="w-full px-2.5 py-1.5 rounded-lg border border-[var(--app-border)] bg-[var(--app-bg)] font-mono" />
                </label>
                <label className="space-y-1">
                  <span className="text-[11px] text-[var(--app-muted)] block">Insurance/Doc (Days)</span>
                  <input type="number" min={1} max={90} value={notifPrefs.insurance_renewal_days_before} onChange={(e) => setNotifPrefs((p) => ({ ...p, insurance_renewal_days_before: Number(e.target.value) || 30 }))} className="w-full px-2.5 py-1.5 rounded-lg border border-[var(--app-border)] bg-[var(--app-bg)] font-mono" />
                </label>
              </div>
              <div className="flex flex-wrap gap-4 text-xs pt-1">
                <label className="flex items-center gap-2 cursor-pointer">
                  <input type="checkbox" checked={notifPrefs.in_app_enabled} onChange={(e) => setNotifPrefs((p) => ({ ...p, in_app_enabled: e.target.checked }))} />
                  <span>In-App Bell Alerts</span>
                </label>
                <label className="flex items-center gap-2 cursor-pointer">
                  <input type="checkbox" checked={notifPrefs.missed_payment_alerts} onChange={(e) => setNotifPrefs((p) => ({ ...p, missed_payment_alerts: e.target.checked }))} />
                  <span>Missed Payment &amp; Overdue Alerts</span>
                </label>
              </div>
            </Card>

            {/* MODEL CONTEXT PROTOCOL (MCP) CARD */}
            <McpIntegrationCard userId={userId} />

            {/* SMART EMAIL ALERTS & DIGEST (RESEND) */}
            <EmailAlertsCard />

            {/* TELEGRAM BOT CARD */}
            <Card className="p-6 sm:p-7 space-y-6">
              <div className="flex items-center justify-between pb-4 border-b border-[var(--app-border-subtle)] flex-wrap gap-3">
                <div className="flex items-center gap-3">
                  <div className="w-10 h-10 rounded-xl bg-[#229ED9]/10 text-[#229ED9] border border-[#229ED9]/25 flex items-center justify-center flex-shrink-0 shadow-sm">
                    <Send size={18} className="translate-x-[-1px] translate-y-[-1px]" />
                  </div>
                  <div>
                    <h2 className="text-sm font-bold tracking-tight">Telegram Bot Integration</h2>
                    <p className="text-xs text-[var(--app-fg-muted)]">Log expenses, check balances, and parse bank SMS alerts right from Telegram</p>
                  </div>
                </div>

                <div>
                  {loadingTelegram ? (
                    <Badge variant="neutral" className="animate-pulse flex items-center gap-1.5 text-[11px]">
                      <Loader2 size={11} className="animate-spin text-sky-700 dark:text-[#229ED9]" />
                      <span>Checking...</span>
                    </Badge>
                  ) : telegramData.is_linked ? (
                    <Badge variant="emerald" dot>
                      Connected: @{telegramData.telegram_username || "Direct Chat"}
                    </Badge>
                  ) : (
                    <Badge variant="neutral">Not Linked</Badge>
                  )}
                </div>
              </div>

              {/* Status & Connection Actions */}
              {loadingTelegram ? (
                <div className="p-4 rounded-xl border border-[var(--app-border-subtle)] bg-[var(--app-bg-subtle)] space-y-3 animate-pulse">
                  <div className="flex items-center justify-between flex-wrap gap-2 text-xs">
                    <div className="space-y-1.5 flex-1 min-w-[200px]">
                      <div className="h-4 w-40 rounded bg-[var(--app-border-subtle)]" />
                      <div className="h-3 w-56 rounded bg-[var(--app-border-subtle)]" />
                    </div>
                    <div className="h-8 w-24 rounded-lg bg-[var(--app-border-subtle)]" />
                  </div>
                </div>
              ) : telegramData.is_linked ? (
                <div className="p-4 rounded-xl border border-emerald-500/20 bg-emerald-500/5 space-y-4">
                  <div className="flex items-center justify-between flex-wrap gap-2 text-xs">
                    <div className="space-y-1">
                      <div className="font-semibold text-emerald-700 dark:text-emerald-400 flex items-center gap-1.5">
                        <CheckCircle2 size={14} />
                        <span>Telegram Chat Active</span>
                      </div>
                      <p className="text-[var(--app-fg-muted)] text-[11px]">
                        Chat ID: <span className="font-mono text-xs">{telegramData.telegram_chat_id}</span>
                        {telegramData.telegram_username && (
                          <span> • Username: <span className="font-mono">@{telegramData.telegram_username}</span></span>
                        )}
                      </p>
                    </div>

                    <div className="flex flex-wrap items-center gap-2">
                      <a
                        href={`tg://resolve?domain=${telegramData.bot_username}`}
                        className="min-h-10 inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-[#229ED9] hover:bg-[#1e8ec3] text-white text-xs font-medium transition-all shadow-sm"
                      >
                        <Send size={12} />
                        <span>Open in App</span>
                      </a>

                      <a
                        href={`https://telegram.me/${telegramData.bot_username}`}
                        target="_blank"
                        rel="noreferrer"
                        className="min-h-10 inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-[#229ED9]/30 hover:bg-[#229ED9]/10 text-xs font-medium transition-all shadow-sm"
                      >
                        <span>Browser</span>
                        <ExternalLink size={11} className="text-[var(--app-fg-muted)]" />
                      </a>

                      <Button
                        variant="outline"
                        size="sm"
                        className="border-rose-500/30 text-rose-700 dark:text-rose-400 hover:bg-rose-500/10"
                        loading={refreshingTelegram}
                        onClick={handleUnlinkTelegram}
                      >
                        Disconnect
                      </Button>
                    </div>
                  </div>
                </div>
              ) : (
                <div className="p-5 rounded-xl border border-[var(--app-border-subtle)] bg-[var(--app-bg)] space-y-4">
                  <div className="text-xs space-y-1">
                    <h3 className="font-semibold">Connect Your Telegram Account</h3>
                    <p className="text-[var(--app-fg-muted)]">
                      Link your Telegram chat to automatically record expenses from text messages and forwarded bank debit alerts.
                    </p>
                  </div>

                  <div className="grid grid-cols-1 md:grid-cols-2 gap-3 pt-1">
                    {/* Option 1: 1-Click Deep Link */}
                    <div className="p-3.5 rounded-lg border border-[#229ED9]/20 bg-[#229ED9]/5 space-y-2.5 flex flex-col justify-between">
                      <div>
                        <span className="text-[11px] font-bold uppercase tracking-wider text-sky-700 dark:text-[#229ED9]">Quick Connect</span>
                      </div>

                      <div className="space-y-2 pt-1">
                        {/* Direct App Link (bypasses browser and DNS) */}
                        <a
                          href={
                            telegramData.link_token
                              ? `tg://resolve?domain=${telegramData.bot_username}&start=${encodeURIComponent(telegramData.link_token)}`
                              : user?.id
                              ? `tg://resolve?domain=${telegramData.bot_username}&start=${encodeURIComponent(user.id)}`
                              : `tg://resolve?domain=${telegramData.bot_username}`
                          }
                          className="min-h-10 inline-flex items-center justify-center gap-2 w-full py-2 px-3 rounded-lg bg-[#229ED9] hover:bg-[#1e8ec3] text-white text-xs font-semibold transition-all shadow-sm"
                        >
                          <Send size={13} />
                          <span>Open in Telegram App</span>
                        </a>

                        {/* Browser fallback via telegram.me */}
                        <a
                          href={
                            telegramData.link_token
                              ? `https://telegram.me/${telegramData.bot_username}?start=${encodeURIComponent(telegramData.link_token)}`
                              : user?.id
                              ? `https://telegram.me/${telegramData.bot_username}?start=${encodeURIComponent(user.id)}`
                              : `https://telegram.me/${telegramData.bot_username}`
                          }
                          target="_blank"
                          rel="noreferrer"
                          className="min-h-10 inline-flex items-center justify-center gap-2 w-full py-2 px-3 rounded-lg border border-[#229ED9]/30 hover:bg-[#229ED9]/10 text-xs font-medium transition-all"
                        >
                          <span>Open in Browser (telegram.me)</span>
                          <ExternalLink size={11} className="text-[var(--app-fg-muted)]" />
                        </a>
                      </div>
                    </div>

                    {/* Option 2: Copy Command */}
                    <div className="p-3.5 rounded-lg border border-[var(--app-border-subtle)] bg-[var(--app-card-subtle)] space-y-2.5 flex flex-col justify-between">
                      <div>
                        <span className="text-[11px] font-bold uppercase tracking-wider text-[var(--app-fg-muted)]">Link Token</span>
                      </div>

                      <div className="flex flex-wrap items-center justify-between gap-2 p-2 rounded-lg bg-[var(--app-bg)] border border-[var(--app-border-subtle)] min-w-0">
                        <code className="text-xs font-mono text-emerald-400 select-all font-semibold break-all min-w-0 flex-1">
                          /link {telegramData.link_token || (user?.id ? user.id : "AX-CONNECT")}
                        </code>

                        <div className="flex items-center gap-1 shrink-0">
                          <Button
                            variant="ghost"
                            size="xs"
                            icon={copiedLinkToken ? <Check size={12} className="text-emerald-400" /> : <Copy size={12} />}
                            onClick={async () => {
                              const codeToCopy = telegramData.link_token
                                ? `/link ${telegramData.link_token}`
                                : user?.id
                                ? `/link ${user.id}`
                                : "/start";
                              try {
                                await navigator.clipboard.writeText(codeToCopy);
                                setCopiedLinkToken(true);
                                setTimeout(() => setCopiedLinkToken(false), 2000);
                                showToast(
                                  "Copied to Clipboard",
                                  `Code "${codeToCopy}" copied. Send it to @${telegramData.bot_username || "Artha_X_bot"}.`,
                                  "success"
                                );
                              } catch {
                                showToast(
                                  "Copy Failed",
                                  "Could not write to clipboard. Copy the command manually.",
                                  "error"
                                );
                              }
                            }}
                          >
                            {copiedLinkToken ? "Copied" : "Copy"}
                          </Button>

                          <Button
                            variant="ghost"
                            size="xs"
                            icon={<RefreshCw size={11} className={refreshingTelegram ? "animate-spin text-cyan-400" : ""} />}
                            disabled={refreshingTelegram}
                            onClick={handleRegenerateToken}
                            title="Generate fresh link code"
                          />
                        </div>
                      </div>
                    </div>
                  </div>
                </div>
              )}
            </Card>

            {/* GMAIL BANK STATEMENT INTEGRATION CARD */}
            <Card className="p-6 sm:p-7 space-y-6">
              <div className="flex items-center justify-between pb-4 border-b border-[var(--app-border-subtle)] flex-wrap gap-3">
                <div className="flex items-center gap-3">
                  <div className="w-10 h-10 rounded-xl bg-rose-500/10 text-rose-500 border border-rose-500/25 flex items-center justify-center flex-shrink-0 shadow-sm">
                    <Mail size={20} className="text-rose-500" />
                  </div>
                  <div>
                    <h2 className="text-sm font-bold tracking-tight">Gmail Bank Statement Discovery</h2>
                    <p className="text-xs text-[var(--app-fg-muted)]">
                      Auto-discover monthly e-statements (SBI, HDFC, ICICI, etc.) and automatically create account cards
                    </p>
                  </div>
                </div>

                <div>
                  {loadingGmail ? (
                    <Badge variant="neutral" className="animate-pulse flex items-center gap-1.5 text-[11px]">
                      <Loader2 size={11} className="animate-spin text-rose-700 dark:text-rose-500" />
                      <span>Checking...</span>
                    </Badge>
                  ) : gmailStatus.connected ? (
                    gmailStatus.syncStatus === "EXPIRED" ? (
                      <Badge variant="amber" dot>
                        Session Expired: {gmailStatus.email}
                      </Badge>
                    ) : (
                      <Badge variant="emerald" dot>
                        Connected: {gmailStatus.email}
                      </Badge>
                    )
                  ) : (
                    <Badge variant="neutral">Not Linked</Badge>
                  )}
                </div>
              </div>

              {/* Status or Configuration */}
              {gmailStatus.connected ? (
                <div className="space-y-4">
                  {gmailStatus.syncStatus === "EXPIRED" && (
                    <div className="p-3.5 rounded-xl border border-amber-500/30 bg-amber-500/10 text-amber-800 dark:text-amber-300 text-xs flex items-center justify-between flex-wrap gap-2.5 shadow-sm">
                      <div className="flex flex-wrap items-center gap-2">
                        <AlertTriangle size={15} className="flex-shrink-0 text-amber-700 dark:text-amber-400" />
                        <span>Google OAuth session expired. Re-authenticate to renew bank statement scanning authorization.</span>
                      </div>
                      <Button
                        variant="outline"
                        size="sm"
                        onClick={handleGoogleOAuthConnect}
                        className="border-amber-500/40 text-amber-800 dark:text-amber-300 hover:bg-amber-500/20 text-[11px] gap-1.5 font-medium"
                      >
                        <RefreshCw size={11} />
                        <span>Reconnect Google</span>
                      </Button>
                    </div>
                  )}

                  <div className="p-4 rounded-xl border border-[var(--app-border-subtle)] bg-[var(--app-bg-subtle)] space-y-3">
                    <div className="flex items-center justify-between flex-wrap gap-2 text-xs">
                      <div>
                        <div className="font-semibold text-[var(--app-foreground)] flex items-center gap-2">
                          <CheckCircle2 size={15} className="text-emerald-700 dark:text-emerald-400" />
                          <span>Active Connection: {gmailStatus.email}</span>
                        </div>
                        <p className="text-[11px] text-[var(--app-fg-muted)] mt-0.5">
                          {(() => {
                            const checkpointMs = gmailStatus.lastSyncAt ? Date.parse(gmailStatus.lastSyncAt) : 0;
                            const latestJobDate =
                              gmailStatus.latestJob?.completed_at || gmailStatus.latestJob?.created_at || null;
                            const latestJobMs = latestJobDate ? Date.parse(latestJobDate) : 0;
                            const validCheckpointMs = Number.isFinite(checkpointMs) && checkpointMs > 0 ? checkpointMs : 0;
                            const validJobMs = Number.isFinite(latestJobMs) && latestJobMs > 0 ? latestJobMs : 0;
                            const effectiveMs = Math.max(validCheckpointMs, validJobMs);
                            if (effectiveMs <= 0) return "Ready for statement discovery sync";

                            const formattedEffective = new Date(effectiveMs).toLocaleString([], {
                              dateStyle: "medium",
                              timeStyle: "short",
                            });
                            if (validCheckpointMs > 0 && validJobMs - validCheckpointMs > 24 * 60 * 60 * 1000) {
                              return `Last checked: ${formattedEffective} (scan checkpoint: ${new Date(
                                validCheckpointMs
                              ).toLocaleDateString([], { dateStyle: "medium" })})`;
                            }
                            return `Last synchronized: ${formattedEffective}`;
                          })()}
                        </p>
                      </div>

                      <div className="flex items-center flex-wrap gap-2">
                        <select
                          aria-label="Gmail statement scan window"
                          value={gmailLookbackDays}
                          onChange={(e) => setGmailLookbackDays(Number(e.target.value))}
                          disabled={syncingGmail}
                          className="text-xs bg-[var(--app-card)] border border-[var(--app-border)] text-[var(--app-fg)] rounded-lg px-2 py-1.5 focus:outline-none focus:ring-1 focus:ring-emerald-500/40 cursor-pointer"
                        >
                          <option value={7}>Last 7 days (from Jan 1, 2027)</option>
                          <option value={30}>Last 30 days (from Jan 1, 2027)</option>
                          <option value={90}>Last 90 days (from Jan 1, 2027)</option>
                          <option value={365}>Since Jan 1, 2027 (up to 1 yr)</option>
                        </select>
                        {gmailStatus.syncStatus === "EXPIRED" && (
                          <Button
                            variant="outline"
                            size="sm"
                            disabled={syncingGmail}
                            onClick={handleGoogleOAuthConnect}
                            className="gap-1.5 border-amber-500/40 text-amber-400 hover:bg-amber-500/10 text-xs shadow-sm"
                          >
                            <RefreshCw size={12} />
                            <span>Reconnect Google</span>
                          </Button>
                        )}
                        <Button
                          variant="primary"
                          size="sm"
                          disabled={syncingGmail}
                          onClick={() => handleSyncGmail()}
                          className="gap-1.5 shadow-sm font-semibold"
                        >
                          <RefreshCw size={12} className={syncingGmail ? "animate-spin" : ""} />
                          <span>{syncingGmail ? "Scanning Statements..." : "Sync Bank Statements Now"}</span>
                        </Button>
                        <Button
                          variant="outline"
                          size="sm"
                          disabled={syncingGmail}
                          onClick={handleDisconnectGmail}
                          className="text-rose-400 hover:text-rose-300 hover:border-rose-500/40"
                        >
                          Disconnect
                        </Button>
                      </div>
                    </div>

                    {gmailStatus.passwordHintsCount > 0 && (
                      <div className="text-[11px] text-emerald-400/90 flex items-center gap-1.5 pt-1 border-t border-[var(--app-border-subtle)]">
                        <KeyRound size={12} />
                        <span>{gmailStatus.passwordHintsCount} encrypted statement decryption hint(s) stored</span>
                      </div>
                    )}
                  </div>

                  {/* Sync results banner (strictly live data — no synthetic fallback) */}
                  {(() => {
                    const jobStats = gmailStatus?.latestJob?.stats;
                    const jobStatus = gmailStatus?.latestJob?.status;
                    const displayResult =
                      lastSyncResult ||
                      ((jobStatus === "COMPLETED" || jobStatus === "PARTIAL") && jobStats
                        ? {
                            statementsCount: jobStats.statementsCount ?? 0,
                            transactionsExtracted:
                              jobStats.transactionsExtracted ??
                              jobStats.transactionsImported ??
                              jobStats.duplicatesSkipped ??
                              0,
                            transactionsImported: jobStats.transactionsImported,
                            duplicatesSkipped: jobStats.duplicatesSkipped,
                            accountsCreated: Array.isArray(jobStats.accountsCreated)
                              ? jobStats.accountsCreated
                              : [],
                            failedCount: jobStats.failedCount ?? 0,
                            status: jobStatus,
                            error: gmailStatus?.latestJob?.error_message || undefined,
                          }
                        : null);

                    if (!displayResult) return null;

                    const hasWarnings = displayResult.status === "PARTIAL" || (displayResult.failedCount || 0) > 0;

                    return (
                      <div
                        className={`p-3.5 rounded-xl border text-xs space-y-2 animate-in fade-in duration-200 ${
                          hasWarnings
                            ? "border-amber-500/30 bg-amber-500/5"
                            : "border-emerald-500/20 bg-emerald-500/5"
                        }`}
                      >
                        <div
                          className={`font-semibold flex items-center gap-1.5 ${
                            hasWarnings ? "text-amber-800 dark:text-amber-400" : "text-emerald-700 dark:text-emerald-400"
                          }`}
                        >
                          {hasWarnings ? <AlertTriangle size={14} /> : <CheckCircle2 size={14} />}
                          <span>
                            {hasWarnings ? "Discovery & Ingestion Completed with Warnings" : "Discovery & Ingestion Completed"}
                          </span>
                        </div>
                        <div className="text-[11px] text-[var(--app-fg-muted)] space-y-1">
                          {"messagesScanned" in displayResult && displayResult.messagesScanned !== undefined && (
                            <div>Messages matched in Gmail: <strong>{displayResult.messagesScanned}</strong></div>
                          )}
                          <div>
                            Found and processed: <strong>{displayResult.statementsCount}</strong> bank statement(s)
                            {("casStatementsCount" in displayResult && (displayResult.casStatementsCount || 0) > 0)
                              ? <> &amp; <strong>{displayResult.casStatementsCount}</strong> CAS / investment statement(s)</>
                              : null}
                          </div>
                          {(displayResult.failedCount || 0) > 0 && (
                            <div className="text-amber-800 dark:text-amber-400 font-medium">
                              Failed to parse: <strong>{displayResult.failedCount}</strong> statement(s)
                              {displayResult.error ? ` — ${displayResult.error}` : ""}
                            </div>
                          )}
                          {"skippedNonFinancial" in displayResult && (displayResult.skippedNonFinancial || 0) > 0 && (
                            <div className="text-amber-800 dark:text-amber-400">
                              Skipped <strong>{displayResult.skippedNonFinancial}</strong> non-statement or unreadable attachment(s).
                            </div>
                          )}
                          <div>Extracted: <strong>{displayResult.transactionsExtracted}</strong> transaction(s) {displayResult.transactionsImported !== undefined && (
                            <span className="text-[var(--app-fg-muted)] font-normal">({displayResult.transactionsImported} new imported{displayResult.duplicatesSkipped ? `, ${displayResult.duplicatesSkipped} verified duplicates` : ""})</span>
                          )}</div>
                          {displayResult.accountsCreated && displayResult.accountsCreated.length > 0 && (
                            <div className="text-emerald-800 dark:text-emerald-300 font-semibold flex items-center flex-wrap gap-1.5 mt-1.5 p-2 rounded-lg bg-emerald-500/10 border border-emerald-500/20">
                              <Landmark size={14} className="text-emerald-700 dark:text-emerald-400 flex-shrink-0" />
                              <span>Auto-created account cards:</span>
                              {displayResult.accountsCreated.map((accName: string) => (
                                <span
                                  key={accName}
                                  className="inline-flex items-center gap-1.5 px-2 py-0.5 rounded-md bg-emerald-500/15 border border-emerald-500/30 text-[11px]"
                                >
                                  <BankLogo name={accName} size={14} />
                                  <span>{accName}</span>
                                </span>
                              ))}
                            </div>
                          )}
                        </div>
                      </div>
                    );
                  })()}

                  {automationStatus?.pendingAttachments && automationStatus.pendingAttachments.passwordRequiredCount > 0 && (
                    <div className="p-3.5 rounded-xl border border-amber-500/30 bg-amber-500/10 text-xs flex items-center justify-between flex-wrap gap-3">
                      <div className="space-y-0.5">
                        <div className="font-semibold text-amber-800 dark:text-amber-300 flex items-center gap-1.5">
                          <Lock size={13} />
                          <span>
                            {automationStatus.pendingAttachments.passwordRequiredCount} encrypted statement(s) waiting for password
                          </span>
                        </div>
                        <div className="text-[11px] text-[var(--app-fg-muted)] flex items-center flex-wrap gap-1.5">
                          <span>Detected source(s):</span>
                          {(automationStatus.pendingAttachments.banksRequiringPassword || []).length > 0 ? (
                            (automationStatus.pendingAttachments.banksRequiringPassword || []).map((b) => (
                              <span
                                key={b}
                                className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-amber-500/15 border border-amber-500/30 font-medium"
                              >
                                <BankLogo name={b} size={13} />
                                <span>{b.replace(/_/g, " ")}</span>
                              </span>
                            ))
                          ) : (
                            <span>BANK</span>
                          )}
                        </div>
                      </div>
                      <Button
                        variant="outline"
                        size="sm"
                        onClick={() => {
                          const pendingItems = (automationStatus.pendingAttachments?.items || []) as Array<{
                            filename?: string;
                            file_name?: string;
                            bank_name?: string;
                            detected_bank?: string;
                            error_code?: string;
                          }>;
                          const detectedFilesMap: Record<string, string[]> = {};
                          for (const it of pendingItems) {
                            if (it.error_code === "PASSWORD_REQUIRED" || it.error_code === "PASSWORD_INCORRECT") {
                              const k = it.bank_name || it.detected_bank || "BANK";
                              const fn = it.filename || it.file_name;
                              if (fn) {
                                if (!detectedFilesMap[k]) detectedFilesMap[k] = [];
                                if (!detectedFilesMap[k].includes(fn)) detectedFilesMap[k].push(fn);
                              }
                            }
                          }
                          setPasswordModalState({
                            isOpen: true,
                            banks:
                              automationStatus.pendingAttachments?.banksRequiringPassword?.length
                                ? automationStatus.pendingAttachments.banksRequiringPassword
                                : ["BANK"],
                            hints:
                              ((automationStatus.pendingAttachments as Record<string, unknown>)?.passwordHints as Record<
                                string,
                                string
                              >) || {},
                            detectedFiles: detectedFilesMap,
                            noticeMessage: "Provide decryption password(s) to unlock pending Gmail statements.",
                          });
                        }}
                        className="border-amber-500/40 text-amber-800 dark:text-amber-300 hover:bg-amber-500/20 text-xs"
                      >
                        <KeyRound size={12} className="mr-1.5" />
                        <span>Unlock Pending Statements</span>
                      </Button>
                    </div>
                  )}

                </div>
              ) : (
                <div className="space-y-4">
                  {/* Instructions */}
                  <div className="p-4 rounded-xl border border-[var(--app-border-subtle)] bg-[var(--app-bg-subtle)] text-xs space-y-2">
                    <div className="font-semibold flex items-center gap-1.5 text-[var(--app-foreground)]">
                      <Zap size={13} className="text-amber-700 dark:text-amber-400" />
                      <span>How Gmail Automated Statement Discovery Works:</span>
                    </div>
                    <ol className="list-decimal list-inside space-y-1.5 text-[var(--app-fg-muted)] text-[11px] leading-relaxed">
                      <li>Click <strong>Connect with Google</strong> below to authorize statement read access with Google OAuth.</li>
                      <li>ArthaX automatically discovers incoming bank e-statements (SBI, HDFC, ICICI, Axis, Kotak, PNB &amp; more).</li>
                      <li>Statements are automatically unlocked in the background using your basic details saved in <strong>Profile &amp; Identity</strong> (without repeated password prompts).</li>
                      <li>Account cards, transactions, and live balances are created and reconciled automatically.</li>
                    </ol>
                  </div>

                  <div className="flex items-center justify-between flex-wrap gap-3 pt-2 border-t border-[var(--app-border-subtle)]">
                    <div className="text-[11px] text-[var(--app-fg-muted)] flex items-center gap-2 flex-wrap">
                      <div className="flex items-center -space-x-1.5">
                        {["SBI", "HDFC", "ICICI", "Axis", "Kotak", "Indian Bank"].map((bankName) => (
                          <div key={bankName} className="ring-1 ring-[var(--app-card)] rounded-md">
                            <BankLogo name={bankName} size={18} />
                          </div>
                        ))}
                      </div>
                      <span>Supports SBI, HDFC, ICICI, Axis, Kotak, PNB, Canara &amp; more</span>
                    </div>

                    <div className="flex flex-wrap items-center gap-2">
                      <Button
                        variant="primary"
                        size="md"
                        onClick={handleGoogleOAuthConnect}
                        className="gap-2.5 shadow-sm px-4 font-semibold"
                      >
                        <svg className="w-4 h-4 flex-shrink-0" viewBox="0 0 24 24">
                          <path
                            fill="#4285F4"
                            d="M22.56 12.25c0-.78-.07-1.53-.2-2.25H12v4.26h5.92c-.26 1.37-1.04 2.53-2.21 3.31v2.77h3.57c2.08-1.92 3.28-4.74 3.28-8.09z"
                          />
                          <path
                            fill="#34A853"
                            d="M12 23c2.97 0 5.46-.98 7.28-2.66l-3.57-2.77c-.98.66-2.23 1.06-3.71 1.06-2.86 0-5.29-1.93-6.16-4.53H2.18v2.84C3.99 20.53 7.7 23 12 23z"
                          />
                          <path
                            fill="#FBBC05"
                            d="M5.84 14.09c-.22-.66-.35-1.36-.35-2.09s.13-1.43.35-2.09V7.06H2.18C1.43 8.55 1 10.22 1 12s.43 3.45 1.18 4.94l2.85-2.22.81-.63z"
                          />
                          <path
                            fill="#EA4335"
                            d="M12 5.38c1.62 0 3.06.56 4.21 1.64l3.15-3.15C17.45 2.09 14.97 1 12 1 7.7 1 3.99 3.47 2.18 7.06l3.66 2.84c.87-2.6 3.3-4.52 6.16-4.52z"
                          />
                        </svg>
                        <span>Connect with Google</span>
                      </Button>
                    </div>
                  </div>
                </div>
              )}
            </Card>

            {/* ZERODHA KITE INTEGRATION CARD */}
            <Card className="p-6 sm:p-7 space-y-6">
              <div className="flex items-center justify-between pb-4 border-b border-[var(--app-border-subtle)] flex-wrap gap-3">
                <div className="flex items-center gap-3">
                  <div className="w-10 h-10 rounded-xl bg-[#387ED1]/10 text-[#387ED1] border border-[#387ED1]/25 flex items-center justify-center flex-shrink-0 shadow-sm">
                    <BankLogo name="zerodha" size={22} />
                  </div>
                  <div>
                    <h2 className="text-sm font-bold tracking-tight">Zerodha Kite &amp; Coin Integration</h2>
                    <p className="text-xs text-[var(--app-fg-muted)]">
                      Sync your live Demat Stocks, F&amp;O Positions, and Mutual Funds (Coin) directly into ArthaX
                    </p>
                  </div>
                </div>

                <div>
                  {loadingZerodha ? (
                    <Badge variant="neutral" className="animate-pulse flex items-center gap-1.5 text-[11px]">
                      <Loader2 size={11} className="animate-spin text-amber-700 dark:text-amber-400" />
                      <span>Checking...</span>
                    </Badge>
                  ) : zerodhaStatus.connected ? (
                    <Badge variant="emerald" dot>
                      Connected: {zerodhaStatus.userProfile?.user_name || zerodhaStatus.userProfile?.client_id || "Active Session"}
                    </Badge>
                  ) : zerodhaStatus.autoLoginConfigured ? (
                    <Badge variant="amber">Auto-Login Active</Badge>
                  ) : zerodhaStatus.configured ? (
                    <Badge variant="amber">Daily Login Required</Badge>
                  ) : (
                    <Badge variant="neutral">Not Linked</Badge>
                  )}
                </div>
              </div>

              {/* Connected State */}
              {loadingZerodha ? (
                <div className="p-4 rounded-xl border border-[var(--app-border-subtle)] bg-[var(--app-bg-subtle)] space-y-3 animate-pulse">
                  <div className="flex items-center justify-between flex-wrap gap-2 text-xs">
                    <div className="space-y-1.5 flex-1 min-w-[200px]">
                      <div className="h-4 w-48 rounded bg-[var(--app-border-subtle)]" />
                      <div className="h-3 w-72 rounded bg-[var(--app-border-subtle)]" />
                    </div>
                    <div className="h-8 w-28 rounded-lg bg-[var(--app-border-subtle)]" />
                  </div>
                </div>
              ) : zerodhaStatus.connected ? (
                <div className="p-4 rounded-xl border border-emerald-500/20 bg-emerald-500/5 space-y-4">
                  <div className="flex items-center justify-between flex-wrap gap-3 text-xs">
                    <div className="space-y-1">
                      <div className="font-semibold text-emerald-700 dark:text-emerald-400 flex items-center gap-1.5">
                        <CheckCircle2 size={14} />
                        <span>Kite Session Active &amp; Ready</span>
                      </div>
                      <p className="text-[var(--app-fg-muted)] text-[11px]">
                        Client ID: <span className="font-mono text-xs font-semibold">{zerodhaStatus.userProfile?.client_id || "ZERODHA"}</span>
                        {zerodhaStatus.apiKeyMasked && (
                          <span> • API Key: <span className="font-mono font-semibold text-emerald-700 dark:text-emerald-400">{zerodhaStatus.apiKeyMasked}</span></span>
                        )}
                        {zerodhaStatus.userProfile?.email && (
                          <span>
                            {" • "}
                            <a
                              href={`mailto:${zerodhaStatus.userProfile.email}`}
                              className="hover:text-emerald-700 dark:hover:text-emerald-400 hover:underline transition-colors break-all"
                            >
                              {zerodhaStatus.userProfile.email}
                            </a>
                          </span>
                        )}
                        {zerodhaStatus.lastSyncAt && (
                          <span> • Last Synced: <span className="font-mono">{new Date(zerodhaStatus.lastSyncAt).toLocaleTimeString()}</span></span>
                        )}
                      </p>
                    </div>

                    <div className="flex flex-wrap items-center gap-2">
                      <Button
                        variant="primary"
                        size="sm"
                        icon={<RefreshCw size={13} className={syncingZerodha ? "animate-spin" : ""} />}
                        disabled={syncingZerodha}
                        onClick={handleSyncZerodha}
                      >
                        {syncingZerodha ? "Syncing..." : "Sync All 3 Sections"}
                      </Button>
                      <Button
                        variant="outline"
                        size="sm"
                        disabled={syncingZerodha}
                        onClick={handleDisconnectZerodha}
                      >
                        Disconnect
                      </Button>
                    </div>
                  </div>
                </div>
              ) : (
                <div className="space-y-4">
                  {/* Banner when configured: either Auto-Login active or Daily manual login required */}
                  {zerodhaStatus.autoLoginConfigured ? (
                    <div className="p-4 rounded-xl border border-emerald-500/20 bg-emerald-500/5 flex items-center justify-between flex-wrap gap-3">
                      <div className="text-xs space-y-1">
                        <div className="font-semibold text-emerald-700 dark:text-emerald-400 flex items-center gap-1.5">
                          <Zap size={14} className="fill-emerald-700 dark:fill-emerald-400" />
                          <span>Automated Daily Login Active</span>
                        </div>
                        <p className="text-[var(--app-fg-muted)] text-[11px]">
                          Auto-login is configured for user {zerodhaStatus.autoLoginUserIdMasked || "Kite"}. Your session automatically renews daily at 8:30 AM IST and on page load without manual button clicks.
                        </p>
                      </div>
                      <div className="flex flex-wrap items-center gap-2">
                        <Button
                          variant="outline"
                          size="sm"
                          disabled={autoLoggingInZerodha}
                          onClick={handleAutoLoginZerodha}
                          icon={<RefreshCw size={12} className={autoLoggingInZerodha ? "animate-spin" : ""} />}
                        >
                          {autoLoggingInZerodha ? "Logging In..." : "Force Sync Now"}
                        </Button>
                      </div>
                    </div>
                  ) : zerodhaStatus.configured ? (
                    <div className="p-4 rounded-xl border border-amber-500/20 bg-amber-500/5 flex items-center justify-between flex-wrap gap-3">
                      <div className="text-xs space-y-1">
                        <div className="font-semibold text-amber-800 dark:text-amber-400 flex items-center gap-1.5">
                          <AlertTriangle size={14} />
                          <span>Daily Session Required</span>
                        </div>
                        <p className="text-[var(--app-fg-muted)] text-[11px]">
                          Your API keys ({zerodhaStatus.apiKeyMasked}) are saved. Zerodha access tokens expire daily at 6:00 AM IST. Log in to renew today&apos;s session, or enable auto-login below.
                        </p>
                      </div>
                      <div className="flex flex-wrap items-center gap-2">
                        {zerodhaStatus.loginUrl && (
                          <a
                            href={zerodhaStatus.loginUrl}
                            target="_blank"
                            rel="noopener noreferrer"
                            className="min-h-10 inline-flex items-center gap-1.5 px-3 py-2 rounded-lg bg-orange-600 hover:bg-orange-700 text-white text-xs font-semibold shadow-sm transition-all"
                          >
                            <BankLogo name="zerodha" size={14} />
                            <span>Login with Kite</span>
                            <ExternalLink size={12} />
                          </a>
                        )}
                      </div>
                    </div>
                  ) : null}

                  {/* Credentials Input Fields */}
                  <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                    <div className="space-y-1.5">
                      <label className="text-xs font-semibold flex items-center justify-between">
                        <span>Kite API Key</span>
                        {zerodhaStatus.configured && zerodhaStatus.apiKeyMasked && (
                          <span className="text-[11px] text-emerald-700 dark:text-emerald-400 font-normal">
                            Saved ({zerodhaStatus.apiKeyMasked})
                          </span>
                        )}
                      </label>
                      <Input
                        name="kite_api_key_custom"
                        autoComplete="off"
                        data-form-type="other"
                        placeholder={zerodhaStatus.apiKeyMasked || "e.g. 24-character API Key"}
                        value={zerodhaApiKey}
                        onChange={(e) => setZerodhaApiKey(e.target.value)}
                        className="font-mono text-xs"
                      />
                    </div>
                    <div className="space-y-1.5">
                      <label className="text-xs font-semibold flex items-center justify-between">
                        <span>Kite API Secret</span>
                        {zerodhaStatus.configured && (
                          <span className="text-[11px] text-emerald-700 dark:text-emerald-400 font-normal">
                            Saved &amp; Encrypted
                          </span>
                        )}
                      </label>
                      <Input
                        type="password"
                        name="kite_api_secret_custom"
                        autoComplete="new-password"
                        data-form-type="other"
                        placeholder={zerodhaStatus.configured ? "Saved (enter new secret to replace)" : "e.g. 32-character API Secret"}
                        value={zerodhaApiSecret}
                        onChange={(e) => setZerodhaApiSecret(e.target.value)}
                        className="font-mono text-xs"
                      />
                    </div>
                  </div>

                  <div className="space-y-1.5">
                    <label className="text-xs font-semibold flex items-center justify-between gap-2 flex-wrap">
                      <span>Request Token (Optional / Direct Token Exchange)</span>
                      <span className="text-[11px] text-[var(--app-fg-muted)] font-normal">Paste from Kite redirect URL or leave blank to authenticate via button</span>
                    </label>
                    <Input
                      placeholder="Paste request_token from Kite redirect (optional)"
                      value={zerodhaRequestToken}
                      onChange={(e) => setZerodhaRequestToken(e.target.value)}
                      className="font-mono text-xs"
                    />
                  </div>

                  <div className="flex items-center justify-between flex-wrap gap-3 pt-2 border-t border-[var(--app-border-subtle)]">
                    <div className="text-[11px] text-[var(--app-fg-muted)] flex items-center gap-1.5 flex-wrap min-w-0">
                      <span>Redirect URL for Kite Developer Portal:</span>
                      <code className="bg-[var(--app-bg)] px-1.5 py-0.5 rounded border font-mono text-[11px] break-all max-w-full">
                        {typeof window !== "undefined"
                          ? `${window.location.origin}/api/v1/integrations/zerodha/callback`
                          : "https://arthax.vercel.app/api/v1/integrations/zerodha/callback"}
                      </code>
                    </div>

                    <div className="flex flex-wrap items-center gap-2">
                      <Button
                        variant="primary"
                        size="sm"
                        disabled={savingZerodha || !zerodhaApiKey.trim() || !zerodhaApiSecret.trim()}
                        onClick={handleSaveZerodha}
                      >
                        {savingZerodha ? "Saving..." : zerodhaStatus.configured ? "Update Credentials" : "Save Credentials"}
                      </Button>
                    </div>
                  </div>

                  {/* Kite Connect Setup Guide */}
                  <div className="p-3.5 rounded-xl border border-[var(--app-border-subtle)] bg-[var(--app-bg-subtle)] text-xs space-y-2">
                    <div className="font-semibold flex items-center gap-1.5 text-[var(--app-foreground)]">
                      <Zap size={13} className="text-amber-700 dark:text-amber-400" />
                      <span>How to connect Zerodha Kite:</span>
                    </div>
                    <ol className="list-decimal list-inside space-y-1 text-[var(--app-fg-muted)] text-[11px] leading-relaxed">
                      <li>Sign in to the <strong>Kite Connect Developer Portal</strong> and create an app.</li>
                      <li>Set the app Redirect URL to the callback URL shown above, then copy your <strong>API Key</strong> and <strong>API Secret</strong>.</li>
                      <li>Save your credentials here and click <strong>Login with Kite</strong> to authorize daily portfolio sync.</li>
                    </ol>
                  </div>
                </div>
              )}
            </Card>

            {/* BINANCE SPOT INTEGRATION CARD */}
            <Card className="p-6 sm:p-7 space-y-6">
              <div className="flex items-center justify-between pb-4 border-b border-[var(--app-border-subtle)] flex-wrap gap-3">
                <div className="flex items-center gap-3">
                  <div className="w-10 h-10 rounded-xl bg-amber-500/10 text-amber-500 border border-amber-500/25 flex items-center justify-center flex-shrink-0 shadow-sm">
                    <svg viewBox="0 0 100 100" className="w-5 h-5" fill="#F3BA2F" aria-hidden="true">
                      <polygon points="50,36 64,50 50,64 36,50" />
                      <polygon points="50,12 63,25 56,32 50,26 44,32 37,25" />
                      <polygon points="50,88 37,75 44,68 50,74 56,68 63,75" />
                      <polygon points="88,50 75,37 68,44 74,50 68,56 75,63" />
                      <polygon points="12,50 25,63 32,56 26,50 32,44 25,37" />
                    </svg>
                  </div>
                  <div>
                    <h2 className="text-sm font-bold tracking-tight">Binance Spot Integration</h2>
                    <p className="text-xs text-[var(--app-fg-muted)]">
                      Auto-sync spot coin balances, real-time USD valuation, and portfolio allocations
                    </p>
                  </div>
                </div>

                <div>
                  {loadingBinance ? (
                    <Badge variant="neutral" className="animate-pulse flex items-center gap-1.5 text-[11px]">
                      <Loader2 size={11} className="animate-spin text-amber-700 dark:text-amber-400" />
                      <span>Checking...</span>
                    </Badge>
                  ) : binanceStatus.connected ? (
                    <Badge variant="emerald" dot>
                      Connected: Binance Spot ({binanceStatus.assetsCount} {binanceStatus.assetsCount === 1 ? "Coin" : "Coins"})
                    </Badge>
                  ) : (
                    <Badge variant="neutral">Not Linked</Badge>
                  )}
                </div>
              </div>

              {/* Status or Configuration */}
              {binanceStatus.connected ? (
                <div className="space-y-4">
                  <div className="p-4 rounded-xl border border-[var(--app-border-subtle)] bg-[var(--app-bg-subtle)] space-y-3">
                    <div className="flex items-center justify-between flex-wrap gap-2 text-xs">
                      <div>
                        <div className="font-semibold text-[var(--app-foreground)] flex items-center gap-2">
                          <CheckCircle2 size={15} className="text-emerald-700 dark:text-emerald-400" />
                          <span>Active Binance Spot Connection</span>
                        </div>
                        <p className="text-[11px] text-[var(--app-fg-muted)] mt-0.5">
                          {binanceStatus.lastSyncedAt
                            ? `Last synchronized: ${new Date(binanceStatus.lastSyncedAt).toLocaleString([], { dateStyle: "medium", timeStyle: "short" })}`
                            : "Never synced"}
                        </p>
                      </div>

                      <div className="flex flex-wrap items-center gap-2">
                        <Button
                          variant="secondary"
                          size="sm"
                          disabled={syncingBinance}
                          onClick={handleSyncBinance}
                          className="gap-2 text-xs"
                        >
                          <RefreshCw size={13} className={syncingBinance ? "animate-spin text-amber-400" : ""} />
                          <span>{syncingBinance ? "Syncing..." : "Sync Now"}</span>
                        </Button>

                        <Button
                          variant="danger"
                          size="sm"
                          onClick={handleDisconnectBinance}
                          className="text-xs"
                        >
                          Disconnect
                        </Button>
                      </div>
                    </div>
                  </div>
                </div>
              ) : (
                <div className="space-y-4">
                  {/* Setup Instructions */}
                  <div className="p-3.5 rounded-xl border border-amber-500/20 bg-amber-500/10 text-xs space-y-2 text-amber-900 dark:text-amber-200">
                    <div className="font-semibold flex items-center gap-1.5 text-amber-800 dark:text-amber-400">
                      <KeyRound size={14} />
                      <span>How to generate a Read-Only Binance API Key:</span>
                    </div>
                    <ol className="list-decimal list-inside space-y-1 text-[11px] pl-1 leading-relaxed">
                      <li>Log in to Binance and navigate to <strong>Profile &rarr; API Management</strong>.</li>
                      <li>Click <strong>Create API</strong> and choose <strong>System generated</strong>.</li>
                      <li>Label it (e.g. <code>arthaX</code>) and finish 2FA.</li>
                      <li>Under API Restrictions, ensure <strong>ONLY &quot;Enable Reading&quot;</strong> is checked.</li>
                      <li>Leave Spot Trading, Margin, and Withdrawals <strong>UNCHECKED</strong> to keep the key strictly read-only.</li>
                    </ol>
                  </div>

                  {/* Form */}
                  <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                    <div>
                      <label className="block text-xs font-semibold text-[var(--app-foreground)] mb-1">
                        Binance API Key
                      </label>
                      <Input
                        type="text"
                        placeholder="Paste your 64-character Binance API Key"
                        value={binanceApiKey}
                        onChange={(e) => setBinanceApiKey(e.target.value)}
                        className="font-mono text-xs"
                      />
                    </div>

                    <div>
                      <label className="block text-xs font-semibold text-[var(--app-foreground)] mb-1">
                        Binance API Secret
                      </label>
                      <Input
                        type="password"
                        placeholder="Paste your Binance API Secret"
                        value={binanceApiSecret}
                        onChange={(e) => setBinanceApiSecret(e.target.value)}
                        className="font-mono text-xs"
                      />
                    </div>
                  </div>

                  <div className="flex items-center justify-end gap-2 pt-2">
                    <Button
                      variant="primary"
                      size="sm"
                      disabled={savingBinance || !binanceApiKey.trim() || !binanceApiSecret.trim()}
                      onClick={handleSaveBinance}
                      className="gap-2"
                    >
                      {savingBinance ? (
                        <>
                          <Loader2 size={13} className="animate-spin text-amber-400" />
                          <span>Verifying &amp; Connecting...</span>
                        </>
                      ) : (
                        <>
                          <svg viewBox="0 0 100 100" className="w-3.5 h-3.5" fill="currentColor" aria-hidden="true">
                            <polygon points="50,36 64,50 50,64 36,50" />
                            <polygon points="50,12 63,25 56,32 50,26 44,32 37,25" />
                            <polygon points="50,88 37,75 44,68 50,74 56,68 63,75" />
                            <polygon points="88,50 75,37 68,44 74,50 68,56 75,63" />
                            <polygon points="12,50 25,63 32,56 26,50 32,44 25,37" />
                          </svg>
                          <span>Connect Binance</span>
                        </>
                      )}
                    </Button>
                  </div>
                </div>
              )}
            </Card>

          </div>
        )}

        {/* TAB 4: DANGER ZONE (MASTER DATA WIPE) */}
        {activeTab === "danger" && (
          <div className="space-y-6 animate-in fade-in duration-200">
            {renderDangerZoneCard()}

            {/* Safeguard & Export Options Card */}
            <Card className="p-6 space-y-4 text-xs">
              <div className="flex items-center gap-2.5 font-bold text-sm">
                <ShieldCheck size={16} className="text-emerald-700 dark:text-emerald-400" />
                <span>Safeguards & Export Options Prior to Deletion</span>
              </div>
              <p className="text-[var(--app-fg-muted)] leading-relaxed">
                Before initiating a master wipe, we strongly encourage generating an offline JSON backup or downloading your consolidated CSV statements. Once the wipe is processed, all data will be permanently expunged from the PostgreSQL database and Redis caching layer.
              </p>
              <div className="flex items-center gap-3 pt-1 flex-wrap">
                <Button
                  variant="outline"
                  size="sm"
                  className="border-emerald-500/30 text-emerald-700 dark:text-emerald-400 hover:bg-emerald-500/10"
                  icon={<Download size={13} />}
                  disabled={exportingTarget !== null}
                  onClick={handleExportAllJSON}
                >
                  Download Complete JSON Backup
                </Button>
                <Button
                  variant="outline"
                  size="sm"
                  className="border-rose-500/30 text-rose-700 dark:text-rose-400 hover:bg-rose-500/10"
                  icon={<FileText size={13} />}
                  disabled={exportingTarget !== null}
                  onClick={handleExportMasterPDF}
                >
                  Download Master Portfolio PDF
                </Button>
              </div>
            </Card>
          </div>
        )}
      </div>

      {/* POPUP CONFIRMATION MODAL: MASTER DATA WIPE */}
      <Modal
        isOpen={wipeModalOpen}
        onClose={() => !isWiping && setWipeModalOpen(false)}
        title="Delete All Data"
        description="This action is permanent and cannot be undone."
        size="lg"
      >
        <div className="space-y-5">
          {/* Warning Details Callout */}
          <div className="p-4 rounded-xl border border-rose-500/30 bg-rose-500/10 space-y-2 text-xs">
            <div className="font-bold text-rose-700 dark:text-rose-300 flex items-center gap-1.5">
              <span>Are you absolutely certain?</span>
            </div>
            <p className="leading-relaxed text-rose-950 dark:text-rose-200">
              You are about to delete all data from your account. The following records will be permanently removed:
            </p>
            <ul className="list-disc list-inside space-y-1 pl-1 font-mono text-[11px] text-rose-800 dark:text-rose-200">
              <li>All Expenses & Receipts ({counts.expenses} items)</li>
              <li>All Income Records ({counts.income} items)</li>
              <li>All Account Transfers</li>
              <li>All Category Budgets ({counts.budgets} items)</li>
              <li>All Family Members & Transfer Records</li>
              <li>All Linked Accounts & Balances</li>
              <li>All Transaction History</li>
            </ul>
          </div>

          {/* Offline Snapshot Backup Suggestion */}
          <div
            className="p-3.5 rounded-xl border border-[var(--app-border-subtle)] bg-[var(--app-bg)] flex flex-wrap items-center justify-between gap-3 text-xs"
          >
            <div className="min-w-0">
              <div className="font-semibold text-xs">Recommended: Download Backup</div>
              <div className="text-[11px] text-[var(--app-fg-muted)] truncate">Save a complete JSON snapshot prior to wiping.</div>
            </div>
            <Button
              variant="outline"
              size="xs"
              className="min-h-10 border-emerald-500/30 text-emerald-700 dark:text-emerald-400 hover:bg-emerald-500/10"
              icon={exportingTarget === "all_json" ? <Loader2 size={12} className="animate-spin text-emerald-700 dark:text-emerald-400" /> : <Download size={12} />}
              disabled={exportingTarget !== null || isWiping}
              onClick={handleExportAllJSON}
            >
              Download JSON
            </Button>
          </div>

          {/* Type Confirmation Safeguard */}
          <div className="space-y-2">
            <Input
              label={
                <span>
                  To confirm, type <span className="font-mono text-rose-700 dark:text-rose-400 font-extrabold select-all">DELETE</span> in the box below:
                </span>
              }
              value={wipeConfirmationInput}
              onChange={(e) => setWipeConfirmationInput(e.target.value)}
              disabled={isWiping}
              placeholder='Type "DELETE"'
              autoFocus
            />
          </div>

          {/* Modal Actions */}
          <div className="flex items-center justify-end gap-3 pt-2 border-t border-[var(--app-border-subtle)]">
            <Button
              type="button"
              variant="outline"
              size="md"
              disabled={isWiping}
              onClick={() => setWipeModalOpen(false)}
            >
              Cancel
            </Button>

            <Button
              type="button"
              variant="danger"
              size="md"
              loading={isWiping}
              disabled={wipeConfirmationInput.trim().toUpperCase() !== "DELETE" || isWiping}
              icon={<Trash2 size={14} />}
              onClick={handleMasterWipe}
            >
              Permanently Wipe Everything
            </Button>
          </div>
        </div>
      </Modal>

      {/* POPUP CONFIRMATION MODAL: FULL ACCOUNT DELETION */}
      <Modal
        isOpen={deleteAccountModalOpen}
        onClose={() => !isDeletingAccount && setDeleteAccountModalOpen(false)}
        title="Permanently Delete Account"
        description="This removes all your data, connected tokens, and login identity permanently."
        size="lg"
      >
        <div className="space-y-5">
          <div className="p-4 rounded-xl border border-rose-500/30 bg-rose-500/10 space-y-2 text-xs">
            <div className="font-bold text-rose-700 dark:text-rose-300">
              Irreversible Account Termination
            </div>
            <p className="leading-relaxed text-rose-950 dark:text-rose-200">
              Please download a JSON or PDF backup before proceeding. Your workspace records, OAuth integrations, MCP tokens, and login identity will be deleted immediately.
            </p>
          </div>

          <Input
            label={
              <span>
                Type <span className="font-mono text-rose-700 dark:text-rose-400 font-extrabold select-all">DELETE MY ACCOUNT</span> to confirm:
              </span>
            }
            value={deleteAccountConfirmationInput}
            onChange={(e) => setDeleteAccountConfirmationInput(e.target.value)}
            disabled={isDeletingAccount}
            placeholder='Type "DELETE MY ACCOUNT"'
          />

          <div className="flex items-center justify-end gap-3 pt-2 border-t border-[var(--app-border-subtle)]">
            <Button
              type="button"
              variant="outline"
              size="md"
              disabled={isDeletingAccount}
              onClick={() => setDeleteAccountModalOpen(false)}
            >
              Cancel
            </Button>
            <Button
              type="button"
              variant="danger"
              size="md"
              loading={isDeletingAccount}
              disabled={deleteAccountConfirmationInput.trim().toUpperCase() !== "DELETE MY ACCOUNT" || isDeletingAccount}
              icon={<Trash2 size={14} />}
              onClick={handleDeleteAccount}
            >
              Permanently Delete Account
            </Button>
          </div>
        </div>
      </Modal>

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

    </div>
  );
}
