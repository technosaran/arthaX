import { logger } from "./logger";

export const DEFAULT_PYTHON_REQUEST_TIMEOUT_MS = 2500;
export const DEFAULT_PYTHON_HEALTH_TIMEOUT_MS = 1500;
const RECURRING_FAILURE_THRESHOLD = 3;
const PYTHON_CIRCUIT_OPEN_COOLDOWN_MS = 15_000;

let isSpawning = false;
let lastSpawnAttempt = 0;
let activeSpawnPromise: Promise<boolean> | null = null;
const circuitOpenUntilByUrl = new Map<string, number>();

interface PythonServiceTelemetry {
  totalRequests: number;
  totalFailures: number;
  consecutiveFailures: number;
  lastError: string | null;
  lastFailureAt: string | null;
  lastSuccessAt: string | null;
}

const telemetry: PythonServiceTelemetry = {
  totalRequests: 0,
  totalFailures: 0,
  consecutiveFailures: 0,
  lastError: null,
  lastFailureAt: null,
  lastSuccessAt: null,
};

function recordPythonSuccess(baseUrl?: string): void {
  telemetry.totalRequests += 1;
  telemetry.consecutiveFailures = 0;
  telemetry.lastSuccessAt = new Date().toISOString();
  if (baseUrl) {
    circuitOpenUntilByUrl.delete(baseUrl);
  } else {
    circuitOpenUntilByUrl.clear();
  }
}

function recordPythonFailure(
  context: string,
  errMessage: string,
  baseUrl?: string,
  tripCircuitBreaker = true
): void {
  telemetry.totalRequests += 1;
  telemetry.totalFailures += 1;
  telemetry.consecutiveFailures += 1;
  telemetry.lastError = errMessage;
  telemetry.lastFailureAt = new Date().toISOString();

  if (tripCircuitBreaker && baseUrl && telemetry.consecutiveFailures >= RECURRING_FAILURE_THRESHOLD) {
    circuitOpenUntilByUrl.set(baseUrl, Date.now() + PYTHON_CIRCUIT_OPEN_COOLDOWN_MS);
  }

  if (telemetry.consecutiveFailures >= RECURRING_FAILURE_THRESHOLD) {
    logger.error("Recurring Python calculation engine failures detected", "PythonServiceManager", {
      context,
      consecutiveFailures: telemetry.consecutiveFailures,
      totalFailures: telemetry.totalFailures,
      error: errMessage,
    });
  } else {
    logger.warn("Python calculation engine request failure", "PythonServiceManager", {
      context,
      consecutiveFailures: telemetry.consecutiveFailures,
      error: errMessage,
    });
  }
}

function isTimeoutError(err: unknown): boolean {
  if (err instanceof Error) {
    if (err.name === "TimeoutError" || err.name === "AbortError") return true;
    return /timed?\s*out|aborted/i.test(err.message);
  }
  return /timed?\s*out|aborted/i.test(String(err ?? ""));
}

export function getPythonServiceHealthStats(): Readonly<PythonServiceTelemetry> {
  return { ...telemetry };
}

export function resetPythonServiceHealthStatsForTests(): void {
  telemetry.totalRequests = 0;
  telemetry.totalFailures = 0;
  telemetry.consecutiveFailures = 0;
  telemetry.lastError = null;
  telemetry.lastFailureAt = null;
  telemetry.lastSuccessAt = null;
  isSpawning = false;
  lastSpawnAttempt = 0;
  activeSpawnPromise = null;
  circuitOpenUntilByUrl.clear();
}

function isProductionRuntime(): boolean {
  return (
    process.env.NODE_ENV === "production" ||
    Boolean(process.env.VERCEL) ||
    Boolean(process.env.VERCEL_ENV)
  );
}

function getDevBuiltinModule<T>(specifier: string): T | null {
  if (typeof process.getBuiltinModule !== "function") return null;
  try {
    return (process.getBuiltinModule(specifier) as T | undefined) ?? null;
  } catch {
    return null;
  }
}

