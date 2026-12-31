# ArthaX — Financial Integrity & Database Security Audit Report

**Audit Date:** 31 December 2026  
**Scope:** Forex Accounting & RPC Security, Partial-Exit P&L Aggregation, Cross-Engine Consolidation, Database RLS & Double-Entry Ledger, Schema Synchronization

---

## 1. Critical & High Financial Issues Discovered & Remediated

### Issue 1 (`HIGH`): Partial-Exit Realized P&L Omitted on `OPEN` Forex Positions
- **Root Cause:** `evaluateForexPortfolio()` previously aggregated `pos.realized_pnl` only inside the `CLOSED` branch. An `OPEN` Forex position that had completed one or more partial exits carried non-zero `realized_pnl` in `forex_positions`, which was silently excluded from `summary.totalRealizedPnlInr` and `summary.totalNetPnlInr`.
- **Remediation:**
  1. Implemented canonical Python `ForexEngine` (`calculation_engine/modules/forex_engine.py`), aggregating `realized_pnl` for **both `OPEN` and `CLOSED` positions** once per position without double counting, while summing `unrealized_pnl` only over remaining open units (`OPEN` positions).
  2. Flagged missing FX conversion (`has_unconverted_quotes = true` / `hasUnconvertedQuotes = true`) whenever a non-INR position or realized P&L lacks a convertible quote rather than defaulting silently to zero or mixing currencies.
  3. Migrated `GET / POST /api/v1/forex/positions` to Python `/api/py/calculations/forex` (with fail-closed `503 SERVICE_UNAVAILABLE` if offline) and removed the duplicate `evaluateForexPortfolio`, `calculateForexRealizedPnl`, and `resolveCombinedForexRealizedPnl` functions from `src/utils/forexCalculations.ts`.
- **Verified By:** `tests/forexSection.test.ts`, `tests/forexIntegrityAndDb.test.ts` (including single partial exit, multiple sequential partial exits, final exit after partial exits, LONG & SHORT, fee currency != quote currency, missing FX conversion).

### Issue 2 (`CRITICAL`): Forex Atomic RPCs Trusted Caller-Supplied P&L and Granted Execute to `authenticated`
- **Root Cause:** `supabase/migrations/20261231000001_forex_atomic_rpcs.sql` declared `fn_create_forex_position_atomic` and `fn_square_off_forex_position_atomic` as `SECURITY DEFINER`, accepted `p_leg_pnl` and `p_updated_realized_pnl` directly from callers, and granted `EXECUTE` to `authenticated`. An authenticated user could invoke PostgREST RPC directly for their own `user_id` with fabricated P&L values.
- **Remediation (`supabase/migrations/20261231000002_harden_forex_rpc_service_role_only.sql`):**
  1. Revoked `EXECUTE` from `PUBLIC`, `anon`, and `authenticated`; granted `EXECUTE` **exclusively to `service_role`**.
  2. Added explicit runtime guard `IF v_caller_role IS DISTINCT FROM 'service_role' THEN RAISE EXCEPTION ... USING ERRCODE = '42501'; END IF;` inside both functions while preserving `SET search_path = public, pg_temp` and `FOR UPDATE` row locking + optimistic concurrency (`p_expected_open_units`).
  3. Added database-level validation on `p_exit_units`, `p_exit_rate`, `p_fees`, `p_fee_currency`, and exact mathematical P&L consistency verification against `entry_rate`, `exit_rate`, `direction`, and prior `realized_pnl` whenever currencies match.
- **Verified By:** PGlite tests in `tests/forexIntegrityAndDb.test.ts` (direct `authenticated` call rejected with `42501`, `service_role` succeeds atomically, fabricated `p_leg_pnl` rejected) and `tests/schemaDriftVerification.test.ts`.

