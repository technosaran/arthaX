"use client";

import React, { useState, useEffect, useCallback } from "react";
import {
  Building2,
  Landmark,
  Shield,
  Plus,
  Pencil,
  Trash2,
  RefreshCw,
} from "lucide-react";
import { fetchWithNetworkRetry, readJsonSafe, extractApiErrorMessage } from "@/utils/apiClient";
import { useToast } from "@/context/ToastContext";
import { formatINRClean } from "@/utils/money";
import { PageHeader } from "@/components/ui/PageHeader";
import { SegmentedControl } from "@/components/ui/SegmentedControl";
import { StatCard } from "@/components/ui/StatCard";
import { Button } from "@/components/ui/Button";
import { Badge } from "@/components/ui/Badge";
import { Modal } from "@/components/ui/Modal";
import { Input } from "@/components/ui/Input";
import { Select } from "@/components/ui/Select";
import { EmptyState } from "@/components/ui/EmptyState";
import { StatCardSkeleton, CardSkeleton } from "@/components/ui/Skeleton";

type VaultTab = "real_estate" | "retirement" | "insurance";

interface PropertyRow {
  id: string;
  name: string;
  property_type: "RESIDENTIAL" | "COMMERCIAL" | "LAND" | "REIT_PHYSICAL" | "OTHER";
  purchase_cost: number;
  current_valuation: number;
  outstanding_loan: number;
  monthly_rental_income: number;
  nominee_name?: string | null;
}

interface RetirementRow {
  id: string;
  account_name: string;
  scheme_type: "EPF" | "PPF" | "NPS" | "VPF" | "SUPERANNUATION" | "OTHER";
  current_balance: number;
  monthly_contribution: number;
  expected_return_pct: number;
  maturity_date?: string | null;
  nominee_name?: string | null;
}

interface InsuranceRow {
  id: string;
  policy_name: string;
  provider: string;
  policy_type: "LIFE" | "TERM" | "HEALTH" | "CRITICAL_ILLNESS" | "MOTOR" | "HOME" | "OTHER";
  coverage_amount: number;
  premium_amount: number;
  premium_frequency: "MONTHLY" | "QUARTERLY" | "HALF_YEARLY" | "ANNUAL" | "SINGLE";
  renewal_date?: string | null;
  nominee_name?: string | null;
  is_active: boolean;
}

interface WealthApiResponse {
  properties: PropertyRow[];
  retirementAccounts: RetirementRow[];
  policies: InsuranceRow[];
  summary: {
    totalPropertyValuation: number;
    totalPropertyLoans: number;
    netRealEstateEquity: number;
    totalRetirementCorpus: number;
    lifeCover: number;
    healthCover: number;
  };
}

