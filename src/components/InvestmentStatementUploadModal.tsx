"use client";

import React, { useState, useRef } from "react";
import { Upload, FileText, Lock, CheckCircle2, AlertTriangle } from "lucide-react";
import { Modal } from "@/components/ui/Modal";
import { Button } from "@/components/ui/Button";
import { Input } from "@/components/ui/Input";
import { useAuth } from "@/context/AuthContext";
import { useToast } from "@/context/ToastContext";
import { invalidateAllFinancialCache } from "@/utils/cacheClient";

interface InvestmentStatementUploadModalProps {
  isOpen: boolean;
  onClose: () => void;
  onImported: () => void | Promise<void>;
  contextLabel?: string;
}

interface UploadResultSummary {
  statementId?: string | null;
  sourceType: string;
  status: string;
  importStatus?: string;
  reconciliationStatus?: string;
  quarantined?: boolean;
  conflict?: boolean;
  conflicts?: Array<Record<string, unknown>>;
  holdingsAdded: number;
  holdingsUpdated: number;
  transactionsImported: number;
  duplicatesSkipped: number;
  rejectedCount: number;
  warnings: string[];
  alreadyIngested: boolean;
  panMasked?: string | null;
}

export const InvestmentStatementUploadModal: React.FC<InvestmentStatementUploadModalProps> = ({
  isOpen,
  onClose,
  onImported,
  contextLabel = "Stocks, Mutual Funds & Bonds",
}) => {
  const { user } = useAuth();
  const { showToast } = useToast();
  const fileInputRef = useRef<HTMLInputElement>(null);

  const [selectedFile, setSelectedFile] = useState<File | null>(null);
  const [password, setPassword] = useState("");
  const [needsPassword, setNeedsPassword] = useState(false);
  const [passwordHint, setPasswordHint] = useState<string | null>(null);
  const [uploading, setUploading] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [summary, setSummary] = useState<UploadResultSummary | null>(null);

  const resetAndClose = () => {
    setSelectedFile(null);
    if (fileInputRef.current) {
      fileInputRef.current.value = "";
    }
    setPassword("");
    setNeedsPassword(false);
    setPasswordHint(null);
    setErrorMsg(null);
    setSummary(null);
    onClose();
  };

  const handleUpload = async (e?: React.FormEvent) => {
    if (e) e.preventDefault();
    if (!selectedFile) {
      setErrorMsg("Please select a CAS PDF or Broker CSV file.");
      return;
    }

    setUploading(true);
    setErrorMsg(null);

    try {
      const formData = new FormData();
      formData.append("file", selectedFile);
      if (password.trim()) {
        formData.append("password", password.trim());
      }

      const res = await fetch("/api/v1/investments/statements/upload", {
        method: "POST",
        body: formData,
      });
      const json = await res.json();

      if (!res.ok) {
        if (json.code === "PASSWORD_REQUIRED" || json.code === "PASSWORD_INCORRECT") {
          setNeedsPassword(true);
          setPasswordHint(
            json.error ||
              "NSDL/CDSL e-CAS typically uses your 10-character PAN in UPPERCASE; CAMS CAS uses the custom password set during request."
          );
          setErrorMsg(json.code === "PASSWORD_INCORRECT" ? "Incorrect password. Please check and retry." : null);
          return;
        }
        if (res.status === 409 && json.conflict) {
          setSummary({
            statementId: json.statementId || null,
            sourceType: json.sourceType || "CAS",
            status: String(json.status || "REVIEW_REQUIRED"),
            importStatus: String(json.importStatus || "QUARANTINED"),
            reconciliationStatus: String(json.reconciliationStatus || "CONFLICT"),
            quarantined: true,
            conflict: true,
            conflicts: Array.isArray(json.conflicts) ? json.conflicts : [],
            holdingsAdded: 0,
            holdingsUpdated: 0,
            transactionsImported: 0,
            duplicatesSkipped: 0,
            rejectedCount: Number(json.rejectedCount || 0),
            warnings: Array.isArray(json.warnings) ? json.warnings.map(String) : [],
            alreadyIngested: false,
            panMasked: json.panMasked || null,
          });
        }
        setErrorMsg(json.error || "Failed to parse statement.");
        return;
      }

      const payload = json.data || json;
      const isQuarantined = Boolean(payload.quarantined || payload.importStatus === "QUARANTINED");
      setSummary({
        statementId: payload.statementId || null,
        sourceType: payload.sourceType || "CAS",
        status: String(payload.status || "SUCCESS"),
        importStatus: String(payload.importStatus || (isQuarantined ? "QUARANTINED" : "IMPORTED")),
        reconciliationStatus: String(payload.reconciliationStatus || "RECONCILED"),
        quarantined: isQuarantined,
        conflict: Boolean(payload.conflict),
        conflicts: Array.isArray(payload.conflicts) ? payload.conflicts : [],
        holdingsAdded: Number(payload.holdingsAdded || 0),
        holdingsUpdated: Number(payload.holdingsUpdated || 0),
        transactionsImported: Number(payload.transactionsImported || 0),
        duplicatesSkipped: Number(payload.duplicatesSkipped || 0),
        rejectedCount: Number(payload.rejectedCount || 0),
        warnings: Array.isArray(payload.warnings) ? payload.warnings.map(String) : [],
        alreadyIngested: Boolean(payload.alreadyIngested),
        panMasked: payload.panMasked || null,
      });

      if (isQuarantined) {
        showToast(
          "Statement Quarantined for Review",
          "Holdings were NOT imported yet. Review details and click 'Approve & Import' to confirm.",
          "warning"
        );
      } else {
        await invalidateAllFinancialCache(user?.id);
        await onImported();
        showToast(
          "Statement Imported",
          `Imported ${payload.transactionsImported || 0} transaction(s) and updated ${(payload.holdingsAdded || 0) + (payload.holdingsUpdated || 0)} holding(s).`,
          "success"
        );
      }
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : "Upload failed.");
    } finally {
      setUploading(false);
    }
  };

  return (
    <Modal
      isOpen={isOpen}
      onClose={resetAndClose}
      title="Import Investment Statement (CAS / CSV)"
      description={`100% free local parser for ${contextLabel}: CAMS/KFintech CAS PDF, NSDL/CDSL e-CAS PDF, Zerodha Console CSV, or Groww CSV.`}
      size="md"
    >
      <form onSubmit={handleUpload} className="space-y-4">
        <div
          onClick={() => fileInputRef.current?.click()}
          className="border-2 border-dashed border-[var(--app-border)] hover:border-emerald-500/60 rounded-xl p-5 text-center cursor-pointer transition-colors bg-[var(--app-bg)]/40"
        >
          <input
            ref={fileInputRef}
            type="file"
            accept=".pdf,.csv"
            className="hidden"
            onChange={(e) => {
              const f = e.target.files?.[0] || null;
              setSelectedFile(f);
              setSummary(null);
              setErrorMsg(null);
              setNeedsPassword(false);
            }}
          />
          <div className="flex flex-col items-center gap-2">
            {selectedFile ? (
              <>
                <FileText size={24} className="text-emerald-400" />
                <span className="text-xs font-semibold text-[var(--app-fg)]">{selectedFile.name}</span>
                <span className="text-[11px] text-[var(--app-muted)]">
                  {(selectedFile.size / 1024).toFixed(1)} KB — Click to change file
                </span>
              </>
            ) : (
              <>
                <Upload size={24} className="text-[var(--app-muted)]" />
                <span className="text-xs font-semibold text-[var(--app-fg)]">
                  Choose CAS PDF or Broker CSV
                </span>
                <span className="text-[11px] text-[var(--app-muted)]">
                  Supports NSDL/CDSL e-CAS, CAMS/KFintech CAS, Zerodha Tradebook/Holdings, Groww CSV
                </span>
              </>
            )}
          </div>
        </div>

        {needsPassword && (
          <div className="p-3 rounded-xl border border-amber-500/30 bg-amber-500/10 space-y-2">
            <div className="flex items-center gap-2 text-xs font-semibold text-amber-300">
              <Lock size={14} />
              <span>Statement Password Required</span>
            </div>
            {passwordHint && <p className="text-[11px] text-[var(--app-muted)]">{passwordHint}</p>}
            <Input
              type="password"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              placeholder="Enter PDF password (e.g. PAN in UPPERCASE)"
              autoFocus
            />
          </div>
        )}

        {errorMsg && (
          <div className="p-3 rounded-xl border border-rose-500/30 bg-rose-500/10 text-xs text-rose-300 flex items-start gap-2">
            <AlertTriangle size={14} className="mt-0.5 flex-shrink-0" />
            <span>{errorMsg}</span>
          </div>
        )}

        {summary && (
          <div
            className={`p-3.5 rounded-xl border text-xs space-y-1.5 ${
              summary.status === "PARTIAL_SUCCESS" || summary.status === "REVIEW_REQUIRED"
                ? "border-amber-500/30 bg-amber-500/10"
                : "border-emerald-500/30 bg-emerald-500/10"
            }`}
          >
            <div
              className={`flex items-center gap-2 font-semibold ${
                summary.quarantined || summary.status === "PARTIAL_SUCCESS" || summary.status === "REVIEW_REQUIRED"
                  ? "text-amber-300"
                  : "text-emerald-300"
              }`}
            >
              {summary.quarantined || summary.status === "PARTIAL_SUCCESS" || summary.status === "REVIEW_REQUIRED" ? (
                <AlertTriangle size={15} />
              ) : (
                <CheckCircle2 size={15} />
              )}
              <span>
                {summary.quarantined
                  ? summary.conflict
                    ? `Quarantined — Holdings Reconciliation Conflict (${summary.sourceType})`
                    : `Quarantined Pending Review (${summary.sourceType} — ${summary.status})`
                  : summary.alreadyIngested
                    ? "Statement already imported (no duplicates added)"
                    : `Imported (${summary.sourceType} — ${summary.status})`}
              </span>
            </div>
            {summary.quarantined && summary.statementId && !summary.conflict && (
              <div className="pt-1.5">
                <Button
                  type="button"
                  variant="primary"
                  size="sm"
                  disabled={uploading}
                  onClick={async () => {
                    if (!summary.statementId) return;
                    setUploading(true);
                    setErrorMsg(null);
                    try {
                      const approveRes = await fetch(
                        `/api/v1/investments/statements/${summary.statementId}/approve`,
                        {
                          method: "POST",
                          headers: { "Content-Type": "application/json" },
                          body: JSON.stringify({ approvalNote: "Approved manually in upload modal" }),
                        }
                      );
                      const approveJson = await approveRes.json();
                      if (!approveRes.ok) {
                        setErrorMsg(approveJson?.error?.message || approveJson?.error || "Approval failed.");
                        return;
                      }
                      const ap = approveJson.data || approveJson;
                      setSummary({
                        ...summary,
                        quarantined: false,
                        importStatus: ap.importStatus || "APPROVED_IMPORTED",
                        reconciliationStatus: ap.reconciliationStatus || "RECONCILED",
                        holdingsAdded: Number(ap.holdingsAdded || 0),
                        holdingsUpdated: Number(ap.holdingsUpdated || 0),
                        transactionsImported: Number(ap.transactionsImported || 0),
                        duplicatesSkipped: Number(ap.duplicatesSkipped || 0),
                      });
                      await invalidateAllFinancialCache(user?.id);
                      await onImported();
                      showToast("Quarantined Statement Approved", "Statement data imported atomically.", "success");
                    } catch (approveErr) {
                      setErrorMsg(approveErr instanceof Error ? approveErr.message : "Approval failed.");
                    } finally {
                      setUploading(false);
                    }
                  }}
                >
                  Approve & Import Quarantined Statement
                </Button>
              </div>
            )}
            <div className="grid grid-cols-2 gap-1 text-[11px] text-[var(--app-fg)]">
              <span>Holdings added: <strong>{summary.holdingsAdded}</strong></span>
              <span>Holdings updated: <strong>{summary.holdingsUpdated}</strong></span>
              <span>Trades imported: <strong>{summary.transactionsImported}</strong></span>
              <span>Duplicates skipped: <strong>{summary.duplicatesSkipped}</strong></span>
              {summary.rejectedCount > 0 && (
                <span className="col-span-2 text-amber-300">
                  Rejected malformed rows: <strong>{summary.rejectedCount}</strong>
                </span>
              )}
            </div>
            {summary.warnings.length > 0 && (
              <ul className="list-disc list-inside text-[11px] text-amber-200/90 space-y-0.5 pt-1 border-t border-amber-500/20">
                {summary.warnings.slice(0, 4).map((w, idx) => (
                  <li key={idx}>{w}</li>
                ))}
              </ul>
            )}
          </div>
        )}

        <div className="flex justify-end gap-2 pt-2">
          <Button type="button" variant="ghost" size="sm" onClick={resetAndClose}>
            {summary ? "Done" : "Cancel"}
          </Button>
          {!summary && (
            <Button type="submit" variant="primary" size="sm" disabled={!selectedFile || uploading}>
              {uploading ? "Parsing & Reconciling..." : needsPassword ? "Unlock & Import" : "Import Statement"}
            </Button>
          )}
        </div>
      </form>
    </Modal>
  );
};
