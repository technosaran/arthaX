"use client";

import React, { useEffect, useState } from "react";
import { KeyRound, Lock, ShieldCheck, AlertCircle, Smartphone } from "lucide-react";
import { Modal } from "@/components/ui/Modal";
import { Button } from "@/components/ui/Button";
import { Input } from "@/components/ui/Input";
import { useSecurityMfa } from "@/hooks/useSecurityMfa";
import { extractApiErrorMessage, readJsonSafe } from "@/utils/apiClient";

export interface StepUpReauthModalProps {
  isOpen: boolean;
  onClose: () => void;
  actionLabel?: string;
  userEmail?: string | null;
  onVerified: () => void | Promise<void>;
}

interface TotpFactorSummary {
  id: string;
  friendlyName: string;
}

export function StepUpReauthModal({
  isOpen,
  onClose,
  actionLabel = "continue this sensitive security action",
  userEmail,
  onVerified,
}: StepUpReauthModalProps) {
  const [method, setMethod] = useState<"password" | "totp" | "recent_session">("password");
  const [password, setPassword] = useState("");
  const [totpCode, setTotpCode] = useState("");
  const [totpFactors, setTotpFactors] = useState<TotpFactorSummary[]>([]);
  const [selectedFactorId, setSelectedFactorId] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const { listMfaFactors, verifyMfaCode } = useSecurityMfa();

  useEffect(() => {
    if (!isOpen) return;
    let active = true;
    const loadFactors = async () => {
      setPassword("");
      setTotpCode("");
      setErrorMsg(null);
      try {
        const factors = await listMfaFactors();
        if (!active) return;
        const verifiedTotp = factors
          .filter((f) => f.factorType === "totp" && f.status === "verified")
          .map((f) => ({
            id: f.id,
            friendlyName: f.friendlyName || "Authenticator App",
          }));
        setTotpFactors(verifiedTotp);
        if (verifiedTotp.length > 0) {
          setSelectedFactorId(verifiedTotp[0].id);
        }
      } catch {
        // Non-fatal: password & recent_session remain available
      }
    };
    void loadFactors();
    return () => {
      active = false;
    };
  }, [isOpen, listMfaFactors]);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (submitting) return;
    setErrorMsg(null);
    setSubmitting(true);

    try {
      if (method === "totp") {
        const cleanCode = totpCode.replace(/\s+/g, "");
        if (!selectedFactorId || !/^\d{6}$/.test(cleanCode)) {
          setErrorMsg("Enter the 6-digit verification code from your authenticator app.");
          setSubmitting(false);
          return;
        }
        try {
          await verifyMfaCode(selectedFactorId, cleanCode);
        } catch (mfaErr: unknown) {
          setErrorMsg(mfaErr instanceof Error ? mfaErr.message : "Invalid authenticator code.");
          setSubmitting(false);
          return;
        }
        const reauthRes = await fetch("/api/v1/security/reauth", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ method: "aal2" }),
        });
        const reauthJson = await readJsonSafe<{ success?: boolean }>(reauthRes);
        if (!reauthRes.ok || !reauthJson?.success) {
          setErrorMsg(extractApiErrorMessage(reauthJson, "Failed to verify MFA step-up session."));
          setSubmitting(false);
          return;
        }
      } else if (method === "password") {
        if (!password) {
          setErrorMsg("Please enter your account password.");
          setSubmitting(false);
          return;
        }
        const reauthRes = await fetch("/api/v1/security/reauth", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ method: "password", password }),
        });
        const reauthJson = await readJsonSafe<{ success?: boolean }>(reauthRes);
        if (!reauthRes.ok || !reauthJson?.success) {
          setErrorMsg(extractApiErrorMessage(reauthJson, "Password confirmation failed."));
          setSubmitting(false);
          return;
        }
      } else {
        const reauthRes = await fetch("/api/v1/security/reauth", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ method: "recent_session" }),
        });
        const reauthJson = await readJsonSafe<{ success?: boolean }>(reauthRes);
        if (!reauthRes.ok || !reauthJson?.success) {
          setErrorMsg(
            extractApiErrorMessage(
              reauthJson,
              "Your session is older than 15 minutes. Confirm your password, verify MFA TOTP, or sign in again."
            )
          );
          setSubmitting(false);
          return;
        }
      }

      await onVerified();
    } catch (err: unknown) {
      setErrorMsg(err instanceof Error ? err.message : "Step-up verification failed.");
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <Modal
      isOpen={isOpen}
      onClose={() => !submitting && onClose()}
      title="Step-Up Identity Verification"
      description={`Confirm your identity to ${actionLabel}.`}
      size="md"
    >
      <form onSubmit={handleSubmit} className="space-y-4">
        <div className="p-3 rounded-xl border border-amber-500/30 bg-amber-500/10 text-xs text-amber-800 dark:text-amber-200 flex items-start gap-2.5">
          <ShieldCheck size={16} className="shrink-0 mt-0.5 text-amber-500" />
          <div>
            <div className="font-semibold">Fresh authentication required</div>
            <p className="opacity-85 mt-0.5 leading-relaxed">
              High-impact workspace actions require a verified step-up check within the last 10–15 minutes
              {userEmail ? ` for ${userEmail}` : ""}.
            </p>
          </div>
        </div>

        {/* Method switcher */}
        <div className="flex flex-wrap gap-2">
          <button
            type="button"
            onClick={() => {
              setMethod("password");
              setErrorMsg(null);
            }}
            className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl border text-xs font-semibold cursor-pointer ${
              method === "password"
                ? "border-emerald-500/40 bg-emerald-500/10 text-emerald-600 dark:text-emerald-400"
                : "border-[var(--app-border)] text-[var(--app-muted)] hover:text-[var(--app-fg)]"
            }`}
          >
            <Lock size={12} />
            <span>Password</span>
          </button>
          {totpFactors.length > 0 && (
            <button
              type="button"
              onClick={() => {
                setMethod("totp");
                setErrorMsg(null);
              }}
              className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl border text-xs font-semibold cursor-pointer ${
                method === "totp"
                  ? "border-emerald-500/40 bg-emerald-500/10 text-emerald-600 dark:text-emerald-400"
                  : "border-[var(--app-border)] text-[var(--app-muted)] hover:text-[var(--app-fg)]"
              }`}
            >
              <Smartphone size={12} />
              <span>Authenticator TOTP</span>
            </button>
          )}
          <button
            type="button"
            onClick={() => {
              setMethod("recent_session");
              setErrorMsg(null);
            }}
            className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl border text-xs font-semibold cursor-pointer ${
              method === "recent_session"
                ? "border-emerald-500/40 bg-emerald-500/10 text-emerald-600 dark:text-emerald-400"
                : "border-[var(--app-border)] text-[var(--app-muted)] hover:text-[var(--app-fg)]"
            }`}
          >
            <KeyRound size={12} />
            <span>Recent OAuth Sign-In</span>
          </button>
        </div>

        {errorMsg && (
          <div
            role="alert"
            className="p-3 rounded-xl border border-rose-500/30 bg-rose-500/10 text-xs text-rose-700 dark:text-rose-300 flex items-start gap-2"
          >
            <AlertCircle size={15} className="shrink-0 mt-0.5" />
            <span>{errorMsg}</span>
          </div>
        )}

        {method === "password" && (
          <Input
            label="Account Password"
            type="password"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            placeholder="Enter your password"
            disabled={submitting}
            autoFocus
            leftIcon={<Lock size={13} />}
          />
        )}

        {method === "totp" && (
          <div className="space-y-3">
            {totpFactors.length > 1 && (
              <label className="block text-xs space-y-1">
                <span className="text-[var(--app-muted)] font-medium">Authenticator Factor</span>
                <select
                  value={selectedFactorId}
                  onChange={(e) => setSelectedFactorId(e.target.value)}
                  className="w-full px-3 py-2 rounded-xl border border-[var(--app-border)] bg-[var(--app-bg)] text-xs"
                >
                  {totpFactors.map((f) => (
                    <option key={f.id} value={f.id}>
                      {f.friendlyName}
                    </option>
                  ))}
                </select>
              </label>
            )}
            <Input
              label="6-Digit Authenticator Code"
              type="text"
              inputMode="numeric"
              maxLength={6}
              value={totpCode}
              onChange={(e) => setTotpCode(e.target.value.replace(/\D/g, "").slice(0, 6))}
              placeholder="123456"
              disabled={submitting}
              autoFocus
              leftIcon={<Smartphone size={13} />}
            />
          </div>
        )}

        {method === "recent_session" && (
          <p className="text-xs text-[var(--app-muted)] leading-relaxed p-3 rounded-xl border border-[var(--app-border-subtle)] bg-[var(--app-bg)]">
            If you signed in with Google OAuth within the last 15 minutes, click{" "}
            <strong className="text-[var(--app-fg)]">Verify &amp; Continue</strong> to issue a short-lived step-up token. If your session is older, please sign out and sign back in or use Password / TOTP.
          </p>
        )}

        <div className="flex items-center justify-end gap-2 pt-2 border-t border-[var(--app-border-subtle)]">
          <Button type="button" variant="outline" size="sm" disabled={submitting} onClick={onClose}>
            Cancel
          </Button>
          <Button type="submit" variant="primary" size="sm" loading={submitting}>
            Verify &amp; Continue
          </Button>
        </div>
      </form>
    </Modal>
  );
}
