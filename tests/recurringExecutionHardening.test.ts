import { describe, it, expect, vi, beforeEach } from "vitest";

describe("Recurring Rule Atomic Execution & Schema Mapping Suite", () => {
  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
  });

  it("maps PostgreSQL recurring_rules columns (transaction_type, from_account_id, to_account_id) correctly for income, expense, and transfer", async () => {
    const rpcMock = vi.fn().mockResolvedValue({ data: { executed: true, already_executed: false }, error: null });

    vi.doMock("@/utils/supabase/admin", () => ({
      supabaseAdmin: {
        from: vi.fn().mockImplementation((table: string) => {
          if (table === "recurring_rules") {
            return {
              select: vi.fn().mockReturnValue({
                eq: vi.fn().mockReturnValue({
                  lte: vi.fn().mockResolvedValue({
                    data: [
                      {
                        id: "r-exp",
                        user_id: "u1",
                        title: "Rent",
                        transaction_type: "expense",
                        amount: 15000,
                        category: "Housing",
                        frequency: "monthly",
                        from_account_id: "acc-bank-1",
                        to_account_id: null,
                        next_run_date: "2026-11-01",
                        is_active: true,
                      },
                      {
                        id: "r-inc",
                        user_id: "u1",
                        title: "Salary",
                        transaction_type: "income",
                        amount: 90000,
                        category: "Salary",
                        frequency: "monthly",
                        from_account_id: null,
                        to_account_id: "acc-bank-2",
                        next_run_date: "2026-11-01",
                        is_active: true,
                      },
                      {
                        id: "r-tr",
                        user_id: "u1",
                        title: "SIP Sweep",
                        transaction_type: "transfer",
                        amount: 10000,
                        category: "Transfer",
                        frequency: "monthly",
                        from_account_id: "acc-bank-1",
                        to_account_id: "acc-inv-3",
                        next_run_date: "2026-11-01",
                        is_active: true,
                      },
                    ],
                    error: null,
                  }),
                }),
              }),
            };
          }
          return { insert: vi.fn().mockResolvedValue({ error: null }) };
        }),
        rpc: rpcMock,
      },
    }));

    vi.doMock("@/utils/rateLimit", () => ({
      checkAndSetIdempotency: vi.fn().mockResolvedValue(true),
      releaseIdempotency: vi.fn().mockResolvedValue(undefined),
    }));

    vi.doMock("@/lib/backend/cacheInvalidation", () => ({
      invalidateUserCaches: vi.fn().mockResolvedValue(undefined),
    }));

    const { runRecurringJobs } = await import("@/utils/recurringJobs");
    const summary = await runRecurringJobs();

    expect(summary.success).toBe(true);
    expect(summary.processed).toBe(3);

    expect(rpcMock).toHaveBeenNthCalledWith(1, "fn_execute_recurring_rule_atomic", {
      p_recurring_rule_id: "r-exp",
      p_user_id: "u1",
      p_scheduled_date: "2026-11-01",
      p_tags: ["recurring", "automated"],
    });
    expect(rpcMock).toHaveBeenNthCalledWith(2, "fn_execute_recurring_rule_atomic", {
      p_recurring_rule_id: "r-inc",
      p_user_id: "u1",
      p_scheduled_date: "2026-11-01",
      p_tags: ["recurring", "automated"],
    });
    expect(rpcMock).toHaveBeenNthCalledWith(3, "fn_execute_recurring_rule_atomic", {
      p_recurring_rule_id: "r-tr",
      p_user_id: "u1",
      p_scheduled_date: "2026-11-01",
      p_tags: ["recurring", "automated"],
    });
    // Ensure caller never supplies financial or schedule override params
    for (const [, payload] of rpcMock.mock.calls) {
      expect(payload).not.toHaveProperty("p_amount");
      expect(payload).not.toHaveProperty("p_flow_type");
      expect(payload).not.toHaveProperty("p_account_id");
      expect(payload).not.toHaveProperty("p_to_account_id");
      expect(payload).not.toHaveProperty("p_next_run_date");
    }
  });

  it("relies on database occurrence uniqueness under concurrent/replayed calls, handles deactivated rules, and releases lock on failure for retry", async () => {
    const dbExecutedKeys = new Set<string>();
    const ledgerEntries: Array<{ ruleId: string; scheduledDate: unknown; amount: unknown }> = [];
    const activeRules = new Set<string>(["r-concurrent", "r-fail-then-retry"]);
    let failAccountUpdate = true;

    const rpcMock = vi.fn().mockImplementation(async (_fn: string, params: Record<string, unknown>) => {
      const ruleId = String(params.p_recurring_rule_id || "");
      if (!activeRules.has(ruleId)) {
        return { data: { executed: false, already_executed: false, reason: "RULE_NOT_ACTIVE_OR_MISSING" }, error: null };
      }
      if (ruleId === "r-fail-then-retry" && failAccountUpdate) {
        return { data: null, error: { message: "Account unauthorized or lock failure" } };
      }
      const uniqueKey = `${ruleId}:${params.p_scheduled_date}`;
      if (dbExecutedKeys.has(uniqueKey)) {
        return { data: { executed: false, already_executed: true }, error: null };
      }
      dbExecutedKeys.add(uniqueKey);
      ledgerEntries.push({ ruleId, scheduledDate: params.p_scheduled_date, amount: params.p_amount });
      return { data: { executed: true, already_executed: false }, error: null };
    });

    const releaseMock = vi.fn().mockResolvedValue(undefined);

    vi.doMock("@/utils/supabase/admin", () => ({
      supabaseAdmin: {
        from: vi.fn().mockImplementation((table: string) => {
          if (table === "recurring_rules") {
            return {
              select: vi.fn().mockReturnValue({
                eq: vi.fn().mockReturnValue({
                  lte: vi.fn().mockResolvedValue({
                    data: [
                      { id: "r-concurrent", user_id: "u1", title: "Internet", transaction_type: "expense", amount: 999, category: "Utilities", frequency: "monthly", from_account_id: "a1", next_run_date: "2026-11-01", is_active: true },
                      { id: "r-deactivated", user_id: "u1", title: "Old Gym", transaction_type: "expense", amount: 2000, category: "Fitness", frequency: "monthly", from_account_id: "a1", next_run_date: "2026-11-01", is_active: false },
                      { id: "r-fail-then-retry", user_id: "u1", title: "SIP", transaction_type: "expense", amount: 5000, category: "Investments", frequency: "monthly", from_account_id: "a99", next_run_date: "2026-11-01", is_active: true },
                    ],
                    error: null,
                  }),
                }),
              }),
            };
          }
          return { insert: vi.fn().mockResolvedValue({ error: null }) };
        }),
        rpc: rpcMock,
      },
    }));

    // Simulate expired/unlocked Redis key so DB unique constraint is actually tested!
    vi.doMock("@/utils/rateLimit", () => ({
      checkAndSetIdempotency: vi.fn().mockResolvedValue(true),
      releaseIdempotency: releaseMock,
    }));

    vi.doMock("@/lib/backend/cacheInvalidation", () => ({
      invalidateUserCaches: vi.fn().mockResolvedValue(undefined),
    }));

    const { runRecurringJobs } = await import("@/utils/recurringJobs");

    // Concurrent invocation A & B race for the exact same due date
    const [resA, resB] = await Promise.all([runRecurringJobs(), runRecurringJobs()]);

    // Exactly ONE ledger row inserted for r-concurrent despite Redis allowing both!
    expect(ledgerEntries.filter((e) => e.ruleId === "r-concurrent")).toHaveLength(1);
    expect(resA.processed + resB.processed).toBe(1);
    expect(resA.skippedIdempotent! + resB.skippedIdempotent!).toBeGreaterThanOrEqual(1);
    // Lock MUST be released both for RPC errors (r-fail-then-retry) AND executed===false (r-deactivated),
    // while retained for executed===true / already_executed===true (r-concurrent)!
    expect(releaseMock).toHaveBeenCalledWith("recurring_rule_exec:r-deactivated:2026-11-01");
    expect(releaseMock).toHaveBeenCalledWith("recurring_rule_exec:r-fail-then-retry:2026-11-01");
    expect(releaseMock).not.toHaveBeenCalledWith("recurring_rule_exec:r-concurrent:2026-11-01");

    // Now heal the account failure and retry: failsafe succeeds cleanly on retry without duplicating r-concurrent!
    failAccountUpdate = false;
    const retryRes = await runRecurringJobs();
    expect(retryRes.processed).toBe(1);
    expect(ledgerEntries.filter((e) => e.ruleId === "r-concurrent")).toHaveLength(1);
    expect(ledgerEntries.filter((e) => e.ruleId === "r-fail-then-retry")).toHaveLength(1);
    expect(ledgerEntries.filter((e) => e.ruleId === "r-deactivated")).toHaveLength(0);
  });

  it("computes daily, weekly, biweekly, monthly, quarterly, half-yearly, yearly, month-end, and leap-year schedules accurately", async () => {
    const { computeNextRunDate } = await import("@/utils/recurringJobs");

    expect(computeNextRunDate("2026-11-29", "daily")).toBe("2026-11-30");
    expect(computeNextRunDate("2026-11-29", "weekly")).toBe("2026-12-06");
    expect(computeNextRunDate("2026-11-29", "biweekly")).toBe("2026-12-13");
    expect(computeNextRunDate("2026-11-29", "fortnightly")).toBe("2026-12-13");
    expect(computeNextRunDate("2026-11-15", "monthly")).toBe("2026-12-15");
    expect(computeNextRunDate("2026-11-15", "quarterly")).toBe("2027-02-15");
    expect(computeNextRunDate("2026-11-15", "half-yearly")).toBe("2027-05-15");
    expect(computeNextRunDate("2026-11-15", "semi-annual")).toBe("2027-05-15");
    expect(computeNextRunDate("2026-11-15", "yearly")).toBe("2027-11-15");

    // Month-end & leap-year boundaries
    expect(computeNextRunDate("2024-01-31", "monthly")).toBe("2024-02-29");
    expect(computeNextRunDate("2025-01-31", "monthly")).toBe("2025-02-28");
    expect(computeNextRunDate("2024-02-29", "yearly")).toBe("2025-02-28");
    expect(computeNextRunDate("2026-03-31", "monthly")).toBe("2026-04-30");
  });

  it("enforces strict IST due-date boundaries (today/yesterday allowed, tomorrow/future rejected) and hardens SQL migration grants & overloads", async () => {
    const fs = await import("fs");
    const path = await import("path");
    const migrationSql = fs
      .readFileSync(
        path.join(process.cwd(), "supabase/migrations/20261130000005_strict_recurring_due_date_and_grants.sql"),
        "utf-8"
      )
      .replace(/\r\n/g, "\n");

    // Must drop all historical vulnerable overloads and keep ONLY 4-arg signature without p_next_run_date
    expect(migrationSql).toContain("DROP FUNCTION IF EXISTS public.fn_execute_recurring_rule_atomic(\n  uuid, text, date, date, text, text, numeric, text, text, uuid, text, text[], uuid\n);");
    expect(migrationSql).toContain("DROP FUNCTION IF EXISTS public.fn_execute_recurring_rule_atomic(\n  uuid, text, date, date, text[]\n);");
    expect(migrationSql).not.toMatch(/p_next_run_date\s+date/i);

    // Must enforce strict due-date boundary (never v_ist_today + 1)
    expect(migrationSql).toContain("IF v_effective_scheduled > v_ist_today THEN");
    expect(migrationSql).not.toMatch(/v_effective_scheduled\s*>\s*\(?\s*v_ist_today\s*\+\s*1/i);

    // Must lock accounts in deterministic UUID order, verify caller role / auth.uid(), and restrict grants
    expect(migrationSql).toContain("IF v_caller_role <> 'service_role' AND (auth.uid() IS NULL OR auth.uid()::text <> p_user_id)");
    expect(migrationSql).toContain("IF v_from_acc_id < v_to_acc_id THEN");
    expect(migrationSql).toContain("REVOKE ALL ON FUNCTION public.fn_execute_recurring_rule_atomic(uuid, text, date, text[]) FROM PUBLIC;");
    expect(migrationSql).toContain("REVOKE ALL ON FUNCTION public.fn_execute_recurring_rule_atomic(uuid, text, date, text[]) FROM anon;");
    expect(migrationSql).toContain("GRANT EXECUTE ON FUNCTION public.fn_execute_recurring_rule_atomic(uuid, text, date, text[]) TO authenticated, service_role;");

    // Verify runRecurringJobs passes ONLY today/yesterday rules and releases lock if RPC returns RULE_NOT_YET_DUE
    const { getLocalDateString } = await import("@/utils/monthUtils");
    const istToday = getLocalDateString(new Date(), "Asia/Kolkata");
    const dt = new Date(`${istToday}T00:00:00Z`);
    const yesterday = new Date(dt.getTime() - 86400000).toISOString().slice(0, 10);
    const tomorrow = new Date(dt.getTime() + 86400000).toISOString().slice(0, 10);
    const nextWeek = new Date(dt.getTime() + 7 * 86400000).toISOString().slice(0, 10);

    const releaseMock = vi.fn().mockResolvedValue(undefined);
    const rpcMock = vi.fn().mockImplementation(async (_fn: string, params: { p_scheduled_date: string }) => {
      if (params.p_scheduled_date > istToday) {
        return { data: { executed: false, already_executed: false, reason: "RULE_NOT_YET_DUE" }, error: null };
      }
      return { data: { executed: true, already_executed: false }, error: null };
    });

    vi.doMock("@/utils/supabase/admin", () => ({
      supabaseAdmin: {
        from: vi.fn().mockImplementation((table: string) => {
          if (table === "recurring_rules") {
            return {
              select: vi.fn().mockReturnValue({
                eq: vi.fn().mockReturnValue({
                  lte: vi.fn().mockResolvedValue({
                    data: [
                      { id: "r-today", user_id: "u1", title: "Today", transaction_type: "expense", amount: 100, category: "Food", frequency: "daily", next_run_date: istToday, is_active: true },
                      { id: "r-yesterday", user_id: "u1", title: "Catchup", transaction_type: "expense", amount: 200, category: "Food", frequency: "daily", next_run_date: yesterday, is_active: true },
                      { id: "r-tomorrow", user_id: "u1", title: "Tomorrow", transaction_type: "expense", amount: 300, category: "Food", frequency: "daily", next_run_date: tomorrow, is_active: true },
                      { id: "r-future", user_id: "u1", title: "Future", transaction_type: "expense", amount: 400, category: "Food", frequency: "daily", next_run_date: nextWeek, is_active: true },
                    ],
                    error: null,
                  }),
                }),
              }),
            };
          }
          return { insert: vi.fn().mockResolvedValue({ error: null }) };
        }),
        rpc: rpcMock,
      },
    }));

    vi.doMock("@/utils/rateLimit", () => ({
      checkAndSetIdempotency: vi.fn().mockResolvedValue(true),
      releaseIdempotency: releaseMock,
    }));
    vi.doMock("@/lib/backend/cacheInvalidation", () => ({
      invalidateUserCaches: vi.fn().mockResolvedValue(undefined),
    }));

    const { runRecurringJobs } = await import("@/utils/recurringJobs");
    const res = await runRecurringJobs();

    expect(res.processed).toBe(2); // today + yesterday ONLY
    expect(res.errors).toHaveLength(2); // tomorrow + future rejected
    expect(releaseMock).toHaveBeenCalledWith(`recurring_rule_exec:r-tomorrow:${tomorrow}`);
    expect(releaseMock).toHaveBeenCalledWith(`recurring_rule_exec:r-future:${nextWeek}`);
    expect(releaseMock).not.toHaveBeenCalledWith(`recurring_rule_exec:r-today:${istToday}`);
    expect(releaseMock).not.toHaveBeenCalledWith(`recurring_rule_exec:r-yesterday:${yesterday}`);
  });

  it("surfaces catchupPendingRules when RPC signals catchup_remaining and enforces provenance/schedule SQL hardening in migration 000008", async () => {
    const fs = await import("fs");
    const path = await import("path");
    const migSql = fs.readFileSync(
      path.join(process.cwd(), "supabase/migrations/20261130000008_harden_mf_provenance_and_catchup_status.sql"),
      "utf8"
    );
    expect(migSql).not.toMatch(/p_next_run_date/i);
    expect(migSql).toMatch(/v_effective_scheduled\s*>\s*v_ist_today/i);
    expect(migSql).toMatch(/trg_guard_mf_provenance/i);
    expect(migSql).toMatch(/catchup_remaining/i);

    const istToday = new Date(Date.now() + 5.5 * 3600000).toISOString().slice(0, 10);
    vi.doMock("@/utils/supabase/admin", () => ({
      supabaseAdmin: {
        from: vi.fn().mockImplementation((table: string) => {
          if (table === "recurring_rules") {
            return {
              select: vi.fn().mockReturnValue({
                eq: vi.fn().mockReturnValue({
                  lte: vi.fn().mockResolvedValue({
                    data: [
                      { id: "r-catchup", user_id: "u1", title: "Old Daily", transaction_type: "expense", amount: 50, category: "Food", frequency: "daily", next_run_date: "2024-01-01", is_active: true },
                    ],
                    error: null,
                  }),
                }),
              }),
            };
          }
          return { insert: vi.fn().mockResolvedValue({ error: null }) };
        }),
        rpc: vi.fn().mockResolvedValue({
          data: { executed: true, already_executed: false, catchup_remaining: true, next_run_date: istToday },
          error: null,
        }),
      },
    }));
    vi.doMock("@/utils/rateLimit", () => ({
      checkAndSetIdempotency: vi.fn().mockResolvedValue(true),
      releaseIdempotency: vi.fn().mockResolvedValue(undefined),
    }));
    vi.doMock("@/lib/backend/cacheInvalidation", () => ({
      invalidateUserCaches: vi.fn().mockResolvedValue(undefined),
    }));

    const { runRecurringJobs } = await import("@/utils/recurringJobs");
    const res = await runRecurringJobs({ maxOccurrencesPerRule: 1 });
    expect(res.processed).toBe(1);
    expect(res.catchupPendingRules).toEqual(["r-catchup"]);
  });

  it("executes resumable catch-up batches for 1, 10, 400, 401, and 1,000 overdue occurrences with unique per-occurrence keys", async () => {
    const fs = await import("fs");
    const path = await import("path");
    const mig0009 = fs.readFileSync(
      path.join(process.cwd(), "supabase/migrations/20261130000009_fix_recurring_catchup_and_provenance_audit.sql"),
      "utf8"
    );
    expect(mig0009).toContain("v_effective_next := v_effective_scheduled + 1;");
    expect(mig0009).not.toMatch(/EXIT WHEN .* 400/i);

    const { getLocalDateString } = await import("@/utils/monthUtils");
    const istToday = getLocalDateString(new Date(), "Asia/Kolkata");
    const todayMs = Date.parse(`${istToday}T00:00:00Z`);
    const daysAgoIso = (n: number) => new Date(todayMs - n * 86400000).toISOString().slice(0, 10);

    for (const overdueCount of [1, 10, 400, 401, 1000]) {
      vi.resetModules();
      let ruleNextRun = daysAgoIso(overdueCount - 1);
      const executedDates = new Set<string>();
      const claimedKeys = new Set<string>();
      let balance = 100000;

      vi.doMock("@/utils/supabase/admin", () => ({
        supabaseAdmin: {
          from: vi.fn().mockImplementation((table: string) => {
            if (table === "recurring_rules") {
              return {
                select: vi.fn().mockReturnValue({
                  eq: vi.fn().mockReturnValue({
                    lte: vi.fn().mockImplementation(async () => ({
                      data:
                        ruleNextRun <= istToday
                          ? [
                              {
                                id: `rule-${overdueCount}`,
                                user_id: "u1",
                                title: "Daily SIP",
                                transaction_type: "expense",
                                amount: 10,
                                category: "Invest",
                                frequency: "daily",
                                next_run_date: ruleNextRun,
                                is_active: true,
                              },
                            ]
                          : [],
                      error: null,
                    })),
                  }),
                }),
              };
            }
            return { insert: vi.fn().mockResolvedValue({ error: null }) };
          }),
          rpc: vi.fn().mockImplementation(async (_fn: string, params: { p_scheduled_date: string }) => {
            if (params.p_scheduled_date !== ruleNextRun) {
              return { data: null, error: { message: "Scheduled date mismatch" } };
            }
            const nextMs = Date.parse(`${ruleNextRun}T00:00:00Z`) + 86400000;
            const nextIso = new Date(nextMs).toISOString().slice(0, 10);
            if (executedDates.has(ruleNextRun)) {
              ruleNextRun = nextIso;
              return {
                data: {
                  executed: false,
                  already_executed: true,
                  next_run_date: nextIso,
                  catchup_remaining: nextIso <= istToday,
                },
                error: null,
              };
            }
            executedDates.add(ruleNextRun);
            balance -= 10;
            ruleNextRun = nextIso;
            return {
              data: {
                executed: true,
                already_executed: false,
                next_run_date: nextIso,
                catchup_remaining: nextIso <= istToday,
              },
              error: null,
            };
          }),
        },
      }));

      vi.doMock("@/utils/rateLimit", () => ({
        checkAndSetIdempotency: vi.fn().mockImplementation(async (k: string) => {
          if (claimedKeys.has(k)) return false;
          claimedKeys.add(k);
          return true;
        }),
        releaseIdempotency: vi.fn().mockResolvedValue(undefined),
      }));

      vi.doMock("@/lib/backend/cacheInvalidation", () => ({
        invalidateUserCaches: vi.fn().mockResolvedValue(undefined),
      }));

      const { runRecurringJobs } = await import("@/utils/recurringJobs");
      let total = 0;
      for (let i = 0; i < 5; i++) {
        const res = await runRecurringJobs({ maxOccurrencesPerRule: 400 });
        total += res.processed;
        if (!res.catchupPendingRules?.length) break;
      }

      expect(total).toBe(overdueCount);
      expect(executedDates.size).toBe(overdueCount);
      expect(claimedKeys.size).toBe(overdueCount);
      expect(balance).toBe(100000 - overdueCount * 10);
      expect(ruleNextRun > istToday).toBe(true);
    }
  });
});
