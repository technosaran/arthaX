"use client";

import React, { useState } from "react";
import { CompactIntegrationCard } from "@/components/settings/CompactIntegrationCard";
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
    <CompactIntegrationCard
      icon={<Send size={15} className="translate-x-[-1px] translate-y-[-1px]" />}
      iconClassName="bg-[#229ED9]/10 text-[#229ED9] border-[#229ED9]/25"
      title="Telegram Bot"
      subtitle="Log expenses, check balances, and parse bank SMS alerts from Telegram."
      badge={
        loadingTelegram ? (
          <Badge variant="neutral" size="xs" className="animate-pulse flex items-center gap-1">
            <Loader2 size={10} className="animate-spin text-sky-700 dark:text-[#229ED9]" />
            <span>Checking...</span>
          </Badge>
        ) : telegramData.is_linked ? (
          <Badge variant="emerald" dot size="xs">
            Connected: @{telegramData.telegram_username || "Direct Chat"}
          </Badge>
        ) : (
          <Badge variant="neutral" size="xs">Not Linked</Badge>
        )
      }
      quickActions={
        !loadingTelegram && telegramData.is_linked ? (
          <a
            href={`tg://resolve?domain=${telegramData.bot_username}`}
            className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-[#229ED9] hover:bg-[#1e8ec3] text-white text-[11px] font-medium transition-colors"
          >
            <Send size={11} />
            <span>Open</span>
          </a>
        ) : null
      }
    >
      {loadingTelegram ? (
        <div className="p-3 rounded-lg border border-[var(--app-border-subtle)] bg-[var(--app-bg-subtle)] text-xs text-[var(--app-muted)]">
          Checking Telegram status...
        </div>
      ) : telegramData.is_linked ? (
        <div className="p-3 rounded-lg border border-emerald-500/20 bg-emerald-500/5 flex items-center justify-between flex-wrap gap-2 text-xs">
          <div className="space-y-0.5">
            <div className="font-semibold text-emerald-700 dark:text-emerald-400 flex items-center gap-1.5">
              <CheckCircle2 size={13} />
              <span>Telegram Chat Active</span>
            </div>
            <p className="text-[var(--app-fg-muted)] text-[11px]">
              Chat ID: <span className="font-mono">{telegramData.telegram_chat_id}</span>
              {telegramData.telegram_username && (
                <span> • <span className="font-mono">@{telegramData.telegram_username}</span></span>
              )}
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-1.5">
            <a
              href={`https://telegram.me/${telegramData.bot_username}`}
              target="_blank"
              rel="noopener noreferrer"
              className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg border border-[#229ED9]/30 hover:bg-[#229ED9]/10 text-[11px] font-medium"
            >
              <span>Browser</span>
              <ExternalLink size={11} className="text-[var(--app-fg-muted)]" />
            </a>
            <Button
              variant="outline"
              size="xs"
              className="border-rose-500/30 text-rose-700 dark:text-rose-400 hover:bg-rose-500/10"
              loading={refreshingTelegram}
              onClick={onUnlinkTelegram}
            >
              Disconnect
            </Button>
          </div>
        </div>
      ) : (
        <div className="space-y-2.5">
          {telegramData.link_token ? (
            <div className="grid grid-cols-1 md:grid-cols-2 gap-2.5">
              <div className="p-2.5 rounded-lg border border-[#229ED9]/20 bg-[#229ED9]/5 flex flex-wrap items-center gap-2">
                <a
                  href={`tg://resolve?domain=${telegramData.bot_username}&start=${encodeURIComponent(telegramData.link_token)}`}
                  className="inline-flex items-center justify-center gap-1.5 flex-1 py-1.5 px-2.5 rounded-lg bg-[#229ED9] hover:bg-[#1e8ec3] text-white text-xs font-semibold"
                >
                  <Send size={12} />
                  <span>Open App</span>
                </a>
                <a
                  href={`https://telegram.me/${telegramData.bot_username}?start=${encodeURIComponent(telegramData.link_token)}`}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="inline-flex items-center justify-center gap-1 flex-1 py-1.5 px-2.5 rounded-lg border border-[#229ED9]/30 hover:bg-[#229ED9]/10 text-xs font-medium"
                >
                  <span>Browser</span>
                  <ExternalLink size={11} className="text-[var(--app-fg-muted)]" />
                </a>
              </div>

              <div className="flex items-center justify-between gap-2 px-2.5 py-1.5 rounded-lg bg-[var(--app-bg)] border border-[var(--app-border-subtle)] min-w-0">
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
          ) : (
            <div className="flex flex-wrap items-center justify-between gap-2 p-2.5 rounded-lg border border-[var(--app-border-subtle)] bg-[var(--app-card-subtle)]">
              <p className="text-xs text-[var(--app-fg-muted)]">
                Generate a 15-minute one-time pairing code to link Telegram.
              </p>
              <Button
                variant="primary"
                size="xs"
                loading={refreshingTelegram}
                icon={<RefreshCw size={12} />}
                onClick={onRegenerateToken}
              >
                Generate Link Code
              </Button>
            </div>
          )}
        </div>
      )}
    </CompactIntegrationCard>
  );
}
