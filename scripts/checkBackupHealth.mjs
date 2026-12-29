#!/usr/bin/env node
/**
 * ArthaX Backup Schedule Freshness, Stalled-Queue & Artifact Retention Monitor
 *
 * Queries the GitHub Actions API (read-only via GITHUB_TOKEN) to detect:
 *   1. Missed scheduled backups (no completed `success` run within maxAgeHours, default 26h).
 *   2. Stalled `waiting` / `pending` / `queued` runs blocking the backup queue.
 *   3. Missing or expired `supabase-encrypted-backup-*` artifacts under retention.
 *
 * Never prints secrets or tokens. Safe to run in CI or locally with `--mock-json`.
 */

import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

export const DEFAULT_MAX_AGE_HOURS = 26;
export const DEFAULT_MIN_RETENTION_DAYS = 30;
export const BACKUP_WORKFLOW_FILE = "supabase_backup.yml";
export const BACKUP_ARTIFACT_PREFIX = "supabase-encrypted-backup-";

/**
 * Evaluate backup health against GitHub Actions runs and artifacts.
 * @param {object} [params]
 * @param {Array<Record<string, unknown>>} [params.runs]
 * @param {Array<Record<string, unknown>>} [params.artifacts]
 * @param {Date | string | number} [params.now]
 * @param {number} [params.maxAgeHours]
 * @param {number} [params.minActiveArtifacts]
 */
export function evaluateBackupHealth({
  runs = [],
  artifacts = [],
  now = new Date(),
  maxAgeHours = DEFAULT_MAX_AGE_HOURS,
  minActiveArtifacts = 1,
} = {}) {
  const nowMs = now instanceof Date ? now.getTime() : new Date(now).getTime();
  const maxAgeMs = maxAgeHours * 3600 * 1000;
  const issues = [];
  const warnings = [];

  const relevantRuns = runs.filter(
    (r) => r && (r.event === "schedule" || r.event === "workflow_dispatch")
  );

  const stalledRuns = relevantRuns.filter((r) =>
    ["waiting", "pending", "queued"].includes(String(r.status || "").toLowerCase())
  );
  if (stalledRuns.length > 0) {
    issues.push({
      code: "STALLED_BACKUP_QUEUE",
      severity: "P0",
      message: `${stalledRuns.length} backup run(s) stalled in waiting/pending/queued state: ${stalledRuns
        .map((r) => `#${r.id}(${r.status})`)
        .join(", ")}`,
    });
  }

  const completedSuccessRuns = relevantRuns
    .filter((r) => r.status === "completed" && r.conclusion === "success")
    .sort((a, b) => new Date(b.updated_at || b.created_at).getTime() - new Date(a.updated_at || a.created_at).getTime());

  const latestSuccess = completedSuccessRuns[0] || null;
  let lastSuccessAgeHours = null;

  if (!latestSuccess) {
    issues.push({
      code: "NO_SUCCESSFUL_BACKUP_FOUND",
      severity: "P0",
      message: "No completed successful production backup run found in recent workflow history.",
    });
  } else {
    const ts = new Date(latestSuccess.updated_at || latestSuccess.created_at).getTime();
    lastSuccessAgeHours = Math.round(((nowMs - ts) / 3600000) * 100) / 100;
    if (nowMs - ts > maxAgeMs) {
      issues.push({
        code: "MISSED_BACKUP_SCHEDULE",
        severity: "P0",
        message: `Latest successful backup run #${latestSuccess.id} is ${lastSuccessAgeHours}h old (exceeds ${maxAgeHours}h SLA).`,
      });
    }
  }

  const latestCompletedAny = relevantRuns
    .filter((r) => r.status === "completed")
    .sort((a, b) => new Date(b.updated_at || b.created_at).getTime() - new Date(a.updated_at || a.created_at).getTime())[0];

  if (latestCompletedAny && latestCompletedAny.conclusion !== "success") {
    issues.push({
      code: "LATEST_BACKUP_FAILED",
      severity: "P0",
      message: `Latest completed backup run #${latestCompletedAny.id} ended with conclusion='${latestCompletedAny.conclusion}'.`,
    });
  }

  const activeBackupArtifacts = artifacts.filter((a) => {
    if (!a || !String(a.name || "").startsWith(BACKUP_ARTIFACT_PREFIX)) return false;
    if (a.expired) return false;
    if (typeof a.size_in_bytes === "number" && a.size_in_bytes <= 0) return false;
    if (a.expires_at && new Date(a.expires_at).getTime() <= nowMs) return false;
    return true;
  });

  if (activeBackupArtifacts.length < minActiveArtifacts) {
    issues.push({
      code: "BACKUP_RETENTION_ARTIFACT_MISSING",
      severity: "P0",
      message: `Found ${activeBackupArtifacts.length} active non-expired '${BACKUP_ARTIFACT_PREFIX}*' artifact(s); expected >= ${minActiveArtifacts}.`,
    });
  } else {
    const newestArtifact = [...activeBackupArtifacts].sort(
      (a, b) => new Date(b.created_at || 0).getTime() - new Date(a.created_at || 0).getTime()
    )[0];
    if (newestArtifact?.created_at && newestArtifact?.expires_at) {
      const retentionDays =
        (new Date(newestArtifact.expires_at).getTime() - new Date(newestArtifact.created_at).getTime()) /
        (86400 * 1000);
      if (retentionDays < DEFAULT_MIN_RETENTION_DAYS - 1) {
        warnings.push({
          code: "SHORT_ARTIFACT_RETENTION",
          message: `Artifact ${newestArtifact.name} retention is ${retentionDays.toFixed(1)} days (< ${DEFAULT_MIN_RETENTION_DAYS} days).`,
        });
      }
    }
  }

  return {
    healthy: issues.length === 0,
    checkedAt: new Date(nowMs).toISOString(),
    maxAgeHours,
    latestSuccessRunId: latestSuccess?.id ?? null,
    lastSuccessAgeHours,
    activeArtifactCount: activeBackupArtifacts.length,
    stalledRunIds: stalledRuns.map((r) => r.id),
    issues,
    warnings,
  };
}

