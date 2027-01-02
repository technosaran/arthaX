import { describe, it, expect } from "vitest";
import { PGlite } from "@electric-sql/pglite";
import fs from "fs";
import path from "path";

async function setupInvestmentDb() {
  const db = new PGlite();

  await db.exec(`
    DO $$ BEGIN
      IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN CREATE ROLE anon; END IF;
      IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN CREATE ROLE authenticated; END IF;
      IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN CREATE ROLE service_role; END IF;
    END $$;

    CREATE SCHEMA IF NOT EXISTS auth;
    CREATE OR REPLACE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS $$
      SELECT nullif(current_setting('request.jwt.claim.sub', true), '')::uuid;
    $$;
    CREATE OR REPLACE FUNCTION auth.role() RETURNS text LANGUAGE sql STABLE AS $$
      SELECT coalesce(nullif(current_setting('request.jwt.claim.role', true), ''), '');
    $$;
    CREATE OR REPLACE FUNCTION public.fn_get_caller_role()
    RETURNS text LANGUAGE sql STABLE AS $$
      SELECT coalesce(
        nullif(current_setting('request.jwt.claim.role', true), ''),
        nullif(auth.role(), ''),
        nullif(current_setting('role', true), ''),
        ''
      );
    $$;

    CREATE TABLE IF NOT EXISTS public.accounts (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      user_id text NOT NULL,
      name text NOT NULL,
      type text NOT NULL DEFAULT 'Savings Account',
      balance numeric(15, 2) NOT NULL DEFAULT 0.00
    );

    CREATE TABLE IF NOT EXISTS public.gmail_integrations (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      user_id text NOT NULL,
      email_address text,
      sync_status text DEFAULT 'ACTIVE',
      last_sync_at timestamptz
    );
  `);

  const runSqlFile = async (rel: string) => {
    const sql = fs.readFileSync(path.resolve(process.cwd(), rel), "utf8");
    await db.exec(sql);
  };

  await runSqlFile("supabase/migrations/20261114000002_create_stocks_tracker.sql");
  await runSqlFile("supabase/migrations/20261114000004_create_mutual_funds_tracker.sql");
  await runSqlFile("supabase/migrations/20261130000006_mutual_fund_tax_metadata.sql");

  // Base bond tables (from supabase_schema.sql)
  await db.exec(`
    CREATE TABLE IF NOT EXISTS public.bond_holdings (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      user_id text NOT NULL DEFAULT coalesce(auth.uid()::text, 'default_user'),
      isin text NOT NULL,
      name text NOT NULL,
      issuer_name text NOT NULL,
      bond_type text NOT NULL DEFAULT 'CORPORATE',
      platform text NOT NULL DEFAULT 'INDIABONDS',
      demat_account_id uuid REFERENCES public.accounts(id) ON DELETE SET NULL,
      demat_broker text NOT NULL DEFAULT 'ZERODHA',
      face_value numeric(15, 2) NOT NULL DEFAULT 1000.00,
      quantity numeric(14, 4) NOT NULL DEFAULT 1 CHECK (quantity >= 0),
      avg_buy_price numeric(15, 2) NOT NULL DEFAULT 1000.00,
      invested_amount numeric(15, 2) NOT NULL DEFAULT 0,
      current_price numeric(15, 2) NULL,
      coupon_rate numeric(6, 3) NOT NULL DEFAULT 0,
      ytm numeric(6, 3) NULL,
      coupon_frequency text NOT NULL DEFAULT 'ANNUAL',
      next_coupon_date date NULL,
      maturity_date date NOT NULL DEFAULT '2099-12-31',
      issue_date date NULL,
      credit_rating text NULL DEFAULT 'CRISIL AAA',
      rating_agency text NULL DEFAULT 'CRISIL',
      seniority text NOT NULL DEFAULT 'SENIOR_SECURED',
      tax_status text NOT NULL DEFAULT 'TAXABLE',
      order_reference text NULL,
      notes text NULL,
      created_at timestamptz NOT NULL DEFAULT timezone('utc'::text, now()),
      updated_at timestamptz NOT NULL DEFAULT timezone('utc'::text, now()),
      CONSTRAINT uq_user_bond_isin UNIQUE (user_id, isin)
    );
    CREATE TABLE IF NOT EXISTS public.bond_transactions (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      user_id text NOT NULL DEFAULT coalesce(auth.uid()::text, 'default_user'),
      holding_id uuid REFERENCES public.bond_holdings(id) ON DELETE CASCADE,
      isin text NOT NULL,
      type text NOT NULL CHECK (type IN ('BUY', 'SELL', 'COUPON_PAYOUT', 'MATURITY_REDEMPTION')),
      quantity numeric(14, 4) NOT NULL DEFAULT 1 CHECK (quantity > 0),
      price numeric(15, 2) NOT NULL DEFAULT 0,
      amount numeric(15, 2) NOT NULL DEFAULT 0,
      platform text NOT NULL DEFAULT 'INDIABONDS',
      demat_account_id uuid REFERENCES public.accounts(id) ON DELETE SET NULL,
      transaction_date date NOT NULL DEFAULT current_date,
      notes text NULL,
      created_at timestamptz NOT NULL DEFAULT timezone('utc'::text, now())
    );
  `);

  await runSqlFile("supabase/migrations/20261130000008_harden_mf_provenance_and_catchup_status.sql");
  await runSqlFile("supabase/migrations/20261206120000_investment_ingestion_reconciliation.sql");
  await runSqlFile("supabase/migrations/20261206130000_harden_investment_constraints_and_rpc.sql");
  await runSqlFile("supabase/migrations/20261206140000_investment_quarantine_approval_and_conflict_guard.sql");
  await runSqlFile("supabase/migrations/20261207000000_allow_reingest_blocked_investment_statements.sql");
  await runSqlFile("supabase/migrations/20270102000001_prevent_zero_qty_stock_holding_on_sell.sql");

  return db;
}

