# ArthaX Financial Calculation Contracts & Parity Gates

**Updated:** 2026-12-27  
**Contract Version:** `2.0.0`  
**Golden Corpus:** [tests/fixtures/cross_engine_golden_corpus.json](../../tests/fixtures/cross_engine_golden_corpus.json)  
**Parity Suites:** `tests/crossEngineGoldenParity.test.ts`, `calculation_engine/testing/unit_tests/test_cross_engine_golden_parity.py`, `tests/goldenFinancialParity.test.ts`

---

## 1. Authoritative Contracts & Ownership

Every financial domain binds to a canonical schema, deterministic rounding rule, and explicit missing-data status:

| Domain | Authoritative Python Module | TypeScript Mirror / Route | Formula Version |
|---|---|---|---|
| **Net Worth** | `calculation_engine/modules/networth_engine.py` | `src/lib/engine/embeddedEngine.ts`, `src/mcp/tools/netWorth.ts`, `src/app/api/v1/analytics/route.ts` | `NETWORTH_FX-2.0.0` |
| **Indian Tax & Harvesting** | `calculation_engine/modules/tax_engine.py`, `tax_rules_policy.py` | `src/utils/taxRules.ts`, `src/app/api/v1/analytics/tax/route.ts` | `IN_TAX-FA2025-2.1.0` |
| **Fixed Income & FD** | `calculation_engine/modules/fixed_income_engine.py` | `src/lib/engine/fixedIncomeEngine.ts` | `FI_COMP-1.2.0` |
| **F&O Greeks & Charges** | `calculation_engine/modules/fno_engine.py` | Python-canonical (`/api/py/calculations/fno`, UI/positions via `src/utils/fnoCalculations.ts`) | `FNO_QUANT-FA2026-2.1.0` |
| **Portfolio & XIRR/TWR** | `calculation_engine/modules/portfolio_engine.py` | Python-canonical (`/api/py/calculations/portfolio`, UI insights via `src/lib/engine/portfolioInsights.ts`) | `PORTFOLIO_FIFO_XIRR-2.1.0` |

---

## 2. INR / USD Net-Worth Currency Policy

ArthaX supports two explicitly named net-worth valuation policies across Python, TypeScript, MCP, Telegram, and Dashboard surfaces:

1. **`STRICT_INR_USD_SEPARATED`** (Default for Dashboard `/api/v1/analytics`, MCP `get_net_worth`, and Telegram `/portfolio` & `/networth`):
   - `net_worth` (`net_worth_inr_only`) strictly sums INR domestic assets (Liquid Accounts, Stocks, Mutual Funds, Bonds, Bullion, Wealth Vault) minus INR liabilities.
   - USD crypto holdings remain strictly separated in `crypto_usd` / `usdPortfolio.cryptoUsd` and are never silently mixed into domestic INR net worth.
   - Missing live USD/INR FX does **not** degrade `calculation_status` to `MISSING_INPUT` for INR-only net worth.
2. **`INR_CRYPTO_CONSOLIDATED`** (Supported when `include_crypto_in_net_worth=True` in `NetWorthEngine` / `executeNetWorthTS`, and exposed as `net_worth_consolidated_inr` / `usdPortfolio.netWorthConsolidatedInr`):
   - Converts `crypto_usd * usd_inr_rate` into `crypto_inr` when a live FX rate is available.
   - Both `net_worth_inr_only` and `net_worth_consolidated_inr` are always emitted side-by-side so consumers never rely on implicit defaults.

---

## 3. Rounding, Missing Data & Timestamp Semantics

- **Precision & Rounding:**
  - Python uses `decimal.Decimal` (`ROUND_HALF_UP`, intermediate context precision `>= 60`) and `today_ist()` for statutory/ledger dates across bank & investment ingestion.
  - TypeScript uses BigInt integer-paise fixed-point arithmetic (`src/utils/money.ts` `parseDecimalToScaledBigInt` / `roundHalfAwayFromZeroDivBigInt`, `ROUND_HALF_UP`), including `wealthForecastEngine.ts`.
  - Mobile (`mobile/src/engine/afceCore.ts`) preserves integer-paise arithmetic and supports signed reversals across balance/transaction adjustments.
  - Both engines must match `cross_engine_golden_corpus.json` (`rounding_half_up`) identically.
- **Missing-Data Behavior (`CalculationStatus`):**
  - `VALID`: All required inputs and live market/FX quotes present.
  - `STALE_MARKET_DATA`: Fallback to cost basis (`avg_buy_price`, `avg_nav`) or stale FX (`fx_is_stale = true`).
  - `MISSING_INPUT`: Holding lacks both market price and unit cost basis, or consolidated FX conversion requested while FX feed is unavailable.
  - `ZERO_DENOMINATOR`: Ratio denominator is `0` (`*_defined` fields emit `null`/`None` rather than `0.00%`).
- **Timestamps:**
  - `calculation_timestamp`: Execution UTC ISO-8601 time.
  - `market_data_timestamp`: Observed quote / FX timestamp (`null`/`None` when unavailable; never conflated with `valuation_date`).

---

## 4. Tax Statutory Governance Contract

- Shared statutory definitions live in `calculation_engine/config/tax_policy.json`, consumed by both `tax_rules_policy.py` and `src/utils/taxRules.ts`.
- Each Assessment Year declares:
  - `statutory_verification_status`: `"VERIFIED_ENACTED"` | `"PENDING_EXTERNAL_CA_REVIEW"` | `"PROJECTED_CARRY_FORWARD"`
  - `is_advisory_only`: `boolean` (`true` for `AY 2027-2028` until external CA / counsel sign-off)
  - `official_source_urls`: Authoritative Government of India links (`incometaxindia.gov.in`, `indiabudget.gov.in`).
- Auto-discovered tax rule proposals (`src/utils/taxAutoUpdater.ts`) require `*.gov.in` / `*.nic.in` / `rbi.org.in` citations and **never** auto-activate (`autoActivated: false`).
