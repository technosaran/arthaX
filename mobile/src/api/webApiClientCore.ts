export interface WebApiClientDeps {
  baseUrl: string;
  getAccessToken: () => Promise<string | null>;
  isDemoMode?: () => Promise<boolean> | boolean;
  fetchImpl?: typeof fetch;
}

export interface WebApiResult<T> {
  ok: boolean;
  status: number;
  data?: T;
  error?: string;
  code?: string;
}

export interface AiAskResponse {
  answer: string;
  mode: 'gemini_rag' | 'rag_fallback' | 'deterministic_what_if';
  liveSummary: string | null;
  sources: Array<{ id: string; title: string; source: string; score: number }>;
  simulation?: Record<string, unknown> | null;
}

export interface GmailSyncStatus {
  connected: boolean;
  email?: string | null;
  syncStatus?: string;
  lastSyncAt?: string | null;
  errorDetails?: string | null;
  status?: string;
  message?: string;
}

export interface GmailSyncTriggerResponse {
  message: string;
  statementsCount?: number;
  casStatementsCount?: number;
  transactionsImported?: number;
  alertTransactionsImported?: number;
}

export interface ZerodhaStatus {
  configured?: boolean;
  connected?: boolean;
  isTokenExpired?: boolean;
  autoLoginConfigured?: boolean;
  lastSyncAt?: string | null;
  lastSyncStatus?: string | null;
}

export interface ZerodhaSyncResponse {
  message: string;
  stocksSynced: number;
  bondsSynced: number;
  fnoSynced: number;
  mfSynced: number;
  walletBalance: number;
}

export interface EmailAlertPreferences {
  enabled: boolean;
  emailOverride: string | null;
  creditCardDue: boolean;
  budgetAlerts: boolean;
  anomalyAlerts: boolean;
  weeklyDigest: boolean;
}

export interface EmailAlertSettingsResponse {
  configured: boolean;
  recipientEmail: string | null;
  preferences: EmailAlertPreferences;
  preview: {
    monthLabel: string;
    ccDueCount: number;
    budgetAlertCount: number;
    anomalyCount: number;
    totalAlerts: number;
  };
}

export interface CalculationHealthResponse {
  status: string;
  healthy?: boolean;
  ready?: boolean;
  fallback_active?: boolean;
  engine_provenance?: string;
  _engine?: string;
}

export interface MobileReconciliationIssue {
  id: string;
  issue_type: string;
  severity: string;
  source_module: string;
  title: string;
  description: string;
  suggested_resolution: string;
  status: string;
  confidence_score?: number | null;
  difference_amount?: number | null;
  source_document?: string | null;
}

export interface MobileNotificationItem {
  id: string;
  category: string;
  severity: 'INFO' | 'WARNING' | 'CRITICAL';
  title: string;
  message: string;
  action_tab?: string | null;
  is_read: boolean;
  created_at: string;
}

export interface MobileSecurityStatusResponse {
  mfaEnrolled?: boolean;
  aal?: string | null;
  passkeySupported?: boolean;
  recentEvents?: Array<{
    id: string;
    event_type: string;
    created_at: string;
    ip_masked?: string | null;
  }>;
}

