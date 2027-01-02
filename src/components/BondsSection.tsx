"use client";

import React, { useState, useEffect, useMemo, useCallback, useRef } from "react";
import { formatINRFlex as formatINR } from "@/utils/money";
import { autoSyncZerodhaIfConnected } from "@/utils/zerodhaSyncClient";
import { formatDisplayDate, getLocalDateString } from "@/utils/monthUtils";
import { readJsonSafe, extractApiErrorMessage } from "@/utils/apiClient";
import {
  ShieldCheck,
  TrendingUp,
  RefreshCw,
  History,
  BarChart3,
  Calendar,
  Wallet,
  Receipt,
  BadgePercent,
  Copy,
  CalendarClock,
  Check,
  RotateCw,
  Pencil,
  Trash2,
  Landmark,
  Plus,
} from "lucide-react";
import { EmailStatementStatusBanner, useEmailStatementSync } from "@/components/EmailStatementStatusBanner";
import BankFixedDepositsPanel, {
  type FixedDepositItem,
  type FixedDepositSummary,
  type LinkedAccountOption,
} from "@/components/BankFixedDepositsPanel";
import { getFreshAccessToken } from "@/utils/supabase/client";
import { useAuth } from "@/context/AuthContext";
import { useToast } from "@/context/ToastContext";
import { PageHeader } from "@/components/ui/PageHeader";
import { Button } from "@/components/ui/Button";
import { Badge } from "@/components/ui/Badge";
import { StatCard } from "@/components/ui/StatCard";
import { EmptyState } from "@/components/ui/EmptyState";
import { Skeleton, StatCardSkeleton } from "@/components/ui/Skeleton";
import { Modal } from "@/components/ui/Modal";
import { OptionalFormSection } from "@/components/ui/OptionalFormSection";
import { Input } from "@/components/ui/Input";
import { invalidateAllFinancialCache } from "@/utils/cacheClient";
import InteractiveDonutChart, { DonutSegment } from "@/components/charts/InteractiveDonutChart";
import { ensureDistinctSegmentColors, getCategoryColor } from "@/utils/chartColors";
import FixedIncomeAnalyticsCard from "@/components/FixedIncomeAnalyticsCard";

function formatBondCustodyLabel(platform?: string | null, dematBroker?: string | null): string {
  const p = String(platform || "ZERODHA").toUpperCase();
  const broker = String(dematBroker || "").trim();
  if (p === "ZERODHA") {
    return broker && !broker.toUpperCase().includes("ZERODHA")
      ? `Zerodha (${broker})`
      : "Zerodha Demat (CDSL)";
  }
  const map: Record<string, string> = {
    INDIABONDS: "IndiaBonds",
    GOLDENPI: "GoldenPi",
    WINT_WEALTH: "Wint Wealth",
    OTHER: "External Demat",
  };
  const label = map[p] || p.replace(/_/g, " ");
  return broker && !broker.toUpperCase().includes(p) ? `${label} (${broker})` : label;
}

export interface BondHolding {
  id: string;
  user_id: string;
  isin: string;
  name: string;
  issuer_name: string;
  bond_type: "CORPORATE" | "GOVERNMENT" | "STATE_DEVELOPMENT" | "SGB" | "TAX_FREE" | "OTHER";
  platform: "INDIABONDS" | "GOLDENPI" | "ZERODHA" | "WINT_WEALTH" | "OTHER";
  demat_account_id?: string | null;
  demat_broker: string;
  face_value: number;
  quantity: number;
  avg_buy_price: number;
  invested_amount: number;
  current_price?: number | null;
  coupon_rate: number;
  ytm?: number | null;
  coupon_frequency: "MONTHLY" | "QUARTERLY" | "SEMI_ANNUAL" | "ANNUAL" | "CUMULATIVE_AT_MATURITY";
  next_coupon_date?: string | null;
  maturity_date: string;
  issue_date?: string | null;
  credit_rating?: string | null;
  rating_agency?: string | null;
  seniority: "SENIOR_SECURED" | "SENIOR_UNSECURED" | "SUBORDINATED_TIER_2" | "PERPETUAL_AT1" | "GOVERNMENT_GUARANTEED";
  tax_status: "TAXABLE" | "TAX_FREE" | "TDS_EXEMPT";
  order_reference?: string | null;
  notes?: string | null;
  created_at: string;
  updated_at: string;
}

export interface BondTransaction {
  id: string;
  user_id: string;
  holding_id: string;
  isin: string;
  type: "BUY" | "SELL" | "COUPON_PAYOUT" | "MATURITY_REDEMPTION";
  quantity: number;
  price: number;
  amount: number;
  platform: string;
  demat_account_id?: string | null;
  transaction_date: string;
  notes?: string | null;
  created_at: string;
  bond_holdings?: {
    name: string;
    isin: string;
    issuer_name: string;
    coupon_rate: number;
    platform: string;
  };
}

export interface UpcomingCoupon {
  id: string;
  name: string;
  issuer: string;
  isin: string;
  nextDate: string;
  expectedPayout: number;
  couponRate: number;
  frequency: string;
  platform: string;
}

const TYPE_COLORS: Record<string, string> = {
  CORPORATE: "#3B82F6", // Royal Blue
  GOVERNMENT: "#10B981", // Emerald Green
  STATE_DEVELOPMENT: "#06B6D4", // Cyan Aqua
  SGB: "#F59E0B", // Amber Gold
  TAX_FREE: "#A855F7", // Amethyst Purple
  OTHER: "#EC4899", // Hot Pink
};

const RATING_COLORS: Record<string, string> = {
  SOVEREIGN: "#10B981", // Emerald Green
  "CRISIL AAA": "#3B82F6", // Royal Blue
  "ICRA AAA": "#06B6D4", // Cyan Aqua
  "CARE AAA": "#6366F1", // Indigo
  "CRISIL AA+": "#F59E0B", // Amber Gold
  "ICRA AA+": "#EC4899", // Hot Pink
  "CARE AA+": "#A855F7", // Amethyst Purple
  "CRISIL AA": "#F97316", // Deep Orange
  "CRISIL AA-": "#EF4444", // Crimson Red
};

