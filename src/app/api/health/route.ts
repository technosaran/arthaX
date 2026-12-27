import { NextResponse } from "next/server";
import { supabaseAdmin } from "@/utils/supabase/admin";
import { isRedisConfigured, redis } from "@/utils/redis";
import { apiRateLimited, extractRequestId } from "@/utils/apiResponse";
import { checkPythonServiceReadiness, getPythonServiceUrl } from "@/utils/pythonService";
import { rateLimit } from "@/utils/rateLimit";
import { constantTimeCompare, isPlaceholderSecret, isProductionOrPreviewEnv } from "@/utils/crypto";
import { logger } from "@/utils/logger";
import { getOperationalTelemetrySnapshot, evaluateOperationalAlerts } from "@/utils/telemetry";
import { getDurableOperationalTelemetrySnapshot } from "@/lib/backend/durableTelemetry";
import { getClientIp } from "@/lib/backend/requestIp";

export const dynamic = "force-dynamic";

type HealthAccessLevel = "public" | "cron" | "internal_service" | "admin";

/**
 * Resolves caller privilege strictly by credential type:
 * - ADMIN_API_KEY -> full administrative health diagnostics
 * - INTERNAL_SERVICE_KEY -> internal service connectivity & latency diagnostics
 * - CRON_SECRET -> cron readiness signal only (never elevates to admin/internal details)
 */
function resolveHealthAccessLevel(req: Request): HealthAccessLevel {
  const isProd = isProductionOrPreviewEnv();
  const adminKey = (process.env.ADMIN_API_KEY || "").trim();
  const internalKey = (process.env.INTERNAL_SERVICE_KEY || "").trim();
  const cronSecret = (process.env.CRON_SECRET || "").trim();

  const xAdminKey = (req.headers.get("x-admin-key") || "").trim();
  const xInternalKey = (req.headers.get("x-internal-service-key") || "").trim();
  const xCronSecret = (req.headers.get("x-cron-secret") || "").trim();
  const bearerToken = (req.headers.get("authorization") || "").replace(/^Bearer\s+/i, "").trim();

  if (
    adminKey &&
    (!isProd || !isPlaceholderSecret(adminKey)) &&
    ((xAdminKey && constantTimeCompare(xAdminKey, adminKey)) || (bearerToken && constantTimeCompare(bearerToken, adminKey)))
  ) {
    return "admin";
  }

  if (
    internalKey &&
    (!isProd || !isPlaceholderSecret(internalKey)) &&
    xInternalKey &&
    constantTimeCompare(xInternalKey, internalKey)
  ) {
    return "internal_service";
  }

  if (
    cronSecret &&
    (!isProd || !isPlaceholderSecret(cronSecret)) &&
    ((xCronSecret && constantTimeCompare(xCronSecret, cronSecret)) || (bearerToken && constantTimeCompare(bearerToken, cronSecret)))
  ) {
    return "cron";
  }

  return "public";
}

const CRITICAL_SERVICES = ["database", "calculationEngine"] as const;
const OPTIONAL_SERVICES = ["redis", "telegram", "geminiAi"] as const;

