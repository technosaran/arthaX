# Forensic Audit Fix Log (2026-12-17)

Chronological and grouped log of all code changes, database migrations, regression suites, and verification results implemented on `main`.

---

## 1. Calculation Precision, Currency & Core Python Engines

| File | Summary of Changes |
|---|---|
| `calculation_engine/core/validators.py` | Enforced strict membership check against `ISO_4217_CURRENCIES` inside `validate_currency_code`. |
| `calculation_engine/core/precision.py` | Added `allow_none: bool = True` to `to_decimal`; updated `parse_monetary_decimal` to pass `allow_none=False` so `None` raises `InvalidFinancialDataError`. |
| `calculation_engine/modules/networth_engine.py` | Validated currency via `validate_currency_code`; forwarded `currency=preferred_currency` to `quantize_currency` (except `crypto_usd` as `"USD"`); skipped non-positive quantities on stocks/MF/bonds/crypto; added `avg_buy_price_usd` fallback. |
| `calculation_engine/modules/reconciliation_engine.py` | Validated currency and applied dynamic currency quantization; netted `refund_amount` against expenses in Check 2 & `account_flows`; treated negative liability balances (`bal < 0`) as liquid surplus assets. |
| `calculation_engine/modules/budget_engine.py` | Validated currency; cleared `is_over_budget`, zeroed `utilization_percent`, and zeroed `overspent_amount` when an unbudgeted category has net spend `<= 0.00`. |
| `calculation_engine/modules/expense_engine.py` | Added ISO 4217 `validate_currency_code` validation. |
| `calculation_engine/modules/income_engine.py` | Added ISO 4217 `validate_currency_code` validation. |
| `calculation_engine/modules/portfolio_engine.py` | Enforced same-day priority order `SPLIT(0) < BONUS(1) < BUY(2) < SELL(3)`; skipped non-positive `BUY`/`SELL` quantities; retained undated `DIVIDEND`/`COUPON_PAYOUT`/`INTEREST` payouts; prevented double-counting matched FIFO charges in `INCOMPLETE_COST_BASIS`; validated currency. |
| `calculation_engine/modules/investment_engine.py` | Validated currency; validated `buy_price > 0`, `sell_qty > 0`, and non-missing explicit proceeds **before** consuming FIFO lots in `_process_sell_tx`; reconstructed open units & cost basis for `tx_only_meta` holdings when `rem_qty > 0`. |
| `calculation_engine/modules/tax_engine.py` | Permitted zero-cost `BONUS`/`GIFT`/`ESOP_GRANT` lots in `match_lots_fifo` without requiring `"price"`; expanded buy/sell corporate-action & switch transaction sets; included `normal_tax_after_rebate` + 4% cess on non-equity slab gains in `adv_tax_base`; removed 31.2% crypto cess double-counting. |
| `calculation_engine/modules/fno_engine.py` | Switched expiry date check from UTC to IST (`Asia/Kolkata`); guarded `risk_reward_ratio` against `max_profit < 0`; validated short option ICAI turnover inputs when `sell_turnover` is absent; treated break-even closed positions (`realized_pnl == 0`) as `POSITION_REPORTED`. |

---

## 2. Bank Ingestion, Investment Ingestion & Intelligence

