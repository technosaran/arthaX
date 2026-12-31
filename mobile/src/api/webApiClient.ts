import AsyncStorage from '@react-native-async-storage/async-storage';
import Constants from 'expo-constants';
import { supabase } from './supabase';
import { resolveMobileArthaxEnv, validateMobileApiUrl, MOBILE_PRODUCTION_API_HOST } from './envGuard';
import { createWebApiClient, normalizeApiBaseUrl } from './webApiClientCore';

const extra = (Constants.expoConfig?.extra as Record<string, string> | undefined) || {};
const mobileEnv = resolveMobileArthaxEnv();
const rawApiUrl =
  process.env.EXPO_PUBLIC_API_URL ||
  (mobileEnv === 'production' ? extra.apiUrl || `https://${MOBILE_PRODUCTION_API_HOST}` : 'http://127.0.0.1:3000');

export const WEB_API_BASE_URL = normalizeApiBaseUrl(rawApiUrl);
validateMobileApiUrl(WEB_API_BASE_URL);

const client = createWebApiClient({
  baseUrl: WEB_API_BASE_URL,
  getAccessToken: async () => {
    const {
      data: { session },
    } = await supabase.auth.getSession();
    return session?.access_token ?? null;
  },
  isDemoMode: async () => {
    try {
      return (await AsyncStorage.getItem('@arthax_demo_mode')) === 'true';
    } catch {
      return false;
    }
  },
});

export const {
  askAiAdvisor,
  fetchGmailSyncStatus,
  triggerGmailSync,
  fetchZerodhaStatus,
  triggerZerodhaSync,
  fetchEmailAlertSettings,
  updateEmailAlertSettings,
  triggerEmailAlertAction,
  fetchCalculationHealth,
  fetchAuthoritativeTaxAnalysis,
  fetchAuthoritativeCalculation,
  fetchDashboardSummary,
  fetchAnalyticsSummary,
  fetchPaginatedTransactions,
  fetchReconciliationIssues,
  updateReconciliationIssue,
  fetchInAppNotifications,
  updateInAppNotification,
  fetchSecurityStatus,
  revokeOtherSessions,
  fetchWealthForecast,
  fetchRunwayForecast,
  fetchForexPositions,
  fetchForexRates,
} = client;
