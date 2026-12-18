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
  SavingsGoal,
  FinancialInsight,
} from '../types';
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
import { fetchAuthoritativeTaxAnalysis } from '../api/webApiClient';
import type { AuthoritativeTaxAnalysisResponse } from '../api/webApiClientCore';
import { useAuth } from './AuthContext';
import {
  NetWorthSnapshotPoint,
  BudgetCategoryItem,
} from '../types';
import {
  calculateNetWorth,
  calculateGenuineCashFlow,
  calculateBudgetPacing,
  calculateTaxHarvesting,
  verifyStatementChecksum,
  CashFlowMetrics,
  BudgetPacingResult,
  TaxHarvestingMetrics,
  ReconciliationChecksumResult,
} from '../engine/afceCore';

interface FinancialContextType {
  netWorth: NetWorthSummary;
  cashFlow: CashFlowMetrics;
  budgetPacing: BudgetPacingResult;
  taxHarvesting: TaxHarvestingMetrics;
  reconciliation: ReconciliationChecksumResult;
  accounts: Account[];
  transactions: CanonicalTransaction[];
  investments: InvestmentAsset[];
  stocks: StockHolding[];
  mutualFunds: MutualFundHolding[];
  bullion: BullionRate[];
  cryptoAssets: CryptoHolding[];
  bonds: BondHolding[];
  fnoPositions: FnoPosition[];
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
    projectedRunwayDays: 0,
  },
  cashFlow: defaultCashFlow,
  budgetPacing: {
    spent: 0,
    limit: 0,
    remaining: 0,
    utilizationPercentage: 0,
    daysPassedInMonth: new Date().getDate(),
    totalDaysInMonth: new Date(new Date().getFullYear(), new Date().getMonth() + 1, 0).getDate(),
    expectedPacingPercentage: 0,
    status: 'ON_TRACK',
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
    expectedClosing: 0,
    variance: 0,
    isBalanced: true,
  },
  accounts: [],
  transactions: [],
  investments: [],
  stocks: [],
  mutualFunds: [],
  bullion: [],
  cryptoAssets: [],
  bonds: [],
  fnoPositions: [],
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
  const [goals, setGoals] = useState<SavingsGoal[]>([]);
  const [budgets, setBudgets] = useState<BudgetCategoryItem[]>([]);
  const [totalBudgetLimit, setTotalBudgetLimit] = useState(0);
  const [netWorthHistory, setNetWorthHistory] = useState<NetWorthSnapshotPoint[]>([]);
  const [familyMembersCount, setFamilyMembersCount] = useState(0);
  const [serverTaxAnalysis, setServerTaxAnalysis] = useState<AuthoritativeTaxAnalysisResponse | null>(null);
  const [statementBounds, setStatementBounds] = useState<{
    openingBalance: number;
    closingBalance: number;
    totalCredits: number;
    totalDebits: number;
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
      ]);

      const budgetRes = await fetchBudgetsWithSpend(demo, txs);
      if (reqSeq !== activeReqSeqRef.current) return;

      setServerTaxAnalysis(taxApiRes && taxApiRes.ok && taxApiRes.data ? taxApiRes.data : null);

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
      setNetWorthHistory(snapshots);
      setStatementBounds(latestStmt);
    } finally {
      setIsLoading(false);
      setIsRefreshing(false);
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
      setGoals([]);
      setFamilyMembersCount(0);
      setServerTaxAnalysis(null);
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
  const cryptoTotalUsd = useMemo(
    () =>
      cryptoAssets
        .filter((c) => c.currency === 'USD')
        .reduce((sum, c) => sum + (Number(c.currentValue) || 0), 0),
    [cryptoAssets]
  );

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

  // AFCE Dynamic Math Engines (scoped strictly to current IST calendar month for cashflow)
  const cashFlow = useMemo(() => {
    const istMonthPrefix = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Asia/Kolkata',
      year: 'numeric',
      month: '2-digit',
    }).format(new Date());
    const currentMonthTxs = transactions.filter((tx) =>
      String(tx.transaction_date || '').startsWith(istMonthPrefix)
    );
    return calculateGenuineCashFlow(currentMonthTxs);
  }, [transactions]);

  const netWorth = useMemo(() => {
    const inrCrypto = demoMode ? cryptoAssets : [];
    return calculateNetWorth(
      accounts,
      stocks,
      mutualFunds,
      inrCrypto,
      bonds,
      bullionTotalValue,
      { genuineExpense: cashFlow.genuineExpense, savingsRate: cashFlow.savingsRate }
    );
  }, [accounts, stocks, mutualFunds, cryptoAssets, bonds, bullionTotalValue, cashFlow, demoMode]);

  const budgetPacing = useMemo(() => {
    const limit = totalBudgetLimit > 0 ? totalBudgetLimit : 0;
    const budgetSpent =
      budgets.length > 0 ? budgets.reduce((s, b) => s + b.spent, 0) : cashFlow.genuineExpense;
    return calculateBudgetPacing(budgetSpent, limit);
  }, [budgets, totalBudgetLimit, cashFlow.genuineExpense]);

  const taxHarvesting = useMemo<TaxHarvestingMetrics>(() => {
    const offline = calculateTaxHarvesting(stocks, mutualFunds);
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
      const harvestableLoss =
        typeof serverTaxAnalysis.totalHarvestableLoss === 'number'
          ? serverTaxAnalysis.totalHarvestableLoss
          : offline.confirmedHarvestingLoss;
      return {
        ...offline,
        ruleVersion: serverTaxAnalysis.taxRulesVersion || offline.ruleVersion,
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
        estimatedTaxPayable: Number(r.totalEstimatedTax ?? offline.estimatedTaxPayable),
        taxLossHarvestingPotential: Number(harvestableLoss ?? 0),
        confirmedHarvestingLoss: Number(harvestableLoss ?? 0),
        harvestingCandidates: harvestingCandidates.length > 0 ? harvestingCandidates : offline.harvestingCandidates,
      };
    }
    return offline;
  }, [stocks, mutualFunds, serverTaxAnalysis]);

  const reconciliation = useMemo(() => {
    const opening = statementBounds?.openingBalance ?? 0;
    const closing = statementBounds?.closingBalance ?? 0;
    const credits = statementBounds?.totalCredits ?? 0;
    const debits = statementBounds?.totalDebits ?? 0;
    return verifyStatementChecksum(opening, closing, credits, debits);
  }, [statementBounds]);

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
        cashFlow,
        budgetPacing,
        taxHarvesting,
        reconciliation,
        accounts,
        transactions,
        investments,
        stocks,
        mutualFunds,
        bullion,
        cryptoAssets,
        bonds,
        fnoPositions,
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
