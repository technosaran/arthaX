"use client";

import React, { useState, useEffect, useCallback } from "react";
import { Modal } from "@/components/ui/Modal";
import { Button } from "@/components/ui/Button";
import { Input } from "@/components/ui/Input";
import { Select } from "@/components/ui/Select";
import { Badge } from "@/components/ui/Badge";
import { useToast } from "@/context/ToastContext";
import { formatINR } from "@/utils/money";
import { getLocalDateString } from "@/utils/monthUtils";
import { BUDGET_CATEGORIES } from "@/utils/budgetUtils";
import { CalendarClock, Loader2, Pause, Play, Plus, Trash2, Zap } from "lucide-react";

interface AccountOption {
  id: string;
  name: string;
  type?: string;
  last_four?: string | null;
}

interface RecurringRule {
  id: string;
  title: string;
  amount: number;
  transaction_type: "expense" | "income" | "transfer";
  category: string;
  from_account_id?: string | null;
  to_account_id?: string | null;
  frequency: string;
  start_date: string;
  next_run_date: string;
  last_run_date?: string | null;
  is_active: boolean;
  notes?: string | null;
  from_account?: { name: string } | null;
  to_account?: { name: string } | null;
}

interface RecurringRulesModalProps {
  isOpen: boolean;
  onClose: () => void;
  accounts: AccountOption[];
  defaultType?: "expense" | "income" | "transfer";
  onRulesChanged?: () => void;
}

const FREQUENCY_OPTIONS = [
  { value: "monthly", label: "Monthly" },
  { value: "weekly", label: "Weekly" },
  { value: "biweekly", label: "Biweekly" },
  { value: "quarterly", label: "Quarterly" },
  { value: "half-yearly", label: "Half-Yearly" },
  { value: "yearly", label: "Yearly" },
  { value: "daily", label: "Daily" },
];

const EXPENSE_CATEGORY_OPTIONS = BUDGET_CATEGORIES.map((c) => ({
  value: c.name,
  label: c.name,
}));

const INCOME_CATEGORY_OPTIONS = [
  "Salary",
  "Freelance",
  "Business",
  "Dividends",
  "Interest",
  "Rental",
  "Capital Gains",
  "Bonus",
  "Crypto & Web3",
  "Other",
].map((c) => ({ value: c, label: c }));

