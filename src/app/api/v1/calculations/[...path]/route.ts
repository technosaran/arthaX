import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { getAuthenticatedUser } from "@/utils/auth";
import { apiError, apiUnauthorized, apiForbidden, apiRateLimited, apiValidationError, extractRequestId } from "@/utils/apiResponse";
import { logger } from "@/utils/logger";
import { constantTimeCompare, createServiceDelegationToken } from "@/utils/crypto";
import { getPythonProtectionBypassHeaders, getPythonServiceUrl } from "@/utils/pythonService";
import { rateLimit } from "@/utils/rateLimit";
import { apiRateLimitFailure } from "@/lib/backend/rateLimitResponse";
import { verifyMutationCsrfOrigin, validateMutationContentType } from "@/lib/backend/requestSecurity";
import {
  executeAnomalyDetectionTS,
  executeBudgetAnalysisTS,
  executeCashRunwayTS,
  executeDebtOptimizationTS,
  executeFnoQuantTS,
  executeGoalPlanningTS,
  executeNetWorthTS,
  executePortfolioMetricsTS,
  executeRecurringPredictionTS,
  executeRiskAllocationTS,
  executeTaxRegimesTS,
} from "@/lib/engine/embeddedEngine";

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

function resolvePythonCalculationUrl(baseUrl: string, subPath: string, queryString = ""): string {
  if (DIRECT_PYTHON_ROUTES.has(subPath)) {
    return `${baseUrl}/api/py/${subPath}${queryString}`;
  }
  return `${baseUrl}/api/py/calculations/${subPath}${queryString}`;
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
  return (process.env.INTERNAL_SERVICE_KEY || "").trim();
}

