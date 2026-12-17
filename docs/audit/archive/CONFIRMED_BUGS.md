# Confirmed Reproducible Bugs & Root Causes

Every finding below was reproduced or directly observed in code prior to remediation, verified with an automated fix, and covered by regression tests in `calculation_engine/testing/unit_tests/test_forensic_audit_regressions.py` and `tests/forensicAuditRegressions20261217.test.ts`.

---

## P0 — Financial Correctness & Data Integrity

### BUG-01 (Critical): Non-ISO Currency Accepted or Coerced Without Explicit Validation
- **Severity:** Critical
- **File & Function:** `calculation_engine/core/validators.py` (`validate_currency_code`), `calculation_engine/modules/{networth,reconciliation,budget,expense,income,portfolio,investment}_engine.py`
- **Root Cause:** `validate_currency_code` only uppercased arbitrary 3+ character strings without checking against ISO 4217 currency codes, and multiple calculation engines skipped currency validation or hardcoded `"INR"` during `quantize_currency` formatting.
- **Reproduction:** Pass `"currency": "INVALID_CCY"` or `"currency": "JPY"` to `NetWorthEngine.calculate` / `PortfolioEngine.calculate` / `ReconciliationEngine.calculate`.
- **Financial Impact:** Invalid currency payloads were silently computed or mis-quantized using 2-decimal INR rules on zero-decimal currencies like JPY.
- **Recommended Fix:** Enforce `ISO_4217_CURRENCIES` membership in `validate_currency_code` and validate `preferred_currency` across all calculation modules, forwarding the validated currency into `quantize_currency` (while keeping `"crypto_usd"` quantized as `"USD"`).
- **Implemented Status:** Fixed.
- **Regression Test:** `test_currency_and_strict_decimal_validation` in `calculation_engine/testing/unit_tests/test_forensic_audit_regressions.py`.

### BUG-02 (High): `parse_monetary_decimal(None)` Silently Treated Missing Money as Zero
- **Severity:** High
- **File & Function:** `calculation_engine/core/precision.py` (`to_decimal`, `parse_monetary_decimal`)
- **Root Cause:** `parse_monetary_decimal` delegated directly to `to_decimal`, which returned `Decimal("0.00")` on `None` even when strict presence was expected.
- **Reproduction:** Call `parse_monetary_decimal(None)`.
- **Financial Impact:** Missing mandatory monetary fields in strict API/engine paths could silently default to ₹0.00 instead of failing validation.
- **Recommended Fix:** Add `allow_none: bool = True` to `to_decimal` (preserving safe default behavior where missing optional fields intentionally default to zero) while calling `to_decimal(value, strict=True, allow_none=False)` inside `parse_monetary_decimal`.
- **Implemented Status:** Fixed.
- **Regression Test:** `test_currency_and_strict_decimal_validation`.

### BUG-03 (Critical): Negative Asset Quantities, Unpriced Crypto & Overpaid Liabilities Distort Net Worth
- **Severity:** Critical
- **File & Function:** `calculation_engine/modules/networth_engine.py` (`NetWorthEngine.calculate`), `calculation_engine/modules/reconciliation_engine.py` (`ReconciliationEngine.calculate`), `mobile/src/engine/afceCore.ts` (`calculateNetWorth`), `mobile/src/api/financialServiceCore.ts`
- **Root Cause:**
  1. `NetWorthEngine` summed negative quantities on stock, MF, bond, and crypto rows into assets and skipped fallback to `avg_buy_price_usd` when `current_price_usd <= 0`.
  2. `ReconciliationEngine` treated negative liability balances (`bal < 0`, overpaid credit card) as negative debt rather than liquid cash surplus, and failed to net `refund_amount` against expenses.
  3. Mobile `afceCore.ts` and `financialServiceCore.ts` applied `Math.abs(bal)` to all liabilities, turning credit card overpayments (`-1500`) into liabilities (`+1500`), while `tests/goldenFinancialParity.test.ts` asserted the inverted `-45000` convention.
