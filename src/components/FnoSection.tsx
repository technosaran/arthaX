"use client";

import React, { useState, useEffect, useMemo, useCallback, useRef } from "react";
import { formatINRFlex as formatINR } from "@/utils/money";
import { autoSyncZerodhaIfConnected } from "@/utils/zerodhaSyncClient";
import { readJsonSafe, extractApiErrorMessage } from "@/utils/apiClient";
import {
  Zap,
  TrendingUp,
  TrendingDown,
  RefreshCw,
  Search,
  ExternalLink,
  Layers,
  History,
  Gauge,
  Plus,
  Pencil,
  Trash2,
  CheckCircle2,
  AlertCircle,
} from "lucide-react";
import { createClient } from "@/utils/supabase/client";
import { useAuth } from "@/context/AuthContext";
import { useToast } from "@/context/ToastContext";
import { PageHeader } from "@/components/ui/PageHeader";
import { Button } from "@/components/ui/Button";
import { Input } from "@/components/ui/Input";
import { Badge } from "@/components/ui/Badge";
import { StatCard } from "@/components/ui/StatCard";
import { EmptyState } from "@/components/ui/EmptyState";
import { Skeleton } from "@/components/ui/Skeleton";
import { SegmentedControl } from "@/components/ui/SegmentedControl";
import { Modal } from "@/components/ui/Modal";
import { invalidateAllFinancialCache } from "@/utils/cacheClient";

// Types
export interface FnoPosition {
  id: string;
  user_id: string;
  symbol: string;
  instrument_type: "CE" | "PE" | "FUT";
  strike_price: number | null;
  expiry_date: string;
  side: "BUY" | "SELL";
  product: "NRML" | "MIS" | "CNC";
  lot_size: number;
  lots: number;
  quantity: number;
  avg_price: number;
  ltp: number | null;
  status: "OPEN" | "CLOSED";
  exit_price: number | null;
  exit_date: string | null;
  target_price: number | null;
  stop_loss: number | null;
  strategy_name: string;
  account_id: string | null;
  notes: string | null;
  created_at: string;
  updated_at: string;
}

export interface FnoTrade {
  id: string;
  user_id: string;
  position_id: string;
  symbol: string;
  instrument_type: "CE" | "PE" | "FUT";
  strike_price: number | null;
  expiry_date: string;
  side: "BUY" | "SELL";
  action: "ENTRY" | "EXIT" | "PARTIAL_EXIT" | "ROLLOVER";
  quantity: number;
  price: number;
  brokerage: number;
  exchange_charges: number;
  gst: number;
  stt: number;
  pnl: number;
  trade_date: string;
  notes: string | null;
  created_at: string;
}

