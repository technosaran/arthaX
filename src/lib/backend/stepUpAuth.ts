import crypto from "crypto";
import { createClient, type User } from "@supabase/supabase-js";
import { NextRequest, NextResponse } from "next/server";
import type { AuthResult } from "@/utils/auth";
import { constantTimeCompare, isPlaceholderSecret, isProductionOrPreviewEnv } from "@/utils/crypto";
import { getClientIp } from "@/lib/backend/requestIp";
import { logger } from "@/utils/logger";
import { supabaseAdmin } from "@/utils/supabase/admin";
import type { Json } from "@/types/database.types";

export const STEP_UP_COOKIE_NAME = "arthax_stepup";
export const STEP_UP_TTL_SECONDS = 10 * 60; // 10 minutes
export const MAX_RECENT_AUTH_SECONDS = 15 * 60; // 15 minutes

const DEV_FALLBACK_STEPUP_SECRET = "arthax-dev-stepup-secret-local-only-32chars!";

interface StepUpPayload {
  v: 1;
  sub: string;
  sid: string;
  iat: number;
  exp: number;
  method: string;
}

export interface StepUpVerificationResult {
  valid: boolean;
  expiresAt: string | null;
  method: string | null;
}

function getStepUpSigningSecret(): string {
  const dedicated = process.env.STEP_UP_TOKEN_SECRET?.trim();
  const oauthFallback = process.env.OAUTH_STATE_SECRET?.trim();
  const masterFallback = process.env.ENCRYPTION_MASTER_KEY?.trim();

  for (const candidate of [dedicated, oauthFallback, masterFallback]) {
    if (candidate && candidate.length >= 16 && (!isProductionOrPreviewEnv() || !isPlaceholderSecret(candidate))) {
      return candidate;
    }
  }

  if (isProductionOrPreviewEnv()) {
    throw new Error("CRITICAL: Step-up signing secret is missing or invalid in production/preview environment.");
  }
  return DEV_FALLBACK_STEPUP_SECRET;
}

function signPayload(payloadB64: string, secret: string): string {
  return crypto.createHmac("sha256", secret).update(payloadB64).digest("base64url");
}

function readCookieFromRequest(req: NextRequest, name: string): string | null {
  try {
    const cookieVal = req.cookies?.get?.(name)?.value;
    if (cookieVal) return cookieVal;
  } catch {
    // Fallback to raw Cookie header parsing
  }

  const rawCookie = req.headers.get("cookie");
  if (!rawCookie) return null;
  const parts = rawCookie.split(";");
  for (const part of parts) {
    const eqIdx = part.indexOf("=");
    if (eqIdx <= 0) continue;
    const key = part.slice(0, eqIdx).trim();
    if (key === name) {
      return decodeURIComponent(part.slice(eqIdx + 1).trim());
    }
  }
  return null;
}

export function issueStepUpCookieValue(params: {
  userId: string;
  sessionId?: string | null;
  method: string;
  nowSeconds?: number;
}): { value: string; expiresAt: string } {
  const nowSec = params.nowSeconds ?? Math.floor(Date.now() / 1000);
  const expSec = nowSec + STEP_UP_TTL_SECONDS;
  const payload: StepUpPayload = {
    v: 1,
    sub: params.userId,
    sid: params.sessionId?.trim() || "no_sid",
    iat: nowSec,
    exp: expSec,
    method: params.method,
  };
  const payloadB64 = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
  const sig = signPayload(payloadB64, getStepUpSigningSecret());
  return {
    value: `v1.${payloadB64}.${sig}`,
    expiresAt: new Date(expSec * 1000).toISOString(),
  };
}

export function verifyStepUpCookie(
  req: NextRequest,
  userId: string | null | undefined,
  sessionId?: string | null
): StepUpVerificationResult {
  if (!userId) {
    return { valid: false, expiresAt: null, method: null };
  }
  const token = readCookieFromRequest(req, STEP_UP_COOKIE_NAME);
  if (!token) {
    return { valid: false, expiresAt: null, method: null };
  }

  const parts = token.split(".");
  if (parts.length !== 3 || parts[0] !== "v1") {
    return { valid: false, expiresAt: null, method: null };
  }

  let secret: string;
  try {
    secret = getStepUpSigningSecret();
  } catch {
    return { valid: false, expiresAt: null, method: null };
  }

  const [, payloadB64, sigB64] = parts;
  const expectedSig = signPayload(payloadB64, secret);
  if (!constantTimeCompare(sigB64, expectedSig)) {
    return { valid: false, expiresAt: null, method: null };
  }

  try {
    const parsed = JSON.parse(Buffer.from(payloadB64, "base64url").toString("utf8")) as Partial<StepUpPayload>;
    if (
      parsed.v !== 1 ||
      typeof parsed.sub !== "string" ||
      parsed.sub !== userId ||
      typeof parsed.exp !== "number" ||
      !Number.isFinite(parsed.exp)
    ) {
      return { valid: false, expiresAt: null, method: null };
    }

    const nowSec = Math.floor(Date.now() / 1000);
    if (parsed.exp <= nowSec) {
      return { valid: false, expiresAt: null, method: null };
    }

    const normalizedSid = sessionId?.trim();
    if (normalizedSid && parsed.sid && parsed.sid !== "no_sid" && parsed.sid !== normalizedSid) {
      return { valid: false, expiresAt: null, method: null };
    }

    return {
      valid: true,
      expiresAt: new Date(parsed.exp * 1000).toISOString(),
      method: typeof parsed.method === "string" ? parsed.method : "password",
    };
  } catch {
    return { valid: false, expiresAt: null, method: null };
  }
}