export async function GET(req: Request) {
  const startTime = Date.now();
  const requestId = extractRequestId(req);
  const clientIp = getClientIp(req);
  const rl = await rateLimit(`health:${clientIp}`, 60, 60);
  if (!rl.success) {
    return apiRateLimited("Rate limit exceeded", req);
  }

  const accessLevel = resolveHealthAccessLevel(req);
  if (accessLevel === "public") {
    return NextResponse.json(
      {
        success: true,
        status: "ok",
        timestamp: new Date().toISOString(),
        version: "2.0.0",
        requestId,
      },
      {
        status: 200,
        headers: {
          "X-Request-Id": requestId,
          "Cache-Control": "no-store, max-age=0",
        },
      }
    );
  }

  const canViewLatency = accessLevel === "admin" || accessLevel === "internal_service";
  const canViewAdminIntegrations = accessLevel === "admin";
  const checks: Record<
    string,
    {
      status: "healthy" | "unhealthy" | "disabled" | "degraded" | "unreachable" | "unconfigured";
      configured?: boolean;
      reachable?: boolean;
      ready?: boolean;
      latencyMs?: number;
      consecutiveFailures?: number;
      engineProvenance?: string;
      runtime?: string;
      ocrAvailable?: boolean;
      error?: string;
    }
  > = {};

  const pyUrl = getPythonServiceUrl();

  // Run DB, optional Redis, optional Outbox queue depth, optional durable Redis telemetry, and Calculation Engine readiness checks concurrently
  const [dbResult, redisResult, outboxQueueResult, durableTelemetryResult, calcReadiness] = await Promise.all([
    (async () => {
      try {
        const dbStart = Date.now();
        const { error } = await supabaseAdmin.from("user_settings").select("id").limit(1);
        const dbLatency = Date.now() - dbStart;
        if (error) {
          logger.warn("Database health check failed", "HealthCheck", { requestId, error: error.message });
          return {
            status: "unhealthy" as const,
            ...(canViewLatency ? { latencyMs: dbLatency } : {}),
            error: "Database check failed",
          };
        }
        return { status: "healthy" as const, ...(canViewLatency ? { latencyMs: dbLatency } : {}) };
      } catch (err: unknown) {
        logger.error("Database health check exception", "HealthCheck", err);
        return {
          status: "unhealthy" as const,
          error: "Database connection failed",
        };
      }
    })(),
    (async () => {
      if (!canViewAdminIntegrations && !(isRedisConfigured && redis)) return null;
      if (isRedisConfigured && redis) {
        try {
          const redisStart = Date.now();
          await redis.ping();
          const redisLatency = Date.now() - redisStart;
          return { status: "healthy" as const, latencyMs: redisLatency };
        } catch (err: unknown) {
          logger.warn("Redis health check failed", "HealthCheck", { requestId, error: String(err) });
          return {
            status: "unhealthy" as const,
            error: "Redis ping failed",
          };
        }
      }
      return { status: "disabled" as const };
    })(),
    (async () => {
      if (!canViewAdminIntegrations) return null;
      try {
        const { data: rows, error } = await supabaseAdmin
          .from("job_outbox")
          .select("status")
          .limit(1000);
        if (error || !Array.isArray(rows)) {
          return { unavailable: true };
        }
        let queued = 0;
        let processing = 0;
        let deadLetter = 0;
        let completed = 0;
        for (const row of rows as Array<{ status?: unknown }>) {
          const st = String(row.status || "").toUpperCase();
          if (st === "QUEUED" || st === "RETRY_SCHEDULED") queued += 1;
          else if (st === "PROCESSING") processing += 1;
          else if (st === "DEAD_LETTER" || st === "FAILED") deadLetter += 1;
          else if (st === "COMPLETED") completed += 1;
        }
        return {
          queued,
          processing,
          deadLetter,
          completed,
          sampledRows: rows.length,
        };
      } catch {
        return { unavailable: true };
      }
    })(),
    (async () => {
      if (!canViewAdminIntegrations) return null;
      return getDurableOperationalTelemetrySnapshot();
    })(),
    checkPythonServiceReadiness(pyUrl, {
      timeoutMs: /^https?:\/\/(?:127\.0\.0\.1|localhost)\b/i.test(pyUrl) ? 2500 : 5000,
      skipCircuitBreaker: true,
    }),
  ]);

  checks.database = dbResult;
  if (canViewAdminIntegrations && redisResult) {
    checks.redis = redisResult;
    checks.telegram = {
      status: process.env.TELEGRAM_BOT_TOKEN ? "healthy" : "disabled",
    };
    checks.geminiAi = {
      status: process.env.GEMINI_API_KEY ? "healthy" : "disabled",
    };
  }
  checks.calculationEngine = {
    status: calcReadiness.status,
    configured: calcReadiness.configured,
    reachable: calcReadiness.reachable,
    ready: calcReadiness.ready,
    ...(canViewLatency
      ? {
          latencyMs: calcReadiness.latencyMs,
          consecutiveFailures: calcReadiness.consecutiveFailures,
          ...(calcReadiness.engineProvenance ? { engineProvenance: calcReadiness.engineProvenance } : {}),
          ...(typeof calcReadiness.payload?.runtime === "string" ? { runtime: calcReadiness.payload.runtime } : {}),
          ...(typeof calcReadiness.payload?.ocr_available === "boolean"
            ? { ocrAvailable: calcReadiness.payload.ocr_available }
            : {}),
          ...(calcReadiness.error ? { error: calcReadiness.error } : {}),
        }
      : {}),
  };

  const isDbHealthy = checks.database.status === "healthy";
  const isCalcHealthy =
    checks.calculationEngine.status === "healthy" && checks.calculationEngine.ready === true;
  const hasCriticalFailure = !isDbHealthy || !isCalcHealthy;
  const hasOptionalOutage = redisResult?.status === "unhealthy";
  const overallSuccess = !hasCriticalFailure;
  const overallStatus = !isDbHealthy
    ? "unhealthy"
    : hasCriticalFailure || hasOptionalOutage
      ? "degraded"
      : "ok";
  const httpStatus = hasCriticalFailure ? 503 : 200;
  const totalDuration = Date.now() - startTime;

  const operationalAlerts = canViewAdminIntegrations
    ? evaluateOperationalAlerts({
        redisUnhealthy: redisResult?.status === "unhealthy",
        pythonUnhealthy: !isCalcHealthy,
        pythonConsecutiveFailures: calcReadiness.consecutiveFailures,
      })
    : [];

  return NextResponse.json(
    {
      success: overallSuccess,
      status: overallStatus,
      timestamp: new Date().toISOString(),
      ...(canViewAdminIntegrations
        ? {
            accessLevel,
            durationMs: totalDuration,
            dependencyPolicy: {
              critical: [...CRITICAL_SERVICES],
              optional: [...OPTIONAL_SERVICES],
            },
            workerQueue: outboxQueueResult,
            telemetry: getOperationalTelemetrySnapshot(),
            durableTelemetry: durableTelemetryResult,
            operationalAlerts,
          }
        : {}),
      services: checks,
      version: "2.0.0",
      requestId,
    },
    {
      status: httpStatus,
      headers: {
        "X-Request-Id": requestId,
        "Cache-Control": "no-store, max-age=0",
      },
    }
  );
}
