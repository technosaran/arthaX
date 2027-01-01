import { mulMoney, percentMoney, roundMoney, subMoney, sumMoney } from "@/utils/money";

export type AutoSnapshotSchedule = "off" | "weekly" | "biweekly" | "monthly";

export type AllocationCategory =
  | "Equity"
  | "Debt"
  | "Real Estate"
  | "Commodities"
  | "Cash & Savings"
  | "Crypto"
  | "Alternatives"
  | "Other";

export const ALLOCATION_CATEGORIES: AllocationCategory[] = [
  "Equity",
  "Debt",
  "Real Estate",
  "Commodities",
  "Cash & Savings",
  "Crypto",
  "Alternatives",
  "Other",
];

export const DEFAULT_TARGET_ALLOCATION: Record<AllocationCategory, number> = {
  Equity: 55,
  Debt: 20,
  "Real Estate": 10,
  Commodities: 10,
  "Cash & Savings": 5,
  Crypto: 0,
  Alternatives: 0,
  Other: 0,
};

export const ALLOCATION_CATEGORY_COLORS: Record<AllocationCategory, string> = {
  Equity: "#10B981",
  Debt: "#3B82F6",
  "Real Estate": "#F59E0B",
  Commodities: "#EAB308",
  "Cash & Savings": "#06B6D4",
  Crypto: "#A855F7",
  Alternatives: "#EC4899",
  Other: "#94A3B8",
};

export const SUB_CATEGORY_OPTIONS: Partial<Record<AllocationCategory, string[]>> = {
  Equity: ["Equity Mutual Fund", "Direct Stock", "Index / ETF", "International Equity"],
  Debt: ["EPF / PPF / NPS", "Bonds & SGB", "Fixed Deposit", "Debt Mutual Fund"],
  "Real Estate": ["Residential Property", "Commercial Property", "Land / Plot", "REIT"],
  Commodities: ["Physical Gold", "Gold ETF / SGB", "Silver", "Other Commodities"],
};

export type SubTargetMap = Partial<Record<AllocationCategory, Record<string, number>>>;

export interface NormalizedHolding {
  id: string;
  name: string;
  category: AllocationCategory;
  subType: string;
  currentValue: number;
  investedValue: number;
  region: "India" | "USA" | "Global";
  currency: "INR" | "USD";
  isEquityLike: boolean;
  sourceTab: string;
  valuationStatus?: "LIVE" | "EXPLICIT" | "STALE_QUOTE" | "COST_BASIS_FALLBACK" | "UNAVAILABLE";
  valuationSource?: string;
}

export interface AllocationRow {
  category: AllocationCategory;
  color: string;
  actualPct: number;
  currentValue: number;
  targetPct: number;
  targetValue: number;
  gapValue: number;
  diffPct: number;
  actionType: "ADD" | "REDUCE" | "ON_TRACK";
  actionLabel: string;
  holdingsCount: number;
  subTypes: Array<{
    subType: string;
    count: number;
    actualPct: number;
    currentValue: number;
    targetPct: number | null;
    holdings: NormalizedHolding[];
  }>;
}

export interface RebalancingInsight {
  id: string;
  title: string;
  description: string;
  tone: "emerald" | "amber" | "sky" | "rose";
  category: AllocationCategory;
}

export interface AllocationAnalysisResult {
  totalValue: number;
  needsRebalancing: boolean;
  offTargetCount: number;
  rows: AllocationRow[];
  insights: RebalancingInsight[];
}

export interface GeographyBucket {
  region: "India" | "USA" | "Global";
  value: number;
  pct: number;
  holdingsCount: number;
  topHoldings: NormalizedHolding[];
}

export interface CurrencyExposureBucket {
  currency: "INR" | "USD";
  valueInr: number;
  pct: number;
  holdingsCount: number;
  topHoldings: NormalizedHolding[];
}

export interface SipPlanItem {
  id: string;
  name: string;
  holdingId?: string | null;
  category: AllocationCategory;
  monthlyAmount: number;
  currency: "INR";
}

const INTERNATIONAL_USA_REGEX =
  /\b(nasdaq|s&p\s*500|us\s*equity|usa|vested|indmoney|nyse|apple|microsoft|alphabet|google|amazon|meta|nvidia|tesla|fang|msci\s*usa)\b/i;
