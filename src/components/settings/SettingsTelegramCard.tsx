"use client";

import React, { useState } from "react";
import { Card } from "@/components/ui/Card";
import { Badge } from "@/components/ui/Badge";
import { Button } from "@/components/ui/Button";
import { Send, Loader2, CheckCircle2, ExternalLink, Copy, Check, RefreshCw } from "lucide-react";

export interface TelegramIntegrationState {
  is_linked: boolean;
  telegram_username: string | null;
  telegram_chat_id: string | null;
  link_token: string | null;
  bot_username: string;
  loading: boolean;
}

interface SettingsTelegramCardProps {
  telegramData: TelegramIntegrationState;
  loadingTelegram: boolean;
  refreshingTelegram: boolean;
  onRegenerateToken: () => void | Promise<void>;
  onUnlinkTelegram: () => void | Promise<void>;
  onNotify: (title: string, message: string, variant: "success" | "error" | "info" | "warning") => void;
}

export function SettingsTelegramCard({
  telegramData,
  loadingTelegram,
  refreshingTelegram,
  onRegenerateToken,
  onUnlinkTelegram,
  onNotify,
}: SettingsTelegramCardProps) {
  const [copiedLinkToken, setCopiedLinkToken] = useState(false);

  return (
    <Card className="p-6 sm:p-7 space-y-6">
      <div className="flex items-center justify-between pb-4 border-b border-[var(--app-border-subtle)] flex-wrap gap-3">
        <div className="flex items-center gap-3">
          <div className="w-10 h-10 rounded-xl bg-[#229ED9]/10 text-[#229ED9] border border-[#229ED9]/25 flex items-center justify-center flex-shrink-0 shadow-sm">
            <Send size={18} className="translate-x-[-1px] translate-y-[-1px]" />
          </div>
          <div>
            <h2 className="text-sm font-bold tracking-tight">Telegram Bot Integration</h2>
            <p className="text-xs text-[var(--app-fg-muted)]">
              Log expenses, check balances, and parse bank SMS alerts right from Telegram
            </p>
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
                  <span>
                    {" "}
                    • Username: <span className="font-mono">@{telegramData.telegram_username}</span>
                  </span>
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
                rel="noopener noreferrer"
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
                onClick={onUnlinkTelegram}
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
              Generate a one-time 15-minute pairing code to link your Telegram chat securely.
            </p>
          </div>

          {telegramData.link_token ? (
            <div className="grid grid-cols-1 md:grid-cols-2 gap-3 pt-1">
              <div className="p-3.5 rounded-lg border border-[#229ED9]/20 bg-[#229ED9]/5 space-y-2.5 flex flex-col justify-between">
                <div>
                  <span className="text-[11px] font-bold uppercase tracking-wider text-sky-700 dark:text-[#229ED9]">
                    Quick Connect
                  </span>
                </div>

                <div className="space-y-2 pt-1">
                  <a
                    href={`tg://resolve?domain=${telegramData.bot_username}&start=${encodeURIComponent(telegramData.link_token)}`}
                    className="min-h-10 inline-flex items-center justify-center gap-2 w-full py-2 px-3 rounded-lg bg-[#229ED9] hover:bg-[#1e8ec3] text-white text-xs font-semibold transition-all shadow-sm"
                  >
                    <Send size={13} />
                    <span>Open in Telegram App</span>
                  </a>

                  <a
                    href={`https://telegram.me/${telegramData.bot_username}?start=${encodeURIComponent(telegramData.link_token)}`}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="min-h-10 inline-flex items-center justify-center gap-2 w-full py-2 px-3 rounded-lg border border-[#229ED9]/30 hover:bg-[#229ED9]/10 text-xs font-medium transition-all"
                  >
                    <span>Open in Browser (telegram.me)</span>
                    <ExternalLink size={11} className="text-[var(--app-fg-muted)]" />
                  </a>
                </div>
              </div>

              <div className="p-3.5 rounded-lg border border-[var(--app-border-subtle)] bg-[var(--app-card-subtle)] space-y-2.5 flex flex-col justify-between">
                <div>
                  <span className="text-[11px] font-bold uppercase tracking-wider text-[var(--app-fg-muted)]">
                    One-Time Link Token (Expires in 15 min)
                  </span>
                </div>

                <div className="flex flex-wrap items-center justify-between gap-2 p-2 rounded-lg bg-[var(--app-bg)] border border-[var(--app-border-subtle)] min-w-0">
                  <code className="text-xs font-mono text-emerald-400 select-all font-semibold break-all min-w-0 flex-1">
                    /link {telegramData.link_token}
                  </code>

                  <div className="flex items-center gap-1 shrink-0">
                    <Button
                      variant="ghost"
                      size="xs"
                      icon={copiedLinkToken ? <Check size={12} className="text-emerald-400" /> : <Copy size={12} />}
                      onClick={async () => {
                        const codeToCopy = `/link ${telegramData.link_token}`;
                        try {
                          await navigator.clipboard.writeText(codeToCopy);
                          setCopiedLinkToken(true);
                          setTimeout(() => setCopiedLinkToken(false), 2000);
                          onNotify(
                            "Copied to Clipboard",
                            `Code "${codeToCopy}" copied. Send it to @${telegramData.bot_username || "Artha_X_bot"}.`,
                            "success"
                          );
                        } catch {
                          onNotify(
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
                      onClick={onRegenerateToken}
                      title="Generate fresh link code"
                    />
                  </div>
                </div>
              </div>
            </div>
          ) : (
            <div className="flex flex-wrap items-center justify-between gap-3 p-3.5 rounded-lg border border-[var(--app-border-subtle)] bg-[var(--app-card-subtle)]">
              <p className="text-xs text-[var(--app-fg-muted)]">
                Pairing codes are single-use and valid for 15 minutes. Generate a fresh code when you are ready to link Telegram.
              </p>
              <Button
                variant="primary"
                size="sm"
                loading={refreshingTelegram}
                icon={<RefreshCw size={13} />}
                onClick={onRegenerateToken}
              >
                Generate Link Code
              </Button>
            </div>
          )}
        </div>
      )}
    </Card>
  );
}
