import React, { createContext, useContext, useState, useEffect, useCallback, useMemo } from 'react';
import AsyncStorage from '@react-native-async-storage/async-storage';
import {
  Account,
  CanonicalTransaction,
  NetWorthSummary,
  InvestmentAsset,
  StockHolding,
  MutualFundHolding,
  BullionRate,
  CryptoHolding,
  BondHolding,
  FnoPosition,
  ForexPosition,
  ForexQuote,
  ForexSummary,
  SavingsGoal,
  FinancialInsight,
  CashFlowMetrics,
  BudgetPacingResult,
  TaxHarvestingMetrics,
  ReconciliationChecksumResult,
} from '../types';
import { addMoney, roundMoney, subMoney } from '../engine/money';
import {
  fetchAccounts,
  fetchTransactions,
  fetchStocks,
  fetchMutualFunds,
  fetchBullionPortfolio,
  fetchCryptoHoldings,
  fetchBonds,
  fetchFnoPositions,
  fetchGoals,
  fetchBudgetsWithSpend,
  fetchFamilyMembersCount,
  fetchNetWorthSnapshots,
  fetchLatestStatementSummary,
  fallbackInvestments,
  fallbackInsights,
  addTransaction as apiAddTransaction,
  executeInternalTransfer as apiExecuteTransfer,
  createAccountInSupabase as apiCreateAccount,
  createGoalInSupabase as apiCreateGoal,
} from '../api/financialService';
import {
  fetchAuthoritativeTaxAnalysis,
  fetchAnalyticsSummary,
  fetchReconciliationIssues,
  updateReconciliationIssue,
  fetchInAppNotifications,
  updateInAppNotification,
  fetchWealthForecast,
  fetchRunwayForecast,
  fetchForexPositions,
} from '../api/webApiClient';
import type {
  AuthoritativeTaxAnalysisResponse,
  MobileAnalyticsSummaryResponse,
  MobileReconciliationIssue,
  MobileNotificationItem,
} from '../api/webApiClientCore';
import { useAuth } from './AuthContext';
import {
  NetWorthSnapshotPoint,
  BudgetCategoryItem,
} from '../types';

export interface MobileForecastMilestone {
  year: number;
  nominalWealth: number;
  realWealth: number;
}

interface FinancialContextType {
  netWorth: NetWorthSummary;
  netWorthSource: 'LIVE_BFF' | 'UNAVAILABLE' | 'DEMO';
  cashFlow: CashFlowMetrics;
  budgetPacing: BudgetPacingResult;
  taxHarvesting: TaxHarvestingMetrics;
  reconciliation: ReconciliationChecksumResult;
  reconciliationIssues: MobileReconciliationIssue[];
  notifications: MobileNotificationItem[];
  unreadNotificationCount: number;
  forecastMilestones: MobileForecastMilestone[];
  forecastSource: 'SERVER_AFCE' | 'UNAVAILABLE' | 'DEMO';
  accounts: Account[];
  transactions: CanonicalTransaction[];
  investments: InvestmentAsset[];
  stocks: StockHolding[];
  mutualFunds: MutualFundHolding[];
  bullion: BullionRate[];
  cryptoAssets: CryptoHolding[];
  bonds: BondHolding[];
  fnoPositions: FnoPosition[];
  forexPositions: ForexPosition[];
  forexQuotes: Record<string, ForexQuote>;
  forexSummary: ForexSummary;
  forexSource: 'LIVE_AFCE' | 'UNAVAILABLE' | 'DEMO';
  forexError: string | null;
  forexTotalUsd: number;
  goals: SavingsGoal[];
  insights: FinancialInsight[];
  budgets: BudgetCategoryItem[];
  netWorthHistory: NetWorthSnapshotPoint[];
  familyMembersCount: number;
  bullionTotalValue: number;
  bullionTotalInvested: number;
  cryptoTotalUsd: number;
  isDemoMode: boolean;
  isLoading: boolean;
  isRefreshing: boolean;
  isPrivacyMasked: boolean;
  togglePrivacyMask: () => void;
  refreshData: () => Promise<void>;
  resolveReconciliationIssue: (issueId: string, action: 'RESOLVE' | 'DISMISS') => Promise<{ success: boolean; error?: string }>;
  markNotificationRead: (id: string) => Promise<void>;
  markAllNotificationsRead: () => Promise<void>;
  addNewTransaction: (tx: Omit<CanonicalTransaction, 'id' | 'user_id'>) => Promise<{ success: boolean; error?: string }>;
  executeTransfer: (params: { fromAccountId: string; toAccountId: string; amount: number; notes?: string }) => Promise<{ success: boolean; error?: string }>;
  createNewAccount: (params: { name: string; institution: string; type: Account['type']; balance: number }) => Promise<{ success: boolean; error?: string }>;
  addNewGoal: (goal: Omit<SavingsGoal, 'id'>) => Promise<{ success: boolean; error?: string }>;
}

const defaultCashFlow: CashFlowMetrics = {
  genuineIncome: 0,
  genuineExpense: 0,
  netSurplus: 0,
  savingsRate: 0,
  internalTransfersTotal: 0,
  totalTransactionCount: 0,
};

