import { NextResponse } from "next/server";
import { supabaseAdmin } from "@/utils/supabase/admin";
import { isRedisConfigured, redis } from "@/utils/redis";
import { apiRateLimited, extractRequestId } from "@/utils/apiResponse";
import { getPythonServiceUrl } from "@/utils/pythonService";
import { rateLimit } from "@/utils/rateLimit";
import { constantTimeCompare } from "@/utils/crypto";
import { logger } from "@/utils/logger";

export const dynamic = "force-dynamic";

export type HealthAccessLevel = "public" | "cron" | "internal_service" | "admin";

/**
 * Resolves caller privilege strictly by credential type:
 * - ADMIN_API_KEY -> full administrative health diagnostics
 * - INTERNAL_SERVICE_KEY -> internal service connectivity & latency diagnostics
 * - CRON_SECRET -> cron readiness signal only (never elevates to admin/internal details)
 */
export function resolveHealthAccessLevel(req: Request): HealthAccessLevel {
  const adminKey = (process.env.ADMIN_API_KEY || "").trim();
  const internalKey = (process.env.INTERNAL_SERVICE_KEY || "").trim();
  const cronSecret = (process.env.CRON_SECRET || "").trim();

  const xAdminKey = (req.headers.get("x-admin-key") || "").trim();
  const xInternalKey = (req.headers.get("x-internal-service-key") || "").trim();
  const xCronSecret = (req.headers.get("x-cron-secret") || "").trim();
  const bearerToken = (req.headers.get("authorization") || "").replace(/^Bearer\s+/i, "").trim();

  if (adminKey && ((xAdminKey && constantTimeCompare(xAdminKey, adminKey)) || (bearerToken && constantTimeCompare(bearerToken, adminKey)))) {
    return "admin";
  }

  if (internalKey && xInternalKey && constantTimeCompare(xInternalKey, internalKey)) {
    return "internal_service";
  }

  if (cronSecret && ((xCronSecret && constantTimeCompare(xCronSecret, cronSecret)) || (bearerToken && constantTimeCompare(bearerToken, cronSecret)))) {
    return "cron";
  }

  return "public";
}

export async function GET(req: Request) {
  const startTime = Date.now();
  const requestId = extractRequestId(req);
  const clientIp =
    req.headers.get("x-real-ip") ||
    req.headers.get("x-forwarded-for")?.split(",")[0]?.trim() ||
    "anonymous";
  const rl = await rateLimit(`health:${clientIp}`, 60, 60);
  if (!rl.success) {
    return apiRateLimited("Rate limit exceeded", req);
  }

  const accessLevel = resolveHealthAccessLevel(req);
  const canViewLatency = accessLevel === "admin" || accessLevel === "internal_service";
  const canViewAdminIntegrations = accessLevel === "admin";
  const checks: Record<
    string,
    { status: "healthy" | "unhealthy" | "disabled" | "configured"; latencyMs?: number; error?: string }
  > = {};

  // 1. Supabase PostgreSQL Connectivity
  try {
    const dbStart = Date.now();
    const { error } = await supabaseAdmin.from("user_settings").select("id").limit(1);
    const dbLatency = Date.now() - dbStart;
    if (error) {
      logger.warn("Database health check failed", "HealthCheck", { requestId, error: error.message });
      checks.database = {
        status: "unhealthy",
        ...(canViewLatency ? { latencyMs: dbLatency } : {}),
        error: "Database check failed",
      };
    } else {
      checks.database = { status: "healthy", ...(canViewLatency ? { latencyMs: dbLatency } : {}) };
    }
  } catch (err: unknown) {
    logger.error("Database health check exception", "HealthCheck", err);
    checks.database = {
      status: "unhealthy",
      error: "Database connection failed",
    };
  }

  // 2. Upstash Redis & Integration Configuration (strictly isolated to admin access)
  if (canViewAdminIntegrations) {
    if (isRedisConfigured && redis) {
      try {
        const redisStart = Date.now();
        await redis.ping();
        const redisLatency = Date.now() - redisStart;
        checks.redis = { status: "healthy", latencyMs: redisLatency };
      } catch (err: unknown) {
        logger.warn("Redis health check failed", "HealthCheck", { requestId, error: String(err) });
        checks.redis = {
          status: "unhealthy",
          error: "Redis ping failed",
        };
      }
    } else {
      checks.redis = { status: "disabled" };
    }

    checks.telegram = {
      status: process.env.TELEGRAM_BOT_TOKEN ? "healthy" : "disabled",
    };
    checks.geminiAi = {
      status: process.env.GEMINI_API_KEY ? "healthy" : "disabled",
    };
  }

  // 3. ArthaX Financial Calculation Engine (AFCE) Health Check
  let originFallback: string | undefined;
  try {
    originFallback = new URL(req.url).origin;
  } catch {
    originFallback = undefined;
  }
  const pyUrl = getPythonServiceUrl(originFallback);

  try {
    const calcStart = Date.now();
    const calcRes = await fetch(`${pyUrl}/api/py/calculations/health`, {
      method: "GET",
      headers: { Accept: "application/json" },
      signal: AbortSignal.timeout(2000),
    });
    const calcLatency = Date.now() - calcStart;
    if (calcRes.ok) {
      checks.calculationEngine = { status: "healthy", ...(canViewLatency ? { latencyMs: calcLatency } : {}) };
    } else {
      checks.calculationEngine = {
        status: "unhealthy",
        ...(canViewLatency ? { latencyMs: calcLatency, error: `HTTP ${calcRes.status}` } : {}),
      };
    }
  } catch {
    checks.calculationEngine = { status: "configured" };
  }

  const isAllHealthy = checks.database.status === "healthy";
  const totalDuration = Date.now() - startTime;

  return NextResponse.json(
    {
      success: isAllHealthy,
      status: isAllHealthy ? "ok" : "degraded",
      timestamp: new Date().toISOString(),
      ...(canViewAdminIntegrations ? { accessLevel, durationMs: totalDuration } : {}),
      services: checks,
      version: "2.0.0",
      requestId,
    },
    {
      status: isAllHealthy ? 200 : 503,
      headers: {
        "X-Request-Id": requestId,
        "Cache-Control": "no-store, max-age=0",
      },
    }
  );
}
