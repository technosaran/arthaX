"use client";

import React, { useState } from "react";
import { ChevronDown } from "lucide-react";

interface OptionalFormSectionProps {
  title: string;
  summary?: string;
  defaultOpen?: boolean;
  keepMounted?: boolean;
  children: React.ReactNode;
}

/**
 * Collapsible disclosure section for optional/advanced form fields so primary
 * modal forms fit cleanly on screen without vertical scrolling.
 */
export function OptionalFormSection({
  title,
  summary,
  defaultOpen = false,
  keepMounted = false,
  children,
}: OptionalFormSectionProps) {
  const [open, setOpen] = useState(defaultOpen);

  return (
    <div className="rounded-xl border border-[var(--app-border-subtle)] bg-[var(--app-card-subtle)] overflow-hidden">
      <button
        type="button"
        onClick={() => setOpen((prev) => !prev)}
        aria-expanded={open}
        className="w-full px-3 py-2 flex items-center justify-between gap-2 text-left text-xs font-semibold text-[var(--app-fg)] hover:bg-[var(--app-card-hover)] transition-colors cursor-pointer"
      >
        <div className="min-w-0 flex items-center gap-2">
          <span>{title}</span>
          {!open && summary && (
            <span className="text-[11px] font-normal text-[var(--app-muted)] truncate">
              · {summary}
            </span>
          )}
        </div>
        <ChevronDown
          size={14}
          className={`text-[var(--app-muted)] shrink-0 transition-transform duration-150 ${
            open ? "rotate-180" : ""
          }`}
        />
      </button>

      {(open || keepMounted) && (
        <div
          className={`px-3 pb-3 pt-2 border-t border-[var(--app-border-subtle)] space-y-2.5 ${
            open ? "block" : "hidden"
          }`}
        >
          {children}
        </div>
      )}
    </div>
  );
}

export default OptionalFormSection;
