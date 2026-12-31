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
  NetWorthSnapshotPoint,
  BudgetCategoryItem,
} from '../types';
import { addMoney, subMoney, optionalMoney } from '../engine/money';

export interface SupabaseQueryResult {
  data: Array<Record<string, unknown>> | null;
  error: { message: string } | null;
  count?: number | null;
}

export interface SupabaseSingleResult {
  data: Record<string, unknown> | null;
  error: { message: string } | null;
}

export interface SupabaseFilterBuilder extends PromiseLike<SupabaseQueryResult> {
  select(
    columns?: string,
    options?: { count?: 'exact' | 'planned' | 'estimated'; head?: boolean }
  ): SupabaseFilterBuilder;
  eq(column: string, value: string): SupabaseFilterBuilder;
  order(column: string, options?: { ascending?: boolean }): SupabaseFilterBuilder;
  limit(count: number): SupabaseFilterBuilder;
  single(): PromiseLike<SupabaseSingleResult>;
}

export interface SupabaseTableBuilder {
  select(
    columns?: string,
    options?: { count?: 'exact' | 'planned' | 'estimated'; head?: boolean }
  ): SupabaseFilterBuilder;
  insert(values: Record<string, unknown>): SupabaseFilterBuilder;
}

export interface SupabaseClientLike {
  auth: {
    getUser(): Promise<{ data: { user: { id: string } | null } }>;
  };
  from(relation: string): SupabaseTableBuilder;
  rpc(
    fn: string,
    args?: Record<string, unknown>
  ): PromiseLike<{ data?: unknown; error: { message: string } | null }>;
}

export const fallbackNetWorth: NetWorthSummary = {
  totalAssets: 4850000,
  totalLiabilities: 320000,
  netWorth: 4530000,
  liquidCash: 850000,
  investmentsTotal: 4000000,
  creditOutstanding: 320000,
  currency: 'INR',
  monthlySavingsRate: 42.5,
  monthlyBurnRate: 95000,
  projectedRunwayDays: 270,
};

export const fallbackAccounts: Account[] = [
  {
    id: 'acc-1',
    user_id: 'demo-user',
    name: 'HDFC Salary Account',
    type: 'SAVINGS',
    institution: 'HDFC Bank',
    account_number_mask: '•••• 4921',
    current_balance: 624500,
    currency: 'INR',
    is_active: true,
    color: '#3b82f6',
    updated_at: new Date().toISOString(),
  },
  {
    id: 'acc-2',
    user_id: 'demo-user',
    name: 'ICICI Wealth Savings',
    type: 'SAVINGS',
    institution: 'ICICI Bank',
    account_number_mask: '•••• 8832',
    current_balance: 225500,
    currency: 'INR',
    is_active: true,
    color: '#f97316',
    updated_at: new Date().toISOString(),
  },
  {
    id: 'acc-3',
    user_id: 'demo-user',
    name: 'Axis Bank Magnus Card',
    type: 'CREDIT_CARD',
    institution: 'Axis Bank',
    account_number_mask: '•••• 1044',
    current_balance: 185000,
    currency: 'INR',
    is_active: true,
    color: '#f43f5e',
    updated_at: new Date().toISOString(),
  },
  {
    id: 'acc-4',
    user_id: 'demo-user',
    name: 'HDFC Regalia Gold',
    type: 'CREDIT_CARD',
    institution: 'HDFC Bank',
    account_number_mask: '•••• 7721',
    current_balance: 135000,
    currency: 'INR',
    is_active: true,
    color: '#a855f7',
    updated_at: new Date().toISOString(),
  },
  {
    id: 'acc-5',
    user_id: 'demo-user',
    name: 'Zerodha Demat Portfolio',
    type: 'INVESTMENT',
    institution: 'Zerodha Broking',
    account_number_mask: 'ZERODHA-IN',
    current_balance: 4000000,
    currency: 'INR',
    is_active: true,
    color: '#10b981',
    updated_at: new Date().toISOString(),
  },
];

export const fallbackTransactions: CanonicalTransaction[] = [
  {
    id: 'tx-1',
    user_id: 'demo-user',
    account_id: 'acc-1',
    account_name: 'HDFC Salary Account',
    transaction_date: new Date().toISOString().split('T')[0],
    amount: 195000,
    currency: 'INR',
    direction: 'CREDIT',
    original_narration: 'ACH CR-GOOGLE TECH IN SALARY-NOV26-UTR88192',
    normalized_narration: 'Google Tech Monthly Salary Credit',
    clean_merchant: 'Google India',
    category: 'Income',
    subcategory: 'Salary',
    transaction_reference: 'UTR88192019482',
    tags: ['Salary', 'Primary Inflow'],
  },
  {
    id: 'tx-2',
    user_id: 'demo-user',
    account_id: 'acc-3',
    account_name: 'Axis Bank Magnus Card',
    transaction_date: new Date().toISOString().split('T')[0],
    amount: 4850,
    currency: 'INR',
    direction: 'DEBIT',
    original_narration: 'UPI-SWIGGY-swiggy@icici-ORDER-827161',
    normalized_narration: 'Swiggy Gourmet Dining',
    clean_merchant: 'Swiggy',
    upi_vpa: 'swiggy@icici',
    category: 'Food & Dining',
    subcategory: 'Delivery',
    transaction_reference: 'UPI/492102910294',
    tags: ['Dinner', 'Social'],
  },
  {
    id: 'tx-3',
    user_id: 'demo-user',
    account_id: 'acc-1',
    account_name: 'HDFC Salary Account',
    transaction_date: new Date(Date.now() - 86400000).toISOString().split('T')[0],
    amount: 25000,
    currency: 'INR',
    direction: 'DEBIT',
    original_narration: 'ACH DR-SIP NIPPON INDIA SMALL CAP-IN1029',
    normalized_narration: 'Nippon India Small Cap SIP auto-debit',
    clean_merchant: 'Nippon Mutual Fund',
    category: 'Investments',
    subcategory: 'Mutual Funds',
    transaction_reference: 'AMFI/MF882910',
    tags: ['Wealth Accumulation'],
  },
  {
    id: 'tx-4',
    user_id: 'demo-user',
    account_id: 'acc-3',
    account_name: 'Axis Bank Magnus Card',
    transaction_date: new Date(Date.now() - 86400000).toISOString().split('T')[0],
    amount: 14200,
    currency: 'INR',
    direction: 'DEBIT',
    original_narration: 'POS-APPLE STORE MUMBAI-BKC-CARD8821',
    normalized_narration: 'Apple Store India BKC',
    clean_merchant: 'Apple India',
    category: 'Electronics',
    subcategory: 'Hardware',
    transaction_reference: 'POS-TX-9921',
    tags: ['Gadgets'],
  },
  {
    id: 'tx-5',
    user_id: 'demo-user',
    account_id: 'acc-2',
    account_name: 'ICICI Wealth Savings',
    transaction_date: new Date(Date.now() - 172800000).toISOString().split('T')[0],
    amount: 2200,
    currency: 'INR',
    direction: 'DEBIT',
    original_narration: 'UPI-UBER TRIP-uber.pay@axis-TXN882',
    normalized_narration: 'Uber Travel Premium Ride',
    clean_merchant: 'Uber',
    upi_vpa: 'uber.pay@axis',
    category: 'Transport',
    subcategory: 'Cabs',
    transaction_reference: 'UPI/39019284102',
    tags: ['Travel', 'Commute'],
  },
  {
    id: 'tx-6',
    user_id: 'demo-user',
    account_id: 'acc-1',
    account_name: 'HDFC Salary Account',
    transaction_date: new Date(Date.now() - 259200000).toISOString().split('T')[0],
    amount: 1999,
    currency: 'INR',
    direction: 'DEBIT',
    original_narration: 'NETFLIX ENTERTAINMENT IN-SUB4491',
    normalized_narration: 'Netflix Premium 4K Subscription',
    clean_merchant: 'Netflix',
    category: 'Entertainment',
    subcategory: 'Streaming',
    transaction_reference: 'REC/NFLX-882',
    tags: ['Subscription'],
  },
  {
    id: 'tx-7',
    user_id: 'demo-user',
    account_id: 'acc-1',
    account_name: 'HDFC Salary Account',
    transaction_date: new Date(Date.now() - 345600000).toISOString().split('T')[0],
    amount: 6500,
    currency: 'INR',
    direction: 'DEBIT',
    original_narration: 'AMAZON PAY INDIA RETAIL-ORD9982',
    normalized_narration: 'Amazon India Electronics Order',
    clean_merchant: 'Amazon',
    category: 'Shopping',
    subcategory: 'Online',
    transaction_reference: 'AMZN/8821092',
    tags: ['Home'],
  },
];