const FinancialContext = createContext<FinancialContextType>({
  netWorth: {
    totalAssets: 0,
    totalLiabilities: 0,
    netWorth: 0,
    liquidCash: 0,
    investmentsTotal: 0,
    creditOutstanding: 0,
    currency: 'INR',
    monthlySavingsRate: 0,
    monthlyBurnRate: 0,
    projectedRunwayDays: null,
    runwaySource: 'UNAVAILABLE',
  },
  netWorthSource: 'UNAVAILABLE',
  cashFlow: defaultCashFlow,
  budgetPacing: {
    spent: 0,
    limit: 0,
    remaining: 0,
    utilizationPercentage: 0,
    daysPassedInMonth: new Date().getDate(),
    totalDaysInMonth: new Date(new Date().getFullYear(), new Date().getMonth() + 1, 0).getDate(),
    expectedPacingPercentage: 0,
    status: 'UNAVAILABLE',
    source: 'UNAVAILABLE',
  },
  taxHarvesting: {
    ltcgRealized: 0,
    ltcgExemptionLimit: 125000,
    ltcgExemptionRemaining: 125000,
    ltcgTaxable: 0,
    stcgRealized: 0,
    estimatedTaxPayable: 0,
    taxLossHarvestingPotential: 0,
    harvestingCandidates: [],
  },
  reconciliation: {
    openingBalance: 0,
    closingBalance: 0,
    totalCredits: 0,
    totalDebits: 0,
    expectedClosing: null,
    variance: null,
    isBalanced: false,
    source: 'UNAVAILABLE',
    reconciliationStatus: 'UNAVAILABLE',
  },
  reconciliationIssues: [],
  notifications: [],
  unreadNotificationCount: 0,
  forecastMilestones: [],
  forecastSource: 'UNAVAILABLE',
  accounts: [],
  transactions: [],
  investments: [],
  stocks: [],
  mutualFunds: [],
  bullion: [],
  cryptoAssets: [],
  bonds: [],
  fnoPositions: [],
  forexPositions: [],
  forexQuotes: {},
  forexSummary: {
    openCount: 0,
    closedCount: 0,
    totalMarginUsedInr: 0,
    totalNotionalInr: 0,
    totalUnrealizedPnlInr: 0,
    totalRealizedPnlInr: 0,
    totalNetPnlInr: 0,
    hasUnconvertedQuotes: false,
  },
  forexSource: 'UNAVAILABLE',
  forexError: null,
  forexTotalUsd: 0,
  goals: [],
  insights: [],
  budgets: [],
  netWorthHistory: [],
  familyMembersCount: 0,
  bullionTotalValue: 0,
  bullionTotalInvested: 0,
  cryptoTotalUsd: 0,
  isDemoMode: false,
  isLoading: true,
  isRefreshing: false,
  isPrivacyMasked: false,
  togglePrivacyMask: () => {},
  refreshData: async () => {},
  resolveReconciliationIssue: async () => ({ success: false }),
  markNotificationRead: async () => {},
  markAllNotificationsRead: async () => {},
  addNewTransaction: async () => ({ success: false }),
  executeTransfer: async () => ({ success: false }),
  createNewAccount: async () => ({ success: false }),
  addNewGoal: async () => ({ success: false }),
});

