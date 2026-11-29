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
    const ledgerEntries: any[] = [];
    const activeRules = new Set<string>(["r-concurrent", "r-fail-then-retry"]);
    let failAccountUpdate = true;

    const rpcMock = vi.fn().mockImplementation(async (_fn: string, params: any) => {
      const ruleId = params.p_recurring_rule_id;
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
});
