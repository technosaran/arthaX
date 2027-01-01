import type { AllocationCategory, NormalizedHolding, SipPlanItem } from "@/utils/allocationEngine";
import type { InsightExpenseEntry, InsightIncomeEntry, InsightInvestmentEntry } from "@/utils/moneyInsightsEngine";

export interface DemoSnapshotItem {
  id: string;
  snapshot_date: string;
  total_assets: number;
  total_liabilities: number;
  net_worth: number;
  label?: string | null;
  lineItems: Array<{ label: string; amount: number; kind: "asset" | "liability" }>;
}

export interface DemoGoalItem {
  id: string;
  title: string;
  targetAmount: number;
  currentAmount: number;
  targetDate: string;
  category: string;
}

export interface DemoLiabilityItem {
  id: string;
  name: string;
  type: string;
  amount: number;
}

export const INITIAL_DEMO_HOLDINGS: NormalizedHolding[] = [
  {
    id: "demo-re-1",
    name: "2BHK, Whitefield",
    category: "Real Estate",
    subType: "Residential Property",
    currentValue: 6500000,
    investedValue: 5000000,
    region: "India",
    currency: "INR",
    isEquityLike: false,
    sourceTab: "wealth-vault",
  },
  {
    id: "demo-mf-1",
    name: "UTI Nifty 50 Index Fund",
    category: "Equity",
    subType: "Index / ETF",
    currentValue: 862000,
    investedValue: 610000,
    region: "India",
    currency: "INR",
    isEquityLike: true,
    sourceTab: "mutual-funds",
  },
  {
    id: "demo-ret-1",
    name: "EPF / VPF",
    category: "Debt",
    subType: "EPF / PPF / NPS",
    currentValue: 781000,
    investedValue: 781000,
    region: "India",
    currency: "INR",
    isEquityLike: false,
    sourceTab: "wealth-vault",
  },
  {
    id: "demo-mf-2",
    name: "Parag Parikh Flexi Cap",
    category: "Equity",
    subType: "Equity Mutual Fund",
    currentValue: 634000,
    investedValue: 490000,
    region: "India",
    currency: "INR",
    isEquityLike: true,
    sourceTab: "mutual-funds",
  },
  {
    id: "demo-ret-2",
    name: "PPF (SBI)",
    category: "Debt",
    subType: "EPF / PPF / NPS",
    currentValue: 523000,
    investedValue: 523000,
    region: "India",
    currency: "INR",
    isEquityLike: false,
    sourceTab: "wealth-vault",
  },
  {
    id: "demo-mf-3",
    name: "Motilal Oswal Nasdaq 100 FoF",
    category: "Equity",
    subType: "International Equity",
    currentValue: 420000,
    investedValue: 310000,
    region: "USA",
    currency: "INR",
    isEquityLike: true,
    sourceTab: "mutual-funds",
  },
  {
    id: "demo-fd-1",
    name: "HDFC Corporate FD",
    category: "Debt",
    subType: "Fixed Deposit",
    currentValue: 500000,
    investedValue: 500000,
    region: "India",
    currency: "INR",
    isEquityLike: false,
    sourceTab: "bonds",
  },
  {
    id: "demo-eq-1",
    name: "HDFC Bank (250 shares)",
    category: "Equity",
    subType: "Direct Stock",
    currentValue: 242000,
    investedValue: 181000,
    region: "India",
    currency: "INR",
    isEquityLike: true,
    sourceTab: "stocks",
  },
  {
    id: "demo-eq-2",
    name: "US Stocks (Vested)",
    category: "Equity",
    subType: "International Equity",
    currentValue: 265000,
    investedValue: 210000,
    region: "Global",
    currency: "INR",
    isEquityLike: true,
    sourceTab: "stocks",
  },
  {
    id: "demo-gold-1",
    name: "Sovereign Gold Bond (SGB)",
    category: "Commodities",
    subType: "Gold ETF / SGB",
    currentValue: 318000,
    investedValue: 250000,
    region: "India",
    currency: "INR",
    isEquityLike: false,
    sourceTab: "gold-silver",
  },
];

