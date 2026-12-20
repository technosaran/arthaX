#!/usr/bin/env node
/**
 * ArthaX Backup Restore Destination Guard
 *
 * Enforces explicit target-environment and Supabase project-reference validation
 * before any database restore drill or recovery command runs.
 */

import { pathToFileURL } from "node:url";

export const PRODUCTION_REF = "fvpfzbuoizzjwgekuhot";
export const STAGING_REF = "vpqsjvnfiilxxqpnfbqb";
export const EPHEMERAL_ALLOWED_HOSTS = new Set([
  "127.0.0.1",
  "localhost",
  "::1",
  "ephemeral-restore-db",
  "postgres",
]);

function norm(val) {
  return typeof val === "string" ? val.trim() : "";
}

export function extractSupabaseRefFromHostOrUrl(raw) {
  const clean = norm(raw).toLowerCase();
  if (!clean) return null;
  let host = clean;
  if (clean.includes("://")) {
    try {
      host = new URL(clean).hostname.toLowerCase();
    } catch {
      return null;
    }
  }
  if (host.startsWith("db.") && host.endsWith(".supabase.co")) {
    return host.slice(3, -".supabase.co".length) || null;
  }
  if (host.endsWith(".supabase.co")) {
    return host.slice(0, -".supabase.co".length) || null;
  }
  return null;
}

export function validateRestoreDestination({
  targetEnv,
  pgHost = "",
  projectRef = "",
  confirmStagingRestore = "",
  confirmProductionRestore = "",
  productionApprovalRef = "",
}) {
  const envMode = norm(targetEnv).toLowerCase();
  const host = norm(pgHost).toLowerCase();
  const inferredRef = extractSupabaseRefFromHostOrUrl(host);
  const resolvedRef = (norm(projectRef) || inferredRef || "").toLowerCase();

  if (!["ephemeral", "staging", "production"].includes(envMode)) {
    throw new Error(
      `[Restore Guard] Invalid restore targetEnv "${envMode}". Must be ephemeral, staging, or production.`
    );
  }

  if (envMode === "ephemeral") {
    if (
      host.includes(PRODUCTION_REF) ||
      host.includes(STAGING_REF) ||
      host.includes("supabase.co") ||
      host.includes("supabase.com")
    ) {
      throw new Error(
        `[Restore Guard] Refusing ephemeral restore against hosted database host "${host}".`
      );
    }
    if (!EPHEMERAL_ALLOWED_HOSTS.has(host)) {
      throw new Error(
        `[Restore Guard] Ephemeral restore requires a local/container PGHOST (${Array.from(EPHEMERAL_ALLOWED_HOSTS).join(", ")}), got "${host || "(empty)"}".`
      );
    }
    return { targetEnv: "ephemeral", host, projectRef: null };
  }

  if (envMode === "staging") {
    if (host.includes(PRODUCTION_REF) || resolvedRef === PRODUCTION_REF) {
      throw new Error(
        `[Restore Guard] Refusing staging restore targeting production project "${PRODUCTION_REF}".`
      );
    }
    if (resolvedRef !== STAGING_REF) {
      throw new Error(
        `[Restore Guard] Staging restore requires project ref "${STAGING_REF}", got "${resolvedRef || "(empty)"}".`
      );
    }
    if (norm(confirmStagingRestore) !== "YES") {
      throw new Error(
        "[Restore Guard] Staging restore requires explicit CONFIRM_STAGING_RESTORE=YES."
      );
    }
    return { targetEnv: "staging", host, projectRef: resolvedRef };
  }

  // Production restore requires explicit dual confirmation & approval reference
  if (resolvedRef === STAGING_REF || host.includes(STAGING_REF)) {
    throw new Error(
      `[Restore Guard] Production restore cannot target staging project "${STAGING_REF}".`
    );
  }
  if (EPHEMERAL_ALLOWED_HOSTS.has(host) && !resolvedRef) {
    throw new Error("[Restore Guard] Production restore cannot target localhost.");
  }
  if (resolvedRef !== PRODUCTION_REF) {
    throw new Error(
      `[Restore Guard] Production restore requires project ref "${PRODUCTION_REF}", got "${resolvedRef || "(empty)"}".`
    );
  }
  if (norm(confirmProductionRestore) !== "YES") {
    throw new Error(
      "[Restore Guard] Production restore requires explicit CONFIRM_PRODUCTION_RESTORE=YES."
    );
  }
  if (norm(productionApprovalRef).length < 4) {
    throw new Error(
      "[Restore Guard] Production restore requires non-empty PRODUCTION_RESTORE_APPROVAL_ID (ticket/run approval)."
    );
  }
  return { targetEnv: "production", host, projectRef: resolvedRef };
}

function main() {
  const args = process.argv.slice(2);
  const getArg = (flag) => {
    const idx = args.indexOf(flag);
    return idx !== -1 && idx + 1 < args.length ? args[idx + 1] : "";
  };
  const result = validateRestoreDestination({
    targetEnv: getArg("--target-env") || process.env.RESTORE_TARGET_ENV || "ephemeral",
    pgHost: getArg("--host") || process.env.PGHOST || "",
    projectRef: getArg("--project-ref") || process.env.RESTORE_PROJECT_REF || "",
    confirmStagingRestore: process.env.CONFIRM_STAGING_RESTORE || "",
    confirmProductionRestore: process.env.CONFIRM_PRODUCTION_RESTORE || "",
    productionApprovalRef: process.env.PRODUCTION_RESTORE_APPROVAL_ID || "",
  });
  console.log(`[Restore Guard] Destination validated: env=${result.targetEnv}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    main();
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  }
}
