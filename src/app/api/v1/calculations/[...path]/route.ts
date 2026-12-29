import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { getAuthenticatedUser } from "@/utils/auth";
import { apiError, apiUnauthorized, apiForbidden, apiRateLimited, apiValidationError, extractRequestId } from "@/utils/apiResponse";
import { logger } from "@/utils/logger";
import { constantTimeCompare, createServiceDelegationToken, isPlaceholderSecret, isProductionOrPreviewEnv } from "@/utils/crypto";
import {
  callPythonCalculationService,
  checkPythonServiceReadiness,
  DEFAULT_PYTHON_HEALTH_TIMEOUT_MS,
  DEFAULT_PYTHON_REQUEST_TIMEOUT_MS,
  getPythonServiceUrl,
} from "@/utils/pythonService";
import { rateLimit } from "@/utils/rateLimit";
import { apiRateLimitFailure } from "@/lib/backend/rateLimitResponse";
import { verifyMutationCsrfOrigin, validateMutationContentType } from "@/lib/backend/requestSecurity";
import { recordCalculationTelemetry } from "@/utils/telemetry";
import { emitDurableCalculationTelemetry } from "@/lib/backend/durableTelemetry";
import { syncCashflowShortageNotifications } from "@/lib/backend/ledgerJournal";
import {
  executeAnomalyDetectionTS,
  executeBudgetAnalysisTS,
  executeCashRunwayTS,
  executeDebtOptimizationTS,
  executeFnoQuantTS,
  executeGoalPlanningTS,
  executeHealthScoreFallbackTS,
  executeCashflow306090TS,
  executeWealthForecastTS,
  executeScenarioSimulateTS,
  executeNetWorthTS,
  executePortfolioMetricsTS,
  executeRecurringPredictionTS,
  executeRiskAllocationTS,
  executeTaxRegimesTS,
} from "@/lib/engine/embeddedEngine";
import { executeFixedIncomeTS } from "@/lib/engine/fixedIncomeEngine";

const ALLOWED_CALCULATION_GET_ROUTES = new Set([
  "health",
  "validation",
  "history",
]);

const DIRECT_PYTHON_ROUTES = new Set([
  "forecast/runway",
  "analytics/anomalies",
  "analytics/recurring-predict",
]);

const PYTHON_ONLY_POST_ROUTES = new Set([
  "expenses",
  "income",
  "reconciliation",
  "investments",
  "tax",
  "wealth-modules",
]);

const EMBEDDED_FALLBACK_MODULES = [
  "BudgetEngine",
  "NetWorthEngine",
  "PortfolioEngine",
  "TaxRegimeEngine",
  "CashRunwayEngine",
  "AnomalyDetectionEngine",
  "RecurringPredictionEngine",
  "RiskAllocationEngine",
  "DebtOptimizationEngine",
  "GoalPlanningEngine",
  "FnoQuantEngine",
  "HealthScoreEngine",
  "WealthForecastEngine",
  "FixedIncomeEngine",
];

const ALLOWED_CALCULATION_POST_ROUTES = new Set([
  "expenses",
  "income",
  "budget",
  "networth",
  "investments",
  "portfolio",
  "reconciliation",
  "tax",
  "tax/regimes",
  "portfolio-risk",
  "debt",
  "goals",
  "fno",
  "health-score",
  "forecast/cashflow",
  "wealth-forecast",
  "scenario-simulate",
  "fixed-income",
  "wealth-modules",
  ...DIRECT_PYTHON_ROUTES,
]);

const DirectRunwaySchema = z.object({
  liquid_cash: z.number().finite().nonnegative().optional(),
  monthly_expenses: z.array(z.number().finite().nonnegative()).max(120).optional(),
  monthly_income: z.array(z.number().finite().nonnegative()).max(120).optional(),
  recurring_monthly_commitments: z.number().finite().nonnegative().optional(),
}).strict();

