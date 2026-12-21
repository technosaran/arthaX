# ArthaX — Remediation Tracker

**Last Updated:** 2026-12-20  
**Baseline Commit:** `7bae190` (`main`)

| Finding ID | Priority | Title | Status | Implementation & Verification |
|---|---|---|---|---|
| `AUD-P0-01` | P0 | Replace tautological `netWorthIdentityDelta` with ledger/holding/snapshot cross-checks | `FIXED` | `src/app/api/v1/analytics/route.ts` |
| `AUD-P0-02` | P0 | Select `current_price`, `current_rate_per_gram`, `purchase_date` in Analytics & Tax | `FIXED` | `src/app/api/v1/analytics/route.ts`, `src/app/api/v1/analytics/tax/route.ts` |
| `AUD-P0-03` | P0 | Model What-If deficit burn (`EMI > disposable income`), salary SIP coupling & 3-mo/SIP baseline | `FIXED` | `wealthForecastEngine.ts`, `wealth_forecast_engine.py`, `nlWhatIfEngine.ts`, `ai/ask/route.ts` |
| `AUD-P0-04` | P0 | Resolve `percentMoney` signature collision & unclamp analytics savings/budget ratios | `FIXED` | `src/utils/money.ts`, `mobile/src/engine/money.ts`, `analytics/route.ts` |
| `AUD-P0-05` | P0 | Fetch CG charges, add 4% cess field & forward 111A/112A breakdown into surcharge relief | `FIXED` | `analytics/tax/route.ts`, `tax_engine.py` |
| `AUD-P0-06` | P0 | Support corporate actions (`RIGHTS`, `MERGER_IN/OUT`, `DEMERGER`, `SPLIT`, `DRIP`) in DB & FIFO | `FIXED` | `20261222000001_*.sql`, `investment_engine.py`, `portfolioEngine.ts`, `analytics/tax/route.ts` |
| `AUD-P0-07` | P0 | Separate GDPR account deletion revision purge from workspace wipe (`transaction_revisions`) | `FIXED` | `20261222000001_*.sql`, `user/account/route.ts` |
| `AUD-P1-01` | P1 | Enable reachable `STALE` Truth classification & timestamped Redis FX staleness checks | `FIXED` | `analytics/route.ts`, `marketValuation.ts` |
| `AUD-P1-02` | P1 | Expand `/reconciliation/issues` checks, auto-resolve fixed issues, wire daily cron scan | `FIXED` | `reconciliationScanner.ts`, `reconciliation/issues/route.ts`, `automation/cron/route.ts` |
| `AUD-P1-03` | P1 | Port MF/ETF sleeve logic, undated trade flags, date-aware tax horizon & `fromCents` overflow safety | `FIXED` | `portfolioEngine.ts`, `riskAllocationEngine.ts`, `money.ts` |
| `AUD-P1-04` | P1 | Add Optimistic/Base/Pessimistic bands & sensitivity matrix to What-If Simulator | `FIXED` | `wealthForecastEngine.ts`, `wealth_forecast_engine.py`, `nlWhatIfEngine.ts` |
| `AUD-P1-05` | P1 | Preserve F&O exit `executed_at` & expose charge-adjusted `netMaxProfit`/`netMaxLoss` | `FIXED` | `src/utils/fno/portfolio.ts`, `src/utils/fno/strategy.ts`, `src/utils/fno/types.ts` |
| `AUD-P1-06` | P1 | Fail-closed cache/alert-list/OAuth purge on account delete & wipe vault files on workspace wipe | `FIXED` | `storageCleanup.ts`, `user/account/route.ts`, `workspace/wipe/route.ts` |
| `AUD-P1-07` | P1 | Expand `workspace/export` to all 40+ tables, signed vault URLs & `truncated_entities` | `FIXED` | `src/app/api/v1/workspace/export/route.ts` |
| `AUD-P1-08` | P1 | Validate Vault multipart extension & metadata BEFORE upload and fix multipart idempotency | `FIXED` | `src/app/api/v1/wealth/documents/route.ts` |
| `AUD-P1-09` | P1 | Enforce read-only `/sapi/v1/account/apiRestrictions` check in Binance `connect` | `FIXED` | `src/utils/binance.ts`, `src/app/api/v1/crypto/binance/connect/route.ts` |
| `AUD-P1-10` | P1 | Guard `storage.objects` DDL (`insufficient_privilege`), fix CI `npx --yes tsx@4.19.2`, document GitHub Env config | `PARTIAL_BLOCKED` | SQL & workflows fixed locally; GitHub Actions `staging` secrets & `production` approval rules remain external config (`KL-03`) |
| `AUD-P1-11` | P1 | Add Sentry `beforeSendTransaction` & harden logger PII redaction (Aadhaar, email, OAuth, narration) | `FIXED` | `src/sentry.*.config.ts`, `src/instrumentation-client.ts`, `src/utils/logger.ts` |
| `AUD-P1-12` | P1 | Wire Web AI Ask, Tax AY selector + CSV/PDF export, Goal probability & Stock HHI diagnostics | `FIXED` | `WealthIntelligencePanel.tsx`, `TaxSection.tsx`, `pdfExport.ts`, `GoalsSection.tsx`, `StocksSection.tsx`, `HubScreen.tsx` |
| `AUD-P2-01` | P2 | Add missing FKs & indexes (`refund_income_id`, `linked_goal_id`, `linked_loan_account_id`, `transaction_revisions`) | `FIXED` | `20261222000001_*.sql` |
| `AUD-P2-02` | P2 | Add `claimCronExecution` lock on `/api/v1/jobs/recurring` | `FIXED` | `src/app/api/v1/jobs/recurring/route.ts`, `src/utils/cronExecution.ts` |
| `AUD-P2-03` | P2 | Sync `scripts/backupVerify.sql` & expand `scripts/verifyStagingIsolation.ts` across all user tables | `FIXED` | `scripts/backupVerify.sql`, `scripts/verifyStagingIsolation.ts` |
| `AUD-P2-04` | P2 | Mask PAN & account numbers in `financialRag.ts` ledger prompt context | `FIXED` | `src/utils/financialRag.ts` |
| `AUD-P2-05` | P2 | Expose Wealth Vault in `MobileBottomNav.tsx` & add RN `accessibilityLabel` | `FIXED` | `src/components/MobileBottomNav.tsx`, `mobile/src/screens/investments/InvestmentsScreen.tsx` |
