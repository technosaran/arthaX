# ArthaX — Documented Accepted Limitations & Governance Items

**Updated:** 2026-12-25  
**Authoritative Acceptance Report:** [FINAL_PRODUCTION_ACCEPTANCE_REPORT.md](./FINAL_PRODUCTION_ACCEPTANCE_REPORT.md)

---

## 1. Accepted Non-Blocking Limitations

| ID | Area | Current State & Impact | Remediation / Governance Owner |
|---|---|---|---|
| **KL-01 (`R-04`)** | **External Tax Counsel Sign-Off (`AY 2027-2028+`)** | `calculation_engine/config/tax_policy.json` models Finance Act 2025/2026 slabs, Sec 87A rebates, capital gains rates, and date-effective F&O STT, and explicitly marks `2027-2028` as `statutory_verification_status: "PENDING_EXTERNAL_CA_REVIEW"` / `is_advisory_only: true`. `TaxSection.tsx` retains non-advisory estimation banners until independent CA sign-off. | External Tax / CA Sign-Off before removing advisory disclaimers. |
| **KL-02 (`R-05`)** | **Supabase Auth Leaked Password Protection** | HaveIBeenPwned password breach checks (`auth_leaked_password_protection`) are disabled at Supabase Auth level because they require a Supabase Pro plan. | Enable in Supabase Auth Settings if upgrading from Free tier to Supabase Pro. |
| **KL-03** | **Single-Process Python ASGI 1,000-Concurrency Shedding** | `calculation_engine/api/concurrency.py` enforces `max_concurrent_requests=16` and `queue_wait_seconds=0.25s`, passing `10` and `100` concurrent bursts cleanly while shedding excess `1,000`-burst compute requests with HTTP `503 ENGINE_OVERLOADED` to prevent OOM/starvation. | Horizontal multi-worker scaling if sustained `1,000`-concurrency Python compute traffic is ever required. |
| **KL-04** | **Tax Ledger Pagination Safety Ceiling (`25,000` Rows/Table)** | `/api/v1/analytics/tax` paginates all transaction and holding ledgers up to `25,000` rows per table and fails explicitly with `PAGINATION_LIMIT_EXCEEDED` above that threshold rather than truncating. | Raise `maxPages` or archive closed tax years if single-user ledgers exceed `25,000` rows. |
| **KL-05** | **Scanned PDF OCR on Serverless Fallback** | Vercel Serverless (`3.2MB` multipart ceiling, no Tesseract binary) rejects scanned image PDFs cleanly with `422 SCANNED_PDF_OCR_UNAVAILABLE`; full OCR requires the Render Docker container (`render.yaml` / `Dockerfile`). | Keep `PYTHON_BACKEND_URL` pointed to Render Docker deployment in production. |
| **KL-06** | **Anonymized Parser Corpus Breadth** | `61+` golden parser tests cover major Indian banks, CAMS/NSDL/CDSL CAS, and Zerodha/Groww CSVs using synthetic/anonymized fixtures; unusual regional bank PDF layouts should be appended to `test_golden_statements.py` as encountered. | Expand `test_golden_statements.py` whenever a new customer PDF fails `REVIEW_REQUIRED`. |
| **KL-07** | **Unattended Nightly Backup Environment Provisioning** | `.github/workflows/supabase_backup.yml` now targets the unattended `production-backup` environment on scheduled cron runs so reviewer gates never stall nightly dumps; `SUPABASE_PROJECT_ID`, `SUPABASE_ACCESS_TOKEN`, `SUPABASE_DB_PASSWORD`, and `BACKUP_ENCRYPTION_PASSPHRASE` must be provisioned in GitHub's `production-backup` environment. | Repository owner provisions secrets in `production-backup` without required reviewers. |
| **KL-08** | **Pre-Launch Production Clean-Slate Execution** | Production Supabase (`fvpfzbuoizzjwgekuhot`) preserves 2 existing pre-launch accounts (`229` tuples). `scripts/verifyFreshStartReadiness.ts` automates static table-coverage verification and staging wipe drills (`vpqsjvnfiilxxqpnfbqb`), while actual production cleanup remains gated on explicit owner authorization and pre-wipe backup verification. | Owner runs verified backup + staging drill, then authorizes production clean-slate execution per `docs/JANUARY_2027_FRESH_START.md`. |
