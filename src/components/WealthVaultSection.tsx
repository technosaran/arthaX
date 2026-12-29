"use client";

import { useEffect, useState, useCallback } from "react";
import {
  Building2,
  Shield,
  PiggyBank,
  Plus,
  Trash2,
  AlertTriangle,
  CheckCircle2,
  Compass,
  BookMarked,
  Coins,
  FileLock2,
  Car,
  Landmark,
  Users,
  Pencil,
  Search,
} from "lucide-react";
import { PageHeader } from "@/components/ui/PageHeader";
import { Card } from "@/components/ui/Card";
import { Button } from "@/components/ui/Button";
import { Badge } from "@/components/ui/Badge";
import { Modal } from "@/components/ui/Modal";
import { EmptyState } from "@/components/ui/EmptyState";
import { CardSkeleton, StatCardSkeleton } from "@/components/ui/Skeleton";
import { useToast } from "@/context/ToastContext";
import { formatINRClean } from "@/utils/money";
import { readJsonSafe } from "@/utils/apiClient";

type WealthTab =
  | "real_estate"
  | "fixed_deposits"
  | "vehicles"
  | "insurance"
  | "retirement"
  | "life_events"
  | "journal"
  | "passive_income"
  | "documents"
  | "nominees";

interface FixedDepositRow {
  id: string;
  bank_name: string;
  deposit_name: string;
  principal_amount: number;
  interest_rate_pct: number;
  compounding_frequency: string;
  payout_method: string;
  start_date: string;
  maturity_date: string;
  maturity_amount: number | null;
  premature_penalty_pct: number;
  auto_renew: boolean;
  status: string;
  computed_maturity_amount?: number;
  current_accrued_value?: number;
  days_to_maturity?: number | null;
  premature_withdrawal_estimate?: {
    premature_value: number;
    penalty_foregone_interest: number;
  };
}

interface VehicleRow {
  id: string;
  name: string;
  vehicle_type: string;
  registration_masked: string | null;
  purchase_cost: number;
  current_estimated_value: number;
  annual_depreciation_pct: number;
  purchase_date: string | null;
  modeled_depreciated_value?: number;
}

interface NomineeCoveragePayload {
  summary: {
    totalAssetsTracked: number;
    coveredCount: number;
    missingCount: number;
    coveragePct: number;
    estateDocumentsCount: number;
  };
  items: Array<{
    assetClass: string;
    id: string;
    name: string;
    nomineeName: string | null;
    nomineeRelation: string | null;
    nomineeSharePct: number | null;
    hasNominee: boolean;
  }>;
}

interface LifeEventRow {
  id: string;
  event_type: string;
  title: string;
  target_date: string;
  estimated_cost: number;
  down_payment: number;
  loan_requirement: number;
  priority: string;
  status: string;
  covered_by_current_liquid?: boolean;
}

interface JournalEntryRow {
  id: string;
  asset_class: string;
  symbol_or_scheme: string;
  thesis: string;
  expected_annual_return_pct: number;
  target_horizon_months: number;
  exit_conditions: string;
  actual_return_pct: number | null;
  variance_vs_expected_pct: number | null;
  status: string;
}

interface PassiveIncomeData {
  confirmedReceived: {
    dividends: number;
    interestAndCoupons: number;
    rentalIncome: number;
    total: number;
    classification: string;
  };
  declaredIncome?: {
    dividends: number;
    classification: string;
  };
  expectedAnnualRunRate: {
    bondCouponsAndFdInterest: number;
    bondCouponsAnnual?: number;
    fdInterestAnnual?: number;
    grossRentalIncome: number;
    netRentalAfterMaintenanceAndTax: number;
    totalGrossAnnual: number;
    estimatedMonthlyAverage: number;
    classification: string;
  };
  dividendYieldPct?: number | null;
  recentConfirmed: Array<{
    id: string;
    date: string;
    kind: string;
    title: string;
    amount: number;
    status?: string;
  }>;
}

