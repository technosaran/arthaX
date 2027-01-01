import crypto from "crypto";
import { supabaseAdmin } from "@/utils/supabase/admin";
import { logger } from "@/utils/logger";
import { enrichAndIngestInvestmentStatement } from "@/utils/investmentIngestor";
import { settlePriorAttachmentJobs } from "@/utils/gmail/attachmentJobSettlement";
import type {
  GmailCasItem,
  GmailStatementPayload,
  InvestmentStatementArg,
} from "@/utils/gmail/types";

function resolveCasIds(item: GmailCasItem | GmailStatementPayload, fallbackFileName: string) {
  const fileName = item?.file_name || fallbackFileName;
  const messageId =
    item?.email_metadata?.message_id ||
    item?.message_id ||
    (item?.file_hash
      ? `msg_${String(item.file_hash).substring(0, 16)}`
      : `msg_${Buffer.from(fileName).toString("hex").substring(0, 16)}`);
  const attachmentId =
    item?.attachment_id ||
    item?.file_hash ||
    crypto.createHash("sha256").update(`${messageId}:${fileName}`).digest("hex");
  return { fileName, messageId, attachmentId };
}

export async function ingestCasStatementsFromGmail(params: {
  userId: string;
  pyInvestmentStatements: GmailCasItem[];
  pyFailedStatements: GmailStatementPayload[];
  pySkippedPanMismatch: GmailCasItem[];
  pyReviewRequiredCas: GmailCasItem[];
}): Promise<{
  casStatementsCount: number;
  investmentTransactionsImported: number;
  casFailedStatements: Array<GmailStatementPayload | GmailCasItem>;
}> {
  const {
    userId,
    pyInvestmentStatements,
    pyFailedStatements,
    pySkippedPanMismatch,
    pyReviewRequiredCas,
  } = params;

  let casStatementsCount = 0;
  let investmentTransactionsImported = 0;
  const casFailedStatements: Array<GmailStatementPayload | GmailCasItem> = [
    ...pyFailedStatements.filter((f) => Boolean(f?.is_cas)),
  ];

  const upsertCasAttachmentJob = async (jobParams: {
    item: GmailCasItem | GmailStatementPayload;
    fallbackFileName: string;
    status: "PARSED" | "RECONCILED" | "FAILED";
    errorCode?: string | null;
    errorMessage?: string | null;
    investmentStatementId?: string | null;
    extraMeta?: Record<string, unknown>;
  }) => {
    const {
      item,
      fallbackFileName,
      status,
      errorCode = null,
      errorMessage = null,
      investmentStatementId = null,
      extraMeta,
    } = jobParams;
    const { fileName, messageId, attachmentId } = resolveCasIds(item, fallbackFileName);
    const bankLabel = String(item?.detected_bank || item?.bank_name || item?.source_type || "CAS Statement");
    try {
      const attTable = supabaseAdmin.from("statement_attachment_jobs");
      if (!attTable || typeof attTable.upsert !== "function") return;
      const { error: attErr } = await attTable.upsert(
        {
          user_id: userId,
          message_id: messageId,
          attachment_id: attachmentId,
          filename: fileName,
          file_hash: item?.file_hash || null,
          bank_name: bankLabel,
          status,
          error_code: errorCode,
          error_message: errorMessage,
          statement_id: null,
          metadata: {
            ...(item?.email_metadata || {}),
            is_cas: true,
            source_type: item?.source_type || null,
            investment_statement_id: investmentStatementId,
            ...(extraMeta || {}),
          },
          updated_at: new Date().toISOString(),
        },
        { onConflict: "user_id,message_id,attachment_id" }
      );
      if (attErr) {
        logger.warn("Failed to persist CAS statement attachment job", "GmailService", {
          userId,
          messageId,
          attachmentId,
          error: attErr.message,
        });
      }
      if (status === "RECONCILED" || status === "PARSED") {
        await settlePriorAttachmentJobs({
          userId,
          messageId,
          filename: fileName,
          fileHash: item?.file_hash || null,
          status,
        });
      }
    } catch (jobErr) {
      logger.warn("Exception persisting CAS statement attachment job", "GmailService", {
        userId,
        error: String(jobErr),
      });
    }
  };

  for (const panMismatchItem of pySkippedPanMismatch) {
    await upsertCasAttachmentJob({
      item: panMismatchItem,
      fallbackFileName: "CAS.pdf",
      status: "FAILED",
      errorCode: "SKIPPED_PAN_MISMATCH",
      errorMessage: `CAS PAN (${panMismatchItem?.pan_masked || "unknown"}) does not match your saved profile PAN.`,
      extraMeta: { pan_masked: panMismatchItem?.pan_masked || null },
    });
  }

  for (const failedCas of casFailedStatements) {
    const errMsgs = Array.isArray(failedCas?.errors) ? failedCas.errors.map(String) : [];
    await upsertCasAttachmentJob({
      item: failedCas,
      fallbackFileName: "CAS.pdf",
      status: "FAILED",
      errorCode: failedCas?.error_code || "PARSE_FAILED",
      errorMessage: errMsgs.join("; ") || "CAS statement parsing failed",
      extraMeta: failedCas?.password_hints ? { password_hints: failedCas.password_hints } : undefined,
    });
  }

  for (const revCas of pyReviewRequiredCas) {
    if (revCas?.statement_payload && typeof revCas.statement_payload === "object") {
      try {
        const quarantineRes = await enrichAndIngestInvestmentStatement(userId, revCas.statement_payload);
        const isQ = Boolean(quarantineRes.quarantined);
        await upsertCasAttachmentJob({
          item: revCas,
          fallbackFileName: "CAS.pdf",
          status: isQ ? "PARSED" : quarantineRes.success ? "RECONCILED" : "FAILED",
          errorCode: isQ ? "PAN_UNVERIFIED_REVIEW_REQUIRED" : quarantineRes.success ? null : "REVIEW_REQUIRED",
          errorMessage: isQ
            ? (Array.isArray(revCas?.errors) && typeof revCas.errors[0] === "string" ? revCas.errors[0] : null) ||
              "CAS PAN could not be verified; review & approve to import."
            : null,
          investmentStatementId: quarantineRes.statementId || null,
          extraMeta: { quarantined: isQ },
        });
        casFailedStatements.push({
          ...revCas,
          quarantined: isQ,
          statement_id: quarantineRes.statementId,
          import_status: quarantineRes.importStatus || "QUARANTINED",
        });
      } catch {
        await upsertCasAttachmentJob({
          item: revCas,
          fallbackFileName: "CAS.pdf",
          status: "FAILED",
          errorCode: revCas?.error_code || "REVIEW_REQUIRED",
          errorMessage: "CAS statement requires review before import.",
        });
        casFailedStatements.push(revCas);
      }
    } else {
      await upsertCasAttachmentJob({
        item: revCas,
        fallbackFileName: "CAS.pdf",
        status: "FAILED",
        errorCode: revCas?.error_code || "REVIEW_REQUIRED",
        errorMessage: "CAS statement requires review before import.",
      });
      casFailedStatements.push(revCas);
    }
  }

  for (const casStmt of pyInvestmentStatements) {
    try {
      const ingestRes = await enrichAndIngestInvestmentStatement(userId, {
        ...casStmt,
        source_type: casStmt.source_type || "CAMS_CAS",
        file_name: casStmt.file_name || "CAS.pdf",
        file_hash: casStmt.file_hash || "",
      } as InvestmentStatementArg);
      if (ingestRes.quarantined) {
        const quarantineMsg = ingestRes.conflict
          ? "Holdings reconciliation conflict detected; statement quarantined for review."
          : "Statement quarantined for manual review before holdings import.";
        await upsertCasAttachmentJob({
          item: casStmt,
          fallbackFileName: "CAS.pdf",
          status: "PARSED",
          errorCode: ingestRes.conflict ? "HOLDING_RECONCILIATION_CONFLICT" : "REVIEW_REQUIRED",
          errorMessage: quarantineMsg,
          investmentStatementId: ingestRes.statementId || null,
          extraMeta: { quarantined: true, conflict: Boolean(ingestRes.conflict) },
        });
        casFailedStatements.push({
          success: false,
          is_cas: true,
          quarantined: true,
          statement_id: ingestRes.statementId,
          import_status: ingestRes.importStatus || "QUARANTINED",
          reconciliation_status: ingestRes.reconciliationStatus,
          conflicts: ingestRes.conflicts,
          file_name: casStmt?.file_name || "CAS.pdf",
          errors: [quarantineMsg],
          email_metadata: { date: casStmt?.email_date },
        });
      } else if (ingestRes.success) {
        await upsertCasAttachmentJob({
          item: casStmt,
          fallbackFileName: "CAS.pdf",
          status: "RECONCILED",
          errorCode: null,
          errorMessage: null,
          investmentStatementId: ingestRes.statementId || null,
        });
        casStatementsCount++;
        investmentTransactionsImported += ingestRes.transactionsImported;
      } else {
        const failErr = ingestRes.error || "Failed to persist CAS statement";
        await upsertCasAttachmentJob({
          item: casStmt,
          fallbackFileName: "CAS.pdf",
          status: "FAILED",
          errorCode: "CAS_INGEST_FAILED",
          errorMessage: failErr,
        });
        casFailedStatements.push({
          success: false,
          is_cas: true,
          file_name: casStmt?.file_name || "CAS.pdf",
          errors: [failErr],
          email_metadata: { date: casStmt?.email_date },
        });
      }
    } catch (casErr) {
      const errMsg = casErr instanceof Error ? casErr.message : String(casErr);
      await upsertCasAttachmentJob({
        item: casStmt,
        fallbackFileName: "CAS.pdf",
        status: "FAILED",
        errorCode: "CAS_INGEST_FAILED",
        errorMessage: errMsg,
      });
      casFailedStatements.push({
        success: false,
        is_cas: true,
        file_name: casStmt?.file_name || "CAS.pdf",
        errors: [errMsg],
        email_metadata: { date: casStmt?.email_date },
      });
    }
  }

  return {
    casStatementsCount,
    investmentTransactionsImported,
    casFailedStatements,
  };
}
