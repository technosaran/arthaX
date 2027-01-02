"use client";

import React, { useState, useMemo, useCallback, useEffect } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  ReceiptIndianRupee,
  Scissors,
  Calculator,
  TrendingDown,
  ShieldCheck,
  RefreshCw,
  CheckCircle2,
  Layers,
  Check,
  Calendar,
  SlidersHorizontal,
  Plus,
  RotateCcw,
  Download,
  Upload,
  AlertTriangle,
  ChevronDown,
} from "lucide-react";
import { PageHeader } from "@/components/ui/PageHeader";
import { Button } from "@/components/ui/Button";
import { Badge, BadgeVariant } from "@/components/ui/Badge";
import { StatCard } from "@/components/ui/StatCard";
import { Card } from "@/components/ui/Card";
import { SegmentedControl } from "@/components/ui/SegmentedControl";
import { Skeleton, StatCardSkeleton } from "@/components/ui/Skeleton";
import {
  TaxRegimeComparisonData,
  TaxRulesConfigResponse,
  useTaxAnalysisQuery,
  useTaxRulesConfigQuery,
} from "@/hooks/usePortfolioQueries";
import { useAuth } from "@/context/AuthContext";
import { useToast } from "@/context/ToastContext";
import { readJsonSafe, extractApiErrorMessage } from "@/utils/apiClient";
import EntityLogo from "@/components/EntityLogo";
import { formatINRWhole } from "@/utils/money";
import { formatDisplayDateTime } from "@/utils/monthUtils";
import {
  TaxRuleOverride,
  TaxRuleOverrideSchema,
  TaxRuleOverridesMap,
  TaxRuleOverridesMapSchema,
  TaxRuleSet,
  TaxSlab,
  getCurrentIndianAssessmentYear,
  getCurrentTaxYearPreset,
  resolveTaxYearPreset,
} from "@/utils/taxRules";
import { exportTaxReportPDF } from "@/utils/pdfExport";
import { escapeCsvCell } from "@/utils/csvExport";

const LOCAL_TAX_OVERRIDES_KEY = "arthax_tax_rule_overrides_v1";
const INPUT_CLS =
  "w-full px-3 py-1.5 rounded-lg border border-[var(--app-border)] bg-[var(--app-card-subtle)] font-mono text-xs text-[var(--app-fg)] focus:outline-hidden focus:border-emerald-500";

function formatRatePercent(rate: number): string {
  return `${Math.round(rate * 10000) / 100}%`;
}

function formatLakhs(amount: number): string {
  return amount >= 100000 && amount % 100000 === 0
    ? `₹${amount / 100000}L`
    : formatINRWhole(amount);
}

const ASSET_LABEL_MAP: Record<string, string> = {
  equity: "Stock",
  debt_fund: "Debt / Bond",
  bullion: "Bullion",
  crypto: "Crypto VDA",
  mutual_fund: "Equity MF",
};

interface TaxSectionProps {
  initialTab?: "overview" | "harvesting" | "rules";
  navigationSeq?: number;
  onNavigate?: (tab: string) => void;
}

