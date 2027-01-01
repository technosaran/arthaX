import { addMoney, percentMoney, roundMoney, subMoney, sumMoney } from "@/utils/money";
import { getCurrentMonthYear, computePrevMonth, formatMonthDisplay } from "@/utils/monthUtils";

export type InsightsPeriodKey = "month" | "last_month" | "12m" | "ytd" | "custom";

export interface InsightExpenseEntry {
  id: string;
  title: string;
  amount: number;
  category: string;
  date: string;
  isRecurring: boolean;
  isInvestment: boolean;
  accountName?: string;
}

export interface InsightIncomeEntry {
  id: string;
  title: string;
  amount: number;
  category: string;
  date: string;
  isRecurring: boolean;
}

export interface InsightInvestmentEntry {
  id: string;
  title: string;
  amount: number;
  category: string;
  date: string;
}

export interface CategoryBreakdownItem {
  category: string;
  amount: number;
  pct: number;
  count: number;
  monthlyAvg: number;
}

export interface MonthlyTrendBucket {
  month: string; // YYYY-MM
  label: string;
  income: number;
  expenses: number;
  invested: number;
  saved: number;
  byCategory: Record<string, number>;
}

export interface MoneyInsightCallout {
  id: string;
  title: string;
  detail: string;
  tone: "emerald" | "sky" | "amber" | "rose";
}

export interface MoneyInsightsResult {
  period: {
    key: InsightsPeriodKey;
    label: string;
    startDate: string;
    endDate: string;
    monthCount: number;
  };
  totals: {
    income: number;
    expenses: number;
    invested: number;
    saved: number;
    savingsRatePct: number;
    investmentRatePct: number;
  };
  expenseCategories: CategoryBreakdownItem[];
  incomeCategories: CategoryBreakdownItem[];
  recurringVsOneOff: {
    recurringAmount: number;
    recurringPct: number;
    recurringCount: number;
    recurringTopTitles: string[];
    oneOffAmount: number;
    oneOffPct: number;
    oneOffCount: number;
  };
  biggestExpenses: InsightExpenseEntry[];
  monthlyTrends: MonthlyTrendBucket[];
  availableCategories: string[];
  callouts: MoneyInsightCallout[];
  lifetimeTotals: {
    income: number;
    expenses: number;
    invested: number;
    saved: number;
    savingsRatePct: number;
    investmentRatePct: number;
    expenseCategories: CategoryBreakdownItem[];
    incomeCategories: CategoryBreakdownItem[];
  };
}

export function resolveInsightsPeriodBounds(
  period: InsightsPeriodKey,
  customFrom?: string | null,
  customTo?: string | null,
  nowDate: Date = new Date()
): { startDate: string; endDate: string; label: string; monthCount: number } {
  const currentMonth = getCurrentMonthYear(nowDate);
  const [curYear, curMon] = currentMonth.split("-").map(Number);

  const monthToStart = (ym: string) => `${ym}-01`;
  const monthToEnd = (ym: string) => {
    const [y, m] = ym.split("-").map(Number);
    const lastDay = new Date(Date.UTC(y, m, 0)).getUTCDate();
    return `${ym}-${String(lastDay).padStart(2, "0")}`;
  };

  if (period === "month") {
    return {
      startDate: monthToStart(currentMonth),
      endDate: monthToEnd(currentMonth),
      label: formatMonthDisplay(currentMonth),
      monthCount: 1,
    };
  }

  if (period === "last_month") {
    const prev = computePrevMonth(currentMonth, "2000-01");
    return {
      startDate: monthToStart(prev),
      endDate: monthToEnd(prev),
      label: formatMonthDisplay(prev),
      monthCount: 1,
    };
  }

  if (period === "ytd") {
    const janYm = `${curYear}-01`;
    return {
      startDate: monthToStart(janYm),
      endDate: monthToEnd(currentMonth),
      label: `YTD ${curYear}`,
      monthCount: Math.max(1, curMon),
    };
  }

  if (period === "custom" && customFrom && customTo && /^\d{4}-\d{2}$/.test(customFrom) && /^\d{4}-\d{2}$/.test(customTo)) {
    const [fromYm, toYm] = customFrom <= customTo ? [customFrom, customTo] : [customTo, customFrom];
    const [fy, fm] = fromYm.split("-").map(Number);
    const [ty, tm] = toYm.split("-").map(Number);
    let months = (ty - fy) * 12 + (tm - fm) + 1;
    let clampedFrom = fromYm;
    if (months > 24) {
      // Cap custom range to 24 months
      const totalMonths = ty * 12 + (tm - 1) - 23;
      const clampedY = Math.floor(totalMonths / 12);
      const clampedM = (totalMonths % 12) + 1;
      clampedFrom = `${clampedY}-${String(clampedM).padStart(2, "0")}`;
      months = 24;
    }
    return {
      startDate: monthToStart(clampedFrom),
      endDate: monthToEnd(toYm),
      label:
        clampedFrom === toYm
          ? formatMonthDisplay(toYm)
          : `${formatMonthDisplay(clampedFrom)} – ${formatMonthDisplay(toYm)}`,
      monthCount: Math.max(1, months),
    };
  }

  // Default: 12M rolling window ending at currentMonth
  let startYm = currentMonth;
  for (let i = 0; i < 11; i++) {
    startYm = computePrevMonth(startYm, "2000-01");
  }
  return {
    startDate: monthToStart(startYm),
    endDate: monthToEnd(currentMonth),
    label: "Last 12 Months",
    monthCount: 12,
  };
}

