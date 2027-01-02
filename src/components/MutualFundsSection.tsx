"use client";

import React, { useState, useEffect, useMemo, useCallback, useRef } from "react";
import { addMoney, formatINRFlex as formatINR, mulMoney, percentMoney, roundMoney, subMoney } from "@/utils/money";
import { autoSyncZerodhaIfConnected } from "@/utils/zerodhaSyncClient";
import { formatLastUpdatedStamp, getLocalDateString } from "@/utils/monthUtils";
import { readJsonSafe, extractApiErrorMessage } from "@/utils/apiClient";
import {
  Coins,
  RefreshCw,
  PieChart as PieChartIcon,
  History,
  ShieldCheck,
  List,
  Calendar,
  Wallet,
  Pencil,
  Trash2,
  TrendingUp,
  Plus,
} from "lucide-react";

const REFERENCE_BENCHMARKS = [
  { id: "NIFTY_50_TRI", name: "Nifty 50 TRI (Long-term Reference)", annualCagrPct: 12.5 },
  { id: "CRISIL_GILT", name: "CRISIL 10Y Gilt Index Reference", annualCagrPct: 7.2 },
  { id: "IN_INFLATION", name: "Indian CPI Inflation Reference", annualCagrPct: 6.0 },
] as const;

interface MutualFundOverlapReport {
  fundCount: number;
  pairs: Array<{ schemeA: string; schemeB: string; overlapScorePct: number; reason: string }>;
  redundantPairCount: number;
  amcConcentration: Array<{ amc: string; weightPct: number; value: number }>;
  categoryConcentration: Array<{ category: string; weightPct: number; value: number }>;
}

interface BenchmarkComparisonResult {
  portfolioReturnPct: number;
  benchmarkName: string;
  benchmarkReferenceAnnualPct: number;
  excessReturnPct: number;
  outperforming: boolean;
  disclaimer: string;
}
import { EmailStatementStatusBanner, useEmailStatementSync } from "@/components/EmailStatementStatusBanner";
import { getFreshAccessToken } from "@/utils/supabase/client";
import { useAuth } from "@/context/AuthContext";
import { useToast } from "@/context/ToastContext";
import { Button } from "@/components/ui/Button";
import { PageHeader } from "@/components/ui/PageHeader";
import { StatCard } from "@/components/ui/StatCard";
import { EmptyState } from "@/components/ui/EmptyState";
import { Skeleton, StatCardSkeleton } from "@/components/ui/Skeleton";
import { Modal } from "@/components/ui/Modal";
import { OptionalFormSection } from "@/components/ui/OptionalFormSection";
import { Input } from "@/components/ui/Input";
import { invalidateAllFinancialCache } from "@/utils/cacheClient";
import InteractiveDonutChart, { DonutSegment } from "@/components/charts/InteractiveDonutChart";
import {
  DISTINCT_CHART_PALETTE,
  buildDistinctColorMap,
  ensureDistinctSegmentColors,
  getCategoryColor,
} from "@/utils/chartColors";

export interface MutualFundHolding {
  id: string;
  user_id: string;
  scheme_code: string;
  scheme_name: string;
  fund_house: string;
  category: string;
  sub_category?: string | null;
  plan_type: "Direct" | "Regular";
  dividend_option: "Growth" | "IDCW" | "Bonus";
  folio_number: string;
  units: number;
  avg_nav: number;
  invested_amount: number;
  current_nav: number;
  previous_nav?: number;
  nav_date?: string | null;
  isin?: string | null;
  is_sip_active: boolean;
  sip_amount: number;
  sip_frequency: "WEEKLY" | "MONTHLY" | "QUARTERLY";
  sip_day: number;
  sip_step_up_percent: number;
  account_id?: string | null;
  notes?: string | null;
  classification_source?: string | null;
  source_reference?: string | null;
  classification_date?: string | null;
  created_at: string;
  updated_at: string;
}

export interface MutualFundSearchResult {
  schemeCode: string;
  schemeName: string;
  fundHouse: string;
  category: string;
  assetClass: string;
  planType: "Direct" | "Regular";
}

export interface PortfolioQuantMetrics {
  calculation_status?: string;
  metric_statuses?: {
    absolute_return?: string;
    cagr?: string;
    xirr?: string;
    realized_pnl?: string;
    market_valuation?: string;
  };
  absolute_return_percent?: number;
  absolute_return_percent_defined?: number | null;
  absolute_return_status?: string;
  cagr_percent: number | null;
  cagr_applicable?: boolean;
  cagr_inapplicable_reason?: string | null;
  xirr_percent: number | null;
  xirr_status?: string;
  realized_pnl_incomplete?: boolean;
  unpriced_holdings_count?: number;
  total_pnl?: string;
  unrealized_pnl?: string;
  realized_pnl?: string;
  portfolio_holding_years: number;
  _engine?: string;
  concentration_analytics?: {
    herfindahl_index_hhi: number;
    effective_number_of_bets: number;
    concentration_tier: string;
  };
  mf_overlap?: MutualFundOverlapReport;
  benchmark_comparison?: BenchmarkComparisonResult;
}

export interface MutualFundTransaction {
  id: string;
  user_id: string;
  holding_id: string;
  scheme_code: string;
  scheme_name: string;
  type: "SIP" | "BUY" | "SELL" | "SWITCH_IN" | "SWITCH_OUT";
  units: number;
  nav: number;
  amount: number;
  stamp_duty: number;
  transaction_date: string;
  notes?: string | null;
  created_at: string;
}

export interface NavQuote {
  schemeCode: string;
  schemeName: string;
  fundHouse: string;
  category: string;
  assetClass: "Equity" | "Debt" | "Hybrid" | "Commodity" | "Other";
  currentNav: number;
  previousNav: number;
  change: number;
  changePercent: number;
  navDate: string;
  lastUpdated: string;
  isin?: string | null;
}

const CATEGORY_COLORS: Record<string, string> = {
  "Flexi Cap": "#6366F1", // Indigo
  "Small Cap": "#EF4444", // Crimson Red
  "Mid Cap": "#F59E0B", // Amber Gold
  "Large Cap": "#3B82F6", // Royal Blue
  "Large & Mid Cap": "#06B6D4", // Cyan Aqua
  "ELSS (Tax Saver)": "#10B981", // Emerald Green
  "Index Fund": "#A855F7", // Amethyst Purple
  "Value & Contra": "#EC4899", // Hot Pink
  "Hybrid / Balanced": "#84CC16", // Chartreuse Lime
  "Debt & Liquid": "#64748B", // Cool Slate
  "Commodities": "#EAB308", // Canary Yellow
  "International FoF": "#F97316", // Deep Orange
  "Equity (Other)": "#D946EF", // Fuchsia Orchid
};

const AMC_COLORS = DISTINCT_CHART_PALETTE;