export const fallbackInvestments: InvestmentAsset[] = [
  {
    id: 'inv-1',
    name: 'Direct Equity / Stocks',
    symbol: 'NSE/BSE',
    assetClass: 'STOCKS',
    investedValue: 1850000,
    currentValue: 2240000,
    pnl: 390000,
    pnlPercentage: 21.08,
    lastUpdated: new Date().toISOString(),
  },
  {
    id: 'inv-2',
    name: 'Mutual Funds (SIP Portfolio)',
    symbol: 'AMFI',
    assetClass: 'MUTUAL_FUNDS',
    investedValue: 1100000,
    currentValue: 1320000,
    pnl: 220000,
    pnlPercentage: 20.0,
    lastUpdated: new Date().toISOString(),
  },
  {
    id: 'inv-3',
    name: 'Sovereign Gold Bonds & Bullion',
    symbol: 'SGB / 24K',
    assetClass: 'GOLD_SILVER',
    investedValue: 300000,
    currentValue: 440000,
    pnl: 140000,
    pnlPercentage: 46.67,
    lastUpdated: new Date().toISOString(),
  },
  {
    id: 'inv-4',
    name: 'Crypto & Digital Assets',
    symbol: 'BTC/ETH',
    assetClass: 'CRYPTO',
    investedValue: 250000,
    currentValue: 460000,
    pnl: 210000,
    pnlPercentage: 84.0,
    lastUpdated: new Date().toISOString(),
  },
  {
    id: 'inv-5',
    name: 'Government & Corporate Bonds',
    symbol: 'G-SEC',
    assetClass: 'BONDS',
    investedValue: 450000,
    currentValue: 465000,
    pnl: 15000,
    pnlPercentage: 3.33,
    lastUpdated: new Date().toISOString(),
  },
];

export const fallbackStocks: StockHolding[] = [
  {
    id: 'stk-1',
    symbol: 'HDFCBANK',
    name: 'HDFC Bank Ltd',
    quantity: 350,
    avgPrice: 1520,
    ltp: 1745.5,
    currentValue: 610925,
    totalPnl: 78925,
    pnlPercentage: 14.83,
    dayChangePercentage: 1.15,
  },
  {
    id: 'stk-2',
    symbol: 'RELIANCE',
    name: 'Reliance Industries Ltd',
    quantity: 180,
    avgPrice: 2410,
    ltp: 2980.0,
    currentValue: 536400,
    totalPnl: 102600,
    pnlPercentage: 23.65,
    dayChangePercentage: -0.45,
  },
  {
    id: 'stk-3',
    symbol: 'TATAMOTORS',
    name: 'Tata Motors Passenger Vehicles',
    quantity: 420,
    avgPrice: 680,
    ltp: 965.2,
    currentValue: 405384,
    totalPnl: 119784,
    pnlPercentage: 41.94,
    dayChangePercentage: 2.3,
  },
  {
    id: 'stk-4',
    symbol: 'INFY',
    name: 'Infosys Ltd',
    quantity: 210,
    avgPrice: 1450,
    ltp: 1840.0,
    currentValue: 386400,
    totalPnl: 81900,
    pnlPercentage: 26.89,
    dayChangePercentage: 0.85,
  },
  {
    id: 'stk-5',
    symbol: 'ZOMATO',
    name: 'Zomato Ltd (Eternal)',
    quantity: 1100,
    avgPrice: 135,
    ltp: 273.5,
    currentValue: 300850,
    totalPnl: 152350,
    pnlPercentage: 102.59,
    dayChangePercentage: 3.4,
  },
];

export const fallbackMutualFunds: MutualFundHolding[] = [
  {
    id: 'mf-1',
    fundName: 'Parag Parikh Flexi Cap Fund - Direct (G)',
    amfiCode: '122639',
    investedValue: 450000,
    currentValue: 585000,
    pnl: 135000,
    xirr: 24.2,
    nav: 84.52,
    folioNumber: 'PPFAS-998210',
  },
  {
    id: 'mf-2',
    fundName: 'Quant Small Cap Fund - Direct (G)',
    amfiCode: '120828',
    investedValue: 350000,
    currentValue: 448000,
    pnl: 98000,
    xirr: 28.6,
    nav: 242.15,
    folioNumber: 'QNT-772102',
  },
  {
    id: 'mf-3',
    fundName: 'Mirae Asset Large Cap Fund - Direct (G)',
    amfiCode: '107578',
    investedValue: 300000,
    currentValue: 367000,
    pnl: 67000,
    xirr: 17.8,
    nav: 112.4,
    folioNumber: 'MIR-391024',
  },
];