function enumerateMonthsBetween(startDate: string, endDate: string): string[] {
  const startYm = startDate.slice(0, 7);
  const endYm = endDate.slice(0, 7);
  const result: string[] = [];
  let [y, m] = startYm.split("-").map(Number);
  const [ey, em] = endYm.split("-").map(Number);
  let guard = 0;
  while ((y < ey || (y === ey && m <= em)) && guard < 36) {
    result.push(`${y}-${String(m).padStart(2, "0")}`);
    m += 1;
    if (m > 12) {
      m = 1;
      y += 1;
    }
    guard += 1;
  }
  return result;
}

function aggregateCategories(
  rows: Array<{ category: string; amount: number }>,
  total: number,
  monthCount: number
): CategoryBreakdownItem[] {
  const map = new Map<string, { amount: number; count: number }>();
  for (const r of rows) {
    const cat = r.category?.trim() || "Other";
    const prev = map.get(cat) || { amount: 0, count: 0 };
    map.set(cat, {
      amount: addMoney(prev.amount, Math.max(0, Number(r.amount) || 0)),
      count: prev.count + 1,
    });
  }
  return Array.from(map.entries())
    .filter(([, v]) => v.amount > 0)
    .map(([category, v]) => ({
      category,
      amount: roundMoney(v.amount),
      pct: total > 0 ? roundMoney(percentMoney(v.amount, total)) : 0,
      count: v.count,
      monthlyAvg: roundMoney(v.amount / Math.max(1, monthCount)),
    }))
    .sort((a, b) => b.amount - a.amount);
}