export default function TaxSection({ initialTab = "harvesting", navigationSeq = 0, onNavigate }: TaxSectionProps) {
  const { user } = useAuth();
  const { showToast } = useToast();
  const queryClient = useQueryClient();

  const localOverridesStorageKey = useMemo(
    () => (user?.id ? `${LOCAL_TAX_OVERRIDES_KEY}:${user.id}` : ""),
    [user?.id]
  );

  const [manualTabState, setManualTabState] = useState<{
    forInitialTab: "overview" | "harvesting" | "rules";
    forNavSeq: number;
    tab: "harvesting" | "overview" | "rules";
  } | null>(null);
  const activeSubTab: "harvesting" | "overview" | "rules" =
    manualTabState &&
    manualTabState.forInitialTab === initialTab &&
    manualTabState.forNavSeq === navigationSeq
      ? manualTabState.tab
      : initialTab === "overview" || initialTab === "rules"
      ? initialTab
      : "harvesting";

  const currentAy = useMemo(() => getCurrentIndianAssessmentYear(), []);
  const availableAssessmentYears = useMemo(() => {
    const startYear = parseInt(currentAy.slice(0, 4), 10);
    return [0, 1, 2, 3].map((offset) => {
      const y = startYear - offset;
      return `${y}-${y + 1}`;
    });
  }, [currentAy]);
  const [selectedAssessmentYear, setSelectedAssessmentYear] = useState<string>(currentAy);
  const assessmentYear = availableAssessmentYears.includes(selectedAssessmentYear)
    ? selectedAssessmentYear
    : currentAy;
  const [slabRate, setSlabRate] = useState<number>(0.3);
  const [customOverrides, setCustomOverrides] = useState<TaxRuleOverridesMap>({});
  const [resetYears, setResetYears] = useState<Set<string>>(new Set());

  const [draftEdit, setDraftEdit] = useState<{ version: string; rules: TaxRuleSet } | null>(null);
  const [showManualEditor, setShowManualEditor] = useState(false);
  const [showExportMenu, setShowExportMenu] = useState(false);
  const [showMoreDeductions, setShowMoreDeductions] = useState(false);
  const [showTaxLots, setShowTaxLots] = useState(false);
  const exportMenuRef = React.useRef<HTMLDivElement | null>(null);
  const [jsonImportText, setJsonImportText] = useState("");
  const [showJsonImport, setShowJsonImport] = useState(false);
  const [isSavingRules, setIsSavingRules] = useState(false);
  const [isCheckingAutoUpdate, setIsCheckingAutoUpdate] = useState(false);
  const [pendingProposal, setPendingProposal] = useState<{
    assessmentYear: string;
    rulesVersion: string;
    statuteReference: string;
    source: string;
    citations: string[];
    override: TaxRuleOverride;
  } | null>(null);
  const [dismissedProposalVersion, setDismissedProposalVersion] = useState<string | null>(null);

  // Regime Comparison Calculator Inputs
  const [grossIncome, setGrossIncome] = useState(1500000);
  const [deduction80c, setDeduction80c] = useState(150000);
  const [deduction80d, setDeduction80d] = useState(25000);
  const [hraExemption, setHraExemption] = useState(0);
  const [homeLoan24b, setHomeLoan24b] = useState(0);
  const [nps1b, setNps1b] = useState(50000);
  const [nps2, setNps2] = useState(0);
  const [savingAssumptions, setSavingAssumptions] = useState(false);

  useEffect(() => {
    if (!showExportMenu) return;
    const handleClickOutside = (e: MouseEvent) => {
      if (exportMenuRef.current && !exportMenuRef.current.contains(e.target as Node)) {
        setShowExportMenu(false);
      }
    };
    const handleEscape = (e: KeyboardEvent) => {
      if (e.key === "Escape") setShowExportMenu(false);
    };
    document.addEventListener("mousedown", handleClickOutside);
    document.addEventListener("keydown", handleEscape);
    return () => {
      document.removeEventListener("mousedown", handleClickOutside);
      document.removeEventListener("keydown", handleEscape);
    };
  }, [showExportMenu]);

  useEffect(() => {
    let active = true;
    fetch("/api/v1/settings/assumptions")
      .then((r) => (r.ok ? r.json() : null))
      .then((j) => {
        if (!active || !j?.success || !j?.data?.tax_regime_assumptions) return;
        const a = j.data.tax_regime_assumptions as Record<string, number>;
        if (typeof a.grossIncome === "number") setGrossIncome(a.grossIncome);
        if (typeof a.deduction80c === "number") setDeduction80c(a.deduction80c);
        if (typeof a.deduction80d === "number") setDeduction80d(a.deduction80d);
        if (typeof a.hraExemption === "number") setHraExemption(a.hraExemption);
        if (typeof a.homeLoan24b === "number") setHomeLoan24b(a.homeLoan24b);
        if (typeof a.nps1b === "number") setNps1b(a.nps1b);
        if (typeof a.nps2 === "number") setNps2(a.nps2);
      })
      .catch(() => null);
    return () => {
      active = false;
    };
  }, []);

  const handleSaveTaxAssumptions = async () => {
    setSavingAssumptions(true);
    try {
      const res = await fetch("/api/v1/settings/assumptions", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          tax_regime_assumptions: {
            grossIncome,
            deduction80c,
            deduction80d,
            hraExemption,
            homeLoan24b,
            nps1b,
            nps2,
          },
        }),
      });
      if (res.ok) {
        showToast("Assumptions Saved", "Tax regime assumptions persisted to your profile.", "success");
      }
    } catch {
      showToast("Save Failed", "Could not persist tax assumptions.", "error");
    } finally {
      setSavingAssumptions(false);
    }
  };

  const handlePrefillSuggestedDeductions = () => {
    const sug = taxData?.suggestedDeductions;
    if (!sug) return;
    const c80 = Math.min(150000, Math.round((sug.epfPpf80c || 0) + (sug.insurance80c || 0)));
    if (c80 > 0) setDeduction80c(c80);
    if ((sug.health80d || 0) > 0) setDeduction80d(Math.round(sug.health80d));
    if ((sug.nps80ccd1b || 0) > 0) setNps1b(Math.round(sug.nps80ccd1b));
    if ((sug.homeLoan24bEstimate || 0) > 0) setHomeLoan24b(Math.round(sug.homeLoan24bEstimate));
    showToast("Deductions Pre-filled", "Populated Sec 80C/80D/80CCD/24(b) from your EPF, Insurance, NPS & Loan records.", "info");
  };

  // Harvesting Filters & Multi-select
  const [searchQuery] = useState("");
  const [assetFilter, setAssetFilter] = useState<"all" | "equity" | "mutual_fund" | "bullion" | "crypto">("all");
  const [termFilter, setTermFilter] = useState<"all" | "STCG" | "LTCG">("all");
  const [sortBy, setSortBy] = useState<"savings" | "loss" | "holding">("savings");
  const [deselectedIds, setDeselectedIds] = useState<Set<string>>(new Set());

  const [trackedStorageKey, setTrackedStorageKey] = useState<string>("");
  if (localOverridesStorageKey !== trackedStorageKey) {
    setTrackedStorageKey(localOverridesStorageKey);
    setDraftEdit(null);
    setDeselectedIds(new Set());
    setResetYears(new Set());
    if (!localOverridesStorageKey || typeof window === "undefined") {
      setCustomOverrides({});
    } else {
      try {
        const raw = window.localStorage.getItem(localOverridesStorageKey);
        const parsed = raw ? TaxRuleOverridesMapSchema.safeParse(JSON.parse(raw)) : null;
        setCustomOverrides(parsed?.success ? parsed.data : {});
      } catch {
        setCustomOverrides({});
      }
    }
  }

  const { data: taxRulesConfig } = useTaxRulesConfigQuery();
  const mergedOverrides = useMemo(() => {
    const combined: TaxRuleOverridesMap = { ...(taxRulesConfig?.overrides || {}), ...customOverrides };
    resetYears.forEach((yr) => {
      delete combined[yr];
    });
    return combined;
  }, [taxRulesConfig, customOverrides, resetYears]);
  const activeOverride = mergedOverrides[assessmentYear] || null;
  const activePreset = useMemo(
    () => resolveTaxYearPreset(assessmentYear, activeOverride),
    [assessmentYear, activeOverride]
  );
  void getCurrentTaxYearPreset;

  const { data: taxData, isLoading, isError, error: taxQueryError, refetch, isRefetching } = useTaxAnalysisQuery(
    assessmentYear,
    slabRate,
    activeOverride
  );
  const activeRules = taxData?.rulesUsed ?? activePreset.rules;
  const autoStatus = taxData?.autoUpdateStatus ?? taxRulesConfig?.autoUpdateStatus ?? null;
  const activeProposal = useMemo(() => {
    const candidate =
      pendingProposal ??
      (autoStatus?.updated && autoStatus?.proposedOverride
        ? {
            assessmentYear,
            rulesVersion: autoStatus.rulesVersion || "Proposed Statutory Update",
            statuteReference: autoStatus.statuteReference || "Official Tax Update",
            source: autoStatus.source,
            citations: autoStatus.authoritativeCitations?.length
              ? autoStatus.authoritativeCitations
              : autoStatus.citations || [],
            override: autoStatus.proposedOverride,
          }
        : null);
    if (!candidate) return null;
    if (dismissedProposalVersion === candidate.rulesVersion) return null;
    if (activeOverride && JSON.stringify(activeOverride) === JSON.stringify(candidate.override)) {
      return null;
    }
    return candidate;
  }, [activeOverride, assessmentYear, autoStatus, dismissedProposalVersion, pendingProposal]);
  const editorRulesVersion = draftEdit?.version ?? activePreset.rulesVersion;
  const editorRulesDraft = draftEdit?.rules ?? activePreset.rules;

  useEffect(() => {
    const handleFinancialUpdated = () => {
      void queryClient.invalidateQueries({ queryKey: ["tax_analysis"] });
      void queryClient.invalidateQueries({ queryKey: ["tax_rules_config"] });
    };
    const handleWorkspaceWiped = () => {
      setCustomOverrides({});
      setResetYears(new Set());
      setDraftEdit(null);
      setDeselectedIds(new Set());
      if (localOverridesStorageKey && typeof window !== "undefined") {
        try {
          window.localStorage.removeItem(localOverridesStorageKey);
        } catch {}
      }
      void queryClient.invalidateQueries({ queryKey: ["tax_analysis"] });
      void queryClient.invalidateQueries({ queryKey: ["tax_rules_config"] });
    };
    if (typeof window !== "undefined") {
      window.addEventListener("arthax:financial_data_updated", handleFinancialUpdated);
      window.addEventListener("arthax:workspace_wiped", handleWorkspaceWiped);
    }
    return () => {
      if (typeof window !== "undefined") {
        window.removeEventListener("arthax:financial_data_updated", handleFinancialUpdated);
        window.removeEventListener("arthax:workspace_wiped", handleWorkspaceWiped);
      }
    };
  }, [queryClient, localOverridesStorageKey]);

  const updateDraft = useCallback(
    (patch: { version?: string; rules?: TaxRuleSet }) => {
      setDraftEdit((prev) => ({
        version: patch.version ?? prev?.version ?? activePreset.rulesVersion,
        rules:
          patch.rules ??
          prev?.rules ??
          (JSON.parse(JSON.stringify(activePreset.rules)) as TaxRuleSet),
      }));
    },
    [activePreset]
  );

  const persistOverrides = useCallback(
    async (nextMap: TaxRuleOverridesMap, title: string, message: string): Promise<boolean> => {
      setCustomOverrides(nextMap);
      if (localOverridesStorageKey && typeof window !== "undefined") {
        try {
          window.localStorage.setItem(localOverridesStorageKey, JSON.stringify(nextMap));
        } catch {}
      }
      queryClient.setQueryData<TaxRulesConfigResponse>(["tax_rules_config"], (prev) =>
        prev ? { ...prev, overrides: nextMap } : prev
      );

      setIsSavingRules(true);
      try {
        const res = await fetch("/api/v1/analytics/tax/rules", {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ overrides: nextMap }),
        });
        const json = await readJsonSafe<{
          success?: boolean;
          data?: { savedInDatabase?: boolean };
          error?: unknown;
        }>(res);
        if (!res.ok) {
          throw new Error(extractApiErrorMessage(json, "Could not sync tax rules to server."));
        }
        showToast(
          title,
          json?.data?.savedInDatabase
            ? `${message} Synced & recalculated.`
            : `${message} Saved locally & recalculated.`,
          "success"
        );
        return true;
      } catch (err: unknown) {
        const errMsg = err instanceof Error ? err.message : null;
        showToast(
          "Cloud Sync Warning",
          errMsg
            ? `${message} Applied locally — ${errMsg}`
            : `${message} Applied locally — server sync failed.`,
          "warning"
        );
        return false;
      } finally {
        setIsSavingRules(false);
        void queryClient.invalidateQueries({ queryKey: ["tax_rules_config"] });
        void refetch();
      }
    },
    [localOverridesStorageKey, queryClient, refetch, showToast]
  );

  const handleAutoCheckUpdates = useCallback(async () => {
    setIsCheckingAutoUpdate(true);
    try {
      const res = await fetch("/api/v1/analytics/tax/rules", { method: "POST" });
      const json = await readJsonSafe<{
        success?: boolean;
        data?: { record?: TaxRulesConfigResponse["autoUpdateStatus"] };
        error?: unknown;
      }>(res);
      if (!res.ok) throw new Error(extractApiErrorMessage(json, "Official rule check failed"));
      const rec = json?.data?.record;

      if (rec?.updated && rec?.proposedOverride) {
        setDismissedProposalVersion(null);
        setPendingProposal({
          assessmentYear,
          rulesVersion: rec.rulesVersion || "Proposed Statutory Update",
          statuteReference: rec.statuteReference || "Official Tax Update",
          source: rec.source,
          citations: rec.authoritativeCitations?.length ? rec.authoritativeCitations : rec.citations || [],
          override: rec.proposedOverride as TaxRuleOverride,
        });
        showToast(
          "Tax Rule Update Requires Approval",
          `Found verified proposal (${rec.rulesVersion}). Review citations and click Approve & Activate to apply.`,
          "warning"
        );
      } else {
        setPendingProposal(null);
        showToast(
          "Tax Rules Up to Date",
          `Verified ${activePreset.rulesVersion} is current for ${activePreset.label}.`,
          "info"
        );
      }
      void queryClient.invalidateQueries({ queryKey: ["tax_rules_config"] });
      void refetch();
    } catch {
      showToast("Update Check Unavailable", "Using latest verified built-in statutory rules.", "info");
    } finally {
      setIsCheckingAutoUpdate(false);
    }
  }, [activePreset.label, activePreset.rulesVersion, assessmentYear, queryClient, refetch, showToast]);

  const handleApproveProposal = useCallback(async () => {
    if (!activeProposal) return;
    const nextMap: TaxRuleOverridesMap = {
      ...mergedOverrides,
      [activeProposal.assessmentYear]: activeProposal.override,
    };
    setResetYears((prev) => {
      const next = new Set(prev);
      next.delete(activeProposal.assessmentYear);
      return next;
    });
    const ok = await persistOverrides(
      nextMap,
      "Proposed Tax Rules Approved",
      `Activated ${activeProposal.rulesVersion} for AY ${activeProposal.assessmentYear}.`
    );
    if (ok) {
      setPendingProposal(null);
      setDraftEdit(null);
    }
  }, [activeProposal, mergedOverrides, persistOverrides]);

  // Debounce regime comparison inputs so typing sliders/fields doesn't spam the API
  const [debouncedRegimeInputs, setDebouncedRegimeInputs] = useState({
    grossIncome,
    deduction80c,
    deduction80d,
    hraExemption,
    homeLoan24b,
    nps1b,
    nps2,
  });
  useEffect(() => {
    const timer = setTimeout(() => {
      setDebouncedRegimeInputs({
        grossIncome,
        deduction80c,
        deduction80d,
        hraExemption,
        homeLoan24b,
        nps1b,
        nps2,
      });
    }, 300);
    return () => clearTimeout(timer);
  }, [grossIncome, deduction80c, deduction80d, hraExemption, homeLoan24b, nps1b, nps2]);

  const {
    data: regimeResult,
    isFetching: isComparingRegimes,
    isError: isRegimeError,
    error: regimeErrorObj,
    refetch: runRegimeComparison,
  } = useQuery<TaxRegimeComparisonData>({
    queryKey: [
      "tax_regime_comparison",
      assessmentYear,
      debouncedRegimeInputs.grossIncome,
      debouncedRegimeInputs.deduction80c,
      debouncedRegimeInputs.deduction80d,
      debouncedRegimeInputs.hraExemption,
      debouncedRegimeInputs.homeLoan24b,
      debouncedRegimeInputs.nps1b,
      debouncedRegimeInputs.nps2,
      activeOverride,
    ],
    retry: 1,
    queryFn: async () => {
      const res = await fetch("/api/v1/calculations/tax/regimes", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          gross_income: debouncedRegimeInputs.grossIncome,
          assessment_year: assessmentYear,
          custom_rules: activeOverride || undefined,
          deductions_80c: debouncedRegimeInputs.deduction80c,
          deductions_80d: debouncedRegimeInputs.deduction80d,
          nps_80ccd_1b: debouncedRegimeInputs.nps1b,
          nps_80ccd_2: debouncedRegimeInputs.nps2,
          home_loan_interest_24b: debouncedRegimeInputs.homeLoan24b,
          hra_exemption: debouncedRegimeInputs.hraExemption,
        }),
      });
      const json = await readJsonSafe<Record<string, unknown>>(res);
      if (!res.ok) {
        throw new Error(
          extractApiErrorMessage(
            json,
            "Tax calculation engine (Python AFCE) is temporarily unavailable. Your entered values have been preserved."
          )
        );
      }
      const payload = (json?.result ??
        (json?.data as Record<string, unknown> | undefined)?.result ??
        json?.data ??
        json) as TaxRegimeComparisonData | null;
      if (!payload || !payload.newRegime || !payload.oldRegime) {
        throw new Error("Invalid response received from Python AFCE tax calculation service.");
      }
      return payload;
    },
    enabled: activeSubTab === "overview",
    staleTime: 30 * 1000,
  });

  const isDebouncingRegime =
    debouncedRegimeInputs.grossIncome !== grossIncome ||
    debouncedRegimeInputs.deduction80c !== deduction80c ||
    debouncedRegimeInputs.deduction80d !== deduction80d ||
    debouncedRegimeInputs.hraExemption !== hraExemption ||
    debouncedRegimeInputs.homeLoan24b !== homeLoan24b ||
    debouncedRegimeInputs.nps1b !== nps1b ||
    debouncedRegimeInputs.nps2 !== nps2;

  const handleSubTabChange = (tab: "harvesting" | "overview" | "rules") => {
    setManualTabState({ forInitialTab: initialTab, forNavSeq: navigationSeq, tab });
    if (onNavigate) {
      if (tab === "overview") onNavigate("tax");
      else if (tab === "harvesting") onNavigate("tax-harvesting");
    }
  };

  const filteredOpportunities = useMemo(() => {
    if (!taxData?.harvestingOpportunities) return [];
    let list = [...taxData.harvestingOpportunities];
    if (searchQuery.trim()) {
      const q = searchQuery.toLowerCase();
      list = list.filter(
        (o) => o.symbol.toLowerCase().includes(q) || o.assetClass.toLowerCase().includes(q)
      );
    }
    if (assetFilter !== "all") {
      list = list.filter((o) => {
        if (assetFilter === "equity") return o.assetClass === "equity";
        if (assetFilter === "bullion") return o.assetClass === "bullion";
        if (assetFilter === "crypto") return o.assetClass === "crypto";
        return o.assetClass === "mutual_fund" || o.assetClass === "debt_fund";
      });
    }
    if (termFilter !== "all") list = list.filter((o) => o.gainType === termFilter);
    list.sort((a, b) =>
      sortBy === "savings"
        ? b.potentialTaxSavings - a.potentialTaxSavings
        : sortBy === "loss"
        ? b.unrealizedLoss - a.unrealizedLoss
        : b.holdingPeriodMonths - a.holdingPeriodMonths
    );
    return list;
  }, [taxData, searchQuery, assetFilter, termFilter, sortBy]);

  const simulationMetrics = useMemo(() => {
    if (!taxData?.harvestingOpportunities) return { totalLoss: 0, totalSavings: 0, count: 0 };
    const selected = taxData.harvestingOpportunities.filter((o) => !deselectedIds.has(o.id));
    return {
      totalLoss: selected.reduce((sum, i) => sum + i.unrealizedLoss, 0),
      totalSavings: selected.reduce((sum, i) => sum + i.potentialTaxSavings, 0),
      count: selected.length,
    };
  }, [taxData, deselectedIds]);

  const allSelected =
    filteredOpportunities.length > 0 &&
    filteredOpportunities.every((o) => !deselectedIds.has(o.id));

  const toggleSelect = (id: string) =>
    setDeselectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });

  const toggleSelectAll = () => {
    if (filteredOpportunities.length === 0) return;
    setDeselectedIds((prev) => {
      const next = new Set(prev);
      if (allSelected) {
        filteredOpportunities.forEach((o) => next.add(o.id));
      } else {
        filteredOpportunities.forEach((o) => next.delete(o.id));
      }
      return next;
    });
  };

  // Dynamic derived metrics
  const ltcgExemptionLimit = activeRules.equity.ltcgExemptionLimit;
  const equityLtcgRatePct = formatRatePercent(activeRules.equity.ltcgRate);
  const equityStcgRatePct = formatRatePercent(activeRules.equity.stcgRate);
  const bullionLtcgRatePct = formatRatePercent(activeRules.bullion.ltcgRate);
  const bondsLtcgRatePct = formatRatePercent(activeRules.bondsListed.ltcgRate);
  const cryptoEffectivePct = formatRatePercent(activeRules.cryptoVda.effectiveRate);
  const realizedLtcg = taxData?.realized.equityLtcgGain || 0;
  const ltcgUsedPercent =
    ltcgExemptionLimit > 0
      ? Math.min(100, Math.round((realizedLtcg / ltcgExemptionLimit) * 100))
      : realizedLtcg > 0
      ? 100
      : 0;
  const remainingLtcgRoom = Math.max(0, ltcgExemptionLimit - realizedLtcg);
  const fyWindowText = `${taxData?.fiscalYearStart || activePreset.effectiveFrom} to ${
    taxData?.fiscalYearEnd || `${assessmentYear.slice(0, 4)}-03-31`
  }`;

  const saveRuleOverride = async (override: TaxRuleOverride, title: string, msg: string): Promise<boolean> => {
    const parsed = TaxRuleOverrideSchema.safeParse(override);
    if (!parsed.success) {
      showToast("Invalid Tax Rules", parsed.error.issues[0]?.message || "Check rates & slabs.", "error");
      return false;
    }
    const slabs = parsed.data.newRegime?.slabs;
    if (slabs && slabs.length > 0) {
      let prevLimit = 0;
      for (let i = 0; i < slabs.length; i += 1) {
        const isLast = i === slabs.length - 1;
        const limit = slabs[i].upTo;
        if (!isLast && (limit === null || limit <= prevLimit)) {
          showToast("Invalid Tax Slabs", `Bracket #${i + 1} ceiling must be strictly greater than ${prevLimit.toLocaleString("en-IN")}.`, "error");
          return false;
        }
        if (limit !== null) prevLimit = limit;
      }
      if (slabs[slabs.length - 1].upTo !== null) {
        showToast("Invalid Tax Slabs", "The top tax bracket must remain open-ended (∞).", "error");
        return false;
      }
    }
    setResetYears((prev) => {
      const next = new Set(prev);
      next.delete(assessmentYear);
      return next;
    });
    const ok = await persistOverrides({ ...mergedOverrides, [assessmentYear]: parsed.data }, title, msg);
    if (ok) setDraftEdit(null);
    return ok;
  };

  const handleResetCurrentRules = async () => {
    const nextMap = { ...mergedOverrides };
    delete nextMap[assessmentYear];
    setResetYears((prev) => new Set(prev).add(assessmentYear));
    setDraftEdit(null);
    await persistOverrides(nextMap, "Statutory Rules Restored", `Reverted ${activePreset.label} to statutory default.`);
  };

  const handleExportTaxCsv = () => {
    if (!taxData) return;
    const r = taxData.realized;
    const lines = [
      ["Head", "Realized Gains (INR)", "Taxable (INR)", "Estimated Tax (INR)"].map(escapeCsvCell).join(","),
      ["Equity LTCG (112A)", r.equityLtcgGain, r.equityLtcgTaxable, r.equityLtcgTax].map(escapeCsvCell).join(","),
      ["Equity STCG (111A)", r.equityStcgGain, r.equityStcgGain, r.equityStcgTax].map(escapeCsvCell).join(","),
      ["Debt Funds", r.debtGain, r.debtGain, r.debtTax].map(escapeCsvCell).join(","),
      ["Non-Equity LTCG", r.nonEquityLtcgGain, r.nonEquityLtcgGain, r.nonEquityLtcgTax].map(escapeCsvCell).join(","),
      ["Bullion LTCG", r.bullionLtcgGain, r.bullionLtcgGain, r.bullionLtcgTax].map(escapeCsvCell).join(","),
      ["Bullion STCG", r.bullionStcgGain, r.bullionStcgGain, r.bullionStcgTax].map(escapeCsvCell).join(","),
      ["Bonds LTCG", r.bondsLtcgGain, r.bondsLtcgGain, r.bondsLtcgTax].map(escapeCsvCell).join(","),
      ["Bonds STCG", r.bondsStcgGain, r.bondsStcgGain, r.bondsStcgTax].map(escapeCsvCell).join(","),
      ["Crypto VDA (115BBH)", r.cryptoGain, r.cryptoGain, r.cryptoTax].map(escapeCsvCell).join(","),
      ["F&O Trading Income", r.fnoIncome, r.fnoIncome, r.fnoTax].map(escapeCsvCell).join(","),
      ["Total Base Tax", r.totalRealizedGains, "", r.totalEstimatedTax].map(escapeCsvCell).join(","),
    ];
    const blob = new Blob([`\uFEFF${lines.join("\n")}`], { type: "text/csv;charset=utf-8;" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `arthax-tax-summary-AY-${assessmentYear}.csv`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  };

  const handleExportPresetJson = () => {
    const blob = new Blob(
      [JSON.stringify({ label: activePreset.label, rulesVersion: editorRulesVersion, ...activeRules }, null, 2)],
      { type: "application/json" }
    );
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `arthax-tax-rules-current-${assessmentYear}.json`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  };

  const handleImportPresetJson = async () => {
    try {
      const json = JSON.parse(jsonImportText);
      const ok = await saveRuleOverride(json, "Tax Preset Imported", `Imported custom JSON for ${activePreset.label}.`);
      if (ok) {
        setShowJsonImport(false);
        setJsonImportText("");
      }
    } catch {
      showToast("Malformed JSON", "Paste valid JSON matching an exported tax rules file.", "error");
    }
  };

  const updateNewSlab = (idx: number, patch: Partial<TaxSlab>) =>
    updateDraft({
      rules: {
        ...editorRulesDraft,
        newRegime: {
          ...editorRulesDraft.newRegime,
          slabs: editorRulesDraft.newRegime.slabs.map((s, i) => (i === idx ? { ...s, ...patch } : s)),
        },
      },
    });

  const addNewSlabRow = () => {
    const slabs = [...editorRulesDraft.newRegime.slabs];
    const openIdx = slabs.findIndex((s) => s.upTo === null);
    const at = openIdx >= 0 ? openIdx : slabs.length;
    slabs.splice(at, 0, { upTo: (at > 0 ? slabs[at - 1].upTo || 0 : 0) + 400000, rate: 0.1 });
    updateDraft({ rules: { ...editorRulesDraft, newRegime: { ...editorRulesDraft.newRegime, slabs } } });
  };

  const removeSlabRow = (idx: number) => {
    if (editorRulesDraft.newRegime.slabs.length <= 2) return;
    updateDraft({
      rules: {
        ...editorRulesDraft,
        newRegime: {
          ...editorRulesDraft.newRegime,
          slabs: editorRulesDraft.newRegime.slabs.filter((_, i) => i !== idx),
        },
      },
    });
  };

  const statCards: Array<{
    label: string;
    val: number;
    prefix?: string;
    valCls: string;
    subtitle: string;
    icon: React.ReactNode;
    color: "emerald" | "rose" | "sky" | "amber";
  }> = [
    {
      label: "Potential Tax Savings",
      val: taxData?.totalPotentialTaxSavings || 0,
      prefix: "+",
      valCls: "text-emerald-400 font-extrabold",
      subtitle: isLoading
        ? "Calculating..."
        : `${taxData?.harvestingOpportunities.length || 0} positions ready to harvest`,
      icon: <Calculator className="text-emerald-400" size={18} />,
      color: "emerald",
    },
    {
      label: "Harvestable Loss",
      val: taxData?.totalHarvestableLoss || 0,
      prefix: "-",
      valCls: "text-rose-400 font-bold",
      subtitle: "Unrealized loss to offset gains",
      icon: <TrendingDown className="text-rose-400" size={18} />,
      color: "rose",
    },
    {
      label: "Realized Gains",
      val: taxData?.realized.totalRealizedGains || 0,
      valCls: "text-[var(--app-fg)] font-bold",
      subtitle: `Booked in ${activePreset.shortLabel}`,
      icon: <ReceiptIndianRupee className="text-sky-400" size={18} />,
      color: "sky",
    },
    {
      label: "Est. Capital Gains Tax",
      val: taxData?.realized.totalEstimatedTax || 0,
      valCls: "text-[var(--app-fg)] font-bold",
      subtitle: `LTCG ${equityLtcgRatePct} • STCG ${equityStcgRatePct}`,
      icon: <Calculator className="text-amber-400" size={18} />,
      color: "amber",
    },
  ];

  const ruleEditorFields: Array<{
    label: string;
    value: number;
    step: number;
    max?: number;
    onChange: (num: number) => void;
  }> = [
    {
      label: "Equity LTCG Exemption (₹)",
      value: editorRulesDraft.equity.ltcgExemptionLimit,
      step: 5000,
      onChange: (v) =>
        updateDraft({ rules: { ...editorRulesDraft, equity: { ...editorRulesDraft.equity, ltcgExemptionLimit: v } } }),
    },
    {
      label: "Equity LTCG Rate (%)",
      value: Math.round(editorRulesDraft.equity.ltcgRate * 1000) / 10,
      step: 0.5,
      max: 100,
      onChange: (v) =>
        updateDraft({ rules: { ...editorRulesDraft, equity: { ...editorRulesDraft.equity, ltcgRate: v / 100 } } }),
    },
    {
      label: "Equity STCG Rate (%)",
      value: Math.round(editorRulesDraft.equity.stcgRate * 1000) / 10,
      step: 0.5,
      max: 100,
      onChange: (v) =>
        updateDraft({ rules: { ...editorRulesDraft, equity: { ...editorRulesDraft.equity, stcgRate: v / 100 } } }),
    },
    {
      label: "Bullion LTCG Rate (%)",
      value: Math.round(editorRulesDraft.bullion.ltcgRate * 1000) / 10,
      step: 0.5,
      max: 100,
      onChange: (v) =>
        updateDraft({ rules: { ...editorRulesDraft, bullion: { ...editorRulesDraft.bullion, ltcgRate: v / 100 } } }),
    },
    {
      label: "New Regime Std. Deduction (₹)",
      value: editorRulesDraft.newRegime.standardDeduction,
      step: 5000,
      onChange: (v) =>
        updateDraft({
          rules: { ...editorRulesDraft, newRegime: { ...editorRulesDraft.newRegime, standardDeduction: v } },
        }),
    },
    {
      label: "87A Zero-Tax Income Limit (₹)",
      value: editorRulesDraft.newRegime.rebate87aMaxIncome,
      step: 25000,
      onChange: (v) =>
        updateDraft({
          rules: { ...editorRulesDraft, newRegime: { ...editorRulesDraft.newRegime, rebate87aMaxIncome: v } },
        }),
    },
    {
      label: "87A Max Rebate Amount (₹)",
      value: editorRulesDraft.newRegime.rebate87aMaxAmount,
      step: 5000,
      onChange: (v) =>
        updateDraft({
          rules: { ...editorRulesDraft, newRegime: { ...editorRulesDraft.newRegime, rebate87aMaxAmount: v } },
        }),
    },
  ];

  const breakdownCards: Array<{
    title: string;
    badge: string;
    variant: BadgeVariant;
    amount: number;
    meta: string;
    taxText: string;
    highlight?: boolean;
  }> = [
    {
      title: "Equity LTCG",
      badge: `${equityLtcgRatePct} Tax`,
      variant: "emerald",
      amount: taxData?.realized.equityLtcgGain || 0,
      meta: `Taxable (> ${formatLakhs(ltcgExemptionLimit)}): ${formatINRWhole(taxData?.realized.equityLtcgTaxable || 0)}`,
      taxText: `Tax: ${formatINRWhole(taxData?.realized.equityLtcgTax || 0)}`,
    },
    {
      title: "Equity STCG",
      badge: `${equityStcgRatePct} Flat`,
      variant: "sky",
      amount: taxData?.realized.equityStcgGain || 0,
      meta: `Holding < ${activeRules.equity.ltcgThresholdDays}d (Sec 111A)`,
      taxText: `Tax: ${formatINRWhole(taxData?.realized.equityStcgTax || 0)}`,
    },
    {
      title: "Debt, Non-Eq LTCG & F&O",
      badge: "Slab + 12.5%",
      variant: "neutral",
      amount:
        (taxData?.realized.debtGain || 0) +
        (taxData?.realized.nonEquityLtcgGain || 0) +
        (taxData?.realized.fnoIncome || 0),
      meta: `Slab (${(slabRate * 100).toFixed(0)}%) & Non-Eq LTCG: ${formatINRWhole(taxData?.realized.nonEquityLtcgGain || 0)}`,
      taxText: `Tax: ${formatINRWhole(
        (taxData?.realized.debtTax || 0) +
          (taxData?.realized.nonEquityLtcgTax || 0) +
          (taxData?.realized.fnoTax || 0)
      )}`,
    },
    {
      title: "Bullion & Bonds",
      badge: `${bullionLtcgRatePct} LTCG`,
      variant: "amber",
      amount:
        (taxData?.realized.bullionLtcgGain || 0) +
        (taxData?.realized.bullionStcgGain || 0) +
        (taxData?.realized.bondsLtcgGain || 0) +
        (taxData?.realized.bondsStcgGain || 0),
      meta: `Gold ${activeRules.bullion.ltcgThresholdDays}d / Bonds ${activeRules.bondsListed.ltcgThresholdDays}d`,
      taxText: `Tax: ${formatINRWhole(
        (taxData?.realized.bullionLtcgTax || 0) +
          (taxData?.realized.bullionStcgTax || 0) +
          (taxData?.realized.bondsLtcgTax || 0) +
          (taxData?.realized.bondsStcgTax || 0)
      )}`,
    },
    {
      title: "Crypto VDA",
      badge: cryptoEffectivePct,
      variant: "rose",
      amount: taxData?.realized.cryptoGain || 0,
      meta: `Sec 115BBH (${activeRules.cryptoVda.allowLossSetoff ? "Loss Set-Off On" : "No Loss Set-Off"})`,
      taxText: `Tax: ${formatINRWhole(taxData?.realized.cryptoTax || 0)}`,
    },
    {
      title: "Total Tax Due",
      badge: activePreset.shortLabel,
      variant: "success",
      amount: taxData?.realized.totalEstimatedTax || 0,
      meta: `Net on ${formatINRWhole(taxData?.realized.totalRealizedGains || 0)} gains`,
      taxText: activePreset.isCustomized ? "Auto / Custom Rules" : activePreset.shortLabel,
      highlight: true,
    },
  ];

  return (
    <div
      className="app-section-scroll flex-1 h-full p-4 sm:p-6 md:p-8 overflow-y-auto select-none space-y-6 sm:space-y-8"
      style={{ backgroundColor: "var(--app-bg)", color: "var(--app-fg)" }}
    >
      <PageHeader
        title="Tax & Harvesting"
        icon={<ReceiptIndianRupee className="text-emerald-400" size={26} />}
        description={`Capital gains, loss harvesting, and regime estimates for ${activePreset.shortLabel}.`}
        actions={
          <div className="flex flex-wrap items-center gap-2">
            <div className="flex items-center gap-1.5 px-2.5 py-1.5 rounded-xl border border-[var(--app-border)] bg-[var(--app-card)] text-xs font-semibold">
              <Calendar size={13} className="text-emerald-400" />
              <select
                aria-label="Select Assessment Year"
                value={assessmentYear}
                onChange={(e) => {
                  setDraftEdit(null);
                  setSelectedAssessmentYear(e.target.value);
                }}
                className="bg-transparent text-xs font-semibold text-[var(--app-fg)] focus:outline-none cursor-pointer"
              >
                {availableAssessmentYears.map((ay) => {
                  const p = resolveTaxYearPreset(ay, mergedOverrides[ay] || null);
                  return (
                    <option key={ay} value={ay} className="bg-[var(--app-card)] text-[var(--app-fg)]">
                      {p.label}
                    </option>
                  );
                })}
              </select>
            </div>

            <div className="flex items-center gap-1.5 px-2.5 py-1.5 rounded-xl border border-[var(--app-border)] bg-[var(--app-card)] text-xs">
              <span className="text-[var(--app-muted)] text-[11px] font-medium">Slab:</span>
              <select
                aria-label="Select Income Tax Slab"
                value={slabRate}
                onChange={(e) => setSlabRate(Number(e.target.value))}
                className="bg-transparent text-xs font-semibold text-[var(--app-fg)] focus:outline-none cursor-pointer"
              >
                {[0.1, 0.2, 0.3, 0.39].map((rate) => (
                  <option key={rate} value={rate} className="bg-[var(--app-card)] text-[var(--app-fg)]">
                    {(rate * 100).toFixed(0)}%
                  </option>
                ))}
              </select>
            </div>

            {taxData && (
              <div className="relative" ref={exportMenuRef}>
                <Button
                  variant="outline"
                  size="sm"
                  icon={<Download size={13} />}
                  onClick={() => setShowExportMenu((v) => !v)}
                  aria-expanded={showExportMenu}
                  aria-haspopup="menu"
                >
                  <span className="inline-flex items-center gap-1">
                    Export
                    <ChevronDown size={12} />
                  </span>
                </Button>
                {showExportMenu && (
                  <div
                    role="menu"
                    className="absolute right-0 mt-1.5 w-36 rounded-xl border border-[var(--app-border)] bg-[var(--app-card)] shadow-lg py-1 z-30 text-xs"
                  >
                    <button
                      type="button"
                      role="menuitem"
                      onClick={() => {
                        setShowExportMenu(false);
                        handleExportTaxCsv();
                      }}
                      className="w-full text-left px-3 py-2 hover:bg-[var(--app-card-elevated)] text-[var(--app-fg)] cursor-pointer"
                    >
                      Download CSV
                    </button>
                    <button
                      type="button"
                      role="menuitem"
                      onClick={() => {
                        setShowExportMenu(false);
                        void exportTaxReportPDF({
                          assessmentYear: taxData.assessmentYear,
                          financialYear: taxData.financialYear,
                          rulesVersion: taxData.taxRulesVersion,
                          statuteReference: taxData.statuteReference,
                          slabRate: taxData.taxSlabRate,
                          realized: taxData.realized,
                          disclaimer: taxData.disclaimer,
                        });
                      }}
                      className="w-full text-left px-3 py-2 hover:bg-[var(--app-card-elevated)] text-[var(--app-fg)] cursor-pointer"
                    >
                      Download PDF
                    </button>
                    <button
                      type="button"
                      role="menuitem"
                      onClick={() => {
                        setShowExportMenu(false);
                        window.open(
                          `/api/v1/analytics/tax?ay=${encodeURIComponent(assessmentYear)}&format=xlsx`,
                          "_blank",
                          "noopener,noreferrer"
                        );
                      }}
                      className="w-full text-left px-3 py-2 hover:bg-[var(--app-card-elevated)] text-[var(--app-fg)] cursor-pointer"
                    >
                      Download Excel
                    </button>
                  </div>
                )}
              </div>
            )}

            <Button
              variant="outline"
              size="sm"
              icon={<RefreshCw size={13} className={isRefetching ? "animate-spin" : ""} />}
              disabled={isRefetching || isLoading}
              onClick={() => refetch()}
            >
              Sync
            </Button>
          </div>
        }
      />

      {activeProposal && activeSubTab !== "rules" && (
        <div className="px-4 py-3 rounded-2xl border border-amber-500/40 bg-amber-500/5 flex flex-col sm:flex-row sm:items-center justify-between gap-2 text-xs">
          <div className="flex items-center gap-2 text-amber-200">
            <AlertTriangle size={15} className="text-amber-400 flex-shrink-0" />
            <span>
              Tax rule update available ({activeProposal.rulesVersion}) — review in Tax Rules before activating.
            </span>
          </div>
          <Button variant="outline" size="xs" onClick={() => handleSubTabChange("rules")}>
            Review Update
          </Button>
        </div>
      )}

      {/* ERROR BANNER */}
      {isError && !isLoading && (
        <div className="p-4 rounded-2xl border border-rose-500/30 bg-rose-500/10 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <div className="flex items-center gap-2.5 text-xs text-rose-300">
            <AlertTriangle size={16} className="text-rose-400 flex-shrink-0" />
            <span>
              Unable to load tax analytics{(taxQueryError as Error)?.message ? `: ${(taxQueryError as Error).message}` : ". Displayed figures may be incomplete."}
            </span>
          </div>
          <Button variant="outline" size="sm" icon={<RefreshCw size={13} />} onClick={() => void refetch()}>
            Retry
          </Button>
        </div>
      )}

      {/* TOP METRIC CARDS */}
      {isLoading ? (
        <div aria-busy="true" className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4 sm:gap-5">
          <StatCardSkeleton />
          <StatCardSkeleton />
          <StatCardSkeleton />
          <StatCardSkeleton />
        </div>
      ) : (
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4 sm:gap-5">
        {statCards.map((c) => (
          <StatCard
            key={c.label}
            label={c.label}
            value={
              <span className={`font-mono ${c.valCls}`}>
                {c.prefix || ""}
                {formatINRWhole(c.val)}
              </span>
            }
            subtitle={c.subtitle}
            icon={c.icon}
            iconColor={c.color}
          />
        ))}
      </div>
      )}

      {/* SUB-TAB NAVIGATION */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 pb-2 border-b border-[var(--app-border)]">
        <SegmentedControl
          value={activeSubTab}
          onChange={handleSubTabChange}
          options={[
            {
              value: "harvesting",
              label: (
                <span className="flex items-center gap-1.5">
                  <span>Tax Harvesting</span>
                  {Boolean(taxData?.harvestingOpportunities?.length) && (
                    <span className="px-1.5 py-0.2 rounded-md text-[10px] font-bold bg-emerald-500/20 text-emerald-400">
                      {taxData!.harvestingOpportunities.length}
                    </span>
                  )}
                </span>
              ),
              icon: <Scissors size={14} />,
            },
            { value: "overview", label: "Tax Overview", icon: <ReceiptIndianRupee size={14} /> },
            { value: "rules", label: "Tax Rules", icon: <ShieldCheck size={14} /> },
          ]}
        />
      </div>

      {/* VIEW 1: TAX-LOSS HARVESTING */}
      {activeSubTab === "harvesting" && (
        <div className="space-y-6">
          {taxData && taxData.harvestingOpportunities.length > 0 && (
            <div
              className="p-4 sm:p-5 rounded-2xl border flex flex-col md:flex-row md:items-center justify-between gap-4 shadow-xs"
              style={{ backgroundColor: "var(--app-card)", borderColor: "var(--app-border)" }}
            >
              <div className="flex items-center gap-3 sm:gap-4 flex-wrap">
                <button
                  type="button"
                  onClick={toggleSelectAll}
                  className="flex items-center gap-2 text-xs font-semibold text-[var(--app-muted)] hover:text-[var(--app-fg)] cursor-pointer"
                >
                  <div
                    className={`w-4 h-4 rounded-md border flex items-center justify-center ${
                      allSelected
                        ? "bg-emerald-500 border-emerald-500 text-white"
                        : "border-[var(--app-border)] bg-[var(--app-card-subtle)]"
                    }`}
                  >
                    {allSelected && <Check size={12} />}
                  </div>
                  <span>
                    {searchQuery || assetFilter !== "all" || termFilter !== "all"
                      ? `Select Matching (${filteredOpportunities.length})`
                      : `Select All (${taxData.harvestingOpportunities.length})`}
                  </span>
                </button>
                <div className="h-4 w-px bg-[var(--app-border)] hidden sm:block" />
                <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs">
                  <span>
                    <span className="text-[var(--app-muted)]">Selected: </span>
                    <span className="font-bold">{simulationMetrics.count}</span>
                  </span>
                  <span>
                    <span className="text-[var(--app-muted)]">Harvestable Loss: </span>
                    <span className="font-bold text-rose-400 font-mono">-{formatINRWhole(simulationMetrics.totalLoss)}</span>
                  </span>
                  <span>
                    <span className="text-[var(--app-muted)]">Tax Saved: </span>
                    <span className="font-bold text-emerald-400 font-mono">+{formatINRWhole(simulationMetrics.totalSavings)}</span>
                  </span>
                </div>
              </div>

              <Button
                variant="primary"
                size="sm"
                icon={<Calculator size={13} />}
                disabled={simulationMetrics.count === 0}
                onClick={() =>
                  showToast(
                    "Simulated Harvest Plan Ready",
                    `Harvesting ${simulationMetrics.count} positions offsets ${formatINRWhole(
                      simulationMetrics.totalLoss
                    )} in gains, saving ~${formatINRWhole(simulationMetrics.totalSavings)} in capital gains tax.`,
                    "success"
                  )
                }
              >
                Simulate Harvest Offset
              </Button>
            </div>
          )}

          {/* Filter Toolbar (only shown when loss positions exist) */}
          {!isLoading && (taxData?.harvestingOpportunities.length ?? 0) > 0 && (
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 p-3.5 rounded-xl border border-[var(--app-border)] bg-[var(--app-card-subtle)] text-xs">
            <div className="flex items-center gap-2 flex-wrap">
              <div className="flex items-center rounded-lg border border-[var(--app-border)] bg-[var(--app-card)] p-0.5 flex-wrap">
                {([
                  ["all", "All Assets"],
                  ["equity", "Stocks"],
                  ["mutual_fund", "Mutual Funds"],
                  ["bullion", "Bullion"],
                  ["crypto", "Crypto VDA"],
                ] as const).map(([key, label]) => (
                  <button
                    key={key}
                    type="button"
                    onClick={() => setAssetFilter(key)}
                    className={`px-2.5 py-1 rounded-md text-[11px] font-semibold cursor-pointer ${
                      assetFilter === key
                        ? "bg-[var(--app-card-elevated)] text-[var(--app-fg)] shadow-xs font-bold"
                        : "text-[var(--app-muted)] hover:text-[var(--app-fg)]"
                    }`}
                  >
                    {label}
                  </button>
                ))}
              </div>

              <div className="flex items-center rounded-lg border border-[var(--app-border)] bg-[var(--app-card)] p-0.5">
                {([
                  ["all", "All Terms"],
                  ["STCG", "STCG (<12m)"],
                  ["LTCG", "LTCG (≥12m)"],
                ] as const).map(([key, label]) => (
                  <button
                    key={key}
                    type="button"
                    onClick={() => setTermFilter(key)}
                    className={`px-2.5 py-1 rounded-md text-[11px] font-semibold cursor-pointer ${
                      termFilter === key
                        ? "bg-[var(--app-card-elevated)] text-[var(--app-fg)] shadow-xs font-bold"
                        : "text-[var(--app-muted)] hover:text-[var(--app-fg)]"
                    }`}
                  >
                    {label}
                  </button>
                ))}
              </div>

              <select
                value={sortBy}
                onChange={(e) => setSortBy(e.target.value as "savings" | "loss" | "holding")}
                aria-label="Sort harvesting opportunities"
                className="px-2.5 py-1.5 rounded-lg border border-[var(--app-border)] bg-[var(--app-card)] text-xs text-[var(--app-fg)] focus:outline-hidden cursor-pointer"
              >
                <option value="savings">Sort: Highest Tax Savings</option>
                <option value="loss">Sort: Largest Unrealized Loss</option>
                <option value="holding">Sort: Holding Period</option>
              </select>
            </div>
          </div>
          )}

          {isLoading ? (
            <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
              {[1, 2, 3, 4].map((i) => (
                <div key={i} className="p-5 rounded-2xl border border-[var(--app-border)] bg-[var(--app-card)] space-y-4 animate-pulse">
                  <Skeleton className="h-5 w-40 rounded-md" />
                  <Skeleton className="h-4 w-full rounded-md" />
                  <Skeleton className="h-8 w-full rounded-md" />
                </div>
              ))}
            </div>
          ) : filteredOpportunities.length === 0 ? (
            <Card className="p-8 sm:p-12 text-center">
              <div className="max-w-md mx-auto space-y-3">
                <div className="w-12 h-12 rounded-2xl bg-emerald-500/10 border border-emerald-500/20 text-emerald-400 flex items-center justify-center mx-auto">
                  <CheckCircle2 size={24} />
                </div>
                <h2 className="text-base font-bold text-[var(--app-fg)]">
                  {searchQuery || assetFilter !== "all" || termFilter !== "all"
                    ? "No Matching Loss Positions"
                    : "Portfolio Tax-Optimized"}
                </h2>
                <p className="text-xs text-[var(--app-muted)] leading-relaxed">
                  {searchQuery || assetFilter !== "all" || termFilter !== "all"
                    ? "No holdings matched your filter criteria. Try resetting the filters above."
                    : "All your tracked holdings are currently in profit or have zero harvestable losses."}
                </p>
              </div>
            </Card>
          ) : (
            <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
              {filteredOpportunities.map((opp) => {
                const isSelected = !deselectedIds.has(opp.id);
                return (
                  <div
                    key={opp.id}
                    role="checkbox"
                    aria-checked={isSelected}
                    tabIndex={0}
                    onClick={() => toggleSelect(opp.id)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter" || e.key === " ") {
                        e.preventDefault();
                        toggleSelect(opp.id);
                      }
                    }}
                    className={`p-4 sm:p-5 rounded-2xl border transition-all duration-200 cursor-pointer space-y-3.5 focus:outline-none focus-visible:ring-2 focus-visible:ring-emerald-500 ${
                      isSelected
                        ? "border-emerald-500/40 bg-[var(--app-card)] shadow-xs"
                        : "border-[var(--app-border)] bg-[var(--app-card-subtle)] opacity-85 hover:opacity-100"
                    }`}
                  >
                    <div className="flex items-start justify-between gap-3">
                      <div className="flex items-center gap-2.5 min-w-0">
                        <div
                          className={`w-4 h-4 rounded-md border flex items-center justify-center flex-shrink-0 ${
                            isSelected
                              ? "bg-emerald-500 border-emerald-500 text-white"
                              : "border-[var(--app-border)] bg-[var(--app-card)]"
                          }`}
                        >
                          {isSelected && <Check size={12} />}
                        </div>
                        <EntityLogo name={opp.symbol} size={28} className="rounded-lg flex-shrink-0" />
                        <div className="flex items-center gap-2 flex-wrap min-w-0">
                          <span className="font-extrabold text-sm sm:text-base truncate">{opp.symbol}</span>
                          <Badge
                            variant={opp.gainType === "STCG" ? "sky" : opp.gainType === "VDA_LOSS_UNOFFSETTABLE" ? "rose" : "emerald"}
                            size="xs"
                          >
                            {opp.gainType === "VDA_LOSS_UNOFFSETTABLE"
                              ? "VDA (No Set-Off)"
                              : `${opp.gainType} (${opp.holdingPeriodMonths}m)`}
                          </Badge>
                          <span className="text-[10px] uppercase font-mono tracking-wider text-[var(--app-muted)]">
                            {ASSET_LABEL_MAP[opp.assetClass] || "Equity MF"}
                          </span>
                        </div>
                      </div>
                      <div className="text-right flex-shrink-0">
                        <div className="text-xs sm:text-sm font-extrabold text-emerald-400 font-mono">
                          +{formatINRWhole(opp.potentialTaxSavings)}
                        </div>
                        <span className="text-[10px] text-[var(--app-muted)] font-mono">
                          Save @ {opp.effectiveTaxRate}%
                        </span>
                      </div>
                    </div>

                    <div className="grid grid-cols-3 gap-2 p-2.5 rounded-xl bg-[var(--app-card-subtle)] border border-[var(--app-border-subtle)] text-xs">
                      {[
                        ["Invested", formatINRWhole(opp.investedAmount), "text-[var(--app-fg)] font-semibold"],
                        ["Current Value", formatINRWhole(opp.currentValue), "text-[var(--app-fg)] font-semibold"],
                        ["Unrealized Loss", `-${formatINRWhole(opp.unrealizedLoss)}`, "text-rose-400 font-bold"],
                      ].map(([k, v, cls]) => (
                        <div key={k}>
                          <div className="text-[10px] text-[var(--app-muted)]">{k}</div>
                          <div className={`font-mono ${cls}`}>{v}</div>
                        </div>
                      ))}
                    </div>

                    <div className="flex items-center gap-1.5 text-[11px] text-[var(--app-muted)]">
                      <Scissors size={12} className="text-amber-400 flex-shrink-0" />
                      <span className="truncate">
                        {opp.gainType === "VDA_LOSS_UNOFFSETTABLE"
                          ? "Sec 115BBH: VDA losses cannot be offset against capital gains."
                          : `Book before March 31 to offset taxable ${opp.gainType} gains.`}
                      </span>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      )}

      {/* VIEW 2: TAX OVERVIEW & REGIME CALCULATOR */}
      {activeSubTab === "overview" && (
        <div className="space-y-6">
          <Card className="p-5 sm:p-6 space-y-4">
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
              <div className="space-y-1">
                <div className="flex items-center gap-2">
                  <h2 className="text-sm sm:text-base font-bold">Section 112A Equity LTCG Exemption Tracker</h2>
                  <Badge variant="warning" size="xs">{formatLakhs(ltcgExemptionLimit)} Annual Cap</Badge>
                </div>
                <p className="text-xs text-[var(--app-muted)]">
                  Under {activePreset.rulesVersion}, equity LTCG up to {formatINRWhole(ltcgExemptionLimit)} per financial year ({activePreset.shortLabel}) is tax-exempt.
                </p>
              </div>
              <div className="text-left sm:text-right">
                <div className="text-xs text-[var(--app-muted)]">Remaining Tax-Free Room</div>
                <div className="text-base sm:text-lg font-extrabold text-emerald-400 font-mono">
                  {formatINRWhole(remainingLtcgRoom)}
                </div>
              </div>
            </div>
            <div className="space-y-1.5">
              <div className="h-2.5 w-full rounded-full bg-[var(--app-track-bg)] overflow-hidden">
                <div className="h-full rounded-full bg-emerald-500 transition-all duration-500" style={{ width: `${ltcgUsedPercent}%` }} />
              </div>
              <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-[var(--app-muted)] font-mono">
                <span>Realized LTCG: {formatINRWhole(realizedLtcg)} ({ltcgUsedPercent}%)</span>
                <span>Exemption Cap: {formatINRWhole(ltcgExemptionLimit)}</span>
              </div>
            </div>
          </Card>

          <div className="space-y-3">
            <h2 className="text-xs font-bold uppercase tracking-wider text-[var(--app-muted)]">
              Capital Gains Breakdown ({activePreset.shortLabel})
            </h2>
            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4">
              {breakdownCards.map((c) => (
                <Card
                  key={c.title}
                  className={`p-4 sm:p-5 space-y-3 ${c.highlight ? "border-emerald-500/30 bg-emerald-500/5" : ""}`}
                >
                  <div className="flex items-center justify-between">
                    <span className={`text-xs font-bold ${c.highlight ? "text-emerald-400" : ""}`}>{c.title}</span>
                    <Badge variant={c.variant} size="xs">{c.badge}</Badge>
                  </div>
                  <div className="space-y-1">
                    <div className={`text-lg font-extrabold font-mono ${c.highlight ? "text-emerald-400" : ""}`}>
                      {formatINRWhole(c.amount)}
                    </div>
                    <div className="text-[11px] text-[var(--app-muted)]">{c.meta}</div>
                    <div className={`text-[11px] font-bold truncate ${c.highlight ? "text-emerald-400/80" : "text-amber-400"}`}>
                      {c.taxText}
                    </div>
                  </div>
                </Card>
              ))}
            </div>
          </div>

          <Card className="p-5 sm:p-6 space-y-5">
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
              <div className="space-y-1">
                <div className="flex items-center gap-2">
                  <Calculator size={17} className="text-emerald-400" />
                  <h2 className="text-sm sm:text-base font-bold">
                    Old vs. New Tax Regime ({activePreset.shortLabel})
                  </h2>
                  {isComparingRegimes && (
                    <Badge variant="neutral" size="xs">Calculating...</Badge>
                  )}
                </div>
                <p className="text-xs text-[var(--app-muted)]">
                  Compare estimated income tax with Std. Deduction {formatINRWhole(activeRules.newRegime.standardDeduction)} and Sec 87A rebate up to {formatLakhs(activeRules.newRegime.rebate87aMaxIncome)}.
                </p>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                {taxData?.suggestedDeductions && (
                  <Button variant="outline" size="sm" onClick={handlePrefillSuggestedDeductions}>
                    Auto-Fill Deductions
                  </Button>
                )}
                <Button variant="secondary" size="sm" onClick={() => void handleSaveTaxAssumptions()} disabled={savingAssumptions}>
                  {savingAssumptions ? "Saving..." : "Save"}
                </Button>
              </div>
            </div>

            <div className="space-y-3">
              <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 text-xs">
                {[
                  ["Annual Income (₹)", grossIncome, setGrossIncome],
                  ["Sec 80C (≤1.5L)", deduction80c, setDeduction80c],
                  ["Health Ins. (80D)", deduction80d, setDeduction80d],
                  ["HRA Exemption", hraExemption, setHraExemption],
                ].map(([label, val, setter]) => (
                  <label key={label as string} className="space-y-1">
                    <span className="block text-[11px] font-medium text-[var(--app-muted)]">{label as string}</span>
                    <input
                      type="number"
                      min={0}
                      step={5000}
                      value={val as number}
                      onChange={(e) => (setter as (n: number) => void)(Math.max(0, Number(e.target.value) || 0))}
                      className={INPUT_CLS}
                    />
                  </label>
                ))}
              </div>

              <div>
                <button
                  type="button"
                  onClick={() => setShowMoreDeductions((v) => !v)}
                  className="inline-flex items-center gap-1 text-[11px] font-semibold text-emerald-400 hover:text-emerald-300 cursor-pointer"
                >
                  <span>{showMoreDeductions ? "Hide extra deductions" : "More deductions (Home Loan 24b, NPS)"}</span>
                  <ChevronDown size={12} className={`transition-transform ${showMoreDeductions ? "rotate-180" : ""}`} />
                </button>
              </div>

              {showMoreDeductions && (
                <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 text-xs pt-1">
                  {[
                    ["Home Loan Interest 24(b)", homeLoan24b, setHomeLoan24b],
                    ["NPS Self 80CCD(1B)", nps1b, setNps1b],
                    ["Employer NPS 80CCD(2)", nps2, setNps2],
                  ].map(([label, val, setter]) => (
                    <label key={label as string} className="space-y-1">
                      <span className="block text-[11px] font-medium text-[var(--app-muted)]">{label as string}</span>
                      <input
                        type="number"
                        min={0}
                        step={5000}
                        value={val as number}
                        onChange={(e) => (setter as (n: number) => void)(Math.max(0, Number(e.target.value) || 0))}
                        className={INPUT_CLS}
                      />
                    </label>
                  ))}
                </div>
              )}
            </div>

            {isRegimeError ? (
              <div className="p-4 rounded-xl border border-amber-500/40 bg-amber-500/10 text-xs flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                <div className="flex items-start gap-2.5 text-amber-200">
                  <AlertTriangle size={16} className="text-amber-400 shrink-0 mt-0.5" />
                  <div>
                    <p className="font-semibold text-amber-300">Authoritative Tax Engine Unavailable</p>
                    <p className="text-[11px] text-amber-200/80 mt-0.5">
                      {regimeErrorObj instanceof Error
                        ? regimeErrorObj.message
                        : "Python AFCE tax calculation service is temporarily unavailable. Your entered figures are preserved."}
                    </p>
                  </div>
                </div>
                <Button variant="secondary" size="sm" onClick={() => void runRegimeComparison()}>
                  Retry Calculation
                </Button>
              </div>
            ) : !regimeResult || isDebouncingRegime ? (
              <div className="p-4 rounded-xl border border-[var(--app-border)] bg-[var(--app-card-subtle)] text-xs text-[var(--app-muted)] flex items-center justify-between">
                <span>Computing authoritative Python AFCE tax regime comparison for {activePreset.label}...</span>
                <span className="font-mono text-[11px]">Python AFCE</span>
              </div>
            ) : (
            <div className="grid grid-cols-1 md:grid-cols-3 gap-4 pt-1 text-xs">
              {[
                {
                  key: "NEW_REGIME",
                  title: "New Regime (Default)",
                  total: regimeResult.newRegime.totalTax,
                  lines: [
                    `Taxable: ${formatINRWhole(regimeResult.newRegime.taxableIncome)}`,
                    `87A Rebate: -${formatINRWhole(regimeResult.newRegime.section87aRebate)}`,
                    `Marginal Relief: -${formatINRWhole((regimeResult.newRegime.section87aMarginalRelief || 0) + (regimeResult.newRegime.surchargeMarginalRelief || 0))} • Cess: ${formatINRWhole(regimeResult.newRegime.cess)}`,
                    `Effective Rate: ${(regimeResult.newRegime.effectiveRatePercent ?? (regimeResult.newRegime.grossIncome > 0 ? +((regimeResult.newRegime.totalTax / regimeResult.newRegime.grossIncome) * 100).toFixed(2) : 0)).toFixed(2)}%`,
                  ],
                  cardCls: "border-emerald-500/30 bg-emerald-500/5",
                  valCls: "text-emerald-400",
                },
                {
                  key: "OLD_REGIME",
                  title: "Old Regime",
                  total: regimeResult.oldRegime.totalTax,
                  lines: [
                    `Deductions: ${formatINRWhole(regimeResult.oldRegime.totalDeductions)}`,
                    `Taxable: ${formatINRWhole(regimeResult.oldRegime.taxableIncome)}`,
                    `Cess (4%): ${formatINRWhole(regimeResult.oldRegime.cess)}`,
                    `Effective Rate: ${(regimeResult.oldRegime.effectiveRatePercent ?? (regimeResult.oldRegime.grossIncome > 0 ? +((regimeResult.oldRegime.totalTax / regimeResult.oldRegime.grossIncome) * 100).toFixed(2) : 0)).toFixed(2)}%`,
                  ],
                  cardCls: "border-[var(--app-border)] bg-[var(--app-card-subtle)]",
                  valCls: "text-[var(--app-fg)]",
                },
              ].map((r) => (
                <div key={r.key} className={`p-4 rounded-xl border space-y-2 ${r.cardCls}`}>
                  <div className="flex items-center justify-between">
                    <span className="font-bold">{r.title}</span>
                    {regimeResult.recommendedRegime === r.key && <Badge variant="success" size="xs">Recommended</Badge>}
                  </div>
                  <div className={`text-xl font-extrabold font-mono ${r.valCls}`}>{formatINRWhole(r.total)}</div>
                  <div className="space-y-0.5 text-[11px] text-[var(--app-muted)] font-mono">
                    {r.lines.map((line) => (
                      <div key={line}>{line}</div>
                    ))}
                  </div>
                </div>
              ))}

              <div className="p-4 rounded-xl border border-[var(--app-border)] bg-[var(--app-card-subtle)] flex flex-col justify-between space-y-2">
                <div className="font-bold">Regime Verdict</div>
                <div className="text-lg font-extrabold font-mono text-sky-400">
                  {regimeResult.recommendedRegime === "EQUAL"
                    ? "Equal Tax Liability"
                    : `Save ${formatINRWhole(regimeResult.savingsAmount)}`}
                </div>
                <p className="text-[11px] text-[var(--app-muted)] leading-relaxed">
                  {regimeResult.advice ||
                    (regimeResult.recommendedRegime === "NEW_REGIME"
                      ? "New Regime results in lower annual tax outflow for this income profile."
                      : regimeResult.recommendedRegime === "OLD_REGIME"
                      ? "Claimed Chapter VI-A & HRA deductions make Old Regime cheaper."
                      : "Both regimes give identical liability.")}
                </p>
              </div>
            </div>
            )}
          </Card>

          {taxData?.dividendAndInterestSummary && (
            <Card className="p-5 sm:p-6 space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h2 className="text-sm sm:text-base font-bold">Income from Other Sources (Dividends &amp; Interest)</h2>
                <Badge variant="neutral" size="xs">Est. Slab Tax: {formatINRWhole(taxData.dividendAndInterestSummary.estimatedSlabTaxOnOtherSources)}</Badge>
              </div>
              <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 text-xs">
                <div className="p-3 rounded-xl border border-[var(--app-border-subtle)] bg-[var(--app-card-subtle)]">
                  <div className="text-[11px] text-[var(--app-muted)]">FY Confirmed Dividends</div>
                  <div className="font-mono font-bold text-emerald-400 mt-1">{formatINRWhole(taxData.dividendAndInterestSummary.dividendIncomeFy)}</div>
                </div>
                <div className="p-3 rounded-xl border border-[var(--app-border-subtle)] bg-[var(--app-card-subtle)]">
                  <div className="text-[11px] text-[var(--app-muted)]">FY Bond/FD Interest</div>
                  <div className="font-mono font-bold text-sky-400 mt-1">{formatINRWhole(taxData.dividendAndInterestSummary.interestAndCouponIncomeFy)}</div>
                </div>
                <div className="p-3 rounded-xl border border-[var(--app-border-subtle)] bg-[var(--app-card-subtle)]">
                  <div className="text-[11px] text-[var(--app-muted)]">Est. Annual FD Interest</div>
                  <div className="font-mono font-bold mt-1">
                    {taxData.dividendAndInterestSummary.fdEstimatedAnnualInterest == null
                      ? "Unavailable"
                      : formatINRWhole(taxData.dividendAndInterestSummary.fdEstimatedAnnualInterest)}
                  </div>
                </div>
                <div className="p-3 rounded-xl border border-[var(--app-border-subtle)] bg-[var(--app-card-subtle)]">
                  <div className="text-[11px] text-[var(--app-muted)]">Total Other Taxable</div>
                  <div className="font-mono font-bold text-amber-400 mt-1">{formatINRWhole(taxData.dividendAndInterestSummary.totalOtherSourcesTaxableIncome)}</div>
                </div>
              </div>
            </Card>
          )}

          {Array.isArray(taxData?.openTaxLots) && taxData.openTaxLots.length > 0 && (
            <Card className="p-5 sm:p-6 space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <h2 className="text-sm sm:text-base font-bold">Open Tax Lots (FIFO)</h2>
                  <p className="text-[11px] text-[var(--app-muted)]">{taxData.openTaxLots.length} open purchase lots tracked for STCG/LTCG</p>
                </div>
                <Button variant="outline" size="xs" onClick={() => setShowTaxLots((v) => !v)}>
                  {showTaxLots ? "Hide Lots" : "View Lots"}
                </Button>
              </div>
              {showTaxLots && (
                <div className="overflow-x-auto">
                  <table className="w-full text-left text-xs">
                    <thead className="border-b border-[var(--app-border-subtle)] text-[10px] uppercase text-[var(--app-muted)] font-mono">
                      <tr>
                        <th className="py-2 pr-3">Asset</th>
                        <th className="py-2 pr-3">Class</th>
                        <th className="py-2 pr-3">Buy Date</th>
                        <th className="py-2 pr-3 text-right">Qty</th>
                        <th className="py-2 pr-3 text-right">Buy Price</th>
                        <th className="py-2 pr-3 text-right">Days Held</th>
                        <th className="py-2 text-right">Status</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-[var(--app-border-subtle)]">
                      {taxData.openTaxLots.slice(0, 25).map((lot, idx) => (
                        <tr key={`${lot.symbolOrName}-${lot.buyDate}-${idx}`}>
                          <td className="py-2 pr-3 font-semibold">{lot.symbolOrName}</td>
                          <td className="py-2 pr-3 text-[var(--app-muted)]">{lot.assetClass}</td>
                          <td className="py-2 pr-3 font-mono">{lot.buyDate}</td>
                          <td className="py-2 pr-3 font-mono text-right">{lot.quantity}</td>
                          <td className="py-2 pr-3 font-mono text-right">{formatINRWhole(lot.buyPrice)}</td>
                          <td className="py-2 pr-3 font-mono text-right">{lot.daysHeld}d</td>
                          <td className="py-2 text-right">
                            <Badge variant={lot.classification === "LONG_TERM" ? "emerald" : "amber"} size="xs">
                              {lot.classification === "LONG_TERM" ? "LTCG" : `STCG (${lot.daysUntilLtcg}d to LTCG)`}
                            </Badge>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </Card>
          )}
        </div>
      )}

      {/* VIEW 3: TAX RULES */}
      {activeSubTab === "rules" && (
        <div className="space-y-6">
          <Card className="p-5 sm:p-6 flex flex-col lg:flex-row lg:items-center justify-between gap-4">
            <div className="space-y-1 max-w-2xl">
              <div className="flex flex-wrap items-center gap-2">
                <ShieldCheck size={17} className="text-emerald-400" />
                <h2 className="text-sm sm:text-base font-bold">{activePreset.rulesVersion}</h2>
                <Badge variant={activePreset.isCustomized ? "sky" : "emerald"} size="xs">
                  {activePreset.isCustomized ? "Custom Rules" : "Up to Date"}
                </Badge>
              </div>
              <p className="text-xs text-[var(--app-muted)] leading-relaxed">
                Active rules for {activePreset.label} ({fyWindowText}). Official Indian Budget updates are checked and shown here for your review before changing calculations.
              </p>
              {autoStatus?.checkedAt && (
                <p className="text-[11px] text-[var(--app-muted)] font-mono">
                  Last checked: {formatDisplayDateTime(autoStatus.checkedAt)}
                </p>
              )}
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <Button
                variant="outline"
                size="sm"
                icon={<RefreshCw size={13} className={isCheckingAutoUpdate ? "animate-spin" : ""} />}
                onClick={() => void handleAutoCheckUpdates()}
                disabled={isCheckingAutoUpdate}
              >
                {isCheckingAutoUpdate ? "Checking..." : "Check for Updates"}
              </Button>
              <Button
                variant="outline"
                size="sm"
                icon={<SlidersHorizontal size={13} />}
                onClick={() => setShowManualEditor((v) => !v)}
              >
                {showManualEditor ? "Close Customizer" : "Customize Rules"}
              </Button>
            </div>
          </Card>

          {activeProposal && (
            <Card className="p-4 sm:p-5 border-amber-500/40 bg-amber-500/5 space-y-3">
              <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                <div className="space-y-1">
                  <div className="flex items-center gap-2">
                    <AlertTriangle size={16} className="text-amber-400" />
                    <h3 className="text-xs sm:text-sm font-bold text-amber-200">
                      Pending Tax Rule Update Awaiting Your Approval
                    </h3>
                    <Badge variant="amber" size="xs">Not Active</Badge>
                  </div>
                  <p className="text-[11px] text-[var(--app-muted)]">
                    Proposed: <span className="font-semibold text-[var(--app-fg)]">{activeProposal.rulesVersion}</span> ({activeProposal.statuteReference}) via <span className="font-mono">{activeProposal.source}</span>. Live tax calculations remain unchanged until you approve.
                  </p>
                </div>
                <div className="flex items-center gap-2 shrink-0">
                  <Button
                    variant="primary"
                    size="sm"
                    onClick={() => void handleApproveProposal()}
                    disabled={isSavingRules}
                  >
                    {isSavingRules ? "Activating..." : "Approve & Activate Rules"}
                  </Button>
                  <Button
                    variant="ghost"
                    size="sm"
                    onClick={() => {
                      setDismissedProposalVersion(activeProposal.rulesVersion);
                      setPendingProposal(null);
                    }}
                  >
                    Dismiss
                  </Button>
                </div>
              </div>
            </Card>
          )}

          <div className="grid grid-cols-1 md:grid-cols-3 gap-5">
            <Card className="p-5 sm:p-6 space-y-3 text-xs">
              <div className="flex items-center gap-2">
                <ReceiptIndianRupee size={16} className="text-emerald-400" />
                <div>
                  <h3 className="text-sm font-bold">Capital Gains Rules</h3>
                  <p className="text-[11px] text-[var(--app-muted)]">{activePreset.label}</p>
                </div>
              </div>
              {[
                ["Equity LTCG (Sec 112A)", equityLtcgRatePct, "emerald", `Holding ≥ ${activeRules.equity.ltcgThresholdDays}d. First ${formatINRWhole(ltcgExemptionLimit)}/yr exempt.`],
                ["Equity STCG (Sec 111A)", equityStcgRatePct, "sky", `Holding < ${activeRules.equity.ltcgThresholdDays}d. Flat ${equityStcgRatePct} tax.`],
                ["Bullion / Bonds / Crypto", `${bullionLtcgRatePct} / ${cryptoEffectivePct}`, "neutral", `Bullion ≥ ${activeRules.bullion.ltcgThresholdDays}d @ ${bullionLtcgRatePct}; Bonds ≥ ${activeRules.bondsListed.ltcgThresholdDays}d @ ${bondsLtcgRatePct}; VDA @ ${cryptoEffectivePct}.`],
              ].map(([title, badge, variant, desc]) => (
                <div key={title} className="p-2.5 rounded-xl bg-[var(--app-card-subtle)] border border-[var(--app-border)] space-y-1">
                  <div className="flex justify-between items-center font-semibold">
                    <span>{title}</span>
                    <Badge variant={variant as BadgeVariant} size="xs">{badge}</Badge>
                  </div>
                  <p className="text-[11px] text-[var(--app-muted)]">{desc}</p>
                </div>
              ))}
            </Card>

            <Card className="p-5 sm:p-6 space-y-3 text-xs">
              <div className="flex items-center gap-2">
                <Layers size={16} className="text-sky-400" />
                <div>
                  <h3 className="text-sm font-bold">New Regime Income Slabs</h3>
                  <p className="text-[11px] text-[var(--app-muted)]">
                    Std Ded {formatINRWhole(activeRules.newRegime.standardDeduction)} • 87A ≤ {formatLakhs(activeRules.newRegime.rebate87aMaxIncome)}
                  </p>
                </div>
              </div>
              <div className="space-y-1.5">
                {activeRules.newRegime.slabs.map((slab, idx) => {
                  const prev = idx === 0 ? 0 : activeRules.newRegime.slabs[idx - 1].upTo || 0;
                  return (
                    <div key={`${idx}-${slab.upTo ?? "top"}`} className="flex justify-between px-2.5 py-1.5 rounded-lg bg-[var(--app-card-subtle)] border border-[var(--app-border)] font-mono text-[11px]">
                      <span>{slab.upTo === null ? `Above ${formatLakhs(prev)}` : `${formatLakhs(prev)} – ${formatLakhs(slab.upTo)}`}</span>
                      <span className="font-bold text-emerald-400">{formatRatePercent(slab.rate)}</span>
                    </div>
                  );
                })}
              </div>
            </Card>

            <Card className="p-5 sm:p-6 space-y-3 text-xs">
              <div className="flex items-center gap-2">
                <Calendar size={16} className="text-amber-400" />
                <div>
                  <h3 className="text-sm font-bold">Set-Off &amp; Compliance</h3>
                  <p className="text-[11px] text-[var(--app-muted)]">Current Active Filing Rules</p>
                </div>
              </div>
              {[
                ["STCL / LTCL Set-Off", "8-Yr Carry Forward", "sky", `STCL offsets STCG & LTCG; LTCL offsets LTCG only. Crypto losses ${activeRules.cryptoVda.allowLossSetoff ? "enabled." : "cannot be set off (Sec 115BBH)."}`],
                ["Harvesting Cutoff", "March 31", "emerald", `FY settlement window: ${fyWindowText}.`],
                ["Individual ITR Filing", "July 31", "sky", "File ITR-2 / ITR-3 before due date to carry forward capital losses."],
              ].map(([title, badge, variant, desc]) => (
                <div key={title} className="p-2.5 rounded-xl bg-[var(--app-card-subtle)] border border-[var(--app-border)] space-y-1">
                  <div className="flex justify-between items-center font-semibold">
                    <span>{title}</span>
                    <Badge variant={variant as BadgeVariant} size="xs">{badge}</Badge>
                  </div>
                  <p className="text-[11px] text-[var(--app-muted)]">{desc}</p>
                </div>
              ))}
            </Card>
          </div>

          {showManualEditor && (
            <Card className="p-5 sm:p-6 space-y-5">
              <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                <div>
                  <h2 className="text-sm sm:text-base font-bold">Manual Override for Current System ({activePreset.label})</h2>
                  <p className="text-xs text-[var(--app-muted)]">Optional fine-tuning or JSON import/export for current tax rules.</p>
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  <Button variant="outline" size="sm" icon={<Download size={13} />} onClick={handleExportPresetJson}>Export JSON</Button>
                  <Button variant="outline" size="sm" icon={<Upload size={13} />} onClick={() => setShowJsonImport((v) => !v)}>Import JSON</Button>
                  {activePreset.isCustomized && (
                    <Button variant="outline" size="sm" icon={<RotateCcw size={13} />} onClick={handleResetCurrentRules} disabled={isSavingRules}>Reset Default</Button>
                  )}
                  <Button
                    variant="primary"
                    size="sm"
                    disabled={isSavingRules}
                    onClick={() =>
                      void saveRuleOverride(
                        { rulesVersion: editorRulesVersion.trim() || undefined, ...editorRulesDraft },
                        "Current Tax Rules Updated",
                        `Saved rules for ${activePreset.label}.`
                      )
                    }
                  >
                    {isSavingRules ? "Saving..." : "Save & Recalculate"}
                  </Button>
                </div>
              </div>

              {showJsonImport && (
                <div className="p-3.5 rounded-xl border border-[var(--app-border)] bg-[var(--app-card-subtle)] space-y-2.5 text-xs">
                  <div className="font-semibold">Paste JSON Preset Override (TaxRuleOverride)</div>
                  <textarea
                    rows={4}
                    value={jsonImportText}
                    onChange={(e) => setJsonImportText(e.target.value)}
                    placeholder='{"rulesVersion": "Union Budget 2027", "equity": {"ltcgExemptionLimit": 150000}}'
                    className="w-full p-2.5 rounded-lg border border-[var(--app-border)] bg-[var(--app-card)] font-mono text-xs focus:outline-hidden focus:border-emerald-500"
                  />
                  <div className="flex justify-end gap-2">
                    <Button variant="outline" size="sm" onClick={() => setShowJsonImport(false)}>Cancel</Button>
                    <Button variant="primary" size="sm" onClick={() => void handleImportPresetJson()}>Apply JSON</Button>
                  </div>
                </div>
              )}

              <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3 text-xs">
                <label className="space-y-1 sm:col-span-2">
                  <span className="block text-[11px] font-medium text-[var(--app-muted)]">Statute / Budget Version</span>
                  <input
                    type="text"
                    value={editorRulesVersion}
                    onChange={(e) => updateDraft({ version: e.target.value })}
                    className={INPUT_CLS}
                  />
                </label>

                {ruleEditorFields.map((f) => (
                  <label key={f.label} className="space-y-1">
                    <span className="block text-[11px] font-medium text-[var(--app-muted)]">{f.label}</span>
                    <input
                      type="number"
                      min={0}
                      max={f.max}
                      step={f.step}
                      value={f.value}
                      onChange={(e) => {
                        const raw = Math.max(0, Number(e.target.value) || 0);
                        f.onChange(f.max ? Math.min(f.max, raw) : raw);
                      }}
                      className={INPUT_CLS}
                    />
                  </label>
                ))}
              </div>

              <div className="space-y-2 pt-2 border-t border-[var(--app-border)]">
                <div className="flex items-center justify-between">
                  <span className="text-xs font-bold">New Regime Tax Brackets</span>
                  <Button variant="outline" size="sm" icon={<Plus size={12} />} onClick={addNewSlabRow}>Add Slab Bracket</Button>
                </div>
                <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-2.5 text-xs">
                  {editorRulesDraft.newRegime.slabs.map((slab, idx) => (
                    <div key={idx} className="p-2.5 rounded-xl border border-[var(--app-border)] bg-[var(--app-card-subtle)] space-y-2">
                      <div className="flex items-center justify-between text-[11px] text-[var(--app-muted)]">
                        <span>Bracket #{idx + 1}</span>
                        {editorRulesDraft.newRegime.slabs.length > 2 && slab.upTo !== null && (
                          <button type="button" onClick={() => removeSlabRow(idx)} className="text-rose-400 hover:text-rose-300 cursor-pointer">
                            Remove
                          </button>
                        )}
                      </div>
                      <div className="grid grid-cols-2 gap-2">
                        <input
                          type="number"
                          disabled={idx === editorRulesDraft.newRegime.slabs.length - 1}
                          placeholder={idx === editorRulesDraft.newRegime.slabs.length - 1 ? "Top (∞)" : "Ceiling (₹)"}
                          value={slab.upTo === 0 ? "" : (slab.upTo ?? "")}
                          onChange={(e) => {
                            const isLast = idx === editorRulesDraft.newRegime.slabs.length - 1;
                            if (isLast) return;
                            const val = e.target.value.trim();
                            if (val === "") {
                              updateNewSlab(idx, { upTo: 0 });
                              return;
                            }
                            const num = Number(val);
                            if (Number.isFinite(num)) {
                              updateNewSlab(idx, { upTo: Math.max(0, num) });
                            }
                          }}
                          onBlur={() => {
                            const isLast = idx === editorRulesDraft.newRegime.slabs.length - 1;
                            if (isLast) return;
                            const prevCeiling = idx > 0 ? editorRulesDraft.newRegime.slabs[idx - 1]?.upTo || 0 : 0;
                            if (!slab.upTo || slab.upTo <= prevCeiling) {
                              updateNewSlab(idx, { upTo: prevCeiling + 100000 });
                            }
                          }}
                          className="w-full px-2 py-1 rounded-md border border-[var(--app-border)] bg-[var(--app-card)] font-mono text-[11px] disabled:opacity-60"
                        />
                        <input
                          type="number"
                          min={0}
                          max={100}
                          step={1}
                          value={Math.round(slab.rate * 1000) / 10}
                          onChange={(e) =>
                            updateNewSlab(idx, { rate: Math.min(1, Math.max(0, (Number(e.target.value) || 0) / 100)) })
                          }
                          className="w-full px-2 py-1 rounded-md border border-[var(--app-border)] bg-[var(--app-card)] font-mono text-[11px]"
                        />
                      </div>
                    </div>
                  ))}
                </div>
              </div>
            </Card>
          )}
        </div>
      )}
    </div>
  );
}