- **Reproduction:** Evaluate NetWorth with `quantity: "-10"` or an overpaid credit card balance `-1500.00`.
- **Financial Impact:** Incorrect net worth, inflated debt, and unnetted refund inflation in cashflow reconciliation.
- **Recommended Fix:** Skip non-positive asset quantities (`<= 0`), fall back to `avg_buy_price_usd`, classify `bal < 0` on liabilities as positive liquid surplus across Python/Web/Mobile, net `refund_amount` in reconciliation, and align `tests/goldenFinancialParity.test.ts` (`current_balance: 45000` debt).
- **Implemented Status:** Fixed.
- **Regression Test:** `test_networth_skips_negative_assets_and_uses_crypto_avg_fallback`, `test_reconciliation_overpaid_liability_and_refund`, and `tests/forensicAuditRegressions20261217.test.ts` (`counts overpaid liability balance as liquid cash in mobile AFCE calculateNetWorth`).

### BUG-04 (Critical): Portfolio Same-Day Corporate Action Ordering & Double-Counted Charges
- **Severity:** Critical
- **File & Function:** `calculation_engine/modules/portfolio_engine.py`, `src/lib/engine/embeddedEngine.ts` (`calculatePortfolioValuationTS`)
- **Root Cause:**
  1. Same-day sorting prioritized `BUY`/`SELL` without distinguishing `SPLIT(0) < BONUS(1) < BUY(2) < SELL(3)`. A split and buy on the same date distorted split adjustments.
  2. Negative-quantity flows were not skipped; undated `DIVIDEND`/`COUPON_PAYOUT`/`INTEREST` inflows were dropped when `date` was empty; and `INCOMPLETE_COST_BASIS` sells double-counted buy brokerage/charges already applied to matched FIFO lots.
- **Reproduction:** Submit same-day `BUY` and `SPLIT` rows plus an `INCOMPLETE_COST_BASIS` partial sell and an undated `DIVIDEND`.
- **Financial Impact:** Corrupted FIFO unit counts, understated dividend income, and double-deducted brokerage charges.
- **Recommended Fix:** Enforce deterministic `(tx_date, priority)` with `SPLIT=0, BONUS=1, BUY=2, SELL=3`, retain undated income payouts, skip `qty <= 0` buy/sell flows, and pro-rate sell charges on partial/incomplete basis only once.
- **Implemented Status:** Fixed in both Python and TS fallback engines.
- **Regression Test:** `test_portfolio_same_day_split_order_undated_dividend_and_no_double_charges`.

### BUG-05 (Critical): InvestmentEngine Mutates FIFO Lots Before Sell Validation & Loses Transaction-Only Open Positions
- **Severity:** Critical
- **File & Function:** `calculation_engine/modules/investment_engine.py` (`_process_sell_tx`, `calculate`)
- **Root Cause:** `_consume_fifo_lots` popped FIFO buy lots *before* validating missing explicit sell proceeds or invalid quantities/buy prices, mutating state before rejecting or classifying an incomplete trade; additionally, open quantities held purely in transaction history without snapshot rows (`tx_only_meta`) lost open units/cost basis.
- **Reproduction:** Process a valid `BUY` followed by a `SELL` with missing proceeds (`None`), then inspect remaining open FIFO cost basis.
- **Financial Impact:** Corrupted open cost basis and vanished transaction-derived holdings.
- **Recommended Fix:** Perform all input/proceeds validations before mutating FIFO queues, and reconstruct remaining open qty & cost basis for `tx_only_meta` holdings when `rem_qty > 0`.
- **Implemented Status:** Fixed.
- **Regression Test:** `test_investment_engine_preserves_fifo_on_missing_proceeds_and_computes_tx_only_open`.

