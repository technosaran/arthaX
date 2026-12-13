# ArthaX Financial Calculation Engine (AFCE)

## 1. Executive Summary & Design Principles
The **ArthaX Financial Calculation Engine (AFCE)** is a deterministic financial computation subsystem powering asset valuations, net worth tracking, portfolio performance analytics (CAGR & XIRR), expense/income/budget analysis, double-entry reconciliation, statement parsing, and versioned Indian capital gains and income-tax simulations.

### Core Engineering Rules
1. **Decimal Precision**: Monetary and unit arithmetic in Python uses `Decimal` with `ROUND_HALF_UP` quantization (`CURRENCY_PLACES = 0.01`, `UNIT_PLACES = 0.0001`, `RATE_PLACES = 0.0001`, `HIGH_PRECISION_PLACES = 0.00000001` for crypto; see `calculation_engine/core/precision.py`). Strict input parsing (`to_decimal(..., strict=True)`) rejects `NaN`, `Infinity`, booleans, empty strings, and malformed literals via `InvalidFinancialDataError`. When the Next.js calculation bridge falls back to TypeScript (`src/lib/engine/embeddedEngine.ts`), calculations use integer-paise arithmetic via `src/utils/money.ts`.
2. **Deterministic Outputs**: Given identical inputs and evaluation dates (`Asia/Kolkata` IST via `calculation_engine/core/validators.py`), calculations are pure and deterministic. `BaseCalculator.execute()` wraps outputs with execution timing and audit metadata via `calculation_engine/audit/calculation_logger.py`.
3. **Explicit Price, FX & Provenance Status (No Fabricated Dates or Cost Basis)**:
   - `PortfolioEngine` (`calculation_engine/modules/portfolio_engine.py`) falls back to `avg_price` when an open holding's `current_price <= 0`, flagging `is_price_fallback: true` and incrementing `unpriced_holdings_count`.
   - `NetWorthEngine` (`calculation_engine/modules/networth_engine.py`) falls back to cost basis (`avg_buy_price`, `avg_nav`, or `total_buy_price`) when live quotes/rates are `<= 0`, reporting counts and warnings in `valuation_metadata` (`pricing_fidelity`, `unpriced_holdings_count`, `unpriced_details`, `fx_valuation`, `valuation_warnings`).
   - `InvestmentEngine` (`calculation_engine/modules/investment_engine.py`) falls back to `avg_price` when `current_price <= 0` without emitting `is_price_fallback` or `valuation_metadata`.
   - `TaxEngine` (`calculation_engine/modules/tax_engine.py`) never fabricates missing dates or unverified FIFO purchase lots; unmatched sells and missing dates are quarantined into `unmatchedSellLots` / `reviewRequiredRealizedTrades` (`costBasisStatus: "INCOMPLETE_COST_BASIS"`, `verifiedTaxReady: false`), and unverified mutual-fund/ETF classifications are routed to `reviewRequiredCandidates`.
4. **Versioned Statutory Tax Modeling (Subject to Legislative Verification)**:
   - `TaxEngine` (`calculation_engine/modules/tax_engine.py`) and TypeScript parity presets (`src/utils/taxRules.ts`) model versioned Indian tax rules from **FY 2023–24 (AY 2024–25)** through **Tax Year / FY 2026–27 (AY 2027–28)** (`LATEST_STATUTORY_AY = "2027-2028"`), auto-carry forward subsequent years (`is_projected: true`), and accept validated `custom_rules` overrides.
   - **Independent Legislative Verification Required**: All statutory rates, slabs, rebates, and Section 50AA / Finance Act provisions—including **AY 2027–28 (Income-tax Act, 2025 & Union Budget 2026)**—are modeled for personal simulation and planning only and **require independent legislative/gazetted verification and qualified Chartered Accountant / tax counsel review before ITR filing**.

---

## 2. Core Modules & Runtime Architecture