### Issue 3 (`MEDIUM`): Python `NetWorthCalculationRequest` Dropped `include_crypto_in_net_worth` & `ExpenseEngine` Cashflow Exclusion Parity
- **Root Cause Discovered During Migration:**
  1. Pydantic model `NetWorthCalculationRequest` in `calculation_engine/api/calculation_routes.py` did not declare `include_crypto_in_net_worth` or `extra="allow"`, silently stripping `include_crypto_in_net_worth: false` on HTTP calls and defaulting to consolidated USD crypto inclusion (`crypto_with_live_fx_strict_separated` golden vector).
  2. `is_transfer_or_reversal` in `calculation_engine/modules/expense_engine.py` did not treat `family_member_id` or `excluded_from_cashflow` identically to web/mobile cashflow exclusion logic.
- **Remediation:**
  1. Added `model_config = ConfigDict(extra="allow")` and `include_crypto_in_net_worth: Optional[bool] = True` to `NetWorthCalculationRequest` in `calculation_engine/api/calculation_routes.py`.
  2. Updated `is_transfer_or_reversal` in `calculation_engine/modules/expense_engine.py` to exclude `excluded_from_cashflow` and `family_member_id` rows consistently across Income/Expense engines.

### Issue 4 (`HIGH`): Silent TypeScript Fallback Execution Masked Calculation Drift During Python Outages
- **Root Cause:** `/api/v1/calculations/[...path]/route.ts`, `TaxSection.tsx`, `nlWhatIfEngine.ts`, `emailAlerts.ts`, `mcp/tools/*`, and `mobile/src/context/FinancialContext.tsx` silently switched to independent TS calculation copies (`embeddedEngine.ts`, `afceCore.ts`, `LOCAL_COMPOUND`) when Python or server data was unavailable.
- **Remediation:** Eliminated all silent TS fallback calculation paths and deleted all duplicate TS engines; endpoints now fail closed with HTTP `503 SERVICE_UNAVAILABLE` and UI/Mobile preserve inputs with explicit unavailability notices.

---

## 2. Database, Schema Drift, RLS & Ledger Audit Summary
- **Migrations Replayed:** Chronological PGlite replay (`tests/migrationReplay202612.test.ts`, `tests/schemaDriftVerification.test.ts`, `tests/securityRemediationDb.test.ts`, `tests/postgresMigrationsAndDbBehavior.test.ts`) verified cleanly with zero errors.
- **RLS & Multi-Tenant Isolation:** `schemaDriftVerification.test.ts` verified 100% RLS enablement, FK index coverage, and `SECURITY DEFINER` search-path / ACL hardening (no `anon`/`public` execute privileges on privileged RPCs) across all tables and migrations including `20261231000002_harden_forex_rpc_service_role_only.sql`.
- **Supabase Types Sync (`src/types/database.types.ts`):** Confirmed `fn_create_forex_position_atomic` and `fn_square_off_forex_position_atomic` definitions match hardened SQL parameter signatures cleanly.

---

## 3. Remaining Known Limitations
- **Mobile Runtime Offline Mode:** When offline without connectivity to the Next.js/Python BFF, the mobile app displays cached server valuations (flagged with explicit staleness/offline status) or `"UNAVAILABLE"` / `"DEMO"` placeholders rather than computing local net worth, tax, or compound forecasts offline.
- **Tax Route Mixed-Mode Optimization (`src/app/api/v1/analytics/tax/route.ts`):** FD interest calculations now run via Python AFCE and `/api/v1/calculations/tax/regimes` owns all regime comparison math; full delegation of all Supabase-fetched stock/MF FIFO ledger loops in `analytics/tax/route.ts` into a single `/calculations/tax` batch payload can be done incrementally without changing the external API response schema, backed by existing Python `TaxEngine`.
- **Playwright E2E Execution Against Live Render Python:** E2E in CI (`playwright.config.ts`) runs Next.js against the deterministic mock backend (`tests/e2e/mock-backend.cjs`) so UI integration tests do not require external Render/Supabase secrets in PR checks; production connectivity is validated separately by `production_smoke_check.yml`.