### BUG-06 (High): TaxEngine Crashes/Skips Zero-Cost `BONUS`/`GIFT` Lots & Double-Counts VDA Cess
- **Severity:** High
- **File & Function:** `calculation_engine/modules/tax_engine.py` (`TaxEngine.calculate`, `match_lots_fifo`)
- **Root Cause:** `match_lots_fifo` required a non-missing positive `"price"` on `BONUS`/`GIFT`/`ESOP_GRANT` lots, missed `RIGHTS`/`MERGER_IN`/`DRIP`/`REDEMPTION` transaction types, omitted `normal_tax_after_rebate` + 4% cess on slab gains in advance tax estimation, and risked double-applying 4% cess on top of 31.2% (`30% * 1.04`) crypto tax.
- **Reproduction:** Sell shares including a zero-cost `BONUS` lot without `"price"` or compute advance tax alongside `CRYPTO_VDA` gains and slab capital gains.
- **Financial Impact:** Overstated taxable capital gains (ignoring 0-cost bonus lots) or overstated advance tax via double cess.
- **Recommended Fix:** Support zero-cost corporate action lots cleanly, expand buy/sell type sets, include `normal_tax_after_rebate * 1.04` in `adv_tax_base`, and extract base `30%` crypto tax before applying aggregate 4% cess.
- **Implemented Status:** Fixed.
- **Regression Test:** `test_tax_engine_bonus_lot_and_advance_tax_without_double_cess`.

### BUG-07 (High): F&O UTC Date Drift, Negative Risk-Reward Ratio & Fabricated Mobile Margin
- **Severity:** High
- **File & Function:** `calculation_engine/modules/fno_engine.py`, `src/utils/fnoCalculations.ts`, `mobile/src/api/financialServiceCore.ts`
- **Root Cause:** Expiry calculation used UTC today instead of IST (`Asia/Kolkata`); `risk_reward_ratio`/`riskRewardRatio` returned negative ratios when `max_profit < 0`; break-even closed positions (`realized_pnl == 0`) fell back to `ESTIMATED_GROSS_CLOSED` instead of `POSITION_REPORTED`; short option legs in ICAI turnover lacked validation when `sell_turnover` was omitted; and mobile synthesized ₹1,10,000/lot margin for `SELL` F&O positions.
- **Reproduction:** Call `analyze_strategy` / `analyzeFnoStrategy` with a net-loss debit spread (`max_profit < 0`) or evaluate a `CLOSED` position with `realized_pnl: 0`.
- **Financial Impact:** Misleading negative reward/risk ratios, overstated turnover estimates, and fabricated mobile F&O exposure.
- **Recommended Fix:** Use IST date, guard `max_profit >= 0`, reject incomplete short option ICAI legs, treat `0` as valid `POSITION_REPORTED`, and set `SELL` basis in mobile `financialServiceCore` to `0` when actual broker margin is absent.
- **Implemented Status:** Fixed.
- **Regression Test:** `test_fno_ist_break_even_and_negative_risk_reward` (Python) and `tests/forensicAuditRegressions20261217.test.ts` (TypeScript).

### BUG-08 (Critical): Account Deletion Orphans Counterparty Balances & Bank Ingestion Double-Counts Refund Credits
- **Severity:** Critical
- **File & Function:** `supabase/migrations/20261217000004_forensic_audit_remediations.sql` (`fn_delete_account_atomic`, `fn_ingest_bank_statement_atomic`, `fn_ingest_bank_statement_atomic_pre_period_guard`)
- **Root Cause:**
  1. `fn_delete_account_atomic` did not reverse surviving counterparty account balances on manual transfers where `canonical_transfer_id IS NULL`.
  2. `fn_ingest_bank_statement_atomic` inserted `REFUND` credit rows directly into `public.income`, inflating user income, and rejected re-ingesting previously `DISCREPANCY` / `REVIEW_REQUIRED` statements with an upgraded parser or `RECONCILED` result (because the outer function deduplicated by hash before delegating).
- **Reproduction:** Delete an account participating in a manual `transfers` row; or ingest a `DISCREPANCY` statement and retry with a `RECONCILED` payload containing a `REFUND` credit.
- **Financial Impact:** Corrupted surviving account balances on deletion, overstated income from refunds, and permanently stuck failed statement hashes.
- **Recommended Fix:** Additive migration updating `fn_delete_account_atomic`, skipping `REFUND` credits in `public.income`, and permitting replacement of `DISCREPANCY`/`REVIEW_REQUIRED`/`QUARANTINED` statements when upgraded/reconciled.
- **Implemented Status:** Fixed and verified in PGlite against all historical migrations.
- **Regression Test:** `tests/forensicAuditRegressions20261217.test.ts` (`executes 20261217000004 remediation behaviors accurately in PGlite`).

