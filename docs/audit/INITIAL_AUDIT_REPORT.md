# ArthaX — Initial Repository Audit & Prioritized Issue Register (Phase 1)

**Audit Date:** 2026-12-19  
**Branch & Baseline HEAD:** `main` @ `3098b7a`  
**Prior Audit History Retained:** `docs/audit/` (2026-12-18 production/staging audit reports) & `docs/cleanup/` (2026-12-19 repository cleanup & [POST_CLEANUP_REVIEW.md](../cleanup/POST_CLEANUP_REVIEW.md))  

---

## 1. Current Verified Baseline (`main` @ `3098b7a`)

| Gate / Metric | Status | Measured Result |
|---|---|---|
| Git Tree & Branches | Clean | `main` is the sole local & remote branch (`12` stale/Dependabot remote branches merged/cleaned up) |
| Tracked Files | Measured | `750` total git-tracked files |
| `npm run typecheck` | **PASS** | Exit `0` |
| `npm run lint` | **PASS** | Exit `0` (`0` errors, `0` warnings) |
| `npm run test` (Vitest) | **PASS** | `135` files passed, `1,000` tests at `3098b7a` baseline (`1,004` post-remediation; historical `2026-12-18` count was `999` in `TEST_COVERAGE_REPORT.md`) |
| `npm run test:py` (Pytest) | **PASS** | `429` passed, `3` warnings (`22.52s`) |
| `npm run build` (Next.js `16.5.2`) | **PASS** | Exit `0`, `74/74` static pages, `.next/static` = `4.5 MB` |
| Mobile (`tsc --noEmit` + `verifyAfceEngine.js`) | **PASS** | Exit `0`, `4/4` AFCE checks passed |
| GitHub Actions CI (`b982ba9`) | **PASS** | Run `50467083196`: `8/8` jobs passed |

---

## 2. Architecture & Ownership Snapshot

- **Frontend / BFF (`src/`):** Next.js `16.5.2` App Router, React `19.3.1`, `67` API routes under `src/app/api/` + `src/app/auth/callback/route.ts` (`68` route handlers total).
- **Financial Engines:** Hybrid Python FastAPI AFCE (`api/index.py` + `calculation_engine/`, thin local dev runner `python_service/main.py`) + TypeScript engine (`src/lib/engine/`, `src/utils/fno/*`, `src/utils/taxRules.ts`, `src/app/api/v1/analytics/*`) + Mobile offline subset (`mobile/src/engine/afceCore.ts`).
- **Database (`supabase/migrations/`):** `72` forward SQL migrations (`20261111000000`–`20261218000005`), `44` `public.*` tables, `43` `public.*` SQL function definitions, plus legacy test-referenced snapshot `supabase_schema.sql`.
- **Operations & Workflows (`.github/workflows/`):** `6` workflows (`ci.yml`, `production_smoke_check.yml`, `render_keepalive.yml`, `supabase_backup.yml`, `supabase_migrations.yml`, `zerodha_auto_sync.yml`).

---

## 3. Prioritized Issue Register (Current Codebase State)

*(Pre-existing resolved P0/P1 findings from the 2026-12-18 audit remain documented in [CONFIRMED_ISSUES.md](./CONFIRMED_ISSUES.md) and [REMAINING_RISKS.md](./REMAINING_RISKS.md). Below are the active remaining findings verified on `main` @ `3098b7a`.)*

