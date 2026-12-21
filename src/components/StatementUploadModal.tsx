"use client";

import { useState } from "react";
import { Upload, FileText, CheckCircle2, AlertTriangle, Lock } from "lucide-react";
import { Modal } from "@/components/ui/Modal";
import { Button } from "@/components/ui/Button";
import { useToast } from "@/context/ToastContext";
import { readJsonSafe } from "@/utils/apiClient";

interface StatementUploadModalProps {
  isOpen: boolean;
  onClose: () => void;
  onSuccess?: () => void;
  defaultStatementKind?: "bank" | "investment";
}

export default function StatementUploadModal({
  isOpen,
  onClose,
  onSuccess,
  defaultStatementKind = "bank",
}: StatementUploadModalProps) {
  const { showToast } = useToast();
  const [kind, setKind] = useState<"bank" | "investment">(defaultStatementKind);
  const [file, setFile] = useState<File | null>(null);
  const [password, setPassword] = useState("");
  const [confirmImportChecked, setConfirmImportChecked] = useState(true);
  const [uploading, setUploading] = useState(false);
  const [result, setResult] = useState<{
    ok: boolean;
    message: string;
    details?: string;
    reviewRequired?: boolean;
  } | null>(null);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!file) {
      showToast("Please select a statement file (.pdf, .csv, or .xlsx).", "warning");
      return;
    }

    setUploading(true);
    setResult(null);
    try {
      const formData = new FormData();
      formData.append("file", file);
      if (password.trim()) {
        formData.append("password", password.trim());
      }

      const endpoint =
        kind === "bank" ? "/api/v1/statements/upload" : "/api/v1/investments/statements/upload";
      const res = await fetch(endpoint, {
        method: "POST",
        body: formData,
      });

      const payload = (await readJsonSafe(res)) as Record<string, unknown> | null;
      if (!res.ok) {
        const msg =
          (typeof payload?.error === "string" && payload.error) ||
          (typeof payload?.message === "string" && payload.message) ||
          `Upload failed (${res.status})`;
        const code = typeof payload?.code === "string" ? payload.code : undefined;
        setResult({
          ok: false,
          message: msg,
          details: code ? `Code: ${code}` : undefined,
          reviewRequired: code === "REVIEW_REQUIRED" || code === "DISCREPANCY",
        });
        showToast(msg, "error");
        return;
      }

      const data = (payload?.data as Record<string, unknown> | undefined) || payload || {};
      const imported = Number(data.importedCount ?? data.transactionsCount ?? 0);
      const reviewReq = Boolean(data.reviewRequired || data.status === "REVIEW_REQUIRED");

      setResult({
        ok: true,
        message: reviewReq
          ? "Statement parsed and queued for your verification."
          : `Statement ingested successfully (${imported} entries processed).`,
        details: typeof data.bankName === "string" ? `Detected source: ${data.bankName}` : undefined,
        reviewRequired: reviewReq,
      });
      showToast(reviewReq ? "Statement queued for review." : "Statement uploaded!", "success");
      onSuccess?.();
    } catch (err) {
      const msg = err instanceof Error ? err.message : "Network error during upload.";
      setResult({ ok: false, message: msg });
      showToast(msg, "error");
    } finally {
      setUploading(false);
    }
  };

  return (
    <Modal
      isOpen={isOpen}
      onClose={onClose}
      title="Upload Financial Statement"
      description="Import Bank, Credit Card, CAS (CAMS/KFintech/NSDL/CDSL), or Broker statements (.pdf, .csv, .xlsx)."
      size="md"
    >
      <form onSubmit={handleSubmit} className="space-y-4">
        <div className="grid grid-cols-2 gap-2">
          <button
            type="button"
            onClick={() => setKind("bank")}
            className={`px-3 py-2 rounded-xl border text-xs font-semibold transition-colors cursor-pointer ${
              kind === "bank"
                ? "border-emerald-500/50 bg-emerald-500/10 text-emerald-600 dark:text-emerald-400"
                : "border-[var(--app-border)] text-[var(--app-muted)] hover:text-[var(--app-fg)]"
            }`}
          >
            Bank / Credit Card
          </button>
          <button
            type="button"
            onClick={() => setKind("investment")}
            className={`px-3 py-2 rounded-xl border text-xs font-semibold transition-colors cursor-pointer ${
              kind === "investment"
                ? "border-emerald-500/50 bg-emerald-500/10 text-emerald-600 dark:text-emerald-400"
                : "border-[var(--app-border)] text-[var(--app-muted)] hover:text-[var(--app-fg)]"
            }`}
          >
            CAS / Broker (PDF, CSV, XLSX)
          </button>
        </div>

        <label className="block p-5 rounded-2xl border-2 border-dashed border-[var(--app-border)] hover:border-emerald-500/50 transition-colors cursor-pointer text-center space-y-2">
          <Upload size={22} className="mx-auto text-[var(--app-accent)]" />
          <div className="text-xs font-semibold text-[var(--app-fg)]">
            {file ? file.name : "Choose statement file (.pdf, .csv, .xlsx)"}
          </div>
          <div className="text-[11px] text-[var(--app-muted)]">
            Max 3.2 MB on serverless web upload. Never stores raw file passwords in plaintext.
          </div>
          <input
            type="file"
            accept=".pdf,.csv,.xlsx,application/pdf,text/csv,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
            className="hidden"
            onChange={(e) => {
              setFile(e.target.files?.[0] || null);
              setResult(null);
            }}
          />
        </label>

        <div className="space-y-1.5">
          <label className="flex items-center gap-1.5 text-xs font-medium text-[var(--app-fg)]">
            <Lock size={12} className="text-[var(--app-muted)]" />
            <span>PDF Password (optional)</span>
          </label>
          <input
            type="password"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            placeholder="Only required for encrypted bank/CAS PDFs"
            className="w-full px-3 py-2 rounded-xl border border-[var(--app-border)] bg-[var(--app-bg)] text-xs text-[var(--app-fg)] focus:outline-none focus:ring-2 focus:ring-emerald-500/40"
          />
        </div>

        {file && (
          <div className="p-3 rounded-xl border border-[var(--app-border-subtle)] bg-[var(--app-card-subtle)] text-[11px] space-y-2">
            <div className="font-semibold text-[var(--app-fg)]">Pre-Import Verification &amp; Quarantine Policy</div>
            <div className="text-[var(--app-muted)]">
              File: <span className="font-mono text-[var(--app-fg)]">{file.name}</span> ({(file.size / 1024).toFixed(1)} KB) • Mode:{" "}
              <span className="font-semibold">{kind === "bank" ? "Bank / Credit Card" : "CAS / Broker Investment"}</span>. Low-confidence or mismatched balances are quarantined for review and never silently overwrite existing ledger entries.
            </div>
            <label className="flex items-center gap-2 cursor-pointer text-[var(--app-fg)]">
              <input
                type="checkbox"
                checked={confirmImportChecked}
                onChange={(e) => setConfirmImportChecked(e.target.checked)}
              />
              <span>I confirm this statement belongs to my portfolio and wish to run duplicate-safe ingestion.</span>
            </label>
          </div>
        )}

        {result && (
          <div
            className={`p-3 rounded-xl border text-xs flex items-start gap-2.5 ${
              result.ok
                ? "border-emerald-500/30 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300"
                : "border-rose-500/30 bg-rose-500/10 text-rose-700 dark:text-rose-300"
            }`}
          >
            {result.ok ? (
              <CheckCircle2 size={16} className="shrink-0 mt-0.5" />
            ) : (
              <AlertTriangle size={16} className="shrink-0 mt-0.5" />
            )}
            <div className="space-y-0.5">
              <div className="font-semibold">{result.message}</div>
              {result.details && <div className="text-[11px] opacity-85">{result.details}</div>}
            </div>
          </div>
        )}

        <div className="flex items-center justify-end gap-2 pt-2">
          <Button type="button" variant="ghost" size="sm" onClick={onClose}>
            Close
          </Button>
          <Button
            type="submit"
            variant="primary"
            size="sm"
            loading={uploading}
            disabled={!file || !confirmImportChecked}
            icon={<FileText size={14} />}
          >
            {uploading ? "Processing..." : "Process & Reconcile"}
          </Button>
        </div>
      </form>
    </Modal>
  );
}