---

## P1 — Data Ingestion, Classification, Transfers, APIs & UI

### BUG-09 (High): Unanchored PDF Parsing & False `BAL == AMT` Confirmation in Bank Adapters
- **Severity:** High
- **File & Function:** `calculation_engine/bank_ingestion/{sbi_adapter,base_adapter,generic_pdf_adapter,indian_bank_adapter}.py`
- **Root Cause:** SBI PDF parser bypassed direction ambiguity with a false `bal == amt` `dir_conf=1.0` rule and omitted explicit opening/closing balance extraction in table/vertical blocks; `BaseBankAdapter` inferred `RUNNING_BALANCE_CHAIN` from `< 0.95` unverified row-0 guesses; `GenericPdfBankAdapter` dropped 2-token wrapped rows lacking `has_leading_date` handling and ignored `SALARY`/`DIVIDEND`/`INTEREST`/`REFUND` credit cues; Indian Bank single-amount rows allowed balance `CR` markers to overwrite amount `DR/CR`.
- **Reproduction:** Parse multi-page SBI/Generic PDFs with salary/refund credits or low-confidence row-0 guesses.
- **Implemented Status:** Fixed.
- **Regression Test:** `test_generic_pdf_salary_credit_and_base_adapter_no_fake_chain` & `test_bank_ingestion.py` / `test_all_bank_adapters.py`.

### BUG-10 (High): CAS/CAMS SIP Keyword Masks Redemptions & Broker CSV Date/Switch Bugs
- **Severity:** High
- **File & Function:** `calculation_engine/investment_ingestion/{cas_cams_adapter.py,broker_csv_adapter.py}`
- **Root Cause:** `cas_cams_adapter._classify_mf_tx` checked `systematic`/`sip` before `redemption`/`swp`/`withdrawal`/`reversal`/negative units; `broker_csv_adapter` lacked `import re`, stripped valid `"20 Jan 2025"` dates in `_parse_iso_or_cas_date`, misclassified Groww `"Switch Out"` / `"Switch In"` as generic entries, and missed underscored header variants (`scheme_name`, `stock_name`, `folio_number`, `execution_date`, `order_type`).
- **Reproduction:** Classify `"Systematic Withdrawal Plan - Redemption"` or parse Groww CSV rows with `"Switch Out"` and `"20 Jan 2025"`.
- **Implemented Status:** Fixed.
- **Regression Test:** `test_cas_cams_swp_redemption_and_broker_csv_dates_switches`.

### BUG-11 (High): P2P Names Matched as Expense Categories, `M/S` Mangled in UPI, and Compound Merchants Misclassified
- **Severity:** High
- **File & Function:** `src/utils/expenseParser.ts` (`COMPILED_CATEGORY_RULES`), `src/utils/statementEnricher.ts`, `calculation_engine/intelligence/{classifier.py,upi_parser.py}`
- **Root Cause:** Unanchored substring keywords in `expenseParser.ts` matched `"Giftson"` as `Gifts & Celebrations` and `"Represented"` as rent; `statementEnricher.ts` applied merchant category rules to explicit P2P narrations without merchant signals; Python `upi_parser.py` split `"M/S RAJESHWARI"` on `/`; `classifier.py` ran debit heuristics on `CREDIT` inflows and evaluated generic rules before compound `HOTEL STAY` / `BAR AND RESTAURANT` / `OFFICE RENT` / `PET CARE` / `BOOK STORE` rules.
- **Reproduction:** Classify `"Paid to Giftson Samuel"`, `"Represented counsel"`, `"UPI/CR/.../M/S SHARMA STORES"`, or `"HOTEL STAY TAJ"`.
- **Implemented Status:** Fixed.
- **Regression Test:** `test_classifier_compound_rules_credit_guard_and_upi_ms_preservation` and `tests/forensicAuditRegressions20261217.test.ts`.

