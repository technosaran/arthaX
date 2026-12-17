import { NextResponse } from "next/server";
import { createApiRoute } from "@/lib/backend/routeHandler";
import { apiError, apiSuccess, safeServerErrorMessage } from "@/utils/apiResponse";
import * as gmailUtils from "@/utils/gmail";
import {
  ensurePythonServiceOnline,
  getCalculationEngineUnreachableMessage,
  getPythonProtectionBypassHeaders,
  getPythonServiceUrl,
} from "@/utils/pythonService";
import { createServiceDelegationToken } from "@/utils/crypto";
import {
  OFFICIAL_CAS_SOURCES,
  enrichAndIngestInvestmentStatement,
  evaluatePanMatch,
} from "@/utils/investmentIngestor";
import { logger } from "@/utils/logger";
import { validateUploadedStatementFile } from "@/lib/backend/uploadValidation";

export const maxDuration = 120;

const VERCEL_SAFE_MULTIPART_MAX_BYTES = Math.floor(3.2 * 1024 * 1024);
const VERCEL_PLATFORM_BODY_LIMIT_BYTES = Math.floor(4.5 * 1024 * 1024);
const PYTHON_MAX_STATEMENT_BYTES = 10 * 1024 * 1024;
const STATEMENT_PARSE_TIMEOUT_MS = 90_000;

function isVercelRuntime(): boolean {
  return Boolean(process.env.VERCEL) || Boolean(process.env.VERCEL_ENV);
}

export const GET = createApiRoute({
  auth: "required",
  rateLimit: { limit: 60, windowSeconds: 60 },
  handler: async ({ req }) => {
    const onVercel = isVercelRuntime();
    return apiSuccess(
      {
        maxUploadBytes: onVercel ? VERCEL_SAFE_MULTIPART_MAX_BYTES : PYTHON_MAX_STATEMENT_BYTES,
        vercelMultipartLimitBytes: VERCEL_SAFE_MULTIPART_MAX_BYTES,
        vercelBodyLimitBytes: VERCEL_PLATFORM_BODY_LIMIT_BYTES,
        pythonEngineLimitBytes: PYTHON_MAX_STATEMENT_BYTES,
        directUploadSupported: false,
        hostedOnVercel: onVercel,
      },
      undefined,
      200,
      req
    );
  },
});

