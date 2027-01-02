"use client";

import React from "react";

export interface SegmentOption<T extends string> {
  value: T;
  label: React.ReactNode;
  icon?: React.ReactNode;
  ariaLabel?: string;
  title?: string;
}

export interface SegmentedControlProps<T extends string> {
  options: SegmentOption<T>[];
  value: T;
  onChange: (val: T) => void;
  size?: "sm" | "md";
  className?: string;
  ariaLabel?: string;
  wrap?: boolean;
  fullWidth?: boolean;
}

export function SegmentedControl<T extends string>({
  options,
  value,
  onChange,
  size = "md",
  className = "",
  ariaLabel,
  wrap = false,
  fullWidth = false,
}: SegmentedControlProps<T>) {
  const isSm = size === "sm";

  const layoutClass = wrap
    ? "max-w-full flex-wrap gap-1"
    : "max-w-full overflow-x-auto [scrollbar-width:none] [&::-webkit-scrollbar]:hidden";

  return (
    <div
      role="tablist"
      aria-label={ariaLabel}
      className={`${fullWidth ? "flex w-full" : "inline-flex"} ${layoutClass} items-center p-1 rounded-xl border border-[var(--app-border)] select-none ${className}`}
      style={{
        backgroundColor: "var(--app-card-subtle)",
      }}
    >
      {options.map((opt) => {
        const isSelected = opt.value === value;
        return (
          <button
            key={opt.value}
            type="button"
            role="tab"
            aria-selected={isSelected}
            aria-label={opt.ariaLabel}
            title={opt.title}
            onClick={() => onChange(opt.value)}
            className={`${fullWidth ? "flex-1 " : ""}flex items-center justify-center gap-1.5 rounded-lg whitespace-nowrap shrink-0 transition-all duration-150 cursor-pointer font-semibold fintech-focus ${
              isSm
                ? "px-2.5 py-1.5 text-[11px] min-h-8"
                : "px-3.5 py-2 text-xs min-h-10"
            } ${
              isSelected
                ? "bg-[var(--app-card)] text-[var(--app-fg)] shadow-xs border border-[var(--app-border)] font-bold"
                : "border border-transparent text-[var(--app-fg-muted)] hover:text-[var(--app-fg)]"
            }`}
          >
            {opt.icon && <span aria-hidden="true" className="flex-shrink-0">{opt.icon}</span>}
            <span>{opt.label}</span>
          </button>
        );
      })}
    </div>
  );
}

export default SegmentedControl;