export const FinancialProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const { user, isDemoUser } = useAuth();
  const [accounts, setAccounts] = useState<Account[]>([]);
  const [transactions, setTransactions] = useState<CanonicalTransaction[]>([]);
  const [stocks, setStocks] = useState<StockHolding[]>([]);
  const [mutualFunds, setMutualFunds] = useState<MutualFundHolding[]>([]);
  const [bullion, setBullion] = useState<BullionRate[]>([]);
  const [bullionTotalValue, setBullionTotalValue] = useState(0);
  const [bullionTotalInvested, setBullionTotalInvested] = useState(0);
  const [cryptoAssets, setCryptoAssets] = useState<CryptoHolding[]>([]);
  const [bonds, setBonds] = useState<BondHolding[]>([]);
  const [fnoPositions, setFnoPositions] = useState<FnoPosition[]>([]);
  const [forexPositions, setForexPositions] = useState<ForexPosition[]>([]);
  const [forexQuotes, setForexQuotes] = useState<Record<string, ForexQuote>>({});
  const [forexSummary, setForexSummary] = useState<ForexSummary>({
    openCount: 0,
    closedCount: 0,
    totalMarginUsedInr: 0,
    totalNotionalInr: 0,
    totalUnrealizedPnlInr: 0,
    totalRealizedPnlInr: 0,
    totalNetPnlInr: 0,
    hasUnconvertedQuotes: false,
  });
  const [goals, setGoals] = useState<SavingsGoal[]>([]);
  const [budgets, setBudgets] = useState<BudgetCategoryItem[]>([]);
  const [totalBudgetLimit, setTotalBudgetLimit] = useState(0);
  const [netWorthHistory, setNetWorthHistory] = useState<NetWorthSnapshotPoint[]>([]);
  const [familyMembersCount, setFamilyMembersCount] = useState(0);
  const [serverTaxAnalysis, setServerTaxAnalysis] = useState<AuthoritativeTaxAnalysisResponse | null>(null);
  const [serverAnalytics, setServerAnalytics] = useState<MobileAnalyticsSummaryResponse | null>(null);
  const [reconciliationIssues, setReconciliationIssues] = useState<MobileReconciliationIssue[]>([]);
  const [notifications, setNotifications] = useState<MobileNotificationItem[]>([]);
  const [serverForecastMilestones, setServerForecastMilestones] = useState<MobileForecastMilestone[]>([]);
  const [serverRunwayDays, setServerRunwayDays] = useState<number | null>(null);
  const [forexAvailable, setForexAvailable] = useState<boolean>(false);
  const [forexError, setForexError] = useState<string | null>(null);
  const [statementBounds, setStatementBounds] = useState<{
    openingBalance: number;
    closingBalance: number;
    totalCredits: number;
    totalDebits: number;
    expectedClosing?: number | null;
    variance?: number | null;
    reconciliationStatus?: string | null;
    reconciliationError?: string | null;
  } | null>(null);
  const [isLoading, setIsLoading] = useState(true);
  const [isRefreshing, setIsRefreshing] = useState(false);
  const [isPrivacyMasked, setIsPrivacyMasked] = useState(false);

  useEffect(() => {
    AsyncStorage.getItem('@arthax_privacy_mode').then((val) => {
      if (val === 'true') setIsPrivacyMasked(true);
    });
  }, []);

  const togglePrivacyMask = () => {
    setIsPrivacyMasked((prev) => {
      const next = !prev;
      AsyncStorage.setItem('@arthax_privacy_mode', next ? 'true' : 'false');
      return next;
    });
  };

  const activeReqSeqRef = React.useRef(0);

  const loadData = useCallback(async () => {
    const reqSeq = ++activeReqSeqRef.current;
    try {
      const demo = Boolean(isDemoUser && !user);
      const accs = await fetchAccounts(demo);
      const accountNameMap: Record<string, string> = {};
      for (const a of accs) accountNameMap[a.id] = a.name;

      const [
        txs,
        stkList,
        mfList,
        bullionRes,
        cryList,
        bndList,
        fnoList,
        goalList,
        famCount,
        snapshots,
        latestStmt,
        taxApiRes,
        analyticsRes,
        reconRes,
        notifRes,
        forexRes,
      ] = await Promise.all([
        fetchTransactions(demo, accountNameMap),
        fetchStocks(demo),
        fetchMutualFunds(demo),
        fetchBullionPortfolio(demo),
        fetchCryptoHoldings(demo),
        fetchBonds(demo),
        fetchFnoPositions(demo),
        fetchGoals(demo),
        fetchFamilyMembersCount(demo),
        fetchNetWorthSnapshots(demo),
        fetchLatestStatementSummary(demo),
        demo ? Promise.resolve(null) : fetchAuthoritativeTaxAnalysis().catch(() => null),
        demo ? Promise.resolve(null) : fetchAnalyticsSummary().catch(() => null),
        demo ? Promise.resolve(null) : fetchReconciliationIssues().catch(() => null),
        demo ? Promise.resolve(null) : fetchInAppNotifications().catch(() => null),
        demo ? Promise.resolve(null) : fetchForexPositions().catch(() => null),
      ]);

      const budgetRes = await fetchBudgetsWithSpend(demo, txs);
      if (reqSeq !== activeReqSeqRef.current) return;

      setServerTaxAnalysis(taxApiRes && taxApiRes.ok && taxApiRes.data ? taxApiRes.data : null);
      const liveAnalyticsData = analyticsRes && analyticsRes.ok && analyticsRes.data ? analyticsRes.data : null;
      setServerAnalytics(liveAnalyticsData);
      setReconciliationIssues(
        reconRes && reconRes.ok && Array.isArray(reconRes.data?.issues) ? reconRes.data.issues : []
      );
      setNotifications(
        notifRes && notifRes.ok && Array.isArray(notifRes.data?.notifications) ? notifRes.data.notifications : []
      );
      if (demo) {
        setForexPositions([]);
        setForexQuotes({});
        setForexSummary({
          openCount: 0,
          closedCount: 0,
          totalMarginUsedInr: 0,
          totalNotionalInr: 0,
          totalUnrealizedPnlInr: 0,
          totalRealizedPnlInr: 0,
          totalNetPnlInr: 0,
          hasUnconvertedQuotes: false,
        });
        setForexAvailable(true);
        setForexError(null);
      } else if (forexRes && forexRes.ok && forexRes.data) {
        setForexPositions(Array.isArray(forexRes.data.positions) ? forexRes.data.positions : []);
        setForexQuotes(forexRes.data.quotes || {});
        if (forexRes.data.summary) {
          setForexSummary(forexRes.data.summary);
        } else {
          setForexSummary({
            openCount: 0,
            closedCount: 0,
            totalMarginUsedInr: 0,
            totalNotionalInr: 0,
            totalUnrealizedPnlInr: 0,
            totalRealizedPnlInr: 0,
            totalNetPnlInr: 0,
            hasUnconvertedQuotes: false,
          });
        }
        setForexAvailable(true);
        setForexError(null);
      } else {
        setForexPositions([]);
        setForexQuotes({});
        setForexSummary({
          openCount: 0,
          closedCount: 0,
          totalMarginUsedInr: 0,
          totalNotionalInr: 0,
          totalUnrealizedPnlInr: 0,
          totalRealizedPnlInr: 0,
          totalNetPnlInr: 0,
          hasUnconvertedQuotes: false,
        });
        setForexAvailable(false);
        setForexError(forexRes?.error || 'Forex desk engine (Python AFCE) is temporarily unavailable.');
      }

      // Fetch 10-year server wealth forecast & cashflow runway from Python AFCE when authenticated (non-blocking)
      if (!demo && liveAnalyticsData?.portfolio?.netWorth !== undefined) {
        const nw = Number(liveAnalyticsData.portfolio.netWorth || 0);
        const monthlySurplus = Number(liveAnalyticsData.monthlyCashFlow?.netSavings || 0);
        const liquidCash = Number(liveAnalyticsData.portfolio.breakdown?.liquidCash ?? 0);
        const histExpenses = Array.isArray(liveAnalyticsData.monthlyCashFlowHistory)
          ? liveAnalyticsData.monthlyCashFlowHistory
              .map((m) => Math.max(0, Number(m.expenses || 0)))
              .filter((v) => Number.isFinite(v))
          : [];
        const fallbackExpense = Math.max(0, Number(liveAnalyticsData.monthlyCashFlow?.totalExpense ?? 0));
        const monthlyExpensesSeries = histExpenses.length > 0 ? histExpenses : [fallbackExpense];

        void fetchRunwayForecast({
          liquid_cash: Math.max(0, liquidCash),
          monthly_expenses: monthlyExpensesSeries,
        })
          .then((res) => {
            if (reqSeq !== activeReqSeqRef.current) return;
            const runwayMonths = res.ok ? Number(res.data?.runway_months) : NaN;
            setServerRunwayDays(
              Number.isFinite(runwayMonths) && runwayMonths >= 0 ? Math.round(runwayMonths * 30) : null
            );
          })
          .catch(() => {
            if (reqSeq !== activeReqSeqRef.current) return;
            setServerRunwayDays(null);
          });

        void Promise.all([1, 3, 5, 10].map((yr) =>
          fetchWealthForecast({
            current_net_worth: nw,
            monthly_surplus: Math.max(0, monthlySurplus),
            horizon_years: yr,
            expected_annual_return_pct: 12,
            inflation_pct: 6,
          }).then((res) => ({
            year: yr,
            nominalWealth: Number(res.data?.base_case?.nominal_wealth ?? 0),
            realWealth: Number(res.data?.base_case?.real_wealth ?? 0),
            ok: res.ok && Boolean(res.data?.base_case),
          })).catch(() => ({ year: yr, nominalWealth: 0, realWealth: 0, ok: false }))
        )).then((rows) => {
          if (reqSeq !== activeReqSeqRef.current) return;
          const valid = rows.filter((r) => r.ok).map(({ year, nominalWealth, realWealth }) => ({ year, nominalWealth, realWealth }));
          setServerForecastMilestones(valid);
        });
      } else {
        setServerForecastMilestones([]);
        setServerRunwayDays(null);
      }

      setAccounts(accs);
      setTransactions(txs);
      setStocks(stkList);
      setMutualFunds(mfList);
      setBullion(bullionRes.rates);
      setBullionTotalInvested(bullionRes.totalInvested);
      setBullionTotalValue(bullionRes.totalCurrentValue);
      setCryptoAssets(cryList);
      setBonds(bndList);
      setFnoPositions(fnoList);
      setGoals(goalList);
      setFamilyMembersCount(famCount);
      setBudgets(budgetRes.items);
      setTotalBudgetLimit(budgetRes.totalLimit);
      setNetWorthHistory(
        liveAnalyticsData?.netWorthHistory && liveAnalyticsData.netWorthHistory.length > 0
          ? liveAnalyticsData.netWorthHistory.map((pt) => ({
              snapshot_date: pt.date,
              net_worth: pt.netWorth,
              total_assets: pt.totalAssets,
              total_liabilities: pt.totalLiabilities,
            }))
          : snapshots
      );
      setStatementBounds(latestStmt);
    } finally {
      if (reqSeq === activeReqSeqRef.current) {
        setIsLoading(false);
        setIsRefreshing(false);
      }
    }
  }, [isDemoUser, user]);

  useEffect(() => {
    if (!user && !isDemoUser) {
      activeReqSeqRef.current += 1;
      setAccounts([]);
      setTransactions([]);
      setStocks([]);
      setMutualFunds([]);
      setBullion([]);
      setBullionTotalValue(0);
      setBullionTotalInvested(0);
      setCryptoAssets([]);
      setBonds([]);
      setFnoPositions([]);
      setForexPositions([]);
      setForexQuotes({});
      setForexSummary({
        openCount: 0,
        closedCount: 0,
        totalMarginUsedInr: 0,
        totalNotionalInr: 0,
        totalUnrealizedPnlInr: 0,
        totalRealizedPnlInr: 0,
        totalNetPnlInr: 0,
        hasUnconvertedQuotes: false,
      });
      setGoals([]);
      setFamilyMembersCount(0);
      setServerTaxAnalysis(null);
      setServerAnalytics(null);
      setReconciliationIssues([]);
      setNotifications([]);
      setServerForecastMilestones([]);
      setServerRunwayDays(null);
      setForexAvailable(false);
      setForexError(null);
      setBudgets([]);
      setTotalBudgetLimit(0);
      setNetWorthHistory([]);
      setStatementBounds(null);
      setIsLoading(false);
      return;
    }
    loadData();
  }, [loadData, user, isDemoUser]);

  const refreshData = async () => {
    setIsRefreshing(true);
    await loadData();
  };

  // Derive grouped INR Investments & separate USD Crypto
  const demoMode = Boolean(isDemoUser && !user);
  const forexSource: 'LIVE_AFCE' | 'UNAVAILABLE' | 'DEMO' = demoMode
    ? 'DEMO'
    : forexAvailable
      ? 'LIVE_AFCE'
      : 'UNAVAILABLE';
  const cryptoTotalUsd = useMemo(
    () =>
      cryptoAssets
        .filter((c) => c.currency === 'USD')
        .reduce((sum, c) => sum + (Number(c.currentValue) || 0), 0),
    [cryptoAssets]
  );

  const forexTotalUsd = useMemo(() => {
    const usdInr = forexQuotes['USD/INR']?.rate || 0;
    if (usdInr <= 0 || forexSummary.totalNotionalInr <= 0) return 0;
    return forexSummary.totalNotionalInr / usdInr;
  }, [forexQuotes, forexSummary.totalNotionalInr]);

  const investments = useMemo<InvestmentAsset[]>(() => {
    if (demoMode) return fallbackInvestments;
    const list: InvestmentAsset[] = [];
    const stkCur = stocks.reduce((s, x) => s + x.currentValue, 0);
    const stkInv = stocks.reduce((s, x) => s + x.quantity * x.avgPrice, 0);
    if (stocks.length > 0) {
      list.push({
        id: 'inv-stocks',
        name: 'Direct Equity / Stocks',
        symbol: 'NSE/BSE',
        assetClass: 'STOCKS',
        investedValue: stkInv,
        currentValue: stkCur,
        pnl: stkCur - stkInv,
        pnlPercentage: stkInv > 0 ? ((stkCur - stkInv) / stkInv) * 100 : 0,
        lastUpdated: new Date().toISOString(),
      });
    }
    const mfCur = mutualFunds.reduce((s, x) => s + x.currentValue, 0);
    const mfInv = mutualFunds.reduce((s, x) => s + x.investedValue, 0);
    if (mutualFunds.length > 0) {
      list.push({
        id: 'inv-mf',
        name: 'Mutual Funds (SIP Portfolio)',
        symbol: 'AMFI',
        assetClass: 'MUTUAL_FUNDS',
        investedValue: mfInv,
        currentValue: mfCur,
        pnl: mfCur - mfInv,
        pnlPercentage: mfInv > 0 ? ((mfCur - mfInv) / mfInv) * 100 : 0,
        lastUpdated: new Date().toISOString(),
      });
    }
    if (bullionTotalValue > 0 || bullionTotalInvested > 0) {
      list.push({
        id: 'inv-bullion',
        name: 'Physical Gold & Silver',
        symbol: 'BULLION',
        assetClass: 'GOLD_SILVER',
        investedValue: bullionTotalInvested,
        currentValue: bullionTotalValue,
        pnl: bullionTotalValue - bullionTotalInvested,
        pnlPercentage:
          bullionTotalInvested > 0
            ? ((bullionTotalValue - bullionTotalInvested) / bullionTotalInvested) * 100
            : 0,
        lastUpdated: new Date().toISOString(),
      });
    }
    const bndCur = bonds.reduce((s, x) => s + x.currentValue, 0);
    const bndInv = bonds.reduce((s, x) => s + x.investedAmount, 0);
    if (bonds.length > 0) {
      list.push({
        id: 'inv-bonds',
        name: 'Government & Corporate Bonds',
        symbol: 'BONDS',
        assetClass: 'BONDS',
        investedValue: bndInv,
        currentValue: bndCur,
        pnl: bndCur - bndInv,
        pnlPercentage: bndInv > 0 ? ((bndCur - bndInv) / bndInv) * 100 : 0,
        lastUpdated: new Date().toISOString(),
      });
    }
    return list;
  }, [demoMode, stocks, mutualFunds, bullionTotalInvested, bullionTotalValue, bonds]);

  // Canonical server BFF / Python AFCE financial metrics (no duplicate local financial engines)
  const cashFlow = useMemo<CashFlowMetrics>(() => {
    if (serverAnalytics?.monthlyCashFlow) {
      const m = serverAnalytics.monthlyCashFlow;
      return {
        genuineIncome: Number(m.totalIncome ?? 0),
        genuineExpense: Number(m.totalExpense ?? 0),
        netSurplus: Number(m.netSavings ?? 0),
        savingsRate: Number(m.savingsRatePercent ?? 0),
        internalTransfersTotal: Number(m.internalTransfersTotal ?? 0),
        totalTransactionCount: Number(m.transactionCount ?? transactions.length),
      };
    }
    if (demoMode) {
      let inc = 0;
      let exp = 0;
      for (const tx of transactions) {
        if (tx.is_transfer || tx.excluded_from_cashflow) continue;
        if (tx.direction === 'CREDIT') inc = addMoney(inc, tx.amount);
        else exp = addMoney(exp, tx.amount);
      }
      const surplus = subMoney(inc, exp);
      return {
        genuineIncome: inc,
        genuineExpense: exp,
        netSurplus: surplus,
        savingsRate: inc > 0 ? Math.round((surplus / inc) * 1000) / 10 : 0,
        internalTransfersTotal: 0,
        totalTransactionCount: transactions.length,
      };
    }
    return defaultCashFlow;
  }, [serverAnalytics, demoMode, transactions]);

  const netWorthSource: 'LIVE_BFF' | 'UNAVAILABLE' | 'DEMO' = demoMode
    ? 'DEMO'
    : typeof serverAnalytics?.portfolio?.netWorth === 'number'
      ? 'LIVE_BFF'
      : 'UNAVAILABLE';

  const netWorth = useMemo<NetWorthSummary>(() => {
    if (netWorthSource === 'LIVE_BFF' && serverAnalytics?.portfolio) {
      const p = serverAnalytics.portfolio;
      const liquidCash = Number(p.breakdown?.liquidCash ?? 0);
      const burn = cashFlow.genuineExpense;
      return {
        totalAssets: Number(p.totalAssets ?? 0),
        totalLiabilities: Number(p.totalLiabilities ?? 0),
        netWorth: Number(p.netWorth ?? 0),
        liquidCash,
        investmentsTotal: Number(p.breakdown?.totalInvestments ?? 0),
        creditOutstanding: Number(serverAnalytics.debtAndCreditSummary?.creditUsed ?? 0),
        currency: 'INR',
        monthlySavingsRate: cashFlow.savingsRate,
        monthlyBurnRate: burn,
        projectedRunwayDays: serverRunwayDays,
        runwaySource: serverRunwayDays !== null ? 'SERVER_AFCE' : 'UNAVAILABLE',
      };
    }
    if (demoMode) {
      const liquidCash = accounts
        .filter((a) => a.type === 'SAVINGS' || a.type === 'CURRENT' || a.type === 'WALLET')
        .reduce((s, a) => addMoney(s, Number(a.current_balance || 0)), 0);
      const creditOutstanding = accounts
        .filter((a) => a.type === 'CREDIT_CARD' || a.type === 'LOAN')
        .reduce((s, a) => addMoney(s, Math.abs(Number(a.current_balance || 0))), 0);
      const invTotal = roundMoney(
        stocks.reduce((s, x) => s + Number(x.currentValue || 0), 0) +
          mutualFunds.reduce((s, x) => s + Number(x.currentValue || 0), 0) +
          bonds.reduce((s, x) => s + Number(x.currentValue || 0), 0) +
          bullionTotalValue
      );
      const totalAssets = addMoney(liquidCash, invTotal);
      const net = subMoney(totalAssets, creditOutstanding);
      return {
        totalAssets,
        totalLiabilities: creditOutstanding,
        netWorth: net,
        liquidCash,
        investmentsTotal: invTotal,
        creditOutstanding,
        currency: 'INR',
        monthlySavingsRate: cashFlow.savingsRate,
        monthlyBurnRate: cashFlow.genuineExpense,
        projectedRunwayDays: cashFlow.genuineExpense > 0 ? Math.round((liquidCash / cashFlow.genuineExpense) * 30) : 0,
        runwaySource: 'DEMO',
      };
    }
    return {
      totalAssets: 0,
      totalLiabilities: 0,
      netWorth: 0,
      liquidCash: 0,
      investmentsTotal: 0,
      creditOutstanding: 0,
      currency: 'INR',
      monthlySavingsRate: 0,
      monthlyBurnRate: 0,
      projectedRunwayDays: null,
      runwaySource: 'UNAVAILABLE',
    };
  }, [netWorthSource, serverAnalytics, serverRunwayDays, cashFlow, demoMode, accounts, stocks, mutualFunds, bonds, bullionTotalValue]);

  const unreadNotificationCount = useMemo(
    () => notifications.filter((n) => !n.is_read).length,
    [notifications]
  );

  const forecastMilestones = useMemo<MobileForecastMilestone[]>(() => {
    if (serverForecastMilestones.length > 0) return serverForecastMilestones;
    if (demoMode) {
      return [
        { year: 1, nominalWealth: 1680000, realWealth: 1584906 },
        { year: 3, nominalWealth: 2640000, realWealth: 2216608 },
        { year: 5, nominalWealth: 3890000, realWealth: 2906834 },
        { year: 10, nominalWealth: 9120000, realWealth: 5092557 },
      ];
    }
    return [];
  }, [serverForecastMilestones, demoMode]);

  const forecastSource: 'SERVER_AFCE' | 'UNAVAILABLE' | 'DEMO' = demoMode
    ? 'DEMO'
    : serverForecastMilestones.length > 0
      ? 'SERVER_AFCE'
      : 'UNAVAILABLE';

  const resolveReconciliationIssue = useCallback(
    async (issueId: string, action: 'RESOLVE' | 'DISMISS') => {
      if (demoMode) return { success: false, error: 'Sign in with a live account to update reconciliation issues.' };
      const res = await updateReconciliationIssue(issueId, action);
      if (!res.ok) return { success: false, error: res.error || 'Failed to update reconciliation issue.' };
      if (Array.isArray(res.data?.issues)) {
        setReconciliationIssues(res.data.issues);
      } else {
        setReconciliationIssues((prev) =>
          prev.map((i) => (i.id === issueId ? { ...i, status: action === 'RESOLVE' ? 'RESOLVED' : 'DISMISSED' } : i))
        );
      }
      return { success: true };
    },
    [demoMode]
  );

  const markNotificationRead = useCallback(
    async (id: string) => {
      if (demoMode) return;
      setNotifications((prev) => prev.map((n) => (n.id === id ? { ...n, is_read: true } : n)));
      await updateInAppNotification({ id, is_read: true }).catch(() => {});
    },
    [demoMode]
  );

  const markAllNotificationsRead = useCallback(
    async () => {
      if (demoMode) return;
      setNotifications((prev) => prev.map((n) => ({ ...n, is_read: true })));
      await updateInAppNotification({ markAllRead: true }).catch(() => {});
    },
    [demoMode]
  );

  const budgetPacing = useMemo<BudgetPacingResult>(() => {
    const bp = serverAnalytics?.budgetPacing;
    if (bp) {
      const totalDays = Number(bp.totalDaysInMonth ?? 30);
      const passedDays = Number(bp.daysPassedInMonth ?? 1);
      return {
        spent: Number(bp.spent ?? 0),
        limit: Number(bp.limit ?? 0),
        remaining: Number(bp.remaining ?? 0),
        utilizationPercentage: Number(bp.utilizationPercentage ?? 0),
        daysPassedInMonth: passedDays,
        totalDaysInMonth: totalDays,
        expectedPacingPercentage: Number(bp.expectedPacingPercentage ?? 0),
        status: bp.status ?? 'ON_TRACK',
        source: 'LIVE_BFF',
        alertMessage: bp.alertMessage,
      };
    }
    const now = new Date();
    const daysInMonth = new Date(now.getFullYear(), now.getMonth() + 1, 0).getDate();
    const passed = now.getDate();
    if (demoMode) {
      const limit = totalBudgetLimit > 0 ? totalBudgetLimit : 0;
      const spent = budgets.length > 0 ? budgets.reduce((s, b) => s + b.spent, 0) : cashFlow.genuineExpense;
      return {
        spent,
        limit,
        remaining: subMoney(limit, spent),
        utilizationPercentage: limit > 0 ? Math.round((spent / limit) * 1000) / 10 : 0,
        daysPassedInMonth: passed,
        totalDaysInMonth: daysInMonth,
        expectedPacingPercentage: Math.round((passed / daysInMonth) * 1000) / 10,
        status: limit > 0 && spent > limit ? 'EXCEEDED' : 'ON_TRACK',
        source: 'DEMO',
      };
    }
    return {
      spent: 0,
      limit: 0,
      remaining: 0,
      utilizationPercentage: 0,
      daysPassedInMonth: passed,
      totalDaysInMonth: daysInMonth,
      expectedPacingPercentage: 0,
      status: 'UNAVAILABLE',
      source: 'UNAVAILABLE',
      alertMessage: 'Connect to server to load authoritative budget pacing.',
    };
  }, [serverAnalytics, budgets, totalBudgetLimit, cashFlow.genuineExpense, demoMode]);

  const taxHarvesting = useMemo<TaxHarvestingMetrics>(() => {
    if (serverTaxAnalysis?.realized) {
      const r = serverTaxAnalysis.realized;
      const ltcgRealized = Number(r.equityLtcgGain ?? 0);
      const ltcgTaxable = Number(r.equityLtcgTaxable ?? 0);
      const ltcgExemptionLimit = 125000;
      const ltcgExemptionRemaining = Math.max(0, ltcgExemptionLimit - Math.max(0, ltcgRealized));
      const opps = Array.isArray(serverTaxAnalysis.harvestingOpportunities)
        ? serverTaxAnalysis.harvestingOpportunities
        : [];
      const harvestingCandidates = opps.map((o) => ({
        name: String(o.symbol || 'Asset'),
        unrealizedLoss: Number(o.unrealizedLoss ?? 0),
        applicableRule: o.applicableRule,
        eligible: true,
        requiresReview: false,
      }));
      const harvestableLoss = Number(serverTaxAnalysis.totalHarvestableLoss ?? 0);
      const estimatedTaxWithCess =
        (r as { totalEstimatedTaxWithCess?: number }).totalEstimatedTaxWithCess ?? r.totalEstimatedTax;
      return {
        ruleVersion: serverTaxAnalysis.taxRulesVersion || 'IN-ITA-2025-v3',
        offlineSubsetOnly: false,
        authoritativeSource: serverTaxAnalysis._engine || 'python_afce',
        ltcgRealized,
        ltcgExemptionLimit,
        ltcgExemptionRemaining,
        ltcgTaxable,
        stcgRealized: Number(r.equityStcgGain ?? 0),
        nonEquityRealizedGain: Number(r.debtGain ?? 0),
        nonEquityLtcgRealized: Number(r.nonEquityLtcgGain ?? 0),
        cryptoVdaGain: Number(r.cryptoGain ?? 0),
        estimatedTaxPayable: Number(estimatedTaxWithCess ?? 0),
        taxLossHarvestingPotential: harvestableLoss,
        confirmedHarvestingLoss: harvestableLoss,
        harvestingCandidates,
      };
    }
    return {
      ruleVersion: 'IN-ITA-2025-v3',
      offlineSubsetOnly: false,
      authoritativeSource: demoMode ? 'demo' : 'unavailable',
      ltcgRealized: 0,
      ltcgExemptionLimit: 125000,
      ltcgExemptionRemaining: 125000,
      ltcgTaxable: 0,
      stcgRealized: 0,
      estimatedTaxPayable: 0,
      taxLossHarvestingPotential: 0,
      confirmedHarvestingLoss: 0,
      harvestingCandidates: [],
    };
  }, [serverTaxAnalysis, demoMode]);

  const reconciliation = useMemo<ReconciliationChecksumResult>(() => {
    if (demoMode) {
      const opening = Number(statementBounds?.openingBalance ?? 0);
      const closing = Number(statementBounds?.closingBalance ?? 0);
      const credits = Number(statementBounds?.totalCredits ?? 0);
      const debits = Number(statementBounds?.totalDebits ?? 0);
      const expected = roundMoney(subMoney(addMoney(opening, credits), debits));
      const variance = roundMoney(subMoney(closing, expected));
      return {
        openingBalance: opening,
        closingBalance: closing,
        totalCredits: credits,
        totalDebits: debits,
        expectedClosing: expected,
        variance,
        isBalanced: Math.abs(variance) <= 0.01,
        source: 'DEMO',
        reconciliationStatus: Math.abs(variance) <= 0.01 ? 'RECONCILED' : 'DISCREPANCY',
        reconciliationError: null,
      };
    }
    if (!statementBounds) {
      return {
        openingBalance: 0,
        closingBalance: 0,
        totalCredits: 0,
        totalDebits: 0,
        expectedClosing: null,
        variance: null,
        isBalanced: false,
        source: 'UNAVAILABLE',
        reconciliationStatus: 'UNAVAILABLE',
        reconciliationError: null,
      };
    }
    const serverStatus = String(statementBounds.reconciliationStatus || '').toUpperCase();
    const serverBalanced = serverStatus === 'RECONCILED' || serverStatus === 'VALIDATED_CHAIN';
    return {
      openingBalance: Number(statementBounds.openingBalance ?? 0),
      closingBalance: Number(statementBounds.closingBalance ?? 0),
      totalCredits: Number(statementBounds.totalCredits ?? 0),
      totalDebits: Number(statementBounds.totalDebits ?? 0),
      expectedClosing:
        typeof statementBounds.expectedClosing === 'number' && Number.isFinite(statementBounds.expectedClosing)
          ? statementBounds.expectedClosing
          : null,
      variance:
        typeof statementBounds.variance === 'number' && Number.isFinite(statementBounds.variance)
          ? statementBounds.variance
          : null,
      isBalanced: serverBalanced,
      source: 'SERVER_STATEMENT',
      reconciliationStatus: serverStatus || 'UNAVAILABLE',
      reconciliationError: statementBounds.reconciliationError ?? null,
    };
  }, [statementBounds, demoMode]);

  const insights = useMemo<FinancialInsight[]>(() => {
    if (demoMode) return fallbackInsights;
    const list: FinancialInsight[] = [];
    if (netWorth.creditOutstanding > 0) {
      list.push({
        id: 'ins-credit',
        title: `Credit & Loan Liability ₹${Math.round(netWorth.creditOutstanding).toLocaleString('en-IN')}`,
        description: 'Review card statement due dates to prevent finance charges.',
        type: 'BILL',
      });
    }
    if (taxHarvesting.taxLossHarvestingPotential > 0) {
      list.push({
        id: 'ins-tax',
        title: `Harvestable Loss ₹${Math.round(taxHarvesting.taxLossHarvestingPotential).toLocaleString('en-IN')}`,
        description: 'Eligible unrealized losses can offset realized equity/MF capital gains.',
        type: 'TAX',
      });
    }
    if (cashFlow.genuineIncome > 0) {
      list.push({
        id: 'ins-savings',
        title: `Monthly Savings Rate ${cashFlow.savingsRate}%`,
        description: `Genuine surplus ₹${Math.round(cashFlow.netSurplus).toLocaleString('en-IN')} across ${accounts.length} accounts.`,
        type: 'GROWTH',
      });
    }
    if (list.length === 0) {
      list.push({
        id: 'ins-sync',
        title: 'Live Supabase Telemetry Connected',
        description: 'Add accounts, holdings, or transactions to populate AI financial insights.',
        type: 'ALERT',
      });
    }
    return list;
  }, [demoMode, netWorth.creditOutstanding, taxHarvesting.taxLossHarvestingPotential, cashFlow, accounts.length]);

  const addNewTransaction = async (txData: Omit<CanonicalTransaction, 'id' | 'user_id'>) => {
    const res = demoMode ? { success: true } : await apiAddTransaction(txData);
    if (res.success) {
      await loadData();
    }
    return res;
  };

  const executeTransfer = async (params: {
    fromAccountId: string;
    toAccountId: string;
    amount: number;
    notes?: string;
  }) => {
    const res = demoMode ? { success: true } : await apiExecuteTransfer(params);
    if (res.success) {
      await loadData();
    }
    return res;
  };

  const createNewAccount = async (params: {
    name: string;
    institution: string;
    type: Account['type'];
    balance: number;
  }) => {
    if (demoMode) {
      const demoAcc: Account = {
        id: `acc-${Date.now()}`,
        user_id: 'demo-user',
        name: params.name,
        institution: params.institution || 'Bank',
        type: params.type,
        current_balance: params.balance,
        currency: 'INR',
        is_active: true,
        updated_at: new Date().toISOString(),
      };
      setAccounts((prev) => [...prev, demoAcc]);
      return { success: true };
    }
    const res = await apiCreateAccount(params);
    if (res.success) await loadData();
    return res;
  };

  const addNewGoal = async (newGoalData: Omit<SavingsGoal, 'id'>) => {
    if (demoMode) {
      setGoals((prev) => [{ ...newGoalData, id: `goal-${Date.now()}` }, ...prev]);
      return { success: true };
    }
    const res = await apiCreateGoal(newGoalData);
    if (res.success) {
      await loadData();
    }
    return { success: res.success, error: res.error };
  };

  return (
    <FinancialContext.Provider
      value={{
        netWorth,
        netWorthSource,
        cashFlow,
        budgetPacing,
        taxHarvesting,
        reconciliation,
        reconciliationIssues,
        notifications,
        unreadNotificationCount,
        forecastMilestones,
        forecastSource,
        accounts,
        transactions,
        investments,
        stocks,
        mutualFunds,
        bullion,
        cryptoAssets,
        bonds,
        fnoPositions,
        forexPositions,
        forexQuotes,
        forexSummary,
        forexSource,
        forexError,
        forexTotalUsd,
        goals,
        insights,
        budgets,
        netWorthHistory,
        familyMembersCount,
        bullionTotalValue,
        bullionTotalInvested,
        cryptoTotalUsd,
        isDemoMode: demoMode,
        isLoading,
        isRefreshing,
        isPrivacyMasked,
        togglePrivacyMask,
        refreshData,
        resolveReconciliationIssue,
        markNotificationRead,
        markAllNotificationsRead,
        addNewTransaction,
        executeTransfer,
        createNewAccount,
        addNewGoal,
      }}
    >
      {children}
    </FinancialContext.Provider>
  );
};

export const useFinancial = () => useContext(FinancialContext);
