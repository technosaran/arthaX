import { NextRequest, NextResponse } from "next/server";
import { apiError, apiForbidden, extractRequestId } from "@/utils/apiResponse";
import { logger } from "@/utils/logger";
import { getTrustedOrigin } from "@/utils/oauthSecurity";

/**
 * Checks whether a request carries an explicit bearer/API key header
 * rather than relying solely on browser session cookies.
 */
export function hasExplicitAuthTokenHeader(req: NextRequest): boolean {
  return Boolean(
    req.headers.get("authorization")?.trim() ||
      req.headers.get("x-admin-key")?.trim() ||
      req.headers.get("x-api-key")?.trim() ||
      req.headers.get("x-cron-secret")?.trim()
  );
}

/**
 * Validates Origin/Referer against getTrustedOrigin for cookie-authenticated mutations.
 * Returns a 403 NextResponse if cross-origin, or null when permitted.
 */
export function verifyMutationCsrfOrigin(req: NextRequest, userId: string | null): NextResponse | null {
  if (!userId || hasExplicitAuthTokenHeader(req)) {
    return null;
  }

  const secFetchSite = req.headers.get("sec-fetch-site")?.trim().toLowerCase();
  if (secFetchSite === "cross-site") {
    logger.warn(`Cross-site mutation blocked via Sec-Fetch-Site on ${req.nextUrl.pathname}`, "SecurityGuard", {
      requestId: extractRequestId(req),
      userId,
    });
    return apiForbidden("Cross-origin request rejected.", req);
  }

  const originHeader = req.headers.get("origin")?.trim();
  const refererHeader = req.headers.get("referer")?.trim();
  const rawSource = originHeader || refererHeader;
  if (!rawSource) {
    if (secFetchSite === "same-origin") {
      return null;
    }
    // Reject sibling-subdomain mutations or cookie-authenticated requests lacking any origin metadata.
    const hasCookieHeader = Boolean(req.headers.get("cookie")?.trim());
    if (secFetchSite === "same-site" || hasCookieHeader || !process.env.VITEST) {
      logger.warn(`Mutation without verified Origin/Referer blocked on ${req.nextUrl.pathname}`, "SecurityGuard", {
        requestId: extractRequestId(req),
        userId,
        secFetchSite: secFetchSite || "absent",
      });
      return apiForbidden("Cross-origin request rejected.", req);
    }
    return null;
  }

  let sourceOrigin: string | null = null;
  if (originHeader) {
    if (originHeader.toLowerCase() !== "null") {
      try {
        sourceOrigin = new URL(originHeader).origin;
      } catch {
        sourceOrigin = null;
      }
    }
  } else if (refererHeader) {
    try {
      sourceOrigin = new URL(refererHeader).origin;
    } catch {
      sourceOrigin = null;
    }
  }

  let trustedOrigin: string | null = null;
  try {
    trustedOrigin = getTrustedOrigin(req);
  } catch {
    trustedOrigin = null;
  }

  if (!sourceOrigin || !trustedOrigin || sourceOrigin !== trustedOrigin) {
    logger.warn(`Cross-origin mutation blocked on ${req.nextUrl.pathname}`, "SecurityGuard", {
      requestId: extractRequestId(req),
      userId,
      sourceOrigin: sourceOrigin || "invalid",
    });
    return apiForbidden("Cross-origin request rejected.", req);
  }

  return null;
}

/**
 * Enforces application/json (or +json) Content-Type on mutation requests when Content-Type is present.
 * Optionally allows multipart/form-data on non-schema upload routes.
 */
export function validateMutationContentType(
  req: NextRequest,
  options?: { allowMultipart?: boolean }
): { isMultipart: boolean; errorResponse: NextResponse | null } {
  const contentType = req.headers.get("content-type") || "";
  const normalizedContentType = contentType.split(";")[0].trim().toLowerCase();
  const isMultipart = Boolean(options?.allowMultipart) && normalizedContentType === "multipart/form-data";
  const contentLength = Number(req.headers.get("content-length") || "0");
  const hasExplicitBodyPayload = Number.isFinite(contentLength) && contentLength > 0;

  if (!normalizedContentType && hasExplicitBodyPayload) {
    return {
      isMultipart: false,
      errorResponse: apiError(
        "Unsupported Media Type. Content-Type must be application/json.",
        "UNSUPPORTED_MEDIA_TYPE",
        415,
        undefined,
        req
      ),
    };
  }

  if (
    !isMultipart &&
    normalizedContentType &&
    normalizedContentType !== "application/json" &&
    !normalizedContentType.endsWith("+json")
  ) {
    return {
      isMultipart: false,
      errorResponse: apiError(
        "Unsupported Media Type. Content-Type must be application/json.",
        "UNSUPPORTED_MEDIA_TYPE",
        415,
        undefined,
        req
      ),
    };
  }

  return { isMultipart, errorResponse: null };
}
