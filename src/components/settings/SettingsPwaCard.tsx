"use client";

import { CheckCircle2, Download, Smartphone } from "lucide-react";
import { Button } from "@/components/ui/Button";
import { Card } from "@/components/ui/Card";
import { Badge } from "@/components/ui/Badge";

interface SettingsPwaCardProps {
  isPwaInstalled: boolean;
  installingPwa: boolean;
  isIosPwa: boolean;
  canPromptNativePwa: boolean;
  onInstall: () => void;
}

export function SettingsPwaCard({
  isPwaInstalled,
  installingPwa,
  isIosPwa,
  canPromptNativePwa,
  onInstall,
}: SettingsPwaCardProps) {
  return (
    <Card className="p-6 sm:p-7 space-y-4">
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
        <div className="flex items-start sm:items-center gap-3.5">
          <div className="w-10 h-10 rounded-xl bg-emerald-500/10 text-emerald-700 dark:text-emerald-400 border border-emerald-500/20 flex items-center justify-center flex-shrink-0">
            <Smartphone size={18} />
          </div>
          <div className="space-y-0.5">
            <div className="flex flex-wrap items-center gap-2">
              <h2 className="text-sm font-bold tracking-tight">ArthaX Web App</h2>
              {isPwaInstalled ? (
                <Badge variant="emerald" dot size="sm">
                  Installed
                </Badge>
              ) : (
                <Badge variant="neutral" size="sm">
                  Fast &amp; Offline Ready
                </Badge>
              )}
            </div>
            <p className="text-xs text-[var(--app-fg-muted)]">
              {isPwaInstalled
                ? "Running in standalone app mode with offline access and instant launch."
                : "Install ArthaX to your home screen or desktop for fullscreen view, offline access, and faster navigation."}
            </p>
          </div>
        </div>

        {isPwaInstalled ? (
          <div className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl border border-emerald-500/25 bg-emerald-500/10 text-emerald-700 dark:text-emerald-400 text-xs font-semibold self-start sm:self-center">
            <CheckCircle2 size={14} />
            <span>App Installed</span>
          </div>
        ) : (
          <Button
            variant="primary"
            size="md"
            loading={installingPwa}
            onClick={onInstall}
            icon={installingPwa ? undefined : <Download size={14} />}
            className="self-start sm:self-center whitespace-nowrap"
          >
            {isIosPwa ? "Add to Home Screen" : "Install App"}
          </Button>
        )}
      </div>

      {!isPwaInstalled && !canPromptNativePwa && (
        <p className="text-[11px] text-[var(--app-fg-muted)] pt-2 border-t border-[var(--app-border-subtle)]">
          Click {isIosPwa ? '"Add to Home Screen"' : '"Install App"'} for step-by-step installation instructions in your browser.
        </p>
      )}
    </Card>
  );
}