| ID | Priority | Domain | File Path(s) | Evidence | Impact | Proposed Fix | Verification Method |
|---|---|---|---|---|---|---|---|
| **AUD-001** | **P1 (Verified Synced 2026-12-19)** | Database / Governance | `supabase/migrations/20261218000001`–`000005`, `docs/audit/REMAINING_RISKS.md`, `docs/audit/JANUARY_2027_READINESS.md` | **Verified:** `Deploy Supabase Migrations` run `50291467043` (`2026-12-18`) passed on `main` after commit `60d71ae`, confirming all `72/72` migrations deployed across Production & Staging; documented safe Jan 1, 2027 transition strategy in [JANUARY_2027_READINESS.md](./JANUARY_2027_READINESS.md) | Keeps Staging/Production ledger revision guarantees aligned without destructive changes | Completed (`PGlite` `migrationReplay202612.test.ts` + CI run `50291467043`) | Runbook + CI workflow logs |
| **AUD-002** | **P1 (In Progress — `7` Query Components Remaining)** | Security / Architecture Boundary | `tests/architectureBoundaries.test.ts`, `src/components/{AccountsSection,StocksSection,AccountAdjustModal,IncomeSection,ExpensesSection}.tsx`, `src/utils/apiClient.ts` (`fetchAllTransactionsByType`), `src/app/api/v1/{accounts,transactions/rules}/`, remaining `7` direct-query UI components | **Hardened + 5 Modules Clean:** Migrated `AccountAdjustModal.tsx`, `StocksSection.tsx`, `AccountsSection.tsx`, `IncomeSection.tsx`, and `ExpensesSection.tsx` off all direct `.from()`/`.rpc()` calls onto `/api/v1/{accounts,transfers,transactions,transactions/rules}` (`AccountsSection`, `IncomeSection`, and `ExpensesSection` retain Realtime channel subscriptions only). Tightened `DIRECT_SUPABASE_QUERY_ALLOWLIST` from `15` down to **`7`** components (`BudgetsSection`, `CommandPalette`, `DashboardSection`, `FamilySection`, `GoalsSection`, `LedgerSection`, `SettingsSection`) | Direct browser mutations bypass Zod validation, server audit logging (`financial_audit_logs`), and Redis cache invalidation | Incrementally migrate the remaining `7` direct-query UI components onto `/api/v1/*` routes | `accountDeletion.test.ts`, `architectureBoundaries.test.ts`, `Vitest` (`1,004`), Playwright E2E |
| **AUD-003** | **P1 (Resolved 2026-12-19)** | Financial Engine & Tax Rules Parity | `calculation_engine/config/tax_policy.json`, `calculation_engine/modules/tax_engine.py`, `src/utils/taxRules.ts`, `tests/taxRulesAndApi.test.ts` | **Resolved:** Extracted statutory Indian AY `2024-2025`–`2027-2028` slabs, standard deductions, Sec 87A rebate caps, marginal relief flags, and equity/bullion/bonds/crypto capital gains rates into shared `calculation_engine/config/tax_policy.json` consumed by both Python `tax_engine.py` and TS `taxRules.ts` (preserving object identity for `TAX_RULES_BY_AY` and Decimal precision) | Eliminated cross-language statutory preset drift between `/api/v1/analytics/tax` and Python AFCE `/api/v1/calculations/tax` | Completed | `taxRulesAndApi.test.ts` (`1001/1001` Vitest) + `test_tax_engine.py` (`429/429` Pytest) |
| **AUD-004** | **P1 (Resolved 2026-12-19)** | Statement Parser & Adapter Hygiene | `calculation_engine/bank_ingestion/{axis,hdfc,icici,kotak,sbi}_adapter.py` | **Resolved:** Verified all CSV adapters pass `balance_after_transaction` directly to `finalize_statement_parse()`, removed unused leftover `reported_opening`/`closing_balance`/`header_line` local bindings in Axis/HDFC/ICICI/Kotak adapters, and added explicit exception chaining (`from e`) in `sbi_adapter.py` | Eliminated dead local balance state and achieved `0` `pyflakes` warnings across all production Python modules | Completed | `pyflakes` (`exit 0`) + `pytest` bank ingestion & golden statement suites (`429/429`) |
| **AUD-005** | **P2 (Verified Clean 2026-12-19)** | Backend Security & Admin Client Hygiene | `src/app/api/` (`48` routes referencing `supabaseAdmin`) | **Audited across all 48 `supabaseAdmin` routes:** `42` authenticated `/api/v1/*` routes enforce auth + `rateLimit` + `user_id` scoping; all `5` `csrf=false` non-cron/webhook `supabaseAdmin` routes (`health`, `crypto/trades`, `gmail/oauth`, `gmail/callback`, `zerodha/callback`) export `GET` only; remaining routes are fail-closed cron (`CRON_SECRET`), Telegram/WhatsApp webhooks, and Apple Shortcuts (`/api/shortcuts/expense` with IP rate limit + secret/Bearer auth) | Confirmed no unguarded state-mutating CSRF or unauthenticated admin-client exposure in audited route handlers | Continue auditing newly added routes and migrate remaining `14` direct-Supabase UI components onto `/api/v1/*` | Static route matrix inspection + negative multi-tenant API authorization tests |
| **AUD-006** | **P2** | Maintainability & Oversized Modules | `SettingsSection.tsx` (`4,251` lines), `gmail.ts` (`3,246`), `tax_engine.py` (`2,588`), `FamilySection.tsx` (`2,381`), `BudgetsSection.tsx` (`2,277`), `fno_engine.py` (`2,250`), `ExpensesSection.tsx` (`2,179`), `telegram/route.ts` (`2,104`), `DashboardSection.tsx` (`2,007`), `BondsSection.tsx` (`1,967`) | Multiple UI components and backend/webhook handlers mix UI presentation, local state, direct DB persistence, and formatting in >2,000-line files; test assertions also inspect string literals in `SettingsSection.tsx`, `CryptoSection.tsx`, `DashboardSection.tsx` | High cognitive load, brittle merge surface, and difficult isolated testing | Refactor cohesively when touching each domain (e.g., separate Telegram command handlers by domain; separate Gmail OAuth/sync/retry helpers), keeping string-inspection tests synchronized | ESLint, `tsc`, Vitest, Playwright |
| **AUD-007** | **P2 (Resolved Production / Minor Test Lint Remaining)** | Code Quality / Type Layering | `calculation_engine/modules/tax_engine.py:2284`, `src/utils/fno/{types,charges}.ts`, `calculation_engine/testing/unit_tests/*` | **Resolved for production code:** Removed unused `new_cfg` in `tax_engine.py` (`pyflakes` now `0` across all production Python modules) and moved F&O charge/STT types into zero-dependency `src/utils/fno/types.ts` (re-exported via `charges.ts`). `13` minor unused imports/definitions remain inside `calculation_engine/testing/unit_tests/*` | Clean type-only DAG (`types.ts` has `0` imports) and `0` ESLint/pyflakes noise in production modules | Clean remaining unused test imports opportunistically | `pyflakes`, `pytest`, `tsc --noEmit`, `eslint`, `architectureBoundaries.test.ts` |
| **AUD-008** | **P3** | Auth Governance (Plan-Gated) | Supabase Auth config (`docs/audit/REMAINING_RISKS.md` `R-05`) | `auth_leaked_password_protection` disabled (Supabase Pro-plan gated) | No HaveIBeenPwned password check on free Supabase tier | Enable if project upgrades to Supabase Pro | Supabase Auth advisor check |
| **AUD-009** | **P2 (Resolved 2026-12-19)** | Monitoring & Error Serialization | `src/utils/logger.ts`, `tests/developerObservability.test.ts` | **Resolved:** Plain PostgREST/database error objects (`{ code, message, ... }`) previously serialized as `[object Object]`, and `scrubSensitiveString` produced `[REDACTED]]` on already-sanitized keys. Added `formatUnknownError()` (with `sanitizeMetadata` + `err.name`) and negative lookahead in `scrubSensitiveString` | Structured error logs preserve error code/message without `[object Object]` while keeping credentials redacted | Completed | `tests/developerObservability.test.ts` (`10/10`) |

