# ArthaX — Remaining Risks & Production Blockers

**Audited Commit:** `1eb690f` (+ local follow-up remediation pending controlled rollout)  
**Final Verdict:** **`READY WITH CONDITIONS`**

---

## Release-Gating Blockers (Must Complete Before Declaring Live Production Ready)

| ID | Severity | Area | Classification | Description & Risk | Required Action |
| --- | --- | --- | --- | --- | --- |
| BLK-01 | **P1 (Blocker)** | Pending Schema & Function Migration (`20261130000012`) | Live DB Verification (`fvpfzbuoizzjwgekuhot`) | Migration `20261130000011` **is already live**, but new additive migration `supabase/migrations/20261130000012_reconcile_schema_and_cleanup_overloads.sql` has not been pushed yet (per `"Do not automatically deploy"`). Until applied, `net_worth_snapshots` and `user_classification_rules` remain absent on `fvpfzbuoizzjwgekuhot` (breaking `/api/v1/transactions/rules` persistence), and obsolete `fn_record_expense_atomic` (7-arg) / `fn_record_income_atomic` (6-arg) overloads remain in `pg_proc`. | Run `npx supabase db push` cleanly after code review, then verify `net_worth_snapshots`, `user_classification_rules`, and `pg_proc` on `fvpfzbuoizzjwgekuhot`. |
| BLK-02 | **P0/P1 (Blocker)** | Unpushed Application Fixes (`upload/route.ts`, `gmail.ts`, `database.types.ts`) | Static + Test Evidence | Local fixes for P0 (`fn_ingest_bank_statement_atomic` `blocked: true` / `success: false` status check in `upload/route.ts`) and P1 (atomic Gmail statement sync in `src/utils/gmail.ts`) plus later security remediations pass locally (**620** Vitest + **189** Pytest + `next build`), but are not pushed/deployed to Vercel production (`1eb690f` remains the audited deployment). | Review and apply database migrations first; then explicitly schedule the application deployment and production smoke checks. |
| BLK-03 | **P2 (Condition)** | Live Encrypted Credential Key Lineage | Unverified Assumption (SQL Prefix Only) | Live DB check confirmed 11/11 non-null credentials across `zerodha_integrations`, `binance_integrations`, `gmail_integrations`, and `statement_password_hints` are `enc:v1:`-prefixed (`0` plaintext). However, static SQL inspection cannot verify whether any of those 11 ciphertexts were originally encrypted using `SUPABASE_SERVICE_ROLE_KEY` prior to `ENCRYPTION_MASTER_KEY` rotation. | Run a read-only runtime decryption health check in a controlled environment with production `ENCRYPTION_MASTER_KEY` (and `ENCRYPTION_LEGACY_KEY` if rotating) without logging plaintext secrets. Do not drop/rotate `ENCRYPTION_LEGACY_KEY` until all rows are confirmed re-encrypted under `ENCRYPTION_MASTER_KEY`. |
| BLK-04 | **P1 (Blocker)** | Locally verified security remediations and migrations `20261130000012`–`20261130000014` | Local source + automated tests | Additional local fixes cover same-period statement conflicts, auth-trigger search paths, OAuth replay/origin checks, MCP request and tenant bounds, PDF limits, and financial validation. These are not deployed; migration `20261130000013` depends on `20261130000012`. | Review and apply migrations `000012` → `000013` → `000014` in order, then deploy the corresponding application changes and run production smoke checks. Do not skip migration `000012`. |

---

## Non-Blocking Operational & Advisory Risks

| ID | Severity | Area | Evidence Source | Description | Recommended Follow-Up |
| --- | --- | --- | --- | --- | --- |
| R-04 | **Low / Advisory** | Statutory Tax Verification (AY 2027–28) | Static Inspection + Unit Tests | `BUDGET_2026_NEW_REGIME` is decoupled in `tax_engine.py` and `src/utils/taxRules.ts`, and IST rollover tests pass. Tax calculation estimates remain subject to official Finance Act 2026 notifications. | Complete independent statutory review of AY 2027–28 slabs/rates and retain non-advisory disclaimers. |
| R-05 | **Low** | Vercel Hobby Outbox Execution Window | Static Inspection (`vercel.json`, `outboxWorker.ts`) | `outbox-worker` runs every 15 minutes (`~2,880` runs/month vs `5,000` Hobby limit) with `maxDuration = 60` and sequential job processing. Long `GMAIL_SYNC` jobs could approach the 60s limit if batch sizes grow. | Monitor `/api/v1/jobs/outbox` execution latency logs before raising `batchSize` above `10`. |
| R-06 | **Low** | Legacy `handle_new_user` / `auto_confirm_user` Search Path | Live `pg_proc` Verification | Production helper triggers were observed with `search_path=public` (`pg_temp` omitted); local migration `20261130000014` now sets `public, pg_temp` and revokes direct `PUBLIC`/`anon` execution. | Apply migration `000014`, then verify both function configurations and grants against production. |
| R-07 | **Medium** | Python calculation-service production routing | Static Inspection only | Local calculation and PDF endpoint safeguards are covered by tests, but the live production route and deployment configuration have not been smoke-tested. | Verify the deployed service routes and request limits using authorized staging credentials before claiming production coverage. |
