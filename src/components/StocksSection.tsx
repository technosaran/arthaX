"use client";

import React, { useState, useEffect, useMemo, useCallback, useRef } from "react";
import { addMoney, formatINRFlex as formatINR, mulMoney, roundMoney, subMoney } from "@/utils/money";
import { autoSyncZerodhaIfConnected } from "@/utils/zerodhaSyncClient";
import { isZerodhaAccount } from "@/utils/accountGuards";
import { formatLastUpdatedStamp, getLocalDateString } from "@/utils/monthUtils";
import { readJsonSafe, extractApiErrorMessage } from "@/utils/apiClient";
import {
  TrendingUp,
  TrendingDown,
  ExternalLink,
  ArrowUpRight,
  ArrowDownRight,
  PieChart as PieChartIcon,
  Layers,
  History,
  BarChart3,
  List,
  LayoutGrid,
  RefreshCw,
  Pencil,
  Trash2,
  Plus,
} from "lucide-react";
import { EmailStatementStatusBanner, useEmailStatementSync } from "@/components/EmailStatementStatusBanner";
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
import { Input } from "@/components/ui/Input";
import { Select } from "@/components/ui/Select";
import { SegmentedControl } from "@/components/ui/SegmentedControl";
import { invalidateAllFinancialCache } from "@/utils/cacheClient";
import InteractiveDonutChart, { DonutSegment } from "@/components/charts/InteractiveDonutChart";
import { DISTINCT_CHART_PALETTE, ensureDistinctSegmentColors, getCategoryColor } from "@/utils/chartColors";
import EntityLogo from "@/components/EntityLogo";

export interface StockHolding {
  id: string;
  user_id: string;
  symbol: string;
  exchange: "NSE" | "BSE";
  company_name: string;
  sector: string;
  quantity: number;
  avg_buy_price: number;
  currency: string;
  account_id: string | null;
  notes: string | null;
  target_price: number | null;
  stop_loss: number | null;
  created_at: string;
  updated_at: string;
}

export interface StockTransaction {
  id: string;
  user_id: string;
  holding_id: string;
  symbol: string;
  exchange: "NSE" | "BSE";
  type: "BUY" | "SELL";
  quantity: number;
  price: number;
  brokerage_charges: number;
  transaction_date: string;
  notes: string | null;
  created_at: string;
}

export interface StockQuote {
  symbol: string;
  exchange: "NSE" | "BSE";
  companyName: string;
  currentPrice: number;
  previousClose: number;
  change: number;
  changePercent: number;
  dayHigh?: number;
  dayLow?: number;
  fiftyTwoWeekHigh?: number;
  fiftyTwoWeekLow?: number;
  volume?: number;
  currency: "INR";
  lastUpdated: string;
  isStale?: boolean;
}

export interface MarketStatus {
  isOpen: boolean;
  phase: "LIVE" | "PRE_MARKET" | "POST_MARKET" | "CLOSED_WEEKEND" | "CLOSED";
  message: string;
  istTime: string;
}

const SECTOR_COLORS: Record<string, string> = {
  "IT Services": "#3B82F6", // Royal Blue
  "Banking & Finance": "#10B981", // Emerald Green
  "Energy & Power": "#F59E0B", // Amber Gold
  "Automobile": "#EF4444", // Crimson Red
  "FMCG & Consumer": "#A855F7", // Amethyst Purple
  "Healthcare & Pharma": "#EC4899", // Hot Pink
  "Metals & Mining": "#64748B", // Cool Slate
  "Infrastructure & Construction": "#F97316", // Deep Orange
  "Telecommunications": "#06B6D4", // Cyan Aqua
  "Chemicals": "#84CC16", // Chartreuse Lime
  "Capital Markets & Fintech": "#6366F1", // Indigo
  "Other": "#D946EF", // Fuchsia Orchid
};

