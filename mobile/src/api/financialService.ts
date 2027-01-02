import { supabase } from './supabase';
import {
  createFinancialService,
  type SupabaseClientLike,
  type SupabaseTableBuilder,
} from './financialServiceCore';

export {
  fallbackNetWorth,
  fallbackAccounts,
  fallbackTransactions,
  fallbackInvestments,
  fallbackStocks,
  fallbackMutualFunds,
  fallbackBonds,
  fallbackFno,
  fallbackBullion,
  fallbackGoals,
  fallbackInsights,
  createFinancialService,
} from './financialServiceCore';

const service = createFinancialService({
  auth: supabase.auth,
  from: (relation) => supabase.from(relation) as unknown as SupabaseTableBuilder,
  rpc: (fn, args) => supabase.rpc(fn, args) as unknown as ReturnType<SupabaseClientLike['rpc']>,
});

export const {
  fetchNetWorth,
  fetchAccounts,
  createAccountInSupabase,
  fetchTransactions,
  addTransaction,
  executeInternalTransfer,
  fetchStocks,
  fetchMutualFunds,
  fetchBullionPortfolio,
  fetchBonds,
  fetchFnoPositions,
  fetchGoals,
  createGoalInSupabase,
  fetchBudgetsWithSpend,
  fetchFamilyMembersCount,
  fetchNetWorthSnapshots,
} = service;