```text
api/index.py                        # FastAPI entrypoint (/api/py/*, /api/*, /*) for Vercel Serverless
python_service/main.py              # Local uvicorn runner re-exporting api.index:app (127.0.0.1:8000)
calculation_engine/
├── core/
│   ├── base_calculator.py          # Abstract BaseCalculator with timing & audit hooks
│   ├── precision.py                # Strict Decimal conversion, ISO currency map, crypto/unit precision
│   ├── validators.py               # IST timezone helpers, ISO date parsing, Pydantic v2 models
│   └── exceptions.py               # InvalidFinancialDataError & CalculationEngineException
├── modules/
│   ├── networth_engine.py          # Assets - Liabilities, multi-asset, overdrafts, FX staleness, milestones
│   ├── portfolio_engine.py         # CAGR, XIRR, TWR, Modified Dietz, FIFO realized P&L, HHI, tax horizon
│   ├── investment_engine.py        # Holdings valuation, SELL realized P&L, dividends/interest, win rate
│   ├── expense_engine.py           # Deduplication, transfer exclusion, refund offsets, behavior & outliers
│   ├── income_engine.py            # Active vs passive split, FIRE crossover, CV stability, savings rate
│   ├── budget_engine.py            # Category alias normalization, pacing velocity, 50/30/20, rollover
│   ├── reconciliation_engine.py    # 9 read-only forensic ledger, statement continuity, Benford & lot parity checks
│   ├── risk_allocation_engine.py   # Concentration (HHI/Effective N), tax-aware & inflow-only rebalance, Sharpe/Sortino/VaR
│   ├── debt_engine.py              # Amortization, multi-debt payoff simulator, Sec 24(b) arbitrage, CC trap, FOIR
│   ├── goal_engine.py              # Inflation-adjusted fixed/step-up SIP, GBM Monte Carlo, glide-path, multi-goal allocator
│   ├── fno_engine.py               # BSM Greeks, hybrid IV solver, multi-leg payoff & stress matrix, Zerodha & ICAI 44AB
│   └── tax_engine.py               # Versioned AY 2024-25..2027-28+ CGT, FIFO, surcharge cap, Sec 234C, harvesting, breakeven
├── bank_ingestion/                 # Bank statement PDF/CSV adapters, decryptor, balance validator, Gmail sync
├── investment_ingestion/           # CAMS/KFintech/NSDL/CDSL CAS PDF & broker CSV parsers
├── intelligence/                   # Holt/CFaR runway, MAD/velocity/creep anomalies, ML classifier, recurring predictor, transfers
├── audit/
│   └── calculation_logger.py       # Thread-safe calculation audit buffer & metrics
└── api/
    ├── auth.py                     # Fail-closed JWT, X-Internal-Service-Key + delegation, Admin & Cron auth
    └── calculation_routes.py       # FastAPI router (/calculations/*, /statements/*, /transactions/classify)
src/lib/engine/
├── embeddedEngine.ts               # TypeScript integer-paise fallback for 11 calculation routes (+ FnoQuant)
├── riskAllocationEngine.ts         # TypeScript parity for RiskAllocationEngine
├── debtEngine.ts                   # TypeScript parity for DebtOptimizationEngine
└── goalEngine.ts                   # TypeScript parity for GoalPlanningEngine
src/utils/fnoCalculations.ts        # BSM Greeks, IV solver, strategy payoff/stress, Zerodha charges & ICAI 44AB
```

### Next.js <-> Python Bridge & Fallback Behavior
- In development (`NODE_ENV === "development"`), `next.config.ts` rewrites `/api/py/:path*` to `http://127.0.0.1:8000/api/py/:path*`.
- In production (`vercel.json`), Vercel rewrites `/api/py/(.*)` to `/api/index.py` (`regions: ["bom1"]`, `maxDuration: 60`).
- `src/app/api/v1/calculations/[...path]/route.ts` proxies authenticated requests to Python via `getPythonServiceUrl()` (`src/utils/pythonService.ts`) with a **2500 ms POST timeout**. If Python errors (5xx), times out, or is unreachable, POST falls back to `embeddedEngine.ts` (`_engine: "ts_embedded_fallback"`) for `networth`, `tax/regimes`, `forecast/runway`, `analytics/anomalies`, `analytics/recurring-predict`, `budget`, `portfolio`, `portfolio-risk`, `debt`, `goals`, and `fno`. Statement upload (`src/app/api/v1/statements/upload/route.ts`), investment statement upload (`src/app/api/v1/investments/statements/upload/route.ts`), and Gmail sync (`src/utils/gmail.ts`) fail closed with `503`/job failure because parsing has no TypeScript fallback.
- `src/app/api/v1/analytics/tax/route.ts` executes its tax computation directly in TypeScript (`src/utils/taxRules.ts`), while `/api/v1/calculations/tax` and `/api/v1/calculations/tax/regimes` (and `/api/py/analytics/tax`) route to `TaxEngine` (with `tax/regimes` able to fall back to `executeTaxRegimesTS`).

---

## 3. Mathematical Specifications

### 3.1 Net Worth Engine (`calculation_engine/modules/networth_engine.py`)
$$\text{Total Assets} = \text{Total Account Assets} + \text{Stocks} + \text{Mutual Funds} + \text{Bonds} + \text{Bullion (Gold + Silver)} + \text{Crypto (INR)}$$
$$\text{Total Liabilities} = \sum \text{Credit Card Debt} + \sum \text{Loans} + \sum \text{Other Liabilities}$$
$$\text{Net Worth} = \text{Total Assets} - \text{Total Liabilities}$$