export function resolvePythonExecutable(rootDir?: string): string {
  const explicit = (process.env.PYTHON_PATH || "").trim();
  if (explicit) return explicit;

  const isWin = process.platform === "win32";
  // Isolate local filesystem & process probing strictly to non-production dev/test runtimes
  // so Next.js/Turbopack production builds dead-code-eliminate fs/child_process/cwd tracing.
  if (isProductionRuntime()) {
    return isWin ? "python" : "python3";
  }

  const fsMod = getDevBuiltinModule<typeof import("node:fs")>("node:fs");
  const pathMod = getDevBuiltinModule<typeof import("node:path")>("node:path");
  const cpMod = getDevBuiltinModule<typeof import("node:child_process")>("node:child_process");

  const effectiveRoot = rootDir || process.cwd();
  if (fsMod && pathMod) {
    const venvCandidates = isWin
      ? [
          pathMod.join(effectiveRoot, ".venv", "Scripts", "python.exe"),
          pathMod.join(effectiveRoot, "venv", "Scripts", "python.exe"),
        ]
      : [
          pathMod.join(effectiveRoot, ".venv", "bin", "python"),
          pathMod.join(effectiveRoot, ".venv", "bin", "python3"),
          pathMod.join(effectiveRoot, "venv", "bin", "python"),
          pathMod.join(effectiveRoot, "venv", "bin", "python3"),
        ];

    for (const candidate of venvCandidates) {
      if (fsMod.existsSync(candidate)) return candidate;
    }
  }

  if (cpMod) {
    for (const cmd of isWin ? ["python", "py", "python3"] : ["python3", "python"]) {
      const needsShell = isWin && /\.(?:cmd|bat)$/i.test(cmd);
      const check = cpMod.spawnSync(cmd, ["--version"], { stdio: "ignore", shell: needsShell });
      if (check.status === 0) return cmd;
    }
  }

  return isWin ? "python" : "python3";
}

function isTrustedOriginFallback(raw: string): string | null {
  try {
    const parsed = new URL(raw);
    if (parsed.username || parsed.password) return null;
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return null;
    const host = parsed.hostname.toLowerCase();
    const isAllowed =
      host === "arthax.vercel.app" ||
      host === "arthax.technosaran.me" ||
      host.endsWith(".arthax.app") ||
      host === "arthax.app" ||
      (process.env.VERCEL_URL && host === process.env.VERCEL_URL.toLowerCase()) ||
      (process.env.VERCEL_BRANCH_URL && host === process.env.VERCEL_BRANCH_URL.toLowerCase()) ||
      (process.env.NEXT_PUBLIC_APP_URL && host === new URL(process.env.NEXT_PUBLIC_APP_URL).hostname.toLowerCase());
    if (!isAllowed || parsed.protocol !== "https:") return null;
    return parsed.origin;
  } catch {
    return null;
  }
}

/**
 * Resolves the active Python calculation service base URL across dev and Vercel deployments.
 */
export function getPythonServiceUrl(originFallback?: string): string {
  const explicit = process.env.PYTHON_BACKEND_URL || process.env.PYTHON_SERVICE_URL;
  if (explicit) return explicit.replace(/\/+$/, "");

  const isProd =
    process.env.NODE_ENV === "production" ||
    Boolean(process.env.VERCEL) ||
    Boolean(process.env.VERCEL_ENV);

  if (isProd) {
    const vettedOrigin = originFallback ? isTrustedOriginFallback(originFallback) : null;
    const fallback =
      vettedOrigin ||
      (process.env.VERCEL_URL ? `https://${process.env.VERCEL_URL}` : undefined) ||
      process.env.NEXT_PUBLIC_APP_URL ||
      "https://arthax.vercel.app";
    return fallback.replace(/\/+$/, "");
  }

  return "http://127.0.0.1:8000";
}

/**
 * Returns a trusted Vercel-hosted `/api/py` origin to fall back to when an
 * external `PYTHON_BACKEND_URL` (e.g. Render free tier) is asleep, OOMing, or
 * unreachable. Returns null in local dev or when already targeting Vercel.
 */
export function getVercelPythonFallbackUrl(currentBaseUrl?: string): string | null {
  if (!isProductionRuntime()) return null;

  const normalizedCurrent = (currentBaseUrl || "").trim().replace(/\/+$/, "").toLowerCase();
  if (normalizedCurrent.includes("127.0.0.1") || normalizedCurrent.includes("localhost")) {
    return null;
  }

  const candidates = [
    process.env.NEXT_PUBLIC_APP_URL || "",
    process.env.VERCEL_URL ? `https://${process.env.VERCEL_URL}` : "",
    "https://arthax.vercel.app",
  ];
  for (const candidate of candidates) {
    const vetted = candidate ? isTrustedOriginFallback(candidate) : null;
    if (vetted && vetted.toLowerCase() !== normalizedCurrent) {
      return vetted;
    }
  }
  return null;
}

