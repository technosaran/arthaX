# Financial Calculation Engine Audit

**Scope:** Python Calculation Engine (`calculation_engine/core/`, `calculation_engine/modules/`), TypeScript Embedded Fallback (`src/lib/engine/embeddedEngine.ts`), Web Monetary Utilities (`src/utils/money.ts`, `src/utils/fnoCalculations.ts`), and Mobile AFCE Engine (`mobile/src/engine/`).

---

## 1. Core Precision, Currency & Validation Rules

- **Fixed-Point Monetary Standard:**
  - Python uses `decimal.Decimal` with `ROUND_HALF_UP` in `calculation_engine/core/precision.py` (`quantize_currency`).
  - TypeScript Web (`src/utils/money.ts`) uses integer paise via `BigInt` (`toCents`, `addMoney`, `subMoney`, `mulMoney`, `divMoney`).
  - Mobile (`mobile/src/engine/money.ts`) uses fixed-point paise matching `ROUND_HALF_UP` parity verified by `tests/goldenFinancialParity.test.ts`.
- **Strict Parsing vs Optional Zero Default:**
  - `to_decimal(None)` preserves existing optional-field compatibility (`Decimal("0.00")`) unless `allow_none=False`.
  - `parse_monetary_decimal(value)` now strictly forbids `None` (`allow_none=False`) and raises `InvalidFinancialDataError` so mandatory financial inputs never silently become zero.
- **ISO 4217 Currency Validation:**
  - `calculation_engine/core/validators.py` enforces membership against `ISO_4217_CURRENCIES` (including `INR`, `USD`, `EUR`, `GBP`, `JPY`, `AED`, `SGD`, etc.) and throws `InvalidFinancialDataError` on invalid currency codes.
  - All engines (`networth_engine.py`, `reconciliation_engine.py`, `budget_engine.py`, `expense_engine.py`, `income_engine.py`, `portfolio_engine.py`, `investment_engine.py`) validate `preferred_currency` and format money using that currency rather than hardcoding `"INR"` quantization rules.

---

## 2. Portfolio, FIFO & Corporate Actions Audit

### Accounting Rules & Ordering
1. **Deterministic Same-Day Ordering (`portfolio_engine.py`, `embeddedEngine.ts`)**:
   - Events sharing the same `tx_date` are processed in strict priority order: `SPLIT (0) -> BONUS (1) -> BUY (2) -> SELL (3)`.
   - Previously, ambiguous ordering allowed same-day splits and buys/sells to mis-scale share counts.
2. **Corporate Action Lots (`tax_engine.py`)**:
   - `BONUS`, `GIFT`, and `ESOP_GRANT` lots permit valid zero acquisition cost (`0.00`) inside `match_lots_fifo` without requiring an artificial `"price"` key.
   - Buy/sell event matching recognizes `RIGHTS`, `MERGER_IN`, `ALLOTMENT`, `DRIP`, `DIVIDEND_REINVEST`, `REDEMPTION`, `SALE`, `MERGER_OUT`.
3. **FIFO State Integrity Under Error / Incomplete Basis (`investment_engine.py`, `portfolio_engine.py`)**:
   - In `InvestmentEngine._process_sell_tx`, missing sell proceeds, non-positive `sell_qty`, or invalid `buy_price` are validated **before** mutating FIFO queues via `_consume_fifo_lots`.
   - Open transaction-only holdings (`tx_only_meta`) preserve remaining FIFO open quantity and cost basis instead of dropping them when snapshot rows are absent.
   - In `PortfolioEngine`, `INCOMPLETE_COST_BASIS` sells avoid double-counting brokerage charges on the portion already matched against FIFO buy lots, and undated `DIVIDEND`/`COUPON_PAYOUT`/`INTEREST` payouts are retained in `dividends_interest`.
4. **Negative Quantity Guard (`networth_engine.py`, `portfolio_engine.py`, `embeddedEngine.ts`)**:
   - Holdings or `BUY`/`SELL` rows with negative quantities (`<= 0`) are excluded from asset valuation and FIFO flows so malformed rows cannot reduce genuine asset totals.

---

## 3. Return Metrics (XIRR, CAGR, Modified Dietz)

- Existing XIRR solver (`calculation_engine/modules/portfolio_engine.py`) handles irregular dates, sign changes, and multi-root bracketing with residual verification (`test_portfolio_engine.py` & `test_financial_invariants.py`, including Hypothesis property-based tests).
- No solver replacement was needed; tests confirm convergence and deterministic behavior across regular, irregular, and extreme cash-flow cases.
- **Modified Dietz (`calculate_modified_dietz`)**: Updated so cash flows lacking both valid ISO dates and explicit `[0, 1]` weights return `REVIEW_REQUIRED` / `INVALID_CASH_FLOW_DATE` instead of silently assuming weight `0.5`, and out-of-period dates (`cf_dt < start_date` or `cf_dt > end_date`) return `OUT_OF_PERIOD_CASH_FLOW` instead of silently clamping weights. Inclusive boundary dates (`start_date` -> weight `1.0`, `end_date` -> weight `0.0`) remain exact.
- **Mobile Money Parity (`mobile/src/engine/money.ts`)**: Aligned `parseDecimalToPaiseBigInt`, `divMoney`, `mulMoney`, `percentMoney`, and `validateMonetaryAmount` with Web/Python strict rejection (`InvalidMoneyError`) for `null`, `undefined`, `NaN`, `Infinity`, empty/malformed strings, unsupported types, and zero divisors, separating optional defaults via explicit `optionalMoney(...)`.