| File | Summary of Changes |
|---|---|
| `calculation_engine/bank_ingestion/sbi_adapter.py` | Extracted explicit opening & closing balance in table/vertical PDF modes; expanded vertical footer stop keywords; removed false `bal == amt` `dir_conf=1.0` bypass. |
| `calculation_engine/bank_ingestion/base_adapter.py` | Disallowed `< 0.95` unverified row-0 guesses from promoting statements to `RUNNING_BALANCE_CHAIN` / `VALIDATED`. |
| `calculation_engine/bank_ingestion/generic_pdf_adapter.py` | Tracked `has_leading_date`, fixed 2-token wrapped lines, and recognized `SALARY`, `DIVIDEND`, `INTEREST`, and `REFUND` as credit cues in `_finalize_generic_tx`. |
| `calculation_engine/bank_ingestion/indian_bank_adapter.py` | Tracked `amt_dir_marker` on single-amount rows so balance `CR` labels never overwrite transaction `DR/CR`. |
| `calculation_engine/bank_ingestion/gmail_service.py` | Added `attachment_id` and `email_metadata` to `skipped_pan_mismatch` responses. |
| `calculation_engine/investment_ingestion/cas_cams_adapter.py` | Ordered `redemption`/`redeem`/`swp`/`withdrawal`/`reversal`/negative-unit checks before `systematic`/`sip`. |
| `calculation_engine/investment_ingestion/broker_csv_adapter.py` | Added missing `import re`; preserved `"20 Jan 2025"` in `_parse_iso_or_cas_date`; mapped Groww/CSV `"Switch Out"` -> `"SWITCH_OUT"` / `"Switch In"` -> `"SWITCH_IN"`; handled underscored header aliases (`scheme_name`, `stock_name`, `folio_number`, `execution_date`, `order_type`). |
| `calculation_engine/intelligence/classifier.py` | Moved compound merchant rules (`HOTEL STAY`, `BAR AND RESTAURANT`, `OFFICE RENT`, `PET CARE`/`PET SHOP`, `BOOK STORE`) ahead of general heuristics; restricted Step 12 heuristics to `direction == "DEBIT"`. |
| `calculation_engine/intelligence/upi_parser.py` | Preserved `"M/S"` across `/` splitting. |
| `calculation_engine/intelligence/transfer_matcher.py` | Rejected transfer matches when both legs have non-empty >=6-char normalized `transaction_reference` strings that differ. |

---

## 3. TypeScript Core Parity, APIs, Webhooks & Supabase Migration

| File | Summary of Changes |
|---|---|
| `src/lib/engine/embeddedEngine.ts` | Matched Python `PortfolioEngine` & `NetWorthEngine`: same-day `SPLIT < BONUS < BUY < SELL`, undated income retention, non-positive quantity skipping, no double charge deduction on partial/incomplete basis. |
| `src/utils/fnoCalculations.ts` | Aligned IST expiry days, guarded `riskRewardRatio` when `maxProfit < 0`, validated leg `instrument_type`/`side` and short-option ICAI inputs, preserved `POSITION_REPORTED` for break-even `realized_pnl == 0`. |
| `src/utils/transfers.ts` | Rejected mismatched >=6-char `transaction_reference` legs in `evaluateTransferEvidence`. |
| `src/utils/expenseParser.ts` | Word-boundary (`\b...\b`) anchored single-word alphanumeric keywords in `COMPILED_CATEGORY_RULES`. |
| `src/utils/statementEnricher.ts` | Skipped `inferExpenseCategory` on `isExplicitP2pInput(tx) && !hasStrongMerchantSignals(tx)`. |
| `src/utils/canonicalLedgerSync.ts` | Added `hasConflictingMerchantSignals` check in unlinked alert dedup & extended input row typing cleanly. |
| `src/utils/gmail.ts` | Added `hasConflictingMerchantSignals` check in Gmail alert dedup; keyed `priorJobStates` by normalized filename + `attachmentId`; persisted `pySkippedPanMismatch` in `statement_attachment_jobs`. |
| `src/utils/taxAutoUpdater.ts` | Normalized `ay` key in `checkAndAutoUpdateTaxRules` to match `getCachedAutoTaxRecord`. |
| `src/app/api/v1/statements/upload/route.ts` | Forwarded `p_raw_metadata` & `needs_review` state to statement RPCs cleanly. |
| `src/app/api/v1/investments/statements/upload/route.ts` | Enforced PAN verification whenever `isCasSource || Boolean(parsedResult?.pan_masked)`. |
| `src/app/api/v1/transactions/route.ts` | Persisted `excluded_from_cashflow`, `refund_amount`, `refund_income_id`, and `splits` after `fn_record_expense_atomic` / `fn_update_expense_atomic`. |
| `src/app/api/v1/calculations/[...path]/route.ts` | Removed `verifyMutationCsrfOrigin` from read-only `GET` handler. |
| `src/app/api/v1/fno/positions/route.ts` | Handled concurrent `23505` unique-constraint conflicts idempotently (`200`). |
| `src/app/api/webhooks/telegram/route.ts` | Checked DB errors on `/setbudget` writes and returned `500` instead of false success confirmation. |
| `src/app/api/webhooks/whatsapp/route.ts` | Wrapped processing in `try/catch` and released `claimedKey` idempotency locks on invalid inputs/exceptions. |
| `supabase/migrations/20261217000004_forensic_audit_remediations.sql` | Additive migration updating `fn_delete_account_atomic`, `fn_ingest_bank_statement_atomic`, `fn_ingest_bank_statement_atomic_pre_period_guard`, `fn_ingest_investment_statement_atomic`, `fn_approve_quarantined_investment_statement`, `fn_reconcile_internal_transfers`, `fn_claim_outbox_jobs`, and adding 5 FK indexes. |