---

## 4. Recommended Incremental Execution Order

Following Section 17 of the master roadmap without changing 100 files in one unreviewed batch:
1. **Immediate (Completed on this pass):** Baseline verified at `3098b7a`; cleanup documentation reconciled (`docs/cleanup/`); `POST_CLEANUP_REVIEW.md` and Phase 1 `INITIAL_AUDIT_REPORT.md` established.
2. **Next Pass — Phase 2 & 3 (Financial Engine & Statement Parser P1s):** Resolve `AUD-003` (shared declarative tax policy / parity audit) and `AUD-004` (bank adapter unused balance variables + parser confidence/duplication verification) + `AUD-007` (`pyflakes` / `fno/types.ts`).
3. **Following Pass — Phase 4 & 5 (Database, Security & API Boundary P1/P2s):** Complete `AUD-001` (live migration parity & Jan 1, 2027 transition design), `AUD-002` (tighten `architectureBoundaries.test.ts` allowlist & start migrating high-risk direct-Supabase mutations like `AccountAdjustModal.tsx` / `FamilySection.tsx`), and `AUD-005` (`48` `supabaseAdmin` route scoping audit).
4. **Subsequent Passes — Phases 6–12:** Expanded adversarial test coverage, measured API/dashboard performance benchmarking, operational runbooks (`OPERATIONS_AND_RECOVERY.md`), UI/UX & accessibility (`UI_UX_AUDIT.md`), January 2027 readiness (`JANUARY_2027_READINESS.md`), and optional AI/product innovation evaluations (`PRODUCT_INNOVATION_ROADMAP.md`).