- **Accounts & Overdrafts**: Asset accounts sum `liquid_cash`, `bank_savings`, `fixed_deposits`, and `other_assets` into `total_account_assets`; negative asset balances act as overdraft deductions rather than inflating net worth. Liability accounts (`classification == "liability"` or `credit`/`loan`/`borrow` types) accumulate `abs(balance)` into `total_liabilities`.
- **Unpriced Assets**: Holdings with live `current_price <= 0`, `current_nav <= 0`, `current_rate_per_gram <= 0`, or `current_price_usd <= 0` fall back to purchase cost basis (`avg_buy_price`, `avg_nav`, or `total_buy_price`) and are counted in `valuation_metadata.unpriced_details`.
- **Crypto & FX Conversion**:
  - `crypto_inr_valuation = crypto_usd_valuation * usd_inr_rate`.
  - When `usd_inr_rate` is supplied with `usd_inr_rate_timestamp`, `NetWorthEngine` flags `fx_is_stale = True` if age exceeds `24.0` hours (or if timestamp parsing fails).
  - **Observed Parity Gap (at commit `96bf097`)**: When `usd_inr_rate` is missing or `<= 0`, `NetWorthEngine` falls back to `Decimal("84.50")` (`fx_source = "STATIC_FALLBACK"`, `fx_is_stale = True`), whereas `src/lib/engine/embeddedEngine.ts` and `src/lib/backend/marketValuation.ts` default to `85.5`. See `docs/audit/REMAINING_RISKS.md` (`R-10`).
- **Solvency & Milestones**: Computes `liquidity_percentage`, `debt_to_asset_ratio_percent`, `net_cash_cushion = liquid_assets - credit_card_debt`, `leverage_multiplier`, `debt_to_net_worth_percent`, and Indian wealth tiers from `ACCUMULATOR_TIER` (`< ₹10L`) through `UHNI_TIER` (`≥ ₹10 Cr`).

### 3.2 Portfolio & Investment Engines (`portfolio_engine.py` & `investment_engine.py`)

#### Portfolio Engine (`calculation_engine/modules/portfolio_engine.py`)
- **CAGR**:
  $$\text{CAGR} = \left( \frac{V_{\text{final}}}{V_{\text{initial}}} \right)^{\frac{1}{T}} - 1$$
  Uses leap-year-weighted `_exact_calendar_years` (`365` or `366` days per calendar year). Strictly gated: `cagr_applicable` is `True` only when there are no irregular cash flows (`len(distinct_tx_dates) <= 1` and no withdrawals/payouts) and `days_held_portfolio >= 30`; otherwise `cagr_percent` is `None` (`cagr_inapplicable_reason = "IRREGULAR_CASHFLOWS_USE_XIRR"`).
- **XIRR (`calculate_xirr_with_status`)**:
  $$\sum_{i=1}^{N} \frac{C_i}{(1 + r)^{\frac{d_i - d_0}{365.0}}} = 0$$
  Aggregates same-day cash flows, validates sign change and finite values, scans an exponential rate grid from `-0.999999` up to `1e11` to detect multiple roots, runs Newton-Raphson (`max_iterations = 100`, `tolerance = 1e-7`) with NPV residual verification, and falls back to bracketed bisection (`160` iterations). Returns explicit `xirr_status` (`CONVERGED`, `MULTIPLE_ROOTS`, `INVALID_CASHFLOWS`, `FAILED_NO_BRACKET`, or `FAILED_RESIDUAL`).
- **Open Holdings vs. Transaction Ledger P&L (at commit `96bf097`)**:
  - Exited holdings (`quantity <= 0`) have open `invested_amount` zeroed (`0.00`).
  - `total_pnl` and `absolute_return_percent` currently evaluate open valuation gain (`final_portfolio_value - total_invested`) over open `total_invested` (and `unrealized_pnl` mirrors `total_pnl`).
  - Separately, a chronological FIFO ledger across `BUY`/`SELL`/`BONUS`/`SPLIT` transactions computes `realized_pnl` (flagging `realized_pnl_incomplete = True` if sell units exceed available lots), `dividends_interest`, `total_charges`, and `total_withdrawals`. *(Note: at commit `96bf097`, exited-position realized gains, dividends, and charges are reported separately and not reconciled into `total_pnl`; see `R-10` in `docs/audit/REMAINING_RISKS.md`.)*
- **Concentration & Tax Horizon**: Computes Herfindahl-Hirschman Index (`herfindahl_index_hhi`), effective number of bets (`1 / sum(w_i^2)`), single-position alerts (`>= 25%` Medium, `>= 40%` High when `>= 2` holdings), per-holding tax status via `classify_holding_tax_horizon`, and `asset_class_concentration` breakdown.
- **Time-Weighted Return & Modified Dietz**: `calculate_twr` chain-links sub-period returns ($\text{TWR} = \prod (1 + r_i) - 1$) using `Decimal` precision with start/end cash-flow timing and optional annualization; `calculate_modified_dietz` computes cash-flow-weighted return over $(V_1 - V_0 - \sum C_i) / (V_0 + \sum w_i C_i)$.

