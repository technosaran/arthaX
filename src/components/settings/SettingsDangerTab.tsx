"use client";

import React from "react";
import { AlertTriangle, Download, FileText, Loader2, ShieldCheck, Trash2 } from "lucide-react";
import { Badge } from "@/components/ui/Badge";
import { Button } from "@/components/ui/Button";
import { Card } from "@/components/ui/Card";
import { Input } from "@/components/ui/Input";
import { Modal } from "@/components/ui/Modal";

export interface SettingsDangerCounts {
  accounts: number;
  income: number;
  expenses: number;
  budgets: number;
  ledger: number;
  total: number;
}

export interface SettingsDangerTabProps {
  loadingCounts: boolean;
  counts: SettingsDangerCounts;
  exportingTarget: string | null;
  onExportAllJSON: () => void;
  onExportMasterPDF: () => void;
  onOpenWipeModal: () => void;
  onOpenDeleteAccountModal: () => void;
}

export function SettingsDangerTab({
  loadingCounts,
  counts,
  exportingTarget,
  onExportAllJSON,
  onExportMasterPDF,
  onOpenWipeModal,
  onOpenDeleteAccountModal,
}: SettingsDangerTabProps) {
  return (
    <div className="space-y-6 animate-in fade-in duration-200">
      <Card className="p-6 sm:p-7 space-y-5 shadow-sm transition-all border-rose-500/30">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 pb-4 border-b border-rose-500/20">
          <div className="flex items-center gap-3">
            <div className="w-9 h-9 rounded-xl bg-rose-500/10 text-rose-400 border border-rose-500/30 flex items-center justify-center flex-shrink-0">
              <AlertTriangle size={16} />
            </div>
            <div>
              <div className="flex items-center gap-2">
                <h2 className="text-sm font-bold tracking-tight text-rose-700 dark:text-rose-400">
                  Danger Zone: Delete All Data
                </h2>
                <Badge variant="rose">Irreversible</Badge>
              </div>
              <p className="text-xs text-[var(--app-fg-muted)] mt-0.5">
                Permanently delete all transactions, accounts, budgets, and family data.
              </p>
            </div>
          </div>

          <Badge variant="rose" className="self-start sm:self-auto font-mono">
            {loadingCounts ? "..." : counts.total} Total Records
          </Badge>
        </div>

        <div className="p-4 sm:p-5 rounded-xl border border-rose-500/20 bg-[var(--app-bg)] flex flex-col sm:flex-row sm:items-center justify-between gap-4">
          <div className="space-y-1.5 max-w-xl">
            <div className="font-bold text-xs text-rose-700 dark:text-rose-300">
              Delete All Data &amp; Reset Account
            </div>
            <p className="text-xs text-[var(--app-fg-muted)] leading-relaxed">
              Deletes all expenses, income records, transfers, category budgets, family records, and custom accounts. Cash balance will reset to ₹0.00. This action cannot be undone.
            </p>

            <div className="flex items-center gap-3 pt-1 text-[11px] font-mono text-[var(--app-fg-muted)] flex-wrap">
              <span>• {counts.ledger} Transactions</span>
              <span>• {counts.accounts} Accounts</span>
              <span>• {counts.budgets} Budgets</span>
            </div>
          </div>

          <Button
            variant="danger"
            size="md"
            icon={<Trash2 size={14} />}
            onClick={onOpenWipeModal}
          >
            Wipe Entire Data
          </Button>
        </div>

        <div className="p-4 sm:p-5 rounded-xl border border-rose-500/30 bg-[var(--app-bg)] flex flex-col sm:flex-row sm:items-center justify-between gap-4">
          <div className="space-y-1 max-w-xl">
            <div className="font-bold text-xs text-rose-700 dark:text-rose-300">
              Close &amp; Delete ArthaX Account Permanently
            </div>
            <p className="text-xs text-[var(--app-fg-muted)] leading-relaxed">
              Wipes all ledger, portfolio, wealth vault, and integration token records, revokes MCP keys, and deletes your ArthaX authentication profile.
            </p>
          </div>

          <Button
            variant="danger"
            size="md"
            icon={<AlertTriangle size={14} />}
            onClick={onOpenDeleteAccountModal}
          >
            Delete Account
          </Button>
        </div>
      </Card>

      <Card className="p-6 space-y-4 text-xs">
        <div className="flex items-center gap-2.5 font-bold text-sm">
          <ShieldCheck size={16} className="text-emerald-700 dark:text-emerald-400" />
          <span>Safeguards &amp; Export Options Prior to Deletion</span>
        </div>
        <p className="text-[var(--app-fg-muted)] leading-relaxed">
          Before initiating a master wipe, we strongly encourage generating an offline JSON backup or downloading your consolidated CSV statements. Once the wipe is processed, all data will be permanently expunged from the PostgreSQL database and Redis caching layer.
        </p>
        <div className="flex items-center gap-3 pt-1 flex-wrap">
          <Button
            variant="outline"
            size="sm"
            className="border-emerald-500/30 text-emerald-700 dark:text-emerald-400 hover:bg-emerald-500/10"
            icon={<Download size={13} />}
            disabled={exportingTarget !== null}
            onClick={onExportAllJSON}
          >
            Download Complete JSON Backup
          </Button>
          <Button
            variant="outline"
            size="sm"
            className="border-rose-500/30 text-rose-700 dark:text-rose-400 hover:bg-rose-500/10"
            icon={<FileText size={13} />}
            disabled={exportingTarget !== null}
            onClick={onExportMasterPDF}
          >
            Download Master Portfolio PDF
          </Button>
        </div>
      </Card>
    </div>
  );
}

