import { describe, it, expect } from "vitest";
import { PGlite } from "@electric-sql/pglite";
import fs from "fs";
import path from "path";
import { prepareBudgetRollover } from "@/utils/budgetUtils";
import { addMoney, subMoney, sumMoney, summarizeAccountBalances } from "@/utils/money";
import { getMonthBounds } from "@/lib/backend/queryParams";

async function createMigratedPostgresDb(): Promise<PGlite> {
  const db = new PGlite();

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
      SELECT nullif(current_setting('request.jwt.claim.sub', true), '')::uuid;
    $$;

    CREATE OR REPLACE FUNCTION auth.role() RETURNS text LANGUAGE sql STABLE AS $$
      SELECT coalesce(nullif(current_setting('request.jwt.claim.role', true), ''), '');
    $$;

    CREATE OR REPLACE FUNCTION auth.jwt() RETURNS jsonb LANGUAGE sql STABLE AS $$
      SELECT coalesce(nullif(current_setting('request.jwt.claims', true), '')::jsonb, '{}'::jsonb);
    $$;
  `);

  const migrationsDir = path.join(process.cwd(), "supabase/migrations");
  const migrationFiles = fs
    .readdirSync(migrationsDir)
    .filter((f) => f.endsWith(".sql"))
    .sort();

  for (const file of migrationFiles) {
    const sql = fs.readFileSync(path.join(migrationsDir, file), "utf8");
    await db.exec(sql);
  }

  // Mirror Supabase default schema privileges for authenticated role (RLS policies still enforce tenant isolation)
  await db.exec(`
    GRANT USAGE ON SCHEMA public TO authenticated;
    GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO authenticated;
  `);

  return db;
}

describe("January 1, 2027 Non-Destructive Rollover, Financial Reconciliation & Multi-Tenant RLS (Live PGlite)", () => {
  it("preserves 2026 history, partitions 2027-01 cashflow without transfer inflation, rolls budgets selectively, and enforces RLS", async () => {
    const db = await createMigratedPostgresDb();

    const userA = "11111111-1111-4111-8111-111111111111";
    const userB = "22222222-2222-4222-8222-222222222222";
    const hdfcId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    const iciciId = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
    const cardId = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
    const userBAccId = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";

    try {
      await db.query(`INSERT INTO auth.users (id, email) VALUES ($1, 'usera@arthax.test'), ($2, 'userb@arthax.test')`, [
        userA,
        userB,
      ]);

      // Seed opening 2026 accounts: HDFC ₹150,000, ICICI ₹50,000, Credit Card liability ₹20,000 -> Net = ₹180,000
      await db.query(
        `INSERT INTO public.accounts (id, user_id, name, type, classification, balance, last_four) VALUES
         ($1, $5, 'HDFC Savings', 'Savings Account', 'asset', 150000.00, '1111'),
         ($2, $5, 'ICICI Savings', 'Savings Account', 'asset', 50000.00, '2222'),
         ($3, $5, 'Axis Magnus', 'Credit Card', 'liability', 20000.00, '3333'),
         ($4, $6, 'User B Vault', 'Savings Account', 'asset', 99000.00, '9999')`,
        [hdfcId, iciciId, cardId, userBAccId, userA, userB]
      );

      // Historical 2026-12 transactions + stock cost-basis lot + Dec 2026 budgets + 2026-12-31 snapshot
      await db.query(
        `INSERT INTO public.income (user_id, title, amount, category, frequency, account_id, received_date)
         VALUES ($1, 'Dec 2026 Salary', 100000.00, 'Salary', 'Monthly', $2, '2026-12-01')`,
        [userA, hdfcId]
      );
      await db.query(
        `INSERT INTO public.expenses (user_id, title, amount, category, account_id, expense_date)
         VALUES ($1, 'Dec 2026 Rent', 30000.00, 'Housing', $2, '2026-12-05')`,
        [userA, hdfcId]
      );
      await db.query(
        `INSERT INTO public.stock_holdings (user_id, symbol, exchange, company_name, quantity, avg_buy_price, account_id)
         VALUES ($1, 'TCS', 'NSE', 'Tata Consultancy Services', 10, 3500.00, $2)`,
        [userA, hdfcId]
      );
      await db.query(
        `INSERT INTO public.budgets (user_id, category, amount, period, month_year, alert_threshold) VALUES
         ($1, 'Groceries', 15000.00, 'monthly', '2026-12', 80),
         ($1, 'Dining Out', 5000.00, 'monthly', '2026-12', 80),
         ($1, 'Groceries', 18000.00, 'monthly', '2027-01', 80)`,
        [userA]
      );

      // Idempotent 2026-12-31 Year-End Snapshot (Assets = 150k + 50k + 35k stock = 235k; Liabilities = 20k; Net Worth = 215k)
      await db.query(
        `INSERT INTO public.net_worth_snapshots (user_id, snapshot_date, total_assets, total_liabilities, net_worth, currency)
         VALUES ($1, '2026-12-31', 235000.00, 20000.00, 215000.00, 'INR')
         ON CONFLICT (user_id, snapshot_date) DO UPDATE SET net_worth = EXCLUDED.net_worth`,
        [userA]
      );

      // Execute January 1, 2027 financial activity as authenticated userA via atomic SQL RPCs:
      // +₹120,000 Jan Salary into HDFC
      // -₹12,500.50 Jan Groceries out of ICICI
      // +₹25,000 internal transfer from HDFC -> ICICI (MUST NOT affect net cash flow or net worth!)
      await db.exec(`BEGIN`);
      await db.query(
        `SELECT set_config('request.jwt.claim.sub', $1, true), set_config('request.jwt.claim.role', 'authenticated', true)`,
        [userA]
      );
      await db.exec(`SET LOCAL ROLE authenticated`);
      await db.query(
        `SELECT public.fn_record_income_atomic($1, 'Jan 2027 Salary', 120000.00, 'Salary', 'Monthly', $2, '2027-01-01', 'Opening month payroll', '{}')`,
        [userA, hdfcId]
      );
      await db.query(
        `SELECT public.fn_record_expense_atomic($1, 'Jan 2027 Groceries', 12500.50, 'Groceries', $2, '2027-01-01', 'Monthly provisions', '{}')`,
        [userA, iciciId]
      );
      await db.query(
        `SELECT public.fn_record_transfer_atomic($1, $2, $3, 25000.00, '2027-01-01', 'Self rebalancing transfer')`,
        [userA, hdfcId, iciciId]
      );
      await db.exec(`COMMIT`);

      // Negative authorization check: userB must be rejected when trying to mutate userA via RPC
      await db.exec(`BEGIN`);
      await db.query(
        `SELECT set_config('request.jwt.claim.sub', $1, true), set_config('request.jwt.claim.role', 'authenticated', true)`,
        [userB]
      );
      await db.exec(`SET LOCAL ROLE authenticated`);
      await expect(
        db.query(
          `SELECT public.fn_record_income_atomic($1, 'Unauthorized', 999.00, 'Salary', 'Monthly', $2, '2027-01-01', NULL, '{}')`,
          [userA, hdfcId]
        )
      ).rejects.toThrow(/Access denied/i);
      await db.exec(`ROLLBACK`);

      // 1. Verify historical 2026 records and stock lot remain 100% intact
      const decExpenses = await db.query<{ cnt: number }>(
        `SELECT count(*)::int AS cnt FROM public.expenses WHERE user_id = $1 AND expense_date < '2027-01-01'`,
        [userA]
      );
      const tcsHoldings = await db.query<{ qty: string; price: string }>(
        `SELECT quantity::numeric AS qty, avg_buy_price::numeric AS price FROM public.stock_holdings WHERE user_id = $1 AND symbol = 'TCS'`,
        [userA]
      );
      expect(decExpenses.rows[0].cnt).toBe(1);
      expect(Number(tcsHoldings.rows[0].qty)).toBe(10);
      expect(Number(tcsHoldings.rows[0].price)).toBe(3500);

      // 2. Verify account balances match independent hand calculations:
      // HDFC: 150,000 + 120,000 (salary) - 25,000 (transfer out) = 245,000.00
      // ICICI: 50,000 - 12,500.50 (groceries) + 25,000 (transfer in) = 62,499.50
      // Credit Card: 20,000.00 liability
      const accRows = await db.query<{
        id: string;
        name: string;
        type: string;
        classification: string;
        balance: string;
      }>(`SELECT id, name, type, classification, balance::text FROM public.accounts WHERE user_id = $1`, [userA]);
      const mappedAccounts = accRows.rows.map((r) => ({ ...r, balance: Number(r.balance) }));
      const hdfcRow = mappedAccounts.find((a) => a.id === hdfcId);
      const iciciRow = mappedAccounts.find((a) => a.id === iciciId);
      expect(hdfcRow?.balance).toBe(245000);
      expect(iciciRow?.balance).toBe(62499.5);

      const { liquidAssets: accAssets, totalLiabilities: accLiab, netAccountBalance } =
        summarizeAccountBalances(mappedAccounts);
      expect(accAssets).toBe(307499.5); // 245,000 + 62,499.50
      expect(accLiab).toBe(20000);
      expect(netAccountBalance).toBe(287499.5);

      // 3. Verify strict YYYY-MM boundary partitioning for 2027-01 (2026 rows excluded, internal transfer excluded)
      const { start: janStart, nextMonthStart: febStart } = getMonthBounds("2027-01");
      const janIncome = await db.query<{ amount: string }>(
        `SELECT amount::text FROM public.income WHERE user_id = $1 AND received_date >= $2 AND received_date < $3`,
        [userA, janStart, febStart]
      );
      const janExpense = await db.query<{ amount: string }>(
        `SELECT amount::text FROM public.expenses WHERE user_id = $1 AND expense_date >= $2 AND expense_date < $3`,
        [userA, janStart, febStart]
      );
      const totalJanIncome = sumMoney(janIncome.rows.map((r) => Number(r.amount)));
      const totalJanExpense = sumMoney(janExpense.rows.map((r) => Number(r.amount)));
      expect(totalJanIncome).toBe(120000);
      expect(totalJanExpense).toBe(12500.5);

      // Conservation of wealth across 2026-12-31 -> 2027-01:
      // 2026 Net Worth (215,000) + Jan Income (120,000) - Jan Expense (12,500.50) === 322,499.50
      const computedJanNetWorth = addMoney(netAccountBalance, 35000); // 287,499.50 + 35,000 TCS cost basis
      const expectedJanNetWorth = subMoney(addMoney(215000, totalJanIncome), totalJanExpense);
      expect(computedJanNetWorth).toBe(322499.5);
      expect(expectedJanNetWorth).toBe(322499.5);

      // Idempotent 2027-01-01 snapshot upsert ran twice never creates duplicate rows
      for (let i = 0; i < 2; i++) {
        await db.query(
          `INSERT INTO public.net_worth_snapshots (user_id, snapshot_date, total_assets, total_liabilities, net_worth, currency)
           VALUES ($1, '2027-01-01', 342499.50, 20000.00, $2, 'INR')
           ON CONFLICT (user_id, snapshot_date) DO UPDATE SET total_assets = EXCLUDED.total_assets, net_worth = EXCLUDED.net_worth`,
          [userA, computedJanNetWorth]
        );
      }
      const snapCnt = await db.query<{ cnt: number }>(
        `SELECT count(*)::int AS cnt FROM public.net_worth_snapshots WHERE user_id = $1 AND snapshot_date = '2027-01-01'`,
        [userA]
      );
      expect(snapCnt.rows[0].cnt).toBe(1);

      // 4. Verify selective budget rollover from 2026-12 -> 2027-01 skips already-defined Jan Groceries
      const decBudgets = await db.query<{
        id: string;
        user_id: string;
        category: string;
        amount: string;
        period: string;
        month_year: string;
        alert_threshold: number;
      }>(`SELECT id, user_id, category, amount::text, period, month_year, alert_threshold FROM public.budgets WHERE user_id = $1 AND month_year = '2026-12'`, [
        userA,
      ]);
      const janBudgets = await db.query<{
        id: string;
        user_id: string;
        category: string;
        amount: string;
        period: string;
        month_year: string;
        alert_threshold: number;
      }>(`SELECT id, user_id, category, amount::text, period, month_year, alert_threshold FROM public.budgets WHERE user_id = $1 AND month_year = '2027-01'`, [
        userA,
      ]);

      const rollover = prepareBudgetRollover(
        decBudgets.rows.map((r) => ({ ...r, amount: Number(r.amount) })),
        janBudgets.rows.map((r) => ({ ...r, amount: Number(r.amount) })),
        "2027-01",
        userA
      );
      expect(rollover.skippedCount).toBe(1); // Existing Jan Groceries ₹18,000 preserved
      expect(rollover.toInsert).toHaveLength(1);
      expect(rollover.toInsert[0].category).toBe("Dining Out");
      expect(rollover.toInsert[0].amount).toBe(5000);

      // 5. Enforce RLS under `authenticated` role: User B sees 0 of User A's 2027 records & cannot mutate them
      await db.exec(`BEGIN`);
      await db.query(`SELECT set_config('request.jwt.claim.sub', $1, true), set_config('request.jwt.claim.role', 'authenticated', true)`, [
        userB,
      ]);
      await db.exec(`SET LOCAL ROLE authenticated`);

      const userBVisibleSnapshots = await db.query(
        `SELECT id FROM public.net_worth_snapshots WHERE user_id = $1`,
        [userA]
      );
      const userBVisibleIncome = await db.query(`SELECT id FROM public.income WHERE user_id = $1`, [userA]);
      const userBDeleteAttempt = await db.query(
        `DELETE FROM public.budgets WHERE user_id = $1 RETURNING id`,
        [userA]
      );
      expect(userBVisibleSnapshots.rows).toEqual([]);
      expect(userBVisibleIncome.rows).toEqual([]);
      expect(userBDeleteAttempt.rows).toEqual([]);

      await db.exec(`COMMIT`);
    } finally {
      await db.close();
    }
  });
});
