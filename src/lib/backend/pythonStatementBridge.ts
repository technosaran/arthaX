import { createServiceDelegationToken } from "@/utils/crypto";
import {
  ensurePythonServiceOnline,
  getPythonProtectionBypassHeaders,
  getPythonServiceUrl,
} from "@/utils/pythonService";

export interface PostPythonStatementOptions {
  endpointPath: string;
  userId: string;
  payload: unknown;
  timeoutMs: number;
  onWakeLog?: (err: unknown) => void;
}

export type PostPythonStatementResult =
  | { ok: true; response: Response; pythonServiceUrl: string }
  | { ok: false; pythonServiceUrl: string };

/**
 * Shared Python statement-parser transport with service delegation auth headers,
 * 502/503/504 gateway retry, and cold-start wake recovery.
 */
export async function postPythonStatementRequest(
  opts: PostPythonStatementOptions
): Promise<PostPythonStatementResult> {
  const pythonServiceUrl = getPythonServiceUrl();
  const internalKey = (process.env.INTERNAL_SERVICE_KEY || "").trim();

  const body = JSON.stringify(opts.payload);
  const callEndpoint = () => {
    // Mint a fresh single-use jti delegation token for each outbound attempt so retries never replay.
    const delegationToken = createServiceDelegationToken(opts.userId);
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      Accept: "application/json",
      "X-User-Id": opts.userId,
      ...(typeof getPythonProtectionBypassHeaders === "function" ? getPythonProtectionBypassHeaders() : {}),
      ...(internalKey ? { "X-Internal-Service-Key": internalKey } : {}),
      ...(delegationToken ? { "X-Service-Delegation-Token": delegationToken } : {}),
    };
    return fetch(`${pythonServiceUrl}${opts.endpointPath}`, {
      method: "POST",
      headers,
      body,
      signal: AbortSignal.timeout(opts.timeoutMs),
    });
  };

  let pyRes: Response;
  try {
    pyRes = await callEndpoint();
    if (!pyRes.ok && (pyRes.status === 502 || pyRes.status === 503 || pyRes.status === 504)) {
      const isTest = process.env.NODE_ENV === "test" || Boolean(process.env.VITEST);
      if (!isTest) {
        await new Promise((r) => setTimeout(r, 3500));
      }
      pyRes = await callEndpoint();
    }
    return { ok: true, response: pyRes, pythonServiceUrl };
  } catch (err) {
    opts.onWakeLog?.(err);
    const recovered = await ensurePythonServiceOnline(pythonServiceUrl);
    if (!recovered) {
      return { ok: false, pythonServiceUrl };
    }
    try {
      pyRes = await callEndpoint();
      return { ok: true, response: pyRes, pythonServiceUrl };
    } catch {
      return { ok: false, pythonServiceUrl };
    }
  }
}