export default function RecurringRulesModal({
  isOpen,
  onClose,
  accounts,
  defaultType = "expense",
  onRulesChanged,
}: RecurringRulesModalProps) {
  const { showToast } = useToast();
  const [rules, setRules] = useState<RecurringRule[]>([]);
  const [loading, setLoading] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);

  const [title, setTitle] = useState("");
  const [amount, setAmount] = useState("");
  const [txType, setTxType] = useState<"expense" | "income" | "transfer">(defaultType);
  const [category, setCategory] = useState(
    defaultType === "income" ? "Salary" : defaultType === "transfer" ? "Transfers" : "Housing & Rent"
  );
  const [frequency, setFrequency] = useState("monthly");
  const [fromAccountId, setFromAccountId] = useState("");
  const [toAccountId, setToAccountId] = useState("");
  const [nextRunDate, setNextRunDate] = useState(() => getLocalDateString(new Date(), "Asia/Kolkata"));
  const [notes, setNotes] = useState("");
  const todayStr = getLocalDateString(new Date(), "Asia/Kolkata");

  useEffect(() => {
    setTxType(defaultType);
    setCategory(defaultType === "income" ? "Salary" : defaultType === "transfer" ? "Transfers" : "Housing & Rent");
  }, [defaultType]);

  const fetchRules = useCallback(async () => {
    setLoading(true);
    try {
      const res = await fetch("/api/v1/recurring");
      const json = await res.json().catch(() => ({}));
      if (res.ok && json.success) {
        setRules(json.data?.rules || []);
      }
    } catch {
      showToast("Sync Error", "Unable to load recurring schedules.", "error");
    } finally {
      setLoading(false);
    }
  }, [showToast]);

  useEffect(() => {
    if (isOpen) {
      void fetchRules();
    }
  }, [isOpen, fetchRules]);

  const handleCreate = async (e: React.FormEvent) => {
    e.preventDefault();
    const num = Number(amount);
    if (!title.trim() || !Number.isFinite(num) || num <= 0) {
      showToast("Invalid Schedule", "Provide a title and amount greater than 0.", "warning");
      return;
    }

    setSubmitting(true);
    try {
      const payload: Record<string, unknown> = {
        title: title.trim(),
        amount: num,
        transaction_type: txType,
        category: txType === "transfer" ? "Transfers" : category.trim() || "Other",
        frequency,
        start_date: nextRunDate,
        next_run_date: nextRunDate,
        notes: notes.trim() || null,
      };
      if (txType === "expense" && fromAccountId) payload.from_account_id = fromAccountId;
      if (txType === "income" && toAccountId) payload.to_account_id = toAccountId;
      if (txType === "transfer") {
        payload.from_account_id = fromAccountId || null;
        payload.to_account_id = toAccountId || null;
      }

      const res = await fetch("/api/v1/recurring", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Idempotency-Key": `rec-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
        },
        body: JSON.stringify(payload),
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok || !json.success) {
        showToast("Create Failed", json?.error?.message || "Could not create recurring schedule.", "error");
        return;
      }

      const createdCategory = txType === "transfer" ? "Transfers" : category.trim() || "Other & Contingency";
      const executedCount = Number(json.data?.executedCount || 0);
      const nextScheduled = json.data?.rule?.next_run_date || nextRunDate;

      setTitle("");
      setAmount("");
      setNotes("");
      showToast(
        executedCount > 0 ? "Recurring Rule Active & Logged" : "Recurring Rule Created",
        executedCount > 0
          ? `Logged ${executedCount} ${txType} entry under "${createdCategory}". Next run: ${nextScheduled}.`
          : `"${title.trim()}" scheduled (${frequency}) for ${nextScheduled}.`,
        "success"
      );
      await fetchRules();
      onRulesChanged?.();
    } catch {
      showToast("Create Failed", "Network error while creating recurring schedule.", "error");
    } finally {
      setSubmitting(false);
    }
  };

  const handleRunNow = async (rule: RecurringRule) => {
    setBusyId(rule.id);
    try {
      const res = await fetch("/api/v1/recurring", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ id: rule.id, run_now: true }),
      });
      const json = await res.json().catch(() => ({}));
      const executedCount = Number(json.data?.executedCount || 0);
      if (!res.ok) {
        showToast("Execution Failed", json?.error?.message || `Could not run "${rule.title}".`, "error");
      } else if (executedCount > 0) {
        showToast(
          "Recurring Entry Logged",
          `Recorded ${executedCount} entry for "${rule.title}" under ${rule.category}.`,
          "success"
        );
        await fetchRules();
        onRulesChanged?.();
      } else {
        showToast("Up to Date", `"${rule.title}" is scheduled for ${rule.next_run_date}.`, "info");
      }
    } catch {
      showToast("Execution Failed", "Network error while running recurring schedule.", "error");
    } finally {
      setBusyId(null);
    }
  };

  const handleToggleActive = async (rule: RecurringRule) => {
    setBusyId(rule.id);
    try {
      const res = await fetch("/api/v1/recurring", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ id: rule.id, is_active: !rule.is_active }),
      });
      if (res.ok) {
        setRules((prev) =>
          prev.map((r) => (r.id === rule.id ? { ...r, is_active: !r.is_active } : r))
        );
        onRulesChanged?.();
      } else {
        const json = await res.json().catch(() => ({}));
        showToast("Update Failed", json?.error?.message || "Could not update schedule status.", "error");
      }
    } catch {
      showToast("Update Failed", "Network error while updating schedule status.", "error");
    } finally {
      setBusyId(null);
    }
  };

  const handleDelete = async (rule: RecurringRule) => {
    setBusyId(rule.id);
    try {
      const res = await fetch(`/api/v1/recurring?id=${encodeURIComponent(rule.id)}`, {
        method: "DELETE",
      });
      if (res.ok) {
        setRules((prev) => prev.filter((r) => r.id !== rule.id));
        showToast("Schedule Removed", `"${rule.title}" removed.`, "info");
        onRulesChanged?.();
      } else {
        const json = await res.json().catch(() => ({}));
        showToast("Delete Failed", json?.error?.message || "Could not delete recurring schedule.", "error");
      }
    } catch {
      showToast("Delete Failed", "Network error while deleting recurring schedule.", "error");
    } finally {
      setBusyId(null);
    }
  };

  return (
    <Modal
      isOpen={isOpen}
      onClose={onClose}
      title="Recurring Bills, Rent, SIPs & Salary"
      description="Auto-create repeating transactions on their Next Run Date (logs immediately if due today or earlier)."
      size="xl"
    >
      <div className="space-y-4">
        <div className="p-3 rounded-xl border border-sky-500/20 bg-sky-500/5 text-[11px] text-[var(--app-muted)] leading-relaxed">
          <strong className="text-[var(--app-fg)]">When to use Recurring vs Rules:</strong> Use{" "}
          <strong className="text-[var(--app-fg)]">Recurring</strong> to auto-log fixed monthly bills (e.g. Cash/Manual Rent, SIP, Salary) on a schedule. If you already import bank statements or Gmail alerts for rent, use{" "}
          <strong className="text-[var(--app-fg)]">Rules</strong> instead to auto-categorize those imported lines without creating duplicates.
        </div>

        <form
          onSubmit={handleCreate}
          className="p-3.5 rounded-2xl border border-[var(--app-border-subtle)] bg-[var(--app-card-subtle)] space-y-2.5"
        >
          <div className="text-xs font-bold flex items-center gap-1.5 text-[var(--app-fg)]">
            <CalendarClock size={14} className="text-[var(--app-accent)]" />
            <span>Create Automated Schedule</span>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5">
            <Input
              label="Title *"
              placeholder="e.g. Home Rent, SIP, Salary"
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              required
            />
            <Input
              label="Amount (₹ INR) *"
              type="number"
              step="0.01"
              min="1"
              placeholder="0.00"
              value={amount}
              onChange={(e) => setAmount(e.target.value)}
              required
            />
            <Select
              label="Type"
              value={txType}
              onChange={(e) => {
                const next = e.target.value as "expense" | "income" | "transfer";
                setTxType(next);
                setCategory(next === "income" ? "Salary" : next === "transfer" ? "Transfers" : "Housing & Rent");
              }}
              options={[
                { value: "expense", label: "Expense / Bill" },
                { value: "income", label: "Income / Salary" },
                { value: "transfer", label: "Account Transfer" },
              ]}
            />
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5">
            <Select
              label="Frequency"
              value={frequency}
              onChange={(e) => setFrequency(e.target.value)}
              options={FREQUENCY_OPTIONS}
            />
            {txType !== "transfer" ? (
              <Select
                label="Category"
                value={category}
                onChange={(e) => setCategory(e.target.value)}
                options={txType === "income" ? INCOME_CATEGORY_OPTIONS : EXPENSE_CATEGORY_OPTIONS}
              />
            ) : (
              <Select
                label="From Account *"
                value={fromAccountId}
                onChange={(e) => setFromAccountId(e.target.value)}
              >
                <option value="">Select source account</option>
                {accounts.map((a) => (
                  <option key={a.id} value={a.id}>
                    {a.name}
                  </option>
                ))}
              </Select>
            )}
            <Input
              label="Next Run Date *"
              type="date"
              value={nextRunDate}
              onChange={(e) => setNextRunDate(e.target.value)}
              required
            />
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5 items-end">
            {txType === "expense" && (
              <Select
                label="Debit Account"
                value={fromAccountId}
                onChange={(e) => setFromAccountId(e.target.value)}
              >
                <option value="">Cash / Default</option>
                {accounts.map((a) => (
                  <option key={a.id} value={a.id}>
                    {a.name}
                  </option>
                ))}
              </Select>
            )}
            {(txType === "income" || txType === "transfer") && (
              <Select
                label={txType === "transfer" ? "To Account *" : "Credit Account"}
                value={toAccountId}
                onChange={(e) => setToAccountId(e.target.value)}
              >
                <option value="">{txType === "transfer" ? "Select destination account" : "Cash / Default"}</option>
                {accounts.map((a) => (
                  <option key={a.id} value={a.id}>
                    {a.name}
                  </option>
                ))}
              </Select>
            )}

            <div className="flex items-end gap-2">
              <div className="flex-1">
                <Input
                  label="Notes"
                  placeholder="Optional reference note"
                  value={notes}
                  onChange={(e) => setNotes(e.target.value)}
                />
              </div>
              <Button
                type="submit"
                size="sm"
                variant="primary"
                loading={submitting}
                icon={<Plus size={14} />}
              >
                Add Rule
              </Button>
            </div>
          </div>
        </form>

        <div className="space-y-2 max-h-72 overflow-y-auto pr-1">
          {loading ? (
            <div className="py-6 flex items-center justify-center gap-2 text-xs text-[var(--app-muted)]">
              <Loader2 size={15} className="animate-spin" />
              <span>Loading schedules...</span>
            </div>
          ) : rules.length === 0 ? (
            <div className="py-6 text-center text-xs text-[var(--app-muted)]">
              No recurring schedules created yet. Add one above to automate monthly entries.
            </div>
          ) : (
            rules.map((r) => (
              <div
                key={r.id}
                className="p-3 rounded-xl border border-[var(--app-border-subtle)] bg-[var(--app-card)] flex items-center justify-between gap-3"
              >
                <div className="min-w-0">
                  <div className="flex items-center gap-2 flex-wrap">
                    <span className="text-xs font-bold text-[var(--app-fg)] truncate">{r.title}</span>
                    <Badge variant={r.is_active ? "success" : "neutral"} size="xs">
                      {r.is_active ? "ACTIVE" : "PAUSED"}
                    </Badge>
                    <Badge variant="info" size="xs">
                      {r.frequency}
                    </Badge>
                  </div>
                  <div className="text-[11px] text-[var(--app-muted)] mt-0.5 flex flex-wrap gap-x-2">
                    <span>{r.category}</span>
                    <span>•</span>
                    <span>Next: {r.next_run_date}</span>
                    {r.from_account?.name && (
                      <>
                        <span>•</span>
                        <span>From {r.from_account.name}</span>
                      </>
                    )}
                    {r.to_account?.name && (
                      <>
                        <span>•</span>
                        <span>To {r.to_account.name}</span>
                      </>
                    )}
                  </div>
                </div>

                <div className="flex items-center gap-2 shrink-0">
                  <span
                    className={`font-mono text-xs font-bold ${
                      r.transaction_type === "income"
                        ? "text-emerald-400"
                        : r.transaction_type === "expense"
                        ? "text-rose-400"
                        : "text-sky-400"
                    }`}
                  >
                    {r.transaction_type === "income" ? "+" : r.transaction_type === "expense" ? "-" : ""}
                    {formatINR(r.amount)}
                  </span>
                  {r.is_active && r.next_run_date <= todayStr && (
                    <button
                      type="button"
                      onClick={() => void handleRunNow(r)}
                      disabled={busyId === r.id}
                      title="Due now — click to log this entry immediately"
                      className="px-2 h-7 rounded-lg border border-emerald-500/40 bg-emerald-500/10 text-emerald-400 text-[11px] font-semibold flex items-center gap-1 hover:bg-emerald-500/20 cursor-pointer"
                    >
                      <Zap size={12} />
                      <span>Log Now</span>
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() => void handleToggleActive(r)}
                    disabled={busyId === r.id}
                    title={r.is_active ? "Pause rule" : "Resume rule"}
                    className="w-7 h-7 rounded-lg border border-[var(--app-border-subtle)] flex items-center justify-center hover:bg-[var(--app-card-hover)] cursor-pointer"
                  >
                    {r.is_active ? <Pause size={13} /> : <Play size={13} />}
                  </button>
                  <button
                    type="button"
                    onClick={() => void handleDelete(r)}
                    disabled={busyId === r.id}
                    title="Delete rule"
                    className="w-7 h-7 rounded-lg border border-[var(--app-border-subtle)] flex items-center justify-center hover:bg-rose-500/10 hover:text-rose-400 cursor-pointer"
                  >
                    <Trash2 size={13} />
                  </button>
                </div>
              </div>
            ))
          )}
        </div>
      </div>
    </Modal>
  );
}
