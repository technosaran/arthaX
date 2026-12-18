# ArthaX — Target Architecture & Modernization Blueprint

**Updated:** 2026-12-18  
**Architecture Version:** 3.0.0  
**Target Pattern:** Modular Monolith with Explicit Domain Boundaries & Single Financial Calculation Authority

---

## 1. Architectural Principles

1. **Preserve Working Stack:** Next.js 16 + React 19 + TypeScript + Python FastAPI + Supabase PostgreSQL 17 + Upstash Redis remain the complete technology core. Zero unnecessary microservices, message brokers, or secondary databases are introduced.
2. **Acyclic Module Graph (Enforced in CI):** Zero circular imports in TypeScript (`tests/architectureBoundaries.test.ts`) and Python (`calculation_engine/testing/unit_tests/test_architecture_boundaries.py`).
3. **Strict Financial Authority:** Python AFCE (`calculation_engine/`) is the authoritative calculation kernel. Versioned contracts (`contract_version: "2.0.0"`, `authoritative_engine`, `formula_version`) accompany engine responses across Python and Next.js bridge fallbacks.
4. **SQL for Atomicity, Not Business Math:** PostgreSQL RPCs own multi-table ACID state transitions, `FOR UPDATE` account locks, outbox lease management, and RLS tenant isolation — never portfolio XIRR, F&O Greeks, or tax bracket formulas.

---

## 2. Target Bounded Context Architecture

```mermaid
flowchart TD
    subgraph UILayer["Presentation Layer (Web & Mobile)"]
        WebUI["React Domain Sections (src/components/*)"]
        MobileUI["Expo Screens (mobile/src/screens/*)"]
    end

    subgraph ApiGateway["BFF & API Boundary Layer (/api/v1/*)"]
        RouteBuilder["createApiRoute (Auth, Zod, CSRF, Rate Limit, RequestId)"]
        CalcBridge["Calculation Bridge (/api/v1/calculations/[...path])"]
    end

    subgraph Domains["15 Bounded Contexts (Target Modular Monolith)"]
        IAM["Identity & Access"]
        BankAcc["Banking & Accounts"]
        Ledger["Canonical Ledger"]
        Ingest["Statement Ingestion"]
        Portfolio["Portfolio & FIFO"]
        Invest["Investments"]
        Market["Market Data & FX"]
        Wealth["Net Worth & Wealth"]
        FnO["Trading & Derivatives (F&O)"]
        Tax["Tax Computation"]
        CashFlow["Budgets & Cash Flow"]
        Family["Family Finance"]
        Integrations["Broker, Gmail & Bots"]
        Notify["Notifications"]
        Analytics["Analytics & Reporting"]
    end

    subgraph Infrastructure["Persistence, Cache & Async Infrastructure"]
        Postgres[("Supabase PostgreSQL 17 + RLS + Outbox")]
        RedisCache[("Upstash Redis Cache-Aside")]
        PyAFCE["Python AFCE Engine (calculation_engine/)"]
    end

    WebUI --> RouteBuilder
    MobileUI --> RouteBuilder
    RouteBuilder --> Domains
    CalcBridge --> PyAFCE
    Portfolio --> PyAFCE
    Tax --> PyAFCE
    FnO --> PyAFCE
    Ingest --> PyAFCE
    Ledger --> Postgres
    BankAcc --> Postgres
    Market --> RedisCache
    Integrations --> Postgres
```

---

## 3. Target Modernization State Matrix

| Dimension | Current Verified State | Target State | Enforcement Mechanism |
|---|---|---|---|
| **Circular Dependencies** | `0` TS cycles (eliminated `redis<->coalesce` and `zerodha<->zerodhaAutoLogin`), `0` Python cycles | Keep `0` cycles permanently | `tests/architectureBoundaries.test.ts` + `test_architecture_boundaries.py` |
| **Upward Layer Violations** | `0` (`lib`/`utils` do not import `components`/`app`; `components` do not import `lib/backend`/`app/api`) | Keep `0` violations | `tests/architectureBoundaries.test.ts` |
| **UI Direct DB Coupling** | 20 existing components use `@/utils/supabase/client` (allowlisted for gradual extraction) | Migrate remaining reads/mutations behind `/api/v1/*` BFF endpoints incrementally | Allowlist blocks any new component DB imports (`expect(unapproved).toEqual([])`) |
| **Monolithic Component & Service Size** | `SettingsSection.tsx` (4,762 lines), `gmail.ts` (3,246 lines), `fnoCalculations.ts` (2,940 lines), `embeddedEngine.ts` (2,837 lines) | Decompose monoliths into per-domain subcomponents and leaf service files (Proposal / Incremental) | Review gates on new PRs |
| **Calculation Contract Versioning** | Python `CalculationMetadata` & Next `/api/v1/calculations/*` emit `contract_version: "2.0.0"`, `formula_version`, `authoritative_engine`, `calculation_timestamp` | Propagate contract metadata into UI & Mobile consumers | `base_calculator.py` + `calculations/[...path]/route.ts` |