export const DEMO_LIQUID_CASH = 367000;

export const INITIAL_DEMO_LIABILITIES: DemoLiabilityItem[] = [
  { id: "liab-home", name: "Home Loan", type: "Loan", amount: 3820000 },
  { id: "liab-car", name: "Vehicle Loan", type: "Loan", amount: 418000 },
  { id: "liab-cc", name: "HDFC Regalia Credit Card", type: "Credit Card", amount: 46000 },
];

export const ZERODHA_IMPORT_HOLDINGS: NormalizedHolding[] = [
  {
    id: "zerodha-tcs",
    name: "TCS (40 shares)",
    category: "Equity",
    subType: "Direct Stock",
    currentValue: 168000,
    investedValue: 132000,
    region: "India",
    currency: "INR",
    isEquityLike: true,
    sourceTab: "stocks",
  },
  {
    id: "zerodha-infy",
    name: "Infosys (75 shares)",
    category: "Equity",
    subType: "Direct Stock",
    currentValue: 142000,
    investedValue: 118000,
    region: "India",
    currency: "INR",
    isEquityLike: true,
    sourceTab: "stocks",
  },
  {
    id: "zerodha-reliance",
    name: "Reliance Industries (80 shares)",
    category: "Equity",
    subType: "Direct Stock",
    currentValue: 121000,
    investedValue: 96000,
    region: "India",
    currency: "INR",
    isEquityLike: true,
    sourceTab: "stocks",
  },
  {
    id: "zerodha-icici",
    name: "ICICI Bank (90 shares)",
    category: "Equity",
    subType: "Direct Stock",
    currentValue: 114000,
    investedValue: 88000,
    region: "India",
    currency: "INR",
    isEquityLike: true,
    sourceTab: "stocks",
  },
  {
    id: "zerodha-niftybees",
    name: "Nippon India Nifty BeES",
    category: "Equity",
    subType: "Index / ETF",
    currentValue: 85000,
    investedValue: 69000,
    region: "India",
    currency: "INR",
    isEquityLike: true,
    sourceTab: "stocks",
  },
  {
    id: "zerodha-lt",
    name: "Larsen & Toubro (15 shares)",
    category: "Equity",
    subType: "Direct Stock",
    currentValue: 55000,
    investedValue: 44000,
    region: "India",
    currency: "INR",
    isEquityLike: true,
    sourceTab: "stocks",
  },
];

export const INITIAL_DEMO_GOALS: DemoGoalItem[] = [
  {
    id: "goal-retire",
    title: "Retirement corpus",
    targetAmount: 25000000,
    currentAmount: 2423000,
    targetDate: "2052-01-01",
    category: "Retirement & FIRE",
  },
  {
    id: "goal-emerg",
    title: "Emergency fund",
    targetAmount: 600000,
    currentAmount: 0,
    targetDate: "2027-07-01",
    category: "Emergency Fund",
  },
  {
    id: "goal-gold",
    title: "Wedding gold",
    targetAmount: 500000,
    currentAmount: 318000,
    targetDate: "2028-11-01",
    category: "Wealth & Investment",
  },
];