/**
 * Returns Vercel Deployment Protection automation bypass headers for internal
 * server-to-server calls to the Python serverless function when configured.
 */
export function getPythonProtectionBypassHeaders(): Record<string, string> {
  const secret = (process.env.VERCEL_AUTOMATION_BYPASS_SECRET || "").trim();
  return secret ? { "x-vercel-protection-bypass": secret } : {};
}

export interface PythonReadinessOptions {
  timeoutMs?: number;
  healthPath?: string;
  headers?: Record<string, string>;
  skipCircuitBreaker?: boolean;
}

export interface PythonServiceReadiness {
  configured: boolean;
  reachable: boolean;
  healthy: boolean;
  ready: boolean;
  status: "healthy" | "degraded" | "unreachable" | "unconfigured";
  baseUrl: string;
  latencyMs: number;
  engineProvenance: string | null;
  consecutiveFailures: number;
  error?: string;
  payload?: Record<string, unknown> | null;
}

function isValidHealthPayload(data: unknown): data is Record<string, unknown> {
  if (!data || typeof data !== "object" || Array.isArray(data)) return false;
  const obj = data as Record<string, unknown>;
  if (obj.status !== "healthy") return false;
  if (typeof obj.ready === "boolean" && !obj.ready) return false;
  return true;
}

/**
 * Checks Python calculation service readiness, explicitly distinguishing:
 * - unconfigured (no baseUrl)
 * - unreachable (network/timeout/connection refused)
 * - degraded (reachable HTTP response, but non-200 or unhealthy/not-ready payload)
 * - healthy (2xx JSON with status === "healthy" and ready !== false)
 */
export async function checkPythonServiceReadiness(
  baseUrl: string,
  timeoutMsOrOptions: number | PythonReadinessOptions = DEFAULT_PYTHON_HEALTH_TIMEOUT_MS
): Promise<PythonServiceReadiness> {
  const opts: PythonReadinessOptions =
    typeof timeoutMsOrOptions === "number" ? { timeoutMs: timeoutMsOrOptions } : timeoutMsOrOptions || {};
  const timeoutMs =
    typeof opts.timeoutMs === "number" && Number.isFinite(opts.timeoutMs) && opts.timeoutMs > 0
      ? opts.timeoutMs
      : DEFAULT_PYTHON_HEALTH_TIMEOUT_MS;
  const rawHealthPath = (opts.healthPath || "/api/py/health").trim() || "/api/py/health";
  const healthPath = rawHealthPath.startsWith("/") ? rawHealthPath : `/${rawHealthPath}`;

  const normalizedUrl = (baseUrl || "").trim().replace(/\/+$/, "");
  if (!normalizedUrl) {
    return {
      configured: false,
      reachable: false,
      healthy: false,
      ready: false,
      status: "unconfigured",
      baseUrl: "",
      latencyMs: 0,
      engineProvenance: null,
      consecutiveFailures: telemetry.consecutiveFailures,
      error: "Python service URL is not configured",
      payload: null,
    };
  }

  const startMs = Date.now();
  try {
    const bypassHeaders = getPythonProtectionBypassHeaders();
    const requestHeaders: Record<string, string> = {
      Accept: "application/json",
      ...bypassHeaders,
      ...(opts.headers || {}),
    };
    const res = await fetch(`${normalizedUrl}${healthPath}`, {
      method: "GET",
      headers: requestHeaders,
      signal: AbortSignal.timeout(timeoutMs),
    });
    const latencyMs = Math.max(0, Date.now() - startMs);
    const rawData = await res.json().catch(() => null);
    const parsedObj =
      rawData && typeof rawData === "object" && !Array.isArray(rawData)
        ? (rawData as Record<string, unknown>)
        : null;
    const healthy = res.ok && isValidHealthPayload(parsedObj);
    const skipCircuitBreaker = opts.skipCircuitBreaker !== false;
    if (healthy) {
      recordPythonSuccess(normalizedUrl);
    } else {
      recordPythonFailure("health_check", `HTTP ${res.status} / invalid readiness payload`, normalizedUrl, !skipCircuitBreaker);
    }
    return {
      configured: true,
      reachable: true,
      healthy,
      ready: healthy,
      status: healthy ? "healthy" : "degraded",
      baseUrl: normalizedUrl,
      latencyMs,
      engineProvenance: typeof parsedObj?.engine_provenance === "string" ? parsedObj.engine_provenance : null,
      consecutiveFailures: telemetry.consecutiveFailures,
      payload: parsedObj,
      ...(healthy
        ? {}
        : {
            error: res.ok
              ? "Invalid or not-ready health payload"
              : `HTTP ${res.status} readiness check failed`,
          }),
    };
  } catch (err) {
    const latencyMs = Math.max(0, Date.now() - startMs);
    const errMessage = err instanceof Error ? err.message : String(err);
    recordPythonFailure("health_check", errMessage, normalizedUrl, !(opts.skipCircuitBreaker !== false));
    return {
      configured: true,
      reachable: false,
      healthy: false,
      ready: false,
      status: "unreachable",
      baseUrl: normalizedUrl,
      latencyMs,
      engineProvenance: null,
      consecutiveFailures: telemetry.consecutiveFailures,
      error: errMessage,
      payload: null,
    };
  }
}