export interface MobileAnalyticsSummaryResponse {
  portfolio?: {
    totalAssets?: number;
    totalLiabilities?: number;
    netWorth?: number;
    breakdown?: {
      liquidCash?: number;
      stocks?: number;
      mutualFunds?: number;
      bonds?: number;
      bullion?: number;
      totalInvestments?: number;
    };
  };
  debtAndCreditSummary?: {
    monthlyEmiObligations?: number;
    activeLoansCount?: number;
    loansOutstanding?: number;
    creditLimit?: number;
    creditUsed?: number;
    creditUtilizationPct?: number | null;
  };
  monthlyCashFlow?: {
    totalIncome?: number;
    totalExpense?: number;
    netSavings?: number;
    savingsRatePercent?: number;
    internalTransfersTotal?: number;
    transactionCount?: number;
  };
  velocity?: {
    daysInMonth?: number;
    dayOfMonth?: number;
  };
  budgetPacing?: {
    spent?: number;
    limit?: number;
    remaining?: number;
    utilizationPercentage?: number;
    daysPassedInMonth?: number;
    totalDaysInMonth?: number;
    expectedPacingPercentage?: number;
    status?: 'SAFE' | 'ON_TRACK' | 'OVERPACING' | 'EXCEEDED';
    alertMessage?: string;
  };
  valuationMetadata?: {
    isPartialFallback?: boolean;
  };
  monthlyCashFlowHistory?: Array<{
    month: string;
    income: number;
    expenses: number;
  }>;
  netWorthHistory?: Array<{
    date: string;
    netWorth: number;
    totalAssets?: number;
    totalLiabilities?: number;
  }>;
}

export interface MobileRunwayResponse {
  average_monthly_burn?: number;
  runway_months?: number;
  status?: string;
  burn_trend?: string;
  _engine?: string;
}

export interface MobileWealthForecastResponse {
  milestones?: Array<{
    year: number;
    nominal_wealth?: number;
    real_wealth?: number;
    p10?: number;
    p50?: number;
    p90?: number;
  }>;
  base_case?: { nominal_wealth?: number; real_wealth?: number };
  best_case?: { nominal_wealth?: number; real_wealth?: number };
  adverse_case?: { nominal_wealth?: number; real_wealth?: number };
  assumptions?: Record<string, unknown>;
  _engine?: string;
}

export interface MobileForexPositionsResponse {
  positions?: Array<{
    id: string;
    pair: string;
    base_currency: string;
    quote_currency: string;
    direction: 'LONG' | 'SHORT';
    market_type: 'SPOT' | 'CURRENCY_FUTURES' | 'CURRENCY_OPTIONS' | 'FORWARD';
    units: number;
    entry_rate: number;
    effectiveRate: number;
    rateSource: 'live' | 'manual' | 'entry';
    pipsDelta: number;
    unrealizedPnlQuote: number;
    unrealizedPnlInr: number | null;
    notionalQuote: number;
    notionalInr: number | null;
    status: 'OPEN' | 'CLOSED';
    realized_pnl?: number | null;
    realized_pnl_currency?: string | null;
    broker?: string | null;
  }>;
  quotes?: Record<string, {
    pair: string;
    baseCurrency: string;
    quoteCurrency: string;
    rate: number;
    previousClose: number;
    change: number;
    changePercent: number;
    lastUpdated: string;
    isStale?: boolean;
  }>;
  summary?: {
    openCount: number;
    closedCount: number;
    totalMarginUsedInr: number;
    totalNotionalInr: number;
    totalUnrealizedPnlInr: number;
    totalRealizedPnlInr: number;
    totalNetPnlInr: number;
    hasUnconvertedQuotes: boolean;
  };
  migrationPending?: boolean;
}

export interface MobileForexRatesResponse {
  quotes?: MobileForexPositionsResponse['quotes'];
  pairs?: string[];
  anyFallback?: boolean;
}

export interface AuthoritativeTaxAnalysisResponse {
  assessmentYear?: string;
  financialYear?: string;
  taxRulesVersion?: string;
  costBasisStatus?: string;
  verifiedTaxReady?: boolean;
  _engine?: string;
  realized?: {
    equityLtcgGain?: number;
    equityLtcgTaxable?: number;
    equityLtcgTax?: number;
    equityStcgGain?: number;
    equityStcgTax?: number;
    nonEquityLtcgGain?: number;
    nonEquityLtcgTax?: number;
    debtGain?: number;
    debtTax?: number;
    cryptoGain?: number;
    cryptoTax?: number;
    totalRealizedGains?: number;
    totalEstimatedTax?: number;
  };
  harvestingOpportunities?: Array<{
    id?: string;
    symbol?: string;
    assetClass?: string;
    unrealizedLoss?: number;
    applicableRule?: string;
    potentialTaxSavings?: number;
  }>;
  totalHarvestableLoss?: number;
}

