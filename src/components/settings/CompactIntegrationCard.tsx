"use client";

import React, { useState } from "react";
import { ChevronDown } from "lucide-react";
import { Card } from "@/components/ui/Card";

interface CompactIntegrationCardProps {
  icon: React.ReactNode;
  iconClassName?: string;
  title: string;
  subtitle?: string;
  badge?: React.ReactNode;
  quickActions?: React.ReactNode;
  defaultOpen?: boolean;
  children: React.ReactNode;
}

/**
 * Collapsible compact card for Settings > Integrations & Bots so each
 * integration renders as a single dense summary row until expanded.
 */
export function CompactIntegrationCard({
  icon,
  iconClassName = "bg-[var(--app-card-subtle)] text-[var(--app-fg)] border-[var(--app-border-subtle)]",
  title,
  subtitle,
  badge,
  quickActions,
  defaultOpen = false,
  children,
}: CompactIntegrationCardProps) {
  const [open, setOpen] = useState(defaultOpen);

  return (
    <Card className="p-3 sm:p-3.5">
      <div className="flex items-center justify-between gap-2.5 flex-wrap">
        <button
          type="button"
          onClick={() => setOpen((prev) => !prev)}
          aria-expanded={open}
          className="flex items-center gap-2.5 min-w-0 flex-1 text-left cursor-pointer group"
        >
          <div
            className={`w-8 h-8 rounded-lg border flex items-center justify-center shrink-0 ${iconClassName}`}
          >
            {icon}
          </div>
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-2 flex-wrap">
              <h2 className="text-xs sm:text-sm font-bold tracking-tight text-[var(--app-fg)] truncate">
                {title}
              </h2>
              {badge}
            </div>
            {open && subtitle && (
              <p className="text-[11px] text-[var(--app-muted)] truncate mt-0.5">{subtitle}</p>
            )}
          </div>
        </button>

        <div className="flex items-center gap-1.5 shrink-0">
          {quickActions}
          <button
            type="button"
            onClick={() => setOpen((prev) => !prev)}
            aria-label={open ? `Collapse ${title}` : `Expand ${title}`}
            className="p-1.5 rounded-lg text-[var(--app-muted)] hover:text-[var(--app-fg)] hover:bg-[var(--app-card-subtle)] transition-colors cursor-pointer"
          >
            <ChevronDown
              size={14}
              className={`transition-transform duration-150 ${open ? "rotate-180" : ""}`}
            />
          </button>
        </div>
      </div>

      {open && (
        <div className="pt-3 mt-3 border-t border-[var(--app-border-subtle)] space-y-3">
          {children}
        </div>
      )}
    </Card>
  );
}
