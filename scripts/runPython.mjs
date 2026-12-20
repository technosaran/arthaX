#!/usr/bin/env node
import { existsSync, rmSync } from "node:fs";
import { spawn, spawnSync } from "node:child_process";
import os from "node:os";
import path from "node:path";

const rootDir = process.cwd();
const isWin = process.platform === "win32";

function needsShellOnWindows(exe) {
  return isWin && /\.(?:cmd|bat)$/i.test(exe);
}

function isPytestInvocation(args) {
  if (args.length >= 2 && args[0] === "-m" && args[1] === "pytest") {
    return true;
  }
  const first = args[0] ? path.basename(args[0]).toLowerCase() : "";
  return first === "pytest" || first === "pytest.exe";
}

function hasBasetempArg(args) {
  return args.some((arg) => arg === "--basetemp" || arg.startsWith("--basetemp="));
}

function canRun(cmd) {
  const res = spawnSync(cmd, ["--version"], { stdio: "ignore", shell: needsShellOnWindows(cmd) });
  return res.status === 0;
}

function resolvePythonExecutable() {
  const explicit = (process.env.PYTHON_PATH || "").trim();
  if (explicit) return explicit;

  const venvCandidates = isWin
    ? [
        path.join(rootDir, ".venv", "Scripts", "python.exe"),
        path.join(rootDir, "venv", "Scripts", "python.exe"),
      ]
    : [
        path.join(rootDir, ".venv", "bin", "python"),
        path.join(rootDir, ".venv", "bin", "python3"),
        path.join(rootDir, "venv", "bin", "python"),
        path.join(rootDir, "venv", "bin", "python3"),
      ];

  for (const candidate of venvCandidates) {
    if (existsSync(candidate)) return candidate;
  }

  for (const cmd of isWin ? ["python", "py", "python3"] : ["python3", "python"]) {
    if (canRun(cmd)) return cmd;
  }

  return isWin ? "python" : "python3";
}

const rawArgs = process.argv.slice(2);
let autoBasetempDir = null;
const args = [...rawArgs];
if (isWin && isPytestInvocation(rawArgs) && !hasBasetempArg(rawArgs)) {
  // Avoid pytest's Windows %TEMP%\pytest-of-<user>\pytest-current dead-symlink PermissionError on teardown
  autoBasetempDir = path.join(os.tmpdir(), `arthax_pytest_${process.pid}_${Date.now()}`);
  args.push(`--basetemp=${autoBasetempDir}`);
}

const pythonExe = resolvePythonExecutable();
const childEnv = isPytestInvocation(rawArgs)
  ? {
      ...process.env,
      ARTHAX_DISABLE_DOTENV: process.env.ARTHAX_DISABLE_DOTENV || "1",
      ARTHAX_ENV: process.env.ARTHAX_ENV || "test",
      NODE_ENV: process.env.NODE_ENV || "test",
    }
  : process.env;
const child = spawn(pythonExe, args, {
  cwd: rootDir,
  env: childEnv,
  stdio: "inherit",
  shell: needsShellOnWindows(pythonExe),
});

function cleanupAutoBasetemp() {
  if (!autoBasetempDir) return;
  try {
    rmSync(autoBasetempDir, { recursive: true, force: true });
  } catch {
    // Ignore best-effort cleanup errors
  }
}

for (const sig of ["SIGINT", "SIGTERM"]) {
  process.on(sig, () => {
    if (!child.killed) {
      child.kill(sig);
    }
  });
}

child.on("error", (err) => {
  cleanupAutoBasetemp();
  console.error(`Failed to launch Python (${pythonExe}): ${err.message}`);
  process.exit(1);
});

child.on("exit", (code, signal) => {
  cleanupAutoBasetemp();
  if (signal) {
    process.kill(process.pid, signal);
    return;
  }
  process.exit(code ?? 0);
});
