import { supabaseAdmin } from "@/utils/supabase/admin";
import { safeServerErrorMessage } from "@/utils/apiResponse";
import { isValidUuid } from "./queryParams";

export interface AccountOwnershipResult {
  valid: boolean;
  reason?: "INVALID_UUID" | "NOT_FOUND_OR_FORBIDDEN" | "DATABASE_ERROR";
  message?: string;
}

/**
 * Verifies that `accountId` is a valid UUID and belongs to `userId` in `public.accounts`.
 * Required for every server-side route using `supabaseAdmin` (which bypasses RLS).
 */
export async function verifyUserAccountOwnership(
  userId: string,
  accountId: string | null | undefined
): Promise<AccountOwnershipResult> {
  if (!accountId) {
    return { valid: true };
  }

  const trimmed = accountId.trim();
  if (!isValidUuid(trimmed)) {
    return {
      valid: false,
      reason: "INVALID_UUID",
      message: "Invalid account_id format. Expected UUID.",
    };
  }

  const { data, error } = await supabaseAdmin
    .from("accounts")
    .select("id")
    .eq("id", trimmed)
    .eq("user_id", userId)
    .maybeSingle();

  if (error) {
    return {
      valid: false,
      reason: "DATABASE_ERROR",
      message: safeServerErrorMessage(
        `Failed to verify account ownership: ${error.message}`,
        "Failed to verify account ownership."
      ),
    };
  }

  if (!data?.id) {
    return {
      valid: false,
      reason: "NOT_FOUND_OR_FORBIDDEN",
      message: "Account not found or does not belong to the authenticated user.",
    };
  }

  return { valid: true };
}