async function fetchGitHubJson(url, token) {
  const headers = {
    Accept: "application/vnd.github+json",
    "User-Agent": "arthaX-backup-health-check/1.0",
    "X-GitHub-Api-Version": "2022-11-28",
  };
  if (token) {
    headers.Authorization = `Bearer ${token}`;
  }
  const res = await fetch(url, {
    headers,
    signal: AbortSignal.timeout(15000),
  });
  if (!res.ok) {
    throw new Error(`GitHub API ${res.status} for ${url}`);
  }
  return res.json();
}

function parseArg(flag) {
  const idx = process.argv.indexOf(flag);
  if (idx === -1 || idx + 1 >= process.argv.length) return "";
  return process.argv[idx + 1];
}

async function main() {
  const mockPath = parseArg("--mock-json");
  const maxAgeHours = Number(parseArg("--max-age-hours") || process.env.BACKUP_MAX_AGE_HOURS || DEFAULT_MAX_AGE_HOURS);
  const warnOnly = process.argv.includes("--warn-only");

  let runs = [];
  let artifacts = [];

  if (mockPath) {
    const raw = JSON.parse(fs.readFileSync(mockPath, "utf8"));
    runs = Array.isArray(raw.workflow_runs) ? raw.workflow_runs : [];
    artifacts = Array.isArray(raw.artifacts) ? raw.artifacts : [];
  } else {
    const repo = (parseArg("--repo") || process.env.GITHUB_REPOSITORY || "").trim();
    const token = (process.env.GITHUB_TOKEN || process.env.GH_TOKEN || "").trim();
    if (!repo || !repo.includes("/")) {
      throw new Error("GITHUB_REPOSITORY (owner/repo) is required when --mock-json is not provided.");
    }
    const runsRes = await fetchGitHubJson(
      `https://api.github.com/repos/${repo}/actions/workflows/${BACKUP_WORKFLOW_FILE}/runs?per_page=25`,
      token
    );
    runs = Array.isArray(runsRes.workflow_runs) ? runsRes.workflow_runs : [];
    const collectedArtifacts = [];
    for (let page = 1; page <= 5; page += 1) {
      const pageRes = await fetchGitHubJson(
        `https://api.github.com/repos/${repo}/actions/artifacts?per_page=100&page=${page}`,
        token
      );
      const pageItems = Array.isArray(pageRes.artifacts) ? pageRes.artifacts : [];
      collectedArtifacts.push(...pageItems);
      if (pageItems.length < 100) break;
    }
    artifacts = collectedArtifacts;
  }

  const report = evaluateBackupHealth({ runs, artifacts, maxAgeHours });
  console.log(JSON.stringify(report, null, 2));

  for (const w of report.warnings) {
    console.warn(`::warning::${w.code}: ${w.message}`);
  }
  for (const issue of report.issues) {
    console.error(`::${warnOnly ? "warning" : "error"}::${issue.code}: ${issue.message}`);
  }

  if (!report.healthy && !warnOnly) {
    process.exit(1);
  }
}

const isDirectExecution =
  typeof process.argv[1] === "string" &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

if (isDirectExecution) {
  main().catch((err) => {
    console.error(`::error::Backup health check failed: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  });
}
