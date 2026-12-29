"use client";

import React from "react";
import { Info, ShieldCheck } from "lucide-react";
import { Modal } from "@/components/ui/Modal";
import { Badge } from "@/components/ui/Badge";
import { Button } from "@/components/ui/Button";
import type { CalculationProvenancePayload } from "@/hooks/usePortfolioQueries";

export interface CalculationExplainabilityDrawerProps {
  isOpen: boolean;
  onClose: () => void;
  title: string;
  provenance: CalculationProvenancePayload | null | undefined;
}

export function CalculationExplainabilityDrawer({
  isOpen,
  onClose,
  title,
  provenance,
}: CalculationExplainabilityDrawerProps) {
  const explanationObj =
    provenance?.explanation && typeof provenance.explanation === "object"
      ? (provenance.explanation as Record<string, unknown>)
      : null;
  const explanationText =
    typeof provenance?.explanation === "string"
      ? provenance.explanation
      : typeof explanationObj?.summary === "string"
        ? explanationObj.summary
        : null;

  return (
    <Modal
      isOpen={isOpen}
      onClose={onClose}
      title={`Calculation Provenance: ${title}`}
      description="Audit-grade inputs, formula version, currency, rounding policy, and timestamp."
      size="lg"
      footer={
        <div className="flex justify-end">
          <Button type="button" size="xs" variant="outline" onClick={onClose}>
            Close
          </Button>
        </div>
      }
    >
      {!provenance ? (
        <div className="p-4 rounded-xl border border-[var(--app-border-subtle)] bg-[var(--app-bg)] text-xs text-[var(--app-muted)] flex items-center gap-2">
          <Info size={15} className="shrink-0" />
          <span>Run or refresh this calculation to inspect its provenance metadata.</span>
        </div>
      ) : (
        <div className="space-y-4 text-xs">
          <div className="grid grid-cols-2 sm:grid-cols-3 gap-2.5">
            <div className="p-3 rounded-xl border border-[var(--app-border-subtle)] bg-[var(--app-bg)]">
              <div className="text-[10px] font-mono uppercase text-[var(--app-muted)]">Calculation ID</div>
              <div className="font-mono font-semibold mt-0.5 truncate" title={provenance.calculation_id}>
                {provenance.calculation_id || "—"}
              </div>
            </div>
            <div className="p-3 rounded-xl border border-[var(--app-border-subtle)] bg-[var(--app-bg)]">
              <div className="text-[10px] font-mono uppercase text-[var(--app-muted)]">Formula Version</div>
              <div className="font-mono font-semibold mt-0.5">
                {provenance.formula_version || "1.0.0"}
              </div>
            </div>
            <div className="p-3 rounded-xl border border-[var(--app-border-subtle)] bg-[var(--app-bg)]">
              <div className="text-[10px] font-mono uppercase text-[var(--app-muted)]">Authoritative Engine</div>
              <div className="mt-0.5">
                <Badge variant="emerald" size="xs">
                  {provenance.authoritative_engine || "python_afce"}
                </Badge>
              </div>
            </div>
            <div className="p-3 rounded-xl border border-[var(--app-border-subtle)] bg-[var(--app-bg)]">
              <div className="text-[10px] font-mono uppercase text-[var(--app-muted)]">Currency</div>
              <div className="font-mono font-semibold mt-0.5">{provenance.currency || "INR"}</div>
            </div>
            <div className="p-3 rounded-xl border border-[var(--app-border-subtle)] bg-[var(--app-bg)]">
              <div className="text-[10px] font-mono uppercase text-[var(--app-muted)]">Rounding Policy</div>
              <div className="font-mono font-semibold mt-0.5">
                {provenance.rounding_policy || "ROUND_HALF_UP"}
              </div>
            </div>
            <div className="p-3 rounded-xl border border-[var(--app-border-subtle)] bg-[var(--app-bg)]">
              <div className="text-[10px] font-mono uppercase text-[var(--app-muted)]">Timestamp</div>
              <div className="font-mono text-[11px] mt-0.5">
                {provenance.source_timestamp || provenance.calculated_at
                  ? new Date(provenance.source_timestamp || provenance.calculated_at || "").toLocaleString()
                  : "—"}
              </div>
            </div>
          </div>

          {explanationText && (
            <div className="p-3.5 rounded-xl border border-emerald-500/20 bg-emerald-500/5 space-y-1">
              <div className="flex items-center gap-1.5 font-semibold text-emerald-600 dark:text-emerald-400">
                <ShieldCheck size={14} />
                <span>Methodology &amp; Explanation</span>
              </div>
              <p className="text-[var(--app-fg)] leading-relaxed">{explanationText}</p>
            </div>
          )}

          {provenance.inputs && Object.keys(provenance.inputs).length > 0 && (
            <div className="space-y-1.5">
              <div className="text-[10px] font-mono uppercase text-[var(--app-muted)]">Provenance Inputs</div>
              <pre className="p-3 rounded-xl border border-[var(--app-border-subtle)] bg-[var(--app-bg)] font-mono text-[11px] overflow-x-auto max-h-48">
                {JSON.stringify(provenance.inputs, null, 2)}
              </pre>
            </div>
          )}

          {explanationObj && (
            <div className="space-y-1.5">
              <div className="text-[10px] font-mono uppercase text-[var(--app-muted)]">Detailed Trace</div>
              <pre className="p-3 rounded-xl border border-[var(--app-border-subtle)] bg-[var(--app-bg)] font-mono text-[11px] overflow-x-auto max-h-48">
                {JSON.stringify(explanationObj, null, 2)}
              </pre>
            </div>
          )}
        </div>
      )}
    </Modal>
  );
}
