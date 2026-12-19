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
| `npm run test` (Vitest) | **PASS** | `135` files passed, `1,000` tests passed (`64.40s`) |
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
| **AUD-001** | **P1** | Database / Governance | `supabase/migrations/20261218000004*`, `20261218000005*`, `docs/audit/REMAINING_RISKS.md` | `20261218000001`–`000005` exist in repo (`72/72`); verify `20261218000003` (`immutable_transaction_revisions`), `000004`, `000005` live sync status across Staging & Production before Jan 1, 2027 transition | Drift between Staging/Production ledger revision guarantees if any recent migration was not pushed | Verify `Deploy Supabase Migrations` status against live schema metadata (read-only) and design idempotent Jan 1, 2027 transition procedure | Read-only migration table inspection + PGlite `migrationReplay202612.test.ts` + Staging dry-run |
| **AUD-002** | **P1 (Partially Hardened)** | Security / Architecture Boundary | `tests/architectureBoundaries.test.ts`, `src/components/{Family,Settings,Dashboard,Expenses,Budgets,Goals,Ledger,Income,Accounts,Bonds,Stocks,MutualFunds}Section.tsx`, `AccountAdjustModal.tsx`, `CommandPalette.tsx`, `EmailStatementStatusBanner.tsx` | **Hardened guard:** Split `DIRECT_SUPABASE_QUERY_ALLOWLIST` (`15` active query components) from `DIRECT_SUPABASE_COMPONENT_ALLOWLIST` (`20`) so `5` auth-token-only components (`EmailAlertsCard`, `FnoSection`, `GoldSilverSection`, `McpIntegrationCard`, `TopNav`) and all new UI components fail AST boundary tests if `.from()` / `.rpc()` calls are introduced. Remaining `15` legacy UI components still use browser table queries | Direct browser table mutations bypass centralized Zod validation, consistent Redis cache invalidation, audit trails, and unified API error normalization; relies solely on Supabase RLS | Incrementally migrate the remaining `15` components onto authenticated `/api/v1/*` routes | Two-user RLS tests + Playwright E2E + `architectureBoundaries.test.ts` |
| **AUD-003** | **P1 (Resolved 2026-12-19)** | Financial Engine & Tax Rules Parity | `calculation_engine/config/tax_policy.json`, `calculation_engine/modules/tax_engine.py`, `src/utils/taxRules.ts`, `tests/taxRulesAndApi.test.ts` | **Resolved:** Extracted statutory Indian AY `2024-2025`–`2027-2028` slabs, standard deductions, Sec 87A rebate caps, marginal relief flags, and equity/bullion/bonds/crypto capital gains rates into shared `calculation_engine/config/tax_policy.json` consumed by both Python `tax_engine.py` and TS `taxRules.ts` (preserving object identity for `TAX_RULES_BY_AY` and Decimal precision) | Eliminated cross-language statutory preset drift between `/api/v1/analytics/tax` and Python AFCE `/api/v1/calculations/tax` | Completed | `taxRulesAndApi.test.ts` (`1001/1001` Vitest) + `test_tax_engine.py` (`429/429` Pytest) |
| **AUD-004** | **P1 (Resolved 2026-12-19)** | Statement Parser & Adapter Hygiene | `calculation_engine/bank_ingestion/{axis,hdfc,icici,kotak,sbi}_adapter.py` | **Resolved:** Verified all CSV adapters pass `balance_after_transaction` directly to `finalize_statement_parse()`, removed unused leftover `reported_opening`/`closing_balance`/`header_line` local bindings in Axis/HDFC/ICICI/Kotak adapters, and added explicit exception chaining (`from e`) in `sbi_adapter.py` | Eliminated dead local balance state and achieved `0` `pyflakes` warnings across all production Python modules | Completed | `pyflakes` (`exit 0`) + `pytest` bank ingestion & golden statement suites (`429/429`) |
| **AUD-005** | **P2** | Backend Security & Admin Client Hygiene | `src/app/api/` (`48` of `67` routes reference `supabaseAdmin`) | `48` API route handlers import `supabaseAdmin` (service-role client bypassing RLS in server code) | High blast radius if any future route refactor omits explicit `eq("user_id", user.id)` scoping or ownership check | Run a systematic security audit of all `48` `supabaseAdmin` routes to verify explicit user scoping, CSRF, rate limits, and no PII/secret leaks in error payloads | Static route audit + negative multi-tenant API authorization tests |
| **AUD-006** | **P2** | Maintainability & Oversized Modules | `SettingsSection.tsx` (`4,251` lines), `gmail.ts` (`3,246`), `tax_engine.py` (`2,588`), `FamilySection.tsx` (`2,381`), `BudgetsSection.tsx` (`2,277`), `fno_engine.py` (`2,250`), `ExpensesSection.tsx` (`2,179`), `telegram/route.ts` (`2,104`), `DashboardSection.tsx` (`2,007`), `BondsSection.tsx` (`1,967`) | Multiple UI components and backend/webhook handlers mix UI presentation, local state, direct DB persistence, and formatting in >2,000-line files; test assertions also inspect string literals in `SettingsSection.tsx`, `CryptoSection.tsx`, `DashboardSection.tsx` | High cognitive load, brittle merge surface, and difficult isolated testing | Refactor cohesively when touching each domain (e.g., separate Telegram command handlers by domain; separate Gmail OAuth/sync/retry helpers), keeping string-inspection tests synchronized | ESLint, `tsc`, Vitest, Playwright |
| **AUD-007** | **P2 (Resolved Production / Minor Test Lint Remaining)** | Code Quality / Type Layering | `calculation_engine/modules/tax_engine.py:2284`, `src/utils/fno/{types,charges}.ts`, `calculation_engine/testing/unit_tests/*` | **Resolved for production code:** Removed unused `new_cfg` in `tax_engine.py` (`pyflakes` now `0` across all production Python modules) and moved F&O charge/STT types into zero-dependency `src/utils/fno/types.ts` (re-exported via `charges.ts`). `13` minor unused imports/definitions remain inside `calculation_engine/testing/unit_tests/*` | Clean type-only DAG (`types.ts` has `0` imports) and `0` ESLint/pyflakes noise in production modules | Clean remaining unused test imports opportunistically | `pyflakes`, `pytest`, `tsc --noEmit`, `eslint`, `architectureBoundaries.test.ts` |
| **AUD-008** | **P3** | Auth Governance (Plan-Gated) | Supabase Auth config (`docs/audit/REMAINING_RISKS.md` `R-05`) | `auth_leaked_password_protection` disabled (Supabase Pro-plan gated) | No HaveIBeenPwned password check on free Supabase tier | Enable if project upgrades to Supabase Pro | Supabase Auth advisor check |

