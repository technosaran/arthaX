"use client";

import { useEffect, useState, useCallback } from "react";
import { Building2, Shield, PiggyBank, Plus, Trash2, AlertTriangle, CheckCircle2 } from "lucide-react";
import { PageHeader } from "@/components/ui/PageHeader";
import { Card } from "@/components/ui/Card";
import { Button } from "@/components/ui/Button";
import { Badge } from "@/components/ui/Badge";
import { EmptyState } from "@/components/ui/EmptyState";
import { useToast } from "@/context/ToastContext";
import { formatINRClean } from "@/utils/money";
import { readJsonSafe } from "@/utils/apiClient";

type WealthTab = "real_estate" | "insurance" | "retirement";

interface PropertyRow {
  id: string;
  name: string;
  property_type: string;
  purchase_cost: number;
  current_valuation: number;
  outstanding_loan: number;
  linked_loan_account_id: string | null;
  monthly_rental_income: number;
  monthly_maintenance_expense: number;
}

interface PolicyRow {
  id: string;
  policy_name: string;
  provider: string;
  policy_type: string;
  coverage_amount: number;
  premium_amount: number;
  premium_frequency: string;
  renewal_date: string | null;
  nominee_name: string | null;
}

interface RetirementRow {
  id: string;
  account_name: string;
  scheme_type: string;
  current_balance: number;
  monthly_contribution: number;
  expected_return_pct: number;
}

interface LoanAccountOption {
  id: string;
  name: string;
  balance: number;
  type: string;
  classification?: string;
}

