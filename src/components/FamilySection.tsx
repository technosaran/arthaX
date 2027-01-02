"use client";

import React, { useState, useEffect, useMemo, useCallback, useRef } from "react";
import dynamic from "next/dynamic";
import { formatINRWhole as formatINR, roundMoney, subMoney, sumMoney } from "@/utils/money";
import { extractApiErrorMessage, fetchWithNetworkRetry, readJsonSafe } from "@/utils/apiClient";
import {
  Users,
  UserPlus,
  Trash2,
  Pencil,
  Phone,
  Mail,
  Send,
  RotateCcw,
  CheckCircle2,
  FileText,
  Coins,
  Wallet,
  PieChart as PieChartIcon,
  ChevronLeft,
  ChevronRight,
  History,
  LayoutGrid,
  List,
  Calendar,
  Clock,
  AlertTriangle,
  RefreshCw,
} from "lucide-react";
import { createClient } from "@/utils/supabase/client";
import { useAuth } from "@/context/AuthContext";
import { useToast } from "@/context/ToastContext";
import { getFromLocalCache, saveToLocalCache, invalidateCacheKeys, invalidateAllFinancialCache } from "@/utils/cacheClient";
import { CACHE_KEYS, getUserCacheKey } from "@/utils/cacheKeys";
import { isFamilyTransfer } from "@/utils/expenseFilter";
import {
  normalizePhone10,
  parseUpiVpaList,
} from "@/utils/familyMatcher";
import BankLogo from "@/components/BankLogo";
import type { LinePoint } from "@/components/charts/InteractiveLineChart";
import InteractiveDonutChart, { DonutSegment } from "@/components/charts/InteractiveDonutChart";

const InteractiveLineChart = dynamic(() => import("@/components/charts/InteractiveLineChart"));
import { ensureDistinctSegmentColors } from "@/utils/chartColors";
import {
  getCurrentMonthYear,
  getLocalDateString,
  formatMonthDisplay,
  formatDisplayDate,
  formatChartMonthLabels,
  getEarliestDataMonth,
  computeNextMonth,
  computePrevMonth,
} from "@/utils/monthUtils";
import { Button } from "@/components/ui/Button";
import { Card } from "@/components/ui/Card";
import { Badge } from "@/components/ui/Badge";
import { Input } from "@/components/ui/Input";
import { Select } from "@/components/ui/Select";
import { Modal } from "@/components/ui/Modal";
import { OptionalFormSection } from "@/components/ui/OptionalFormSection";
import { StatCard } from "@/components/ui/StatCard";
import { PageHeader } from "@/components/ui/PageHeader";
import { SegmentedControl } from "@/components/ui/SegmentedControl";
import { EmptyState } from "@/components/ui/EmptyState";
import { Skeleton, CardSkeleton, StatCardSkeleton } from "@/components/ui/Skeleton";

import {
  RELATIONSHIPS,
  AVATAR_COLORS,
  doesExpenseMatchMember,
  getRelationshipBadgeVariant,
  type FamilyMember,
  type AccountItem,
  type FamilyExpenseItem,
} from "@/components/family/familyTypes";
export type { FamilyMember } from "@/components/family/familyTypes";

