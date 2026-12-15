import { NextRequest, NextResponse } from "next/server";
import { logger } from "@/utils/logger";
import { constantTimeCompare, isPlaceholderSecret, isProductionOrPreviewEnv } from "@/utils/crypto";
import { safeServerErrorMessage } from "@/utils/apiResponse";
import { checkPythonServiceReadiness } from "@/utils/pythonService";

export const maxDuration = 60;
export const dynamic = "force-dynamic";

const KEEPALIVE_TIMEOUT_MS = 45_000;

async function handleKeepAlive(req: NextRequest) {
  const authHeader = req.headers.get("authorization") || "";
  const cronSecret = process.env.CRON_SECRET;
  const isTest = process.env.NODE_ENV === "test" || process.env.VITEST;

  if (!isTest) {
    if (!cronSecret || (isProductionOrPreviewEnv() && isPlaceholderSecret(cronSecret))) {
      logger.error("CRON_SECRET environment variable is missing or placeholder on server", "RenderKeepAlive");
      return NextResponse.json({ error: "Server configuration error" }, { status: 500 });
    }
    const expectedHeader = `Bearer ${cronSecret}`;
    if (!constantTimeCompare(authHeader.trim(), expectedHeader.trim())) {
      logger.warn("Unauthorized keepalive attempt", "RenderKeepAlive");
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }
  }

  const externalUrl = (process.env.PYTHON_BACKEND_URL || process.env.PYTHON_SERVICE_URL || "")
    .trim()
    .replace(/\/+$/, "");

  if (!externalUrl) {
    return NextResponse.json({
      success: true,
      skipped: true,
      reason: "External Python backend (PYTHON_BACKEND_URL or PYTHON_SERVICE_URL) is not configured",
    });
  }

  try {
    const readiness = await checkPythonServiceReadiness(externalUrl, {
      timeoutMs: KEEPALIVE_TIMEOUT_MS,
      healthPath: "/api/py/health",
    });

    return NextResponse.json(
      {
        success: readiness.healthy,
        skipped: false,
        status: readiness.status,
        reachable: readiness.reachable,
        ready: readiness.ready,
        latencyMs: readiness.latencyMs,
        runtime: typeof readiness.payload?.runtime === "string" ? readiness.payload.runtime : null,
        ocrAvailable: typeof readiness.payload?.ocr_available === "boolean" ? readiness.payload.ocr_available : null,
        ...(readiness.error ? { error: readiness.error } : {}),
      },
      { status: readiness.healthy ? 200 : 503 }
    );
  } catch (err: unknown) {
    logger.error("Keepalive check threw unexpected error", "RenderKeepAlive", err);
    return NextResponse.json(
      {
        success: false,
        skipped: false,
        status: "unreachable",
        error: safeServerErrorMessage(err, "Keepalive ping failed"),
      },
      { status: 503 }
    );
  }
}

export async function GET(req: NextRequest) {
  return handleKeepAlive(req);
}

export async function POST(req: NextRequest) {
  return handleKeepAlive(req);
}
