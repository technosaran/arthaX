/**
 * Shared client-side API response helpers.
 * Prevents unguarded `res.json()` crashes on non-JSON 502/504 responses and
 * avoids `"[object Object]"` errors when endpoints return structured `{ error: { code, message } }`.
 */

export async function readJsonSafe<T = Record<string, unknown>>(res: Response): Promise<T | null> {
  try {
    return (await res.json()) as T;
  } catch {
    return null;
  }
}

export function extractApiErrorMessage(payload: unknown, fallback: string): string {
  if (!payload || typeof payload !== "object") {
    return fallback;
  }
  const obj = payload as Record<string, unknown>;
  const err = obj.error;
  if (typeof err === "string" && err.trim()) {
    return err.trim();
  }
  if (err && typeof err === "object") {
    const msg = (err as Record<string, unknown>).message;
    if (typeof msg === "string" && msg.trim()) {
      return msg.trim();
    }
  }
  if (typeof obj.message === "string" && obj.message.trim()) {
    return obj.message.trim();
  }
  if (typeof obj.detail === "string" && obj.detail.trim()) {
    return obj.detail.trim();
  }
  return fallback;
}