export default function FamilySection() {
  const { user } = useAuth();
  const { showToast } = useToast();

  // Multi-tier cache keys
  const membersKey = getUserCacheKey(user?.id, CACHE_KEYS.FAMILY_MEMBERS);

  // Active month in YYYY-MM format with strict boundary constraints
  const currentMonthYear = useMemo(() => getCurrentMonthYear(), []);
  const [rawSelectedMonthYear, setSelectedMonthYear] = useState<string>(() => getCurrentMonthYear());
  const [isAllTime, setIsAllTime] = useState<boolean>(false);

  // States initialized from 0ms Tier 1/2 Local Cache
  const [members, setMembers] = useState<FamilyMember[]>(() => getFromLocalCache<FamilyMember[]>(membersKey) || []);
  const [accounts, setAccounts] = useState<AccountItem[]>([]);
  const [familyExpenses, setFamilyExpenses] = useState<FamilyExpenseItem[]>([]);
  const [chartMode, setChartMode] = useState<"spending" | "allowance">("spending");
  const [activeTab, setActiveTab] = useState<"members" | "history">("members");
  const [viewMode, setViewMode] = useState<"grid" | "table">("grid");
  const [historyMemberFilter, setHistoryMemberFilter] = useState<string>("ALL");
  const [assigningExpenseId, setAssigningExpenseId] = useState<string | null>(null);
  const [loading, setLoading] = useState<boolean>(() => members.length === 0);
  const [submitting, setSubmitting] = useState(false);
  const [reconcilingUpi, setReconcilingUpi] = useState(false);
  const inFlightRef = useRef<boolean>(false);
  const pendingRefetchRef = useRef<boolean>(false);
  const activeUserIdRef = useRef<string | undefined>(user?.id);
  const isMountedRef = useRef<boolean>(true);
  const hasAutoReconciledRef = useRef<boolean>(false);

  // Confirmation modal states (replacing native window.confirm)
  const [deleteMemberTarget, setDeleteMemberTarget] = useState<{ id: string; name: string } | null>(null);
  const [deleteTransferTarget, setDeleteTransferTarget] = useState<FamilyExpenseItem | null>(null);

  // Add / Edit Member Modal
  const [memberModalOpen, setMemberModalOpen] = useState(false);
  const [editingMember, setEditingMember] = useState<FamilyMember | null>(null);

  // Send Money / Record Transfer Modal
  const [transferModalOpen, setTransferModalOpen] = useState(false);
  const [transferMemberId, setTransferMemberId] = useState<string>("");
  const [transferAmountInput, setTransferAmountInput] = useState("");
  const [transferDate, setTransferDate] = useState(() => getLocalDateString());
  const [transferAccountId, setTransferAccountId] = useState("");
  const [transferNotes, setTransferNotes] = useState("");

  const openAddMemberModal = useCallback(() => {
    setEditingMember(null);
    setMemberModalOpen(true);
  }, []);

  const openTransferModal = useCallback(
    (member?: FamilyMember) => {
      const targetId = member?.id || members[0]?.id || "";
      setTransferMemberId(targetId);
      setTransferAmountInput("");
      setTransferDate(getLocalDateString());
      setTransferAccountId(accounts[0]?.id || "");
      setTransferNotes("");
      setTransferModalOpen(true);
    },
    [members, accounts]
  );

  useEffect(() => {
    const handleOpenAddEvent = () => {
      openAddMemberModal();
    };
    window.addEventListener("arthax:open-add-family", handleOpenAddEvent);
    return () => window.removeEventListener("arthax:open-add-family", handleOpenAddEvent);
  }, [openAddMemberModal]);

  // Reset Spending Cycle Modal
  const [resetModalOpen, setResetModalOpen] = useState(false);
  const [resetMember, setResetMember] = useState<FamilyMember | null>(null);

  // Currency Formatter

  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
    };
  }, []);

  const [trackedUserId, setTrackedUserId] = useState<string | undefined>(user?.id);
  if (trackedUserId !== user?.id) {
    setTrackedUserId(user?.id);
    if (!user?.id) {
      setMembers([]);
      setAccounts([]);
      setFamilyExpenses([]);
      setLoading(false);
    } else {
      const cached = getFromLocalCache<FamilyMember[]>(membersKey) || [];
      setMembers(cached);
      setAccounts([]);
      setFamilyExpenses([]);
      setLoading(cached.length === 0);
    }
  }

  useEffect(() => {
    activeUserIdRef.current = user?.id;
    pendingRefetchRef.current = false;
    hasAutoReconciledRef.current = false;
  }, [user?.id]);

  // ==========================================
  // Fetch Family Members & Accounts
  // ==========================================
  const fetchAllData = useCallback(async () => {
    if (!user) return;
    if (inFlightRef.current) {
      pendingRefetchRef.current = true;
      return;
    }
    const fetchUserId = user.id;
    inFlightRef.current = true;
    try {
      await Promise.resolve();
      if (!isMountedRef.current || activeUserIdRef.current !== fetchUserId) return;

      let keepFetching = true;
      while (keepFetching) {
        keepFetching = false;
        const res = await fetchWithNetworkRetry("/api/v1/family");
        const json = await readJsonSafe<{
          success?: boolean;
          data?: {
            members?: Array<Record<string, unknown>>;
            accounts?: Array<{ id: string; name: string; type: string; balance: number }>;
            expenses?: FamilyExpenseItem[];
          };
        }>(res);

        if (!res.ok || !json?.success || !json.data) {
          throw new Error(extractApiErrorMessage(json, "Failed to load family tracking data."));
        }

        if (!isMountedRef.current || activeUserIdRef.current !== fetchUserId) return;

        if (Array.isArray(json.data.members)) {
          const mappedMembers: FamilyMember[] = json.data.members.map((item) => ({
            ...(item as unknown as FamilyMember),
            monthly_allowance: Number(item.monthly_allowance) || 0,
            current_spending: Number(item.current_spending) || 0,
          }));
          setMembers(mappedMembers);
          saveToLocalCache(membersKey, mappedMembers, 3600);
        }

        if (Array.isArray(json.data.accounts)) {
          setAccounts(
            json.data.accounts.map((acc) => ({
              id: acc.id,
              name: acc.name,
              type: acc.type,
              balance: Number(acc.balance) || 0,
            }))
          );
        }

        if (Array.isArray(json.data.expenses)) {
          setFamilyExpenses(
            json.data.expenses
              .filter((e) => isFamilyTransfer(e) || e.category === "Family & Child Care")
              .map((e) => ({
                id: e.id,
                amount: Number(e.amount) || 0,
                expense_date: e.expense_date,
                title: e.title,
                category: e.category ?? null,
                notes: e.notes ?? null,
                account_id: e.account_id ?? null,
                tags: e.tags || [],
                created_at: e.created_at,
              }))
          );
        }

        if (pendingRefetchRef.current && isMountedRef.current && activeUserIdRef.current === fetchUserId) {
          pendingRefetchRef.current = false;
          keepFetching = true;
        }
      }
    } catch (err: unknown) {
      console.error("[FamilySection] Failed to fetch data:", err);
      const msg = err instanceof Error ? err.message : "Failed to load family tracking data.";
      if (isMountedRef.current && activeUserIdRef.current === fetchUserId) {
        showToast("Load Failed", msg, "error");
      }
    } finally {
      if (isMountedRef.current) {
        setLoading(false);
      }
      inFlightRef.current = false;
      pendingRefetchRef.current = false;
    }
  }, [user, membersKey, showToast]);

  useEffect(() => {
    const initTimer = setTimeout(() => {
      void fetchAllData();
    }, 0);
    if (!user) return () => clearTimeout(initTimer);

    let familyTimer: ReturnType<typeof setTimeout> | null = null;
    const scheduleFamilyRefresh = () => {
      if (familyTimer) clearTimeout(familyTimer);
      familyTimer = setTimeout(() => {
        familyTimer = null;
        fetchAllData();
      }, 350);
    };

    const supabase = createClient();
    const channel = supabase
      .channel(`family_realtime_sync:${user.id}`)
      .on(
        "postgres_changes",
        { event: "*", schema: "public", table: "family_members", filter: `user_id=eq.${user.id}` },
        scheduleFamilyRefresh
      )
      .on(
        "postgres_changes",
        { event: "*", schema: "public", table: "expenses", filter: `user_id=eq.${user.id}` },
        scheduleFamilyRefresh
      )
      .subscribe();

    return () => {
      if (familyTimer) clearTimeout(familyTimer);
      supabase.removeChannel(channel);
    };
  }, [user, fetchAllData]);

  // Synchronize family data whenever financial data is updated or workspace wiped
  useEffect(() => {
    const handleDataUpdated = () => {
      fetchAllData();
    };
    const handleWorkspaceWiped = () => {
      setMembers([]);
      setAccounts([]);
      setFamilyExpenses([]);
      setMemberModalOpen(false);
      setTransferModalOpen(false);
      setResetModalOpen(false);
      setDeleteMemberTarget(null);
      setDeleteTransferTarget(null);
      fetchAllData();
    };
    if (typeof window !== "undefined") {
      window.addEventListener("arthax:financial_data_updated", handleDataUpdated);
      window.addEventListener("arthax:workspace_wiped", handleWorkspaceWiped);
    }
    return () => {
      if (typeof window !== "undefined") {
        window.removeEventListener("arthax:financial_data_updated", handleDataUpdated);
        window.removeEventListener("arthax:workspace_wiped", handleWorkspaceWiped);
      }
    };
  }, [fetchAllData]);

  // ==========================================
  // Month Stepper Constraints & Navigation
  // ==========================================
  const earliestMonthYear = useMemo(() => {
    const dates = [
      ...familyExpenses.map((e) => e.expense_date).filter(Boolean),
      ...members.map((m) => m.created_at?.substring(0, 10)).filter(Boolean) as string[],
    ];
    return getEarliestDataMonth(dates, currentMonthYear);
  }, [familyExpenses, members, currentMonthYear]);

  const selectedMonthYear =
    rawSelectedMonthYear > currentMonthYear
      ? currentMonthYear
      : earliestMonthYear && rawSelectedMonthYear < earliestMonthYear
        ? earliestMonthYear
        : rawSelectedMonthYear;

  const canGoPrev = selectedMonthYear > earliestMonthYear;
  const canGoNext = selectedMonthYear < currentMonthYear;
  const isCurrentMonth = selectedMonthYear === currentMonthYear;

  const monthDisplayTitle = useMemo(() => {
    return formatMonthDisplay(selectedMonthYear);
  }, [selectedMonthYear]);

  const handlePrevMonth = () => {
    if (!canGoPrev) return;
    setIsAllTime(false);
    setSelectedMonthYear((prev) => computePrevMonth(prev, earliestMonthYear));
  };

  const handleNextMonth = () => {
    if (!canGoNext) return;
    setIsAllTime(false);
    setSelectedMonthYear((prev) => computeNextMonth(prev, currentMonthYear));
  };

  const handleResetToCurrentMonth = () => {
    setIsAllTime(false);
    setSelectedMonthYear(currentMonthYear);
  };

  // ==========================================
  // Calculated Metrics by Selected Month
  // ==========================================

  const getMemberSpendingForMonth = useCallback(
    (member: FamilyMember) => {
      const matchingExpenses = familyExpenses.filter((e) =>
        doesExpenseMatchMember(e, member, members)
      );

      if (isAllTime) {
        const expSum = matchingExpenses.reduce((sum, e) => sum + (Number(e.amount) || 0), 0);
        return Math.max(expSum, Number(member.current_spending) || 0);
      }

      const monthExpenses = matchingExpenses.filter(
        (e) => e.expense_date && e.expense_date.startsWith(selectedMonthYear)
      );
      return monthExpenses.reduce((sum, e) => sum + (Number(e.amount) || 0), 0);
    },
    [familyExpenses, members, isAllTime, selectedMonthYear]
  );

  const displayedFamilyExpenses = useMemo(() => {
    if (isAllTime) return familyExpenses;
    return familyExpenses.filter((e) => e.expense_date && e.expense_date.startsWith(selectedMonthYear));
  }, [familyExpenses, isAllTime, selectedMonthYear]);

  const unassignedFamilyExpenses = useMemo(() => {
    if (members.length === 0) return displayedFamilyExpenses;
    return displayedFamilyExpenses.filter(
      (e) => !members.some((m) => doesExpenseMatchMember(e, m, members))
    );
  }, [displayedFamilyExpenses, members]);

  const unassignedSpending = useMemo(
    () => unassignedFamilyExpenses.reduce((sum, e) => sum + (Number(e.amount) || 0), 0),
    [unassignedFamilyExpenses]
  );

  const filteredFamilyHistory = useMemo(() => {
    return displayedFamilyExpenses
      .filter((item) => {
        if (historyMemberFilter === "ALL") return true;
        if (historyMemberFilter === "UNASSIGNED") {
          return !members.some((m) => doesExpenseMatchMember(item, m, members));
        }
        const target = members.find((m) => m.id === historyMemberFilter);
        return target ? doesExpenseMatchMember(item, target, members) : true;
      })
      .sort((a, b) => {
        const dateA = a.expense_date ? new Date(a.expense_date).getTime() : 0;
        const dateB = b.expense_date ? new Date(b.expense_date).getTime() : 0;
        return dateB - dateA;
      });
  }, [displayedFamilyExpenses, historyMemberFilter, members]);

  const latestActivitySummary = useMemo(() => {
    if (familyExpenses.length === 0) return null;
    let latestMonth = "";
    for (const e of familyExpenses) {
      const m = e.expense_date?.slice(0, 7) || "";
      if (m && m > latestMonth) latestMonth = m;
    }
    if (!latestMonth) return null;
    const monthItems = familyExpenses.filter((e) => e.expense_date?.startsWith(latestMonth));
    return {
      month: latestMonth,
      displayMonth: formatMonthDisplay(latestMonth),
      total: sumMoney(monthItems.map((e) => Number(e.amount) || 0)),
      count: monthItems.length,
      allTimeTotal: sumMoney(familyExpenses.map((e) => Number(e.amount) || 0)),
      allTimeCount: familyExpenses.length,
    };
  }, [familyExpenses]);

  const getMemberLastActivity = useCallback(
    (member: FamilyMember) => {
      const matched = familyExpenses.filter((e) => doesExpenseMatchMember(e, member, members));
      if (matched.length === 0) return null;
      const sorted = [...matched].sort((a, b) => (b.expense_date || "").localeCompare(a.expense_date || ""));
      const latest = sorted[0];
      return {
        month: latest.expense_date?.slice(0, 7) || "",
        date: latest.expense_date || "",
        latestAmount: Number(latest.amount) || 0,
        allTimeTotal: sumMoney(matched.map((e) => Number(e.amount) || 0)),
        count: matched.length,
      };
    },
    [familyExpenses, members]
  );

  const historyStats = useMemo(() => {
    const totalSent = filteredFamilyHistory.reduce((sum, item) => sum + (Number(item.amount) || 0), 0);
    const count = filteredFamilyHistory.length;
    const avg = count > 0 ? Math.round(totalSent / count) : 0;
    return { totalSent, count, avg };
  }, [filteredFamilyHistory]);

  const parseLocalDateSafe = useCallback((dateStr: string): Date | null => {
    if (!dateStr) return null;
    const match = dateStr.match(/^(\d{4})-(\d{2})-(\d{2})/);
    const d = match
      ? new Date(Number(match[1]), Number(match[2]) - 1, Number(match[3]))
      : new Date(dateStr);
    return Number.isNaN(d.getTime()) ? null : d;
  }, []);

  const formatHistoryDate = useCallback((dateStr: string) => {
    if (!dateStr) return "-";
    return formatDisplayDate(dateStr);
  }, []);

  const getRelativeDateTag = useCallback((dateStr: string) => {
    const target = parseLocalDateSafe(dateStr);
    if (!target) return "";
    const today = new Date();
    today.setHours(0, 0, 0, 0);
    target.setHours(0, 0, 0, 0);
    const diffDays = Math.round((today.getTime() - target.getTime()) / (1000 * 60 * 60 * 24));
    if (diffDays === 0) return "Today";
    if (diffDays === 1) return "Yesterday";
    if (diffDays > 1 && diffDays <= 7) return `${diffDays}d ago`;
    return "";
  }, [parseLocalDateSafe]);

  const totalCurrentSpending = useMemo(() => {
    if (members.length > 0) {
      const membersSum = sumMoney(members.map((m) => getMemberSpendingForMonth(m)));
      const expenseSum = sumMoney(displayedFamilyExpenses.map((e) => Number(e.amount) || 0));
      return Math.max(roundMoney(membersSum + unassignedSpending), expenseSum);
    }
    return sumMoney(displayedFamilyExpenses.map((e) => Number(e.amount) || 0));
  }, [members, getMemberSpendingForMonth, displayedFamilyExpenses, unassignedSpending]);

  const totalMonthlyAllowance = useMemo(
    () => sumMoney(members.map((m) => Number(m.monthly_allowance) || 0)),
    [members]
  );

  const overallPercent = useMemo(
    () => (totalMonthlyAllowance > 0 ? Math.round((totalCurrentSpending / totalMonthlyAllowance) * 100) : 0),
    [totalMonthlyAllowance, totalCurrentSpending]
  );

  const remainingBudget = useMemo(
    () => subMoney(totalMonthlyAllowance, totalCurrentSpending),
    [totalMonthlyAllowance, totalCurrentSpending]
  );

  const avgSpendingPerMember = useMemo(
    () => (members.length > 0 ? Math.round(totalCurrentSpending / members.length) : 0),
    [members.length, totalCurrentSpending]
  );

  const avgTargetPerMember = useMemo(
    () => (members.length > 0 ? Math.round(totalMonthlyAllowance / members.length) : 0),
    [members.length, totalMonthlyAllowance]
  );

  const activeRecipientsCount = useMemo(
    () => members.filter((m) => getMemberSpendingForMonth(m) > 0).length,
    [members, getMemberSpendingForMonth]
  );

  const totalPendingAllowance = useMemo(() => {
    return members.reduce((sum, m) => {
      const allowance = Number(m.monthly_allowance) || 0;
      const spent = getMemberSpendingForMonth(m);
      return sum + Math.max(0, allowance - spent);
    }, 0);
  }, [members, getMemberSpendingForMonth]);

  const pendingMembersCount = useMemo(() => {
    return members.filter((m) => {
      const allowance = Number(m.monthly_allowance) || 0;
      const spent = getMemberSpendingForMonth(m);
      return allowance > 0 && spent < allowance;
    }).length;
  }, [members, getMemberSpendingForMonth]);

  // Charts
  const donutSegments: DonutSegment[] = useMemo(() => {
    if (members.length === 0) return [];

    const isSpending = chartMode === "spending";

    const raw: DonutSegment[] = members
      .map((m, idx) => {
        const val = isSpending
          ? getMemberSpendingForMonth(m)
          : (Number(m.monthly_allowance) || 0);

        return {
          label: m.name,
          value: val,
          color: m.avatar_color || AVATAR_COLORS[idx % AVATAR_COLORS.length],
          subtitle: `${m.relationship} • ${formatINR(val)}`,
        };
      })
      .filter((s) => s.value > 0);

    if (isSpending && unassignedSpending > 0) {
      raw.push({
        label: "Unassigned / General",
        value: unassignedSpending,
        color: "#64748B",
        subtitle: `${unassignedFamilyExpenses.length} unlinked transfer${unassignedFamilyExpenses.length === 1 ? "" : "s"} • ${formatINR(unassignedSpending)}`,
      });
    }

    raw.sort((a, b) => b.value - a.value);
    return ensureDistinctSegmentColors(raw);
  }, [members, chartMode, getMemberSpendingForMonth, unassignedSpending, unassignedFamilyExpenses.length]);

  const donutTotal = useMemo(() => {
    return donutSegments.reduce((sum, s) => sum + (Number(s.value) || 0), 0);
  }, [donutSegments]);

  const lineChartData: LinePoint[] = useMemo(() => {
    const months: { key: string; label: string; fullLabel: string; value: number }[] = [];
    const now = new Date();
    for (let i = 5; i >= 0; i--) {
      const d = new Date(now.getFullYear(), now.getMonth() - i, 1);
      const key = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`;
      const { short: label, long: fullLabel } = formatChartMonthLabels(d);
      months.push({ key, label, fullLabel, value: 0 });
    }

    if (familyExpenses && familyExpenses.length > 0) {
      familyExpenses.forEach((item) => {
        if (item.expense_date) {
          const itemKey = item.expense_date.substring(0, 7);
          const target = months.find((m) => m.key === itemKey);
          if (target) {
            target.value += Number(item.amount) || 0;
          }
        }
      });
    }

    return months;
  }, [familyExpenses]);

  const duplicateNameIds = useMemo(() => {
    const counts = new Map<string, number>();
    for (const m of members) {
      const key = (m.name || "").trim().toLowerCase();
      if (key) counts.set(key, (counts.get(key) || 0) + 1);
    }
    const ids = new Set<string>();
    for (const m of members) {
      const key = (m.name || "").trim().toLowerCase();
      const hasDistinctId = parseUpiVpaList(m.upi_vpa).length > 0 || Boolean(normalizePhone10(m.phone));
      if (key && (counts.get(key) || 0) > 1 && !hasDistinctId) {
        ids.add(m.id);
      }
    }
    return ids;
  }, [members]);

  const handleReconcileFamilyUpi = useCallback(async (silent = false) => {
    if (!user || reconcilingUpi) return;
    setReconcilingUpi(true);
    try {
      const res = await fetch("/api/v1/family/reconcile", { method: "POST" });
      const data = await res.json().catch(() => null);
      if (res.ok && data?.success) {
        const updated = Number(data?.data?.updatedExpenses || 0);
        if (updated > 0) {
          await invalidateAllFinancialCache(user.id);
          await invalidateCacheKeys([membersKey]);
          await fetchAllData();
          if (!silent) {
            showToast(
              "UPI Transfers Synced",
              `Matched and linked ${updated} imported family transfer${updated === 1 ? "" : "s"}.`,
              "success"
            );
          }
        } else if (!silent) {
          const missingIdentifiers = members.some(
            (m) => !parseUpiVpaList(m.upi_vpa).length && !normalizePhone10(m.phone)
          );
          showToast(
            "All Caught Up",
            missingIdentifiers
              ? "No new UPI transfers matched. Tip: add each member's UPI ID or phone number in Edit Member so bank imports auto-link."
              : "No new imported UPI transfers matched your configured family UPI IDs or phone numbers.",
            "info"
          );
        }
      } else if (!silent) {
        showToast("Sync Failed", data?.error || "Could not scan imported UPI transfers.", "error");
      }
    } catch {
      if (!silent) {
        showToast("Sync Failed", "Could not scan imported UPI transfers.", "error");
      }
    } finally {
      setReconcilingUpi(false);
    }
  }, [user, reconcilingUpi, members, membersKey, fetchAllData, showToast]);

  // Automatically scan & link any new imported UPI transfers on first Family view load
  useEffect(() => {
    if (!user || hasAutoReconciledRef.current || members.length === 0) return;
    const hasConfiguredIdentifiers = members.some(
      (m) => parseUpiVpaList(m.upi_vpa).length > 0 || Boolean(normalizePhone10(m.phone))
    );
    if (!hasConfiguredIdentifiers) return;
    hasAutoReconciledRef.current = true;
    const t = setTimeout(() => {
      void handleReconcileFamilyUpi(true);
    }, 0);
    return () => clearTimeout(t);
  }, [user, members, handleReconcileFamilyUpi]);

  // Member Operations
  const handleSaveMember = async (e: React.FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    if (!user || submitting) return;
    setSubmitting(true);

    const formData = new FormData(e.currentTarget);
    const name = formData.get("name")?.toString().trim() || "";
    const relationship = formData.get("relationship")?.toString() || "Parent";
    const role = formData.get("role")?.toString() || "member";
    const monthly_allowance = parseFloat(formData.get("monthly_allowance")?.toString() || "0") || 0;
    if (!Number.isFinite(monthly_allowance) || monthly_allowance < 0) {
      showToast("Invalid Allowance", "Monthly allowance must be ₹0 or greater.", "warning");
      setSubmitting(false);
      return;
    }
    const avatar_color = formData.get("avatar_color")?.toString() || "#10B981";
    const phone = formData.get("phone")?.toString().trim() || null;
    const rawUpiInput = formData.get("upi_vpa")?.toString().trim() || "";
    const parsedVpas = parseUpiVpaList(rawUpiInput);
    const upi_vpa = parsedVpas.length > 0 ? parsedVpas.join(", ") : null;

    if (rawUpiInput && parsedVpas.length === 0) {
      showToast(
        "Invalid UPI ID",
        "Enter valid UPI ID(s) like name@okaxis (comma-separated if multiple).",
        "warning"
      );
      setSubmitting(false);
      return;
    }

    // Prevent assigning the exact same UPI VPA to two different family members
    if (parsedVpas.length > 0) {
      const conflictMember = members.find(
        (m) =>
          m.id !== editingMember?.id &&
          parseUpiVpaList(m.upi_vpa).some((v) => parsedVpas.includes(v))
      );
      if (conflictMember) {
        showToast(
          "Duplicate UPI ID",
          `That UPI ID is already assigned to ${conflictMember.name} (${conflictMember.relationship}).`,
          "warning"
        );
        setSubmitting(false);
        return;
      }
    }

    const rawAliases = formData.get("aliases")?.toString().trim() || "";
    const aliases = rawAliases
      ? Array.from(
          new Set(
            rawAliases
              .split(",")
              .map((a) => a.trim())
              .filter(Boolean)
          )
        )
      : [];
    const email = formData.get("email")?.toString().trim() || null;
    const notes = formData.get("notes")?.toString().trim() || null;

    if (!name) {
      showToast("Name Required", "Please enter the family member's full name.", "warning");
      setSubmitting(false);
      return;
    }

    const sameNameExists = members.some(
      (m) => m.id !== editingMember?.id && m.name.trim().toLowerCase() === name.toLowerCase()
    );
    const hasUniqueIdentifier = parsedVpas.length > 0 || Boolean(normalizePhone10(phone));

    try {
      const payload = {
        name,
        relationship,
        role,
        monthly_allowance,
        avatar_color,
        phone,
        email,
        notes,
        upi_vpa,
        aliases,
      };

      if (editingMember) {
        const res = await fetchWithNetworkRetry("/api/v1/family", {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            id: editingMember.id,
            ...payload,
          }),
        });
        const json = await readJsonSafe<{ success?: boolean }>(res);
        if (!res.ok || !json?.success) {
          throw new Error(extractApiErrorMessage(json, "Could not save family member details."));
        }
        showToast("Member Updated", `${name} (${relationship}) has been updated successfully.`, "success");
      } else {
        const res = await fetchWithNetworkRetry("/api/v1/family", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            action: "create_member",
            ...payload,
          }),
        });
        const json = await readJsonSafe<{ success?: boolean }>(res);
        if (!res.ok || !json?.success) {
          throw new Error(extractApiErrorMessage(json, "Could not create family member."));
        }
        showToast("Family Member Added", `${name} (${relationship}) has been added to family tracking.`, "success");
      }
      const wasEditing = Boolean(editingMember);
      setMemberModalOpen(false);
      setEditingMember(null);
      await invalidateCacheKeys([membersKey]);
      await fetchAllData();

      if (sameNameExists && !hasUniqueIdentifier) {
        showToast(
          "Same Name Detected",
          `Multiple members share the name "${name}". Add a unique UPI ID or phone number so UPI transfers go to the right person.`,
          "info"
        );
      } else if (hasUniqueIdentifier || wasEditing) {
        void handleReconcileFamilyUpi(true);
      }
    } catch (err) {
      console.error(err);
      const message =
        err instanceof Error && err.message
          ? err.message
          : "Could not save family member details. Please try again.";
      showToast("Save Failed", message, "error");
    } finally {
      setSubmitting(false);
    }
  };

  // Log Money Sent / Transfer Operation
  const handleLogTransfer = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!user || !transferMemberId || submitting) return;
    const transferMember = members.find((m) => m.id === transferMemberId);
    if (!transferMember) {
      showToast("Select Member", "Please choose a family member.", "warning");
      return;
    }
    const val = parseFloat(transferAmountInput);
    if (!Number.isFinite(val) || val <= 0) {
      showToast("Invalid Amount", "Enter a transfer amount greater than ₹0.", "warning");
      return;
    }

    setSubmitting(true);
    try {
      const effectiveDate = transferDate || getLocalDateString();
      const res = await fetchWithNetworkRetry("/api/v1/family", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "log_transfer",
          member_id: transferMember.id,
          amount: val,
          account_id: transferAccountId || null,
          transfer_date: effectiveDate,
          notes: transferNotes.trim() || null,
        }),
      });
      const json = await readJsonSafe<{ success?: boolean }>(res);
      if (!res.ok || !json?.success) {
        throw new Error(extractApiErrorMessage(json, "Could not record money transfer to family member."));
      }

      showToast(
        "Transfer Recorded",
        `${formatINR(val)} sent to ${transferMember.name} logged successfully.`,
        "success"
      );
      setTransferModalOpen(false);
      const txMonth = effectiveDate.slice(0, 7);
      if (!isAllTime && /^\d{4}-\d{2}$/.test(txMonth) && txMonth !== selectedMonthYear) {
        setSelectedMonthYear(txMonth);
      }
      await invalidateAllFinancialCache(user.id);
      await invalidateCacheKeys([membersKey]);
      await fetchAllData();
    } catch (err) {
      const msg = err instanceof Error ? err.message : "Could not record money transfer.";
      showToast("Transfer Failed", msg, "error");
    } finally {
      setSubmitting(false);
    }
  };

  // Assign an unlinked family expense to a specific family member
  const handleAssignTransfer = async (expenseId: string, memberId: string) => {
    if (!user || !memberId || assigningExpenseId) return;
    setAssigningExpenseId(expenseId);
    try {
      const res = await fetchWithNetworkRetry("/api/v1/family", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "assign_transfer",
          expense_id: expenseId,
          member_id: memberId,
        }),
      });
      const json = await readJsonSafe<{ success?: boolean }>(res);
      if (!res.ok || !json?.success) {
        throw new Error(extractApiErrorMessage(json, "Could not link transfer to member."));
      }
      const member = members.find((m) => m.id === memberId);
      showToast(
        "Transfer Linked",
        `Linked transfer to ${member?.name || "family member"}.`,
        "success"
      );
      await invalidateAllFinancialCache(user.id);
      await invalidateCacheKeys([membersKey]);
      await fetchAllData();
    } catch (err) {
      const msg = err instanceof Error ? err.message : "Could not link transfer.";
      showToast("Link Failed", msg, "error");
    } finally {
      setAssigningExpenseId(null);
    }
  };

  const handleDeleteMember = (id: string, name: string) => {
    setDeleteMemberTarget({ id, name });
  };

  const confirmDeleteMember = async () => {
    if (!user || !deleteMemberTarget || submitting) return;
    const { id, name } = deleteMemberTarget;
    setSubmitting(true);
    try {
      const res = await fetchWithNetworkRetry(`/api/v1/family?id=${encodeURIComponent(id)}&type=member`, {
        method: "DELETE",
      });
      const json = await readJsonSafe<{ success?: boolean }>(res);
      if (!res.ok || !json?.success) {
        throw new Error(extractApiErrorMessage(json, `Could not remove ${name}.`));
      }
      showToast("Member Removed", `${name} has been removed from family tracking.`, "info");
      setDeleteMemberTarget(null);
      await invalidateCacheKeys([membersKey]);
      await fetchAllData();
    } catch (err) {
      console.error(err);
      showToast("Removal Failed", `Could not remove ${name}. Please try again.`, "error");
    } finally {
      setSubmitting(false);
    }
  };

  // Reset Spending Cycle to ₹0
  const handleResetSpending = async () => {
    if (!user || !resetMember || submitting) return;
    setSubmitting(true);

    try {
      const res = await fetchWithNetworkRetry("/api/v1/family", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ id: resetMember.id, current_spending: 0 }),
      });
      const json = await readJsonSafe<{ success?: boolean }>(res);
      if (!res.ok || !json?.success) {
        throw new Error(extractApiErrorMessage(json, "Could not reset family spending cycle."));
      }
      showToast("Cycle Reset", `Monthly spending counter reset to ₹0 for ${resetMember.name}.`, "success");

      setResetModalOpen(false);
      setResetMember(null);
      await invalidateCacheKeys([membersKey]);
      await fetchAllData();
    } catch (err) {
      console.error(err);
      showToast("Reset Failed", "Could not reset family spending cycle.", "error");
    } finally {
      setSubmitting(false);
    }
  };

  // Delete / Reverse Transfer Record from History
  const handleDeleteTransfer = (item: FamilyExpenseItem) => {
    setDeleteTransferTarget(item);
  };

  const confirmDeleteTransfer = async () => {
    if (!user || !deleteTransferTarget || submitting) return;
    const item = deleteTransferTarget;
    const itemAmount = item.amount;
    setSubmitting(true);

    try {
      const matchedMember =
        itemAmount && item.expense_date?.startsWith(currentMonthYear)
          ? members.find((m) => doesExpenseMatchMember(item, m, members))
          : undefined;
      const memberParam = matchedMember ? `&member_id=${encodeURIComponent(matchedMember.id)}` : "";
      const res = await fetchWithNetworkRetry(
        `/api/v1/family?id=${encodeURIComponent(item.id)}&type=transfer${memberParam}`,
        { method: "DELETE" }
      );
      const json = await readJsonSafe<{ success?: boolean }>(res);
      if (!res.ok || !json?.success) {
        throw new Error(extractApiErrorMessage(json, "Could not reverse transfer record."));
      }

      showToast("Transfer Reversed", `${formatINR(itemAmount || 0)} refunded to your account balance.`, "success");
      setDeleteTransferTarget(null);
      await invalidateAllFinancialCache(user.id);
      await invalidateCacheKeys([membersKey]);
      await fetchAllData();
    } catch (err) {
      console.error(err);
      showToast("Reversal Failed", "Could not reverse transfer record.", "error");
    } finally {
      setSubmitting(false);
    }
  };

  // Loading state with Skeletons
  if (loading) {
    return (
      <div className="app-section-scroll flex-1 h-full p-4 sm:p-6 md:p-8 space-y-6 overflow-y-auto">
        <div className="flex items-center justify-between pb-6 border-b border-[var(--app-border)]">
          <div className="space-y-2">
            <Skeleton className="h-7 w-48 rounded-lg" />
            <Skeleton className="h-4 w-72 rounded-md" />
          </div>
          <Skeleton className="h-9 w-32 rounded-xl" />
        </div>
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
          {Array.from({ length: 4 }).map((_, i) => (
            <CardSkeleton key={i} />
          ))}
        </div>
      </div>
    );
  }

  return (
    <div
      className="flex-1 h-full p-3.5 sm:p-6 md:p-8 overflow-y-auto transition-colors select-none"
      style={{ backgroundColor: "var(--app-bg)", color: "var(--app-fg)" }}
    >
      {/* Page Header */}
      <PageHeader
        title="Family Money Tracker"
        description="Track monthly allowances, financial support, and money sent to family members."
        actions={
          <div className="flex flex-wrap items-center gap-2">
            {/* Month Stepper */}
            <div
              className="flex items-center rounded-xl border p-0.5 text-xs font-mono"
              style={{
                borderColor: "var(--app-border)",
                backgroundColor: "var(--app-card)",
              }}
            >
              <button
                type="button"
                onClick={handlePrevMonth}
                disabled={!canGoPrev}
                title={!canGoPrev ? "No earlier transfer records" : "Previous Month"}
                className={`p-1.5 rounded-lg transition-all ${
                  !canGoPrev
                    ? "opacity-25 cursor-not-allowed"
                    : "opacity-70 hover:opacity-100 cursor-pointer"
                }`}
              >
                <ChevronLeft size={14} />
              </button>
              <span className="px-3 font-semibold min-w-[110px] text-center">
                {monthDisplayTitle}
              </span>
              <button
                type="button"
                onClick={handleNextMonth}
                disabled={!canGoNext}
                title={!canGoNext ? "Future months are not yet available" : "Next Month"}
                className={`p-1.5 rounded-lg transition-all ${
                  !canGoNext
                    ? "opacity-25 cursor-not-allowed"
                    : "opacity-70 hover:opacity-100 cursor-pointer"
                }`}
              >
                <ChevronRight size={14} />
              </button>
              {!isCurrentMonth && !isAllTime && (
                <button
                  type="button"
                  onClick={handleResetToCurrentMonth}
                  className="ml-1 px-2 py-1 text-[10px] uppercase font-bold rounded-md border cursor-pointer opacity-70 hover:opacity-100"
                  style={{ borderColor: "var(--app-border-subtle)" }}
                >
                  Today
                </button>
              )}
            </div>

            {/* All Time Toggle */}
            <Button
              variant={isAllTime ? "primary" : "secondary"}
              size="sm"
              onClick={() => setIsAllTime(!isAllTime)}
            >
              All Time
            </Button>

            {members.length > 0 && (
              <Button
                variant="outline"
                size="sm"
                loading={reconcilingUpi}
                icon={reconcilingUpi ? undefined : <RefreshCw size={13} />}
                onClick={() => handleReconcileFamilyUpi(false)}
                title="Scan imported statements & UPI transfers by configured UPI ID and phone"
              >
                Sync UPI
              </Button>
            )}

            {members.length > 0 && (
              <Button
                variant="primary"
                size="sm"
                icon={<Send size={13} />}
                onClick={() => openTransferModal()}
                title="Record money sent to a family member"
              >
                Send Money
              </Button>
            )}

            <Button
              variant={members.length > 0 ? "outline" : "primary"}
              size="sm"
              icon={<UserPlus size={14} />}
              onClick={openAddMemberModal}
            >
              Add Member
            </Button>

          </div>
        }
      />

      {/* 4 KPI Summary Cards */}
      {loading ? (
        <div aria-busy="true" className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4 mb-6">
          <StatCardSkeleton />
          <StatCardSkeleton />
          <StatCardSkeleton />
          <StatCardSkeleton />
        </div>
      ) : (
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4 mb-6">
        <StatCard
          title={isAllTime ? "Annual Commitment" : "Pending Support"}
          value={isAllTime ? formatINR(totalMonthlyAllowance * 12) : formatINR(totalPendingAllowance)}
          subtitle={
            isAllTime
              ? "Projected 12-month commitment"
              : totalMonthlyAllowance <= 0
              ? "Set monthly targets per member"
              : totalPendingAllowance <= 0
              ? "All allowances fulfilled ✓"
              : `${pendingMembersCount} of ${members.length} member${pendingMembersCount !== 1 ? "s" : ""} awaiting support`
          }
          icon={isAllTime ? <Calendar size={16} /> : <Clock size={16} />}
          iconColor={isAllTime ? "sky" : totalMonthlyAllowance > 0 && totalPendingAllowance <= 0 ? "emerald" : "amber"}
        />

        <StatCard
          title={isAllTime ? "All-Time Sent" : `Total Sent (${monthDisplayTitle})`}
          value={formatINR(totalCurrentSpending)}
          subtitle={
            isAllTime
              ? `Transferred across all recorded months`
              : `Transferred across ${activeRecipientsCount} of ${members.length} members`
          }
          icon={<Send size={16} />}
          iconColor="emerald"
        />

        <StatCard
          title="Monthly Support Target"
          value={formatINR(totalMonthlyAllowance)}
          subtitle={
            totalMonthlyAllowance <= 0
              ? "No monthly support targets configured"
              : remainingBudget <= 0
              ? "Target Met ✓"
              : `${overallPercent}% funded • ${formatINR(remainingBudget)} to target`
          }
          icon={<Coins size={16} />}
          iconColor="amber"
          progress={{
            value: Math.min(100, overallPercent),
            color:
              totalMonthlyAllowance > 0 && totalCurrentSpending > totalMonthlyAllowance
                ? "bg-rose-500"
                : totalMonthlyAllowance > 0 && totalCurrentSpending >= totalMonthlyAllowance * 0.8
                ? "bg-amber-400"
                : "bg-emerald-400",
          }}
        />

        <StatCard
          title="Avg Support / Member"
          value={formatINR(avgSpendingPerMember)}
          subtitle={<>Target: <span className="privacy-mask">{formatINR(avgTargetPerMember)}</span>/mo • {activeRecipientsCount} active</>}
          icon={<Wallet size={16} />}
          iconColor="sky"
        />
      </div>
      )}

      {/* Helpful Context Banner when selected month has ₹0 but historical transfers exist */}
      {!loading && !isAllTime && displayedFamilyExpenses.length === 0 && latestActivitySummary && (
        <div
          className="mb-6 p-3.5 rounded-2xl border border-emerald-500/25 bg-emerald-500/10 flex flex-col sm:flex-row sm:items-center justify-between gap-3 text-xs"
        >
          <div className="flex items-start sm:items-center gap-2.5 min-w-0">
            <Calendar size={15} className="text-emerald-400 shrink-0 mt-0.5 sm:mt-0" />
            <span className="text-[var(--app-fg)] leading-relaxed">
              No transfers logged in <strong>{monthDisplayTitle}</strong> yet — your latest family support was{" "}
              <strong className="font-mono text-emerald-400">{formatINR(latestActivitySummary.total)}</strong> in{" "}
              <strong>{latestActivitySummary.displayMonth}</strong> ({latestActivitySummary.allTimeCount} total{" "}
              {latestActivitySummary.allTimeCount === 1 ? "transfer" : "transfers"} across all time:{" "}
              <strong className="font-mono">{formatINR(latestActivitySummary.allTimeTotal)}</strong>).
            </span>
          </div>
          <div className="flex flex-wrap items-center gap-2 shrink-0 self-end sm:self-auto">
            <Button
              variant="outline"
              size="xs"
              onClick={() => {
                setIsAllTime(false);
                setSelectedMonthYear(latestActivitySummary.month);
              }}
            >
              Jump to {latestActivitySummary.displayMonth}
            </Button>
            <Button
              variant="secondary"
              size="xs"
              onClick={() => setIsAllTime(true)}
            >
              View All Time
            </Button>
            {members.length > 0 && (
              <Button
                variant="primary"
                size="xs"
                icon={<Send size={11} />}
                onClick={() => openTransferModal()}
              >
                Send Money
              </Button>
            )}
          </div>
        </div>
      )}

      {/* Row 2: Charts (Line Chart + Donut Chart) */}
      {members.length > 0 && (
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-5 mb-8">
          {/* Left: 6-Month Timeline Trajectory */}
          <Card className="lg:col-span-7 flex flex-col justify-between">
            <InteractiveLineChart
              title="Family Support Trajectory"
              subtitle="6-Month Monthly Outflow & Transfers Trend"
              data={lineChartData}
              color="#10B981"
              gradientId="familySupportGradient"
              formatter={formatINR}
              type="expense"
              emptyMessage="No family transfers recorded in the last 6 months."
              selectedKey={isAllTime ? null : selectedMonthYear}
              onPointSelect={(point) => {
                if (!point.key) return;
                setIsAllTime(false);
                setSelectedMonthYear(point.key);
              }}
            />
          </Card>

          {/* Right: Support Allocation Donut */}
          <Card className="lg:col-span-5 flex flex-col justify-between">
            <div
              className="flex items-center justify-between pb-3 border-b flex-wrap gap-2"
              style={{ borderColor: "var(--app-border-subtle)" }}
            >
              <div className="flex items-center gap-1.5">
                <PieChartIcon size={14} className="text-emerald-400" />
                <h2 className="text-sm font-bold tracking-tight">Support Allocation</h2>
              </div>

              {/* Mode Toggle: Spending vs Allowance */}
              <SegmentedControl
                options={[
                  { value: "spending", label: "Sent" },
                  { value: "allowance", label: "Target" },
                ]}
                value={chartMode}
                onChange={(val) => setChartMode(val as "spending" | "allowance")}
                size="sm"
              />
            </div>

            <div className="pt-4 flex items-center justify-center">
              <InteractiveDonutChart
                title="Member Breakdown"
                totalLabel={
                  chartMode === "spending"
                    ? isAllTime
                      ? "All-Time Sent"
                      : `Sent in ${monthDisplayTitle}`
                    : "Monthly Target"
                }
                totalValue={donutTotal}
                segments={donutSegments}
                formatter={formatINR}
                emptyMessage="No spending recorded yet"
                emptySubMessage="Switch to 'Target' view or record transfers to populate."
                size={160}
                strokeWidth={14}
              />
            </div>
          </Card>
        </div>
      )}

      {/* Family Data Tabs (Members vs History) */}
      <div className="space-y-4">
        <div
          className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 pb-3 border-b"
          style={{ borderColor: "var(--app-border)" }}
        >
          {/* Left: Tab Switcher */}
          <SegmentedControl
            options={[
              {
                value: "members",
                label: (
                  <span className="flex items-center gap-1.5">
                    <Users size={13} />
                    <span>Family Members</span>
                    <Badge variant="neutral" className="ml-1">
                      {members.length}
                    </Badge>
                  </span>
                ),
              },
              {
                value: "history",
                label: (
                  <span className="flex items-center gap-1.5">
                    <History size={13} />
                    <span>Transfer History</span>
                    <Badge variant="neutral" className="ml-1">
                      {displayedFamilyExpenses.length}
                    </Badge>
                  </span>
                ),
              },
            ]}
            value={activeTab}
            onChange={(val) => setActiveTab(val as "members" | "history")}
          />

          {/* Right Controls Header */}
          <div className="flex items-center gap-2.5 flex-wrap self-end sm:self-auto">
            {activeTab === "members" ? (
              <>
                {members.length > 0 && (
                  <SegmentedControl
                    ariaLabel="Family members view mode"
                    options={[
                      { value: "grid", label: <LayoutGrid size={13} />, ariaLabel: "Grid view", title: "Grid view" },
                      { value: "table", label: <List size={13} />, ariaLabel: "Table view", title: "Table view" },
                    ]}
                    value={viewMode}
                    onChange={(val) => setViewMode(val as "grid" | "table")}
                    size="sm"
                  />
                )}
                <Badge variant="outline" className="font-mono">
                  {members.length} Members • {isAllTime ? "All Time" : monthDisplayTitle}
                </Badge>
              </>
            ) : (
              <>
                {members.length > 0 && (
                  <select
                    aria-label="Filter transfers by family member"
                    value={historyMemberFilter}
                    onChange={(e) => setHistoryMemberFilter(e.target.value)}
                    className="px-2.5 py-1.5 rounded-lg border text-xs bg-[var(--app-card)] text-[var(--app-fg)] focus:outline-none focus:border-emerald-500/50"
                    style={{ borderColor: "var(--app-border)" }}
                  >
                    <option value="ALL">All Members</option>
                    {members.map((m) => (
                      <option key={m.id} value={m.id}>
                        {m.name} ({m.relationship})
                      </option>
                    ))}
                    {unassignedFamilyExpenses.length > 0 && (
                      <option value="UNASSIGNED">Unassigned ({unassignedFamilyExpenses.length})</option>
                    )}
                  </select>
                )}
                <Badge variant="outline" className="font-mono">
                  {filteredFamilyHistory.length} Transfers • {isAllTime ? "All Time" : monthDisplayTitle}
                </Badge>
              </>
            )}
          </div>
        </div>

        {/* Tab 1: Members (Grid or Table) */}
        {activeTab === "members" && (
          <div className="space-y-4 animate-in fade-in duration-200">
            {members.length > 0 && unassignedSpending > 0 && (
              <div
                className="p-3.5 rounded-2xl border border-amber-500/25 bg-amber-500/10 flex flex-col sm:flex-row sm:items-center justify-between gap-2.5 text-xs"
              >
                <div className="flex items-start sm:items-center gap-2.5 min-w-0">
                  <AlertTriangle size={15} className="text-amber-400 shrink-0 mt-0.5 sm:mt-0" />
                  <span className="text-[var(--app-fg)]">
                    <strong className="font-mono">{formatINR(unassignedSpending)}</strong> across{" "}
                    {unassignedFamilyExpenses.length} family transfer
                    {unassignedFamilyExpenses.length === 1 ? "" : "s"} isn&apos;t linked to a member card yet (add a UPI ID/alias or inspect in Transfer History).
                  </span>
                </div>
                <Button
                  variant="outline"
                  size="xs"
                  onClick={() => setActiveTab("history")}
                  className="shrink-0 self-end sm:self-auto"
                >
                  View History
                </Button>
              </div>
            )}

            {members.length === 0 ? (
              <EmptyState
                icon={<Users size={28} className="text-emerald-400" />}
                title="No Family Members Tracked Yet"
                description="Add family members with their UPI ID, phone number, or bank aliases to automatically track regular financial support, allowances, and transfers sent to them."
                action={
                  <Button
                    variant="primary"
                    size="md"
                    icon={<UserPlus size={15} />}
                    onClick={openAddMemberModal}
                  >
                    Add First Member
                  </Button>
                }
              />
            ) : viewMode === "grid" ? (
              /* GRID / CARDS VIEW */
              <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4 sm:gap-5">
                {members.map((member) => {
                  const cleanName = member.name.replace(/[\(\)\[\]\{\}\.,_-]/g, " ").trim();
                  const initials =
                    cleanName
                      .split(/\s+/)
                      .filter(Boolean)
                      .map((p) => p[0])
                      .join("")
                      .slice(0, 2)
                      .toUpperCase() || member.name.slice(0, 2).toUpperCase();

                  const displayName = member.name.replace(/\s*\([^)]*\)/g, "").trim() || member.name;
                  const relBadge = getRelationshipBadgeVariant(member.relationship);

                  const allowance = Number(member.monthly_allowance) || 0;
                  const spending = getMemberSpendingForMonth(member);
                  const remaining = allowance - spending;
                  const percentSpent = allowance > 0 ? Math.round((spending / allowance) * 100) : 0;

                  return (
                    <div
                      key={member.id}
                      className="group relative flex flex-col justify-between rounded-2xl border transition-all duration-200 p-5 sm:p-6 shadow-xs hover:shadow-md hover:border-[var(--app-border-hover)]"
                      style={{
                        backgroundColor: "var(--app-card)",
                        borderColor: "var(--app-border)",
                      }}
                    >
                      <div className="relative space-y-4">
                        {/* Member Header */}
                        <div className="flex items-start justify-between gap-3">
                          <div className="flex items-center gap-3.5 min-w-0">
                            <div
                              className="w-11 h-11 rounded-2xl flex items-center justify-center font-bold font-mono text-sm text-white flex-shrink-0"
                              style={{
                                backgroundColor: member.avatar_color || "#10B981",
                              }}
                            >
                              {initials}
                            </div>
                            <div className="min-w-0">
                              <h2
                                className="text-base sm:text-lg font-bold tracking-tight truncate capitalize text-[var(--app-fg)]"
                                title={member.name}
                              >
                                {displayName}
                              </h2>
                              <div className="flex items-center gap-2 mt-1 flex-wrap">
                                <Badge variant={relBadge.variant} dot size="xs">
                                  {relBadge.label}
                                </Badge>
                                {duplicateNameIds.has(member.id) && (
                                  <span
                                    title="Multiple family members share this name. Add a unique UPI ID or phone number for accurate auto-tracking."
                                    className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-md text-[9px] font-mono font-bold bg-amber-500/15 text-amber-400 border border-amber-500/25"
                                  >
                                    <AlertTriangle size={9} />
                                    Add UPI ID
                                  </span>
                                )}
                              </div>
                            </div>
                          </div>

                          {/* Header Action: Discreet Edit */}
                          <div className="flex items-center gap-1 flex-shrink-0">
                            <button
                              type="button"
                              title="Edit Member"
                              onClick={() => {
                                setEditingMember(member);
                                setMemberModalOpen(true);
                              }}
                              className="w-8 h-8 rounded-xl flex items-center justify-center text-[var(--app-fg-subtle)] hover:text-[var(--app-fg)] hover:bg-white/[0.08] border border-[var(--app-border-subtle)] transition-all cursor-pointer"
                            >
                              <Pencil size={13} />
                            </button>
                          </div>
                        </div>

                        {/* Financial Box */}
                        <div
                          className="p-4 rounded-2xl border space-y-3.5 transition-colors"
                          style={{
                            backgroundColor: "var(--app-card-subtle)",
                            borderColor: "var(--app-border-subtle)",
                          }}
                        >
                          <div className="flex items-end justify-between gap-2">
                            <div>
                              <span className="text-[10px] font-mono font-semibold uppercase tracking-wider text-[var(--app-fg-subtle)] flex items-center gap-1.5">
                                <span className="w-1.5 h-1.5 rounded-full bg-emerald-500" />
                                {isAllTime ? "Total Sent" : `Sent in ${monthDisplayTitle}`}
                              </span>
                              <div className="text-2xl sm:text-3xl font-black font-mono tracking-tight text-emerald-400 mt-1 tabular-nums">
                                {formatINR(spending)}
                              </div>
                            </div>

                            <div className="text-right">
                              <span className="text-[10px] font-mono font-semibold uppercase tracking-wider text-[var(--app-fg-subtle)] block">
                                Target Support
                              </span>
                              <div className="text-sm sm:text-base font-bold font-mono tracking-tight text-[var(--app-fg)] opacity-90 mt-1 tabular-nums">
                                {allowance > 0 ? formatINR(allowance) : "None"}
                              </div>
                            </div>
                          </div>

                          {/* Progress Bar */}
                          <div className="w-full h-2 rounded-full overflow-hidden bg-[var(--app-track-bg)] ring-1 ring-[var(--app-border-subtle)] p-[1px]">
                            <div
                              className="h-full rounded-full transition-all duration-500"
                              style={{
                                width: `${allowance > 0 ? Math.min(100, percentSpent) : 0}%`,
                                background:
                                  allowance > 0 && spending >= allowance
                                    ? "linear-gradient(90deg, #10b981, #34d399)"
                                    : percentSpent >= 75
                                    ? "linear-gradient(90deg, #10b981, #059669)"
                                    : `linear-gradient(90deg, ${member.avatar_color || "#3b82f6"}, #10b981)`,
                                boxShadow:
                                  allowance > 0 && spending >= allowance
                                    ? "0 0 10px rgba(16, 185, 129, 0.4)"
                                    : "none",
                              }}
                            />
                          </div>

                          {/* Status & Progress Info (Clean, Non-Redundant) */}
                          <div className="flex items-center justify-between text-xs pt-0.5">
                            {allowance === 0 ? (
                              <>
                                <span className="text-[11px] font-mono text-[var(--app-fg-subtle)]">
                                  Flexible Support
                                </span>
                                <span className="text-[11px] font-mono text-[var(--app-fg-subtle)]">
                                  No target cap
                                </span>
                              </>
                            ) : spending >= allowance ? (
                              <>
                                <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md text-[10px] font-mono font-bold bg-emerald-500/15 text-emerald-400 border border-emerald-500/25">
                                  <CheckCircle2 size={11} className="text-emerald-400" />
                                  Target Met
                                </span>
                                <span className="font-mono text-[11px] font-semibold text-[var(--app-fg-subtle)]">
                                  {spending > allowance
                                    ? `+${formatINR(spending - allowance)} above target (${percentSpent}%)`
                                    : "100% fulfilled"}
                                </span>
                              </>
                            ) : (
                              <>
                                <span className="font-mono text-[11px] text-[var(--app-fg-subtle)]">
                                  {percentSpent}% fulfilled
                                </span>
                                <span className="font-mono text-[11px] font-bold text-amber-400">
                                  {formatINR(remaining)} Left
                                </span>
                              </>
                            )}
                          </div>
                        </div>

                        {/* Notes (Minimal & Clean, No Heavy Box) */}
                        {member.notes && (
                          <div
                            className="px-1 flex items-center gap-2 text-xs text-[var(--app-fg-subtle)]"
                            title={member.notes}
                          >
                            <FileText size={12} className="text-sky-400/80 flex-shrink-0" />
                            <span className="text-[11px] italic truncate opacity-85">
                              &ldquo;{member.notes}&rdquo;
                            </span>
                          </div>
                        )}

                        {/* Contact & UPI Chips */}
                        {(member.phone || member.email || member.upi_vpa) ? (
                          <div className="flex flex-wrap items-center gap-2 pt-0.5">
                            {parseUpiVpaList(member.upi_vpa).map((vpa) => (
                              <span
                                key={vpa}
                                title="Linked UPI ID for automatic family transfer detection"
                                className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg border text-[10px] font-mono opacity-85"
                                style={{
                                  borderColor: "rgba(16, 185, 129, 0.28)",
                                  backgroundColor: "rgba(16, 185, 129, 0.08)",
                                }}
                              >
                                <span className="text-emerald-400 font-bold">UPI</span>
                                <span className="truncate max-w-[160px]">{vpa}</span>
                              </span>
                            ))}
                            {member.phone && (
                              <a
                                href={`tel:${member.phone.replace(/[^\d+]/g, "")}`}
                                className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg border text-[10px] font-mono opacity-80 hover:opacity-100 hover:border-emerald-500/40 transition-colors"
                                style={{
                                  borderColor: "var(--app-border-subtle)",
                                  backgroundColor: "var(--app-card-subtle)",
                                }}
                              >
                                <Phone size={10} className="text-emerald-400" />
                                <span>{member.phone}</span>
                              </a>
                            )}
                            {member.email && (
                              <a
                                href={`mailto:${member.email}`}
                                className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg border text-[10px] font-mono opacity-80 hover:opacity-100 hover:border-sky-500/40 transition-colors"
                                style={{
                                  borderColor: "var(--app-border-subtle)",
                                  backgroundColor: "var(--app-card-subtle)",
                                }}
                              >
                                <Mail size={10} className="text-sky-400" />
                                <span>{member.email}</span>
                              </a>
                            )}
                          </div>
                        ) : (
                          <button
                            type="button"
                            onClick={() => {
                              setEditingMember(member);
                              setMemberModalOpen(true);
                            }}
                            className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg border border-dashed text-[10px] font-mono text-[var(--app-fg-subtle)] hover:text-emerald-400 hover:border-emerald-500/40 transition-colors cursor-pointer"
                            style={{ borderColor: "var(--app-border-subtle)" }}
                          >
                            <Phone size={10} />
                            <span>Add UPI ID / phone for auto-tracking</span>
                          </button>
                        )}

                        {(() => {
                          if (isAllTime || spending > 0) return null;
                          const lastActivity = getMemberLastActivity(member);
                          if (!lastActivity) return null;
                          return (
                            <button
                              type="button"
                              onClick={() => {
                                if (lastActivity.month) {
                                  setIsAllTime(false);
                                  setSelectedMonthYear(lastActivity.month);
                                } else {
                                  setIsAllTime(true);
                                }
                              }}
                              className="w-full text-left px-2.5 py-1.5 rounded-lg border text-[11px] font-mono text-[var(--app-fg-subtle)] hover:text-[var(--app-fg)] hover:border-emerald-500/35 transition-colors flex items-center justify-between gap-2 cursor-pointer"
                              style={{
                                borderColor: "var(--app-border-subtle)",
                                backgroundColor: "var(--app-card-subtle)",
                              }}
                            >
                              <span>
                                Last sent: <strong className="text-emerald-400">{formatINR(lastActivity.latestAmount)}</strong> ({formatMonthDisplay(lastActivity.month)})
                              </span>
                              <span className="text-[10px] opacity-75">All-time {formatINR(lastActivity.allTimeTotal)} →</span>
                            </button>
                          );
                        })()}
                      </div>

                      {/* Card Footer: Send Money & History */}
                      <div
                        className="relative z-10 pt-4 mt-4 border-t flex items-center gap-2"
                        style={{ borderColor: "var(--app-border-subtle)" }}
                      >
                        <Button
                          variant="primary"
                          size="sm"
                          className="flex-1"
                          icon={<Send size={13} />}
                          onClick={() => openTransferModal(member)}
                        >
                          Send Money
                        </Button>
                        <Button
                          variant="outline"
                          size="sm"
                          icon={<History size={13} />}
                          onClick={() => {
                            setHistoryMemberFilter(member.id);
                            setActiveTab("history");
                          }}
                          title={`View transfers to ${displayName}`}
                        >
                          History
                        </Button>
                      </div>

                    </div>
                  );
                })}
              </div>
            ) : (
              /* TABULAR VIEW FOR FAMILY MEMBERS */
              <div
                className="rounded-2xl border overflow-hidden shadow-sm transition-colors"
                style={{
                  backgroundColor: "var(--app-card)",
                  borderColor: "var(--app-border)",
                  color: "var(--app-fg)",
                }}
              >
                <div className="overflow-x-auto">
                  <table className="w-full text-left text-xs border-collapse">
                    <thead>
                      <tr
                        className="border-b text-[11px] font-bold uppercase tracking-wider select-none font-mono opacity-60"
                        style={{
                          borderColor: "var(--app-border)",
                          backgroundColor: "var(--app-bg)",
                          color: "var(--app-fg)",
                        }}
                      >
                        <th className="py-3.5 px-4 font-semibold">Member</th>
                        <th className="py-3.5 px-4 font-semibold">Relationship</th>
                        <th className="py-3.5 px-4 font-semibold text-right">Target Support</th>
                        <th className="py-3.5 px-4 font-semibold text-right">Sent This Month</th>
                        <th className="py-3.5 px-4 font-semibold text-right">Remaining</th>
                        <th className="py-3.5 px-4 font-semibold">Progress</th>
                        <th className="py-3.5 px-4 font-semibold">Details / Notes</th>
                        <th className="py-3.5 px-4 font-semibold text-center">Actions</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y" style={{ borderColor: "var(--app-border-subtle)" }}>
                      {members.map((member) => {
                        const cleanName = member.name.replace(/[\(\)\[\]\{\}\.,_-]/g, " ").trim();
                        const initials =
                          cleanName
                            .split(/\s+/)
                            .filter(Boolean)
                            .map((p) => p[0])
                            .join("")
                            .slice(0, 2)
                            .toUpperCase() || member.name.slice(0, 2).toUpperCase();
                        const displayName = member.name.replace(/\s*\([^)]*\)/g, "").trim() || member.name;
                        const relBadge = getRelationshipBadgeVariant(member.relationship);
                        const allowance = Number(member.monthly_allowance) || 0;
                        const spending = getMemberSpendingForMonth(member);
                        const remaining = allowance - spending;
                        const percentSpent = allowance > 0 ? Math.round((spending / allowance) * 100) : 0;

                        return (
                          <tr
                            key={member.id}
                            className="group transition-colors hover:bg-[var(--app-card-hover)]"
                          >
                            <td className="py-3 px-4">
                              <div className="flex items-center gap-3">
                                <div
                                  className="w-9 h-9 rounded-xl flex items-center justify-center font-bold text-xs text-white shadow-xs flex-shrink-0"
                                  style={{
                                    backgroundColor: member.avatar_color || "#10B981",
                                  }}
                                >
                                  {initials}
                                </div>
                                <div className="min-w-0">
                                  <div className="font-bold text-sm tracking-tight truncate capitalize">
                                    {displayName}
                                  </div>
                                  {member.phone ? (
                                    <a
                                      href={`tel:${member.phone.replace(/[^\d+]/g, "")}`}
                                      className="block text-[11px] font-mono opacity-65 hover:opacity-100 hover:text-emerald-400 truncate transition-colors"
                                    >
                                      {member.phone}
                                    </a>
                                  ) : member.email ? (
                                    <a
                                      href={`mailto:${member.email}`}
                                      className="block text-[11px] font-mono opacity-65 hover:opacity-100 hover:text-sky-400 truncate transition-colors"
                                    >
                                      {member.email}
                                    </a>
                                  ) : null}
                                </div>
                              </div>
                            </td>

                            <td className="py-3 px-4">
                              <div className="flex items-center gap-1.5 flex-wrap">
                                <Badge variant={relBadge.variant} dot>
                                  {relBadge.label}
                                </Badge>
                                <Badge variant="neutral" size="xs">
                                  {(member.role || "member").toUpperCase()}
                                </Badge>
                              </div>
                            </td>

                            <td className="py-3 px-4 text-right font-mono font-semibold">
                              {allowance > 0 ? formatINR(allowance) : <span className="opacity-40">Flexible</span>}
                            </td>

                            <td className="py-3 px-4 text-right font-mono font-bold text-emerald-400">
                              {formatINR(spending)}
                            </td>

                            <td className="py-3 px-4 text-right font-mono text-[11px]">
                              {allowance === 0 ? (
                                <span className="opacity-40">-</span>
                              ) : remaining <= 0 ? (
                                <span className="font-bold text-emerald-400">Target Met ✓</span>
                              ) : (
                                <span className="font-bold text-amber-400">{formatINR(remaining)}</span>
                              )}
                            </td>

                            <td className="py-3 px-4">
                              <div className="w-28 space-y-1">
                                <div className="flex items-center justify-between text-[10px] font-mono opacity-60">
                                  <span>{percentSpent}%</span>
                                </div>
                                <div className="w-full h-1.5 rounded-full overflow-hidden bg-[var(--app-track-bg)]">
                                  <div
                                    className="h-full rounded-full transition-all"
                                    style={{
                                      width: `${Math.min(100, percentSpent)}%`,
                                      backgroundColor:
                                        spending > allowance && allowance > 0
                                          ? "var(--app-loss)"
                                          : percentSpent >= 80
                                          ? "#10B981"
                                          : member.avatar_color || "#3B82F6",
                                    }}
                                  />
                                </div>
                              </div>
                            </td>

                            <td className="py-3 px-4 max-w-[180px] truncate text-xs opacity-70">
                              {member.notes || <span className="opacity-30">-</span>}
                            </td>

                            <td className="py-3 px-4 text-center">
                              <div className="flex items-center justify-center gap-1.5">
                                <Button
                                  variant="ghost"
                                  size="icon-sm"
                                  title="Send Money"
                                  className="text-emerald-400 hover:bg-emerald-500/10"
                                  icon={<Send size={12} />}
                                  onClick={() => openTransferModal(member)}
                                />
                                <Button
                                  variant="ghost"
                                  size="icon-sm"
                                  title="Edit Member"
                                  icon={<Pencil size={12} />}
                                  onClick={() => {
                                    setEditingMember(member);
                                    setMemberModalOpen(true);
                                  }}
                                />
                                <Button
                                  variant="ghost"
                                  size="icon-sm"
                                  title="Reset spending cycle"
                                  icon={<RotateCcw size={12} />}
                                  onClick={() => {
                                    setResetMember(member);
                                    setResetModalOpen(true);
                                  }}
                                />
                                <Button
                                  variant="ghost"
                                  size="icon-sm"
                                  title="Remove Member"
                                  className="text-rose-600 hover:text-rose-700 dark:text-rose-400 dark:hover:text-rose-300 hover:bg-rose-500/10"
                                  icon={<Trash2 size={12} />}
                                  onClick={() => handleDeleteMember(member.id, member.name)}
                                />
                              </div>
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              </div>
            )}
          </div>
        )}

        {/* Tab 2: Transfer History */}
        {activeTab === "history" && (
          <div className="space-y-4 animate-in fade-in duration-200">
            {/* History Mini KPI Summary */}
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
              <StatCard
                title="Total Support Outflow"
                value={formatINR(historyStats.totalSent)}
                subtitle="Aggregated transfer volume"
                icon={<Send size={14} />}
                iconColor="emerald"
              />

              <StatCard
                title="Transfers Recorded"
                value={`${historyStats.count} Transactions`}
                subtitle="Reconciled ledger vouchers"
                icon={<FileText size={14} />}
                iconColor="sky"
              />

              <StatCard
                title="Average Transfer"
                value={formatINR(historyStats.avg)}
                subtitle="Mean outflow per transaction"
                icon={<Coins size={14} />}
                iconColor="amber"
              />
            </div>

            {/* Transfer History Table */}
            {filteredFamilyHistory.length === 0 ? (
              <EmptyState
                icon={<History size={24} className="text-muted-foreground" />}
                title="No Transfer History Found"
                description={
                  !isAllTime && latestActivitySummary
                    ? `No family support transfers recorded for ${monthDisplayTitle}. Latest activity: ${formatINR(latestActivitySummary.total)} in ${latestActivitySummary.displayMonth}.`
                    : `No family support transfers recorded for ${isAllTime ? "all time" : monthDisplayTitle}.`
                }
                action={
                  <div className="flex flex-wrap items-center justify-center gap-2">
                    {!isAllTime && latestActivitySummary && (
                      <Button
                        variant="outline"
                        size="sm"
                        onClick={() => {
                          setIsAllTime(false);
                          setSelectedMonthYear(latestActivitySummary.month);
                        }}
                      >
                        Jump to {latestActivitySummary.displayMonth}
                      </Button>
                    )}
                    {!isAllTime && familyExpenses.length > 0 && (
                      <Button
                        variant="secondary"
                        size="sm"
                        onClick={() => setIsAllTime(true)}
                      >
                        View All Time
                      </Button>
                    )}
                    {historyMemberFilter !== "ALL" && (
                      <Button
                        variant="outline"
                        size="sm"
                        onClick={() => setHistoryMemberFilter("ALL")}
                      >
                        Show All Members
                      </Button>
                    )}
                    {members.length > 0 && (
                      <Button
                        variant="primary"
                        size="sm"
                        icon={<Send size={13} />}
                        onClick={() => {
                          const targetMember =
                            historyMemberFilter !== "ALL" && historyMemberFilter !== "UNASSIGNED"
                              ? members.find((m) => m.id === historyMemberFilter)
                              : undefined;
                          openTransferModal(targetMember);
                        }}
                      >
                        Send Money Now
                      </Button>
                    )}
                  </div>
                }
              />
            ) : (
              <div
                className="rounded-2xl border overflow-hidden shadow-sm transition-colors"
                style={{
                  backgroundColor: "var(--app-card)",
                  borderColor: "var(--app-border)",
                  color: "var(--app-fg)",
                }}
              >
                <div className="overflow-x-auto">
                  <table className="w-full text-left text-xs border-collapse">
                    <thead>
                      <tr
                        className="border-b text-[11px] font-bold uppercase tracking-wider select-none font-mono opacity-60"
                        style={{
                          borderColor: "var(--app-border)",
                          backgroundColor: "var(--app-bg)",
                          color: "var(--app-fg)",
                        }}
                      >
                        <th className="py-3.5 px-4 font-semibold">Date</th>
                        <th className="py-3.5 px-4 font-semibold">Recipient Member</th>
                        <th className="py-3.5 px-4 font-semibold">Payment Source</th>
                        <th className="py-3.5 px-4 font-semibold">Purpose / Memo</th>
                        <th className="py-3.5 px-4 font-semibold">Category</th>
                        <th className="py-3.5 px-4 font-semibold text-right">Amount Sent</th>
                        <th className="py-3.5 px-4 font-semibold text-center">Action</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y" style={{ borderColor: "var(--app-border-subtle)" }}>
                      {filteredFamilyHistory.map((item) => {
                        const matchedMember = members.find((m) => doesExpenseMatchMember(item, m, members));

                        const cleanName = (matchedMember?.name || item.title || "Family Member")
                          .replace(/^Money sent to\s*/i, "")
                          .replace(/[\(\)\[\]\{\}\.,_-]/g, " ")
                          .trim();

                        const initials =
                          cleanName
                            .split(/\s+/)
                            .filter(Boolean)
                            .map((p) => p[0])
                            .join("")
                            .slice(0, 2)
                            .toUpperCase() || "FM";

                        const recipientName =
                          matchedMember?.name ||
                          item.title?.replace(/^Money sent to\s*/i, "") ||
                          "Family Support";

                        const relBadge = matchedMember ? getRelationshipBadgeVariant(matchedMember.relationship) : null;
                        const account = accounts.find((a) => a.id === item.account_id);
                        const relDateTag = getRelativeDateTag(item.expense_date);

                        return (
                          <tr
                            key={item.id}
                            className="group transition-colors hover:bg-[var(--app-card-hover)]"
                          >
                            <td className="py-3.5 px-4 whitespace-nowrap">
                              <div className="font-mono text-xs font-semibold">
                                {formatHistoryDate(item.expense_date)}
                              </div>
                              {relDateTag && (
                                <span
                                  className="inline-block mt-0.5 text-[9px] font-mono px-1.5 py-0.2 rounded border opacity-60"
                                  style={{ borderColor: "var(--app-border-subtle)" }}
                                >
                                  {relDateTag}
                                </span>
                              )}
                            </td>

                            <td className="py-3.5 px-4">
                              <div className="flex items-center gap-3">
                                <div
                                  className="w-8 h-8 rounded-xl flex items-center justify-center font-bold text-xs text-white shadow-xs flex-shrink-0"
                                  style={{
                                    backgroundColor: matchedMember?.avatar_color || "#10B981",
                                  }}
                                >
                                  {initials}
                                </div>
                                <div className="min-w-0">
                                  <div className="font-bold text-sm tracking-tight truncate capitalize">
                                    {recipientName}
                                  </div>
                                  {relBadge ? (
                                    <div className="mt-0.5">
                                      <Badge variant={relBadge.variant}>
                                        {relBadge.label}
                                      </Badge>
                                    </div>
                                  ) : members.length > 0 ? (
                                    <div className="mt-1">
                                      <select
                                        aria-label="Link transfer to family member"
                                        disabled={assigningExpenseId === item.id}
                                        value=""
                                        onChange={(e) => {
                                          const mId = e.target.value;
                                          if (mId) void handleAssignTransfer(item.id, mId);
                                        }}
                                        className="px-2 py-0.5 rounded-md border text-[10px] font-mono bg-amber-500/10 border-amber-500/30 text-amber-300 cursor-pointer focus:outline-none"
                                      >
                                        <option value="">
                                          {assigningExpenseId === item.id ? "Linking..." : "Link to member..."}
                                        </option>
                                        {members.map((m) => (
                                          <option key={m.id} value={m.id} className="bg-[var(--app-card)] text-[var(--app-fg)]">
                                            {m.name} ({m.relationship})
                                          </option>
                                        ))}
                                      </select>
                                    </div>
                                  ) : null}
                                </div>
                              </div>
                            </td>

                            <td className="py-3.5 px-4 whitespace-nowrap">
                              <div className="flex items-center gap-2">
                                <BankLogo name={account?.name || "Cash in Hand"} size={20} />
                                <div>
                                  <div className="font-semibold text-xs truncate max-w-[150px]">
                                    {account?.name || "Direct / Cash"}
                                  </div>
                                  <div className="text-[10px] font-mono opacity-50 uppercase">
                                    {account?.type || "Cash"}
                                  </div>
                                </div>
                              </div>
                            </td>

                            <td className="py-3.5 px-4 max-w-[220px]">
                              <p className="text-xs truncate font-sans" title={item.notes || item.title || ""}>
                                {item.notes || item.title || "Family support transfer"}
                              </p>
                            </td>

                            <td className="py-3.5 px-4 whitespace-nowrap">
                              <Badge variant="warning" dot>
                                Family & Child Care
                              </Badge>
                            </td>

                            <td className="py-3.5 px-4 text-right whitespace-nowrap">
                              <span className="font-mono font-bold text-sm text-emerald-400">
                                {formatINR(item.amount)}
                              </span>
                            </td>

                            <td className="py-3.5 px-4 text-center whitespace-nowrap">
                              <Button
                                variant="ghost"
                                size="icon-sm"
                                title="Reverse transfer record"
                                className="text-rose-600 hover:text-rose-700 dark:text-rose-400 dark:hover:text-rose-300 hover:bg-rose-500/10"
                                icon={<Trash2 size={12} />}
                                onClick={() => handleDeleteTransfer(item)}
                              />
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              </div>
            )}
          </div>
        )}
      </div>

      {/* MODAL 1: ADD / EDIT FAMILY MEMBER */}
      <Modal
        isOpen={memberModalOpen}
        onClose={() => {
          if (!submitting) {
            setMemberModalOpen(false);
            setEditingMember(null);
          }
        }}
        title={editingMember ? "Edit Family Member" : "Add Family Member"}
        size="lg"
        footer={
          <div className="flex items-center justify-between gap-2">
            {editingMember ? (
              <Button
                type="button"
                variant="ghost"
                size="xs"
                className="text-rose-600 hover:text-rose-700 dark:text-rose-400 dark:hover:text-rose-300 hover:bg-rose-500/10"
                icon={<Trash2 size={12} />}
                onClick={() => {
                  const toDelete = editingMember;
                  setMemberModalOpen(false);
                  handleDeleteMember(toDelete.id, toDelete.name);
                }}
              >
                Delete Member
              </Button>
            ) : (
              <div />
            )}
            <div className="flex items-center gap-2">
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => setMemberModalOpen(false)}
              >
                Cancel
              </Button>
              <Button
                type="submit"
                form="family-member-form"
                variant="primary"
                size="sm"
                loading={submitting}
              >
                {editingMember ? "Save Member" : "Add Member"}
              </Button>
            </div>
          </div>
        }
      >
        <form id="family-member-form" key={editingMember?.id ?? "new"} onSubmit={handleSaveMember} className="space-y-3">
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5">
            <Input
              label="Full Name *"
              name="name"
              required
              placeholder="e.g. Mom, Dad, Aarav"
              defaultValue={editingMember?.name || ""}
            />

            <Select
              label="Relationship"
              name="relationship"
              defaultValue={editingMember?.relationship || "Parent"}
              options={RELATIONSHIPS.map((rel) => ({ value: rel, label: rel }))}
            />

            <Select
              label="Household Role"
              name="role"
              defaultValue={editingMember?.role || "member"}
              options={[
                { value: "admin", label: "Admin (Full Control)" },
                { value: "member", label: "Member (Standard)" },
                { value: "dependent", label: "Dependent (Allowance)" },
                { value: "viewer", label: "Viewer (Read-Only)" },
              ]}
            />
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5">
            <Input
              label="Monthly Allowance (₹)"
              type="number"
              name="monthly_allowance"
              step="100"
              min="0"
              placeholder="0"
              defaultValue={editingMember?.monthly_allowance || ""}
              leftIcon={<span className="font-mono text-xs">₹</span>}
            />

            <Input
              label="Phone / UPI Number"
              type="tel"
              name="phone"
              placeholder="+91 98765 43210"
              defaultValue={editingMember?.phone || ""}
              leftIcon={<Phone size={12} />}
            />

            <Input
              label="Email Address"
              type="email"
              name="email"
              placeholder="parent@example.com"
              defaultValue={editingMember?.email || ""}
              leftIcon={<Mail size={12} />}
            />
          </div>

          <OptionalFormSection
            key={editingMember?.id ?? (memberModalOpen ? "create-member" : "closed-member")}
            title="UPI Auto-Detection, Aliases & Avatar (Optional)"
            summary="UPI IDs, bank aliases, notes, avatar color"
            keepMounted
            defaultOpen={Boolean(
              editingMember &&
                (editingMember.upi_vpa ||
                  (Array.isArray(editingMember.aliases) && editingMember.aliases.length > 0) ||
                  editingMember.notes)
            )}
          >
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
              <Input
                label="UPI ID(s) for Auto-Detection"
                type="text"
                name="upi_vpa"
                placeholder="e.g. mom@okaxis, 9876543210@ybl"
                defaultValue={editingMember?.upi_vpa || ""}
              />

              <Input
                label="Bank Name Aliases (comma-separated)"
                type="text"
                name="aliases"
                placeholder="e.g. Sunita Devi, Amma"
                defaultValue={Array.isArray(editingMember?.aliases) ? editingMember.aliases.join(", ") : ""}
              />
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5 items-end">
              <Input
                label="Member Notes"
                type="text"
                name="notes"
                placeholder="Allowance schedule, medical coverage info..."
                defaultValue={editingMember?.notes || ""}
              />

              <div className="flex items-center justify-between gap-2 px-3 py-2 rounded-xl border border-[var(--app-border-subtle)] bg-[var(--app-bg)]">
                <span className="text-[11px] font-semibold text-[var(--app-muted)] select-none">
                  Avatar Color
                </span>
                <div className="flex items-center gap-1.5 flex-wrap">
                  {AVATAR_COLORS.map((col) => (
                    <label key={col} className="relative cursor-pointer">
                      <input
                        type="radio"
                        name="avatar_color"
                        value={col}
                        defaultChecked={(editingMember?.avatar_color || "#10B981") === col}
                        className="peer sr-only"
                      />
                      <div
                        className="w-5 h-5 rounded-full border peer-checked:ring-2 peer-checked:ring-emerald-400 peer-checked:scale-110 transition-all"
                        style={{ backgroundColor: col, borderColor: "rgba(255,255,255,0.2)" }}
                      />
                    </label>
                  ))}
                </div>
              </div>
            </div>
          </OptionalFormSection>
        </form>
      </Modal>

      {/* MODAL 2: SEND MONEY / RECORD TRANSFER */}
      <Modal
        isOpen={transferModalOpen && members.length > 0}
        onClose={() => {
          if (!submitting) setTransferModalOpen(false);
        }}
        title="Send Money to Family Member"
        description="Log a financial support transfer or allowance payment and update account balances."
        size="md"
      >
        <form onSubmit={handleLogTransfer} className="space-y-3">
          <Select
            label="Recipient Family Member *"
            value={transferMemberId}
            onChange={(e) => setTransferMemberId(e.target.value)}
            options={members.map((m) => ({
              value: m.id,
              label: `${m.name} (${m.relationship})`,
            }))}
          />

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
            <Input
              label="Amount Sent (₹ INR) *"
              type="number"
              step="1"
              min="1"
              placeholder="e.g. 5000"
              value={transferAmountInput}
              onChange={(e) => setTransferAmountInput(e.target.value)}
              required
              autoFocus
              leftIcon={<span className="font-mono text-xs">₹</span>}
            />

            <Input
              label="Transfer Date"
              type="date"
              value={transferDate}
              onChange={(e) => setTransferDate(e.target.value)}
              leftIcon={<Calendar size={12} />}
            />
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
            <Select
              label="Payment Account"
              value={transferAccountId}
              onChange={(e) => setTransferAccountId(e.target.value)}
              options={[
                { value: "", label: "Unlinked / Direct Cash" },
                ...accounts.map((acc) => ({
                  value: acc.id,
                  label: `${acc.name} (${formatINR(acc.balance)})`,
                })),
              ]}
            />

            <Input
              label="Purpose / Notes"
              type="text"
              placeholder="e.g. Monthly allowance, Medical, Maintenance"
              value={transferNotes}
              onChange={(e) => setTransferNotes(e.target.value)}
            />
          </div>

          <div className="flex items-center justify-end gap-2 pt-2.5 border-t border-[var(--app-border-subtle)]">
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={submitting}
              onClick={() => setTransferModalOpen(false)}
            >
              Cancel
            </Button>
            <Button
              type="submit"
              variant="primary"
              size="sm"
              loading={submitting}
              icon={<Send size={13} />}
            >
              Record Transfer
            </Button>
          </div>
        </form>
      </Modal>

      {/* MODAL 3: RESET SPENDING CYCLE */}
      <Modal
        isOpen={resetModalOpen && !!resetMember}
        onClose={() => {
          if (!submitting) setResetModalOpen(false);
        }}
        title="Reset Monthly Cycle"
        size="sm"
      >
        <div className="space-y-3">
          <p className="text-xs opacity-75 leading-relaxed">
            Reset <strong>{resetMember?.name}&apos;s</strong> monthly spending counter from{" "}
            <strong className="text-emerald-400">{formatINR(resetMember?.current_spending || 0)}</strong> back to{" "}
            <strong>₹0</strong> for the new billing cycle.
          </p>

          <div className="flex items-center justify-end gap-2 pt-2 border-t border-[var(--app-border-subtle)]">
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => setResetModalOpen(false)}
            >
              Cancel
            </Button>
            <Button
              type="button"
              variant="danger"
              size="sm"
              loading={submitting}
              onClick={handleResetSpending}
            >
              Reset to ₹0
            </Button>
          </div>
        </div>
      </Modal>

      {/* MODAL 3: REMOVE MEMBER CONFIRMATION */}
      <Modal
        isOpen={!!deleteMemberTarget}
        onClose={() => {
          if (!submitting) setDeleteMemberTarget(null);
        }}
        title="Remove Family Member"
        description={`Are you sure you want to remove ${deleteMemberTarget?.name || "this member"} from your family tracker? Past expense records are preserved.`}
        size="sm"
      >
        <div className="flex items-center justify-end gap-2 pt-3 border-t border-[var(--app-border-subtle)]">
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={() => setDeleteMemberTarget(null)}
            disabled={submitting}
          >
            Cancel
          </Button>
          <Button
            type="button"
            variant="danger"
            size="sm"
            loading={submitting}
            onClick={confirmDeleteMember}
          >
            Remove Member
          </Button>
        </div>
      </Modal>

      {/* MODAL 4: REVERSE TRANSFER CONFIRMATION */}
      <Modal
        isOpen={!!deleteTransferTarget}
        onClose={() => {
          if (!submitting) setDeleteTransferTarget(null);
        }}
        title="Reverse Family Transfer"
        description={`Are you sure you want to reverse this transfer record${
          deleteTransferTarget?.amount ? ` of ${formatINR(deleteTransferTarget.amount)}` : ""
        }? The debited amount will be refunded to your account balance.`}
        size="sm"
      >
        <div className="flex items-center justify-end gap-2 pt-3 border-t border-[var(--app-border-subtle)]">
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={() => setDeleteTransferTarget(null)}
            disabled={submitting}
          >
            Cancel
          </Button>
          <Button
            type="button"
            variant="danger"
            size="sm"
            loading={submitting}
            onClick={confirmDeleteTransfer}
          >
            Reverse Transfer
          </Button>
        </div>
      </Modal>
    </div>
  );
}
