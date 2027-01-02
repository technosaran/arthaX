import type { EnrichableTransaction } from "@/utils/statementEnricher";
import type { enrichAndIngestInvestmentStatement } from "@/utils/investmentIngestor";

export interface GmailSyncOptions {
  maxMessages?: number;
  afterDate?: string;
  lookbackDays?: number;
  customQuery?: string;
  baseUrl?: string;
  passwords?: string[];
  bankPasswords?: Record<string, string>;
  storePasswords?: boolean;
  retrySavedPasswords?: boolean;
  retryFailedAttachments?: boolean;
  timeBudgetSeconds?: number;
}

export interface GmailSyncResult {
  success: boolean;
  statementsCount: number;
  casStatementsCount?: number;
  investmentTransactionsImported?: number;
  alertTransactionsImported?: number;
  reclassifiedCount?: number;
  skippedPanMismatchCount?: number;
  messagesScanned?: number;
  skippedNonFinancial?: number;
  transactionsImported: number;
  transactionsExtracted?: number;
  duplicatesSkipped: number;
  transfersMatched?: number;
  failedCount?: number;
  accountsCreated?: string[];
  status?: "COMPLETED" | "PARTIAL" | "FAILED";
  error?: string;
  passwordRequired?: boolean;
  passwordBanks?: string[];
  passwordHints?: Record<string, string>;
  passwordRequiredStatements?: Array<{
    fileName: string;
    bankName: string;
    formatHint?: string;
    errorCode?: string;
  }>;
  rateLimited?: boolean;
  retryAfterSeconds?: number;
  timeBudgetExceeded?: boolean;
  serviceUnavailable?: boolean;
  details?: Record<string, unknown>;
}

export interface PriorAttachmentJobState {
  retryCount: number;
  parserVersion: string | null;
}

export interface GmailTransactionPayload extends EnrichableTransaction {
  transaction_date?: string | null;
  value_date?: string | null;
  transaction_reference?: string | null;
  matched_family_member_id?: string | null;
  matched_family_member_name?: string | null;
  channel?: string | null;
  requires_review?: boolean | null;
  tags?: string[] | null;
  raw_metadata?: Record<string, unknown> | null;
  email_metadata?: Record<string, unknown> | null;
  is_card?: boolean | null;
  card_type?: string | null;
  account_last_four?: string | null;
  account_last4?: string | null;
  card_last_four?: string | null;
  card_last4?: string | null;
  bank_name?: string | null;
  message_id?: string | null;
  subject?: string | null;
}

export interface GmailStatementPayload {
  success?: boolean;
  is_cas?: boolean;
  file_name?: string;
  file_hash?: string;
  message_id?: string;
  attachment_id?: string;
  bank_name?: string;
  detected_bank?: string;
  error_code?: string;
  errors?: unknown[];
  parser_version?: string;
  reconciliation_status?: string;
  import_eligible?: boolean;
  email_metadata?: Record<string, unknown> & { message_id?: string; date?: string };
  raw_metadata?: Record<string, unknown>;
  metadata?: Record<string, unknown> & {
    account_number?: string;
    account_number_masked?: string | null;
    account_last_four?: string;
    account_last4?: string;
    account_type?: string;
    statement_period_start?: string;
    statement_period_end?: string;
    opening_balance?: number | string | null;
    closing_balance?: number | string | null;
  };
  validation?: {
    is_valid?: boolean;
    reconciliation_tier?: string;
    ambiguous_rows_count?: number;
    total_credits?: number | string;
    total_debits?: number | string;
    errors?: unknown[];
    warnings?: unknown[];
  };
  transactions?: GmailTransactionPayload[];
  password_hints?: unknown;
  [key: string]: unknown;
}

export type InvestmentStatementArg = Parameters<typeof enrichAndIngestInvestmentStatement>[1];

export interface GmailCasItem extends Omit<InvestmentStatementArg, "source_type" | "file_name" | "file_hash"> {
  is_cas?: boolean;
  file_name?: string;
  file_hash?: string;
  message_id?: string;
  attachment_id?: string;
  detected_bank?: string;
  bank_name?: string;
  source_type?: string;
  error_code?: string;
  errors?: string[];
  email_date?: string;
  email_metadata?: Record<string, unknown> & { message_id?: string; date?: string };
  pan_masked?: string;
  password_hints?: unknown;
  statement_payload?: InvestmentStatementArg & Record<string, unknown>;
  quarantined?: boolean;
  statement_id?: string;
  import_status?: string;
  [key: string]: unknown;
}

export interface PythonGmailSyncResponse {
  rate_limited?: boolean;
  retry_after_seconds?: number;
  time_budget_exceeded?: boolean;
  messages_scanned?: number;
  skipped_non_financial?: number;
  statements?: GmailStatementPayload[];
  investment_statements?: GmailCasItem[];
  alert_transactions?: GmailTransactionPayload[];
  failed_statements?: Array<GmailStatementPayload & { is_cas?: boolean; password_hints?: unknown }>;
  skipped_pan_mismatch?: GmailCasItem[];
  review_required_cas?: GmailCasItem[];
  password_required?: Array<Record<string, unknown>>;
  password_required_count?: number;
  error?: string;
  message?: string;
}

export interface CachedGmailAccount {
  id: string;
  name: string;
  type: string;
  last_four?: string | null;
  classification?: string | null;
}

export const inFlightUserSyncs = new Map<string, Promise<GmailSyncResult>>();
export const gmailQuotaCooldownUntil = new Map<string, number>();

export function resetGmailSyncGuardsForTests(): void {
  inFlightUserSyncs.clear();
  gmailQuotaCooldownUntil.clear();
}

export function getGmailCooldownRemainingSeconds(userId: string): number {
  const until = gmailQuotaCooldownUntil.get(userId);
  if (!until) return 0;
  const remainingMs = until - Date.now();
  if (remainingMs <= 0) {
    gmailQuotaCooldownUntil.delete(userId);
    return 0;
  }
  return Math.ceil(remainingMs / 1000);
}

export function setGmailQuotaCooldown(userId: string, seconds: number): number {
  const clamped = Math.max(30, Math.min(300, Math.round(seconds || 65)));
  gmailQuotaCooldownUntil.set(userId, Date.now() + clamped * 1000);
  return clamped;
}
