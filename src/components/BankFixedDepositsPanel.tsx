"use client";

import React, { useMemo, useState } from "react";
import {
  Landmark,
  Plus,
  Pencil,
  Trash2,
  RefreshCw,
  CalendarClock,
  AlertCircle,
  Search,
  CheckCircle2,
  Info,
} from "lucide-react";
import { formatINRFlex as formatINR } from "@/utils/money";
import { formatDisplayDate, getLocalDateString } from "@/utils/monthUtils";
import { readJsonSafe, extractApiErrorMessage } from "@/utils/apiClient";
import { getFreshAccessToken } from "@/utils/supabase/client";
import { invalidateAllFinancialCache } from "@/utils/cacheClient";
import { useToast } from "@/context/ToastContext";
import BankLogo from "@/components/BankLogo";
import { Button } from "@/components/ui/Button";
import { Badge } from "@/components/ui/Badge";
import { Modal } from "@/components/ui/Modal";
import { OptionalFormSection } from "@/components/ui/OptionalFormSection";
import { Input } from "@/components/ui/Input";
import { Select } from "@/components/ui/Select";
import { EmptyState } from "@/components/ui/EmptyState";
import { Skeleton } from "@/components/ui/Skeleton";

export interface FixedDepositPrematureEstimate {
  effective_rate_pct: number;
  premature_value: number;
  interest_earned: number;
  full_maturity_value: number;
  penalty_foregone_interest: number;
}

export interface FixedDepositItem {
  id: string;
  user_id?: string;
  bank_name: string;
  deposit_name: string;
  principal_amount: number;
  interest_rate_pct: number;
  compounding_frequency: "MONTHLY" | "QUARTERLY" | "HALF_YEARLY" | "ANNUAL";
  payout_method: "CUMULATIVE" | "MONTHLY_PAYOUT" | "QUARTERLY_PAYOUT" | "ANNUAL_PAYOUT";
  start_date: string;
  maturity_date: string;
  maturity_amount?: number | null;
  premature_penalty_pct: number;
  tds_deducted: number;
  auto_renew: boolean;
  status: "ACTIVE" | "MATURED" | "PREMATURELY_CLOSED";
  linked_account_id?: string | null;
  nominee_name?: string | null;
  nominee_relation?: string | null;
  notes?: string | null;
  created_at?: string;
  updated_at?: string;
  computed_maturity_amount?: number;
  projected_interest_earned?: number;
  periodic_payout_amount?: number;
  compounding_applied?: boolean;
  current_accrued_value?: number;
  days_to_maturity?: number | null;
  premature_withdrawal_estimate?: FixedDepositPrematureEstimate | null;
}

export interface FixedDepositSummary {
  totalPrincipal: number;
  unlinkedPrincipal: number;
  totalAccruedValue: number;
  totalMaturityValue: number;
  activeCount: number;
  maturingWithin60d: number;
}

export interface LinkedAccountOption {
  id: string;
  name: string;
  type: string;
  balance: number;
  last_four?: string | null;
  classification?: "asset" | "liability";
}

interface BankFixedDepositsPanelProps {
  userId?: string | null;
  fixedDeposits: FixedDepositItem[];
  accounts: LinkedAccountOption[];
  loading: boolean;
  errorMsg: string | null;
  isModalOpen: boolean;
  editingFd: FixedDepositItem | null;
  onOpenCreate: () => void;
  onOpenEdit: (fd: FixedDepositItem) => void;
  onCloseModal: () => void;
  onDataChanged: () => Promise<void>;
}

const COMPOUNDING_LABELS: Record<FixedDepositItem["compounding_frequency"], string> = {
  MONTHLY: "Monthly",
  QUARTERLY: "Quarterly",
  HALF_YEARLY: "Half-Yearly",
  ANNUAL: "Annual",
};

const PAYOUT_LABELS: Record<FixedDepositItem["payout_method"], string> = {
  CUMULATIVE: "Cumulative (At Maturity)",
  MONTHLY_PAYOUT: "Monthly Payout",
  QUARTERLY_PAYOUT: "Quarterly Payout",
  ANNUAL_PAYOUT: "Annual Payout",
};

const STATUS_BADGE: Record<
  FixedDepositItem["status"],
  { label: string; variant: "emerald" | "amber" | "neutral" }
> = {
  ACTIVE: { label: "Active", variant: "emerald" },
  MATURED: { label: "Matured", variant: "amber" },
  PREMATURELY_CLOSED: { label: "Closed Early", variant: "neutral" },
};

function addYearsIso(baseIso: string, years: number): string {
  const parsed = new Date(`${baseIso}T00:00:00Z`);
  if (!Number.isFinite(parsed.getTime())) return baseIso;
  parsed.setUTCFullYear(parsed.getUTCFullYear() + years);
  return parsed.toISOString().slice(0, 10);
}