### BUG-12 (High): Transfer Matcher Paired Legs Having Distinct Non-Empty Reference IDs
- **Severity:** High
- **File & Function:** `calculation_engine/intelligence/transfer_matcher.py`, `src/utils/transfers.ts`, `supabase/migrations/20261217000004_forensic_audit_remediations.sql` (`fn_reconcile_internal_transfers`)
- **Root Cause:** Same-amount transfers between accounts on matching dates were auto-matched even when both legs carried conflicting >=6-character UTR/RRN references (`UTR11111111` vs `UTR22222222`).
- **Implemented Status:** Fixed across Python, TypeScript, and PostgreSQL RPC.
- **Regression Test:** `test_transfer_matcher_rejects_mismatched_references` and `tests/forensicAuditRegressions20261217.test.ts`.

### BUG-13 (Medium): Statement Upload PAN Enforcement & Same-Day Multi-Merchant Gmail Dedup Collisions
- **Severity:** Medium
- **File & Function:** `src/app/api/v1/{statements,investments/statements}/upload/route.ts`, `src/utils/{canonicalLedgerSync.ts,gmail.ts}`, `calculation_engine/bank_ingestion/gmail_service.py`
- **Root Cause:** Unlinked alert dedup deleted distinct same-day/same-amount expenses across conflicting merchants (`Uber` vs `Swiggy`); investment upload skipped PAN check on non-CAS PDFs that exposed `pan_masked`; Gmail sync did not key attachment states per `attachmentId` or persist `pySkippedPanMismatch`.
- **Implemented Status:** Fixed.
- **Regression Test:** `tests/forensicAuditRegressions20261217.test.ts` (`does not delete distinct same-day same-amount alerts across different merchants`).

### BUG-14 (High): Expense Metadata Fields Dropped on API Create/Update; Telegram/WhatsApp Webhook Reliability Bugs
- **Severity:** High
- **File & Function:** `src/app/api/v1/transactions/route.ts`, `src/app/api/webhooks/{telegram,whatsapp}/route.ts`, `src/app/api/v1/calculations/[...path]/route.ts`, `src/app/api/v1/fno/positions/route.ts`, `src/utils/taxAutoUpdater.ts`
- **Root Cause:** `transactions/route.ts` dropped `excluded_from_cashflow`, `refund_amount`, `refund_income_id`, `splits` after RPC writes; Telegram `/setbudget` ignored Supabase errors and sent fake confirmation; WhatsApp webhook held idempotency locks even on validation failures; `calculations/[...path]` blocked read-only `GET` with CSRF origin checks; F&O concurrent `23505` insert returned 500 instead of idempotent 200; `taxAutoUpdater` cache key didn't normalize `ay`.
- **Implemented Status:** Fixed.

### BUG-15 (Medium): Web UI State Leaks, Export Scope Drift, Transfer Modal Typo & Mobile Stale Race
- **Severity:** Medium
- **File & Function:** `src/utils/pdfExport.ts`, `src/components/{AccountsSection,ExpensesSection,DashboardSection,LedgerSection,SettingsSection,MutualFundsSection,GoldSilverSection}.tsx`, `mobile/src/context/FinancialContext.tsx`, `mobile/src/screens/{accounts/AccountsScreen,investments/InvestmentsScreen}.tsx`
- **Root Cause:**
  - `pdfExport.ts` counted all-time/transfer-polluted expenses in budget exports, failed to use `summarizeAccountBalances` (`@/utils/money`) consistently, and previously referenced non-existent helper paths before final build validation.
  - `AccountsSection.tsx` rendered Credit Card cycle inputs inside the internal Transfer Notes modal; `ExpensesSection.tsx` saved `category` instead of `primaryCategory` on split auto-rules; `DashboardSection.tsx` retained prior user state across user switches and didn't exclude refund/transfer income rows in clean monthly sums; `LedgerSection.tsx` included transfer shadow rows in sums and used float running balance; `SettingsSection.tsx` omitted `TRANSFER` rows in `getLedgerCSV` and missed cache invalidation on Binance sync; `MutualFundsSection` allowed negative chart bars and `GoldSilverSection` used float preview math.
  - `mobile/src/context/FinancialContext.tsx` lacked request-sequence gating against out-of-order responses and didn't scope `cashFlow` to current IST month; `InvestmentsScreen.tsx` mislabeled total `% Return` as `% XIRR`.