export const POST = createApiRoute({
  auth: "required",
  rateLimit: { limit: 20, windowSeconds: 60, failClosed: true },
  maxBodySize: 15 * 1024 * 1024,
  handler: async ({ userId, req }) => {
    try {
      const formData = await req.formData();
      const fileEntry = formData.get("file");
      const file = fileEntry instanceof File ? fileEntry : null;
      const rawPassword = formData.get("password");
      const password = typeof rawPassword === "string" && rawPassword.trim() ? rawPassword.trim() : null;
      const rawSourceHint = formData.get("source_hint");
      const sourceHint = typeof rawSourceHint === "string" && rawSourceHint.trim() ? rawSourceHint.trim() : undefined;

      if (!file) {
        return apiError("No statement file provided for upload.", "BAD_REQUEST", 400, undefined, req);
      }

      // Vercel Serverless Functions enforce a ~4.5MB request body limit before the handler runs
      // regardless of whether PYTHON_BACKEND_URL is offloaded to Render; cap multipart uploads honestly at 3.2MB on Vercel.
      if (isVercelRuntime() && file.size > VERCEL_SAFE_MULTIPART_MAX_BYTES) {
        return apiError(
          "File exceeds the 3.2MB web upload limit (Vercel 4.5MB request body cap). Please upload a smaller or split statement.",
          "PAYLOAD_TOO_LARGE",
          413,
          undefined,
          req
        );
      }
      if (file.size > PYTHON_MAX_STATEMENT_BYTES) {
        return apiError("File exceeds maximum allowed size of 10MB.", "BAD_REQUEST", 400, undefined, req);
      }

      const validatedFile = await validateUploadedStatementFile(file);
      if (!validatedFile.ok) {
        return apiError(validatedFile.error, validatedFile.code, 400, undefined, req);
      }
      const { sanitizedFilename, bytes } = validatedFile;

      const storedPasswords = await gmailUtils.fetchUserPasswordCandidates(userId!);
      let savedPan: string | undefined;
      if ("fetchUserSavedPan" in gmailUtils) {
        const fn = (gmailUtils as Record<string, unknown>).fetchUserSavedPan;
        if (typeof fn === "function") {
          savedPan = await (fn as (uid: string) => Promise<string | undefined>)(userId!);
        }
      }
      const candidatePasswords = password
        ? [password, ...storedPasswords.filter((p) => p !== password)]
        : storedPasswords;

      const contentBase64 = bytes.toString("base64");

      const pythonServiceUrl = getPythonServiceUrl();
      const internalKey = (process.env.INTERNAL_SERVICE_KEY || "").trim();
      const delegationToken = createServiceDelegationToken(userId!);

      const parseHeaders: Record<string, string> = {
        "Content-Type": "application/json",
        Accept: "application/json",
        "X-User-Id": userId!,
        ...(typeof getPythonProtectionBypassHeaders === "function" ? getPythonProtectionBypassHeaders() : {}),
        ...(internalKey ? { "X-Internal-Service-Key": internalKey } : {}),
        ...(delegationToken ? { "X-Service-Delegation-Token": delegationToken } : {}),
      };
      const pyBody = JSON.stringify({
        user_id: userId,
        filename: sanitizedFilename,
        content_base64: contentBase64,
        passwords: candidatePasswords.slice(0, 25),
        source_hint: sourceHint,
      });

      const callParseEndpoint = () =>
        fetch(`${pythonServiceUrl}/api/py/investments/parse-statement`, {
          method: "POST",
          headers: parseHeaders,
          body: pyBody,
          signal: AbortSignal.timeout(STATEMENT_PARSE_TIMEOUT_MS),
        });

      let pyRes: Response;
      try {
        pyRes = await callParseEndpoint();
        if (!pyRes.ok && (pyRes.status === 502 || pyRes.status === 503 || pyRes.status === 504)) {
          const isTest = process.env.NODE_ENV === "test" || Boolean(process.env.VITEST);
          if (!isTest) {
            await new Promise((r) => setTimeout(r, 3500));
          }
          pyRes = await callParseEndpoint();
        }
      } catch {
        await ensurePythonServiceOnline(pythonServiceUrl);
        try {
          pyRes = await callParseEndpoint();
        } catch {
          return apiError(getCalculationEngineUnreachableMessage(pythonServiceUrl), "SERVICE_UNAVAILABLE", 503, undefined, req);
        }
      }

      if (!pyRes.ok) {
        const errText = await pyRes.text();
        let detail: Record<string, unknown> = {};
        try {
          const parsedErr = JSON.parse(errText);
          detail = (parsedErr?.detail || parsedErr || {}) as Record<string, unknown>;
        } catch {
          const safeText =
            /^\s*<(?:!doctype|html)\b/i.test(errText) || /<\/html>/i.test(errText)
              ? `HTTP ${pyRes.status}: Calculation engine gateway error`
              : errText.slice(0, 500);
          detail = { message: safeText };
        }
        const errorCode = String(detail.error_code || (pyRes.status === 422 ? "PARSE_FAILED" : "PYTHON_ENGINE_ERROR"));
        const errMessages = Array.isArray(detail.errors) ? (detail.errors as string[]) : [];
        const rawMsg = errMessages[0] || String(detail.message || "Failed to parse investment statement.");
        const safeDiagnosticCodes = new Set([
          "PASSWORD_REQUIRED",
          "PASSWORD_INCORRECT",
          "SCANNED_PDF_OCR_UNAVAILABLE",
          "EMPTY_DOCUMENT_TEXT",
          "CSV_ENCODING_ERROR",
        ]);
        const isSafeDiagnostic = safeDiagnosticCodes.has(errorCode);

        return NextResponse.json(
          {
            success: false,
            code: errorCode,
            error: isSafeDiagnostic ? rawMsg : safeServerErrorMessage(rawMsg, "Failed to parse investment statement."),
            detectedSource: detail.detected_source || sourceHint || null,
            ...(process.env.NODE_ENV !== "production" ? { errors: errMessages } : {}),
          },
          { status: pyRes.status === 422 ? 422 : 502 }
        );
      }

      const parsedResult = await pyRes.json();
      const sourceUpper = String(parsedResult?.source_type || "UNKNOWN").toUpperCase();
      const isCasSource = OFFICIAL_CAS_SOURCES.has(sourceUpper);
      const hasExtractedPan = Boolean(parsedResult?.pan_masked && String(parsedResult.pan_masked).trim());
      if (isCasSource || hasExtractedPan) {
        const panOutcome = evaluatePanMatch(savedPan, parsedResult?.pan_masked);
        if (panOutcome === "MISMATCH") {
          return NextResponse.json(
            {
              success: false,
              code: "PAN_MISMATCH",
              error:
                "Statement PAN does not match your saved profile PAN. Statement rejected to prevent cross-account mixup.",
              panMasked: parsedResult?.pan_masked || null,
            },
            { status: 422 }
          );
        }
        parsedResult.pan_verification_status = panOutcome;
        parsedResult.identity_verification_status = panOutcome;
        if (isCasSource && panOutcome === "UNVERIFIED") {
          parsedResult.require_approval_for_unverified = true;
        }
      } else {
        parsedResult.identity_verification_status =
          parsedResult.identity_verification_status || parsedResult.pan_verification_status || "UNVERIFIED";
      }

      const ingested = await enrichAndIngestInvestmentStatement(userId!, parsedResult);

      if (ingested.blocked) {
        return NextResponse.json(
          {
            ...ingested,
            success: false,
            code: "INGESTION_BLOCKED",
            error: ingested.error || "Statement failed critical parsing or identity checks and was blocked from import.",
          },
          { status: 422 }
        );
      }

      if (ingested.conflict) {
        return NextResponse.json(
          {
            ...ingested,
            success: false,
            code: "HOLDING_RECONCILIATION_CONFLICT",
            error:
              ingested.error ||
              "Multiple matching holdings exist for one or more instruments. Statement has been quarantined to prevent ambiguous overwrite.",
            panMasked: parsedResult.pan_masked || null,
            statementDate: parsedResult.statement_date || null,
          },
          { status: 409 }
        );
      }

      if (ingested.quarantined) {
        return apiSuccess(
          {
            ...ingested,
            panMasked: parsedResult.pan_masked || null,
            statementDate: parsedResult.statement_date || null,
          },
          undefined,
          202,
          req
        );
      }

      if (!ingested.success) {
        return apiError(
          safeServerErrorMessage(ingested.error, "Failed to persist parsed investment statement."),
          "DATABASE_ERROR",
          500,
          undefined,
          req
        );
      }

      return apiSuccess(
        {
          ...ingested,
          panMasked: parsedResult.pan_masked || null,
          statementDate: parsedResult.statement_date || null,
        },
        undefined,
        200,
        req
      );
    } catch (err: unknown) {
      logger.error("Investment statement upload exception", "InvestmentUploadAPI", err);
      return apiError(
        safeServerErrorMessage(err, "Failed to process investment statement upload."),
        "INTERNAL_SERVER_ERROR",
        500,
        undefined,
        req
      );
    }
  },
});