const INTERNATIONAL_GLOBAL_REGEX =
  /\b(global|world|international|emerging\s*markets|europe|china|japan|hang\s*seng|eafe|msci\s*world|foreign|forex)\b/i;

export function inferHoldingRegion(name: string, exchange?: string | null): "India" | "USA" | "Global" {
  const ex = String(exchange || "").trim().toUpperCase();
  if (ex === "NASDAQ" || ex === "NYSE" || ex === "US") return "USA";
  if (INTERNATIONAL_USA_REGEX.test(name)) return "USA";
  if (INTERNATIONAL_GLOBAL_REGEX.test(name)) return "Global";
  return "India";
}

export function isDebtMutualFundName(name: string, category?: string | null): boolean {
  const text = `${name} ${category || ""}`.toLowerCase();
  return /\b(liquid|overnight|gilt|money\s*market|corporate\s*bond|short\s*duration|ultra\s*short|dynamic\s*bond|banking\s*&?\s*psu|debt|fixed\s*maturity|fmp|treasury)\b/i.test(
    text
  );
}

export function isCommodityFundName(name: string, category?: string | null): boolean {
  const text = `${name} ${category || ""}`.toLowerCase();
  return /\b(gold|silver|bullion|commodity|commodities)\b/i.test(text);
}

export function normalizeTargetAllocation(
  raw?: Partial<Record<string, number>> | null
): Record<AllocationCategory, number> {
  const result: Record<AllocationCategory, number> = { ...DEFAULT_TARGET_ALLOCATION };
  if (!raw) return result;
  let hasAny = false;
  for (const cat of ALLOCATION_CATEGORIES) {
    const val = raw[cat];
    if (typeof val === "number" && Number.isFinite(val) && val >= 0) {
      result[cat] = roundMoney(val);
      hasAny = true;
    }
  }
  if (!hasAny) return { ...DEFAULT_TARGET_ALLOCATION };
  return result;
}

export function validateTargetAllocationSum(targets: Record<AllocationCategory, number>): {
  valid: boolean;
  total: number;
} {
  const total = roundMoney(sumMoney(ALLOCATION_CATEGORIES.map((c) => Number(targets[c] || 0))));
  return {
    valid: Math.abs(total - 100) <= 0.05,
    total,
  };
}