export default function BondsSection() {
  const { user } = useAuth();
  const { showToast } = useToast();

  // State
  const [holdings, setHoldings] = useState<BondHolding[]>([]);
  const [transactions, setTransactions] = useState<BondTransaction[]>([]);
  const [fixedDeposits, setFixedDeposits] = useState<FixedDepositItem[]>([]);
  const [fdSummary, setFdSummary] = useState<FixedDepositSummary | null>(null);
  const [fdError, setFdError] = useState<string | null>(null);
  const [accounts, setAccounts] = useState<LinkedAccountOption[]>([]);
  const [loading, setLoading] = useState(true);
  const [syncingZerodha, setSyncingZerodha] = useState(false);
  const [copiedIsin, setCopiedIsin] = useState<string | null>(null);
  const [deleteConfirmBond, setDeleteConfirmBond] = useState<BondHolding | null>(null);
  const [deletingBond, setDeletingBond] = useState(false);
  const [isFdModalOpen, setIsFdModalOpen] = useState(false);
  const [editingFd, setEditingFd] = useState<FixedDepositItem | null>(null);
  const isMountedRef = useRef(true);
  const activeUserIdRef = useRef<string | null>(user?.id ?? null);
  const autoSyncedUserRef = useRef<string | null>(null);

  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
    };
  }, []);

  const [trackedUserId, setTrackedUserId] = useState<string | null>(user?.id ?? null);
  if (trackedUserId !== (user?.id ?? null)) {
    setTrackedUserId(user?.id ?? null);
    if (!user) {
      setHoldings([]);
      setTransactions([]);
      setFixedDeposits([]);
      setFdSummary(null);
      setFdError(null);
      setAccounts([]);
      setLoading(false);
    }
  }

  useEffect(() => {
    activeUserIdRef.current = user?.id ?? null;
    if (!user) {
      autoSyncedUserRef.current = null;
    }
  }, [user]);

  // Filters & Tabs
  const [activeTab, setActiveTab] = useState<"holdings" | "fds" | "calendar" | "analytics" | "transactions">("holdings");
  const [displayMode] = useState<"table" | "grid">("table");
  const [searchQuery, setSearchQuery] = useState("");
  const [selectedType, setSelectedType] = useState<string>("all");
  const [selectedRating, setSelectedRating] = useState<string>("all");
  const [showExited, setShowExited] = useState(false);
  const emailSync = useEmailStatementSync({
    scope: "investments",
    onSynced: () => fetchData(),
  });
  const [sortBy, setSortBy] = useState<"value_desc" | "coupon_desc" | "next_payout_asc" | "maturity_asc" | "name_asc">("value_desc");
  const [currentTimestamp, setCurrentTimestamp] = useState(() => Date.now());
  useEffect(() => {
    const id = setInterval(() => setCurrentTimestamp(Date.now()), 60_000);
    return () => clearInterval(id);
  }, []);

  // Optional Record Coupon Modal
  const [isCouponModalOpen, setIsCouponModalOpen] = useState(false);
  const [selectedHoldingForCoupon, setSelectedHoldingForCoupon] = useState<BondHolding | null>(null);
  const [couponPayoutAmount, setCouponPayoutAmount] = useState<string>("0");
  const [couponPayoutDate, setCouponPayoutDate] = useState<string>(() => getLocalDateString(new Date(), "Asia/Kolkata"));
  const [autoAdvanceCoupon, setAutoAdvanceCoupon] = useState(true);
  const [savingTransaction, setSavingTransaction] = useState(false);

  // Add / Edit Bond Holding Modal
  const [isBondModalOpen, setIsBondModalOpen] = useState(false);
  const [editingBond, setEditingBond] = useState<BondHolding | null>(null);
  const [savingBond, setSavingBond] = useState(false);
  const [bondIsin, setBondIsin] = useState("");
  const [bondName, setBondName] = useState("");
  const [bondIssuer, setBondIssuer] = useState("");
  const [bondType, setBondType] = useState<BondHolding["bond_type"]>("CORPORATE");
  const [bondPlatform, setBondPlatform] = useState<BondHolding["platform"]>("INDIABONDS");
  const [bondBroker, setBondBroker] = useState("ZERODHA");
  const [bondFaceValue, setBondFaceValue] = useState("1000");
  const [bondQuantity, setBondQuantity] = useState("");
  const [bondAvgPrice, setBondAvgPrice] = useState("");
  const [bondCurPrice, setBondCurPrice] = useState("");
  const [bondCouponRate, setBondCouponRate] = useState("");
  const [bondYtm, setBondYtm] = useState("");
  const [bondFrequency, setBondFrequency] = useState<BondHolding["coupon_frequency"]>("ANNUAL");
  const [bondNextDate, setBondNextDate] = useState("");
  const [bondMaturityDate, setBondMaturityDate] = useState("");
  const [bondRating, setBondRating] = useState("CRISIL AAA");
  const [bondSeniority, setBondSeniority] = useState<BondHolding["seniority"]>("SENIOR_SECURED");
  const [bondTaxStatus, setBondTaxStatus] = useState<BondHolding["tax_status"]>("TAXABLE");
  const [bondNotes, setBondNotes] = useState("");

  // Formatters

  const formatDate = useCallback((dateStr?: string | null) => {
    if (!dateStr) return "N/A";
    return formatDisplayDate(dateStr);
  }, []);

  // Fetch initial data (Demat Bonds + Bank Fixed Deposits + Linked Accounts)
  const fetchData = useCallback(async (notifyOnSuccess = false) => {
    if (!user) return;
    const reqUserId = user.id;
    try {
      setLoading(true);
      const accessToken = await getFreshAccessToken();
      const headers: Record<string, string> = {};
      if (accessToken) {
        headers["Authorization"] = `Bearer ${accessToken}`;
      }

      const [bondsRes, fdsRes, accountsRes] = await Promise.all([
        fetch("/api/v1/bonds/holdings", { headers }),
        fetch(`/api/v1/fixed-deposits${notifyOnSuccess ? "?refresh=true" : ""}`, { headers }).catch(() => null),
        fetch("/api/v1/accounts", { headers }).catch(() => null),
      ]);
      if (!isMountedRef.current || activeUserIdRef.current !== reqUserId) return;

      if (!bondsRes.ok) {
        const errJson = await readJsonSafe(bondsRes);
        throw new Error(extractApiErrorMessage(errJson, `Failed to load fixed-income portfolio (HTTP ${bondsRes.status})`));
      }
      const bondsJson = await readJsonSafe<{ holdings?: BondHolding[]; transactions?: BondTransaction[] }>(bondsRes);
      setHoldings(bondsJson?.holdings || []);
      setTransactions(bondsJson?.transactions || []);

      if (fdsRes) {
        const fdJson = await readJsonSafe<{
          success?: boolean;
          data?: { fixedDeposits?: FixedDepositItem[]; summary?: FixedDepositSummary };
          fixedDeposits?: FixedDepositItem[];
          summary?: FixedDepositSummary;
        }>(fdsRes);
        if (fdsRes.ok && fdJson) {
          const payload = fdJson.data || fdJson;
          setFixedDeposits(Array.isArray(payload.fixedDeposits) ? payload.fixedDeposits : []);
          setFdSummary(payload.summary || null);
          setFdError(null);
        } else {
          setFdError(extractApiErrorMessage(fdJson, `Could not load Bank Fixed Deposits (HTTP ${fdsRes.status})`));
        }
      } else {
        setFdError("Could not reach Bank Fixed Deposits endpoint.");
      }

      if (accountsRes && accountsRes.ok) {
        const accJson = await readJsonSafe<{ data?: LinkedAccountOption[] }>(accountsRes);
        setAccounts(Array.isArray(accJson?.data) ? accJson.data : []);
      }

      if (notifyOnSuccess) {
        showToast("Fixed Income Refreshed", "Latest Demat bonds and Bank Fixed Deposits loaded.", "success");
      }
    } catch (err) {
      if (!isMountedRef.current || activeUserIdRef.current !== reqUserId) return;
      console.error("[Bonds] Error fetching data:", err);
      showToast("Error", err instanceof Error ? err.message : "Failed to load fixed-income portfolio", "error");
    } finally {
      if (isMountedRef.current && activeUserIdRef.current === reqUserId) {
        setLoading(false);
      }
    }
  }, [user, showToast]);

  const openCreateFdModal = useCallback(() => {
    setActiveTab("fds");
    setEditingFd(null);
    setIsFdModalOpen(true);
  }, []);

  const openEditFdModal = useCallback((fd: FixedDepositItem) => {
    setActiveTab("fds");
    setEditingFd(fd);
    setIsFdModalOpen(true);
  }, []);

  // Sync Zerodha Demat holdings
  const handleSyncZerodha = useCallback(async (notify = true) => {
    setSyncingZerodha(true);
    try {
      const accessToken = await getFreshAccessToken();
      const headers: Record<string, string> = { "Content-Type": "application/json" };
      if (accessToken) {
        headers["Authorization"] = `Bearer ${accessToken}`;
      }

      const res = await fetch("/api/v1/integrations/zerodha/sync", { method: "POST", headers });
      const json = await readJsonSafe<{ success?: boolean; data?: { bondsSynced?: number } }>(res);

      if (!res.ok || !json?.success) {
        throw new Error(extractApiErrorMessage(json, "Failed to sync Zerodha Demat holdings"));
      }

      const count = json.data?.bondsSynced ?? 0;
      if (notify) {
        showToast(
          "Zerodha Demat Synced!",
          count > 0
            ? `Synced and verified ${count} bond holding(s) in your Zerodha Demat.`
            : `Zerodha Demat verified! All holdings and live prices are up to date.`,
          "success"
        );
      }
      await invalidateAllFinancialCache(user?.id);
      await fetchData();
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : "Failed to sync Zerodha Demat holdings";
      if (notify) {
        showToast("Sync Notice", msg, "info");
      }
    } finally {
      setSyncingZerodha(false);
    }
  }, [user, showToast, fetchData]);

  // Initial load + Background Auto-Sync from Zerodha (0ms manual work)
  useEffect(() => {
    if (!user) return;
    void fetchData();
  }, [user, fetchData]);

  useEffect(() => {
    const uid = user?.id ?? null;
    if (!uid || autoSyncedUserRef.current === uid) return;
    autoSyncedUserRef.current = uid;

    (async () => {
      const accessToken = await getFreshAccessToken();
      const synced = await autoSyncZerodhaIfConnected(accessToken);
      if (synced) {
        void fetchData();
      }
    })();
  }, [user?.id, fetchData]);

  useEffect(() => {
    if (typeof window === "undefined") return;
    const handleDataUpdated = () => {
      void fetchData(false);
    };
    window.addEventListener("arthax:financial_data_updated", handleDataUpdated);
    return () => window.removeEventListener("arthax:financial_data_updated", handleDataUpdated);
  }, [fetchData]);

  // Copy ISIN to clipboard
  const handleCopyIsin = (isin: string) => {
    if (typeof navigator !== "undefined" && navigator.clipboard) {
      navigator.clipboard.writeText(isin);
      setCopiedIsin(isin);
      setTimeout(() => setCopiedIsin(null), 2000);
      showToast("Copied", `ISIN ${isin} copied to clipboard`, "info");
    }
  };

  const openEditBondModal = (b: BondHolding) => {
    setEditingBond(b);
    setBondIsin(b.isin);
    setBondName(b.name);
    setBondIssuer(b.issuer_name);
    setBondType(b.bond_type);
    setBondPlatform(b.platform);
    setBondBroker(b.demat_broker || "ZERODHA");
    setBondFaceValue(String(b.face_value ?? 1000));
    setBondQuantity(String(b.quantity ?? 0));
    setBondAvgPrice(String(b.avg_buy_price ?? 0));
    setBondCurPrice(b.current_price !== null && b.current_price !== undefined ? String(b.current_price) : "");
    setBondCouponRate(String(b.coupon_rate ?? 0));
    setBondYtm(b.ytm !== null && b.ytm !== undefined ? String(b.ytm) : "");
    setBondFrequency(b.coupon_frequency);
    setBondNextDate(b.next_coupon_date || "");
    setBondMaturityDate(b.maturity_date || "");
    setBondRating(b.credit_rating || "CRISIL AAA");
    setBondSeniority(b.seniority);
    setBondTaxStatus(b.tax_status);
    setBondNotes(b.notes || "");
    setIsBondModalOpen(true);
  };

  // Open Record Coupon Modal
  const handleOpenCouponModal = (bond: BondHolding) => {
    setSelectedHoldingForCoupon(bond);
    const qty = Number(bond.quantity) || 0;
    const faceVal = Number(bond.face_value) || 1000;
    const rate = Number(bond.coupon_rate) || 0;
    let multiplier = 1;
    if (bond.coupon_frequency === "MONTHLY") multiplier = 1 / 12;
    else if (bond.coupon_frequency === "QUARTERLY") multiplier = 1 / 4;
    else if (bond.coupon_frequency === "SEMI_ANNUAL") multiplier = 1 / 2;

    const est = Math.round(((qty * faceVal * rate) / 100) * multiplier * 100) / 100;
    setCouponPayoutAmount(String(est > 0 ? est : ""));
    setCouponPayoutDate(bond.next_coupon_date || getLocalDateString(new Date(), "Asia/Kolkata"));
    setIsCouponModalOpen(true);
  };

  // Submit Coupon Payout
  const handleSaveCouponPayout = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedHoldingForCoupon || savingTransaction) return;
    const qty = Number(selectedHoldingForCoupon.quantity) || 0;
    const payoutAmt = Number(couponPayoutAmount);
    if (qty <= 0) {
      showToast("Exited Holding", "Cannot record a coupon payout for a bond with 0 units.", "warning");
      return;
    }
    if (!Number.isFinite(payoutAmt) || payoutAmt <= 0) {
      showToast("Invalid Payout Amount", "Interest received must be greater than ₹0.", "warning");
      return;
    }
    try {
      setSavingTransaction(true);
      const accessToken = await getFreshAccessToken();
      const headers: Record<string, string> = { "Content-Type": "application/json" };
      if (accessToken) {
        headers["Authorization"] = `Bearer ${accessToken}`;
      }

      const res = await fetch("/api/v1/bonds/transactions", {
        method: "POST",
        headers,
        body: JSON.stringify({
          holding_id: selectedHoldingForCoupon.id,
          type: "COUPON_PAYOUT",
          quantity: qty,
          price: 0,
          amount: payoutAmt,
          platform: selectedHoldingForCoupon.platform,
          demat_account_id: selectedHoldingForCoupon.demat_account_id,
          transaction_date: couponPayoutDate,
          notes: `Coupon interest received for ${selectedHoldingForCoupon.name}`,
          auto_advance_next_coupon: autoAdvanceCoupon,
        }),
      });

      if (res.ok) {
        showToast("Interest Credited", `Recorded ${formatINR(payoutAmt)} coupon payout!`, "success");
        setIsCouponModalOpen(false);
        await invalidateAllFinancialCache(user?.id);
        await fetchData();
      } else {
        const j = await readJsonSafe(res);
        showToast("Error", extractApiErrorMessage(j, "Failed to record transaction"), "error");
      }
    } catch {
      showToast("Error", "Failed to record coupon payout", "error");
    } finally {
      setSavingTransaction(false);
    }
  };

  const handleSaveBond = async (e: React.FormEvent) => {
    e.preventDefault();
    if (savingBond) return;
    const qty = Number(bondQuantity);
    const avgPrice = Number(bondAvgPrice);
    const faceVal = Number(bondFaceValue);
    const rate = bondCouponRate.trim() ? Number(bondCouponRate) : 0;
    const curPriceParsed = bondCurPrice.trim() ? Number(bondCurPrice) : null;
    const ytmParsed = bondYtm.trim() ? Number(bondYtm) : null;
    if (bondIsin.trim().length < 8 || bondName.trim().length < 2 || bondIssuer.trim().length < 2 || !bondMaturityDate) {
      showToast("Invalid Bond Details", "Valid ISIN (min 8 chars), name, issuer, and maturity date are required.", "warning");
      return;
    }
    if (!Number.isFinite(qty) || (editingBond ? qty < 0 : qty <= 0)) {
      showToast("Invalid Quantity", editingBond ? "Quantity cannot be negative." : "Quantity must be positive.", "warning");
      return;
    }
    if (!Number.isFinite(faceVal) || faceVal <= 0 || !Number.isFinite(avgPrice) || avgPrice < 0 || !Number.isFinite(rate) || rate < 0) {
      showToast("Invalid Valuation Inputs", "Face value must be positive; purchase price and coupon rate must be non-negative.", "warning");
      return;
    }
    if (
      (curPriceParsed !== null && (!Number.isFinite(curPriceParsed) || curPriceParsed < 0)) ||
      (ytmParsed !== null && (!Number.isFinite(ytmParsed) || ytmParsed < 0))
    ) {
      showToast("Invalid Market / YTM Price", "Market price and YTM must be valid non-negative numbers.", "warning");
      return;
    }

    setSavingBond(true);
    try {
      const accessToken = await getFreshAccessToken();
      const headers: Record<string, string> = { "Content-Type": "application/json" };
      if (accessToken) headers["Authorization"] = `Bearer ${accessToken}`;

      const payload = {
        ...(editingBond ? { id: editingBond.id } : { isin: bondIsin.trim().toUpperCase() }),
        name: bondName.trim(),
        issuer_name: bondIssuer.trim(),
        bond_type: bondType,
        platform: bondPlatform,
        demat_broker: bondBroker.trim() || "ZERODHA",
        face_value: faceVal,
        quantity: qty,
        avg_buy_price: avgPrice,
        current_price: curPriceParsed,
        coupon_rate: rate,
        ytm: ytmParsed,
        coupon_frequency: bondFrequency,
        next_coupon_date: bondNextDate.trim() || null,
        maturity_date: bondMaturityDate,
        credit_rating: bondRating.trim() || "CRISIL AAA",
        seniority: bondSeniority,
        tax_status: bondTaxStatus,
        notes: bondNotes.trim() || null,
      };

      const res = await fetch("/api/v1/bonds/holdings", {
        method: editingBond ? "PUT" : "POST",
        headers,
        body: JSON.stringify(payload),
      });
      const json = await readJsonSafe(res);
      if (!res.ok) {
        throw new Error(extractApiErrorMessage(json, "Failed to save bond holding"));
      }

      showToast(editingBond ? "Bond Updated" : "Bond Added", `${bondName.trim()} saved.`, "success");
      setIsBondModalOpen(false);
      await invalidateAllFinancialCache(user?.id);
      await fetchData();
    } catch (err: unknown) {
      showToast("Save Failed", err instanceof Error ? err.message : "Could not save bond holding", "error");
    } finally {
      setSavingBond(false);
    }
  };

  const confirmDeleteBond = async () => {
    if (!deleteConfirmBond || deletingBond) return;
    setDeletingBond(true);
    try {
      const accessToken = await getFreshAccessToken();
      const headers: Record<string, string> = {};
      if (accessToken) headers["Authorization"] = `Bearer ${accessToken}`;
      const res = await fetch(`/api/v1/bonds/holdings?id=${encodeURIComponent(deleteConfirmBond.id)}`, {
        method: "DELETE",
        headers,
      });
      const json = await readJsonSafe(res);
      if (!res.ok) {
        throw new Error(extractApiErrorMessage(json, "Failed to delete bond"));
      }
      showToast("Bond Removed", `Removed ${deleteConfirmBond.name}.`, "success");
      setDeleteConfirmBond(null);
      await invalidateAllFinancialCache(user?.id);
      await fetchData();
    } catch (err: unknown) {
      showToast("Delete Failed", err instanceof Error ? err.message : "Could not remove bond", "error");
    } finally {
      setDeletingBond(false);
    }
  };

  // Portfolio Aggregates & Calculations
  const stats = useMemo(() => {
    let totalInvested = 0;
    let totalCurrentValue = 0;
    let totalFaceValue = 0;
    let totalAnnualInterest = 0;
    let weightedCouponNum = 0;
    let weightedYtmNum = 0;
    let weightedYtmDen = 0;

    const typeDistribution: Record<string, number> = {};
    const ratingDistribution: Record<string, number> = {};
    const upcomingCoupons: UpcomingCoupon[] = [];

    const now = new Date();

    for (const b of holdings) {
      const qty = Number(b.quantity) || 0;
      const face = Number(b.face_value) || 1000;
      const buyPrice = Number(b.avg_buy_price) || 0;
      const curPrice =
        b.current_price !== null && b.current_price !== undefined ? Number(b.current_price) : buyPrice;
      const rate = Number(b.coupon_rate) || 0;
      const ytm = Number(b.ytm) || rate;

      const bondInvested = Number(b.invested_amount) > 0 ? Number(b.invested_amount) : qty * buyPrice;
      const bondCurrent = qty * curPrice;
      const bondFaceTotal = qty * face;
      const bondAnnual = (bondFaceTotal * rate) / 100;

      totalInvested += bondInvested;
      totalCurrentValue += bondCurrent;
      totalFaceValue += bondFaceTotal;
      totalAnnualInterest += bondAnnual;
      weightedCouponNum += bondAnnual;

      if (ytm > 0 && bondInvested > 0) {
        weightedYtmNum += ytm * bondInvested;
        weightedYtmDen += bondInvested;
      }

      if (qty > 0 && bondCurrent > 0) {
        // Types
        const t = b.bond_type || "CORPORATE";
        typeDistribution[t] = (typeDistribution[t] || 0) + bondCurrent;

        // Ratings
        const r = b.credit_rating || "CRISIL AAA";
        ratingDistribution[r] = (ratingDistribution[r] || 0) + bondCurrent;
      }

      // Upcoming coupons schedule (active periodic coupon bonds only)
      if (qty > 0 && b.next_coupon_date && b.coupon_frequency !== "CUMULATIVE_AT_MATURITY") {
        let mult = 1;
        if (b.coupon_frequency === "MONTHLY") mult = 1 / 12;
        else if (b.coupon_frequency === "QUARTERLY") mult = 1 / 4;
        else if (b.coupon_frequency === "SEMI_ANNUAL") mult = 1 / 2;

        const payout = bondAnnual * mult;
        upcomingCoupons.push({
          id: b.id,
          name: b.name,
          issuer: b.issuer_name,
          isin: b.isin,
          nextDate: b.next_coupon_date,
          expectedPayout: Math.round(payout * 100) / 100,
          couponRate: rate,
          frequency: b.coupon_frequency,
          platform: b.platform,
        });
      }
    }

    upcomingCoupons.sort((a, b) => new Date(a.nextDate).getTime() - new Date(b.nextDate).getTime());

    const weightedCouponRate = totalFaceValue > 0 ? (weightedCouponNum / totalFaceValue) * 100 : 0;
    const weightedYtm = weightedYtmDen > 0 ? weightedYtmNum / weightedYtmDen : 0;
    const totalPnl = totalCurrentValue - totalInvested;
    const totalReturnPctDefined = totalInvested > 0 ? (totalPnl / totalInvested) * 100 : null;
    const totalReturnPct = totalReturnPctDefined ?? 0;

    let nextCouponDays: number | null = null;
    let nextCouponItem: UpcomingCoupon | null = null;
    if (upcomingCoupons.length > 0) {
      const first = upcomingCoupons[0];
      const nextMs = new Date(first.nextDate).getTime();
      if (Number.isFinite(nextMs)) {
        const diffMs = nextMs - now.getTime();
        nextCouponDays = Math.max(0, Math.ceil(diffMs / (1000 * 60 * 60 * 24)));
      }
      nextCouponItem = first;
    }

    return {
      totalInvested,
      totalCurrentValue,
      totalFaceValue,
      totalAnnualInterest,
      monthlyPassiveIncome: totalAnnualInterest / 12,
      weightedCouponRate,
      weightedYtm,
      totalPnl,
      totalReturnPct,
      totalReturnPctDefined,
      typeDistribution,
      ratingDistribution,
      upcomingCoupons,
      nextCouponDays,
      nextCouponItem,
    };
  }, [holdings]);

  const fdStats = useMemo(() => {
    const activeFds = fixedDeposits.filter((f) => f.status === "ACTIVE");
    let totalPrincipal = 0;
    let totalAccrued = 0;
    let totalMaturity = 0;
    let annualInterest = 0;
    let weightedRateNum = 0;

    for (const fd of activeFds) {
      const p = Number(fd.principal_amount) || 0;
      const rate = Number(fd.interest_rate_pct) || 0;
      const acc = Number(fd.current_accrued_value ?? p) || p;
      const mat = Number(fd.computed_maturity_amount ?? fd.maturity_amount ?? p) || p;

      totalPrincipal += p;
      totalAccrued += acc;
      totalMaturity += mat;
      const fdAnnual = (p * rate) / 100;
      annualInterest += fdAnnual;
      weightedRateNum += fdAnnual;
    }

    const upcomingMaturities = [...activeFds]
      .filter((fd) => Boolean(fd.maturity_date))
      .sort((a, b) => new Date(a.maturity_date).getTime() - new Date(b.maturity_date).getTime());

    const nextMaturingFd =
      upcomingMaturities.find((fd) => typeof fd.days_to_maturity !== "number" || fd.days_to_maturity >= 0) ||
      upcomingMaturities[0] ||
      null;

    return {
      activeCount: activeFds.length,
      totalCount: fixedDeposits.length,
      totalPrincipal: fdSummary?.totalPrincipal ?? totalPrincipal,
      totalAccrued: fdSummary?.totalAccruedValue ?? totalAccrued,
      totalMaturity: fdSummary?.totalMaturityValue ?? totalMaturity,
      accruedGain: Math.max(0, (fdSummary?.totalAccruedValue ?? totalAccrued) - (fdSummary?.totalPrincipal ?? totalPrincipal)),
      annualInterest,
      weightedRate: totalPrincipal > 0 ? (weightedRateNum / totalPrincipal) * 100 : 0,
      upcomingMaturities,
      nextMaturingFd,
      banks: Array.from(new Set(activeFds.map((f) => f.bank_name).filter(Boolean))),
    };
  }, [fixedDeposits, fdSummary]);

  const combinedStats = useMemo(() => {
    const totalInvested = stats.totalInvested + fdStats.totalPrincipal;
    const totalValuation = stats.totalCurrentValue + fdStats.totalAccrued;
    const totalAnnualIncome = stats.totalAnnualInterest + fdStats.annualInterest;
    const totalGain = stats.totalPnl + fdStats.accruedGain;
    const returnPct = totalInvested > 0 ? (totalGain / totalInvested) * 100 : null;
    const rateDenom = stats.totalFaceValue + fdStats.totalPrincipal;
    const weightedYield =
      rateDenom > 0
        ? (stats.totalFaceValue * stats.weightedCouponRate + fdStats.totalPrincipal * fdStats.weightedRate) / rateDenom
        : 0;

    // Pick whichever upcoming event (bond coupon vs FD maturity) is sooner
    const couponDays = stats.nextCouponItem ? stats.nextCouponDays ?? Number.MAX_SAFE_INTEGER : Number.MAX_SAFE_INTEGER;
    const fdDays =
      fdStats.nextMaturingFd && typeof fdStats.nextMaturingFd.days_to_maturity === "number" && fdStats.nextMaturingFd.days_to_maturity >= 0
        ? fdStats.nextMaturingFd.days_to_maturity
        : Number.MAX_SAFE_INTEGER;

    let nextEvent:
      | { kind: "COUPON"; amount: number; days: number | null; date: string; label: string }
      | { kind: "FD_MATURITY"; amount: number; days: number | null; date: string; label: string }
      | null = null;

    if (stats.nextCouponItem && couponDays <= fdDays) {
      nextEvent = {
        kind: "COUPON",
        amount: stats.nextCouponItem.expectedPayout,
        days: stats.nextCouponDays,
        date: stats.nextCouponItem.nextDate,
        label: stats.nextCouponItem.name,
      };
    } else if (fdStats.nextMaturingFd) {
      nextEvent = {
        kind: "FD_MATURITY",
        amount: Number(fdStats.nextMaturingFd.computed_maturity_amount ?? fdStats.nextMaturingFd.maturity_amount ?? fdStats.nextMaturingFd.principal_amount) || 0,
        days: fdStats.nextMaturingFd.days_to_maturity ?? null,
        date: fdStats.nextMaturingFd.maturity_date,
        label: `${fdStats.nextMaturingFd.bank_name} FD Maturity`,
      };
    }

    return {
      totalInvested,
      totalValuation,
      totalAnnualIncome,
      monthlyIncome: totalAnnualIncome / 12,
      totalGain,
      returnPct,
      weightedYield,
      nextEvent,
    };
  }, [stats, fdStats]);

  // Donut chart segments for Asset Allocation by Type
  const typeDonutSegments: DonutSegment[] = useMemo(() => {
    const combinedDist: Record<string, number> = { ...stats.typeDistribution };
    if (fdStats.totalAccrued > 0) {
      combinedDist.FIXED_DEPOSIT = fdStats.totalAccrued;
    }
    const raw = Object.entries(combinedDist).map(([typeKey, val]) => {
      const labelMap: Record<string, string> = {
        CORPORATE: "Corporate NCDs",
        GOVERNMENT: "Govt G-Secs",
        STATE_DEVELOPMENT: "State SDLs",
        SGB: "Sovereign Gold Bonds",
        TAX_FREE: "Tax-Free PSU Bonds",
        FIXED_DEPOSIT: "Bank Fixed Deposits",
        OTHER: "Other Fixed Income",
      };
      return {
        label: labelMap[typeKey] || typeKey,
        value: val,
        color: getCategoryColor(typeKey, { ...TYPE_COLORS, FIXED_DEPOSIT: "#0EA5E9" }),
      };
    });
    return ensureDistinctSegmentColors(raw);
  }, [stats.typeDistribution, fdStats.totalAccrued]);

  // Donut chart segments for Credit Rating / Custody Breakdown
  const ratingDonutSegments: DonutSegment[] = useMemo(() => {
    const combinedRatings: Record<string, number> = { ...stats.ratingDistribution };
    if (fdStats.totalAccrued > 0) {
      combinedRatings["BANK FD"] = fdStats.totalAccrued;
    }
    const raw = Object.entries(combinedRatings).map(([ratingKey, val]) => ({
      label: ratingKey,
      value: val,
      color: getCategoryColor(ratingKey, { ...RATING_COLORS, "BANK FD": "#0EA5E9" }),
    }));
    return ensureDistinctSegmentColors(raw);
  }, [stats.ratingDistribution, fdStats.totalAccrued]);

  // Filtered & Sorted Holdings
  const filteredHoldings = useMemo(() => {
    return holdings
      .filter((b) => {
        if (!showExited && (Number(b.quantity) || 0) <= 0) return false;
        if (selectedType !== "all" && b.bond_type !== selectedType) return false;
        if (selectedRating !== "all") {
          const r = (b.credit_rating || "").toUpperCase();
          if (selectedRating === "AAA_SOV" && !r.includes("AAA") && !r.includes("SOVEREIGN")) return false;
          if (selectedRating === "AA" && !r.includes("AA")) return false;
        }
        if (searchQuery.trim()) {
          const q = searchQuery.toLowerCase();
          const matchName = b.name.toLowerCase().includes(q);
          const matchIssuer = b.issuer_name.toLowerCase().includes(q);
          const matchIsin = b.isin.toLowerCase().includes(q);
          if (!matchName && !matchIssuer && !matchIsin) return false;
        }
        return true;
      })
      .sort((a, b) => {
        if (sortBy === "value_desc") {
          const priceA = a.current_price !== null && a.current_price !== undefined ? Number(a.current_price) : Number(a.avg_buy_price);
          const priceB = b.current_price !== null && b.current_price !== undefined ? Number(b.current_price) : Number(b.avg_buy_price);
          const valA = (Number(a.quantity) || 0) * (Number.isFinite(priceA) ? priceA : 0);
          const valB = (Number(b.quantity) || 0) * (Number.isFinite(priceB) ? priceB : 0);
          return valB - valA;
        }
        if (sortBy === "coupon_desc") {
          return (Number(b.coupon_rate) || 0) - (Number(a.coupon_rate) || 0);
        }
        if (sortBy === "next_payout_asc") {
          const rawA = a.next_coupon_date ? new Date(a.next_coupon_date).getTime() : Number.MAX_SAFE_INTEGER;
          const rawB = b.next_coupon_date ? new Date(b.next_coupon_date).getTime() : Number.MAX_SAFE_INTEGER;
          const tA = Number.isFinite(rawA) ? rawA : Number.MAX_SAFE_INTEGER;
          const tB = Number.isFinite(rawB) ? rawB : Number.MAX_SAFE_INTEGER;
          return tA - tB;
        }
        if (sortBy === "maturity_asc") {
          const rawA = new Date(a.maturity_date).getTime();
          const rawB = new Date(b.maturity_date).getTime();
          const mA = Number.isFinite(rawA) ? rawA : Number.MAX_SAFE_INTEGER;
          const mB = Number.isFinite(rawB) ? rawB : Number.MAX_SAFE_INTEGER;
          return mA - mB;
        }
        if (sortBy === "name_asc") {
          return a.name.localeCompare(b.name);
        }
        return 0;
      });
  }, [holdings, selectedType, selectedRating, searchQuery, sortBy, showExited]);

  return (
    <div
      className="app-section-scroll flex-1 h-full overflow-y-auto p-4 sm:p-6 md:p-8 space-y-6 sm:space-y-8 select-none transition-colors"
      style={{ backgroundColor: "var(--app-bg)", color: "var(--app-fg)" }}
    >
      {/* 1. Header with PageHeader & Actions */}
      <PageHeader
        title="Bonds & Fixed Deposits"
        icon={<ShieldCheck className="text-emerald-400" size={26} />}
        description="Demat bonds (NCDs, SGBs & G-Secs) sync from Zerodha Demat; Bank Fixed Deposits are tracked separately per bank."
        actions={
          <div className="flex flex-wrap items-center gap-2">
            <Button
              variant="outline"
              size="sm"
              onClick={() => void fetchData(true)}
              disabled={loading}
              leftIcon={<RotateCw size={13} className={loading ? "animate-spin" : ""} />}
              className="text-xs font-semibold"
            >
              Refresh
            </Button>

            <Button
              variant="secondary"
              size="sm"
              onClick={() => {
                setEditingBond(null);
                setBondIsin("");
                setBondName("");
                setBondIssuer("");
                setBondType("CORPORATE");
                setBondPlatform("INDIABONDS");
                setBondBroker("ZERODHA");
                setBondFaceValue("1000");
                setBondQuantity("");
                setBondAvgPrice("");
                setBondCurPrice("");
                setBondCouponRate("");
                setBondYtm("");
                setBondFrequency("ANNUAL");
                setBondNextDate("");
                setBondMaturityDate("");
                setBondRating("CRISIL AAA");
                setBondSeniority("SENIOR_SECURED");
                setBondTaxStatus("TAXABLE");
                setBondNotes("");
                setIsBondModalOpen(true);
              }}
              leftIcon={<Plus size={14} />}
              className="text-xs font-semibold"
            >
              Add Bond / SGB
            </Button>

            <Button
              variant="secondary"
              size="sm"
              onClick={openCreateFdModal}
              leftIcon={<Plus size={14} />}
              className="text-xs font-semibold"
            >
              Add Bank FD
            </Button>

            <Button
              variant="primary"
              size="sm"
              onClick={() => handleSyncZerodha(true)}
              disabled={syncingZerodha}
              leftIcon={<RefreshCw size={14} className={syncingZerodha ? "animate-spin" : ""} />}
              className="text-xs font-semibold shadow-xs"
            >
              {syncingZerodha ? "Syncing Zerodha Demat..." : "Sync Zerodha Demat"}
            </Button>
          </div>
        }
      />

      <EmailStatementStatusBanner automation={emailSync} scope="investments" />

      {/* 3. Stat Cards Grid */}
      {loading ? (
        <div aria-busy="true" className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4 sm:gap-5">
          <StatCardSkeleton />
          <StatCardSkeleton />
          <StatCardSkeleton />
          <StatCardSkeleton />
        </div>
      ) : (
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4 sm:gap-5">
        <StatCard
          title="Total Invested"
          value={loading ? <Skeleton className="h-7 w-28 rounded-lg" /> : formatINR(combinedStats.totalInvested)}
          icon={<Wallet size={18} />}
          iconColor="sky"
          subtitle={
            <div className="flex items-center justify-between text-[11px] text-[var(--app-muted)] mt-1 gap-2">
              <span className="truncate">
                Bonds: <span className="privacy-mask">{formatINR(stats.totalInvested)}</span> · FDs:{" "}
                <span className="privacy-mask">{formatINR(fdStats.totalPrincipal)}</span>
              </span>
              <span className="shrink-0">{holdings.length + fdStats.activeCount} Active</span>
            </div>
          }
        />

        <StatCard
          title="Current Valuation"
          value={loading ? <Skeleton className="h-7 w-28 rounded-lg" /> : formatINR(combinedStats.totalValuation)}
          icon={<TrendingUp size={18} />}
          iconColor={combinedStats.totalGain >= 0 ? "emerald" : "rose"}
          trend={{
            value: `${combinedStats.totalGain >= 0 ? "+" : ""}${formatINR(combinedStats.totalGain)} (${
              combinedStats.returnPct !== null ? `${combinedStats.returnPct.toFixed(2)}%` : "N/A"
            })`,
            direction: combinedStats.totalGain >= 0 ? "up" : "down",
            label: fdStats.activeCount > 0 && holdings.length === 0 ? "Accrued Interest" : "P&L + FD Accrued",
          }}
        />

        <StatCard
          title="Annual Interest & Coupons"
          value={loading ? <Skeleton className="h-7 w-28 rounded-lg" /> : formatINR(combinedStats.totalAnnualIncome)}
          icon={<BadgePercent size={18} />}
          iconColor="emerald"
          subtitle={
            <div className="flex items-center justify-between text-[11px] text-[var(--app-muted)] mt-1">
              <span>Monthly: ~<span className="privacy-mask">{formatINR(combinedStats.monthlyIncome)}</span></span>
              <span className="text-emerald-400 font-semibold">{combinedStats.weightedYield.toFixed(2)}% p.a.</span>
            </div>
          }
        />

        <StatCard
          title={combinedStats.nextEvent?.kind === "FD_MATURITY" ? "Next FD Maturity" : "Next Payout / Maturity"}
          value={
            loading ? (
              <Skeleton className="h-7 w-28 rounded-lg" />
            ) : combinedStats.nextEvent ? (
              formatINR(combinedStats.nextEvent.amount)
            ) : (
              "₹0.00"
            )
          }
          icon={<CalendarClock size={18} />}
          iconColor="amber"
          subtitle={
            combinedStats.nextEvent ? (
              <div className="truncate text-[11px] text-[var(--app-muted)] mt-1" title={combinedStats.nextEvent.label}>
                <span className="text-amber-400 font-semibold">
                  {combinedStats.nextEvent.days === null
                    ? "Scheduled"
                    : combinedStats.nextEvent.days === 0
                    ? "Today"
                    : `In ${combinedStats.nextEvent.days} days`}
                </span>
                {" • "}
                <span>{formatDate(combinedStats.nextEvent.date)}</span>
              </div>
            ) : (
              <span className="text-[11px] text-[var(--app-muted)]">No upcoming payout or maturity</span>
            )
          }
        />
      </div>
      )}

      {/* 4. Tab Navigation Strip */}
      <div className="flex flex-col sm:flex-row items-stretch sm:items-center justify-between gap-3 border-b border-[var(--app-border)] pb-3">
        <div className="flex items-center gap-1.5 overflow-x-auto pb-1 sm:pb-0 scrollbar-none">
          <button
            type="button"
            onClick={() => setActiveTab("holdings")}
            className={`px-3 py-1.5 rounded-lg text-xs font-semibold transition-all cursor-pointer whitespace-nowrap ${
              activeTab === "holdings"
                ? "bg-[var(--app-card-elevated)] text-[var(--app-fg)] border border-[var(--app-border)] shadow-xs"
                : "text-[var(--app-muted)] hover:text-[var(--app-fg)]"
            }`}
          >
            Demat Bonds ({holdings.length})
          </button>

          <button
            type="button"
            onClick={() => setActiveTab("fds")}
            className={`px-3 py-1.5 rounded-lg text-xs font-semibold transition-all cursor-pointer flex items-center gap-1.5 whitespace-nowrap ${
              activeTab === "fds"
                ? "bg-[var(--app-card-elevated)] text-[var(--app-fg)] border border-[var(--app-border)] shadow-xs"
                : "text-[var(--app-muted)] hover:text-[var(--app-fg)]"
            }`}
          >
            <Landmark size={13} />
            Bank Fixed Deposits ({fdStats.activeCount})
          </button>

          <button
            type="button"
            onClick={() => setActiveTab("calendar")}
            className={`px-3 py-1.5 rounded-lg text-xs font-semibold transition-all cursor-pointer flex items-center gap-1.5 whitespace-nowrap ${
              activeTab === "calendar"
                ? "bg-[var(--app-card-elevated)] text-[var(--app-fg)] border border-[var(--app-border)] shadow-xs"
                : "text-[var(--app-muted)] hover:text-[var(--app-fg)]"
            }`}
          >
            <Calendar size={13} />
            Coupon &amp; Maturity Calendar
          </button>

          <button
            type="button"
            onClick={() => setActiveTab("analytics")}
            className={`px-3 py-1.5 rounded-lg text-xs font-semibold transition-all cursor-pointer flex items-center gap-1.5 whitespace-nowrap ${
              activeTab === "analytics"
                ? "bg-[var(--app-card-elevated)] text-[var(--app-fg)] border border-[var(--app-border)] shadow-xs"
                : "text-[var(--app-muted)] hover:text-[var(--app-fg)]"
            }`}
          >
            <BarChart3 size={13} />
            Portfolio Analytics
          </button>

          <button
            type="button"
            onClick={() => setActiveTab("transactions")}
            className={`px-3 py-1.5 rounded-lg text-xs font-semibold transition-all cursor-pointer flex items-center gap-1.5 whitespace-nowrap ${
              activeTab === "transactions"
                ? "bg-[var(--app-card-elevated)] text-[var(--app-fg)] border border-[var(--app-border)] shadow-xs"
                : "text-[var(--app-muted)] hover:text-[var(--app-fg)]"
            }`}
          >
            <History size={13} />
            Transactions ({transactions.length})
          </button>
        </div>
      </div>

      {/* 5. TAB 1: DEMAT HOLDINGS VIEW */}
      {activeTab === "holdings" && (
        <div className="space-y-4">
          {/* Filters Bar */}
          <div className="flex flex-col md:flex-row items-stretch md:items-center justify-between gap-3">
            <div className="flex flex-wrap items-center gap-2">
              {/* Type Filter */}
              <select
                aria-label="Filter bonds by type"
                value={selectedType}
                onChange={(e) => setSelectedType(e.target.value)}
                className="text-xs px-2.5 py-2 rounded-xl bg-[var(--app-card)] border border-[var(--app-border)] text-[var(--app-fg)] focus:outline-none cursor-pointer"
              >
                <option value="all">All Types</option>
                <option value="CORPORATE">Corporate NCDs</option>
                <option value="GOVERNMENT">Govt G-Secs</option>
                <option value="STATE_DEVELOPMENT">State SDLs</option>
                <option value="SGB">SGBs</option>
                <option value="TAX_FREE">Tax-Free Bonds</option>
              </select>

              <button
                type="button"
                onClick={() => setShowExited((prev) => !prev)}
                className={`text-xs px-2.5 py-2 rounded-xl border transition-colors cursor-pointer ${
                  showExited
                    ? "border-amber-500 bg-amber-500/10 text-amber-400 font-semibold"
                    : "border-[var(--app-border)] bg-[var(--app-card)] text-[var(--app-muted)]"
                }`}
              >
                {showExited ? "Showing Exited" : "Show Exited"}
              </button>

              {/* Rating Filter */}
              <select
                aria-label="Filter bonds by credit rating"
                value={selectedRating}
                onChange={(e) => setSelectedRating(e.target.value)}
                className="text-xs px-2.5 py-2 rounded-xl bg-[var(--app-card)] border border-[var(--app-border)] text-[var(--app-fg)] focus:outline-none cursor-pointer"
              >
                <option value="all">All Ratings</option>
                <option value="AAA_SOV">AAA & Sovereign</option>
                <option value="AA">AA Series</option>
              </select>

              {/* Sort By */}
              <select
                aria-label="Sort bond holdings"
                value={sortBy}
                onChange={(e) => setSortBy(e.target.value as "value_desc" | "coupon_desc" | "next_payout_asc" | "maturity_asc" | "name_asc")}
                className="text-xs px-2.5 py-2 rounded-xl bg-[var(--app-card)] border border-[var(--app-border)] text-[var(--app-fg)] focus:outline-none cursor-pointer"
              >
                <option value="value_desc">Valuation: High to Low</option>
                <option value="coupon_desc">Coupon: High to Low</option>
                <option value="next_payout_asc">Next Payout: Soonest</option>
                <option value="maturity_asc">Maturity: Soonest</option>
                <option value="name_asc">Name: A to Z</option>
              </select>
            </div>
          </div>

          {/* Holdings Content */}
          {loading ? (
            <div className="space-y-3">
              <Skeleton className="h-16 w-full rounded-2xl" />
              <Skeleton className="h-16 w-full rounded-2xl" />
              <Skeleton className="h-16 w-full rounded-2xl" />
            </div>
          ) : filteredHoldings.length === 0 ? (
            <EmptyState
              icon={<ShieldCheck size={28} className="text-emerald-400" />}
              title={holdings.length === 0 ? "No Demat bond holdings found in Zerodha" : "No matching bonds found"}
              description={
                holdings.length === 0
                  ? "Corporate Bonds, NCDs, Sovereign G-Secs, and SGBs custodied in your Zerodha CDSL Demat sync here. Regular Bank Fixed Deposits stay with your bank—use Bank Fixed Deposits to track them."
                  : "Try clearing your search query or adjusting your filters."
              }
              action={
                searchQuery || selectedType !== "all" || selectedRating !== "all" ? (
                  <Button
                    variant="secondary"
                    size="sm"
                    onClick={() => {
                      setSearchQuery("");
                      setSelectedType("all");
                      setSelectedRating("all");
                    }}
                  >
                    Reset Filters
                  </Button>
                ) : (
                  <div className="flex flex-wrap items-center justify-center gap-2">
                    <Button
                      variant="primary"
                      onClick={() => handleSyncZerodha(true)}
                      disabled={syncingZerodha}
                      leftIcon={<RefreshCw size={14} className={syncingZerodha ? "animate-spin" : ""} />}
                    >
                      {syncingZerodha ? "Syncing Zerodha Demat..." : "Sync Zerodha Demat"}
                    </Button>
                    <Button
                      variant="secondary"
                      onClick={openCreateFdModal}
                      leftIcon={<Landmark size={14} />}
                    >
                      Add Bank FD
                    </Button>
                  </div>
                )
              }
            />
          ) : displayMode === "table" ? (
            /* TABLE VIEW */
            <div className="rounded-2xl border border-[var(--app-border)] bg-[var(--app-card)] overflow-hidden shadow-xs">
              <div className="overflow-x-auto">
                <table className="w-full text-left text-xs">
                  <thead className="bg-[var(--app-card-elevated)] border-b border-[var(--app-border)] text-[var(--app-muted)] font-semibold uppercase tracking-wider text-[10px]">
                    <tr>
                      <th className="py-3 px-4">Bond & Issuer</th>
                      <th className="py-3 px-4">Type & Safety</th>
                      <th className="py-3 px-4">Coupon Rate</th>
                      <th className="py-3 px-4">Next Payout</th>
                      <th className="py-3 px-4">Maturity</th>
                      <th className="py-3 px-4 text-right">Holdings</th>
                      <th className="py-3 px-4 text-right">Valuation</th>
                      <th className="py-3 px-4 text-center">Actions</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[var(--app-border-subtle)]">
                    {filteredHoldings.map((b) => {
                      const qty = Number(b.quantity) || 0;
                      const buyPrice = Number(b.avg_buy_price) || 0;
                      const curPrice =
                  b.current_price !== null && b.current_price !== undefined ? Number(b.current_price) : buyPrice;
                      const invested = Number(b.invested_amount) > 0 ? Number(b.invested_amount) : qty * buyPrice;
                      const curVal = qty * curPrice;
                      const pnl = curVal - invested;
                      const pnlPct = invested > 0 ? (pnl / invested) * 100 : null;

                      return (
                        <tr key={b.id} className="hover:bg-[var(--app-card-hover)] transition-colors">
                          {/* 1. Name & Issuer */}
                          <td className="py-3.5 px-4 min-w-[220px]">
                            <div className="space-y-1">
                              <div className="font-semibold text-[var(--app-fg)] text-xs flex items-center gap-1.5">
                                <span>{b.name}</span>
                                {b.tax_status === "TAX_FREE" && (
                                  <Badge variant="emerald" size="xs">
                                    Tax-Free
                                  </Badge>
                                )}
                              </div>
                              <div className="text-[11px] text-[var(--app-muted)] flex items-center gap-2">
                                <span>{b.issuer_name}</span>
                                <span>•</span>
                                <button
                                  type="button"
                                  onClick={() => handleCopyIsin(b.isin)}
                                  className="font-mono text-[10px] text-[var(--app-muted)] hover:text-[var(--app-fg)] flex items-center gap-1 px-1.5 py-0.5 rounded bg-[var(--app-card-elevated)] border border-[var(--app-border-subtle)] cursor-pointer"
                                  title="Copy ISIN"
                                >
                                  {copiedIsin === b.isin ? <Check size={10} className="text-emerald-400" /> : <Copy size={10} />}
                                  <span>{b.isin}</span>
                                </button>
                              </div>
                              <div className="flex items-center gap-1.5 mt-0.5">
                                <span className="text-[10px] font-semibold px-1.5 py-0.2 rounded bg-emerald-500/10 text-emerald-400 border border-emerald-500/20">
                                  {formatBondCustodyLabel(b.platform, b.demat_broker)}
                                </span>
                              </div>
                            </div>
                          </td>

                          {/* 2. Type & Rating */}
                          <td className="py-3.5 px-4 whitespace-nowrap">
                            <div className="space-y-1">
                              <div className="text-xs font-semibold text-[var(--app-fg)]">
                                {b.credit_rating || "CRISIL AAA"}
                              </div>
                              <div className="text-[11px] text-[var(--app-muted)]">
                                {b.bond_type.replace(/_/g, " ")}
                              </div>
                              <span className="inline-block text-[10px] px-1.5 py-0.2 rounded bg-[var(--app-card-elevated)] text-[var(--app-muted)] border border-[var(--app-border-subtle)]">
                                {b.seniority.replace(/_/g, " ")}
                              </span>
                            </div>
                          </td>

                          {/* 3. Coupon Rate & Frequency */}
                          <td className="py-3.5 px-4 whitespace-nowrap">
                            <div className="space-y-0.5">
                              <div className="font-bold text-emerald-400 text-xs">
                                {Number(b.coupon_rate).toFixed(2)}% p.a.
                              </div>
                              <div className="text-[11px] text-[var(--app-muted)]">
                                {b.coupon_frequency.replace(/_/g, " ")}
                              </div>
                              {Number(b.ytm) > 0 && (
                                <div className="text-[10px] text-[var(--app-muted)] font-mono">
                                  YTM: {Number(b.ytm).toFixed(2)}%
                                </div>
                              )}
                            </div>
                          </td>

                          {/* 4. Next Payout */}
                          <td className="py-3.5 px-4 whitespace-nowrap">
                            {b.next_coupon_date ? (
                              <div className="space-y-0.5">
                                <div className="font-semibold text-amber-400 text-xs">
                                  {formatDate(b.next_coupon_date)}
                                </div>
                                <div className="text-[10px] text-[var(--app-muted)]">
                                  {b.coupon_frequency === "CUMULATIVE_AT_MATURITY"
                                    ? "Paid at Maturity"
                                    : `Est: ${formatINR(
                                        ((qty * Number(b.face_value) * Number(b.coupon_rate)) / 100) *
                                          (b.coupon_frequency === "MONTHLY"
                                            ? 1 / 12
                                            : b.coupon_frequency === "SEMI_ANNUAL"
                                            ? 1 / 2
                                            : b.coupon_frequency === "QUARTERLY"
                                            ? 1 / 4
                                            : 1)
                                      )}`}
                                </div>
                              </div>
                            ) : (
                              <span className="text-[var(--app-muted)] text-[11px]">Cumulative</span>
                            )}
                          </td>

                          {/* 5. Maturity */}
                          <td className="py-3.5 px-4 whitespace-nowrap">
                            <div className="space-y-0.5">
                              <div className="font-medium text-[var(--app-fg)] text-xs">
                                {formatDate(b.maturity_date)}
                              </div>
                              <div className="text-[10px] text-[var(--app-muted)]">
                                {Number.isFinite(new Date(b.maturity_date).getTime())
                                  ? `${Math.max(0, Math.ceil((new Date(b.maturity_date).getTime() - currentTimestamp) / (1000 * 60 * 60 * 24 * 365)))} yrs left`
                                  : "—"}
                              </div>
                            </div>
                          </td>

                          {/* 6. Holdings */}
                          <td className="py-3.5 px-4 text-right whitespace-nowrap">
                            <div className="space-y-0.5">
                              <div className="font-semibold text-[var(--app-fg)] text-xs">
                                {qty} {qty === 1 ? "unit" : "units"}
                              </div>
                              <div className="text-[10px] text-[var(--app-muted)]">
                                Avg: {formatINR(buyPrice)}
                              </div>
                              <div className="text-[10px] text-[var(--app-muted)]">
                                Face: {formatINR(Number(b.face_value))}
                              </div>
                            </div>
                          </td>

                          {/* 7. Valuation & P&L */}
                          <td className="py-3.5 px-4 text-right whitespace-nowrap">
                            <div className="space-y-0.5">
                              <div className="font-bold text-[var(--app-fg)] text-xs">
                                {formatINR(curVal)}
                              </div>
                              <div
                                className={`text-[10px] font-semibold flex items-center justify-end gap-0.5 ${
                                  pnl >= 0 ? "text-emerald-400" : "text-rose-400"
                                }`}
                              >
                                {pnl >= 0 ? "+" : ""}
                                {formatINR(pnl)} ({pnlPct !== null ? `${pnlPct.toFixed(1)}%` : "N/A"})
                              </div>
                            </div>
                          </td>

                          {/* 8. Actions (Coupon Payout, Edit, Delete) */}
                          <td className="py-3.5 px-4 text-center whitespace-nowrap">
                            <div className="flex items-center justify-center gap-1">
                              <Button
                                variant="ghost"
                                size="sm"
                                onClick={() => handleOpenCouponModal(b)}
                                className="text-xs text-emerald-600 hover:text-emerald-700 dark:text-emerald-400 dark:hover:text-emerald-300 px-2 py-1 h-auto"
                                title="Record interest credit"
                              >
                                <Receipt size={13} className="mr-1" />
                                Log Payout
                              </Button>
                              <button
                                type="button"
                                onClick={() => openEditBondModal(b)}
                                aria-label={`Edit ${b.name}`}
                                className="p-1.5 rounded-lg border border-[var(--app-border)] text-[var(--app-muted)] hover:text-[var(--app-fg)] hover:bg-[var(--app-card-elevated)] transition-colors"
                                title="Edit Bond"
                              >
                                <Pencil size={12} />
                              </button>
                              <button
                                type="button"
                                onClick={() => setDeleteConfirmBond(b)}
                                aria-label={`Delete ${b.name}`}
                                className="p-1.5 rounded-lg border border-rose-500/20 text-rose-400 hover:bg-rose-500/10 transition-colors cursor-pointer"
                                title="Delete Bond"
                              >
                                <Trash2 size={12} />
                              </button>
                            </div>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            </div>
          ) : (
            /* GRID VIEW */
            <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-4">
              {filteredHoldings.map((b) => {
                const qty = Number(b.quantity) || 0;
                const buyPrice = Number(b.avg_buy_price) || 0;
                const curPrice =
                  b.current_price !== null && b.current_price !== undefined ? Number(b.current_price) : buyPrice;
                const invested = Number(b.invested_amount) > 0 ? Number(b.invested_amount) : qty * buyPrice;
                const curVal = qty * curPrice;
                const pnl = curVal - invested;
                const pnlPct = invested > 0 ? (pnl / invested) * 100 : null;

                return (
                  <div
                    key={b.id}
                    className="rounded-2xl border border-[var(--app-border)] bg-[var(--app-card)] p-5 space-y-4 shadow-xs hover:border-[var(--app-border-hover)] transition-all"
                  >
                    <div className="flex items-start justify-between gap-3">
                      <div>
                        <div className="font-semibold text-sm text-[var(--app-fg)] flex items-center gap-1.5">
                          <span>{b.name}</span>
                          {b.tax_status === "TAX_FREE" && (
                            <Badge variant="emerald" size="xs">
                              Tax-Free
                            </Badge>
                          )}
                        </div>
                        <p className="text-xs text-[var(--app-muted)] mt-0.5">{b.issuer_name}</p>
                      </div>

                      <span className="text-[10px] font-semibold px-2 py-0.5 rounded-md bg-emerald-500/10 text-emerald-400 border border-emerald-500/20">
                        {formatBondCustodyLabel(b.platform, b.demat_broker)}
                      </span>
                    </div>

                    <div className="grid grid-cols-2 gap-3 py-2 border-y border-[var(--app-border-subtle)] text-xs">
                      <div>
                        <span className="text-[10px] text-[var(--app-muted)] block">Coupon Rate</span>
                        <span className="font-bold text-emerald-400 text-sm">
                          {Number(b.coupon_rate).toFixed(2)}% p.a.
                        </span>
                        <span className="text-[10px] text-[var(--app-muted)] block">
                          {b.coupon_frequency.replace(/_/g, " ")}
                        </span>
                      </div>

                      <div>
                        <span className="text-[10px] text-[var(--app-muted)] block">Valuation</span>
                        <span className="font-bold text-[var(--app-fg)] text-sm">{formatINR(curVal)}</span>
                        <span className={`text-[10px] font-semibold block ${pnl >= 0 ? "text-emerald-400" : "text-rose-400"}`}>
                          {pnl >= 0 ? "+" : ""}
                          {formatINR(pnl)} ({pnlPct !== null ? `${pnlPct.toFixed(1)}%` : "N/A"})
                        </span>
                      </div>
                    </div>

                    <div className="flex items-center justify-between text-xs text-[var(--app-muted)]">
                      <div>
                        <span className="text-[10px] block">Next Payout</span>
                        <span className="font-medium text-amber-400">
                          {b.next_coupon_date ? formatDate(b.next_coupon_date) : "Cumulative"}
                        </span>
                      </div>
                      <div className="text-right">
                        <span className="text-[10px] block">Maturity</span>
                        <span className="font-medium text-[var(--app-fg)]">{formatDate(b.maturity_date)}</span>
                      </div>
                    </div>

                    <div className="pt-2 flex items-center justify-between border-t border-[var(--app-border-subtle)]">
                      <div className="flex items-center gap-1.5">
                        <button
                          type="button"
                          onClick={() => handleCopyIsin(b.isin)}
                          className="font-mono text-[10px] text-[var(--app-muted)] hover:text-[var(--app-fg)] flex items-center gap-1 px-1.5 py-0.5 rounded bg-[var(--app-card-elevated)] border border-[var(--app-border-subtle)] cursor-pointer"
                        >
                          {copiedIsin === b.isin ? <Check size={10} className="text-emerald-400" /> : <Copy size={10} />}
                          <span>{b.isin}</span>
                        </button>
                      </div>

                      <div className="flex items-center gap-1">
                        <Button
                          variant="ghost"
                          size="sm"
                          onClick={() => handleOpenCouponModal(b)}
                          className="text-xs text-emerald-600 hover:text-emerald-700 dark:text-emerald-400 dark:hover:text-emerald-300 px-2 py-1 h-auto"
                        >
                          Log Payout
                        </Button>
                        <button
                          type="button"
                          onClick={() => openEditBondModal(b)}
                          aria-label={`Edit ${b.name}`}
                          className="p-1.5 rounded-lg border border-[var(--app-border)] text-[var(--app-muted)] hover:text-[var(--app-fg)]"
                          title="Edit Bond"
                        >
                          <Pencil size={12} />
                        </button>
                        <button
                          type="button"
                          onClick={() => setDeleteConfirmBond(b)}
                          aria-label={`Delete ${b.name}`}
                          className="p-1.5 rounded-lg border border-rose-500/20 text-rose-400 hover:bg-rose-500/10 cursor-pointer"
                          title="Delete Bond"
                        >
                          <Trash2 size={12} />
                        </button>
                      </div>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
          <FixedIncomeAnalyticsCard holdings={holdings} />
        </div>
      )}

      {/* 5B. TAB: BANK FIXED DEPOSITS */}
      {activeTab === "fds" && (
        <BankFixedDepositsPanel
          userId={user?.id}
          fixedDeposits={fixedDeposits}
          accounts={accounts}
          loading={loading}
          errorMsg={fdError}
          isModalOpen={isFdModalOpen}
          editingFd={editingFd}
          onOpenCreate={openCreateFdModal}
          onOpenEdit={openEditFdModal}
          onCloseModal={() => {
            setIsFdModalOpen(false);
            setEditingFd(null);
          }}
          onDataChanged={() => fetchData(false)}
        />
      )}

      {/* 6. TAB 2: COUPON & MATURITY CASH FLOW CALENDAR */}
      {activeTab === "calendar" && (
        <div className="space-y-6">
          <div className="rounded-2xl border border-[var(--app-border)] bg-[var(--app-card)] p-6 space-y-4">
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
              <div>
                <h3 className="text-sm font-bold text-[var(--app-fg)] flex items-center gap-2">
                  <CalendarClock size={16} className="text-amber-400" />
                  Upcoming Coupon Payouts &amp; FD Maturities
                </h3>
                <p className="text-xs text-[var(--app-muted)]">
                  Scheduled bond interest credits and active Bank Fixed Deposit maturity dates.
                </p>
              </div>

              <div className="text-right">
                <span className="text-[10px] text-[var(--app-muted)] block uppercase tracking-wider">
                  Annual Passive Cash Flow
                </span>
                <span className="text-base font-bold text-emerald-400">
                  {formatINR(combinedStats.totalAnnualIncome)}
                </span>
              </div>
            </div>

            {stats.upcomingCoupons.length === 0 && fdStats.upcomingMaturities.length === 0 ? (
              <EmptyState
                icon={<CalendarClock size={28} className="text-amber-400" />}
                title="No upcoming coupons or FD maturities"
                description="Demat bonds synced from Zerodha or Bank Fixed Deposits added under Bank Fixed Deposits will populate this schedule."
              />
            ) : (
              <div className="divide-y divide-[var(--app-border-subtle)]">
                {stats.upcomingCoupons.map((c, idx) => {
                  const d = new Date(c.nextDate);
                  const validDate = Number.isFinite(d.getTime());
                  const daysLeft = validDate
                    ? Math.max(0, Math.ceil((d.getTime() - currentTimestamp) / (1000 * 60 * 60 * 24)))
                    : 0;
                  const isSoon = validDate && daysLeft <= 30;

                  return (
                    <div
                      key={`${c.id}-${idx}`}
                      className="py-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3 hover:bg-[var(--app-card-hover)] px-2 rounded-xl transition-colors"
                    >
                      <div className="flex items-center gap-3">
                        <div
                          className={`w-12 h-12 rounded-xl flex flex-col items-center justify-center font-bold border ${
                            isSoon
                              ? "bg-amber-500/10 text-amber-400 border-amber-500/20"
                              : "bg-[var(--app-card-elevated)] text-[var(--app-fg)] border-[var(--app-border)]"
                          }`}
                        >
                          <span className="text-[10px] uppercase font-mono">
                            {validDate ? new Intl.DateTimeFormat("en-IN", { timeZone: "UTC", month: "short" }).format(d) : "—"}
                          </span>
                          <span className="text-base leading-none">{validDate ? d.getUTCDate() : "—"}</span>
                        </div>

                        <div className="space-y-0.5">
                          <div className="font-semibold text-xs text-[var(--app-fg)] flex items-center gap-2">
                            <span>{c.name}</span>
                            <span className="text-[10px] font-normal text-[var(--app-muted)]">({c.isin})</span>
                          </div>
                          <div className="text-[11px] text-[var(--app-muted)] flex items-center gap-2">
                            <span>{c.issuer}</span>
                            <span>•</span>
                            <span className="text-emerald-400 font-medium">{c.couponRate}% p.a.</span>
                            <span>•</span>
                            <span>{c.frequency.replace(/_/g, " ")}</span>
                          </div>
                        </div>
                      </div>

                      <div className="flex items-center justify-between sm:justify-end gap-4">
                        <div className="text-right">
                          <span className="text-xs font-bold text-emerald-400 block">
                            +{formatINR(c.expectedPayout)}
                          </span>
                          <span className="text-[10px] text-amber-400 font-medium">
                            {!validDate ? "Scheduled" : daysLeft === 0 ? "Due Today" : `In ${daysLeft} days`}
                          </span>
                        </div>

                        <Button
                          variant="outline"
                          size="sm"
                          onClick={() => {
                            const b = holdings.find((h) => h.id === c.id);
                            if (b) handleOpenCouponModal(b);
                          }}
                          leftIcon={<Receipt size={13} />}
                          className="text-xs text-emerald-400 border-emerald-500/30"
                        >
                          Mark Credited
                        </Button>
                      </div>
                    </div>
                  );
                })}

                {fdStats.upcomingMaturities.map((fd) => {
                  const d = new Date(fd.maturity_date);
                  const validDate = Number.isFinite(d.getTime());
                  const daysLeft =
                    typeof fd.days_to_maturity === "number"
                      ? fd.days_to_maturity
                      : validDate
                      ? Math.ceil((d.getTime() - currentTimestamp) / (1000 * 60 * 60 * 24))
                      : 0;
                  const isSoon = validDate && daysLeft >= 0 && daysLeft <= 60;
                  const matAmt =
                    Number(fd.computed_maturity_amount ?? fd.maturity_amount ?? fd.principal_amount) || 0;

                  return (
                    <div
                      key={`fd-cal-${fd.id}`}
                      className="py-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3 hover:bg-[var(--app-card-hover)] px-2 rounded-xl transition-colors"
                    >
                      <div className="flex items-center gap-3">
                        <div
                          className={`w-12 h-12 rounded-xl flex flex-col items-center justify-center font-bold border ${
                            isSoon
                              ? "bg-amber-500/10 text-amber-400 border-amber-500/20"
                              : "bg-sky-500/10 text-sky-400 border-sky-500/20"
                          }`}
                        >
                          <span className="text-[10px] uppercase font-mono">
                            {validDate ? new Intl.DateTimeFormat("en-IN", { timeZone: "UTC", month: "short" }).format(d) : "—"}
                          </span>
                          <span className="text-base leading-none">{validDate ? d.getUTCDate() : "—"}</span>
                        </div>

                        <div className="space-y-0.5">
                          <div className="font-semibold text-xs text-[var(--app-fg)] flex items-center gap-2">
                            <span>{fd.bank_name} Fixed Deposit</span>
                            {fd.deposit_name && (
                              <span className="text-[10px] font-normal text-[var(--app-muted)]">
                                ({fd.deposit_name})
                              </span>
                            )}
                            <Badge variant="sky" size="xs">
                              FD Maturity
                            </Badge>
                          </div>
                          <div className="text-[11px] text-[var(--app-muted)] flex items-center gap-2">
                            <span>Principal: {formatINR(Number(fd.principal_amount) || 0)}</span>
                            <span>•</span>
                            <span className="text-emerald-400 font-medium">
                              {Number(fd.interest_rate_pct).toFixed(2)}% p.a.
                            </span>
                            {fd.auto_renew && (
                              <>
                                <span>•</span>
                                <span>Auto-Renew</span>
                              </>
                            )}
                          </div>
                        </div>
                      </div>

                      <div className="flex items-center justify-between sm:justify-end gap-4">
                        <div className="text-right">
                          <span className="text-xs font-bold text-emerald-400 block">
                            {formatINR(matAmt)}
                          </span>
                          <span className="text-[10px] text-amber-400 font-medium">
                            {daysLeft < 0
                              ? `Matured ${Math.abs(daysLeft)}d ago`
                              : daysLeft === 0
                              ? "Matures Today"
                              : `In ${daysLeft} days`}
                          </span>
                        </div>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        </div>
      )}

      {/* 7. TAB 3: PORTFOLIO ANALYTICS VIEW */}
      {activeTab === "analytics" && (
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
          {/* Chart 1: Instrument Type Allocation */}
          <div className="rounded-2xl border border-[var(--app-border)] bg-[var(--app-card)] p-6 space-y-4">
            <h3 className="text-xs font-bold uppercase tracking-wider text-[var(--app-muted)]">
              Fixed Income Allocation by Type
            </h3>
            <InteractiveDonutChart
              title="Instruments"
              totalLabel="Portfolio Value"
              totalValue={combinedStats.totalValuation}
              segments={typeDonutSegments}
              formatter={formatINR}
              unitLabel="Type"
            />
          </div>

          {/* Chart 2: Credit Safety Breakdown */}
          <div className="rounded-2xl border border-[var(--app-border)] bg-[var(--app-card)] p-6 space-y-4">
            <h3 className="text-xs font-bold uppercase tracking-wider text-[var(--app-muted)]">
              Credit Safety &amp; Custody Breakdown
            </h3>
            <InteractiveDonutChart
              title="Ratings & Custody"
              totalLabel="Portfolio Value"
              totalValue={combinedStats.totalValuation}
              segments={ratingDonutSegments}
              formatter={formatINR}
              unitLabel="Category"
            />
          </div>

          {/* Yield & Duration Metrics */}
          <div className="rounded-2xl border border-[var(--app-border)] bg-[var(--app-card)] p-6 space-y-4 lg:col-span-2">
            <h3 className="text-xs font-bold uppercase tracking-wider text-[var(--app-muted)]">
              Yield & Performance Summary
            </h3>
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
              <div className="p-4 rounded-xl bg-[var(--app-card-elevated)] border border-[var(--app-border)]">
                <span className="text-[10px] text-[var(--app-muted)] uppercase tracking-wider block">
                  Weighted Fixed Income Yield
                </span>
                <span className="text-xl font-bold text-emerald-400 mt-1 block">
                  {combinedStats.weightedYield.toFixed(2)}%
                </span>
                <span className="text-[11px] text-[var(--app-muted)]">Blended annual rate across Bonds &amp; FDs</span>
              </div>

              <div className="p-4 rounded-xl bg-[var(--app-card-elevated)] border border-[var(--app-border)]">
                <span className="text-[10px] text-[var(--app-muted)] uppercase tracking-wider block">
                  Projected FD Maturity Value
                </span>
                <span className="text-xl font-bold text-sky-400 mt-1 block">
                  {fdStats.activeCount > 0
                    ? formatINR(fdStats.totalMaturity)
                    : stats.weightedYtm > 0
                    ? `${stats.weightedYtm.toFixed(2)}% YTM`
                    : "N/A"}
                </span>
                <span className="text-[11px] text-[var(--app-muted)]">
                  {fdStats.activeCount > 0
                    ? `${fdStats.activeCount} active bank FD(s)`
                    : "Bond Yield to Maturity"}
                </span>
              </div>

              <div className="p-4 rounded-xl bg-[var(--app-card-elevated)] border border-[var(--app-border)]">
                <span className="text-[10px] text-[var(--app-muted)] uppercase tracking-wider block">
                  Custody &amp; Banks
                </span>
                <span className="text-xl font-bold text-emerald-400 mt-1 block truncate">
                  {[
                    ...Array.from(new Set(holdings.filter((h) => Number(h.quantity) > 0).map((h) => h.platform))),
                    ...fdStats.banks,
                  ].join(", ") || "Demat / Bank"}
                </span>
                <span className="text-[11px] text-[var(--app-muted)]">
                  {[
                    holdings.length > 0 ? "CDSL / NSDL Demat" : null,
                    fdStats.activeCount > 0 ? `${fdStats.activeCount} Bank FD(s)` : null,
                  ]
                    .filter(Boolean)
                    .join(" • ") || "Zerodha Demat & Bank FDs"}
                </span>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* 8. TAB 4: TRANSACTIONS VIEW */}
      {activeTab === "transactions" && (
        <div className="space-y-4">
          {transactions.length === 0 ? (
            <EmptyState
              icon={<History size={28} className="text-sky-400" />}
              title="No bond transactions recorded"
              description="Historical buys, sales, or coupon payouts will appear here automatically."
            />
          ) : (
            <div className="rounded-2xl border border-[var(--app-border)] bg-[var(--app-card)] overflow-hidden shadow-xs">
              <div className="overflow-x-auto">
                <table className="w-full text-left text-xs min-w-[680px]">
                <thead className="bg-[var(--app-card-elevated)] border-b border-[var(--app-border)] text-[var(--app-muted)] font-semibold uppercase tracking-wider text-[10px]">
                  <tr>
                    <th className="py-3 px-4">Date</th>
                    <th className="py-3 px-4">Type</th>
                    <th className="py-3 px-4">Bond</th>
                    <th className="py-3 px-4">Custody</th>
                    <th className="py-3 px-4 text-right">Units</th>
                    <th className="py-3 px-4 text-right">Amount</th>
                    <th className="py-3 px-4">Notes</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[var(--app-border-subtle)]">
                  {transactions.map((tx) => (
                    <tr key={tx.id} className="hover:bg-[var(--app-card-hover)] transition-colors">
                      <td className="py-3 px-4 font-mono text-[11px] text-[var(--app-muted)] whitespace-nowrap">
                        {formatDate(tx.transaction_date)}
                      </td>
                      <td className="py-3 px-4 whitespace-nowrap">
                        <span
                          className={`px-2 py-0.5 rounded text-[10px] font-bold ${
                            tx.type === "COUPON_PAYOUT"
                              ? "bg-emerald-500/10 text-emerald-400 border border-emerald-500/20"
                              : tx.type === "BUY"
                              ? "bg-sky-500/10 text-sky-400 border border-sky-500/20"
                              : "bg-rose-500/10 text-rose-400 border border-rose-500/20"
                          }`}
                        >
                          {tx.type.replace(/_/g, " ")}
                        </span>
                      </td>
                      <td className="py-3 px-4">
                        <div className="font-semibold text-[var(--app-fg)]">{tx.bond_holdings?.name || tx.isin}</div>
                        <div className="text-[10px] text-[var(--app-muted)] font-mono">{tx.isin}</div>
                      </td>
                      <td className="py-3 px-4 text-[11px] text-[var(--app-muted)]">
                        {(() => {
                          const matched = holdings.find((h) => h.id === tx.holding_id || h.isin === tx.isin);
                          return matched
                            ? formatBondCustodyLabel(matched.platform, matched.demat_broker)
                            : "Demat Custody";
                        })()}
                      </td>
                      <td className="py-3 px-4 text-right font-mono text-[11px]">
                        {tx.type === "COUPON_PAYOUT" ? "-" : tx.quantity}
                      </td>
                      <td className="py-3 px-4 text-right font-bold text-xs whitespace-nowrap">
                        <span className={tx.type === "COUPON_PAYOUT" ? "text-emerald-400" : "text-[var(--app-fg)]"}>
                          {tx.type === "COUPON_PAYOUT" ? "+" : ""}
                          {formatINR(Number(tx.amount))}
                        </span>
                      </td>
                      <td className="py-3 px-4 text-[11px] text-[var(--app-muted)] max-w-xs truncate">
                        {tx.notes || "-"}
                      </td>
                    </tr>
                  ))}
                </tbody>
                </table>
              </div>
            </div>
          )}
        </div>
      )}

      {/* LIGHTWEIGHT MODAL: LOG COUPON INTEREST CREDITED */}
      <Modal
        isOpen={isCouponModalOpen}
        onClose={() => !savingTransaction && setIsCouponModalOpen(false)}
        title="Record Interest Received"
        description="Log coupon payment credited to your bank account or Zerodha balance."
        size="md"
      >
        {selectedHoldingForCoupon && (
          <form onSubmit={handleSaveCouponPayout} className="space-y-2.5">
            <div className="p-2.5 rounded-xl bg-[var(--app-card-elevated)] border border-[var(--app-border)] space-y-0.5">
              <span className="font-semibold text-xs text-[var(--app-fg)]">
                {selectedHoldingForCoupon.name}
              </span>
              <div className="text-[11px] text-[var(--app-muted)] flex items-center gap-1.5">
                <span>Coupon: {selectedHoldingForCoupon.coupon_rate}% p.a.</span>
                <span>•</span>
                <span>{selectedHoldingForCoupon.coupon_frequency}</span>
              </div>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
              <Input
                label="Interest Received (₹) *"
                type="number"
                step="any"
                min="0.01"
                value={couponPayoutAmount}
                onChange={(e) => setCouponPayoutAmount(e.target.value)}
                required
                autoFocus
              />

              <Input
                label="Payout Credit Date *"
                type="date"
                value={couponPayoutDate}
                onChange={(e) => setCouponPayoutDate(e.target.value)}
                required
              />
            </div>

            <div className="flex items-center gap-2 pt-0.5">
              <input
                type="checkbox"
                id="advanceCoupon"
                checked={autoAdvanceCoupon}
                onChange={(e) => setAutoAdvanceCoupon(e.target.checked)}
                className="rounded accent-[var(--app-accent)]"
              />
              <label htmlFor="advanceCoupon" className="text-xs text-[var(--app-fg)] cursor-pointer">
                Automatically advance next coupon date ({selectedHoldingForCoupon.coupon_frequency})
              </label>
            </div>

            <div className="flex items-center justify-end gap-2 pt-2.5 border-t border-[var(--app-border)]">
              <Button type="button" variant="outline" size="sm" disabled={savingTransaction} onClick={() => setIsCouponModalOpen(false)}>
                Cancel
              </Button>
              <Button type="submit" variant="primary" size="sm" disabled={savingTransaction}>
                {savingTransaction ? "Recording..." : "Confirm & Save"}
              </Button>
            </div>
          </form>
        )}
      </Modal>

      {/* MODAL: ADD / EDIT BOND HOLDING */}
      <Modal
        isOpen={isBondModalOpen}
        onClose={() => !savingBond && setIsBondModalOpen(false)}
        title={editingBond ? `Edit Bond (${editingBond.isin})` : "Add Bond / SGB Holding"}
        description={
          editingBond
            ? "Update coupon terms, valuation price, custody broker, or notes."
            : "Add a corporate bond, NCD, SGB, or sovereign G-Sec manually."
        }
        size="lg"
        footer={
          <div className="flex items-center justify-end gap-2">
            <Button type="button" variant="outline" size="sm" disabled={savingBond} onClick={() => setIsBondModalOpen(false)}>
              Cancel
            </Button>
            <Button type="submit" form="bond-edit-form" variant="primary" size="sm" disabled={savingBond}>
              {savingBond ? "Saving..." : editingBond ? "Save Changes" : "Add Bond Holding"}
            </Button>
          </div>
        }
      >
        <form id="bond-edit-form" onSubmit={handleSaveBond} className="space-y-3">
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5">
            <Input
              label="ISIN *"
              placeholder="e.g. INE134E08KJ9"
              value={bondIsin}
              onChange={(e) => setBondIsin(e.target.value.toUpperCase())}
              disabled={Boolean(editingBond)}
              required
            />
            <Input
              label="Bond Name *"
              placeholder="e.g. Power Finance Corp 7.50% 2033"
              value={bondName}
              onChange={(e) => setBondName(e.target.value)}
              required
            />
            <Input
              label="Issuer Name *"
              placeholder="e.g. Power Finance Corporation"
              value={bondIssuer}
              onChange={(e) => setBondIssuer(e.target.value)}
              required
            />
          </div>

          <div className="grid grid-cols-2 sm:grid-cols-4 gap-2.5">
            <Input
              label="Quantity *"
              type="number"
              step="any"
              min={editingBond ? "0" : "0.0001"}
              value={bondQuantity}
              onChange={(e) => setBondQuantity(e.target.value)}
              required
            />
            <Input
              label="Avg Buy Price"
              type="number"
              step="any"
              min="0"
              value={bondAvgPrice}
              onChange={(e) => setBondAvgPrice(e.target.value)}
            />
            <Input
              label="Current Price"
              type="number"
              step="any"
              min="0"
              value={bondCurPrice}
              onChange={(e) => setBondCurPrice(e.target.value)}
            />
            <Input
              label="Coupon Rate (%)"
              type="number"
              step="0.01"
              min="0"
              value={bondCouponRate}
              onChange={(e) => setBondCouponRate(e.target.value)}
            />
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
            <div>
              <label className="block text-[11px] font-semibold uppercase tracking-wider text-[var(--app-muted)] mb-1">
                Bond Type
              </label>
              <select
                value={bondType}
                onChange={(e) => setBondType(e.target.value as BondHolding["bond_type"])}
                className="w-full h-9 px-3 rounded-xl bg-[var(--app-bg)] border border-[var(--app-border)] text-xs text-[var(--app-fg)]"
              >
                <option value="CORPORATE">CORPORATE</option>
                <option value="GOVERNMENT">GOVERNMENT</option>
                <option value="STATE_DEVELOPMENT">STATE DEVELOPMENT</option>
                <option value="SGB">SGB</option>
                <option value="TAX_FREE">TAX FREE</option>
                <option value="OTHER">OTHER</option>
              </select>
            </div>
            <Input
              label="Maturity Date *"
              type="date"
              value={bondMaturityDate}
              onChange={(e) => setBondMaturityDate(e.target.value)}
              required
            />
          </div>

          <OptionalFormSection
            key={editingBond?.id ?? "closed-bond"}
            title="Custody, Rating & Coupon Schedule (Optional)"
            summary="Platform, broker, face value, YTM, rating, tax status, notes"
          >
            <div className="grid grid-cols-2 sm:grid-cols-4 gap-2.5">
              <div>
                <label className="block text-[11px] font-semibold uppercase tracking-wider text-[var(--app-muted)] mb-1">
                  Platform &amp; Custody
                </label>
                <select
                  value={bondPlatform}
                  onChange={(e) => setBondPlatform(e.target.value as BondHolding["platform"])}
                  className="w-full h-9 px-3 rounded-xl bg-[var(--app-bg)] border border-[var(--app-border)] text-xs text-[var(--app-fg)]"
                >
                  <option value="INDIABONDS">IndiaBonds</option>
                  <option value="GOLDENPI">GoldenPi</option>
                  <option value="ZERODHA">Zerodha Kite / Demat</option>
                  <option value="WINT_WEALTH">Wint Wealth</option>
                  <option value="OTHER">Other Platform</option>
                </select>
              </div>
              <Input
                label="Demat Broker"
                placeholder="e.g. Zerodha / CDSL"
                value={bondBroker}
                onChange={(e) => setBondBroker(e.target.value)}
              />
              <Input
                label="Face Value (INR)"
                type="number"
                step="any"
                min="1"
                value={bondFaceValue}
                onChange={(e) => setBondFaceValue(e.target.value)}
              />
              <Input
                label="YTM (%)"
                type="number"
                step="0.01"
                min="0"
                value={bondYtm}
                onChange={(e) => setBondYtm(e.target.value)}
              />
            </div>

            <div className="grid grid-cols-2 sm:grid-cols-4 gap-2.5">
              <div>
                <label className="block text-[11px] font-semibold uppercase tracking-wider text-[var(--app-muted)] mb-1">
                  Frequency
                </label>
                <select
                  value={bondFrequency}
                  onChange={(e) => setBondFrequency(e.target.value as BondHolding["coupon_frequency"])}
                  className="w-full h-9 px-3 rounded-xl bg-[var(--app-bg)] border border-[var(--app-border)] text-xs text-[var(--app-fg)]"
                >
                  <option value="MONTHLY">MONTHLY</option>
                  <option value="QUARTERLY">QUARTERLY</option>
                  <option value="SEMI_ANNUAL">SEMI ANNUAL</option>
                  <option value="ANNUAL">ANNUAL</option>
                  <option value="CUMULATIVE_AT_MATURITY">CUMULATIVE</option>
                </select>
              </div>
              <Input
                label="Next Payout Date"
                type="date"
                value={bondNextDate}
                onChange={(e) => setBondNextDate(e.target.value)}
              />
              <Input
                label="Credit Rating"
                placeholder="e.g. CRISIL AAA"
                value={bondRating}
                onChange={(e) => setBondRating(e.target.value)}
              />
              <div>
                <label className="block text-[11px] font-semibold uppercase tracking-wider text-[var(--app-muted)] mb-1">
                  Tax Status
                </label>
                <select
                  value={bondTaxStatus}
                  onChange={(e) => setBondTaxStatus(e.target.value as BondHolding["tax_status"])}
                  className="w-full h-9 px-3 rounded-xl bg-[var(--app-bg)] border border-[var(--app-border)] text-xs text-[var(--app-fg)]"
                >
                  <option value="TAXABLE">TAXABLE</option>
                  <option value="TAX_FREE">TAX FREE</option>
                  <option value="TDS_EXEMPT">TDS EXEMPT</option>
                </select>
              </div>
            </div>

            <Input
              label="Notes"
              placeholder="Seniority, call option date, Demat order reference..."
              value={bondNotes}
              onChange={(e) => setBondNotes(e.target.value)}
            />
          </OptionalFormSection>
        </form>
      </Modal>

      <Modal
        isOpen={Boolean(deleteConfirmBond)}
        onClose={() => !deletingBond && setDeleteConfirmBond(null)}
        title="Delete Bond Holding"
        size="sm"
      >
        <div className="space-y-4">
          <p className="text-xs text-[var(--app-muted)] leading-relaxed">
            Delete <span className="font-semibold text-[var(--app-fg)]">{deleteConfirmBond?.name}</span> (
            <span className="font-mono">{deleteConfirmBond?.isin}</span>) from your fixed-income portfolio?
          </p>
          <div className="flex items-center justify-end gap-2 pt-2 border-t border-[var(--app-border-subtle)]">
            <Button type="button" variant="ghost" size="sm" disabled={deletingBond} onClick={() => setDeleteConfirmBond(null)}>
              Cancel
            </Button>
            <Button type="button" variant="danger" size="sm" loading={deletingBond} onClick={() => void confirmDeleteBond()}>
              Delete Bond
            </Button>
          </div>
        </div>
      </Modal>
    </div>
  );
}