function getAdminApiKey(): string {
  return (process.env.ADMIN_API_KEY || "").trim();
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
  const meta = data?.metadata as Record<string, unknown> | undefined;
  return {
    success: true,
    ...(data || {}),
    ...(isWrapped ? (data!.data as Record<string, unknown>) : {}),
    ...(meta && typeof meta === "object"
      ? {
          execution_time_ms: meta.execution_time_ms,
          calculation_version: meta.version,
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

  const csrfError = verifyMutationCsrfOrigin(req, userId);
  if (csrfError) {
    return csrfError;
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
  const delegationToken = createServiceDelegationToken(userId, internalKey);
  const adminKey = isAdminCaller ? getAdminApiKey() : "";

  const baseUrl = getPythonServiceUrl();
  const targetUrl = resolvePythonCalculationUrl(baseUrl, subPath, effectiveSearch);

  try {
    const res = await fetch(targetUrl, {
      method: "GET",
      signal: AbortSignal.timeout(10000),
      headers: {
        Accept: "application/json",
        "X-Request-Id": requestId,
        ...(subPath === "history" && isAdminCaller ? {} : { "X-User-Id": userId }),
        ...getPythonProtectionBypassHeaders(),
        ...(internalKey ? { "X-Internal-Service-Key": internalKey } : {}),
        ...(delegationToken ? { "X-Service-Delegation-Token": delegationToken } : {}),
        ...(adminKey ? { "X-Admin-Key": adminKey } : {}),
      },
    });

    if (!res.ok) {
      let errDetail = "Calculation engine error";
      if (process.env.NODE_ENV !== "production") {
        try {
          const text = await res.text();
          const json = JSON.parse(text);
          errDetail = json.detail || json.error || text;
        } catch {
          // use default
        }
      }
      return NextResponse.json(
        { success: false, error: errDetail, status: res.status },
        { status: res.status }
      );
    }

    const data = await res.json();
    return NextResponse.json(formatEngineResponse(data));
  } catch (err: unknown) {
    const errMsg = err instanceof Error ? err.message : String(err);
    logger.warn("Calculation engine bridge error (GET), evaluating embedded fallback", "CalculationEngineBridge", {
      subPath,
      userId,
      error: errMsg,
    }, err);

    if (subPath === "health") {
      return NextResponse.json({
        status: "healthy",
        engine: "ArthaX Financial Calculation Engine (AFCE - TypeScript Embedded Fallback)",
        version: "2.0.0",
        precision_engine: "TypeScript Integer-Paise Precision",
        active_modules: [
          "ExpenseEngine",
          "IncomeEngine",
          "BudgetEngine",
          "NetWorthEngine",
          "InvestmentEngine",
          "PortfolioEngine",
          "ReconciliationEngine",
          "TaxEngine",
          "RiskAllocationEngine",
          "DebtOptimizationEngine",
          "GoalPlanningEngine",
          "FnoQuantEngine",
        ],
        _engine: "ts_embedded_fallback",
      }, { headers: { "X-Request-Id": requestId } });
    }

    return apiError(
      "Calculation engine is temporarily unavailable. Please try again shortly.",
      "SERVICE_UNAVAILABLE",
      503,
      undefined,
      req
    );
  }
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
  const targetUrl = resolvePythonCalculationUrl(baseUrl, subPath);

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

  try {
    // Securely enforce authenticated user_id
    body.user_id = userId;

    const internalKey = getInternalServiceKey();
    const delegationToken = createServiceDelegationToken(userId, internalKey);

    // Fast 2500ms timeout for Python service so UI never hangs
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 2500);

    const res = await fetch(targetUrl, {
      method: "POST",
      signal: controller.signal,
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
        "X-Request-Id": requestId,
        "X-User-Id": userId,
        ...getPythonProtectionBypassHeaders(),
        ...(internalKey ? { "X-Internal-Service-Key": internalKey } : {}),
        ...(delegationToken ? { "X-Service-Delegation-Token": delegationToken } : {}),
      },
      body: JSON.stringify(body),
    });
    clearTimeout(timeoutId);

    if (!res.ok) {
      if (res.status >= 500) {
        const fallbackResult = executeEmbeddedFallback(subPath, body);
        if (fallbackResult !== null) {
          logger.warn("Python engine unavailable or unconfigured, serving embedded TS fallback", "CalculationEngineBridge", {
            subPath,
            status: res.status,
            userId,
          });
          return NextResponse.json(
            formatEngineResponse({
              success: true,
              result: fallbackResult,
              ...(typeof fallbackResult === "object" && fallbackResult !== null ? fallbackResult : {}),
              _engine: "ts_embedded_fallback",
            }),
            { headers: { "X-Request-Id": requestId } }
          );
        }
      }

      let errDetail = "Calculation engine execution error";
      if (process.env.NODE_ENV !== "production") {
        try {
          const text = await res.text();
          const json = JSON.parse(text);
          errDetail = json.detail || json.error || text;
        } catch {
          // use default
        }
      }
      return NextResponse.json(
        { success: false, error: errDetail, status: res.status },
        { status: res.status }
      );
    }

    const data = await res.json();
    return NextResponse.json(formatEngineResponse(data));
  } catch (err: unknown) {
    const errMsg = err instanceof Error ? err.message : String(err);
    logger.warn("Calculation engine bridge error (POST), activating embedded TS fallback", "CalculationEngineBridge", {
      subPath,
      userId,
      error: errMsg,
    }, err);

    const fallbackResult = executeEmbeddedFallback(subPath, body);
    if (fallbackResult !== null) {
      return NextResponse.json(
        formatEngineResponse({
          success: true,
          result: fallbackResult,
          ...(typeof fallbackResult === "object" && fallbackResult !== null ? fallbackResult : {}),
          _engine: "ts_embedded_fallback",
        }),
        { headers: { "X-Request-Id": requestId } }
      );
    }

    return apiError(
      "Calculation engine is temporarily unavailable. Please try again shortly.",
      "SERVICE_UNAVAILABLE",
      503,
      undefined,
      req
    );
  }
}
