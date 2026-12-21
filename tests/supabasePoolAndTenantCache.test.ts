import { afterEach, describe, expect, it, vi } from "vitest";
import { createPooledSupabaseFetch } from "@/utils/supabase/admin";

describe("Supabase Bounded Request Pool & Outage Hardening", () => {
  it("caps active requests at maxConcurrent across 50 simultaneous calls and releases every slot cleanly", async () => {
    let activeNow = 0;
    let maxObserved = 0;
    let completed = 0;

    const fakeFetch: typeof fetch = async () => {
      activeNow += 1;
      maxObserved = Math.max(maxObserved, activeNow);
      await new Promise((r) => setTimeout(r, 8));
      activeNow -= 1;
      completed += 1;
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    };

    const pool = createPooledSupabaseFetch({
      maxConcurrent: 4,
      maxQueued: 64,
      queueTimeoutMs: 5_000,
      retryDelayMs: 1,
      enableInTest: true,
      fetcher: fakeFetch,
    });

    const responses = await Promise.all(
      Array.from({ length: 50 }, (_, i) => pool.fetch(`https://example.supabase.co/rest/v1/t?i=${i}`, { method: "GET" }))
    );

    expect(completed).toBe(50);
    expect(responses.every((r) => r.status === 200)).toBe(true);
    expect(maxObserved).toBeLessThanOrEqual(4);
    expect(pool.getStats()).toEqual({
      active: 0,
      queued: 0,
      maxConcurrent: 4,
      maxQueued: 64,
      queueTimeoutMs: 5_000,
    });
  });

  it("rejects immediately when queued waiters exceed maxQueued without leaking slots", async () => {
    let releaseGate!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseGate = resolve;
    });

    const slowFetch: typeof fetch = async () => {
      await gate;
      return new Response("ok", { status: 200 });
    };

    const pool = createPooledSupabaseFetch({
      maxConcurrent: 1,
      maxQueued: 2,
      queueTimeoutMs: 2_000,
      retryDelayMs: 1,
      enableInTest: true,
      fetcher: slowFetch,
    });

    // 1 active + 2 queued = capacity full (3 in system)
    const p1 = pool.fetch("https://example.supabase.co/rest/v1/accounts", { method: "GET" });
    const p2 = pool.fetch("https://example.supabase.co/rest/v1/accounts", { method: "GET" });
    const p3 = pool.fetch("https://example.supabase.co/rest/v1/accounts", { method: "GET" });

    // 4th request must fail immediately with capacity error
    await expect(
      pool.fetch("https://example.supabase.co/rest/v1/accounts", { method: "GET" })
    ).rejects.toThrow(/queue overloaded/i);

    expect(pool.getStats().active).toBe(1);
    expect(pool.getStats().queued).toBe(2);

    releaseGate();
    await Promise.all([p1, p2, p3]);
    expect(pool.getStats().active).toBe(0);
    expect(pool.getStats().queued).toBe(0);
  });

  it("enforces queueTimeoutMs for stalled requests and cleans up aborted queued requests", async () => {
    let releaseFirst!: () => void;
    let firstCall = true;
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });

    const gateFetch: typeof fetch = async () => {
      if (firstCall) {
        firstCall = false;
        await firstGate;
      }
      return new Response("ok", { status: 200 });
    };

    const pool = createPooledSupabaseFetch({
      maxConcurrent: 1,
      maxQueued: 10,
      queueTimeoutMs: 40,
      retryDelayMs: 1,
      enableInTest: true,
      fetcher: gateFetch,
    });

    const activeReq = pool.fetch("https://example.supabase.co/rest/v1/accounts", { method: "GET" });

    const abortCtrl = new AbortController();
    const abortedReq = pool.fetch("https://example.supabase.co/rest/v1/accounts?aborted=1", {
      method: "GET",
      signal: abortCtrl.signal,
    });
    const timedOutReq = pool.fetch("https://example.supabase.co/rest/v1/accounts?timeout=1", {
      method: "GET",
    });

    abortCtrl.abort(new DOMException("Client cancelled request", "AbortError"));

    await expect(abortedReq).rejects.toThrow(/cancel|abort/i);
    await expect(timedOutReq).rejects.toThrow(/timed out/i);

    releaseFirst();
    const activeRes = await activeReq;
    expect(activeRes.status).toBe(200);
    expect(pool.getStats().active).toBe(0);
    expect(pool.getStats().queued).toBe(0);

    // Pool remains completely healthy after abort & queue timeout
    const followUp = await pool.fetch("https://example.supabase.co/rest/v1/accounts?ok=1", { method: "GET" });
    expect(followUp.status).toBe(200);
  });

  it("retries idempotent GET/HEAD once on transient connect timeout but NEVER retries POST mutations", async () => {
    let getCalls = 0;
    let postCalls = 0;

    const flakyFetch: typeof fetch = async (_input, init) => {
      const method = (init?.method || "GET").toUpperCase();
      if (method === "GET") {
        getCalls += 1;
        if (getCalls === 1) {
          const err = new Error("fetch failed") as Error & { cause?: { code?: string } };
          err.cause = { code: "UND_ERR_CONNECT_TIMEOUT" };
          throw err;
        }
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }
      postCalls += 1;
      const err = new Error("fetch failed") as Error & { cause?: { code?: string } };
      err.cause = { code: "UND_ERR_CONNECT_TIMEOUT" };
      throw err;
    };

    const pool = createPooledSupabaseFetch({
      maxConcurrent: 4,
      maxQueued: 16,
      queueTimeoutMs: 1_000,
      retryDelayMs: 1,
      enableInTest: true,
      fetcher: flakyFetch,
    });

    const getRes = await pool.fetch("https://example.supabase.co/rest/v1/accounts", { method: "GET" });
    expect(getRes.status).toBe(200);
    expect(getCalls).toBe(2);

    await expect(
      pool.fetch("https://example.supabase.co/rest/v1/accounts", { method: "POST", body: "{}" })
    ).rejects.toThrow("fetch failed");
    expect(postCalls).toBe(1);
    expect(pool.getStats().active).toBe(0);
  });
});

