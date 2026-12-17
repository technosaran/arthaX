# ArthaX Financial Accuracy Report

**Audited Codebase Commit:** `847d07e494d53c23115fb9f3d878abe4b93e5adf` + branch `audit/production-readiness-20261217`  

---

## 1. Financial Engine Verification Matrix

| Calculation Area | Implementation Paths | Mathematical Standard & Edge Cases Verified | Test Evidence |
|---|---|---|---|
| **Decimal & Currency Precision** | `calculation_engine/core/{precision,validators}.py`, `src/utils/money.ts`, `mobile/src/engine/money.ts` | Python `Decimal` (`ROUND_HALF_UP`), Web/Mobile `BigInt` integer paise; strict `ISO_4217_CURRENCIES` validation; `parse_monetary_decimal(None)` & mobile `parseDecimalToPaiseBigInt` reject `None`/empty/`NaN`/`Infinity`/malformed/`divisor=0` | `test_precision.py` (14), `test_forensic_audit_regressions.py` (10), `tests/goldenFinancialParity.test.ts` (4), `tests/financialPrecisionStrict.test.ts` (11), `tests/mobileAfceCore.test.ts` (11) |
| **XIRR & Date Handling** | `calculation_engine/modules/portfolio_engine.py`, `src/lib/engine/embeddedEngine.ts` | Irregular cash-flow dates, multiple sign changes, root bracketing & convergence check, undated income (`DIVIDEND`/`COUPON_PAYOUT`/`INTEREST`) retention | `test_portfolio_engine.py` (10), `test_financial_invariants.py` (17 incl. Hypothesis) |
| **Modified Dietz** | `calculation_engine/modules/portfolio_engine.py` (`calculate_modified_dietz`) | No `0.5` weight fallback on missing dates (`REVIEW_REQUIRED` / `INVALID_CASH_FLOW_DATE`); out-of-period dates rejected (`OUT_OF_PERIOD_CASH_FLOW`); inclusive period boundaries (`start_date -> 1.0`, `end_date -> 0.0`); `[0, 1]` explicit weights validated | `test_risk_allocation_engine.py` (7), `test_post_remediation_gaps.py` (2) |
| **FIFO Cost Basis & Corporate Actions** | `investment_engine.py`, `portfolio_engine.py`, `tax_engine.py`, `embeddedEngine.ts` | Same-day ordering `SPLIT(0) < BONUS(1) < BUY(2) < SELL(3)`; zero-cost `BONUS`/`GIFT`/`ESOP_GRANT` lots; `RIGHTS`/`MERGER_IN`/`DRIP`; validation before FIFO lot mutation; `tx_only_meta` open position reconstruction; Hypothesis lot-conservation invariants | `test_investment_cost_basis_integrity.py` (10), `test_investment_engine.py` (8), `test_tax_engine.py` (17), `tests/taxCorporateActions.test.ts` (1) |
| **F&O P&L, Greeks, IV & ICAI Turnover** | `fno_engine.py`, `src/utils/fnoCalculations.ts`, `mobile/src/api/financialServiceCore.ts` | IST expiry days (`Asia/Kolkata`); `risk_reward_ratio=None` when `max_profit < 0`; `realized_pnl == 0` stays `POSITION_REPORTED`; ICAI short-option completeness validation; zero synthetic ₹1,10,000/lot margin on mobile | `test_fno_engine.py` (10), `tests/fnoQuantEngine.test.ts` (9), `tests/fnoCorrectnessRemediation.test.ts` |
| **Net Worth, Reconciliation & Budgets** | `networth_engine.py`, `reconciliation_engine.py`, `budget_engine.py`, `afceCore.ts` | `Assets - Liabilities = Net Worth`; internal transfers excluded (`REFUND` skips `public.income`); negative liability balances (`bal < 0`, CC overpayment) treated identically across Python/Web/Mobile as liquid cash surplus; non-positive asset quantities skipped | `test_networth_engine.py` (8), `test_reconciliation_engine.py` (4), `tests/transfersReconciliation.test.ts` (9), `tests/forensicAuditRegressions20261217.test.ts` (6) |

---

## 2. Finding Log (Financial Accuracy & Ingestion Consistency)

