import { supabaseAdmin } from "@/utils/supabase/admin";
import { logger } from "@/utils/logger";
import { validateMonetaryAmount } from "@/utils/money";
import {
  MAX_ATTACHMENT_PARSE_RETRIES,
  getExpectedStatementParserVersion,
} from "@/utils/gmailHelpers";
import { isBeforeLaunchCutoff } from "@/utils/launchCutoff";
import type { PriorAttachmentJobState } from "@/utils/gmail/types";

export function resolveNextFailureMeta(params: {
  priorJobStates: Map<string, PriorAttachmentJobState>;
  messageId: string;
  attachmentId: string;
  bankName: string;
  stmtParserVersion?: unknown;
  baseMeta?: Record<string, unknown>;
  fileNameHint?: string;
}) {
  const { priorJobStates, messageId, attachmentId, bankName, stmtParserVersion, baseMeta, fileNameHint } = params;
  const parserVer =
    typeof stmtParserVersion === "string" && stmtParserVersion.trim()
      ? stmtParserVersion.trim()
      : getExpectedStatementParserVersion(bankName);
  const normalizedFn = String(fileNameHint || "").trim().toLowerCase();
  const prev =
    (normalizedFn ? priorJobStates.get(`${messageId}::fn:${normalizedFn}`) : undefined) ||
    priorJobStates.get(`${messageId}:${attachmentId}`);
  const nextRetryCount =
    prev && prev.parserVersion === parserVer
      ? Math.min(MAX_ATTACHMENT_PARSE_RETRIES + 1, prev.retryCount + 1)
      : 1;
  return {
    retryCount: nextRetryCount,
    metadata: {
      ...(baseMeta || {}),
      parser_version: parserVer,
      last_error_at: new Date().toISOString(),
    },
  };
}

export async function updateAccountBalanceIfLatest(params: {
  userId: string;
  targetAccountId: string;
  closingBalance: number | string | null | undefined;
  statementPeriodEnd?: string;
  isValid?: boolean;
}): Promise<void> {
  const { userId, targetAccountId, closingBalance, statementPeriodEnd, isValid } = params;
  if (!isValid || !targetAccountId || closingBalance === undefined || isBeforeLaunchCutoff(statementPeriodEnd)) {
    return;
  }

  let isLatestStatement = true;
  if (statementPeriodEnd) {
    const { data: newerStatements } = await supabaseAdmin
      .from("bank_statements")
      .select("id, period_end")
      .eq("user_id", userId)
      .eq("account_id", targetAccountId)
      .eq("reconciliation_status", "RECONCILED")
      .gt("period_end", statementPeriodEnd)
      .limit(1);

    if (newerStatements && newerStatements.length > 0) {
      isLatestStatement = false;
      logger.info(
        "Preserving newer account balance; gmail statement is older than existing verified statement",
        "GmailService",
        {
          accountId: targetAccountId,
          statementPeriodEnd,
          newerPeriodEnd: newerStatements[0].period_end,
        }
      );
    }
  }

  if (isLatestStatement) {
    const validClosingBalance = validateMonetaryAmount(closingBalance, {
      fieldName: "Closing balance",
      allowNegative: true,
    });
    const { error: balErr } = await supabaseAdmin
      .from("accounts")
      .update({ balance: validClosingBalance })
      .eq("id", targetAccountId)
      .eq("user_id", userId);
    if (balErr) {
      logger.warn("Failed updating latest account closing balance", "GmailService", {
        userId,
        targetAccountId,
        error: balErr.message,
      });
    }
  }
}
