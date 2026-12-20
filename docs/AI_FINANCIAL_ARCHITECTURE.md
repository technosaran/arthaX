# ArthaX — AI Financial Architecture

**Updated:** 2026-12-20

---

## 1. Core Architectural Principle: Zero LLM Math

ArthaX strictly separates **deterministic financial computation** from **natural-language reasoning**:

- **Never LLM-generated:** Account balances, net worth, XIRR/TWR, tax liabilities, surcharge/87A rebates, FIFO cost basis, Health Score, 30/60/90 cash forecasts, and scenario simulation deltas are always computed by deterministic engines (`calculation_engine/modules/*.py` and TypeScript parity engines `src/lib/engine/*.ts`).
- **Gemini's Role (`src/utils/gemini.ts`):** Query interpretation, natural-language explanation of verified deterministic outputs, insight summarization, and multimodal PDF extraction fallback (`calculation_engine/bank_ingestion/gemini_pdf_fallback.py`, strictly gated by `validate_statement_math`).

---

## 2. Retrieval-Augmented Generation (RAG) Pipeline

**Entrypoints:** `src/app/api/v1/ai/ask/route.ts`, `src/utils/financialRag.ts`

1. **Tenant Isolation:** `buildLiveUserRagContext(userId, query)` queries Supabase strictly scoped to `.eq("user_id", userId)` across `expenses`, `income`, `budgets`, `accounts`, `family_goals`, `stock_holdings`, `mutual_fund_holdings`, `bond_holdings`, `bullion_holdings`, and `crypto_holdings`.
2. **Deterministic Pre-Computation:**
   - Computes 7-factor `executeHealthScoreTS` (`src/lib/engine/healthScoreEngine.ts`).
   - Computes 30/60/90-day `forecastCashflow306090TS` (`src/lib/engine/wealthForecastEngine.ts`).
   - Detects deterministic insights (budget overruns, >20% MoM expense spike, HHI >2500 concentration warning, cash shortfall warnings).
3. **Provenance Labeling:** Context chunks explicitly prefix statements with `[FACT]`, `[ESTIMATE]`, or `[PREDICTION]`.
4. **Data Minimization & PII Redaction:**
   - `src/app/api/v1/ai/ask/route.ts` masks 4+ digit account identifiers in `accountsSummary` (`\b\d{4,}\b` -> `XXXX`) before sending to Gemini.
   - No raw bank account numbers, PANs, OAuth tokens, or passwords are included in RAG prompts.
5. **Deterministic Fallback:** When `GEMINI_API_KEY` is absent or unavailable, `buildDeterministicRagFallback` returns structured facts and matched RAG sources (`mode: "rag_fallback"`).
6. **No Autonomous Mutations:** Neither `/api/v1/ai/ask` nor Gemini RAG executes database writes; write actions require explicit user API/UI calls or authenticated MCP tool calls (`src/mcp/tools/recordAction.ts`).

---

## 3. In-House Python Classification & Anomaly Intelligence

**Location:** `calculation_engine/intelligence/`

- **Hybrid Classifier (`classifier.py`, `ml_classifier.py`, `entity_database.py`, `upi_parser.py`):** User rules -> merchant/VPA database & QR P2M detector -> family member matcher -> UPI/NEFT/IMPS parser -> in-memory Multinomial Naive Bayes + TF-IDF cosine prototype with abstention threshold.
- **Time-Series & Anomaly Engine (`forecast_anomaly_engine.py`, `recurring_predictor.py`):** Holt damped-trend + EWMA burn projection, MAD/IQR spending outliers, velocity bursts, subscription price creep, and cadence prediction.

---

## 4. MCP Server Integration

**Location:** `src/mcp/`, `src/app/api/v1/mcp/{route,token}/route.ts`

- Exposes 10 Zod-validated, user-scoped tools (`accounts`, `budgets`, `forecast`, `holdings`, `netWorth`, `transactions`, `recordAction`).
- Remote HTTP MCP enforces Bearer/session auth, 1MB body limit, max 20 JSON-RPC batch items, and 15s execution timeout.
