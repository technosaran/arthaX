"use client";

import React, { useState, useRef, useEffect, useCallback } from "react";
import Image from "next/image";
import {
  User,
  Settings,
  LogOut,
  Menu,
  ShieldCheck,
  Eye,
  EyeOff,
  Sun,
  Moon,
  RefreshCw,
  Bell,
  Search,
  CheckCheck,
  X,
} from "lucide-react";
import { fetchWithNetworkRetry, readJsonSafe } from "@/utils/apiClient";
import Logo from "@/components/Logo";
import { NAV_ITEMS } from "@/components/Sidebar";
import { useAuth } from "@/context/AuthContext";
import { useTheme, ThemeMode } from "@/context/ThemeContext";
import { useToast } from "@/context/ToastContext";
import { getFreshAccessToken } from "@/utils/supabase/client";
import { invalidateAllFinancialCache } from "@/utils/cacheClient";
import { runMasterSync } from "@/utils/autoSyncClient";
import { usePrivacyMode } from "@/utils/privacyMode";
import {
  isGoogleAccount,
  resolveDisplayName,
  resolveAvatarUrl,
  computeInitials,
} from "@/utils/userProfile";

interface TopNavProps {
  activeTab?: string;
  setActiveTab: (tab: string) => void;
  collapsed: boolean;
  setCollapsed: React.Dispatch<React.SetStateAction<boolean>>;
  onOpenSearch?: () => void;
}

interface InAppNotificationItem {
  id: string;
  category: string;
  severity: "INFO" | "WARNING" | "CRITICAL";
  title: string;
  message: string;
  action_tab?: string | null;
  is_read: boolean;
  created_at: string;
}

