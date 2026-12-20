import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import fs from "fs";
import path from "path";
import { NextRequest } from "next/server";

const rootDir = path.resolve(__dirname, "..");

describe("Production Hardening 2027 Regression Suite", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    vi.resetModules();
  });

  afterEach(() => {
    vi.doUnmock("@/utils/redis");
    vi.doUnmock("@/utils/coalesce");
    vi.doUnmock("@/utils/auth");
    vi.doUnmock("@/utils/rateLimit");
    vi.doUnmock("@/lib/backend/accountCreditMeta");
    vi.doUnmock("@/utils/supabase/admin");
    vi.doUnmock("@/utils/cronExecution");
    vi.doUnmock("@/utils/outboxWorker");
    vi.doUnmock("@/lib/backend/durableTelemetry");
  });

  it("scrubSentryEvent strips auth headers, cookies, user PII, JWTs, Bearer tokens, and PANs", async () => {
    const { scrubSentryEvent } = await import("@/utils/sentryScrub");

    const dirty = {
      message: "Auth failed for Bearer secret_abc_123 PAN ABCDE1234F",
      user: {
        id: "user-123",
        email: "investor@example.com",
        ip_address: "203.0.113.10",
        username: "investor",
      },
      request: {
        url: "https://arthax.vercel.app/api/v1/accounts?token=my_secret_tok",
        cookies: { sb_access: "raw-cookie" },
        headers: {
          authorization: "Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjMifQ.sig",
          cookie: "session=xyz",
          "x-cron-secret": "cron-top-secret",
          "x-api-key": "shortcut-secret",
          "content-type": "application/json",
        },
        data: {
          password: "hunter2",
          pan: "ABCDE1234F",
          safeField: "accounts",
        },
      },
      extra: {
        refresh_token: "rt_999",
        route: "/api/v1/accounts",
      },
      exception: {
        values: [
          {
            type: "Error",
            value: "Failed JWT eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJ1IjoiMSJ9.abcdef",
          },
        ],
      },
    };

    const scrubbed = scrubSentryEvent(dirty);

    expect(scrubbed.message).toContain("Bearer [REDACTED]");
    expect(scrubbed.message).toContain("[REDACTED_PAN]");
    expect(scrubbed.message).not.toContain("secret_abc_123");
    expect(scrubbed.message).not.toContain("ABCDE1234F");

    expect(scrubbed.user).toEqual({ id: "user-123" });
    expect((scrubbed.request as Record<string, unknown>).cookies).toBe("[REDACTED]");

    const headers = (scrubbed.request as { headers: Record<string, unknown> }).headers;
    expect(headers.authorization).toBe("[REDACTED]");
    expect(headers.cookie).toBe("[REDACTED]");
    expect(headers["x-cron-secret"]).toBe("[REDACTED]");
    expect(headers["x-api-key"]).toBe("[REDACTED]");
    expect(headers["content-type"]).toBe("application/json");

    const data = (scrubbed.request as { data: Record<string, unknown> }).data;
    expect(data.password).toBe("[REDACTED]");
    expect(data.pan).toBe("[REDACTED]");
    expect(data.safeField).toBe("accounts");

    expect((scrubbed.extra as Record<string, unknown>).refresh_token).toBe("[REDACTED]");
    expect((scrubbed.extra as Record<string, unknown>).route).toBe("/api/v1/accounts");

    const exVal = ((scrubbed.exception as { values: Array<{ value: string }> }).values[0]).value;
    expect(exVal).toContain("[REDACTED_JWT]");
    expect(exVal).not.toContain("eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9");
  });

  it("configures beforeSend: scrubSentryEvent across Next.js Sentry server, edge, and client configs", () => {
    for (const rel of [
      "src/sentry.server.config.ts",
      "src/sentry.edge.config.ts",
      "src/instrumentation-client.ts",
    ]) {
      const content = fs.readFileSync(path.join(rootDir, rel), "utf8");
      expect(content, rel).toContain("beforeSend: scrubSentryEvent");
      expect(content, rel).not.toContain("sendDefaultPii: true");
    }
  });

  it("deduplicates Redis version bumps across overlapping investment/tax invalidation targets", async () => {
    const bumpMock = vi.fn().mockResolvedValue(2);
    const invalidateMock = vi.fn().mockResolvedValue(undefined);

    vi.doMock("@/utils/redis", () => ({
      CACHE_KEYS: {
        PORTFOLIO: "portfolio",
        STOCKS: "stocks",
        MUTUAL_FUNDS: "mutual_funds",
        BONDS: "bonds",
        BULLION: "bullion",
        BULLION_RATES: "bullion_rates",
        ACCOUNTS: "accounts",
        EXPENSES: "expenses",
        INCOME: "income",
        LEDGER: "ledger",
        BUDGETS: "budgets",
        GOALS: "goals",
        TRANSFERS: "transfers",
        FAMILY_MEMBERS: "family_members",
      },
      getUserCacheKey: (userId: string, key: string) => `arthax:cache:${userId}:${key}`,
      invalidateCachedData: invalidateMock,
    }));
    vi.doMock("@/utils/coalesce", () => ({
      bumpUserCacheVersion: bumpMock,
    }));

    const { invalidateUserCaches } = await import("@/lib/backend/cacheInvalidation");

    await invalidateUserCaches("user-1", [
      "PORTFOLIO",
      "STOCKS",
      "MUTUAL_FUNDS",
      "BONDS",
      "BULLION",
      "CRYPTO",
      "TAX",
    ]);

    expect(invalidateMock).toHaveBeenCalledTimes(1);
    const taxCalls = bumpMock.mock.calls.filter((c) => c[1] === "tax");
    expect(taxCalls).toHaveLength(1);
  });

  it("tracks Redis command budget projections and warning thresholds in telemetry snapshot without Redis I/O", async () => {
    const {
      resetOperationalTelemetryForTests,
      recordRedisCommandTelemetry,
      getOperationalTelemetrySnapshot,
    } = await import("@/utils/telemetry");

    resetOperationalTelemetryForTests();
    expect(getOperationalTelemetrySnapshot().redisBudget).toEqual(
      expect.objectContaining({
        commandsTotal: 0,
        monthlyFreeTierLimit: 500_000,
        projectedMonthlyCommands: 0,
        status: "ok",
      })
    );

    recordRedisCommandTelemetry("get", 10);
    const after = getOperationalTelemetrySnapshot().redisBudget;
    expect(after.commandsTotal).toBe(10);
    expect(after.byOperation.get).toBe(10);
    expect(["warning", "critical"]).toContain(after.status);

    resetOperationalTelemetryForTests();
  });

  it("skips getUserAccountCreditMetaMap Redis fallback GET when accounts table already returns credit_limit column", async () => {
    const creditMetaSpy = vi.fn().mockResolvedValue({});

    vi.doMock("@/utils/auth", () => ({
      getAuthenticatedUser: vi.fn().mockResolvedValue({
        user: { id: "user-acc-1", email: "u@example.com" },
        userId: "user-acc-1",
        error: null,
      }),
    }));
    vi.doMock("@/utils/rateLimit", () => ({
      rateLimit: vi.fn().mockResolvedValue({ success: true, limit: 60, remaining: 59, reset: 0 }),
    }));
    vi.doMock("@/lib/backend/accountCreditMeta", async () => {
      const actual = await vi.importActual<typeof import("@/lib/backend/accountCreditMeta")>(
        "@/lib/backend/accountCreditMeta"
      );
      return {
        ...actual,
        getUserAccountCreditMetaMap: creditMetaSpy,
      };
    });
    vi.doMock("@/utils/redis", () => ({
      CACHE_KEYS: { ACCOUNTS: "accounts" },
      isRedisConfigured: false,
      getUserCacheKey: (u: string, k: string) => `${u}:${k}`,
      getCachedData: vi.fn().mockResolvedValue(null),
      setCachedData: vi.fn().mockResolvedValue(undefined),
      coalesceInFlight: async (_k: string, fn: () => Promise<unknown>) => fn(),
    }));
    vi.doMock("@/utils/supabase/admin", () => ({
      supabaseAdmin: {
        from: () => ({
          select: () => ({
            eq: () => ({
              order: async () => ({
                data: [
                  {
                    id: "acc-1",
                    user_id: "user-acc-1",
                    name: "HDFC Savings",
                    type: "bank",
                    balance: 50000,
                    credit_limit: null,
                    billing_cycle_day: null,
                    payment_due_day: null,
                    reward_points: null,
                  },
                ],
                error: null,
              }),
            }),
          }),
        }),
      },
    }));

    const { GET } = await import("@/app/api/v1/accounts/route");
    const req = new NextRequest("http://localhost:3000/api/v1/accounts");
    const res = await GET(req);

    expect(res.status).toBe(200);
    expect(creditMetaSpy).not.toHaveBeenCalled();
  });

  it("outbox cron skips durable Redis telemetry write when idle", async () => {
    const emitTelemetrySpy = vi.fn().mockResolvedValue(undefined);
    const pingKeepaliveSpy = vi.fn().mockResolvedValue({
      attempted: true,
      skipped: false,
      healthy: true,
      status: "healthy",
    });

    vi.doMock("@/utils/cronExecution", () => ({
      verifyCronRequestAuth: () => null,
      claimCronExecution: vi.fn().mockResolvedValue({
        claimed: true,
        jobName: "outbox-worker",
        slot: "slot-1",
        dedupKey: "dedup-1",
        attemptCount: 1,
      }),
      finishCronExecution: vi.fn().mockResolvedValue(undefined),
      buildSkippedCronResponse: vi.fn(),
      pingRenderKeepaliveIfDue: pingKeepaliveSpy,
    }));
    vi.doMock("@/utils/outboxWorker", () => ({
      processOutboxBatch: vi.fn().mockResolvedValue({
        success: true,
        status: "idle",
        workerId: "w-1",
        correlationId: "c-1",
        recovered: 0,
        claimed: 0,
        completed: 0,
        failed: 0,
        errors: [],
      }),
    }));
    vi.doMock("@/lib/backend/durableTelemetry", () => ({
      emitDurableWorkerBatchTelemetry: emitTelemetrySpy,
    }));

    const { GET } = await import("@/app/api/v1/jobs/outbox/route");
    const req = new NextRequest("http://localhost:3000/api/v1/jobs/outbox");
    const res = await GET(req);

    expect(res.status).toBe(200);
    expect(emitTelemetrySpy).not.toHaveBeenCalled();
    expect(pingKeepaliveSpy).toHaveBeenCalledTimes(1);
  });

  it("statementEnricher uses batched mgetCachedData and setCachedDataBatch instead of N+1 Redis calls when available", async () => {
    const mgetSpy = vi.fn().mockResolvedValue([
      { status: "miss" },
      { status: "miss" },
    ]);
    const batchSetSpy = vi.fn().mockResolvedValue(undefined);
    const getStrictSpy = vi.fn();
    const singleSetSpy = vi.fn();

    vi.doMock("@/utils/redis", () => ({
      isRedisConfigured: true,
      mgetCachedData: mgetSpy,
      setCachedDataBatch: batchSetSpy,
      getCachedDataStrict: getStrictSpy,
      setCachedData: singleSetSpy,
    }));

    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        new Response(
          JSON.stringify({
            candidates: [
              {
                content: {
                  parts: [
                    {
                      text: JSON.stringify({
                        items: [
                          { id: 0, category: "Health & Medical", merchant_name: "Apollo Clinic", confidence: 0.9 },
                          { id: 1, category: "Food & Dining", merchant_name: "Truffles Cafe", confidence: 0.88 },
                        ],
                      }),
                    },
                  ],
                },
              },
            ],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        )
      )
    );

    const { enrichAmbiguousTransactions, clearEnrichmentCache } = await import("@/utils/statementEnricher");
    clearEnrichmentCache();

    await enrichAmbiguousTransactions(
      [
        {
          direction: "DEBIT",
          amount: 500,
          original_narration: "UPI/P2M/101/BATCH_MED_1",
          normalized_narration: "BATCH_MED_1",
          counterparty_name: "BATCH_MED_1",
          counterparty_type: "UNKNOWN",
          category: "Other Expense",
          classification_confidence: 0.4,
        },
        {
          direction: "DEBIT",
          amount: 350,
          original_narration: "UPI/P2M/102/BATCH_CAFE_2",
          normalized_narration: "BATCH_CAFE_2",
          counterparty_name: "BATCH_CAFE_2",
          counterparty_type: "UNKNOWN",
          category: "Other Expense",
          classification_confidence: 0.4,
        },
      ],
      { apiKey: "test-gemini-key" }
    );

    expect(mgetSpy).toHaveBeenCalledTimes(1);
    expect(batchSetSpy).toHaveBeenCalledTimes(1);
    expect(batchSetSpy.mock.calls[0][0]).toHaveLength(2);
    expect(getStrictSpy).not.toHaveBeenCalled();
    expect(singleSetSpy).not.toHaveBeenCalled();
    vi.unstubAllGlobals();
  });
});
