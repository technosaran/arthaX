"use client";

import {
  ArrowDownToLine,
  Database,
  ExternalLink,
  FileJson,
  FileSpreadsheet,
  FileText,
  FolderDown,
  Loader2,
  ShieldCheck,
  type LucideIcon,
} from "lucide-react";
import { Badge } from "@/components/ui/Badge";
import { Card } from "@/components/ui/Card";
import { Skeleton } from "@/components/ui/Skeleton";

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

export interface SettingsStatementsTabProps {
  loadingCounts: boolean;
  totalCount: number;
  exportingTarget: string | null;
  datasetRows: SettingsDatasetRow[];
  onExportMasterPDF: () => void;
  onExportAllCSVs: () => void;
  onExportAllJSON: () => void;
}

interface ArchiveExportOption {
  id: string;
  target: string;
  title: string;
  desc: string;
  formatLabel: string;
  icon: LucideIcon;
  iconBoxClass: string;
  badgeClass: string;
  hoverBorderClass: string;
  isExternal?: boolean;
  onClick: () => void;
}

export function SettingsStatementsTab({
  loadingCounts,
  totalCount,
  exportingTarget,
  datasetRows,
  onExportMasterPDF,
  onExportAllCSVs,
  onExportAllJSON,
}: SettingsStatementsTabProps) {
  const populatedCount = datasetRows.filter((ds) => ds.count > 0).length;

  const archiveExports: ArchiveExportOption[] = [
    {
      id: "master_pdf",
      target: "master_pdf",
      title: "Portfolio PDF",
      desc: "Consolidated executive summary & account statements",
      formatLabel: "PDF",
      icon: FileText,
      iconBoxClass:
        "bg-rose-500/10 text-rose-600 dark:text-rose-400 border-rose-500/20",
      badgeClass:
        "bg-rose-500/10 text-rose-700 dark:text-rose-400 border-rose-500/20",
      hoverBorderClass: "hover:border-rose-500/35",
      onClick: onExportMasterPDF,
    },
    {
      id: "xlsx",
      target: "xlsx",
      title: "Excel Workbook",
      desc: "Multi-sheet .xlsx file covering every ledger table",
      formatLabel: "XLSX",
      icon: FileSpreadsheet,
      iconBoxClass:
        "bg-emerald-500/10 text-emerald-600 dark:text-emerald-400 border-emerald-500/20",
      badgeClass:
        "bg-emerald-500/10 text-emerald-700 dark:text-emerald-400 border-emerald-500/20",
      hoverBorderClass: "hover:border-emerald-500/35",
      isExternal: true,
      onClick: () => {
        window.open(
          "/api/v1/workspace/export?format=xlsx&entity=all",
          "_blank",
          "noopener,noreferrer"
        );
      },
    },
    {
      id: "all_csv",
      target: "all_csv",
      title: "All CSV Tables",
      desc: "Download separate raw CSV files for each dataset",
      formatLabel: "CSV",
      icon: FolderDown,
      iconBoxClass:
        "bg-amber-500/10 text-amber-600 dark:text-amber-400 border-amber-500/20",
      badgeClass:
        "bg-amber-500/10 text-amber-700 dark:text-amber-400 border-amber-500/20",
      hoverBorderClass: "hover:border-amber-500/35",
      onClick: onExportAllCSVs,
    },
    {
      id: "all_json",
      target: "all_json",
      title: "Backup JSON",
      desc: "Complete portable snapshot of data & settings",
      formatLabel: "JSON",
      icon: FileJson,
      iconBoxClass:
        "bg-sky-500/10 text-sky-600 dark:text-sky-400 border-sky-500/20",
      badgeClass:
        "bg-sky-500/10 text-sky-700 dark:text-sky-400 border-sky-500/20",
      hoverBorderClass: "hover:border-sky-500/35",
      onClick: onExportAllJSON,
    },
  ];

  const rowActionButtonClass =
    "inline-flex items-center justify-center gap-1.5 h-8 px-3 rounded-lg border border-[var(--app-border)] bg-[var(--app-card)] hover:bg-[var(--app-card-hover)] hover:border-[var(--app-border-hover)] text-xs font-medium text-[var(--app-fg)] transition-all cursor-pointer disabled:opacity-50 disabled:pointer-events-none active:scale-[0.97] fintech-focus";

  return (
    <div className="space-y-6 animate-in fade-in duration-200">
      {/* FULL WORKSPACE ARCHIVES */}
      <Card className="p-5 sm:p-6 space-y-5">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 pb-4 border-b border-[var(--app-border-subtle)]">
          <div className="flex items-start sm:items-center gap-3 min-w-0">
            <div className="w-9 h-9 rounded-xl bg-sky-500/10 text-sky-600 dark:text-sky-400 border border-sky-500/20 flex items-center justify-center flex-shrink-0">
              <FileText size={16} />
            </div>
            <div className="min-w-0">
              <h2 className="text-sm sm:text-base font-bold tracking-tight text-[var(--app-fg)]">
                Statements &amp; Data Exports
              </h2>
              <p className="text-xs text-[var(--app-fg-muted)] mt-0.5">
                Generate consolidated portfolio reports, multi-sheet workbooks, or full workspace backups.
              </p>
            </div>
          </div>

          {loadingCounts ? (
            <Skeleton className="h-6 w-28 rounded-md self-start sm:self-auto" />
          ) : (
            <Badge
              variant="neutral"
              dot
              className="self-start sm:self-auto font-mono tabular-nums"
            >
              {totalCount.toLocaleString()} total records
            </Badge>
          )}
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-4 gap-3">
          {archiveExports.map((item) => {
            const Icon = item.icon;
            const isExporting = exportingTarget === item.target;
            const isDisabled = exportingTarget !== null;

            return (
              <button
                key={item.id}
                type="button"
                disabled={isDisabled}
                onClick={item.onClick}
                title={item.desc}
                className={`group flex flex-col justify-between gap-3.5 p-4 rounded-xl border border-[var(--app-border-subtle)] bg-[var(--app-bg)] hover:bg-[var(--app-card-hover)] ${item.hoverBorderClass} text-left transition-all duration-150 cursor-pointer disabled:opacity-55 disabled:pointer-events-none active:scale-[0.99] fintech-focus`}
              >
                <div className="flex items-center justify-between gap-2 w-full">
                  <div
                    className={`w-9 h-9 rounded-xl border flex items-center justify-center flex-shrink-0 transition-transform duration-150 group-hover:scale-105 ${item.iconBoxClass}`}
                  >
                    {isExporting ? (
                      <Loader2 size={15} className="animate-spin" />
                    ) : (
                      <Icon size={15} />
                    )}
                  </div>

                  <div className="flex items-center gap-1.5">
                    <span
                      className={`text-[10px] font-mono font-semibold px-2 py-0.5 rounded-md border tracking-tight ${item.badgeClass}`}
                    >
                      {item.formatLabel}
                    </span>
                    <span className="text-[var(--app-fg-muted)] group-hover:text-[var(--app-fg)] transition-colors">
                      {item.isExternal ? (
                        <ExternalLink size={13} />
                      ) : (
                        <ArrowDownToLine size={13} />
                      )}
                    </span>
                  </div>
                </div>

                <div className="space-y-1">
                  <div className="text-xs sm:text-sm font-semibold tracking-tight text-[var(--app-fg)] flex items-center justify-between gap-2">
                    <span>{item.title}</span>
                    {isExporting && (
                      <span className="text-[10px] font-mono text-[var(--app-fg-muted)]">
                        Exporting...
                      </span>
                    )}
                  </div>
                  <p className="text-[11px] leading-relaxed text-[var(--app-fg-muted)]">
                    {item.desc}
                  </p>
                </div>
              </button>
            );
          })}
        </div>
      </Card>

      {/* INDIVIDUAL STATEMENTS & LEDGER TABLES */}
      <Card className="p-5 sm:p-6 space-y-4">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 pb-4 border-b border-[var(--app-border-subtle)]">
          <div className="flex items-start sm:items-center gap-3 min-w-0">
            <div className="w-9 h-9 rounded-xl bg-emerald-500/10 text-emerald-600 dark:text-emerald-400 border border-emerald-500/20 flex items-center justify-center flex-shrink-0">
              <Database size={16} />
            </div>
            <div className="min-w-0">
              <h3 className="text-sm sm:text-base font-bold tracking-tight text-[var(--app-fg)]">
                Individual Dataset Statements
              </h3>
              <p className="text-xs text-[var(--app-fg-muted)] mt-0.5">
                Export specific ledger tables as formatted PDF statements or raw CSV spreadsheets.
              </p>
            </div>
          </div>

          {loadingCounts ? (
            <Skeleton className="h-6 w-24 rounded-md self-start sm:self-auto" />
          ) : (
            <Badge
              variant="emerald"
              size="sm"
              className="self-start sm:self-auto font-mono tabular-nums"
            >
              {populatedCount} of {datasetRows.length} active
            </Badge>
          )}
        </div>

        <div className="rounded-xl border border-[var(--app-border-subtle)] bg-[var(--app-bg)] divide-y divide-[var(--app-border-subtle)] overflow-hidden">
          {datasetRows.map((ds) => {
            const Icon = ds.icon;
            const hasRows = ds.count > 0;
            const actions = [
              {
                label: "PDF",
                target: ds.pdfTarget,
                onClick: ds.pdfFn,
                icon: FileText,
                colorClass: "text-rose-600 dark:text-rose-400",
              },
              {
                label: "CSV",
                target: ds.csvTarget,
                onClick: ds.csvFn,
                icon: FileSpreadsheet,
                colorClass: "text-emerald-600 dark:text-emerald-400",
              },
            ];

            return (
              <div
                key={ds.id}
                className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 px-4 py-3.5 hover:bg-[var(--app-card-hover)]/60 transition-colors"
              >
                <div className="flex items-start sm:items-center gap-3.5 min-w-0 flex-1">
                  <div
                    className={`w-9 h-9 rounded-xl border flex items-center justify-center flex-shrink-0 ${ds.iconColor}`}
                  >
                    <Icon size={15} />
                  </div>
                  <div className="min-w-0 space-y-0.5">
                    <div className="text-xs sm:text-sm font-semibold tracking-tight text-[var(--app-fg)] truncate">
                      {ds.name}
                    </div>
                    <p className="text-xs text-[var(--app-fg-muted)] line-clamp-2 sm:line-clamp-1">
                      {ds.desc}
                    </p>
                  </div>
                </div>

                <div className="flex items-center justify-between sm:justify-end gap-2.5 flex-shrink-0 pl-12 sm:pl-0">
                  {loadingCounts ? (
                    <Skeleton className="h-6 w-20 rounded-md" />
                  ) : (
                    <span
                      className={`inline-flex items-center gap-1.5 text-[11px] font-mono tabular-nums px-2.5 py-1 rounded-md border ${
                        hasRows
                          ? "bg-[var(--app-card)] border-[var(--app-border)] text-[var(--app-fg)]"
                          : "bg-[var(--app-card-subtle)] border-[var(--app-border-subtle)] text-[var(--app-fg-muted)] opacity-75"
                      }`}
                      title={`${ds.count} ${ds.count === 1 ? "record" : "records"}`}
                    >
                      <span
                        className={`w-1.5 h-1.5 rounded-full flex-shrink-0 ${
                          hasRows ? "bg-emerald-500" : "bg-[var(--app-fg-muted)]/50"
                        }`}
                      />
                      {ds.count.toLocaleString()}{" "}
                      {ds.count === 1 ? "record" : "records"}
                    </span>
                  )}

                  <div className="flex items-center gap-1.5">
                    {actions.map((action) => {
                      const ActionIcon = action.icon;
                      const isRowExporting = exportingTarget === action.target;
                      return (
                        <button
                          key={action.label}
                          type="button"
                          className={rowActionButtonClass}
                          disabled={exportingTarget !== null}
                          onClick={action.onClick}
                          title={`Export ${ds.name} as ${action.label}`}
                        >
                          {isRowExporting ? (
                            <Loader2
                              size={13}
                              className={`animate-spin ${action.colorClass}`}
                            />
                          ) : (
                            <ActionIcon size={13} className={action.colorClass} />
                          )}
                          <span>{action.label}</span>
                        </button>
                      );
                    })}
                  </div>
                </div>
              </div>
            );
          })}
        </div>

        <div className="flex items-center gap-2 text-[11px] text-[var(--app-fg-muted)] pt-0.5">
          <ShieldCheck
            size={13}
            className="text-emerald-600 dark:text-emerald-400 flex-shrink-0"
          />
          <span>
            Exports are generated on demand from your live workspace ledger using IST (Asia/Kolkata) date stamps.
          </span>
        </div>
      </Card>
    </div>
  );
}