export default function StocksSection() {
  const { user } = useAuth();
  const { showToast } = useToast();

  // Holdings & Quotes State
  const [holdings, setHoldings] = useState<StockHolding[]>([]);
  const [transactions, setTransactions] = useState<StockTransaction[]>([]);
  const [quotes, setQuotes] = useState<Record<string, StockQuote>>({});
  const [accounts, setAccounts] = useState<{ id: string; name: string; type: string; balance?: number }[]>([]);

  // UI state
  const [loading, setLoading] = useState(true);
  const [lastUpdatedAt, setLastUpdatedAt] = useState<number | null>(null);
  const inFlightRef = useRef<boolean>(false);
  const pendingRefetchRef = useRef<boolean>(false);
  const autoSyncedRef = useRef<boolean>(false);
  const isMountedRef = useRef<boolean>(true);
  const activeUserIdRef = useRef<string | null>(user?.id ?? null);
  const holdingsRef = useRef<StockHolding[]>(holdings);

  useEffect(() => {
    holdingsRef.current = holdings;
  }, [holdings]);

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
      setAccounts([]);
      setLoading(false);
    }
  }

  useEffect(() => {
    activeUserIdRef.current = user?.id ?? null;
    autoSyncedRef.current = false;
  }, [user]);
  const [syncingZerodha, setSyncingZerodha] = useState(false);
  const [viewTab, setViewTab] = useState<string>("holdings");
  const [displayMode, setDisplayMode] = useState<"table" | "grid">("table");
  const [showExited, setShowExited] = useState(false);
  const emailSync = useEmailStatementSync({
    scope: "investments",
    onSynced: () => fetchData(),
  });

  // Add / Edit Stock Modal State
  const [stockModalOpen, setStockModalOpen] = useState(false);
  const [editingStock, setEditingStock] = useState<StockHolding | null>(null);
  const [savingStock, setSavingStock] = useState(false);
  const [deleteConfirmHolding, setDeleteConfirmHolding] = useState<StockHolding | null>(null);
  const [deletingStock, setDeletingStock] = useState(false);
  const [formSymbol, setFormSymbol] = useState("");
  const [formExchange, setFormExchange] = useState<"NSE" | "BSE">("NSE");
  const [formCompanyName, setFormCompanyName] = useState("");
  const [formSector, setFormSector] = useState("");
  const [formQuantity, setFormQuantity] = useState("");
  const [formAvgBuyPrice, setFormAvgBuyPrice] = useState("");
  const [formTargetPrice, setFormTargetPrice] = useState("");
  const [formStopLoss, setFormStopLoss] = useState("");
  const [formAccountId, setFormAccountId] = useState("");
  const [formTransactionDate, setFormTransactionDate] = useState(() => getLocalDateString(new Date(), "Asia/Kolkata"));
  const [formNotes, setFormNotes] = useState("");

  // Record Trade / Corporate Action Modal + Cross-Asset Ledger
  const [tradeActionOpen, setTradeActionOpen] = useState(false);
  const [taSymbol, setTaSymbol] = useState("");
  const [taExchange, setTaExchange] = useState<"NSE" | "BSE">("NSE");
  const [taType, setTaType] = useState<string>("BUY");
  const [taQty, setTaQty] = useState("");
  const [taPrice, setTaPrice] = useState("");
  const [taAmount, setTaAmount] = useState("");
  const [taSplitRatio, setTaSplitRatio] = useState("");
  const [taCharges, setTaCharges] = useState("");
  const [taDate, setTaDate] = useState(() => getLocalDateString(new Date(), "Asia/Kolkata"));
  const [taNotes, setTaNotes] = useState("");
  const [savingTradeAction, setSavingTradeAction] = useState(false);
  const [crossLedger, setCrossLedger] = useState<Array<{
    id: string;
    assetClass: string;
    instrument: string;
    type: string;
    quantity: number;
    unitPrice: number;
    amount: number;
    date: string;
    notes?: string | null;
  }>>([]);

  const loadCrossLedger = useCallback(async () => {
    try {
      const headers = await getFreshAccessToken().then((t) => (t ? { Authorization: `Bearer ${t}` } : ({} as Record<string, string>)));
      const res = await fetch("/api/v1/investments/ledger?limit=40", { headers });
      const j = await readJsonSafe<{ success?: boolean; data?: { entries?: typeof crossLedger } }>(res);
      if (res.ok && j?.success && Array.isArray(j.data?.entries)) {
        setCrossLedger(j.data.entries);
      }
    } catch {
      // Non-fatal
    }
  }, []);

  // Formatters

  const formatNumber = useCallback((val: number, maxDigits = 2) => {
    return new Intl.NumberFormat("en-IN", {
      maximumFractionDigits: maxDigits,
    }).format(val);
  }, []);

  // Fetch real Indian market quotes from /api/v1/stocks/quote (deduplicated & chunked in batches of 50)
  const fetchQuotesForHoldings = useCallback(async (list: StockHolding[], force = false) => {
    const activeHoldings = list.filter((h) => Number(h.quantity) > 0);
    if (activeHoldings.length === 0) return;
    const reqUserId = activeUserIdRef.current;
    try {
      const uniquePairs = Array.from(
        new Set(activeHoldings.map((h) => `${h.symbol.trim().toUpperCase()}:${h.exchange || "NSE"}`))
      );
      const chunks: string[][] = [];
      for (let i = 0; i < uniquePairs.length; i += 50) {
        chunks.push(uniquePairs.slice(i, i + 50));
      }

      const mergedQuotes: Record<string, StockQuote> = {};
      let hadError = false;
      const accessToken = await getFreshAccessToken();
      const headers: Record<string, string> = {};
      if (accessToken) {
        headers["Authorization"] = `Bearer ${accessToken}`;
      }
      const chunkResults = await Promise.all(
        chunks.map(async (chunk) => {
          const symbolParams = chunk.join(",");
          const url = `/api/v1/stocks/quote?symbols=${encodeURIComponent(symbolParams)}${
            force ? "&refresh=true" : ""
          }`;
          const res = await fetch(url, { headers });
          if (!res.ok) {
            return { ok: false as const, quotes: null };
          }
          const data = await readJsonSafe<{ quotes?: Record<string, StockQuote> }>(res);
          return { ok: true as const, quotes: data?.quotes ?? null };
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
      if (force) {
        if (hadError && Object.keys(mergedQuotes).length === 0) {
          showToast("Quote Refresh Failed", "Could not fetch latest market prices from NSE/BSE.", "error");
        } else {
          showToast("Quotes Updated", "Latest Indian stock market prices refreshed successfully.", "success");
        }
      }
    } catch (err) {
      console.error("[Stocks] Error updating quotes:", err);
      if (force) {
        showToast("Quote Refresh Failed", "Could not fetch latest market prices from NSE/BSE.", "error");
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

      const [holdingsRes, accountsRes] = await Promise.all([
        fetch("/api/v1/stocks/holdings", { headers }),
        fetch("/api/v1/accounts", { headers }),
      ]);

      if (!isMountedRef.current || activeUserIdRef.current !== reqUserId) return;

      if (accountsRes.ok) {
        const accountsJson = await readJsonSafe<{
          success?: boolean;
          data?: Array<{ id: string; name: string; type: string; balance?: number }>;
        }>(accountsRes);
        if (accountsJson?.success && Array.isArray(accountsJson.data)) {
          const sortedAccounts = [...accountsJson.data]
            .map((a) => ({ id: a.id, name: a.name, type: a.type, balance: Number(a.balance) || 0 }))
            .sort((a, b) => a.name.localeCompare(b.name));
          setAccounts(sortedAccounts);
        }
      }

      if (!holdingsRes.ok) {
        throw new Error(`HTTP ${holdingsRes.status}`);
      }
      const json = await readJsonSafe<{ holdings?: StockHolding[]; transactions?: StockTransaction[] }>(holdingsRes);
      const holdingsData: StockHolding[] = json?.holdings || [];
      setHoldings(holdingsData);
      setTransactions(json?.transactions || []);
      setLastUpdatedAt(Date.now());

      // Immediately fetch live quotes for all active holdings
      if (holdingsData.length > 0) {
        void fetchQuotesForHoldings(holdingsData, false);
      }
    } catch (err) {
      if (!isMountedRef.current || activeUserIdRef.current !== reqUserId) return;
      console.error("[Stocks] Error loading holdings:", err);
      showToast("Portfolio Load Failed", "Failed to load stock portfolio data. Please check connection.", "error");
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
  }, [user, showToast, fetchQuotesForHoldings]);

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

  // Sync holdings directly from Zerodha Kite API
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
          "Failed to sync Zerodha portfolio";
        throw new Error(errorMsg);
      }
      const count = json.data?.stocksSynced ?? 0;
      const wallet = json.data?.walletBalance;
      showToast(
        "Zerodha Synced!",
        count > 0
          ? `Successfully synced ${count} stocks from Zerodha Kite.`
          : `Zerodha sync completed! Broker Cash (Zerodha margin): ${formatINR(Number(wallet) || 0)}. No active stock holdings in Zerodha DEMAT.`,
        "success"
      );
      await invalidateAllFinancialCache(user?.id);
      await fetchData();
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : "Failed to sync Zerodha stocks";
      showToast("Zerodha Sync Failed", msg, "error");
    } finally {
      setSyncingZerodha(false);
    }
  };

  const openEditStockModal = (holding: StockHolding) => {
    setEditingStock(holding);
    setFormSymbol(holding.symbol);
    setFormExchange(holding.exchange);
    setFormCompanyName(holding.company_name || holding.symbol);
    setFormSector(holding.sector || "Other");
    setFormQuantity(String(holding.quantity ?? 0));
    setFormAvgBuyPrice(String(holding.avg_buy_price ?? 0));
    setFormTargetPrice(holding.target_price ? String(holding.target_price) : "");
    setFormStopLoss(holding.stop_loss ? String(holding.stop_loss) : "");
    setFormAccountId(holding.account_id || "");
    setFormTransactionDate(getLocalDateString(new Date(), "Asia/Kolkata"));
    setFormNotes(holding.notes || "");
    setStockModalOpen(true);
  };

  const handleSaveStock = async (e: React.FormEvent) => {
    e.preventDefault();
    if (savingStock) return;
    const qty = Number(formQuantity);
    const avgPrice = Number(formAvgBuyPrice);
    if (!editingStock && !formSymbol.trim()) {
      showToast("Missing Symbol", "Please enter an NSE or BSE stock ticker symbol.", "warning");
      return;
    }
    if (!Number.isFinite(qty) || (editingStock ? qty < 0 : qty <= 0)) {
      showToast("Invalid Quantity", editingStock ? "Quantity cannot be negative." : "Quantity must be greater than 0.", "warning");
      return;
    }
    if (!Number.isFinite(avgPrice) || avgPrice < 0) {
      showToast("Invalid Price", "Average buy price cannot be negative.", "warning");
      return;
    }

    const parsedTarget = formTargetPrice.trim() ? Number(formTargetPrice) : null;
    const parsedStop = formStopLoss.trim() ? Number(formStopLoss) : null;
    if (
      (parsedTarget !== null && (!Number.isFinite(parsedTarget) || parsedTarget <= 0)) ||
      (parsedStop !== null && (!Number.isFinite(parsedStop) || parsedStop <= 0))
    ) {
      showToast("Invalid Alert Level", "Target price and stop loss must be valid positive numbers.", "warning");
      return;
    }

    setSavingStock(true);
    try {
      const accessToken = await getFreshAccessToken();
      const headers: Record<string, string> = { "Content-Type": "application/json" };
      if (accessToken) headers["Authorization"] = `Bearer ${accessToken}`;

      const method = editingStock ? "PUT" : "POST";
      const payload = editingStock
        ? {
            id: editingStock.id,
            company_name: formCompanyName.trim() || editingStock.company_name,
            sector: formSector.trim() || "Other",
            quantity: qty,
            avg_buy_price: avgPrice,
            target_price: parsedTarget,
            stop_loss: parsedStop,
            account_id: formAccountId || null,
            notes: formNotes.trim() || null,
          }
        : {
            symbol: formSymbol.trim().toUpperCase(),
            exchange: formExchange,
            company_name: formCompanyName.trim() || formSymbol.trim().toUpperCase(),
            sector: formSector.trim() || "Other",
            quantity: qty,
            avg_buy_price: avgPrice,
            target_price: parsedTarget,
            stop_loss: parsedStop,
            account_id: formAccountId || null,
            transaction_date: formTransactionDate || undefined,
            notes: formNotes.trim() || null,
          };

      const res = await fetch("/api/v1/stocks/holdings", {
        method,
        headers,
        body: JSON.stringify(payload),
      });
      const json = await readJsonSafe(res);
      if (!res.ok) {
        throw new Error(extractApiErrorMessage(json, "Failed to save stock holding"));
      }

      showToast(
        editingStock ? "Stock Updated" : "Stock Added",
        editingStock
          ? `Updated ${editingStock.symbol} holding details.`
          : `Added ${formSymbol.trim().toUpperCase()} (${formExchange}) to your portfolio.`,
        "success"
      );
      setStockModalOpen(false);
      await invalidateAllFinancialCache(user?.id);
      await fetchData();
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : "Could not save stock holding";
      showToast("Save Failed", msg, "error");
    } finally {
      setSavingStock(false);
    }
  };

  const handleDeleteStock = (holding: StockHolding) => {
    setDeleteConfirmHolding(holding);
  };

  const confirmDeleteStock = async () => {
    if (!deleteConfirmHolding || deletingStock) return;
    setDeletingStock(true);
    try {
      const accessToken = await getFreshAccessToken();
      const headers: Record<string, string> = {};
      if (accessToken) headers["Authorization"] = `Bearer ${accessToken}`;

      const res = await fetch(`/api/v1/stocks/holdings?id=${encodeURIComponent(deleteConfirmHolding.id)}`, {
        method: "DELETE",
        headers,
      });
      const json = await readJsonSafe(res);
      if (!res.ok) {
        throw new Error(extractApiErrorMessage(json, "Failed to delete holding"));
      }
      showToast(
        "Holding Removed",
        `Removed ${deleteConfirmHolding.symbol} (${deleteConfirmHolding.exchange}).`,
        "success"
      );
      setDeleteConfirmHolding(null);
      await invalidateAllFinancialCache(user?.id);
      await fetchData();
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : "Delete failed";
      showToast("Delete Failed", msg, "error");
    } finally {
      setDeletingStock(false);
    }
  };

  // Portfolio Calculations
  const portfolioStats = useMemo(() => {
    let totalInvested = 0;
    let totalCurrentValue = 0;
    let totalDayChange = 0;
    let totalPrevValue = 0;

    const enriched = [];
    for (const h of holdings) {
      const quoteKey = `${h.symbol}:${h.exchange}`;
      const quote = quotes[quoteKey];

      const qty = Number(h.quantity) || 0;
      const avgPrice = Number(h.avg_buy_price) || 0;
      const invested = mulMoney(qty, avgPrice);

      // Current Price fallback to avgPrice if quote not loaded yet
      const ltp = quote && quote.currentPrice > 0 ? quote.currentPrice : avgPrice;
      const currentValue = mulMoney(qty, ltp);
      const pnl = subMoney(currentValue, invested);
      const pnlPercentDefined = invested > 0 ? (pnl / invested) * 100 : null;
      const pnlPercent = pnlPercentDefined ?? 0;

      const dayChangePerShare = quote?.change || 0;
      const dayChangePercent = quote?.changePercent || 0;
      const dayTotalChange = mulMoney(qty, dayChangePerShare);
      const prevClose = quote?.previousClose && quote.previousClose > 0 ? quote.previousClose : ltp;

      totalInvested = roundMoney(totalInvested + invested);
      totalCurrentValue = roundMoney(totalCurrentValue + currentValue);
      totalDayChange = roundMoney(totalDayChange + dayTotalChange);
      totalPrevValue = roundMoney(totalPrevValue + mulMoney(qty, prevClose));

      enriched.push({
        ...h,
        qty,
        avgPrice,
        invested,
        ltp,
        currentValue,
        pnl,
        pnlPercent,
        pnlPercentDefined,
        dayChangePerShare,
        dayChangePercent,
        dayTotalChange,
        quote,
      });
    }

    const totalPnL = subMoney(totalCurrentValue, totalInvested);
    const totalPnLPercentDefined = totalInvested > 0 ? (totalPnL / totalInvested) * 100 : null;
    const totalPnLPercent = totalPnLPercentDefined ?? 0;
    const dayChangePercentDefined = totalPrevValue > 0 ? (totalDayChange / totalPrevValue) * 100 : null;
    const dayChangePercent = dayChangePercentDefined ?? 0;

    return {
      totalInvested,
      totalCurrentValue,
      totalPnL,
      totalPnLPercent,
      totalPnLPercentDefined,
      totalDayChange,
      dayChangePercent,
      dayChangePercentDefined,
      enrichedHoldings: enriched,
    };
  }, [holdings, quotes]);

  const [portfolioRiskMetrics, setPortfolioRiskMetrics] = useState<{
    hhi?: number;
    effective_n?: number;
    concentration_tier?: string;
    top_1_concentration_pct?: number;
  } | null>(null);

  useEffect(() => {
    const active = portfolioStats.enrichedHoldings.filter((h) => h.qty > 0 && h.currentValue > 0);
    if (active.length === 0) {
      return;
    }
    const controller = new AbortController();
    fetch("/api/v1/calculations/portfolio-risk", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      signal: controller.signal,
      body: JSON.stringify({
        holdings: active.map((h) => ({
          symbol: h.symbol,
          asset_class: "equity",
          current_value: h.currentValue,
          invested: h.invested,
        })),
      }),
    })
      .then((res) =>
        res.ok
          ? readJsonSafe<{
              success?: boolean;
              data?: {
                concentration_risk?: {
                  hhi?: number;
                  effective_n?: number;
                  concentration_tier?: string;
                  top_1_concentration_pct?: number;
                };
              };
            }>(res)
          : null
      )
      .then((json) => {
        if (json?.success && json.data?.concentration_risk) {
          setPortfolioRiskMetrics(json.data.concentration_risk);
        }
      })
      .catch(() => {
        // Ignore transient offline errors
      });
    return () => controller.abort();
  }, [portfolioStats.enrichedHoldings]);

  // Filtered & Sorted Holdings
  const displayedHoldings = useMemo(() => {
    let list = [...portfolioStats.enrichedHoldings];

    if (!showExited) {
      list = list.filter((item) => item.qty > 0);
    }

    list.sort((a, b) => b.currentValue - a.currentValue);

    return list;
  }, [portfolioStats.enrichedHoldings, showExited]);

  // Sector breakdown segments for InteractiveDonutChart (active holdings only)
  const sectorSegments: DonutSegment[] = useMemo(() => {
    const sectorTotals: Record<string, number> = {};

    for (const h of portfolioStats.enrichedHoldings) {
      if (h.qty <= 0 || h.currentValue <= 0) continue;
      const sec = h.sector || "Other";
      sectorTotals[sec] = (sectorTotals[sec] || 0) + h.currentValue;
    }

    const totalVal = portfolioStats.totalCurrentValue;

    const sorted = Object.entries(sectorTotals)
      .map(([sec, val]) => ({
        label: sec,
        value: val,
        color: getCategoryColor(sec, SECTOR_COLORS),
        percentage: totalVal > 0 ? (val / totalVal) * 100 : 0,
        subtitle: formatINR(val),
      }))
      .sort((a, b) => b.value - a.value);

    return ensureDistinctSegmentColors(sorted);
  }, [portfolioStats.enrichedHoldings, portfolioStats.totalCurrentValue]);

  // Stock weight allocation segments (active holdings only)
  const stockWeightSegments: DonutSegment[] = useMemo(() => {
    const totalVal = portfolioStats.totalCurrentValue;
    const top10 = [...portfolioStats.enrichedHoldings]
      .filter((h) => h.qty > 0 && h.currentValue > 0)
      .sort((a, b) => b.currentValue - a.currentValue)
      .slice(0, 10)
      .map((h, i) => ({
        label: h.symbol,
        value: h.currentValue,
        color: DISTINCT_CHART_PALETTE[i % DISTINCT_CHART_PALETTE.length],
        percentage: totalVal > 0 ? (h.currentValue / totalVal) * 100 : 0,
        subtitle: `${h.qty} shares • ${formatINR(h.currentValue)}`,
      }));
    return ensureDistinctSegmentColors(top10);
  }, [portfolioStats.enrichedHoldings, portfolioStats.totalCurrentValue]);

  // Deep Links for Zerodha Kite
  const getKiteChartUrl = (symbol: string, exchange = "NSE") => {
    return `https://kite.zerodha.com/chart/ext/ciq/${exchange}/${encodeURIComponent(symbol)}`;
  };

  const zerodhaAccount = useMemo(() => {
    return accounts.find(
      (a) =>
        isZerodhaAccount(a) ||
        a.type.toUpperCase() === "INVESTMENT"
    );
  }, [accounts]);

  return (
    <div
      className="app-section-scroll flex-1 h-full p-4 sm:p-6 md:p-8 overflow-y-auto select-none space-y-6 sm:space-y-8"
      style={{ backgroundColor: "var(--app-bg)", color: "var(--app-fg)" }}
    >
      {/* SECTION HEADER WITH LIVE ZERODHA STATUS */}
      <PageHeader
        title="Stocks & Equities"
        icon={<TrendingUp className="text-emerald-400" size={26} />}
        description={
          lastUpdatedAt
            ? `Indian markets (NSE & BSE) portfolio with Zerodha Kite sync • ${formatLastUpdatedStamp(lastUpdatedAt)}`
            : "Indian markets (NSE & BSE) portfolio with live price updates and Zerodha Kite sync."
        }
        actions={
          <div className="flex flex-wrap items-center gap-2">
            <Button
              variant="outline"
              size="sm"
              icon={<Plus size={13} />}
              onClick={() => setTradeActionOpen(true)}
              title="Record Buy, Sell, Dividend, Split, Bonus, Rights, Demerger or Buyback"
            >
              Record Trade / Action
            </Button>
            <Button
              variant="outline"
              size="sm"
              icon={<RefreshCw size={13} />}
              disabled={holdings.filter((h) => Number(h.quantity) > 0).length === 0}
              onClick={() => void fetchQuotesForHoldings(holdings, true)}
              title="Refresh live NSE/BSE prices for active stocks"
            >
              Refresh Quotes
            </Button>
            <Button
              variant="primary"
              size="sm"
              icon={<RefreshCw size={13} className={syncingZerodha ? "animate-spin" : ""} />}
              disabled={syncingZerodha}
              onClick={handleSyncZerodha}
              title="Sync Zerodha Demat holdings and margins"
            >
              {syncingZerodha ? "Syncing Zerodha..." : "Sync Zerodha"}
            </Button>
          </div>
        }
      />

      <EmailStatementStatusBanner automation={emailSync} scope="investments" />

      {!loading && zerodhaAccount && (
        <div className="px-4 py-2.5 rounded-xl border border-[var(--app-border)] bg-[var(--app-card-subtle)] flex flex-wrap items-center justify-between gap-2 text-xs">
          <div className="flex items-center gap-2 text-[var(--app-muted)]">
            <span className="font-semibold text-[var(--app-fg)]">Broker Cash (Zerodha margin):</span>
            <span className="font-mono font-bold text-cyan-700 dark:text-cyan-400 privacy-mask">
              {formatINR(Number(zerodhaAccount.balance) || 0)}
            </span>
          </div>
          <span className="text-[11px] text-[var(--app-muted)]">
            Tracked in Accounts separately from equity holdings
          </span>
        </div>
      )}

      {/* TOP PORTFOLIO STATS (ZERODHA KITE STYLE) */}
      {loading ? (
        <div aria-busy="true" className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4 sm:gap-5">
          <StatCardSkeleton />
          <StatCardSkeleton />
          <StatCardSkeleton />
          <StatCardSkeleton />
        </div>
      ) : (
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4 sm:gap-5">
        {/* Total Invested */}
        <StatCard
          label="Total Invested"
          value={formatINR(portfolioStats.totalInvested)}
          subtitle={`${holdings.filter((h) => Number(h.quantity) > 0).length} active stocks across NSE & BSE`}
          icon={<Layers className="text-sky-400" size={18} />}
        />

        {/* Current Portfolio Value */}
        <StatCard
          label="Current Portfolio Value"
          value={
            <span className="text-[var(--app-fg)] font-bold">
              {formatINR(portfolioStats.totalCurrentValue)}
            </span>
          }
          subtitle={
            portfolioStats.totalInvested > 0
              ? `${portfolioStats.totalCurrentValue >= portfolioStats.totalInvested ? "+" : ""}${formatINR(
                  portfolioStats.totalPnL
                )} total delta`
              : "No stock positions yet"
          }
          icon={<BarChart3 className="text-emerald-400" size={18} />}
        />

        {/* Total Overall P&L */}
        <StatCard
          label="Overall Returns (P&L)"
          value={
            <span
              className={`font-mono font-bold ${
                portfolioStats.totalPnL >= 0 ? "text-emerald-400" : "text-rose-400"
              }`}
            >
              {portfolioStats.totalPnL >= 0 ? "+" : ""}
              {formatINR(portfolioStats.totalPnL)}
            </span>
          }
          subtitle={
            <span
              className={`font-semibold ${
                portfolioStats.totalPnL >= 0 ? "text-emerald-400" : "text-rose-400"
              }`}
            >
              {portfolioStats.totalPnLPercentDefined !== null
                ? `${portfolioStats.totalPnL >= 0 ? "+" : ""}${portfolioStats.totalPnLPercentDefined.toFixed(2)}% absolute return`
                : "N/A (no cost basis)"}
            </span>
          }
          icon={
            portfolioStats.totalPnL >= 0 ? (
              <TrendingUp className="text-emerald-400" size={18} />
            ) : (
              <TrendingDown className="text-rose-400" size={18} />
            )
          }
        />

        {/* Today's P&L */}
        <StatCard
          label="Day's P&L (Today)"
          value={
            <span
              className={`font-mono font-bold ${
                portfolioStats.totalDayChange >= 0 ? "text-emerald-400" : "text-rose-400"
              }`}
            >
              {portfolioStats.totalDayChange >= 0 ? "+" : ""}
              {formatINR(portfolioStats.totalDayChange)}
            </span>
          }
          subtitle={
            <span
              className={`font-semibold ${
                portfolioStats.totalDayChange >= 0 ? "text-emerald-400" : "text-rose-400"
              }`}
            >
              {portfolioStats.dayChangePercentDefined !== null
                ? `${portfolioStats.totalDayChange >= 0 ? "+" : ""}${portfolioStats.dayChangePercentDefined.toFixed(2)}% vs Prev Close`
                : "N/A vs Prev Close"}
            </span>
          }
          icon={
            portfolioStats.totalDayChange >= 0 ? (
              <ArrowUpRight className="text-emerald-400" size={18} />
            ) : (
              <ArrowDownRight className="text-rose-400" size={18} />
            )
          }
        />
      </div>
      )}

      {/* VIEW TABS & TOOLBAR */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 pb-2 border-b border-[var(--app-border)]">
        <SegmentedControl
          value={viewTab}
          onChange={(val) => {
            setViewTab(val);
            if (val === "transactions") void loadCrossLedger();
          }}
          options={[
            {
              value: "holdings",
              label: `Holdings (${holdings.filter((h) => Number(h.quantity) > 0).length})`,
              icon: <List size={14} />,
            },
            {
              value: "allocation",
              label: "Sector & Allocation",
              icon: <PieChartIcon size={14} />,
            },
            {
              value: "transactions",
              label: `Trade Activity (${transactions.length})`,
              icon: <History size={14} />,
            },
          ]}
        />

        {/* Table vs Grid toggle for Holdings View */}
        {viewTab === "holdings" && (
          <div className="flex items-center gap-2 self-end sm:self-auto">
            <span className="text-xs text-[var(--app-muted)] hidden sm:inline">View:</span>
            <div className="flex items-center p-1 rounded-xl bg-[var(--app-card)] border border-[var(--app-border)]">
              <button
                type="button"
                onClick={() => setDisplayMode("table")}
                aria-label="Zerodha Kite Table View"
                aria-pressed={displayMode === "table"}
                className={`p-1.5 rounded-lg text-xs transition-colors ${
                  displayMode === "table"
                    ? "bg-[var(--app-card-elevated)] text-[var(--app-fg)] font-semibold shadow-xs"
                    : "text-[var(--app-muted)] hover:text-[var(--app-fg)]"
                }`}
                title="Zerodha Kite Table View"
              >
                <List size={14} />
              </button>
              <button
                type="button"
                onClick={() => setDisplayMode("grid")}
                aria-label="Visual Card Grid"
                aria-pressed={displayMode === "grid"}
                className={`p-1.5 rounded-lg text-xs transition-colors ${
                  displayMode === "grid"
                    ? "bg-[var(--app-card-elevated)] text-[var(--app-fg)] font-semibold shadow-xs"
                    : "text-[var(--app-muted)] hover:text-[var(--app-fg)]"
                }`}
                title="Visual Card Grid"
              >
                <LayoutGrid size={14} />
              </button>
            </div>
          </div>
        )}
      </div>

      {/* VIEW 1: HOLDINGS TAB */}
      {viewTab === "holdings" && (
        <div className="space-y-5 animate-in fade-in duration-200">
          {/* MAIN CONTENT AREA */}
          {loading ? (
            <div className="space-y-3">
              <Skeleton className="h-12 w-full rounded-xl" />
              <Skeleton className="h-16 w-full rounded-xl" />
              <Skeleton className="h-16 w-full rounded-xl" />
              <Skeleton className="h-16 w-full rounded-xl" />
            </div>
          ) : holdings.length === 0 ? (
            <EmptyState
              icon={<TrendingUp size={36} className="text-emerald-400" />}
              title="No Stocks Found in Portfolio"
              description={
                zerodhaAccount && Number(zerodhaAccount.balance) > 0
                  ? `Broker Cash (Zerodha margin) is active: ${formatINR(Number(zerodhaAccount.balance))}. Margin cash is tracked separately from Stocks — equity holdings appear here once purchased or synced.`
                  : "Your Demat stock holdings from Zerodha Kite will automatically synchronize and appear here."
              }
              action={
                <Button
                  variant="primary"
                  size="sm"
                  icon={<RefreshCw size={14} className={syncingZerodha ? "animate-spin" : ""} />}
                  disabled={syncingZerodha}
                  onClick={handleSyncZerodha}
                >
                  {syncingZerodha ? "Syncing Zerodha..." : "Sync Zerodha Now"}
                </Button>
              }
            />
          ) : displayedHoldings.length === 0 ? (
            <div className="p-8 text-center rounded-2xl bg-[var(--app-card)] border border-[var(--app-border)]">
              <p className="text-sm text-[var(--app-muted)]">
                All stock positions have 0 active shares (exited).
              </p>
              {!showExited && holdings.some((h) => Number(h.quantity) <= 0) && (
                <div className="mt-3 flex items-center justify-center gap-2">
                  <Button variant="outline" size="xs" onClick={() => setShowExited(true)}>
                    Show Exited Holdings
                  </Button>
                </div>
              )}
            </div>
          ) : displayMode === "table" ? (
            /* ZERODHA KITE TABULAR HOLDINGS VIEW */
            <div className="rounded-2xl border border-[var(--app-border)] bg-[var(--app-card)] overflow-hidden shadow-xs">
              <div className="overflow-x-auto">
                <table className="w-full text-left border-collapse text-xs">
                  <thead>
                    <tr className="border-b border-[var(--app-border)] bg-[var(--app-card-elevated)]/60 text-[var(--app-muted)] uppercase tracking-wider font-semibold">
                      <th className="py-3 px-3">Instrument</th>
                      <th className="py-3 px-2.5 text-right whitespace-nowrap">Qty</th>
                      <th className="py-3 px-2.5 text-right whitespace-nowrap">Avg. Cost</th>
                      <th className="py-3 px-2.5 text-right whitespace-nowrap">LTP (Live)</th>
                      <th className="py-3 px-2.5 text-right whitespace-nowrap">Cur. Value</th>
                      <th className="py-3 px-2.5 text-right whitespace-nowrap">Total P&L</th>
                      <th className="py-3 px-2.5 text-right whitespace-nowrap">Day&apos;s Chg</th>
                      <th className="py-3 px-3 text-center whitespace-nowrap">Actions</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[var(--app-border)]">
                    {displayedHoldings.map((h) => {
                      const isProfit = h.pnl >= 0;
                      const isDayPositive = h.dayChangePercent >= 0;

                      return (
                        <tr
                          key={h.id}
                          className="hover:bg-[var(--app-card-hover)] transition-colors group"
                        >
                          {/* Instrument / Symbol */}
                          <td className="py-3 px-3">
                            <div className="flex items-center gap-2">
                              {/* Stock Avatar / Emblem */}
                              <EntityLogo
                                name={h.company_name || h.symbol}
                                category="Investment"
                                size={30}
                                className="rounded-xl flex-shrink-0"
                              />
                              <div className="min-w-0">
                                <div className="flex items-center gap-1.5">
                                  <span className="font-bold text-[var(--app-fg)] group-hover:text-sky-400 transition-colors">
                                    {h.symbol}
                                  </span>
                                  <Badge
                                    size="xs"
                                    variant={h.exchange === "NSE" ? "info" : "neutral"}
                                  >
                                    {h.exchange}
                                  </Badge>
                                </div>
                                <div className="text-[11px] text-[var(--app-muted)] truncate max-w-[130px]">
                                  {h.company_name}
                                </div>
                              </div>
                            </div>
                          </td>

                          {/* Quantity */}
                          <td className="py-3 px-2.5 text-right font-mono font-medium text-[var(--app-fg)] whitespace-nowrap">
                            {formatNumber(h.qty)}
                          </td>

                          {/* Average Buy Price */}
                          <td className="py-3 px-2.5 text-right font-mono text-[var(--app-muted)] whitespace-nowrap">
                            {formatINR(h.avgPrice)}
                          </td>

                          {/* Last Traded Price (LTP) */}
                          <td className="py-3 px-2.5 text-right font-mono font-bold text-[var(--app-fg)] whitespace-nowrap">
                            <div className="flex items-center justify-end gap-1">
                              <span>{formatINR(h.ltp)}</span>
                              {h.quote?.isStale && (
                                <span className="text-[10px] text-amber-400" title="Offline / cached price">
                                  •
                                </span>
                              )}
                            </div>
                          </td>

                          {/* Current Value */}
                          <td className="py-3 px-2.5 text-right font-mono font-semibold text-[var(--app-fg)] whitespace-nowrap">
                            {formatINR(h.currentValue)}
                          </td>

                          {/* Total P&L (₹ and %) */}
                          <td className="py-3 px-2.5 text-right whitespace-nowrap">
                            <div
                              className={`font-mono font-bold ${
                                isProfit ? "text-emerald-400" : "text-rose-400"
                              }`}
                            >
                              {isProfit ? "+" : ""}
                              {formatINR(h.pnl)}
                            </div>
                            <div
                              className={`text-[10px] font-semibold ${
                                h.pnlPercentDefined === null
                                  ? "text-[var(--app-muted)]"
                                  : isProfit
                                    ? "text-emerald-500/90"
                                    : "text-rose-500/90"
                              }`}
                            >
                              {h.pnlPercentDefined !== null
                                ? `${isProfit ? "+" : ""}${h.pnlPercentDefined.toFixed(2)}%`
                                : "N/A"}
                            </div>
                          </td>

                          {/* Day's Change (₹ and %) */}
                          <td className="py-3 px-2.5 text-right whitespace-nowrap">
                            <div
                              className={`font-mono text-xs font-semibold ${
                                isDayPositive ? "text-emerald-400" : "text-rose-400"
                              }`}
                            >
                              {isDayPositive ? "+" : ""}
                              {h.dayChangePercent.toFixed(2)}%
                            </div>
                            <div className="text-[10px] text-[var(--app-muted)] font-mono">
                              {isDayPositive ? "+" : ""}
                              {formatINR(h.dayTotalChange)}
                            </div>
                          </td>

                          {/* Zerodha Kite Chart & Actions */}
                          <td className="py-3 px-3 text-center whitespace-nowrap">
                            <div className="flex items-center justify-center gap-1.5">
                              <a
                                href={getKiteChartUrl(h.symbol, h.exchange)}
                                target="_blank"
                                rel="noopener noreferrer"
                                aria-label={`Open ${h.symbol} chart in Zerodha Kite`}
                                className="p-1.5 rounded-lg border border-orange-500/30 bg-orange-500/10 text-orange-400 hover:bg-orange-500/20 transition-colors"
                                title="Open Chart in Zerodha Kite"
                              >
                                <ExternalLink size={13} />
                              </a>
                              <button
                                type="button"
                                onClick={() => openEditStockModal(h)}
                                aria-label={`Edit ${h.symbol}`}
                                className="p-1.5 rounded-lg border border-[var(--app-border)] text-[var(--app-muted)] hover:text-[var(--app-fg)] hover:bg-[var(--app-card-elevated)] transition-colors"
                                title="Edit holding, target, stop-loss or notes"
                              >
                                <Pencil size={13} />
                              </button>
                              <button
                                type="button"
                                onClick={() => handleDeleteStock(h)}
                                aria-label={`Delete ${h.symbol}`}
                                className="p-1.5 rounded-lg border border-rose-500/20 text-rose-400 hover:bg-rose-500/10 transition-colors"
                                title="Delete holding"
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

              {/* Table Footer with Summary */}
              <div className="p-4 bg-[var(--app-card-elevated)]/40 border-t border-[var(--app-border)] flex flex-wrap items-center justify-between gap-3 text-xs">
                <div className="text-[var(--app-muted)]">
                  Showing <strong>{displayedHoldings.length}</strong> of{" "}
                  <strong>{holdings.length}</strong> stock positions
                </div>
                <div className="flex flex-wrap items-center gap-x-4 gap-y-1 font-mono font-medium">
                  <div>
                    <span className="text-[var(--app-muted)]">Invested: </span>
                    <strong className="text-[var(--app-fg)]">
                      {formatINR(portfolioStats.totalInvested)}
                    </strong>
                  </div>
                  <div>
                    <span className="text-[var(--app-muted)]">Current: </span>
                    <strong className="text-[var(--app-fg)]">
                      {formatINR(portfolioStats.totalCurrentValue)}
                    </strong>
                  </div>
                  <div>
                    <span className="text-[var(--app-muted)]">Net P&L: </span>
                    <strong
                      className={
                        portfolioStats.totalPnL >= 0 ? "text-emerald-400" : "text-rose-400"
                      }
                    >
                      {portfolioStats.totalPnL >= 0 ? "+" : ""}
                      {formatINR(portfolioStats.totalPnL)} (
                      {portfolioStats.totalPnLPercent.toFixed(2)}%)
                    </strong>
                  </div>
                </div>
              </div>
            </div>
          ) : (
            /* VISUAL CARD GRID VIEW */
            <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4 sm:gap-6">
              {displayedHoldings.map((h) => {
                const isProfit = h.pnl >= 0;
                const isDayPositive = h.dayChangePercent >= 0;

                return (
                  <div
                    key={h.id}
                    className="p-5 rounded-2xl border border-[var(--app-border)] bg-[var(--app-card)] hover:border-sky-500/40 transition-all duration-200 flex flex-col justify-between space-y-4 shadow-xs group"
                  >
                    {/* Top Row: Symbol, Exchange & Actions */}
                    <div className="flex items-start justify-between gap-3">
                      <div className="flex items-center gap-3">
                        <EntityLogo
                          name={h.company_name || h.symbol}
                          category="Investment"
                          size={40}
                          className="rounded-xl flex-shrink-0"
                        />
                        <div>
                          <div className="flex items-center gap-2">
                            <span className="font-bold text-base text-[var(--app-fg)]">
                              {h.symbol}
                            </span>
                            <Badge
                              size="xs"
                              variant={h.exchange === "NSE" ? "info" : "neutral"}
                            >
                              {h.exchange}
                            </Badge>
                          </div>
                          <div className="text-xs text-[var(--app-muted)] truncate max-w-[180px]">
                            {h.company_name}
                          </div>
                        </div>
                      </div>

                      {/* Kite Chart & Edit/Delete */}
                      <div className="flex items-center gap-1.5">
                        <a
                          href={getKiteChartUrl(h.symbol, h.exchange)}
                          target="_blank"
                          rel="noopener noreferrer"
                          aria-label={`View ${h.symbol} chart on Zerodha Kite`}
                          className="p-1.5 rounded-lg border border-orange-500/30 bg-orange-500/10 text-orange-400 hover:bg-orange-500/20 transition-colors"
                          title="View Chart on Zerodha Kite"
                        >
                          <ExternalLink size={14} />
                        </a>
                        <button
                          type="button"
                          onClick={() => openEditStockModal(h)}
                          aria-label={`Edit ${h.symbol}`}
                          className="p-1.5 rounded-lg border border-[var(--app-border)] text-[var(--app-muted)] hover:text-[var(--app-fg)] hover:bg-[var(--app-card-elevated)] transition-colors"
                          title="Edit Stock"
                        >
                          <Pencil size={13} />
                        </button>
                        <button
                          type="button"
                          onClick={() => handleDeleteStock(h)}
                          aria-label={`Delete ${h.symbol}`}
                          className="p-1.5 rounded-lg border border-rose-500/20 text-rose-400 hover:bg-rose-500/10 transition-colors cursor-pointer"
                          title="Delete holding"
                        >
                          <Trash2 size={13} />
                        </button>
                      </div>
                    </div>

                    {/* Middle Row: Live Price & Day Change */}
                    <div className="flex items-baseline justify-between pt-1 border-t border-[var(--app-border)]/60">
                      <div>
                        <div className="text-[11px] text-[var(--app-muted)]">Live Price (LTP)</div>
                        <div className="text-lg font-mono font-bold text-[var(--app-fg)]">
                          {formatINR(h.ltp)}
                        </div>
                      </div>
                      <div className="text-right">
                        <div className="text-[11px] text-[var(--app-muted)]">Day&apos;s Change</div>
                        <div
                          className={`text-sm font-mono font-semibold flex items-center justify-end gap-0.5 ${
                            isDayPositive ? "text-emerald-400" : "text-rose-400"
                          }`}
                        >
                          {isDayPositive ? (
                            <ArrowUpRight size={13} />
                          ) : (
                            <ArrowDownRight size={13} />
                          )}
                          <span>
                            {isDayPositive ? "+" : ""}
                            {h.dayChangePercent.toFixed(2)}%
                          </span>
                        </div>
                      </div>
                    </div>

                    {/* Holdings Metrics: Qty, Avg Price, Cur Value */}
                    <div className="grid grid-cols-2 gap-2 p-3 rounded-xl bg-[var(--app-card-elevated)]/50 text-xs">
                      <div>
                        <div className="text-[10px] text-[var(--app-muted)] uppercase">Quantity</div>
                        <div className="font-mono font-medium text-[var(--app-fg)]">
                          {formatNumber(h.qty)} shares
                        </div>
                      </div>
                      <div>
                        <div className="text-[10px] text-[var(--app-muted)] uppercase">Avg. Cost</div>
                        <div className="font-mono text-[var(--app-muted)]">
                          {formatINR(h.avgPrice)}
                        </div>
                      </div>
                      <div>
                        <div className="text-[10px] text-[var(--app-muted)] uppercase">Invested</div>
                        <div className="font-mono text-[var(--app-fg)]">
                          {formatINR(h.invested)}
                        </div>
                      </div>
                      <div>
                        <div className="text-[10px] text-[var(--app-muted)] uppercase">Cur. Value</div>
                        <div className="font-mono font-semibold text-[var(--app-fg)]">
                          {formatINR(h.currentValue)}
                        </div>
                      </div>
                    </div>

                    {/* P&L Banner & Targets */}
                    <div className="pt-2 flex items-center justify-between gap-3">
                      <div>
                        <div className="text-[10px] text-[var(--app-muted)]">Total Return</div>
                        <div
                          className={`font-mono font-bold text-sm ${
                            isProfit ? "text-emerald-400" : "text-rose-400"
                          }`}
                        >
                          {isProfit ? "+" : ""}
                          {formatINR(h.pnl)} (
                          {h.pnlPercentDefined !== null
                            ? `${isProfit ? "+" : ""}${h.pnlPercentDefined.toFixed(2)}%`
                            : "N/A"}
                          )
                        </div>
                      </div>
                      {(h.target_price || h.stop_loss) && (
                        <div className="text-right text-[10px] text-[var(--app-muted)] font-mono">
                          {h.target_price ? <div className="text-emerald-400">TGT ₹{formatNumber(h.target_price, 0)}</div> : null}
                          {h.stop_loss ? <div className="text-rose-400">SL ₹{formatNumber(h.stop_loss, 0)}</div> : null}
                        </div>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      )}

      {/* VIEW 2: SECTOR & ALLOCATION TAB */}
      {viewTab === "allocation" && (
        <div className="space-y-6 animate-in fade-in duration-200">
          {portfolioRiskMetrics && (
            <div className="p-4 rounded-2xl border border-[var(--app-border)] bg-[var(--app-card)] flex flex-wrap items-center justify-between gap-3 text-xs">
              <div className="font-semibold text-[var(--app-fg)]">
                Portfolio Concentration & Risk Diagnostics (HHI: {portfolioRiskMetrics.hhi ?? 0})
              </div>
              <div className="flex flex-wrap items-center gap-3 text-[11px] text-[var(--app-muted)]">
                <span>Effective Positions: {portfolioRiskMetrics.effective_n ?? "-"}</span>
                <span>Top-1 Weight: {portfolioRiskMetrics.top_1_concentration_pct ?? 0}%</span>
                <Badge variant="neutral" size="xs">
                  {portfolioRiskMetrics.concentration_tier || "EVALUATED"}
                </Badge>
              </div>
            </div>
          )}
          <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
            {/* Sector Breakdown Chart */}
            <div className="p-6 rounded-2xl border border-[var(--app-border)] bg-[var(--app-card)] space-y-4">
              <div className="flex items-center justify-between">
                <div>
                  <h3 className="text-base font-bold text-[var(--app-fg)]">Sector Allocation</h3>
                  <p className="text-xs text-[var(--app-muted)]">
                    Diversification across industries & market segments
                  </p>
                </div>
                <Badge variant="info">{sectorSegments.length} Sectors</Badge>
              </div>

              <InteractiveDonutChart
                title="Sector Breakdown"
                totalLabel="Equity Value"
                totalValue={portfolioStats.totalCurrentValue}
                segments={sectorSegments}
                formatter={formatINR}
                unitLabel="Sector"
                emptyMessage="No stocks logged"
                emptySubMessage="Add your stock holdings to see sector diversification"
              />
            </div>

            {/* Individual Stock Weight Chart */}
            <div className="p-6 rounded-2xl border border-[var(--app-border)] bg-[var(--app-card)] space-y-4">
              <div className="flex items-center justify-between">
                <div>
                  <h3 className="text-base font-bold text-[var(--app-fg)]">Stock Concentration</h3>
                  <p className="text-xs text-[var(--app-muted)]">
                    Top holding weights (% of total portfolio)
                  </p>
                </div>
                <Badge variant="sky">{holdings.length} Holdings</Badge>
              </div>

              <InteractiveDonutChart
                title="Top Stocks"
                totalLabel="Total Equity"
                totalValue={portfolioStats.totalCurrentValue}
                segments={stockWeightSegments}
                formatter={formatINR}
                unitLabel="Stock"
                emptyMessage="No stocks logged"
                emptySubMessage="Log stock positions to analyze concentration risk"
              />
            </div>
          </div>
        </div>
      )}

      {/* VIEW 3: TRADE ACTIVITY LOG / LEDGER */}
      {viewTab === "transactions" && (
        <div className="space-y-4 animate-in fade-in duration-200">
          {transactions.length === 0 ? (
            <EmptyState
              icon={<History size={36} className="text-sky-400" />}
              title="No Trade Transactions Recorded"
              description="Whenever you record a stock buy or sell lot, an immutable transaction receipt will be logged here."
            />
          ) : (
            <div className="rounded-2xl border border-[var(--app-border)] bg-[var(--app-card)] overflow-hidden shadow-xs">
              <div className="p-4 border-b border-[var(--app-border)] flex items-center justify-between">
                <div>
                  <h3 className="text-sm font-bold text-[var(--app-fg)]">Execution Ledger</h3>
                  <p className="text-xs text-[var(--app-muted)]">
                    Audit trail of all manual buy and sell transactions
                  </p>
                </div>
                <Badge variant="neutral">{transactions.length} Records</Badge>
              </div>

              <div className="overflow-x-auto">
                <table className="w-full text-left border-collapse text-xs">
                  <thead>
                    <tr className="border-b border-[var(--app-border)] bg-[var(--app-card-elevated)]/60 text-[var(--app-muted)] uppercase tracking-wider font-semibold">
                      <th className="py-3 px-3 whitespace-nowrap">Date</th>
                      <th className="py-3 px-3 whitespace-nowrap">Type</th>
                      <th className="py-3 px-3 whitespace-nowrap">Stock</th>
                      <th className="py-3 px-3 text-right whitespace-nowrap">Quantity</th>
                      <th className="py-3 px-3 text-right whitespace-nowrap">Price (₹)</th>
                      <th className="py-3 px-3 text-right whitespace-nowrap">Total (₹)</th>
                      <th className="py-3 px-3 whitespace-nowrap">Notes</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[var(--app-border)]">
                    {transactions.map((txn) => {
                      const isBuy = txn.type === "BUY";
                      const totalAmount = addMoney(
                        mulMoney(Number(txn.quantity) || 0, Number(txn.price) || 0),
                        Number(txn.brokerage_charges) || 0
                      );

                      return (
                        <tr key={txn.id} className="hover:bg-[var(--app-card-hover)] transition-colors">
                          <td className="py-2.5 px-3 text-[var(--app-muted)] font-mono whitespace-nowrap">
                            {txn.transaction_date}
                          </td>
                          <td className="py-2.5 px-3 whitespace-nowrap">
                            <span
                              className={`px-2 py-0.5 rounded-md font-semibold text-[10px] ${
                                isBuy
                                  ? "bg-emerald-500/10 text-emerald-400 border border-emerald-500/30"
                                  : "bg-rose-500/10 text-rose-400 border border-rose-500/30"
                              }`}
                            >
                              {txn.type}
                            </span>
                          </td>
                          <td className="py-2.5 px-3 font-bold text-[var(--app-fg)] whitespace-nowrap">
                            <div className="flex items-center gap-1.5">
                              <span>{txn.symbol}</span>
                              <Badge size="xs" variant="neutral">
                                {txn.exchange}
                              </Badge>
                            </div>
                          </td>
                          <td className="py-2.5 px-3 text-right font-mono text-[var(--app-fg)] font-medium whitespace-nowrap">
                            {formatNumber(txn.quantity)}
                          </td>
                          <td className="py-2.5 px-3 text-right font-mono text-[var(--app-muted)] whitespace-nowrap">
                            {formatINR(txn.price)}
                          </td>
                          <td
                            className={`py-2.5 px-3 text-right font-mono font-bold whitespace-nowrap ${
                              isBuy ? "text-emerald-400" : "text-sky-400"
                            }`}
                          >
                            {formatINR(totalAmount)}
                          </td>
                          <td className="py-2.5 px-3 text-[var(--app-muted)] max-w-[180px] truncate">
                            {txn.notes || "-"}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            </div>
          )}

          {crossLedger.length > 0 && (
            <div className="rounded-2xl border border-[var(--app-border)] bg-[var(--app-card)] overflow-hidden shadow-xs">
              <div className="p-4 border-b border-[var(--app-border)] flex items-center justify-between">
                <div>
                  <h3 className="text-sm font-bold text-[var(--app-fg)]">Unified Cross-Asset Ledger</h3>
                  <p className="text-xs text-[var(--app-muted)]">Combined Stocks, Mutual Funds &amp; Bonds journal</p>
                </div>
                <Badge variant="sky">{crossLedger.length} Entries</Badge>
              </div>
              <div className="overflow-x-auto">
                <table className="w-full text-left text-xs">
                  <thead className="border-b border-[var(--app-border)] bg-[var(--app-card-elevated)]/60 text-[var(--app-muted)] uppercase">
                    <tr>
                      <th className="py-2.5 px-3">Date</th>
                      <th className="py-2.5 px-3">Asset Class</th>
                      <th className="py-2.5 px-3">Instrument</th>
                      <th className="py-2.5 px-3">Type</th>
                      <th className="py-2.5 px-3 text-right">Qty</th>
                      <th className="py-2.5 px-3 text-right">Amount</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[var(--app-border)]">
                    {crossLedger.slice(0, 25).map((e) => (
                      <tr key={e.id}>
                        <td className="py-2.5 px-3 font-mono text-[var(--app-muted)]">{e.date}</td>
                        <td className="py-2.5 px-3 font-mono text-[10px]">{e.assetClass}</td>
                        <td className="py-2.5 px-3 font-semibold">{e.instrument}</td>
                        <td className="py-2.5 px-3"><Badge variant="neutral" size="xs">{e.type}</Badge></td>
                        <td className="py-2.5 px-3 font-mono text-right">{e.quantity}</td>
                        <td className="py-2.5 px-3 font-mono text-right font-semibold">{formatINR(e.amount)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          )}
        </div>
      )}

      {/* Add / Edit Stock Holding Modal */}
      <Modal
        isOpen={stockModalOpen}
        onClose={() => !savingStock && setStockModalOpen(false)}
        title={editingStock ? `Edit ${editingStock.symbol} (${editingStock.exchange})` : "Add Equity Stock Lot"}
        description={
          editingStock
            ? "Update shares, average cost, price alerts, or research notes."
            : "Record a BUY lot — if this stock already exists on the selected exchange, arthaX automatically computes weighted average buy price."
        }
        size="lg"
      >
        <form onSubmit={handleSaveStock} className="space-y-4">
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
            <Input
              label="Ticker Symbol *"
              placeholder="e.g. RELIANCE"
              value={formSymbol}
              onChange={(e) => setFormSymbol(e.target.value.toUpperCase())}
              disabled={Boolean(editingStock)}
              required
            />
            <Select
              label="Exchange"
              value={formExchange}
              onChange={(e) => setFormExchange(e.target.value as "NSE" | "BSE")}
              disabled={Boolean(editingStock)}
            >
              <option value="NSE">NSE</option>
              <option value="BSE">BSE</option>
            </Select>
            <Input
              label="Sector"
              placeholder="e.g. IT, Banking, Energy"
              value={formSector}
              onChange={(e) => setFormSector(e.target.value)}
            />
          </div>

          <Input
            label="Company Name"
            placeholder="e.g. Reliance Industries Ltd"
            value={formCompanyName}
            onChange={(e) => setFormCompanyName(e.target.value)}
          />

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <Input
              label="Quantity (Shares) *"
              type="number"
              step="any"
              min={editingStock ? "0" : "0.0001"}
              placeholder="e.g. 25"
              value={formQuantity}
              onChange={(e) => setFormQuantity(e.target.value)}
              required
            />
            <Input
              label="Average Buy Price (INR) *"
              type="number"
              step="any"
              min="0"
              placeholder="e.g. 2450.50"
              value={formAvgBuyPrice}
              onChange={(e) => setFormAvgBuyPrice(e.target.value)}
              required
            />
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
            <Input
              label="Target Price (Optional)"
              type="number"
              step="any"
              min="0.01"
              placeholder="e.g. 3100"
              value={formTargetPrice}
              onChange={(e) => setFormTargetPrice(e.target.value)}
            />
            <Input
              label="Stop Loss (Optional)"
              type="number"
              step="any"
              min="0.01"
              placeholder="e.g. 2150"
              value={formStopLoss}
              onChange={(e) => setFormStopLoss(e.target.value)}
            />
            {!editingStock ? (
              <Input
                label="Trade Date"
                type="date"
                value={formTransactionDate}
                onChange={(e) => setFormTransactionDate(e.target.value)}
              />
            ) : (
              <Select
                label="Demat Account"
                value={formAccountId}
                onChange={(e) => setFormAccountId(e.target.value)}
              >
                <option value="">Unlinked / External Demat</option>
                {accounts.map((acc) => (
                  <option key={acc.id} value={acc.id}>
                    {acc.name}
                  </option>
                ))}
              </Select>
            )}
          </div>

          {!editingStock && accounts.length > 0 && (
            <Select
              label="Demat / Investment Account"
              value={formAccountId}
              onChange={(e) => setFormAccountId(e.target.value)}
            >
              <option value="">Unlinked / External Demat</option>
              {accounts.map((acc) => (
                <option key={acc.id} value={acc.id}>
                  {acc.name}
                </option>
              ))}
            </Select>
          )}

          <Input
            label="Thesis / Trade Notes"
            placeholder="Long-term compounder, Q4 thesis..."
            value={formNotes}
            onChange={(e) => setFormNotes(e.target.value)}
          />

          <div className="flex items-center justify-end gap-2 pt-3 border-t border-[var(--app-border)]">
            <Button variant="outline" size="sm" type="button" disabled={savingStock} onClick={() => setStockModalOpen(false)}>
              Cancel
            </Button>
            <Button variant="primary" size="sm" type="submit" disabled={savingStock}>
              {savingStock ? "Saving..." : editingStock ? "Save Changes" : "Add Stock Holding"}
            </Button>
          </div>
        </form>
      </Modal>

      {/* Delete Stock Confirmation Modal */}
      <Modal
        isOpen={Boolean(deleteConfirmHolding)}
        onClose={() => !deletingStock && setDeleteConfirmHolding(null)}
        title="Delete Stock Holding"
        size="sm"
        footer={
          <div className="flex items-center justify-end gap-2 w-full">
            <Button
              type="button"
              variant="ghost"
              size="sm"
              disabled={deletingStock}
              onClick={() => setDeleteConfirmHolding(null)}
            >
              Cancel
            </Button>
            <Button
              type="button"
              variant="danger"
              size="sm"
              loading={deletingStock}
              icon={<Trash2 size={13} />}
              onClick={confirmDeleteStock}
            >
              Delete Holding
            </Button>
          </div>
        }
      >
        {deleteConfirmHolding && (
          <p className="text-xs text-[var(--app-muted)] leading-relaxed">
            Remove{" "}
            <span className="font-bold text-[var(--app-fg)]">
              {deleteConfirmHolding.symbol} ({deleteConfirmHolding.exchange})
            </span>{" "}
            from your equity portfolio? This removes the holding record and recalculates your Dashboard net worth.
          </p>
        )}
      </Modal>

      {/* Record Trade / Corporate Action Modal */}
      <Modal
        isOpen={tradeActionOpen}
        onClose={() => !savingTradeAction && setTradeActionOpen(false)}
        title="Record Trade or Corporate Action"
        size="md"
      >
        <form
          onSubmit={async (e) => {
            e.preventDefault();
            if (!taSymbol.trim()) {
              showToast("Symbol Required", "Enter a stock symbol (e.g. RELIANCE).", "warning");
              return;
            }
            setSavingTradeAction(true);
            try {
              const token = await getFreshAccessToken();
              const res = await fetch("/api/v1/investments/transactions", {
                method: "POST",
                headers: {
                  "Content-Type": "application/json",
                  ...(token ? { Authorization: `Bearer ${token}` } : {}),
                },
                body: JSON.stringify({
                  assetClass: "STOCK",
                  symbolOrCode: taSymbol.trim().toUpperCase(),
                  exchange: taExchange,
                  type: taType,
                  quantity: Number(taQty || 0),
                  priceOrNav: Number(taPrice || 0),
                  amount: taAmount.trim() ? Number(taAmount) : undefined,
                  splitRatio: taSplitRatio.trim() ? Number(taSplitRatio) : undefined,
                  charges: taCharges.trim() ? Number(taCharges) : undefined,
                  transactionDate: taDate,
                  notes: taNotes.trim() || undefined,
                }),
              });
              const j = await readJsonSafe<{ success?: boolean }>(res);
              if (!res.ok || !j?.success) {
                showToast("Action Failed", extractApiErrorMessage(j, "Could not record transaction."), "error");
                return;
              }
              showToast("Recorded", `${taType} logged for ${taSymbol.trim().toUpperCase()}.`, "success");
              setTradeActionOpen(false);
              setTaSymbol("");
              setTaQty("");
              setTaPrice("");
              setTaAmount("");
              setTaSplitRatio("");
              setTaCharges("");
              setTaNotes("");
              if (user?.id) await invalidateAllFinancialCache(user.id);
              await loadCrossLedger();
            } catch (err: unknown) {
              showToast("Action Failed", err instanceof Error ? err.message : "Failed to save transaction.", "error");
            } finally {
              setSavingTradeAction(false);
            }
          }}
          className="space-y-3"
        >
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5">
            <Input
              label="Stock Symbol *"
              placeholder="e.g. TCS"
              value={taSymbol}
              onChange={(e) => setTaSymbol(e.target.value.toUpperCase())}
              required
            />
            <Select
              label="Exchange"
              value={taExchange}
              onChange={(e) => setTaExchange(e.target.value === "BSE" ? "BSE" : "NSE")}
              options={[
                { value: "NSE", label: "NSE" },
                { value: "BSE", label: "BSE" },
              ]}
            />
            <Select
              label="Action Type"
              value={taType}
              onChange={(e) => setTaType(e.target.value)}
              options={[
                { value: "BUY", label: "BUY" },
                { value: "SELL", label: "SELL" },
                { value: "DIVIDEND", label: "DIVIDEND" },
                { value: "SPLIT", label: "STOCK SPLIT" },
                { value: "BONUS", label: "BONUS ISSUE" },
                { value: "RIGHTS", label: "RIGHTS ISSUE" },
                { value: "DEMERGER", label: "DEMERGER" },
                { value: "BUYBACK", label: "BUYBACK" },
              ]}
            />
          </div>
          <div className="grid grid-cols-2 sm:grid-cols-4 gap-2.5">
            <Input label="Quantity" type="number" min="0" step="0.0001" value={taQty} onChange={(e) => setTaQty(e.target.value)} />
            <Input label="Price (₹)" type="number" min="0" step="0.01" value={taPrice} onChange={(e) => setTaPrice(e.target.value)} />
            <Input label="Total Amount (₹)" type="number" min="0" step="0.01" placeholder="Auto" value={taAmount} onChange={(e) => setTaAmount(e.target.value)} />
            <Input label="Date" type="date" value={taDate} onChange={(e) => setTaDate(e.target.value)} required />
          </div>
          <div className="grid grid-cols-2 gap-2.5">
            <Input label="Split Ratio (if Split, e.g. 5 for 1:5)" type="number" min="0" step="0.01" value={taSplitRatio} onChange={(e) => setTaSplitRatio(e.target.value)} />
            <Input label="Brokerage / Charges (₹)" type="number" min="0" step="0.01" value={taCharges} onChange={(e) => setTaCharges(e.target.value)} />
          </div>
          <Input label="Notes" placeholder="Ex-date / Corporate action remark" value={taNotes} onChange={(e) => setTaNotes(e.target.value)} />
          <div className="flex justify-end gap-2 pt-2 border-t border-[var(--app-border)]">
            <Button variant="ghost" size="sm" type="button" onClick={() => setTradeActionOpen(false)}>Cancel</Button>
            <Button variant="primary" size="sm" type="submit" loading={savingTradeAction}>Record Entry</Button>
          </div>
        </form>
      </Modal>

    </div>
  );
}