export default function WealthVaultSection() {
  const { showToast } = useToast();
  const [tab, setTab] = useState<VaultTab>("real_estate");
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [data, setData] = useState<WealthApiResponse | null>(null);

  const [modalOpen, setModalOpen] = useState(false);
  const [editId, setEditId] = useState<string | null>(null);

  // Real estate form
  const [reName, setReName] = useState("");
  const [reType, setReType] = useState<PropertyRow["property_type"]>("RESIDENTIAL");
  const [reCost, setReCost] = useState("");
  const [reVal, setReVal] = useState("");
  const [reLoan, setReLoan] = useState("0");
  const [reRent, setReRent] = useState("0");
  const [reNominee, setReNominee] = useState("");

  // Retirement form
  const [retName, setRetName] = useState("");
  const [retScheme, setRetScheme] = useState<RetirementRow["scheme_type"]>("EPF");
  const [retBalance, setRetBalance] = useState("");
  const [retMonthly, setRetMonthly] = useState("0");
  const [retReturn, setRetReturn] = useState("8.25");
  const [retMaturity, setRetMaturity] = useState("");

  // Insurance form
  const [insName, setInsName] = useState("");
  const [insProvider, setInsProvider] = useState("");
  const [insType, setInsType] = useState<InsuranceRow["policy_type"]>("TERM");
  const [insCover, setInsCover] = useState("");
  const [insPremium, setInsPremium] = useState("");
  const [insFreq, setInsFreq] = useState<InsuranceRow["premium_frequency"]>("ANNUAL");
  const [insRenewal, setInsRenewal] = useState("");

  const fetchVault = useCallback(async () => {
    setLoading(true);
    setErrorMsg(null);
    try {
      const res = await fetchWithNetworkRetry("/api/v1/wealth");
      const json = await readJsonSafe<{ success?: boolean; data?: WealthApiResponse }>(res);
      if (!res.ok || !json?.success || !json.data) {
        throw new Error(extractApiErrorMessage(json, "Failed to load Wealth Vault records."));
      }
      setData(json.data);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : "Failed to load Wealth Vault.");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    const timer = setTimeout(() => {
      void fetchVault();
    }, 0);
    return () => clearTimeout(timer);
  }, [fetchVault]);

  const openCreateModal = () => {
    setEditId(null);
    setReName("");
    setReType("RESIDENTIAL");
    setReCost("");
    setReVal("");
    setReLoan("0");
    setReRent("0");
    setReNominee("");
    setRetName("");
    setRetScheme("EPF");
    setRetBalance("");
    setRetMonthly("0");
    setRetReturn("8.25");
    setRetMaturity("");
    setInsName("");
    setInsProvider("");
    setInsType("TERM");
    setInsCover("");
    setInsPremium("");
    setInsFreq("ANNUAL");
    setInsRenewal("");
    setModalOpen(true);
  };

  const openEditProperty = (p: PropertyRow) => {
    setTab("real_estate");
    setEditId(p.id);
    setReName(p.name);
    setReType(p.property_type);
    setReCost(String(p.purchase_cost));
    setReVal(String(p.current_valuation));
    setReLoan(String(p.outstanding_loan || 0));
    setReRent(String(p.monthly_rental_income || 0));
    setReNominee(p.nominee_name || "");
    setModalOpen(true);
  };

  const openEditRetirement = (r: RetirementRow) => {
    setTab("retirement");
    setEditId(r.id);
    setRetName(r.account_name);
    setRetScheme(r.scheme_type);
    setRetBalance(String(r.current_balance));
    setRetMonthly(String(r.monthly_contribution || 0));
    setRetReturn(String(r.expected_return_pct ?? 8.25));
    setRetMaturity(r.maturity_date || "");
    setModalOpen(true);
  };

  const openEditInsurance = (ins: InsuranceRow) => {
    setTab("insurance");
    setEditId(ins.id);
    setInsName(ins.policy_name);
    setInsProvider(ins.provider || "");
    setInsType(ins.policy_type);
    setInsCover(String(ins.coverage_amount));
    setInsPremium(String(ins.premium_amount));
    setInsFreq(ins.premium_frequency);
    setInsRenewal(ins.renewal_date || "");
    setModalOpen(true);
  };

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    setSaving(true);
    try {
      let payload: Record<string, unknown>;
      if (tab === "real_estate") {
        payload = {
          kind: "real_estate",
          ...(editId ? { id: editId } : {}),
          name: reName.trim(),
          property_type: reType,
          purchase_cost: Math.max(0, Number(reCost) || 0),
          current_valuation: Math.max(0, Number(reVal) || 0),
          outstanding_loan: Math.max(0, Number(reLoan) || 0),
          monthly_rental_income: Math.max(0, Number(reRent) || 0),
          nominee_name: reNominee.trim() || null,
        };
      } else if (tab === "retirement") {
        payload = {
          kind: "retirement",
          ...(editId ? { id: editId } : {}),
          account_name: retName.trim(),
          scheme_type: retScheme,
          current_balance: Math.max(0, Number(retBalance) || 0),
          monthly_contribution: Math.max(0, Number(retMonthly) || 0),
          expected_return_pct: Math.max(0, Math.min(30, Number(retReturn) || 8.25)),
          maturity_date: retMaturity || null,
        };
      } else {
        payload = {
          kind: "insurance",
          ...(editId ? { id: editId } : {}),
          policy_name: insName.trim(),
          provider: insProvider.trim(),
          policy_type: insType,
          coverage_amount: Math.max(0, Number(insCover) || 0),
          premium_amount: Math.max(0, Number(insPremium) || 0),
          premium_frequency: insFreq,
          renewal_date: insRenewal || null,
          is_active: true,
        };
      }

      const res = await fetchWithNetworkRetry("/api/v1/wealth", {
        method: editId ? "PATCH" : "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      const json = await readJsonSafe<{ success?: boolean }>(res);
      if (!res.ok || !json?.success) {
        throw new Error(extractApiErrorMessage(json, "Failed to save Wealth Vault record."));
      }
      setModalOpen(false);
      await fetchVault();
      window.dispatchEvent(new CustomEvent("arthax:financial_data_updated"));
      showToast("Saved", "Wealth Vault updated and synced with Net Worth.", "success");
    } catch (err) {
      showToast("Error", err instanceof Error ? err.message : "Save failed.", "error");
    } finally {
      setSaving(false);
    }
  };

  const handleDelete = async (kind: VaultTab, id: string) => {
    try {
      const res = await fetchWithNetworkRetry(
        `/api/v1/wealth?kind=${encodeURIComponent(kind)}&id=${encodeURIComponent(id)}`,
        { method: "DELETE" }
      );
      const json = await readJsonSafe<{ success?: boolean }>(res);
      if (!res.ok || !json?.success) {
        throw new Error(extractApiErrorMessage(json, "Failed to delete record."));
      }
      await fetchVault();
      window.dispatchEvent(new CustomEvent("arthax:financial_data_updated"));
      showToast("Deleted", "Record removed.", "info");
    } catch (err) {
      showToast("Error", err instanceof Error ? err.message : "Delete failed.", "error");
    }
  };

  const addButtonLabel =
    tab === "real_estate"
      ? "Add Property"
      : tab === "retirement"
      ? "Add Retirement Account"
      : "Add Policy";

  return (
    <div
      className="app-section-scroll flex-1 h-full p-4 sm:p-6 md:p-8 overflow-y-auto transition-colors select-none"
      style={{ backgroundColor: "var(--app-bg)", color: "var(--app-fg)" }}
    >
      <PageHeader
        title="Real Estate, Retirement & Insurance"
        description="Track properties, EPF/PPF/NPS retirement accounts, and life/health protection policies."
        icon={<Building2 size={24} className="text-[var(--app-accent)]" />}
        actions={
          <div className="flex items-center gap-2 flex-wrap">
            <Button size="sm" variant="primary" icon={<Plus size={14} />} onClick={openCreateModal}>
              {addButtonLabel}
            </Button>
            <Button
              size="icon-sm"
              variant="outline"
              onClick={() => void fetchVault()}
              aria-label="Refresh wealth vault"
            >
              <RefreshCw size={14} />
            </Button>
          </div>
        }
      />

      <div className="max-w-7xl space-y-6">
        {errorMsg && (
          <div className="p-3.5 rounded-2xl border border-rose-500/30 bg-rose-500/10 text-rose-400 text-xs flex items-center justify-between">
            <span>{errorMsg}</span>
            <Button size="xs" variant="ghost" onClick={() => void fetchVault()}>
              Retry
            </Button>
          </div>
        )}

        {loading || !data ? (
          <div className="space-y-4">
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
              <StatCardSkeleton />
              <StatCardSkeleton />
              <StatCardSkeleton />
            </div>
            <CardSkeleton rows={4} />
          </div>
        ) : (
          <>
            {/* Summary Strip */}
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
              <StatCard
                title="Real Estate Net Equity"
                value={formatINRClean(data.summary.netRealEstateEquity)}
                icon={<Building2 size={16} />}
                iconColor="amber"
                subtitle={
                  <span className="text-xs text-[var(--app-muted)] font-mono">
                    Valuation {formatINRClean(data.summary.totalPropertyValuation)} · Loans{" "}
                    {formatINRClean(data.summary.totalPropertyLoans)}
                  </span>
                }
                onClick={() => setTab("real_estate")}
              />
              <StatCard
                title="Retirement Corpus (EPF/PPF/NPS)"
                value={formatINRClean(data.summary.totalRetirementCorpus)}
                icon={<Landmark size={16} />}
                iconColor="emerald"
                subtitle={
                  <span className="text-xs text-[var(--app-muted)]">
                    {data.retirementAccounts.length} linked retirement{" "}
                    {data.retirementAccounts.length === 1 ? "account" : "accounts"}
                  </span>
                }
                onClick={() => setTab("retirement")}
              />
              <StatCard
                title="Insurance Protection"
                value={formatINRClean(data.summary.lifeCover + data.summary.healthCover)}
                icon={<Shield size={16} />}
                iconColor="sky"
                subtitle={
                  <span className="text-xs text-[var(--app-muted)] font-mono">
                    Life {formatINRClean(data.summary.lifeCover)} · Health{" "}
                    {formatINRClean(data.summary.healthCover)}
                  </span>
                }
                onClick={() => setTab("insurance")}
              />
            </div>

            <SegmentedControl
              value={tab}
              onChange={setTab}
              size="sm"
              options={[
                {
                  value: "real_estate",
                  label: `Real Estate (${data.properties.length})`,
                  icon: <Building2 size={13} />,
                },
                {
                  value: "retirement",
                  label: `EPF / PPF / NPS (${data.retirementAccounts.length})`,
                  icon: <Landmark size={13} />,
                },
                {
                  value: "insurance",
                  label: `Insurance (${data.policies.length})`,
                  icon: <Shield size={13} />,
                },
              ]}
            />

            {tab === "real_estate" ? (
              data.properties.length === 0 ? (
                <EmptyState
                  icon={<Building2 size={24} />}
                  title="No real estate properties added"
                  description="Add residential, commercial, or land assets so your net worth and allocation reflect property equity."
                  action={
                    <Button size="sm" variant="primary" icon={<Plus size={14} />} onClick={openCreateModal}>
                      Add Property
                    </Button>
                  }
                />
              ) : (
                <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                  {data.properties.map((p) => {
                    const gain = p.current_valuation - p.purchase_cost;
                    const gainPct = p.purchase_cost > 0 ? (gain / p.purchase_cost) * 100 : 0;
                    return (
                      <div
                        key={p.id}
                        className="rounded-2xl p-5 border border-[var(--app-border)] space-y-3"
                        style={{ backgroundColor: "var(--app-card)" }}
                      >
                        <div className="flex items-start justify-between gap-2">
                          <div>
                            <div className="flex items-center gap-2">
                              <h3 className="text-sm font-bold text-[var(--app-fg)]">{p.name}</h3>
                              <Badge size="xs" variant="neutral">
                                {p.property_type}
                              </Badge>
                            </div>
                            <p className="text-xs text-[var(--app-muted)] mt-0.5 font-mono">
                              Cost {formatINRClean(p.purchase_cost)} · Loan{" "}
                              {formatINRClean(p.outstanding_loan)}
                            </p>
                          </div>
                          <div className="flex items-center gap-1">
                            <button
                              type="button"
                              onClick={() => openEditProperty(p)}
                              className="p-1.5 rounded-lg text-[var(--app-muted)] hover:text-[var(--app-fg)] hover:bg-[var(--app-card-hover)] cursor-pointer"
                              aria-label="Edit property"
                            >
                              <Pencil size={14} />
                            </button>
                            <button
                              type="button"
                              onClick={() => void handleDelete("real_estate", p.id)}
                              className="p-1.5 rounded-lg text-[var(--app-muted)] hover:text-rose-500 hover:bg-rose-500/10 cursor-pointer"
                              aria-label="Delete property"
                            >
                              <Trash2 size={14} />
                            </button>
                          </div>
                        </div>
                        <div className="flex items-baseline justify-between pt-2 border-t border-[var(--app-border-subtle)]">
                          <div>
                            <div className="text-[11px] text-[var(--app-muted)]">Current Valuation</div>
                            <div className="text-lg font-extrabold font-mono">
                              {formatINRClean(p.current_valuation)}
                            </div>
                          </div>
                          <div className="text-right font-mono">
                            <div className="text-[11px] text-[var(--app-muted)]">Appreciation</div>
                            <div
                              className={`text-xs font-bold ${
                                gain >= 0 ? "text-emerald-500" : "text-rose-500"
                              }`}
                            >
                              {gain >= 0 ? "+" : ""}
                              {formatINRClean(gain)} ({gainPct.toFixed(1)}%)
                            </div>
                          </div>
                        </div>
                      </div>
                    );
                  })}
                </div>
              )
            ) : tab === "retirement" ? (
              data.retirementAccounts.length === 0 ? (
                <EmptyState
                  icon={<Landmark size={24} />}
                  title="No retirement accounts added"
                  description="Track your EPF, VPF, PPF, and NPS balances alongside liquid and market investments."
                  action={
                    <Button size="sm" variant="primary" icon={<Plus size={14} />} onClick={openCreateModal}>
                      Add Retirement Account
                    </Button>
                  }
                />
              ) : (
                <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                  {data.retirementAccounts.map((r) => (
                    <div
                      key={r.id}
                      className="rounded-2xl p-5 border border-[var(--app-border)] space-y-3"
                      style={{ backgroundColor: "var(--app-card)" }}
                    >
                      <div className="flex items-start justify-between gap-2">
                        <div>
                          <div className="flex items-center gap-2">
                            <h3 className="text-sm font-bold text-[var(--app-fg)]">
                              {r.account_name}
                            </h3>
                            <Badge size="xs" variant="success">
                              {r.scheme_type}
                            </Badge>
                          </div>
                          <p className="text-xs text-[var(--app-muted)] mt-0.5 font-mono">
                            Monthly {formatINRClean(r.monthly_contribution)} · {r.expected_return_pct}% p.a.
                          </p>
                        </div>
                        <div className="flex items-center gap-1">
                          <button
                            type="button"
                            onClick={() => openEditRetirement(r)}
                            className="p-1.5 rounded-lg text-[var(--app-muted)] hover:text-[var(--app-fg)] hover:bg-[var(--app-card-hover)] cursor-pointer"
                            aria-label="Edit retirement account"
                          >
                            <Pencil size={14} />
                          </button>
                          <button
                            type="button"
                            onClick={() => void handleDelete("retirement", r.id)}
                            className="p-1.5 rounded-lg text-[var(--app-muted)] hover:text-rose-500 hover:bg-rose-500/10 cursor-pointer"
                            aria-label="Delete retirement account"
                          >
                            <Trash2 size={14} />
                          </button>
                        </div>
                      </div>
                      <div className="pt-2 border-t border-[var(--app-border-subtle)] flex items-center justify-between">
                        <span className="text-xs text-[var(--app-muted)]">Current Balance</span>
                        <span className="text-lg font-extrabold font-mono text-emerald-500">
                          {formatINRClean(r.current_balance)}
                        </span>
                      </div>
                    </div>
                  ))}
                </div>
              )
            ) : data.policies.length === 0 ? (
              <EmptyState
                icon={<Shield size={24} />}
                title="No insurance policies recorded"
                description="Track term life, health, and asset coverage policies with renewal dates."
                action={
                  <Button size="sm" variant="primary" icon={<Plus size={14} />} onClick={openCreateModal}>
                    Add Insurance Policy
                  </Button>
                }
              />
            ) : (
              <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                {data.policies.map((pol) => (
                  <div
                    key={pol.id}
                    className="rounded-2xl p-5 border border-[var(--app-border)] space-y-3"
                    style={{ backgroundColor: "var(--app-card)" }}
                  >
                    <div className="flex items-start justify-between gap-2">
                      <div>
                        <div className="flex items-center gap-2">
                          <h3 className="text-sm font-bold text-[var(--app-fg)]">
                            {pol.policy_name}
                          </h3>
                          <Badge size="xs" variant="info">
                            {pol.policy_type}
                          </Badge>
                        </div>
                        <p className="text-xs text-[var(--app-muted)] mt-0.5">
                          {pol.provider || "Provider"} · Premium {formatINRClean(pol.premium_amount)} /{" "}
                          {pol.premium_frequency.toLowerCase()}
                        </p>
                      </div>
                      <div className="flex items-center gap-1">
                        <button
                          type="button"
                          onClick={() => openEditInsurance(pol)}
                          className="p-1.5 rounded-lg text-[var(--app-muted)] hover:text-[var(--app-fg)] hover:bg-[var(--app-card-hover)] cursor-pointer"
                          aria-label="Edit policy"
                        >
                          <Pencil size={14} />
                        </button>
                        <button
                          type="button"
                          onClick={() => void handleDelete("insurance", pol.id)}
                          className="p-1.5 rounded-lg text-[var(--app-muted)] hover:text-rose-500 hover:bg-rose-500/10 cursor-pointer"
                          aria-label="Delete policy"
                        >
                          <Trash2 size={14} />
                        </button>
                      </div>
                    </div>
                    <div className="pt-2 border-t border-[var(--app-border-subtle)] flex items-center justify-between text-xs">
                      <span className="text-[var(--app-muted)]">
                        {pol.renewal_date ? `Renews ${pol.renewal_date}` : "Sum Assured"}
                      </span>
                      <span className="text-base font-extrabold font-mono text-sky-500">
                        {formatINRClean(pol.coverage_amount)}
                      </span>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </>
        )}
      </div>

      {/* Create / Edit Modal */}
      <Modal
        isOpen={modalOpen}
        onClose={() => setModalOpen(false)}
        size="lg"
        title={
          editId
            ? `Edit ${tab === "real_estate" ? "Property" : tab === "retirement" ? "Retirement Account" : "Policy"}`
            : addButtonLabel
        }
        footer={
          <div className="flex justify-end gap-2">
            <Button type="button" variant="ghost" size="sm" onClick={() => setModalOpen(false)}>
              Cancel
            </Button>
            <Button type="submit" form="wealth-vault-form" variant="primary" size="sm" loading={saving}>
              Save
            </Button>
          </div>
        }
      >
        <form id="wealth-vault-form" onSubmit={handleSave} className="space-y-3">
          {tab === "real_estate" ? (
            <>
              <Input
                label="Property Name"
                required
                placeholder="e.g. 2BHK, Whitefield"
                value={reName}
                onChange={(e) => setReName(e.target.value)}
              />
              <Select
                label="Property Type"
                value={reType}
                onChange={(e) => setReType(e.target.value as PropertyRow["property_type"])}
                options={[
                  { value: "RESIDENTIAL", label: "Residential" },
                  { value: "COMMERCIAL", label: "Commercial" },
                  { value: "LAND", label: "Land / Plot" },
                  { value: "REIT_PHYSICAL", label: "REIT / Fractional" },
                  { value: "OTHER", label: "Other" },
                ]}
              />
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <Input
                  label="Purchase Cost (₹)"
                  type="number"
                  required
                  min={0}
                  value={reCost}
                  onChange={(e) => setReCost(e.target.value)}
                />
                <Input
                  label="Current Valuation (₹)"
                  type="number"
                  required
                  min={0}
                  value={reVal}
                  onChange={(e) => setReVal(e.target.value)}
                />
              </div>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <Input
                  label="Outstanding Loan (₹)"
                  type="number"
                  min={0}
                  value={reLoan}
                  onChange={(e) => setReLoan(e.target.value)}
                />
                <Input
                  label="Monthly Rental Income (₹)"
                  type="number"
                  min={0}
                  value={reRent}
                  onChange={(e) => setReRent(e.target.value)}
                />
              </div>
              <Input
                label="Nominee Name (optional)"
                value={reNominee}
                onChange={(e) => setReNominee(e.target.value)}
              />
            </>
          ) : tab === "retirement" ? (
            <>
              <Input
                label="Account Name"
                required
                placeholder="e.g. EPF / VPF or PPF (SBI)"
                value={retName}
                onChange={(e) => setRetName(e.target.value)}
              />
              <Select
                label="Scheme"
                value={retScheme}
                onChange={(e) => setRetScheme(e.target.value as RetirementRow["scheme_type"])}
                options={[
                  { value: "EPF", label: "EPF" },
                  { value: "PPF", label: "PPF" },
                  { value: "NPS", label: "NPS" },
                  { value: "VPF", label: "VPF" },
                  { value: "SUPERANNUATION", label: "Superannuation" },
                  { value: "OTHER", label: "Other" },
                ]}
              />
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <Input
                  label="Current Balance (₹)"
                  type="number"
                  required
                  min={0}
                  value={retBalance}
                  onChange={(e) => setRetBalance(e.target.value)}
                />
                <Input
                  label="Monthly Contribution (₹)"
                  type="number"
                  min={0}
                  value={retMonthly}
                  onChange={(e) => setRetMonthly(e.target.value)}
                />
              </div>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <Input
                  label="Expected Return (% p.a.)"
                  type="number"
                  step="0.05"
                  min={0}
                  max={30}
                  value={retReturn}
                  onChange={(e) => setRetReturn(e.target.value)}
                />
                <Input
                  label="Maturity Date (optional)"
                  type="date"
                  value={retMaturity}
                  onChange={(e) => setRetMaturity(e.target.value)}
                />
              </div>
            </>
          ) : (
            <>
              <Input
                label="Policy Name"
                required
                placeholder="e.g. HDFC Life Click 2 Protect"
                value={insName}
                onChange={(e) => setInsName(e.target.value)}
              />
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <Input
                  label="Provider"
                  placeholder="e.g. HDFC Life"
                  value={insProvider}
                  onChange={(e) => setInsProvider(e.target.value)}
                />
                <Select
                  label="Policy Type"
                  value={insType}
                  onChange={(e) => setInsType(e.target.value as InsuranceRow["policy_type"])}
                  options={[
                    { value: "TERM", label: "Term Life" },
                    { value: "LIFE", label: "Life" },
                    { value: "HEALTH", label: "Health" },
                    { value: "CRITICAL_ILLNESS", label: "Critical Illness" },
                    { value: "MOTOR", label: "Motor" },
                    { value: "HOME", label: "Home" },
                    { value: "OTHER", label: "Other" },
                  ]}
                />
              </div>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <Input
                  label="Coverage Amount (₹)"
                  type="number"
                  required
                  min={0}
                  value={insCover}
                  onChange={(e) => setInsCover(e.target.value)}
                />
                <Input
                  label="Premium Amount (₹)"
                  type="number"
                  required
                  min={0}
                  value={insPremium}
                  onChange={(e) => setInsPremium(e.target.value)}
                />
              </div>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <Select
                  label="Premium Frequency"
                  value={insFreq}
                  onChange={(e) => setInsFreq(e.target.value as InsuranceRow["premium_frequency"])}
                  options={[
                    { value: "ANNUAL", label: "Annual" },
                    { value: "HALF_YEARLY", label: "Half Yearly" },
                    { value: "QUARTERLY", label: "Quarterly" },
                    { value: "MONTHLY", label: "Monthly" },
                    { value: "SINGLE", label: "Single" },
                  ]}
                />
                <Input
                  label="Renewal Date (optional)"
                  type="date"
                  value={insRenewal}
                  onChange={(e) => setInsRenewal(e.target.value)}
                />
              </div>
            </>
          )}

        </form>
      </Modal>
    </div>
  );
}
