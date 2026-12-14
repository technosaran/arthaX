import { NextRequest, NextResponse } from "next/server";
import { getAuthenticatedUser } from "@/utils/auth";
import { rateLimit, checkAndSetIdempotency, releaseIdempotency } from "@/utils/rateLimit";
import {
  claimDatabaseIdempotency,
  completeDatabaseIdempotency,
  releaseDatabaseIdempotency,
} from "./databaseIdempotency";
import {
  extractRequestId,
  apiSuccess,
  apiError,
  apiUnauthorized,
  apiForbidden,
  apiValidationError,
  apiRateLimited,
  safeServerErrorMessage,
} from "@/utils/apiResponse";
import { logger } from "@/utils/logger";
import { constantTimeCompare } from "@/utils/crypto";
import { getTrustedOrigin } from "@/utils/oauthSecurity";
import { getClientIp } from "./requestIp";
import { RouteConfig, ApiContext, AuthMode } from "./types";

const DEFAULT_BODY_MAX_BYTES = 2 * 1024 * 1024; // 2 MB

function verifyAdminOrCron(req: NextRequest, userId: string | null, mode: "admin" | "cron"): boolean {
  const cronSecret = process.env.CRON_SECRET;
  const adminKey = process.env.ADMIN_API_KEY;
  const adminUserId = process.env.ADMIN_USER_ID;

  const authHeader = req.headers.get("authorization") || "";
  const headerToken = authHeader.replace(/^Bearer\s+/i, "").trim();
  const customHeader = (
    req.headers.get("x-admin-key") ||
    req.headers.get("x-cron-secret") ||
    req.headers.get("x-api-key") ||
    ""
  ).trim();

  const candidates = [headerToken, customHeader].filter(Boolean);

  if (mode === "cron") {
    // Always enforce CRON_SECRET rather than trusting unauthenticated x-vercel-cron headers
    if (cronSecret && candidates.some((tok) => constantTimeCompare(tok, cronSecret.trim()))) {
      return true;
    }
    return false;
  }

  // Admin mode
  if (adminKey && candidates.some((tok) => constantTimeCompare(tok, adminKey.trim()))) {
    return true;
  }

  if (adminUserId && userId && constantTimeCompare(userId, adminUserId.trim())) {
    return true;
  }

  return false;
}

/**
 * Enterprise Next.js API Route Builder
 * Encapsulates authentication, rate limiting, idempotency, request body validation,
 * execution timing, logging, and unified response envelope formatting in a single call.
 */
export type ApiRouteHandler<TParams = Record<string, string>> = {
  (req: NextRequest): Promise<NextResponse>;
  (req: NextRequest, routeContext: { params: Promise<TParams> }): Promise<NextResponse>;
};

