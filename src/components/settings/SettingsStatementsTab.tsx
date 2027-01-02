"use client";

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
  const headerButtonClass =
    "h-6 px-2 text-[10px] font-medium border-[var(--app-border-subtle)] hover:border-[var(--app-border)]";
  const rowExportButtonClass =
    "inline-flex items-center gap-1 h-6 px-2 text-[10px] font-medium rounded-md border border-[var(--app-border-subtle)] hover:border-[var(--app-border)] bg-[var(--app-card)] hover:bg-[var(--app-card-hover)] text-[var(--app-fg-muted)] hover:text-[var(--app-fg)] transition-all cursor-pointer disabled:opacity-50 disabled:pointer-events-none active:scale-95 fintech-focus";

  return (
    <div className="animate-in fade-in duration-200">
      <Card className="p-2.5 sm:p-3 space-y-2">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 pb-2 border-b border-[var(--app-border-subtle)]">
          <div className="flex items-center gap-1.5 min-w-0">
            <div className="w-5 h-5 rounded bg-sky-500/10 text-sky-700 dark:text-sky-400 border border-sky-500/20 flex items-center justify-center flex-shrink-0">
              <FileText size={11} />
            </div>
            <div className="flex items-center gap-1.5 min-w-0">
              <h2 className="text-xs font-semibold tracking-tight text-[var(--app-fg)] truncate">
                Statements &amp; Reports
              </h2>
              <Badge variant="neutral" size="xs" className="font-mono text-[10px] px-1.5 py-0">
                {loadingCounts ? "..." : `${totalCount} items`}
              </Badge>
            </div>
          </div>

          <div className="flex items-center gap-1 flex-wrap sm:flex-nowrap">
            <Button
              variant="secondary"
              size="xs"
              className={headerButtonClass}
              icon={exportingTarget === "master_pdf" ? <Loader2 size={10} className="animate-spin text-rose-400" /> : <FileText size={10} className="text-rose-400" />}
              disabled={exportingTarget !== null}
              onClick={onExportMasterPDF}
              title="Export consolidated Master Portfolio PDF"
            >
              Portfolio PDF
            </Button>

            <Button
              variant="secondary"
              size="xs"
              className={headerButtonClass}
              icon={exportingTarget === "all_csv" ? <Loader2 size={10} className="animate-spin text-emerald-400" /> : <FolderDown size={10} className="text-emerald-400" />}
              disabled={exportingTarget !== null}
              onClick={onExportAllCSVs}
              title="Export all tables into CSV files"
            >
              All CSVs
            </Button>

            <Button
              variant="secondary"
              size="xs"
              className={headerButtonClass}
              icon={exportingTarget === "all_json" ? <Loader2 size={10} className="animate-spin text-sky-400" /> : <Download size={10} className="text-sky-400" />}
              disabled={exportingTarget !== null}
              onClick={onExportAllJSON}
              title="Full workspace JSON backup"
            >
              Backup JSON
            </Button>

            <Button
              variant="secondary"
              size="xs"
              className={headerButtonClass}
              icon={<FileSpreadsheet size={10} className="text-emerald-400" />}
              onClick={() => {
                window.open("/api/v1/workspace/export?format=xlsx&entity=all", "_blank", "noopener,noreferrer");
              }}
              title="Export complete multi-sheet Excel Workbook (.xlsx)"
            >
              Excel (.xlsx)
            </Button>
          </div>
        </div>

        <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-1.5">
          {datasetRows.map((ds) => {
            const Icon = ds.icon;
            const actions = [
              {
                label: "PDF",
                target: ds.pdfTarget,
                onClick: ds.pdfFn,
                icon: FileText,
                colorClass: "text-rose-700 dark:text-rose-400",
              },
              {
                label: "CSV",
                target: ds.csvTarget,
                onClick: ds.csvFn,
                icon: FileSpreadsheet,
                colorClass: "text-emerald-700 dark:text-emerald-400",
              },
            ];
            return (
              <div
                key={ds.id}
                className="flex items-center justify-between px-2 py-1 rounded-lg border border-[var(--app-border-subtle)] bg-[var(--app-bg)] hover:bg-[var(--app-card-hover)] gap-2 transition-colors min-w-0"
                title={ds.desc}
              >
                <div className="flex items-center gap-1.5 min-w-0">
                  <div className={`w-5 h-5 rounded border flex items-center justify-center flex-shrink-0 ${ds.iconColor}`}>
                    <Icon size={10} />
                  </div>
                  <span className="font-medium text-[11px] tracking-tight truncate text-[var(--app-fg)]" title={ds.name}>
                    {ds.name}
                  </span>
                  <span
                    className="text-[10px] font-mono text-[var(--app-fg-muted)] bg-[var(--app-card)] px-1.5 py-0 rounded border border-[var(--app-border-subtle)] flex-shrink-0 tabular-nums"
                    title={`${ds.count} ${ds.count === 1 ? "row" : "rows"}`}
                  >
                    {ds.count}
                  </span>
                </div>

                <div className="flex items-center gap-1 flex-shrink-0">
                  {actions.map((action) => {
                    const ActionIcon = action.icon;
                    return (
                      <button
                        key={action.label}
                        type="button"
                        className={rowExportButtonClass}
                        disabled={exportingTarget !== null}
                        onClick={action.onClick}
                        title={`Export ${ds.name} as ${action.label}`}
                      >
                        {exportingTarget === action.target ? (
                          <Loader2 size={10} className={`animate-spin ${action.colorClass}`} />
                        ) : (
                          <ActionIcon size={10} className={action.colorClass} />
                        )}
                        <span>{action.label}</span>
                      </button>
                    );
                  })}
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
