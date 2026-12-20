import { sanitizeMetadata, scrubSensitiveString } from "@/utils/logger";

const SENSITIVE_HEADER_NAMES = new Set([
  "authorization",
  "cookie",
  "set-cookie",
  "x-api-key",
  "x-cron-secret",
  "x-internal-key",
  "x-internal-service-key",
  "x-delegation-signature",
  "x-hub-signature-256",
  "x-telegram-bot-api-secret-token",
  "x-forwarded-for",
  "x-real-ip",
]);

function scrubHeaders(headers: unknown): unknown {
  if (!headers || typeof headers !== "object") return headers;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(headers as Record<string, unknown>)) {
    if (SENSITIVE_HEADER_NAMES.has(k.toLowerCase())) {
      out[k] = "[REDACTED]";
    } else {
      out[k] = typeof v === "string" ? scrubSensitiveString(v) : sanitizeMetadata(v);
    }
  }
  return out;
}

/**
 * Shared Sentry beforeSend scrubber for Next.js server, edge, and browser runtimes.
 * Strips authentication headers, cookies, user PII (email/IP/username), PANs, JWTs,
 * and sensitive financial payload fields before events leave the runtime.
 */
export function scrubSentryEvent<T extends object>(event: T): T {
  if (!event || typeof event !== "object") return event;
  const rec = event as Record<string, unknown>;

  if (typeof rec.message === "string") {
    rec.message = scrubSensitiveString(rec.message);
  }

  if (rec.user && typeof rec.user === "object") {
    const cleanUser: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(rec.user as Record<string, unknown>)) {
      const low = k.toLowerCase();
      if (low === "email" || low === "ip_address" || low === "username" || low === "phone") {
        continue;
      }
      cleanUser[k] = sanitizeMetadata(v);
    }
    rec.user = cleanUser;
  }

  if (rec.request && typeof rec.request === "object") {
    const reqObj = { ...(rec.request as Record<string, unknown>) };
    if ("cookies" in reqObj) reqObj.cookies = "[REDACTED]";
    if ("headers" in reqObj) reqObj.headers = scrubHeaders(reqObj.headers);
    if ("data" in reqObj) reqObj.data = sanitizeMetadata(reqObj.data);
    if ("query_string" in reqObj) reqObj.query_string = sanitizeMetadata(reqObj.query_string);
    if (typeof reqObj.url === "string") reqObj.url = scrubSensitiveString(reqObj.url);
    rec.request = reqObj;
  }

  if (rec.extra && typeof rec.extra === "object") {
    rec.extra = sanitizeMetadata(rec.extra);
  }

  if (rec.contexts && typeof rec.contexts === "object") {
    rec.contexts = sanitizeMetadata(rec.contexts);
  }

  if (rec.tags && typeof rec.tags === "object") {
    rec.tags = sanitizeMetadata(rec.tags);
  }

  if (Array.isArray(rec.breadcrumbs)) {
    rec.breadcrumbs = rec.breadcrumbs.map((b) => sanitizeMetadata(b));
  }

  if (
    rec.exception &&
    typeof rec.exception === "object" &&
    Array.isArray((rec.exception as { values?: unknown[] }).values)
  ) {
    const exObj = { ...(rec.exception as Record<string, unknown>) };
    exObj.values = (rec.exception as { values: Array<Record<string, unknown>> }).values.map((val) => {
      if (!val || typeof val !== "object") return val;
      const copy = { ...val };
      if (typeof copy.value === "string") {
        copy.value = scrubSensitiveString(copy.value);
      }
      return copy;
    });
    rec.exception = exObj;
  }

  return event;
}
