import crypto from "node:crypto";
import { createServiceDelegationToken, isPlaceholderSecret, isProductionOrPreviewEnv } from "@/utils/crypto";
import { logger } from "@/utils/logger";
import {
  callPythonCalculationService,
  DEFAULT_PYTHON_REQUEST_TIMEOUT_MS,
  getPythonProtectionBypassHeaders,
  getPythonServiceUrl,
  getVercelPythonFallbackUrl,
} from "@/utils/pythonService";

export interface PythonAfceCallResult<T = Record<string, unknown>> {
  ok: boolean;
  status: number;
  data?: T;
  error?: string;
  code?: "SERVICE_UNAVAILABLE" | "VALIDATION_ERROR" | "PYTHON_ERROR";
  engineProvenance: string;
  latencyMs: number;
}

export function getInternalServiceKey(): string {
  const key = (process.env.INTERNAL_SERVICE_KEY || "").trim();
  if (key && isProductionOrPreviewEnv() && isPlaceholderSecret(key)) return "";
  return key;
}

export function getAdminApiKey(): string {
  const key = (process.env.ADMIN_API_KEY || "").trim();
  if (key && isProductionOrPreviewEnv() && isPlaceholderSecret(key)) return "";
  return key;
}

/**
 * Unwraps the envelope returned by Python AFCE FastAPI BaseCalculator (`{ success, data, metadata }`)
 * or raw dictionary responses cleanly.
 */
export function unwrapPythonAfceData<T = Record<string, unknown>>(payload: Record<string, unknown> | null | undefined): T {
  if (!payload || typeof payload !== "object") {
    return {} as T;
  }
  if (payload.data && typeof payload.data === "object" && !Array.isArray(payload.data)) {
    return payload.data as T;
  }
  return payload as T;
}

/**
 * Invokes the authoritative Python AFCE FastAPI service for backend modules, API routes, and MCP tools.
 * Never falls back to an independent TypeScript calculation implementation when Python is unavailable.
 */
export async function invokePythonAfce<T = Record<string, unknown>>(params: {
  path: string;
  userId?: string;
  method?: "GET" | "POST";
  body?: Record<string, unknown>;
  timeoutMs?: number;
  maxRetries?: number;
  requestId?: string;
}): Promise<PythonAfceCallResult<T>> {
  const method = params.method ?? "POST";
  const cleanPath = params.path.startsWith("/") ? params.path : `/${params.path}`;
  const baseUrl = getPythonServiceUrl();
  const requestId = params.requestId || `afce_${crypto.randomBytes(6).toString("hex")}`;
  const internalKey = getInternalServiceKey();
  const delegationToken = params.userId ? createServiceDelegationToken(params.userId) : null;

  if (isProductionOrPreviewEnv() && (!internalKey || (params.userId && !delegationToken))) {
    logger.error("Python AFCE missing internal service or delegation credentials in production/preview", "PythonAfceClient", undefined, {
      path: cleanPath,
      requestId,
      hasInternalKey: Boolean(internalKey),
      hasDelegationToken: Boolean(delegationToken),
    });
    return {
      ok: false,
      status: 503,
      code: "SERVICE_UNAVAILABLE",
      error: "Python AFCE internal service authentication credentials are not configured.",
      engineProvenance: "unavailable",
      latencyMs: 0,
    };
  }

  const headers: Record<string, string> = {
    "X-Request-Id": requestId,
    ...(params.userId ? { "X-User-Id": params.userId } : {}),
    ...(internalKey ? { "X-Internal-Service-Key": internalKey } : {}),
    ...(delegationToken ? { "X-Service-Delegation-Token": delegationToken } : {}),
  };

  const payloadBody =
    method === "POST"
      ? {
          ...(params.body || {}),
          ...(params.userId ? { user_id: params.userId } : {}),
        }
      : undefined;

  let pyRes = await callPythonCalculationService({
    baseUrl,
    path: cleanPath,
    method,
    body: payloadBody,
    timeoutMs: params.timeoutMs ?? Math.max(DEFAULT_PYTHON_REQUEST_TIMEOUT_MS, 4000),
    maxRetries: params.maxRetries ?? 1,
    headers,
  });

  const vercelFallbackUrl =
    typeof getVercelPythonFallbackUrl === "function" ? getVercelPythonFallbackUrl(baseUrl) : null;
  if (!pyRes.ok && (pyRes.status >= 500 || pyRes.retryableFailure) && vercelFallbackUrl) {
    // Mint a fresh single-use jti delegation token for the failover hop to avoid replay collision.
    const fallbackDelegationToken = params.userId ? createServiceDelegationToken(params.userId) : null;
    const fallbackHeaders: Record<string, string> = {
      ...getPythonProtectionBypassHeaders(),
      "X-Request-Id": requestId,
      ...(params.userId ? { "X-User-Id": params.userId } : {}),
      ...(internalKey ? { "X-Internal-Service-Key": internalKey } : {}),
      ...(fallbackDelegationToken ? { "X-Service-Delegation-Token": fallbackDelegationToken } : {}),
    };
    const fallbackRes = await callPythonCalculationService({
      baseUrl: vercelFallbackUrl,
      path: cleanPath,
      method,
      body: payloadBody,
      timeoutMs: params.timeoutMs ?? Math.max(DEFAULT_PYTHON_REQUEST_TIMEOUT_MS, 4000),
      maxRetries: 0,
      headers: fallbackHeaders,
    });
    if (fallbackRes.ok || fallbackRes.status < 500) {
      pyRes = fallbackRes;
    }
  }

  if (pyRes.ok && pyRes.data && pyRes.data.success !== false) {
    const provenance =
      typeof pyRes.data.engine_provenance === "string"
        ? pyRes.data.engine_provenance
        : pyRes.engineProvenance || "python_fastapi_afce";
    return {
      ok: true,
      status: 200,
      data: pyRes.data as T,
      engineProvenance: provenance,
      latencyMs: pyRes.latencyMs,
    };
  }

  if (pyRes.status < 500 && !pyRes.retryableFailure) {
    return {
      ok: false,
      status: pyRes.status,
      code: "VALIDATION_ERROR",
      error: pyRes.error || "Python AFCE rejected calculation input.",
      engineProvenance: "python_fastapi_afce",
      latencyMs: pyRes.latencyMs,
    };
  }

  return {
    ok: false,
    status: 503,
    code: "SERVICE_UNAVAILABLE",
    error: pyRes.error || "Python AFCE calculation service is temporarily unavailable.",
    engineProvenance: "unavailable",
    latencyMs: pyRes.latencyMs,
  };
}