export interface SettingsDangerModalsProps {
  counts: SettingsDangerCounts;
  exportingTarget: string | null;
  wipeModalOpen: boolean;
  setWipeModalOpen: (open: boolean) => void;
  wipeConfirmationInput: string;
  setWipeConfirmationInput: (val: string) => void;
  isWiping: boolean;
  onMasterWipe: () => void;
  deleteAccountModalOpen: boolean;
  setDeleteAccountModalOpen: (open: boolean) => void;
  deleteAccountConfirmationInput: string;
  setDeleteAccountConfirmationInput: (val: string) => void;
  isDeletingAccount: boolean;
  onDeleteAccount: () => void;
  onExportAllJSON: () => void;
}

export function SettingsDangerModals({
  counts,
  exportingTarget,
  wipeModalOpen,
  setWipeModalOpen,
  wipeConfirmationInput,
  setWipeConfirmationInput,
  isWiping,
  onMasterWipe,
  deleteAccountModalOpen,
  setDeleteAccountModalOpen,
  deleteAccountConfirmationInput,
  setDeleteAccountConfirmationInput,
  isDeletingAccount,
  onDeleteAccount,
  onExportAllJSON,
}: SettingsDangerModalsProps) {
  return (
    <>
      <Modal
        isOpen={wipeModalOpen}
        onClose={() => !isWiping && setWipeModalOpen(false)}
        title="Delete All Data"
        description="This action is permanent and cannot be undone."
        size="lg"
      >
        <div className="space-y-5">
          <div className="p-4 rounded-xl border border-rose-500/30 bg-rose-500/10 space-y-2 text-xs">
            <div className="font-bold text-rose-700 dark:text-rose-300 flex items-center gap-1.5">
              <span>Are you absolutely certain?</span>
            </div>
            <p className="leading-relaxed text-rose-950 dark:text-rose-200">
              You are about to delete all data from your account. The following records will be permanently removed:
            </p>
            <ul className="list-disc list-inside space-y-1 pl-1 font-mono text-[11px] text-rose-800 dark:text-rose-200">
              <li>All Expenses &amp; Receipts ({counts.expenses} items)</li>
              <li>All Income Records ({counts.income} items)</li>
              <li>All Account Transfers</li>
              <li>All Category Budgets ({counts.budgets} items)</li>
              <li>All Family Members &amp; Transfer Records</li>
              <li>All Linked Accounts &amp; Balances</li>
              <li>All Transaction History</li>
            </ul>
          </div>

          <div className="p-3.5 rounded-xl border border-[var(--app-border-subtle)] bg-[var(--app-bg)] flex flex-wrap items-center justify-between gap-3 text-xs">
            <div className="min-w-0">
              <div className="font-semibold text-xs">Recommended: Download Backup</div>
              <div className="text-[11px] text-[var(--app-fg-muted)] truncate">Save a complete JSON snapshot prior to wiping.</div>
            </div>
            <Button
              variant="outline"
              size="xs"
              className="min-h-10 border-emerald-500/30 text-emerald-700 dark:text-emerald-400 hover:bg-emerald-500/10"
              icon={exportingTarget === "all_json" ? <Loader2 size={12} className="animate-spin text-emerald-700 dark:text-emerald-400" /> : <Download size={12} />}
              disabled={exportingTarget !== null || isWiping}
              onClick={onExportAllJSON}
            >
              Download JSON
            </Button>
          </div>

          <div className="space-y-2">
            <Input
              label={
                <span>
                  To confirm, type <span className="font-mono text-rose-700 dark:text-rose-400 font-extrabold select-all">DELETE</span> in the box below:
                </span>
              }
              value={wipeConfirmationInput}
              onChange={(e) => setWipeConfirmationInput(e.target.value)}
              disabled={isWiping}
              placeholder='Type "DELETE"'
              autoFocus
            />
          </div>

          <div className="flex items-center justify-end gap-3 pt-2 border-t border-[var(--app-border-subtle)]">
            <Button
              type="button"
              variant="outline"
              size="md"
              disabled={isWiping}
              onClick={() => setWipeModalOpen(false)}
            >
              Cancel
            </Button>

            <Button
              type="button"
              variant="danger"
              size="md"
              loading={isWiping}
              disabled={wipeConfirmationInput.trim().toUpperCase() !== "DELETE" || isWiping}
              icon={<Trash2 size={14} />}
              onClick={onMasterWipe}
            >
              Permanently Wipe Everything
            </Button>
          </div>
        </div>
      </Modal>

      <Modal
        isOpen={deleteAccountModalOpen}
        onClose={() => !isDeletingAccount && setDeleteAccountModalOpen(false)}
        title="Permanently Delete Account"
        description="This removes all your data, connected tokens, and login identity permanently."
        size="lg"
      >
        <div className="space-y-5">
          <div className="p-4 rounded-xl border border-rose-500/30 bg-rose-500/10 space-y-2 text-xs">
            <div className="font-bold text-rose-700 dark:text-rose-300">
              Irreversible Account Termination
            </div>
            <p className="leading-relaxed text-rose-950 dark:text-rose-200">
              Please download a JSON or PDF backup before proceeding. Your workspace records, OAuth integrations, MCP tokens, and login identity will be deleted immediately.
            </p>
          </div>

          <Input
            label={
              <span>
                Type <span className="font-mono text-rose-700 dark:text-rose-400 font-extrabold select-all">DELETE MY ACCOUNT</span> to confirm:
              </span>
            }
            value={deleteAccountConfirmationInput}
            onChange={(e) => setDeleteAccountConfirmationInput(e.target.value)}
            disabled={isDeletingAccount}
            placeholder='Type "DELETE MY ACCOUNT"'
          />

          <div className="flex items-center justify-end gap-3 pt-2 border-t border-[var(--app-border-subtle)]">
            <Button
              type="button"
              variant="outline"
              size="md"
              disabled={isDeletingAccount}
              onClick={() => setDeleteAccountModalOpen(false)}
            >
              Cancel
            </Button>
            <Button
              type="button"
              variant="danger"
              size="md"
              loading={isDeletingAccount}
              disabled={deleteAccountConfirmationInput.trim().toUpperCase() !== "DELETE MY ACCOUNT" || isDeletingAccount}
              icon={<Trash2 size={14} />}
              onClick={onDeleteAccount}
            >
              Permanently Delete Account
            </Button>
          </div>
        </div>
      </Modal>
    </>
  );
}