const DirectTransactionItemSchema = z.object({
  id: z.union([z.string().max(128), z.number()]).optional(),
  title: z.string().max(300).optional(),
  amount: z.number().finite().nonnegative(),
  date: z.string().max(40).optional(),
  expense_date: z.string().max(40).optional(),
  category: z.string().max(120).optional(),
}).passthrough();

const DirectAnomaliesSchema = z.object({
  transactions: z.array(DirectTransactionItemSchema).max(500),
}).strict();

const DirectRecurringPredictSchema = z.object({
  transactions: z.array(DirectTransactionItemSchema).max(500),
  horizon_days: z.number().int().min(1).max(365).optional(),
  reference_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
}).strict();

const DIRECT_ROUTE_SCHEMAS: Record<string, z.ZodSchema<Record<string, unknown>>> = {
  "forecast/runway": DirectRunwaySchema as unknown as z.ZodSchema<Record<string, unknown>>,
  "analytics/anomalies": DirectAnomaliesSchema as unknown as z.ZodSchema<Record<string, unknown>>,
  "analytics/recurring-predict": DirectRecurringPredictSchema as unknown as z.ZodSchema<Record<string, unknown>>,
};

function resolvePythonCalculationPath(subPath: string, queryString = ""): string {
  if (DIRECT_PYTHON_ROUTES.has(subPath)) {
    return `/api/py/${subPath}${queryString}`;
  }
  return `/api/py/calculations/${subPath}${queryString}`;
}

function executeEmbeddedFallback(subPath: string, body: Record<string, unknown>): unknown | null {
  switch (subPath) {
    case "networth":
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      return executeNetWorthTS(body as any);
    case "tax/regimes":
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      return executeTaxRegimesTS(body as any);
    case "forecast/runway":
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      return executeCashRunwayTS(body as any);
    case "analytics/anomalies":
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      return executeAnomalyDetectionTS(body as any);
    case "analytics/recurring-predict":
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      return executeRecurringPredictionTS(body as any);
    case "budget":
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      return executeBudgetAnalysisTS(body as any);
    case "portfolio":
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      return executePortfolioMetricsTS(body as any);
    case "portfolio-risk":
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      return executeRiskAllocationTS(body as any);
    case "debt":
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      return executeDebtOptimizationTS(body as any);
    case "goals":
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      return executeGoalPlanningTS(body as any);
    case "fno":
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      return executeFnoQuantTS(body as any);
    case "health-score":
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      return executeHealthScoreFallbackTS(body as any);
    case "forecast/cashflow":
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      return executeCashflow306090TS(body as any);
    case "wealth-forecast":
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      return executeWealthForecastTS(body as any);
    case "scenario-simulate":
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      return executeScenarioSimulateTS(body as any);
    case "fixed-income":
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      return executeFixedIncomeTS(body as any);
    default:
      return null;
  }
}

function validateCalcSubPath(segments: string[] | undefined): string | null {
  if (!segments || segments.length === 0) return "";
  for (const seg of segments) {
    if (!seg || seg === "." || seg === ".." || !/^[a-zA-Z0-9_-]+$/.test(seg)) {
      return null;
    }
  }
  return segments.join("/");
}

function getInternalServiceKey(): string {
  const key = (process.env.INTERNAL_SERVICE_KEY || "").trim();
  if (key && isProductionOrPreviewEnv() && isPlaceholderSecret(key)) return "";
  return key;
}

function getAdminApiKey(): string {
  const key = (process.env.ADMIN_API_KEY || "").trim();
  if (key && isProductionOrPreviewEnv() && isPlaceholderSecret(key)) return "";
  return key;
}

function isDeveloperOrAdmin(req: NextRequest, userId: string): boolean {
  const adminKey = getAdminApiKey();
  const headerKey =
    req.headers.get("x-admin-key") ||
    req.headers.get("authorization")?.replace(/^Bearer\s+/i, "");

  if (adminKey && headerKey && constantTimeCompare(headerKey.trim(), adminKey)) {
    return true;
  }

  const adminUserId = process.env.ADMIN_USER_ID?.trim();
  if (adminUserId && constantTimeCompare(userId, adminUserId)) {
    return true;
  }

  return false;
}

