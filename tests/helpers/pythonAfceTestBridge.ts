import { spawn, spawnSync, type ChildProcessWithoutNullStreams } from "node:child_process";
import path from "node:path";
import { resolvePythonExecutable } from "@/utils/pythonService";

const BRIDGE_SCRIPT = path.resolve(process.cwd(), "tests/helpers/afce_test_bridge.py");

export interface BridgeResponse<T = Record<string, unknown>> {
  id?: string;
  ok: boolean;
  status: number;
  data?: T;
  error?: string;
}

let persistentProc: ChildProcessWithoutNullStreams | null = null;
let stdoutBuf = "";
let reqCounter = 0;
const pending = new Map<
  string,
  { resolve: (res: BridgeResponse) => void; reject: (err: Error) => void }
>();

function ensureWorker(): ChildProcessWithoutNullStreams {
  if (persistentProc && !persistentProc.killed && persistentProc.exitCode === null) {
    return persistentProc;
  }
  const pyExe = resolvePythonExecutable();
  if (!pyExe) {
    throw new Error("Python executable not found for Python AFCE test bridge");
  }
  const proc = spawn(pyExe, ["-u", BRIDGE_SCRIPT], { stdio: ["pipe", "pipe", "pipe"] });
  proc.unref();
  (proc.stdout as unknown as { unref?: () => void }).unref?.();
  (proc.stderr as unknown as { unref?: () => void }).unref?.();
  (proc.stdin as unknown as { unref?: () => void }).unref?.();

  proc.stdout.setEncoding("utf8");
  proc.stdout.on("data", (chunk: string) => {
    stdoutBuf += chunk;
    let idx: number;
    while ((idx = stdoutBuf.indexOf("\n")) >= 0) {
      const line = stdoutBuf.slice(0, idx).trim();
      stdoutBuf = stdoutBuf.slice(idx + 1);
      if (!line) continue;
      try {
        const parsed = JSON.parse(line) as BridgeResponse;
        const entry = parsed.id ? pending.get(parsed.id) : undefined;
        if (entry && parsed.id) {
          pending.delete(parsed.id);
          entry.resolve(parsed);
        }
      } catch {
        // ignore non-JSON diagnostic lines
      }
    }
  });

  proc.on("exit", (code) => {
    if (persistentProc === proc) persistentProc = null;
    for (const [id, entry] of pending.entries()) {
      pending.delete(id);
      entry.reject(new Error(`afce_test_bridge worker exited prematurely (code=${code})`));
    }
  });

  persistentProc = proc;
  return proc;
}

export async function callPythonAfceWorker(payload: {
  kind?: "asgi" | "fn";
  method?: "GET" | "POST";
  path?: string;
  body?: Record<string, unknown>;
  fn?: string;
  args?: Record<string, unknown>;
  userId?: string;
}): Promise<BridgeResponse> {
  const proc = ensureWorker();
  const id = `w_${++reqCounter}`;
  return new Promise((resolve, reject) => {
    pending.set(id, { resolve, reject });
    proc.stdin.write(JSON.stringify({ id, ...payload }) + "\n");
  });
}

export async function callPythonAfceAsgi<T = Record<string, unknown>>(
  apiPath: string,
  body: Record<string, unknown>,
  userId = "11111111-1111-4111-8111-111111111111"
): Promise<T> {
  const res = await callPythonAfceWorker({
    kind: "asgi",
    method: "POST",
    path: apiPath.startsWith("/") ? apiPath : `/api/py/${apiPath}`,
    body,
    userId,
  });
  if (!res.ok || !res.data) {
    throw new Error(res.error || `Python ASGI ${apiPath} failed with status ${res.status}`);
  }
  const raw = res.data as Record<string, unknown>;
  return ((raw.data as Record<string, unknown> | undefined) ??
    (raw.result as Record<string, unknown> | undefined) ??
    raw) as T;
}

export async function invokePythonAfceViaTestBridge<T = Record<string, unknown>>(params: {
  path: string;
  userId?: string;
  method?: "GET" | "POST";
  body?: Record<string, unknown>;
}): Promise<{
  ok: boolean;
  status: number;
  data?: T;
  error?: string;
  code?: "SERVICE_UNAVAILABLE" | "VALIDATION_ERROR" | "PYTHON_ERROR";
  engineProvenance: string;
  latencyMs: number;
}> {
  const start = Date.now();
  const res = await callPythonAfceWorker({
    kind: "asgi",
    method: params.method ?? "POST",
    path: params.path.startsWith("/") ? params.path : `/${params.path}`,
    body: params.body,
    userId: params.userId,
  });
  return {
    ok: res.ok,
    status: res.status,
    data: res.data as T | undefined,
    error: res.error,
    code: res.ok ? undefined : res.status === 422 ? "VALIDATION_ERROR" : "PYTHON_ERROR",
    engineProvenance: "python_fastapi_afce",
    latencyMs: Date.now() - start,
  };
}

export async function callPythonAfceFn<T = unknown>(
  fn: string,
  args: Record<string, unknown>
): Promise<T> {
  const res = await callPythonAfceWorker({ kind: "fn", fn, args });
  if (!res.ok) {
    throw new Error(res.error || `Python AFCE fn '${fn}' failed`);
  }
  return res.data as T;
}

export function callPythonAfceBatchSync(
  requests: Array<{
    id?: string;
    kind?: "asgi" | "fn";
    method?: "GET" | "POST";
    path?: string;
    body?: Record<string, unknown>;
    fn?: string;
    args?: Record<string, unknown>;
    userId?: string;
  }>
): BridgeResponse[] {
  const pyExe = resolvePythonExecutable();
  if (!pyExe) {
    throw new Error("Python executable not found for Python AFCE test bridge");
  }
  const input =
    requests.map((r, i) => JSON.stringify({ id: r.id ?? String(i), ...r })).join("\n") + "\n";

  const res = spawnSync(pyExe, [BRIDGE_SCRIPT], {
    input,
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
  });

  if (res.status !== 0) {
    throw new Error(`afce_test_bridge.py failed (exit ${res.status}): ${res.stderr || res.stdout}`);
  }

  return (res.stdout || "")
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean)
    .map((l) => JSON.parse(l) as BridgeResponse);
}

export function callPythonAfceAsgiSync<T = Record<string, unknown>>(
  apiPath: string,
  body: Record<string, unknown>,
  userId = "11111111-1111-4111-8111-111111111111"
): T {
  const [res] = callPythonAfceBatchSync([
    {
      kind: "asgi",
      method: "POST",
      path: apiPath.startsWith("/") ? apiPath : `/api/py/${apiPath}`,
      body,
      userId,
    },
  ]);
  if (!res?.ok || !res.data) {
    throw new Error(res?.error || `Python ASGI ${apiPath} failed with status ${res?.status}`);
  }
  const raw = res.data as Record<string, unknown>;
  return ((raw.data as Record<string, unknown> | undefined) ??
    (raw.result as Record<string, unknown> | undefined) ??
    raw) as T;
}

export function callPythonAfceFnSync<T = unknown>(
  fn: string,
  args: Record<string, unknown>
): T {
  const [res] = callPythonAfceBatchSync([{ kind: "fn", fn, args }]);
  if (!res?.ok) {
    throw new Error(res?.error || `Python AFCE fn '${fn}' failed`);
  }
  return res.data as T;
}
