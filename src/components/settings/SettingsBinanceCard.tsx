"use client";

import React from "react";
import { CheckCircle2, KeyRound, Loader2, RefreshCw } from "lucide-react";
import { Button } from "@/components/ui/Button";
import { Card } from "@/components/ui/Card";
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
  );
}