---

## 4. Web UI, Exports & Mobile App

| File | Summary of Changes |
|---|---|
| `src/utils/pdfExport.ts` | Imported `summarizeAccountBalances` (`@/utils/money`), `getSignedNetExpenseAmount` / `parseExpenseSemantics` (`@/utils/transactionSemantics`), and `isFamilyTransfer` (`@/utils/expenseFilter`); scoped `exportBudgetsPDF` by `month_year`, excluded transfers/`excludeFromCashflow`, and fixed `exportAccountsPDF`/`exportMasterPortfolioPDF` net balance & expense totals. |
| `src/components/AccountsSection.tsx` | Replaced misplaced Credit Card inputs inside the Transfer modal with `Transfer Notes (Optional)` wired to `transferNotes` while preserving Credit Card Billing Cycle inputs in Add/Edit Account modals. |
| `src/components/ExpensesSection.tsx` | Saved/toasted `primaryCategory` cleanly instead of `category` in split-mode auto-rule creation. |
| `src/components/DashboardSection.tsx` | Cleared cached dashboard state on `user?.id` switch, excluded refund/transfer incomes via `cleanMonthlyIncomes`, and computed IST `dayOfMonth`. |
| `src/components/LedgerSection.tsx` | Selected `transaction_type, transfer_id`, excluded transfer shadow rows from income/expense sums, and computed running balance using BigInt `addMoney`/`subMoney`. |
| `src/components/SettingsSection.tsx` | Added `invalidateAllFinancialCache(user.id)` in `handleSyncBinance`; fetched `transfers` and included `TRANSFER` rows in `getLedgerCSV`. |
| `src/components/MutualFundsSection.tsx` | Clamped chart bar heights using `Math.max(0, ...)`. |
| `src/components/GoldSilverSection.tsx` | Replaced raw float preview arithmetic with fixed-point `addMoney`/`mulMoney`. |
| `mobile/src/engine/afceCore.ts` | Counted overpaid liability balances (`bal < 0`) as `liquidCash` (`Math.abs(bal)`) instead of liabilities; computed budget pacing day using IST date parts. |
| `mobile/src/api/financialServiceCore.ts` | Switched totals to `addMoney`/`subMoney`, aligned overpaid liability handling, and removed fabricated `110000`/lot F&O margin on short legs. |
| `mobile/src/screens/accounts/AccountsScreen.tsx` | Aligned `totalBankBalance` and `totalCreditDebt` with overpaid credit card semantics. |
| `mobile/src/screens/investments/InvestmentsScreen.tsx` | Corrected misleading `${mf.xirr}% XIRR` badge to `${mf.xirr >= 0 ? '+' : ''}${mf.xirr}% Return`. |
| `mobile/src/context/FinancialContext.tsx` | Added `activeReqSeqRef` stale-response guard, reset state cleanly on sign-out, and scoped `cashFlow` to current IST month. |

---

## 5. Regression Tests & Final Verification Runs