export function computeAllocationAnalysis(
  holdings: NormalizedHolding[],
  targetsInput?: Partial<Record<string, number>> | null,
  subTargets?: SubTargetMap | null
): AllocationAnalysisResult {
  const targets = normalizeTargetAllocation(targetsInput);
  const positiveHoldings = holdings.filter((h) => Number(h.currentValue) > 0);
  const totalValue = roundMoney(sumMoney(positiveHoldings.map((h) => h.currentValue)));

  const grouped = new Map<AllocationCategory, NormalizedHolding[]>();
  for (const cat of ALLOCATION_CATEGORIES) {
    grouped.set(cat, []);
  }
  for (const h of positiveHoldings) {
    const list = grouped.get(h.category) || [];
    list.push(h);
    grouped.set(h.category, list);
  }

  const rows: AllocationRow[] = ALLOCATION_CATEGORIES.map((category) => {
    const catHoldings = grouped.get(category) || [];
    const currentValue = roundMoney(sumMoney(catHoldings.map((h) => h.currentValue)));
    const actualPct = totalValue > 0 ? roundMoney(percentMoney(currentValue, totalValue)) : 0;
    const targetPct = roundMoney(targets[category] ?? 0);
    const targetValue = roundMoney(mulMoney(totalValue, targetPct / 100));
    const gapValue = roundMoney(subMoney(targetValue, currentValue));
    const diffPct = roundMoney(actualPct - targetPct);

    // Threshold: within 2% or ₹1,000 is considered on track
    const threshold = Math.max(1000, totalValue * 0.015);
    let actionType: AllocationRow["actionType"] = "ON_TRACK";
    let actionLabel = "On track";
    if (totalValue > 0) {
      if (gapValue > threshold) {
        actionType = "ADD";
        actionLabel = `Add ₹${formatCompactInr(gapValue)}`;
      } else if (gapValue < -threshold) {
        actionType = "REDUCE";
        actionLabel = `Reduce ₹${formatCompactInr(Math.abs(gapValue))}`;
      }
    }

    const subMap = new Map<string, NormalizedHolding[]>();
    for (const h of catHoldings) {
      const key = h.subType || category;
      const arr = subMap.get(key) || [];
      arr.push(h);
      subMap.set(key, arr);
    }

    const catSubTargets = subTargets?.[category] || {};
    const subTypes = Array.from(subMap.entries())
      .map(([subType, items]) => {
        const subVal = roundMoney(sumMoney(items.map((x) => x.currentValue)));
        return {
          subType,
          count: items.length,
          actualPct: totalValue > 0 ? roundMoney(percentMoney(subVal, totalValue)) : 0,
          currentValue: subVal,
          targetPct:
            typeof catSubTargets[subType] === "number" ? roundMoney(catSubTargets[subType]) : null,
          holdings: [...items].sort((a, b) => b.currentValue - a.currentValue),
        };
      })
      .sort((a, b) => b.currentValue - a.currentValue);

    return {
      category,
      color: ALLOCATION_CATEGORY_COLORS[category],
      actualPct,
      currentValue,
      targetPct,
      targetValue,
      gapValue,
      diffPct,
      actionType,
      actionLabel,
      holdingsCount: catHoldings.length,
      subTypes,
    };
  }).filter((row) => row.currentValue > 0 || row.targetPct > 0);

  const offTargetRows = rows.filter((r) => Math.abs(r.diffPct) > 5);
  const needsRebalancing = offTargetRows.length > 0;

  const insights: RebalancingInsight[] = [];
  if (totalValue > 0) {
    const overweight = [...rows]
      .filter((r) => r.diffPct > 5)
      .sort((a, b) => b.diffPct - a.diffPct);
    const underweight = [...rows]
      .filter((r) => r.diffPct < -5)
      .sort((a, b) => a.diffPct - b.diffPct);
    const onTrack = rows.filter((r) => Math.abs(r.diffPct) <= 2 && (r.currentValue > 0 || r.targetPct > 0));

    if (overweight[0]) {
      insights.push({
        id: `trim-${overweight[0].category}`,
        title: `Trim ${overweight[0].category}`,
        description: `${overweight[0].category} is ${overweight[0].actualPct.toFixed(1)}% of your portfolio vs ${overweight[0].targetPct.toFixed(0)}% target (overweight by ₹${formatCompactInr(Math.abs(overweight[0].gapValue))}).`,
        tone: "amber",
        category: overweight[0].category,
      });
    }
    if (underweight[0]) {
      insights.push({
        id: `boost-${underweight[0].category}`,
        title: `Boost ${underweight[0].category}`,
        description: `${underweight[0].category} needs ₹${formatCompactInr(underweight[0].gapValue)} to climb from ${underweight[0].actualPct.toFixed(1)}% to your ${underweight[0].targetPct.toFixed(0)}% target.`,
        tone: "sky",
        category: underweight[0].category,
      });
    }
    if (underweight.length > 0) {
      const topGap = [...underweight].sort((a, b) => b.gapValue - a.gapValue)[0];
      insights.push({
        id: "next-investment",
        title: "Next investment",
        description: `Direct fresh SIPs and cash surpluses into ${topGap.category} first to close the ${Math.abs(topGap.diffPct).toFixed(1)}% gap without selling existing assets.`,
        tone: "emerald",
        category: topGap.category,
      });
    }
    if (onTrack[0]) {
      insights.push({
        id: `ontrack-${onTrack[0].category}`,
        title: `${onTrack[0].category} on target`,
        description: `${onTrack[0].category} sits at ${onTrack[0].actualPct.toFixed(1)}%, aligned with your ${onTrack[0].targetPct.toFixed(0)}% target.`,
        tone: "emerald",
        category: onTrack[0].category,
      });
    }
  }

  return {
    totalValue,
    needsRebalancing,
    offTargetCount: offTargetRows.length,
    rows,
    insights,
  };
}

