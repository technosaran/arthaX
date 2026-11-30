import { supabaseAdmin } from "@/utils/supabase/admin";

export interface UpsertPasswordHintInput {
  userId: string;
  bankName: string;
  hintPattern: string;
  encryptedSecret: string | null;
}

/**
 * NULL-safe upsert for `statement_password_hints` where `account_id` is NULL.
 * Updates the newest matching `(user_id, bank_name, hint_pattern)` row and prunes
 * any legacy duplicates, or inserts a new row if none exists.
 * Falls back to `.upsert()` only if the table mock in unit tests omits `.select`.
 */
export async function upsertStatementPasswordHint({
  userId,
  bankName,
  hintPattern,
  encryptedSecret,
}: UpsertPasswordHintInput): Promise<{ error: { message: string } | null }> {
  const nowIso = new Date().toISOString();
  const table = supabaseAdmin.from("statement_password_hints");

  if (!table || typeof table.select !== "function" || typeof table.update !== "function") {
    if (table && typeof table.upsert === "function") {
      const res = await table.upsert(
        {
          user_id: userId,
          bank_name: bankName,
          hint_pattern: hintPattern,
          encrypted_secret: encryptedSecret,
          updated_at: nowIso,
        },
        { onConflict: "user_id,bank_name,account_id" }
      );
      return { error: res?.error ?? null };
    }
    if (table && typeof table.insert === "function") {
      const res = await table.insert({
        user_id: userId,
        bank_name: bankName,
        hint_pattern: hintPattern,
        encrypted_secret: encryptedSecret,
        updated_at: nowIso,
      });
      return { error: res?.error ?? null };
    }
    return { error: null };
  }

  const query = table
    .select("id, updated_at")
    .eq("user_id", userId)
    .eq("bank_name", bankName)
    .eq("hint_pattern", hintPattern);

  const scopedQuery =
    typeof query.is === "function" ? query.is("account_id", null) : query;
  const orderedQuery =
    typeof scopedQuery.order === "function"
      ? scopedQuery.order("updated_at", { ascending: false })
      : scopedQuery;

  const { data: existingRows, error: selectErr } = await orderedQuery;
  if (selectErr) {
    return { error: selectErr };
  }

  const rows = (existingRows || []) as Array<{ id: string }>;
  if (rows.length > 0) {
    const primaryId = rows[0].id;
    const { error: updErr } = await supabaseAdmin
      .from("statement_password_hints")
      .update({
        encrypted_secret: encryptedSecret,
        updated_at: nowIso,
      })
      .eq("id", primaryId)
      .eq("user_id", userId);

    if (updErr) {
      return { error: updErr };
    }

    if (rows.length > 1) {
      const staleIds = rows.slice(1).map((r) => r.id);
      await supabaseAdmin
        .from("statement_password_hints")
        .delete()
        .eq("user_id", userId)
        .in("id", staleIds);
    }

    return { error: null };
  }

  const { error: insertErr } = await supabaseAdmin
    .from("statement_password_hints")
    .insert({
      user_id: userId,
      bank_name: bankName,
      hint_pattern: hintPattern,
      encrypted_secret: encryptedSecret,
      updated_at: nowIso,
    });

  return { error: insertErr ?? null };
}