function formatEngineResponse(data: Record<string, unknown> | null | undefined) {
  const isWrapped = data && typeof data === "object" && data.data && typeof data.data === "object";
  const unwrapped = isWrapped ? (data!.data as Record<string, unknown>) : (data || {});
  const meta = data?.metadata as Record<string, unknown> | undefined;
  const fallbackTimestamp = new Date().toISOString();
  const resolvedProvenance =
    typeof data?.engine_provenance === "string"
      ? data.engine_provenance
      : typeof data?._engine === "string"
        ? data._engine
        : typeof meta?.authoritative_engine === "string"
          ? meta.authoritative_engine
          : "python_afce";
  const calcTimestamp =
    typeof meta?.timestamp === "string"
      ? meta.timestamp
      : typeof data?.calculated_at === "string"
        ? data.calculated_at
        : fallbackTimestamp;
  const currency =
    typeof meta?.currency === "string"
      ? meta.currency
      : typeof unwrapped?.currency === "string"
        ? unwrapped.currency
        : "INR";
  const formulaVersion =
    typeof meta?.formula_version === "string" ? meta.formula_version : "1.0.0";
  const sourceTimestamp =
    typeof meta?.source_timestamp === "string"
      ? meta.source_timestamp
      : typeof meta?.market_data_timestamp === "string"
        ? meta.market_data_timestamp
        : calcTimestamp;
  const provenancePayload =
    meta && typeof meta === "object" && meta.provenance && typeof meta.provenance === "object"
      ? (meta.provenance as Record<string, unknown>)
      : {
          calculation_id: typeof meta?.calculation_id === "string" ? meta.calculation_id : `ts_${Date.now().toString(36)}`,
          formula_version: formulaVersion,
          authoritative_engine: resolvedProvenance,
          currency,
          rounding_policy: typeof meta?.rounding_policy === "string" ? meta.rounding_policy : "ROUND_HALF_UP",
          calculated_at: calcTimestamp,
          source_timestamp: sourceTimestamp,
          inputs: (meta?.explanation as Record<string, unknown> | undefined)?.inputs_summary ?? {},
          explanation: meta?.explanation ?? {
            formula_version: formulaVersion,
            rounding_policy: "ROUND_HALF_UP",
            currency,
            calculated_at: calcTimestamp,
            source_timestamp: sourceTimestamp,
          },
        };
  return {
    success: true,
    ...(data || {}),
    ...(isWrapped ? (data!.data as Record<string, unknown>) : {}),
    contract_version:
      typeof meta?.contract_version === "string" ? meta.contract_version : "2.0.0",
    authoritative_engine:
      typeof meta?.authoritative_engine === "string"
        ? meta.authoritative_engine
        : resolvedProvenance,
    calculation_timestamp: calcTimestamp,
    provenance: provenancePayload,
    ...(meta && typeof meta === "object"
      ? {
          calculation_id: meta.calculation_id,
          execution_time_ms: meta.execution_time_ms,
          calculation_version: meta.version,
          formula_version: formulaVersion,
          currency,
          rounding_policy: typeof meta.rounding_policy === "string" ? meta.rounding_policy : "ROUND_HALF_UP",
          source_timestamp: sourceTimestamp,
          explanation: meta.explanation,
          ...(typeof meta.valuation_date === "string" ? { valuation_date: meta.valuation_date } : {}),
          ...(typeof meta.market_data_timestamp === "string"
            ? { market_data_timestamp: meta.market_data_timestamp }
            : {}),
        }
      : {}),
  };
}

