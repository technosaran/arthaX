import { createApiRoute } from "@/lib/backend/routeHandler";
import { evaluateStepUpStatus, MAX_RECENT_AUTH_SECONDS, STEP_UP_TTL_SECONDS } from "@/lib/backend/stepUpAuth";
import { apiSuccess } from "@/utils/apiResponse";
import { supabaseAdmin } from "@/utils/supabase/admin";
import { isMissingRelationError } from "@/utils/supabaseErrors";

export const GET = createApiRoute({
  auth: "required",
  rateLimit: { limit: 60, windowSeconds: 60, keyPrefix: "security_status" },
  handler: async ({ req, user, userId, authTime, sessionId, aal }) => {
    const stepUp = await evaluateStepUpStatus(req, { user, userId, authTime, sessionId, aal });

    let factors: Array<{
      id: string;
      factorType: string;
      friendlyName: string | null;
      status: string;
    }> = [];
    try {
      const adminMfa = (
        supabaseAdmin.auth as {
          admin?: {
            mfa?: {
              listFactors?: (params: { userId: string }) => Promise<{
                data?: {
                  factors?: Array<{
                    id: string;
                    factor_type?: string;
                    friendly_name?: string | null;
                    status?: string;
                  }>;
                } | null;
              }>;
            };
          };
        }
      )?.admin?.mfa;
      if (typeof adminMfa?.listFactors === "function") {
        const res = await adminMfa.listFactors({ userId: userId! });
        factors = (res?.data?.factors || []).map((f) => ({
          id: f.id,
          factorType: f.factor_type || "totp",
          friendlyName: f.friendly_name ?? null,
          status: f.status || "verified",
        }));
      }
    } catch {
      // MFA listing unavailable or mocked
    }

    const [gmailRes, zerodhaRes, settingsRes, eventsRes] = await Promise.all([
      supabaseAdmin
        .from("gmail_integrations")
        .select("id", { count: "exact", head: true })
        .eq("user_id", userId!),
      supabaseAdmin
        .from("zerodha_integrations")
        .select("id", { count: "exact", head: true })
        .eq("user_id", userId!),
      supabaseAdmin
        .from("user_settings")
        .select("telegram_chat_id, telegram_username, telegram_linked_at")
        .eq("id", userId!)
        .maybeSingle(),
      supabaseAdmin
        .from("security_events")
        .select("id, event_type, severity, ip_address, metadata, created_at")
        .eq("user_id", userId!)
        .order("created_at", { ascending: false })
        .limit(25),
    ]);

    const recentEvents =
      eventsRes.error && isMissingRelationError(eventsRes.error)
        ? []
        : (eventsRes.data || []).map((ev) => ({
            id: ev.id,
            eventType: ev.event_type,
            severity: ev.severity,
            ipAddress: ev.ip_address ?? null,
            metadata:
              ev.metadata && typeof ev.metadata === "object" && !Array.isArray(ev.metadata)
                ? (ev.metadata as Record<string, unknown>)
                : {},
            createdAt: ev.created_at,
          }));

    const verifiedFactors = factors.filter((f) => f.status === "verified");
    const totpCount = verifiedFactors.filter((f) => f.factorType === "totp").length;
    const webauthnCount = verifiedFactors.filter((f) => f.factorType === "webauthn").length;

    return apiSuccess(
      {
        user: {
          id: userId!,
          email: user?.email ?? null,
          aal: verifiedFactors.length > 0 ? "aal2" : "aal1",
          lastSignInAt: stepUp.lastSignInAt,
        },
        stepUp: {
          verified: stepUp.verified,
          via: stepUp.via,
          expiresAt: stepUp.expiresAt,
          maxAgeSeconds:
            stepUp.via === "cookie" ? STEP_UP_TTL_SECONDS : MAX_RECENT_AUTH_SECONDS,
        },
        mfa: {
          enrolled: verifiedFactors.length > 0,
          totpCount,
          webauthnCount,
          factors,
        },
        integrations: {
          gmailConnected: !gmailRes.error && (gmailRes.count ?? 0) > 0,
          zerodhaConnected: !zerodhaRes.error && (zerodhaRes.count ?? 0) > 0,
          telegramLinked: Boolean(!settingsRes.error && settingsRes.data?.telegram_chat_id),
          telegramUsername: settingsRes.data?.telegram_username ?? null,
          telegramLinkedAt: settingsRes.data?.telegram_linked_at ?? null,
        },
        recentEvents,
      },
      undefined,
      req
    );
  },
});