export const fallbackCrypto: CryptoHolding[] = [
  {
    id: 'cry-1',
    symbol: 'BTC',
    name: 'Bitcoin',
    holdings: 0.35,
    currentPrice: 7950000,
    currentValue: 2782500,
    avgBuyPrice: 4800000,
    totalPnl: 1102500,
    pnlPercentage: 65.62,
    dayChangePercentage: 2.8,
  },
  {
    id: 'cry-2',
    symbol: 'ETH',
    name: 'Ethereum',
    holdings: 2.8,
    currentPrice: 285000,
    currentValue: 798000,
    avgBuyPrice: 210000,
    totalPnl: 210000,
    pnlPercentage: 35.71,
    dayChangePercentage: 1.4,
  },
  {
    id: 'cry-3',
    symbol: 'SOL',
    name: 'Solana',
    holdings: 15.0,
    currentPrice: 18200,
    currentValue: 273000,
    avgBuyPrice: 9400,
    totalPnl: 132000,
    pnlPercentage: 93.62,
    dayChangePercentage: 4.1,
  },
];

export const fallbackBonds: BondHolding[] = [
  {
    id: 'bnd-1',
    name: '7.18% GS 2033 (Govt of India)',
    issuer: 'Reserve Bank of India',
    bondType: 'GOVERNMENT',
    couponRate: 7.18,
    investedAmount: 200000,
    currentValue: 206800,
    maturityDate: '14 Aug 2033',
    creditRating: 'SOVEREIGN (AAA)',
  },
  {
    id: 'bnd-2',
    name: 'NHAI 8.30% Tax-Free Bonds',
    issuer: 'National Highways Authority of India',
    bondType: 'TAX_FREE',
    couponRate: 8.3,
    investedAmount: 150000,
    currentValue: 158400,
    maturityDate: '25 Jan 2029',
    creditRating: 'CRISIL AAA',
  },
  {
    id: 'bnd-3',
    name: 'Power Finance Corp (PFC) Tier II',
    issuer: 'Power Finance Corporation Ltd',
    bondType: 'CORPORATE',
    couponRate: 8.15,
    investedAmount: 100000,
    currentValue: 103200,
    maturityDate: '10 Nov 2030',
    creditRating: 'ICRA AAA',
  },
];

export const fallbackFno: FnoPosition[] = [
  {
    id: 'fno-1',
    symbol: 'NIFTY 28NOV 24500 CE',
    instrumentType: 'CE',
    strikePrice: 24500,
    expiryDate: '28 Nov 2026',
    side: 'BUY',
    quantity: 50,
    lots: 1,
    avgPrice: 142.5,
    ltp: 188.0,
    pnl: 2275,
    pnlPercentage: 31.93,
  },
  {
    id: 'fno-2',
    symbol: 'BANKNIFTY 28NOV 52000 PE',
    instrumentType: 'PE',
    strikePrice: 52000,
    expiryDate: '28 Nov 2026',
    side: 'BUY',
    quantity: 30,
    lots: 2,
    avgPrice: 215.0,
    ltp: 168.0,
    pnl: -1410,
    pnlPercentage: -21.86,
  },
];

export const fallbackBullion: BullionRate[] = [
  {
    asset: 'GOLD_24K',
    name: '24K Pure Gold (999)',
    pricePerUnit: 7865,
    unit: '1 gm',
    dayChange: 45,
    dayChangePercentage: 0.58,
  },
  {
    asset: 'SILVER',
    name: 'Fine Silver (999)',
    pricePerUnit: 92450,
    unit: '1 kg',
    dayChange: -320,
    dayChangePercentage: -0.34,
  },
];

export const fallbackGoals: SavingsGoal[] = [
  {
    id: 'goal-1',
    title: 'Emergency Reserve (6 Months)',
    targetAmount: 600000,
    currentAmount: 510000,
    category: 'EMERGENCY',
    deadline: 'Dec 2026',
  },
  {
    id: 'goal-2',
    title: 'Swiss Alps Expedition 2027',
    targetAmount: 350000,
    currentAmount: 220000,
    category: 'TRAVEL',
    deadline: 'Jun 2027',
  },
  {
    id: 'goal-3',
    title: 'Home Renovation & Solar',
    targetAmount: 800000,
    currentAmount: 380000,
    category: 'HOME',
    deadline: 'Mar 2028',
  },
];

export const fallbackInsights: FinancialInsight[] = [
  {
    id: 'ins-1',
    title: 'Axis Magnus Card Due in 4 Days',
    description: 'Statement balance of ₹1,85,000 due on 28th Nov. Auto-debit scheduled from HDFC.',
    type: 'BILL',
    actionLabel: 'Verify Auto-Debit',
  },
  {
    id: 'ins-2',
    title: 'Tax Harvesting Opportunity',
    description: 'Harvest ₹18,400 in unrealized short-term losses to offset taxable capital gains.',
    type: 'TAX',
    actionLabel: 'Review Holdings',
  },
  {
    id: 'ins-3',
    title: 'High Savings Rate (42.5%)',
    description: 'Your savings rate this month is 12% higher than your 6-month historical average.',
    type: 'GROWTH',
  },
];

/**
 * Creates the mobile financial service bound to a provided Supabase client so
 * pure tests can exercise it without importing Expo/React Native runtime deps.
 */
function getIstDateStr(d: Date = new Date()): string {
  return new Date(d.getTime() + 19_800_000).toISOString().slice(0, 10);
}

function inferInstitutionName(name: string, type: string): string {
  const n = name.trim();
  if (/cash/i.test(n) || /liquid/i.test(type)) return 'Cash Wallet';
  const match = n.match(/^(HDFC|ICICI|SBI|Axis|Kotak|Indian Bank|PNB|Bank of Baroda|Canara|IDFC|IndusInd|Yes Bank|Federal|Zerodha|Groww|Upstox)/i);
  if (match) return match[1];
  return n || 'Bank';
}

