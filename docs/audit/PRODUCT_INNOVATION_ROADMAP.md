# ArthaX — Product Innovation & AI Capabilities Evaluation (Phase 11)

**Date:** 2026-12-19  
**Baseline:** `main` (`0657503`+)

---

## 1. Grounded Baseline vs. Proposed Enhancements

ArthaX already runs several AI and predictive components in production (`src/app/api/v1/ai/ask/route.ts`, `src/utils/financialRag.ts`, `calculation_engine/intelligence/forecast_anomaly_engine.py`, `src/lib/engine/forecastAnomalyEngine.ts`). Before expanding features, stability and P0/P1 launch gates remain priority #1.

| Capability | Existing Implementation Status | Cost & Privacy Impact | Recommended Priority & Guardrails |
|---|---|---|---|
| **A. AI Financial Assistant** | **Live** (`POST /api/v1/ai/ask` + `buildLiveUserRagContext()` + Telegram RAG) | Low (`gemini` per-query API cost); strict tenant scoping & PII minimization required | **Enhance after Phase 6–8:** Attach explicit calculation period, currency, and engine provenance badges on every numeric reply; keep deterministic DB/AFCE numbers authoritative (never let LLM perform arithmetic on raw ledgers). |
| **B. Cash Flow Forecasting** | **Live** (`/api/v1/calculations/forecast/runway` + `forecast_anomaly_engine.py` / `forecastAnomalyEngine.ts`) | Negligible compute cost; reads user's own historical income/expenses | **Improve UX clarity:** Surface explicit prediction vs. actual tags, 3/6-month baseline assumptions, and recurring EMI inclusion clearly in `DashboardSection`. |
| **C. Recurring Transaction Detection** | **Live** (`/api/v1/calculations/analytics/recurring-predict` + `/api/v1/recurring` + `RecurringSection`) | Negligible compute cost; existing DB table `recurring_rules` | **Low-noise refinement:** Add explicit confidence thresholds and one-click accept/dismiss feedback before auto-creating scheduled rules to prevent false positives on irregular transfers. |
| **D. Financial Anomaly Detection** | **Live** (`/api/v1/calculations/analytics/anomalies` + `emailAlerts.ts` digest) | Negligible cost; uses Median / MAD robust statistics (`forecastAnomalyEngine.ts`) | **Refine thresholds:** Suppress alerts when sample size `< 5` months or category is excluded from cashflow (`excluded_from_cashflow = true`). |
| **E. Financial Health Score** | **Candidate / Future Composite** (underlying solvency, debt FOIR, savings rate, runway, and risk metrics already computed) | Zero extra infra cost (derived purely from existing AFCE outputs) | **Optional post-Jan 2027:** Implement only as a transparent weighted breakdown showing exact formula weights, input coverage, and `MISSING_INPUT` flags (never emit a single opaque score). |

---

## 2. Architecture Constraints

- Do not add paid vector databases or LLM orchestrators (`langchain`, etc.) — `financialRag.ts` bounded SQL/metric aggregation + Gemini JSON grounding fits Vercel Hobby and user privacy limits cleanly.
- Maintain strict opt-in / authenticated tenant scoping and never log raw transaction narrations in external error telemetry.