export async function GET(
  req: NextRequest,
  context: { params: Promise<{ path: string[] }> }
) {
  const requestId = extractRequestId(req);
  const { user, userId, error: authError } = await getAuthenticatedUser(req);
  if (!user || !userId) {
    return apiUnauthorized(authError || "Unauthorized", req);
  }

  const rl = await rateLimit(`calc_get:${userId}`, 90, 60);
  if (!rl.success) {
    return apiRateLimited("Rate limit exceeded. Please try again shortly.", req);
  }

  const { path } = await context.params;
  const subPath = validateCalcSubPath(path);
  if (subPath === null) {
    return apiError("Invalid calculation path.", "BAD_REQUEST", 400, undefined, req);
  }
  if (!ALLOWED_CALCULATION_GET_ROUTES.has(subPath)) {
    return apiForbidden("Calculation endpoint is not permitted.", req);
  }
  const { search } = new URL(req.url);

  // 1. Restrict global calculation metrics to authorized developer/admin access
  if (subPath === "validation") {
    if (!isDeveloperOrAdmin(req, userId)) {
      return apiForbidden("Access denied. Global calculation metrics are restricted to developer/admin access.", req);
    }
  }

  // 2. Restrict calculation history & GET queries strictly to the authenticated user unless developer/admin
  const isAdminCaller = isDeveloperOrAdmin(req, userId);
  let effectiveSearch = search;
  const sp = new URLSearchParams(search);
  if (!(subPath === "history" && isAdminCaller)) {
    sp.delete("user_id");
    if (subPath === "history") {
      sp.set("user_id", userId);
    }
    const qs = sp.toString();
    effectiveSearch = qs ? `?${qs}` : "";
  }

  const internalKey = getInternalServiceKey();
  const delegationToken = createServiceDelegationToken(userId);
  const adminKey = isAdminCaller ? getAdminApiKey() : "";

  const baseUrl = getPythonServiceUrl();
  const targetPath = resolvePythonCalculationPath(subPath, effectiveSearch);

  if (subPath === "health") {
    const readiness = await checkPythonServiceReadiness(baseUrl, {
      timeoutMs: DEFAULT_PYTHON_HEALTH_TIMEOUT_MS,
      healthPath: targetPath,
      headers: {
        "X-Request-Id": requestId,
        "X-User-Id": userId,
        ...(internalKey ? { "X-Internal-Service-Key": internalKey } : {}),
        ...(delegationToken ? { "X-Service-Delegation-Token": delegationToken } : {}),
        ...(adminKey ? { "X-Admin-Key": adminKey } : {}),
      },
    });

    const isProd = isProductionOrPreviewEnv() || process.env.NODE_ENV === "production";
    const pythonPayload = readiness.payload || {};

    if (readiness.healthy) {
      const provenance =
        typeof pythonPayload.engine_provenance === "string"
          ? pythonPayload.engine_provenance
          : readiness.engineProvenance || "python_fastapi_afce";
      return NextResponse.json(
        formatEngineResponse({
          ...pythonPayload,
          status: "healthy",
          configured: readiness.configured,
          reachable: readiness.reachable,
          healthy: readiness.healthy,
          ready: readiness.ready,
          python_status: readiness.status,
          fallback_active: false,
          python_engine: {
            status: readiness.status,
            configured: readiness.configured,
            reachable: readiness.reachable,
            healthy: readiness.healthy,
            ready: readiness.ready,
            engine_provenance: provenance,
            latency_ms: readiness.latencyMs,
            consecutive_failures: readiness.consecutiveFailures,
          },
          _engine: typeof pythonPayload._engine === "string" ? pythonPayload._engine : provenance,
          engine_provenance: provenance,
        }),
        { headers: { "X-Request-Id": requestId } }
      );
    }

    logger.warn("Calculation engine health degraded or unreachable, reporting fallback readiness", "CalculationEngineBridge", {
      subPath,
      userId,
      status: readiness.status,
      configured: readiness.configured,
      reachable: readiness.reachable,
      consecutiveFailures: readiness.consecutiveFailures,
      error: readiness.error,
    });

    return NextResponse.json(
      {
        success: true,
        status: readiness.status === "unconfigured" ? "unconfigured" : "degraded",
        configured: readiness.configured,
        reachable: readiness.reachable,
        healthy: false,
        ready: false,
        python_status: readiness.status,
        fallback_active: true,
        python_engine: {
          status: readiness.status,
          configured: readiness.configured,
          reachable: readiness.reachable,
          healthy: false,
          ready: false,
          engine_provenance: readiness.engineProvenance,
          latency_ms: readiness.latencyMs,
          consecutive_failures: readiness.consecutiveFailures,
          ...(!isProd && readiness.error ? { error: readiness.error } : {}),
        },
        engine: "ArthaX Financial Calculation Engine (AFCE - TypeScript Embedded Fallback)",
        version: "2.0.0",
        precision_engine: "TypeScript Integer-Paise Precision",
        active_modules: EMBEDDED_FALLBACK_MODULES,
        python_only_routes: Array.from(PYTHON_ONLY_POST_ROUTES),
        _engine: "ts_embedded_fallback",
        engine_provenance: "ts_embedded_fallback",
      },
      { headers: { "X-Request-Id": requestId } }
    );
  }

  const pyResult = await callPythonCalculationService({
    baseUrl,
    path: targetPath,
    method: "GET",
    timeoutMs: 10000,
    maxRetries: 1,
    headers: {
      "X-Request-Id": requestId,
      ...(subPath === "history" && isAdminCaller ? {} : { "X-User-Id": userId }),
      ...(internalKey ? { "X-Internal-Service-Key": internalKey } : {}),
      ...(delegationToken ? { "X-Service-Delegation-Token": delegationToken } : {}),
      ...(adminKey ? { "X-Admin-Key": adminKey } : {}),
    },
  });

  if (!pyResult.ok || !pyResult.data) {
    if (pyResult.status < 500 && !pyResult.retryableFailure) {
      const isProd = isProductionOrPreviewEnv() || process.env.NODE_ENV === "production";
      const errDetail = isProd ? "Calculation engine error" : pyResult.error || "Calculation engine error";
      return NextResponse.json(
        { success: false, error: errDetail, status: pyResult.status },
        { status: pyResult.status, headers: { "X-Request-Id": requestId } }
      );
    }

    logger.warn("Calculation engine bridge error (GET)", "CalculationEngineBridge", {
      subPath,
      userId,
      status: pyResult.status,
      attempts: pyResult.attempts,
      error: pyResult.error,
    });

    return apiError(
      "Calculation engine is temporarily unavailable. Please try again shortly.",
      "SERVICE_UNAVAILABLE",
      503,
      undefined,
      req
    );
  }

  const provenance =
    typeof pyResult.data.engine_provenance === "string"
      ? pyResult.data.engine_provenance
      : pyResult.engineProvenance;
  return NextResponse.json(
    formatEngineResponse({
      ...pyResult.data,
      _engine: typeof pyResult.data._engine === "string" ? pyResult.data._engine : provenance,
      engine_provenance: provenance,
    }),
    { headers: { "X-Request-Id": requestId } }
  );
}

