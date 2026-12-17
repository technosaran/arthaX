"use client";

import React, { useState, useEffect, useCallback } from "react";
import { Modal } from "@/components/ui/Modal";
import { Button } from "@/components/ui/Button";
import { Input } from "@/components/ui/Input";
import { Select } from "@/components/ui/Select";
import { Badge } from "@/components/ui/Badge";
import { useToast } from "@/context/ToastContext";
import { extractApiErrorMessage, readJsonSafe } from "@/utils/apiClient";
import { Loader2, Plus, Sparkles, Trash2 } from "lucide-react";
import { MASTER_EXPENSE_CATEGORIES } from "@/utils/categoryTaxonomy";

interface ClassificationRule {
  id: string;
  match_field: "NARATION_CONTAINS" | "COUNTERPARTY" | "UPI_VPA" | "REGEX";
  match_pattern: string;
  assigned_category: string;
  assigned_type: "EXPENSE" | "INCOME" | "TRANSFER" | "INVESTMENT" | "REFUND";
}

interface ClassificationRulesModalProps {
  isOpen: boolean;
  onClose: () => void;
  onRulesChanged?: () => void;
}

const CATEGORY_SUGGESTIONS = [
  ...MASTER_EXPENSE_CATEGORIES,
  "Salary",
  "Transfers",
];