export function createFinancialService(supabase: SupabaseClientLike) {
  async function fetchNetWorth(isDemoUser = false): Promise<NetWorthSummary> {
    if (isDemoUser) return fallbackNetWorth;
    const emptySummary: NetWorthSummary = {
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
    };
    try {
      const { data: { user } } = await supabase.auth.getUser();
      if (!user) return emptySummary;

      const { data: accounts, error } = await supabase
        .from('accounts')
        .select('*')
        .eq('user_id', user.id);

      if (error || !accounts || accounts.length === 0) {
        return emptySummary;
      }

      let assets = 0;
      let liabilities = 0;
      let liquid = 0;
      let investments = 0;

      for (const acc of accounts) {
        const rawAcc = acc as Record<string, unknown>;
        if (rawAcc.is_active === false || rawAcc.archived_at) continue;
        const bal = optionalMoney(
          (rawAcc.balance ?? rawAcc.current_balance) as number | string | null | undefined
        );
        const typeStr = String(rawAcc.type || '');
        const isLiab = rawAcc.classification === 'liability' || /credit|loan/i.test(typeStr);
        if (isLiab) {
          if (bal < 0) {
            liquid = addMoney(liquid, Math.abs(bal));
            assets = addMoney(assets, Math.abs(bal));
          } else {
            liabilities = addMoney(liabilities, bal);
          }
        } else if (typeStr === 'INVESTMENT' || /invest|demat|broker/i.test(typeStr)) {
          investments = addMoney(investments, bal);
          assets = addMoney(assets, bal);
        } else {
          liquid = addMoney(liquid, bal);
          assets = addMoney(assets, bal);
        }
      }

      return {
        totalAssets: assets,
        totalLiabilities: liabilities,
        netWorth: subMoney(assets, liabilities),
        liquidCash: liquid,
        investmentsTotal: investments,
        creditOutstanding: liabilities,
        currency: 'INR',
        monthlySavingsRate: 0,
        monthlyBurnRate: 0,
        projectedRunwayDays: 0,
      };
    } catch {
      return emptySummary;
    }
  }

  async function fetchAccounts(isDemoUser = false): Promise<Account[]> {
    if (isDemoUser) return fallbackAccounts;
    try {
      const { data: { user } } = await supabase.auth.getUser();
      if (!user) return [];

      const { data, error } = await supabase
        .from('accounts')
        .select('*')
        .eq('user_id', user.id)
        .order('name');

      if (error || !data) return [];
      return data
        .filter((acc: Record<string, unknown>) => acc.is_active !== false && !acc.archived_at)
        .map((acc: Record<string, unknown>) => ({
          ...acc,
          institution: String(acc.institution || inferInstitutionName(String(acc.name || ''), String(acc.type || ''))),
          current_balance: Number(acc.balance ?? acc.current_balance) || 0,
        })) as Account[];
    } catch {
      return [];
    }
  }

  async function createAccountInSupabase(params: {
    name: string;
    institution: string;
    type: Account['type'];
    balance: number;
  }): Promise<{ success: boolean; account?: Account; error?: string }> {
    try {
      const { data: { user } } = await supabase.auth.getUser();
      if (!user) return { success: false, error: 'Authentication required' };

      const isLiability = params.type === 'CREDIT_CARD' || params.type === 'LOAN';
      const { data, error } = await supabase
        .from('accounts')
        .insert({
          user_id: user.id,
          name: params.name.trim(),
          type: params.type,
          classification: isLiability ? 'liability' : 'asset',
          balance: params.balance,
          currency: 'INR',
          is_active: true,
        })
        .select()
        .single();

      if (error || !data) return { success: false, error: error?.message || 'Failed to save account' };
      const rawCreated = data as Record<string, unknown>;
      return {
        success: true,
        account: {
          ...rawCreated,
          institution: params.institution.trim() || inferInstitutionName(String(rawCreated.name || ''), String(rawCreated.type || '')),
          current_balance: Number(rawCreated.balance ?? 0),
        } as Account,
      };
    } catch (err: unknown) {
      return { success: false, error: err instanceof Error ? err.message : 'Failed to create account' };
    }
  }

  async function fetchTransactions(isDemoUser = false, accountNameMap: Record<string, string> = {}): Promise<CanonicalTransaction[]> {
    if (isDemoUser) return fallbackTransactions;
    try {
      const { data: { user } } = await supabase.auth.getUser();
      if (!user) return [];

      const [canonicalRes, expensesRes, incomeRes] = await Promise.all([
        supabase
          .from('canonical_transactions')
          .select('*')
          .eq('user_id', user.id)
          .order('transaction_date', { ascending: false })
          .limit(500),
        supabase
          .from('expenses')
          .select('id, user_id, account_id, title, amount, category, expense_date, notes, tags')
          .eq('user_id', user.id)
          .order('expense_date', { ascending: false })
          .limit(300),
        supabase
          .from('income')
          .select('id, user_id, account_id, title, amount, category, received_date, notes, tags')
          .eq('user_id', user.id)
          .order('received_date', { ascending: false })
          .limit(200),
      ]);

      const combined: CanonicalTransaction[] = [];
      const canonicalSourceIds = new Set<string>();
      const canonicalExactKeys = new Set<string>();

      for (const row of (canonicalRes.data || []) as Array<Record<string, unknown>>) {
        const merchant = String(row.clean_merchant || row.merchant_name || row.normalized_narration || row.original_narration || 'Transaction');
        const upiVpa = row.upi_vpa || row.counterparty_identifier ? String(row.upi_vpa || row.counterparty_identifier) : undefined;
        const tx: CanonicalTransaction = {
          ...(row as unknown as CanonicalTransaction),
          clean_merchant: merchant,
          upi_vpa: upiVpa,
          is_transfer: Boolean(row.is_transfer),
          account_name: String(row.account_name || accountNameMap[String(row.account_id || '')] || 'Account'),
          amount: Number(row.amount) || 0,
        };
        combined.push(tx);
        const sourceId = row.source_id ? String(row.source_id) : '';
        if (sourceId) canonicalSourceIds.add(sourceId);
        const sourceExpenseId = row.source_expense_id ? String(row.source_expense_id) : '';
        if (sourceExpenseId) canonicalSourceIds.add(sourceExpenseId);
        const sourceIncomeId = row.source_income_id ? String(row.source_income_id) : '';
        if (sourceIncomeId) canonicalSourceIds.add(sourceIncomeId);
        canonicalExactKeys.add(
          `${tx.transaction_date}|${tx.direction}|${Math.round(tx.amount * 100)}|${String(tx.account_id || '')}|${(tx.clean_merchant || tx.normalized_narration || '').trim().toLowerCase()}`
        );
      }

      for (const e of (expensesRes.data || []) as Array<Record<string, unknown>>) {
        const expId = String(e.id);
        const amt = Number(e.amount) || 0;
        const dateStr = String(e.expense_date || '');
        const titleStr = String(e.title || 'Expense');
        const accountId = String(e.account_id || '');
        const exactKey = `${dateStr}|DEBIT|${Math.round(amt * 100)}|${accountId}|${titleStr.trim().toLowerCase()}`;
        if (canonicalSourceIds.has(expId) || canonicalExactKeys.has(exactKey)) continue;
        combined.push({
          id: expId,
          user_id: String(e.user_id || user.id),
          account_id: accountId,
          account_name: accountNameMap[accountId] || 'Account',
          transaction_date: dateStr,
          amount: amt,
          currency: 'INR',
          direction: 'DEBIT',
          original_narration: titleStr,
          normalized_narration: titleStr,
          clean_merchant: titleStr,
          category: String(e.category || 'Expense'),
          notes: e.notes ? String(e.notes) : undefined,
          tags: Array.isArray(e.tags) ? (e.tags as string[]) : undefined,
        });
      }

      for (const inc of (incomeRes.data || []) as Array<Record<string, unknown>>) {
        const incId = String(inc.id);
        const amt = Math.abs(Number(inc.amount) || 0);
        const dateStr = String(inc.received_date || '');
        const titleStr = String(inc.title || 'Income');
        const accountId = String(inc.account_id || '');
        const exactKey = `${dateStr}|CREDIT|${Math.round(amt * 100)}|${accountId}|${titleStr.trim().toLowerCase()}`;
        if (canonicalSourceIds.has(incId) || canonicalExactKeys.has(exactKey)) continue;
        combined.push({
          id: incId,
          user_id: String(inc.user_id || user.id),
          account_id: String(inc.account_id || ''),
          account_name: accountNameMap[String(inc.account_id || '')] || 'Account',
          transaction_date: dateStr,
          amount: amt,
          currency: 'INR',
          direction: 'CREDIT',
          original_narration: titleStr,
          normalized_narration: titleStr,
          clean_merchant: titleStr,
          category: String(inc.category || 'Income'),
          notes: inc.notes ? String(inc.notes) : undefined,
          tags: Array.isArray(inc.tags) ? (inc.tags as string[]) : undefined,
        });
      }

      return combined.sort((a, b) => b.transaction_date.localeCompare(a.transaction_date));
    } catch {
      return [];
    }
  }

  async function addTransaction(tx: Omit<CanonicalTransaction, 'id' | 'user_id'>): Promise<{ success: boolean; error?: string }> {
    try {
      const { data: { user } } = await supabase.auth.getUser();
      if (!user) {
        return { success: false, error: 'Authentication required to record transaction.' };
      }

      if (tx.direction === 'DEBIT') {
        const { error } = await supabase.rpc('fn_record_expense_atomic', {
          p_user_id: user.id,
          p_title: tx.clean_merchant || tx.normalized_narration || 'Expense',
          p_amount: Math.abs(Number(tx.amount) || 0),
          p_category: tx.category || 'General',
          p_account_id: tx.account_id,
          p_expense_date: tx.transaction_date,
          p_notes: tx.notes || null,
          p_tags: Array.isArray(tx.tags) ? tx.tags : [],
        });
        if (error) return { success: false, error: error.message };
        return { success: true };
      }

      const { error } = await supabase.rpc('fn_record_income_atomic', {
        p_user_id: user.id,
        p_title: tx.clean_merchant || tx.normalized_narration || 'Income',
        p_amount: Math.abs(Number(tx.amount) || 0),
        p_category: tx.category || 'Salary',
        p_frequency: 'one_time',
        p_account_id: tx.account_id,
        p_received_date: tx.transaction_date,
        p_notes: tx.notes || null,
        p_tags: Array.isArray(tx.tags) ? tx.tags : [],
      });
      if (error) return { success: false, error: error.message };
      return { success: true };
    } catch (err: unknown) {
      return { success: false, error: err instanceof Error ? err.message : 'Failed to record transaction' };
    }
  }

  async function executeInternalTransfer(params: {
    fromAccountId: string;
    toAccountId: string;
    amount: number;
    notes?: string;
  }): Promise<{ success: boolean; error?: string }> {
    try {
      const { data: { user } } = await supabase.auth.getUser();
      if (!user) return { success: false, error: 'Authentication required.' };
      const { error } = await supabase.rpc('fn_record_transfer_atomic', {
        p_user_id: user.id,
        p_from_account_id: params.fromAccountId,
        p_to_account_id: params.toAccountId,
        p_amount: Math.abs(Number(params.amount) || 0),
        p_transfer_date: getIstDateStr(),
        p_notes: params.notes || null,
      });
      if (error) return { success: false, error: error.message };
      return { success: true };
    } catch (err: unknown) {
      return { success: false, error: err instanceof Error ? err.message : 'Failed to record transfer' };
    }
  }

  async function fetchStocks(isDemoUser = false): Promise<StockHolding[]> {
    if (isDemoUser) return fallbackStocks;
    try {
      const { data: { user } } = await supabase.auth.getUser();
      if (!user) return [];
      const { data, error } = await supabase
        .from('stock_holdings')
        .select('*')
        .eq('user_id', user.id)
        .order('symbol');
      if (error || !data) return [];
      return (data as Array<Record<string, unknown>>)
        .filter((s) => (Number(s.quantity) || 0) > 0)
        .map((s) => {
        const qty = Number(s.quantity) || 0;
        const avg = Number(s.avg_buy_price) || 0;
        const curPrice = Number(s.current_price || avg);
        const invested = qty * avg;
        const curVal = qty * curPrice;
        const pnl = curVal - invested;
        return {
          id: String(s.id),
          symbol: String(s.symbol),
          name: String(s.company_name || s.symbol),
          quantity: qty,
          avgPrice: avg,
          ltp: curPrice,
          currentValue: curVal,
          totalPnl: pnl,
          pnlPercentage: invested > 0 ? Number(((pnl / invested) * 100).toFixed(2)) : 0,
          dayChangePercentage: 0,
        };
      });
    } catch {
      return [];
    }
  }

  async function fetchMutualFunds(isDemoUser = false): Promise<MutualFundHolding[]> {
    if (isDemoUser) return fallbackMutualFunds;
    try {
      const { data: { user } } = await supabase.auth.getUser();
      if (!user) return [];
      const { data, error } = await supabase
        .from('mutual_fund_holdings')
        .select('*')
        .eq('user_id', user.id)
        .order('scheme_name');
      if (error || !data) return [];
      return (data as Array<Record<string, unknown>>)
        .filter((m) => (Number(m.units) || 0) > 0)
        .map((m) => {
        const units = Number(m.units) || 0;
        const avgNav = Number(m.avg_nav) || 0;
        const curNav = Number(m.current_nav || avgNav);
        const invested = Number(m.invested_amount) > 0 ? Number(m.invested_amount) : units * avgNav;
        const curVal = units * curNav;
        const pnl = curVal - invested;
        return {
          id: String(m.id),
          fundName: String(m.scheme_name || 'Mutual Fund'),
          amfiCode: String(m.scheme_code || ''),
          investedValue: invested,
          currentValue: curVal,
          pnl,
          xirr: invested > 0 ? Number(((pnl / invested) * 100).toFixed(1)) : 0,
          nav: curNav,
          folioNumber: String(m.folio_number || 'COIN'),
        };
      });
    } catch {
      return [];
    }
  }

  async function fetchBullionPortfolio(isDemoUser = false): Promise<{
    rates: BullionRate[];
    totalInvested: number;
    totalCurrentValue: number;
  }> {
    if (isDemoUser) {
      return {
        rates: fallbackBullion,
        totalInvested: 300000,
        totalCurrentValue: 440000,
      };
    }
    try {
      const { data: { user } } = await supabase.auth.getUser();
      if (!user) return { rates: [], totalInvested: 0, totalCurrentValue: 0 };
      const { data, error } = await supabase
        .from('bullion_holdings')
        .select('*')
        .eq('user_id', user.id);
      if (error || !data || data.length === 0) {
        return { rates: [], totalInvested: 0, totalCurrentValue: 0 };
      }
      let totalInvested = 0;
      let totalCurrentValue = 0;
      let goldGrams = 0;
      let silverGrams = 0;
      let goldInvested = 0;
      let silverInvested = 0;

      let goldCurVal = 0;
      let silverCurVal = 0;

      for (const row of data as Array<Record<string, unknown>>) {
        const weight = (Number(row.weight_grams) || 0) * (Number(row.quantity) || 1);
        const buyPerGram = Number(row.buy_price_per_gram) || 0;
        const rowTotalBuy = Number(row.total_buy_price) > 0
          ? Number(row.total_buy_price)
          : weight * buyPerGram + (Number(row.making_charges) || 0) + (Number(row.tax_gst) || 0);
        const curPerGram = Number(row.current_price_per_gram) || 0;
        const rowCurVal = curPerGram > 0 ? weight * curPerGram : rowTotalBuy;
        totalInvested += rowTotalBuy;
        totalCurrentValue += rowCurVal;
        if (String(row.metal).toUpperCase() === 'SILVER') {
          silverGrams += weight;
          silverInvested += rowTotalBuy;
          silverCurVal += rowCurVal;
        } else {
          goldGrams += weight;
          goldInvested += rowTotalBuy;
          goldCurVal += rowCurVal;
        }
      }

      const rates: BullionRate[] = [];
      if (goldGrams > 0) {
        rates.push({
          asset: 'GOLD_24K',
          name: `Gold Holdings (${goldGrams.toFixed(1)}g)`,
          pricePerUnit: Math.round(goldCurVal / goldGrams),
          unit: '1 gm rate',
          dayChange: Number((goldCurVal - goldInvested).toFixed(2)),
          dayChangePercentage: goldInvested > 0 ? Number((((goldCurVal - goldInvested) / goldInvested) * 100).toFixed(2)) : 0,
          investedValue: goldInvested,
          currentValue: goldCurVal,
          totalWeightGrams: goldGrams,
        });
      }
      if (silverGrams > 0) {
        rates.push({
          asset: 'SILVER',
          name: `Silver Holdings (${silverGrams.toFixed(1)}g)`,
          pricePerUnit: Math.round((silverCurVal / silverGrams) * 1000),
          unit: '1 kg rate',
          dayChange: Number((silverCurVal - silverInvested).toFixed(2)),
          dayChangePercentage: silverInvested > 0 ? Number((((silverCurVal - silverInvested) / silverInvested) * 100).toFixed(2)) : 0,
          investedValue: silverInvested,
          currentValue: silverCurVal,
          totalWeightGrams: silverGrams,
        });
      }
      return { rates, totalInvested, totalCurrentValue };
    } catch {
      return { rates: [], totalInvested: 0, totalCurrentValue: 0 };
    }
  }

  async function fetchCryptoHoldings(isDemoUser = false): Promise<CryptoHolding[]> {
    if (isDemoUser) return fallbackCrypto.map((c) => ({ ...c, currency: 'INR' }));
    try {
      const { data: { user } } = await supabase.auth.getUser();
      if (!user) return [];
      const { data, error } = await supabase
        .from('crypto_holdings')
        .select('*')
        .eq('user_id', user.id);
      if (error || !data) return [];
      return (data as Array<Record<string, unknown>>)
        .filter((c) => (Number(c.total_quantity) || 0) > 0)
        .map((c) => {
          const qty = Number(c.total_quantity) || 0;
          const curPrice = Number(c.current_price_usd) || 0;
          const curVal = Number(c.total_value_usd) || qty * curPrice;
          const avgBuy = Number(c.avg_buy_price_usd) > 0 ? Number(c.avg_buy_price_usd) : curPrice;
          const costBasis = qty * avgBuy;
          const pnl = Number(c.avg_buy_price_usd) > 0 ? curVal - costBasis : 0;
          const pnlPct = Number(c.avg_buy_price_usd) > 0 && costBasis > 0 ? Number(((pnl / costBasis) * 100).toFixed(2)) : (Number(c.change_24h) || 0);
          return {
            id: String(c.id),
            symbol: String(c.asset),
            name: String(c.name || c.asset),
            holdings: qty,
            currentPrice: curPrice,
            currentValue: curVal,
            avgBuyPrice: avgBuy,
            totalPnl: pnl,
            pnlPercentage: pnlPct,
            dayChangePercentage: Number(c.change_24h) || 0,
            currency: 'USD' as const,
          };
        });
    } catch {
      return [];
    }
  }

  async function fetchBonds(isDemoUser = false): Promise<BondHolding[]> {
    if (isDemoUser) return fallbackBonds;
    try {
      const { data: { user } } = await supabase.auth.getUser();
      if (!user) return [];
      const { data, error } = await supabase
        .from('bond_holdings')
        .select('*')
        .eq('user_id', user.id);
      if (error || !data) return [];
      return (data as Array<Record<string, unknown>>)
        .filter((b) => (Number(b.quantity) || 0) > 0)
        .map((b) => {
        const qty = Number(b.quantity) || 0;
        const avg = Number(b.avg_buy_price) || Number(b.face_value) || 0;
        const cur = Number(b.current_price) > 0 ? Number(b.current_price) : avg;
        const bondTypeRaw = String(b.bond_type || 'CORPORATE').toUpperCase();
        const mappedType: BondHolding['bondType'] =
          bondTypeRaw === 'GOVERNMENT' || bondTypeRaw === 'STATE_DEVELOPMENT'
            ? 'GOVERNMENT'
            : bondTypeRaw === 'SGB'
            ? 'SGB'
            : bondTypeRaw === 'TAX_FREE'
            ? 'TAX_FREE'
            : 'CORPORATE';
        return {
          id: String(b.id),
          name: String(b.name),
          issuer: String(b.issuer_name || 'Issuer'),
          bondType: mappedType,
          couponRate: Number(b.coupon_rate) || 0,
          investedAmount: Number(b.invested_amount) > 0 ? Number(b.invested_amount) : qty * avg,
          currentValue: qty * cur,
          maturityDate: String(b.maturity_date || ''),
          creditRating: String(b.credit_rating || 'AAA'),
        };
      });
    } catch {
      return [];
    }
  }

  async function fetchFnoPositions(isDemoUser = false): Promise<FnoPosition[]> {
    if (isDemoUser) return fallbackFno;
    try {
      const { data: { user } } = await supabase.auth.getUser();
      if (!user) return [];
      const { data, error } = await supabase
        .from('fno_positions')
        .select('*')
        .eq('user_id', user.id)
        .order('created_at', { ascending: false });
      if (error || !data) return [];
      return (data as Array<Record<string, unknown>>).map((p) => {
        const qty = Number(p.quantity) || 0;
        const avg = Number(p.avg_price) || 0;
        const ltp = Number(p.status === 'CLOSED' ? (p.exit_price ?? avg) : (p.ltp ?? avg));
        const side = String(p.side || 'BUY').toUpperCase() === 'SELL' ? 'SELL' : 'BUY';
        const pnl = side === 'BUY' ? (ltp - avg) * qty : (avg - ltp) * qty;
        const basis = side === 'BUY' ? avg * qty : 0;
        return {
          id: String(p.id),
          symbol: String(p.symbol),
          instrumentType: (String(p.instrument_type || 'CE').toUpperCase() as FnoPosition['instrumentType']),
          strikePrice: Number(p.strike_price) || 0,
          expiryDate: String(p.expiry_date || ''),
          side,
          quantity: qty,
          lots: Number(p.lots) || 1,
          avgPrice: avg,
          ltp,
          pnl,
          pnlPercentage: basis > 0 ? Number(((pnl / basis) * 100).toFixed(2)) : 0,
        };
      });
    } catch {
      return [];
    }
  }

  async function fetchGoals(isDemoUser = false): Promise<SavingsGoal[]> {
    if (isDemoUser) return fallbackGoals;
    try {
      const { data: { user } } = await supabase.auth.getUser();
      if (!user) return [];
      const { data, error } = await supabase
        .from('family_goals')
        .select('*')
        .eq('user_id', user.id)
        .order('created_at', { ascending: false });
      if (error || !data) return [];
      return (data as Array<Record<string, unknown>>).map((g) => ({
        id: String(g.id),
        title: String(g.title),
        targetAmount: Number(g.target_amount) || 0,
        currentAmount: Number(g.current_amount) || 0,
        category: (String(g.category || 'EMERGENCY').toUpperCase() as SavingsGoal['category']),
        deadline: String(g.target_date || 'Open'),
      }));
    } catch {
      return [];
    }
  }

  async function createGoalInSupabase(goal: Omit<SavingsGoal, 'id'>): Promise<{ success: boolean; goal?: SavingsGoal; error?: string }> {
    try {
      const { data: { user } } = await supabase.auth.getUser();
      if (!user) return { success: false, error: 'Authentication required' };
      const { data, error } = await supabase
        .from('family_goals')
        .insert({
          user_id: user.id,
          title: goal.title,
          target_amount: goal.targetAmount,
          current_amount: goal.currentAmount,
          category: goal.category || 'Emergency Fund',
          target_date: /^\d{4}-\d{2}-\d{2}$/.test(goal.deadline) ? goal.deadline : null,
          status: goal.currentAmount >= goal.targetAmount ? 'completed' : 'active',
        })
        .select()
        .single();
      if (error || !data) return { success: false, error: error?.message || 'Failed to save goal' };
      return {
        success: true,
        goal: {
          id: String((data as Record<string, unknown>).id),
          title: String((data as Record<string, unknown>).title),
          targetAmount: Number((data as Record<string, unknown>).target_amount) || 0,
          currentAmount: Number((data as Record<string, unknown>).current_amount) || 0,
          category: goal.category,
          deadline: String((data as Record<string, unknown>).target_date || goal.deadline),
        },
      };
    } catch (err: unknown) {
      return { success: false, error: err instanceof Error ? err.message : 'Failed to create goal' };
    }
  }

  async function fetchBudgetsWithSpend(
    isDemoUser: boolean,
    transactions: CanonicalTransaction[]
  ): Promise<{ totalLimit: number; items: BudgetCategoryItem[] }> {
    if (isDemoUser) {
      return {
        totalLimit: 150000,
        items: [
          { id: 'b-1', name: 'Food & Dining', spent: 28500, limit: 35000, color: '#f43f5e' },
          { id: 'b-2', name: 'Investments & SIPs', spent: 45000, limit: 50000, color: '#10b981' },
          { id: 'b-3', name: 'Shopping & Tech', spent: 14200, limit: 30000, color: '#3b82f6' },
          { id: 'b-4', name: 'Bills & Utilities', spent: 7300, limit: 10000, color: '#eab308' },
        ],
      };
    }
    try {
      const { data: { user } } = await supabase.auth.getUser();
      if (!user) return { totalLimit: 0, items: [] };
      const { data, error } = await supabase
        .from('budgets')
        .select('id, category, amount, month_year')
        .eq('user_id', user.id);
      if (error || !data || data.length === 0) return { totalLimit: 0, items: [] };

      const palette = ['#f43f5e', '#10b981', '#3b82f6', '#eab308', '#8b5cf6', '#06b6d4'];
      const currentMonth = getIstDateStr().slice(0, 7);
      const allRows = data as Array<Record<string, unknown>>;
      const hasExplicitMonthCols = allRows.some((b) => Boolean(b.month_year));
      const rowsToMap = hasExplicitMonthCols
        ? allRows.filter((b) => !b.month_year || String(b.month_year).slice(0, 7) === currentMonth)
        : allRows;
      const items: BudgetCategoryItem[] = rowsToMap.map((b, idx) => {
        const cat = String(b.category || 'Other');
        const catLower = cat.toLowerCase();
        const spent = transactions
          .filter(
            (tx) =>
              tx.direction === 'DEBIT' &&
              !tx.is_transfer &&
              tx.transaction_date?.startsWith(currentMonth) &&
              (tx.category || '').toLowerCase() === catLower
          )
          .reduce((acc, tx) => addMoney(acc, Number(tx.amount) || 0), 0);
        return {
          id: String(b.id),
          name: cat,
          spent,
          limit: Number(b.amount) || 0,
          color: palette[idx % palette.length],
        };
      });
      return {
        totalLimit: items.reduce((s, i) => addMoney(s, i.limit), 0),
        items,
      };
    } catch {
      return { totalLimit: 0, items: [] };
    }
  }

  async function fetchFamilyMembersCount(isDemoUser = false): Promise<number> {
    if (isDemoUser) return 3;
    try {
      const { data: { user } } = await supabase.auth.getUser();
      if (!user) return 0;
      const { count, error } = await supabase
        .from('family_members')
        .select('id', { count: 'exact', head: true })
        .eq('user_id', user.id);
      if (error) return 0;
      return count || 0;
    } catch {
      return 0;
    }
  }

  async function fetchNetWorthSnapshots(isDemoUser = false): Promise<NetWorthSnapshotPoint[]> {
    if (isDemoUser) {
      return [
        { snapshot_date: '2026-09-01', net_worth: 3850000 },
        { snapshot_date: '2026-10-01', net_worth: 4100000 },
        { snapshot_date: '2026-11-01', net_worth: 4350000 },
        { snapshot_date: '2026-12-01', net_worth: 4530000 },
      ];
    }
    try {
      const { data: { user } } = await supabase.auth.getUser();
      if (!user) return [];
      const { data, error } = await supabase
        .from('net_worth_snapshots')
        .select('snapshot_date, net_worth, total_assets, total_liabilities')
        .eq('user_id', user.id)
        .order('snapshot_date', { ascending: true });
      if (error || !data) return [];
      return (data as Array<Record<string, unknown>>).map((s) => ({
        snapshot_date: String(s.snapshot_date),
        net_worth: Number(s.net_worth) || 0,
        total_assets: Number(s.total_assets) || 0,
        total_liabilities: Number(s.total_liabilities) || 0,
      }));
    } catch {
      return [];
    }
  }

  async function fetchLatestStatementSummary(isDemoUser = false): Promise<{
    openingBalance: number;
    closingBalance: number;
    totalCredits: number;
    totalDebits: number;
    expectedClosing?: number | null;
    variance?: number | null;
    reconciliationStatus?: string | null;
    reconciliationError?: string | null;
  } | null> {
    if (isDemoUser) {
      return {
        openingBalance: 524500,
        closingBalance: 624500,
        totalCredits: 195000,
        totalDebits: 95000,
        expectedClosing: 624500,
        variance: 0,
        reconciliationStatus: 'RECONCILED',
        reconciliationError: null,
      };
    }
    try {
      const { data: { user } } = await supabase.auth.getUser();
      if (!user) return null;
      const { data, error } = await supabase
        .from('bank_statements')
        .select('opening_balance, closing_balance, total_credits, total_debits, reconciliation_status, reconciliation_error, raw_metadata')
        .eq('user_id', user.id)
        .order('period_end', { ascending: false })
        .limit(1);
      if (error || !data || data.length === 0) return null;
      const row = data[0] as Record<string, unknown>;
      const rawMeta = row.raw_metadata && typeof row.raw_metadata === 'object' ? (row.raw_metadata as Record<string, unknown>) : null;
      const parserMeta = rawMeta?.parser_raw_metadata && typeof rawMeta.parser_raw_metadata === 'object'
        ? (rawMeta.parser_raw_metadata as Record<string, unknown>)
        : rawMeta;
      const rawExpected = parserMeta?.calculated_closing_balance ?? parserMeta?.expected_closing ?? rawMeta?.expected_closing;
      const rawVariance = parserMeta?.discrepancy_amount ?? parserMeta?.balance_variance ?? rawMeta?.variance;
      const expectedClosing = typeof rawExpected === 'number' && Number.isFinite(rawExpected)
        ? rawExpected
        : typeof rawExpected === 'string' && rawExpected.trim() !== '' && Number.isFinite(Number(rawExpected))
          ? Number(rawExpected)
          : null;
      const variance = typeof rawVariance === 'number' && Number.isFinite(rawVariance)
        ? rawVariance
        : typeof rawVariance === 'string' && rawVariance.trim() !== '' && Number.isFinite(Number(rawVariance))
          ? Number(rawVariance)
          : null;
      return {
        openingBalance: Number(row.opening_balance) || 0,
        closingBalance: Number(row.closing_balance) || 0,
        totalCredits: Number(row.total_credits) || 0,
        totalDebits: Number(row.total_debits) || 0,
        expectedClosing,
        variance,
        reconciliationStatus: typeof row.reconciliation_status === 'string' ? row.reconciliation_status : null,
        reconciliationError: typeof row.reconciliation_error === 'string' ? row.reconciliation_error : null,
      };
    } catch {
      return null;
    }
  }

  return {
    fetchNetWorth,
    fetchAccounts,
    createAccountInSupabase,
    fetchTransactions,
    addTransaction,
    executeInternalTransfer,
    fetchStocks,
    fetchMutualFunds,
    fetchBullionPortfolio,
    fetchCryptoHoldings,
    fetchBonds,
    fetchFnoPositions,
    fetchGoals,
    createGoalInSupabase,
    fetchBudgetsWithSpend,
    fetchFamilyMembersCount,
    fetchNetWorthSnapshots,
    fetchLatestStatementSummary,
  };
}