### Finding FIN-01: Statement Reported Totals Omitted `Decimal("0.00")` Validation & Bank PDF Adapters Do Not Extract Summary Footers Yet
- **Severity:** P2
- **Exact File & Line Reference:** `calculation_engine/bank_ingestion/models.py:36-39`, `statement_validator.py:60-79`, `base_adapter.py:1012-1015`, `sbi_adapter.py`, `hdfc_adapter.py`, `icici_adapter.py`, `axis_adapter.py`, `kotak_adapter.py`
- **Reproduction Steps:** Parse an SBI/HDFC PDF where the printed footer contains `Total Credits: 0.00`; while `StatementMetadata` & `validate_statement_math` now validate `Decimal("0.00")` whenever supplied (resolved in `847d07e`), the PDF adapters themselves currently pass `reported_total_credits=None` unless explicitly supplied.
- **Actual Impact:** Relying strictly on `Opening + Extracted Credits - Extracted Debits == Closing` still detects net discrepancies, whereas two canceling missed/misclassified rows (e.g., an undetected equal credit and debit) would only be caught if PDF footer totals were parsed.
- **Recommended Fix:** Add summary-footer total extraction (`Total Debits`, `Total Credits`) in the PDF adapters and pass them to `finalize_statement_parse(reported_total_credits=..., reported_total_debits=...)`.
- **Test Required to Prove Resolution:** Regression fixtures per bank PDF testing symmetric missing debit+credit cancellation caught by footer totals.
- **Status:** confirmed (models/validator fixed in `847d07e`; adapter footer regex extraction remains roadmap P2).

### Finding FIN-02: Dual Implementation Maintenance Risk Between Python Engines and TypeScript Embedded Engine
- **Severity:** P2
- **Exact File & Line Reference:** `calculation_engine/modules/{portfolio,networth,fno,tax}_engine.py`, `src/lib/engine/embeddedEngine.ts:1-2760`, `mobile/src/engine/afceCore.ts:1-1276`
- **Reproduction Steps:** Compare changes across Python `PortfolioEngine`, `embeddedEngine.ts`, and `mobile/src/engine/afceCore.ts` — fixes to negative liabilities, same-day split order, and BSM/risk-reward guards had to be applied in two or three separate codebases.
- **Actual Impact:** Future tax FY rule updates or FIFO changes risk drifting between primary Python, fallback TS, and mobile unless tested via shared golden vectors.
- **Recommended Fix:** Maintain the shared cross-platform golden vector suite (`tests/goldenFinancialParity.test.ts` + `test_golden_parity.py`) in CI and consider consolidating `mobile/src/engine/` & `src/lib/engine/` pure TypeScript math where bundle constraints permit.
- **Test Required to Prove Resolution:** Expand `goldenFinancialParity.test.ts` + `test_golden_parity.py` to assert identical outputs from identical JSON golden vectors across Python and TS engines.
- **Status:** confirmed.

### Finding FIN-03: Mobile Client Displays Unreliable F&O Basis When Broker Margin Is Unavailable
- **Severity:** P3 (Residual UX Note After P0 Fix)
- **Exact File & Line Reference:** `mobile/src/api/financialServiceCore.ts` (`SELL` leg basis = `0` when broker-reported margin absent)
- **Reproduction Steps:** Inspect mobile F&O summary when Zerodha margin snapshot has not synced a per-position SPAN margin value; short option/future basis evaluates to `0` rather than fabricating ₹1,10,000/lot.
- **Actual Impact:** Eliminated fabricated exposure, though short-position capital utilization displays `0` until broker margin data is attached.
- **Recommended Fix:** Fetch/attach broker-reported `span_margin` / `exposure_margin` per position from `/user/margins` or position metadata and label missing margin explicitly in UI.
- **Test Required to Prove Resolution:** Unit test in `mobileAfceCore.test.ts` verifying short F&O basis uses broker-reported margin when present and labels `"Unreported"` rather than zero when absent.
- **Status:** confirmed.

---

## 3. Financial Suite Execution Evidence

- `npm run test:py`: **`394 passed, 0 failed`** (`3` deprecation warnings, `36.92s`) — includes Hypothesis property-based invariants (`test_financial_invariants.py`), golden statements (`test_golden_statements.py`), cost basis (`test_investment_cost_basis_integrity.py`), F&O (`test_fno_engine.py`), tax (`test_tax_engine.py`), and post-remediation gap tests (`test_post_remediation_gaps.py`).
- `npm test`: **`134 passed` files, `989 passed` tests, `0 failed`** (`45.71s`) — includes `goldenFinancialParity.test.ts`, `financialPrecisionStrict.test.ts`, `mobileAfceCore.test.ts`, `fnoQuantEngine.test.ts`, `taxCorporateActions.test.ts`, `transfersReconciliation.test.ts`.
- `mobile/scripts/verifyAfceEngine.js`: **`4/4` mathematical checks passed**.