export default function ClassificationRulesModal({
  isOpen,
  onClose,
  onRulesChanged,
}: ClassificationRulesModalProps) {
  const { showToast } = useToast();
  const [rules, setRules] = useState<ClassificationRule[]>([]);
  const [loading, setLoading] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [deletingId, setDeletingId] = useState<string | null>(null);

  const [matchField, setMatchField] = useState<"NARATION_CONTAINS" | "COUNTERPARTY" | "UPI_VPA">(
    "NARATION_CONTAINS"
  );
  const [matchPattern, setMatchPattern] = useState("");
  const [assignedCategory, setAssignedCategory] = useState("Food & Dining");
  const [assignedType, setAssignedType] = useState<
    "EXPENSE" | "INCOME" | "TRANSFER" | "INVESTMENT" | "REFUND"
  >("EXPENSE");

  const fetchRules = useCallback(async () => {
    setLoading(true);
    try {
      const res = await fetch("/api/v1/transactions/rules");
      const json = await res.json().catch(() => ({}));
      if (res.ok && json.success) {
        setRules(Array.isArray(json.data) ? json.data : []);
      } else {
        showToast("Load Failed", json?.error?.message || "Could not retrieve classification rules.", "error");
      }
    } catch {
      showToast("Load Failed", "Could not retrieve classification rules.", "error");
    } finally {
      setLoading(false);
    }
  }, [showToast]);

  useEffect(() => {
    if (!isOpen) return;
    const t = setTimeout(() => {
      void fetchRules();
    }, 0);
    return () => clearTimeout(t);
  }, [isOpen, fetchRules]);

  const handleAddRule = async (e: React.FormEvent) => {
    e.preventDefault();
    if (matchPattern.trim().length < 2) {
      showToast("Pattern Too Short", "Provide at least 2 characters to match.", "warning");
      return;
    }

    setSubmitting(true);
    try {
      const res = await fetch("/api/v1/transactions/rules", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          match_field: matchField,
          match_pattern: matchPattern.trim(),
          assigned_category: assignedCategory.trim(),
          assigned_type: assignedType,
        }),
      });
      const json = (await readJsonSafe(res)) as { success?: boolean } | null;
      if (!res.ok || !json?.success) {
        showToast("Rule Save Failed", extractApiErrorMessage(json, "Could not create rule."), "error");
        return;
      }

      setMatchPattern("");
      showToast(
        "Classification Rule Active",
        `Future & past matching statement transactions updated to ${assignedCategory}.`,
        "success"
      );
      await fetchRules();
      onRulesChanged?.();
    } catch {
      showToast("Rule Save Failed", "Network error while creating classification rule.", "error");
    } finally {
      setSubmitting(false);
    }
  };

  const handleDeleteRule = async (rule: ClassificationRule) => {
    setDeletingId(rule.id);
    try {
      const res = await fetch(`/api/v1/transactions/rules?id=${encodeURIComponent(rule.id)}`, {
        method: "DELETE",
      });
      if (res.ok) {
        setRules((prev) => prev.filter((r) => r.id !== rule.id));
        showToast("Rule Removed", `Pattern "${rule.match_pattern}" deleted.`, "info");
        onRulesChanged?.();
      } else {
        const json = await readJsonSafe(res);
        showToast("Delete Failed", extractApiErrorMessage(json, "Could not delete classification rule."), "error");
      }
    } catch {
      showToast("Delete Failed", "Network error while deleting classification rule.", "error");
    } finally {
      setDeletingId(null);
    }
  };

  return (
    <Modal
      isOpen={isOpen}
      onClose={onClose}
      title="Smart Auto-Classification Rules"
      description="Teach the parser how to auto-categorize bank narrations, counterparties, and UPI VPAs."
      size="lg"
    >
      <div className="space-y-4">
        <form
          onSubmit={handleAddRule}
          className="p-3.5 rounded-2xl border border-[var(--app-border-subtle)] bg-[var(--app-card-subtle)] space-y-2.5"
        >
          <div className="text-xs font-bold flex items-center gap-1.5 text-[var(--app-fg)]">
            <Sparkles size={14} className="text-[var(--app-accent)]" />
            <span>Add Classification Override Rule</span>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
            <Select
              label="Match Target"
              value={matchField}
              onChange={(e) =>
                setMatchField(e.target.value as "NARATION_CONTAINS" | "COUNTERPARTY" | "UPI_VPA")
              }
              options={[
                { value: "NARATION_CONTAINS", label: "Narration Contains" },
                { value: "COUNTERPARTY", label: "Counterparty / Payee" },
                { value: "UPI_VPA", label: "UPI VPA (@handle)" },
              ]}
            />
            <Input
              label="Match Text *"
              placeholder={
                matchField === "UPI_VPA" ? "e.g. mom@okicici" : "e.g. ZEPTO or KIRANA"
              }
              value={matchPattern}
              onChange={(e) => setMatchPattern(e.target.value)}
              required
            />
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5 items-end">
            <Select
              label="Assigned Category"
              value={assignedCategory}
              onChange={(e) => setAssignedCategory(e.target.value)}
              options={CATEGORY_SUGGESTIONS.map((c) => ({ value: c, label: c }))}
            />
            <Select
              label="Transaction Type"
              value={assignedType}
              onChange={(e) =>
                setAssignedType(
                  e.target.value as "EXPENSE" | "INCOME" | "TRANSFER" | "INVESTMENT" | "REFUND"
                )
              }
              options={[
                { value: "EXPENSE", label: "Expense" },
                { value: "INCOME", label: "Income" },
                { value: "TRANSFER", label: "Self Transfer" },
                { value: "INVESTMENT", label: "Investment / SIP" },
                { value: "REFUND", label: "Refund / Cashback" },
              ]}
            />
            <Button type="submit" size="sm" variant="primary" loading={submitting} icon={<Plus size={14} />}>
              Save &amp; Apply
            </Button>
          </div>
        </form>

        <div className="space-y-2 max-h-64 overflow-y-auto pr-1">
          {loading ? (
            <div className="py-6 flex items-center justify-center gap-2 text-xs text-[var(--app-muted)]">
              <Loader2 size={15} className="animate-spin" />
              <span>Loading classification rules...</span>
            </div>
          ) : rules.length === 0 ? (
            <div className="py-6 text-center text-xs text-[var(--app-muted)]">
              No custom rules defined yet. Add a pattern above to permanently classify repeating narrations.
            </div>
          ) : (
            rules.map((r) => (
              <div
                key={r.id}
                className="p-3 rounded-xl border border-[var(--app-border-subtle)] bg-[var(--app-card)] flex items-center justify-between gap-3"
              >
                <div className="min-w-0">
                  <div className="flex items-center gap-2 flex-wrap">
                    <span className="font-mono text-xs font-bold text-[var(--app-fg)]">
                      &ldquo;{r.match_pattern}&rdquo;
                    </span>
                    <Badge variant="info" size="xs">
                      {r.match_field === "NARATION_CONTAINS" ? "NARRATION" : r.match_field}
                    </Badge>
                    <Badge variant="success" size="xs">
                      {r.assigned_category}
                    </Badge>
                    <span className="text-[10px] font-mono text-[var(--app-muted)]">{r.assigned_type}</span>
                  </div>
                </div>
                <button
                  type="button"
                  onClick={() => void handleDeleteRule(r)}
                  disabled={deletingId === r.id}
                  aria-label={`Delete classification rule ${r.match_pattern}`}
                  className="w-7 h-7 rounded-lg border border-[var(--app-border-subtle)] flex items-center justify-center hover:bg-rose-500/10 hover:text-rose-400 cursor-pointer shrink-0"
                  title="Delete classification rule"
                >
                  <Trash2 size={13} />
                </button>
              </div>
            ))
          )}
        </div>
      </div>
    </Modal>
  );
}
