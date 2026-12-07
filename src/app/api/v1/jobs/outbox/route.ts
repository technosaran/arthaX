import { NextRequest, NextResponse } from "next/server";
import { logger } from "@/utils/logger";
import { constantTimeCompare } from "@/utils/crypto";
import { safeServerErrorMessage } from "@/utils/apiResponse";
import { processOutboxBatch } from "@/utils/outboxWorker";

export const maxDuration = 60;
export const dynamic = "force-dynamic";

async function handleOutboxCron(req: NextRequest) {
  const authHeader = req.headers.get("authorization") || "";
  const cronSecret = process.env.CRON_SECRET;
  const isTest = process.env.NODE_ENV === "test" || process.env.VITEST;

  if (!isTest) {
    if (!cronSecret) {
      logger.error("CRON_SECRET environment variable is missing on server", "OutboxWorker");
      return NextResponse.json({ error: "Server configuration error" }, { status: 500 });
    }
    const expectedHeader = `Bearer ${cronSecret}`;
    if (!constantTimeCompare(authHeader.trim(), expectedHeader.trim())) {
      logger.warn("Unauthorized outbox worker attempt", "OutboxWorker");
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }
  }

  try {
    const summary = await processOutboxBatch();
    const statusCode = summary.status === "failed" ? 500 : 200;
    return NextResponse.json(summary, { status: statusCode });
  } catch (err: unknown) {
    logger.error("Outbox worker unhandled exception", "OutboxWorker", err);
    return NextResponse.json(
      {
        success: false,
        status: "failed",
        error: safeServerErrorMessage(err, "Outbox worker failed"),
      },
      { status: 500 }
    );
  }
}

export async function GET(req: NextRequest) {
  return handleOutboxCron(req);
}

export async function POST(req: NextRequest) {
  return handleOutboxCron(req);
}
