# ArthaX — Documented Non-Critical Limitations & Follow-Ups

**Updated:** 2026-12-19

---

## 1. Non-Blocking Production Limitations

| ID | Area | Current State & Impact | Remediation / Governance Owner |
|---|---|---|---|
| **KL-01 (`R-04`)** | **External Tax Counsel Sign-Off (`AY 2027-2028+`)** | `calculation_engine/config/tax_policy.json` accurately models Finance Act 2025/2026 slabs, Sec 87A rebates, capital gains rates, and date-effective F&O STT. `TaxSection.tsx` keeps non-advisory estimation banners until independent CA review against gazetted Finance Act notifications. | External Tax / CA Sign-Off before removing advisory disclaimers. |
| **KL-02 (`R-05`)** | **Supabase Auth Leaked Password Protection** | HaveIBeenPwned password breach checks (`auth_leaked_password_protection`) are disabled at Supabase Auth level because they require a Supabase Pro plan. | Enable in Supabase Auth Settings if upgrading from Free tier to Supabase Pro. |
| **KL-03** | **Playwright CI Live-Staging Step Secrets** | Playwright E2E passes `4/4` against `tests/e2e/mock-backend.cjs`, while the live staging isolation step in `ci.yml` skips cleanly unless `STAGING_SUPABASE_URL` / `STAGING_SUPABASE_ANON_KEY` secrets are populated in GitHub Actions. | Add staging E2E secrets to GitHub Actions if live-staging checks should run on every push rather than manually via `verifyStagingIsolation.ts`. |
| **KL-04 (`UX-01`/`UX-02`/`UX-03`)** | **UI Polish & Component Size (`P2`/`P3`)** | Asset sections display `N/A` on undefined returns (`0` fabricated percentages), while market-data freshness badges (`UX-01`), legacy icon-button `aria-label` pass (`22/34` -> `100%`), `<EmptyState>` standardization (`14/34` -> `100%`), and breaking up `SettingsSection.tsx` (`4.2k` lines) / `FamilySection.tsx` (`2.3k` lines) into sub-components remain incremental `P2`/`P3` maintainability items. | Tracked incrementally post-launch without altering working BFF boundaries. |
| **KL-05** | **Scanned PDF OCR on Serverless Fallback** | Vercel Serverless (`3.2MB` multipart ceiling, no Tesseract binary) rejects scanned image PDFs cleanly with `422 SCANNED_PDF_OCR_UNAVAILABLE`; full OCR requires the Render Docker container (`render.yaml` / `Dockerfile`). | Keep `PYTHON_BACKEND_URL` pointed to Render Docker deployment in production. |
| **KL-06** | **Anonymized Parser Corpus Breadth** | `61+` golden parser tests cover SBI, HDFC, ICICI, Axis, Kotak, Indian Bank, PNB/BoB/Canara/Union/Federal heuristics, CAMS/NSDL/CDSL CAS, and Zerodha/Groww CSVs using synthetic/anonymized fixtures; unusual regional bank PDF layouts should be appended to `test_golden_statements.py` as encountered. | Expand `test_golden_statements.py` whenever a new customer PDF fails `REVIEW_REQUIRED`. |
