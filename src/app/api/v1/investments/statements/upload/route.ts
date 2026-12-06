import { NextResponse } from "next/server";
import { createApiRoute } from "@/lib/backend/routeHandler";
import { apiError, apiSuccess, safeServerErrorMessage } from "@/utils/apiResponse";
import { fetchUserPasswordCandidates } from "@/utils/gmail";
import {
  ensurePythonServiceOnline,
  getCalculationEngineUnreachableMessage,
  getPythonProtectionBypassHeaders,
  getPythonServiceUrl,
} from "@/utils/pythonService";
import { createServiceDelegationToken } from "@/utils/crypto";
import { enrichAndIngestInvestmentStatement } from "@/utils/investmentIngestor";
import { logger } from "@/utils/logger";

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

      const isVercelDirect =
        Boolean(process.env.VERCEL) && !process.env.PYTHON_BACKEND_URL && !process.env.PYTHON_SERVICE_URL;
      if (isVercelDirect && file.size > 3.2 * 1024 * 1024) {
        return apiError(
          "File exceeds the 3.2MB serverless parsing payload limit. Please upload a smaller or split statement.",
          "PAYLOAD_TOO_LARGE",
          413,
          undefined,
          req
        );
      }
      if (file.size > 10 * 1024 * 1024) {
        return apiError("File exceeds maximum allowed size of 10MB.", "BAD_REQUEST", 400, undefined, req);
      }

      const fnLower = file.name.toLowerCase();
      if (!fnLower.endsWith(".pdf") && !fnLower.endsWith(".csv")) {
        return apiError("Only PDF (CAS) and CSV (Broker Export) files are supported.", "BAD_REQUEST", 400, undefined, req);
      }

      const storedPasswords = await fetchUserPasswordCandidates(userId!);
      const candidatePasswords = password
        ? [password, ...storedPasswords.filter((p) => p !== password)]
        : storedPasswords;

      const bytes = Buffer.from(await file.arrayBuffer());
      const contentBase64 = bytes.toString("base64");

      const pythonServiceUrl = getPythonServiceUrl();
      const internalKey = (process.env.INTERNAL_SERVICE_KEY || "").trim();
      const delegationToken = createServiceDelegationToken(userId!, internalKey);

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
        filename: file.name,
        content_base64: contentBase64,
        passwords: candidatePasswords.slice(0, 25),
        source_hint: sourceHint,
      });

      let pyRes: Response;
      try {
        pyRes = await fetch(`${pythonServiceUrl}/api/py/investments/parse-statement`, {
          method: "POST",
          headers: parseHeaders,
          body: pyBody,
        });
      } catch {
        const recovered = await ensurePythonServiceOnline(pythonServiceUrl);
        if (!recovered) {
          return apiError(getCalculationEngineUnreachableMessage(pythonServiceUrl), "SERVICE_UNAVAILABLE", 503, undefined, req);
        }
        try {
          pyRes = await fetch(`${pythonServiceUrl}/api/py/investments/parse-statement`, {
            method: "POST",
            headers: parseHeaders,
            body: pyBody,
          });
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
          detail = { message: errText };
        }
        const errorCode = String(detail.error_code || (pyRes.status === 422 ? "PARSE_FAILED" : "PYTHON_ENGINE_ERROR"));
        const errMessages = Array.isArray(detail.errors) ? (detail.errors as string[]) : [];
        const msg = errMessages[0] || String(detail.message || "Failed to parse investment statement.");

        return NextResponse.json(
          {
            success: false,
            code: errorCode,
            error: msg,
            detectedSource: detail.detected_source || sourceHint || null,
            errors: errMessages,
          },
          { status: pyRes.status === 422 ? 422 : 502 }
        );
      }

      const parsedResult = await pyRes.json();
      const ingested = await enrichAndIngestInvestmentStatement(userId!, parsedResult);

      if (!ingested.success) {
        return apiError(
          ingested.error || "Failed to persist parsed investment statement.",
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