describe("Cross-Instance Tenant Cache Consistency & Single-RTT Verification", () => {
  afterEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
  });

  function setupSharedRedisMock(initialWriteReadOnly = false) {
    const sharedStore = new Map<string, unknown>();
    let readOnly = initialWriteReadOnly;
    let mgetCalls = 0;
    let getCalls = 0;
    let setCalls = 0;

    const redisClientMock = {
      get: vi.fn(async (key: string) => {
        getCalls += 1;
        return sharedStore.has(key) ? sharedStore.get(key) : null;
      }),
      set: vi.fn(async (key: string, val: unknown) => {
        if (readOnly) throw new Error("NOPERM");
        sharedStore.set(key, val);
        return "OK";
      }),
      incr: vi.fn(async (key: string) => {
        if (readOnly) throw new Error("NOPERM");
        const cur = Number(sharedStore.get(key) ?? 0);
        const next = cur + 1;
        sharedStore.set(key, next);
        return next;
      }),
      expire: vi.fn(async () => 1),
    };

    const mgetCachedDataMock = vi.fn(async (keys: string[]) => {
      mgetCalls += 1;
      return keys.map((k) =>
        sharedStore.has(k)
          ? { status: "hit" as const, data: sharedStore.get(k) }
          : { status: "miss" as const }
      );
    });

    const getCachedDataMock = vi.fn(async (key: string) => {
      getCalls += 1;
      return sharedStore.has(key) ? sharedStore.get(key) : null;
    });

    const setCachedDataMock = vi.fn(async (key: string, val: unknown) => {
      setCalls += 1;
      if (readOnly) return;
      sharedStore.set(key, val);
    });

    vi.doMock("@/utils/redis", () => ({
      redis: redisClientMock,
      isRedisConfigured: true,
      isRedisWriteReadOnly: () => readOnly,
      getCachedData: getCachedDataMock,
      mgetCachedData: mgetCachedDataMock,
      setCachedData: setCachedDataMock,
      getUserCacheKey: (userId: string | null | undefined, rest: string) => `arthax:cache:${userId || "anon"}:${rest}`,
    }));

    return {
      sharedStore,
      setReadOnly: (val: boolean) => {
        readOnly = val;
      },
      getStats: () => ({ mgetCalls, getCalls, setCalls }),
      resetCounters: () => {
        mgetCalls = 0;
        getCalls = 0;
        setCalls = 0;
      },
      mgetCachedDataMock,
      getCachedDataMock,
      setCachedDataMock,
    };
  }

  it("achieves 1 Redis RTT across v1, v2, and v5, enforces 0s cross-instance invalidation, and disables unvalidated L1", async () => {
    const mock = setupSharedRedisMock(false);
    const {
      getTenantVersionedCache,
      setTenantVersionedCache,
      clearAllL1CacheForTest,
    } = await import("@/utils/tenantCache");
    const { bumpUserCacheVersion } = await import("@/utils/coalesce");
    clearAllL1CacheForTest();

    // 1) Instance A misses at v1 (1 MGET RTT) and populates v1 envelope
    mock.resetCounters();
    const missA1 = await getTenantVersionedCache("tenant-1", "accounts", "list", { allowL1InTest: true });
    expect(missA1.hit).toBe(false);
    expect(missA1.version).toBe(1);
    expect(missA1.redisRoundTrips).toBe(1);
    expect(mock.getStats().mgetCalls).toBe(1);
    expect(mock.getStats().getCalls).toBe(0);

    setTenantVersionedCache(
      "tenant-1",
      "accounts",
      "list",
      missA1.version,
      missA1.cacheKey,
      { balance: 1000 },
      { allowL1InTest: true }
    );
    await new Promise((r) => setTimeout(r, 10));

    // 2) Instance B reads v1 in 1 Redis RTT (source="redis", never L1 even when allowL1InTest=true!)
    mock.resetCounters();
    const hitB1 = await getTenantVersionedCache<{ balance: number }>("tenant-1", "accounts", "list", {
      allowL1InTest: true,
    });
    expect(hitB1.hit).toBe(true);
    expect(hitB1.version).toBe(1);
    expect(hitB1.data).toEqual({ balance: 1000 });
    expect(hitB1.source).toBe("redis");
    expect(hitB1.redisRoundTrips).toBe(1);
    expect(mock.getStats().mgetCalls).toBe(1);
    expect(mock.getStats().getCalls).toBe(0);

    // 3) Bump version on Instance A (1 -> 2, then 2 -> 5); Instance B sees miss immediately (0s staleness) in 1 RTT
    await bumpUserCacheVersion("tenant-1", "accounts"); // sets ver=1 -> first incr from 0 sets 1
    await bumpUserCacheVersion("tenant-1", "accounts"); // sets ver=2
    mock.resetCounters();
    const missB2 = await getTenantVersionedCache("tenant-1", "accounts", "list", { allowL1InTest: true });
    expect(missB2.hit).toBe(false);
    expect(missB2.version).toBe(2);
    expect(missB2.redisRoundTrips).toBe(1);
    expect(mock.getStats().mgetCalls).toBe(1);
    expect(mock.getStats().getCalls).toBe(0);

    setTenantVersionedCache(
      "tenant-1",
      "accounts",
      "list",
      missB2.version,
      missB2.cacheKey,
      { balance: 2500 },
      { allowL1InTest: true }
    );
    await new Promise((r) => setTimeout(r, 10));

    // Verify hit at v2 is still 1 RTT (0 getCachedData calls)
    mock.resetCounters();
    const hitA2 = await getTenantVersionedCache<{ balance: number }>("tenant-1", "accounts", "list", {
      allowL1InTest: true,
    });
    expect(hitA2.hit).toBe(true);
    expect(hitA2.version).toBe(2);
    expect(hitA2.data).toEqual({ balance: 2500 });
    expect(hitA2.coalesceKey).toContain(":v2");
    expect(hitA2.redisRoundTrips).toBe(1);
    expect(mock.getStats().mgetCalls).toBe(1);
    expect(mock.getStats().getCalls).toBe(0);

    // Jump to v5 and confirm single-RTT hit at v5 too
    await bumpUserCacheVersion("tenant-1", "accounts"); // 3
    await bumpUserCacheVersion("tenant-1", "accounts"); // 4
    await bumpUserCacheVersion("tenant-1", "accounts"); // 5

    mock.resetCounters();
    const missV5 = await getTenantVersionedCache("tenant-1", "accounts", "list", { allowL1InTest: true });
    expect(missV5.hit).toBe(false);
    expect(missV5.version).toBe(5);
    expect(missV5.redisRoundTrips).toBe(1);

    setTenantVersionedCache("tenant-1", "accounts", "list", 5, missV5.cacheKey, { balance: 9999 });
    await new Promise((r) => setTimeout(r, 10));

    mock.resetCounters();
    const hitV5 = await getTenantVersionedCache<{ balance: number }>("tenant-1", "accounts", "list", {
      allowL1InTest: true,
    });
    expect(hitV5.hit).toBe(true);
    expect(hitV5.version).toBe(5);
    expect(hitV5.data).toEqual({ balance: 9999 });
    expect(hitV5.redisRoundTrips).toBe(1);
    expect(mock.getStats().mgetCalls).toBe(1);
    expect(mock.getStats().getCalls).toBe(0);

    // 4) Strict multi-tenant isolation: tenant-2 must miss and never see tenant-1's envelope
    const tenant2Lookup = await getTenantVersionedCache("tenant-2", "accounts", "list", {
      allowL1InTest: true,
    });
    expect(tenant2Lookup.hit).toBe(false);
    expect(tenant2Lookup.cacheKey).not.toBe(hitV5.cacheKey);
  });

  it("degrades gracefully when Redis MGET throws during an outage", async () => {
    const mock = setupSharedRedisMock(false);
    mock.mgetCachedDataMock.mockRejectedValue(new Error("ECONNRESET Redis unavailable"));

    const { getTenantVersionedCache, clearAllL1CacheForTest } = await import("@/utils/tenantCache");
    clearAllL1CacheForTest();

    const lookup = await getTenantVersionedCache("tenant-outage", "analytics", "summary");
    expect(lookup.hit).toBe(false);
    expect(lookup.data).toBeNull();
    expect(lookup.source).toBe("miss");
    expect(lookup.version).toBe(1);
  });
});