export async function POST(
  req: NextRequest,
  context: { params: Promise<{ path: string[] }> }
) {
  const requestId = extractRequestId(req);
  const { user, userId, error: authError } = await getAuthenticatedUser(req);
  if (!user || !userId) {
    return apiUnauthorized(authError || "Unauthorized", req);
  }

  const csrfError = verifyMutationCsrfOrigin(req, userId);
  if (csrfError) {
    return csrfError;
  }

  const rl = await rateLimit(`calc_post:${userId}`, 60, 60, { failClosed: true });
  if (!rl.success) {
    return apiRateLimitFailure(rl, "Rate limit exceeded. Please try again shortly.", req);
  }

  const { path } = await context.params;
  const subPath = validateCalcSubPath(path);
  if (subPath === null) {
    return apiError("Invalid calculation path.", "BAD_REQUEST", 400, undefined, req);
  }
  if (!ALLOWED_CALCULATION_POST_ROUTES.has(subPath)) {
    return apiForbidden("Calculation endpoint is not permitted.", req);
  }

  const { errorResponse: mediaTypeError } = validateMutationContentType(req);
  if (mediaTypeError) {
    return mediaTypeError;
  }

  const baseUrl = getPythonServiceUrl();
  const targetPath = resolvePythonCalculationPath(subPath);

  let body: Record<string, unknown> = {};
  try {
    const contentLen = parseInt(req.headers.get("content-length") || "0", 10);
    if (Number.isFinite(contentLen) && contentLen > 2 * 1024 * 1024) {
      return apiError("Payload too large. Maximum size is 2MB.", "BAD_REQUEST", 413, undefined, req);
    }
    const rawText = await req.text();
    if (Buffer.byteLength(rawText, "utf8") > 2 * 1024 * 1024) {
      return apiError("Payload too large. Maximum size is 2MB.", "BAD_REQUEST", 413, undefined, req);
    }
    if (rawText.trim()) {
      const parsed = JSON.parse(rawText);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        return apiError("Request body must be a JSON object.", "BAD_REQUEST", 400, undefined, req);
      }
      body = parsed as Record<string, unknown>;
    }
  } catch {
    return apiError("Malformed JSON request body.", "BAD_REQUEST", 400, undefined, req);
  }

  const directSchema = DIRECT_ROUTE_SCHEMAS[subPath];
  if (directSchema) {
    const parsedDirect = directSchema.safeParse(body);
    if (!parsedDirect.success) {
      return apiValidationError(parsedDirect.error.format(), "Invalid calculation payload.", req);
    }
    body = parsedDirect.data;
  }

  // Securely enforce authenticated user_id
  body.user_id = userId;

  const internalKey = getInternalServiceKey();
  const delegationToken = createServiceDelegationToken(userId);

  const isFallbackCapable = !PYTHON_ONLY_POST_ROUTES.has(subPath);
  const calcStart = Date.now();
  const pyResult = await callPythonCalculationService({
    baseUrl,
    path: targetPath,
    method: "POST",
    body,
    timeoutMs: isFallbackCapable ? DEFAULT_PYTHON_REQUEST_TIMEOUT_MS : 5000,
    maxRetries: 1,
    headers: {
      "X-Request-Id": requestId,
      "X-User-Id": userId,
      ...(internalKey ? { "X-Internal-Service-Key": internalKey } : {}),
      ...(delegationToken ? { "X-Service-Delegation-Token": delegationToken } : {}),
    },
  });

  if (pyResult.ok && pyResult.data) {
    recordCalculationTelemetry({
      outcome: "python_ok",
      durationMs: pyResult.latencyMs || Date.now() - calcStart,
    });
    emitDurableCalculationTelemetry("python_ok");
    const provenance =
      typeof pyResult.data.engine_provenance === "string"
        ? pyResult.data.engine_provenance
        : pyResult.engineProvenance;
    const formatted = formatEngineResponse({
      ...pyResult.data,
      _engine: typeof pyResult.data._engine === "string" ? pyResult.data._engine : provenance,
      engine_provenance: provenance,
    });
    if (subPath === "forecast/cashflow") {
      const f = formatted as Record<string, unknown>;
      await syncCashflowShortageNotifications({
        userId,
        horizons: Array.isArray(f.horizons) ? (f.horizons as Array<{ horizon_days?: number; projected_cash_balance?: number; status?: string }>) : [],
        shortfallWarnings: Array.isArray(f.shortfall_warnings) ? (f.shortfall_warnings as string[]) : [],
        currency: typeof f.currency === "string" ? f.currency : "INR",
      }).catch(() => {});
    }
    return NextResponse.json(
      formatted,
      { headers: { "X-Request-Id": requestId } }
    );
  }

  // Non-retryable 4xx (e.g. 401/403/422) must never be masked by the TS fallback engine.
  if (pyResult.status < 500 && !pyResult.retryableFailure) {
    recordCalculationTelemetry({
      outcome: "python_error_4xx",
      durationMs: pyResult.latencyMs || Date.now() - calcStart,
    });
    emitDurableCalculationTelemetry("python_error_4xx");
    const isProd = isProductionOrPreviewEnv() || process.env.NODE_ENV === "production";
    const errDetail = isProd
      ? "Calculation engine execution error"
      : pyResult.error || "Calculation engine execution error";
    return NextResponse.json(
      { success: false, error: errDetail, status: pyResult.status },
      { status: pyResult.status, headers: { "X-Request-Id": requestId } }
    );
  }

  // Python-only routes have no embedded TypeScript equivalent; fail cleanly with 503.
  if (PYTHON_ONLY_POST_ROUTES.has(subPath)) {
    recordCalculationTelemetry({
      outcome: "failed_503",
      durationMs: pyResult.latencyMs || Date.now() - calcStart,
    });
    emitDurableCalculationTelemetry("failed_503");
    logger.warn("Python-only calculation route unavailable (no TS fallback)", "CalculationEngineBridge", {
      subPath,
      pythonOnly: true,
      status: pyResult.status,
      attempts: pyResult.attempts,
      latencyMs: pyResult.latencyMs,
      userId,
      error: pyResult.error,
    });
    return apiError(
      "Calculation engine is temporarily unavailable. Please try again shortly.",
      "SERVICE_UNAVAILABLE",
      503,
      undefined,
      req
    );
  }

  try {
    const fallbackResult = executeEmbeddedFallback(subPath, body);
    if (fallbackResult !== null) {
      recordCalculationTelemetry({
        outcome: "ts_fallback",
        durationMs: Date.now() - calcStart,
      });
      emitDurableCalculationTelemetry("ts_fallback");
      logger.warn("Python engine unavailable or degraded, serving embedded TS fallback", "CalculationEngineBridge", {
        subPath,
        status: pyResult.status,
        attempts: pyResult.attempts,
        latencyMs: pyResult.latencyMs,
        userId,
        error: pyResult.error,
      });
      const formattedFallback = formatEngineResponse({
        success: true,
        result: fallbackResult,
        ...(typeof fallbackResult === "object" && fallbackResult !== null ? fallbackResult : {}),
        _engine: "ts_embedded_fallback",
        engine_provenance: "ts_embedded_fallback",
      });
      if (subPath === "forecast/cashflow") {
        const f = formattedFallback as Record<string, unknown>;
        await syncCashflowShortageNotifications({
          userId,
          horizons: Array.isArray(f.horizons) ? (f.horizons as Array<{ horizon_days?: number; projected_cash_balance?: number; status?: string }>) : [],
          shortfallWarnings: Array.isArray(f.shortfall_warnings) ? (f.shortfall_warnings as string[]) : [],
          currency: typeof f.currency === "string" ? f.currency : "INR",
        }).catch(() => {});
      }
      return NextResponse.json(
        formattedFallback,
        { headers: { "X-Request-Id": requestId } }
      );
    }
  } catch (fallbackErr: unknown) {
    logger.warn("Embedded TS fallback execution failed", "CalculationEngineBridge", {
      subPath,
      userId,
      error: fallbackErr instanceof Error ? fallbackErr.message : String(fallbackErr),
    });
    return apiValidationError(undefined, "Invalid calculation payload.", req);
  }

  recordCalculationTelemetry({
    outcome: "failed_503",
    durationMs: Date.now() - calcStart,
  });
  emitDurableCalculationTelemetry("failed_503");

  return apiError(
    "Calculation engine is temporarily unavailable. Please try again shortly.",
    "SERVICE_UNAVAILABLE",
    503,
    undefined,
    req
  );
}
