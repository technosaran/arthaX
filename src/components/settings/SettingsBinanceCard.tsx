"use client";

import React from "react";
import { CheckCircle2, Loader2, RefreshCw } from "lucide-react";
import { CompactIntegrationCard } from "@/components/settings/CompactIntegrationCard";
import { Button } from "@/components/ui/Button";
import { Badge } from "@/components/ui/Badge";
import { Input } from "@/components/ui/Input";

export interface BinanceStatusState {
  connected: boolean;
  lastSyncedAt: string | null;
  syncError: string | null;
  assetsCount: number;
  totalPortfolioUsd: number;
}

interface SettingsBinanceCardProps {
  loadingBinance: boolean;
  binanceStatus: BinanceStatusState;
  syncingBinance: boolean;
  handleSyncBinance: () => void;
  handleDisconnectBinance: () => void;
  binanceApiKey: string;
  setBinanceApiKey: (v: string) => void;
  binanceApiSecret: string;
  setBinanceApiSecret: (v: string) => void;
  savingBinance: boolean;
  handleSaveBinance: () => void;
}

export function SettingsBinanceCard({
  loadingBinance,
  binanceStatus,
  syncingBinance,
  handleSyncBinance,
  handleDisconnectBinance,
  binanceApiKey,
  setBinanceApiKey,
  binanceApiSecret,
  setBinanceApiSecret,
  savingBinance,
  handleSaveBinance,
}: SettingsBinanceCardProps) {
  return (
    <CompactIntegrationCard
      icon={
        <svg viewBox="0 0 100 100" className="w-4 h-4" fill="#F3BA2F" aria-hidden="true">
          <polygon points="50,36 64,50 50,64 36,50" />
          <polygon points="50,12 63,25 56,32 50,26 44,32 37,25" />
          <polygon points="50,88 37,75 44,68 50,74 56,68 63,75" />
          <polygon points="88,50 75,37 68,44 74,50 68,56 75,63" />
          <polygon points="12,50 25,63 32,56 26,50 32,44 25,37" />
        </svg>
      }
      iconClassName="bg-amber-500/10 text-amber-500 border-amber-500/25"
      title="Binance Spot"
      subtitle="Read-only spot coin balances and USD valuations."
      badge={
        loadingBinance ? (
          <Badge variant="neutral" size="xs" className="animate-pulse flex items-center gap-1">
            <Loader2 size={10} className="animate-spin text-amber-700 dark:text-amber-400" />
            <span>Checking...</span>
          </Badge>
        ) : binanceStatus.connected ? (
          <Badge variant="emerald" dot size="xs">
            {binanceStatus.assetsCount} {binanceStatus.assetsCount === 1 ? "Coin" : "Coins"}
          </Badge>
        ) : (
          <Badge variant="neutral" size="xs">Not Linked</Badge>
        )
      }
      quickActions={
        binanceStatus.connected ? (
          <Button
            variant="outline"
            size="xs"
            disabled={syncingBinance}
            onClick={handleSyncBinance}
            className="gap-1"
          >
            <RefreshCw size={11} className={syncingBinance ? "animate-spin text-amber-400" : ""} />
            <span>{syncingBinance ? "Syncing..." : "Sync"}</span>
          </Button>
        ) : null
      }
    >
      {binanceStatus.connected ? (
        <div className="p-3 rounded-lg border border-[var(--app-border-subtle)] bg-[var(--app-bg-subtle)] flex items-center justify-between flex-wrap gap-2 text-xs">
          <div>
            <div className="font-semibold text-[var(--app-foreground)] flex items-center gap-1.5">
              <CheckCircle2 size={14} className="text-emerald-700 dark:text-emerald-400" />
              <span>Active Binance Spot Connection</span>
            </div>
            <p className="text-[11px] text-[var(--app-fg-muted)] mt-0.5">
              {binanceStatus.lastSyncedAt
                ? `Last synced: ${new Date(binanceStatus.lastSyncedAt).toLocaleString([], { dateStyle: "medium", timeStyle: "short" })}`
                : "Never synced"}
            </p>
          </div>
          <Button
            variant="danger"
            size="xs"
            onClick={handleDisconnectBinance}
          >
            Disconnect
          </Button>
        </div>
      ) : (
        <div className="space-y-2.5">
          <div className="grid grid-cols-1 md:grid-cols-2 gap-2.5">
            <div>
              <label className="block text-[11px] font-semibold text-[var(--app-foreground)] mb-1">
                Binance API Key (Read-Only)
              </label>
              <Input
                type="text"
                placeholder="64-character Binance API Key"
                value={binanceApiKey}
                onChange={(e) => setBinanceApiKey(e.target.value)}
                className="font-mono text-xs"
              />
            </div>
            <div>
              <label className="block text-[11px] font-semibold text-[var(--app-foreground)] mb-1">
                Binance API Secret
              </label>
              <Input
                type="password"
                placeholder="Binance API Secret"
                value={binanceApiSecret}
                onChange={(e) => setBinanceApiSecret(e.target.value)}
                className="font-mono text-xs"
              />
            </div>
          </div>

          <div className="flex items-center justify-between gap-2 flex-wrap">
            <span className="text-[11px] text-[var(--app-muted)]">
              Enable only &quot;Enable Reading&quot; in Binance API Management.
            </span>
            <Button
              variant="primary"
              size="xs"
              disabled={savingBinance || !binanceApiKey.trim() || !binanceApiSecret.trim()}
              onClick={handleSaveBinance}
              className="gap-1.5"
            >
              {savingBinance ? (
                <>
                  <Loader2 size={12} className="animate-spin text-amber-400" />
                  <span>Connecting...</span>
                </>
              ) : (
                <span>Connect Binance</span>
              )}
            </Button>
          </div>
        </div>
      )}
    </CompactIntegrationCard>
  );
}