export const INITIAL_DEMO_SNAPSHOTS: DemoSnapshotItem[] = [
  {
    id: "snap-1",
    snapshot_date: "2026-05-01",
    total_assets: 10340000,
    total_liabilities: 4444000,
    net_worth: 5896000,
    label: "Year start",
    lineItems: [
      { label: "Real Estate", amount: 6200000, kind: "asset" },
      { label: "Equity & MFs", amount: 1850000, kind: "asset" },
      { label: "Debt & EPF", amount: 1690000, kind: "asset" },
      { label: "Cash & Commodities", amount: 600000, kind: "asset" },
      { label: "Loans & Credit", amount: 4444000, kind: "liability" },
    ],
  },
  {
    id: "snap-2",
    snapshot_date: "2026-06-01",
    total_assets: 10520000,
    total_liabilities: 4424000,
    net_worth: 6096000,
    label: null,
    lineItems: [
      { label: "Real Estate", amount: 6250000, kind: "asset" },
      { label: "Equity & MFs", amount: 1960000, kind: "asset" },
      { label: "Debt & EPF", amount: 1710000, kind: "asset" },
      { label: "Cash & Commodities", amount: 600000, kind: "asset" },
      { label: "Loans & Credit", amount: 4424000, kind: "liability" },
    ],
  },
  {
    id: "snap-3",
    snapshot_date: "2026-08-01",
    total_assets: 10760000,
    total_liabilities: 4384000,
    net_worth: 6376000,
    label: null,
    lineItems: [
      { label: "Real Estate", amount: 6350000, kind: "asset" },
      { label: "Equity & MFs", amount: 2070000, kind: "asset" },
      { label: "Debt & EPF", amount: 1730000, kind: "asset" },
      { label: "Cash & Commodities", amount: 610000, kind: "asset" },
      { label: "Loans & Credit", amount: 4384000, kind: "liability" },
    ],
  },
  {
    id: "snap-4",
    snapshot_date: "2026-11-01",
    total_assets: 11140000,
    total_liabilities: 4324000,
    net_worth: 6816000,
    label: "Bonus received",
    lineItems: [
      { label: "Real Estate", amount: 6450000, kind: "asset" },
      { label: "Equity & MFs", amount: 2260000, kind: "asset" },
      { label: "Debt & EPF", amount: 1770000, kind: "asset" },
      { label: "Cash & Commodities", amount: 660000, kind: "asset" },
      { label: "Loans & Credit", amount: 4324000, kind: "liability" },
    ],
  },
  {
    id: "snap-5",
    snapshot_date: "2027-01-01",
    total_assets: 11412000,
    total_liabilities: 4284000,
    net_worth: 7128000,
    label: "Latest",
    lineItems: [
      { label: "Real Estate", amount: 6500000, kind: "asset" },
      { label: "Equity & MFs", amount: 2423000, kind: "asset" },
      { label: "Debt & EPF", amount: 1804000, kind: "asset" },
      { label: "Cash & Commodities", amount: 685000, kind: "asset" },
      { label: "Loans & Credit", amount: 4284000, kind: "liability" },
    ],
  },
];

export const INITIAL_DEMO_SIP_ITEMS: SipPlanItem[] = [
  {
    id: "sip-1",
    name: "UTI Nifty 50 Index Fund",
    holdingId: "demo-mf-1",
    category: "Equity",
    monthlyAmount: 20000,
    currency: "INR",
  },
  {
    id: "sip-2",
    name: "Parag Parikh Flexi Cap",
    holdingId: "demo-mf-2",
    category: "Equity",
    monthlyAmount: 15000,
    currency: "INR",
  },
  {
    id: "sip-3",
    name: "Motilal Oswal Nasdaq 100 FoF",
    holdingId: "demo-mf-3",
    category: "Equity",
    monthlyAmount: 10000,
    currency: "INR",
  },
];