export default function FnoSection() {
  const { user } = useAuth();
  const { showToast } = useToast();
  const supabase = useMemo(() => createClient(), []);

  // Primary State
  const [positions, setPositions] = useState<FnoPosition[]>([]);
  const [trades, setTrades] = useState<FnoTrade[]>([]);
  const [loading, setLoading] = useState(true);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [showAllTrades, setShowAllTrades] = useState(false);
  const inFlightRef = useRef<boolean>(false);
  const pendingRefetchRef = useRef<boolean>(false);
  const autoSyncedRef = useRef<boolean>(false);
  const isMountedRef = useRef<boolean>(true);
  const activeUserIdRef = useRef<string | null>(user?.id ?? null);
  const positionsRef = useRef<FnoPosition[]>(positions);
  const [deleteConfirmPos, setDeleteConfirmPos] = useState<FnoPosition | null>(null);
  const [deletingPos, setDeletingPos] = useState(false);

  useEffect(() => {
    positionsRef.current = positions;
  }, [positions]);

  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    activeUserIdRef.current = user?.id ?? null;
    autoSyncedRef.current = false;
    if (!user) {
      setPositions([]);
      setTrades([]);
      setErrorMsg(null);
      setLoading(false);
    }
  }, [user]);

  // Filter & Search
  const [positionFilter, setPositionFilter] = useState<"all" | "open" | "closed">("open");
  const [searchQuery, setSearchQuery] = useState("");
  const [instrumentFilter, setInstrumentFilter] = useState<string>("all");

  // Add / Edit F&O Position & Square Off Modals
  const [isPosModalOpen, setIsPosModalOpen] = useState(false);
  const [editingPos, setEditingPos] = useState<FnoPosition | null>(null);
  const [savingPos, setSavingPos] = useState(false);
  const [fnoSymbol, setFnoSymbol] = useState("NIFTY");
  const [fnoInstrumentType, setFnoInstrumentType] = useState<"CE" | "PE" | "FUT">("CE");
  const [fnoStrikePrice, setFnoStrikePrice] = useState("");
  const [fnoExpiryDate, setFnoExpiryDate] = useState("");
  const [fnoSide, setFnoSide] = useState<"BUY" | "SELL">("BUY");
  const [fnoProduct, setFnoProduct] = useState<"NRML" | "MIS" | "CNC">("NRML");
  const [fnoLotSize, setFnoLotSize] = useState("25");
  const [fnoLots, setFnoLots] = useState("1");
  const [fnoAvgPrice, setFnoAvgPrice] = useState("");
  const [fnoTargetPrice, setFnoTargetPrice] = useState("");
  const [fnoStopLoss, setFnoStopLoss] = useState("");
  const [fnoStrategyName, setFnoStrategyName] = useState("Directional Hedge");
  const [fnoNotes, setFnoNotes] = useState("");

  const [squareOffTarget, setSquareOffTarget] = useState<FnoPosition | null>(null);
  const [squareOffExitPrice, setSquareOffExitPrice] = useState("");
  const [squareOffNotes, setSquareOffNotes] = useState("");
  const [squaringOff, setSquaringOff] = useState(false);
  const [syncingZerodha, setSyncingZerodha] = useState(false);

  // Currency & formatting helpers

  // Fetch Positions & Accounts
  const fetchData = useCallback(async () => {
    if (!user) return;
    const reqUserId = user.id;
    if (inFlightRef.current) {
      pendingRefetchRef.current = true;
      return;
    }
    inFlightRef.current = true;
    setErrorMsg(null);
    try {
      if (positionsRef.current.length === 0) {
        setLoading(true);
      }
      const { data: { session } } = await supabase.auth.getSession();
      const headers: Record<string, string> = {};
      if (session?.access_token) {
        headers["Authorization"] = `Bearer ${session.access_token}`;
      }

      const posRes = await fetch("/api/v1/fno/positions", { headers });
      if (!isMountedRef.current || activeUserIdRef.current !== reqUserId) return;

      if (!posRes.ok) {
        const errJson = await readJsonSafe(posRes);
        throw new Error(extractApiErrorMessage(errJson, `HTTP ${posRes.status}`));
      }
      const json = await readJsonSafe<{ positions?: FnoPosition[]; trades?: FnoTrade[] }>(posRes);
      setPositions(json?.positions || []);
      setTrades(json?.trades || []);
    } catch (err) {
      if (!isMountedRef.current || activeUserIdRef.current !== reqUserId) return;
      console.error("[F&O] Error loading data:", err);
      const msg = err instanceof Error ? err.message : "Could not load Futures & Options positions.";
      setErrorMsg(msg);
      showToast("F&O Data Failed", msg, "error");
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
  }, [user, supabase, showToast]);

  useEffect(() => {
    if (!user) return;
    void fetchData();
    // Silent background auto-sync from Zerodha only once when session is active
    if (!autoSyncedRef.current) {
      autoSyncedRef.current = true;
      (async () => {
        const { data: { session } } = await supabase.auth.getSession();
        const synced = await autoSyncZerodhaIfConnected(session?.access_token);
        if (synced && isMountedRef.current && activeUserIdRef.current === user.id) {
          void fetchData();
        }
      })();
    }
  }, [user, fetchData, supabase]);

  // Sync F&O positions directly from Zerodha Kite API
  const handleSyncZerodha = async () => {
    if (syncingZerodha) return;
    setSyncingZerodha(true);
    try {
      const { data: { session } } = await supabase.auth.getSession();
      const headers: Record<string, string> = { "Content-Type": "application/json" };
      if (session?.access_token) {
        headers["Authorization"] = `Bearer ${session.access_token}`;
      }

      const res = await fetch("/api/v1/integrations/zerodha/sync", { method: "POST", headers });
      const json = await readJsonSafe<{ success?: boolean; data?: { fnoSynced?: number } }>(res);
      if (!res.ok || !json?.success) {
        throw new Error(extractApiErrorMessage(json, "Failed to sync Zerodha positions"));
      }
      const count = json.data?.fnoSynced ?? 0;
      showToast(
        "Zerodha Synced!",
        count > 0
          ? `Successfully synced ${count} F&O positions from Zerodha Kite.`
          : `Zerodha F&O sync completed! No open derivative positions in Zerodha.`,
        "success"
      );
      await invalidateAllFinancialCache(user?.id);
      await fetchData();
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : "Failed to sync Zerodha F&O positions.";
      showToast("F&O Sync Failed", msg, "error");
    } finally {
      setSyncingZerodha(false);
    }
  };

  const openAddPosModal = () => {
    setEditingPos(null);
    setFnoSymbol("NIFTY");
    setFnoInstrumentType("CE");
    setFnoStrikePrice("24000");
    setFnoExpiryDate(new Date(Date.now() + 7 * 86_400_000).toISOString().split("T")[0]);
    setFnoSide("BUY");
    setFnoProduct("NRML");
    setFnoLotSize("25");
    setFnoLots("1");
    setFnoAvgPrice("");
    setFnoTargetPrice("");
    setFnoStopLoss("");
    setFnoStrategyName("Naked Position");
    setFnoNotes("");
    setIsPosModalOpen(true);
  };

  const openEditPosModal = (p: FnoPosition) => {
    setEditingPos(p);
    setFnoSymbol(p.symbol);
    setFnoInstrumentType(p.instrument_type);
    setFnoStrikePrice(p.strike_price ? String(p.strike_price) : "");
    setFnoExpiryDate(p.expiry_date);
    setFnoSide(p.side);
    setFnoProduct(p.product);
    setFnoLotSize(String(p.lot_size));
    setFnoLots(String(p.lots));
    setFnoAvgPrice(String(p.avg_price));
    setFnoTargetPrice(p.target_price ? String(p.target_price) : "");
    setFnoStopLoss(p.stop_loss ? String(p.stop_loss) : "");
    setFnoStrategyName(p.strategy_name || "");
    setFnoNotes(p.notes || "");
    setIsPosModalOpen(true);
  };

  const openSquareOffModal = (p: FnoPosition) => {
    setSquareOffTarget(p);
    setSquareOffExitPrice(String(p.ltp ?? p.avg_price ?? 0));
    setSquareOffNotes("");
  };

  const handleSavePosition = async (e: React.FormEvent) => {
    e.preventDefault();
    if (savingPos) return;
    if (!fnoSymbol.trim() || !fnoExpiryDate) {
      showToast("Missing Contract Details", "Symbol and expiry date are required.", "warning");
      return;
    }

    const parsedTarget = fnoTargetPrice.trim() ? Number(fnoTargetPrice) : null;
    const parsedStop = fnoStopLoss.trim() ? Number(fnoStopLoss) : null;
    if (
      (parsedTarget !== null && (!Number.isFinite(parsedTarget) || parsedTarget <= 0)) ||
      (parsedStop !== null && (!Number.isFinite(parsedStop) || parsedStop <= 0))
    ) {
      showToast("Invalid Alert Level", "Target price and stop loss must be positive numbers.", "warning");
      return;
    }

    let payload: Record<string, unknown>;
    if (editingPos) {
      payload = {
        id: editingPos.id,
        target_price: parsedTarget,
        stop_loss: parsedStop,
        strategy_name: fnoStrategyName.trim() || "Naked Position",
        notes: fnoNotes.trim() || null,
      };
    } else {
      const parsedStrike = fnoInstrumentType === "FUT" ? null : fnoStrikePrice.trim() ? Number(fnoStrikePrice) : null;
      if (fnoInstrumentType !== "FUT" && (parsedStrike === null || !Number.isFinite(parsedStrike) || parsedStrike <= 0)) {
        showToast("Strike Price Required", "Options contracts (CE/PE) require a positive strike price.", "warning");
        return;
      }
      const parsedLotSize = Number(fnoLotSize);
      const parsedLots = Number(fnoLots);
      const parsedAvg = fnoAvgPrice.trim() ? Number(fnoAvgPrice) : 0;
      if (!Number.isInteger(parsedLotSize) || parsedLotSize < 1) {
        showToast("Invalid Lot Size", "Lot size must be a whole number of at least 1.", "warning");
        return;
      }
      if (!Number.isFinite(parsedLots) || parsedLots <= 0) {
        showToast("Invalid Lots", "Number of lots must be greater than 0.", "warning");
        return;
      }
      if (!Number.isFinite(parsedAvg) || parsedAvg < 0) {
        showToast("Invalid Entry Price", "Average entry price must be non-negative.", "warning");
        return;
      }
      payload = {
        symbol: fnoSymbol.trim().toUpperCase(),
        instrument_type: fnoInstrumentType,
        strike_price: parsedStrike,
        expiry_date: fnoExpiryDate,
        side: fnoSide,
        product: fnoProduct,
        lot_size: parsedLotSize,
        lots: parsedLots,
        avg_price: parsedAvg,
        target_price: parsedTarget,
        stop_loss: parsedStop,
        strategy_name: fnoStrategyName.trim() || "Naked Position",
        notes: fnoNotes.trim() || null,
      };
    }

    setSavingPos(true);
    try {
      const { data: { session } } = await supabase.auth.getSession();
      const headers: Record<string, string> = { "Content-Type": "application/json" };
      if (session?.access_token) headers["Authorization"] = `Bearer ${session.access_token}`;

      const res = await fetch("/api/v1/fno/positions", {
        method: editingPos ? "PUT" : "POST",
        headers,
        body: JSON.stringify(payload),
      });
      const json = await readJsonSafe(res);
      if (!res.ok) {
        throw new Error(extractApiErrorMessage(json, "Failed to save F&O position"));
      }

      showToast(
        editingPos ? "F&O Updated" : "F&O Position Added",
        editingPos ? `Updated ${editingPos.symbol} parameters.` : `Added ${fnoSymbol.toUpperCase()} ${fnoInstrumentType} contract.`,
        "success"
      );
      setIsPosModalOpen(false);
      await invalidateAllFinancialCache(user?.id);
      await fetchData();
    } catch (err: unknown) {
      showToast("Save Failed", err instanceof Error ? err.message : "Could not save F&O contract", "error");
    } finally {
      setSavingPos(false);
    }
  };

  const handleSquareOffSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!squareOffTarget || squaringOff) return;
    const exitPrice = Number(squareOffExitPrice);
    if (!Number.isFinite(exitPrice) || exitPrice < 0) {
      showToast("Invalid Exit Price", "Exit price must be non-negative.", "warning");
      return;
    }

    setSquaringOff(true);
    try {
      const { data: { session } } = await supabase.auth.getSession();
      const headers: Record<string, string> = { "Content-Type": "application/json" };
      if (session?.access_token) headers["Authorization"] = `Bearer ${session.access_token}`;

      const res = await fetch("/api/v1/fno/positions", {
        method: "PUT",
        headers,
        body: JSON.stringify({
          action: "SQUARE_OFF",
          id: squareOffTarget.id,
          exit_price: exitPrice,
          notes: squareOffNotes.trim() || null,
        }),
      });
      const json = await readJsonSafe<{ data?: { message?: string } }>(res);
      if (!res.ok) {
        throw new Error(extractApiErrorMessage(json, "Failed to square off position"));
      }

      showToast(
        "Position Squared Off",
        json?.data?.message || `${squareOffTarget.symbol} exited cleanly.`,
        "success"
      );
      setSquareOffTarget(null);
      await invalidateAllFinancialCache(user?.id);
      await fetchData();
    } catch (err: unknown) {
      showToast("Square-Off Failed", err instanceof Error ? err.message : "Error closing position", "error");
    } finally {
      setSquaringOff(false);
    }
  };

  const confirmDeletePos = async () => {
    if (!deleteConfirmPos || deletingPos) return;
    setDeletingPos(true);
    try {
      const { data: { session } } = await supabase.auth.getSession();
      const headers: Record<string, string> = {};
      if (session?.access_token) headers["Authorization"] = `Bearer ${session.access_token}`;

      const res = await fetch(`/api/v1/fno/positions?id=${encodeURIComponent(deleteConfirmPos.id)}`, {
        method: "DELETE",
        headers,
      });
      const json = await readJsonSafe(res);
      if (!res.ok) {
        throw new Error(extractApiErrorMessage(json, "Failed to delete position"));
      }
      showToast("F&O Removed", `Deleted ${deleteConfirmPos.symbol} ${deleteConfirmPos.instrument_type}.`, "success");
      setDeleteConfirmPos(null);
      await invalidateAllFinancialCache(user?.id);
      await fetchData();
    } catch (err: unknown) {
      showToast("Delete Failed", err instanceof Error ? err.message : "Could not delete position", "error");
    } finally {
      setDeletingPos(false);
    }
  };

  // Aggregated Portfolio Stats
  const portfolioMetrics = useMemo(() => {
    let totalUnrealizedPnL = 0;
    let totalRealizedPnL = 0;
    let totalCapitalDeployed = 0;
    let totalOpenLots = 0;
    let netDelta = 0;
    let netTheta = 0;
    let netVega = 0;
    let winningTrades = 0;
    let losingTrades = 0;

    // Open positions calculations
    const openPositions = positions.filter((p) => p.status === "OPEN");
    const closedPositions = positions.filter((p) => p.status === "CLOSED");

    for (const pos of openPositions) {
      const qty = Number(pos.quantity);
      const avg = Number(pos.avg_price);
      const ltp = Number(pos.ltp ?? pos.avg_price);

      // Unrealized P&L
      const pnl = pos.side === "BUY" ? (ltp - avg) * qty : (avg - ltp) * qty;
      totalUnrealizedPnL += pnl;

      // Capital deployed
      if (pos.side === "BUY") {
        totalCapitalDeployed += avg * qty;
      } else {
        // Option/Futures sell margin approx ₹1.1L/lot
        totalCapitalDeployed += pos.lots * 110000;
      }

      totalOpenLots += Number(pos.lots);

      // Approximate Greeks based on instrument (using exact contract quantity)
      const sign = pos.side === "BUY" ? 1 : -1;
      if (pos.instrument_type === "CE") {
        netDelta += sign * 0.5 * qty;
        netTheta += sign * -12 * qty; // Theta decay burns buyers, pays sellers
        netVega += sign * 8 * pos.lots;
      } else if (pos.instrument_type === "PE") {
        netDelta += sign * -0.5 * qty;
        netTheta += sign * -12 * qty;
        netVega += sign * 8 * pos.lots;
      } else {
        // Futures Delta = 1.0
        netDelta += sign * 1.0 * qty;
      }
    }

    // Closed positions Realized P&L (prefer net P&L from EXIT executions if logged, fallback to gross position P&L)
    const exitTrades = trades.filter((t) => t.action === "EXIT");
    const exitPnlSum = exitTrades.reduce((sum, t) => sum + (Number(t.pnl) || 0), 0);
    if (exitTrades.length > 0 && exitTrades.length >= closedPositions.length) {
      totalRealizedPnL = exitPnlSum;
      for (const t of exitTrades) {
        const pnl = Number(t.pnl) || 0;
        if (pnl > 0) winningTrades++;
        else if (pnl < 0) losingTrades++;
      }
    } else {
      for (const pos of closedPositions) {
        const qty = Number(pos.quantity);
        const avg = Number(pos.avg_price);
        const exit = Number(pos.exit_price ?? avg);
        const pnl = pos.side === "BUY" ? (exit - avg) * qty : (avg - exit) * qty;
        totalRealizedPnL += pnl;

        if (pnl > 0) winningTrades++;
        else if (pnl < 0) losingTrades++;
      }
    }

    const totalTradesCount = winningTrades + losingTrades;
    const winRate = totalTradesCount > 0 ? (winningTrades / totalTradesCount) * 100 : 0;

    return {
      openCount: openPositions.length,
      closedCount: closedPositions.length,
      totalOpenLots,
      totalUnrealizedPnL,
      totalRealizedPnL,
      netTotalPnL: totalUnrealizedPnL + totalRealizedPnL,
      totalCapitalDeployed,
      netDelta: +netDelta.toFixed(1),
      netTheta: +netTheta.toFixed(0),
      netVega: +netVega.toFixed(0),
      winRate: +winRate.toFixed(1),
      winningTrades,
      losingTrades,
    };
  }, [positions, trades]);

  // Filtered Positions
  const displayedPositions = useMemo(() => {
    let list = [...positions];

    // Status filter
    if (positionFilter === "open") {
      list = list.filter((p) => p.status === "OPEN");
    } else if (positionFilter === "closed") {
      list = list.filter((p) => p.status === "CLOSED");
    }

    // Instrument filter
    if (instrumentFilter !== "all") {
      list = list.filter((p) => p.instrument_type === instrumentFilter);
    }

    // Search query
    if (searchQuery.trim()) {
      const q = searchQuery.toLowerCase().trim();
      list = list.filter(
        (p) =>
          p.symbol.toLowerCase().includes(q) ||
          p.strategy_name?.toLowerCase().includes(q) ||
          (p.strike_price && p.strike_price.toString().includes(q))
      );
    }

    return list;
  }, [positions, positionFilter, instrumentFilter, searchQuery]);

  // Zerodha Kite Deep Links
  const getKiteChartUrl = (sym: string) =>
    `https://kite.zerodha.com/chart/ext/ciq/NFO/${encodeURIComponent(sym)}`;

  return (
    <div
      className="flex-1 h-full p-4 sm:p-6 md:p-8 overflow-y-auto select-none space-y-6 sm:space-y-8"
      style={{ backgroundColor: "var(--app-bg)", color: "var(--app-fg)" }}
    >
      {/* 1. TOP HEADER WITH ZERODHA KITE BRANDING & MARKET STATUS */}
      <PageHeader
        title={
          <span className="flex items-center gap-2.5">
            <span className="p-1.5 rounded-xl bg-orange-500/10 border border-orange-500/30 text-orange-400">
              <Zap size={22} className="fill-orange-400/20" />
            </span>
            <span>Futures & Options (F&O) Derivatives</span>
          </span>
        }
        actions={
          <div className="flex flex-wrap items-center gap-2">
            <Button
              variant="outline"
              size="sm"
              icon={<Plus size={13} />}
              onClick={openAddPosModal}
              title="Log F&O contract manually"
            >
              Add Position
            </Button>
            <Button
              variant="primary"
              size="sm"
              icon={<RefreshCw size={13} className={syncingZerodha ? "animate-spin" : ""} />}
              disabled={syncingZerodha}
              onClick={handleSyncZerodha}
              title="Sync Zerodha F&O positions"
            >
              {syncingZerodha ? "Syncing..." : "Sync Zerodha F&O"}
            </Button>
          </div>
        }
      />

      {/* Error Banner */}
      {errorMsg && (
        <div className="p-4 rounded-xl text-xs border border-rose-500/30 bg-rose-500/10 text-rose-400 flex items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <AlertCircle size={15} />
            <span>{errorMsg}</span>
          </div>
          <Button variant="ghost" size="sm" onClick={() => void fetchData()}>
            Retry
          </Button>
        </div>
      )}

      {/* 2. TOP METRICS DASHBOARD CARDS */}
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4 sm:gap-5">
        {/* Unrealized MTM P&L */}
        <StatCard
          label="Unrealized MTM P&L"
          value={
            loading ? (
              <Skeleton className="h-8 w-32 rounded-lg" />
            ) : (
              <span
                className={
                  portfolioMetrics.totalUnrealizedPnL >= 0 ? "text-emerald-400" : "text-rose-400"
                }
              >
                {portfolioMetrics.totalUnrealizedPnL >= 0 ? "+" : ""}
                {formatINR(portfolioMetrics.totalUnrealizedPnL)}
              </span>
            )
          }
          subtitle={`${portfolioMetrics.openCount} open position${
            portfolioMetrics.openCount === 1 ? "" : "s"
          } (${portfolioMetrics.totalOpenLots} lots)`}
          icon={
            portfolioMetrics.totalUnrealizedPnL >= 0 ? (
              <TrendingUp className="text-emerald-400" size={18} />
            ) : (
              <TrendingDown className="text-rose-400" size={18} />
            )
          }
          iconColor={portfolioMetrics.totalUnrealizedPnL >= 0 ? "emerald" : "rose"}
        />

        {/* Realized P&L */}
        <StatCard
          label="Realized Booked P&L"
          value={
            loading ? (
              <Skeleton className="h-8 w-32 rounded-lg" />
            ) : (
              <span
                className={
                  portfolioMetrics.totalRealizedPnL >= 0 ? "text-emerald-400" : "text-rose-400"
                }
              >
                {portfolioMetrics.totalRealizedPnL >= 0 ? "+" : ""}
                {formatINR(portfolioMetrics.totalRealizedPnL)}
              </span>
            )
          }
          subtitle={`${portfolioMetrics.closedCount} closed trades (${portfolioMetrics.winRate}% win rate)`}
          icon={<History className="text-sky-400" size={18} />}
          iconColor="sky"
        />

        {/* Margin / Premium Deployed */}
        <StatCard
          label="Capital / Margin Deployed"
          value={
            loading ? (
              <Skeleton className="h-8 w-32 rounded-lg" />
            ) : (
              formatINR(portfolioMetrics.totalCapitalDeployed)
            )
          }
          subtitle="Margin & Options Premium in play"
          icon={<Layers className="text-amber-400" size={18} />}
          iconColor="amber"
        />

        {/* Portfolio Greeks */}
        <StatCard
          label="Portfolio Greeks"
          value={
            loading ? (
              <Skeleton className="h-8 w-32 rounded-lg" />
            ) : (
              <div className="flex items-baseline gap-2 font-mono text-base font-bold">
                <span title="Net Delta (Directional Bias)">
                  Δ {portfolioMetrics.netDelta > 0 ? "+" : ""}
                  {portfolioMetrics.netDelta}
                </span>
                <span className="text-xs text-[var(--app-muted)]">|</span>
                <span
                  title="Net Theta (Daily Time Decay in ₹)"
                  className={portfolioMetrics.netTheta >= 0 ? "text-emerald-400" : "text-amber-400"}
                >
                  Θ {portfolioMetrics.netTheta >= 0 ? "+" : ""}
                  {portfolioMetrics.netTheta}/d
                </span>
              </div>
            )
          }
          subtitle="Delta Directional & Theta Decay"
          icon={<Gauge className="text-amber-400" size={18} />}
          iconColor="amber"
        />
      </div>

      {/* POSITIONS & TRADES */}
      <div className="space-y-5">
          {/* Controls Bar: Filter by Status, Instrument, Search */}
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 p-3.5 rounded-2xl border border-[var(--app-border)] bg-[var(--app-card)]">
            <div className="flex flex-wrap items-center gap-2">
              <SegmentedControl
                size="sm"
                value={positionFilter}
                onChange={(v) => setPositionFilter(v as typeof positionFilter)}
                options={[
                  { value: "open", label: `Open (${portfolioMetrics.openCount})` },
                  { value: "closed", label: `Closed (${portfolioMetrics.closedCount})` },
                  { value: "all", label: `All (${positions.length})` },
                ]}
              />

              {/* Instrument Type Pills */}
              <div className="flex flex-wrap items-center gap-1 pl-2 border-l border-[var(--app-border)]">
                {["all", "CE", "PE", "FUT"].map((type) => (
                  <button
                    key={type}
                    type="button"
                    onClick={() => setInstrumentFilter(type)}
                    className={`px-2.5 py-1 rounded-lg text-xs font-semibold transition-all cursor-pointer ${
                      instrumentFilter === type
                        ? "bg-[var(--app-card-elevated)] text-[var(--app-fg)] border border-[var(--app-border)]"
                        : "text-[var(--app-muted)] hover:text-[var(--app-fg)] border border-transparent"
                    }`}
                  >
                    {type === "all" ? "All Types" : type}
                  </button>
                ))}
              </div>
            </div>

            {/* Search Input */}
            <div className="w-full sm:w-64">
              <Input
                placeholder="Search symbol, strike, strategy..."
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                leftIcon={<Search size={14} />}
                className="h-8 text-xs"
              />
            </div>
          </div>

          {/* Positions Table (Zerodha Kite Style) */}
          {loading ? (
            <div className="space-y-3">
              <Skeleton className="h-16 w-full rounded-2xl" />
              <Skeleton className="h-16 w-full rounded-2xl" />
              <Skeleton className="h-16 w-full rounded-2xl" />
            </div>
          ) : displayedPositions.length === 0 ? (
            <div className="p-12 rounded-2xl border border-[var(--app-border)] bg-[var(--app-card)]">
              <EmptyState
                icon={<Zap size={32} className="text-orange-400" />}
                title="No F&O positions found"
                description={
                  positions.length === 0
                    ? "Your open positions and trades from Zerodha Kite will automatically synchronize and appear here."
                    : "No positions match your search and filter criteria."
                }
                action={
                  positions.length === 0 ? (
                    <div className="flex flex-wrap items-center justify-center gap-2">
                      <Button
                        variant="outline"
                        size="sm"
                        icon={<Plus size={14} />}
                        onClick={openAddPosModal}
                      >
                        Add F&O Position
                      </Button>
                      <Button
                        variant="primary"
                        size="sm"
                        icon={<RefreshCw size={14} className={syncingZerodha ? "animate-spin" : ""} />}
                        disabled={syncingZerodha}
                        onClick={handleSyncZerodha}
                      >
                        {syncingZerodha ? "Syncing..." : "Sync Zerodha F&O Now"}
                      </Button>
                    </div>
                  ) : undefined
                }
              />
            </div>
          ) : (
            <div className="rounded-2xl border border-[var(--app-border)] bg-[var(--app-card)] overflow-hidden shadow-xs">
              <div className="overflow-x-auto">
                <table className="w-full text-left border-collapse text-xs">
                  <thead>
                    <tr className="border-b border-[var(--app-border)] bg-[var(--app-card-elevated)]/60 text-[var(--app-muted)] font-mono text-[11px] uppercase tracking-wider">
                      <th className="py-3 px-4">Instrument / Contract</th>
                      <th className="py-3 px-3">Product</th>
                      <th className="py-3 px-3">Side</th>
                      <th className="py-3 px-3 text-right">Qty (Lots)</th>
                      <th className="py-3 px-3 text-right">Avg Entry</th>
                      <th className="py-3 px-3 text-right">LTP / Exit</th>
                      <th className="py-3 px-4 text-right">P&L (MTM)</th>
                      <th className="py-3 px-4 text-center">Actions</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[var(--app-border)]">
                    {displayedPositions.map((p) => {
                      const qty = Number(p.quantity);
                      const avg = Number(p.avg_price);
                      const currentPrice =
                        p.status === "CLOSED" ? Number(p.exit_price ?? avg) : Number(p.ltp ?? avg);

                      const pnl =
                        p.side === "BUY" ? (currentPrice - avg) * qty : (avg - currentPrice) * qty;
                      const invested = p.side === "BUY" ? avg * qty : p.lots * 110000;
                      const pnlPercent = invested > 0 ? (pnl / invested) * 100 : 0;
                      const isProfit = pnl >= 0;

                      return (
                        <tr
                          key={p.id}
                          className="hover:bg-[var(--app-card-elevated)]/40 transition-colors group"
                        >
                          {/* Contract name & Expiry */}
                          <td className="py-3 px-4">
                            <div className="flex items-center gap-2.5">
                              <span
                                className={`w-2 h-2 rounded-full ${
                                  p.status === "OPEN" ? "bg-emerald-400" : "bg-neutral-500"
                                }`}
                              />
                              <div>
                                <div className="flex items-center gap-1.5 font-bold text-sm text-[var(--app-fg)]">
                                  <span>{p.symbol}</span>
                                  {p.strike_price && (
                                    <span className="font-mono">{p.strike_price}</span>
                                  )}
                                  <Badge
                                    size="xs"
                                    variant={
                                      p.instrument_type === "CE"
                                        ? "emerald"
                                        : p.instrument_type === "PE"
                                        ? "rose"
                                        : "sky"
                                    }
                                  >
                                    {p.instrument_type}
                                  </Badge>
                                </div>
                                <div className="text-[11px] text-[var(--app-muted)] flex items-center gap-2">
                                  <span>Exp: {p.expiry_date}</span>
                                  <span>•</span>
                                  <span className="text-[10px] opacity-80">{p.strategy_name}</span>
                                </div>
                              </div>
                            </div>
                          </td>

                          {/* Product */}
                          <td className="py-3 px-3">
                            <Badge size="xs" variant="neutral">
                              {p.product}
                            </Badge>
                          </td>

                          {/* Side */}
                          <td className="py-3 px-3">
                            <span
                              className={`px-2 py-0.5 rounded text-[11px] font-bold ${
                                p.side === "BUY"
                                  ? "bg-blue-500/10 text-blue-400 border border-blue-500/30"
                                  : "bg-orange-500/10 text-orange-400 border border-orange-500/30"
                              }`}
                            >
                              {p.side}
                            </span>
                          </td>

                          {/* Qty & Lots */}
                          <td className="py-3 px-3 text-right font-mono">
                            <div className="font-bold text-[var(--app-fg)]">{qty}</div>
                            <div className="text-[10px] text-[var(--app-muted)]">
                              {p.lots} {p.lots === 1 ? "Lot" : "Lots"}
                            </div>
                          </td>

                          {/* Avg Price */}
                          <td className="py-3 px-3 text-right font-mono font-medium text-[var(--app-fg)]">
                            {formatINR(avg)}
                          </td>

                          {/* LTP / Exit */}
                          <td className="py-3 px-3 text-right font-mono font-bold text-[var(--app-fg)]">
                            {formatINR(currentPrice)}
                            {p.status === "CLOSED" && (
                              <div className="text-[10px] text-[var(--app-muted)] font-normal">
                                Closed
                              </div>
                            )}
                          </td>

                          {/* P&L */}
                          <td className="py-3 px-4 text-right font-mono">
                            <div
                              className={`font-bold text-sm ${
                                isProfit ? "text-emerald-400" : "text-rose-400"
                              }`}
                            >
                              {isProfit ? "+" : ""}
                              {formatINR(pnl)}
                            </div>
                            <div
                              className={`text-[10px] ${
                                isProfit ? "text-emerald-400/80" : "text-rose-400/80"
                              }`}
                            >
                              {isProfit ? "+" : ""}
                              {pnlPercent.toFixed(2)}%
                            </div>
                          </td>

                          {/* Actions: Square Off, Edit, Kite, Delete */}
                          <td className="py-3 px-4 text-center">
                            <div className="flex items-center justify-center gap-1.5">
                              {p.status === "OPEN" && (
                                <button
                                  type="button"
                                  onClick={() => openSquareOffModal(p)}
                                  className="px-2 py-1 rounded-lg border border-emerald-500/30 bg-emerald-500/10 text-emerald-400 hover:bg-emerald-500/20 text-[10px] font-bold flex items-center gap-1 cursor-pointer"
                                  title="Square Off Position"
                                >
                                  <CheckCircle2 size={11} />
                                  <span>Exit</span>
                                </button>
                              )}
                              <a
                                href={getKiteChartUrl(p.symbol)}
                                target="_blank"
                                rel="noopener noreferrer"
                                className="p-1.5 rounded-lg border border-orange-500/30 bg-orange-500/10 text-orange-400 hover:bg-orange-500/20 transition-colors"
                                title="Open in Zerodha Kite"
                              >
                                <ExternalLink size={13} />
                              </a>
                              <button
                                type="button"
                                onClick={() => openEditPosModal(p)}
                                className="p-1.5 rounded-lg border border-[var(--app-border)] text-[var(--app-muted)] hover:text-[var(--app-fg)] hover:bg-[var(--app-card-elevated)] transition-colors"
                                title="Edit strategy, target or stop loss"
                              >
                                <Pencil size={12} />
                              </button>
                              <button
                                type="button"
                                onClick={() => setDeleteConfirmPos(p)}
                                aria-label={`Delete ${p.symbol} ${p.instrument_type}`}
                                className="p-1.5 rounded-lg border border-rose-500/20 text-rose-400 hover:bg-rose-500/10 transition-colors cursor-pointer"
                                title="Delete contract"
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

              {/* Table Footer */}
              <div className="p-4 bg-[var(--app-card-elevated)]/40 border-t border-[var(--app-border)] flex flex-wrap items-center justify-between gap-3 text-xs">
                <div className="text-[var(--app-muted)]">
                  Showing <strong>{displayedPositions.length}</strong> of{" "}
                  <strong>{positions.length}</strong> F&O contracts
                </div>
                <div className="flex flex-wrap items-center gap-x-4 gap-y-1 font-mono font-medium">
                  <div>
                    <span className="text-[var(--app-muted)]">Unrealized MTM: </span>
                    <strong
                      className={
                        portfolioMetrics.totalUnrealizedPnL >= 0
                          ? "text-emerald-400"
                          : "text-rose-400"
                      }
                    >
                      {portfolioMetrics.totalUnrealizedPnL >= 0 ? "+" : ""}
                      {formatINR(portfolioMetrics.totalUnrealizedPnL)}
                    </strong>
                  </div>
                  <div>
                    <span className="text-[var(--app-muted)]">Realized: </span>
                    <strong
                      className={
                        portfolioMetrics.totalRealizedPnL >= 0 ? "text-emerald-400" : "text-rose-400"
                      }
                    >
                      {portfolioMetrics.totalRealizedPnL >= 0 ? "+" : ""}
                      {formatINR(portfolioMetrics.totalRealizedPnL)}
                    </strong>
                  </div>
                </div>
              </div>
            </div>
          )}

          {/* F&O Executions & Zerodha Brokerage Ledger */}
          {trades.length > 0 && (
            <div className="rounded-2xl border border-[var(--app-border)] bg-[var(--app-card)] overflow-hidden shadow-xs">
              <div className="p-4 border-b border-[var(--app-border)] flex items-center justify-between">
                <div>
                  <h3 className="text-sm font-bold text-[var(--app-fg)] flex items-center gap-2">
                    <History size={16} className="text-sky-400" />
                    <span>F&O Execution &amp; Statutory Charges Ledger</span>
                  </h3>
                  <p className="text-xs text-[var(--app-muted)]">
                    Includes computed Zerodha brokerage cap, STT, exchange fees &amp; GST
                  </p>
                </div>
                <Badge size="xs" variant="neutral">
                  {trades.length} Executions
                </Badge>
              </div>
              <div className="overflow-x-auto">
                <table className="w-full text-left text-xs">
                  <thead>
                    <tr className="border-b border-[var(--app-border)] bg-[var(--app-card-elevated)]/60 text-[var(--app-muted)] text-[10px] uppercase tracking-wider font-mono">
                      <th className="py-2.5 px-4">Date</th>
                      <th className="py-2.5 px-3">Contract</th>
                      <th className="py-2.5 px-3">Action</th>
                      <th className="py-2.5 px-3 text-right">Qty</th>
                      <th className="py-2.5 px-3 text-right">Price</th>
                      <th className="py-2.5 px-3 text-right">Charges (Brk+STT+GST)</th>
                      <th className="py-2.5 px-4 text-right">Net P&amp;L</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[var(--app-border)] font-mono">
                    {(showAllTrades ? trades : trades.slice(0, 20)).map((t) => {
                      const totalFees =
                        Number(t.brokerage || 0) +
                        Number(t.exchange_charges || 0) +
                        Number(t.gst || 0) +
                        Number(t.stt || 0);
                      const parsedTradeDate = new Date(t.trade_date || t.created_at);
                      const formattedTradeDate = Number.isNaN(parsedTradeDate.getTime())
                        ? t.trade_date || "—"
                        : parsedTradeDate.toLocaleDateString("en-IN", {
                            timeZone: "UTC",
                            day: "2-digit",
                            month: "short",
                          });
                      return (
                        <tr key={t.id} className="hover:bg-[var(--app-card-hover)] transition-colors">
                          <td className="py-2.5 px-4 text-[11px] text-[var(--app-muted)] whitespace-nowrap">
                            {formattedTradeDate}
                          </td>
                          <td className="py-2.5 px-3 font-semibold text-[var(--app-fg)]">
                            {t.symbol} {t.strike_price || ""} {t.instrument_type}
                          </td>
                          <td className="py-2.5 px-3">
                            <Badge size="xs" variant={t.action === "EXIT" ? "amber" : "sky"}>
                              {t.side} {t.action}
                            </Badge>
                          </td>
                          <td className="py-2.5 px-3 text-right">{t.quantity}</td>
                          <td className="py-2.5 px-3 text-right">{formatINR(Number(t.price))}</td>
                          <td className="py-2.5 px-3 text-right text-[var(--app-muted)]">
                            {formatINR(totalFees)}
                          </td>
                          <td
                            className={`py-2.5 px-4 text-right font-bold ${
                              Number(t.pnl) > 0
                                ? "text-emerald-400"
                                : Number(t.pnl) < 0
                                ? "text-rose-400"
                                : "text-[var(--app-muted)]"
                            }`}
                          >
                            {t.action === "ENTRY" ? "-" : `${Number(t.pnl) >= 0 ? "+" : ""}${formatINR(Number(t.pnl))}`}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
              {trades.length > 20 && (
                <div className="p-3 border-t border-[var(--app-border)] text-center">
                  <Button
                    type="button"
                    variant="ghost"
                    size="xs"
                    onClick={() => setShowAllTrades((prev) => !prev)}
                  >
                    {showAllTrades ? "Show Recent 20" : `Show All ${trades.length} Executions`}
                  </Button>
                </div>
              )}
            </div>
          )}
        </div>

      {/* Add / Edit F&O Position Modal */}
      <Modal
        isOpen={isPosModalOpen}
        onClose={() => !savingPos && setIsPosModalOpen(false)}
        title={editingPos ? `Edit ${editingPos.symbol} ${editingPos.instrument_type}` : "Add F&O Contract"}
        description={
          editingPos
            ? "Update strategy tag, target price, stop loss, or notes."
            : "Record an open Options (CE/PE) or Futures position with automatic Zerodha charge computation."
        }
        size="lg"
      >
        <form onSubmit={handleSavePosition} className="space-y-3.5">
          {!editingPos && (
            <>
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                <Input
                  label="Underlying Symbol *"
                  placeholder="e.g. NIFTY, BANKNIFTY, RELIANCE"
                  value={fnoSymbol}
                  onChange={(e) => setFnoSymbol(e.target.value.toUpperCase())}
                  required
                />
                <div>
                  <label className="block text-[11px] font-semibold uppercase tracking-wider text-[var(--app-muted)] mb-1">
                    Instrument
                  </label>
                  <select
                    value={fnoInstrumentType}
                    onChange={(e) => setFnoInstrumentType(e.target.value as "CE" | "PE" | "FUT")}
                    className="w-full h-10 px-3 rounded-xl bg-[var(--app-bg)] border border-[var(--app-border)] text-xs text-[var(--app-fg)]"
                  >
                    <option value="CE">Call Option (CE)</option>
                    <option value="PE">Put Option (PE)</option>
                    <option value="FUT">Futures (FUT)</option>
                  </select>
                </div>
                <Input
                  label="Expiry Date *"
                  type="date"
                  value={fnoExpiryDate}
                  onChange={(e) => setFnoExpiryDate(e.target.value)}
                  required
                />
              </div>

              <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
                <Input
                  label="Strike Price"
                  type="number"
                  step="any"
                  disabled={fnoInstrumentType === "FUT"}
                  placeholder={fnoInstrumentType === "FUT" ? "N/A" : "24000"}
                  value={fnoStrikePrice}
                  onChange={(e) => setFnoStrikePrice(e.target.value)}
                />
                <div>
                  <label className="block text-[11px] font-semibold uppercase tracking-wider text-[var(--app-muted)] mb-1">
                    Side
                  </label>
                  <select
                    value={fnoSide}
                    onChange={(e) => setFnoSide(e.target.value as "BUY" | "SELL")}
                    className="w-full h-10 px-3 rounded-xl bg-[var(--app-bg)] border border-[var(--app-border)] text-xs text-[var(--app-fg)]"
                  >
                    <option value="BUY">BUY (Long)</option>
                    <option value="SELL">SELL (Short)</option>
                  </select>
                </div>
                <div>
                  <label className="block text-[11px] font-semibold uppercase tracking-wider text-[var(--app-muted)] mb-1">
                    Product
                  </label>
                  <select
                    value={fnoProduct}
                    onChange={(e) => setFnoProduct(e.target.value as "NRML" | "MIS" | "CNC")}
                    className="w-full h-10 px-3 rounded-xl bg-[var(--app-bg)] border border-[var(--app-border)] text-xs text-[var(--app-fg)]"
                  >
                    <option value="NRML">NRML (Carryforward)</option>
                    <option value="MIS">MIS (Intraday)</option>
                  </select>
                </div>
                <Input
                  label="Avg Entry Price *"
                  type="number"
                  step="0.05"
                  min="0"
                  value={fnoAvgPrice}
                  onChange={(e) => setFnoAvgPrice(e.target.value)}
                  required
                />
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <Input
                  label="Lot Size (Units / Lot)"
                  type="number"
                  min="1"
                  value={fnoLotSize}
                  onChange={(e) => setFnoLotSize(e.target.value)}
                />
                <Input
                  label="Number of Lots"
                  type="number"
                  step="any"
                  min="0.1"
                  value={fnoLots}
                  onChange={(e) => setFnoLots(e.target.value)}
                />
              </div>
            </>
          )}

          <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
            <Input
              label="Strategy Label"
              placeholder="e.g. Bull Call Spread, Hedge"
              value={fnoStrategyName}
              onChange={(e) => setFnoStrategyName(e.target.value)}
            />
            <Input
              label="Target Price"
              type="number"
              step="0.05"
              value={fnoTargetPrice}
              onChange={(e) => setFnoTargetPrice(e.target.value)}
            />
            <Input
              label="Stop Loss"
              type="number"
              step="0.05"
              value={fnoStopLoss}
              onChange={(e) => setFnoStopLoss(e.target.value)}
            />
          </div>

          <Input
            label="Trade Thesis / Notes"
            placeholder="IV crush setup, weekly expiry hedge..."
            value={fnoNotes}
            onChange={(e) => setFnoNotes(e.target.value)}
          />

          <div className="flex items-center justify-end gap-2 pt-3 border-t border-[var(--app-border)]">
            <Button type="button" variant="outline" size="sm" disabled={savingPos} onClick={() => setIsPosModalOpen(false)}>
              Cancel
            </Button>
            <Button type="submit" variant="primary" size="sm" disabled={savingPos}>
              {savingPos ? "Saving..." : editingPos ? "Save Changes" : "Log F&O Contract"}
            </Button>
          </div>
        </form>
      </Modal>

      {/* Square Off F&O Position Modal */}
      <Modal
        isOpen={Boolean(squareOffTarget)}
        onClose={() => !squaringOff && setSquareOffTarget(null)}
        title={squareOffTarget ? `Square Off ${squareOffTarget.symbol} ${squareOffTarget.instrument_type}` : "Square Off"}
        description="Closes this contract atomically, computes exit brokerage & STT, and books net realized P&L."
        size="md"
      >
        <form onSubmit={handleSquareOffSubmit} className="space-y-3">
          <Input
            label="Exit Price (INR) *"
            type="number"
            step="0.05"
            min="0"
            value={squareOffExitPrice}
            onChange={(e) => setSquareOffExitPrice(e.target.value)}
            required
          />
          <Input
            label="Closing Notes"
            placeholder="Booked target, trailed stop-loss..."
            value={squareOffNotes}
            onChange={(e) => setSquareOffNotes(e.target.value)}
          />
          <div className="flex items-center justify-end gap-2 pt-3 border-t border-[var(--app-border)]">
            <Button type="button" variant="outline" size="sm" disabled={squaringOff} onClick={() => setSquareOffTarget(null)}>
              Cancel
            </Button>
            <Button type="submit" variant="primary" size="sm" disabled={squaringOff}>
              {squaringOff ? "Squaring Off..." : "Confirm Square Off"}
            </Button>
          </div>
        </form>
      </Modal>

      <Modal
        isOpen={Boolean(deleteConfirmPos)}
        onClose={() => !deletingPos && setDeleteConfirmPos(null)}
        title="Delete F&O Position"
        size="sm"
      >
        <div className="space-y-4">
          <p className="text-xs text-[var(--app-muted)] leading-relaxed">
            Delete{" "}
            <span className="font-semibold text-[var(--app-fg)]">
              {deleteConfirmPos?.symbol} {deleteConfirmPos?.strike_price || ""} {deleteConfirmPos?.instrument_type}
            </span>{" "}
            ({deleteConfirmPos?.expiry_date}) from your F&amp;O ledger?
          </p>
          <div className="flex items-center justify-end gap-2 pt-2 border-t border-[var(--app-border-subtle)]">
            <Button type="button" variant="ghost" size="sm" disabled={deletingPos} onClick={() => setDeleteConfirmPos(null)}>
              Cancel
            </Button>
            <Button type="button" variant="danger" size="sm" loading={deletingPos} onClick={() => void confirmDeletePos()}>
              Delete Contract
            </Button>
          </div>
        </div>
      </Modal>

    </div>
  );
}
