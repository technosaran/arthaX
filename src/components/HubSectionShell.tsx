"use client";

import React, { useMemo, useState } from "react";
import { SegmentedControl } from "@/components/ui/SegmentedControl";

export interface HubSubTabItem {
  id: string;
  label: string;
  icon?: React.ReactNode;
  render: () => React.ReactNode;
}

interface HubSectionShellProps {
  tabs: HubSubTabItem[];
  activeSubTab: string;
  onSelectSubTab: (tabId: string) => void;
  ariaLabel: string;
  rightAction?: React.ReactNode;
}

/**
 * Shared sub-tab container for consolidated sidebar hubs.
 * Preserves mounted sub-tab state across instant switches while lazy-mounting unvisited sub-tabs.
 */
export function HubSectionShell({
  tabs,
  activeSubTab,
  onSelectSubTab,
  ariaLabel,
  rightAction,
}: HubSectionShellProps) {
  const resolvedActive = useMemo(
    () => (tabs.some((t) => t.id === activeSubTab) ? activeSubTab : tabs[0]?.id ?? ""),
    [tabs, activeSubTab]
  );

  const [visited, setVisited] = useState<Record<string, boolean>>(() =>
    resolvedActive ? { [resolvedActive]: true } : {}
  );

  const effectiveVisited = useMemo(
    () => (resolvedActive ? { ...visited, [resolvedActive]: true } : visited),
    [visited, resolvedActive]
  );

  const handleSelect = (nextId: string) => {
    setVisited((prev) => ({ ...prev, [resolvedActive]: true, [nextId]: true }));
    onSelectSubTab(nextId);
  };

  return (
    <div
      className="flex flex-col h-full w-full overflow-hidden"
      style={{ backgroundColor: "var(--app-bg)", color: "var(--app-fg)" }}
    >
      <div
        className="px-4 sm:px-6 md:px-8 py-2.5 border-b border-[var(--app-border)] flex flex-wrap items-center justify-between gap-3 flex-shrink-0"
        style={{ backgroundColor: "var(--app-card-subtle)" }}
      >
        <SegmentedControl
          size="sm"
          ariaLabel={ariaLabel}
          value={resolvedActive}
          onChange={handleSelect}
          options={tabs.map((t) => ({
            value: t.id,
            label: t.label,
            icon: t.icon,
          }))}
        />
        {rightAction && <div className="flex items-center gap-2">{rightAction}</div>}
      </div>

      <div className="flex-1 min-h-0 w-full overflow-hidden relative">
        {tabs.map((tab) => {
          if (!effectiveVisited[tab.id]) return null;
          const isActive = tab.id === resolvedActive;
          return (
            <div
              key={tab.id}
              className={`h-full w-full ${isActive ? "flex flex-col tab-content-enter" : "hidden"}`}
            >
              {tab.render()}
            </div>
          );
        })}
      </div>
    </div>
  );
}