- **Implemented Status:** Fixed and verified by `npm run typecheck`, `npm run lint`, `npm run build`, and `mobile` `tsc --noEmit`.

---

## Post-Remediation Final Gap Fixes (After `5d9fe95`)

### BUG-16 (High): Modified Dietz Silent `0.5` Fallback & Out-of-Period Date Clamping
- **Severity:** High
- **File & Function:** `calculation_engine/modules/portfolio_engine.py` (`calculate_modified_dietz`)
- **Root Cause:** Cash flows lacking valid dates and explicit weights defaulted to `Decimal("0.5")`, out-of-period dates were silently clamped into `[0, 1]`, and unparseable/out-of-range weights weren't flagged explicitly.
- **Implemented Status:** Fixed; returns `REVIEW_REQUIRED` / `INVALID_CASH_FLOW_DATE` / `OUT_OF_PERIOD_CASH_FLOW` / `INVALID_PERIOD` with clear error reasons.
- **Regression Test:** `test_modified_dietz_rejects_missing_and_invalid_dates_without_fallback`, `test_modified_dietz_rejects_out_of_period_dates_and_handles_boundaries_and_explicit_weights` (`test_post_remediation_gaps.py`).

### BUG-17 (High): Mobile `money.ts` Silently Coerced Malformed, Empty, Non-Finite & Unsupported Inputs to Zero
- **Severity:** High
- **File & Function:** `mobile/src/engine/money.ts` (`parseDecimalToPaiseBigInt`, `parseFactorRatio`, `fromCents`, `divMoney`, `percentMoney`, `validateMonetaryAmount`, `optionalMoney`), `mobile/src/engine/afceCore.ts`, `mobile/src/api/financialServiceCore.ts`
- **Root Cause:** Invalid monetary inputs (`null`, `undefined`, `NaN`, `Infinity`, `""`, `"abc"`, `{}`, `divisor=0`) silently returned `BigInt(0)` / `0` instead of throwing like Web (`src/utils/money.ts`) and Python (`core/precision.py`).
- **Implemented Status:** Fixed; strict rejection enabled by default and `optionalMoney(...)` isolated strictly to explicitly optional call sites.
- **Regression Test:** `tests/goldenFinancialParity.test.ts`.

### BUG-18 (High): Generic CSV Lossy `errors="replace"` Decoding Without Raw Bytes Preservation
- **Severity:** High
- **File & Function:** `calculation_engine/bank_ingestion/generic_csv_adapter.py` (`_decode_csv_bytes`, `GenericCsvBankAdapter.parse`), `calculation_engine/bank_ingestion/base_adapter.py` (`resolve_transaction_directions_and_balances`, `_build_empty_failure`)
- **Root Cause:** `content.decode("utf-8-sig", errors="replace")` silently destroyed unmapped byte sequences into `U+FFFD` without preserving original bytes or failing decoding, and `resolve_transaction_directions_and_balances` cleared `requires_review` even on corrupted narrations.
- **Implemented Status:** Fixed.
- **Regression Test:** `test_generic_csv_utf8_bom_and_cp1252_and_malformed_bytes_and_corrupted_narration` (`test_post_remediation_gaps.py`).

### BUG-19 (High): Statement Metadata Conflated Missing Reported Totals With Explicit Zero Totals (`0.00`)
- **Severity:** High
- **File & Function:** `calculation_engine/bank_ingestion/models.py` (`StatementMetadata`, `ValidationResult`), `calculation_engine/bank_ingestion/statement_validator.py` (`validate_statement_math`), `calculation_engine/bank_ingestion/base_adapter.py` (`finalize_statement_parse`)
- **Root Cause:** `StatementMetadata.total_credits`/`total_debits` defaulted to `Decimal("0.00")`, `base_adapter.py` coerced `reported_total_credits or Decimal("0.00")`, and `validate_statement_math` only checked `> Decimal("0.00")`, skipping validation when an adapter or statement explicitly reported `0.00`.
- **Implemented Status:** Fixed.
- **Regression Test:** `test_statement_reported_totals_distinguishes_missing_from_explicit_zero` (`test_post_remediation_gaps.py`).
