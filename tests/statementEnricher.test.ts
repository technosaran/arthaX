import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import type { EnrichableTransaction } from "@/utils/statementEnricher";

type MockRedisStoreEntry = { value: unknown; ttlSeconds?: number; expiresAtMs?: number };

function createRedisMock() {
  const store = new Map<string, MockRedisStoreEntry>();
  let forceUnavailable = false;
  let serializeAsJsonString = false;

  const getCachedDataStrict = vi.fn(async (key: string) => {
    if (forceUnavailable) return { status: "unavailable" as const };
    const rec = store.get(key);
    if (!rec) return { status: "miss" as const };
    if (rec.expiresAtMs !== undefined && Date.now() >= rec.expiresAtMs) {
      store.delete(key);
      return { status: "miss" as const };
    }
    return { status: "hit" as const, data: rec.value };
  });

  const getCachedData = vi.fn(async (key: string) => {
    const res = await getCachedDataStrict(key);
    return res.status === "hit" ? res.data : null;
  });

  const setCachedData = vi.fn(async (key: string, value: unknown, ttlSeconds: number = 3600) => {
    if (forceUnavailable) return;
    const storedVal = serializeAsJsonString ? JSON.stringify(value) : structuredClone(value);
    store.set(key, {
      value: storedVal,
      ttlSeconds,
      expiresAtMs: Date.now() + ttlSeconds * 1000,
    });
  });

  return {
    store,
    setUnavailable: (flag: boolean) => {
      forceUnavailable = flag;
    },
    setSerializeAsJsonString: (flag: boolean) => {
      serializeAsJsonString = flag;
    },
    mockModule: {
      isRedisConfigured: true,
      getCachedDataStrict,
      getCachedData,
      setCachedData,
    },
  };
}

function geminiJsonResponse(
  items: Array<{ id: number; category: string; merchant_name?: string | null; confidence: number }>
) {
  return new Response(
    JSON.stringify({
      candidates: [
        {
          content: {
            parts: [{ text: JSON.stringify({ items }) }],
          },
        },
      ],
    }),
    { status: 200, headers: { "Content-Type": "application/json" } }
  );
}

