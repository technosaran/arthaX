"use client";

import { useMemo, useState } from "react";
import { LayoutGrid, RotateCcw, Eye } from "lucide-react";
import { Card } from "@/components/ui/Card";
import { Button } from "@/components/ui/Button";
import { Badge } from "@/components/ui/Badge";
import { useToast } from "@/context/ToastContext";
import {
  DEFAULT_HIDDEN_SIDEBAR_TABS,
  SIDEBAR_MODULES,
  type SidebarModuleMeta,
  type SidebarSectionKey,
  useHiddenSidebarTabs,
  writeHiddenSidebarTabs,
} from "@/utils/sidebarPreferences";

interface SettingsModulesTabProps {
  userId?: string;
  onPersistHiddenTabs: (hiddenTabs: string[]) => Promise<boolean>;
}

const SECTION_ORDER: SidebarSectionKey[] = [
  "Overview",
  "Cash Flow",
  "Investments",
  "Planning & Tax",
  "Workspace",
];

export function SettingsModulesTab({ userId, onPersistHiddenTabs }: SettingsModulesTabProps) {
  const { showToast } = useToast();
  const { hiddenTabs, hiddenTabSet } = useHiddenSidebarTabs(userId);
  const [saving, setSaving] = useState(false);

  const toggleableModules = useMemo(
    () => SIDEBAR_MODULES.filter((m) => !m.alwaysVisible),
    []
  );

  const groupedModules = useMemo(() => {
    const map = new Map<SidebarSectionKey, SidebarModuleMeta[]>();
    for (const sec of SECTION_ORDER) {
      map.set(sec, []);
    }
    for (const mod of toggleableModules) {
      map.get(mod.section)?.push(mod);
    }
    return SECTION_ORDER.map((section) => ({
      section,
      items: map.get(section) || [],
    })).filter((group) => group.items.length > 0);
  }, [toggleableModules]);

  const visibleCount = useMemo(
    () => toggleableModules.filter((m) => !hiddenTabSet.has(m.id)).length,
    [toggleableModules, hiddenTabSet]
  );

  const persistSidebarPreferences = async (nextHidden: string[], feedbackTitle?: string, feedbackMsg?: string) => {
    const savedLocal = writeHiddenSidebarTabs(nextHidden, userId);
    setSaving(true);
    try {
      const ok = await onPersistHiddenTabs(savedLocal);
      if (!ok) {
        throw new Error("Could not sync navigation preferences to server.");
      }
      if (feedbackTitle && feedbackMsg) {
        showToast(feedbackTitle, feedbackMsg, "success");
      }
    } catch {
      if (feedbackTitle) {
        showToast(
          "Saved Locally",
          "Updated sidebar tabs locally, but cloud sync failed. Will retry next save.",
          "warning"
        );
      }
    } finally {
      setSaving(false);
    }
  };

  const handleToggleModule = (mod: SidebarModuleMeta) => {
    if (mod.alwaysVisible) return;
    const isCurrentlyVisible = !hiddenTabSet.has(mod.id);
    const nextHidden = isCurrentlyVisible
      ? [...hiddenTabs, mod.id]
      : hiddenTabs.filter((id) => id !== mod.id);

    void persistSidebarPreferences(nextHidden);
  };

  const handleResetDefaults = () => {
    void persistSidebarPreferences(
      [...DEFAULT_HIDDEN_SIDEBAR_TABS],
      "Defaults Restored",
      "Rarely used modules (Currency, Futures & Options, Gold & Silver, Calculators, Tax Savings) are hidden."
    );
  };

  const handleShowAll = () => {
    void persistSidebarPreferences(
      [],
      "All Tabs Enabled",
      "Every section tab is now visible in your sidebar and mobile menu."
    );
  };

  return (
    <div className="space-y-6 animate-in fade-in duration-200">
      <Card className="p-6 sm:p-7 space-y-5">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 pb-4 border-b border-[var(--app-border-subtle)]">
          <div className="flex items-start gap-3">
            <div className="w-9 h-9 rounded-xl bg-emerald-500/10 text-emerald-500 border border-emerald-500/20 flex items-center justify-center flex-shrink-0">
              <LayoutGrid size={16} />
            </div>
            <div>
              <div className="flex flex-wrap items-center gap-2">
                <h2 className="text-sm font-bold tracking-tight">Sidebar Navigation &amp; Modules</h2>
                <Badge variant="emerald" size="xs">
                  {visibleCount} / {toggleableModules.length} enabled
                </Badge>
                {saving && (
                  <span className="text-[11px] font-mono text-[var(--app-muted)]">Saving...</span>
                )}
              </div>
              <p className="text-xs text-[var(--app-fg-muted)] mt-1">
                Show or hide optional tabs in the sidebar and mobile menu. Rarely used sections like Currency and Futures &amp; Options are turned off by default.
              </p>
            </div>
          </div>

          <div className="flex items-center gap-2 flex-wrap flex-shrink-0">
            <Button
              variant="outline"
              size="sm"
              icon={<RotateCcw size={13} />}
              onClick={handleResetDefaults}
            >
              Reset Defaults
            </Button>
            <Button
              variant="outline"
              size="sm"
              icon={<Eye size={13} />}
              onClick={handleShowAll}
            >
              Show All
            </Button>
          </div>
        </div>

        <div className="space-y-6">
          {groupedModules.map(({ section, items }) => (
            <div key={section} className="space-y-2.5">
              <div className="flex items-center justify-between">
                <h3 className="text-[11px] font-mono uppercase tracking-wider font-bold text-[var(--app-muted)]">
                  {section}
                </h3>
                <span className="text-[11px] font-mono text-[var(--app-muted)]">
                  {items.filter((m) => !hiddenTabSet.has(m.id)).length}/{items.length} active
                </span>
              </div>

              <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                {items.map((mod) => {
                  const isVisible = !hiddenTabSet.has(mod.id);
                  return (
                    <div
                      key={mod.id}
                      className={`p-3.5 rounded-xl border transition-colors flex items-center justify-between gap-3 ${
                        isVisible
                          ? "border-[var(--app-border)] bg-[var(--app-bg)]"
                          : "border-[var(--app-border-subtle)] bg-[var(--app-card-subtle)] opacity-75"
                      }`}
                    >
                      <div className="min-w-0 flex-1 space-y-1">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="text-xs sm:text-[13px] font-bold text-[var(--app-fg)] truncate">
                            {mod.label}
                          </span>
                          {!mod.defaultVisible && (
                            <Badge variant="outline" size="xs">
                              Optional
                            </Badge>
                          )}
                        </div>
                        <p className="text-[11px] text-[var(--app-fg-muted)] line-clamp-2">
                          {mod.description}
                        </p>
                      </div>

                      <button
                        type="button"
                        role="switch"
                        aria-checked={isVisible}
                        aria-label={`Toggle ${mod.label} in sidebar`}
                        onClick={() => handleToggleModule(mod)}
                        className={`relative inline-flex h-6 w-11 flex-shrink-0 items-center rounded-full border transition-colors fintech-focus cursor-pointer ${
                          isVisible
                            ? "bg-emerald-500 border-emerald-500"
                            : "bg-[var(--app-card)] border-[var(--app-border)]"
                        }`}
                      >
                        <span
                          className={`inline-block h-4 w-4 transform rounded-full bg-white shadow-xs transition-transform ${
                            isVisible ? "translate-x-6" : "translate-x-1"
                          }`}
                        />
                      </button>
                    </div>
                  );
                })}
              </div>
            </div>
          ))}
        </div>
      </Card>
    </div>
  );
}
