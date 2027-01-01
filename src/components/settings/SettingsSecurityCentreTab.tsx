"use client";

import React, { useCallback, useEffect, useState } from "react";
import {
  ShieldCheck,
  Smartphone,
  Fingerprint,
  LogOut,
  History,
  RefreshCw,
  CheckCircle2,
  AlertTriangle,
  Trash2,
  KeyRound,
  Lock,
} from "lucide-react";
import { Card } from "@/components/ui/Card";
import { Badge } from "@/components/ui/Badge";
import { Button } from "@/components/ui/Button";
import { Input } from "@/components/ui/Input";
import { EmptyState } from "@/components/ui/EmptyState";
import { CardSkeleton, StatCardSkeleton } from "@/components/ui/Skeleton";
import { useSecurityMfa } from "@/hooks/useSecurityMfa";
import { useAuth } from "@/context/AuthContext";
import { disableAppLock, enableAppLock, readAppLockConfig } from "@/utils/appLock";
import { extractApiErrorMessage, fetchWithNetworkRetry, readJsonSafe } from "@/utils/apiClient";
import { StepUpReauthModal } from "@/components/settings/StepUpReauthModal";

export interface SecurityStatusPayload {
  user: {
    id: string;
    email: string | null;
    aal: "aal1" | "aal2";
    lastSignInAt: string | null;
  };
  stepUp: {
    verified: boolean;
    via: string | null;
    expiresAt: string | null;
    maxAgeSeconds: number;
  };
  mfa: {
    enrolled: boolean;
    totpCount: number;
    webauthnCount: number;
    factors: Array<{
      id: string;
      factorType: string;
      friendlyName: string | null;
      status: string;
    }>;
  };
  integrations: {
    gmailConnected: boolean;
    zerodhaConnected: boolean;
    telegramLinked: boolean;
    telegramUsername: string | null;
    telegramLinkedAt: string | null;
  };
  recentEvents: Array<{
    id: string;
    eventType: string;
    severity: string;
    ipAddress: string | null;
    metadata: Record<string, unknown>;
    createdAt: string;
  }>;
}

interface SettingsSecurityCentreTabProps {
  onNotify: (title: string, message: string, variant: "success" | "error" | "info" | "warning") => void;
  onSignedOutAll?: () => void | Promise<void>;
}

interface TotpEnrollmentState {
  factorId: string;
  qrCode: string;
  secret: string;
  friendlyName: string;
}