describe("statementEnricher remediation regression suite", () => {
  beforeEach(() => {
    vi.resetModules();
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.doUnmock("@/utils/redis");
  });

  it("separates confirmed_p2p, confirmed_merchant, and unresolved into distinct cache states across L1 and Redis", async () => {
    const redisMock = createRedisMock();
    vi.doMock("@/utils/redis", () => redisMock.mockModule);

    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body || "{}"));
      if ("tools" in body) {
        // Tier 2 web search cannot resolve the obscure merchant
        return geminiJsonResponse([]);
      }
      // Tier 1 classifies merchant 0, confirms P2P 1, leaves merchant 2 unresolved
      return geminiJsonResponse([
        { id: 0, category: "Health & Medical", merchant_name: "Kaveri Biogenics", confidence: 0.88 },
        { id: 1, category: "Person-to-Person", merchant_name: null, confidence: 0.84 },
      ]);
    });
    vi.stubGlobal("fetch", fetchMock);

    const {
      enrichAmbiguousTransactions,
      clearEnrichmentCache,
      getEnrichmentCacheEntry,
      getRedisEnrichmentKey,
      buildDedupSignature,
      ENRICHMENT_CACHE_TTLS,
    } = await import("@/utils/statementEnricher");
    clearEnrichmentCache();

    const merchantTx: EnrichableTransaction = {
      direction: "DEBIT",
      amount: 650,
      original_narration: "UPI/P2M/111111111111/KAVERI BIOGENICS/kaveri@ybl",
      normalized_narration: "KAVERI BIOGENICS",
      counterparty_name: "KAVERI BIOGENICS",
      counterparty_identifier: "kaveri@ybl",
      counterparty_type: "UNKNOWN",
      category: "Other Expense",
      classification_confidence: 0.4,
    };
    const p2pTx: EnrichableTransaction = {
      direction: "DEBIT",
      amount: 3000,
      original_narration: "UPI/P2P/222222222222/ANAND KUMAR/anand@okicici",
      normalized_narration: "ANAND KUMAR",
      counterparty_name: "ANAND KUMAR",
      counterparty_identifier: "anand@okicici",
      counterparty_type: "INDIVIDUAL",
      category: "Person-to-Person",
      classification_confidence: 0.75,
    };
    const unresolvedMerchantTx: EnrichableTransaction = {
      direction: "DEBIT",
      amount: 1499,
      original_narration: "UPI/P2M/333333333333/RAZORPAY*NEXORA VENTURES PVT LTD",
      normalized_narration: "RAZORPAY*NEXORA VENTURES PVT LTD",
      counterparty_name: "RAZORPAY*NEXORA VENTURES PVT LTD",
      counterparty_identifier: "nexora@okbizaxis",
      counterparty_type: "UNKNOWN",
      category: "Other & Contingency",
      classification_confidence: 0.4,
    };

    const out = await enrichAmbiguousTransactions([merchantTx, p2pTx, unresolvedMerchantTx], {
      apiKey: "test-gemini-key",
    });

    // 1. Confirmed merchant
    expect(out[0].category).toBe("Health & Medical");
    expect(out[0].merchant_name).toBe("Kaveri Biogenics");
    expect(out[0].enrichment_status).toBe("confirmed_merchant");
    expect(out[0].needs_review).toBe(false);

    // 2. Confirmed P2P
    expect(out[1].category).toBe("Person-to-Person");
    expect(out[1].counterparty_type).toBe("INDIVIDUAL");
    expect(out[1].enrichment_status).toBe("confirmed_p2p");
    expect(out[1].classification_reason).toBe("AI_ENRICHMENT:CONFIRMED_P2P");

    // 3. Unresolved merchant must NEVER default to Person-to-Person
    expect(out[2].category).toBe("Other & Contingency");
    expect(out[2].category).not.toBe("Person-to-Person");
    expect(out[2].enrichment_status).toBe("unresolved");
    expect(out[2].needs_review).toBe(true);
    expect(out[2].classification_reason).toBe("AI_ENRICHMENT:UNRESOLVED");

    // Verify L1 cache states are strictly separated
    const l1Merchant = getEnrichmentCacheEntry(merchantTx);
    const l1P2p = getEnrichmentCacheEntry(p2pTx);
    const l1Unresolved = getEnrichmentCacheEntry(unresolvedMerchantTx);
    expect(l1Merchant?.status).toBe("confirmed_merchant");
    expect(l1Merchant?.category).toBe("Health & Medical");
    expect(l1P2p?.status).toBe("confirmed_p2p");
    expect(l1P2p?.category).toBe("Person-to-Person");
    expect(l1Unresolved?.status).toBe("unresolved");
    expect(l1Unresolved?.category).toBeNull();

    // Verify L2 Redis entries & distinct TTLs
    const redisUnresolved = redisMock.store.get(getRedisEnrichmentKey(buildDedupSignature(unresolvedMerchantTx)));
    const redisP2p = redisMock.store.get(getRedisEnrichmentKey(buildDedupSignature(p2pTx)));
    const redisMerchant = redisMock.store.get(getRedisEnrichmentKey(buildDedupSignature(merchantTx)));

    expect((redisUnresolved?.value as { status: string; category: unknown }).status).toBe("unresolved");
    expect((redisUnresolved?.value as { category: unknown }).category).toBeNull();
    expect(redisUnresolved?.ttlSeconds).toBe(ENRICHMENT_CACHE_TTLS.L2_UNRESOLVED_SECONDS);
    expect(redisP2p?.ttlSeconds).toBe(ENRICHMENT_CACHE_TTLS.L2_CONFIRMED_P2P_SECONDS);
    expect(redisMerchant?.ttlSeconds).toBe(ENRICHMENT_CACHE_TTLS.L2_CONFIRMED_MERCHANT_SECONDS);
    expect(redisUnresolved!.ttlSeconds!).toBeLessThan(redisP2p!.ttlSeconds!);
    expect(redisP2p!.ttlSeconds!).toBeLessThan(redisMerchant!.ttlSeconds!);

    // Repeat run within unresolved TTL hits L1 cache with zero Gemini calls
    const callCountBefore = fetchMock.mock.calls.length;
    const secondOut = await enrichAmbiguousTransactions([merchantTx, p2pTx, unresolvedMerchantTx], {
      apiKey: "test-gemini-key",
    });
    expect(fetchMock.mock.calls.length).toBe(callCountBefore);
    expect(secondOut[0].category).toBe("Health & Medical");
    expect(secondOut[1].category).toBe("Person-to-Person");
    expect(secondOut[2].category).toBe("Other & Contingency");
    expect(secondOut[2].enrichment_status).toBe("unresolved");
  });

  it("never classifies unresolved merchants as Person-to-Person even if AI returns P2P or low confidence", async () => {
    const redisMock = createRedisMock();
    vi.doMock("@/utils/redis", () => redisMock.mockModule);

    // Even if Gemini Tier 1 and Tier 2 erroneously return "Person-to-Person" for a merchant, guard must block it!
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body || "{}"));
      if ("tools" in body) {
        return geminiJsonResponse([
          { id: 0, category: "Person-to-Person", merchant_name: null, confidence: 0.91 },
        ]);
      }
      return geminiJsonResponse([
        { id: 0, category: "Person-to-Person", merchant_name: null, confidence: 0.95 },
        { id: 1, category: "Person-to-Person", merchant_name: null, confidence: 0.58 },
        { id: 2, category: "Person-to-Person", merchant_name: null, confidence: 0.89 },
      ]);
    });
    vi.stubGlobal("fetch", fetchMock);

    const { enrichAmbiguousTransactions, clearEnrichmentCache, getEnrichmentCacheEntry } = await import(
      "@/utils/statementEnricher"
    );
    clearEnrichmentCache();

    const merchantSignalTx: EnrichableTransaction = {
      direction: "DEBIT",
      amount: 999,
      original_narration: "UPI/P2M/444444444444/RAZORPAY*ORBITRON TRADERS",
      normalized_narration: "RAZORPAY*ORBITRON TRADERS",
      counterparty_name: "RAZORPAY*ORBITRON TRADERS",
      counterparty_identifier: "orbitron@okbizicici",
      counterparty_type: "MERCHANT",
      category: "Payment Gateway",
      classification_confidence: 0.4,
    };

    const ambiguousUnknownTx: EnrichableTransaction = {
      direction: "DEBIT",
      amount: 250,
      original_narration: "UPI/DR/555555555555/ALPHA BETA/ab@okaxis",
      normalized_narration: "ALPHA BETA",
      counterparty_name: "ALPHA BETA",
      counterparty_identifier: "ab@okaxis",
      counterparty_type: "UNKNOWN",
      category: "Other Expense",
      classification_confidence: 0.4,
    };

    // Previously mislabeled merchant row carrying Person-to-Person + strong merchant signals
    const mislabeledMerchantTx: EnrichableTransaction = {
      direction: "DEBIT",
      amount: 450,
      original_narration: "UPI/P2M/666666666666/PAYTMQR281005050101@paytm/KAVITHA ENTERPRISES",
      normalized_narration: "KAVITHA ENTERPRISES",
      counterparty_name: "KAVITHA ENTERPRISES",
      counterparty_identifier: "paytmqr281005050101@paytm",
      counterparty_type: "UNKNOWN",
      category: "Person-to-Person",
      classification_confidence: 0.72,
    };

    const res = await enrichAmbiguousTransactions(
      [merchantSignalTx, ambiguousUnknownTx, mislabeledMerchantTx],
      { apiKey: "test-gemini-key" }
    );

    expect(res[0].category).toBe("Payment Gateway");
    expect(res[0].enrichment_status).toBe("unresolved");
    expect(res[0].needs_review).toBe(true);
    expect(getEnrichmentCacheEntry(merchantSignalTx)?.status).toBe("unresolved");
    expect(getEnrichmentCacheEntry(merchantSignalTx)?.category).toBeNull();

    // Low-confidence AI P2P guess on unknown payee must stay Other Expense, not P2P
    expect(res[1].category).toBe("Other Expense");
    expect(res[1].enrichment_status).toBe("unresolved");
    expect(getEnrichmentCacheEntry(ambiguousUnknownTx)?.status).toBe("unresolved");

    // Mislabeled merchant must be reset from Person-to-Person back to needs-review Other & Contingency
    expect(res[2].category).toBe("Other & Contingency");
    expect(res[2].enrichment_status).toBe("unresolved");
    expect(res[2].needs_review).toBe(true);
  });

  it("maintains Redis and L1 in-memory cache parity across JSON serialization, miss, unavailable, and large batches", async () => {
    const redisMock = createRedisMock();
    redisMock.setSerializeAsJsonString(true);
    vi.doMock("@/utils/redis", () => redisMock.mockModule);

    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body || "{}"));
      if ("tools" in body) {
        return geminiJsonResponse([]);
      }
      const userPrompt = String(body?.contents?.[0]?.parts?.[0]?.text || "");
      const match = userPrompt.match(/<untrusted_data type="transactions">\s*([\s\S]*?)\s*<\/untrusted_data>/);
      const batch = match ? (JSON.parse(match[1]) as Array<{ id: number; narration: string }>) : [];
      return geminiJsonResponse(
        batch
          .filter((item) => item.narration.includes("KNOWN_BIZ"))
          .map((item) => ({
            id: item.id,
            category: "Shopping & Lifestyle",
            merchant_name: "Known Biz",
            confidence: 0.87,
          }))
      );
    });
    vi.stubGlobal("fetch", fetchMock);

    const { enrichAmbiguousTransactions, clearEnrichmentCache } = await import("@/utils/statementEnricher");
    clearEnrichmentCache();

    const knownTx: EnrichableTransaction = {
      direction: "DEBIT",
      amount: 799,
      original_narration: "UPI/P2M/123456/KNOWN_BIZ_1",
      normalized_narration: "KNOWN_BIZ_1",
      counterparty_name: "KNOWN_BIZ_1",
      counterparty_type: "UNKNOWN",
      category: "Other Expense",
      classification_confidence: 0.4,
    };
    const unknownTx: EnrichableTransaction = {
      direction: "DEBIT",
      amount: 399,
      original_narration: "UPI/P2M/123456/RAZORPAY*MYSTERY_CORP_99",
      normalized_narration: "RAZORPAY*MYSTERY_CORP_99",
      counterparty_name: "RAZORPAY*MYSTERY_CORP_99",
      counterparty_type: "UNKNOWN",
      category: "Other & Contingency",
      classification_confidence: 0.4,
    };

    // Populate L1 & Redis (Redis stores JSON strings)
    await enrichAmbiguousTransactions([knownTx, unknownTx], { apiKey: "test-gemini-key" });
    expect(redisMock.mockModule.setCachedData).toHaveBeenCalledTimes(2);

    // Clear L1 to simulate cold serverless isolate -> Redis must hydrate BOTH confirmed_merchant & unresolved!
    clearEnrichmentCache();
    fetchMock.mockClear();

    const fromRedis = await enrichAmbiguousTransactions([knownTx, unknownTx], { apiKey: "test-gemini-key" });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(fromRedis[0].category).toBe("Shopping & Lifestyle");
    expect(fromRedis[0].merchant_name).toBe("Known Biz");
    expect(fromRedis[0].enrichment_status).toBe("confirmed_merchant");
    expect(fromRedis[1].category).toBe("Other & Contingency");
    expect(fromRedis[1].enrichment_status).toBe("unresolved");

    // Simulate Redis unavailable -> falls back gracefully without crashing
    clearEnrichmentCache();
    redisMock.setUnavailable(true);
    const whileUnavailable = await enrichAmbiguousTransactions([knownTx], { apiKey: "test-gemini-key" });
    expect(whileUnavailable[0].category).toBe("Shopping & Lifestyle");
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // Verify Redis hydration works beyond 150 unique signatures (e.g., 160 signatures)
    redisMock.setUnavailable(false);
    clearEnrichmentCache();
    const bulkTxs: EnrichableTransaction[] = Array.from({ length: 160 }, (_, idx) => ({
      direction: "DEBIT",
      amount: 100 + idx,
      original_narration: `UPI/P2M/900000/KNOWN_BIZ_${idx}`,
      normalized_narration: `KNOWN_BIZ_${idx}`,
      counterparty_name: `KNOWN_BIZ_${idx}`,
      counterparty_type: "UNKNOWN",
      category: "Other Expense",
      classification_confidence: 0.4,
    }));
    await enrichAmbiguousTransactions(bulkTxs, { apiKey: "test-gemini-key" });
    clearEnrichmentCache();
    fetchMock.mockClear();

    const bulkFromRedis = await enrichAmbiguousTransactions(bulkTxs, { apiKey: "test-gemini-key" });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(bulkFromRedis[159].category).toBe("Shopping & Lifestyle");
  });

  it("expires unresolved cache entries much faster than confirmed entries and preserves Redis remaining TTL parity", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-16T10:00:00Z"));

    const redisMock = createRedisMock();
    vi.doMock("@/utils/redis", () => redisMock.mockModule);

    let searchResolved = false;
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body || "{}"));
      if ("tools" in body) {
        return searchResolved
          ? geminiJsonResponse([
              { id: 0, category: "Subscriptions & SaaS", merchant_name: "Linear App", confidence: 0.88 },
            ])
          : geminiJsonResponse([]);
      }
      return geminiJsonResponse([
        { id: 1, category: "Person-to-Person", merchant_name: null, confidence: 0.85 },
      ]);
    });
    vi.stubGlobal("fetch", fetchMock);

    const { enrichAmbiguousTransactions, clearEnrichmentCache, ENRICHMENT_CACHE_TTLS } = await import(
      "@/utils/statementEnricher"
    );
    clearEnrichmentCache();

    const merchantTx: EnrichableTransaction = {
      direction: "DEBIT",
      amount: 800,
      original_narration: "UPI/P2M/123456/RAZORPAY*LINEAR MATRIX",
      normalized_narration: "RAZORPAY*LINEAR MATRIX",
      counterparty_name: "RAZORPAY*LINEAR MATRIX",
      counterparty_type: "UNKNOWN",
      category: "Other & Contingency",
      classification_confidence: 0.4,
    };
    const p2pTx: EnrichableTransaction = {
      direction: "DEBIT",
      amount: 1000,
      original_narration: "UPI/P2P/654321/PRIYA NAIR/priya@okicici",
      normalized_narration: "PRIYA NAIR",
      counterparty_name: "PRIYA NAIR",
      counterparty_identifier: "priya@okicici",
      counterparty_type: "INDIVIDUAL",
      category: "Person-to-Person",
      classification_confidence: 0.75,
    };

    const first = await enrichAmbiguousTransactions([merchantTx, p2pTx], { apiKey: "test-gemini-key" });
    expect(first[0].enrichment_status).toBe("unresolved");
    expect(first[1].enrichment_status).toBe("confirmed_p2p");
    expect(fetchMock).toHaveBeenCalledTimes(2);

    // At +10 minutes (< 15m unresolved TTL), cold isolate reading Redis hydrates unresolved with remaining 5m TTL
    vi.advanceTimersByTime(10 * 60 * 1000);
    clearEnrichmentCache();
    fetchMock.mockClear();

    const atTenMin = await enrichAmbiguousTransactions([merchantTx, p2pTx], { apiKey: "test-gemini-key" });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(atTenMin[0].enrichment_status).toBe("unresolved");

    // Advance 6 more minutes (total 16m > 15m unresolved TTL, well under 6h/7d P2P TTL)
    // Now unresolved expires in BOTH L1 and Redis while confirmed_p2p remains cached!
    vi.advanceTimersByTime(6 * 60 * 1000);
    searchResolved = true;
    fetchMock.mockClear();

    expect(ENRICHMENT_CACHE_TTLS.L1_UNRESOLVED_MS).toBe(15 * 60 * 1000);
    const atSixteenMin = await enrichAmbiguousTransactions([merchantTx, p2pTx], { apiKey: "test-gemini-key" });
    expect(atSixteenMin[0].category).toBe("Subscriptions & SaaS");
    expect(atSixteenMin[0].merchant_name).toBe("Linear App");
    expect(atSixteenMin[0].enrichment_status).toBe("confirmed_merchant");
    // Only merchantTx was sent to Tier 1 + Tier 2; p2pTx stayed cached!
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(JSON.stringify(fetchMock.mock.calls)).not.toContain("PRIYA NAIR");
  });

  it("retries unresolved entries immediately when new evidence arrives (narration, VPA, context, web search, or forceRefresh)", async () => {
    const redisMock = createRedisMock();
    vi.doMock("@/utils/redis", () => redisMock.mockModule);

    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body || "{}"));
      const userPrompt = String(body?.contents?.[0]?.parts?.[0]?.text || "");
      const match = userPrompt.match(/<untrusted_data type="transactions">\s*([\s\S]*?)\s*<\/untrusted_data>/);
      const batch = match ? (JSON.parse(match[1]) as Array<Record<string, unknown>>) : [];
      const first = batch[0] || {};
      const blob = JSON.stringify(first);

      if ("tools" in body && blob.includes("QUARTZ VENTURES")) {
        return geminiJsonResponse([
          { id: 0, category: "Books & Courses", merchant_name: "Quartz Press", confidence: 0.87 },
        ]);
      }

      if (
        blob.includes("MEDICOS") ||
        blob.includes("med@okbizaxis") ||
        blob.includes("Diagnostic GST receipt")
      ) {
        return geminiJsonResponse([
          { id: 0, category: "Health & Medical", merchant_name: "Solstice MedPlus", confidence: 0.9 },
        ]);
      }
      return geminiJsonResponse([]);
    });
    vi.stubGlobal("fetch", fetchMock);

    const { enrichAmbiguousTransactions, clearEnrichmentCache } = await import("@/utils/statementEnricher");
    clearEnrichmentCache();

    const baseTx: EnrichableTransaction = {
      direction: "DEBIT",
      amount: 550,
      original_narration: "UPI/DR/111222333444/SOLSTICE X",
      normalized_narration: "SOLSTICE X",
      counterparty_name: "SOLSTICE X",
      counterparty_identifier: "",
      counterparty_type: "UNKNOWN",
      category: "Other Expense",
      classification_confidence: 0.4,
    };

    // 1. Initial call fails to resolve -> cached as unresolved
    const initial = await enrichAmbiguousTransactions([baseTx], { apiKey: "test-gemini-key" });
    expect(initial[0].enrichment_status).toBe("unresolved");
    expect(initial[0].category).toBe("Other Expense");
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // 2. Same evidence hits unresolved cache (0 calls)
    fetchMock.mockClear();
    await enrichAmbiguousTransactions([baseTx], { apiKey: "test-gemini-key" });
    expect(fetchMock).not.toHaveBeenCalled();

    // 3. New evidence: enrichment_evidence + counterparty_type="MERCHANT" bypasses unresolved cache even with same narration/VPA!
    const withContextEvidence = await enrichAmbiguousTransactions(
      [
        {
          ...baseTx,
          counterparty_type: "MERCHANT",
          enrichment_evidence: "Diagnostic GST receipt",
        },
      ],
      { apiKey: "test-gemini-key" }
    );
    expect(withContextEvidence[0].category).toBe("Health & Medical");
    expect(withContextEvidence[0].enrichment_status).toBe("confirmed_merchant");

    // 4. New evidence: updated original_narration even when normalized_narration stays identical
    const baseTxNarr: EnrichableTransaction = {
      ...baseTx,
      original_narration: "UPI/DR/444555666777/VERIDIAN X",
      normalized_narration: "VERIDIAN X",
      counterparty_name: "VERIDIAN X",
    };
    await enrichAmbiguousTransactions([baseTxNarr], { apiKey: "test-gemini-key" });
    const withUpdatedNarration = await enrichAmbiguousTransactions(
      [{ ...baseTxNarr, original_narration: "UPI/P2M/444555666777/VERIDIAN MEDICOS" }],
      { apiKey: "test-gemini-key" }
    );
    expect(withUpdatedNarration[0].category).toBe("Health & Medical");

    // 5. New evidence: updated UPI VPA triggers retry on separate unresolved entry
    const baseTx2: EnrichableTransaction = {
      ...baseTx,
      original_narration: "UPI/DR/777888999000/LUMINA HUB",
      normalized_narration: "LUMINA HUB",
      counterparty_name: "LUMINA HUB",
    };
    await enrichAmbiguousTransactions([baseTx2], { apiKey: "test-gemini-key" });
    const withVpa = await enrichAmbiguousTransactions(
      [{ ...baseTx2, counterparty_identifier: "med@okbizaxis" }],
      { apiKey: "test-gemini-key" }
    );
    expect(withVpa[0].category).toBe("Health & Medical");

    // 6. Web search disabled -> unresolved, then enabling web search automatically retries Tier 2 Search Grounding
    const webTx: EnrichableTransaction = {
      ...baseTx,
      original_narration: "UPI/P2M/123123456456/RAZORPAY*QUARTZ VENTURES",
      normalized_narration: "RAZORPAY*QUARTZ VENTURES",
      counterparty_name: "RAZORPAY*QUARTZ VENTURES",
    };
    const withoutSearch = await enrichAmbiguousTransactions([webTx], {
      apiKey: "test-gemini-key",
      enableWebSearch: false,
    });
    expect(withoutSearch[0].enrichment_status).toBe("unresolved");

    const withSearch = await enrichAmbiguousTransactions([webTx], {
      apiKey: "test-gemini-key",
      enableWebSearch: true,
    });
    expect(withSearch[0].category).toBe("Books & Courses");
    expect(withSearch[0].merchant_name).toBe("Quartz Press");
    expect(withSearch[0].enrichment_status).toBe("confirmed_merchant");

    // 7. Explicit retryUnresolved / retry_unresolved / forceRefresh bypasses unresolved cache
    const baseTx3: EnrichableTransaction = {
      ...baseTx,
      original_narration: "UPI/DR/888999000111/SUNRISE PLAZA",
      normalized_narration: "SUNRISE PLAZA",
      counterparty_name: "SUNRISE PLAZA",
    };
    await enrichAmbiguousTransactions([baseTx3], { apiKey: "test-gemini-key" });
    fetchMock.mockClear();

    await enrichAmbiguousTransactions([baseTx3], { apiKey: "test-gemini-key", retryUnresolved: true });
    expect(fetchMock).toHaveBeenCalledTimes(1);

    fetchMock.mockClear();
    await enrichAmbiguousTransactions([{ ...baseTx3, retry_unresolved: true }], { apiKey: "test-gemini-key" });
    expect(fetchMock).toHaveBeenCalledTimes(1);

    fetchMock.mockClear();
    await enrichAmbiguousTransactions([baseTx3], { apiKey: "test-gemini-key", forceRefresh: true });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("does not cache unresolved state on transient Gemini HTTP 500/network failures", async () => {
    const redisMock = createRedisMock();
    vi.doMock("@/utils/redis", () => redisMock.mockModule);

    let failGemini = true;
    const fetchMock = vi.fn(async () => {
      if (failGemini) {
        return new Response("Upstream Error", { status: 500 });
      }
      return geminiJsonResponse([
        { id: 0, category: "Food & Dining", merchant_name: "Brew Bros Bistro", confidence: 0.89 },
      ]);
    });
    vi.stubGlobal("fetch", fetchMock);

    const { enrichAmbiguousTransactions, clearEnrichmentCache, getEnrichmentCacheEntry } = await import(
      "@/utils/statementEnricher"
    );
    clearEnrichmentCache();

    const tx: EnrichableTransaction = {
      direction: "DEBIT",
      amount: 340,
      original_narration: "UPI/P2M/123123123123/BREW BROS",
      normalized_narration: "BREW BROS",
      counterparty_name: "BREW BROS",
      counterparty_type: "UNKNOWN",
      category: "Other Expense",
      classification_confidence: 0.4,
    };

    const failedOut = await enrichAmbiguousTransactions([tx], { apiKey: "test-gemini-key" });
    expect(failedOut[0].category).toBe("Other Expense");
    expect(failedOut[0].enrichment_status).toBe("unresolved");
    // Transient outage must NOT write an unresolved cache entry
    expect(getEnrichmentCacheEntry(tx)).toBeNull();
    expect(redisMock.store.size).toBe(0);

    // Immediate retry succeeds without waiting for any TTL
    failGemini = false;
    const recoveredOut = await enrichAmbiguousTransactions([tx], { apiKey: "test-gemini-key" });
    expect(recoveredOut[0].category).toBe("Food & Dining");
    expect(recoveredOut[0].merchant_name).toBe("Brew Bros Bistro");
    expect(recoveredOut[0].enrichment_status).toBe("confirmed_merchant");
  });

  it("safely converts legacy v1 UNRESOLVED_NEGATIVE_CACHE Redis entries without treating them as P2P", async () => {
    const redisMock = createRedisMock();
    vi.doMock("@/utils/redis", () => redisMock.mockModule);
    vi.stubGlobal("fetch", vi.fn(async () => geminiJsonResponse([])));

    const {
      enrichAmbiguousTransactions,
      clearEnrichmentCache,
      getRedisEnrichmentKey,
      buildDedupSignature,
    } = await import("@/utils/statementEnricher");
    clearEnrichmentCache();

    const tx: EnrichableTransaction = {
      direction: "DEBIT",
      amount: 500,
      original_narration: "UPI/P2M/909090909090/RAZORPAY*LEGACY VENDOR",
      normalized_narration: "RAZORPAY*LEGACY VENDOR",
      counterparty_name: "RAZORPAY*LEGACY VENDOR",
      counterparty_type: "UNKNOWN",
      category: "Other & Contingency",
      classification_confidence: 0.4,
    };

    const key = getRedisEnrichmentKey(buildDedupSignature(tx));
    redisMock.store.set(key, {
      value: {
        category: "Person-to-Person",
        merchant_name: null,
        confidence: 0.72,
        reason: "AI_ENRICHMENT:UNRESOLVED_NEGATIVE_CACHE",
      },
      ttlSeconds: 3600,
    });

    const out = await enrichAmbiguousTransactions([tx], { apiKey: "test-gemini-key" });
    expect(out[0].category).toBe("Other & Contingency");
    expect(out[0].category).not.toBe("Person-to-Person");
    expect(out[0].enrichment_status).toBe("unresolved");
  });
});