const DEFAULT_API_BASE_URL = 'https://arthax.vercel.app';

let idempotencyCounter = 0;
function createClientIdempotencyKey(prefix: string): string {
  const cryptoObj = (globalThis as { crypto?: { randomUUID?: () => string } }).crypto;
  if (cryptoObj && typeof cryptoObj.randomUUID === 'function') {
    return `${prefix}-${cryptoObj.randomUUID()}`;
  }
  idempotencyCounter = (idempotencyCounter + 1) % 1_000_000;
  return `${prefix}-${Date.now()}-${idempotencyCounter}-${Math.random().toString(36).slice(2, 10)}`;
}

export function normalizeApiBaseUrl(rawUrl?: string | null): string {
  const trimmed = String(rawUrl || '').trim().replace(/\/+$/, '');
  if (!trimmed) return DEFAULT_API_BASE_URL;
  const parsed = new URL(trimmed);
  const host = parsed.hostname.toLowerCase();
  const isLoopback = host === 'localhost' || host === '127.0.0.1' || host === '::1' || host === '10.0.2.2';
  if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && isLoopback)) {
    throw new Error(`[Mobile WebApiClient] Remote API URL must use HTTPS (received "${trimmed}").`);
  }
  return trimmed;
}

export function createWebApiClient(deps: WebApiClientDeps) {
  const baseUrl = normalizeApiBaseUrl(deps.baseUrl);
  const fetchFn = deps.fetchImpl || fetch;

  async function request<T>(
    path: string,
    options: {
      method?: 'GET' | 'POST' | 'PATCH';
      body?: Record<string, unknown>;
      allowInDemo?: boolean;
      idempotencyKey?: string;
    } = {}
  ): Promise<WebApiResult<T>> {
    const method = options.method || 'GET';
    const isDemo = deps.isDemoMode ? await deps.isDemoMode() : false;
    if (isDemo && !options.allowInDemo) {
      return {
        ok: false,
        status: 403,
        code: 'DEMO_MODE_READ_ONLY',
        error: 'Sign in with a live ArthaX account to use cloud sync and AI services.',
      };
    }

    const token = await deps.getAccessToken();
    if (!token && !options.allowInDemo) {
      return {
        ok: false,
        status: 401,
        code: 'UNAUTHORIZED',
        error: 'Your session has expired. Please sign in again.',
      };
    }

    const headers: Record<string, string> = {
      Accept: 'application/json',
    };
    if (token) {
      headers.Authorization = `Bearer ${token}`;
    }
    if (options.body !== undefined) {
      headers['Content-Type'] = 'application/json';
    }
    if (options.idempotencyKey) {
      headers['X-Idempotency-Key'] = options.idempotencyKey;
    }

    const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
    const timeoutId = controller ? setTimeout(() => controller.abort(), 15_000) : null;
    try {
      const res = await fetchFn(`${baseUrl}${path}`, {
        method,
        headers,
        ...(controller ? { signal: controller.signal } : {}),
        ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
      });

      const json = (await res.json().catch(() => null)) as Record<string, unknown> | null;
      if (!res.ok) {
        const errMsg =
          (json && typeof json.error === 'string' && json.error) ||
          (json && typeof json.message === 'string' && json.message) ||
          `Request failed with status ${res.status}`;
        const errCode =
          json && typeof json.code === 'string' ? json.code : `HTTP_${res.status}`;
        return {
          ok: false,
          status: res.status,
          code: errCode,
          error: errMsg,
        };
      }

      const payload =
        json && typeof json === 'object' && 'data' in json && json.data !== undefined
          ? (json.data as T)
          : (json as unknown as T);

      return {
        ok: true,
        status: res.status,
        data: payload,
      };
    } catch (err: unknown) {
      const isTimeout = err instanceof Error && err.name === 'AbortError';
      return {
        ok: false,
        status: 0,
        code: isTimeout ? 'REQUEST_TIMEOUT' : 'NETWORK_ERROR',
        error: isTimeout
          ? 'Request timed out after 15 seconds'
          : err instanceof Error
            ? err.message
            : 'Network request failed',
      };
    } finally {
      if (timeoutId) clearTimeout(timeoutId);
    }
  }

  return {
    baseUrl,
    askAiAdvisor(question: string, includeLiveContext = true) {
      return request<AiAskResponse>('/api/v1/ai/ask', {
        method: 'POST',
        body: { question, includeLiveContext },
      });
    },
    fetchGmailSyncStatus() {
      return request<GmailSyncStatus>('/api/v1/integrations/gmail/sync', {
        method: 'GET',
      });
    },
    triggerGmailSync(payload: { maxMessages?: number; lookbackDays?: number; idempotencyKey?: string } = {}) {
      const { idempotencyKey, ...body } = payload;
      return request<GmailSyncTriggerResponse>('/api/v1/integrations/gmail/sync', {
        method: 'POST',
        body,
        idempotencyKey: idempotencyKey || createClientIdempotencyKey('mobile-gmail'),
      });
    },
    fetchZerodhaStatus() {
      return request<ZerodhaStatus>('/api/v1/integrations/zerodha', {
        method: 'GET',
      });
    },
    triggerZerodhaSync(idempotencyKey?: string) {
      return request<ZerodhaSyncResponse>('/api/v1/integrations/zerodha/sync', {
        method: 'POST',
        idempotencyKey: idempotencyKey || createClientIdempotencyKey('mobile-zerodha'),
      });
    },
    fetchEmailAlertSettings() {
      return request<EmailAlertSettingsResponse>('/api/v1/notifications/email', {
        method: 'GET',
      });
    },
    updateEmailAlertSettings(patch: Partial<EmailAlertPreferences>, idempotencyKey?: string) {
      return request<{ preferences: EmailAlertPreferences; recipientEmail: string | null }>(
        '/api/v1/notifications/email',
        {
          method: 'PATCH',
          body: patch as Record<string, unknown>,
          idempotencyKey: idempotencyKey || createClientIdempotencyKey('mobile-email-prefs'),
        }
      );
    },
    triggerEmailAlertAction(
      action: 'send_test' | 'send_digest' | 'send_alerts' = 'send_test',
      idempotencyKey?: string
    ) {
      return request<{ success: boolean; skipped?: boolean; error?: string }>(
        '/api/v1/notifications/email',
        {
          method: 'POST',
          body: { action },
          idempotencyKey: idempotencyKey || createClientIdempotencyKey(`mobile-email-action-${action}`),
        }
      );
    },
    fetchCalculationHealth() {
      return request<CalculationHealthResponse>('/api/v1/calculations/health', {
        method: 'GET',
      });
    },
    fetchAuthoritativeTaxAnalysis(assessmentYear?: string) {
      const qs = assessmentYear ? `?ay=${encodeURIComponent(assessmentYear)}` : '';
      return request<AuthoritativeTaxAnalysisResponse>(`/api/v1/analytics/tax${qs}`, {
        method: 'GET',
      });
    },
    fetchAuthoritativeCalculation<T = Record<string, unknown>>(subPath: string, body: Record<string, unknown>) {
      const cleanPath = subPath.replace(/^\/+/, '');
      return request<T>(`/api/v1/calculations/${cleanPath}`, {
        method: 'POST',
        body,
      });
    },
    fetchDashboardSummary(month?: string) {
      const qs = month ? `?month=${encodeURIComponent(month)}` : '';
      return request<Record<string, unknown>>(`/api/v1/dashboard${qs}`, {
        method: 'GET',
      });
    },
    fetchAnalyticsSummary(month?: string) {
      const qs = month ? `?month=${encodeURIComponent(month)}` : '';
      return request<MobileAnalyticsSummaryResponse>(`/api/v1/analytics${qs}`, {
        method: 'GET',
      });
    },
    fetchPaginatedTransactions(params: { type?: 'all' | 'expense' | 'income'; limit?: number; cursor?: string | null } = {}) {
      const qs = new URLSearchParams();
      if (params.type) qs.set('type', params.type);
      if (params.limit) qs.set('limit', String(params.limit));
      if (params.cursor) qs.set('cursor', params.cursor);
      const qStr = qs.toString();
      return request<Array<Record<string, unknown>>>(`/api/v1/transactions${qStr ? `?${qStr}` : ''}`, {
        method: 'GET',
      });
    },
    fetchReconciliationIssues() {
      return request<{ issues?: MobileReconciliationIssue[] }>('/api/v1/reconciliation/issues', {
        method: 'GET',
      });
    },
    updateReconciliationIssue(issueId: string, action: 'RESOLVE' | 'DISMISS' | 'REFRESH') {
      return request<{ issues?: MobileReconciliationIssue[] }>('/api/v1/reconciliation/issues', {
        method: 'POST',
        body: { issueId, action },
        idempotencyKey: createClientIdempotencyKey(`mobile-recon-${action.toLowerCase()}`),
      });
    },
    fetchInAppNotifications() {
      return request<{ notifications?: MobileNotificationItem[]; unreadCount?: number }>('/api/v1/notifications', {
        method: 'GET',
      });
    },
    updateInAppNotification(payload: { id?: string; markAllRead?: boolean; is_read?: boolean; is_dismissed?: boolean }) {
      return request<{ updated?: boolean }>('/api/v1/notifications', {
        method: 'PATCH',
        body: payload as Record<string, unknown>,
      });
    },
    fetchSecurityStatus() {
      return request<MobileSecurityStatusResponse>('/api/v1/security/status', {
        method: 'GET',
      });
    },
    revokeOtherSessions() {
      return request<{ revoked?: boolean }>('/api/v1/security/sessions/revoke', {
        method: 'POST',
        body: { scope: 'others' },
        idempotencyKey: createClientIdempotencyKey('mobile-revoke-sessions'),
      });
    },
    fetchWealthForecast(payload: {
      current_net_worth: number;
      monthly_surplus: number;
      horizon_years?: number;
      expected_annual_return_pct?: number;
      inflation_pct?: number;
    }) {
      return request<MobileWealthForecastResponse>('/api/v1/calculations/wealth-forecast', {
        method: 'POST',
        body: payload as unknown as Record<string, unknown>,
      });
    },
    fetchRunwayForecast(payload: {
      liquid_cash: number;
      monthly_expenses: number[];
      monthly_income?: number[];
      recurring_monthly_commitments?: number;
    }) {
      return request<MobileRunwayResponse>('/api/v1/calculations/forecast/runway', {
        method: 'POST',
        body: payload as unknown as Record<string, unknown>,
      });
    },
    fetchForexPositions(refresh = false) {
      return request<MobileForexPositionsResponse>(
        `/api/v1/forex/positions${refresh ? '?refresh=true' : ''}`,
        { method: 'GET' }
      );
    },
    fetchForexRates(pairs?: string[], refresh = false) {
      const qs = new URLSearchParams();
      if (pairs && pairs.length > 0) qs.set('pairs', pairs.join(','));
      if (refresh) qs.set('refresh', 'true');
      const suffix = qs.toString();
      return request<MobileForexRatesResponse>(
        `/api/v1/forex/rates${suffix ? `?${suffix}` : ''}`,
        { method: 'GET' }
      );
    },
  };
}
