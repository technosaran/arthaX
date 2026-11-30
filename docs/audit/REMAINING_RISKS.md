# ArthaX — Remaining Risks & Production Blockers

**Production Commit:** `ff46d62`
**Vercel Status:** Production deployment is Ready at [arthax.vercel.app](https://arthax.vercel.app)
**Database Status:** Migrations `20261130000012`–`20261130000014` are applied to project `fvpfzbuoizzjwgekuhot`.
**Verdict:** **`DEPLOYED; RUNTIME VERIFICATION CONDITIONS REMAIN`**

---

## Rollout Status

| Component | Status | Evidence |
| --- | --- | --- |
| Application | Commit `ff46d62` pushed to `main`; Vercel production deployment reports **Ready**. | `vercel inspect` deployment `dpl_2RgDoxLPp8PUyMzEPsSDH2qBc3oD` |
| Database | Migrations `000012`, `000013`, and `000014` are recorded as applied. | `supabase migration list --linked` |
| Branches | Only remote `main` remains; the merged `feat/mcp-server` branch was removed. | `git ls-remote --heads origin`; GitHub branches API |
| Automated checks | 620 Vitest and 189 Pytest tests passed; typecheck/build passed. | Local verification before rollout |

---

## Remaining Runtime & Advisory Risks

| ID | Severity | Area | Evidence Source | Description | Recommended Follow-Up |
| --- | --- | --- | --- | --- | --- |
| R-04 | **Low / Advisory** | Statutory Tax Verification (AY 2027–28) | Static Inspection + Unit Tests | `BUDGET_2026_NEW_REGIME` is decoupled in `tax_engine.py` and `src/utils/taxRules.ts`, and IST rollover tests pass. Tax calculation estimates remain subject to official Finance Act 2026 notifications. | Complete independent statutory review of AY 2027–28 slabs/rates and retain non-advisory disclaimers. |
| R-05 | **Low** | Vercel Hobby Outbox Execution Window | Static Inspection (`vercel.json`, `outboxWorker.ts`) | `outbox-worker` runs every 15 minutes (`~2,880` runs/month vs `5,000` Hobby limit) with `maxDuration = 60` and sequential job processing. Long `GMAIL_SYNC` jobs could approach the 60s limit if batch sizes grow. | Monitor `/api/v1/jobs/outbox` execution latency logs before raising `batchSize` above `10`. |
| R-06 | **P2 (Condition)** | Live Encryption-Key Lineage | Database envelope-prefix audit; runtime decryption not performed | Prior DB inspection found 11/11 non-null sensitive values use `enc:v1:` and no plaintext values, but this does not establish which key encrypted historical ciphertexts. | Run an authorized, read-only decryption health check that never logs plaintext. Keep `ENCRYPTION_LEGACY_KEY` until all stored values are confirmed readable and re-encrypted. |
| R-07 | **Medium** | Python calculation-service production routing | Static Inspection only | The Vercel web deployment is Ready, but the Python service's deployed routing and runtime limits were not independently smoke-tested. | Verify the Python service routes and request limits in an authorized staging environment. |