- Added `calculation_engine/testing/unit_tests/test_forensic_audit_regressions.py` (**10 tests**).
- Added `tests/forensicAuditRegressions20261217.test.ts` (**6 tests**, including full PGlite replay of all migrations through `20261217000004`).
- Updated `tests/goldenFinancialParity.test.ts` line 59 (`current_balance: 45000` positive liability debt convention) to match Python/Web/DB parity.
- **Verified Post-Final-Edit Command Results**:
  - `npm run test:py` -> **`390 passed, 0 failed` (`3 warnings` in `29.48s`)**
  - `npm test` -> **`133 passed` files, `987 passed` tests, `0 failed` (`81.72s`)**
  - `npm run typecheck` -> **`0 errors`**
  - `npm run lint` -> **`0 errors`, `489 warnings` (`44s`)**
  - `Push-Location mobile; npx tsc --noEmit; node scripts/verifyAfceEngine.js` -> **`0 TS errors`, `4/4` AFCE checks passed**
  - `npm run build` -> **Succeeded, compiled in `12.6s`, `74/74` static pages generated (`1532ms`)**

---

## 6. Post-Remediation Final Gap Fix Pass (After `5d9fe95`)

| File | Summary of Changes |
|---|---|
| `calculation_engine/modules/portfolio_engine.py` | Removed silent `0.5` weight fallback in `calculate_modified_dietz`; rejected missing/blank/invalid dates (`REVIEW_REQUIRED` / `INVALID_CASH_FLOW_DATE`), rejected out-of-period cash-flow dates (`OUT_OF_PERIOD_CASH_FLOW`) instead of clamping, validated explicit `[0, 1]` weights and period bounds cleanly. |
| `mobile/src/engine/money.ts` | Replaced silent `0` coercions in `parseDecimalToPaiseBigInt`, `parseFactorRatio`, `fromCents`, `divMoney`, and `percentMoney` with `InvalidMoneyError` on `null`, `undefined`, `NaN`, `Infinity`, empty strings, malformed literals, division by zero, and unsupported types; aligned `validateMonetaryAmount` & strict exports with Web/Python; added explicit `optionalMoney` helper. |
| `mobile/src/engine/afceCore.ts` & `mobile/src/api/financialServiceCore.ts` | Switched explicitly optional fields (`bullionTotal`, optional `cashflowMetrics`, optional `realized` gain fields, nullable `rawAcc.balance ?? rawAcc.current_balance`) to `optionalMoney(...)` while keeping mandatory financial fields strict. |
| `calculation_engine/bank_ingestion/generic_csv_adapter.py` & `base_adapter.py` | Removed `errors="replace"` in `GenericCsvBankAdapter`; implemented strict `utf-8-sig` -> BOM-guarded `utf-16` -> `cp1252` decoding with NUL rejection (`CSV_ENCODING_ERROR`), preserved `original_bytes_b64` in `raw_metadata` across success and failure paths (including `_build_empty_failure`), and flagged `U+FFFD`/control-char narrations (`corrupted_narration` + `requires_review`) across running-balance confirmation. |
| `calculation_engine/bank_ingestion/models.py`, `statement_validator.py` & `base_adapter.py` | Changed `StatementMetadata.total_credits`/`total_debits` defaults from `Decimal("0.00")` to `None` alongside synced `reported_total_credits`/`reported_total_debits`; removed `or Decimal("0.00")` coercion in `finalize_statement_parse`; validated explicit `Decimal("0.00")` reported totals against extracted transaction sums in `validate_statement_math`. |
| `calculation_engine/testing/unit_tests/test_post_remediation_gaps.py` & `tests/goldenFinancialParity.test.ts` | Added regression tests for Modified Dietz missing/invalid/out-of-period/boundary/explicit-weight behavior, CSV UTF-8 BOM/cp1252/malformed-byte/corrupted-narration cases, explicit `0.00` vs `None` reported statement totals, and extended Web/Mobile strict money parity vectors. |

- **Post-Gap-Fix Verification Results**:
  - `npm run test:py` -> **`394 passed, 0 failed` (`3 warnings` in `18.26s`)**
  - `npm test` -> **`133 passed` files, `988 passed` tests, `0 failed` (`45.25s`)**
  - `Push-Location mobile; npx tsc --noEmit; node scripts/verifyAfceEngine.js` -> **`0 TS errors`, `4/4` AFCE checks passed**
  - `npm run typecheck` -> **`0 errors`**
  - `npm run lint` -> **`0 errors`, `489 warnings`**
  - `npm run build` -> **Succeeded, compiled cleanly in `11.2s`, `74/74` static pages generated (`850ms`)**