interface DocumentVaultRow {
  id: string;
  document_type: string;
  title: string;
  issuer_or_counterparty: string;
  document_date: string | null;
  expiry_date: string | null;
  nominee_or_beneficiary: string | null;
  financial_year?: string | null;
  tags?: string[] | null;
  version?: number | null;
  parent_document_id?: string | null;
  storage_path: string | null;
  file_name: string | null;
}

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
  policy_number_masked?: string | null;
  coverage_amount: number;
  premium_amount: number;
  premium_frequency: string;
  renewal_date: string | null;
  nominee_name: string | null;
  nominee_relation?: string | null;
  nominee_share_pct?: number | null;
  document_url?: string | null;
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
  const [pendingDuplicateDoc, setPendingDuplicateDoc] = useState<{
    message: string;
    confirmUpload: () => Promise<void>;
  } | null>(null);
  const [pendingDelete, setPendingDelete] = useState<{
    kind: WealthTab;
    id: string;
  } | null>(null);
  const [deletingRecord, setDeletingRecord] = useState(false);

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
    total_annual_premium?: number;
    upcoming_renewals_60d?: Array<{ policy_name?: string; renewal_date?: string }>;
    policies_missing_nominee?: string[];
  } | null>(null);
  const [retirementAnalysis, setRetirementAnalysis] = useState<{
    projected_total_corpus_at_retirement?: number;
    required_corpus?: number;
    shortfall?: number;
    additional_monthly_sip_needed?: number;
    on_track?: boolean;
    corpus_depletion_age?: number | null;
    drawdown_schedule?: Array<{ age: number; annual_withdrawal: number; ending_balance: number }>;
  } | null>(null);
  const [retirementForecastBands, setRetirementForecastBands] = useState<{
    best_case?: { nominal_wealth?: number; real_wealth?: number };
    base_case?: { nominal_wealth?: number; real_wealth?: number };
    adverse_case?: { nominal_wealth?: number; real_wealth?: number };
    earlyMinus5?: number;
    delayedPlus5?: number;
  } | null>(null);

  const [fixedDeposits, setFixedDeposits] = useState<FixedDepositRow[]>([]);
  const [vaultWarnings, setVaultWarnings] = useState<string[]>([]);
  const [fdSummary, setFdSummary] = useState<{ totalPrincipal?: number; totalMaturityValue?: number; maturingWithin60d?: number }>({});
  const [fdBank, setFdBank] = useState("");
  const [fdName, setFdName] = useState("");
  const [fdPrincipal, setFdPrincipal] = useState("");
  const [fdRate, setFdRate] = useState("7.1");
  const [fdStart, setFdStart] = useState("2025-01-01");
  const [fdMat, setFdMat] = useState("2027-01-01");
  const [fdComp, setFdComp] = useState("QUARTERLY");

  const [vehicles, setVehicles] = useState<VehicleRow[]>([]);
  const [vehName, setVehName] = useState("");
  const [vehType, setVehType] = useState("CAR");
  const [vehCost, setVehCost] = useState("");
  const [vehVal, setVehVal] = useState("");
  const [vehDep, setVehDep] = useState("15");
  const [vehDate, setVehDate] = useState("");

  const [nomineesData, setNomineesData] = useState<NomineeCoveragePayload | null>(null);
  const [dependentsCount, setDependentsCount] = useState(1);

  // Forms
  const [propName, setPropName] = useState("");
  const [propCost, setPropCost] = useState("");
  const [propVal, setPropVal] = useState("");
  const [propLoan, setPropLoan] = useState("");
  const [propLinkedLoanId, setPropLinkedLoanId] = useState("");
  const [propRent, setPropRent] = useState("");

  const [editingPolicyId, setEditingPolicyId] = useState<string | null>(null);
  const [polName, setPolName] = useState("");
  const [polProvider, setPolProvider] = useState("");
  const [polType, setPolType] = useState<"LIFE" | "TERM" | "HEALTH" | "CRITICAL_ILLNESS" | "MOTOR" | "HOME" | "OTHER">("TERM");
  const [polNumberMasked, setPolNumberMasked] = useState("");
  const [polCover, setPolCover] = useState("");
  const [polPremium, setPolPremium] = useState("");
  const [polFreq, setPolFreq] = useState<"MONTHLY" | "QUARTERLY" | "HALF_YEARLY" | "ANNUAL" | "SINGLE">("ANNUAL");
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

  // Life Events, Decision Journal, Passive Income, Document Vault states
  const [lifeEvents, setLifeEvents] = useState<LifeEventRow[]>([]);
  const [evTitle, setEvTitle] = useState("");
  const [evType, setEvType] = useState("HOME_PURCHASE");
  const [evDate, setEvDate] = useState("2028-06-01");
  const [evCost, setEvCost] = useState("");
  const [evDown, setEvDown] = useState("");

  const [journalEntries, setJournalEntries] = useState<JournalEntryRow[]>([]);
  const [jAssetClass, setJAssetClass] = useState("STOCK");
  const [jSymbol, setJSymbol] = useState("");
  const [jThesis, setJThesis] = useState("");
  const [jExpectedRet, setJExpectedRet] = useState("14");
  const [jExitCond, setJExitCond] = useState("");

  const [passiveIncome, setPassiveIncome] = useState<PassiveIncomeData | null>(null);

  const [documents, setDocuments] = useState<DocumentVaultRow[]>([]);
  const [docTitle, setDocTitle] = useState("");
  const [docType, setDocType] = useState("INSURANCE_POLICY");
  const [docIssuer, setDocIssuer] = useState("");
  const [docNominee, setDocNominee] = useState("");
  const [docExpiry, setDocExpiry] = useState("");
  const [docFy, setDocFy] = useState("");
  const [docTags, setDocTags] = useState("");
  const [docParentId, setDocParentId] = useState("");
  const [docSearchQ, setDocSearchQ] = useState("");
  const [docFilterFy, setDocFilterFy] = useState("");
  const [docFile, setDocFile] = useState<File | null>(null);

  const reloadAll = useCallback(async () => {
    try {
      const [wRes, aRes, fdRes, vehRes, famRes, assumpRes] = await Promise.all([
        fetch("/api/v1/wealth"),
        fetch("/api/v1/accounts"),
        fetch("/api/v1/fixed-deposits"),
        fetch("/api/v1/vehicles"),
        fetch("/api/v1/family"),
        fetch("/api/v1/settings/assumptions"),
      ]);
      const wJson = (await readJsonSafe(wRes)) as {
        error?: { message?: string; code?: string };
        data?: {
          properties?: PropertyRow[];
          policies?: PolicyRow[];
          retirementAccounts?: RetirementRow[];
          summary?: Record<string, number>;
        };
      } | null;
      const aJson = (await readJsonSafe(aRes)) as { data?: LoanAccountOption[] } | null;
      const fdJson = (await readJsonSafe(fdRes)) as {
        error?: { message?: string; code?: string };
        data?: { fixedDeposits?: FixedDepositRow[]; summary?: { totalPrincipal?: number; totalMaturityValue?: number; maturingWithin60d?: number } };
      } | null;
      const vehJson = (await readJsonSafe(vehRes)) as {
        error?: { message?: string; code?: string };
        data?: { vehicles?: VehicleRow[] };
      } | null;
      const famJson = (await readJsonSafe(famRes)) as { data?: { members?: unknown[] } } | null;
      const assumpJson = (await readJsonSafe(assumpRes)) as {
        data?: { retirement_assumptions?: { currentAge?: number; retirementAge?: number; monthlyRetExpense?: number } };
      } | null;

      const nextWarnings: string[] = [];
      if (!wRes.ok) {
        nextWarnings.push(wJson?.error?.message || `Wealth vault core data unavailable (HTTP ${wRes.status}).`);
      }
      if (!fdRes.ok) {
        nextWarnings.push(fdJson?.error?.message || `Fixed deposits unavailable (HTTP ${fdRes.status}).`);
      }
      if (!vehRes.ok) {
        nextWarnings.push(vehJson?.error?.message || `Vehicles registry unavailable (HTTP ${vehRes.status}).`);
      }
      setVaultWarnings(nextWarnings);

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
      if (fdRes.ok && fdJson?.data) {
        setFixedDeposits(fdJson.data.fixedDeposits || []);
        setFdSummary(fdJson.data.summary || {});
      }
      if (vehRes.ok && vehJson?.data?.vehicles) {
        setVehicles(vehJson.data.vehicles);
      }
      if (famRes.ok && Array.isArray(famJson?.data?.members)) {
        setDependentsCount(Math.max(1, famJson.data.members.length));
      }
      if (assumpRes.ok && assumpJson?.data?.retirement_assumptions) {
        const ra = assumpJson.data.retirement_assumptions;
        if (ra.currentAge) setCurrentAge(ra.currentAge);
        if (ra.retirementAge) setRetirementAge(ra.retirementAge);
        if (ra.monthlyRetExpense) setMonthlyRetExpense(ra.monthlyRetExpense);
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
          const totalLiab =
            (summary.totalPropertyLoans || 0) +
            loanAccounts.reduce((s, l) => s + Math.max(0, Number(l.balance) || 0), 0);
          const res = await fetch("/api/v1/calculations/wealth-modules", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              module: "insurance",
              annual_income: annualIncomeForHlv,
              total_liabilities: totalLiab,
              dependents_count: dependentsCount,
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
          const totalCorpus = retirementAccounts.reduce((s, r) => s + Number(r.current_balance || 0), 0);
          const totalMonthly = retirementAccounts.reduce((s, r) => s + Number(r.monthly_contribution || 0), 0);
          const yrsToRet = Math.max(1, retirementAge - currentAge);

          const [retRes, wfRes, earlyRes, delayedRes] = await Promise.all([
            fetch("/api/v1/calculations/wealth-modules", {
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
            }),
            fetch("/api/v1/calculations/wealth-forecast", {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({
                current_net_worth: totalCorpus,
                invested_assets: totalCorpus,
                monthly_sip: totalMonthly,
                horizon_years: yrsToRet,
                inflation_rate_pct: 6,
                expected_monthly_retirement_expense: monthlyRetExpense,
              }),
            }),
            fetch("/api/v1/calculations/wealth-modules", {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({
                module: "retirement",
                current_age: currentAge,
                retirement_age: Math.max(currentAge + 1, retirementAge - 5),
                epf_balance: sumByType("EPF") + sumByType("VPF"),
                ppf_balance: sumByType("PPF"),
                nps_balance: sumByType("NPS"),
                monthly_epf_contribution: contribByType("EPF") + contribByType("VPF"),
                monthly_ppf_contribution: contribByType("PPF"),
                monthly_nps_contribution: contribByType("NPS"),
                expected_monthly_retirement_expense: monthlyRetExpense,
              }),
            }),
            fetch("/api/v1/calculations/wealth-modules", {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({
                module: "retirement",
                current_age: currentAge,
                retirement_age: Math.min(85, retirementAge + 5),
                epf_balance: sumByType("EPF") + sumByType("VPF"),
                ppf_balance: sumByType("PPF"),
                nps_balance: sumByType("NPS"),
                monthly_epf_contribution: contribByType("EPF") + contribByType("VPF"),
                monthly_ppf_contribution: contribByType("PPF"),
                monthly_nps_contribution: contribByType("NPS"),
                expected_monthly_retirement_expense: monthlyRetExpense,
              }),
            }),
          ]);
          const json = (await readJsonSafe(retRes)) as { data?: typeof retirementAnalysis } | null;
          if (active && retRes.ok && json?.data) setRetirementAnalysis(json.data);
          const wfJson = (await readJsonSafe(wfRes)) as {
            scenarios?: {
              best_case?: { nominal_wealth?: number; real_wealth?: number };
              base_case?: { nominal_wealth?: number; real_wealth?: number };
              adverse_case?: { nominal_wealth?: number; real_wealth?: number };
            };
          } | null;
          const eJson = (await readJsonSafe(earlyRes)) as { data?: { projected_total_corpus_at_retirement?: number } } | null;
          const dJson = (await readJsonSafe(delayedRes)) as { data?: { projected_total_corpus_at_retirement?: number } } | null;
          if (active) {
            setRetirementForecastBands({
              ...(wfJson?.scenarios || {}),
              earlyMinus5: eJson?.data?.projected_total_corpus_at_retirement,
              delayedPlus5: dJson?.data?.projected_total_corpus_at_retirement,
            });
          }
        } else if (tab === "life_events") {
          const res = await fetch("/api/v1/wealth/life-events");
          const json = (await readJsonSafe(res)) as { data?: { events?: LifeEventRow[] } } | null;
          if (active && res.ok && json?.data?.events) setLifeEvents(json.data.events);
        } else if (tab === "journal") {
          const res = await fetch("/api/v1/investments/journal");
          const json = (await readJsonSafe(res)) as { data?: { entries?: JournalEntryRow[] } } | null;
          if (active && res.ok && json?.data?.entries) setJournalEntries(json.data.entries);
        } else if (tab === "passive_income") {
          const res = await fetch("/api/v1/wealth/passive-income");
          const json = (await readJsonSafe(res)) as { data?: PassiveIncomeData } | null;
          if (active && res.ok && json?.data) setPassiveIncome(json.data);
        } else if (tab === "documents") {
          const params = new URLSearchParams();
          if (docSearchQ.trim()) params.set("q", docSearchQ.trim());
          if (docFilterFy.trim()) params.set("financial_year", docFilterFy.trim());
          const qs = params.toString();
          const res = await fetch(`/api/v1/wealth/documents${qs ? `?${qs}` : ""}`);
          const json = (await readJsonSafe(res)) as { data?: { documents?: DocumentVaultRow[] } } | null;
          if (active && res.ok && json?.data?.documents) setDocuments(json.data.documents);
        } else if (tab === "nominees") {
          const res = await fetch("/api/v1/wealth/nominees");
          const json = (await readJsonSafe(res)) as { data?: NomineeCoveragePayload } | null;
          if (active && res.ok && json?.data) setNomineesData(json.data);
        }
      } catch {
        // Non-fatal
      }
    };
    const timer = setTimeout(() => {
      void runAnalytics();
    }, 300);
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [tab, policies, retirementAccounts, annualIncomeForHlv, currentAge, retirementAge, monthlyRetExpense, summary.totalPropertyLoans, loanAccounts, dependentsCount, docSearchQ, docFilterFy]);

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
        method: editingPolicyId ? "PATCH" : "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          ...(editingPolicyId ? { id: editingPolicyId } : {}),
          kind: "insurance",
          policy_name: polName.trim(),
          provider: polProvider.trim(),
          policy_type: polType,
          policy_number_masked: polNumberMasked.trim() || null,
          coverage_amount: Number(polCover) || 0,
          premium_amount: Number(polPremium) || 0,
          premium_frequency: polFreq,
          renewal_date: polRenewal || null,
          nominee_name: polNominee.trim() || null,
        }),
      });
      if (!res.ok) {
        showToast("Failed to save insurance policy.", "error");
        return;
      }
      setEditingPolicyId(null);
      setPolName("");
      setPolProvider("");
      setPolNumberMasked("");
      setPolCover("");
      setPolPremium("");
      setPolFreq("ANNUAL");
      setPolRenewal("");
      setPolNominee("");
      showToast(editingPolicyId ? "Insurance policy updated!" : "Insurance policy saved!", "success");
      await reloadAll();
    } finally {
      setSaving(false);
    }
  };

  const handleAddFd = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!fdBank.trim() || !fdPrincipal) return;
    setSaving(true);
    try {
      const res = await fetch("/api/v1/fixed-deposits", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          bank_name: fdBank.trim(),
          deposit_name: fdName.trim() || `${fdBank.trim()} FD`,
          principal_amount: Number(fdPrincipal) || 0,
          interest_rate_pct: Number(fdRate) || 7,
          compounding_frequency: fdComp,
          start_date: fdStart,
          maturity_date: fdMat,
        }),
      });
      if (!res.ok) {
        const j = (await readJsonSafe(res)) as { error?: string } | null;
        showToast(j?.error || "Failed to save Fixed Deposit.", "error");
        return;
      }
      setFdBank("");
      setFdName("");
      setFdPrincipal("");
      showToast("Fixed deposit recorded!", "success");
      await reloadAll();
    } finally {
      setSaving(false);
    }
  };

  const handleAddVehicle = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!vehName.trim() || !vehCost) return;
    setSaving(true);
    try {
      const res = await fetch("/api/v1/vehicles", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          name: vehName.trim(),
          vehicle_type: vehType,
          purchase_cost: Number(vehCost) || 0,
          current_estimated_value: Number(vehVal || vehCost) || 0,
          annual_depreciation_pct: Number(vehDep) || 15,
          purchase_date: vehDate || null,
        }),
      });
      if (!res.ok) {
        showToast("Failed to save vehicle.", "error");
        return;
      }
      setVehName("");
      setVehCost("");
      setVehVal("");
      setVehDate("");
      showToast("Vehicle asset saved!", "success");
      await reloadAll();
    } finally {
      setSaving(false);
    }
  };

  const handleSaveRetirementAssumptions = async () => {
    const res = await fetch("/api/v1/settings/assumptions", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        retirement_assumptions: {
          currentAge,
          retirementAge,
          monthlyRetExpense,
        },
      }),
    });
    if (res.ok) {
      showToast("Retirement assumptions saved to profile.", "success");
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

  const executeDelete = async (kind: WealthTab, id: string) => {
    const encodedId = encodeURIComponent(id);
    const encodedKind = encodeURIComponent(kind);
    const endpoint =
      kind === "life_events"
        ? `/api/v1/wealth/life-events?id=${encodedId}`
        : kind === "journal"
        ? `/api/v1/investments/journal?id=${encodedId}`
        : kind === "documents"
        ? `/api/v1/wealth/documents?id=${encodedId}`
        : kind === "fixed_deposits"
        ? `/api/v1/fixed-deposits?id=${encodedId}`
        : kind === "vehicles"
        ? `/api/v1/vehicles?id=${encodedId}`
        : `/api/v1/wealth?kind=${encodedKind}&id=${encodedId}`;
    try {
      const res = await fetch(endpoint, { method: "DELETE" });
      if (res.ok) {
        showToast("Record deleted.", "success");
        if (kind === "life_events") {
          setLifeEvents((prev) => prev.filter((x) => x.id !== id));
        } else if (kind === "journal") {
          setJournalEntries((prev) => prev.filter((x) => x.id !== id));
        } else if (kind === "documents") {
          setDocuments((prev) => prev.filter((x) => x.id !== id));
        } else {
          await reloadAll();
        }
      } else {
        const errJson = (await readJsonSafe(res)) as { error?: { message?: string } | string } | null;
        const errMsg =
          typeof errJson?.error === "string"
            ? errJson.error
            : errJson?.error?.message || "Failed to delete record.";
        showToast(errMsg, "error");
      }
    } catch {
      showToast("Network error deleting record.", "error");
    }
  };

  const handleDelete = (kind: WealthTab, id: string) => {
    setPendingDelete({ kind, id });
  };

  const handleAddLifeEvent = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!evTitle.trim()) return;
    setSaving(true);
    try {
      const res = await fetch("/api/v1/wealth/life-events", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          event_type: evType,
          title: evTitle.trim(),
          target_date: evDate,
          estimated_cost: Number(evCost) || 0,
          down_payment: Number(evDown) || 0,
        }),
      });
      if (!res.ok) {
        showToast("Failed to save life event.", "error");
        return;
      }
      setEvTitle("");
      setEvCost("");
      setEvDown("");
      showToast("Life event added!", "success");
      const refresh = await fetch("/api/v1/wealth/life-events");
      const json = (await readJsonSafe(refresh)) as { data?: { events?: LifeEventRow[] } } | null;
      if (refresh.ok && json?.data?.events) setLifeEvents(json.data.events);
    } catch {
      showToast("Network error saving life event.", "error");
    } finally {
      setSaving(false);
    }
  };

  const handleAddJournalEntry = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!jSymbol.trim() || !jThesis.trim()) return;
    setSaving(true);
    try {
      const res = await fetch("/api/v1/investments/journal", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          asset_class: jAssetClass,
          symbol_or_scheme: jSymbol.trim(),
          thesis: jThesis.trim(),
          expected_annual_return_pct: Number(jExpectedRet) || 12,
          exit_conditions: jExitCond.trim(),
        }),
      });
      if (!res.ok) {
        showToast("Failed to save investment journal entry.", "error");
        return;
      }
      setJSymbol("");
      setJThesis("");
      setJExitCond("");
      showToast("Investment thesis recorded!", "success");
      const refresh = await fetch("/api/v1/investments/journal");
      const json = (await readJsonSafe(refresh)) as { data?: { entries?: JournalEntryRow[] } } | null;
      if (refresh.ok && json?.data?.entries) setJournalEntries(json.data.entries);
    } catch {
      showToast("Network error saving investment journal entry.", "error");
    } finally {
      setSaving(false);
    }
  };

  const handleAddDocument = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!docTitle.trim()) return;
    setSaving(true);
    try {
      const submitDoc = async (allowDup: boolean) => {
        if (docFile) {
          const form = new FormData();
          form.append("document_type", docType);
          form.append("title", docTitle.trim());
          form.append("issuer_or_counterparty", docIssuer.trim());
          if (docNominee.trim()) form.append("nominee_or_beneficiary", docNominee.trim());
          if (docExpiry) form.append("expiry_date", docExpiry);
          if (docFy.trim()) form.append("financial_year", docFy.trim());
          if (docTags.trim()) form.append("tags", docTags.trim());
          if (docParentId) form.append("parent_document_id", docParentId);
          if (allowDup) form.append("allow_duplicate", "true");
          form.append("file", docFile);
          return fetch("/api/v1/wealth/documents", { method: "POST", body: form });
        }
        return fetch("/api/v1/wealth/documents", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            document_type: docType,
            title: docTitle.trim(),
            issuer_or_counterparty: docIssuer.trim(),
            nominee_or_beneficiary: docNominee.trim() || null,
            expiry_date: docExpiry || null,
            financial_year: docFy.trim() || null,
            tags: docTags.split(",").map((t) => t.trim()).filter(Boolean),
            parent_document_id: docParentId || null,
            allow_duplicate: allowDup,
          }),
        });
      };

      const res = await submitDoc(false);
      if (res.status === 409) {
        const dupJson = (await readJsonSafe(res)) as { error?: string } | null;
        setPendingDuplicateDoc({
          message: dupJson?.error || "Duplicate file detected with matching content hash.",
          confirmUpload: async () => {
            setSaving(true);
            try {
              const forcedRes = await submitDoc(true);
              if (!forcedRes.ok) {
                showToast("Failed to store document record.", "error");
                return;
              }
              setDocTitle("");
              setDocIssuer("");
              setDocNominee("");
              setDocExpiry("");
              setDocFy("");
              setDocTags("");
              setDocParentId("");
              setDocFile(null);
              showToast("Document added to vault!", "success");
              const refreshRes = await fetch("/api/v1/wealth/documents");
              const refreshJson = (await readJsonSafe(refreshRes)) as { data?: { documents?: DocumentVaultRow[] } } | null;
              if (refreshRes.ok && refreshJson?.data?.documents) setDocuments(refreshJson.data.documents);
            } catch {
              showToast("Network error uploading document.", "error");
            } finally {
              setSaving(false);
            }
          },
        });
        return;
      }
      if (!res.ok) {
        showToast("Failed to store document record.", "error");
        return;
      }
      setDocTitle("");
      setDocIssuer("");
      setDocNominee("");
      setDocExpiry("");
      setDocFy("");
      setDocTags("");
      setDocParentId("");
      setDocFile(null);
      showToast("Document added to vault!", "success");
      const refresh = await fetch("/api/v1/wealth/documents");
      const json = (await readJsonSafe(refresh)) as { data?: { documents?: DocumentVaultRow[] } } | null;
      if (refresh.ok && json?.data?.documents) setDocuments(json.data.documents);
    } catch {
      showToast("Network error saving document.", "error");
    } finally {
      setSaving(false);
    }
  };

  const handleOpenSignedDoc = async (id: string) => {
    try {
      const res = await fetch(`/api/v1/wealth/documents?signed_id=${encodeURIComponent(id)}`);
      const json = (await readJsonSafe(res)) as { data?: { signedUrl?: string } } | null;
      if (res.ok && json?.data?.signedUrl) {
        try {
          const parsed = new URL(json.data.signedUrl);
          if (parsed.protocol === "https:" || parsed.protocol === "http:") {
            window.open(parsed.toString(), "_blank", "noopener,noreferrer");
            return;
          }
        } catch {
          // Invalid URL
        }
        showToast("Received invalid attachment URL.", "error");
      } else if (res.status === 404) {
        showToast("No private file attachment stored for this entry.", "warning");
      } else {
        showToast("Could not retrieve document attachment.", "error");
      }
    } catch {
      showToast("Network error retrieving document attachment.", "error");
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

        {vaultWarnings.length > 0 && (
          <div
            role="alert"
            className="rounded-xl border border-amber-500/40 bg-amber-500/10 px-4 py-3 text-xs text-amber-200 space-y-1"
          >
            <div className="font-semibold">Some wealth modules are currently unavailable:</div>
            {vaultWarnings.map((warning) => (
              <div key={warning}>{warning}</div>
            ))}
          </div>
        )}

        {/* Summary Strip */}
        {loading ? (
          <div aria-busy="true" className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">
            <StatCardSkeleton />
            <StatCardSkeleton />
            <StatCardSkeleton />
            <StatCardSkeleton />
          </div>
        ) : (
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
        )}

        {/* Sub-tabs */}
        <div className="flex flex-wrap gap-2">
          {(
            [
              { id: "real_estate", label: "Real Estate", icon: Building2 },
              { id: "fixed_deposits", label: "Fixed Deposits", icon: Landmark },
              { id: "vehicles", label: "Vehicles", icon: Car },
              { id: "insurance", label: "Insurance", icon: Shield },
              { id: "retirement", label: "Retirement (EPF/PPF/NPS)", icon: PiggyBank },
              { id: "life_events", label: "Life Events", icon: Compass },
              { id: "journal", label: "Decision Journal", icon: BookMarked },
              { id: "passive_income", label: "Passive Income", icon: Coins },
              { id: "documents", label: "Document Vault", icon: FileLock2 },
              { id: "nominees", label: "Nominee Matrix", icon: Users },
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

            {loading ? (
              <CardSkeleton rows={4} />
            ) : properties.length === 0 ? (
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

        {/* FIXED DEPOSITS */}
        {tab === "fixed_deposits" && (
          <div className="space-y-4">
            <Card className="p-4 flex flex-wrap gap-4 text-xs font-mono">
              <div>Active Principal: <strong>{formatINRClean(fdSummary.totalPrincipal || 0)}</strong></div>
              <div>Projected Maturity: <strong className="text-emerald-400">{formatINRClean(fdSummary.totalMaturityValue || 0)}</strong></div>
              <div>Maturing in 60d: <strong>{fdSummary.maturingWithin60d || 0}</strong></div>
            </Card>
            <Card className="p-5">
              <form onSubmit={handleAddFd} className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">
                <input required placeholder="Bank (e.g. SBI, HDFC)" value={fdBank} onChange={(e) => setFdBank(e.target.value)} className="px-3 py-2 rounded-xl border border-[var(--app-border)] bg-[var(--app-bg)] text-xs" />
                <input placeholder="FD Name / Receipt Ref" value={fdName} onChange={(e) => setFdName(e.target.value)} className="px-3 py-2 rounded-xl border border-[var(--app-border)] bg-[var(--app-bg)] text-xs" />
                <input required type="number" min={1} placeholder="Principal (₹)" value={fdPrincipal} onChange={(e) => setFdPrincipal(e.target.value)} className="px-3 py-2 rounded-xl border border-[var(--app-border)] bg-[var(--app-bg)] text-xs font-mono" />
                <input required type="number" step="0.05" min={0} placeholder="Rate % p.a." value={fdRate} onChange={(e) => setFdRate(e.target.value)} className="px-3 py-2 rounded-xl border border-[var(--app-border)] bg-[var(--app-bg)] text-xs font-mono" />
                <select value={fdComp} onChange={(e) => setFdComp(e.target.value)} className="px-3 py-2 rounded-xl border border-[var(--app-border)] bg-[var(--app-bg)] text-xs">
                  <option value="QUARTERLY">Quarterly Compounding</option>
                  <option value="MONTHLY">Monthly Compounding</option>
                  <option value="HALF_YEARLY">Half-Yearly Compounding</option>
                  <option value="ANNUAL">Annual Compounding</option>
                </select>
                <input type="date" required value={fdStart} onChange={(e) => setFdStart(e.target.value)} className="px-3 py-2 rounded-xl border border-[var(--app-border)] bg-[var(--app-bg)] text-xs font-mono" />
                <input type="date" required value={fdMat} onChange={(e) => setFdMat(e.target.value)} className="px-3 py-2 rounded-xl border border-[var(--app-border)] bg-[var(--app-bg)] text-xs font-mono" />
                <Button type="submit" size="sm" variant="primary" loading={saving} icon={<Plus size={14} />}>Add FD</Button>
              </form>
            </Card>
            <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
              {fixedDeposits.map((fd) => (
                <Card key={fd.id} className="p-4 flex items-start justify-between gap-3">
                  <div className="space-y-1">
                    <div className="font-bold text-sm">
                      {fd.deposit_name || fd.bank_name} <Badge variant="neutral">{fd.interest_rate_pct}%</Badge>
                    </div>
                    <div className="text-xs font-mono text-[var(--app-muted)]">
                      Principal: {formatINRClean(fd.principal_amount)} · Maturity: {formatINRClean(fd.computed_maturity_amount || fd.maturity_amount || 0)} ({fd.maturity_date})
                    </div>
                    {fd.premature_withdrawal_estimate && (
                      <div className="text-[11px] text-amber-400 font-mono">
                        Premature Withdrawal Est: {formatINRClean(fd.premature_withdrawal_estimate.premature_value)} (Penalty {fd.premature_penalty_pct}%)
                      </div>
                    )}
                  </div>
                  <button type="button" aria-label={`Delete ${fd.deposit_name || fd.bank_name}`} onClick={() => void handleDelete("fixed_deposits", fd.id)} className="p-2 rounded-lg text-rose-400 hover:bg-rose-500/10 cursor-pointer">
                    <Trash2 size={14} />
                  </button>
                </Card>
              ))}
            </div>
          </div>
        )}

        {/* VEHICLES */}
        {tab === "vehicles" && (
          <div className="space-y-4">
            <Card className="p-5">
              <form onSubmit={handleAddVehicle} className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-6 gap-3">
                <input required placeholder="Vehicle Name (e.g. Creta SX)" value={vehName} onChange={(e) => setVehName(e.target.value)} className="px-3 py-2 rounded-xl border border-[var(--app-border)] bg-[var(--app-bg)] text-xs" />
                <select value={vehType} onChange={(e) => setVehType(e.target.value)} className="px-3 py-2 rounded-xl border border-[var(--app-border)] bg-[var(--app-bg)] text-xs">
                  <option value="CAR">Car</option>
                  <option value="TWO_WHEELER">Two Wheeler</option>
                  <option value="EV">Electric Vehicle</option>
                  <option value="OTHER">Other</option>
                </select>
                <input required type="number" min={0} placeholder="Purchase Cost (₹)" value={vehCost} onChange={(e) => setVehCost(e.target.value)} className="px-3 py-2 rounded-xl border border-[var(--app-border)] bg-[var(--app-bg)] text-xs font-mono" />
                <input type="number" min={0} placeholder="Current Value (₹)" value={vehVal} onChange={(e) => setVehVal(e.target.value)} className="px-3 py-2 rounded-xl border border-[var(--app-border)] bg-[var(--app-bg)] text-xs font-mono" />
                <input type="number" min={0} max={100} placeholder="Dep %/yr" value={vehDep} onChange={(e) => setVehDep(e.target.value)} className="px-3 py-2 rounded-xl border border-[var(--app-border)] bg-[var(--app-bg)] text-xs font-mono" />
                <Button type="submit" size="sm" variant="primary" loading={saving} icon={<Plus size={14} />}>Add Vehicle</Button>
              </form>
            </Card>
            <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
              {vehicles.map((v) => (
                <Card key={v.id} className="p-4 flex items-start justify-between gap-3">
                  <div className="space-y-1">
                    <div className="font-bold text-sm">{v.name} <Badge variant="neutral">{v.vehicle_type}</Badge></div>
                    <div className="text-xs font-mono text-[var(--app-muted)]">
                      Current Valuation: {formatINRClean(v.current_estimated_value)} · Cost: {formatINRClean(v.purchase_cost)}
                    </div>
                  </div>
                  <button type="button" aria-label={`Delete ${v.name}`} onClick={() => void handleDelete("vehicles", v.id)} className="p-2 rounded-lg text-rose-400 hover:bg-rose-500/10 cursor-pointer">
                    <Trash2 size={14} />
                  </button>
                </Card>
              ))}
            </div>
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
                <div className="flex flex-wrap gap-4 text-[11px] font-mono text-[var(--app-muted)]">
                  {insuranceAnalysis.total_annual_premium !== undefined && (
                    <span>Normalized Annual Premium: <strong className="text-[var(--app-fg)]">{formatINRClean(insuranceAnalysis.total_annual_premium)}</strong></span>
                  )}
                  {(insuranceAnalysis.upcoming_renewals_60d?.length || 0) > 0 && (
                    <span className="text-amber-400">
                      Renewals in 60d: {insuranceAnalysis.upcoming_renewals_60d!.map((r) => `${r.policy_name} (${r.renewal_date})`).join(", ")}
                    </span>
                  )}
                </div>
              </Card>
            )}

            <Card className="p-5">
              {editingPolicyId && (
                <div className="mb-2 flex items-center justify-between text-xs text-emerald-400">
                  <span>Editing existing policy</span>
                  <button type="button" onClick={() => setEditingPolicyId(null)} className="hover:underline cursor-pointer">Cancel</button>
                </div>
              )}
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
                  <option value="MOTOR">Motor Insurance</option>
                  <option value="HOME">Home Insurance</option>
                  <option value="OTHER">Other Insurance</option>
                </select>
                <input
                  placeholder="Policy Number (Masked e.g. XXXX8921)"
                  value={polNumberMasked}
                  onChange={(e) => setPolNumberMasked(e.target.value)}
                  className="px-3 py-2 rounded-xl border border-[var(--app-border)] bg-[var(--app-bg)] text-xs font-mono"
                />
                <input
                  type="number"
                  min={0}
                  placeholder="Sum Assured / Cover (₹)"
                  value={polCover}
                  onChange={(e) => setPolCover(e.target.value)}
                  className="px-3 py-2 rounded-xl border border-[var(--app-border)] bg-[var(--app-bg)] text-xs font-mono"
                />
                <div className="flex gap-2">
                  <input
                    type="number"
                    min={0}
                    placeholder="Premium (₹)"
                    value={polPremium}
                    onChange={(e) => setPolPremium(e.target.value)}
                    className="flex-1 px-3 py-2 rounded-xl border border-[var(--app-border)] bg-[var(--app-bg)] text-xs font-mono"
                  />
                  <select value={polFreq} onChange={(e) => setPolFreq(e.target.value as typeof polFreq)} className="px-2 py-2 rounded-xl border border-[var(--app-border)] bg-[var(--app-bg)] text-xs">
                    <option value="ANNUAL">Annual</option>
                    <option value="HALF_YEARLY">Half-Yearly</option>
                    <option value="QUARTERLY">Quarterly</option>
                    <option value="MONTHLY">Monthly</option>
                    <option value="SINGLE">Single</option>
                  </select>
                </div>
                <input
                  type="date"
                  value={polRenewal}
                  onChange={(e) => setPolRenewal(e.target.value)}
                  className="px-3 py-2 rounded-xl border border-[var(--app-border)] bg-[var(--app-bg)] text-xs"
                />
                <div className="flex gap-2">
                  <input
                    placeholder="Nominee Name"
                    value={polNominee}
                    onChange={(e) => setPolNominee(e.target.value)}
                    className="flex-1 px-3 py-2 rounded-xl border border-[var(--app-border)] bg-[var(--app-bg)] text-xs"
                  />
                  <Button type="submit" size="sm" variant="primary" loading={saving} icon={<Plus size={14} />}>
                    {editingPolicyId ? "Save" : "Add"}
                  </Button>
                </div>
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
                  <div className="flex items-center gap-1">
                    <button
                      type="button"
                      aria-label={`Edit ${pol.policy_name}`}
                      onClick={() => {
                        setEditingPolicyId(pol.id);
                        setPolName(pol.policy_name);
                        setPolProvider(pol.provider || "");
                        setPolType(pol.policy_type as typeof polType);
                        setPolNumberMasked(pol.policy_number_masked || "");
                        setPolCover(String(pol.coverage_amount));
                        setPolPremium(String(pol.premium_amount));
                        setPolFreq((pol.premium_frequency as typeof polFreq) || "ANNUAL");
                        setPolRenewal(pol.renewal_date || "");
                        setPolNominee(pol.nominee_name || "");
                      }}
                      className="p-2 rounded-lg text-[var(--app-muted)] hover:text-[var(--app-fg)] cursor-pointer"
                    >
                      <Pencil size={14} />
                    </button>
                    <button
                      type="button"
                      aria-label={`Delete ${pol.policy_name}`}
                      onClick={() => void handleDelete("insurance", pol.id)}
                      className="p-2 rounded-lg text-rose-400 hover:bg-rose-500/10 cursor-pointer"
                    >
                      <Trash2 size={14} />
                    </button>
                  </div>
                </Card>
              ))}
            </div>
          </div>
        )}

        {/* LIFE EVENTS MANAGER */}
        {tab === "life_events" && (
          <div className="space-y-4">
            <Card className="p-5">
              <form onSubmit={handleAddLifeEvent} className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-5 gap-3">
                <input
                  required
                  placeholder="Milestone Title (e.g. Home Down Payment)"
                  value={evTitle}
                  onChange={(e) => setEvTitle(e.target.value)}
                  className="px-3 py-2 rounded-xl border border-[var(--app-border)] bg-[var(--app-bg)] text-xs"
                />
                <select
                  value={evType}
                  onChange={(e) => setEvType(e.target.value)}
                  className="px-3 py-2 rounded-xl border border-[var(--app-border)] bg-[var(--app-bg)] text-xs"
                >
                  <option value="HOME_PURCHASE">Home Purchase</option>
                  <option value="VEHICLE_PURCHASE">Vehicle Purchase</option>
                  <option value="EDUCATION">Education</option>
                  <option value="MARRIAGE">Marriage</option>
                  <option value="EMERGENCY_RESERVE">Emergency Reserve</option>
                  <option value="RETIREMENT">Retirement</option>
                </select>
                <input
                  type="date"
                  required
                  value={evDate}
                  onChange={(e) => setEvDate(e.target.value)}
                  className="px-3 py-2 rounded-xl border border-[var(--app-border)] bg-[var(--app-bg)] text-xs font-mono"
                />
                <input
                  type="number"
                  min={0}
                  required
                  placeholder="Estimated Cost (₹)"
                  value={evCost}
                  onChange={(e) => setEvCost(e.target.value)}
                  className="px-3 py-2 rounded-xl border border-[var(--app-border)] bg-[var(--app-bg)] text-xs font-mono"
                />
                <div className="flex gap-2">
                  <input
                    type="number"
                    min={0}
                    placeholder="Down Payment (₹)"
                    value={evDown}
                    onChange={(e) => setEvDown(e.target.value)}
                    className="w-full px-3 py-2 rounded-xl border border-[var(--app-border)] bg-[var(--app-bg)] text-xs font-mono"
                  />
                  <Button type="submit" size="sm" variant="primary" loading={saving} icon={<Plus size={14} />}>
                    Add
                  </Button>
                </div>
              </form>
            </Card>
            <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
              {lifeEvents.map((ev) => (
                <Card key={ev.id} className="p-4 flex items-start justify-between gap-3">
                  <div className="space-y-1">
                    <div className="font-bold text-sm">
                      {ev.title} <Badge variant="neutral">{ev.event_type}</Badge>
                    </div>
                    <div className="text-xs font-mono text-[var(--app-muted)]">
                      Target: {ev.target_date} · Cost: {formatINRClean(ev.estimated_cost)} · Loan Gap:{" "}
                      {formatINRClean(ev.loan_requirement)}
                    </div>
                  </div>
                  <button
                    type="button"
                    aria-label={`Delete ${ev.title}`}
                    onClick={() => void handleDelete("life_events", ev.id)}
                    className="p-2 rounded-lg text-rose-400 hover:bg-rose-500/10 cursor-pointer"
                  >
                    <Trash2 size={14} />
                  </button>
                </Card>
              ))}
            </div>
          </div>
        )}

        {/* INVESTMENT DECISION JOURNAL */}
        {tab === "journal" && (
          <div className="space-y-4">
            <Card className="p-5">
              <form onSubmit={handleAddJournalEntry} className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-5 gap-3">
                <select
                  value={jAssetClass}
                  onChange={(e) => setJAssetClass(e.target.value)}
                  className="px-3 py-2 rounded-xl border border-[var(--app-border)] bg-[var(--app-bg)] text-xs"
                >
                  <option value="STOCK">Stock</option>
                  <option value="MUTUAL_FUND">Mutual Fund</option>
                  <option value="BOND">Bond</option>
                  <option value="BULLION">Bullion / Gold</option>
                </select>
                <input
                  required
                  placeholder="Symbol / Scheme (e.g. TCS)"
                  value={jSymbol}
                  onChange={(e) => setJSymbol(e.target.value)}
                  className="px-3 py-2 rounded-xl border border-[var(--app-border)] bg-[var(--app-bg)] text-xs"
                />
                <input
                  required
                  placeholder="Investment Thesis"
                  value={jThesis}
                  onChange={(e) => setJThesis(e.target.value)}
                  className="px-3 py-2 rounded-xl border border-[var(--app-border)] bg-[var(--app-bg)] text-xs"
                />
                <input
                  type="number"
                  step="0.5"
                  placeholder="Expected Return % p.a."
                  value={jExpectedRet}
                  onChange={(e) => setJExpectedRet(e.target.value)}
                  className="px-3 py-2 rounded-xl border border-[var(--app-border)] bg-[var(--app-bg)] text-xs font-mono"
                />
                <div className="flex gap-2">
                  <input
                    placeholder="Exit Conditions"
                    value={jExitCond}
                    onChange={(e) => setJExitCond(e.target.value)}
                    className="w-full px-3 py-2 rounded-xl border border-[var(--app-border)] bg-[var(--app-bg)] text-xs"
                  />
                  <Button type="submit" size="sm" variant="primary" loading={saving} icon={<Plus size={14} />}>
                    Log
                  </Button>
                </div>
              </form>
            </Card>
            <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
              {journalEntries.map((entry) => (
                <Card key={entry.id} className="p-4 flex items-start justify-between gap-3">
                  <div className="space-y-1">
                    <div className="font-bold text-sm">
                      {entry.symbol_or_scheme} <Badge variant="neutral">{entry.asset_class}</Badge>
                    </div>
                    <p className="text-xs text-[var(--app-muted)]">{entry.thesis}</p>
                    <div className="text-[11px] font-mono text-[var(--app-muted)]">
                      Target: {entry.expected_annual_return_pct}% p.a.
                      {entry.actual_return_pct !== null
                        ? ` · Matched Holding Return: ${entry.actual_return_pct}% (Variance: ${
                            (entry.variance_vs_expected_pct || 0) >= 0 ? "+" : ""
                          }${entry.variance_vs_expected_pct}%)`
                        : " · No matched active holding yet"}
                    </div>
                  </div>
                  <button
                    type="button"
                    aria-label={`Delete ${entry.symbol_or_scheme}`}
                    onClick={() => void handleDelete("journal", entry.id)}
                    className="p-2 rounded-lg text-rose-400 hover:bg-rose-500/10 cursor-pointer"
                  >
                    <Trash2 size={14} />
                  </button>
                </Card>
              ))}
            </div>
          </div>
        )}

        {/* PASSIVE INCOME TRACKER */}
        {tab === "passive_income" && (
          <div className="space-y-4">
            {passiveIncome ? (
              <>
                <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                  <Card className="p-5 space-y-2">
                    <div className="text-[11px] font-mono uppercase text-emerald-600 dark:text-emerald-400">
                      Confirmed Received Passive Income
                    </div>
                    <div className="text-2xl font-extrabold font-mono">
                      {formatINRClean(passiveIncome.confirmedReceived.total)}
                    </div>
                    <div className="text-xs font-mono text-[var(--app-muted)]">
                      Dividends: {formatINRClean(passiveIncome.confirmedReceived.dividends)} · Interest/Coupons:{" "}
                      {formatINRClean(passiveIncome.confirmedReceived.interestAndCoupons)} · Rental:{" "}
                      {formatINRClean(passiveIncome.confirmedReceived.rentalIncome)}
                    </div>
                  </Card>
                  <Card className="p-5 space-y-2">
                    <div className="text-[11px] font-mono uppercase text-sky-500">
                      Expected Annual Passive Run-Rate (Estimated)
                    </div>
                    <div className="text-2xl font-extrabold font-mono">
                      {formatINRClean(passiveIncome.expectedAnnualRunRate.totalGrossAnnual)}
                    </div>
                    <div className="text-xs font-mono text-[var(--app-muted)]">
                      Bond Coupons: {formatINRClean(passiveIncome.expectedAnnualRunRate.bondCouponsAndFdInterest)} · Gross Rent:{" "}
                      {formatINRClean(passiveIncome.expectedAnnualRunRate.grossRentalIncome)} (~
                      {formatINRClean(passiveIncome.expectedAnnualRunRate.estimatedMonthlyAverage)}/mo)
                    </div>
                  </Card>
                </div>
                <Card className="p-4 space-y-2">
                  <div className="text-xs font-bold">Recent Confirmed Passive Receipts</div>
                  {passiveIncome.recentConfirmed.length === 0 ? (
                    <div className="text-xs text-[var(--app-muted)]">No confirmed passive income entries recorded yet.</div>
                  ) : (
                    passiveIncome.recentConfirmed.map((item) => (
                      <div key={item.id} className="flex items-center justify-between text-xs py-1 border-b border-[var(--app-border-subtle)] last:border-0">
                        <span>
                          <span className="font-mono text-[var(--app-muted)] mr-2">{item.date}</span>
                          {item.title}
                        </span>
                        <span className="font-mono font-bold text-emerald-500">+{formatINRClean(item.amount)}</span>
                      </div>
                    ))
                  )}
                </Card>
              </>
            ) : (
              <div className="text-xs text-[var(--app-muted)]">Aggregating passive income streams...</div>
            )}
          </div>
        )}

        {/* FINANCIAL DOCUMENT & ESTATE NOMINEE VAULT */}
        {tab === "documents" && (
          <div className="space-y-4">
            <Card className="p-5">
              <form onSubmit={handleAddDocument} className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-5 gap-3">
                <select
                  value={docType}
                  onChange={(e) => setDocType(e.target.value)}
                  className="px-3 py-2 rounded-xl border border-[var(--app-border)] bg-[var(--app-bg)] text-xs"
                >
                  <option value="INSURANCE_POLICY">Insurance Policy</option>
                  <option value="ESTATE_NOMINEE">Estate &amp; Nominee Record</option>
                  <option value="PROPERTY_DOCUMENT">Property Deed / Record</option>
                  <option value="LOAN_DOCUMENT">Loan Agreement</option>
                  <option value="TAX_DOCUMENT">Tax / ITR Document</option>
                  <option value="BANK_STATEMENT">Bank Statement</option>
                  <option value="INVESTMENT_STATEMENT">Investment / CAS Statement</option>
                  <option value="RECEIPT">Financial Receipt</option>
                </select>
                <input
                  required
                  placeholder="Document / Asset Title"
                  value={docTitle}
                  onChange={(e) => setDocTitle(e.target.value)}
                  className="px-3 py-2 rounded-xl border border-[var(--app-border)] bg-[var(--app-bg)] text-xs"
                />
                <input
                  placeholder="Issuer / Custodian (e.g. HDFC)"
                  value={docIssuer}
                  onChange={(e) => setDocIssuer(e.target.value)}
                  className="px-3 py-2 rounded-xl border border-[var(--app-border)] bg-[var(--app-bg)] text-xs"
                />
                <input
                  placeholder="Registered Nominee / Beneficiary"
                  value={docNominee}
                  onChange={(e) => setDocNominee(e.target.value)}
                  className="px-3 py-2 rounded-xl border border-[var(--app-border)] bg-[var(--app-bg)] text-xs"
                />
                <div className="flex gap-2 items-center">
                  <input
                    type="date"
                    title="Expiry / Renewal Date"
                    value={docExpiry}
                    onChange={(e) => setDocExpiry(e.target.value)}
                    className="w-full px-2.5 py-2 rounded-xl border border-[var(--app-border)] bg-[var(--app-bg)] text-xs font-mono"
                  />
                  <Button type="submit" size="sm" variant="primary" loading={saving} icon={<Plus size={14} />}>
                    Save
                  </Button>
                </div>
                <div className="sm:col-span-2 lg:col-span-5 grid grid-cols-1 sm:grid-cols-3 gap-2.5 pt-1">
                  <input
                    placeholder="Financial Year (e.g. FY2026-27)"
                    value={docFy}
                    onChange={(e) => setDocFy(e.target.value)}
                    className="px-3 py-1.5 rounded-xl border border-[var(--app-border)] bg-[var(--app-bg)] text-xs"
                  />
                  <input
                    placeholder="Tags (comma-separated, e.g. 80D, health)"
                    value={docTags}
                    onChange={(e) => setDocTags(e.target.value)}
                    className="px-3 py-1.5 rounded-xl border border-[var(--app-border)] bg-[var(--app-bg)] text-xs"
                  />
                  <select
                    value={docParentId}
                    onChange={(e) => setDocParentId(e.target.value)}
                    className="px-3 py-1.5 rounded-xl border border-[var(--app-border)] bg-[var(--app-bg)] text-xs"
                  >
                    <option value="">New Document (v1)</option>
                    {documents.map((d) => (
                      <option key={d.id} value={d.id}>
                        New version of: {d.title}
                      </option>
                    ))}
                  </select>
                </div>
                <div className="sm:col-span-2 lg:col-span-5 flex items-center justify-between gap-3 pt-1">
                  <input
                    type="file"
                    accept=".pdf,.png,.jpg,.jpeg,.csv,.xlsx"
                    onChange={(e) => setDocFile(e.target.files?.[0] || null)}
                    className="text-xs text-[var(--app-muted)]"
                  />
                  <span className="text-[11px] font-mono text-[var(--app-muted)]">
                    Private encrypted vault (`financial-vault`, max 10 MB, short-lived signed access only)
                  </span>
                </div>
              </form>
            </Card>
            <div className="flex flex-wrap items-center gap-2">
              <div className="relative flex-1 min-w-[200px]">
                <Search size={13} className="absolute left-3 top-1/2 -translate-y-1/2 text-[var(--app-muted)]" />
                <input
                  placeholder="Search vault documents by title, issuer, or tag..."
                  value={docSearchQ}
                  onChange={(e) => setDocSearchQ(e.target.value)}
                  className="w-full pl-8 pr-3 py-1.5 rounded-xl border border-[var(--app-border)] bg-[var(--app-card)] text-xs"
                />
              </div>
              <input
                placeholder="Filter FY (e.g. FY2026-27)"
                value={docFilterFy}
                onChange={(e) => setDocFilterFy(e.target.value)}
                className="w-44 px-3 py-1.5 rounded-xl border border-[var(--app-border)] bg-[var(--app-card)] text-xs font-mono"
              />
            </div>
            <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
              {documents.map((doc) => (
                <Card key={doc.id} className="p-4 flex items-start justify-between gap-3">
                  <div className="space-y-1">
                    <div className="font-bold text-sm">
                      {doc.title} <Badge variant="neutral">{doc.document_type}</Badge>
                    </div>
                    <div className="text-xs text-[var(--app-muted)]">
                      {doc.issuer_or_counterparty || "User Record"}
                      {doc.nominee_or_beneficiary ? ` · Nominee: ${doc.nominee_or_beneficiary}` : ""}
                      {doc.expiry_date ? ` · Expires: ${doc.expiry_date}` : ""}
                    </div>
                    {doc.storage_path && (
                      <button
                        type="button"
                        onClick={() => void handleOpenSignedDoc(doc.id)}
                        className="text-[11px] font-mono text-emerald-500 hover:underline cursor-pointer"
                      >
                        Open Private Document ({doc.file_name || "file"})
                      </button>
                    )}
                  </div>
                  <button
                    type="button"
                    aria-label={`Delete ${doc.title}`}
                    onClick={() => void handleDelete("documents", doc.id)}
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
                <div className="space-y-3 pt-2">
                  <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 text-xs font-mono">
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
                  <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] font-mono">
                    <span className="text-[var(--app-muted)]">
                      {retirementAnalysis.corpus_depletion_age
                        ? `Estimated corpus depletion age: ${retirementAnalysis.corpus_depletion_age} (post-retirement withdrawal schedule active)`
                        : "Corpus sustains withdrawals past age 90 under base return/inflation assumptions"}
                    </span>
                    <button
                      type="button"
                      onClick={() => void handleSaveRetirementAssumptions()}
                      className="px-2.5 py-1 rounded-lg border border-emerald-500/40 text-emerald-400 hover:bg-emerald-500/10 cursor-pointer"
                    >
                      Save Retirement Plan
                    </button>
                  </div>
                  {retirementForecastBands && (
                    <div className="grid grid-cols-1 sm:grid-cols-3 lg:grid-cols-5 gap-2 text-[11px] font-mono">
                      <div className="p-2.5 rounded-lg border border-[var(--app-border)] bg-[var(--app-card-subtle)]">
                        <div className="text-[var(--app-muted)]">Pessimistic Corpus</div>
                        <div className="font-bold text-rose-400">{formatINRClean(retirementForecastBands.adverse_case?.nominal_wealth || 0)}</div>
                      </div>
                      <div className="p-2.5 rounded-lg border border-[var(--app-border)] bg-[var(--app-card-subtle)]">
                        <div className="text-[var(--app-muted)]">Base Case Corpus</div>
                        <div className="font-bold">{formatINRClean(retirementForecastBands.base_case?.nominal_wealth || 0)}</div>
                      </div>
                      <div className="p-2.5 rounded-lg border border-[var(--app-border)] bg-[var(--app-card-subtle)]">
                        <div className="text-[var(--app-muted)]">Optimistic Corpus</div>
                        <div className="font-bold text-emerald-400">{formatINRClean(retirementForecastBands.best_case?.nominal_wealth || 0)}</div>
                      </div>
                      <div className="p-2.5 rounded-lg border border-[var(--app-border)] bg-[var(--app-card-subtle)]">
                        <div className="text-[var(--app-muted)]">Early Retire (-5y, age {Math.max(currentAge + 1, retirementAge - 5)})</div>
                        <div className="font-bold">{formatINRClean(retirementForecastBands.earlyMinus5 || 0)}</div>
                      </div>
                      <div className="p-2.5 rounded-lg border border-[var(--app-border)] bg-[var(--app-card-subtle)]">
                        <div className="text-[var(--app-muted)]">Delayed Retire (+5y, age {Math.min(85, retirementAge + 5)})</div>
                        <div className="font-bold text-sky-400">{formatINRClean(retirementForecastBands.delayedPlus5 || 0)}</div>
                      </div>
                    </div>
                  )}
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

        {/* NOMINEE & ESTATE COVERAGE MATRIX */}
        {tab === "nominees" && (
          <div className="space-y-4">
            {nomineesData ? (
              <>
                <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 text-xs font-mono">
                  <Card className="p-4">
                    <div className="text-[var(--app-muted)]">Tracked Assets</div>
                    <div className="text-lg font-bold">{nomineesData.summary.totalAssetsTracked}</div>
                  </Card>
                  <Card className="p-4">
                    <div className="text-[var(--app-muted)]">Nominee Coverage</div>
                    <div className="text-lg font-bold text-emerald-400">{nomineesData.summary.coveragePct}%</div>
                  </Card>
                  <Card className="p-4">
                    <div className="text-[var(--app-muted)]">Missing Nominees</div>
                    <div className="text-lg font-bold text-amber-400">{nomineesData.summary.missingCount}</div>
                  </Card>
                  <Card className="p-4">
                    <div className="text-[var(--app-muted)]">Estate Vault Records</div>
                    <div className="text-lg font-bold">{nomineesData.summary.estateDocumentsCount}</div>
                  </Card>
                </div>
                <Card className="p-4 overflow-x-auto">
                  <table className="w-full text-xs">
                    <thead className="text-[var(--app-muted)] border-b border-[var(--app-border)]">
                      <tr>
                        <th className="py-2 px-2 text-left">Asset Class</th>
                        <th className="py-2 px-2 text-left">Asset / Policy</th>
                        <th className="py-2 px-2 text-left">Nominee</th>
                        <th className="py-2 px-2 text-left">Status</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-[var(--app-border-subtle)]">
                      {nomineesData.items.map((item) => (
                        <tr key={`${item.assetClass}-${item.id}`}>
                          <td className="py-2 px-2 font-mono text-[11px]">{item.assetClass}</td>
                          <td className="py-2 px-2 font-semibold">{item.name}</td>
                          <td className="py-2 px-2 text-[var(--app-muted)]">
                            {item.nomineeName ? `${item.nomineeName}${item.nomineeRelation ? ` (${item.nomineeRelation})` : ""}` : "—"}
                          </td>
                          <td className="py-2 px-2">
                            <span className={`px-2 py-0.5 rounded text-[10px] font-semibold ${item.hasNominee ? "bg-emerald-500/15 text-emerald-400" : "bg-amber-500/15 text-amber-400"}`}>
                              {item.hasNominee ? "Nominated" : "Missing"}
                            </span>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </Card>
              </>
            ) : (
              <CardSkeleton rows={4} />
            )}
          </div>
        )}
      </div>

      <Modal
        isOpen={Boolean(pendingDuplicateDoc)}
        onClose={() => setPendingDuplicateDoc(null)}
        title="Duplicate Document Detected"
        description="A document with this exact SHA-256 content hash already exists in your vault."
        size="sm"
        footer={
          <div className="flex items-center justify-end gap-2">
            <Button variant="ghost" size="sm" onClick={() => setPendingDuplicateDoc(null)}>
              Cancel
            </Button>
            <Button
              variant="primary"
              size="sm"
              onClick={() => {
                const action = pendingDuplicateDoc?.confirmUpload;
                setPendingDuplicateDoc(null);
                if (action) void action();
              }}
            >
              Upload Anyway
            </Button>
          </div>
        }
      >
        <p className="text-xs text-[var(--app-muted)] leading-relaxed">
          {pendingDuplicateDoc?.message}
        </p>
      </Modal>

      <Modal
        isOpen={Boolean(pendingDelete)}
        onClose={() => {
          if (!deletingRecord) setPendingDelete(null);
        }}
        title="Delete Vault Record"
        description="Are you sure you want to permanently remove this record from your Wealth Vault?"
        size="sm"
        footer={
          <div className="flex items-center justify-end gap-2">
            <Button variant="ghost" size="sm" disabled={deletingRecord} onClick={() => setPendingDelete(null)}>
              Cancel
            </Button>
            <Button
              variant="danger"
              size="sm"
              loading={deletingRecord}
              onClick={async () => {
                if (!pendingDelete || deletingRecord) return;
                setDeletingRecord(true);
                try {
                  await executeDelete(pendingDelete.kind, pendingDelete.id);
                  setPendingDelete(null);
                } finally {
                  setDeletingRecord(false);
                }
              }}
            >
              Delete Record
            </Button>
          </div>
        }
      >
        <p className="text-xs text-[var(--app-muted)] leading-relaxed">
          This action cannot be undone.
        </p>
      </Modal>
    </div>
  );
}