export function buildDemoCashflowData(now: Date = new Date()): {
  expenses: InsightExpenseEntry[];
  incomes: InsightIncomeEntry[];
  investments: InsightInvestmentEntry[];
} {
  const ym = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}`;
  const prevDate = new Date(now.getFullYear(), now.getMonth() - 1, 1);
  const prevYm = `${prevDate.getFullYear()}-${String(prevDate.getMonth() + 1).padStart(2, "0")}`;
  const prev2Date = new Date(now.getFullYear(), now.getMonth() - 2, 1);
  const prev2Ym = `${prev2Date.getFullYear()}-${String(prev2Date.getMonth() + 1).padStart(2, "0")}`;

  const expenses: InsightExpenseEntry[] = [
    { id: "de-1", title: "BigBasket & Fresh Groceries", amount: 14200, category: "Groceries", date: `${ym}-14`, isRecurring: false, isInvestment: false },
    { id: "de-2", title: "Swiggy & Weekend Dining", amount: 9600, category: "Food & Dining", date: `${ym}-12`, isRecurring: false, isInvestment: false },
    { id: "de-3", title: "Amazon & Myntra", amount: 7400, category: "Shopping", date: `${ym}-10`, isRecurring: false, isInvestment: false },
    { id: "de-4", title: "Uber & Metro Commute", amount: 5200, category: "Transport", date: `${ym}-08`, isRecurring: false, isInvestment: false },
    { id: "de-5", title: "Electricity + Broadband", amount: 4300, category: "Utilities", date: `${ym}-05`, isRecurring: true, isInvestment: false },
    { id: "de-6", title: "Netflix + Movies", amount: 3100, category: "Entertainment", date: `${ym}-04`, isRecurring: true, isInvestment: false },
    { id: "de-7", title: "Weekend Trip", amount: 18500, category: "Travel & Vacations", date: `${prevYm}-19`, isRecurring: false, isInvestment: false },
    { id: "de-8", title: "Monthly Groceries", amount: 13800, category: "Groceries", date: `${prevYm}-12`, isRecurring: false, isInvestment: false },
    { id: "de-9", title: "Electricity + Broadband", amount: 4300, category: "Utilities", date: `${prevYm}-05`, isRecurring: true, isInvestment: false },
    { id: "de-10", title: "Dining & Cafes", amount: 8500, category: "Food & Dining", date: `${prevYm}-08`, isRecurring: false, isInvestment: false },
    { id: "de-11", title: "Annual Health Checkup", amount: 10000, category: "Healthcare", date: `${prev2Ym}-15`, isRecurring: false, isInvestment: false },
    { id: "de-12", title: "Monthly Groceries", amount: 12900, category: "Groceries", date: `${prev2Ym}-10`, isRecurring: false, isInvestment: false },
  ];

  const incomes: InsightIncomeEntry[] = [
    { id: "di-1", title: "Monthly Salary", amount: 168000, category: "Salary", date: `${ym}-01`, isRecurring: true },
    { id: "di-2", title: "Equity Dividends", amount: 3200, category: "Dividend", date: `${ym}-07`, isRecurring: false },
    { id: "di-3", title: "Monthly Salary", amount: 168000, category: "Salary", date: `${prevYm}-01`, isRecurring: true },
    { id: "di-4", title: "Monthly Salary", amount: 168000, category: "Salary", date: `${prev2Ym}-01`, isRecurring: true },
  ];

  const investments: InsightInvestmentEntry[] = [
    { id: "dinv-1", title: "Monthly Mutual Fund SIPs", amount: 45000, category: "Investment", date: `${ym}-05` },
    { id: "dinv-2", title: "Monthly Mutual Fund SIPs", amount: 45000, category: "Investment", date: `${prevYm}-05` },
    { id: "dinv-3", title: "Monthly Mutual Fund SIPs", amount: 45000, category: "Investment", date: `${prev2Ym}-05` },
  ];

  return { expenses, incomes, investments };
}

export function mapTypeToAllocationCategory(
  type: "Mutual Fund" | "Stock" | "Gold" | "Fixed Deposit" | "Real Estate" | "Crypto"
): { category: AllocationCategory; subType: string; isEquityLike: boolean } {
  switch (type) {
    case "Mutual Fund":
      return { category: "Equity", subType: "Equity Mutual Fund", isEquityLike: true };
    case "Stock":
      return { category: "Equity", subType: "Direct Stock", isEquityLike: true };
    case "Gold":
      return { category: "Commodities", subType: "Gold ETF / SGB", isEquityLike: false };
    case "Fixed Deposit":
      return { category: "Debt", subType: "Fixed Deposit", isEquityLike: false };
    case "Real Estate":
      return { category: "Real Estate", subType: "Residential Property", isEquityLike: false };
    case "Crypto":
      return { category: "Crypto", subType: "Digital Assets", isEquityLike: false };
  }
}
