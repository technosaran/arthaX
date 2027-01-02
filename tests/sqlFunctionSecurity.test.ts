import { describe, it, expect } from "vitest";
import fs from "fs";
import path from "path";

describe("SQL Function Security & Authorization Suite", () => {
  const migrationPath = path.join(
    process.cwd(),
    "supabase/migrations/20261125000000_secure_ledger_and_transfer_reconciliation.sql"
  );
  let migrationSql: string;

  try {
    migrationSql = fs.readFileSync(migrationPath, "utf8");
  } catch {
    migrationSql = "";
  }

  describe("DDL & Security Policy Invariants", () => {
    it("enforces safe search_path = public, pg_temp on both SECURITY DEFINER functions", () => {
      const matches = migrationSql.match(/SET search_path = public, pg_temp/gi);
      expect(matches).not.toBeNull();
      expect(matches!.length).toBeGreaterThanOrEqual(2);
    });

    it("revokes execute privileges from PUBLIC and anon on both functions", () => {
      expect(migrationSql).toMatch(/REVOKE ALL ON FUNCTION public\.fn_sync_canonical_transaction_to_ledger.*?FROM PUBLIC;/i);
      expect(migrationSql).toMatch(/REVOKE ALL ON FUNCTION public\.fn_sync_canonical_transaction_to_ledger.*?FROM anon;/i);
      expect(migrationSql).toMatch(/REVOKE ALL ON FUNCTION public\.fn_reconcile_internal_transfers.*?FROM PUBLIC;/i);
      expect(migrationSql).toMatch(/REVOKE ALL ON FUNCTION public\.fn_reconcile_internal_transfers.*?FROM anon;/i);
    });

    it("grants execute privileges strictly to authenticated and service_role", () => {
      expect(migrationSql).toMatch(/GRANT EXECUTE ON FUNCTION public\.fn_sync_canonical_transaction_to_ledger.*?TO authenticated;/i);
      expect(migrationSql).toMatch(/GRANT EXECUTE ON FUNCTION public\.fn_sync_canonical_transaction_to_ledger.*?TO service_role;/i);
      expect(migrationSql).toMatch(/GRANT EXECUTE ON FUNCTION public\.fn_reconcile_internal_transfers.*?TO authenticated;/i);
      expect(migrationSql).toMatch(/GRANT EXECUTE ON FUNCTION public\.fn_reconcile_internal_transfers.*?TO service_role;/i);
    });

    it("defines 1-to-1 uniqueness index on canonical_transactions.transfer_counterpart_id", () => {
      expect(migrationSql).toMatch(/CREATE UNIQUE INDEX IF NOT EXISTS uq_canonical_tx_transfer_counterpart/i);
      expect(migrationSql).toMatch(/ON public\.canonical_transactions\(transfer_counterpart_id\)/i);
    });
  });
});