/**
 * Checks if the Python calculation engine service is online and healthy.
 * Requires a valid JSON health payload (does not treat arbitrary HTTP 200 HTML/text as healthy).
 */
export async function isPythonServiceHealthy(baseUrl: string): Promise<boolean> {
  if (!baseUrl) return false;
  try {
    const bypassHeaders = getPythonProtectionBypassHeaders();
    const res = await fetch(`${baseUrl}/api/py/health`, {
      ...(Object.keys(bypassHeaders).length > 0 ? { headers: bypassHeaders } : {}),
      signal: AbortSignal.timeout(DEFAULT_PYTHON_HEALTH_TIMEOUT_MS),
    });
    if (res.ok) {
      const data = await res.json().catch(() => null);
      return isValidHealthPayload(data);
    }
  } catch {
    // Service offline or timeout
  }
  return false;
}

export interface PythonRequestOptions {
  baseUrl?: string;
  path: string;
  body?: unknown;
  method?: "GET" | "POST";
  headers?: Record<string, string>;
  getHeaders?: () => Record<string, string>;
  timeoutMs?: number;
  maxRetries?: number;
}

export interface PythonRequestResult<T = Record<string, unknown>> {
  ok: boolean;
  status: number;
  data: T | null;
  engineProvenance: "python_fastapi_afce";
  latencyMs: number;
  attempts: number;
  retryableFailure: boolean;
  error?: string;
}

function isRetryableStatus(status: number): boolean {
  return status === 502 || status === 503 || status === 504 || status === 408;
}

/**
 * Executes a validated HTTP request to the Python FastAPI calculation engine with
 * a 2.5s default timeout, bounded transient retry, response validation, engine
 * provenance tagging, and recurring-failure observability.
 */
