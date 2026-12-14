import { logger } from "./logger";

let isSpawning = false;
let lastSpawnAttempt = 0;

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
      const check = cpMod.spawnSync(cmd, ["--version"], { stdio: "ignore", shell: isWin });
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
 * Returns Vercel Deployment Protection automation bypass headers for internal
 * server-to-server calls to the Python serverless function when configured.
 */
export function getPythonProtectionBypassHeaders(): Record<string, string> {
  const secret = (process.env.VERCEL_AUTOMATION_BYPASS_SECRET || "").trim();
  return secret ? { "x-vercel-protection-bypass": secret } : {};
}

/**
 * Checks if the Python calculation engine service is online and healthy.
 */
export async function isPythonServiceHealthy(baseUrl: string): Promise<boolean> {
  try {
    const bypassHeaders = getPythonProtectionBypassHeaders();
    const res = await fetch(`${baseUrl}/api/py/health`, {
      ...(Object.keys(bypassHeaders).length > 0 ? { headers: bypassHeaders } : {}),
      signal: AbortSignal.timeout(1500),
    });
    if (res.ok) {
      const data = await res.json().catch(() => null);
      return data?.status === "healthy" || res.status === 200;
    }
  } catch {
    // Service offline or timeout
  }
  return false;
}

/**
 * Ensures the Python calculation service is online.
 * In local development, if the service on 127.0.0.1:8000 is unreachable,
 * it attempts to auto-spawn `python python_service/main.py` in the background.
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

  // 3. Prevent duplicate concurrent spawn attempts
  const now = Date.now();
  if (isSpawning || now - lastSpawnAttempt < 8000) {
    await new Promise((r) => setTimeout(r, 2000));
    return isPythonServiceHealthy(baseUrl);
  }

  isSpawning = true;
  lastSpawnAttempt = now;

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
      shell: process.platform === "win32",
      env: {
        ...process.env,
        PYTHON_SERVICE_RELOAD: process.env.PYTHON_SERVICE_RELOAD || "0",
      },
    });

    child.unref();

    // Poll health endpoint for up to 5 seconds
    for (let i = 0; i < 10; i++) {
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
  }

  return isPythonServiceHealthy(baseUrl);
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
