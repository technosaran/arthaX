import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { VERIFICATION_TABLES } from "@/app/api/v1/workspace/wipe/route";
import {
  auditWipeTableCoverage,
  extractFnWipeUserTables,
  extractPublicTablesFromMigrations,
} from "../scripts/verifyFreshStartReadiness";

describe("January 2027 Fresh-Start & Master Wipe Table Coverage", () => {
  it("covers 100% of user-scoped public tables in both VERIFICATION_TABLES and fn_wipe_user_data", () => {
    const migrationsDir = path.resolve(process.cwd(), "supabase/migrations");
    const latestWipeMigration = fs.readFileSync(
      path.join(migrationsDir, "20261223000001_master_feature_expansion.sql"),
      "utf8"
    );

    const report = auditWipeTableCoverage({
      allMigrationTables: extractPublicTablesFromMigrations(migrationsDir),
      verificationTables: VERIFICATION_TABLES,
      sqlWipeTables: extractFnWipeUserTables(latestWipeMigration),
    });

    expect(report.totalMigrationTables).toBeGreaterThanOrEqual(57);
    expect(report.missingFromVerification).toEqual([]);
    expect(report.missingFromSqlWipe).toEqual([]);
    expect(report.extraInVerification).toEqual([]);
    expect(report.isComplete).toBe(true);
  });
});