export async function callPythonCalculationService<T extends Record<string, unknown> = Record<string, unknown>>(
  options: PythonRequestOptions
): Promise<PythonRequestResult<T>> {
  const baseUrl = (options.baseUrl !== undefined ? options.baseUrl : getPythonServiceUrl()).trim().replace(/\/+$/, "");
  const cleanPath = options.path.startsWith("/") ? options.path : `/${options.path}`;
  const method = options.method || "POST";
  if (!baseUrl) {
    const errMessage = "Python service URL is not configured";
    recordPythonFailure(cleanPath, errMessage);
    return {
      ok: false,
      status: 503,
      data: null,
      engineProvenance: "python_fastapi_afce",
      latencyMs: 0,
      attempts: 0,
      retryableFailure: true,
      error: errMessage,
    };
  }

  const circuitOpenUntil = circuitOpenUntilByUrl.get(baseUrl) ?? 0;
  if (circuitOpenUntil > Date.now()) {
    const errMessage = "Python calculation engine circuit open (cooling down after consecutive failures)";
    return {
      ok: false,
      status: 503,
      data: null,
      engineProvenance: "python_fastapi_afce",
      latencyMs: 0,
      attempts: 0,
      retryableFailure: true,
      error: errMessage,
    };
  }

  const timeoutMs =
    typeof options.timeoutMs === "number" && Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
      ? options.timeoutMs
      : DEFAULT_PYTHON_REQUEST_TIMEOUT_MS;
  const maxRetries =
    typeof options.maxRetries === "number" && Number.isInteger(options.maxRetries) && options.maxRetries >= 0
      ? Math.min(options.maxRetries, 3)
      : 1;

  const bypassHeaders = getPythonProtectionBypassHeaders();
  const baseRequestHeaders: Record<string, string> = {
    Accept: "application/json",
    ...(method === "POST" ? { "Content-Type": "application/json" } : {}),
    ...bypassHeaders,
    ...(options.headers || {}),
  };

  const startedAt = Date.now();
  let lastError = "Unknown Python service error";
  let lastStatus = 503;
  let attempts = 0;

  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    attempts = attempt + 1;
    const requestHeaders: Record<string, string> = options.getHeaders
      ? { ...baseRequestHeaders, ...options.getHeaders() }
      : baseRequestHeaders;
    try {
      const res = await fetch(`${baseUrl}${cleanPath}`, {
        method,
        headers: requestHeaders,
        ...(method === "POST" && options.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
        signal: AbortSignal.timeout(timeoutMs),
      });
      const resStatus = typeof res.status === "number" ? res.status : res.ok ? 200 : 500;
      lastStatus = resStatus;

      const parsed = await res.json().catch(() => null);
      if (res.ok) {
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
          lastError = `Invalid JSON object response from Python endpoint ${cleanPath}`;
          recordPythonFailure(cleanPath, lastError, baseUrl);
          return {
            ok: false,
            status: 502,
            data: null,
            engineProvenance: "python_fastapi_afce",
            latencyMs: Math.max(0, Date.now() - startedAt),
            attempts,
            retryableFailure: false,
            error: lastError,
          };
        }
        recordPythonSuccess(baseUrl);
        return {
          ok: true,
          status: resStatus,
          data: parsed as T,
          engineProvenance: "python_fastapi_afce",
          latencyMs: Math.max(0, Date.now() - startedAt),
          attempts,
          retryableFailure: false,
        };
      }

      const detail =
        parsed && typeof parsed === "object" && !Array.isArray(parsed)
          ? "detail" in parsed
            ? String((parsed as Record<string, unknown>).detail)
            : "error" in parsed
              ? String((parsed as Record<string, unknown>).error)
              : `HTTP ${resStatus}`
          : `HTTP ${resStatus}`;
      lastError = detail;

      if (!isRetryableStatus(resStatus) || attempt === maxRetries) {
        if (resStatus >= 500 || isRetryableStatus(resStatus)) {
          recordPythonFailure(cleanPath, lastError, baseUrl);
        }
        return {
          ok: false,
          status: resStatus,
          data: null,
          engineProvenance: "python_fastapi_afce",
          latencyMs: Math.max(0, Date.now() - startedAt),
          attempts,
          retryableFailure: isRetryableStatus(resStatus),
          error: lastError,
        };
      }
    } catch (err) {
      lastStatus = 503;
      lastError = err instanceof Error ? err.message : String(err);
      if (attempt === maxRetries || isTimeoutError(err)) {
        recordPythonFailure(cleanPath, lastError, baseUrl);
        return {
          ok: false,
          status: 503,
          data: null,
          engineProvenance: "python_fastapi_afce",
          latencyMs: Math.max(0, Date.now() - startedAt),
          attempts,
          retryableFailure: true,
          error: lastError,
        };
      }
    }

    await new Promise((r) => setTimeout(r, 75 * (attempt + 1)));
  }

  recordPythonFailure(cleanPath, lastError, baseUrl);
  return {
    ok: false,
    status: lastStatus,
    data: null,
    engineProvenance: "python_fastapi_afce",
    latencyMs: Math.max(0, Date.now() - startedAt),
    attempts,
    retryableFailure: true,
    error: lastError,
  };
}

/**
 * Builds the child-process environment for spawning the local Python service.
 * Strips Next.js's `PORT` (which `next dev` sets to 3000) so `python_service/main.py`
 * binds to the target port from `baseUrl` (default 8000) instead of colliding on 3000.
 */
