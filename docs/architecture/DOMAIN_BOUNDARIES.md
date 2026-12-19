# ArthaX — Domain Boundaries & Dependency Audit

**Updated:** 2026-12-18  
**Static Verification:** Enforced via TypeScript Compiler AST (`ts.createSourceFile` parsing static `import`, `export ... from`, dynamic `import()`, and CommonJS `require()`) in `tests/architectureBoundaries.test.ts` & full Python AST (`ast.Import` + `ast.ImportFrom` + package re-exports) in `calculation_engine/testing/unit_tests/test_architecture_boundaries.py`

---

## 1. The 15 Bounded Contexts & Actual Code Ownership

| # | Bounded Context | Next.js API Routes | Backend Services & Core Modules | Python AFCE Modules | Database Tables (`public.*`) |
|---|---|---|---|---|---|
| 1 | **Identity & Access** | `/auth/callback`, `/api/v1/user/identity`, `/api/v1/mcp/token` | `src/utils/auth.ts`, `crypto.ts`, `mcpAuth.ts`, `requestSecurity.ts` | `calculation_engine/api/auth.py` | `user_settings`, `oauth_state_nonces`, `mcp_access_tokens` |
| 2 | **Banking & Accounts** | `/api/v1/accounts`, `/api/v1/accounts/[id]` | `accountOwnership.ts`, `accountGuards.ts`, `accountCreditMeta.ts`, `creditCardMetrics.ts` | `modules/reconciliation_engine.py` | `accounts` |
| 3 | **Transaction Ledger** | `/api/v1/transactions`, `/api/v1/transactions/reclassify`, `/api/v1/transactions/rules`, `/api/v1/transfers` | `canonicalLedgerSync.ts`, `transfers.ts`, `transactionSemantics.ts`, `reclassifyTransactions.ts` | `intelligence/transfer_matcher.py`, `modules/reconciliation_engine.py` | `expenses`, `income`, `transfers`, `canonical_transactions`, `transaction_revisions`, `user_classification_rules`, `financial_audit_logs` |
| 4 | **Statement Ingestion** | `/api/v1/statements*`, `/api/v1/investments/statements*`, `/api/v1/user/bank-passwords` | `bankPasswords.ts`, `statementEnricher.ts`, `investmentIngestor.ts`, `uploadValidation.ts` | `bank_ingestion/*`, `investment_ingestion/*`, `intelligence/*` | `bank_statements`, `statement_password_hints`, `statement_attachment_jobs`, `investment_statements` |
| 5 | **Portfolio Management** | `/api/v1/calculations/portfolio`, `/api/v1/calculations/portfolio-risk` | `embeddedEngine.ts`, `riskAllocationEngine.ts` | `modules/portfolio_engine.py`, `modules/risk_allocation_engine.py` | Read-only synthesis across holdings & transactions |
| 6 | **Investment Management** | `/api/v1/stocks/*`, `/api/v1/mutual-funds/*`, `/api/v1/bonds/*`, `/api/v1/bullion/*`, `/api/v1/crypto/*` | `bondDirectory.ts`, `bullionCalculations.ts`, `mfMetadataVerifier.ts`, `binance.ts` | `modules/investment_engine.py` | `stock_holdings`, `stock_transactions`, `mutual_fund_holdings`, `mutual_fund_transactions`, `bond_holdings`, `bond_transactions`, `bullion_holdings`, `bullion_transactions`, `crypto_holdings`, `crypto_trades` |
| 7 | **Market Data & FX** | `/api/v1/stocks/quote`, `/api/v1/mutual-funds/nav`, `/api/v1/bullion/rates`, `/api/v1/crypto/market`, `/api/cache` | `src/lib/backend/marketValuation.ts`, `src/lib/engine/fxPolicy.ts`, `coalesce.ts` | `core/fx_policy.py` | Upstash Redis ephemeral cache; minimal DB fallback |
| 8 | **Wealth & Net Worth** | `/api/v1/calculations/networth`, `/api/v1/workspace/export`, `/api/v1/workspace/wipe` | `embeddedEngine.ts`, `pdfExport.ts`, `csvExport.ts` | `modules/networth_engine.py` | `net_worth_snapshots` + cross-asset read aggregation |
| 9 | **Trading & Derivatives (F&O)** | `/api/v1/fno/positions`, `/api/v1/calculations/fno` | `src/utils/fnoCalculations.ts` | `modules/fno_engine.py` | `fno_positions`, `fno_executions`, `fno_trades` |
| 10 | **Tax Computation** | `/api/v1/analytics/tax`, `/api/v1/analytics/tax/rules`, `/api/v1/calculations/tax*` | `taxRules.ts`, `taxAutoUpdater.ts` | `modules/tax_engine.py` | `user_settings` (tax rule overrides / audit metadata) |
| 11 | **Budgets & Cash Flow** | `/api/v1/recurring`, `/api/v1/shortcuts/expense`, `/api/v1/calculations/budget|debt|goals|forecast/runway` | `budgetUtils.ts`, `debtEngine.ts`, `goalEngine.ts`, `recurringJobs.ts` | `modules/budget_engine.py`, `debt_engine.py`, `goal_engine.py`, `expense_engine.py`, `income_engine.py` | `budgets`, `goals`, `debts`, `recurring_rules` |
| 12 | **Family Finance** | `/api/v1/family/reconcile` | `familyMatcher.ts`, `familyAutoCreate.ts`, `classificationContext.ts` | `intelligence/classifier.py` | `family_members`, `family_responsibilities` |
| 13 | **Integrations** | `/api/v1/integrations/gmail*`, `/api/v1/integrations/zerodha*`, `/api/v1/crypto/binance*`, `/api/v1/mcp` | `gmail.ts`, `zerodha.ts`, `zerodhaSession.ts`, `zerodhaAutoLogin.ts`, `zerodhaCron.ts`, `binance.ts` | `bank_ingestion/gmail_service.py` | `gmail_integrations`, `zerodha_integrations`, `binance_integrations` |
| 14 | **Notifications** | `/api/v1/notifications/email`, `/api/v1/integrations/telegram/link`, `/api/webhooks/telegram*`, `/api/webhooks/whatsapp` | `emailAlerts.ts`, `resendMailer.ts`, `telegram.ts`, `whatsapp.ts` | — | `telegram_links`, `telegram_link_tokens` |
| 15 | **Analytics & Reporting** | `/api/v1/analytics`, `/api/v1/ai/ask`, `/api/v1/calculations/validation|history|health` | `financialRag.ts`, `gemini.ts`, `multimodalClassifier.ts` | `intelligence/forecaster.py`, `audit/calculation_logger.py` | `financial_audit_logs`, `calculation_logs` |

