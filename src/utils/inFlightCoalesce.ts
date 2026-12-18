const inFlightCoalesce = new Map<string, Promise<unknown>>();

/**
 * Coalesces concurrent misses for the same cache key within a serverless isolate
 * so cold-start bursts execute at most one upstream fetch/compute operation.
 */
export function coalesceInFlight<T>(key: string, factory: () => Promise<T>): Promise<T> {
  const existing = inFlightCoalesce.get(key) as Promise<T> | undefined;
  if (existing) {
    return existing;
  }
  const promise = Promise.resolve()
    .then(factory)
    .finally(() => {
      if (inFlightCoalesce.get(key) === promise) {
        inFlightCoalesce.delete(key);
      }
    });
  inFlightCoalesce.set(key, promise);
  return promise;
}
