"use client";

import { useCallback, useEffect, useState } from "react";
import { CompactIntegrationCard } from "@/components/settings/CompactIntegrationCard";
import { Badge } from "@/components/ui/Badge";
import { Button } from "@/components/ui/Button";
import { Input } from "@/components/ui/Input";
import { useToast } from "@/context/ToastContext";
import { readJsonSafe, extractApiErrorMessage, fetchWithNetworkRetry } from "@/utils/apiClient";
import { getFreshAccessToken } from "@/utils/supabase/client";
import { Bell, Mail, RefreshCw, Send } from "lucide-react";

interface AlertPreferencesState {
  enabled: boolean;
  emailOverride?: string | null;
  creditCardDue: boolean;
  budgetAlerts: boolean;
  anomalyAlerts: boolean;
  weeklyDigest: boolean;
  lastSentAt?: string | null;
}

interface PreviewSummary {
  monthLabel: string;
  ccDueCount: number;
  budgetAlertCount: number;
  anomalyCount: number;
  totalAlerts: number;
}

interface NotificationEmailData {
  configured?: boolean;
  recipientEmail?: string | null;
  recipient?: string | null;
  preferences?: AlertPreferencesState;
  preview?: PreviewSummary;
}

export function EmailAlertsCard() {
  const { showToast } = useToast();
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [sendingAction, setSendingAction] = useState<"send_test" | "send_digest" | null>(null);
  const [configured, setConfigured] = useState(false);
  const [recipientEmail, setRecipientEmail] = useState<string | null>(null);
  const [emailInput, setEmailInput] = useState("");
  const [prefs, setPrefs] = useState<AlertPreferencesState>({
    enabled: true,
    emailOverride: null,
    creditCardDue: true,
    budgetAlerts: true,
    anomalyAlerts: true,
    weeklyDigest: true,
    lastSentAt: null,
  });
  const [preview, setPreview] = useState<PreviewSummary | null>(null);

  const getAuthHeaders = useCallback(async (withJson = false): Promise<Record<string, string>> => {
    const token = await getFreshAccessToken();
    return {
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...(withJson ? { "Content-Type": "application/json" } : {}),
    };
  }, []);

  const loadStatus = useCallback(async () => {
    setLoading(true);
    try {
      const headers = await getAuthHeaders();
      const res = await fetchWithNetworkRetry("/api/v1/notifications/email", { headers });
      const json = (await readJsonSafe(res)) as { success?: boolean; data?: NotificationEmailData } | null;
      if (res.ok && json?.success && json.data) {
        setConfigured(Boolean(json.data.configured));
        setRecipientEmail(json.data.recipientEmail || null);
        if (json.data.preferences) {
          setPrefs(json.data.preferences);
          setEmailInput(json.data.preferences.emailOverride || "");
        }
        if (json.data.preview) {
          setPreview(json.data.preview);
        }
      }
    } catch {
      // Non-fatal load error
    } finally {
      setLoading(false);
    }
  }, [getAuthHeaders]);

  useEffect(() => {
    const t = setTimeout(() => {
      void loadStatus();
    }, 0);
    return () => clearTimeout(t);
  }, [loadStatus]);

  const handleSavePrefs = async (nextPrefs: AlertPreferencesState) => {
    setSaving(true);
    try {
      const headers = await getAuthHeaders(true);
      const res = await fetchWithNetworkRetry("/api/v1/notifications/email", {
        method: "PATCH",
        headers,
        body: JSON.stringify({
          enabled: nextPrefs.enabled,
          emailOverride: emailInput.trim() || "",
          creditCardDue: nextPrefs.creditCardDue,
          budgetAlerts: nextPrefs.budgetAlerts,
          anomalyAlerts: nextPrefs.anomalyAlerts,
          weeklyDigest: nextPrefs.weeklyDigest,
        }),
      });
      const json = (await readJsonSafe(res)) as { success?: boolean; data?: NotificationEmailData } | null;
      if (!res.ok || !json?.success) {
        showToast("Save Failed", extractApiErrorMessage(json, "Could not update email alert preferences."), "error");
        return;
      }
      if (json.data?.preferences) setPrefs(json.data.preferences);
      if (json.data?.recipientEmail !== undefined) setRecipientEmail(json.data.recipientEmail);
      showToast("Alert Settings Saved", "Email notification preferences updated.", "success");
    } catch {
      showToast("Save Failed", "Unable to save email alert preferences.", "error");
    } finally {
      setSaving(false);
    }
  };

  const handleTriggerSend = async (action: "send_test" | "send_digest") => {
    setSendingAction(action);
    try {
      const headers = await getAuthHeaders(true);
      const res = await fetchWithNetworkRetry("/api/v1/notifications/email", {
        method: "POST",
        headers,
        body: JSON.stringify({
          action,
          ...(emailInput.trim() ? { recipientEmail: emailInput.trim() } : {}),
        }),
      });
      const json = (await readJsonSafe(res)) as { success?: boolean; data?: NotificationEmailData } | null;
      if (!res.ok || !json?.success) {
        showToast("Delivery Failed", extractApiErrorMessage(json, "Could not send email alert."), "error");
        return;
      }
      const target = json.data?.recipient || recipientEmail || "your inbox";
      showToast(
        action === "send_test" ? "Test Email Sent" : "Digest Sent",
        `Delivered via Resend to ${target}.`,
        "success"
      );
      await loadStatus();
    } catch {
      showToast("Delivery Failed", "Could not dispatch email.", "error");
    } finally {
      setSendingAction(null);
    }
  };

  return (
    <CompactIntegrationCard
      icon={<Bell size={15} />}
      iconClassName="bg-emerald-500/10 text-emerald-400 border-emerald-500/25"
      title="Email Alerts & Digest"
      subtitle="CC due reminders, budget alerts, anomaly spikes, and weekly digest."
      badge={
        <div className="flex items-center gap-1.5">
          <Badge variant={configured ? "emerald" : "amber"} size="xs">
            {configured ? "Resend Active" : "API Key Missing"}
          </Badge>
          {preview && preview.totalAlerts > 0 && (
            <Badge variant="amber" size="xs">
              {preview.totalAlerts} Alert{preview.totalAlerts === 1 ? "" : "s"}
            </Badge>
          )}
        </div>
      }
      quickActions={
        <Button
          type="button"
          variant="outline"
          size="xs"
          icon={<RefreshCw size={11} />}
          loading={sendingAction === "send_digest"}
          disabled={!configured || Boolean(sendingAction)}
          onClick={() => void handleTriggerSend("send_digest")}
        >
          Digest
        </Button>
      }
    >
      {preview && (
        <div className="grid grid-cols-3 gap-2 text-center">
          <div className="px-2 py-1.5 rounded-lg border border-[var(--app-border-subtle)] bg-[var(--app-card-subtle)]">
            <span className="text-xs font-bold font-mono text-amber-400 mr-1.5">{preview.ccDueCount}</span>
            <span className="text-[10px] text-[var(--app-muted)] uppercase">CC Due</span>
          </div>
          <div className="px-2 py-1.5 rounded-lg border border-[var(--app-border-subtle)] bg-[var(--app-card-subtle)]">
            <span className="text-xs font-bold font-mono text-rose-400 mr-1.5">{preview.budgetAlertCount}</span>
            <span className="text-[10px] text-[var(--app-muted)] uppercase">Budget</span>
          </div>
          <div className="px-2 py-1.5 rounded-lg border border-[var(--app-border-subtle)] bg-[var(--app-card-subtle)]">
            <span className="text-xs font-bold font-mono text-sky-400 mr-1.5">{preview.anomalyCount}</span>
            <span className="text-[10px] text-[var(--app-muted)] uppercase">Spikes</span>
          </div>
        </div>
      )}

      <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 text-xs">
        <label className="flex items-center justify-between px-2.5 py-2 rounded-lg border border-[var(--app-border-subtle)] bg-[var(--app-card-subtle)] cursor-pointer">
          <span className="font-semibold">Enable Automated Alerts</span>
          <input
            type="checkbox"
            checked={prefs.enabled}
            onChange={(e) => setPrefs((p) => ({ ...p, enabled: e.target.checked }))}
            className="rounded accent-emerald-500 cursor-pointer"
          />
        </label>
        <label className="flex items-center justify-between px-2.5 py-2 rounded-lg border border-[var(--app-border-subtle)] bg-[var(--app-card-subtle)] cursor-pointer">
          <span>CC Due Reminders (&le;5d)</span>
          <input
            type="checkbox"
            checked={prefs.creditCardDue}
            onChange={(e) => setPrefs((p) => ({ ...p, creditCardDue: e.target.checked }))}
            className="rounded accent-emerald-500 cursor-pointer"
          />
        </label>
        <label className="flex items-center justify-between px-2.5 py-2 rounded-lg border border-[var(--app-border-subtle)] bg-[var(--app-card-subtle)] cursor-pointer">
          <span>Budget Overrun Alerts</span>
          <input
            type="checkbox"
            checked={prefs.budgetAlerts}
            onChange={(e) => setPrefs((p) => ({ ...p, budgetAlerts: e.target.checked }))}
            className="rounded accent-emerald-500 cursor-pointer"
          />
        </label>
        <label className="flex items-center justify-between px-2.5 py-2 rounded-lg border border-[var(--app-border-subtle)] bg-[var(--app-card-subtle)] cursor-pointer">
          <span>Spikes &amp; Weekly Digest</span>
          <input
            type="checkbox"
            checked={prefs.anomalyAlerts && prefs.weeklyDigest}
            onChange={(e) =>
              setPrefs((p) => ({ ...p, anomalyAlerts: e.target.checked, weeklyDigest: e.target.checked }))
            }
            className="rounded accent-emerald-500 cursor-pointer"
          />
        </label>
      </div>

      <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5 items-end">
        <Input
          label="Recipient Email (defaults to account email)"
          type="email"
          placeholder={recipientEmail || "you@example.com"}
          value={emailInput}
          onChange={(e) => setEmailInput(e.target.value)}
          leftIcon={<Mail size={13} />}
        />
        <div className="flex flex-wrap items-center gap-1.5 justify-end">
          <Button
            type="button"
            variant="secondary"
            size="xs"
            loading={saving}
            disabled={loading}
            onClick={() => void handleSavePrefs(prefs)}
          >
            Save
          </Button>
          <Button
            type="button"
            variant="outline"
            size="xs"
            icon={<Send size={12} />}
            loading={sendingAction === "send_test"}
            disabled={!configured || Boolean(sendingAction)}
            onClick={() => void handleTriggerSend("send_test")}
          >
            Test
          </Button>
          <Button
            type="button"
            variant="primary"
            size="xs"
            icon={<RefreshCw size={12} />}
            loading={sendingAction === "send_digest"}
            disabled={!configured || Boolean(sendingAction)}
            onClick={() => void handleTriggerSend("send_digest")}
          >
            Send Digest
          </Button>
        </div>
      </div>

      {prefs.lastSentAt && (
        <p className="text-[11px] font-mono text-[var(--app-muted)]">
          Last delivered: {new Date(prefs.lastSentAt).toLocaleString("en-IN")}
          {recipientEmail ? ` • To ${recipientEmail}` : ""}
        </p>
      )}
    </CompactIntegrationCard>
  );
}