export function buildPythonSpawnEnv(
  baseUrl: string,
  baseEnv: Record<string, string | undefined> = process.env
): NodeJS.ProcessEnv {
  const env: Record<string, string | undefined> = {
    ...baseEnv,
    PYTHON_SERVICE_RELOAD: baseEnv.PYTHON_SERVICE_RELOAD || "0",
  };
  delete env.PORT;

  let targetHost = "127.0.0.1";
  let targetPort = "8000";
  try {
    const parsed = new URL(baseUrl);
    if (parsed.port) {
      targetPort = parsed.port;
    }
    if (parsed.hostname && parsed.hostname !== "localhost") {
      targetHost = parsed.hostname;
    }
  } catch {
    // Keep defaults when baseUrl is not a full URL
  }

  env.PYTHON_SERVICE_PORT = (baseEnv.PYTHON_SERVICE_PORT || "").trim() || targetPort;
  env.PYTHON_SERVICE_HOST = (baseEnv.PYTHON_SERVICE_HOST || "").trim() || targetHost;
  return env as NodeJS.ProcessEnv;
}

/**
 * Ensures the Python calculation service is online.
 * In local development, if the service on 127.0.0.1:8000 is unreachable,
 * it attempts to auto-spawn `python python_service/main.py` in the background,
 * coalescing concurrent callers via an active spawn promise.
 */
export async function ensurePythonServiceOnline(baseUrl: string): Promise<boolean> {
  // 1. Fast check if already healthy
  if (await isPythonServiceHealthy(baseUrl)) {
    return true;
  }

  // 2. Only attempt local auto-spawn in local development environments
  if (isProductionRuntime()) {
    return false;
  }

  const isLocal =
    baseUrl.includes("127.0.0.1") ||
    baseUrl.includes("localhost") ||
    baseUrl.includes("0.0.0.0");

  if (!isLocal) {
    return false;
  }

  // 3. Coalesce concurrent spawn attempts so callers share the in-flight startup
  if (activeSpawnPromise) {
    return activeSpawnPromise;
  }

  const now = Date.now();
  if (isSpawning || now - lastSpawnAttempt < 8000) {
    return isPythonServiceHealthy(baseUrl);
  }

  isSpawning = true;
  lastSpawnAttempt = now;

  activeSpawnPromise = (async (): Promise<boolean> => {
    try {
      logger.info("Attempting to auto-start Python calculation engine service...", "PythonServiceManager");

      const { spawn } = await import(/* webpackIgnore: true, turbopackIgnore: true */ "node:child_process");
      const rootDir = process.cwd();
      const pythonExe = resolvePythonExecutable(rootDir);
      const entryScript = ["python_service", "main.py"].join("/");

      const child = spawn(pythonExe, [entryScript], {
        cwd: rootDir,
        detached: true,
        stdio: "ignore",
        shell: false,
        windowsHide: true,
        env: buildPythonSpawnEnv(baseUrl, process.env),
      });

      child.unref();

      // Poll health endpoint for up to 8 seconds (cold-start imports can exceed 5s on Windows)
      for (let i = 0; i < 16; i++) {
        await new Promise((r) => setTimeout(r, 500));
        if (await isPythonServiceHealthy(baseUrl)) {
          logger.info(`Python calculation engine service auto-started successfully on ${baseUrl}`, "PythonServiceManager");
          return true;
        }
      }
    } catch (err) {
      logger.warn("Failed to auto-spawn Python service", "PythonServiceManager", { error: String(err) });
    } finally {
      isSpawning = false;
      activeSpawnPromise = null;
    }

    return isPythonServiceHealthy(baseUrl);
  })();

  return activeSpawnPromise;
}

/**
 * Returns a descriptive error message indicating how to resolve an unreachable calculation engine.
 */
export function getCalculationEngineUnreachableMessage(baseUrl: string): string {
  if (baseUrl.includes("127.0.0.1") || baseUrl.includes("localhost")) {
    return "Calculation engine service (Python microservice on port 8000) is unreachable. If running locally, please run 'npm run dev:all' or start 'python python_service/main.py' in a separate terminal.";
  }
  return "Calculation engine service is unreachable. Please ensure the backend analytics service is online and try again.";
}
