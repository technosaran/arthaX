"use client";

import React, { useCallback, useEffect, useState } from "react";
import {
  Percent,
  Plus,
  Trash2,
  Calculator,
  CalendarClock,
  CheckCircle2,
  Pencil,
  SlidersHorizontal,
} from "lucide-react";
import { Card } from "@/components/ui/Card";
import { EmptyState } from "@/components/ui/EmptyState";
import { CardSkeleton, StatCardSkeleton } from "@/components/ui/Skeleton";
import { useAuth } from "@/context/AuthContext";
import { useToast } from "@/context/ToastContext";
import { extractApiErrorMessage, fetchWithNetworkRetry, readJsonSafe } from "@/utils/apiClient";
import { formatINR } from "@/utils/money";

interface LoanRecord {
  id: string;
  name: string;
  loan_type: string;
  lender: string;
  original_principal: number;
  outstanding_principal: number;
  annual_interest_rate: number;
  rate_type: string;
  tenure_months: number;
  remaining_months: number | null;
  emi_amount: number;
  emi_due_day: number | null;
  status: string;
  linked_account_id: string | null;
  computed_emi?: number;
  remaining_interest_estimate?: number;
  remaining_total_payable?: number;
  amortization_months_remaining?: number;
}

interface LoanSummary {
  totalOutstanding: number;
  unlinkedOutstanding: number;
  totalMonthlyEmi: number;
  activeCount: number;
  weightedAvgRatePct: number;
}

interface AmortizationRow {
  month: number;
  opening_balance: string;
  emi: string;
  prepayment: string;
  principal_paid: string;
  interest_paid: string;
  closing_balance: string;
}

interface SimulationResult {
  monthly_emi: string;
  tenure_months_actual: number;
  total_interest: string;
  total_payment: string;
  baseline_months: number;
  baseline_total_interest: string;
  interest_saved: string;
  months_saved: number;
  schedule?: AmortizationRow[];
}

