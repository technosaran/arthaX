"use client";

import React, { useState, useEffect, useCallback, useMemo } from "react";
import { Modal } from "@/components/ui/Modal";
import { Button } from "@/components/ui/Button";
import { Input } from "@/components/ui/Input";
import { Select } from "@/components/ui/Select";
import { Badge } from "@/components/ui/Badge";
import EntityLogo from "@/components/EntityLogo";
import { useToast } from "@/context/ToastContext";
import { extractApiErrorMessage, readJsonSafe } from "@/utils/apiClient";
import { MASTER_EXPENSE_CATEGORIES } from "@/utils/categoryTaxonomy";
import { formatINRFlex as formatINR } from "@/utils/money";
import { CheckSquare, GitMerge, Loader2, Search, Store, Square, RefreshCw } from "lucide-react";

interface MerchantSummary {
  key: string;
  displayName: string;
  rawTitles: string[];
  count: number;
  totalSpent: number;
  lastDate: string;
  topCategory: string;
  categories: Array<{ category: string; amount: number; count: number }>;
}

interface MerchantsManagerModalProps {
  isOpen: boolean;
  onClose: () => void;
  onMerchantsUpdated?: () => void | Promise<void>;
}

export default function MerchantsManagerModal({
  isOpen,
  onClose,
  onMerchantsUpdated,
}: MerchantsManagerModalProps) {
  const { showToast } = useToast();
  const [merchants, setMerchants] = useState<MerchantSummary[]>([]);
  const [loading, setLoading] = useState(false);
  const [merging, setMerging] = useState(false);
  const [searchQuery, setSearchQuery] = useState("");
  const [selectedKeys, setSelectedKeys] = useState<Set<string>>(new Set());

  // Merge form
  const [targetName, setTargetName] = useState("");
  const [targetCategory, setTargetCategory] = useState<string>(MASTER_EXPENSE_CATEGORIES[0]);
  const [applyCategoryChange, setApplyCategoryChange] = useState(true);
  const [saveRule, setSaveRule] = useState(true);

  const loadMerchants = useCallback(async () => {
    setLoading(true);
    setSelectedKeys(new Set());
    setTargetName("");
    try {
      const res = await fetch("/api/v1/merchants");
      const json = (await readJsonSafe(res)) as { success?: boolean; data?: { merchants?: MerchantSummary[] } } | null;
      if (res.ok && json?.success && Array.isArray(json.data?.merchants)) {
        setMerchants(json.data.merchants);
      } else {
        showToast("Load Failed", extractApiErrorMessage(json, "Could not load merchant directory."), "error");
      }
    } catch {
      showToast("Load Failed", "Could not load merchant directory.", "error");
    } finally {
      setLoading(false);
    }
  }, [showToast]);

  useEffect(() => {
    if (!isOpen) return;
    const t = setTimeout(() => {
      void loadMerchants();
    }, 0);
    return () => clearTimeout(t);
  }, [isOpen, loadMerchants]);

  const filteredMerchants = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    if (!q) return merchants;
    return merchants.filter(
      (m) =>
        m.displayName.toLowerCase().includes(q) ||
        m.topCategory.toLowerCase().includes(q) ||
        m.rawTitles.some((r) => r.toLowerCase().includes(q))
    );
  }, [merchants, searchQuery]);

  const selectedMerchants = useMemo(
    () => merchants.filter((m) => selectedKeys.has(m.key)),
    [merchants, selectedKeys]
  );

  const toggleSelectMerchant = (merchant: MerchantSummary) => {
    setSelectedKeys((prev) => {
      const next = new Set(prev);
      if (next.has(merchant.key)) {
        next.delete(merchant.key);
      } else {
        next.add(merchant.key);
        if (!targetName.trim()) {
          setTargetName(merchant.displayName);
          setTargetCategory(merchant.topCategory);
        }
      }
      return next;
    });
  };

  const handleMergeSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (selectedMerchants.length === 0 || !targetName.trim() || merging) return;

    const sourceNames = Array.from(
      new Set(
        selectedMerchants.flatMap((m) => [m.displayName, ...m.rawTitles]).filter(Boolean)
      )
    );

    setMerging(true);
    try {
      const res = await fetch("/api/v1/merchants", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          sourceMerchants: sourceNames,
          targetName: targetName.trim(),
          ...(applyCategoryChange ? { targetCategory } : {}),
          saveRule: saveRule && applyCategoryChange,
          rulePattern: selectedMerchants[0]?.rawTitles[0] || targetName.trim(),
        }),
      });
      const json = (await readJsonSafe(res)) as { success?: boolean; data?: { updatedCount?: number } } | null;
      if (!res.ok || !json?.success) {
        showToast("Merge Failed", extractApiErrorMessage(json, "Could not merge merchants."), "error");
        return;
      }

      const updatedCount = Number(json.data?.updatedCount || 0);
      showToast(
        "Merchants Unified",
        `Updated ${updatedCount} expense ${updatedCount === 1 ? "entry" : "entries"} to "${targetName.trim()}".`,
        "success"
      );
      setSelectedKeys(new Set());
      setTargetName("");
      await loadMerchants();
      await onMerchantsUpdated?.();
    } catch {
      showToast("Merge Failed", "Failed to unify selected merchants.", "error");
    } finally {
      setMerging(false);
    }
  };

  const totalSpendAll = useMemo(
    () => merchants.reduce((sum, m) => sum + m.totalSpent, 0),
    [merchants]
  );

  return (
    <Modal
      isOpen={isOpen}
      onClose={() => !merging && onClose()}
      title="Merchant Directory & Payee Cleanup"
      size="lg"
    >
      <div className="space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-[var(--app-muted)]">
          <div className="flex items-center gap-2 flex-wrap">
            <Badge variant="emerald" size="xs">
              {merchants.length} Payees
            </Badge>
            <Badge variant="neutral" size="xs">
              {formatINR(totalSpendAll)} Tracked
            </Badge>
          </div>
          <Button
            type="button"
            variant="ghost"
            size="xs"
            icon={<RefreshCw size={12} className={loading ? "animate-spin" : ""} />}
            onClick={() => void loadMerchants()}
            disabled={loading || merging}
          >
            Refresh
          </Button>
        </div>

        <Input
          placeholder="Search merchant, payee variant, or category..."
          value={searchQuery}
          onChange={(e) => setSearchQuery(e.target.value)}
          leftIcon={<Search size={14} />}
        />

        {selectedMerchants.length > 0 && (
          <form
            onSubmit={handleMergeSubmit}
            className="p-3.5 rounded-xl border border-emerald-500/35 bg-emerald-500/5 space-y-3"
          >
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-2 text-xs font-semibold text-emerald-400">
                <GitMerge size={14} />
                <span>
                  Merge / Rename {selectedMerchants.length} selected{" "}
                  {selectedMerchants.length === 1 ? "merchant" : "merchants"}
                </span>
              </div>
              <button
                type="button"
                onClick={() => setSelectedKeys(new Set())}
                className="text-[11px] text-[var(--app-muted)] hover:text-[var(--app-fg)] cursor-pointer"
              >
                Clear selection
              </button>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
              <Input
                label="Unified Merchant Name *"
                placeholder="e.g. Swiggy, Amazon Pay, Reliance Fresh"
                value={targetName}
                onChange={(e) => setTargetName(e.target.value)}
                required
              />

              <Select
                label="Unified Category"
                value={targetCategory}
                onChange={(e) => setTargetCategory(e.target.value)}
                disabled={!applyCategoryChange}
                options={MASTER_EXPENSE_CATEGORIES.map((c) => ({ value: c, label: c }))}
              />
            </div>

            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="flex flex-wrap items-center gap-4 text-[11px] text-[var(--app-muted)]">
                <label className="flex items-center gap-1.5 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={applyCategoryChange}
                    onChange={(e) => setApplyCategoryChange(e.target.checked)}
                    className="rounded accent-emerald-500 cursor-pointer"
                  />
                  <span>Update category on merged rows</span>
                </label>
                {applyCategoryChange && (
                  <label className="flex items-center gap-1.5 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={saveRule}
                      onChange={(e) => setSaveRule(e.target.checked)}
                      className="rounded accent-emerald-500 cursor-pointer"
                    />
                    <span>Save auto-rule for future imports</span>
                  </label>
                )}
              </div>

              <Button
                type="submit"
                variant="primary"
                size="sm"
                loading={merging}
                icon={<GitMerge size={13} />}
              >
                Apply Merge
              </Button>
            </div>
          </form>
        )}

        <div className="max-h-[360px] overflow-y-auto divide-y divide-[var(--app-border-subtle)] rounded-xl border border-[var(--app-border-subtle)] bg-[var(--app-card-subtle)]">
          {loading ? (
            <div className="py-12 flex flex-col items-center justify-center gap-2 text-xs text-[var(--app-muted)]">
              <Loader2 size={18} className="animate-spin text-emerald-400" />
              <span>Aggregating merchant spend...</span>
            </div>
          ) : filteredMerchants.length === 0 ? (
            <div className="py-10 px-4 text-center text-xs text-[var(--app-muted)]">
              <Store size={20} className="mx-auto mb-2 opacity-60" />
              No merchants match your filter.
            </div>
          ) : (
            filteredMerchants.map((merchant) => {
              const isSelected = selectedKeys.has(merchant.key);
              return (
                <div
                  key={merchant.key}
                  role="checkbox"
                  aria-checked={isSelected}
                  tabIndex={0}
                  onClick={() => toggleSelectMerchant(merchant)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" || e.key === " ") {
                      e.preventDefault();
                      toggleSelectMerchant(merchant);
                    }
                  }}
                  className={`px-3.5 py-2.5 flex items-center justify-between gap-3 cursor-pointer transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--app-accent)] ${
                    isSelected
                      ? "bg-emerald-500/10"
                      : "hover:bg-[var(--app-card-hover)]/40"
                  }`}
                >
                  <div className="flex items-center gap-2.5 min-w-0 flex-1">
                    <span className="text-[var(--app-muted)] shrink-0">
                      {isSelected ? (
                        <CheckSquare size={15} className="text-emerald-400" />
                      ) : (
                        <Square size={15} />
                      )}
                    </span>
                    <EntityLogo
                      name={merchant.displayName}
                      category={merchant.topCategory}
                      size={32}
                    />
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-2 flex-wrap">
                        <span className="text-xs font-semibold text-[var(--app-fg)] truncate max-w-[200px]">
                          {merchant.displayName}
                        </span>
                        <Badge variant="neutral" size="xs">
                          {merchant.count} txns
                        </Badge>
                        <span className="text-[10px] text-[var(--app-muted)] truncate">
                          {merchant.topCategory}
                        </span>
                      </div>
                      {merchant.rawTitles.length > 0 &&
                        merchant.rawTitles[0].toLowerCase() !== merchant.displayName.toLowerCase() && (
                          <p className="text-[10px] font-mono text-[var(--app-muted)] truncate opacity-80">
                            Raw: {merchant.rawTitles.slice(0, 2).join(" • ")}
                          </p>
                        )}
                    </div>
                  </div>

                  <div className="text-right shrink-0">
                    <div className="text-xs font-bold font-mono text-rose-400 tabular-nums">
                      {formatINR(merchant.totalSpent)}
                    </div>
                    {merchant.lastDate && (
                      <div className="text-[10px] font-mono text-[var(--app-muted)]">
                        Last {merchant.lastDate}
                      </div>
                    )}
                  </div>
                </div>
              );
            })
          )}
        </div>
      </div>
    </Modal>
  );
}