---

## 4. Recommended Incremental Execution Order

Following Section 17 of the master roadmap without changing 100 files in one unreviewed batch:
1. **Immediate (Completed on this pass):** Baseline verified at `3098b7a`; cleanup documentation reconciled (`docs/cleanup/`); `POST_CLEANUP_REVIEW.md` and Phase 1 `INITIAL_AUDIT_REPORT.md` established.
2. **Next Pass — Phase 2 & 3 (Financial Engine & Statement Parser P1s):** Resolve `AUD-003` (shared declarative tax policy / parity audit) and `AUD-004` (bank adapter unused balance variables + parser confidence/duplication verification) + `AUD-007` (`pyflakes` / `fno/types.ts`).
3. **Following Pass — Phase 4 & 5 (Database, Security & API Boundary P1/P2s):** Complete `AUD-001` (live migration parity & Jan 1, 2027 transition design), `AUD-002` (tighten `architectureBoundaries.test.ts` allowlist & start migrating high-risk direct-Supabase mutations like `AccountAdjustModal.tsx` / `FamilySection.tsx`), and `AUD-005` (`48` `supabaseAdmin` route scoping audit).
4. **Subsequent Passes — Phases 6–12:** Expanded adversarial test coverage, measured API/dashboard performance benchmarking, operational runbooks (`OPERATIONS_AND_RECOVERY.md`), UI/UX & accessibility (`UI_UX_AUDIT.md`), January 2027 readiness (`JANUARY_2027_READINESS.md`), and optional AI/product innovation evaluations (`PRODUCT_INNOVATION_ROADMAP.md`).
