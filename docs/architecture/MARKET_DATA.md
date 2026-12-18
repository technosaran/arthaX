# ArthaX — Market Data & FX Valuation Architecture

**Updated:** 2026-12-18  
**Core Modules:** [marketValuation.ts](file:///c:/Users/saran/Desktop/arthaX/src/lib/backend/marketValuation.ts), [fxPolicy.ts](file:///c:/Users/saran/Desktop/arthaX/src/lib/engine/fxPolicy.ts), [fx_policy.py](file:///c:/Users/saran/Desktop/arthaX/calculation_engine/core/fx_policy.py), [inFlightCoalesce.ts](file:///c:/Users/saran/Desktop/arthaX/src/utils/inFlightCoalesce.ts)

---

## 1. Multi-Asset Quote & Freshness Pipeline (Implemented)

```mermaid
flowchart LR
    Consumer["Stock/MF/Bond/Bullion/Crypto API Routes & NetWorth Engine"] --> Coalesce["coalesceInFlight (Isolate Single-Flight)"]
    Coalesce --> RedisLookup{"Upstash Redis Strict Read (<1000ms)"}
    RedisLookup -->|"Cache Hit (Fresh)"| ReturnCached["Return Tagged Cache Quote (source='redis')"]
    RedisLookup -->|"Cache Miss / Stale"| Providers["Upstream Fetchers (Yahoo NSE/BSE, AMFI, CoinCap/Binance, Bullion)"]
    Providers -->|"HTTP 200 Valid"| WriteCache["Write Memory + Redis TTL -> source='live'"]
    Providers -->|"Timeout / Failure"| StaleFallback{"Cached Previous Quote Exists?"}
    StaleFallback -->|Yes| ReturnStale["Return source='stale_fallback', isStale=true"]
    StaleFallback -->|No| Unavailable["Explicit status='unavailable' / STALE_MARKET_DATA"]
```

---

## 2. Asset Coverage & Provenance Rules

| Asset Class | Providers / Sources | Freshness / Stale Signal |
|---|---|---|
| **Indian & Global Equities** | Yahoo Finance / Kite Connect (`/api/v1/stocks/quote`) | `lastUpdated` ISO timestamp + `isStale` boolean |
| **Mutual Funds** | AMFI NAV feed & schema-verified metadata (`mfMetadataVerifier.ts`) | NAV date metadata & classification provenance (`AMFI_VERIFIED` / `RTA_VERIFIED`) |
| **Bullion (Gold/Silver)** | `marketValuation.ts` (`/api/v1/bullion/rates`) | `BullionRatesFetchResult.source` (`memory`, `redis`, `live`, `stale_fallback`, `default_fallback`, `unavailable`), `isFallback` |
| **Crypto** | CoinCap / Binance public APIs (`/api/v1/crypto/market`) | Cached market quotes in Redis + explicit error fallback |
| **USD/INR FX** | Shared [fxPolicy.ts](file:///c:/Users/saran/Desktop/arthaX/src/lib/engine/fxPolicy.ts) & [fx_policy.py](file:///c:/Users/saran/Desktop/arthaX/calculation_engine/core/fx_policy.py) | Tracks `available`, `source`, `timestamp`, `age_hours`, `is_stale`, `fallback_policy`, explicit `fx_unavailable` / `STALE_MARKET_DATA` (`tests/fxParity.test.ts`) |
| **Bonds** | Static + live directory (`bondDirectory.ts`) | Clean INR principal / yield separation |

- **Design Rule:** Never store tick-by-tick market quotes inside transactional PostgreSQL ledger rows except at explicit holding sync points (`last_updated`). Single-flight `coalesceInFlight()` prevents cold-start stampedes against Yahoo/AMFI.
