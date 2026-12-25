"use client";

import React from "react";
import { Download, FileSpreadsheet, FileText, FolderDown, Loader2, type LucideIcon } from "lucide-react";
import { Badge } from "@/components/ui/Badge";
import { Button } from "@/components/ui/Button";
import { Card } from "@/components/ui/Card";

export interface SettingsDatasetRow {
  id: string;
  name: string;
  desc: string;
  count: number;
  icon: LucideIcon;
  iconColor: string;
  pdfFn: () => void;
  csvFn: () => void;
  pdfTarget: string;
  csvTarget: string;
}

export interface ImportedStatementRow {
  id: string;
  file_name?: string | null;
  bank_name?: string | null;
  account_number_last4?: string | null;
  transactions_count?: number | null;
  status?: string | null;
}

export interface SettingsStatementsTabProps {
  loadingCounts: boolean;
  totalCount: number;
  exportingTarget: string | null;
  datasetRows: SettingsDatasetRow[];
  importedStatements: ImportedStatementRow[];
  rollingBackStmtId: string | null;
  onExportMasterPDF: () => void;
  onExportAllCSVs: () => void;
  onExportAllJSON: () => void;
  onRollbackStatement: (statementId: string) => void;
}

export function SettingsStatementsTab({
  loadingCounts,
  totalCount,
  exportingTarget,
  datasetRows,
  importedStatements,
  rollingBackStmtId,
  onExportMasterPDF,
  onExportAllCSVs,
  onExportAllJSON,
  onRollbackStatement,
}: SettingsStatementsTabProps) {
  return (
    <div className="animate-in fade-in duration-200">
      <Card className="p-3 sm:p-4 space-y-3">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2.5 pb-2.5 border-b border-[var(--app-border-subtle)]">
          <div className="flex items-center gap-2 min-w-0">
            <div className="w-6 h-6 rounded-md bg-sky-500/10 text-sky-700 dark:text-sky-400 border border-sky-500/20 flex items-center justify-center flex-shrink-0">
              <FileText size={13} />
            </div>
            <div className="flex items-center gap-2 min-w-0">
              <h2 className="text-xs font-semibold tracking-tight text-[var(--app-fg)] truncate">Statements & Reports</h2>
              <Badge variant="neutral" size="sm" className="font-mono text-[11px] px-2 py-0.5">
                {loadingCounts ? "..." : `${totalCount} items`}
              </Badge>
            </div>
          </div>

          <div className="flex items-center gap-1.5 flex-wrap sm:flex-nowrap">
            <Button
              variant="secondary"
              size="xs"
              className="h-6.5 px-2.5 text-[11px] font-medium border-[var(--app-border-subtle)] hover:border-[var(--app-border)]"
              icon={exportingTarget === "master_pdf" ? <Loader2 size={11} className="animate-spin text-rose-400" /> : <FileText size={11} className="text-rose-400" />}
              disabled={exportingTarget !== null}
              onClick={onExportMasterPDF}
              title="Export consolidated Master Portfolio PDF"
            >
              Portfolio PDF
            </Button>

            <Button
              variant="secondary"
              size="xs"
              className="h-6.5 px-2.5 text-[11px] font-medium border-[var(--app-border-subtle)] hover:border-[var(--app-border)]"
              icon={exportingTarget === "all_csv" ? <Loader2 size={11} className="animate-spin text-emerald-400" /> : <FolderDown size={11} className="text-emerald-400" />}
              disabled={exportingTarget !== null}
              onClick={onExportAllCSVs}
              title="Export all tables into CSV files"
            >
              All CSVs
            </Button>

            <Button
              variant="secondary"
              size="xs"
              className="h-6.5 px-2.5 text-[11px] font-medium border-[var(--app-border-subtle)] hover:border-[var(--app-border)]"
              icon={exportingTarget === "all_json" ? <Loader2 size={11} className="animate-spin text-sky-400" /> : <Download size={11} className="text-sky-400" />}
              disabled={exportingTarget !== null}
              onClick={onExportAllJSON}
              title="Full workspace JSON backup"
            >
              Backup JSON
            </Button>

            <Button
              variant="secondary"
              size="xs"
              className="h-6.5 px-2.5 text-[11px] font-medium border-[var(--app-border-subtle)] hover:border-[var(--app-border)]"
              icon={<FileSpreadsheet size={11} className="text-emerald-400" />}
              onClick={() => {
                window.open("/api/v1/workspace/export?format=xlsx&entity=all", "_blank", "noopener,noreferrer");
              }}
              title="Export complete multi-sheet Excel Workbook (.xlsx)"
            >
              Excel (.xlsx)
            </Button>
          </div>
        </div>

        <div className="divide-y divide-[var(--app-border-subtle)] rounded-lg border border-[var(--app-border-subtle)] bg-[var(--app-bg)] overflow-hidden">
          {datasetRows.map((ds) => {
            const Icon = ds.icon;
            return (
              <div
                key={ds.id}
                className="flex items-center justify-between px-2.5 py-1.5 sm:px-3 sm:py-2 gap-2 hover:bg-[var(--app-card-hover)] transition-colors"
                title={ds.desc}
              >
                <div className="flex items-center gap-2 min-w-0">
                  <div className={`w-5 h-5 rounded border flex items-center justify-center flex-shrink-0 ${ds.iconColor}`}>
                    <Icon size={11} />
                  </div>
                  <span className="font-medium text-xs tracking-tight truncate text-[var(--app-fg)]">
                    {ds.name}
                  </span>
                  <span className="text-[11px] font-mono text-[var(--app-fg-muted)] bg-[var(--app-card)] px-2 py-0.5 rounded border border-[var(--app-border-subtle)] flex-shrink-0">
                    {ds.count} {ds.count === 1 ? "row" : "rows"}
                  </span>
                </div>

                <div className="flex items-center gap-1.5 flex-shrink-0">
                  <button
                    type="button"
                    className="inline-flex items-center gap-1.5 min-h-10 px-3 text-[11px] font-medium rounded-lg border border-[var(--app-border-subtle)] hover:border-[var(--app-border)] bg-[var(--app-card)] hover:bg-[var(--app-card-hover)] text-[var(--app-fg-muted)] hover:text-[var(--app-fg)] transition-all cursor-pointer disabled:opacity-50 disabled:pointer-events-none active:scale-95 fintech-focus"
                    disabled={exportingTarget !== null}
                    onClick={ds.pdfFn}
                    title={`Export ${ds.name} as PDF`}
                  >
                    {exportingTarget === ds.pdfTarget ? (
                      <Loader2 size={12} className="animate-spin text-rose-700 dark:text-rose-400" />
                    ) : (
                      <FileText size={12} className="text-rose-700 dark:text-rose-400" />
                    )}
                    <span>PDF</span>
                  </button>

                  <button
                    type="button"
                    className="inline-flex items-center gap-1.5 min-h-10 px-3 text-[11px] font-medium rounded-lg border border-[var(--app-border-subtle)] hover:border-[var(--app-border)] bg-[var(--app-card)] hover:bg-[var(--app-card-hover)] text-[var(--app-fg-muted)] hover:text-[var(--app-fg)] transition-all cursor-pointer disabled:opacity-50 disabled:pointer-events-none active:scale-95 fintech-focus"
                    disabled={exportingTarget !== null}
                    onClick={ds.csvFn}
                    title={`Export ${ds.name} as CSV`}
                  >
                    {exportingTarget === ds.csvTarget ? (
                      <Loader2 size={12} className="animate-spin text-emerald-700 dark:text-emerald-400" />
                    ) : (
                      <FileSpreadsheet size={12} className="text-emerald-700 dark:text-emerald-400" />
                    )}
                    <span>CSV</span>
                  </button>
                </div>
              </div>
            );
          })}
        </div>
      </Card>

      <Card className="p-4 sm:p-5 space-y-3 mt-4">
        <div className="flex items-center justify-between gap-2 pb-2 border-b border-[var(--app-border-subtle)]">
          <div>
            <h3 className="text-xs font-bold text-[var(--app-fg)]">Imported Statements History &amp; Rollback</h3>
            <p className="text-[11px] text-[var(--app-muted)]">Audit ingested bank statements or roll back an import safely</p>
          </div>
          <Badge variant="neutral" size="xs">{importedStatements.length} files</Badge>
        </div>
        {importedStatements.length === 0 ? (
          <div className="text-xs text-[var(--app-muted)] py-2">No imported statements recorded yet.</div>
        ) : (
          <div className="divide-y divide-[var(--app-border-subtle)]">
            {importedStatements.slice(0, 12).map((st) => (
              <div key={st.id} className="py-2 flex flex-wrap items-center justify-between gap-2 text-xs">
                <div className="min-w-0">
                  <div className="font-semibold text-[var(--app-fg)] truncate">{st.file_name || st.bank_name || "Statement"}</div>
                  <div className="text-[11px] text-[var(--app-muted)] font-mono">
                    {st.bank_name || "Bank"} {st.account_number_last4 ? `••••${st.account_number_last4}` : ""} • {st.transactions_count ?? 0} txns • {st.status || "IMPORTED"}
                  </div>
                </div>
                <Button
                  type="button"
                  variant="ghost"
                  size="xs"
                  loading={rollingBackStmtId === st.id}
                  onClick={() => void onRollbackStatement(st.id)}
                >
                  Rollback
                </Button>
              </div>
            ))}
          </div>
        )}
      </Card>
    </div>
  );
}