export default function WealthVaultSection() {
  const { showToast } = useToast();
  const [tab, setTab] = useState<WealthTab>("real_estate");
  const [loading, setLoading] = useState(true);

  const [properties, setProperties] = useState<PropertyRow[]>([]);
  const [policies, setPolicies] = useState<PolicyRow[]>([]);
  const [retirementAccounts, setRetirementAccounts] = useState<RetirementRow[]>([]);
  const [loanAccounts, setLoanAccounts] = useState<LoanAccountOption[]>([]);
  const [summary, setSummary] = useState<Record<string, number>>({});

  // Analytics outputs from Python WealthModulesEngine
  const [insuranceAnalysis, setInsuranceAnalysis] = useState<{
    life_coverage_gap?: number;
    health_coverage_gap?: number;
    recommended_life_coverage?: number;
    recommended_health_coverage?: number;
    policies_missing_nominee?: string[];
  } | null>(null);
  const [retirementAnalysis, setRetirementAnalysis] = useState<{
    projected_total_corpus_at_retirement?: number;
    required_corpus?: number;
    shortfall?: number;
    additional_monthly_sip_needed?: number;
    on_track?: boolean;
  } | null>(null);

  // Forms
  const [propName, setPropName] = useState("");
  const [propCost, setPropCost] = useState("");
  const [propVal, setPropVal] = useState("");
  const [propLoan, setPropLoan] = useState("");
  const [propLinkedLoanId, setPropLinkedLoanId] = useState("");
  const [propRent, setPropRent] = useState("");

  const [polName, setPolName] = useState("");
  const [polProvider, setPolProvider] = useState("");
  const [polType, setPolType] = useState<"LIFE" | "TERM" | "HEALTH" | "CRITICAL_ILLNESS">("TERM");
  const [polCover, setPolCover] = useState("");
  const [polPremium, setPolPremium] = useState("");
  const [polRenewal, setPolRenewal] = useState("");
  const [polNominee, setPolNominee] = useState("");

  const [retName, setRetName] = useState("");
  const [retScheme, setRetScheme] = useState<"EPF" | "PPF" | "NPS" | "VPF">("EPF");
  const [retBal, setRetBal] = useState("");
  const [retContrib, setRetContrib] = useState("");
  const [retRate, setRetRate] = useState("8.25");

  const [currentAge, setCurrentAge] = useState(30);
  const [retirementAge, setRetirementAge] = useState(60);
  const [monthlyRetExpense, setMonthlyRetExpense] = useState(75000);
  const [annualIncomeForHlv, setAnnualIncomeForHlv] = useState(1500000);
  const [saving, setSaving] = useState(false);

  const reloadAll = useCallback(async () => {
    try {
      const [wRes, aRes] = await Promise.all([
        fetch("/api/v1/wealth"),
        fetch("/api/v1/accounts"),
      ]);
      const wJson = (await readJsonSafe(wRes)) as {
        data?: {
          properties?: PropertyRow[];
          policies?: PolicyRow[];
          retirementAccounts?: RetirementRow[];
          summary?: Record<string, number>;
        };
      } | null;
      const aJson = (await readJsonSafe(aRes)) as { data?: LoanAccountOption[] } | null;

      if (wRes.ok && wJson?.data) {
        setProperties(wJson.data.properties || []);
        setPolicies(wJson.data.policies || []);
        setRetirementAccounts(wJson.data.retirementAccounts || []);
        setSummary(wJson.data.summary || {});
      }
      if (aRes.ok && Array.isArray(aJson?.data)) {
        setLoanAccounts(
          aJson.data.filter(
            (a) => a.classification === "liability" || /loan|mortgage/i.test(String(a.type || ""))
          )
        );
      }
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    let active = true;
    const init = async () => {
      await reloadAll();
      if (!active) return;
    };
    void init();
    return () => {
      active = false;
    };
  }, [reloadAll]);

  useEffect(() => {
    let active = true;
    const runAnalytics = async () => {
      try {
        if (tab === "insurance") {
          const res = await fetch("/api/v1/calculations/wealth-modules", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              module: "insurance",
              annual_income: annualIncomeForHlv,
              total_liabilities: summary.totalPropertyLoans || 0,
              dependents_count: 2,
              policies,
            }),
          });
          const json = (await readJsonSafe(res)) as { data?: typeof insuranceAnalysis } | null;
          if (active && res.ok && json?.data) setInsuranceAnalysis(json.data);
        } else if (tab === "retirement") {
          const sumByType = (t: string) =>
            retirementAccounts.filter((r) => r.scheme_type === t).reduce((s, r) => s + Number(r.current_balance || 0), 0);
          const contribByType = (t: string) =>
            retirementAccounts.filter((r) => r.scheme_type === t).reduce((s, r) => s + Number(r.monthly_contribution || 0), 0);
          const res = await fetch("/api/v1/calculations/wealth-modules", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              module: "retirement",
              current_age: currentAge,
              retirement_age: retirementAge,
              epf_balance: sumByType("EPF") + sumByType("VPF"),
              ppf_balance: sumByType("PPF"),
              nps_balance: sumByType("NPS"),
              monthly_epf_contribution: contribByType("EPF") + contribByType("VPF"),
              monthly_ppf_contribution: contribByType("PPF"),
              monthly_nps_contribution: contribByType("NPS"),
              expected_monthly_retirement_expense: monthlyRetExpense,
            }),
          });
          const json = (await readJsonSafe(res)) as { data?: typeof retirementAnalysis } | null;
          if (active && res.ok && json?.data) setRetirementAnalysis(json.data);
        }
      } catch {
        // Non-fatal
      }
    };
    void runAnalytics();
    return () => {
      active = false;
    };
  }, [tab, policies, retirementAccounts, annualIncomeForHlv, currentAge, retirementAge, monthlyRetExpense, summary.totalPropertyLoans]);

  const handleAddProperty = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!propName.trim()) return;
    setSaving(true);
    try {
      const res = await fetch("/api/v1/wealth", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          kind: "real_estate",
          name: propName.trim(),
          purchase_cost: Number(propCost) || 0,
          current_valuation: Number(propVal) || Number(propCost) || 0,
          outstanding_loan: Number(propLoan) || 0,
          linked_loan_account_id: propLinkedLoanId || null,
          monthly_rental_income: Number(propRent) || 0,
        }),
      });
      if (!res.ok) {
        showToast("Failed to save property.", "error");
        return;
      }
      setPropName("");
      setPropCost("");
      setPropVal("");
      setPropLoan("");
      setPropLinkedLoanId("");
      setPropRent("");
      showToast("Property added!", "success");
      await reloadAll();
    } finally {
      setSaving(false);
    }
  };

  const handleAddPolicy = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!polName.trim()) return;
    setSaving(true);
    try {
      const res = await fetch("/api/v1/wealth", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          kind: "insurance",
          policy_name: polName.trim(),
          provider: polProvider.trim(),
          policy_type: polType,
          coverage_amount: Number(polCover) || 0,
          premium_amount: Number(polPremium) || 0,
          renewal_date: polRenewal || null,
          nominee_name: polNominee.trim() || null,
        }),
      });
      if (!res.ok) {
        showToast("Failed to save insurance policy.", "error");
        return;
      }
      setPolName("");
      setPolProvider("");
      setPolCover("");
      setPolPremium("");
      setPolRenewal("");
      setPolNominee("");
      showToast("Insurance policy saved!", "success");
      await reloadAll();
    } finally {
      setSaving(false);
    }
  };

  const handleAddRetirement = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!retName.trim()) return;
    setSaving(true);
    try {
      const res = await fetch("/api/v1/wealth", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          kind: "retirement",
          account_name: retName.trim(),
          scheme_type: retScheme,
          current_balance: Number(retBal) || 0,
          monthly_contribution: Number(retContrib) || 0,
          expected_return_pct: Number(retRate) || 8.25,
        }),
      });
      if (!res.ok) {
        showToast("Failed to save retirement account.", "error");
        return;
      }
      setRetName("");
      setRetBal("");
      setRetContrib("");
      showToast("Retirement account saved!", "success");
      await reloadAll();
    } finally {
      setSaving(false);
    }
  };

  const handleDelete = async (kind: WealthTab, id: string) => {
    const res = await fetch(`/api/v1/wealth?kind=${kind}&id=${id}`, { method: "DELETE" });
    if (res.ok) {
      showToast("Record deleted.", "success");
      await reloadAll();
    }
  };

  return (
    <div
      className="app-section-scroll flex-1 h-full p-4 sm:p-6 md:p-8 overflow-y-auto select-none"
      style={{ backgroundColor: "var(--app-bg)", color: "var(--app-fg)" }}
    >
      <div className="w-full max-w-6xl space-y-6 pb-16">
        <PageHeader
          title="Wealth Vault"
          description="Track Real Estate, Insurance Adequacy, and Retirement Corpus (EPF/PPF/NPS) without double-counting loans."
        />

        {/* Summary Strip */}
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">
          <Card className="p-4 space-y-1">
            <div className="text-[11px] font-mono uppercase text-[var(--app-muted)]">Real Estate Equity</div>
            <div className="text-xl font-extrabold font-mono">{formatINRClean(summary.netRealEstateEquity || 0)}</div>
          </Card>
          <Card className="p-4 space-y-1">
            <div className="text-[11px] font-mono uppercase text-[var(--app-muted)]">Retirement Corpus</div>
            <div className="text-xl font-extrabold font-mono">{formatINRClean(summary.totalRetirementCorpus || 0)}</div>
          </Card>
          <Card className="p-4 space-y-1">
            <div className="text-[11px] font-mono uppercase text-[var(--app-muted)]">Active Life Cover</div>
            <div className="text-xl font-extrabold font-mono">{formatINRClean(summary.lifeCover || 0)}</div>
          </Card>
          <Card className="p-4 space-y-1">
            <div className="text-[11px] font-mono uppercase text-[var(--app-muted)]">Active Health Cover</div>
            <div className="text-xl font-extrabold font-mono">{formatINRClean(summary.healthCover || 0)}</div>
          </Card>
        </div>

        {/* Sub-tabs */}
        <div className="flex flex-wrap gap-2">
          {(
            [
              { id: "real_estate", label: "Real Estate", icon: Building2 },
              { id: "insurance", label: "Insurance", icon: Shield },
              { id: "retirement", label: "Retirement (EPF/PPF/NPS)", icon: PiggyBank },
            ] as const
          ).map((t) => {
            const Icon = t.icon;
            const active = tab === t.id;
            return (
              <button
                key={t.id}
                type="button"
                onClick={() => setTab(t.id)}
                className={`inline-flex items-center gap-2 px-3.5 py-2 rounded-xl border text-xs font-semibold transition-colors cursor-pointer ${
                  active
                    ? "border-emerald-500/40 bg-emerald-500/10 text-emerald-600 dark:text-emerald-400"
                    : "border-[var(--app-border)] text-[var(--app-muted)] hover:text-[var(--app-fg)]"
                }`}
              >
                <Icon size={14} />
                <span>{t.label}</span>
              </button>
            );
          })}
        </div>

        {/* REAL ESTATE */}
        {tab === "real_estate" && (
          <div className="space-y-4">
            <Card className="p-5">
              <form onSubmit={handleAddProperty} className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3">
                <input
                  required
                  placeholder="Property Name (e.g. Whitefield 2BHK)"
                  value={propName}
                  onChange={(e) => setPropName(e.target.value)}
                  className="px-3 py-2 rounded-xl border border-[var(--app-border)] bg-[var(--app-bg)] text-xs"
                />
                <input
                  type="number"
                  min={0}
                  placeholder="Purchase Cost (₹)"
                  value={propCost}
                  onChange={(e) => setPropCost(e.target.value)}
                  className="px-3 py-2 rounded-xl border border-[var(--app-border)] bg-[var(--app-bg)] text-xs font-mono"
                />
                <input
                  type="number"
                  min={0}
                  placeholder="Current Valuation (₹)"
                  value={propVal}
                  onChange={(e) => setPropVal(e.target.value)}
                  className="px-3 py-2 rounded-xl border border-[var(--app-border)] bg-[var(--app-bg)] text-xs font-mono"
                />
                <input
                  type="number"
                  min={0}
                  placeholder="Outstanding Loan (₹)"
                  value={propLoan}
                  onChange={(e) => setPropLoan(e.target.value)}
                  className="px-3 py-2 rounded-xl border border-[var(--app-border)] bg-[var(--app-bg)] text-xs font-mono"
                />
                <select
                  value={propLinkedLoanId}
                  onChange={(e) => setPropLinkedLoanId(e.target.value)}
                  className="px-3 py-2 rounded-xl border border-[var(--app-border)] bg-[var(--app-bg)] text-xs"
                >
                  <option value="">No linked loan account (count loan above)</option>
                  {loanAccounts.map((acc) => (
                    <option key={acc.id} value={acc.id}>
                      Linked: {acc.name} (prevents double-count)
                    </option>
                  ))}
                </select>
                <div className="flex gap-2">
                  <input
                    type="number"
                    min={0}
                    placeholder="Monthly Rent (₹)"
                    value={propRent}
                    onChange={(e) => setPropRent(e.target.value)}
                    className="flex-1 px-3 py-2 rounded-xl border border-[var(--app-border)] bg-[var(--app-bg)] text-xs font-mono"
                  />
                  <Button type="submit" size="sm" variant="primary" loading={saving} icon={<Plus size={14} />}>
                    Add
                  </Button>
                </div>
              </form>
            </Card>

            {!loading && properties.length === 0 ? (
              <EmptyState
                icon={<Building2 size={24} />}
                title="No real estate properties recorded"
                description="Add residential, commercial, or land assets to integrate property equity into net worth."
              />
            ) : (
              <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                {properties.map((p) => (
                  <Card key={p.id} className="p-4 flex items-start justify-between gap-3">
                    <div className="space-y-1">
                      <div className="font-bold text-sm">{p.name}</div>
                      <div className="text-xs font-mono text-[var(--app-muted)]">
                        Valuation: {formatINRClean(p.current_valuation)} · Loan: {formatINRClean(p.outstanding_loan)}
                      </div>
                      <div className="text-xs text-emerald-500 font-mono">
                        Equity: {formatINRClean(p.current_valuation - p.outstanding_loan)}
                        {p.monthly_rental_income > 0 ? ` · Rent: ${formatINRClean(p.monthly_rental_income)}/mo` : ""}
                      </div>
                      {p.linked_loan_account_id && (
                        <Badge variant="neutral">Linked loan account (deduped)</Badge>
                      )}
                    </div>
                    <button
                      type="button"
                      aria-label={`Delete ${p.name}`}
                      onClick={() => void handleDelete("real_estate", p.id)}
                      className="p-2 rounded-lg text-rose-400 hover:bg-rose-500/10 cursor-pointer"
                    >
                      <Trash2 size={14} />
                    </button>
                  </Card>
                ))}
              </div>
            )}
          </div>
        )}

        {/* INSURANCE */}
        {tab === "insurance" && (
          <div className="space-y-4">
            {insuranceAnalysis && (
              <Card className="p-4 space-y-2">
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <div className="text-xs font-semibold flex items-center gap-2">
                    {(insuranceAnalysis.life_coverage_gap || 0) > 0 || (insuranceAnalysis.health_coverage_gap || 0) > 0 ? (
                      <AlertTriangle size={15} className="text-amber-500" />
                    ) : (
                      <CheckCircle2 size={15} className="text-emerald-500" />
                    )}
                    <span>
                      HLV Adequacy Check — Life Gap: {formatINRClean(insuranceAnalysis.life_coverage_gap || 0)} · Health Gap:{" "}
                      {formatINRClean(insuranceAnalysis.health_coverage_gap || 0)}
                    </span>
                  </div>
                  <label className="text-xs flex items-center gap-2">
                    <span className="text-[var(--app-muted)]">Annual Income (₹):</span>
                    <input
                      type="number"
                      min={0}
                      value={annualIncomeForHlv}
                      onChange={(e) => setAnnualIncomeForHlv(Number(e.target.value) || 0)}
                      className="w-28 px-2 py-1 rounded-lg border border-[var(--app-border)] bg-[var(--app-bg)] font-mono text-xs"
                    />
                  </label>
                </div>
                {(insuranceAnalysis.policies_missing_nominee?.length || 0) > 0 && (
                  <div className="text-[11px] text-amber-500">
                    Missing nominee on: {insuranceAnalysis.policies_missing_nominee?.join(", ")}
                  </div>
                )}
              </Card>
            )}

            <Card className="p-5">
              <form onSubmit={handleAddPolicy} className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">
                <input
                  required
                  placeholder="Policy Name"
                  value={polName}
                  onChange={(e) => setPolName(e.target.value)}
                  className="px-3 py-2 rounded-xl border border-[var(--app-border)] bg-[var(--app-bg)] text-xs"
                />
                <input
                  placeholder="Insurer (e.g. HDFC Life)"
                  value={polProvider}
                  onChange={(e) => setPolProvider(e.target.value)}
                  className="px-3 py-2 rounded-xl border border-[var(--app-border)] bg-[var(--app-bg)] text-xs"
                />
                <select
                  value={polType}
                  onChange={(e) => setPolType(e.target.value as typeof polType)}
                  className="px-3 py-2 rounded-xl border border-[var(--app-border)] bg-[var(--app-bg)] text-xs"
                >
                  <option value="TERM">Term Life</option>
                  <option value="LIFE">Life / Endowment</option>
                  <option value="HEALTH">Health Insurance</option>
                  <option value="CRITICAL_ILLNESS">Critical Illness</option>
                </select>
                <input
                  type="number"
                  min={0}
                  placeholder="Sum Assured / Cover (₹)"
                  value={polCover}
                  onChange={(e) => setPolCover(e.target.value)}
                  className="px-3 py-2 rounded-xl border border-[var(--app-border)] bg-[var(--app-bg)] text-xs font-mono"
                />
                <input
                  type="number"
                  min={0}
                  placeholder="Annual Premium (₹)"
                  value={polPremium}
                  onChange={(e) => setPolPremium(e.target.value)}
                  className="px-3 py-2 rounded-xl border border-[var(--app-border)] bg-[var(--app-bg)] text-xs font-mono"
                />
                <input
                  type="date"
                  value={polRenewal}
                  onChange={(e) => setPolRenewal(e.target.value)}
                  className="px-3 py-2 rounded-xl border border-[var(--app-border)] bg-[var(--app-bg)] text-xs"
                />
                <input
                  placeholder="Nominee Name"
                  value={polNominee}
                  onChange={(e) => setPolNominee(e.target.value)}
                  className="px-3 py-2 rounded-xl border border-[var(--app-border)] bg-[var(--app-bg)] text-xs"
                />
                <Button type="submit" size="sm" variant="primary" loading={saving} icon={<Plus size={14} />}>
                  Add Policy
                </Button>
              </form>
            </Card>

            <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
              {policies.map((pol) => (
                <Card key={pol.id} className="p-4 flex items-start justify-between gap-3">
                  <div className="space-y-1">
                    <div className="font-bold text-sm">
                      {pol.policy_name} <Badge variant="neutral">{pol.policy_type}</Badge>
                    </div>
                    <div className="text-xs font-mono text-[var(--app-muted)]">
                      Cover: {formatINRClean(pol.coverage_amount)} · Premium: {formatINRClean(pol.premium_amount)} ({pol.premium_frequency})
                    </div>
                    <div className="text-[11px] text-[var(--app-muted)]">
                      {pol.provider ? `${pol.provider} · ` : ""}
                      {pol.nominee_name ? `Nominee: ${pol.nominee_name}` : "No nominee recorded"}
                      {pol.renewal_date ? ` · Renewal: ${pol.renewal_date}` : ""}
                    </div>
                  </div>
                  <button
                    type="button"
                    aria-label={`Delete ${pol.policy_name}`}
                    onClick={() => void handleDelete("insurance", pol.id)}
                    className="p-2 rounded-lg text-rose-400 hover:bg-rose-500/10 cursor-pointer"
                  >
                    <Trash2 size={14} />
                  </button>
                </Card>
              ))}
            </div>
          </div>
        )}

        {/* RETIREMENT */}
        {tab === "retirement" && (
          <div className="space-y-4">
            <Card className="p-4 space-y-3">
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                <label className="text-xs space-y-1">
                  <span className="text-[var(--app-muted)]">Current Age</span>
                  <input
                    type="number"
                    min={18}
                    max={85}
                    value={currentAge}
                    onChange={(e) => setCurrentAge(Number(e.target.value) || 30)}
                    className="w-full px-3 py-1.5 rounded-lg border border-[var(--app-border)] bg-[var(--app-bg)] font-mono text-xs"
                  />
                </label>
                <label className="text-xs space-y-1">
                  <span className="text-[var(--app-muted)]">Target Retirement Age</span>
                  <input
                    type="number"
                    min={35}
                    max={90}
                    value={retirementAge}
                    onChange={(e) => setRetirementAge(Number(e.target.value) || 60)}
                    className="w-full px-3 py-1.5 rounded-lg border border-[var(--app-border)] bg-[var(--app-bg)] font-mono text-xs"
                  />
                </label>
                <label className="text-xs space-y-1">
                  <span className="text-[var(--app-muted)]">Monthly Expense Today (₹)</span>
                  <input
                    type="number"
                    min={0}
                    value={monthlyRetExpense}
                    onChange={(e) => setMonthlyRetExpense(Number(e.target.value) || 0)}
                    className="w-full px-3 py-1.5 rounded-lg border border-[var(--app-border)] bg-[var(--app-bg)] font-mono text-xs"
                  />
                </label>
              </div>
              {retirementAnalysis && (
                <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 pt-2 text-xs font-mono">
                  <div className="p-3 rounded-xl border border-[var(--app-border-subtle)] bg-[var(--app-bg)]">
                    <div className="text-[var(--app-muted)]">Projected Corpus</div>
                    <div className="text-base font-bold">
                      {formatINRClean(retirementAnalysis.projected_total_corpus_at_retirement || 0)}
                    </div>
                  </div>
                  <div className="p-3 rounded-xl border border-[var(--app-border-subtle)] bg-[var(--app-bg)]">
                    <div className="text-[var(--app-muted)]">Required Corpus</div>
                    <div className="text-base font-bold">{formatINRClean(retirementAnalysis.required_corpus || 0)}</div>
                  </div>
                  <div className="p-3 rounded-xl border border-[var(--app-border-subtle)] bg-[var(--app-bg)]">
                    <div className="text-[var(--app-muted)]">Shortfall / Extra Monthly SIP</div>
                    <div className="text-base font-bold">
                      {retirementAnalysis.on_track
                        ? "On Track"
                        : `${formatINRClean(retirementAnalysis.shortfall || 0)} (+${formatINRClean(
                            retirementAnalysis.additional_monthly_sip_needed || 0
                          )}/mo)`}
                    </div>
                  </div>
                </div>
              )}
            </Card>

            <Card className="p-5">
              <form onSubmit={handleAddRetirement} className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-5 gap-3">
                <input
                  required
                  placeholder="Account Name (e.g. Employer EPF)"
                  value={retName}
                  onChange={(e) => setRetName(e.target.value)}
                  className="px-3 py-2 rounded-xl border border-[var(--app-border)] bg-[var(--app-bg)] text-xs"
                />
                <select
                  value={retScheme}
                  onChange={(e) => setRetScheme(e.target.value as typeof retScheme)}
                  className="px-3 py-2 rounded-xl border border-[var(--app-border)] bg-[var(--app-bg)] text-xs"
                >
                  <option value="EPF">EPF</option>
                  <option value="PPF">PPF</option>
                  <option value="NPS">NPS</option>
                  <option value="VPF">VPF</option>
                </select>
                <input
                  type="number"
                  min={0}
                  placeholder="Current Balance (₹)"
                  value={retBal}
                  onChange={(e) => setRetBal(e.target.value)}
                  className="px-3 py-2 rounded-xl border border-[var(--app-border)] bg-[var(--app-bg)] text-xs font-mono"
                />
                <input
                  type="number"
                  min={0}
                  placeholder="Monthly Contrib (₹)"
                  value={retContrib}
                  onChange={(e) => setRetContrib(e.target.value)}
                  className="px-3 py-2 rounded-xl border border-[var(--app-border)] bg-[var(--app-bg)] text-xs font-mono"
                />
                <div className="flex gap-2">
                  <input
                    type="number"
                    step="0.05"
                    placeholder="Return %"
                    value={retRate}
                    onChange={(e) => setRetRate(e.target.value)}
                    className="w-20 px-2.5 py-2 rounded-xl border border-[var(--app-border)] bg-[var(--app-bg)] text-xs font-mono"
                  />
                  <Button type="submit" size="sm" variant="primary" loading={saving} icon={<Plus size={14} />}>
                    Add
                  </Button>
                </div>
              </form>
            </Card>

            <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
              {retirementAccounts.map((r) => (
                <Card key={r.id} className="p-4 flex items-start justify-between gap-3">
                  <div className="space-y-1">
                    <div className="font-bold text-sm">
                      {r.account_name} <Badge variant="neutral">{r.scheme_type}</Badge>
                    </div>
                    <div className="text-xs font-mono text-[var(--app-muted)]">
                      Balance: {formatINRClean(r.current_balance)} · Monthly: {formatINRClean(r.monthly_contribution)} · {r.expected_return_pct}% p.a.
                    </div>
                  </div>
                  <button
                    type="button"
                    aria-label={`Delete ${r.account_name}`}
                    onClick={() => void handleDelete("retirement", r.id)}
                    className="p-2 rounded-lg text-rose-400 hover:bg-rose-500/10 cursor-pointer"
                  >
                    <Trash2 size={14} />
                  </button>
                </Card>
              ))}
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