export function createApiRoute<TBody = unknown, TParams = Record<string, string>>(
  config: RouteConfig<TBody, TParams>
): ApiRouteHandler<TParams> {
  const authMode: AuthMode = config.auth || "required";
  const maxBytes = config.maxBodySize || DEFAULT_BODY_MAX_BYTES;

  const routeHandler = async (
    req: NextRequest,
    rawRouteContext?: { params?: Promise<TParams> | TParams }
  ): Promise<NextResponse> => {
    const startTime = Date.now();
    const requestId = extractRequestId(req);
    const { pathname, searchParams } = req.nextUrl;

    // 1. Resolve Dynamic Route Params (Next.js 16 async params safe)
    let params: TParams = {} as TParams;
    if (rawRouteContext?.params) {
      params = (await Promise.resolve(rawRouteContext.params)) as TParams;
    }

    // 2. Authentication Resolution
    let user = null;
    let userId = null;

    if (authMode === "cron") {
      const isCron = verifyAdminOrCron(req, null, "cron");
      if (!isCron) {
        logger.warn(`Unauthorized cron attempt on ${pathname}`, "SecurityGuard", {
          requestId,
        });
        return apiUnauthorized("Unauthorized: Missing or invalid CRON_SECRET", req);
      }
    } else if (authMode !== "none") {
      const authRes = await getAuthenticatedUser(req);
      user = authRes.user;
      userId = authRes.userId;

      if (authMode === "required" && (!user || !userId)) {
        logger.warn(`Unauthorized request on ${pathname}`, "SecurityGuard", {
          requestId,
          reason: authRes.error || "Authentication required",
        });
        return apiUnauthorized(authRes.error || "Authentication required", req);
      }

      if (authMode === "admin") {
        const isAdmin = verifyAdminOrCron(req, userId, "admin");
        if (!isAdmin) {
          logger.warn(`Unauthorized admin attempt on ${pathname}`, "SecurityGuard", {
            requestId,
            userId,
          });
          return apiForbidden("Access denied. Admin credentials required.", req);
        }
      }
    }

    // 2b. Origin / Referer CSRF protection for cookie-authenticated mutations (without Bearer/API key)
    const isMutation = ["POST", "PUT", "PATCH", "DELETE"].includes(req.method);
    const hasExplicitTokenHeader = Boolean(
      req.headers.get("authorization")?.trim() ||
        req.headers.get("x-admin-key")?.trim() ||
        req.headers.get("x-api-key")?.trim() ||
        req.headers.get("x-cron-secret")?.trim()
    );
    if (isMutation && authMode !== "none" && authMode !== "cron" && userId && !hasExplicitTokenHeader) {
      const originHeader = req.headers.get("origin")?.trim();
      const refererHeader = req.headers.get("referer")?.trim();
      const rawSource = originHeader || refererHeader;
      if (rawSource) {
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
          logger.warn(`Cross-origin mutation blocked on ${pathname}`, "SecurityGuard", {
            requestId,
            userId,
            sourceOrigin: sourceOrigin || "invalid",
          });
          return apiForbidden("Cross-origin request rejected.", req);
        }
      }
    }

    // 3. Rate Limiting Protection
    if (config.rateLimit !== false) {
      const limit = config.rateLimit?.limit ?? 60;
      const windowSec = config.rateLimit?.windowSeconds ?? 60;
      const prefix = config.rateLimit?.keyPrefix || pathname.replace(/[^a-zA-Z0-9]/g, "_");
      const clientIp = getClientIp(req);
      const rlKey = `${prefix}:${userId || clientIp}`;

      const rl = await rateLimit(rlKey, limit, windowSec, {
        failClosed: config.rateLimit?.failClosed,
      });
      if (!rl.success) {
        logger.warn(`Rate limit rejected on ${pathname}`, "RateLimiter", {
          requestId,
          userId,
          clientIp,
          limit,
          backend: rl.backend,
        });
        if (rl.backend === "fail_closed") {
          return apiError(
            "Distributed rate limiting is temporarily unavailable. Please try again shortly.",
            "SERVICE_UNAVAILABLE",
            503,
            undefined,
            req
          );
        }
        return apiRateLimited("Rate limit exceeded. Please wait a moment before retrying.", req);
      }
    }

    // 4. Parse and Validate Request Body before claiming idempotency
    let body: TBody = undefined as unknown as TBody;
    if (["POST", "PUT", "PATCH"].includes(req.method)) {
      const contentLength = parseInt(req.headers.get("content-length") || "0", 10);
      if (Number.isFinite(contentLength) && contentLength > maxBytes) {
        return apiError(`Payload too large. Maximum size is ${maxBytes} bytes.`, "BAD_REQUEST", 413, undefined, req);
      }

      const contentType = req.headers.get("content-type") || "";
      const normalizedContentType = contentType.split(";")[0].trim().toLowerCase();
      const isMultipart = normalizedContentType.includes("multipart/form-data");

      if (!isMultipart && normalizedContentType && normalizedContentType !== "application/json" && !normalizedContentType.endsWith("+json")) {
        return apiError(
          "Unsupported Media Type. Content-Type must be application/json.",
          "UNSUPPORTED_MEDIA_TYPE",
          415,
          undefined,
          req
        );
      }

      if (isMultipart) {
        if (!Number.isFinite(contentLength) || contentLength <= 0) {
          try {
            const rawBytes = await req.clone().arrayBuffer();
            if (rawBytes.byteLength > maxBytes) {
              return apiError(`Payload too large. Maximum size is ${maxBytes} bytes.`, "BAD_REQUEST", 413, undefined, req);
            }
          } catch {
            return apiError("Malformed multipart payload.", "BAD_REQUEST", 400, undefined, req);
          }
        }
      } else {
        try {
          const rawText = await req.clone().text();
          if (Buffer.byteLength(rawText, "utf8") > maxBytes) {
            return apiError(`Payload too large. Maximum size is ${maxBytes} bytes.`, "BAD_REQUEST", 413, undefined, req);
          }

          const rawJson = rawText.trim() ? JSON.parse(rawText) : {};
          if (config.schema) {
            const parsed = config.schema.safeParse(rawJson);
            if (!parsed.success) {
              const validationDetails = parsed.error.format();
              return apiValidationError(validationDetails, "Validation failed", req);
            }
            body = parsed.data;
          } else {
            body = rawJson as TBody;
          }
        } catch {
          return apiError("Malformed or missing JSON request body", "VALIDATION_ERROR", 400, undefined, req);
        }
      }
    }

    // 5. Database-First Idempotency with Redis/Memory Fallback (supports cached replay + prevents invalid-body lockouts)
    const idempotencyKey = req.headers.get("idempotency-key")?.trim() || null;
    let fallbackRedisLockKey: string | null = null;
    let usesDatabaseIdempotency = false;

    if (config.idempotent && idempotencyKey && ["POST", "PUT", "PATCH"].includes(req.method)) {
      const anonClientIp = getClientIp(req) === "anonymous" ? "anon" : getClientIp(req);
      const idempScope = userId || `anon:${anonClientIp}`;
      let dbClaim: Awaited<ReturnType<typeof claimDatabaseIdempotency>>;
      try {
        dbClaim = await claimDatabaseIdempotency(
          idempScope,
          idempotencyKey,
          `${req.method}:${pathname}`,
          body
        );
      } catch (err: unknown) {
        if (err instanceof Error && err.name === "DatabaseIdempotencyUnavailableError") {
          return apiError(
            "Idempotency verification service unavailable. Please retry.",
            "SERVICE_UNAVAILABLE",
            503,
            undefined,
            req
          );
        }
        throw err;
      }

      if (dbClaim.action === "CACHED_RESPONSE" && dbClaim.cachedResponse) {
        return NextResponse.json(dbClaim.cachedResponse.body, {
          status: dbClaim.cachedResponse.status,
          headers: { "X-Request-Id": requestId, "X-Idempotent-Replay": "true" },
        });
      }

      if (!dbClaim.isFirstAttempt && (dbClaim.action === "IN_FLIGHT_CONFLICT" || dbClaim.action === "REJECTED_MISMATCH")) {
        return NextResponse.json(
          {
            success: false,
            error: {
              code: "CONFLICT",
              message: dbClaim.message || "Duplicate operation rejected (Idempotency conflict)",
            },
            requestId,
            timestamp: new Date().toISOString(),
          },
          { status: 409, headers: { "X-Request-Id": requestId } }
        );
      }

      if (dbClaim.action === "FALLBACK") {
        const lockKey = `route_idemp:${idempScope}:${idempotencyKey}`;
        const isFirstAttempt = await checkAndSetIdempotency(lockKey, 86400);
        if (!isFirstAttempt) {
          logger.warn(`Duplicate transaction rejected via idempotency-key`, "Idempotency", {
            requestId,
            userId,
            idempotencyKey,
          });
          return NextResponse.json(
            {
              success: false,
              error: {
                code: "CONFLICT",
                message: "Duplicate operation rejected (Idempotency conflict)",
              },
              requestId,
              timestamp: new Date().toISOString(),
            },
            { status: 409, headers: { "X-Request-Id": requestId } }
          );
        }
        fallbackRedisLockKey = lockKey;
      } else {
        usesDatabaseIdempotency = true;
      }
    }

    // 6. Build Type-Safe Context and Execute Handler
    const ctx: ApiContext<TBody, TParams> = {
      req,
      requestId,
      user,
      userId,
      body,
      params,
      query: searchParams,
      startTime,
    };

    try {
      const result = await config.handler(ctx);
      const durationMs = Date.now() - startTime;

      // If handler returned a NextResponse directly, ensure headers and cache body on non-5xx
      if (result instanceof NextResponse) {
        result.headers.set("X-Request-Id", requestId);
        if (usesDatabaseIdempotency && idempotencyKey && result.status < 500) {
          const clonedBody = await result.clone().json().catch(() => null);
          await completeDatabaseIdempotency(userId || "anonymous", idempotencyKey, result.status, clonedBody);
        } else if (usesDatabaseIdempotency && idempotencyKey && result.status >= 500) {
          await releaseDatabaseIdempotency(userId || "anonymous", idempotencyKey);
        } else if (fallbackRedisLockKey && result.status >= 500) {
          await releaseIdempotency(fallbackRedisLockKey);
        }
        logger.info(`${req.method} ${pathname} -> ${result.status} (${durationMs}ms)`, "API", {
          requestId,
          status: result.status,
          durationMs,
        });
        return result;
      }

      const wrappedResponse = apiSuccess(result, undefined, 200, req);
      if (usesDatabaseIdempotency && idempotencyKey) {
        const wrappedPayload = await wrappedResponse.clone().json().catch(() => result);
        await completeDatabaseIdempotency(userId || "anonymous", idempotencyKey, 200, wrappedPayload);
      }

      logger.info(`${req.method} ${pathname} -> 200 (${durationMs}ms)`, "API", {
        requestId,
        durationMs,
      });
      return wrappedResponse;
    } catch (err: unknown) {
      const durationMs = Date.now() - startTime;
      const rawErrorMsg = err instanceof Error ? err.message : "Internal Server Error";
      if (usesDatabaseIdempotency && idempotencyKey) {
        await releaseDatabaseIdempotency(userId || "anonymous", idempotencyKey);
      }
      if (fallbackRedisLockKey) {
        await releaseIdempotency(fallbackRedisLockKey);
      }
      logger.error(`${req.method} ${pathname} failed after ${durationMs}ms: ${rawErrorMsg}`, "API", err, {
        requestId,
        userId,
      });

      const publicMsg = safeServerErrorMessage(rawErrorMsg, "An unexpected server error occurred.");
      return apiError(publicMsg, "INTERNAL_SERVER_ERROR", 500, undefined, req);
    }
  };

  return routeHandler as ApiRouteHandler<TParams>;
}