#### Investment Engine (`calculation_engine/modules/investment_engine.py`)
- Aggregates open holdings (`total_invested`, `total_current_value`, `total_unrealized_pnl`) and transaction cash flows (`total_realized_pnl` from `SELL` transactions' `pnl` or `(sell_qty * (sell_price - buy_price)) - brokerage_charges`, plus `total_dividends_interest` from `DIVIDEND`, `COUPON_PAYOUT`, and `INTEREST`).
- Computes `total_absolute_return = total_unrealized_pnl + total_realized_pnl + total_dividends_interest`, `dividend_yield_percent`, and `portfolio_health` (`win_rate_percent`, `profit_factor` over per-holding `unrealized_pnl`).
- **Observed Consistency Gap (at commit `96bf097`)**: `total_absolute_return` includes unrealized P&L, realized P&L, and dividends/interest, whereas `total_return_percent` and `is_profit` currently evaluate `total_unrealized_pnl` only. See `docs/audit/REMAINING_RISKS.md` (`R-10`).

### 3.3 Expense, Income, Budget & Reconciliation Engines
- **Expense Engine (`expense_engine.py`)**: Deduplicates by `id` or transaction signature, excludes internal/family transfers (`is_transfer_or_reversal`), deducts refunds/reversals (`total_net_expense = max(0, total_gross_expense - total_refunds)`), tracks mandatory vs. discretionary spending, weekday vs. weekend velocity, MoM growth, and statistical outliers (`max(1000, min(2.5 * median, 3 * Q1))`).
- **Income Engine (`income_engine.py`)**: Excludes internal transfers, splits active vs. passive income (word-boundary pattern), computes `passive_income_coverage_percent` (`is_fire_crossover_achieved` when `>= 100%`), income stability (`PREDICTABLE_SALARIED` `CV < 0.15`, `MODERATELY_VARIABLE` `0.15–0.40`, `HIGHLY_IRREGULAR` `> 0.40`), and net cash flow / savings rate.
- **Budget Engine (`budget_engine.py`)**: Normalizes legacy category aliases (`normalize_budget_category`), deducts refunds, merges duplicate category budgets for the target month, computes pacing index (`overall_utilization / month_elapsed_percent`) using IST calendar days, 50/30/20 allocation (`needs`, `wants`, `savings`), and optional `rollover_surplus_available`.
- **Reconciliation Engine (`reconciliation_engine.py`)**: Executes 9 read-only forensic checks without mutating data: (1) duplicate expense/income IDs, (2) non-positive ledger amounts and canonical vs. expense/income ledger parity, (3) transfer integrity and orphan account refs, (4) account balance flow variance (`Expected Closing = Opening + Net Flow`, using liability-inverted sign for credit/loan accounts), (5) net worth parity (`abs(calculated - reported) > 1.00`), (6) double-entry inter-account transfer conservation, (7) statement period balance continuity, gap, and overlap detection (`statement_continuity_summary`), (8) Benford's Law first-digit advisory screen across $\ge 30$ non-transfer expenses (`chi_square > 20.09` at $df=8, p<0.01$ emits `BENFORD_LAW_ANOMALY_ADVISORY`), and (9) investment open lot vs. holding quantity parity (`lot_holding_parity`).

### 3.4 Risk & Asset Allocation Engine (`risk_allocation_engine.py` / `riskAllocationEngine.ts`)
- **Endpoint**: `POST /calculations/portfolio-risk` (`CALCULATION_TYPE = "RISK_ALLOCATION"`, `ENGINE_VERSION = "1.0.0"`).
- **Concentration Risk**: Computes per-holding weights, Herfindahl-Hirschman Index ($\text{HHI} = \sum w_i^2 \times 10000$), Effective N ($1 / \sum w_i^2$), top-1 & top-3 exposure %, diversification grade (`DIVERSIFIED < 1500`, `MODERATE 1500–2500`, `CONCENTRATED > 2500`), and warnings for single holding $> 15\%$ or top-3 $> 55\%$.
- **Tax-Aware & Inflow-Only Rebalancing**: Maps holdings into 5 canonical sleeves (`equity`, `debt_bonds`, `bullion`, `crypto`, `cash`) against balanced defaults (60/25/10/0/5%) or normalized user targets. Outputs drift %, INR buy/sell legs with Indian tax notes, and an `inflow_only_rebalance` plan deploying `monthly_investment_surplus` exclusively into underweight sleeves to minimize drift without triggering capital gains tax.
- **Quantitative Risk-Adjusted Metrics**: When `return_series` or `valuation_series` ($\ge 2$ return periods) is provided (otherwise `metrics_available: false` with explicit reason): Annualized Return, Annualized Volatility, Sharpe Ratio (default Indian 91-day T-Bill `risk_free_rate = 0.065`), Sortino Ratio ($\text{MAR} = r_f / \text{periods}$), Max Drawdown % with peak/trough indices & dates, Calmar Ratio, Historical VaR (95%), and Conditional VaR / Expected Shortfall (CVaR 95%).

### 3.5 Debt Optimization Engine (`debt_engine.py` / `debtEngine.ts`)
- **Endpoint**: `POST /calculations/debt` (`CALCULATION_TYPE = "DEBT_OPTIMIZATION"`, `ENGINE_VERSION = "1.0.0"`).
- **Reducing-Balance EMI & Amortization**: Exact `Decimal` / BigInt integer-paise monthly EMI, interest/principal split, and full schedule supporting extra monthly prepayments and lump-sum prepayments.
- **Multi-Debt Payoff Simulator**: Month-by-month simulation (600-month cap) across `baseline`, `avalanche` (highest APR first), `snowball` (lowest balance first), and `cashflow_index` (highest `min_payment / balance` ratio first), returning payoff order, interest/months saved vs. baseline, and recommended strategy.
- **Prepay vs. Invest Arbitrage**: Compares after-tax loan cost (modeling Indian Sec 24(b) home loan interest deduction cap of ₹2,00,000 under Old Regime) against post-tax investment return (LTCG/slab tax), recommending `PREPAY_DEBT`, `INVEST_SURPLUS`, or `SPLIT`.
- **Credit Card Revolving Trap & FOIR**: Computes effective APR/EAR with 18% GST on finance charges, 5% minimum-due (₹200 floor) revolving payoff cost, exact paydown needed for 30% & 10% utilization targets, and Fixed Obligations to Income Ratio (`HEALTHY <= 35%`, `MODERATE <= 50%`, `STRESSED > 50%`).

### 3.6 Goal Planning Engine (`goal_engine.py` / `goalEngine.ts`)
- **Endpoint**: `POST /calculations/goals` (`CALCULATION_TYPE = "GOAL_PLANNING"`, `ENGINE_VERSION = "1.0.0"`).
- **Inflation & SIP Solvers**: Category-aware inflation defaults (e.g., Education 9%, Health & Medical 8%, Travel/Home 7%, Emergency/General 6%) with explicit override, exact annuity-due fixed SIP solver, and monotonic bisection annual step-up SIP solver.
- **Stochastic GBM Monte Carlo & Glide-Path**: Deterministic seeded Geometric Brownian Motion simulation (NumPy vectorized + pure-Python fallback; Mulberry32 + Box-Muller in TS) returning `p10`/`p50`/`p90` corpus, probability of success, and exact 80%-confidence monthly top-up SIP, paired with a 4-bucket horizon glide-path (`equity_pct`, `debt_pct`, `gold_pct`, taper start at 24 months).
- **Multi-Goal Surplus Allocator**: Priority (`critical > high > medium > low`) and urgency-ranked allocation across competing goals with `Decimal` / integer-paise exactness.

### 3.7 F&O Quantitative & Statutory Engine (`fno_engine.py` / `src/utils/fnoCalculations.ts`)
- **Endpoint**: `POST /calculations/fno` (`CALCULATION_TYPE = "FNO_QUANT"`, `ENGINE_VERSION = "1.0.0"`; TS fallback via `executeFnoQuantTS`).
- **BSM Option Pricing & IV Solver**: European Black-Scholes-Merton pricing & Greeks ($\Delta, \Gamma, \Theta/\text{day}, \mathcal{V}/1\%, \rho$) with continuous dividend yield $q$ and clean $T \le 0$ / $\sigma = 0$ boundary handling; hybrid Newton-Raphson + bisection Implied Volatility solver on $[0.005, 5.0]$ with explicit no-arbitrage bound diagnostics.
- **Multi-Leg Strategy & Stress Matrix**: Payoff curve, analytical kink-point breakevens, max profit/loss, strategy classification (Straddle, Strangle, Vertical Spreads, Covered Call, Protective Put, Iron Condor, Iron Butterfly), Zerodha Kite charges, portfolio Greeks, and $5 \times 3$ Spot ($\pm 10\%$) $\times$ IV ($\pm 5\%$) stress matrix.
- **ICAI Sec 44AB Turnover Audit**: Computes F&O turnover per ICAI Guidance Note (Futures: $|\text{P\&L}|$; Option Buy: $|\text{P\&L}|$; Option Sell: $|\text{P\&L}| + \text{sell premium}$) and flags `APPROACHING_THRESHOLD` ($> \text{₹8 Cr}$) and `AUDIT_REQUIRED` ($> \text{₹10 Cr}$ digital-mode threshold).

### 3.8 Forecasting, Anomaly, Recurring & Hybrid ML/RAG Intelligence
- **Forecasting & Runway (`forecast_anomaly_engine.py` via `/forecast/runway` & `executeCashRunwayTS`)**: Adds Holt Damped-Trend Double Exponential Smoothing (`holt_projected_burn`), 500-path net-cashflow Monte Carlo modeling both expense shocks and income volatility (`cashflow_at_risk_95_monthly`, `models_income_volatility`), and `safe_daily_discretionary_spend`.
- **Anomaly Detection (`forecast_anomaly_engine.py` via `/analytics/anomalies` & `executeAnomalyDetectionTS`)**: Adds per-merchant robust MAD/IQR baselines (`merchant_spike`), category-stratified baselines (`category_spike`), 48-hour sliding-window split-transaction detection (`velocity_burst`), and $> 12\%$ periodic/subscription price creep (`price_creep`).
- **Recurring Predictor (`recurring_predictor.py` via `/analytics/recurring-predict`)**: Supports 7 cadences (`WEEKLY`, `BIWEEKLY`, `MONTHLY`, `BIMONTHLY`, `QUARTERLY`, `SEMI_ANNUAL`, `ANNUAL`), price-hike detection (`> 5%`), grace-window overdue tracking, and annualized commitment totals.
- **Hybrid ML Classifier & RAG (`ml_classifier.py`, `multimodalClassifier.ts`, `financialRag.ts`)**: Banking narration normalization (stripping UPI/IMPS/NEFT/VPA/IFSC/RRN tokens), character 3–5-grams, Multinomial/Complement NB + Cosine Prototype scoring with `margin_top2`, normalized `entropy`, and `needs_user_confirmation` abstention; RAG upgraded with BM25 + char-trigram + Reciprocal Rank Fusion (RRF, $k=60$) and strategy knowledge chunks.

---

## 4. Versioned Statutory Indian Tax Engine (`tax_engine.py`)

> [!IMPORTANT]
> **Legislative Verification Notice**: The statutory rules encoded in `calculation_engine/modules/tax_engine.py` and `src/utils/taxRules.ts`—in particular the **AY 2027–28 (Tax Year 2026–27)** preset under the *Income-tax Act, 2025 & Union Budget 2026* and auto-carried-forward projections—are engineering simulation parameters for personal planning and tax-loss harvesting only. They **must undergo independent legislative/gazetted verification and qualified tax-counsel/CA review** before relying on them for tax compliance or ITR filing.

### 4.1 Versioned Assessment Year Presets (`TAX_RULES_BY_AY`)
`resolve_tax_rules(assessment_year, custom_rules)` normalizes Assessment Year inputs (`normalize_assessment_year`, defaulting to the current April–March IST cycle via `get_current_indian_ay()`) across four explicitly versioned presets (`LATEST_STATUTORY_AY = "2027-2028"`):

| Assessment Year | Financial / Tax Year | Rules Version | Effective Date | Key Provisions Modeled |
| :--- | :--- | :--- | :--- | :--- |
| **`2024-2025`** | FY 2023–24 | Finance Act, 2023 (Pre-Budget 2024) | `2023-04-01` | Equity STCG 15%, LTCG 10% (₹1,00,000 exemption); Bullion 1095d / 20% LTCG; Listed Bonds 365d / 10% LTCG; New Regime std ded ₹50,000, 87A up to ₹7L (₹25,000 cap). |
| **`2025-2026`** | FY 2024–25 | Union Budget 2024 (Finance (No. 2) Act, 2024) | `2024-07-23` | Equity STCG 20%, LTCG 12.5% (₹1,25,000 exemption); Bullion 730d / 12.5% LTCG; Listed Bonds 365d / 12.5% LTCG; New Regime std ded ₹75,000, slabs 3L/7L/10L/12L/15L+, 87A up to ₹7L (₹25,000 cap, marginal relief). |
| **`2026-2027`** | FY 2025–26 | Union Budget 2025 (Finance Act, 2025) | `2025-04-01` | Carries forward Post-Budget 2024 CGT rates; introduces `BUDGET_2025_NEW_REGIME` (std ded ₹75,000; slabs 4L/8L/12L/16L/20L/24L+; Sec 87A rebate up to ₹12,00,000 / ₹60,000 cap with marginal relief). |
| **`2027-2028`** | Tax Year 2026–27 | Income-tax Act, 2025 & Union Budget 2026 | `2026-04-01` | Decoupled `BUDGET_2026_NEW_REGIME` (Sec 202 new regime slabs: std ded ₹75,000; slabs 4L/8L/12L/16L/20L/24L+; 87A up to ₹12,00,000 / ₹60,000 cap with marginal relief) + Post-Budget 2024 CGT rates. **Requires independent legislative verification.** |
| **Other / Future AYs** | Projected | Auto-carried forward from `2027-2028` (or `2024-2025` if `< 2024`) | `YYYY-04-01` | Sets `is_projected: True` and appends `(Auto-carried forward — editable)` to `version`. |

- **User-Defined Overrides**: Both `calculate()` and `compare_regimes()` accept `custom_rules` (camelCase or snake_case keys) validated by `_validate_resolved_tax_rules()` (non-negative thresholds/deductions, rates in `[0, 1]`, strictly increasing slabs ending with an unlimited `None` bracket).

### 4.2 Date-Aware Capital Gains Classification (`_resolve_date_aware_holding`)
Post-23 Jul 2024 (`FA2_2024_EFFECTIVE`) and post-1 Apr 2025 (`SEC_50AA_AMEND_EFFECTIVE`) classification rules used by both `TaxEngine` and `PortfolioEngine` (`classify_holding_tax_horizon`):

| Asset Class | Holding Threshold | STCG Treatment | LTCG Treatment | Notes & Statutory Guards |
| :--- | :--- | :--- | :--- | :--- |
| **Listed Equity / Equity MF / Equity ETF / Hybrid MF (`≥65%` equity)** | **365 Days** (12M) | **20.0%** (Sec 111A; 15% in AY 2024–25) | **12.5%** (Sec 112A; 10% in AY 2024–25) | Annual LTCG exemption ₹1,25,000 (₹1,00,000 in AY 2024–25). |
| **Unlisted Equity** | **730 Days** (24M) | Slab Rate | **12.5%** (20% indexed pre-23 Jul 2024) | Requires holding period / dates; chronological inversion flagged `UNVERIFIED`. |
| **Gold / Silver ETFs** | **365 Days** post-FA24 (`1095` pre-FA24) | Slab Rate | **12.5%** (20% indexed pre-FA24) | Pre-1 Apr 2025 disposals acquired `>= 2023-04-01` fall under Sec 50AA slab rate. |
| **Commodity ETFs** | **730 Days** post-FA24 (`1095` pre-FA24) | Slab Rate | **12.5%** (20% indexed pre-FA24) | Pre-1 Apr 2025 disposals acquired `>= 2023-04-01` fall under Sec 50AA slab rate. |
| **Balanced Hybrid MF (`35%–65%` equity)** | **730 Days** post-FA24 (`1095` pre-FA24) | Slab Rate | **12.5%** (20% indexed pre-FA24) | Missing `equity_allocation_pct` routes to `UNVERIFIED` / `REVIEW_REQUIRED`. |
| **Debt / Specified MF (`<35%` equity) & Intl MF** | N/A (`>= 2023-04-01` Sec 50AA); **730 Days** for `intl_mf` post-1 Apr 2025 or pre-50AA grandfathered | Slab Rate | Slab Rate (Sec 50AA) or **12.5%** (`intl_mf` post-Apr 2025 / grandfathered post-FA24) | Missing acquisition date routes to `UNVERIFIED` (`ITA_SEC_50AA_ACQUISITION_DATE_REQUIRED`). |
| **Listed Bonds** | **365 Days** | Slab Rate | **12.5%** (10% in AY 2024–25) | Without indexation benefit. |
| **Physical Bullion (Gold/Silver)** | **730 Days** (`1095` in AY 2024–25) | Slab Rate | **12.5%** (20% in AY 2024–25) | Revised under Finance (No. 2) Act, 2024. |
| **Virtual Digital Assets (Crypto)** | N/A (Sec 115BBH) | **31.2%** | **31.2%** | Flat 30% + 4% cess on gross gains; **zero loss set-off** by default (`allow_loss_setoff: False`). |
| **F&O Derivatives** | N/A (Sec 43(5)) | Slab Rate | Slab Rate | Non-speculative business income. |

### 4.3 Mutual Fund / ETF Provenance Verification (`_evaluate_mf_provenance`)
- When mutual-fund or ETF metadata is ambiguous (`mutual_fund`, `unknown_mf`, `etf`) or provenance fields (`classification_source`, `server_verified`, `is_user_declared`, `verified_by`) are present, `TaxEngine` and `classify_holding_tax_horizon` require `AMFI_VERIFIED` (valid 5–7 digit AMFI scheme code) or `RTA_VERIFIED` with a non-placeholder `source_reference` and a `classification_date` no older than 365 days.
- Client self-attestations (`USER_DECLARED`, `server_verified: False`) or stale/invalid metadata are excluded from definitive tax calculations and flagged in `reviewRequiredRealizedTrades` / `reviewRequiredCandidates`.

### 4.4 FIFO Lot Matching (`match_lots_fifo`)
- Sorts buy lots and split/sell events chronologically, adjusts quantities and per-unit cost basis for `split_ratio` / `bonus_ratio` and deductible buy/sell brokerage/charges (excluding STT), and enforces compatible normalized `asset_class` and buy-before-sell ordering.
- Zero-cost lots are accepted only for explicit `BONUS`, `GIFT`, or `ESOP_GRANT` allotments; missing dates emit `MISSING_DATE` and unmatched sells emit `INCOMPLETE` in `unmatchedSellLots` rather than fabricating cost basis.

### 4.5 Loss Set-Off Rules (Sections 70 & 71) & Regime Comparison (`compare_regimes`)
1. **Capital Loss Set-Off**: Short-Term Capital Loss (STCL) offsets STCG buckets first (slab/debt → bullion → bonds → equity), then remaining STCL offsets LTCG buckets (highest rate first). Long-Term Capital Loss (LTCL) offsets **LTCG buckets only**. Crypto/VDA losses cannot offset any gains unless explicitly overridden.
2. **Old vs. New Regime Comparison (`compare_regimes`)**:
   - **New Regime (`new_regime`)**: Deducts `standard_deduction` (`₹75,000` for AY 2025–26 through AY 2027–28; `₹50,000` for AY 2024–25) and Corporate NPS (`nps_80ccd_2`), applies progressive slabs, Section 87A rebate + marginal relief (`₹12,00,000` limit / `₹60,000` cap in AY 2026–27 & AY 2027–28), High-Net-Worth Surcharge (`10% > ₹50L`, `15% > ₹1Cr`, `25% > ₹2Cr` capped at `25%`) with marginal relief, and `4%` Health & Education Cess.
   - **Old Regime (`old_regime`)**: Deducts `₹50,000` standard deduction, 80C (capped at `₹1.5L`), 80D (`₹1L`), 80CCD(1B) (`₹50K`), 80CCD(2), 24(b) (`₹2L`), HRA, and other deductions; applies slabs (`2.5L / 5L / 10L+`), Sec 87A rebate up to `₹5L` (`₹12,500` cap), HNW Surcharge (up to `37% > ₹5Cr`) with marginal relief, and `4%` cess.
3. **Tax-Loss & Tax-Gain Harvesting, Sec 234C & Breakeven Solver**:
   - **Tax-Loss Harvesting**: Scans unrealized loss positions (`current_value < invested_amount`), surfaces crypto losses as `VDA_LOSS_UNOFFSETTABLE` (`0.00` savings), and quarantines unverified holdings.
   - **Section 112A Tax-Gain Harvesting (`analyze_tax_gain_harvesting` / `analyzeTaxGainHarvesting`)**: Identifies profitable long-term equity / verified equity-MF holdings ($\ge 365$ days) and computes exact units and sell value to harvest unused annual ₹1,25,000 Section 112A LTCG exemption tax-free.
   - **High-Net-Worth Surcharge & 15% Equity Cap (`calculate_surcharge_with_marginal_relief` / `calculateSurchargeWithMarginalRelief`)**: Enforces statutory surcharge tiers ($10\% > \text{₹50L}$, $15\% > \text{₹1 Cr}$, $25\% > \text{₹2 Cr}$, $37\%$ Old Regime $> \text{₹5 Cr}$ vs. $25\%$ New Regime cap), caps surcharge on Sec 111A/112A equity gains at **15%**, and computes exact marginal relief at every threshold.
   - **Section 234C Advance Tax Schedule (`calculate_advance_tax_schedule` / `calculateAdvanceTaxSchedule`)**: Models statutory quarterly cumulative installments (`15%` Jun 15, `45%` Sep 15, `75%` Dec 15, `100%` Mar 15) when net tax payable $\ge \text{₹10,000}$, computes 1%/month shortfall interest u/s 234C, and exempts later-quarter realized capital gains from prior-quarter shortfall penalties.
   - **Regime Breakeven Solver (`solve_regime_breakeven_deductions` / `solveRegimeBreakevenDeductions`)**: Solves the exact Old Regime deduction threshold where Old and New Regime total tax equalize (`SOLVED`, `NEW_ALWAYS_BETTER`, `OLD_ALWAYS_BETTER`, `EQUAL`).
4. **Dynamic Disclaimer**: Emits `build_disclaimer(rules)` scoped to the active FY/AY and rule version:
   > *"Estimated Indian capital gains tax analysis for FY `<financial_year>` (AY `<assessment_year>`) using `<version>`. Calculations are simulated for personal portfolio planning and tax-loss harvesting only. They do not constitute certified tax filings under the Income Tax Department. Please consult a certified Chartered Accountant or tax advisor before filing ITR."*