export function computeMoneyInsights(params: {
  expenses: InsightExpenseEntry[];
  incomes: InsightIncomeEntry[];
  investments: InsightInvestmentEntry[];
  period: InsightsPeriodKey;
  customFrom?: string | null;
  customTo?: string | null;
  selectedCategories?: string[] | null;
  nowDate?: Date;
}): MoneyInsightsResult {
  const bounds = resolveInsightsPeriodBounds(
    params.period,
    params.customFrom,
    params.customTo,
    params.nowDate
  );

  const categorySet = new Set<string>();
  for (const e of params.expenses) categorySet.add(e.category || "Other");
  for (const i of params.incomes) categorySet.add(i.category || "Salary");
  if (params.investments.length > 0) categorySet.add("Investment");
  const availableCategories = Array.from(categorySet).sort((a, b) => a.localeCompare(b));

  const filterActive = Array.isArray(params.selectedCategories) && params.selectedCategories.length > 0;
  const selectedSet = new Set(params.selectedCategories || []);

  const matchesCategory = (cat: string) => (!filterActive ? true : selectedSet.has(cat));

  const inRange = (dt: string) => dt >= bounds.startDate && dt <= bounds.endDate;

  const periodExpenses = params.expenses.filter(
    (e) => !e.isInvestment && inRange(e.date) && matchesCategory(e.category || "Other")
  );
  const periodIncomes = params.incomes.filter(
    (i) => inRange(i.date) && matchesCategory(i.category || "Salary")
  );
  const periodInvestments = [
    ...params.investments.filter((inv) => inRange(inv.date) && matchesCategory(inv.category || "Investment")),
    ...params.expenses
      .filter((e) => e.isInvestment && inRange(e.date) && matchesCategory("Investment"))
      .map((e) => ({
        id: e.id,
        title: e.title,
        amount: e.amount,
        category: "Investment",
        date: e.date,
      })),
  ];

  const totalIncome = roundMoney(sumMoney(periodIncomes.map((i) => i.amount)));
  const totalExpenses = roundMoney(sumMoney(periodExpenses.map((e) => e.amount)));
  const totalInvested = roundMoney(sumMoney(periodInvestments.map((inv) => inv.amount)));
  const saved = roundMoney(subMoney(totalIncome, totalExpenses));
  const savingsRatePct = totalIncome > 0 ? roundMoney(percentMoney(saved, totalIncome)) : 0;
  const investmentRatePct = totalIncome > 0 ? roundMoney(percentMoney(totalInvested, totalIncome)) : 0;

  const expenseCategories = aggregateCategories(periodExpenses, totalExpenses, bounds.monthCount);
  const incomeCategories = aggregateCategories(periodIncomes, totalIncome, bounds.monthCount);

  const recurringEntries = periodExpenses.filter((e) => e.isRecurring);
  const oneOffEntries = periodExpenses.filter((e) => !e.isRecurring);
  const recurringAmount = roundMoney(sumMoney(recurringEntries.map((e) => e.amount)));
  const oneOffAmount = roundMoney(sumMoney(oneOffEntries.map((e) => e.amount)));
  const recurringPct = totalExpenses > 0 ? roundMoney(percentMoney(recurringAmount, totalExpenses)) : 0;
  const oneOffPct = totalExpenses > 0 ? roundMoney(subMoney(100, recurringPct)) : 0;

  const recurringTopTitles = Array.from(new Set(recurringEntries.map((e) => e.title))).slice(0, 4);
  const biggestExpenses = [...periodExpenses].sort((a, b) => b.amount - a.amount).slice(0, 5);

  const months = enumerateMonthsBetween(bounds.startDate, bounds.endDate);
  const monthlyTrends: MonthlyTrendBucket[] = months.map((ym) => {
    const mExp = periodExpenses.filter((e) => e.date.startsWith(ym));
    const mInc = periodIncomes.filter((i) => i.date.startsWith(ym));
    const mInv = periodInvestments.filter((inv) => inv.date.startsWith(ym));
    const incTotal = roundMoney(sumMoney(mInc.map((i) => i.amount)));
    const expTotal = roundMoney(sumMoney(mExp.map((e) => e.amount)));
    const invTotal = roundMoney(sumMoney(mInv.map((inv) => inv.amount)));
    const byCategory: Record<string, number> = {};
    for (const e of mExp) {
      const cat = e.category || "Other";
      byCategory[cat] = addMoney(byCategory[cat] || 0, e.amount);
    }
    const [yy, mm] = ym.split("-");
    const monthNames = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
    const label = `${monthNames[Math.max(0, Number(mm) - 1)]} ${yy.slice(2)}`;
    return {
      month: ym,
      label,
      income: incTotal,
      expenses: expTotal,
      invested: invTotal,
      saved: roundMoney(subMoney(incTotal, expTotal)),
      byCategory,
    };
  });

  // Lifetime Totals (independent of period, respects category filter if active)
  const lifeExpenses = params.expenses.filter(
    (e) => !e.isInvestment && matchesCategory(e.category || "Other")
  );
  const lifeIncomes = params.incomes.filter((i) => matchesCategory(i.category || "Salary"));
  const lifeInvestments = [
    ...params.investments.filter((inv) => matchesCategory(inv.category || "Investment")),
    ...params.expenses
      .filter((e) => e.isInvestment && matchesCategory("Investment"))
      .map((e) => ({ id: e.id, title: e.title, amount: e.amount, category: "Investment", date: e.date })),
  ];
  const lifeIncomeTotal = roundMoney(sumMoney(lifeIncomes.map((i) => i.amount)));
  const lifeExpenseTotal = roundMoney(sumMoney(lifeExpenses.map((e) => e.amount)));
  const lifeInvestedTotal = roundMoney(sumMoney(lifeInvestments.map((inv) => inv.amount)));
  const lifeSaved = roundMoney(subMoney(lifeIncomeTotal, lifeExpenseTotal));
  const lifeMonthsSet = new Set([
    ...lifeExpenses.map((e) => e.date.slice(0, 7)),
    ...lifeIncomes.map((i) => i.date.slice(0, 7)),
  ]);
  const lifeMonthCount = Math.max(1, lifeMonthsSet.size);

  // Insight Callouts
  const callouts: MoneyInsightCallout[] = [];
  if (totalIncome > 0) {
    const leftoverAfterInv = roundMoney(subMoney(subMoney(totalIncome, totalExpenses), totalInvested));
    const leftoverPct = Math.round(percentMoney(leftoverAfterInv, totalIncome));
    callouts.push({
      id: "leftover-income",
      title:
        leftoverAfterInv >= 0
          ? `₹${Math.round(leftoverAfterInv).toLocaleString("en-IN")} (${leftoverPct}%) leftover income`
          : `Spending + investments exceeded income by ₹${Math.round(Math.abs(leftoverAfterInv)).toLocaleString("en-IN")}`,
      detail:
        leftoverAfterInv >= 0
          ? `After spending ₹${Math.round(totalExpenses).toLocaleString("en-IN")} and investing ₹${Math.round(totalInvested).toLocaleString("en-IN")} during ${bounds.label}, you retained ${leftoverPct}% unallocated cash.`
          : `Consider routing surpluses or trimming top discretionary categories during ${bounds.label}.`,
      tone: leftoverAfterInv >= 0 ? "emerald" : "rose",
    });
  }
  if (totalInvested > 0 && totalIncome > 0) {
    callouts.push({
      id: "investment-rate",
      title: `${Math.round(investmentRatePct)}% of income invested`,
      detail: `You deployed ₹${Math.round(totalInvested).toLocaleString("en-IN")} into investments against ₹${Math.round(totalIncome).toLocaleString("en-IN")} income in ${bounds.label}.`,
      tone: investmentRatePct >= 20 ? "emerald" : "sky",
    });
  }
  if (expenseCategories[0]) {
    callouts.push({
      id: "top-spend-cat",
      title: `Top category: ${expenseCategories[0].category} (${expenseCategories[0].pct.toFixed(0)}%)`,
      detail: `${expenseCategories[0].category} accounted for ₹${Math.round(expenseCategories[0].amount).toLocaleString("en-IN")} across ${expenseCategories[0].count} transaction(s).`,
      tone: "amber",
    });
  }

  return {
    period: {
      key: params.period,
      label: bounds.label,
      startDate: bounds.startDate,
      endDate: bounds.endDate,
      monthCount: bounds.monthCount,
    },
    totals: {
      income: totalIncome,
      expenses: totalExpenses,
      invested: totalInvested,
      saved,
      savingsRatePct,
      investmentRatePct,
    },
    expenseCategories,
    incomeCategories,
    recurringVsOneOff: {
      recurringAmount,
      recurringPct,
      recurringCount: recurringEntries.length,
      recurringTopTitles,
      oneOffAmount,
      oneOffPct,
      oneOffCount: oneOffEntries.length,
    },
    biggestExpenses,
    monthlyTrends,
    availableCategories,
    callouts,
    lifetimeTotals: {
      income: lifeIncomeTotal,
      expenses: lifeExpenseTotal,
      invested: lifeInvestedTotal,
      saved: lifeSaved,
      savingsRatePct: lifeIncomeTotal > 0 ? roundMoney(percentMoney(lifeSaved, lifeIncomeTotal)) : 0,
      investmentRatePct:
        lifeIncomeTotal > 0 ? roundMoney(percentMoney(lifeInvestedTotal, lifeIncomeTotal)) : 0,
      expenseCategories: aggregateCategories(lifeExpenses, lifeExpenseTotal, lifeMonthCount),
      incomeCategories: aggregateCategories(lifeIncomes, lifeIncomeTotal, lifeMonthCount),
    },
  };
}