---

## 2. Dependency Rules & Resolved Circular Imports

```mermaid
flowchart LR
    Components["src/components (UI)"] --> PublicUtils["src/utils (Shared Helpers/Domain)"]
    ApiRoutes["src/app/api/* (Route Handlers)"] --> BackendSvc["src/lib/backend/* (Server Services)"]
    ApiRoutes --> CalcEngines["src/lib/engine/* & Python AFCE"]
    BackendSvc --> PublicUtils
    BackendSvc --> LeafClients["supabase/admin.ts & inFlightCoalesce.ts & zerodhaSession.ts"]
```

- **Cycles Resolved (`2 -> 0`):**
  1. `src/utils/redis.ts <-> src/utils/coalesce.ts` resolved by extracting [inFlightCoalesce.ts](file:///c:/Users/saran/Desktop/arthaX/src/utils/inFlightCoalesce.ts) cleanly re-exported by both.
  2. `src/utils/zerodha.ts <-> src/utils/zerodhaAutoLogin.ts` resolved by extracting [zerodhaSession.ts](file:///c:/Users/saran/Desktop/arthaX/src/utils/zerodhaSession.ts).
- **Documented Legacy Debt (Allowlisted, Blocked From Expansion):**
  - `20` UI files in `src/components/` import browser `@/utils/supabase/client.ts` directly (for Realtime channel listeners, auth session reads, and legacy direct queries in `SettingsSection.tsx`, `BudgetsSection.tsx`, etc.). Adding a 21st direct component DB dependency fails [architectureBoundaries.test.ts](file:///c:/Users/saran/Desktop/arthaX/tests/architectureBoundaries.test.ts).
- **Modularization Progress & Remaining Large Files:**
  - **Completed (`2026-12-19`):** Extracted `src/utils/workspaceExportClient.ts` from `SettingsSection.tsx`, split `src/utils/fnoCalculations.ts` into `src/utils/fno/{types,charges,greeks,strategy,portfolio}.ts`, extracted `src/lib/engine/forecastAnomalyEngine.ts` and `src/lib/engine/portfolioEngine.ts` from `embeddedEngine.ts`, consolidated `src/utils/supabaseErrors.ts` and `src/lib/backend/pythonStatementBridge.ts`.
  - **Remaining Monolithic Candidates:** `SettingsSection.tsx` (~4,250 lines), `gmail.ts` (~3,246 lines), `FamilySection.tsx` (~2,380 lines), `BudgetsSection.tsx` (~2,277 lines), `tax_engine.py` (~2,588 lines), `fno_engine.py` (~2,032 lines), `api/webhooks/telegram/route.ts` (~2,104 lines).