export function SettingsSecurityCentreTab({
  onNotify,
  onSignedOutAll,
}: SettingsSecurityCentreTabProps) {
  const [statusData, setStatusData] = useState<SecurityStatusPayload | null>(null);
  const [loading, setLoading] = useState(true);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  // Client-side Supabase MFA factors (authoritative for browser TOTP enroll/verify/unenroll)
  const [clientFactors, setClientFactors] = useState<
    Array<{ id: string; factorType: string; friendlyName: string; status: string }>
  >([]);
  const [friendlyName, setFriendlyName] = useState("ArthaX Authenticator");
  const [enrolling, setEnrolling] = useState(false);
  const [pendingEnrollment, setPendingEnrollment] = useState<TotpEnrollmentState | null>(null);
  const [verifyCode, setVerifyCode] = useState("");
  const [verifyingEnroll, setVerifyingEnroll] = useState(false);
  const [unenrollingId, setUnenrollingId] = useState<string | null>(null);

  // Honest WebAuthn capability check
  const [webAuthnCapability, setWebAuthnCapability] = useState<{
    checked: boolean;
    supported: boolean;
    platformAvailable: boolean | null;
  }>({
    checked: false,
    supported: false,
    platformAvailable: null,
  });

  // Session revocation & step-up modal
  const [revokingScope, setRevokingScope] = useState<"others" | "global" | null>(null);
  const [stepUpModalOpen, setStepUpModalOpen] = useState(false);
  const [pendingStepUpAction, setPendingStepUpAction] = useState<"global_revoke" | "manual_reauth" | null>(null);
  const { user } = useAuth();
  const [appLockEnabled, setAppLockEnabled] = useState(() =>
    Boolean(readAppLockConfig(user?.id)?.enabled)
  );
  const [appLockPin, setAppLockPin] = useState("");
  const { listMfaFactors, enrollTotpFactor, verifyMfaCode, unenrollMfaFactor } = useSecurityMfa();

  const loadSecurityCentre = useCallback(async () => {
    setLoading(true);
    setErrorMsg(null);
    try {
      const [statusRes, rawAll] = await Promise.all([
        fetchWithNetworkRetry("/api/v1/security/status"),
        listMfaFactors().catch(() => []),
      ]);

      const statusJson = await readJsonSafe<{ success?: boolean; data?: SecurityStatusPayload }>(statusRes);
      if (!statusRes.ok || !statusJson?.success || !statusJson.data) {
        setErrorMsg(extractApiErrorMessage(statusJson, "Unable to load security status."));
      } else {
        setStatusData(statusJson.data);
      }

      if (Array.isArray(rawAll) && rawAll.length > 0) {
        setClientFactors(rawAll);
      } else if (statusJson?.data?.mfa?.factors) {
        setClientFactors(
          statusJson.data.mfa.factors.map((f) => ({
            id: f.id,
            factorType: f.factorType,
            friendlyName: f.friendlyName || "Authenticator App",
            status: f.status,
          }))
        );
      } else {
        setClientFactors([]);
      }
    } catch {
      setErrorMsg("Network error while loading Security Centre.");
    } finally {
      setLoading(false);
    }
  }, [listMfaFactors]);

  useEffect(() => {
    const t = setTimeout(() => {
      void loadSecurityCentre();
    }, 0);
    return () => clearTimeout(t);
  }, [loadSecurityCentre]);

  useEffect(() => {
    let active = true;
    const detectWebAuthn = async () => {
      if (typeof window === "undefined" || typeof window.PublicKeyCredential === "undefined") {
        if (active) setWebAuthnCapability({ checked: true, supported: false, platformAvailable: false });
        return;
      }
      let platformAvailable: boolean | null = null;
      try {
        if (typeof window.PublicKeyCredential.isUserVerifyingPlatformAuthenticatorAvailable === "function") {
          platformAvailable = await window.PublicKeyCredential.isUserVerifyingPlatformAuthenticatorAvailable();
        }
      } catch {
        platformAvailable = null;
      }
      if (active) {
        setWebAuthnCapability({ checked: true, supported: true, platformAvailable });
      }
    };
    void detectWebAuthn();
    return () => {
      active = false;
    };
  }, [listMfaFactors]);

  const handleStartTotpEnroll = async () => {
    if (enrolling) return;
    setEnrolling(true);
    try {
      const enrolled = await enrollTotpFactor(friendlyName);
      setPendingEnrollment(enrolled);
      setVerifyCode("");
    } catch (err: unknown) {
      onNotify(
        "MFA Enrollment Failed",
        err instanceof Error ? err.message : "Could not initialize authenticator setup.",
        "error"
      );
    } finally {
      setEnrolling(false);
    }
  };

  const handleVerifyTotpEnroll = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!pendingEnrollment || verifyingEnroll) return;
    const cleanCode = verifyCode.replace(/\s+/g, "");
    if (!/^\d{6}$/.test(cleanCode)) {
      onNotify("Invalid Code", "Enter the 6-digit TOTP code from your authenticator app.", "warning");
      return;
    }
    setVerifyingEnroll(true);
    try {
      await verifyMfaCode(pendingEnrollment.factorId, cleanCode);
      setPendingEnrollment(null);
      setVerifyCode("");
      onNotify("MFA Enabled", "Two-factor TOTP authenticator is now active on your account.", "success");
      await loadSecurityCentre();
    } catch (err: unknown) {
      onNotify(
        "Verification Failed",
        err instanceof Error ? err.message : "Failed to verify TOTP factor.",
        "error"
      );
    } finally {
      setVerifyingEnroll(false);
    }
  };

  const handleUnenrollFactor = async (factorId: string) => {
    if (unenrollingId) return;
    setUnenrollingId(factorId);
    try {
      await unenrollMfaFactor(factorId);
      onNotify("MFA Factor Removed", "Authenticator factor has been removed.", "info");
      await loadSecurityCentre();
    } catch (err: unknown) {
      onNotify(
        "Unenroll Failed",
        err instanceof Error ? err.message : "Could not remove MFA factor.",
        "error"
      );
    } finally {
      setUnenrollingId(null);
    }
  };

  const handleRevokeSessions = useCallback(
    async (scope: "others" | "global") => {
      if (revokingScope) return;
      setRevokingScope(scope);
      try {
        const res = await fetch("/api/v1/security/sessions/revoke", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            scope,
            revokeMcpTokens: scope === "global",
          }),
        });
        const json = await readJsonSafe<{
          success?: boolean;
          error?: { code?: string; message?: string };
        }>(res);

        if (res.status === 403 && json?.error?.code === "STEP_UP_AUTH_REQUIRED") {
          setPendingStepUpAction("global_revoke");
          setStepUpModalOpen(true);
          return;
        }

        if (!res.ok || !json?.success) {
          onNotify("Session Revocation Failed", extractApiErrorMessage(json, "Could not revoke sessions."), "error");
          return;
        }

        if (scope === "global") {
          onNotify(
            "All Sessions Revoked",
            "Signed out everywhere and revoked all MCP personal access tokens.",
            "success"
          );
          if (onSignedOutAll) await onSignedOutAll();
        } else {
          onNotify("Other Devices Signed Out", "All other active browser/mobile sessions were signed out.", "success");
          await loadSecurityCentre();
        }
      } catch {
        onNotify("Network Error", "Could not reach session revocation endpoint.", "error");
      } finally {
        setRevokingScope(null);
      }
    },
    [revokingScope, onNotify, onSignedOutAll, loadSecurityCentre]
  );

  const verifiedFactors = clientFactors.filter((f) => f.status === "verified");
  const webauthnFactors = verifiedFactors.filter((f) => f.factorType === "webauthn");
  const isMfaActive = verifiedFactors.length > 0 || Boolean(statusData?.mfa?.enrolled);

  if (loading && !statusData) {
    return (
      <div className="space-y-6 animate-in fade-in duration-200" aria-busy="true">
        <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
          <StatCardSkeleton />
          <StatCardSkeleton />
          <StatCardSkeleton />
        </div>
        <CardSkeleton rows={4} />
        <CardSkeleton rows={4} />
      </div>
    );
  }

  return (
    <div className="space-y-6 animate-in fade-in duration-200">
      {errorMsg && (
        <div className="p-4 rounded-xl border border-rose-500/30 bg-rose-500/10 text-xs text-rose-400 flex items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <AlertTriangle size={15} />
            <span>{errorMsg}</span>
          </div>
          <Button size="xs" variant="ghost" onClick={() => void loadSecurityCentre()}>
            Retry
          </Button>
        </div>
      )}

      {/* Security Posture Overview */}
      <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
        <Card className="p-4 space-y-1.5">
          <div className="text-[11px] font-mono uppercase text-[var(--app-muted)]">Authenticator MFA</div>
          <div className="flex items-center gap-2">
            <span className="text-base font-bold text-[var(--app-fg)]">
              {isMfaActive ? "Enabled (TOTP)" : "Not Enrolled"}
            </span>
            <Badge variant={isMfaActive ? "emerald" : "amber"} size="xs">
              {statusData?.user?.aal?.toUpperCase() || (isMfaActive ? "AAL2" : "AAL1")}
            </Badge>
          </div>
          <div className="text-[11px] text-[var(--app-muted)]">
            {verifiedFactors.length} verified factor(s)
          </div>
        </Card>

        <Card className="p-4 space-y-1.5">
          <div className="text-[11px] font-mono uppercase text-[var(--app-muted)]">Step-Up Verification</div>
          <div className="flex items-center gap-2">
            <span className="text-base font-bold text-[var(--app-fg)]">
              {statusData?.stepUp?.verified ? "Active" : "Required on Sensitive Ops"}
            </span>
            <Badge variant={statusData?.stepUp?.verified ? "emerald" : "neutral"} size="xs">
              {statusData?.stepUp?.via || "LOCKED"}
            </Badge>
          </div>
          <div className="flex items-center justify-between gap-2 text-[11px] text-[var(--app-muted)]">
            <span>
              {statusData?.stepUp?.expiresAt
                ? `Valid until ${new Date(statusData.stepUp.expiresAt).toLocaleTimeString()}`
                : "10–15 min fresh auth window"}
            </span>
            <button
              type="button"
              onClick={() => {
                setPendingStepUpAction("manual_reauth");
                setStepUpModalOpen(true);
              }}
              className="text-emerald-600 dark:text-emerald-400 font-semibold hover:underline cursor-pointer"
            >
              Verify now
            </button>
          </div>
        </Card>

        <Card className="p-4 space-y-1.5">
          <div className="text-[11px] font-mono uppercase text-[var(--app-muted)]">Passkeys / WebAuthn</div>
          <div className="flex items-center gap-2">
            <span className="text-base font-bold text-[var(--app-fg)]">
              {webauthnFactors.length > 0
                ? `${webauthnFactors.length} Enrolled`
                : webAuthnCapability.supported
                  ? "Browser Capable"
                  : "Unsupported Browser"}
            </span>
            <Badge variant={webauthnFactors.length > 0 ? "emerald" : "neutral"} size="xs">
              {webAuthnCapability.platformAvailable ? "Biometric Ready" : webAuthnCapability.supported ? "WebAuthn" : "Unavailable"}
            </Badge>
          </div>
          <div className="text-[11px] text-[var(--app-muted)]">
            {webauthnFactors.length > 0
              ? "Hardware/platform passkey active"
              : "Requires project-level Supabase WebAuthn enablement"}
          </div>
        </Card>
      </div>

      {/* Card 1: TOTP Two-Factor Authentication */}
      <Card className="p-5 sm:p-6 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-3 pb-3 border-b border-[var(--app-border-subtle)]">
          <div className="flex items-center gap-3">
            <div className="w-9 h-9 rounded-xl bg-emerald-500/10 text-emerald-500 border border-emerald-500/25 flex items-center justify-center">
              <Smartphone size={17} />
            </div>
            <div>
              <h2 className="text-sm font-bold text-[var(--app-fg)]">Authenticator App (TOTP MFA)</h2>
              <p className="text-xs text-[var(--app-muted)]">
                Protect your ledger and sensitive workspace deletions with Google Authenticator, 1Password, or Authy.
              </p>
            </div>
          </div>
          <Button
            type="button"
            variant="ghost"
            size="xs"
            icon={<RefreshCw size={12} />}
            onClick={() => void loadSecurityCentre()}
          >
            Refresh
          </Button>
        </div>

        {verifiedFactors.length > 0 && (
          <div className="space-y-2">
            <div className="text-[11px] font-mono uppercase text-[var(--app-muted)]">Enrolled Factors</div>
            {verifiedFactors.map((factor) => (
              <div
                key={factor.id}
                className="p-3 rounded-xl border border-emerald-500/20 bg-emerald-500/5 flex flex-wrap items-center justify-between gap-3"
              >
                <div className="flex items-center gap-2.5">
                  <CheckCircle2 size={15} className="text-emerald-500" />
                  <div>
                    <div className="text-xs font-bold text-[var(--app-fg)]">{factor.friendlyName}</div>
                    <div className="text-[11px] font-mono text-[var(--app-muted)]">
                      {factor.factorType.toUpperCase()} · {factor.status}
                    </div>
                  </div>
                </div>
                <Button
                  type="button"
                  variant="outline"
                  size="xs"
                  loading={unenrollingId === factor.id}
                  className="border-rose-500/30 text-rose-500 hover:bg-rose-500/10"
                  icon={<Trash2 size={12} />}
                  onClick={() => void handleUnenrollFactor(factor.id)}
                >
                  Unenroll
                </Button>
              </div>
            ))}
          </div>
        )}

        {pendingEnrollment ? (
          <form
            onSubmit={handleVerifyTotpEnroll}
            className="p-4 rounded-xl border border-[var(--app-border)] bg-[var(--app-bg)] space-y-4"
          >
            <div className="flex flex-col sm:flex-row gap-4 items-start">
              {pendingEnrollment.qrCode && (
                <div className="p-2.5 rounded-xl bg-white border border-[var(--app-border)] shrink-0">
                  {/* eslint-disable-next-line @next/next/no-img-element */}
                  <img
                    src={pendingEnrollment.qrCode}
                    alt="TOTP Authenticator QR Code"
                    className="w-36 h-36"
                  />
                </div>
              )}
              <div className="space-y-2.5 flex-1 min-w-0">
                <div className="text-xs font-bold text-[var(--app-fg)]">
                  Scan QR code in your Authenticator app
                </div>
                <p className="text-xs text-[var(--app-muted)] leading-relaxed">
                  Scan the QR code with Google Authenticator, Apple Passwords, or 1Password, or enter the setup secret manually, then enter the 6-digit code below.
                </p>
                {pendingEnrollment.secret && (
                  <div className="p-2 rounded-lg border border-[var(--app-border-subtle)] bg-[var(--app-card)] text-[11px] font-mono break-all select-all">
                    Secret: {pendingEnrollment.secret}
                  </div>
                )}
                <div className="flex flex-wrap items-end gap-2 pt-1">
                  <div className="w-44">
                    <Input
                      label="6-Digit Verification Code"
                      type="text"
                      inputMode="numeric"
                      maxLength={6}
                      value={verifyCode}
                      onChange={(e) => setVerifyCode(e.target.value.replace(/\D/g, "").slice(0, 6))}
                      placeholder="123456"
                      autoFocus
                    />
                  </div>
                  <Button type="submit" variant="primary" size="sm" loading={verifyingEnroll}>
                    Verify &amp; Activate
                  </Button>
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    disabled={verifyingEnroll}
                    onClick={() => setPendingEnrollment(null)}
                  >
                    Cancel
                  </Button>
                </div>
              </div>
            </div>
          </form>
        ) : (
          <div className="flex flex-col sm:flex-row sm:items-end gap-3 p-3.5 rounded-xl border border-[var(--app-border-subtle)] bg-[var(--app-bg)]">
            <div className="flex-1 min-w-0">
              <Input
                label="New Authenticator Label"
                value={friendlyName}
                onChange={(e) => setFriendlyName(e.target.value)}
                placeholder="e.g. Phone Authenticator"
              />
            </div>
            <Button
              type="button"
              variant="primary"
              size="sm"
              loading={enrolling}
              icon={<KeyRound size={13} />}
              onClick={() => void handleStartTotpEnroll()}
            >
              Enroll TOTP Authenticator
            </Button>
          </div>
        )}
      </Card>

      {/* Card 2: WebAuthn / Passkey Honest Capability Status */}
      <Card className="p-5 sm:p-6 space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-3 pb-3 border-b border-[var(--app-border-subtle)]">
          <div className="flex items-center gap-3">
            <div className="w-9 h-9 rounded-xl bg-sky-500/10 text-sky-400 border border-sky-500/25 flex items-center justify-center">
              <Fingerprint size={17} />
            </div>
            <div>
              <h2 className="text-sm font-bold text-[var(--app-fg)]">Passkeys &amp; WebAuthn Capability</h2>
              <p className="text-xs text-[var(--app-muted)]">
                Live browser WebAuthn &amp; Supabase passkey factor inspection.
              </p>
            </div>
          </div>
          <Badge variant={webAuthnCapability.supported ? "sky" : "neutral"} size="xs">
            {!webAuthnCapability.checked
              ? "Checking..."
              : webAuthnCapability.supported
                ? "WebAuthn API Available"
                : "WebAuthn Not Supported"}
          </Badge>
        </div>
        <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 text-xs">
          <div className="p-3 rounded-xl border border-[var(--app-border-subtle)] bg-[var(--app-bg)]">
            <div className="text-[11px] text-[var(--app-muted)]">Browser PublicKeyCredential</div>
            <div className="font-bold mt-0.5">{webAuthnCapability.supported ? "Supported" : "Unavailable"}</div>
          </div>
          <div className="p-3 rounded-xl border border-[var(--app-border-subtle)] bg-[var(--app-bg)]">
            <div className="text-[11px] text-[var(--app-muted)]">Platform Biometric (TouchID / Hello)</div>
            <div className="font-bold mt-0.5">
              {webAuthnCapability.platformAvailable === true
                ? "Detected"
                : webAuthnCapability.platformAvailable === false
                  ? "Not Detected"
                  : "Unknown"}
            </div>
          </div>
          <div className="p-3 rounded-xl border border-[var(--app-border-subtle)] bg-[var(--app-bg)]">
            <div className="text-[11px] text-[var(--app-muted)]">Supabase WebAuthn Factors</div>
            <div className="font-bold mt-0.5">{webauthnFactors.length} enrolled</div>
          </div>
        </div>
        <p className="text-[11px] text-[var(--app-muted)] leading-relaxed">
          {webauthnFactors.length > 0
            ? "WebAuthn passkey factors are active on your account alongside TOTP protection."
            : "Your device capability is reported above. Passkey enrollment is disabled in this UI until WebAuthn MFA is enabled on the Supabase Auth project so no unbacked actions are exposed."}
        </p>
      </Card>

      {/* Card 3: Active Sessions & Device Revocation */}
      <Card className="p-5 sm:p-6 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-3 pb-3 border-b border-[var(--app-border-subtle)]">
          <div className="flex items-center gap-3">
            <div className="w-9 h-9 rounded-xl bg-amber-500/10 text-amber-400 border border-amber-500/25 flex items-center justify-center">
              <Lock size={17} />
            </div>
            <div>
              <h2 className="text-sm font-bold text-[var(--app-fg)]">Active Sessions &amp; Device Control</h2>
              <p className="text-xs text-[var(--app-muted)]">
                Review last sign-in timestamp and revoke other devices or all sessions + MCP tokens.
              </p>
            </div>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <Button
              type="button"
              variant="outline"
              size="xs"
              loading={revokingScope === "others"}
              icon={<LogOut size={12} />}
              onClick={() => void handleRevokeSessions("others")}
            >
              Sign Out Other Devices
            </Button>
            <Button
              type="button"
              variant="danger"
              size="xs"
              loading={revokingScope === "global"}
              icon={<ShieldCheck size={12} />}
              onClick={() => void handleRevokeSessions("global")}
            >
              Revoke All Sessions &amp; MCP Keys
            </Button>
          </div>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 text-xs">
          <div className="p-3 rounded-xl border border-[var(--app-border-subtle)] bg-[var(--app-bg)]">
            <div className="text-[11px] text-[var(--app-muted)]">Current Identity</div>
            <div className="font-semibold mt-0.5 truncate">{statusData?.user?.email || "Authenticated User"}</div>
            <div className="text-[11px] font-mono text-[var(--app-muted)] mt-0.5">
              Last Sign-In:{" "}
              {statusData?.user?.lastSignInAt
                ? new Date(statusData.user.lastSignInAt).toLocaleString()
                : "Unavailable"}
            </div>
          </div>
          <div className="p-3 rounded-xl border border-[var(--app-border-subtle)] bg-[var(--app-bg)]">
            <div className="text-[11px] text-[var(--app-muted)]">Connected Integrations</div>
            <div className="text-[11px] font-mono text-[var(--app-fg)] mt-1 flex flex-wrap gap-2">
              <span>Gmail: {statusData?.integrations?.gmailConnected ? "Connected" : "Off"}</span>
              <span>•</span>
              <span>Zerodha: {statusData?.integrations?.zerodhaConnected ? "Connected" : "Off"}</span>
              <span>•</span>
              <span>Telegram: {statusData?.integrations?.telegramLinked ? "Linked" : "Off"}</span>
            </div>
          </div>
        </div>
      </Card>

      {/* Card 4: Privacy App Lock (4-Digit PIN) */}
      <Card className="p-5 sm:p-6 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-2 pb-3 border-b border-[var(--app-border-subtle)]">
          <div className="flex items-center gap-2.5">
            <Lock size={16} className="text-sky-500" />
            <div>
              <h2 className="text-sm font-bold text-[var(--app-fg)]">4-Digit PIN App Lock</h2>
              <p className="text-xs text-[var(--app-muted)]">
                Automatically locks this browser session after 1 minute in background, or lock manually from TopNav.
              </p>
            </div>
          </div>
          <Badge variant={appLockEnabled ? "success" : "neutral"} size="xs">
            {appLockEnabled ? "PIN Active" : "Off"}
          </Badge>
        </div>

        {appLockEnabled ? (
          <div className="flex flex-wrap items-center gap-2">
            <Button
              type="button"
              size="xs"
              variant="secondary"
              icon={<Lock size={12} />}
              onClick={() => window.dispatchEvent(new CustomEvent("arthax:lock-app"))}
            >
              Lock Now
            </Button>
            <Button
              type="button"
              size="xs"
              variant="danger"
              onClick={() => {
                if (user?.id) {
                  disableAppLock(user.id);
                  setAppLockEnabled(false);
                  onNotify("App Lock Disabled", "4-digit PIN lock removed from this device.", "info");
                }
              }}
            >
              Disable App Lock
            </Button>
          </div>
        ) : (
          <div className="flex flex-wrap items-end gap-2">
            <div className="w-40">
              <Input
                label="Set 4-Digit PIN"
                type="password"
                inputMode="numeric"
                maxLength={4}
                placeholder="••••"
                value={appLockPin}
                onChange={(e) => setAppLockPin(e.target.value.replace(/\D/g, "").slice(0, 4))}
              />
            </div>
            <Button
              type="button"
              size="sm"
              variant="primary"
              onClick={async () => {
                if (!user?.id) return;
                if (!/^\d{4}$/.test(appLockPin)) {
                  onNotify("Invalid PIN", "Enter exactly 4 numeric digits.", "warning");
                  return;
                }
                await enableAppLock(user.id, appLockPin, 1);
                setAppLockEnabled(true);
                setAppLockPin("");
                onNotify("App Lock Enabled", "Workspace will auto-lock after 1 minute in background.", "success");
              }}
            >
              Enable PIN Lock
            </Button>
          </div>
        )}
      </Card>

      {/* Card 5: Security Event Timeline */}
      <Card className="p-5 sm:p-6 space-y-4">
        <div className="flex items-center justify-between gap-2 pb-3 border-b border-[var(--app-border-subtle)]">
          <div className="flex items-center gap-2.5">
            <History size={16} className="text-emerald-500" />
            <div>
              <h2 className="text-sm font-bold text-[var(--app-fg)]">Security Event Timeline</h2>
              <p className="text-xs text-[var(--app-muted)]">
                Immutable audit log of step-up verifications, session revocations, and sensitive security events.
              </p>
            </div>
          </div>
          <Badge variant="neutral" size="xs">
            {statusData?.recentEvents?.length || 0} events
          </Badge>
        </div>

        {!statusData?.recentEvents || statusData.recentEvents.length === 0 ? (
          <EmptyState
            compact
            headingLevel="h3"
            icon={<History size={22} />}
            title="No Security Events Recorded Yet"
            description="Step-up verifications, session revocations, and security alerts will appear here automatically."
          />
        ) : (
          <div className="divide-y divide-[var(--app-border-subtle)] max-h-72 overflow-y-auto pr-1">
            {statusData.recentEvents.map((ev) => (
              <div key={ev.id} className="py-2.5 flex flex-wrap items-center justify-between gap-2 text-xs">
                <div className="min-w-0">
                  <div className="flex items-center gap-2 font-semibold text-[var(--app-fg)]">
                    <Badge
                      variant={
                        ev.severity === "HIGH" || ev.severity === "CRITICAL"
                          ? "rose"
                          : ev.severity === "MEDIUM"
                            ? "amber"
                            : "neutral"
                      }
                      size="xs"
                    >
                      {ev.severity}
                    </Badge>
                    <span className="font-mono">{ev.eventType}</span>
                  </div>
                  <div className="text-[11px] text-[var(--app-muted)] font-mono mt-0.5">
                    {ev.ipAddress ? `IP: ${ev.ipAddress} · ` : ""}
                    {Object.keys(ev.metadata || {}).length > 0
                      ? Object.entries(ev.metadata)
                          .map(([k, v]) => `${k}=${String(v)}`)
                          .join(", ")
                      : "Verified security audit record"}
                  </div>
                </div>
                <span className="text-[11px] font-mono text-[var(--app-muted)] shrink-0">
                  {new Date(ev.createdAt).toLocaleString()}
                </span>
              </div>
            ))}
          </div>
        )}
      </Card>

      <StepUpReauthModal
        isOpen={stepUpModalOpen}
        onClose={() => {
          setStepUpModalOpen(false);
          setPendingStepUpAction(null);
        }}
        userEmail={statusData?.user?.email}
        actionLabel={
          pendingStepUpAction === "global_revoke"
            ? "revoke all active sessions and MCP tokens"
            : "unlock a 10-minute step-up verification window"
        }
        onVerified={async () => {
          const action = pendingStepUpAction;
          setStepUpModalOpen(false);
          setPendingStepUpAction(null);
          if (action === "global_revoke") {
            await handleRevokeSessions("global");
          } else {
            onNotify("Step-Up Verified", "Fresh security verification is active for 10 minutes.", "success");
            await loadSecurityCentre();
          }
        }}
      />
    </div>
  );
}
