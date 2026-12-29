/**
 * Zero-Secret Encryption Key Lineage & Safe Rotation Audit Script
 *
 * Inspects encrypted credential columns in the configured Supabase target DB
 * (default read-only `--audit`), reporting strictly aggregate key-lineage counts
 * (`enc_v1_primary`, `enc_v1_previous`, `enc_v1_legacy`, `plaintext`, `unreadable`)
 * without ever logging plaintext secrets, ciphertexts, or user IDs.
 *
 * Pass `--rotate --confirm-write` to re-encrypt legacy/previous/plaintext rows
 * under the active ENCRYPTION_MASTER_KEY with immediate round-trip verification.
 */

import { createClient } from "@supabase/supabase-js";
import {
  inspectEncryptionLineage,
  reEncryptToPrimaryMasterKey,
  type EncryptionKeyLineageSource,
} from "../src/utils/crypto";
import { validateEnvironmentIsolation } from "../src/utils/envIsolation";

interface TargetColumn {
  table: string;
  idCol: string;
  column: string;
  context: string;
}

const TARGET_COLUMNS: TargetColumn[] = [
  { table: "binance_integrations", idCol: "id", column: "api_secret", context: "binance-credentials" },
  { table: "gmail_integrations", idCol: "id", column: "access_token_encrypted", context: "gmail-tokens" },
  { table: "gmail_integrations", idCol: "id", column: "refresh_token_encrypted", context: "gmail-tokens" },
  { table: "statement_password_hints", idCol: "id", column: "encrypted_secret", context: "statement-passwords" },
  { table: "zerodha_integrations", idCol: "id", column: "api_secret", context: "broker-credentials" },
  { table: "zerodha_integrations", idCol: "id", column: "access_token", context: "broker-credentials" },
  { table: "zerodha_integrations", idCol: "id", column: "public_token", context: "broker-credentials" },
  { table: "zerodha_integrations", idCol: "id", column: "request_token", context: "broker-credentials" },
];

async function main() {
  const args = new Set(process.argv.slice(2));
  const shouldRotate = args.has("--rotate") && args.has("--confirm-write");

  const envCheck = validateEnvironmentIsolation({
    context: "server",
    requireSupabaseConfig: true,
  });
  if (shouldRotate && envCheck.arthaxEnv !== "production" && envCheck.arthaxEnv !== "staging") {
    console.error("Key rotation writes require explicit ARTHAX_ENV=staging or ARTHAX_ENV=production.");
    process.exit(1);
  }

  const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!supabaseUrl || !serviceKey) {
    console.error("NEXT_PUBLIC_SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY are required.");
    process.exit(1);
  }

  const supabase = createClient(supabaseUrl, serviceKey, {
    auth: { persistSession: false, autoRefreshToken: false },
  });

  const summary: Record<string, Record<EncryptionKeyLineageSource, number>> = {};
  let totalNeedsRotation = 0;
  let totalUnreadable = 0;
  let totalRotated = 0;
  let queryErrors = 0;

  for (const target of TARGET_COLUMNS) {
    const label = `${target.table}.${target.column}`;
    const counts: Record<EncryptionKeyLineageSource, number> = {
      empty: 0,
      plaintext: 0,
      enc_v1_primary: 0,
      enc_v1_previous: 0,
      enc_v1_legacy: 0,
      enc_v1_dev_fallback: 0,
      enc_v1_unreadable: 0,
    };

    const pageSize = 500;
    let offset = 0;
    while (true) {
      const { data, error } = await supabase
        .from(target.table)
        .select(`${target.idCol}, ${target.column}`)
        .order(target.idCol, { ascending: true })
        .range(offset, offset + pageSize - 1);

      if (error) {
        queryErrors += 1;
        console.warn(`Skipping ${label}: ${error.message}`);
        break;
      }

      const rows = (data || []) as unknown as Array<Record<string, unknown>>;
      for (const row of rows) {
        const rawVal = row[target.column];
        const strVal = typeof rawVal === "string" ? rawVal : null;
        const res = inspectEncryptionLineage(strVal, target.context);
        counts[res.keySource] += 1;

        if (res.keySource === "enc_v1_unreadable") {
          totalUnreadable += 1;
        }
        if (res.needsRotation) {
          totalNeedsRotation += 1;
          if (shouldRotate && row[target.idCol]) {
            const rot = reEncryptToPrimaryMasterKey(strVal, target.context);
            if (rot.rotated && rot.value) {
              const { error: updErr } = await supabase
                .from(target.table)
                .update({ [target.column]: rot.value })
                .eq(target.idCol, String(row[target.idCol]));
              if (!updErr) {
                totalRotated += 1;
              } else {
                console.error(`Rotation update failed on ${label}: ${updErr.message}`);
              }
            }
          }
        }
      }

      if (rows.length < pageSize) {
        break;
      }
      offset += pageSize;
    }

    summary[label] = counts;
  }

  console.log(
    JSON.stringify(
      {
        mode: shouldRotate ? "rotate" : "audit",
        hasPrimaryKey: Boolean(process.env.ENCRYPTION_MASTER_KEY?.trim()),
        hasPreviousKey: Boolean(process.env.ENCRYPTION_MASTER_KEY_PREVIOUS?.trim()),
        hasLegacyKey: Boolean(process.env.ENCRYPTION_LEGACY_KEY?.trim()),
        totalNeedsRotation,
        totalUnreadable,
        totalRotated,
        queryErrors,
        legacyKeySafeToRetire: queryErrors === 0 && totalNeedsRotation === 0 && totalUnreadable === 0,
        columns: summary,
      },
      null,
      2
    )
  );
}

main().catch((err) => {
  console.error("Lineage audit failed:", err instanceof Error ? err.message : String(err));
  process.exit(1);
});
