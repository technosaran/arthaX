import { NextRequest } from "next/server";

/**
 * Resolves the client IP address for rate-limiting, preferring proxy-supplied
 * `x-real-ip` before `x-forwarded-for` to mitigate leftmost XFF spoofing.
 */
export function getClientIp(req?: Request | NextRequest | { headers: Headers }): string {
  if (!req) return "anonymous";
  const realIp = req.headers.get("x-real-ip")?.trim();
  if (realIp) return realIp;
  const forwardedFor = req.headers.get("x-forwarded-for")?.split(",")[0]?.trim();
  if (forwardedFor) return forwardedFor;
  return "anonymous";
}