export function setStepUpCookie(res: NextResponse, value: string): NextResponse {
  res.cookies.set(STEP_UP_COOKIE_NAME, value, {
    httpOnly: true,
    secure: isProductionOrPreviewEnv(),
    sameSite: "lax",
    path: "/",
    maxAge: STEP_UP_TTL_SECONDS,
  });
  return res;
}

export function clearStepUpCookie(res: NextResponse): NextResponse {
  res.cookies.set(STEP_UP_COOKIE_NAME, "", {
    httpOnly: true,
    secure: isProductionOrPreviewEnv(),
    sameSite: "lax",
    path: "/",
    maxAge: 0,
  });
  return res;
}

export function hasRecentSessionAuth(authTime: number | undefined, lastSignInAt?: string | null): boolean {
  let resolvedAuthTime = authTime;
  if (resolvedAuthTime === undefined && lastSignInAt) {
    const parsed = Date.parse(lastSignInAt);
    if (Number.isFinite(parsed)) {
      resolvedAuthTime = Math.floor(parsed / 1000);
    }
  }
  if (resolvedAuthTime === undefined) return false;
  return Math.floor(Date.now() / 1000) - resolvedAuthTime <= MAX_RECENT_AUTH_SECONDS;
}

export async function resolveAuthoritativeLastSignInAt(
  userId: string | null | undefined,
  user?: User | null
): Promise<string | null> {
  if (user?.last_sign_in_at) {
    return user.last_sign_in_at;
  }
  if (!userId) return null;
  try {
    const adminAuth = supabaseAdmin.auth as {
      admin?: {
        getUserById?: (id: string) => Promise<{ data?: { user?: { last_sign_in_at?: string | null } | null } | null }>;
      };
    };
    if (typeof adminAuth?.admin?.getUserById === "function") {
      const res = await adminAuth.admin.getUserById(userId);
      return res?.data?.user?.last_sign_in_at ?? null;
    }
  } catch {
    // Non-fatal fallback
  }
  return null;
}

export async function evaluateStepUpStatus(
  req: NextRequest,
  auth: Pick<AuthResult, "user" | "userId" | "authTime" | "sessionId" | "aal">
): Promise<{
  verified: boolean;
  via: "cookie" | "recent_sign_in" | "none";
  expiresAt: string | null;
  lastSignInAt: string | null;
}> {
  const cookieRes = verifyStepUpCookie(req, auth.userId, auth.sessionId);
  if (cookieRes.valid) {
    return {
      verified: true,
      via: "cookie",
      expiresAt: cookieRes.expiresAt,
      lastSignInAt: auth.user?.last_sign_in_at ?? null,
    };
  }

  const lastSignInAt = await resolveAuthoritativeLastSignInAt(auth.userId, auth.user);
  if (hasRecentSessionAuth(auth.authTime, lastSignInAt)) {
    const baseSec =
      auth.authTime ??
      (lastSignInAt && Number.isFinite(Date.parse(lastSignInAt))
        ? Math.floor(Date.parse(lastSignInAt) / 1000)
        : undefined);
    return {
      verified: true,
      via: "recent_sign_in",
      expiresAt: baseSec ? new Date((baseSec + MAX_RECENT_AUTH_SECONDS) * 1000).toISOString() : null,
      lastSignInAt,
    };
  }

  return {
    verified: false,
    via: "none",
    expiresAt: null,
    lastSignInAt,
  };
}

export async function verifyPasswordCredential(email: string | undefined, password: string): Promise<boolean> {
  const cleanEmail = (email || "").trim();
  if (!cleanEmail || !password) return false;
  const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const supabaseKey =
    process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY ||
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
  if (!supabaseUrl || !supabaseKey) return false;
  try {
    const client = createClient(supabaseUrl, supabaseKey, {
      auth: { persistSession: false, autoRefreshToken: false },
    });
    const { data, error } = await client.auth.signInWithPassword({ email: cleanEmail, password });
    return Boolean(!error && data?.user);
  } catch {
    return false;
  }
}

export async function recordSecurityEvent(params: {
  userId: string;
  eventType: string;
  severity?: "INFO" | "LOW" | "MEDIUM" | "HIGH" | "CRITICAL";
  req?: NextRequest;
  metadata?: Record<string, unknown>;
}): Promise<void> {
  try {
    const fromFn = (supabaseAdmin as unknown as { from?: unknown }).from;
    if (typeof fromFn !== "function") return;
    const rawUa = params.req?.headers.get("user-agent")?.trim() || null;
    const { error } = await supabaseAdmin.from("security_events").insert({
      user_id: params.userId,
      event_type: params.eventType,
      severity: params.severity || "INFO",
      ip_address: params.req ? getClientIp(params.req) : null,
      user_agent: rawUa ? rawUa.slice(0, 512) : null,
      metadata: (params.metadata || {}) as Json,
    });
    if (error) {
      logger.warn("Failed to persist security event", "SecurityAudit", {
        eventType: params.eventType,
        userId: params.userId,
      });
    }
  } catch (err) {
    logger.warn("Security event logging threw unexpected error", "SecurityAudit", {
      eventType: params.eventType,
      error: err instanceof Error ? err.message : String(err),
    });
  }
}