export default function BankFixedDepositsPanel({
  userId,
  fixedDeposits,
  accounts,
  loading,
  errorMsg,
  isModalOpen,
  editingFd,
  onOpenCreate,
  onOpenEdit,
  onCloseModal,
  onDataChanged,
}: BankFixedDepositsPanelProps) {
  const { showToast } = useToast();

  const [statusFilter, setStatusFilter] = useState<"ALL" | FixedDepositItem["status"]>("ACTIVE");
  const [searchQuery, setSearchQuery] = useState("");
  const [sortBy, setSortBy] = useState<"maturity_asc" | "principal_desc" | "rate_desc">("maturity_asc");

  // Delete confirmation state
  const [deleteConfirmFd, setDeleteConfirmFd] = useState<FixedDepositItem | null>(null);
  const [deletingFd, setDeletingFd] = useState(false);

  // Modal form state
  const todayIso = useMemo(() => getLocalDateString(new Date(), "Asia/Kolkata"), []);
  const [savingFd, setSavingFd] = useState(false);
  const [bankName, setBankName] = useState("");
  const [depositName, setDepositName] = useState("");
  const [principalAmount, setPrincipalAmount] = useState("");
  const [interestRate, setInterestRate] = useState("");
  const [compoundingFreq, setCompoundingFreq] =
    useState<FixedDepositItem["compounding_frequency"]>("QUARTERLY");
  const [payoutMethod, setPayoutMethod] =
    useState<FixedDepositItem["payout_method"]>("CUMULATIVE");
  const [startDate, setStartDate] = useState(todayIso);
  const [maturityDate, setMaturityDate] = useState(() => addYearsIso(todayIso, 1));
  const [maturityAmount, setMaturityAmount] = useState("");
  const [prematurePenalty, setPrematurePenalty] = useState("1");
  const [tdsDeducted, setTdsDeducted] = useState("0");
  const [autoRenew, setAutoRenew] = useState(false);
  const [status, setStatus] = useState<FixedDepositItem["status"]>("ACTIVE");
  const [linkedAccountId, setLinkedAccountId] = useState("");
  const [nomineeName, setNomineeName] = useState("");
  const [nomineeRelation, setNomineeRelation] = useState("");
  const [notes, setNotes] = useState("");

  // Sync form fields whenever modal opens or target FD changes
  const [hydratedKey, setHydratedKey] = useState<string>("");
  const modalKey = isModalOpen ? (editingFd ? `edit:${editingFd.id}` : "create") : "closed";
  if (modalKey !== hydratedKey) {
    setHydratedKey(modalKey);
    if (isModalOpen && editingFd) {
      setBankName(editingFd.bank_name || "");
      setDepositName(editingFd.deposit_name || "");
      setPrincipalAmount(String(editingFd.principal_amount ?? ""));
      setInterestRate(String(editingFd.interest_rate_pct ?? ""));
      setCompoundingFreq(editingFd.compounding_frequency || "QUARTERLY");
      setPayoutMethod(editingFd.payout_method || "CUMULATIVE");
      setStartDate(editingFd.start_date || todayIso);
      setMaturityDate(editingFd.maturity_date || addYearsIso(todayIso, 1));
      setMaturityAmount(
        editingFd.maturity_amount !== null && editingFd.maturity_amount !== undefined
          ? String(editingFd.maturity_amount)
          : ""
      );
      setPrematurePenalty(String(editingFd.premature_penalty_pct ?? 1));
      setTdsDeducted(String(editingFd.tds_deducted ?? 0));
      setAutoRenew(Boolean(editingFd.auto_renew));
      setStatus(editingFd.status || "ACTIVE");
      setLinkedAccountId(editingFd.linked_account_id || "");
      setNomineeName(editingFd.nominee_name || "");
      setNomineeRelation(editingFd.nominee_relation || "");
      setNotes(editingFd.notes || "");
    } else if (isModalOpen && !editingFd) {
      setBankName("");
      setDepositName("");
      setPrincipalAmount("");
      setInterestRate("");
      setCompoundingFreq("QUARTERLY");
      setPayoutMethod("CUMULATIVE");
      setStartDate(todayIso);
      setMaturityDate(addYearsIso(todayIso, 1));
      setMaturityAmount("");
      setPrematurePenalty("1");
      setTdsDeducted("0");
      setAutoRenew(false);
      setStatus("ACTIVE");
      setLinkedAccountId("");
      setNomineeName("");
      setNomineeRelation("");
      setNotes("");
    }
  }

  const accountById = useMemo(() => {
    const map = new Map<string, LinkedAccountOption>();
    for (const acc of accounts) {
      map.set(acc.id, acc);
    }
    return map;
  }, [accounts]);

  const linkableAccounts = useMemo(
    () =>
      accounts.filter(
        (acc) =>
          acc.classification !== "liability" &&
          !/credit/i.test(acc.type || "") &&
          !/demat|zerodha/i.test(acc.name || "")
      ),
    [accounts]
  );

  const filteredFds = useMemo(() => {
    return fixedDeposits
      .filter((fd) => {
        if (statusFilter !== "ALL" && fd.status !== statusFilter) return false;
        if (searchQuery.trim()) {
          const q = searchQuery.toLowerCase();
          const bankMatch = fd.bank_name.toLowerCase().includes(q);
          const nameMatch = (fd.deposit_name || "").toLowerCase().includes(q);
          const noteMatch = (fd.notes || "").toLowerCase().includes(q);
          if (!bankMatch && !nameMatch && !noteMatch) return false;
        }
        return true;
      })
      .sort((a, b) => {
        if (sortBy === "principal_desc") {
          return (Number(b.principal_amount) || 0) - (Number(a.principal_amount) || 0);
        }
        if (sortBy === "rate_desc") {
          return (Number(b.interest_rate_pct) || 0) - (Number(a.interest_rate_pct) || 0);
        }
        const mA = Date.parse(a.maturity_date || "");
        const mB = Date.parse(b.maturity_date || "");
        return (Number.isFinite(mA) ? mA : Number.MAX_SAFE_INTEGER) -
          (Number.isFinite(mB) ? mB : Number.MAX_SAFE_INTEGER);
      });
  }, [fixedDeposits, statusFilter, searchQuery, sortBy]);

  const handleSaveFd = async (e: React.FormEvent) => {
    e.preventDefault();
    if (savingFd) return;

    const cleanBank = bankName.trim();
    const principal = Number(principalAmount);
    const rate = Number(interestRate);
    const penalty = prematurePenalty.trim() ? Number(prematurePenalty) : 1;
    const tds = tdsDeducted.trim() ? Number(tdsDeducted) : 0;
    const parsedMaturityAmt = maturityAmount.trim() ? Number(maturityAmount) : null;

    if (!cleanBank) {
      showToast("Bank Required", "Please enter the bank or institution name (e.g. HDFC Bank, SBI).", "warning");
      return;
    }
    if (!Number.isFinite(principal) || principal <= 0) {
      showToast("Invalid Principal", "Principal amount must be greater than ₹0.", "warning");
      return;
    }
    if (!Number.isFinite(rate) || rate < 0 || rate > 50) {
      showToast("Invalid Interest Rate", "Interest rate must be between 0% and 50% p.a.", "warning");
      return;
    }
    if (!startDate || !maturityDate || maturityDate < startDate) {
      showToast("Invalid Dates", "Maturity date cannot be earlier than the start date.", "warning");
      return;
    }
    if (parsedMaturityAmt !== null && (!Number.isFinite(parsedMaturityAmt) || parsedMaturityAmt < 0)) {
      showToast("Invalid Maturity Amount", "Maturity amount must be a valid non-negative number.", "warning");
      return;
    }
    if (!Number.isFinite(penalty) || penalty < 0 || penalty > 10) {
      showToast("Invalid Penalty %", "Premature penalty must be between 0% and 10%.", "warning");
      return;
    }
    if (!Number.isFinite(tds) || tds < 0) {
      showToast("Invalid TDS", "TDS deducted cannot be negative.", "warning");
      return;
    }

    setSavingFd(true);
    try {
      const accessToken = await getFreshAccessToken();
      const headers: Record<string, string> = { "Content-Type": "application/json" };
      if (accessToken) headers["Authorization"] = `Bearer ${accessToken}`;

      const isEdit = Boolean(editingFd);
      if (!isEdit && typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
        headers["Idempotency-Key"] = crypto.randomUUID();
      }

      const payload: Record<string, unknown> = {
        ...(isEdit && editingFd ? { id: editingFd.id } : {}),
        bank_name: cleanBank,
        deposit_name: depositName.trim(),
        principal_amount: principal,
        interest_rate_pct: rate,
        compounding_frequency: compoundingFreq,
        payout_method: payoutMethod,
        start_date: startDate,
        maturity_date: maturityDate,
        premature_penalty_pct: penalty,
        tds_deducted: tds,
        auto_renew: autoRenew,
        status,
        linked_account_id: linkedAccountId || null,
        nominee_name: nomineeName.trim() || null,
        nominee_relation: nomineeRelation.trim() || null,
        notes: notes.trim() || null,
      };

      // Omit maturity_amount when blank so backend Python AFCE computes/recomputes it accurately
      if (parsedMaturityAmt !== null) {
        payload.maturity_amount = parsedMaturityAmt;
      }

      const res = await fetch("/api/v1/fixed-deposits", {
        method: isEdit ? "PATCH" : "POST",
        headers,
        body: JSON.stringify(payload),
      });
      const json = await readJsonSafe(res);
      if (!res.ok) {
        throw new Error(extractApiErrorMessage(json, "Failed to save fixed deposit"));
      }

      showToast(
        isEdit ? "Fixed Deposit Updated" : "Bank FD Added",
        `${cleanBank}${depositName.trim() ? ` · ${depositName.trim()}` : ""} saved.`,
        "success"
      );
      onCloseModal();
      await invalidateAllFinancialCache(userId);
      await onDataChanged();
    } catch (err: unknown) {
      showToast(
        "Save Failed",
        err instanceof Error ? err.message : "Could not save bank fixed deposit",
        "error"
      );
    } finally {
      setSavingFd(false);
    }
  };

  const confirmDeleteFd = async () => {
    if (!deleteConfirmFd || deletingFd) return;
    setDeletingFd(true);
    try {
      const accessToken = await getFreshAccessToken();
      const headers: Record<string, string> = {};
      if (accessToken) headers["Authorization"] = `Bearer ${accessToken}`;

      const res = await fetch(`/api/v1/fixed-deposits?id=${encodeURIComponent(deleteConfirmFd.id)}`, {
        method: "DELETE",
        headers,
      });
      const json = await readJsonSafe(res);
      if (!res.ok) {
        throw new Error(extractApiErrorMessage(json, "Failed to delete fixed deposit"));
      }
      showToast(
        "Fixed Deposit Removed",
        `Removed ${deleteConfirmFd.bank_name}${deleteConfirmFd.deposit_name ? ` (${deleteConfirmFd.deposit_name})` : ""}.`,
        "success"
      );
      setDeleteConfirmFd(null);
      await invalidateAllFinancialCache(userId);
      await onDataChanged();
    } catch (err: unknown) {
      showToast(
        "Delete Failed",
        err instanceof Error ? err.message : "Could not remove fixed deposit",
        "error"
      );
    } finally {
      setDeletingFd(false);
    }
  };

  return (
    <div className="space-y-4">
      {/* Custody Clarification Banner */}
      <div className="rounded-2xl border border-[var(--app-border)] bg-[var(--app-card)] p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
        <div className="flex items-start gap-3">
          <div className="w-8 h-8 rounded-xl bg-sky-500/10 border border-sky-500/20 text-sky-400 flex items-center justify-center shrink-0 mt-0.5">
            <Info size={16} />
          </div>
          <div className="space-y-0.5 text-xs">
            <div className="font-semibold text-[var(--app-fg)]">
              Bank Fixed Deposits live with your bank — not in Zerodha Demat
            </div>
            <p className="text-[11px] text-[var(--app-muted)] leading-relaxed">
              Add FDs held with HDFC, SBI, ICICI, Axis, or any bank below. Leave{" "}
              <span className="font-semibold text-[var(--app-fg)]">Linked Bank Account</span> empty for standalone FDs
              so they are added to your Net Worth; link an account only if that account&apos;s balance already includes the FD.
            </p>
          </div>
        </div>
        <Button
          variant="primary"
          size="sm"
          onClick={onOpenCreate}
          leftIcon={<Plus size={14} />}
          className="text-xs font-semibold shrink-0"
        >
          Add Bank FD
        </Button>
      </div>

      {/* Backend Error Banner (if Python AFCE / DB returns an error) */}
      {errorMsg && (
        <div className="rounded-2xl border border-amber-500/30 bg-amber-500/10 p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <div className="flex items-start gap-2.5 text-xs text-amber-200">
            <AlertCircle size={16} className="text-amber-400 shrink-0 mt-0.5" />
            <span>{errorMsg}</span>
          </div>
          <Button
            variant="outline"
            size="xs"
            onClick={() => void onDataChanged()}
            leftIcon={<RefreshCw size={12} />}
          >
            Retry
          </Button>
        </div>
      )}

      {/* Filter & Search Bar */}
      <div className="flex flex-col md:flex-row items-stretch md:items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-2">
          <select
            aria-label="Filter fixed deposits by status"
            value={statusFilter}
            onChange={(e) => setStatusFilter(e.target.value as "ALL" | FixedDepositItem["status"])}
            className="text-xs px-2.5 py-2 rounded-xl bg-[var(--app-card)] border border-[var(--app-border)] text-[var(--app-fg)] focus:outline-none cursor-pointer"
          >
            <option value="ACTIVE">Active FDs</option>
            <option value="ALL">All Statuses</option>
            <option value="MATURED">Matured</option>
            <option value="PREMATURELY_CLOSED">Prematurely Closed</option>
          </select>

          <select
            aria-label="Sort fixed deposits"
            value={sortBy}
            onChange={(e) =>
              setSortBy(e.target.value as "maturity_asc" | "principal_desc" | "rate_desc")
            }
            className="text-xs px-2.5 py-2 rounded-xl bg-[var(--app-card)] border border-[var(--app-border)] text-[var(--app-fg)] focus:outline-none cursor-pointer"
          >
            <option value="maturity_asc">Maturity: Soonest</option>
            <option value="principal_desc">Principal: High to Low</option>
            <option value="rate_desc">Interest Rate: High to Low</option>
          </select>
        </div>

        <div className="relative w-full md:w-64">
          <Search
            size={13}
            className="absolute left-3 top-1/2 -translate-y-1/2 text-[var(--app-muted)] pointer-events-none"
          />
          <input
            type="text"
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            placeholder="Search bank or FD name..."
            aria-label="Search bank fixed deposits"
            className="w-full h-9 pl-8 pr-3 rounded-xl bg-[var(--app-card)] border border-[var(--app-border)] text-xs text-[var(--app-fg)] placeholder:text-[var(--app-muted)] focus:outline-none focus:ring-2 focus:ring-[var(--app-ring)]"
          />
        </div>
      </div>

      {/* Content */}
      {loading ? (
        <div className="space-y-3">
          <Skeleton className="h-16 w-full rounded-2xl" />
          <Skeleton className="h-16 w-full rounded-2xl" />
        </div>
      ) : filteredFds.length === 0 ? (
        <EmptyState
          icon={<Landmark size={28} className="text-sky-400" />}
          title={
            fixedDeposits.length === 0
              ? "No Bank Fixed Deposits added yet"
              : "No matching Fixed Deposits"
          }
          description={
            fixedDeposits.length === 0
              ? "Bank FDs are custodied at your bank—not in your Zerodha Demat account. Add your bank FDs here to track accrued interest, maturity dates, and TDS."
              : "Try switching the status filter or clearing your search query."
          }
          action={
            searchQuery || statusFilter !== "ACTIVE" ? (
              <Button
                variant="secondary"
                size="sm"
                onClick={() => {
                  setSearchQuery("");
                  setStatusFilter("ACTIVE");
                }}
              >
                Reset Filters
              </Button>
            ) : (
              <Button variant="primary" onClick={onOpenCreate} leftIcon={<Plus size={14} />}>
                Add Bank FD
              </Button>
            )
          }
        />
      ) : (
        <div className="rounded-2xl border border-[var(--app-border)] bg-[var(--app-card)] overflow-hidden shadow-xs">
          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs">
              <thead className="bg-[var(--app-card-elevated)] border-b border-[var(--app-border)] text-[var(--app-muted)] font-semibold uppercase tracking-wider text-[10px]">
                <tr>
                  <th className="py-3 px-4">Bank &amp; Deposit</th>
                  <th className="py-3 px-4">Rate &amp; Payout</th>
                  <th className="py-3 px-4">Term &amp; Maturity</th>
                  <th className="py-3 px-4 text-right">Principal</th>
                  <th className="py-3 px-4 text-right">Accrued Value</th>
                  <th className="py-3 px-4 text-right">Maturity Value</th>
                  <th className="py-3 px-4 text-center">Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[var(--app-border-subtle)]">
                {filteredFds.map((fd) => {
                  const principal = Number(fd.principal_amount) || 0;
                  const accrued = Number(fd.current_accrued_value ?? principal) || principal;
                  const accruedGain = Math.max(0, accrued - principal);
                  const matValue =
                    Number(fd.computed_maturity_amount ?? fd.maturity_amount ?? principal) ||
                    principal;
                  const projectedInterest =
                    Number(fd.projected_interest_earned ?? Math.max(0, matValue - principal)) || 0;
                  const linkedAcc = fd.linked_account_id
                    ? accountById.get(fd.linked_account_id)
                    : undefined;
                  const badgeCfg = STATUS_BADGE[fd.status] || STATUS_BADGE.ACTIVE;
                  const daysLeft = fd.days_to_maturity;
                  const isSoon =
                    fd.status === "ACTIVE" &&
                    typeof daysLeft === "number" &&
                    daysLeft >= 0 &&
                    daysLeft <= 60;

                  return (
                    <tr key={fd.id} className="hover:bg-[var(--app-card-hover)] transition-colors">
                      {/* 1. Bank & Deposit */}
                      <td className="py-3.5 px-4 min-w-[230px]">
                        <div className="flex items-start gap-2.5">
                          <BankLogo
                            name={fd.bank_name}
                            size={28}
                            className="rounded-lg ring-1 ring-[var(--app-border-subtle)] shrink-0 mt-0.5"
                          />
                          <div className="space-y-1 min-w-0">
                            <div className="font-semibold text-[var(--app-fg)] text-xs flex items-center gap-1.5 flex-wrap">
                              <span>{fd.bank_name}</span>
                              {fd.deposit_name && (
                                <span className="text-[var(--app-muted)] font-normal">
                                  · {fd.deposit_name}
                                </span>
                              )}
                              <Badge variant={badgeCfg.variant} size="xs">
                                {badgeCfg.label}
                              </Badge>
                            </div>
                            <div className="flex items-center gap-1.5 flex-wrap">
                              {linkedAcc ? (
                                <span className="text-[10px] font-medium px-1.5 py-0.5 rounded bg-sky-500/10 text-sky-400 border border-sky-500/20">
                                  Linked: {linkedAcc.name}
                                  {linkedAcc.last_four ? ` (••${linkedAcc.last_four})` : ""}
                                </span>
                              ) : (
                                <span className="text-[10px] font-medium px-1.5 py-0.5 rounded bg-emerald-500/10 text-emerald-400 border border-emerald-500/20">
                                  Standalone Bank FD
                                </span>
                              )}
                              {fd.auto_renew && (
                                <span className="text-[10px] px-1.5 py-0.5 rounded bg-[var(--app-card-elevated)] text-[var(--app-muted)] border border-[var(--app-border-subtle)]">
                                  Auto-Renew
                                </span>
                              )}
                              {Number(fd.tds_deducted) > 0 && (
                                <span className="text-[10px] px-1.5 py-0.5 rounded bg-[var(--app-card-elevated)] text-[var(--app-muted)] border border-[var(--app-border-subtle)]">
                                  TDS: {formatINR(Number(fd.tds_deducted))}
                                </span>
                              )}
                            </div>
                          </div>
                        </div>
                      </td>

                      {/* 2. Rate & Payout */}
                      <td className="py-3.5 px-4 whitespace-nowrap">
                        <div className="space-y-0.5">
                          <div className="font-bold text-emerald-400 text-xs">
                            {Number(fd.interest_rate_pct).toFixed(2)}% p.a.
                          </div>
                          <div className="text-[11px] text-[var(--app-muted)]">
                            {PAYOUT_LABELS[fd.payout_method] || fd.payout_method}
                          </div>
                          <div className="text-[10px] text-[var(--app-muted)]">
                            Compounding: {COMPOUNDING_LABELS[fd.compounding_frequency] || fd.compounding_frequency}
                          </div>
                        </div>
                      </td>

                      {/* 3. Term & Maturity */}
                      <td className="py-3.5 px-4 whitespace-nowrap">
                        <div className="space-y-0.5">
                          <div className="font-medium text-[var(--app-fg)] text-xs flex items-center gap-1">
                            <CalendarClock size={12} className={isSoon ? "text-amber-400" : "text-[var(--app-muted)]"} />
                            <span>{formatDisplayDate(fd.maturity_date)}</span>
                          </div>
                          <div className="text-[10px] text-[var(--app-muted)]">
                            Started {formatDisplayDate(fd.start_date)}
                          </div>
                          {typeof daysLeft === "number" && fd.status === "ACTIVE" && (
                            <div
                              className={`text-[10px] font-semibold ${
                                isSoon ? "text-amber-400" : "text-[var(--app-muted)]"
                              }`}
                            >
                              {daysLeft < 0
                                ? `Matured ${Math.abs(daysLeft)}d ago`
                                : daysLeft === 0
                                ? "Matures today"
                                : `${daysLeft} days left`}
                            </div>
                          )}
                        </div>
                      </td>

                      {/* 4. Principal */}
                      <td className="py-3.5 px-4 text-right whitespace-nowrap">
                        <div className="font-semibold text-[var(--app-fg)] text-xs">
                          <span className="privacy-mask">{formatINR(principal)}</span>
                        </div>
                        {Number(fd.periodic_payout_amount) > 0 && (
                          <div className="text-[10px] text-emerald-400">
                            Payout: {formatINR(Number(fd.periodic_payout_amount))}
                          </div>
                        )}
                      </td>

                      {/* 5. Accrued Value */}
                      <td className="py-3.5 px-4 text-right whitespace-nowrap">
                        <div className="font-semibold text-[var(--app-fg)] text-xs">
                          <span className="privacy-mask">{formatINR(accrued)}</span>
                        </div>
                        <div className="text-[10px] text-emerald-400">
                          +{formatINR(accruedGain)} accrued
                        </div>
                      </td>

                      {/* 6. Maturity Value */}
                      <td className="py-3.5 px-4 text-right whitespace-nowrap">
                        <div className="font-bold text-[var(--app-fg)] text-xs">
                          <span className="privacy-mask">{formatINR(matValue)}</span>
                        </div>
                        <div className="text-[10px] text-emerald-400">
                          +{formatINR(projectedInterest)} total int.
                        </div>
                      </td>

                      {/* 7. Actions */}
                      <td className="py-3.5 px-4 text-center whitespace-nowrap">
                        <div className="flex items-center justify-center gap-1">
                          <button
                            type="button"
                            onClick={() => onOpenEdit(fd)}
                            aria-label={`Edit ${fd.bank_name} FD`}
                            className="p-1.5 rounded-lg border border-[var(--app-border)] text-[var(--app-muted)] hover:text-[var(--app-fg)] hover:bg-[var(--app-card-elevated)] transition-colors cursor-pointer"
                            title="Edit Fixed Deposit"
                          >
                            <Pencil size={12} />
                          </button>
                          <button
                            type="button"
                            onClick={() => setDeleteConfirmFd(fd)}
                            aria-label={`Delete ${fd.bank_name} FD`}
                            className="p-1.5 rounded-lg border border-rose-500/20 text-rose-400 hover:bg-rose-500/10 transition-colors cursor-pointer"
                            title="Delete Fixed Deposit"
                          >
                            <Trash2 size={12} />
                          </button>
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* MODAL: ADD / EDIT BANK FIXED DEPOSIT */}
      <Modal
        isOpen={isModalOpen}
        onClose={() => !savingFd && onCloseModal()}
        title={editingFd ? `Edit Bank FD (${editingFd.bank_name})` : "Add Bank Fixed Deposit"}
        description="Track an FD held with your bank. Maturity & accrued interest are calculated automatically."
        size="lg"
        footer={
          <div className="flex items-center justify-end gap-2">
            <Button type="button" variant="outline" size="sm" disabled={savingFd} onClick={onCloseModal}>
              Cancel
            </Button>
            <Button type="submit" form="bank-fd-form" variant="primary" size="sm" loading={savingFd}>
              {editingFd ? "Save Changes" : "Add Bank FD"}
            </Button>
          </div>
        }
      >
        <form id="bank-fd-form" onSubmit={handleSaveFd} className="space-y-3">
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5">
            <Input
              label="Bank / Institution *"
              placeholder="e.g. HDFC Bank, SBI"
              value={bankName}
              onChange={(e) => setBankName(e.target.value)}
              maxLength={160}
              required
            />
            <Input
              label="Deposit Label"
              placeholder="e.g. Emergency FD"
              value={depositName}
              onChange={(e) => setDepositName(e.target.value)}
              maxLength={160}
            />
            <Input
              label="Principal (₹ INR) *"
              type="number"
              step="0.01"
              min="1"
              placeholder="100000"
              value={principalAmount}
              onChange={(e) => setPrincipalAmount(e.target.value)}
              required
            />
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5">
            <Input
              label="Interest Rate (% p.a.) *"
              type="number"
              step="0.01"
              min="0"
              max="50"
              placeholder="7.25"
              value={interestRate}
              onChange={(e) => setInterestRate(e.target.value)}
              required
            />
            <Input
              label="Start Date *"
              type="date"
              value={startDate}
              onChange={(e) => setStartDate(e.target.value)}
              required
            />
            <Input
              label="Maturity Date *"
              type="date"
              value={maturityDate}
              onChange={(e) => setMaturityDate(e.target.value)}
              required
            />
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5">
            <Select
              label="Payout Method"
              value={payoutMethod}
              onChange={(e) => setPayoutMethod(e.target.value as FixedDepositItem["payout_method"])}
              options={[
                { value: "CUMULATIVE", label: "Cumulative (At Maturity)" },
                { value: "MONTHLY_PAYOUT", label: "Monthly Payout" },
                { value: "QUARTERLY_PAYOUT", label: "Quarterly Payout" },
                { value: "ANNUAL_PAYOUT", label: "Annual Payout" },
              ]}
            />
            <Select
              label="Compounding"
              value={compoundingFreq}
              onChange={(e) =>
                setCompoundingFreq(e.target.value as FixedDepositItem["compounding_frequency"])
              }
              options={[
                { value: "QUARTERLY", label: "Quarterly (Standard)" },
                { value: "MONTHLY", label: "Monthly" },
                { value: "HALF_YEARLY", label: "Half-Yearly" },
                { value: "ANNUAL", label: "Annual" },
              ]}
            />
            <Select
              label="Linked Bank Account"
              value={linkedAccountId}
              onChange={(e) => setLinkedAccountId(e.target.value)}
              options={[
                { value: "", label: "Standalone FD (In Net Worth)" },
                ...linkableAccounts.map((acc) => ({
                  value: acc.id,
                  label: `${acc.name}${acc.last_four ? ` (••${acc.last_four})` : ""}`,
                })),
              ]}
            />
          </div>

          <OptionalFormSection
            key={modalKey}
            title="TDS, Penalty, Nominee & Notes (Optional)"
            summary="Status, custom maturity, penalty %, nominee, auto-renew"
            defaultOpen={Boolean(
              editingFd &&
                (editingFd.status !== "ACTIVE" ||
                  Number(editingFd.tds_deducted) > 0 ||
                  Boolean(editingFd.nominee_name) ||
                  Boolean(editingFd.auto_renew) ||
                  Boolean(editingFd.notes))
            )}
          >
            <div className="grid grid-cols-2 sm:grid-cols-4 gap-2.5">
              <Select
                label="Status"
                value={status}
                onChange={(e) => setStatus(e.target.value as FixedDepositItem["status"])}
                options={[
                  { value: "ACTIVE", label: "Active" },
                  { value: "MATURED", label: "Matured" },
                  { value: "PREMATURELY_CLOSED", label: "Closed Early" },
                ]}
              />
              <Input
                label="Maturity Override (₹)"
                type="number"
                step="0.01"
                min="0"
                placeholder="Auto"
                value={maturityAmount}
                onChange={(e) => setMaturityAmount(e.target.value)}
              />
              <Input
                label="Penalty (%)"
                type="number"
                step="0.1"
                min="0"
                max="10"
                value={prematurePenalty}
                onChange={(e) => setPrematurePenalty(e.target.value)}
              />
              <Input
                label="TDS Deducted (₹)"
                type="number"
                step="0.01"
                min="0"
                value={tdsDeducted}
                onChange={(e) => setTdsDeducted(e.target.value)}
              />
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5">
              <Input
                label="Nominee Name"
                placeholder="Optional nominee"
                value={nomineeName}
                onChange={(e) => setNomineeName(e.target.value)}
                maxLength={120}
              />
              <Input
                label="Nominee Relation"
                placeholder="e.g. Spouse, Parent"
                value={nomineeRelation}
                onChange={(e) => setNomineeRelation(e.target.value)}
                maxLength={60}
              />
              <Input
                label="Notes"
                placeholder="Receipt #, sweep-in..."
                value={notes}
                onChange={(e) => setNotes(e.target.value)}
                maxLength={500}
              />
            </div>

            <label className="inline-flex items-center gap-2 text-xs text-[var(--app-fg)] cursor-pointer select-none">
              <input
                type="checkbox"
                checked={autoRenew}
                onChange={(e) => setAutoRenew(e.target.checked)}
                className="rounded border-[var(--app-border)] accent-emerald-500 cursor-pointer"
              />
              <span className="flex items-center gap-1">
                <CheckCircle2 size={13} className="text-emerald-400" />
                Auto-renew principal &amp; interest at maturity
              </span>
            </label>
          </OptionalFormSection>
        </form>
      </Modal>

      {/* MODAL: CONFIRM DELETE FD */}
      <Modal
        isOpen={Boolean(deleteConfirmFd)}
        onClose={() => !deletingFd && setDeleteConfirmFd(null)}
        title="Delete Bank Fixed Deposit"
        size="sm"
      >
        <div className="space-y-4">
          <p className="text-xs text-[var(--app-muted)] leading-relaxed">
            Remove{" "}
            <span className="font-semibold text-[var(--app-fg)]">
              {deleteConfirmFd?.bank_name}
              {deleteConfirmFd?.deposit_name ? ` (${deleteConfirmFd.deposit_name})` : ""}
            </span>{" "}
            worth{" "}
            <span className="font-mono font-semibold text-[var(--app-fg)]">
              {deleteConfirmFd ? formatINR(Number(deleteConfirmFd.principal_amount) || 0) : ""}
            </span>{" "}
            from your fixed deposits?
          </p>
          <div className="flex items-center justify-end gap-2 pt-2 border-t border-[var(--app-border-subtle)]">
            <Button
              type="button"
              variant="ghost"
              size="sm"
              disabled={deletingFd}
              onClick={() => setDeleteConfirmFd(null)}
            >
              Cancel
            </Button>
            <Button
              type="button"
              variant="danger"
              size="sm"
              loading={deletingFd}
              onClick={() => void confirmDeleteFd()}
            >
              Delete FD
            </Button>
          </div>
        </div>
      </Modal>
    </div>
  );
}
