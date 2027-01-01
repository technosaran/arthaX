"use client";

import React from "react";
import {
  AlertTriangle,
  CheckCircle2,
  ExternalLink,
  Loader2,
  RefreshCw,
  Zap,
} from "lucide-react";
import { Button } from "@/components/ui/Button";
import { Card } from "@/components/ui/Card";
import { Badge } from "@/components/ui/Badge";
import { Input } from "@/components/ui/Input";
import BankLogo from "@/components/BankLogo";
import type { ZerodhaStatus } from "@/components/settings/settingsTypes";

interface SettingsZerodhaCardProps {
  loadingZerodha: boolean;
  zerodhaStatus: ZerodhaStatus;
  syncingZerodha: boolean;
  handleSyncZerodha: () => void;
  handleDisconnectZerodha: () => void;
  autoLoggingInZerodha: boolean;
  handleAutoLoginZerodha: () => void;
  connectingZerodhaOAuth: boolean;
  handleConnectZerodhaOAuth: () => void;
  zerodhaApiKey: string;
  setZerodhaApiKey: (v: string) => void;
  zerodhaApiSecret: string;
  setZerodhaApiSecret: (v: string) => void;
  zerodhaRequestToken: string;
  setZerodhaRequestToken: (v: string) => void;
  clientOrigin: string;
  savingZerodha: boolean;
  handleSaveZerodha: () => void;
}

export function SettingsZerodhaCard({
  loadingZerodha,
  zerodhaStatus,
  syncingZerodha,
  handleSyncZerodha,
  handleDisconnectZerodha,
  autoLoggingInZerodha,
  handleAutoLoginZerodha,
  connectingZerodhaOAuth,
  handleConnectZerodhaOAuth,
  zerodhaApiKey,
  setZerodhaApiKey,
  zerodhaApiSecret,
  setZerodhaApiSecret,
  zerodhaRequestToken,
  setZerodhaRequestToken,
  clientOrigin,
  savingZerodha,
  handleSaveZerodha,
}: SettingsZerodhaCardProps) {
  return (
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
                <Button
                  variant="primary"
                  size="sm"
                  disabled={connectingZerodhaOAuth}
                  onClick={handleConnectZerodhaOAuth}
                  className="bg-orange-600 hover:bg-orange-700 text-white"
                  icon={<BankLogo name="zerodha" size={14} />}
                >
                  <span>{connectingZerodhaOAuth ? "Opening Kite..." : "Login with Kite"}</span>
                  <ExternalLink size={12} />
                </Button>
              </div>
            </div>
          ) : null}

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
              <span className="text-[11px] text-[var(--app-fg-muted)] font-normal">
                Paste from Kite redirect URL or leave blank to authenticate via button
              </span>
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
                {`${clientOrigin}/api/v1/integrations/zerodha/callback`}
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
  );
}