---

## 4. Net Worth, Budgets & Cashflow Reconciliation

| Formula / Invariant | Audited Behavior |
|---|---|
| `Assets - Liabilities == Net Worth` | Verified in `NetWorthEngine`, `embeddedEngine.ts`, and Mobile `afceCore.ts`. Negative asset account balances remain overdraft deductions; negative *liability* balances (`CREDIT_CARD` overpayment / refund surplus) act as liquid cash assets rather than negative debt (`bal < 0` -> `liquidCash += abs(bal)`). |
| `Crypto USD Valuation` | Preserves `"USD"` quantization for `crypto_usd`, converting to preferred currency via explicit FX rate (`usd_inr_rate`) with provenance fields (`usd_inr_rate_source`, `usd_inr_rate_timestamp`), and falls back to `avg_buy_price_usd` when `current_price_usd <= 0`. |
| `Reconciliation Checksum & Refunds` | `ReconciliationEngine` nets `refund_amount` against gross expenses before comparing ledger net outflow against account flow checkpoints. |
| `Budget Utilization on Net Credits/Refunds` | `BudgetEngine` resets `is_over_budget = False`, `utilization_percent = 0.0`, `overspent_amount = "0.00"` when an unbudgeted category has net spend `<= 0.00` (e.g., refund > spend). |

---

## 5. F&O Calculations (`fno_engine.py`, `src/utils/fnoCalculations.ts`, Mobile)

- **IST Expiry Calculation**: Both Python and TypeScript engines compute days-to-expiry relative to `Asia/Kolkata` (`IST`) rather than UTC so evening IST trades before UTC midnight are not shifted a day forward/backward.
- **Risk/Reward Guard**: When finite `max_profit < 0` (guaranteed net loss spread), `risk_reward_ratio` / `riskRewardRatio` returns `None` / `null` rather than misleading negative ratios.
- **Realized P&L Source Semantics**: Closed positions reporting `realized_pnl == 0` (exact break-even) remain `POSITION_REPORTED` instead of falling back to `ESTIMATED_GROSS_CLOSED`.
- **ICAI Turnover Integrity**: Short option legs lacking `sell_turnover` require valid positive `quantity` and `entry_price`; missing market data triggers fail-closed missing-field reporting instead of silent fabrication.
- **Mobile F&O Margin Honesty**: Removed fabricated ₹1,10,000/lot synthetic margin in `mobile/src/api/financialServiceCore.ts` for short positions lacking broker-reported margin (`basis = side === 'BUY' ? avg * qty : 0`).

---

## 6. Tax Engine Audit (`calculation_engine/modules/tax_engine.py`)

- **Confirmed Fixes**:
  - `BONUS`/`GIFT`/`ESOP_GRANT` zero-cost lots matched without requiring non-zero prices.
  - Slab-taxed non-equity capital gains (`normal_tax_after_rebate` + 4% cess) included cleanly in advance tax base (`adv_tax_base`).
  - `30%` Sec 115BBH crypto VDA tax extracted before applying aggregate `4%` Health & Education Cess, eliminating prior double-cess risk when combining 31.2%-pre-cessed crypto tax with regular slab tax.
- **Verified Indian FY Vectors**: Golden Sec 112A (₹1.25L exemption, 12.5%), Sec 111A (20% STCG), and Sec 115BBH (30% flat, no loss setoff) + 4% cess verified in `tests/goldenFinancialParity.test.ts` and `calculation_engine/testing/unit_tests/test_tax_engine.py`.

---

## 7. Financial Test Results Observed

- `npm run test:py`: **394 passed, 0 failed** (`3 warnings`, `18.26s`, includes `test_precision.py`, `test_financial_invariants.py`, `test_portfolio_engine.py`, `test_investment_cost_basis_integrity.py`, `test_reconciliation_engine.py`, `test_tax_engine.py`, `test_fno_engine.py`, `test_golden_parity.py`, `test_forensic_audit_regressions.py`, `test_post_remediation_gaps.py`).
- `npm test`: **133 files passed, 988 tests passed, 0 failed** (`45.25s`, includes `goldenFinancialParity.test.ts`, `financialPrecisionStrict.test.ts`, `mobileAfceCore.test.ts`, `fnoQuantEngine.test.ts`, `taxCorporateActions.test.ts`, `forensicAuditRegressions20261217.test.ts`).
- `node mobile/scripts/verifyAfceEngine.js`: **4/4 checks passed**.