export default function TopNav({
  activeTab = "dashboard",
  setActiveTab,
  setCollapsed,
  onOpenSearch,
}: TopNavProps) {
  const { user, profile, signOut } = useAuth();
  const { theme, setTheme } = useTheme();
  const { showToast } = useToast();
  const { isPrivacyMasked, togglePrivacyMask: toggleGlobalPrivacy } = usePrivacyMode();

  const [isProfileOpen, setIsProfileOpen] = useState(false);
  const [isNotifOpen, setIsNotifOpen] = useState(false);
  const [notifications, setNotifications] = useState<InAppNotificationItem[]>([]);
  const [unreadCount, setUnreadCount] = useState(0);
  const [isMasterSyncing, setIsMasterSyncing] = useState(false);
  const [failedAvatarUrl, setFailedAvatarUrl] = useState<string | null>(null);
  const profileMenuRef = useRef<HTMLDivElement>(null);
  const notifMenuRef = useRef<HTMLDivElement>(null);

  const loadNotifications = useCallback(
    async (refresh = false) => {
      if (!user) return;
      try {
        const res = await fetchWithNetworkRetry(
          "/api/v1/notifications",
          refresh
            ? { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" }
            : undefined
        );
        if (res.ok) {
          const json = await readJsonSafe<{
            data?: { notifications?: InAppNotificationItem[]; unreadCount?: number };
          }>(res);
          setNotifications(json?.data?.notifications || []);
          setUnreadCount(json?.data?.unreadCount || 0);
        }
      } catch {
        // Non-blocking notification fetch
      }
    },
    [user]
  );

  useEffect(() => {
    const t = setTimeout(() => {
      void loadNotifications(true);
    }, 0);
    return () => clearTimeout(t);
  }, [loadNotifications]);

  // Close dropdowns on outside click or escape key
  useEffect(() => {
    function handleClickOutside(event: MouseEvent) {
      const target = event.target as Node;
      if (profileMenuRef.current && !profileMenuRef.current.contains(target)) {
        setIsProfileOpen(false);
      }
      if (notifMenuRef.current && !notifMenuRef.current.contains(target)) {
        setIsNotifOpen(false);
      }
    }

    function handleKeyDown(event: KeyboardEvent) {
      if (event.key === "Escape") {
        setIsProfileOpen(false);
        setIsNotifOpen(false);
      }
    }

    document.addEventListener("mousedown", handleClickOutside);
    document.addEventListener("keydown", handleKeyDown);
    return () => {
      document.removeEventListener("mousedown", handleClickOutside);
      document.removeEventListener("keydown", handleKeyDown);
    };
  }, []);

  // Resolve user display name, Google account status, avatar URL, and initials
  const displayName = resolveDisplayName(profile?.name, user?.user_metadata, user?.email);
  const isGoogleUser = isGoogleAccount(user);
  const googleAvatarUrl = resolveAvatarUrl(user);
  const avatarError = Boolean(googleAvatarUrl && failedAvatarUrl === googleAvatarUrl);
  const initials = computeInitials(displayName);

  const activeNavMeta = NAV_ITEMS.find((item) => item.id === activeTab);
  const activeLabel =
    activeTab === "profile" ? "Account Profile" : activeNavMeta?.label || "Dashboard";
  const activeSection =
    activeTab === "profile" ? "Workspace" : activeNavMeta?.section || "Overview";

  const togglePrivacyMask = useCallback(() => {
    const isMasked = toggleGlobalPrivacy();
    if (isMasked) {
      showToast(
        "Privacy Mode Enabled",
        "Sensitive financial figures and balances are now blurred for discretion.",
        "info"
      );
    } else {
      showToast(
        "Privacy Mode Disabled",
        "Financial figures and balances are now visible.",
        "info"
      );
    }
  }, [toggleGlobalPrivacy, showToast]);

  const cycleTheme = useCallback(() => {
    const nextTheme: ThemeMode = theme === "dark" ? "light" : "dark";
    setTheme(nextTheme);
    showToast(
      nextTheme === "dark" ? "Dark Theme Activated" : "Light Theme Activated",
      nextTheme === "dark"
        ? "Switched to deep dark workspace theme."
        : "Switched to clean daylight theme.",
      "info"
    );
  }, [theme, setTheme, showToast]);

  const handleMasterSync = useCallback(async () => {
    if (!user || isMasterSyncing) return;
    setIsMasterSyncing(true);
    try {
      const accessToken = await getFreshAccessToken();

      const outcome = await runMasterSync({
        userId: user.id,
        accessToken,
      });

      await invalidateAllFinancialCache(user.id);

      const providerLabels = outcome.syncedProviders.map((provider) => {
        if (provider === "gmail") {
          const stmtCount = outcome.gmailStatementsCount + outcome.casStatementsCount;
          if (stmtCount > 0 || outcome.gmailTransactionsImported > 0) {
            return `Email (${stmtCount} stmt, ${outcome.gmailTransactionsImported} tx)`;
          }
          return "Email";
        }
        if (provider === "zerodha") {
          return outcome.zerodhaItemsSynced > 0
            ? `Zerodha (${outcome.zerodhaItemsSynced} items)`
            : "Zerodha";
        }
        return "Binance";
      });

      const syncedSummary = providerLabels.join(", ");
      const errorSummary = outcome.errors
        .map((err) => `${err.provider.charAt(0).toUpperCase() + err.provider.slice(1)}: ${err.message}`)
        .join(" · ");

      if (outcome.statusFetchFailed) {
        showToast(
          "Workspace Refreshed",
          "Refreshed local data, but integration sync status could not be checked.",
          "warning"
        );
      } else if (outcome.errors.length > 0 && outcome.syncedProviders.length === 0) {
        showToast("Master Sync Notice", errorSummary, "warning");
      } else if (outcome.passwordRequiredDetected) {
        showToast(
          "Master Sync Complete — Action Needed",
          `${syncedSummary ? `Synced ${syncedSummary}. ` : ""}A password-protected statement needs unlocking in Accounts or Investments.`,
          "warning"
        );
      } else if (outcome.errors.length > 0) {
        showToast(
          "Master Sync Partial",
          `Synced ${syncedSummary}. ${errorSummary}`,
          "warning"
        );
      } else if (outcome.syncedProviders.length > 0) {
        showToast(
          "Master Sync Complete",
          `Synced ${syncedSummary} and refreshed all live workspace data.`,
          "success"
        );
      } else {
        showToast(
          "Workspace Refreshed",
          "Refreshed all accounts, balances, and live market valuations.",
          "success"
        );
      }
    } catch (err) {
      showToast(
        "Master Sync Failed",
        err instanceof Error ? err.message : "Could not complete master sync.",
        "error"
      );
    } finally {
      setIsMasterSyncing(false);
    }
  }, [user, isMasterSyncing, showToast]);

  return (
    <header
      className="h-14 px-3.5 sm:px-5 border-b flex items-center justify-between gap-3 flex-shrink-0 select-none z-30 transition-colors backdrop-blur-xl sticky top-0"
      style={{
        backgroundColor: "var(--app-nav-bg)",
        borderColor: "var(--app-border)",
        color: "var(--app-fg)",
      }}
    >
      {/* Left: Mobile Drawer Toggle OR Desktop Section Breadcrumb */}
      <div className="flex items-center gap-2.5 min-w-0">
        <button
          type="button"
          onClick={() => setCollapsed((prev) => !prev)}
          className="md:hidden w-11 h-11 flex items-center justify-center rounded-xl border border-[var(--app-border)] bg-[var(--app-card)] hover:bg-[var(--app-card-hover)] text-[var(--app-fg)] transition-all cursor-pointer opacity-90 hover:opacity-100 active:scale-95 flex-shrink-0 fintech-focus"
          aria-label="Toggle navigation menu"
        >
          <Menu aria-hidden="true" size={16} />
        </button>

        <div className="hidden md:flex items-center gap-2 min-w-0 text-xs">
          <span className="text-[10px] font-mono uppercase tracking-wider px-2 py-0.5 rounded-md border border-[var(--app-border-subtle)] bg-[var(--app-card-subtle)] text-[var(--app-muted)] font-semibold">
            {activeSection}
          </span>
          <span className="text-[var(--app-muted)] opacity-40">/</span>
          <span className="font-bold text-sm tracking-tight text-[var(--app-fg)] truncate">
            {activeLabel}
          </span>
        </div>
      </div>

      {/* Center: Mobile Brand Emblem */}
      <button
        type="button"
        className="md:hidden min-h-11 px-1.5 flex items-center gap-2 cursor-pointer transition-transform active:scale-95 fintech-focus rounded-xl shrink-0"
        onClick={() => setActiveTab("dashboard")}
        aria-label="Go to Dashboard"
        title="Go to Dashboard"
      >
        <Logo size={24} showText={true} />
      </button>

      {/* Right: Quick Controls & Profile Popover */}
      <div className="flex items-center gap-1.5 flex-shrink-0">
        {/* Global Search Trigger */}
        {onOpenSearch && (
          <button
            type="button"
            onClick={onOpenSearch}
            className="hidden sm:flex items-center gap-2 h-9 px-2.5 rounded-xl border border-[var(--app-border)] bg-[var(--app-card)] hover:bg-[var(--app-card-hover)] text-[var(--app-muted)] hover:text-[var(--app-fg)] transition-all cursor-pointer text-xs fintech-focus"
            title="Global Search (Ctrl+K / Cmd+K)"
            aria-label="Open global financial search"
          >
            <Search size={13} />
            <span className="hidden lg:inline">Search...</span>
            <kbd className="text-[10px] font-mono px-1.5 py-0.5 rounded bg-[var(--app-card-subtle)] border border-[var(--app-border-subtle)]">
              Ctrl+K
            </kbd>
          </button>
        )}

        {/* In-App Notification Center */}
        <div className="relative" ref={notifMenuRef}>
          <button
            type="button"
            onClick={() => {
              const next = !isNotifOpen;
              setIsNotifOpen(next);
              if (next) void loadNotifications(true);
            }}
            className="w-9 h-9 rounded-xl border border-[var(--app-border)] bg-[var(--app-card)] hover:bg-[var(--app-card-hover)] text-[var(--app-fg)] flex items-center justify-center transition-all cursor-pointer relative active:scale-95 fintech-focus"
            title="Financial Alerts & Notifications"
            aria-label="Open notifications center"
            aria-expanded={isNotifOpen}
          >
            <Bell size={14} className="opacity-85" />
            {unreadCount > 0 && (
              <span className="absolute -top-1 -right-1 min-w-4 h-4 px-1 rounded-full bg-rose-500 text-white text-[9px] font-bold flex items-center justify-center">
                {unreadCount > 9 ? "9+" : unreadCount}
              </span>
            )}
          </button>

          {isNotifOpen && (
            <div
              className="absolute right-0 mt-2.5 w-80 sm:w-96 max-w-[calc(100vw-2rem)] rounded-2xl border p-3.5 shadow-lg z-50 space-y-2.5"
              style={{
                backgroundColor: "var(--app-card-elevated)",
                borderColor: "var(--app-border)",
                color: "var(--app-fg)",
                boxShadow: "var(--app-shadow)",
              }}
            >
              <div className="flex items-center justify-between pb-2 border-b border-[var(--app-border-subtle)]">
                <span className="text-xs font-bold">Notifications ({unreadCount} unread)</span>
                {unreadCount > 0 && (
                  <button
                    type="button"
                    onClick={async () => {
                      await fetchWithNetworkRetry("/api/v1/notifications", {
                        method: "PATCH",
                        headers: { "Content-Type": "application/json" },
                        body: JSON.stringify({ markAllRead: true }),
                      });
                      await loadNotifications(false);
                    }}
                    className="text-[11px] text-emerald-400 hover:underline flex items-center gap-1 cursor-pointer"
                  >
                    <CheckCheck size={12} />
                    Mark all read
                  </button>
                )}
              </div>

              <div className="max-h-72 overflow-y-auto space-y-2">
                {notifications.length === 0 ? (
                  <div className="text-xs text-[var(--app-muted)] py-6 text-center">
                    All caught up — no upcoming or missed alerts.
                  </div>
                ) : (
                  notifications.map((n) => (
                    <div
                      key={n.id}
                      className={`p-2.5 rounded-xl border text-xs transition-colors ${
                        n.is_read
                          ? "border-[var(--app-border-subtle)] opacity-75"
                          : "border-emerald-500/30 bg-emerald-500/5"
                      }`}
                    >
                      <div className="flex items-start justify-between gap-2">
                        <button
                          type="button"
                          onClick={async () => {
                            if (!n.is_read) {
                              await fetchWithNetworkRetry("/api/v1/notifications", {
                                method: "PATCH",
                                headers: { "Content-Type": "application/json" },
                                body: JSON.stringify({ id: n.id, is_read: true }),
                              });
                            }
                            if (n.action_tab) setActiveTab(n.action_tab);
                            setIsNotifOpen(false);
                            void loadNotifications(false);
                          }}
                          className="text-left flex-1 cursor-pointer"
                        >
                          <div className="font-semibold flex items-center gap-1.5">
                            <span
                              className={`w-1.5 h-1.5 rounded-full ${
                                n.severity === "CRITICAL"
                                  ? "bg-rose-500"
                                  : n.severity === "WARNING"
                                  ? "bg-amber-400"
                                  : "bg-sky-400"
                              }`}
                            />
                            {n.title}
                          </div>
                          <div className="text-[11px] text-[var(--app-muted)] mt-0.5">{n.message}</div>
                        </button>
                        <button
                          type="button"
                          aria-label="Dismiss notification"
                          onClick={async () => {
                            await fetchWithNetworkRetry("/api/v1/notifications", {
                              method: "PATCH",
                              headers: { "Content-Type": "application/json" },
                              body: JSON.stringify({ id: n.id, is_dismissed: true }),
                            });
                            void loadNotifications(false);
                          }}
                          className="p-1 text-[var(--app-muted)] hover:text-[var(--app-fg)] cursor-pointer"
                        >
                          <X size={12} />
                        </button>
                      </div>
                    </div>
                  ))
                )}
              </div>
            </div>
          )}
        </div>

        {/* Master Sync / Refresh All Button */}
        <button
          type="button"
          onClick={() => void handleMasterSync()}
          disabled={isMasterSyncing}
          className="w-9 h-9 rounded-xl border border-[var(--app-border)] bg-[var(--app-card)] hover:bg-[var(--app-card-hover)] text-[var(--app-fg)] flex items-center justify-center transition-all cursor-pointer active:scale-95 fintech-focus disabled:opacity-60 disabled:cursor-wait"
          title={
            isMasterSyncing
              ? "Master Sync in progress..."
              : "Master Sync: Sync Email, Zerodha, Binance & refresh all data"
          }
          aria-label="Master sync all accounts and data"
        >
          <RefreshCw
            aria-hidden="true"
            size={14}
            className={isMasterSyncing ? "animate-spin text-[var(--app-accent)]" : "opacity-80"}
          />
        </button>

        {/* Quick Theme Toggle Button */}
        <button
          type="button"
          onClick={cycleTheme}
          className="w-9 h-9 rounded-xl border border-[var(--app-border)] bg-[var(--app-card)] hover:bg-[var(--app-card-hover)] text-[var(--app-fg)] flex items-center justify-center transition-all cursor-pointer active:scale-95 fintech-focus"
          title={`Theme: ${
            theme === "dark" ? "Dark Mode" : "Light Mode"
          } (Click to switch)`}
          aria-label="Switch visual theme"
          aria-pressed={theme === "light"}
        >
          {theme === "dark" ? (
            <Moon aria-hidden="true" size={14} className="text-sky-400" />
          ) : (
            <Sun aria-hidden="true" size={14} className="text-amber-500" />
          )}
        </button>

        {/* Privacy Mask Toggle */}
        <button
          type="button"
          onClick={togglePrivacyMask}
          className={`w-9 h-9 rounded-xl border flex items-center justify-center transition-all cursor-pointer active:scale-95 fintech-focus ${
            isPrivacyMasked
              ? "ring-2 ring-emerald-500/40 bg-emerald-500/15 text-emerald-700 dark:text-emerald-400 border-emerald-500/30"
              : "border-[var(--app-border)] bg-[var(--app-card)] hover:bg-[var(--app-card-hover)] text-[var(--app-fg)] opacity-90"
          }`}
          title={
            isPrivacyMasked
              ? "Privacy Mode Active (Balances Masked)"
              : "Toggle Privacy Mode"
          }
          aria-label="Toggle Privacy Mode"
          aria-pressed={isPrivacyMasked}
        >
          {isPrivacyMasked ? <EyeOff aria-hidden="true" size={14} /> : <Eye aria-hidden="true" size={14} />}
        </button>

        {/* User Profile Avatar with Popover */}
        <div className="relative ml-0.5" ref={profileMenuRef}>
          <button
            type="button"
            onClick={() => setIsProfileOpen((prev) => !prev)}
            className="flex items-center gap-2 rounded-xl p-1 md:pl-1.5 md:pr-2.5 md:py-1 border border-[var(--app-border)] bg-[var(--app-card)] hover:bg-[var(--app-card-hover)] transition-all cursor-pointer shadow-xs active:scale-95 relative fintech-focus"
            title={user?.email || displayName || "User Profile"}
            aria-label="Open profile menu"
            aria-expanded={isProfileOpen}
          >
            <div className="w-7 h-7 md:w-6 md:h-6 rounded-full overflow-hidden flex items-center justify-center relative shrink-0">
              {googleAvatarUrl && !avatarError ? (
                <Image
                  src={googleAvatarUrl}
                  alt={displayName || "Google profile"}
                  width={28}
                  height={28}
                  unoptimized
                  className="w-full h-full object-cover rounded-full"
                  referrerPolicy="no-referrer"
                  onError={() => setFailedAvatarUrl(googleAvatarUrl)}
                />
              ) : (
                <div className="w-full h-full flex items-center justify-center font-bold text-[10px] font-mono uppercase bg-emerald-500/15 text-emerald-600 dark:text-emerald-400">
                  {initials || <User size={12} className="opacity-70" />}
                </div>
              )}
              <span className="absolute bottom-0 right-0 w-1.5 h-1.5 rounded-full bg-emerald-500 ring-1 ring-[var(--app-bg)]" />
            </div>
            <span className="hidden lg:inline text-xs font-semibold text-[var(--app-fg)] max-w-[110px] truncate">
              {displayName?.split(" ")[0] || "Account"}
            </span>
          </button>

          {/* Profile Dropdown Popover */}
          {isProfileOpen && (
            <div
              className="absolute right-0 mt-2.5 w-72 max-w-[calc(100vw-2rem)] rounded-2xl border p-4 shadow-lg z-50 animate-in fade-in zoom-in-95 duration-150 space-y-3.5"
              style={{
                backgroundColor: "var(--app-card-elevated)",
                borderColor: "var(--app-border)",
                color: "var(--app-fg)",
                boxShadow: "var(--app-shadow)",
              }}
            >
              <button
                type="button"
                onClick={() => {
                  setIsProfileOpen(false);
                  setActiveTab("profile");
                }}
                className="w-full flex items-center gap-3 pb-3 border-b border-[var(--app-border-subtle)] text-left hover:opacity-90 transition-opacity cursor-pointer group"
              >
                <div className="w-10 h-10 rounded-full border border-[var(--app-border)] overflow-hidden flex-shrink-0 flex items-center justify-center">
                  {googleAvatarUrl && !avatarError ? (
                    <Image
                      src={googleAvatarUrl}
                      alt={displayName}
                      width={40}
                      height={40}
                      unoptimized
                      className="w-full h-full object-cover"
                      referrerPolicy="no-referrer"
                      onError={() => setFailedAvatarUrl(googleAvatarUrl)}
                    />
                  ) : (
                    <div className="w-full h-full flex items-center justify-center font-bold text-sm bg-emerald-500/15 text-emerald-600 dark:text-emerald-400">
                      {initials}
                    </div>
                  )}
                </div>

                <div className="min-w-0 flex-1">
                  <div className="font-bold text-xs truncate text-[var(--app-fg)]">
                    {displayName || "arthaX User"}
                  </div>
                  <div className="text-[11px] text-[var(--app-muted)] truncate">
                    {user?.email || "Personal Account"}
                  </div>
                  <div className="mt-1">
                    <span className="inline-flex items-center gap-1 px-2 py-0.5 text-[9px] font-mono uppercase tracking-wider rounded-md border text-emerald-600 dark:text-emerald-400 border-emerald-500/30 bg-emerald-500/10">
                      <ShieldCheck size={10} />
                      {isGoogleUser ? "Google Verified" : "Active Session"}
                    </span>
                  </div>
                </div>
              </button>

              <div className="space-y-1">
                <button
                  type="button"
                  onClick={() => {
                    setIsProfileOpen(false);
                    setActiveTab("profile");
                  }}
                  className="w-full flex items-center gap-2.5 px-3 py-2 text-xs font-semibold rounded-xl hover:bg-[var(--app-card-hover)] transition-colors cursor-pointer text-left text-[var(--app-fg)]"
                >
                  <User size={14} className="opacity-70 text-emerald-500" />
                  <span>Account Profile</span>
                </button>

                <button
                  type="button"
                  onClick={() => {
                    setIsProfileOpen(false);
                    setActiveTab("settings");
                  }}
                  className="w-full flex items-center gap-2.5 px-3 py-2 text-xs font-semibold rounded-xl hover:bg-[var(--app-card-hover)] transition-colors cursor-pointer text-left text-[var(--app-fg)]"
                >
                  <Settings size={14} className="opacity-70 text-[var(--app-accent)]" />
                  <span>Settings &amp; Statements</span>
                </button>

                <button
                  type="button"
                  onClick={async () => {
                    setIsProfileOpen(false);
                    showToast(
                      "Signing Out",
                      "Ending session and securing financial data...",
                      "info"
                    );
                    await signOut();
                  }}
                  className="w-full flex items-center gap-2.5 px-3 py-2 text-xs font-semibold rounded-xl text-rose-500 dark:text-rose-400 hover:bg-rose-500/10 transition-colors cursor-pointer text-left"
                >
                  <LogOut size={14} />
                  <span>Sign Out</span>
                </button>
              </div>
            </div>
          )}
        </div>
      </div>
    </header>
  );
}
