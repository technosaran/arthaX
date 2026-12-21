import * as redisModule from "@/utils/redis";

function safeReadRedisExport<T>(key: string): T | undefined {
  try {
    return (redisModule as unknown as Record<string, T | undefined>)[key];
  } catch {
    return undefined;
  }
}

export function getSafeRedisStrictBridge() {
  const client = safeReadRedisExport<unknown>("redis") ?? null;
  const configured = Boolean(safeReadRedisExport<boolean>("isRedisConfigured"));
  const setCachedData = safeReadRedisExport<<T>(k: string, v: T, ttl?: number) => Promise<void>>("setCachedData");
  const setCachedDataStrict = safeReadRedisExport<
    <T>(k: string, v: T, ttl?: number, timeoutMs?: number) => Promise<void>
  >("setCachedDataStrict");
  const invalidateCachedData = safeReadRedisExport<(keys: string | string[]) => Promise<void>>(
    "invalidateCachedData"
  );
  const delCachedDataStrict = safeReadRedisExport<(keys: string | string[], timeoutMs?: number) => Promise<number>>(
    "delCachedDataStrict"
  );

  return {
    redisClient: client,
    configured,
    setCachedData: typeof setCachedData === "function" ? setCachedData : null,
    setCachedDataStrict: typeof setCachedDataStrict === "function" ? setCachedDataStrict : null,
    invalidateCachedData: typeof invalidateCachedData === "function" ? invalidateCachedData : null,
    delCachedDataStrict: typeof delCachedDataStrict === "function" ? delCachedDataStrict : null,
  };
}
