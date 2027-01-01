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

export async function upsertStatementAttachmentJob(params: {
  userId: string;
  messageId: string;
  attachmentId: string;
  filename: string;
  fileHash?: string | null;
  bankName: string;
  status: string;
  statementId?: string | null;
  errorCode?: string | null;
  errorMessage?: string | null;
  retryCount?: number;
  metadata?: Record<string, unknown>;
  logContext?: string;
}): Promise<void> {
  const payload: Record<string, unknown> = {
    user_id: params.userId,
    message_id: params.messageId,
    attachment_id: params.attachmentId,
    filename: params.filename,
    file_hash: params.fileHash ?? null,
    bank_name: params.bankName,
    status: params.status,
    metadata: params.metadata || {},
    updated_at: new Date().toISOString(),
  };
  if (params.statementId !== undefined) payload.statement_id = params.statementId;
  if (params.errorCode !== undefined) payload.error_code = params.errorCode;
  if (params.errorMessage !== undefined) payload.error_message = params.errorMessage;
  if (params.retryCount !== undefined) payload.retry_count = params.retryCount;

  const { error } = await supabaseAdmin
    .from("statement_attachment_jobs")
    .upsert(payload, { onConflict: "user_id,message_id,attachment_id" });
  if (error) {
    logger.error(params.logContext || "Failed to upsert statement attachment job", "GmailService", error, {
      userId: params.userId,
      messageId: params.messageId,
      attachmentId: params.attachmentId,
    });
  }
}
