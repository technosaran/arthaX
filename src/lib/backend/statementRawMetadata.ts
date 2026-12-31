/**
 * Builds canonical bank statement raw_metadata payloads using values produced by
 * Python AFCE's statement_validator (never recomputing reconciliation math in TS).
 */
export function buildStatementRawMetadata(params: {
  parserRawMetadata?: Record<string, unknown> | null;
  validation?: Record<string, unknown> | null;
  reconciliationTier?: string | null;
  emailMetadata?: Record<string, unknown> | null;
}): Record<string, unknown> {
  const parserMeta = { ...(params.parserRawMetadata || {}) };
  delete parserMeta.original_bytes_b64;

  const validation = params.validation || {};
  const toFiniteOrNull = (val: unknown): number | null => {
    if (typeof val === "number" && Number.isFinite(val)) return val;
    if (typeof val === "string" && val.trim() !== "") {
      const parsed = Number(val);
      return Number.isFinite(parsed) ? parsed : null;
    }
    return null;
  };

  const calculatedClosing = toFiniteOrNull(validation.calculated_closing_balance);
  const discrepancyAmount = toFiniteOrNull(validation.discrepancy_amount);
  const reportedCredits = toFiniteOrNull(validation.reported_total_credits);
  const reportedDebits = toFiniteOrNull(validation.reported_total_debits);

  return {
    ...(params.emailMetadata || {}),
    parser_raw_metadata: parserMeta,
    ...(calculatedClosing !== null ? { calculated_closing_balance: calculatedClosing } : {}),
    ...(discrepancyAmount !== null ? { discrepancy_amount: discrepancyAmount } : {}),
    ...(reportedCredits !== null ? { reported_total_credits: reportedCredits } : {}),
    ...(reportedDebits !== null ? { reported_total_debits: reportedDebits } : {}),
    ...(params.reconciliationTier ? { reconciliation_tier: params.reconciliationTier } : {}),
    validation_errors: Array.isArray(validation.errors) ? validation.errors : [],
    validation_warnings: Array.isArray(validation.warnings) ? validation.warnings : [],
  };
}