describe("Investment Ingestion Schema & Atomic Reconciliation RPC", () => {
  it("supports multi-demat isolation, dedup_hash idempotency, corporate actions, RTA provenance, and zerodha_api freshness guard", async () => {
    const db = await setupInvestmentDb();
    const userId = "11111111-1111-4111-8111-111111111111";

    await db.exec(`SET request.jwt.claim.role = 'service_role';`);

    // Seed an active Zerodha API holding synced on 2026-12-05
    await db.query(
      `INSERT INTO public.stock_holdings (user_id, symbol, exchange, company_name, isin, demat_account, source, quantity, avg_buy_price, last_synced_at)
       VALUES ($1, 'RELIANCE', 'NSE', 'Reliance Industries Ltd', 'INE002A01018', 'ZERODHA', 'zerodha_api', 15, 2500, '2026-12-05T10:00:00Z')`,
      [userId]
    );

    const payloadHoldings = JSON.stringify([
      // Older CAS snapshot for ZERODHA demat should NOT clobber live qty=15
      {
        asset_class: "STOCK",
        isin: "INE002A01018",
        symbol: "RELIANCE",
        exchange: "NSE",
        name: "Reliance Industries Ltd",
        demat_account: "ZERODHA",
        quantity: 10,
        avg_cost: 2400,
      },
      // Second demat (GROWW) for the SAME ISIN must coexist separately
      {
        asset_class: "STOCK",
        isin: "INE002A01018",
        symbol: "RELIANCE",
        exchange: "NSE",
        name: "Reliance Industries Ltd",
        demat_account: "12088700-99887766",
        quantity: 4,
        avg_cost: 2600,
      },
      // Mutual fund from official CAS with AMFI enrichment
      {
        asset_class: "MUTUAL_FUND",
        isin: "INF879O01027",
        scheme_code: "122639",
        name: "Parag Parikh Flexi Cap Fund Direct Growth",
        fund_house: "PPFAS Mutual Fund",
        category: "Flexi Cap",
        plan_type: "Direct",
        dividend_option: "Growth",
        folio_number: "123456/78",
        quantity: 100,
        avg_cost: 80,
        invested_amount: 8000,
        current_price: 86.5,
        rta_verified: true,
        classification_source: "RTA_VERIFIED",
        provenance_record: { isin: "INF879O01027", amfi_code: "122639" },
      },
      // Bond holding
      {
        asset_class: "BOND",
        isin: "INE134E08KJ9",
        name: "PFC 7.50% 2033",
        issuer_name: "Power Finance Corp",
        bond_type: "CORPORATE",
        demat_account: "12088700-99887766",
        quantity: 5,
        avg_cost: 10000,
        invested_amount: 50000,
        coupon_rate: 7.5,
        maturity_date: "2033-04-15",
      },
    ]);

    const payloadTxs = JSON.stringify([
      {
        asset_class: "STOCK",
        isin: "INE002A01018",
        symbol_or_scheme: "RELIANCE",
        demat_account: "ZERODHA",
        tx_date: "2026-11-10",
        tx_type: "BUY",
        units: 10,
        price_or_nav: 2400,
        amount: 24000,
        charges: 20,
        dedup_hash: "hash_stock_buy_1",
      },
      {
        asset_class: "STOCK",
        isin: "INE002A01018",
        symbol_or_scheme: "RELIANCE",
        demat_account: "ZERODHA",
        tx_date: "2026-11-20",
        tx_type: "DIVIDEND",
        units: 0,
        price_or_nav: 0,
        amount: 150,
        charges: 0,
        dedup_hash: "hash_stock_div_1",
      },
      {
        asset_class: "STOCK",
        isin: "INE002A01018",
        symbol_or_scheme: "RELIANCE",
        demat_account: "ZERODHA",
        tx_date: "2026-11-25",
        tx_type: "SPLIT",
        units: 10,
        price_or_nav: 0,
        amount: 0,
        split_ratio: 2,
        dedup_hash: "hash_stock_split_1",
      },
      {
        asset_class: "MUTUAL_FUND",
        isin: "INF879O01027",
        symbol_or_scheme: "122639",
        folio_number: "123456/78",
        tx_date: "2026-11-05",
        tx_type: "SIP",
        units: 50,
        price_or_nav: 80,
        amount: 4000,
        charges: 0.2,
        dedup_hash: "hash_mf_sip_1",
      },
      {
        asset_class: "BOND",
        isin: "INE134E08KJ9",
        symbol_or_scheme: "PFC 7.50% 2033",
        demat_account: "12088700-99887766",
        tx_date: "2026-11-12",
        tx_type: "COUPON_PAYOUT",
        units: 0,
        price_or_nav: 0,
        amount: 3750,
        dedup_hash: "hash_bond_cpn_1",
      },
    ]);

    type IngestRpcOut = {
      success?: boolean;
      transactions_imported?: number;
      duplicates_skipped?: number;
      already_ingested?: boolean;
      import_status?: string;
      holdings_added?: number;
      quarantined?: boolean;
      statement_id?: string;
      conflict?: boolean;
      blocked?: boolean;
      reconciliation_status?: string;
      conflicts?: unknown[];
    };

    const res1 = await db.query<{ fn_ingest_investment_statement_atomic: IngestRpcOut }>(
      `SELECT public.fn_ingest_investment_statement_atomic($1, 'NSDL_CAS', 'cas_nov.pdf', 'file_hash_1', '2026-11-30', '2026-11-01', '2026-11-30', $2::jsonb, $3::jsonb, '{}'::jsonb)`,
      [userId, payloadHoldings, payloadTxs]
    );
    const out1 = res1.rows[0].fn_ingest_investment_statement_atomic;
    expect(out1.success).toBe(true);
    expect(out1.transactions_imported).toBe(5);

    // Verify ZERODHA live quantity=15 was NOT overwritten by older CAS qty=10
    const stockRows = await db.query<{ demat_account: string; quantity: string; source: string }>(
      `SELECT demat_account, quantity::text, source FROM public.stock_holdings WHERE user_id = $1 ORDER BY demat_account`,
      [userId]
    );
    expect(stockRows.rows).toHaveLength(2);
    const zerodhaRow = stockRows.rows.find((r) => r.demat_account === "ZERODHA");
    const growwRow = stockRows.rows.find((r) => r.demat_account === "12088700-99887766");
    expect(Number(zerodhaRow?.quantity)).toBe(15);
    expect(zerodhaRow?.source).toBe("zerodha_api");
    expect(Number(growwRow?.quantity)).toBe(4);

    // Verify MF provenance stamped RTA_VERIFIED with source_reference & classification_date
    const mfRows = await db.query<{
      classification_source: string;
      verified_by: string;
      source_reference: string | null;
      classification_date: string | null;
    }>(
      `SELECT classification_source, verified_by, source_reference, classification_date::text FROM public.mutual_fund_holdings WHERE user_id = $1`,
      [userId]
    );
    expect(mfRows.rows[0].classification_source).toBe("RTA_VERIFIED");
    expect(mfRows.rows[0].verified_by).toBe("CAS_INGESTION");
    expect(mfRows.rows[0].source_reference).toBe("122639");
    expect(mfRows.rows[0].classification_date).toBe("2026-11-30");

    // Replaying different file_hash with same transaction dedup_hashes must skip all 5 duplicates
    const res2 = await db.query<{ fn_ingest_investment_statement_atomic: IngestRpcOut }>(
      `SELECT public.fn_ingest_investment_statement_atomic($1, 'NSDL_CAS', 'cas_dec.pdf', 'file_hash_2', '2026-12-01', '2026-11-01', '2026-12-01', $2::jsonb, $3::jsonb, '{}'::jsonb)`,
      [userId, payloadHoldings, payloadTxs]
    );
    const out2 = res2.rows[0].fn_ingest_investment_statement_atomic;
    expect(out2.transactions_imported).toBe(0);
    expect(out2.duplicates_skipped).toBe(5);

    // Exited 0-qty bond holding must reset invested_amount to 0 (no phantom -100% loss)
    await db.query(
      `SELECT public.fn_ingest_investment_statement_atomic($1, 'NSDL_CAS', 'cas_exit.pdf', 'file_hash_3', '2026-12-02', '2026-12-01', '2026-12-02', $2::jsonb, '[]'::jsonb, '{}'::jsonb)`,
      [
        userId,
        JSON.stringify([
          {
            asset_class: "BOND",
            isin: "INE134E08KJ9",
            name: "PFC 7.50% 2033",
            demat_account: "12088700-99887766",
            quantity: 0,
            avg_cost: 0,
            invested_amount: 0,
          },
        ]),
      ]
    );
    const bondAfterExit = await db.query<{ quantity: string; invested_amount: string }>(
      `SELECT quantity::text, invested_amount::text FROM public.bond_holdings WHERE user_id = $1 AND isin = 'INE134E08KJ9'`,
      [userId]
    );
    expect(Number(bondAfterExit.rows[0].quantity)).toBe(0);
    expect(Number(bondAfterExit.rows[0].invested_amount)).toBe(0);

    // Transaction-only upload (tradebook.csv) reconstructs holding & links holding_id
    await db.query(
      `SELECT public.fn_ingest_investment_statement_atomic($1, 'ZERODHA_CSV', 'tradebook.csv', 'file_hash_4', NULL, NULL, NULL, '[]'::jsonb, $2::jsonb, '{}'::jsonb)`,
      [
        userId,
        JSON.stringify([
          {
            asset_class: "STOCK",
            isin: "INE009A01021",
            symbol_or_scheme: "INFY",
            demat_account: "GROWW",
            tx_date: "2026-11-10",
            tx_type: "BUY",
            units: 8,
            price_or_nav: 1800,
            amount: 14400,
            dedup_hash: "hash_tb_infy_1",
          },
        ]),
      ]
    );
    const infyHolding = await db.query<{ quantity: string; avg_buy_price: string }>(
      `SELECT quantity::text, avg_buy_price::text FROM public.stock_holdings WHERE user_id = $1 AND isin = 'INE009A01021'`,
      [userId]
    );
    expect(Number(infyHolding.rows[0].quantity)).toBe(8);
    expect(Number(infyHolding.rows[0].avg_buy_price)).toBe(1800);

    // Standalone SELL in contract note with no existing holding must NOT insert a 0-qty stock_holdings row
    await db.query(
      `SELECT public.fn_ingest_investment_statement_atomic($1, 'ZERODHA_CONTRACT_NOTE', 'cn_sell.pdf', 'file_hash_cn_sell', NULL, NULL, NULL, '[]'::jsonb, $2::jsonb, '{}'::jsonb)`,
      [
        userId,
        JSON.stringify([
          {
            asset_class: "STOCK",
            symbol_or_scheme: "BONFIG",
            demat_account: "HXH648",
            tx_date: "2026-10-23",
            tx_type: "SELL",
            units: 25,
            price_or_nav: 528.45,
            amount: 13211.25,
            dedup_hash: "hash_cn_bonfig_sell",
          },
        ]),
      ]
    );
    const bonfigHoldings = await db.query<{ id: string }>(
      `SELECT id FROM public.stock_holdings WHERE user_id = $1 AND symbol = 'BONFIG'`,
      [userId]
    );
    expect(bonfigHoldings.rows).toHaveLength(0);
    const bonfigTxs = await db.query<{ type: string; holding_id: string | null }>(
      `SELECT type, holding_id FROM public.stock_transactions WHERE user_id = $1 AND symbol = 'BONFIG'`,
      [userId]
    );
    expect(bonfigTxs.rows).toHaveLength(1);
    expect(bonfigTxs.rows[0].type).toBe("SELL");
    expect(bonfigTxs.rows[0].holding_id).toBeNull();

    // Partial snapshot (e.g. Groww single-broker CSV) must NOT overwrite existing authoritative holding quantity
    await db.query(
      `SELECT public.fn_ingest_investment_statement_atomic($1, 'GROWW_CSV', 'partial.csv', 'file_hash_partial', '2026-12-06', NULL, NULL, $2::jsonb, '[]'::jsonb, '{"is_partial_snapshot": true, "parse_status": "PARTIAL_SUCCESS"}'::jsonb)`,
      [
        userId,
        JSON.stringify([
          {
            asset_class: "STOCK",
            isin: "INE002A01018",
            symbol: "RELIANCE",
            exchange: "NSE",
            name: "Reliance Industries Ltd",
            demat_account: "12088700-99887766",
            quantity: 999,
            avg_cost: 1,
          },
        ]),
      ]
    );
    const partialGuardCheck = await db.query<{ quantity: string }>(
      `SELECT quantity::text FROM public.stock_holdings WHERE user_id = $1 AND isin = 'INE002A01018' AND demat_account = '12088700-99887766'`,
      [userId]
    );
    expect(Number(partialGuardCheck.rows[0].quantity)).toBe(4);

    // Invalid RPC arguments (empty file_hash) and unauthorized role calls must be rejected
    await expect(
      db.query(
        `SELECT public.fn_ingest_investment_statement_atomic($1, 'CAS', 'empty.pdf', '', NULL, NULL, NULL, '[]'::jsonb, '[]'::jsonb, '{}'::jsonb)`,
        [userId]
      )
    ).rejects.toThrow();

    await db.exec(`SET request.jwt.claim.role = 'authenticated';`);
    await expect(
      db.query(
        `SELECT public.fn_ingest_investment_statement_atomic($1, 'CAS', 'unauth.pdf', 'hash_unauth', NULL, NULL, NULL, '[]'::jsonb, '[]'::jsonb, '{}'::jsonb)`,
        [userId]
      )
    ).rejects.toThrow(/Unauthorized caller/i);
  }, 20000);

  it("enforces SQL quarantine for REVIEW_REQUIRED/UNVERIFIED, blocks FAILED/MISMATCH, detects duplicate conflicts without LIMIT 1 overwrite, and requires authenticated ownership approval", async () => {
    const db = await setupInvestmentDb();
    const ownerId = "22222222-2222-4222-8222-222222222222";
    const otherUserId = "33333333-3333-4333-8333-333333333333";

    await db.exec(`SET request.jwt.claim.role = 'service_role';`);

    // 1. FAILED & MISMATCH statements must be blocked with zero writes
    type IngestApprovalRpcOut = {
      already_ingested?: boolean;
      import_status?: string;
      holdings_added?: number;
      transactions_imported?: number;
      quarantined?: boolean;
      statement_id?: string;
      conflict?: boolean;
      blocked?: boolean;
      reconciliation_status?: string;
      conflicts?: unknown[];
      success?: boolean;
    };
    const failedRes = await db.query<{ fn_ingest_investment_statement_atomic: IngestApprovalRpcOut }>(
      `SELECT public.fn_ingest_investment_statement_atomic($1, 'NSDL_CAS', 'bad.pdf', 'hash_failed_1', '2026-12-01', NULL, NULL, $2::jsonb, '[]'::jsonb, '{"parse_status":"FAILED","parsing_status":"FAILED"}'::jsonb)`,
      [
        ownerId,
        JSON.stringify([
          { asset_class: "STOCK", isin: "INE002A01018", symbol: "RELIANCE", demat_account: "ZERODHA", quantity: 10, avg_cost: 2500 },
        ]),
      ]
    );
    expect(failedRes.rows[0].fn_ingest_investment_statement_atomic.blocked).toBe(true);
    expect(failedRes.rows[0].fn_ingest_investment_statement_atomic.success).toBe(false);
    const stocksAfterFailed = await db.query<{ cnt: number }>(`SELECT count(*)::int AS cnt FROM public.stock_holdings WHERE user_id = $1`, [ownerId]);
    expect(stocksAfterFailed.rows[0].cnt).toBe(0);

    // Re-uploading the same file_hash after fixing the failure / PAN must replace the BLOCKED placeholder and import cleanly
    const retryAfterBlockedRes = await db.query<{ fn_ingest_investment_statement_atomic: IngestApprovalRpcOut }>(
      `SELECT public.fn_ingest_investment_statement_atomic($1, 'NSDL_CAS', 'bad.pdf', 'hash_failed_1', '2026-12-01', NULL, NULL, $2::jsonb, '[]'::jsonb, '{"parse_status":"INGESTED","parsing_status":"SUCCESS","identity_verification_status":"MATCHED"}'::jsonb)`,
      [
        ownerId,
        JSON.stringify([
          { asset_class: "STOCK", isin: "INE002A01018", symbol: "RELIANCE", demat_account: "ZERODHA", quantity: 10, avg_cost: 2500 },
        ]),
      ]
    );
    const retryOut = retryAfterBlockedRes.rows[0].fn_ingest_investment_statement_atomic;
    expect(retryOut.success).toBe(true);
    expect(retryOut.already_ingested).toBe(false);
    expect(retryOut.import_status).toBe("IMPORTED");
    expect(retryOut.holdings_added).toBe(1);
    await db.query(`DELETE FROM public.stock_holdings WHERE user_id = $1`, [ownerId]);

    // 2. REVIEW_REQUIRED / UNVERIFIED statement must be QUARANTINED (zero writes until explicit approval)
    const quarRes = await db.query<{ fn_ingest_investment_statement_atomic: IngestApprovalRpcOut }>(
      `SELECT public.fn_ingest_investment_statement_atomic($1, 'CAMS_CAS', 'unverified.pdf', 'hash_quar_1', '2026-12-01', NULL, NULL, $2::jsonb, $3::jsonb, '{"parse_status":"REVIEW_REQUIRED","identity_verification_status":"UNVERIFIED","require_approval_for_unverified":true}'::jsonb)`,
      [
        ownerId,
        JSON.stringify([
          { asset_class: "MUTUAL_FUND", isin: "INF879O01027", name: "PPFAS Flexi Cap", folio_number: "FOLIO-1", quantity: 50, avg_cost: 80, invested_amount: 4000, current_price: 85, current_value: 4250 },
          { asset_class: "MUTUAL_FUND", isin: "INF879O01027", name: "PPFAS Flexi Cap", folio_number: "FOLIO-2", quantity: 25, avg_cost: 82, invested_amount: 2050, current_price: 85, current_value: 2125 },
        ]),
        JSON.stringify([
          { asset_class: "MUTUAL_FUND", isin: "INF879O01027", symbol_or_scheme: "122639", folio_number: "FOLIO-1", tx_date: "2026-12-01", tx_type: "BUY", units: 50, price_or_nav: 80, amount: 4000, dedup_hash: "quar_tx_1" },
        ]),
      ]
    );
    const qOut = quarRes.rows[0].fn_ingest_investment_statement_atomic;
    expect(qOut.quarantined).toBe(true);
    expect(qOut.import_status).toBe("QUARANTINED");
    expect(qOut.holdings_added).toBe(0);
    const mfBeforeApprove = await db.query<{ cnt: number }>(`SELECT count(*)::int AS cnt FROM public.mutual_fund_holdings WHERE user_id = $1`, [ownerId]);
    expect(mfBeforeApprove.rows[0].cnt).toBe(0);

    // 3. Cross-user approval attempt MUST fail with ownership/authorization error (SQLSTATE 42501 / unauthorized)
    await expect(
      db.query(`SELECT public.fn_approve_quarantined_investment_statement($1::uuid, $2, 'hijack')`, [qOut.statement_id, otherUserId])
    ).rejects.toThrow(/unauthorized|ownership|42501/i);

    // 4. Owner approval imports quarantined holdings atomically (keeping FOLIO-1 & FOLIO-2 separate!) & second approval is idempotent
    const app1 = await db.query<{ fn_approve_quarantined_investment_statement: IngestApprovalRpcOut }>(
      `SELECT public.fn_approve_quarantined_investment_statement($1::uuid, $2, 'Verified my PAN CAS')`,
      [qOut.statement_id, ownerId]
    );
    const a1Out = app1.rows[0].fn_approve_quarantined_investment_statement;
    expect(a1Out.success).toBe(true);
    expect(a1Out.import_status).toBe("APPROVED_IMPORTED");
    expect(a1Out.holdings_added).toBe(2);
    expect(a1Out.transactions_imported).toBe(1);

    const mfAfterApprove = await db.query<{ folio_number: string }>(
      `SELECT folio_number FROM public.mutual_fund_holdings WHERE user_id = $1 ORDER BY folio_number`,
      [ownerId]
    );
    expect(mfAfterApprove.rows.map((r) => r.folio_number)).toEqual(["FOLIO-1", "FOLIO-2"]);

    await expect(
      db.query(
        `SELECT public.fn_approve_quarantined_investment_statement($1::uuid, $2, 'repeat')`,
        [qOut.statement_id, ownerId]
      )
    ).rejects.toThrow(/not in QUARANTINED state.*APPROVED_IMPORTED/i);

    // 5. Legacy duplicate holding conflict check: seed 2 ambiguous stock rows (without unique demat difference) and ensure RPC quarantines with CONFLICT instead of LIMIT 1 overwrite
    await db.exec(`DROP INDEX IF EXISTS public.uq_stock_holdings_user_isin_demat;`);
    await db.query(
      `INSERT INTO public.stock_holdings (user_id, symbol, exchange, company_name, isin, demat_account, quantity, avg_buy_price)
       VALUES ($1, 'INFY', 'NSE', 'Infosys Ltd', 'INE009A01021', 'ZERODHA', 10, 1500), ($1, 'INFY', 'BSE', 'Infosys Ltd', 'INE009A01021', 'ZERODHA', 20, 1550)`,
      [ownerId]
    );
    const conflictRes = await db.query<{ fn_ingest_investment_statement_atomic: IngestApprovalRpcOut }>(
      `SELECT public.fn_ingest_investment_statement_atomic($1, 'NSDL_CAS', 'conflict.pdf', 'hash_conflict_1', '2026-12-05', NULL, NULL, $2::jsonb, '[]'::jsonb, '{}'::jsonb)`,
      [
        ownerId,
        JSON.stringify([
          { asset_class: "STOCK", isin: "INE009A01021", symbol: "INFY", demat_account: "ZERODHA", quantity: 99, avg_cost: 999 },
        ]),
      ]
    );
    const cOut = conflictRes.rows[0].fn_ingest_investment_statement_atomic;
    expect(cOut.conflict).toBe(true);
    expect(cOut.quarantined).toBe(true);
    expect(cOut.reconciliation_status).toBe("CONFLICT");
    expect(Array.isArray(cOut.conflicts)).toBe(true);
    expect(cOut.conflicts?.length).toBeGreaterThanOrEqual(1);
    const infyUnchanged = await db.query<{ quantity: string }>(
      `SELECT quantity::text FROM public.stock_holdings WHERE user_id = $1 AND isin = 'INE009A01021' ORDER BY quantity`,
      [ownerId]
    );
    expect(infyUnchanged.rows.map((r) => Number(r.quantity))).toEqual([10, 20]);
  }, 25000);
});
