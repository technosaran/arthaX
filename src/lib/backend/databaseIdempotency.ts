import { supabaseAdmin } from "@/utils/supabase/admin";
import { logger } from "@/utils/logger";
import crypto from "crypto";

export interface IdempotencyClaimResult {
  action:
    | "CLAIMED"
    | "RECLAIMED"
    | "LEASE_RENEWED"
    | "CACHED_RESPONSE"
    | "IN_FLIGHT_CONFLICT"
    | "REJECTED_MISMATCH"
    | "FALLBACK";
  isFirstAttempt: boolean;
  cachedResponse?: {
    status: number;
    body: unknown;
  };
  message?: string;
}

/**
 * Computes deterministic canonical SHA-256 fingerprint for a request payload.
 */
export function computeRequestFingerprint(payload: unknown): string {
  if (payload === null || payload === undefined) {
    return crypto.createHash("sha256").update("EMPTY_PAYLOAD").digest("hex");
  }

  let serialized: string;
  if (typeof payload === "string") {
    serialized = payload;
  } else {
    // Sort keys recursively for canonical JSON representation
    const canonicalize = (obj: unknown): unknown => {
      if (obj === null || typeof obj !== "object") return obj;
      if (obj instanceof Date) return obj.toISOString();
      if (Array.isArray(obj)) return obj.map(canonicalize);
      const record = obj as Record<string, unknown>;
      return Object.keys(record)
        .sort()
        .reduce<Record<string, unknown>>((acc, key) => {
          acc[key] = canonicalize(record[key]);
          return acc;
        }, {});
    };
    serialized = JSON.stringify(canonicalize(payload));
  }

  return crypto.createHash("sha256").update(serialized).digest("hex");
}

/**
 * Claims an idempotency key at the database level with transactional row locking.
 * Enforces:
 * 1. User-scoped isolation.
 * 2. Uniqueness of operation identifier.
 * 3. Payload fingerprint verification (detects payload tampering with reused key).
 * 4. Concurrent in-flight operation rejection.
 * 5. Replay of completed responses.
 */
export async function claimDatabaseIdempotency(
  userId: string,
  idempotencyKey: string,
  operationType: string,
  payload: unknown,
  leaseSeconds: number = 120
): Promise<IdempotencyClaimResult> {
  const fingerprint = computeRequestFingerprint(payload);

  try {
    const { data, error } = await supabaseAdmin.rpc("fn_claim_idempotency_key", {
      p_user_id: userId,
      p_key: idempotencyKey.trim(),
      p_operation_type: operationType,
      p_fingerprint: fingerprint,
      p_lease_seconds: leaseSeconds,
    });

    if (error) {
      const msg = String(error.message || "").toLowerCase();
      const isMissingRpc =
        error.code === "PGRST202" ||
        error.code === "42883" ||
        msg.includes("does not exist") ||
        msg.includes("could not find the function");
      const isProd = process.env.NODE_ENV === "production" || process.env.VERCEL_ENV === "production";

      if (!isMissingRpc && isProd) {
        logger.error("Database idempotency RPC failed in production (failing closed)", "IdempotencyGuard", error);
        const unavailableErr = new Error(`Database idempotency check failed: ${error.message}`);
        unavailableErr.name = "DatabaseIdempotencyUnavailableError";
        throw unavailableErr;
      }

      // In tests or environments where RPC is not yet applied, fallback gracefully
      logger.warn("Database idempotency RPC notice, falling back", "IdempotencyGuard", {
        error: error.message,
      });
      return { action: "FALLBACK", isFirstAttempt: true };
    }

    const res = data as {
      action?: IdempotencyClaimResult["action"];
      response_status?: number;
      response_body?: unknown;
      message?: string;
    } | null;
    if (res?.action === "CACHED_RESPONSE") {
      return {
        action: "CACHED_RESPONSE",
        isFirstAttempt: false,
        cachedResponse: {
          status: res.response_status || 200,
          body: res.response_body,
        },
      };
    }

    if (res?.action === "IN_FLIGHT_CONFLICT" || res?.action === "REJECTED_MISMATCH") {
      return {
        action: res.action,
        isFirstAttempt: false,
        message: res.message || "Idempotency conflict",
      };
    }

    return {
      action: res?.action || "CLAIMED",
      isFirstAttempt: true,
    };
  } catch (err: unknown) {
    if (err instanceof Error && err.name === "DatabaseIdempotencyUnavailableError") {
      throw err;
    }
    const isProd = process.env.NODE_ENV === "production" || process.env.VERCEL_ENV === "production";
    if (isProd) {
      logger.error("Database idempotency exception in production (failing closed)", "IdempotencyGuard", {
        error: err instanceof Error ? err.message : String(err),
      });
      const unavailableErr = new Error(
        `Database idempotency check failed: ${err instanceof Error ? err.message : String(err)}`
      );
      unavailableErr.name = "DatabaseIdempotencyUnavailableError";
      throw unavailableErr;
    }
    logger.warn("Exception during database idempotency claim", "IdempotencyGuard", {
      error: err instanceof Error ? err.message : String(err),
    });
    return { action: "FALLBACK", isFirstAttempt: true };
  }
}

/**
 * Persists the final execution result and status code into the database idempotency record.
 */
export async function completeDatabaseIdempotency(
  userId: string,
  idempotencyKey: string,
  responseStatus: number,
  responseBody: unknown
): Promise<void> {
  try {
    const { error } = await supabaseAdmin.rpc("fn_complete_idempotency_key", {
      p_user_id: userId,
      p_key: idempotencyKey.trim(),
      p_response_status: responseStatus,
      p_response_body: responseBody as Record<string, unknown>,
    });

    if (error) {
      logger.warn("Failed to complete database idempotency record", "IdempotencyGuard", {
        error: error.message,
      });
    }
  } catch (err: unknown) {
    logger.warn("Exception completing database idempotency record", "IdempotencyGuard", {
      error: err instanceof Error ? err.message : String(err),
    });
  }
}

/**
 * Releases an in-flight PROCESSING database idempotency lease when an execution
 * fails with a 5xx or throws an unhandled exception, allowing immediate safe retry.
 */
export async function releaseDatabaseIdempotency(
  userId: string,
  idempotencyKey: string
): Promise<void> {
  try {
    const { error } = await supabaseAdmin.rpc("fn_release_api_idempotency", {
      p_user_id: userId,
      p_key: idempotencyKey.trim(),
    });
    if (error) {
      logger.warn("Failed to release database idempotency lease", "IdempotencyGuard", {
        error: error.message,
      });
    }
  } catch (err: unknown) {
    logger.warn("Exception releasing database idempotency lease", "IdempotencyGuard", {
      error: err instanceof Error ? err.message : String(err),
    });
  }
}
