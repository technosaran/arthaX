import { isIP } from "node:net";
import { NextRequest } from "next/server";

function normalizeIpCandidate(raw: string): string | null {
  let candidate = raw.trim();
  if (!candidate) return null;

  // Strip bracketed IPv6 with port e.g. "[2001:db8::1]:12345"
  if (candidate.startsWith("[")) {
    const closeBracket = candidate.indexOf("]");
    if (closeBracket > 1) {
      candidate = candidate.slice(1, closeBracket);
    }
  } else if (/^\d{1,3}(?:\.\d{1,3}){3}:\d+$/.test(candidate)) {
    // Strip IPv4:port
    candidate = candidate.slice(0, candidate.lastIndexOf(":"));
  }

  return isIP(candidate) !== 0 ? candidate : null;
}

function isPrivateOrProxyIp(ip: string): boolean {
  const lower = ip.toLowerCase();
  const normalized = lower.startsWith("::ffff:") ? lower.slice(7) : lower;

  if (isIP(normalized) === 4) {
    const octets = normalized.split(".").map((part) => Number(part));
    if (octets.length !== 4 || octets.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
      return true;
    }
    const [a, b] = octets;
    if (a === 10 || a === 127 || a === 0) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 169 && b === 254) return true;
    if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT / proxy mesh
    return false;
  }

  if (normalized === "::1" || normalized === "::") return true;
  if (normalized.startsWith("fc") || normalized.startsWith("fd")) return true;
  if (normalized.startsWith("fe8") || normalized.startsWith("fe9") || normalized.startsWith("fea") || normalized.startsWith("feb")) {
    return true;
  }
  return false;
}

function pickRightmostClientIp(headerValue: string | null): string | null {
  if (!headerValue) return null;
  const ips = headerValue
    .split(",")
    .map((part) => normalizeIpCandidate(part))
    .filter((ip): ip is string => Boolean(ip));
  if (ips.length === 0) return null;

  // Walk right-to-left skipping trusted internal/private proxies to resist leftmost XFF spoofing.
  for (let i = ips.length - 1; i >= 0; i -= 1) {
    if (!isPrivateOrProxyIp(ips[i])) {
      return ips[i];
    }
  }
  return ips[ips.length - 1];
}

/**
 * Extracts a validated client IP for rate-limiting and security logging,
 * walking forwarded chains right-to-left to resist X-Forwarded-For spoofing.
 */
export function getClientIp(req?: Request | NextRequest | { headers: Headers }): string {
  if (!req) return "anonymous";

  const vercelIp = pickRightmostClientIp(req.headers.get("x-vercel-forwarded-for"));
  if (vercelIp) return vercelIp;

  const realIp = normalizeIpCandidate(req.headers.get("x-real-ip") || "");
  if (realIp) return realIp;

  const forwardedFor = pickRightmostClientIp(req.headers.get("x-forwarded-for"));
  if (forwardedFor) return forwardedFor;

  return "anonymous";
}