export default function MutualFundsSection() {
  const { user } = useAuth();
  const { showToast } = useToast();

  // Holdings & Quotes State
  const [holdings, setHoldings] = useState<MutualFundHolding[]>([]);
  const [transactions, setTransactions] = useState<MutualFundTransaction[]>([]);
  const [quotes, setQuotes] = useState<Record<string, NavQuote>>({});

  // UI state
  const [loading, setLoading] = useState(true);
  const [lastUpdatedAt, setLastUpdatedAt] = useState<number | null>(null);
  const inFlightRef = useRef<boolean>(false);
  const pendingRefetchRef = useRef<boolean>(false);
  const autoSyncedRef = useRef<boolean>(false);
  const isMountedRef = useRef<boolean>(true);
  const activeUserIdRef = useRef<string | null>(user?.id ?? null);
  const holdingsRef = useRef<MutualFundHolding[]>(holdings);
  const [deleteConfirmMf, setDeleteConfirmMf] = useState<MutualFundHolding | null>(null);
  const [deletingMf, setDeletingMf] = useState(false);
  const [selectedBenchmark, setSelectedBenchmark] = useState<(typeof REFERENCE_BENCHMARKS)[number]["id"]>("NIFTY_50_TRI");
  const [mfTradeModalOpen, setMfTradeModalOpen] = useState(false);
  const [mfTradeScheme, setMfTradeScheme] = useState("");
  const [mfTradeType, setMfTradeType] = useState<"BUY" | "SELL" | "DIVIDEND" | "SWITCH_IN" | "SWITCH_OUT">("BUY");
  const [mfTradeUnits, setMfTradeUnits] = useState("");
  const [mfTradeNav, setMfTradeNav] = useState("");
  const [mfTradeDate, setMfTradeDate] = useState(() => getLocalDateString(new Date(), "Asia/Kolkata"));
  const [savingMfTrade, setSavingMfTrade] = useState(false);

  useEffect(() => {
    holdingsRef.current = holdings;
  }, [holdings]);

  // Portfolio quantitative metrics (XIRR / CAGR / HHI)
  const [rawQuantMetrics, setQuantMetrics] = useState<PortfolioQuantMetrics | null>(null);
  const quantMetrics = holdings.length === 0 ? null : rawQuantMetrics;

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
      setQuotes({});
      setQuantMetrics(null);
      setLoading(false);
    }
  }

  useEffect(() => {
    activeUserIdRef.current = user?.id ?? null;
    autoSyncedRef.current = false;
  }, [user]);
  const [syncingZerodha, setSyncingZerodha] = useState(false);
  const [viewTab, setViewTab] = useState<string>("holdings");
  const [displayMode] = useState<"table" | "grid">("table");
  const [showExited, setShowExited] = useState(false);
  const emailSync = useEmailStatementSync({
    scope: "investments",
    onSynced: () => fetchData(),
  });

  // Add / Edit Mutual Fund Modal State
  const [mfModalOpen, setMfModalOpen] = useState(false);
  const [editingMf, setEditingMf] = useState<MutualFundHolding | null>(null);
  const [savingMf, setSavingMf] = useState(false);
  const [amfiQuery, setAmfiQuery] = useState("");
  const [amfiResults, setAmfiResults] = useState<MutualFundSearchResult[]>([]);
  const [searchingAmfi, setSearchingAmfi] = useState(false);
  const [showAmfiDropdown, setShowAmfiDropdown] = useState(false);
  const [mfSchemeCode, setMfSchemeCode] = useState("");
  const [mfSchemeName, setMfSchemeName] = useState("");
  const [mfFundHouse, setMfFundHouse] = useState("Other");
  const [mfCategory, setMfCategory] = useState("Flexi Cap");
  const [mfSubCategory, setMfSubCategory] = useState("");
  const [mfPlanType, setMfPlanType] = useState<"Direct" | "Regular">("Direct");
  const [mfDividendOption, setMfDividendOption] = useState<"Growth" | "IDCW" | "Bonus">("Growth");
  const [mfFolioNumber, setMfFolioNumber] = useState("MANUAL_FOLIO");
  const [mfUnits, setMfUnits] = useState("");
  const [mfAvgNav, setMfAvgNav] = useState("");
  const [mfCurrentNav, setMfCurrentNav] = useState("");
  const [mfIsSipActive, setMfIsSipActive] = useState(false);
  const [mfSipAmount, setMfSipAmount] = useState("");
  const [mfSipFrequency, setMfSipFrequency] = useState<"WEEKLY" | "MONTHLY" | "QUARTERLY">("MONTHLY");
  const [mfSipDay, setMfSipDay] = useState("5");
  const [mfSipStepUp, setMfSipStepUp] = useState("0");
  const [mfTxDate, setMfTxDate] = useState(() => getLocalDateString(new Date(), "Asia/Kolkata"));
  const [mfNotes, setMfNotes] = useState("");

  // Formatters

  const formatNumber = useCallback((val: number, maxDigits = 3) => {
    return new Intl.NumberFormat("en-IN", {
      maximumFractionDigits: maxDigits,
    }).format(val);
  }, []);

  // Fetch live NAV quotes from MFAPI (chunked in batches of 30 active schemes)
  const fetchNavsForHoldings = useCallback(async (holdingsList: MutualFundHolding[], notify = true) => {
    const activeCodes = Array.from(
      new Set(
        holdingsList
          .filter((h) => Number(h.units) > 0 && h.scheme_code)
          .map((h) => h.scheme_code)
      )
    );
    if (activeCodes.length === 0) return;
    const reqUserId = activeUserIdRef.current;
    try {
      const chunks: string[][] = [];
      for (let i = 0; i < activeCodes.length; i += 30) {
        chunks.push(activeCodes.slice(i, i + 30));
      }

      const mergedQuotes: Record<string, NavQuote> = {};
      let hadError = false;
      const chunkResults = await Promise.all(
        chunks.map(async (chunk) => {
          const res = await fetch(`/api/v1/mutual-funds/nav?codes=${encodeURIComponent(chunk.join(","))}`);
          if (!res.ok) {
            return { ok: false as const, quotes: null };
          }
          const json = await readJsonSafe<{ quotes?: Record<string, NavQuote> }>(res);
          return { ok: true as const, quotes: json?.quotes ?? null };
        })
      );
      for (const result of chunkResults) {
        if (!result.ok) {
          hadError = true;
          continue;
        }
        if (result.quotes) {
          Object.assign(mergedQuotes, result.quotes);
        }
      }

      if (!isMountedRef.current || activeUserIdRef.current !== reqUserId) return;
      if (Object.keys(mergedQuotes).length > 0) {
        setQuotes((prev) => ({ ...prev, ...mergedQuotes }));
      }
      if (notify) {
        if (hadError && Object.keys(mergedQuotes).length === 0) {
          showToast("AMFI Notice", "Could not refresh live AMFI NAVs. Displaying last recorded valuations.", "warning");
        } else {
          showToast("AMFI NAVs Updated", "Latest mutual fund Net Asset Values loaded successfully.", "success");
        }
      }
    } catch (err) {
      console.warn("[MF NAV] Batch fetch failed:", err);
      if (notify) {
        showToast("AMFI Notice", "Could not refresh live AMFI NAVs. Displaying last recorded valuations.", "warning");
      }
    }
  }, [showToast]);

  // Fetch initial data: holdings, transactions, accounts
  const fetchData = useCallback(async () => {
    if (!user) return;
    const reqUserId = user.id;
    if (inFlightRef.current) {
      pendingRefetchRef.current = true;
      return;
    }
    inFlightRef.current = true;
    try {
      if (holdingsRef.current.length === 0) {
        setLoading(true);
      }
      const accessToken = await getFreshAccessToken();
      const headers: Record<string, string> = {};
      if (accessToken) {
        headers["Authorization"] = `Bearer ${accessToken}`;
      }

      const holdingsRes = await fetch("/api/v1/mutual-funds/holdings", { headers });

      if (!isMountedRef.current || activeUserIdRef.current !== reqUserId) return;

      if (!holdingsRes.ok) {
        throw new Error(`HTTP ${holdingsRes.status}`);
      }
      const json = await readJsonSafe<{ holdings?: MutualFundHolding[]; transactions?: MutualFundTransaction[] }>(holdingsRes);
      const holdingsData: MutualFundHolding[] = json?.holdings || [];
      setHoldings(holdingsData);
      setTransactions(json?.transactions || []);
      setLastUpdatedAt(Date.now());

      // Immediately fetch live NAVs for all holdings
      if (holdingsData.length > 0) {
        void fetchNavsForHoldings(holdingsData, false);
      }
    } catch (err) {
      if (!isMountedRef.current || activeUserIdRef.current !== reqUserId) return;
      console.error("[Mutual Funds] Error loading portfolio:", err);
      showToast("Portfolio Load Failed", "Failed to load mutual funds portfolio.", "error");
    } finally {
      inFlightRef.current = false;
      if (isMountedRef.current && activeUserIdRef.current === reqUserId) {
        setLoading(false);
        if (pendingRefetchRef.current) {
          pendingRefetchRef.current = false;
          void fetchData();
        }
      } else {
        pendingRefetchRef.current = false;
      }
    }
  }, [user, showToast, fetchNavsForHoldings]);

  useEffect(() => {
    if (!user) return;
    void fetchData();
    // Silent background auto-sync from Zerodha only once when session is active
    if (!autoSyncedRef.current) {
      autoSyncedRef.current = true;
      (async () => {
        const accessToken = await getFreshAccessToken();
        const synced = await autoSyncZerodhaIfConnected(accessToken);
        if (synced && isMountedRef.current && activeUserIdRef.current === user.id) {
          void fetchData();
        }
      })();
    }
  }, [user, fetchData]);

  useEffect(() => {
    if (typeof window === "undefined") return;
    const handleDataUpdated = () => {
      void fetchData();
    };
    window.addEventListener("arthax:financial_data_updated", handleDataUpdated);
    return () => window.removeEventListener("arthax:financial_data_updated", handleDataUpdated);
  }, [fetchData]);

  // Sync Coin DEMAT Mutual Funds directly from Zerodha Kite API
  const handleSyncZerodha = async () => {
    setSyncingZerodha(true);
    try {
      const accessToken = await getFreshAccessToken();
      const headers: Record<string, string> = { "Content-Type": "application/json" };
      if (accessToken) {
        headers["Authorization"] = `Bearer ${accessToken}`;
      }

      const res = await fetch("/api/v1/integrations/zerodha/sync", { method: "POST", headers });
      const json = await res.json();
      if (!res.ok || !json.success) {
        const errorMsg =
          json.error?.message ||
          (typeof json.error === "string" ? json.error : null) ||
          "Failed to sync Zerodha Coin portfolio";
        throw new Error(errorMsg);
      }
      const count = json.data?.mfSynced ?? 0;
      showToast(
        "Zerodha Coin Synced!",
        count > 0
          ? `Successfully synced ${count} mutual funds from Zerodha Coin.`
          : `Zerodha Coin sync completed! No active mutual fund holdings in Zerodha DEMAT.`,
        "success"
      );
      await invalidateAllFinancialCache(user?.id);
      await fetchData();
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : "Failed to sync Zerodha mutual funds";
      showToast("Zerodha Coin Sync Failed", msg, "error");
    } finally {
      setSyncingZerodha(false);
    }
  };

  // Debounced live AMFI scheme search for Add Mutual Fund modal (with AbortController against stale responses)
  useEffect(() => {
    if (!mfModalOpen || editingMf) return;
    const trimmed = amfiQuery.trim();
    if (trimmed.length < 2) {
      const t = setTimeout(() => {
        setAmfiResults([]);
        setShowAmfiDropdown(false);
      }, 0);
      return () => clearTimeout(t);
    }
    const controller = new AbortController();
    const timer = setTimeout(async () => {
      setSearchingAmfi(true);
      try {
        const res = await fetch(`/api/v1/mutual-funds/search?q=${encodeURIComponent(trimmed)}`, {
          signal: controller.signal,
        });
        if (res.ok && !controller.signal.aborted) {
          const json = await readJsonSafe<{ results?: MutualFundSearchResult[] }>(res);
          const list: MutualFundSearchResult[] = json?.results || [];
          setAmfiResults(list);
          setShowAmfiDropdown(list.length > 0);
        }
      } catch (err) {
        if (err instanceof DOMException && err.name === "AbortError") return;
        setAmfiResults([]);
      } finally {
        if (!controller.signal.aborted) {
          setSearchingAmfi(false);
        }
      }
    }, 300);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [amfiQuery, mfModalOpen, editingMf]);

  // Compute quantitative XIRR / CAGR / HHI metrics via calculation engine
  useEffect(() => {
    if (holdings.length === 0) {
      return;
    }
    let cancelled = false;
    const controller = new AbortController();
    const timer = setTimeout(() => {
      void (async () => {
        try {
          const accessToken = await getFreshAccessToken();
          const headers: Record<string, string> = { "Content-Type": "application/json" };
          if (accessToken) headers["Authorization"] = `Bearer ${accessToken}`;

          const enrichedHoldings = holdings.map((h) => {
            const liveNav = quotes[h.scheme_code]?.currentNav || h.current_nav || h.avg_nav;
            return {
              symbol: h.scheme_name,
              scheme_name: h.scheme_name,
              units: Number(h.units) || 0,
              avg_nav: Number(h.avg_nav) || 0,
              current_nav: liveNav,
              invested_amount: Number(h.invested_amount) || (Number(h.units) || 0) * (Number(h.avg_nav) || 0),
              current_value: (Number(h.units) || 0) * liveNav,
              created_at: h.created_at,
            };
          });

          const res = await fetch("/api/v1/calculations/portfolio", {
            method: "POST",
            headers,
            signal: controller.signal,
            body: JSON.stringify({
              holdings: enrichedHoldings,
              transactions,
              currency: "INR",
              mf_funds: holdings
                .filter((h) => Number(h.units) > 0 && h.scheme_name)
                .map((h) => {
                  const liveNav = quotes[h.scheme_code]?.currentNav || Number(h.current_nav) || Number(h.avg_nav) || 0;
                  return {
                    id: h.id,
                    scheme_name: h.scheme_name,
                    scheme_code: h.scheme_code,
                    amc_name: h.fund_house,
                    category: h.category,
                    invested_amount: Number(h.invested_amount || 0),
                    current_value: Number(h.units || 0) * liveNav,
                  };
                }),
              benchmark_id: selectedBenchmark,
            }),
          });
          if (res.ok && !cancelled) {
            const json = await readJsonSafe<{ data?: PortfolioQuantMetrics } & PortfolioQuantMetrics>(res);
            if (json) {
              setQuantMetrics(json.data || json);
            }
          } else if (!cancelled) {
            setQuantMetrics(null);
          }
        } catch {
          if (!cancelled) {
            setQuantMetrics(null);
          }
        }
      })();
    }, 250);
    return () => {
      cancelled = true;
      clearTimeout(timer);
      controller.abort();
    };
  }, [holdings, quotes, transactions, selectedBenchmark]);

  const openEditMfModal = (h: MutualFundHolding) => {
    setEditingMf(h);
    setAmfiQuery(h.scheme_name);
    setAmfiResults([]);
    setShowAmfiDropdown(false);
    setMfSchemeCode(h.scheme_code);
    setMfSchemeName(h.scheme_name);
    setMfFundHouse(h.fund_house || "Other");
    setMfCategory(h.category || "Equity");
    setMfSubCategory(h.sub_category || "");
    setMfPlanType(h.plan_type || "Direct");
    setMfDividendOption(h.dividend_option || "Growth");
    setMfFolioNumber(h.folio_number || "COIN_DEMAT");
    setMfUnits(String(h.units ?? 0));
    setMfAvgNav(String(h.avg_nav ?? 0));
    setMfCurrentNav(String(quotes[h.scheme_code]?.currentNav || h.current_nav || h.avg_nav || 0));
    setMfIsSipActive(Boolean(h.is_sip_active));
    setMfSipAmount(String(h.sip_amount ?? 0));
    setMfSipFrequency(h.sip_frequency || "MONTHLY");
    setMfSipDay(String(h.sip_day || 5));
    setMfSipStepUp(String(h.sip_step_up_percent || 0));
    setMfTxDate(getLocalDateString(new Date(), "Asia/Kolkata"));
    setMfNotes(h.notes || "");
    setMfModalOpen(true);
  };

  const handleSelectAmfiScheme = (scheme: MutualFundSearchResult) => {
    setMfSchemeCode(scheme.schemeCode);
    setMfSchemeName(scheme.schemeName);
    setMfFundHouse(scheme.fundHouse || "Other");
    setMfCategory(scheme.category || "Equity");
    setMfPlanType(scheme.planType === "Regular" ? "Regular" : "Direct");
    setAmfiQuery(scheme.schemeName);
    setShowAmfiDropdown(false);
  };

  const handleSaveMf = async (e: React.FormEvent) => {
    e.preventDefault();
    if (savingMf) return;
    const units = Number(mfUnits);
    const avgNav = Number(mfAvgNav);
    if (!mfSchemeCode.trim() || !mfSchemeName.trim()) {
      showToast("Missing Scheme Details", "Please search or enter AMFI scheme code and scheme name.", "warning");
      return;
    }
    if (!Number.isFinite(units) || (editingMf ? units < 0 : units <= 0)) {
      showToast("Invalid Units", editingMf ? "Units cannot be negative." : "Units must be greater than 0.", "warning");
      return;
    }
    if (!Number.isFinite(avgNav) || avgNav < 0) {
      showToast("Invalid Average NAV", "Average NAV cannot be negative.", "warning");
      return;
    }

    const parsedCurNav = mfCurrentNav.trim() ? Number(mfCurrentNav) : undefined;
    if (parsedCurNav !== undefined && (!Number.isFinite(parsedCurNav) || parsedCurNav < 0)) {
      showToast("Invalid Current NAV", "Current NAV must be a valid non-negative number.", "warning");
      return;
    }
    const parsedSipAmount = mfIsSipActive ? (mfSipAmount.trim() ? Number(mfSipAmount) : 0) : 0;
    if (mfIsSipActive && (!Number.isFinite(parsedSipAmount) || parsedSipAmount <= 0)) {
      showToast("Invalid SIP Amount", "Active SIPs require a monthly SIP amount greater than ₹0.", "warning");
      return;
    }
    const parsedSipDay = Math.min(31, Math.max(1, Math.round(Number(mfSipDay) || 5)));
    const parsedStepUp = mfIsSipActive && mfSipStepUp.trim() ? Number(mfSipStepUp) : 0;
    if (!Number.isFinite(parsedStepUp) || parsedStepUp < 0 || parsedStepUp > 100) {
      showToast("Invalid Step-Up %", "Annual step-up must be between 0% and 100%.", "warning");
      return;
    }

    setSavingMf(true);
    try {
      const accessToken = await getFreshAccessToken();
      const headers: Record<string, string> = { "Content-Type": "application/json" };
      if (accessToken) headers["Authorization"] = `Bearer ${accessToken}`;

      const method = editingMf ? "PUT" : "POST";
      const unitsOrAvgChanged = editingMf
        ? units !== Number(editingMf.units) || avgNav !== Number(editingMf.avg_nav)
        : true;
      const computedInvested = roundMoney(mulMoney(units, avgNav));
      const payload = editingMf
        ? {
            id: editingMf.id,
            scheme_code: mfSchemeCode.trim(),
            scheme_name: mfSchemeName.trim(),
            fund_house: mfFundHouse.trim() || "Other",
            category: mfCategory.trim() || "Equity",
            sub_category: mfSubCategory.trim() || null,
            folio_number: mfFolioNumber.trim() || "COIN_DEMAT",
            units,
            avg_nav: avgNav,
            ...(unitsOrAvgChanged ? { invested_amount: computedInvested } : {}),
            ...(parsedCurNav !== undefined ? { current_nav: parsedCurNav } : {}),
            is_sip_active: mfIsSipActive,
            sip_amount: parsedSipAmount,
            sip_frequency: mfSipFrequency,
            sip_day: parsedSipDay,
            sip_step_up_percent: parsedStepUp,
            notes: mfNotes.trim() || null,
          }
        : {
            scheme_code: mfSchemeCode.trim(),
            scheme_name: mfSchemeName.trim(),
            fund_house: mfFundHouse.trim() || "Other",
            category: mfCategory.trim() || "Equity",
            sub_category: mfSubCategory.trim() || null,
            plan_type: mfPlanType,
            dividend_option: mfDividendOption,
            folio_number: mfFolioNumber.trim() || "MANUAL_FOLIO",
            units,
            avg_nav: avgNav,
            invested_amount: computedInvested,
            current_nav: parsedCurNav ?? avgNav,
            is_sip_active: mfIsSipActive,
            sip_amount: parsedSipAmount,
            sip_frequency: mfSipFrequency,
            sip_day: parsedSipDay,
            sip_step_up_percent: parsedStepUp,
            transaction_date: mfTxDate || undefined,
            notes: mfNotes.trim() || null,
          };

      const res = await fetch("/api/v1/mutual-funds/holdings", {
        method,
        headers,
        body: JSON.stringify(payload),
      });
      const json = await readJsonSafe(res);
      if (!res.ok) {
        throw new Error(extractApiErrorMessage(json, "Failed to save mutual fund holding"));
      }

      showToast(
        editingMf ? "Mutual Fund Updated" : "Mutual Fund Added",
        editingMf ? `Updated ${mfSchemeName}.` : `Added ${mfSchemeName} to your portfolio.`,
        "success"
      );
      setMfModalOpen(false);
      await invalidateAllFinancialCache(user?.id);
      await fetchData();
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : "Could not save mutual fund";
      showToast("Save Failed", msg, "error");
    } finally {
      setSavingMf(false);
    }
  };

  const confirmDeleteMf = async () => {
    if (!deleteConfirmMf || deletingMf) return;
    setDeletingMf(true);
    try {
      const accessToken = await getFreshAccessToken();
      const headers: Record<string, string> = {};
      if (accessToken) headers["Authorization"] = `Bearer ${accessToken}`;

      const res = await fetch(`/api/v1/mutual-funds/holdings?id=${encodeURIComponent(deleteConfirmMf.id)}`, {
        method: "DELETE",
        headers,
      });
      const json = await readJsonSafe(res);
      if (!res.ok) {
        throw new Error(extractApiErrorMessage(json, "Failed to delete mutual fund"));
      }
      showToast("Mutual Fund Removed", `Removed ${deleteConfirmMf.scheme_name}.`, "success");
      setDeleteConfirmMf(null);
      await invalidateAllFinancialCache(user?.id);
      await fetchData();
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : "Delete failed";
      showToast("Delete Failed", msg, "error");
    } finally {
      setDeletingMf(false);
    }
  };

  // Portfolio aggregates and calculations
  const portfolioStats = useMemo(() => {
    let totalInvested = 0;
    let totalCurrentValue = 0;
    let todayChange = 0;
    let activeSipsCount = 0;
    let monthlySipCommitment = 0;
    let elssInvested = 0;

    for (const h of holdings) {
      const liveQuote = quotes[h.scheme_code];
      const nav = Number(liveQuote?.currentNav ?? h.current_nav ?? h.avg_nav) || 0;
      const change = Number(liveQuote?.change) || 0;

      const units = Number(h.units) || 0;
      const invested = units === 0 ? 0 : (Number(h.invested_amount) > 0 ? roundMoney(h.invested_amount) : mulMoney(units, Number(h.avg_nav) || 0));
      const currentVal = mulMoney(units, nav);

      totalInvested = addMoney(totalInvested, invested);
      totalCurrentValue = addMoney(totalCurrentValue, currentVal);
      todayChange = addMoney(todayChange, mulMoney(units, change));

      if (h.is_sip_active) {
        activeSipsCount++;
        const sAmount = Number(h.sip_amount) || 0;
        if (h.sip_frequency === "MONTHLY") {
          monthlySipCommitment = addMoney(monthlySipCommitment, sAmount);
        } else if (h.sip_frequency === "WEEKLY") {
          monthlySipCommitment = addMoney(monthlySipCommitment, mulMoney(sAmount, 4.33));
        } else if (h.sip_frequency === "QUARTERLY") {
          monthlySipCommitment = addMoney(monthlySipCommitment, roundMoney(sAmount / 3));
        }
      }

      if (h.category.toLowerCase().includes("elss") || h.scheme_name.toLowerCase().includes("elss") || h.scheme_name.toLowerCase().includes("tax saver")) {
        elssInvested = addMoney(elssInvested, invested);
      }
    }

    const totalPnL = subMoney(totalCurrentValue, totalInvested);
    const totalPnLPercentDefined = totalInvested > 0 ? percentMoney(totalPnL, totalInvested, { clamp: false }) : null;
    const totalPnLPercent = totalPnLPercentDefined ?? 0;
    const prevValue = subMoney(totalCurrentValue, todayChange);
    const todayChangePercentDefined =
      prevValue > 0 ? percentMoney(todayChange, prevValue, { clamp: false }) : null;
    const todayChangePercent = todayChangePercentDefined ?? 0;

    return {
      totalInvested,
      totalCurrentValue,
      totalPnL,
      totalPnLPercent,
      totalPnLPercentDefined,
      todayChange,
      todayChangePercent,
      todayChangePercentDefined,
      activeSipsCount,
      monthlySipCommitment: Math.round(monthlySipCommitment),
      elssInvested,
    };
  }, [holdings, quotes]);

  // Filtered and sorted holdings
  const filteredHoldings = useMemo(() => {
    return holdings
      .filter((h) => showExited || (Number(h.units) || 0) > 0)
      .sort((a, b) => {
        const aNav = quotes[a.scheme_code]?.currentNav || a.current_nav || a.avg_nav;
        const bNav = quotes[b.scheme_code]?.currentNav || b.current_nav || b.avg_nav;
        const aVal = (Number(a.units) || 0) * aNav;
        const bVal = (Number(b.units) || 0) * bNav;
        return bVal - aVal;
      });
  }, [holdings, quotes, showExited]);

  const resolvedCategoryColors = useMemo(() => {
    const allCats = [
      ...Object.keys(CATEGORY_COLORS),
      ...holdings.map((h) => h.category || "Equity"),
    ];
    return buildDistinctColorMap(allCats, CATEGORY_COLORS, 22);
  }, [holdings]);

  // Donut chart: Category Allocation
  const categorySegments: DonutSegment[] = useMemo(() => {
    const catMap: Record<string, number> = {};
    holdings.forEach((h) => {
      const nav = quotes[h.scheme_code]?.currentNav || h.current_nav || h.avg_nav;
      const val = Math.max(0, (Number(h.units) || 0) * nav);
      const cat = h.category || "Equity";
      catMap[cat] = (catMap[cat] || 0) + val;
    });

    const sorted = Object.entries(catMap)
      .map(([name, value]) => ({
        label: name,
        value,
        color: getCategoryColor(name, resolvedCategoryColors),
      }))
      .sort((a, b) => b.value - a.value);

    return ensureDistinctSegmentColors(sorted);
  }, [holdings, quotes, resolvedCategoryColors]);

  // Donut chart: AMC / Fund House Allocation
  const amcSegments: DonutSegment[] = useMemo(() => {
    const amcMap: Record<string, number> = {};
    holdings.forEach((h) => {
      const nav = quotes[h.scheme_code]?.currentNav || h.current_nav || h.avg_nav;
      const val = Math.max(0, (Number(h.units) || 0) * nav);
      const amc = h.fund_house || "Other";
      amcMap[amc] = (amcMap[amc] || 0) + val;
    });

    const sorted = Object.entries(amcMap)
      .sort((a, b) => b[1] - a[1])
      .map(([name, value], idx) => ({
        label: name,
        value,
        color: AMC_COLORS[idx % AMC_COLORS.length],
      }));

    return ensureDistinctSegmentColors(sorted);
  }, [holdings, quotes]);

  return (
    <div
      className="app-section-scroll flex-1 h-full p-4 sm:p-6 md:p-8 overflow-y-auto select-none space-y-6 sm:space-y-8"
      style={{ backgroundColor: "var(--app-bg)", color: "var(--app-fg)" }}
    >
      {/* 1. SECTION PAGE HEADER & ZERODHA COIN BADGE */}
      <PageHeader
        title="Mutual Funds"
        description={
          lastUpdatedAt
            ? `AMFI mutual fund holdings, live NAVs, and SIP allocations • ${formatLastUpdatedStamp(lastUpdatedAt)}`
            : "AMFI mutual fund holdings, live NAVs, and SIP allocations."
        }
        icon={<Coins className="text-[#387ED1]" size={26} />}
        actions={
          <div className="flex flex-wrap items-center gap-2">
            <Button
              variant="outline"
              size="sm"
              icon={<Plus size={13} />}
              onClick={() => setMfTradeModalOpen(true)}
              title="Record manual MF Purchase, Redemption, Switch or Dividend"
            >
              Record Order
            </Button>
            <Button
              variant="outline"
              size="sm"
              icon={<RefreshCw size={13} />}
              disabled={holdings.filter((h) => Number(h.units) > 0).length === 0}
              onClick={() => void fetchNavsForHoldings(holdings, true)}
              title="Refresh live AMFI Net Asset Values"
            >
              Refresh NAVs
            </Button>
            <Button
              variant="primary"
              size="sm"
              icon={<RefreshCw size={13} className={syncingZerodha ? "animate-spin" : ""} />}
              disabled={syncingZerodha}
              onClick={handleSyncZerodha}
              title="Sync Zerodha Coin mutual funds"
            >
              {syncingZerodha ? "Syncing Coin..." : "Sync Zerodha Coin"}
            </Button>
          </div>
        }
      />

      <EmailStatementStatusBanner automation={emailSync} scope="investments" />

      {/* 2. STAT CARDS / EXECUTIVE KPI BAR */}
      {loading ? (
        <div aria-busy="true" className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
          <StatCardSkeleton />
          <StatCardSkeleton />
          <StatCardSkeleton />
          <StatCardSkeleton />
        </div>
      ) : (
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
        {/* Current Portfolio Value */}
        <StatCard
          label="Current Portfolio Value"
          value={formatINR(portfolioStats.totalCurrentValue)}
          subtitle={`${holdings.filter((h) => Number(h.units) > 0).length} Active Scheme${
            holdings.filter((h) => Number(h.units) > 0).length === 1 ? "" : "s"
          }`}
          icon={<Coins size={16} className="text-[#387ED1]" />}
          trend={
            portfolioStats.todayChange !== 0
              ? {
                  direction: portfolioStats.todayChange >= 0 ? "up" : "down",
                  value: `${portfolioStats.todayChange >= 0 ? "+" : ""}${formatINR(
                    portfolioStats.todayChange
                  )} (${
                    portfolioStats.todayChangePercentDefined !== null
                      ? `${portfolioStats.todayChangePercentDefined}%`
                      : "N/A"
                  }) Today`,
                }
              : undefined
          }
        />

        {/* Total Invested & Overall P&L */}
        <StatCard
          label="Total Investment"
          value={formatINR(portfolioStats.totalInvested)}
          subtitle="Net Cost Basis"
          icon={<Wallet size={16} className="text-emerald-400" />}
          trend={{
            direction: portfolioStats.totalPnL >= 0 ? "up" : "down",
            value: `${portfolioStats.totalPnL >= 0 ? "+" : ""}${formatINR(
              portfolioStats.totalPnL
            )} (${
              portfolioStats.totalPnLPercentDefined !== null
                ? `${portfolioStats.totalPnLPercentDefined}%`
                : "N/A"
            }) Total`,
          }}
        />

        {/* Active SIPs & Monthly Inflow */}
        <StatCard
          label="Active SIPs"
          value={String(portfolioStats.activeSipsCount)}
          subtitle={<><span className="privacy-mask">{formatINR(portfolioStats.monthlySipCommitment)}</span> / month outflow</>}
          icon={<Calendar size={16} className="text-sky-400" />}
        />

        {/* Section 80C ELSS Tax Savings */}
        <div
          className="rounded-2xl border border-[var(--app-border)] p-4 sm:p-5 flex flex-col justify-between transition-all"
          style={{ backgroundColor: "var(--app-card)" }}
        >
          <div className="flex items-center justify-between">
            <span className="text-xs font-semibold text-[var(--app-muted)] uppercase tracking-wider">
              ELSS Tax Saver (80C)
            </span>
            <ShieldCheck size={16} className="text-emerald-400" />
          </div>
          <div className="mt-2">
            <div className="text-xl sm:text-2xl font-black text-[var(--app-fg)]">
              {formatINR(portfolioStats.elssInvested)}
            </div>
            <div className="flex items-center justify-between text-xs text-[var(--app-muted)] mt-1">
              <span>Section 80C Limit</span>
              <span>₹1,50,000</span>
            </div>
            {/* Progress bar */}
            <div className="w-full bg-[var(--app-card-elevated)] h-1.5 rounded-full mt-2 overflow-hidden border border-[var(--app-border)]">
              <div
                className="bg-emerald-500 h-full rounded-full transition-all duration-500"
                style={{
                  width: `${Math.min(100, Math.round((portfolioStats.elssInvested / 150000) * 100))}%`,
                }}
              />
            </div>
          </div>
        </div>
      </div>
      )}

      {/* 3. TABS NAVIGATION */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--app-border)] pb-1 overflow-x-auto max-w-full">
        <div className="flex items-center gap-1 sm:gap-2">
          <button
            type="button"
            onClick={() => setViewTab("holdings")}
            className={`px-3 py-2 text-xs font-bold rounded-xl transition-all cursor-pointer flex items-center gap-2 ${
              viewTab === "holdings"
                ? "bg-[var(--app-card-elevated)] text-[var(--app-fg)] border border-[var(--app-border)] shadow-xs"
                : "text-[var(--app-muted)] hover:text-[var(--app-fg)] hover:bg-[var(--app-card-hover)]"
            }`}
          >
            <List size={14} />
            <span>Holdings ({holdings.filter((h) => Number(h.units) > 0).length})</span>
          </button>

          <button
            type="button"
            onClick={() => setViewTab("sips")}
            className={`px-3 py-2 text-xs font-bold rounded-xl transition-all cursor-pointer flex items-center gap-2 ${
              viewTab === "sips"
                ? "bg-[var(--app-card-elevated)] text-[var(--app-fg)] border border-[var(--app-border)] shadow-xs"
                : "text-[var(--app-muted)] hover:text-[var(--app-fg)] hover:bg-[var(--app-card-hover)]"
            }`}
          >
            <Calendar size={14} className="text-[#387ED1]" />
            <span>SIP Schedule ({portfolioStats.activeSipsCount})</span>
          </button>

          <button
            type="button"
            onClick={() => setViewTab("allocations")}
            className={`px-3 py-2 text-xs font-bold rounded-xl transition-all cursor-pointer flex items-center gap-2 ${
              viewTab === "allocations"
                ? "bg-[var(--app-card-elevated)] text-[var(--app-fg)] border border-[var(--app-border)] shadow-xs"
                : "text-[var(--app-muted)] hover:text-[var(--app-fg)] hover:bg-[var(--app-card-hover)]"
            }`}
          >
            <PieChartIcon size={14} className="text-emerald-400" />
            <span>Asset & AMC Allocation</span>
          </button>

          <button
            type="button"
            onClick={() => setViewTab("transactions")}
            className={`px-3 py-2 text-xs font-bold rounded-xl transition-all cursor-pointer flex items-center gap-2 ${
              viewTab === "transactions"
                ? "bg-[var(--app-card-elevated)] text-[var(--app-fg)] border border-[var(--app-border)] shadow-xs"
                : "text-[var(--app-muted)] hover:text-[var(--app-fg)] hover:bg-[var(--app-card-hover)]"
            }`}
          >
            <History size={14} />
            <span>Order History ({transactions.length})</span>
          </button>
        </div>
      </div>

      {/* 4. VIEW CONTENT */}
      {viewTab === "holdings" && (
        <div className="space-y-4">
          {/* Holdings List: Loading / Empty / Data */}
          {loading ? (
            <div className="space-y-3">
              <Skeleton className="h-16 w-full rounded-2xl" />
              <Skeleton className="h-16 w-full rounded-2xl" />
              <Skeleton className="h-16 w-full rounded-2xl" />
            </div>
          ) : filteredHoldings.length === 0 ? (
            <EmptyState
              icon={<Coins size={28} className="text-[#387ED1]" />}
              title="No Mutual Fund Holdings Found"
              description={
                !showExited && holdings.some((h) => Number(h.units) <= 0)
                  ? "All recorded mutual fund folios have 0 active units (exited)."
                  : "Your mutual fund holdings from Zerodha Coin will automatically synchronize and appear here."
              }
              action={
                !showExited && holdings.some((h) => Number(h.units) <= 0) ? (
                  <Button variant="outline" size="sm" onClick={() => setShowExited(true)}>
                    Show Exited Holdings
                  </Button>
                ) : (
                  <Button
                    variant="primary"
                    size="sm"
                    icon={<RefreshCw size={14} className={syncingZerodha ? "animate-spin" : ""} />}
                    disabled={syncingZerodha}
                    onClick={handleSyncZerodha}
                  >
                    {syncingZerodha ? "Syncing Coin..." : "Sync Zerodha Coin Now"}
                  </Button>
                )
              }
            />
          ) : displayMode === "table" ? (
            /* Table View */
            <div
              className="rounded-2xl border border-[var(--app-border)] overflow-hidden shadow-xs"
              style={{ backgroundColor: "var(--app-card)" }}
            >
              <div className="overflow-x-auto">
                <table className="w-full text-left border-collapse text-xs">
                  <thead>
                    <tr className="border-b border-[var(--app-border)] bg-[var(--app-card-elevated)] text-[var(--app-muted)] font-semibold uppercase tracking-wider">
                      <th className="py-3 px-4">Scheme & AMC</th>
                      <th className="py-3 px-4">Category</th>
                      <th className="py-3 px-4 text-right">Units Held</th>
                      <th className="py-3 px-4 text-right">Avg NAV</th>
                      <th className="py-3 px-4 text-right">Live NAV</th>
                      <th className="py-3 px-4 text-right">Invested Value</th>
                      <th className="py-3 px-4 text-right">Current Value</th>
                      <th className="py-3 px-4 text-right">Total Returns</th>
                      <th className="py-3 px-4 text-center">Actions</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[var(--app-border)]">
                    {filteredHoldings.map((h) => {
                      const quote = quotes[h.scheme_code];
                      const liveNav = quote?.currentNav || h.current_nav || h.avg_nav;
                      const dayChange = quote?.change || 0;
                      const dayChangePercent = quote?.changePercent || 0;

                      const units = Number(h.units) || 0;
                      const avgNav = Number(h.avg_nav) || 0;
                      const invested =
                        Number(h.invested_amount) > 0 ? Number(h.invested_amount) : +(units * avgNav).toFixed(2);
                      const currentVal = +(units * liveNav).toFixed(2);
                      const pnl = currentVal - invested;
                      const pnlPercent = invested > 0 ? +((pnl / invested) * 100).toFixed(2) : null;
                      const isProfit = pnl >= 0;

                      return (
                        <tr
                          key={h.id}
                          className="hover:bg-[var(--app-card-hover)] transition-colors group"
                        >
                          {/* Scheme Name & Folio */}
                          <td className="py-3.5 px-4">
                            <div className="flex flex-col">
                              <span className="font-bold text-[var(--app-fg)] group-hover:text-[#387ED1] transition-colors line-clamp-1 max-w-xs sm:max-w-md">
                                {h.scheme_name}
                              </span>
                              <div className="flex items-center flex-wrap gap-2 mt-0.5 text-[11px] text-[var(--app-muted)]">
                                <span>{h.fund_house}</span>
                                <span>•</span>
                                <span className="font-mono">Folio: {h.folio_number}</span>
                                {h.classification_source && (
                                  <span className="px-1.5 py-0.2 rounded bg-sky-500/10 text-sky-400 border border-sky-500/20 text-[9px] font-semibold">
                                    {h.classification_source.replace(/_/g, " ")}
                                  </span>
                                )}
                                {h.is_sip_active && (
                                  <>
                                    <span>•</span>
                                    <span className="text-emerald-400 font-semibold flex items-center gap-1">
                                      <Calendar size={11} />
                                      SIP ₹{formatNumber(h.sip_amount, 0)} (Day {h.sip_day})
                                    </span>
                                  </>
                                )}
                              </div>
                            </div>
                          </td>

                          {/* Category Badge */}
                          <td className="py-3.5 px-4 whitespace-nowrap">
                            <span
                              className="inline-block px-2 py-0.5 rounded-md text-[10px] font-bold border"
                              style={{
                                backgroundColor: `${getCategoryColor(h.category, resolvedCategoryColors)}15`,
                                borderColor: `${getCategoryColor(h.category, resolvedCategoryColors)}40`,
                                color: getCategoryColor(h.category, resolvedCategoryColors),
                              }}
                            >
                              {h.category}
                            </span>
                          </td>

                          {/* Units */}
                          <td className="py-3.5 px-4 text-right font-mono font-medium text-[var(--app-fg)]">
                            {formatNumber(units, 3)}
                          </td>

                          {/* Avg NAV */}
                          <td className="py-3.5 px-4 text-right font-mono text-[var(--app-muted)]">
                            ₹{formatNumber(avgNav, 2)}
                          </td>

                          {/* Live NAV & 1-day Change */}
                          <td className="py-3.5 px-4 text-right whitespace-nowrap">
                            <div className="font-mono font-bold text-[var(--app-fg)]">
                              ₹{formatNumber(liveNav, 2)}
                            </div>
                            {dayChange !== 0 && (
                              <div
                                className={`text-[10px] font-mono flex items-center justify-end gap-0.5 ${
                                  dayChange >= 0 ? "text-emerald-400" : "text-rose-400"
                                }`}
                              >
                                {dayChange >= 0 ? "+" : ""}
                                {formatNumber(dayChange, 2)} ({dayChangePercent}%)
                              </div>
                            )}
                          </td>

                          {/* Invested Value */}
                          <td className="py-3.5 px-4 text-right font-mono text-[var(--app-muted)]">
                            {formatINR(invested)}
                          </td>

                          {/* Current Value */}
                          <td className="py-3.5 px-4 text-right font-mono font-bold text-[var(--app-fg)]">
                            {formatINR(currentVal)}
                          </td>

                          {/* Returns (₹ & %) */}
                          <td className="py-3.5 px-4 text-right whitespace-nowrap">
                            <div
                              className={`font-mono font-bold ${
                                isProfit ? "text-emerald-400" : "text-rose-400"
                              }`}
                            >
                              {isProfit ? "+" : ""}
                              {formatINR(pnl)}
                            </div>
                            <div
                              className={`text-[10px] font-mono ${
                                pnlPercent === null
                                  ? "text-[var(--app-muted)]"
                                  : isProfit
                                    ? "text-emerald-400"
                                    : "text-rose-400"
                              }`}
                            >
                              {pnlPercent !== null ? `${isProfit ? "+" : ""}${pnlPercent}%` : "N/A"}
                            </div>
                          </td>

                          {/* Edit / Delete Actions */}
                          <td className="py-3.5 px-4 text-center whitespace-nowrap">
                            <div className="flex items-center justify-center gap-1.5">
                              <button
                                type="button"
                                onClick={() => openEditMfModal(h)}
                                aria-label={`Edit ${h.scheme_name}`}
                                className="p-1.5 rounded-lg border border-[var(--app-border)] text-[var(--app-muted)] hover:text-[var(--app-fg)] hover:bg-[var(--app-card-elevated)] transition-colors"
                                title="Edit mutual fund units, NAV, or SIP"
                              >
                                <Pencil size={13} />
                              </button>
                              <button
                                type="button"
                                onClick={() => setDeleteConfirmMf(h)}
                                aria-label={`Delete ${h.scheme_name}`}
                                className="p-1.5 rounded-lg border border-rose-500/20 text-rose-400 hover:bg-rose-500/10 transition-colors cursor-pointer"
                                title="Delete mutual fund holding"
                              >
                                <Trash2 size={13} />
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
            /* Card / Grid View */
            <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4">
              {filteredHoldings.map((h) => {
                const quote = quotes[h.scheme_code];
                const liveNav = quote?.currentNav || h.current_nav || h.avg_nav;

                const units = Number(h.units) || 0;
                const avgNav = Number(h.avg_nav) || 0;
                const invested =
                  Number(h.invested_amount) > 0 ? Number(h.invested_amount) : +(units * avgNav).toFixed(2);
                const currentVal = +(units * liveNav).toFixed(2);
                const pnl = currentVal - invested;
                const pnlPercent = invested > 0 ? +((pnl / invested) * 100).toFixed(2) : null;
                const isProfit = pnl >= 0;

                return (
                  <div
                    key={h.id}
                    className="rounded-2xl border border-[var(--app-border)] p-4 flex flex-col justify-between transition-all hover:border-[#387ED1]/50 shadow-xs group"
                    style={{ backgroundColor: "var(--app-card)" }}
                  >
                    <div>
                      {/* Card Header: Category & Folio */}
                      <div className="flex items-center justify-between gap-2 mb-2">
                        <span
                          className="px-2 py-0.5 rounded-md text-[10px] font-bold border"
                          style={{
                            backgroundColor: `${getCategoryColor(h.category, resolvedCategoryColors)}15`,
                            borderColor: `${getCategoryColor(h.category, resolvedCategoryColors)}40`,
                            color: getCategoryColor(h.category, resolvedCategoryColors),
                          }}
                        >
                          {h.category}
                        </span>
                        <span className="text-[11px] font-mono text-[var(--app-muted)]">
                          {h.folio_number}
                        </span>
                      </div>

                      {/* Scheme Name */}
                      <h3 className="font-bold text-sm text-[var(--app-fg)] group-hover:text-[#387ED1] transition-colors line-clamp-2">
                        {h.scheme_name}
                      </h3>
                      <p className="text-xs text-[var(--app-muted)] mt-0.5">{h.fund_house}</p>

                      {/* SIP Badge if active */}
                      {h.is_sip_active && (() => {
                        const d = Number(h.sip_day) || 5;
                        const mod100 = d % 100;
                        const ord =
                          mod100 >= 11 && mod100 <= 13
                            ? `${d}th`
                            : d % 10 === 1
                            ? `${d}st`
                            : d % 10 === 2
                            ? `${d}nd`
                            : d % 10 === 3
                            ? `${d}rd`
                            : `${d}th`;
                        const freqLabel = (h.sip_frequency || "MONTHLY").toLowerCase();
                        return (
                          <div className="inline-flex items-center gap-1.5 px-2 py-0.5 rounded-md bg-emerald-500/10 text-emerald-400 text-[11px] font-semibold border border-emerald-500/20 mt-2">
                            <Calendar size={11} />
                            <span>
                              SIP ₹{formatNumber(h.sip_amount, 0)} ({freqLabel}, day {ord})
                            </span>
                          </div>
                        );
                      })()}

                      {/* Financial Grid */}
                      <div className="grid grid-cols-2 gap-3 mt-4 pt-3 border-t border-[var(--app-border)] text-xs">
                        <div>
                          <div className="text-[var(--app-muted)]">Units</div>
                          <div className="font-mono font-semibold text-[var(--app-fg)]">
                            {formatNumber(units, 3)}
                          </div>
                        </div>
                        <div>
                          <div className="text-[var(--app-muted)]">Live NAV</div>
                          <div className="font-mono font-semibold text-[var(--app-fg)]">
                            ₹{formatNumber(liveNav, 2)}
                          </div>
                        </div>
                        <div>
                          <div className="text-[var(--app-muted)]">Invested</div>
                          <div className="font-mono text-[var(--app-fg)]">{formatINR(invested)}</div>
                        </div>
                        <div>
                          <div className="text-[var(--app-muted)]">Current Value</div>
                          <div className="font-mono font-bold text-[var(--app-fg)]">
                            {formatINR(currentVal)}
                          </div>
                        </div>
                      </div>
                    </div>

                    {/* Card Footer: Returns & Actions */}
                    <div className="mt-4 pt-3 border-t border-[var(--app-border)] flex items-center justify-between gap-2">
                      <div>
                        <div className="text-[10px] text-[var(--app-muted)] uppercase font-semibold">
                          Returns
                        </div>
                        <div
                          className={`font-mono font-bold text-xs ${
                            isProfit ? "text-emerald-400" : "text-rose-400"
                          }`}
                        >
                          {isProfit ? "+" : ""}
                          {formatINR(pnl)} ({pnlPercent !== null ? `${pnlPercent}%` : "N/A"})
                        </div>
                      </div>
                      <div className="flex items-center gap-1.5">
                        <button
                          type="button"
                          onClick={() => openEditMfModal(h)}
                          aria-label={`Edit ${h.scheme_name}`}
                          className="p-1.5 rounded-lg border border-[var(--app-border)] text-[var(--app-muted)] hover:text-[var(--app-fg)] hover:bg-[var(--app-card-elevated)] transition-colors"
                          title="Edit Fund"
                        >
                          <Pencil size={13} />
                        </button>
                        <button
                          type="button"
                          onClick={() => setDeleteConfirmMf(h)}
                          aria-label={`Delete ${h.scheme_name}`}
                          className="p-1.5 rounded-lg border border-rose-500/20 text-rose-400 hover:bg-rose-500/10 transition-colors cursor-pointer"
                          title="Delete Fund"
                        >
                          <Trash2 size={13} />
                        </button>
                      </div>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      )}

      {/* 5. SIP SCHEDULE TAB */}
      {viewTab === "sips" && (
        <div className="space-y-6">
          <div
            className="rounded-2xl border border-[var(--app-border)] p-5 shadow-xs"
            style={{ backgroundColor: "var(--app-card)" }}
          >
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 pb-4 border-b border-[var(--app-border)]">
              <div>
                <h2 className="text-base font-bold text-[var(--app-fg)] flex items-center gap-2">
                  <Calendar size={18} className="text-[#387ED1]" />
                  <span>Systematic Investment Plans (SIP)</span>
                </h2>
                <p className="text-xs text-[var(--app-muted)] mt-0.5">
                  Monthly automated disciplined investment schedules on Zerodha Coin.
                </p>
              </div>
              <div className="text-right">
                <div className="text-xs text-[var(--app-muted)]">Monthly Outflow</div>
                <div className="text-lg font-black text-emerald-400 font-mono">
                  {formatINR(portfolioStats.monthlySipCommitment)}
                </div>
              </div>
            </div>

            {/* List of active SIPs */}
            <div className="divide-y divide-[var(--app-border)] mt-2">
              {holdings.filter((h) => h.is_sip_active).length === 0 ? (
                <div className="py-8 text-center text-xs text-[var(--app-muted)]">
                  No active SIPs configured. Edit a fund holding or add a new fund with SIP enabled.
                </div>
              ) : (
                holdings
                  .filter((h) => h.is_sip_active)
                  .sort((a, b) => a.sip_day - b.sip_day)
                  .map((h) => (
                    <div
                      key={h.id}
                      className="py-3.5 flex flex-col sm:flex-row sm:items-center justify-between gap-3"
                    >
                      <div className="flex items-center gap-3">
                        <div className="w-10 h-10 rounded-xl bg-[#387ED1]/10 text-[#387ED1] border border-[#387ED1]/20 flex flex-col items-center justify-center font-mono flex-shrink-0">
                          <span className="text-[10px] uppercase font-bold">DAY</span>
                          <span className="text-sm font-black leading-none">{h.sip_day}</span>
                        </div>
                        <div>
                          <div className="font-bold text-xs text-[var(--app-fg)] line-clamp-1">
                            {h.scheme_name}
                          </div>
                          <div className="text-[11px] text-[var(--app-muted)]">
                            {h.fund_house} • {h.sip_frequency} • Folio: {h.folio_number}
                          </div>
                        </div>
                      </div>

                      <div className="flex items-center gap-4 justify-between sm:justify-end">
                        <div className="text-right">
                          <div className="text-xs font-bold font-mono text-[var(--app-fg)]">
                            {formatINR(h.sip_amount)}
                          </div>
                          <div className="text-[10px] text-emerald-400 font-semibold">Active</div>
                        </div>
                        <button
                          type="button"
                          onClick={() => openEditMfModal(h)}
                          aria-label={`Edit SIP schedule for ${h.scheme_name}`}
                          className="p-1.5 rounded-lg border border-[var(--app-border)] text-[var(--app-muted)] hover:text-[var(--app-fg)] hover:bg-[var(--app-card-elevated)] transition-colors"
                          title="Edit SIP schedule"
                        >
                          <Pencil size={13} />
                        </button>
                      </div>
                    </div>
                  ))
              )}
            </div>
          </div>
        </div>
      )}

      {/* 6. ALLOCATION & QUANT METRICS TAB */}
      {viewTab === "allocations" && (
        <div className="space-y-6">
          {quantMetrics && quantMetrics.calculation_status && quantMetrics.calculation_status !== "VALID" && (
            <div className="rounded-xl border border-amber-500/30 bg-amber-500/10 px-4 py-3 text-xs text-amber-200 flex flex-wrap items-center justify-between gap-2">
              <span>
                Calculation status: <strong className="font-mono">{quantMetrics.calculation_status}</strong>
                {quantMetrics.realized_pnl_incomplete
                  ? " — Some redemption quantities exceed available FIFO buy lots; returns marked incomplete."
                  : (quantMetrics.unpriced_holdings_count ?? 0) > 0
                    ? ` — ${quantMetrics.unpriced_holdings_count} holding(s) using cost-basis fallback valuation.`
                    : " — Denominator is zero; return percentages are reported as N/A."}
              </span>
            </div>
          )}
          {quantMetrics && (
            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-5 gap-3">
              <div className="rounded-xl border border-[var(--app-border)] bg-[var(--app-card)] p-4">
                <div className="text-[11px] uppercase tracking-wider text-[var(--app-muted)] flex items-center gap-1.5">
                  <TrendingUp size={12} className="text-emerald-400" />
                  Portfolio XIRR
                </div>
                <div className="text-xl font-black font-mono text-[var(--app-fg)] mt-1">
                  {quantMetrics.xirr_percent !== null && quantMetrics.xirr_percent !== undefined
                    ? `${quantMetrics.xirr_percent.toFixed(2)}% p.a.`
                    : "Need >1 dated cashflow"}
                </div>
                {quantMetrics.xirr_status && quantMetrics.xirr_status !== "CONVERGED" && (
                  <div className="text-[10px] text-amber-400 mt-0.5 font-mono">
                    {quantMetrics.xirr_status}
                  </div>
                )}
              </div>
              <div className="rounded-xl border border-[var(--app-border)] bg-[var(--app-card)] p-4">
                <div className="text-[11px] uppercase tracking-wider text-[var(--app-muted)]">CAGR Return</div>
                <div className="text-xl font-black font-mono text-[var(--app-fg)] mt-1">
                  {quantMetrics.cagr_percent !== null && quantMetrics.cagr_percent !== undefined
                    ? `${quantMetrics.cagr_percent.toFixed(2)}%`
                    : "N/A"}
                </div>
                <div className="text-[10px] text-[var(--app-muted)] mt-0.5">
                  {quantMetrics.cagr_percent === null && quantMetrics.cagr_inapplicable_reason
                    ? quantMetrics.cagr_inapplicable_reason.replace(/_/g, " ")
                    : `Span: ${quantMetrics.portfolio_holding_years ?? 0} yrs`}
                </div>
              </div>
              <div className="rounded-xl border border-[var(--app-border)] bg-[var(--app-card)] p-4">
                <div className="text-[11px] uppercase tracking-wider text-[var(--app-muted)]">Absolute Return</div>
                <div className="text-xl font-black font-mono text-[var(--app-fg)] mt-1">
                  {quantMetrics.absolute_return_percent_defined !== null &&
                  quantMetrics.absolute_return_percent_defined !== undefined
                    ? `${quantMetrics.absolute_return_percent_defined.toFixed(2)}%`
                    : quantMetrics.absolute_return_status
                      ? "N/A"
                      : quantMetrics.absolute_return_percent !== undefined && Number(portfolioStats.totalInvested) > 0
                        ? `${Number(quantMetrics.absolute_return_percent).toFixed(2)}%`
                        : "N/A"}
                </div>
                <div className="text-[10px] text-[var(--app-muted)] mt-0.5 font-mono">
                  {quantMetrics.absolute_return_status || "VALID"}
                </div>
              </div>
              <div className="rounded-xl border border-[var(--app-border)] bg-[var(--app-card)] p-4">
                <div className="text-[11px] uppercase tracking-wider text-[var(--app-muted)]">Concentration (HHI)</div>
                <div className="text-xl font-black font-mono text-[var(--app-fg)] mt-1">
                  {quantMetrics.concentration_analytics?.herfindahl_index_hhi ?? 0}
                </div>
                <div className="text-[10px] text-[var(--app-muted)] mt-0.5">
                  {(quantMetrics.concentration_analytics?.concentration_tier || "WELL_DIVERSIFIED").replace(/_/g, " ")}
                </div>
              </div>
              <div className="rounded-xl border border-[var(--app-border)] bg-[var(--app-card)] p-4">
                <div className="text-[11px] uppercase tracking-wider text-[var(--app-muted)]">Effective Bets</div>
                <div className="text-xl font-black font-mono text-sky-400 mt-1">
                  {quantMetrics.concentration_analytics?.effective_number_of_bets ?? 0}
                </div>
                <div className="text-[10px] text-[var(--app-muted)] mt-0.5">Inverse HHI score</div>
              </div>
            </div>
          )}

          <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
          <div
            className="rounded-2xl border border-[var(--app-border)] p-5 shadow-xs"
            style={{ backgroundColor: "var(--app-card)" }}
          >
            <InteractiveDonutChart
              title="Category & Market Cap Allocation"
              totalLabel="Mutual Funds"
              totalValue={portfolioStats.totalCurrentValue}
              segments={categorySegments}
              formatter={formatINR}
              unitLabel="Category"
              emptyMessage="No funds logged"
              emptySubMessage="Add mutual fund investments to view diversification"
            />
          </div>

          <div
            className="rounded-2xl border border-[var(--app-border)] p-5 shadow-xs"
            style={{ backgroundColor: "var(--app-card)" }}
          >
            <InteractiveDonutChart
              title="AMC / Fund House Allocation"
              totalLabel="Total Equity"
              totalValue={portfolioStats.totalCurrentValue}
              segments={amcSegments}
              formatter={formatINR}
              unitLabel="Fund House"
              emptyMessage="No funds logged"
              emptySubMessage="Log funds to view concentration across Indian AMCs"
            />
          </div>
          </div>

          {(() => {
            const activeMfs = holdings.filter((h) => Number(h.units) > 0);
            if (activeMfs.length === 0) return null;
            const overlap = quantMetrics?.mf_overlap;
            const benchRes = quantMetrics?.benchmark_comparison;
            if (!overlap && !benchRes) {
              return (
                <div
                  className="rounded-2xl border border-[var(--app-border)] p-4 text-xs text-[var(--app-muted)]"
                  style={{ backgroundColor: "var(--app-card)" }}
                >
                  Portfolio overlap &amp; benchmark analytics are computed by Python AFCE and are currently unavailable.
                </div>
              );
            }
            return (
              <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
                {overlap && (
                <div
                  className="rounded-2xl border border-[var(--app-border)] p-5 shadow-xs space-y-3"
                  style={{ backgroundColor: "var(--app-card)" }}
                >
                  <div className="flex items-center justify-between gap-2">
                    <div>
                      <h3 className="text-sm font-bold text-[var(--app-fg)]">Strategy &amp; Category Overlap Matrix</h3>
                      <p className="text-xs text-[var(--app-muted)]">Detects overlapping schemes, shared benchmarks &amp; AMC crowding</p>
                    </div>
                    <span className="text-[11px] font-mono px-2 py-0.5 rounded bg-[var(--app-card-elevated)] border border-[var(--app-border)]">
                      {overlap.redundantPairCount} high-overlap pairs
                    </span>
                  </div>
                  {overlap.pairs.length === 0 ? (
                    <div className="text-xs text-emerald-400 py-2">
                      Minimal scheme overlap detected across your {overlap.fundCount} active fund(s).
                    </div>
                  ) : (
                    <div className="space-y-2 max-h-56 overflow-y-auto">
                      {overlap.pairs.map((p, idx) => (
                        <div key={idx} className="p-2.5 rounded-xl border border-[var(--app-border-subtle)] bg-[var(--app-bg)] text-xs space-y-1">
                          <div className="flex items-center justify-between gap-2 font-semibold">
                            <span className="truncate">{p.schemeA} ↔ {p.schemeB}</span>
                            <span className={p.overlapScorePct >= 70 ? "text-amber-400 font-mono shrink-0" : "text-sky-400 font-mono shrink-0"}>
                              {p.overlapScorePct}% overlap
                            </span>
                          </div>
                          <div className="text-[11px] text-[var(--app-muted)]">{p.reason}</div>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
                )}

                {benchRes && (
                <div
                  className="rounded-2xl border border-[var(--app-border)] p-5 shadow-xs space-y-3"
                  style={{ backgroundColor: "var(--app-card)" }}
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div>
                      <h3 className="text-sm font-bold text-[var(--app-fg)]">Reference Benchmark Comparison</h3>
                      <p className="text-xs text-[var(--app-muted)]">Compares your XIRR / return against Indian reference benchmarks</p>
                    </div>
                    <select
                      aria-label="Select benchmark"
                      value={selectedBenchmark}
                      onChange={(e) => setSelectedBenchmark(e.target.value as typeof selectedBenchmark)}
                      className="px-2.5 py-1 rounded-lg border border-[var(--app-border)] bg-[var(--app-bg)] text-xs text-[var(--app-fg)]"
                    >
                      {REFERENCE_BENCHMARKS.map((b) => (
                        <option key={b.id} value={b.id}>{b.name}</option>
                      ))}
                    </select>
                  </div>
                  <div className="grid grid-cols-3 gap-3 text-xs pt-1">
                    <div className="p-3 rounded-xl border border-[var(--app-border-subtle)] bg-[var(--app-bg)]">
                      <span className="text-[10px] text-[var(--app-muted)] block">Your Return</span>
                      <span className="font-mono font-bold text-sm">{benchRes.portfolioReturnPct}%</span>
                    </div>
                    <div className="p-3 rounded-xl border border-[var(--app-border-subtle)] bg-[var(--app-bg)]">
                      <span className="text-[10px] text-[var(--app-muted)] block">Reference CAGR</span>
                      <span className="font-mono font-bold text-sm">{benchRes.benchmarkReferenceAnnualPct}%</span>
                    </div>
                    <div className="p-3 rounded-xl border border-[var(--app-border-subtle)] bg-[var(--app-bg)]">
                      <span className="text-[10px] text-[var(--app-muted)] block">Alpha / Excess</span>
                      <span className={`font-mono font-bold text-sm ${benchRes.outperforming ? "text-emerald-400" : "text-rose-400"}`}>
                        {benchRes.excessReturnPct >= 0 ? "+" : ""}{benchRes.excessReturnPct}%
                      </span>
                    </div>
                  </div>
                  <p className="text-[10px] text-[var(--app-muted)]">{benchRes.disclaimer}</p>
                </div>
                )}
              </div>
            );
          })()}
        </div>
      )}

      {/* 7. TRANSACTION HISTORY TAB */}
      {viewTab === "transactions" && (
        <div
          className="rounded-2xl border border-[var(--app-border)] overflow-hidden shadow-xs"
          style={{ backgroundColor: "var(--app-card)" }}
        >
          <div className="p-4 border-b border-[var(--app-border)] flex items-center justify-between">
            <h2 className="text-sm font-bold text-[var(--app-fg)] flex items-center gap-2">
              <History size={16} className="text-[#387ED1]" />
              <span>Investment & Redemption Log</span>
            </h2>
            <span className="text-xs text-[var(--app-muted)] font-mono">
              {transactions.length} records
            </span>
          </div>

          {transactions.length === 0 ? (
            <div className="py-12 text-center text-xs text-[var(--app-muted)]">
              No transactions recorded yet.
            </div>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-left text-xs">
                <thead>
                  <tr className="border-b border-[var(--app-border)] bg-[var(--app-card-elevated)] text-[var(--app-muted)] font-semibold uppercase">
                    <th className="py-3 px-4">Date</th>
                    <th className="py-3 px-4">Scheme</th>
                    <th className="py-3 px-4">Type</th>
                    <th className="py-3 px-4 text-right">Units</th>
                    <th className="py-3 px-4 text-right">NAV</th>
                    <th className="py-3 px-4 text-right">Total Amount</th>
                    <th className="py-3 px-4">Notes</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[var(--app-border)]">
                  {transactions.map((tx) => (
                    <tr key={tx.id} className="hover:bg-[var(--app-card-hover)]">
                      <td className="py-3 px-4 font-mono text-[var(--app-muted)]">
                        {tx.transaction_date}
                      </td>
                      <td className="py-3 px-4 font-semibold text-[var(--app-fg)] max-w-xs">
                        <span className="line-clamp-1 block">{tx.scheme_name}</span>
                      </td>
                      <td className="py-3 px-4">
                        <span
                          className={`px-2 py-0.5 rounded text-[10px] font-bold ${
                            tx.type === "SIP"
                              ? "bg-emerald-500/10 text-emerald-400 border border-emerald-500/30"
                              : tx.type === "BUY"
                              ? "bg-blue-500/10 text-blue-400 border border-blue-500/30"
                              : "bg-rose-500/10 text-rose-400 border border-rose-500/30"
                          }`}
                        >
                          {tx.type}
                        </span>
                      </td>
                      <td className="py-3 px-4 text-right font-mono text-[var(--app-fg)]">
                        {formatNumber(tx.units, 3)}
                      </td>
                      <td className="py-3 px-4 text-right font-mono text-[var(--app-muted)]">
                        ₹{formatNumber(tx.nav, 2)}
                      </td>
                      <td className="py-3 px-4 text-right font-mono font-bold text-[var(--app-fg)]">
                        {formatINR(tx.amount)}
                      </td>
                      <td className="py-3 px-4 text-[var(--app-muted)] truncate max-w-xs">
                        {tx.notes || "-"}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}

      {/* Add / Edit Mutual Fund Modal with Live AMFI Search */}
      <Modal
        isOpen={mfModalOpen}
        onClose={() => !savingMf && setMfModalOpen(false)}
        title={editingMf ? "Edit Mutual Fund / SIP" : "Add Mutual Fund Holding"}
        description={
          editingMf
            ? "Update folio units, NAV, or SIP configuration."
            : "Search live AMFI scheme directory to auto-fill scheme code, AMC, and SEBI category."
        }
        size="lg"
        footer={
          <div className="flex items-center justify-end gap-2">
            <Button variant="outline" size="sm" type="button" disabled={savingMf} onClick={() => setMfModalOpen(false)}>
              Cancel
            </Button>
            <Button variant="primary" size="sm" type="submit" form="mf-edit-form" disabled={savingMf}>
              {savingMf ? "Saving..." : editingMf ? "Save Changes" : "Add Mutual Fund"}
            </Button>
          </div>
        }
      >
        <form id="mf-edit-form" onSubmit={handleSaveMf} className="space-y-3">
          {!editingMf && (
            <div className="relative">
              <Input
                label="Search AMFI Directory (Live)"
                placeholder="Type scheme name (e.g. Parag Parikh Flexi Cap, Nifty 50)..."
                value={amfiQuery}
                onChange={(e) => setAmfiQuery(e.target.value)}
                onFocus={() => amfiResults.length > 0 && setShowAmfiDropdown(true)}
              />
              {searchingAmfi && (
                <div className="text-[11px] text-[var(--app-muted)] mt-1">Searching AMFI registry...</div>
              )}
              {showAmfiDropdown && amfiResults.length > 0 && (
                <div className="absolute z-30 left-0 right-0 mt-1 max-h-56 overflow-y-auto rounded-xl border border-[var(--app-border)] bg-[var(--app-card)] shadow-xl divide-y divide-[var(--app-border)]">
                  {amfiResults.slice(0, 12).map((s) => (
                    <button
                      key={s.schemeCode}
                      type="button"
                      onClick={() => handleSelectAmfiScheme(s)}
                      className="w-full text-left px-3 py-2.5 hover:bg-[var(--app-card-hover)] transition-colors"
                    >
                      <div className="text-xs font-semibold text-[var(--app-fg)] line-clamp-1">
                        {s.schemeName}
                      </div>
                      <div className="text-[10px] text-[var(--app-muted)] flex items-center gap-2 mt-0.5">
                        <span className="font-mono">AMFI #{s.schemeCode}</span>
                        <span>•</span>
                        <span>{s.fundHouse}</span>
                        <span>•</span>
                        <span className="text-sky-400">{s.category}</span>
                      </div>
                    </button>
                  ))}
                </div>
              )}
            </div>
          )}

          <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5">
            <Input
              label="AMFI Scheme Code *"
              placeholder="e.g. 122639"
              value={mfSchemeCode}
              onChange={(e) => setMfSchemeCode(e.target.value)}
              required
            />
            <div className="sm:col-span-2">
              <Input
                label="Scheme Name *"
                placeholder="e.g. Parag Parikh Flexi Cap Fund Direct Growth"
                value={mfSchemeName}
                onChange={(e) => setMfSchemeName(e.target.value)}
                required
              />
            </div>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5">
            <Input
              label="Units Held *"
              type="number"
              step="any"
              min={editingMf ? "0" : "0.0001"}
              placeholder="e.g. 125.450"
              value={mfUnits}
              onChange={(e) => setMfUnits(e.target.value)}
              required
            />
            <Input
              label="Average Buy NAV (INR) *"
              type="number"
              step="any"
              min="0"
              placeholder="e.g. 68.40"
              value={mfAvgNav}
              onChange={(e) => setMfAvgNav(e.target.value)}
              required
            />
            <Input
              label="Current NAV (Optional)"
              type="number"
              step="any"
              min="0"
              placeholder="Auto-fetched via AMFI"
              value={mfCurrentNav}
              onChange={(e) => setMfCurrentNav(e.target.value)}
            />
          </div>

          {!editingMf && (
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5">
              <div>
                <label className="block text-[11px] font-semibold uppercase tracking-wider text-[var(--app-muted)] mb-1">
                  Plan Type
                </label>
                <select
                  value={mfPlanType}
                  onChange={(e) => setMfPlanType(e.target.value as "Direct" | "Regular")}
                  className="w-full h-9 px-3 rounded-xl bg-[var(--app-bg)] border border-[var(--app-border)] text-xs text-[var(--app-fg)] outline-none focus:border-emerald-500/50"
                >
                  <option value="Direct">Direct</option>
                  <option value="Regular">Regular</option>
                </select>
              </div>
              <div>
                <label className="block text-[11px] font-semibold uppercase tracking-wider text-[var(--app-muted)] mb-1">
                  Option
                </label>
                <select
                  value={mfDividendOption}
                  onChange={(e) => setMfDividendOption(e.target.value as "Growth" | "IDCW" | "Bonus")}
                  className="w-full h-9 px-3 rounded-xl bg-[var(--app-bg)] border border-[var(--app-border)] text-xs text-[var(--app-fg)] outline-none focus:border-emerald-500/50"
                >
                  <option value="Growth">Growth</option>
                  <option value="IDCW">IDCW</option>
                  <option value="Bonus">Bonus</option>
                </select>
              </div>
              <Input
                label="Allotment Date"
                type="date"
                value={mfTxDate}
                onChange={(e) => setMfTxDate(e.target.value)}
              />
            </div>
          )}

          <OptionalFormSection
            key={editingMf?.id ?? (mfModalOpen ? "create-mf" : "closed-mf")}
            title="Folio, SIP & Extra Details (Optional)"
            summary="AMC, category, folio #, SIP schedule, notes"
            defaultOpen={Boolean(mfIsSipActive)}
          >
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5">
              <Input
                label="Fund House (AMC)"
                placeholder="e.g. PPFAS Mutual Fund"
                value={mfFundHouse}
                onChange={(e) => setMfFundHouse(e.target.value)}
              />
              <Input
                label="Category"
                placeholder="e.g. Flexi Cap, ELSS, Index"
                value={mfCategory}
                onChange={(e) => setMfCategory(e.target.value)}
              />
              <Input
                label="Folio Number"
                placeholder="e.g. COIN_DEMAT"
                value={mfFolioNumber}
                onChange={(e) => setMfFolioNumber(e.target.value)}
              />
            </div>

            <div className="rounded-xl border border-[var(--app-border)] bg-[var(--app-bg)]/50 p-2.5 space-y-2.5">
              <label className="flex items-center gap-2 text-xs font-semibold text-[var(--app-fg)] cursor-pointer">
                <input
                  type="checkbox"
                  checked={mfIsSipActive}
                  onChange={(e) => setMfIsSipActive(e.target.checked)}
                  className="rounded border-[var(--app-border)]"
                />
                <span>Active Systematic Investment Plan (SIP)</span>
              </label>
              {mfIsSipActive && (
                <div className="grid grid-cols-2 sm:grid-cols-4 gap-2.5">
                  <Input
                    label="SIP Amount (INR)"
                    type="number"
                    step="any"
                    min="0"
                    placeholder="5000"
                    value={mfSipAmount}
                    onChange={(e) => setMfSipAmount(e.target.value)}
                  />
                  <div>
                    <label className="block text-[11px] font-semibold uppercase tracking-wider text-[var(--app-muted)] mb-1">
                      Frequency
                    </label>
                    <select
                      value={mfSipFrequency}
                      onChange={(e) => setMfSipFrequency(e.target.value as "WEEKLY" | "MONTHLY" | "QUARTERLY")}
                      className="w-full h-9 px-3 rounded-xl bg-[var(--app-bg)] border border-[var(--app-border)] text-xs text-[var(--app-fg)] outline-none focus:border-emerald-500/50"
                    >
                      <option value="MONTHLY">MONTHLY</option>
                      <option value="WEEKLY">WEEKLY</option>
                      <option value="QUARTERLY">QUARTERLY</option>
                    </select>
                  </div>
                  <Input
                    label="SIP Day (1-31)"
                    type="number"
                    min="1"
                    max="31"
                    value={mfSipDay}
                    onChange={(e) => setMfSipDay(e.target.value)}
                  />
                  <Input
                    label="Annual Step-Up %"
                    type="number"
                    step="any"
                    min="0"
                    value={mfSipStepUp}
                    onChange={(e) => setMfSipStepUp(e.target.value)}
                  />
                </div>
              )}
            </div>

            <Input
              label="Sub-category / Notes"
              placeholder="ELSS Lock-in details, goal tag..."
              value={mfNotes}
              onChange={(e) => setMfNotes(e.target.value)}
            />
          </OptionalFormSection>
        </form>
      </Modal>

      <Modal
        isOpen={Boolean(deleteConfirmMf)}
        onClose={() => !deletingMf && setDeleteConfirmMf(null)}
        title="Delete Mutual Fund Holding"
        size="sm"
      >
        <div className="space-y-4">
          <p className="text-xs text-[var(--app-muted)] leading-relaxed">
            Delete{" "}
            <span className="font-semibold text-[var(--app-fg)]">
              {deleteConfirmMf?.scheme_name}
            </span>{" "}
            (Folio: <span className="font-mono">{deleteConfirmMf?.folio_number}</span>)? This removes the holding record from your portfolio.
          </p>
          <div className="flex items-center justify-end gap-2 pt-2 border-t border-[var(--app-border-subtle)]">
            <Button
              type="button"
              variant="ghost"
              size="sm"
              disabled={deletingMf}
              onClick={() => setDeleteConfirmMf(null)}
            >
              Cancel
            </Button>
            <Button
              type="button"
              variant="danger"
              size="sm"
              loading={deletingMf}
              onClick={() => void confirmDeleteMf()}
            >
              Delete Holding
            </Button>
          </div>
        </div>
      </Modal>

      {/* Record Manual MF Order Modal */}
      <Modal
        isOpen={mfTradeModalOpen}
        onClose={() => !savingMfTrade && setMfTradeModalOpen(false)}
        title="Record Mutual Fund Order"
        size="md"
      >
        <form
          onSubmit={async (e) => {
            e.preventDefault();
            if (!mfTradeScheme.trim()) return;
            setSavingMfTrade(true);
            try {
              const token = await getFreshAccessToken();
              const res = await fetch("/api/v1/investments/transactions", {
                method: "POST",
                headers: {
                  "Content-Type": "application/json",
                  ...(token ? { Authorization: `Bearer ${token}` } : {}),
                },
                body: JSON.stringify({
                  assetClass: "MUTUAL_FUND",
                  symbolOrCode: mfTradeScheme.trim(),
                  type: mfTradeType,
                  quantity: Number(mfTradeUnits || 0),
                  priceOrNav: Number(mfTradeNav || 0),
                  transactionDate: mfTradeDate,
                }),
              });
              const j = await readJsonSafe<{ success?: boolean }>(res);
              if (!res.ok || !j?.success) {
                showToast("Order Failed", extractApiErrorMessage(j, "Could not record MF order."), "error");
                return;
              }
              showToast("Order Recorded", `${mfTradeType} recorded for ${mfTradeScheme.trim()}.`, "success");
              setMfTradeModalOpen(false);
              setMfTradeScheme("");
              setMfTradeUnits("");
              setMfTradeNav("");
              if (user?.id) await invalidateAllFinancialCache(user.id);
            } catch (err: unknown) {
              showToast("Order Failed", err instanceof Error ? err.message : "Could not record MF order.", "error");
            } finally {
              setSavingMfTrade(false);
            }
          }}
          className="space-y-3"
        >
          <Input label="Scheme Code or Name *" placeholder="e.g. 122639 or Parag Parikh Flexi Cap" value={mfTradeScheme} onChange={(e) => setMfTradeScheme(e.target.value)} required />
          <div className="grid grid-cols-2 sm:grid-cols-4 gap-2.5">
            <div>
              <label className="block text-[11px] font-medium text-[var(--app-muted)] mb-1">Type</label>
              <select
                value={mfTradeType}
                onChange={(e) => setMfTradeType(e.target.value as typeof mfTradeType)}
                className="w-full px-2.5 py-2 rounded-xl border border-[var(--app-border)] bg-[var(--app-bg)] text-xs"
              >
                <option value="BUY">BUY</option>
                <option value="SELL">SELL</option>
                <option value="DIVIDEND">DIVIDEND (IDCW)</option>
                <option value="SWITCH_IN">SWITCH IN</option>
                <option value="SWITCH_OUT">SWITCH OUT</option>
              </select>
            </div>
            <Input label="Units *" type="number" min="0" step="0.0001" value={mfTradeUnits} onChange={(e) => setMfTradeUnits(e.target.value)} required />
            <Input label="NAV (₹) *" type="number" min="0" step="0.0001" value={mfTradeNav} onChange={(e) => setMfTradeNav(e.target.value)} required />
            <Input label="Date" type="date" value={mfTradeDate} onChange={(e) => setMfTradeDate(e.target.value)} required />
          </div>
          <div className="flex justify-end gap-2 pt-2 border-t border-[var(--app-border)]">
            <Button variant="ghost" size="sm" type="button" onClick={() => setMfTradeModalOpen(false)}>Cancel</Button>
            <Button variant="primary" size="sm" type="submit" loading={savingMfTrade}>Record Order</Button>
          </div>
        </form>
      </Modal>

    </div>
  );
}
