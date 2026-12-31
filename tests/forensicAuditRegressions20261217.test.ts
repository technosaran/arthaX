import { describe, expect, it, vi } from "vitest";
import fs from "fs";
import path from "path";
import { PGlite } from "@electric-sql/pglite";
import { evaluateTransferEvidence } from "@/utils/transfers";
import { inferExpenseCategory, parseExpenseMessage } from "@/utils/expenseParser";
import { deduplicateUnlinkedExpensesAfterStatementImport } from "@/utils/canonicalLedgerSync";
import { mapPythonFnoPortfolioToCamel } from "@/lib/backend/fnoMapper";
import { callPythonAfceAsgi, callPythonAfceFn } from "./helpers/pythonAfceTestBridge";

describe("Forensic Audit Regressions (2026-12-17)", () => {
  it("rejects transfer pairs when both non-empty references disagree", () => {
    const res = evaluateTransferEvidence(
      { original_narration: "TRANSFER TO HDFC", transaction_reference: "UTR11111111" },
      { original_narration: "TRANSFER FROM SBI", transaction_reference: "UTR22222222" }
    );
    expect(res.isMatch).toBe(false);
    expect(res.reason).toContain("Mismatched");
  });

  it("word-boundary anchors category keywords to prevent false substring hits", () => {
    expect(inferExpenseCategory("Paid to Giftson Samuel")).toBe("Other & Contingency");
    expect(inferExpenseCategory("Represented counsel meeting")).toBe("Other & Contingency");
    expect(inferExpenseCategory("Corporate training workshop")).toBe("Other & Contingency");
    expect(parseExpenseMessage("Birthday gift 1200").category).toBe("Gifts & Celebrations");
  });

  it("does not delete distinct same-day same-amount alerts across different merchants", async () => {
    const deleteSpy = vi.fn();
    const mockSupabase = {
      from: vi.fn(() => {
        const b: Record<string, unknown> = {
          select: vi.fn(() => b),
          eq: vi.fn(() => b),
          gte: vi.fn(() => b),
          lte: vi.fn(() => b),
          is: vi.fn(async () => ({
            data: [
              {
                id: "exp-uber-1",
                amount: 500,
                expense_date: "2026-12-12",
                account_id: "acc-1",
                title: "Uber India",
                notes: "Gmail alert import: Uber Trip 500",
                tags: ["gmail_alert"],
              },
            ],
            error: null,
          })),
          delete: deleteSpy,
        };
        return b;
      }),
    } as unknown as Parameters<typeof deduplicateUnlinkedExpensesAfterStatementImport>[0]["supabaseAdmin"];

    const removed = await deduplicateUnlinkedExpensesAfterStatementImport({
      supabaseAdmin: mockSupabase,
      userId: "user-1",
      accountId: "acc-1",
      transactions: [
        {
          amount: 500,
          direction: "DEBIT",
          transaction_date: "2026-12-12",
          merchant_name: "Swiggy",
          normalized_narration: "UPI/P2M/123456789012/SWIGGY/swiggy@icici",
          is_transfer: false,
        },
      ],
    });
    expect(removed).toBe(0);
    expect(deleteSpy).not.toHaveBeenCalled();
  });

  it("enforces Python AFCE F&O turnover, negative R:R, and break-even closed position fidelity", async () => {
    await expect(
      callPythonAfceFn("fno_icai", {
        trades: [{ instrument_type: "CE", side: "SELL", quantity: 0, entry_price: 0, pnl: 500 }],
      })
    ).rejects.toThrow();

    await expect(
      callPythonAfceFn("fno_icai", {
        trades: [{ instrument_type: "INVALID", side: "BUY", quantity: 50, entry_price: 100, exit_price: 120 }],
      })
    ).rejects.toThrow();

    const evalRes = mapPythonFnoPortfolioToCamel(
      await callPythonAfceFn<Record<string, unknown>>("fno_evaluate", {
        positions: [
          {
            id: "p1",
            symbol: "NIFTY",
            instrument_type: "FUT",
            side: "BUY",
            quantity: 50,
            avg_price: 24000,
            status: "CLOSED",
            realized_pnl: 0,
            exit_price: 24100,
          },
        ],
      })
    );
    expect(evalRes.positions[0].realizedPnlSource).toBe("POSITION_REPORTED");
    expect(evalRes.positions[0].realizedPnl).toBe(0);

    const strat = await callPythonAfceFn<{
      max_profit: number;
      risk_reward_ratio: number | null;
    }>("fno_strategy", {
      legs: [
        { instrument_type: "CE", side: "BUY", strike: 24000, quantity: 50, entry_price: 1500, expiry_days: 30, iv: 0.15 },
        { instrument_type: "CE", side: "SELL", strike: 24100, quantity: 50, entry_price: 200, expiry_days: 30, iv: 0.15 },
      ],
      spot: 24000,
    });
    expect(typeof strat.max_profit).toBe("number");
    expect(strat.max_profit).toBeLessThan(0);
    expect(strat.risk_reward_ratio).toBeNull();
  });

  it("counts overpaid liability balance as liquid cash in Python NetWorthEngine", async () => {
    const nw = await callPythonAfceAsgi<{
      total_liabilities: string;
      total_liquid_accounts: string;
      net_worth: string;
    }>("/api/py/calculations/networth", {
      accounts: [
        {
          id: "cc-1",
          name: "HDFC Regalia",
          type: "CREDIT_CARD",
          classification: "liability",
          balance: -2500,
          currency: "INR",
        },
      ],
    });
    expect(Number(nw.total_liabilities)).toBe(0);
    expect(Number(nw.total_liquid_accounts)).toBe(2500);
    expect(Number(nw.net_worth)).toBe(2500);
  });

  it("executes 20261217000004 remediation behaviors accurately in PGlite", async () => {
    const db = new PGlite();
    const migrationsDir = path.join(process.cwd(), "supabase", "migrations");
    const files = fs
      .readdirSync(migrationsDir)
      .filter((f) => f.endsWith(".sql"))
      .sort();

    await db.exec(`
      DO $$ BEGIN
        IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN CREATE ROLE anon; END IF;
        IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN CREATE ROLE authenticated; END IF;
        IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'service_role') THEN CREATE ROLE service_role; END IF;
      END $$;
      DO $$ BEGIN
        IF NOT EXISTS (SELECT 1 FROM pg_publication WHERE pubname = 'supabase_realtime') THEN
          CREATE PUBLICATION supabase_realtime;
        END IF;
      END $$;
      CREATE SCHEMA IF NOT EXISTS auth;
      CREATE TABLE IF NOT EXISTS auth.users (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        email text,
        raw_user_meta_data jsonb DEFAULT '{}'::jsonb,
        email_confirmed_at timestamptz,
        created_at timestamptz DEFAULT now(),
        updated_at timestamptz DEFAULT now()
      );
      CREATE OR REPLACE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS $$
        SELECT nullif(current_setting('request.jwt.claim.sub', true), '')::uuid
      $$;
      CREATE OR REPLACE FUNCTION auth.role() RETURNS text LANGUAGE sql STABLE AS $$
        SELECT coalesce(nullif(current_setting('request.jwt.claim.role', true), ''), '')
      $$;
      CREATE OR REPLACE FUNCTION auth.jwt() RETURNS jsonb LANGUAGE sql STABLE AS $$
        SELECT coalesce(nullif(current_setting('request.jwt.claims', true), '')::jsonb, '{}'::jsonb)
      $$;
    `);

    for (const file of files) {
      const sql = fs.readFileSync(path.join(migrationsDir, file), "utf8");
      await db.exec(sql);
    }

    const userId = "11111111-1111-4111-8111-111111111111";
    await db.exec(`
      SELECT set_config('request.jwt.claim.role', 'service_role', false);
      SELECT set_config('request.jwt.claim.sub', '', false);
    `);

    const accA = await db.query<{ id: string }>(
      `INSERT INTO public.accounts (user_id, name, type, classification, balance)
       VALUES ($1, 'HDFC Savings', 'Savings Account', 'asset', 10000.00) RETURNING id`,
      [userId]
    );
    const accB = await db.query<{ id: string }>(
      `INSERT INTO public.accounts (user_id, name, type, classification, balance)
       VALUES ($1, 'SBI Savings', 'Savings Account', 'asset', 5000.00) RETURNING id`,
      [userId]
    );

    // 1. Manual transfer accA -> accB (2000), then delete accB -> accA restored from 10000 to 12000
    await db.query(
      `INSERT INTO public.transfers (user_id, from_account_id, to_account_id, amount, transfer_date)
       VALUES ($1, $2, $3, 2000.00, '2026-12-01')`,
      [userId, accA.rows[0].id, accB.rows[0].id]
    );
    await db.query(
      `SELECT public.fn_delete_account_atomic($1, $2::uuid, true)`,
      [userId, accB.rows[0].id]
    );
    const accAAfter = await db.query<{ balance: string }>(
      `SELECT balance::text FROM public.accounts WHERE id = $1`,
      [accA.rows[0].id]
    );
    expect(Number(accAAfter.rows[0].balance)).toBe(12000);

    // 2. Bank statement ingestion skips REFUND credit in public.income & allows re-ingest after DISCREPANCY
    await db.query(
      `SELECT public.fn_ingest_bank_statement_atomic(
        $1, $2::uuid, 'HDFC', 'MANUAL_UPLOAD', 'stmt.pdf', 'hash-refund-reingest',
        '2026-12-01', '2026-12-31', 12000, 12500, 500, 0,
        'DISCREPANCY', 'Initial error', '1.0.0', '{}'::jsonb, '[]'::jsonb
      )`,
      [userId, accA.rows[0].id]
    );
    const reingestRes = await db.query<{ fn_ingest_bank_statement_atomic: Record<string, unknown> }>(
      `SELECT public.fn_ingest_bank_statement_atomic(
        $1, $2::uuid, 'HDFC', 'MANUAL_UPLOAD', 'stmt.pdf', 'hash-refund-reingest',
        '2026-12-01', '2026-12-31', 12000, 12500, 500, 0,
        'RECONCILED', NULL, '2.0.0', '{}'::jsonb,
        $3::jsonb
      )`,
      [
        userId,
        accA.rows[0].id,
        JSON.stringify([
          {
            transaction_date: "2026-12-10",
            amount: 500,
            direction: "CREDIT",
            original_narration: "AMAZON REFUND",
            normalized_narration: "AMAZON REFUND",
            category: "Shopping",
            transaction_type: "REFUND",
            is_refund: true,
          },
        ]),
      ]
    );
    expect(reingestRes.rows[0].fn_ingest_bank_statement_atomic.success).toBe(true);
    expect(reingestRes.rows[0].fn_ingest_bank_statement_atomic.inserted_income).toBe(0);
    await db.close();
  }, 30000);
});