export function computeGeographyExposure(
  holdings: NormalizedHolding[],
  mode: "all" | "equity"
): {
  totalValue: number;
  indiaPct: number;
  internationalPct: number;
  indiaValue: number;
  internationalValue: number;
  regions: GeographyBucket[];
  currencies: CurrencyExposureBucket[];
} {
  const filtered = holdings.filter((h) => {
    if (Number(h.currentValue) <= 0) return false;
    return mode === "equity" ? h.isEquityLike : true;
  });

  const totalValue = roundMoney(sumMoney(filtered.map((h) => h.currentValue)));
  const regionOrder: Array<"India" | "USA" | "Global"> = ["India", "USA", "Global"];

  const regions: GeographyBucket[] = regionOrder
    .map((region) => {
      const items = filtered.filter((h) => h.region === region);
      const value = roundMoney(sumMoney(items.map((h) => h.currentValue)));
      return {
        region,
        value,
        pct: totalValue > 0 ? roundMoney(percentMoney(value, totalValue)) : 0,
        holdingsCount: items.length,
        topHoldings: [...items].sort((a, b) => b.currentValue - a.currentValue).slice(0, 8),
      };
    })
    .filter((r) => r.value > 0);

  const indiaValue = regions.find((r) => r.region === "India")?.value ?? 0;
  const internationalValue = roundMoney(subMoney(totalValue, indiaValue));
  const indiaPct = totalValue > 0 ? roundMoney(percentMoney(indiaValue, totalValue)) : 0;
  const internationalPct = totalValue > 0 ? roundMoney(subMoney(100, indiaPct)) : 0;

  const currencyOrder: Array<"INR" | "USD"> = ["INR", "USD"];
  const currencies: CurrencyExposureBucket[] = currencyOrder
    .map((currency) => {
      const items = filtered.filter((h) => h.currency === currency);
      const valueInr = roundMoney(sumMoney(items.map((h) => h.currentValue)));
      return {
        currency,
        valueInr,
        pct: totalValue > 0 ? roundMoney(percentMoney(valueInr, totalValue)) : 0,
        holdingsCount: items.length,
        topHoldings: [...items].sort((a, b) => b.currentValue - a.currentValue).slice(0, 8),
      };
    })
    .filter((c) => c.valueInr > 0);

  return {
    totalValue,
    indiaPct,
    internationalPct,
    indiaValue,
    internationalValue,
    regions,
    currencies,
  };
}

export function computeSipPlanSummary(
  items: SipPlanItem[],
  monthlyBudget: number
): {
  totalPlanned: number;
  monthlyBudget: number;
  remainingBudget: number;
  utilizationPct: number;
  isOverBudget: boolean;
  itemsWithShare: Array<SipPlanItem & { shareOfPlannedPct: number; shareOfBudgetPct: number | null }>;
} {
  const totalPlanned = roundMoney(sumMoney(items.map((i) => Math.max(0, Number(i.monthlyAmount) || 0))));
  const budget = Math.max(0, roundMoney(Number(monthlyBudget) || 0));
  const remainingBudget = roundMoney(subMoney(budget, totalPlanned));
  const utilizationPct = budget > 0 ? roundMoney(percentMoney(totalPlanned, budget)) : 0;

  return {
    totalPlanned,
    monthlyBudget: budget,
    remainingBudget,
    utilizationPct,
    isOverBudget: budget > 0 && totalPlanned > budget,
    itemsWithShare: items.map((item) => ({
      ...item,
      shareOfPlannedPct: totalPlanned > 0 ? roundMoney(percentMoney(item.monthlyAmount, totalPlanned)) : 0,
      shareOfBudgetPct: budget > 0 ? roundMoney(percentMoney(item.monthlyAmount, budget)) : null,
    })),
  };
}

export function formatCompactInr(amount: number): string {
  const abs = Math.abs(Number(amount) || 0);
  const sign = amount < 0 ? "-" : "";
  if (abs >= 1e7) return `${sign}${(abs / 1e7).toFixed(2).replace(/\.00$/, "")} Cr`;
  if (abs >= 1e5) return `${sign}${(abs / 1e5).toFixed(2).replace(/\.00$/, "")}L`;
  if (abs >= 1e3) return `${sign}${(abs / 1e3).toFixed(1).replace(/\.0$/, "")}K`;
  return `${sign}${Math.round(abs).toLocaleString("en-IN")}`;
}
