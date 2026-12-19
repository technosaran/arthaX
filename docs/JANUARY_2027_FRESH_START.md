# ArthaX — January 1, 2027 Fresh-Start Execution Strategy

**Updated:** 2026-12-19  
**Automated Proof:** `tests/jan2027RolloverAndReconciliation.test.ts` (live PGlite 72-migration execution)  
**Detailed Notes:** [docs/audit/JANUARY_2027_READINESS.md](./audit/JANUARY_2027_READINESS.md)

---

## 1. Core Principle: Non-Destructive Rollover

**January 1, 2027 fresh start NEVER wipes, truncates, or mutates historical 2026 records.**
All 2026 `expenses`, `income`, `transfers`, `accounts`, `stock_transactions`, `mutual_fund_transactions`, `fno_executions`, `transaction_revisions`, and `financial_audit_logs` remain intact to preserve:
- Multi-year FIFO investment cost-basis lots & STCG/LTCG (`365` / `730` day holding periods).
- Historical net-worth comparisons and YoY trends.
- Audit lineage and immutable revisions.

---

## 2. Boundary Behavior (`2026-12-31` -> `2027-01-01` -> `2027-04-01`)

1. **Account Opening Balances & Wealth Conservation:**
   - Opening balances on `2027-01-01` derive cleanly from `accounts.balance` + `net_worth_snapshots` (keyed by unique `(user_id, snapshot_date)` with `ON CONFLICT DO UPDATE` idempotency so repeated runs never duplicate snapshot rows).
   - Verified in `tests/jan2027RolloverAndReconciliation.test.ts`: `Opening Net Worth (2026-12-31) + Jan 2027 Genuine Income - Jan 2027 Genuine Expense === 2027-01 Closing Net Worth`, while `25,000` internal self-transfer leaves net worth and genuine cashflow untouched.
2. **Monthly Reporting & Budget Partitions:**
   - Transactions query strictly within `getMonthBounds("2027-01")` (`>= 2027-01-01` and `< 2027-02-01`) so Dec 2026 entries are never double-counted in January 2027 totals.
   - Dec 2026 budgets (`month_year = "2026-12"`) do NOT silently apply to January 2027; users explicitly invoke rollover via `BudgetsSection` (`POST /api/v1/budgets` `{ items }` + `prepareBudgetRollover`), which skips any category already budgeted in `2027-01`.
3. **Indian Assessment Year Transition (`2027-04-01` IST):**
   - Already supported via `calculation_engine/config/tax_policy.json` (`AY 2027-2028` active `FY 2026-2027`; Finance Act 2026 F&O STT effective `2026-04-01`), with automatic `AY 2028-2029` rollover on `2027-04-01` IST (`UTC+05:30`).

---

## 3. Environment Isolation & Operational Pre-Flight

- Staging (`vpqsjvnfiilxxqpnfbqb`) and Production (`fvpfzbuoizzjwgekuhot`) use separate Supabase project IDs, separate Vercel/Render secrets, separate Redis stores, and matched `72/72` migration history.
- Before January 1, 2027: confirm recent `Nightly Supabase Database Backup` green run, confirm `/api/health` and `/api/py/health` green smoke check, and never run destructive SQL against Production.
- Users desiring an individual clean slate retain self-service backup export (`/api/v1/workspace/export`) + authenticated workspace wipe (`fn_wipe_user_data`).
