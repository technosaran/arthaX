# ArthaX — 100% Free-of-Cost Personal Wealth OS Plan & Architecture

**Updated:** 2026-12-20  
**Target Monthly Infrastructure Cost:** **₹0 / $0** (Free tiers + official zero-cost public feeds + user-authorized exports).

---

## 1. Zero-Cost Infrastructure Stack

| Layer | Provider & Free Tier | How ArthaX Stays Within Free Limits |
|---|---|---|
| **Web Hosting & Crons** | **Vercel Hobby ($0/mo)** | Single Next.js App Router app, `vercel.json` schedules in `Asia/Kolkata`, ISR/Edge headers, 3.2 MB upload cap before 4.5 MB limit. |
| **Python Calculation Engine** | **Render Free Web Service ($0/mo)** | Lightweight Docker (`python:3.12.10-slim-bookworm`, `tesseract-ocr`), zero heavy ML frameworks (`numpy` + stdlib `zipfile`/`xml` for `.xlsx`), kept warm during daytime via `outbox-worker` cron. |
| **Database & Auth** | **Supabase Free Tier ($0/mo)** | 47 RLS-protected PostgreSQL 17 tables, `SECURITY DEFINER` atomic RPCs, nightly encrypted backups stored in GitHub Actions artifacts (`supabase_backup.yml`). |
| **Caching & Rate Limiting** | **Upstash Redis Free Tier ($0/mo)** | Strict per-user key scoping (`arthax:cache:<userId>:*`), 1s timeout, Lua sliding-window rate limiting, bounded in-memory fallback on non-critical paths. |
| **AI & Document Vision** | **Gemini Free Tier (`gemini-2.5-flash`)** | Deterministic engines do all math; Gemini is invoked only for natural-language Q&A explanation and scanned PDF fallback when Tesseract yields empty/discrepant rows. Deterministic RAG works even without an API key. |
| **Email Alerts** | **Resend Free Tier ($0/mo)** | Scheduled digest & alert emails; Telegram Bot API acts as an unlimited free secondary alert & conversational channel. |

---

## 2. Zero-Cost Automated Data Ingestion (Replacing Paid Aggregators)

Paid RBI Account Aggregators (Setu, Finvu, Anumati, OneMoney) and commercial bank-feed aggregators require NBFC-AA / FIU regulatory licensing, per-consent fees, or enterprise contracts. **ArthaX replaces paid aggregators with 5 free, user-owned automated pathways:**

1. **Automated Gmail Statement Discovery & Ingestion (`gmail_service.py` + `src/utils/gmail.ts`):**
   - Free Google OAuth2 + Gmail REST API reads user-authorized bank statements, credit card statements, CAS PDFs (`camsonline.com`, `kfintech.com`, `nsdl.co.in`, `cdslstatement.com`, `mfcentral.com`), and card/UPI alert emails on schedule.
2. **Direct Web Upload for PDF, CSV & Excel `.xlsx` (`StatementUploadModal.tsx`):**
   - Pure-Python stdlib `.xlsx` parser (`xlsx_reader.py`) + 6 dedicated bank PDF/CSV adapters + generic fallback + dedicated `CreditCardStatementAdapter` (`credit_card_adapter.py`).
3. **Free Multi-Broker Portfolio Ingestion (`broker_csv_adapter.py` + `investment_ingestion/parser_registry.py`):**
   - **Zerodha Kite:** Free user-provided API key/secret OAuth + optional TOTP auto-login + holdings/positions/tradebook CSV & contract note PDFs.
   - **Groww, Upstox, Angel One:** Free zero-aggregator CSV & `.xlsx` holdings/tradebook export parsers (`StatementSource.GROWW_CSV`, `UPSTOX_CSV`, `ANGEL_ONE_CSV`).
   - **CAMS / KFintech / MFCentral / NSDL / CDSL:** Free monthly/on-demand e-CAS PDF ingestion covering **all** Indian MFs and Demat holdings across every broker in one file!
4. **Free Market Data Feeds:**
   - AMFI daily NAV text feed (official free public feed), Yahoo Finance / NSE quote endpoints, CoinGecko / Binance public spot tickers, bullion spot feeds, and USD/INR FX feeds.
5. **Free Interactive Bot & MCP Automation:**
   - **Telegram Bot (`@Artha_X_bot`):** Free real-time expense/income logging, voice/receipt parsing, `/networth`, `/budget`, `/status`.
   - **MCP Server (`src/mcp/`):** Free local stdio & remote HTTP integration for AI desktop clients.

---

## 3. What Remains Blocked Without Paid/Regulated Partners (Honest Boundaries)

| Capability | Status | Why It Cannot Be Built Free Without External Approval |
|---|---|---|
| **Direct RBI Account Aggregator (AA) Live Bank Pull** | `BLOCKED BY EXTERNAL DEPENDENCY` | Legally restricted under RBI Master Direction to licensed NBFC-AA / FIU entities or paid Sahamati TSP partners. Bank-password scraping is explicitly prohibited. |
| **Live Upstox / Angel One / Groww OAuth Pull** | `BLOCKED BY EXTERNAL DEPENDENCY` | Requires registered broker partner developer apps / commercial API onboarding. Free alternative: zero-cost CSV/XLSX/CAS import (already built). |
| **Supabase Auth HaveIBeenPwned Leaked Password Check** | `BLOCKED BY EXTERNAL DEPENDENCY` | Requires Supabase Pro plan ($25/mo); mitigated by strong password rules and OAuth login. |
| **Multi-worker / >512 MB High-Memory OCR** | `BLOCKED BY EXTERNAL DEPENDENCY` | Render free plan caps RAM at 512 MB; mitigated by 10 MB PDF upload caps, page-by-page PyMuPDF cleanup, and client digital PDF/CSV/XLSX uploads. |
