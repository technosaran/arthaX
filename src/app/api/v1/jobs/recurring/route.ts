import { NextRequest, NextResponse } from "next/server";
import { logger } from "@/utils/logger";
import { safeServerErrorMessage } from "@/utils/apiResponse";
import { runRecurringJobs } from "@/utils/recurringJobs";
import { verifyCronRequestAuth } from "@/utils/cronExecution";

export const maxDuration = 60;
export const dynamic = "force-dynamic";

async function handleRecurringCron(req: NextRequest): Promise<NextResponse> {
  const authError = verifyCronRequestAuth(req, "RecurringJob");
  if (authError) {
    return authError;
  }

  try {
    const result = await runRecurringJobs();
    return NextResponse.json(result);
  } catch (err: unknown) {
    const errorMsg = safeServerErrorMessage(err, "Job runner failure");
    logger.error("Recurring runner unhandled exception", "RecurringJob", err);
    return NextResponse.json({ error: errorMsg }, { status: 500 });
  }
}

export async function GET(req: NextRequest) {
  return handleRecurringCron(req);
}

export async function POST(req: NextRequest) {
  return handleRecurringCron(req);
}
