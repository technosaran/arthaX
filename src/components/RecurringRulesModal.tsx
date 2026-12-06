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
import { CalendarClock, Loader2, Pause, Play, Plus, Trash2 } from "lucide-react";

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
  const [category, setCategory] = useState(defaultType === "income" ? "Salary" : "Subscriptions & SaaS");
  const [frequency, setFrequency] = useState("monthly");
  const [fromAccountId, setFromAccountId] = useState("");
  const [toAccountId, setToAccountId] = useState("");
  const [nextRunDate, setNextRunDate] = useState(() => getLocalDateString(new Date(), "Asia/Kolkata"));
  const [notes, setNotes] = useState("");

  useEffect(() => {
    setTxType(defaultType);
    setCategory(defaultType === "income" ? "Salary" : defaultType === "transfer" ? "Transfers" : "Subscriptions & SaaS");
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

      setTitle("");
      setAmount("");
      setNotes("");
      showToast("Recurring Rule Created", `"${title.trim()}" scheduled (${frequency}).`, "success");
      await fetchRules();
      onRulesChanged?.();
    } finally {
      setSubmitting(false);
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
      }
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
      }
    } finally {
      setBusyId(null);
    }
  };

  return (
    <Modal
      isOpen={isOpen}
      onClose={onClose}
      title="Recurring Bills, SIPs & Salary Rules"
      description="Automate repeating expenses, salary inflows, and inter-account transfers executed by daily cron."
      size="xl"
    >
      <div className="space-y-4">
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
              onChange={(e) => setTxType(e.target.value as "expense" | "income" | "transfer")}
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
              <Input
                label="Category"
                value={category}
                onChange={(e) => setCategory(e.target.value)}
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