export default function LoansSection() {
  const { user } = useAuth();
  const { showToast } = useToast();
  const [loans, setLoans] = useState<LoanRecord[]>([]);
  const [summary, setSummary] = useState<LoanSummary>({
    totalOutstanding: 0,
    unlinkedOutstanding: 0,
    totalMonthlyEmi: 0,
    activeCount: 0,
    weightedAvgRatePct: 0,
  });
  const [accounts, setAccounts] = useState<Array<{ id: string; name: string; type: string; classification?: string }>>([]);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);

  // Create/Edit form state
  const [editingId, setEditingId] = useState<string | null>(null);
  const [name, setName] = useState("");
  const [loanType, setLoanType] = useState("HOME");
  const [lender, setLender] = useState("");
  const [origPrincipal, setOrigPrincipal] = useState("");
  const [outstanding, setOutstanding] = useState("");
  const [apr, setApr] = useState("8.75");
  const [rateType, setRateType] = useState("FLOATING");
  const [tenureMonths, setTenureMonths] = useState("240");
  const [emiAmount, setEmiAmount] = useState("");
  const [emiDueDay, setEmiDueDay] = useState("5");
  const [linkedAccountId, setLinkedAccountId] = useState("");

  // Interactive Scenario & Amortisation State
  const [selectedLoanId, setSelectedLoanId] = useState<string>("");
  const [extraMonthlyPrepay, setExtraMonthlyPrepay] = useState("0");
  const [lumpSumAmount, setLumpSumAmount] = useState("0");
  const [scenarioRateDelta, setScenarioRateDelta] = useState("0");
  const [simResult, setSimResult] = useState<SimulationResult | null>(null);
  const [simLoading, setSimLoading] = useState(false);
  const [loadWarning, setLoadWarning] = useState<string | null>(null);

  const loadData = useCallback(async () => {
    if (!user) return;
    setLoading(true);
    setLoadWarning(null);
    try {
      const [loansResp, accResp] = await Promise.all([
        fetchWithNetworkRetry("/api/v1/loans"),
        fetchWithNetworkRetry("/api/v1/accounts"),
      ]);
      const loansJson = await readJsonSafe<{
        success?: boolean;
        error?: { message?: string; code?: string };
        data?: { loans: LoanRecord[]; summary: LoanSummary };
      }>(loansResp);
      const accRes = accResp.ok
        ? await readJsonSafe<{ data?: Array<{ id: string; name: string; type: string; classification?: string }> }>(accResp)
        : null;
      if (!loansResp.ok || !loansJson?.success) {
        setLoadWarning(
          loansJson?.error?.message ||
            "Loans data could not be loaded (check if pending database migrations are applied)."
        );
      } else {
        const loadedLoans = loansJson?.data?.loans || [];
        setLoans(loadedLoans);
        if (loansJson?.data?.summary) setSummary(loansJson.data.summary);
        setSelectedLoanId((prev) => prev || loadedLoans[0]?.id || "");
      }
      if (Array.isArray(accRes?.data)) setAccounts(accRes.data);
    } finally {
      setLoading(false);
    }
  }, [user]);

  useEffect(() => {
    const t = setTimeout(() => {
      void loadData();
    }, 0);
    return () => clearTimeout(t);
  }, [loadData]);

  const selectedLoan = loans.find((l) => l.id === selectedLoanId) || loans[0] || null;

  const runAmortizationSimulation = useCallback(async () => {
    if (!selectedLoan || Number(selectedLoan.outstanding_principal) <= 0) {
      setSimResult(null);
      return;
    }
    setSimLoading(true);
    try {
      const effectiveRate = Math.max(
        0,
        Number(selectedLoan.annual_interest_rate) + (Number(scenarioRateDelta) || 0)
      );
      const lumpAmt = Math.max(0, Number(lumpSumAmount) || 0);
      const res = await fetchWithNetworkRetry("/api/v1/calculations/debt", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          mode: "amortization",
          principal: Number(selectedLoan.outstanding_principal),
          apr_pct: effectiveRate,
          tenure_months: Math.max(1, Number(selectedLoan.remaining_months || selectedLoan.tenure_months || 12)),
          emi: Number(selectedLoan.emi_amount) > 0 ? Number(selectedLoan.emi_amount) : undefined,
          extra_monthly_prepayment: Math.max(0, Number(extraMonthlyPrepay) || 0),
          ...(lumpAmt > 0 ? { lump_sum_prepayments: [{ month: 3, amount: lumpAmt }] } : {}),
          include_schedule: true,
        }),
      });
      const json = await readJsonSafe<{ success?: boolean; monthly_emi?: string } & SimulationResult>(res);
      if (res.ok && json?.monthly_emi) {
        setSimResult(json);
      }
    } finally {
      setSimLoading(false);
    }
  }, [selectedLoan, extraMonthlyPrepay, lumpSumAmount, scenarioRateDelta]);

  useEffect(() => {
    const t = setTimeout(() => {
      void runAmortizationSimulation();
    }, 0);
    return () => clearTimeout(t);
  }, [runAmortizationSimulation]);

  const resetForm = () => {
    setEditingId(null);
    setName("");
    setLoanType("HOME");
    setLender("");
    setOrigPrincipal("");
    setOutstanding("");
    setApr("8.75");
    setRateType("FLOATING");
    setTenureMonths("240");
    setEmiAmount("");
    setEmiDueDay("5");
    setLinkedAccountId("");
  };

  const handleSaveLoan = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!name.trim() || !origPrincipal) return;
    setSaving(true);
    try {
      const payload = {
        ...(editingId ? { id: editingId } : {}),
        name: name.trim(),
        loan_type: loanType,
        lender: lender.trim(),
        original_principal: Number(origPrincipal),
        outstanding_principal: Number(outstanding || origPrincipal),
        annual_interest_rate: Number(apr || 0),
        rate_type: rateType,
        tenure_months: Math.max(1, parseInt(tenureMonths, 10) || 12),
        emi_amount: Number(emiAmount || 0),
        emi_due_day: emiDueDay ? Math.min(31, Math.max(1, parseInt(emiDueDay, 10) || 5)) : null,
        linked_account_id: linkedAccountId || null,
      };
      const res = await fetchWithNetworkRetry("/api/v1/loans", {
        method: editingId ? "PATCH" : "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      if (!res.ok) {
        const err = await readJsonSafe(res);
        showToast("Loan Save Failed", extractApiErrorMessage(err, "Could not save loan record."), "error");
        return;
      }
      showToast(editingId ? "Loan Updated" : "Loan Added", `${name.trim()} saved.`, "success");
      resetForm();
      await loadData();
    } finally {
      setSaving(false);
    }
  };

  const startEdit = (loan: LoanRecord) => {
    setEditingId(loan.id);
    setName(loan.name);
    setLoanType(loan.loan_type);
    setLender(loan.lender || "");
    setOrigPrincipal(String(loan.original_principal));
    setOutstanding(String(loan.outstanding_principal));
    setApr(String(loan.annual_interest_rate));
    setRateType(loan.rate_type || "FLOATING");
    setTenureMonths(String(loan.remaining_months || loan.tenure_months || 12));
    setEmiAmount(String(loan.emi_amount || ""));
    setEmiDueDay(loan.emi_due_day ? String(loan.emi_due_day) : "");
    setLinkedAccountId(loan.linked_account_id || "");
  };

  const handleDelete = async (id: string) => {
    const res = await fetchWithNetworkRetry(`/api/v1/loans?id=${encodeURIComponent(id)}`, {
      method: "DELETE",
    });
    if (!res.ok) {
      const err = await readJsonSafe(res);
      showToast("Delete Failed", extractApiErrorMessage(err, "Could not delete loan record."), "error");
      return;
    }
    showToast("Loan Removed", "Loan record deleted.", "info");
    await loadData();
  };

  return (
    <div className="h-full overflow-y-auto p-4 sm:p-6 lg:p-8 space-y-6">
      <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
        <div>
          <h1 className="text-xl sm:text-2xl font-bold text-[var(--app-fg)] flex items-center gap-2.5">
            <Percent className="text-emerald-400" size={22} />
            Loans &amp; Amortisation Intelligence
          </h1>
          <p className="text-xs text-[var(--app-muted)] mt-1">
            Track EMIs, remaining principal, prepayment interest savings, and floating-rate sensitivity using deterministic debt amortisation.
          </p>
        </div>
      </div>

      {loadWarning && (
        <div className="p-3.5 rounded-xl border border-amber-500/30 bg-amber-500/10 text-xs text-amber-300">
          {loadWarning}
        </div>
      )}

      {/* Summary KPIs */}
      {loading ? (
        <div aria-busy="true" className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3.5">
          <StatCardSkeleton />
          <StatCardSkeleton />
          <StatCardSkeleton />
          <StatCardSkeleton />
        </div>
      ) : (
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3.5">
        <Card className="p-4">
          <div className="text-[11px] uppercase tracking-wider text-[var(--app-muted)]">Total Outstanding Debt</div>
          <div className="text-xl font-bold text-rose-400 font-mono mt-1">{formatINR(summary.totalOutstanding)}</div>
          <div className="text-[11px] text-[var(--app-muted)] mt-0.5">{summary.activeCount} active loan(s)</div>
        </Card>
        <Card className="p-4">
          <div className="text-[11px] uppercase tracking-wider text-[var(--app-muted)]">Monthly EMI Commitment</div>
          <div className="text-xl font-bold text-[var(--app-fg)] font-mono mt-1">{formatINR(summary.totalMonthlyEmi)}</div>
          <div className="text-[11px] text-[var(--app-muted)] mt-0.5">Feeds DTI &amp; Financial Calendar</div>
        </Card>
        <Card className="p-4">
          <div className="text-[11px] uppercase tracking-wider text-[var(--app-muted)]">Weighted Avg Interest</div>
          <div className="text-xl font-bold text-amber-400 font-mono mt-1">{summary.weightedAvgRatePct.toFixed(2)}%</div>
          <div className="text-[11px] text-[var(--app-muted)] mt-0.5">Annual nominal APR</div>
        </Card>
        <Card className="p-4">
          <div className="text-[11px] uppercase tracking-wider text-[var(--app-muted)]">Net Worth Anti-Double-Count</div>
          <div className="text-xl font-bold text-emerald-400 font-mono mt-1">{formatINR(summary.unlinkedOutstanding)}</div>
          <div className="text-[11px] text-[var(--app-muted)] mt-0.5">Unlinked liabilities added to net worth</div>
        </Card>
        </div>
      )}

      {/* Add / Edit Loan Form */}
      <Card className="p-5">
        <div className="flex items-center justify-between mb-3">
          <h2 className="text-sm font-bold text-[var(--app-fg)]">
            {editingId ? "Edit Loan Record" : "Add Loan / Liability"}
          </h2>
          {editingId && (
            <button type="button" onClick={resetForm} className="text-xs text-[var(--app-muted)] hover:underline cursor-pointer">
              Cancel Edit
            </button>
          )}
        </div>
        <form onSubmit={handleSaveLoan} className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">
          <input
            required
            placeholder="Loan Name (e.g. HDFC Home Loan)"
            value={name}
            onChange={(e) => setName(e.target.value)}
            className="px-3 py-2 rounded-xl border border-[var(--app-border)] bg-[var(--app-bg)] text-xs"
          />
          <select
            value={loanType}
            onChange={(e) => setLoanType(e.target.value)}
            className="px-3 py-2 rounded-xl border border-[var(--app-border)] bg-[var(--app-bg)] text-xs"
          >
            <option value="HOME">Home Loan</option>
            <option value="VEHICLE">Vehicle Loan</option>
            <option value="PERSONAL">Personal Loan</option>
            <option value="EDUCATION">Education Loan</option>
            <option value="BUSINESS">Business Loan</option>
            <option value="OTHER">Other Loan</option>
          </select>
          <input
            placeholder="Lender (e.g. HDFC, SBI)"
            value={lender}
            onChange={(e) => setLender(e.target.value)}
            className="px-3 py-2 rounded-xl border border-[var(--app-border)] bg-[var(--app-bg)] text-xs"
          />
          <select
            value={rateType}
            onChange={(e) => setRateType(e.target.value)}
            className="px-3 py-2 rounded-xl border border-[var(--app-border)] bg-[var(--app-bg)] text-xs"
          >
            <option value="FLOATING">Floating Rate</option>
            <option value="FIXED">Fixed Rate</option>
          </select>

          <input
            type="number"
            min={0}
            step="any"
            required
            placeholder="Original Principal (₹)"
            value={origPrincipal}
            onChange={(e) => setOrigPrincipal(e.target.value)}
            className="px-3 py-2 rounded-xl border border-[var(--app-border)] bg-[var(--app-bg)] text-xs font-mono"
          />
          <input
            type="number"
            min={0}
            step="any"
            placeholder="Outstanding Principal (₹)"
            value={outstanding}
            onChange={(e) => setOutstanding(e.target.value)}
            className="px-3 py-2 rounded-xl border border-[var(--app-border)] bg-[var(--app-bg)] text-xs font-mono"
          />
          <input
            type="number"
            min={0}
            max={100}
            step="0.01"
            required
            placeholder="Interest Rate (% p.a.)"
            value={apr}
            onChange={(e) => setApr(e.target.value)}
            className="px-3 py-2 rounded-xl border border-[var(--app-border)] bg-[var(--app-bg)] text-xs font-mono"
          />
          <input
            type="number"
            min={1}
            max={600}
            required
            placeholder="Remaining Tenure (Months)"
            value={tenureMonths}
            onChange={(e) => setTenureMonths(e.target.value)}
            className="px-3 py-2 rounded-xl border border-[var(--app-border)] bg-[var(--app-bg)] text-xs font-mono"
          />

          <input
            type="number"
            min={0}
            step="any"
            placeholder="Monthly EMI (auto if empty)"
            value={emiAmount}
            onChange={(e) => setEmiAmount(e.target.value)}
            className="px-3 py-2 rounded-xl border border-[var(--app-border)] bg-[var(--app-bg)] text-xs font-mono"
          />
          <input
            type="number"
            min={1}
            max={31}
            placeholder="EMI Due Day (1-31)"
            value={emiDueDay}
            onChange={(e) => setEmiDueDay(e.target.value)}
            className="px-3 py-2 rounded-xl border border-[var(--app-border)] bg-[var(--app-bg)] text-xs font-mono"
          />
          <select
            value={linkedAccountId}
            onChange={(e) => setLinkedAccountId(e.target.value)}
            className="px-3 py-2 rounded-xl border border-[var(--app-border)] bg-[var(--app-bg)] text-xs"
          >
            <option value="">No Linked Liability Account (Track Independently)</option>
            {accounts
              .filter((a) => a.classification === "liability" || /loan/i.test(a.type))
              .map((a) => (
                <option key={a.id} value={a.id}>
                  Link to: {a.name} ({a.type})
                </option>
              ))}
          </select>

          <button
            type="submit"
            disabled={saving}
            className="px-4 py-2 rounded-xl bg-emerald-600 hover:bg-emerald-500 text-white font-semibold text-xs flex items-center justify-center gap-1.5 cursor-pointer disabled:opacity-50"
          >
            <Plus size={14} />
            {saving ? "Saving..." : editingId ? "Save Changes" : "Add Loan"}
          </button>
        </form>
      </Card>

      {/* Active Loans List */}
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
        <Card className="p-5 space-y-3">
          <h2 className="text-sm font-bold text-[var(--app-fg)] flex items-center gap-2">
            <CalendarClock size={16} className="text-sky-400" />
            Your Loans ({loans.length})
          </h2>
          {loading ? (
            <CardSkeleton rows={3} />
          ) : loans.length === 0 ? (
            <EmptyState
              compact
              headingLevel="h3"
              icon={<CalendarClock size={26} className="text-sky-400" />}
              title="No Loans Recorded"
              description="Add a loan above to generate deterministic amortisation schedules, prepayment savings, and rate stress tests."
            />
          ) : (
            <div className="space-y-2.5">
              {loans.map((loan) => {
                const paidPct =
                  loan.original_principal > 0
                    ? Math.max(
                        0,
                        Math.min(
                          100,
                          ((loan.original_principal - loan.outstanding_principal) / loan.original_principal) * 100
                        )
                      )
                    : 0;
                const isSelected = selectedLoan?.id === loan.id;
                return (
                  <div
                    key={loan.id}
                    role="button"
                    tabIndex={0}
                    aria-pressed={isSelected}
                    onClick={() => setSelectedLoanId(loan.id)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter" || e.key === " ") {
                        e.preventDefault();
                        setSelectedLoanId(loan.id);
                      }
                    }}
                    className={`p-3.5 rounded-xl border transition-all cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-emerald-400/70 ${
                      isSelected
                        ? "border-emerald-500/60 bg-emerald-500/5"
                        : "border-[var(--app-border)] hover:bg-[var(--app-card-hover)]"
                    }`}
                  >
                    <div className="flex items-start justify-between gap-2">
                      <div>
                        <div className="font-bold text-xs text-[var(--app-fg)] flex items-center gap-2">
                          {loan.name}
                          <span className="px-1.5 py-0.5 text-[10px] rounded bg-[var(--app-card-subtle)] text-[var(--app-muted)]">
                            {loan.loan_type}
                          </span>
                        </div>
                        <div className="text-[11px] text-[var(--app-muted)] mt-0.5">
                          {loan.lender ? `${loan.lender} · ` : ""}
                          {loan.annual_interest_rate}% ({loan.rate_type}) · EMI{" "}
                          <span className="font-mono text-[var(--app-fg)]">
                            {formatINR(loan.emi_amount || loan.computed_emi || 0)}
                          </span>
                        </div>
                      </div>
                      <div className="flex items-center gap-1">
                        <button
                          type="button"
                          aria-label={`Edit ${loan.name}`}
                          onClick={(e) => {
                            e.stopPropagation();
                            startEdit(loan);
                          }}
                          className="p-1.5 rounded-lg text-[var(--app-muted)] hover:text-[var(--app-fg)] cursor-pointer"
                        >
                          <Pencil size={13} />
                        </button>
                        <button
                          type="button"
                          aria-label={`Delete ${loan.name}`}
                          onClick={(e) => {
                            e.stopPropagation();
                            void handleDelete(loan.id);
                          }}
                          className="p-1.5 rounded-lg text-rose-400 hover:bg-rose-500/10 cursor-pointer"
                        >
                          <Trash2 size={13} />
                        </button>
                      </div>
                    </div>
                    <div className="mt-2.5 flex items-center justify-between text-[11px]">
                      <span className="font-mono font-bold text-rose-400">
                        Outstanding: {formatINR(loan.outstanding_principal)}
                      </span>
                      <span className="text-[var(--app-muted)]">{paidPct.toFixed(1)}% repaid</span>
                    </div>
                    <div className="w-full h-1.5 rounded-full bg-[var(--app-border)] mt-1 overflow-hidden">
                      <div
                        className="h-full bg-emerald-500 rounded-full"
                        style={{ width: `${paidPct}%` }}
                      />
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </Card>

        {/* Prepayment & Rate Scenario Simulator */}
        <Card className="p-5 space-y-4">
          <div className="flex items-center justify-between">
            <h2 className="text-sm font-bold text-[var(--app-fg)] flex items-center gap-2">
              <SlidersHorizontal size={16} className="text-emerald-400" />
              Prepayment &amp; Rate Scenario Simulator
            </h2>
            {selectedLoan && (
              <span className="text-[11px] font-semibold text-emerald-400">{selectedLoan.name}</span>
            )}
          </div>

          {!selectedLoan ? (
            loading ? (
              <CardSkeleton rows={4} />
            ) : (
              <EmptyState
                compact
                headingLevel="h3"
                icon={<SlidersHorizontal size={24} className="text-emerald-400" />}
                title="No Loan Selected"
                description="Select a loan on the left to inspect its amortisation schedule and prepayment impact."
              />
            )
          ) : (
            <>
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5">
                <label className="block text-[11px] text-[var(--app-muted)]">
                  Extra Monthly Prepayment (₹)
                  <input
                    type="number"
                    min={0}
                    value={extraMonthlyPrepay}
                    onChange={(e) => setExtraMonthlyPrepay(e.target.value)}
                    className="mt-1 w-full px-2.5 py-1.5 rounded-lg border border-[var(--app-border)] bg-[var(--app-bg)] text-xs font-mono text-[var(--app-fg)]"
                  />
                </label>
                <label className="block text-[11px] text-[var(--app-muted)]">
                  Lump-Sum Prepay (Month 3, ₹)
                  <input
                    type="number"
                    min={0}
                    value={lumpSumAmount}
                    onChange={(e) => setLumpSumAmount(e.target.value)}
                    className="mt-1 w-full px-2.5 py-1.5 rounded-lg border border-[var(--app-border)] bg-[var(--app-bg)] text-xs font-mono text-[var(--app-fg)]"
                  />
                </label>
                <label className="block text-[11px] text-[var(--app-muted)]">
                  Rate Change Stress (% delta)
                  <input
                    type="number"
                    step="0.25"
                    min={-5}
                    max={10}
                    value={scenarioRateDelta}
                    onChange={(e) => setScenarioRateDelta(e.target.value)}
                    className="mt-1 w-full px-2.5 py-1.5 rounded-lg border border-[var(--app-border)] bg-[var(--app-bg)] text-xs font-mono text-[var(--app-fg)]"
                  />
                </label>
              </div>

              {simLoading ? (
                <div className="text-xs text-[var(--app-muted)] py-4">Computing deterministic schedule...</div>
              ) : simResult ? (
                <div className="space-y-3">
                  <div className="grid grid-cols-2 sm:grid-cols-4 gap-2.5">
                    <div className="p-2.5 rounded-xl bg-[var(--app-card-subtle)] border border-[var(--app-border)]">
                      <div className="text-[10px] text-[var(--app-muted)]">Simulated EMI</div>
                      <div className="text-xs font-bold font-mono">{formatINR(Number(simResult.monthly_emi))}</div>
                    </div>
                    <div className="p-2.5 rounded-xl bg-[var(--app-card-subtle)] border border-[var(--app-border)]">
                      <div className="text-[10px] text-[var(--app-muted)]">Months to Closure</div>
                      <div className="text-xs font-bold font-mono">{simResult.tenure_months_actual} mo</div>
                    </div>
                    <div className="p-2.5 rounded-xl bg-emerald-500/10 border border-emerald-500/30">
                      <div className="text-[10px] text-emerald-300">Interest Saved</div>
                      <div className="text-xs font-bold font-mono text-emerald-400">
                        {formatINR(Number(simResult.interest_saved))}
                      </div>
                    </div>
                    <div className="p-2.5 rounded-xl bg-emerald-500/10 border border-emerald-500/30">
                      <div className="text-[10px] text-emerald-300">Tenure Saved</div>
                      <div className="text-xs font-bold font-mono text-emerald-400">
                        {simResult.months_saved} months
                      </div>
                    </div>
                  </div>

                  {Array.isArray(simResult.schedule) && simResult.schedule.length > 0 && (
                    <div className="max-h-60 overflow-y-auto rounded-xl border border-[var(--app-border)]">
                      <table className="w-full text-[11px]">
                        <thead className="bg-[var(--app-card-subtle)] text-[var(--app-muted)] sticky top-0">
                          <tr>
                            <th className="py-2 px-2.5 text-left">Mo</th>
                            <th className="py-2 px-2.5 text-right">Opening</th>
                            <th className="py-2 px-2.5 text-right">Principal</th>
                            <th className="py-2 px-2.5 text-right">Interest</th>
                            <th className="py-2 px-2.5 text-right">Closing</th>
                          </tr>
                        </thead>
                        <tbody className="divide-y divide-[var(--app-border-subtle)] font-mono">
                          {simResult.schedule.slice(0, 36).map((row) => (
                            <tr key={row.month} className="hover:bg-[var(--app-card-hover)]">
                              <td className="py-1.5 px-2.5">#{row.month}</td>
                              <td className="py-1.5 px-2.5 text-right">{formatINR(Number(row.opening_balance))}</td>
                              <td className="py-1.5 px-2.5 text-right text-emerald-400">{formatINR(Number(row.principal_paid))}</td>
                              <td className="py-1.5 px-2.5 text-right text-rose-400">{formatINR(Number(row.interest_paid))}</td>
                              <td className="py-1.5 px-2.5 text-right">{formatINR(Number(row.closing_balance))}</td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  )}

                  <div className="text-[10px] text-[var(--app-muted)] flex items-center gap-1.5">
                    <CheckCircle2 size={12} className="text-emerald-400" />
                    Deterministic monthly reducing-balance schedule; actual lender moratorium/reset dates may differ slightly.
                  </div>
                </div>
              ) : (
                <div className="text-xs text-[var(--app-muted)] flex items-center gap-2">
                  <Calculator size={14} /> Run simulation on an active positive-principal loan.
                </div>
              )}
            </>
          )}
        </Card>
      </div>
    </div>
  );
}
