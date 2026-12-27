export interface SupabaseErrorLike {
  code?: string | null;
  message?: string | null;
}

/**
 * Returns true when PostgREST or PostgreSQL reports an undefined column (`42703` / `PGRST204`),
 * optionally matching specific column-name hints in the error message.
 */
export function isMissingColumnError(
  err: SupabaseErrorLike | null | undefined,
  columnHints?: readonly string[]
): boolean {
  if (!err) return false;
  const code = String(err.code || "").toUpperCase();
  if (code === "42703" || code === "PGRST204") return true;

  const msg = String(err.message || "").toLowerCase();
  if (columnHints && columnHints.length > 0 && columnHints.some((hint) => msg.includes(hint.toLowerCase()))) {
    return true;
  }
  return msg.includes("column") && (msg.includes("does not exist") || msg.includes("schema cache"));
}

/**
 * Returns true when PostgREST or PostgreSQL reports an undefined table/relation (`42P01` / `PGRST205`).
 */
export function isMissingRelationError(err: SupabaseErrorLike | null | undefined): boolean {
  if (!err) return false;
  const code = String(err.code || "").toUpperCase();
  if (code === "42P01" || code === "PGRST205") return true;

  const msg = String(err.message || "").toLowerCase();
  return msg.includes("does not exist") || msg.includes("could not find the table");
}

/**
 * Returns true when PostgREST or PostgreSQL reports an undefined RPC / function (`PGRST202` / `42883`).
 */
export function isMissingRpcError(err: SupabaseErrorLike | null | undefined): boolean {
  if (!err) return false;
  const code = String(err.code || "").toUpperCase();
  if (code === "PGRST202" || code === "42883") return true;

  const msg = String(err.message || "").toLowerCase();
  return msg.includes("could not find the function") || msg.includes("does not exist");
}

/**
 * Returns true when PostgREST or PostgreSQL reports either a missing relation or missing column.
 */
export function isMissingRelationOrColumnError(
  err: SupabaseErrorLike | null | undefined,
  columnHints?: readonly string[]
): boolean {
  return isMissingRelationError(err) || isMissingColumnError(err, columnHints);
}
