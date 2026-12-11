#!/usr/bin/env node
import { existsSync } from "node:fs";
import { spawn, spawnSync } from "node:child_process";
import path from "node:path";

const rootDir = process.cwd();
const isWin = process.platform === "win32";

function canRun(cmd) {
  const res = spawnSync(cmd, ["--version"], { stdio: "ignore", shell: isWin });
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

const args = process.argv.slice(2);
const pythonExe = resolvePythonExecutable();
const child = spawn(pythonExe, args, {
  cwd: rootDir,
  stdio: "inherit",
  shell: isWin,
});

for (const sig of ["SIGINT", "SIGTERM"]) {
  process.on(sig, () => {
    if (!child.killed) {
      child.kill(sig);
    }
  });
}

child.on("error", (err) => {
  console.error(`Failed to launch Python (${pythonExe}): ${err.message}`);
  process.exit(1);
});

child.on("exit", (code, signal) => {
  if (signal) {
    process.kill(process.pid, signal);
    return;
  }
  process.exit(code ?? 0);
});
