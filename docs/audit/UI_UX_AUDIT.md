# ArthaX — UI/UX & Accessibility Audit (Phase 10)

**Date:** 2026-12-19  
**Baseline:** `main` (`ca3d8c1`+)  
**Related Files:** `src/components/ui/*`, `src/components/*Section.tsx`, `src/app/{page,login,privacy,settings,terms}/page.tsx`, `tests/e2e/core-journeys.spec.ts`

---

## 1. Component System & Routes Audited

- **App Router Pages (`5`):** `/`, `/login`, `/privacy`, `/settings`, `/terms` (plus `manifest.ts`, `opengraph-image.tsx`, `twitter-image.tsx`, `not-found.tsx`, `global-error.tsx`).
- **Design System Primitives (`12` components under `src/components/ui/`):**
  `Badge`, `Button`, `Card`, `CategoryFilterDropdown`, `EmptyState`, `Input`, `Modal`, `PageHeader`, `SegmentedControl`, `Select`, `Skeleton`, `StatCard`.
- **Feature Modules Audited (`34` top-level files under `src/components/*.tsx`):**
  - Explicit `aria-label` usage present in **`22 / 34`** components.
  - Loading / `Skeleton` state components used in **`21 / 34`** components.
  - Standardized `<EmptyState>` used in **`14 / 34`** components.
- **Mobile & Responsive Shell:** Verified via Playwright E2E (`tests/e2e/core-journeys.spec.ts` mobile viewport + navigation checks) and Vitest (`tests/mobileBottomNav.test.ts`, `tests/responsiveAppShell.test.ts`, `tests/motionResponsiveStyles.test.ts`), alongside native Expo/RN verification (`mobile/`).

---

## 2. Strengths Observed

1. **Consistent Currency & Date Formatting Helpers:** Monetary formatting uses shared INR/USD utilities (`src/utils/money.ts`: `formatINR`, `formatINRFlex`, `formatINRWhole`, `formatUSD`) and IST-aware calendar formatting (`src/utils/monthUtils.ts`).
2. **Non-Fabrication & Regulatory Disclaimers:** `TaxSection.tsx` explicitly displays estimated/non-advisory regime banners and stale-quote checks rather than fabricating missing figures. Python AFCE exposes `CalculationStatus` + `*_defined` flags (`MISSING_INPUT`, `STALE_MARKET_DATA`, `ZERO_DENOMINATOR`).
3. **Resilient Loading & Error Handling:** `EmailStatementStatusBanner.tsx` translates raw backend parser/timeout error codes into calm plain-language messages (`formatPlainLanguageBannerReason`), and `apiClient.ts` (`readJsonSafe`, `extractApiErrorMessage`) prevents raw JSON/`[object Object]` alerts.

---

## 3. UI/UX & Accessibility Improvements Prioritized

| ID | Area | Observation | Priority | Recommended Action |
|---|---|---|---|---|
| **UX-01** | **Data Freshness & Provenance Badges** | Only `TaxSection.tsx` explicitly renders `STALE` / non-advisory indicators cleanly across UI badges; stock/MF/crypto/net-worth asset cards can surface `market_data_timestamp` & `CalculationStatus` more uniformly | **P2** | Render a reusable `DataFreshnessBadge` (`Actual`, `Estimated`, `Forecast`, `Stale`, `Missing Price`) on `DashboardSection`, `StocksSection`, `MutualFundsSection`, and `NetWorth` cards whenever backend returns `isStale` or non-`VALID` status |
| **UX-02** | **Accessibility (`aria-label` & Keyboard Focus)** | `22 / 34` top-level components carry explicit `aria-label`s; remaining interactive icon buttons in legacy modals/tables should be verified for accessible names and focus-trap restore | **P2** | Run targeted ARIA/keyboard audit on icon-only action buttons in `ExpensesSection`, `IncomeSection`, `FamilySection`, and `SettingsSection` (already automated via `Modal.tsx` focus handling for modals) |
| **UX-03** | **Standardized `<EmptyState>` Adoption** | `14 / 34` sections use `<EmptyState>`; remaining sections render custom empty wrappers | **P3** | Standardize custom empty-view divs onto `src/components/ui/EmptyState.tsx` incrementally during section refactors |
| **UX-04** | **Component Modularity (Maintainability)** | `SettingsSection.tsx` (`4,251` lines), `FamilySection.tsx` (`2,381`), `BudgetsSection.tsx` (`2,277`), `ExpensesSection.tsx` (`2,179`), `DashboardSection.tsx` (`2,007`), `BondsSection.tsx` (`1,967`) remain large single-file UI sections | **P2** | Extract sub-views only when migrating direct Supabase queries (`AUD-002`) so presentation splits align cleanly with BFF boundaries |
