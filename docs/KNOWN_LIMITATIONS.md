# ArthaX — Documented Non-Critical Limitations & Follow-Ups

**Updated:** 2026-12-19

---

## 1. Non-Blocking Production Limitations

| ID | Area | Current State & Impact | Remediation / Governance Owner |
|---|---|---|---|
| **KL-01 (`R-04`)** | **External Tax Counsel Sign-Off (`AY 2027-2028+`)** | `calculation_engine/config/tax_policy.json` accurately models Finance Act 2025/2026 slabs, Sec 87A rebates, capital gains rates, and date-effective F&O STT. `TaxSection.tsx` keeps non-advisory estimation banners until independent CA review against gazetted Finance Act notifications. | External Tax / CA Sign-Off before removing advisory disclaimers. |
| **KL-02 (`R-05`)** | **Supabase Auth Leaked Password Protection** | HaveIBeenPwned password breach checks (`auth_leaked_password_protection`) are disabled at Supabase Auth level because they require a Supabase Pro plan. | Enable in Supabase Auth Settings if upgrading from Free tier to Supabase Pro. |
| **KL-03 (`AUD-P1-10`)** | **Staging & Production GitHub Environment Secrets / Protection** | `CI` and PGlite replays pass, while `.github/workflows/supabase_migrations.yml` `deploy-staging` fails in GitHub Actions if `STAGING_SUPABASE_PROJECT_ID`/`SUPABASE_ACCESS_TOKEN` are missing or mismatched inside the `staging` GitHub environment, and `production` currently has `protection_rules: []`. | Set `STAGING_SUPABASE_PROJECT_ID=vpqsjvnfiilxxqpnfbqb`, `STAGING_SUPABASE_URL`, `STAGING_SUPABASE_DB_PASSWORD`, and `SUPABASE_ACCESS_TOKEN` inside GitHub `staging` environment, and enable Required Reviewers on `production`. |
| **KL-04 (`UX-01`/`UX-02`/`UX-03`)** | **UI Component Size & External Tax Rule Sign-Off** | Remaining large client section components (`SettingsSection.tsx`, `FamilySection.tsx`) remain functional as single files; Indian benchmark index comparison (Nifty 50 time-series API) relies on third-party market feeds rather than stored benchmark histories; and `database.types.ts` requires `npm run db:types` after applying new migrations to linked Supabase. | Track incremental component decomposition post-launch and regenerate `src/types/database.types.ts` once staging migrations are applied. |
| **KL-05** | **Scanned PDF OCR on Serverless Fallback** | Vercel Serverless (`3.2MB` multipart ceiling, no Tesseract binary) rejects scanned image PDFs cleanly with `422 SCANNED_PDF_OCR_UNAVAILABLE`; full OCR requires the Render Docker container (`render.yaml` / `Dockerfile`). | Keep `PYTHON_BACKEND_URL` pointed to Render Docker deployment in production. |
| **KL-06** | **Anonymized Parser Corpus Breadth** | `61+` golden parser tests cover SBI, HDFC, ICICI, Axis, Kotak, Indian Bank, PNB/BoB/Canara/Union/Federal heuristics, CAMS/NSDL/CDSL CAS, and Zerodha/Groww CSVs using synthetic/anonymized fixtures; unusual regional bank PDF layouts should be appended to `test_golden_statements.py` as encountered. | Expand `test_golden_statements.py` whenever a new customer PDF fails `REVIEW_REQUIRED`. |
