# ArthaX — January 1, 2027 Production Readiness & Non-Destructive Transition Strategy

**Date:** 2026-12-19  
**Verified Baseline:** `main` (`8fac0df`+)  
**Related Reports:** [PRODUCTION_READINESS.md](./PRODUCTION_READINESS.md), [REMAINING_RISKS.md](./REMAINING_RISKS.md), [INITIAL_AUDIT_REPORT.md](./INITIAL_AUDIT_REPORT.md)

---

## 1. Non-Destructive Principle

Preparing for operational usage starting **January 1, 2027** must **never** truncate, delete, or overwrite existing production financial records, historical ledger balances, FIFO cost-basis lots, or `transaction_revisions` history.

---

## 2. Database & Migration Readiness (`AUD-001`)

- **Migration Sync Proof:** GitHub Actions `Deploy Supabase Migrations` run `50291467043` (`2026-12-18`) completed cleanly on `main`, confirming all `72/72` forward SQL migrations (`20261111000000`–`20261218000005`) are deployed and verified across both Staging (`vpqsjvnfiilxxqpnfbqb`) and Production (`fvpfzbuoizzjwgekuhot`).
- **Nightly Disaster Recovery Drill:** `Nightly Supabase Database Backup` run `50229108602` verified encrypted dump + ephemeral PostgreSQL 17 restore (`42/42` tables, `139` policies, `37` `SECURITY DEFINER` functions).
- **Production Smoke Gate:** `.github/workflows/production_smoke_check.yml` verified `/api/health` and `/api/py/health` after Vercel deployment events.

---

## 3. Financial Year & Calendar Year Boundary Behavior

1. **Calendar Year Rollover (`2027-01-01`):**
   - Expenses, income, transfers, budgets (`month_year = "2027-01"`), recurring catch-up (`Asia/Kolkata` IST), and `net_worth_snapshots` partition naturally by calendar date (`YYYY-MM-DD`) and `YYYY-MM`.
   - Prior 2026 records stay untouched and queryable for historical comparisons and YoY views.
2. **Indian Fiscal / Assessment Year Rollover (`2027-04-01`):**
   - Already active for **FY `2026-2027` (`AY 2027-2028`)** in shared [calculation_engine/config/tax_policy.json](../../calculation_engine/config/tax_policy.json) (`BUDGET_2026_NEW_REGIME`).
   - On `2027-04-01` IST (`UTC+05:30`), `get_current_indian_ay()` (`tax_engine.py`) and `getCurrentIndianAssessmentYear()` (`taxRules.ts`) automatically roll to `AY 2028-2029` using deterministic carry-forward (`isProjected: true`) with F&O date-effective statutory STT rates (`FINANCE_ACT_2026` effective `2026-04-01`).
   - **Governance Gate (`R-04`):** Retain non-advisory disclaimers on `AY 2027-2028+` tax regime comparisons until external CA / tax-counsel sign-off against gazetted Finance Act notifications.

---

## 4. Safe Fresh-Start Procedure (Zero Data Loss, Idempotent)

If an individual user chooses a clean slate for 2027, or if opening-balance snapshots are generated on `2027-01-01`:

1. **Account Opening Balances & Snapshots:**
   - Derive `2027-01-01` opening balances strictly from `accounts.balance` + verified `net_worth_snapshots` keyed by unique `(user_id, snapshot_date)`.
   - Snapshots use `ON CONFLICT` / idempotent keys so repeated cron runs never duplicate entries.
2. **Existing Investment Holdings (Stocks, Mutual Funds, Bonds, Bullion, Crypto, F&O):**
   - Keep **all** historical `stock_transactions`, `mf_transactions`, `bond_transactions`, `bullion_transactions`, `crypto_trades`, and `fno_executions` intact because Indian tax STCG/LTCG classification depends on purchase dates (`365` / `730` day holding periods) and FIFO lots across multiple fiscal years.
3. **Optional User-Initiated Workspace Archive + Export (Already Supported):**
   - Users wanting a personal reset can first download their complete JSON/CSV/PDF backup via `SettingsSection.tsx` (`workspaceExportClient.ts` → `/api/v1/workspace/export`) before explicitly invoking their own authenticated `fn_wipe_user_data` workspace wipe. No admin/automated wipe runs across accounts.
4. **Staging Dry-Run Checklist Prior to January 1, 2027:**
   - Verify `vercel.json` cron schedules (`/api/v1/automation/cron`, `/api/v1/integrations/zerodha/cron`, `/api/v1/jobs/outbox`, `/api/v1/integrations/gmail/cron`) and `render.yaml` Python health.
   - Confirm `verifyStagingIsolation.ts` and `verifyAll17SecurityDefinerRpcs.ts` pass against Staging (`vpqsjvnfiilxxqpnfbqb`).
   - Confirm nightly encrypted backup drill (`supabase_backup.yml`) succeeded within the prior `24h`.
