import { redis } from "@/utils/redis";

export interface AccountCreditMeta {
  credit_limit?: number | null;
  billing_cycle_day?: number | null;
  payment_due_day?: number | null;
  reward_points?: number | null;
}

const META_KEY_PREFIX = "arthax:account_cc_meta:v1";

function userMetaKey(userId: string): string {
  return `${META_KEY_PREFIX}:${userId}`;
}

export function isMissingColumnError(err: { code?: string; message?: string } | null | undefined): boolean {
  if (!err) return false;
  const msg = String(err.message || "").toLowerCase();
  const code = String(err.code || "").toUpperCase();
  return (
    code === "42703" ||
    code === "PGRST204" ||
    msg.includes("credit_limit") ||
    msg.includes("billing_cycle_day") ||
    msg.includes("payment_due_day") ||
    msg.includes("reward_points") ||
    msg.includes("column") && msg.includes("does not exist")
  );
}

export async function getUserAccountCreditMetaMap(
  userId: string
): Promise<Record<string, AccountCreditMeta>> {
  if (!redis) return {};
  try {
    const raw = await redis.get<Record<string, AccountCreditMeta>>(userMetaKey(userId));
    return raw && typeof raw === "object" ? raw : {};
  } catch {
    return {};
  }
}

export async function setAccountCreditMetaFallback(
  userId: string,
  accountId: string,
  patch: AccountCreditMeta
): Promise<AccountCreditMeta> {
  const existingMap = await getUserAccountCreditMetaMap(userId);
  const current = existingMap[accountId] || {};
  const merged: AccountCreditMeta = { ...current };

  if (patch.credit_limit !== undefined) merged.credit_limit = patch.credit_limit;
  if (patch.billing_cycle_day !== undefined) merged.billing_cycle_day = patch.billing_cycle_day;
  if (patch.payment_due_day !== undefined) merged.payment_due_day = patch.payment_due_day;
  if (patch.reward_points !== undefined) merged.reward_points = patch.reward_points;

  existingMap[accountId] = merged;
  if (!redis) return merged;
  try {
    // 180-day TTL fallback store when DB migration is not yet applied
    await redis.set(userMetaKey(userId), existingMap, { ex: 60 * 60 * 24 * 180 });
  } catch {
    // Non-fatal fallback
  }
  return merged;
}

export async function deleteAccountCreditMetaFallback(userId: string, accountId: string): Promise<void> {
  if (!redis) return;
  const existingMap = await getUserAccountCreditMetaMap(userId);
  if (!(accountId in existingMap)) return;
  delete existingMap[accountId];
  try {
    await redis.set(userMetaKey(userId), existingMap, { ex: 60 * 60 * 24 * 180 });
  } catch {
    // Non-fatal
  }
}

export function mergeAccountRowWithCreditMeta<T extends Record<string, unknown>>(
  row: T,
  meta?: AccountCreditMeta
): T & AccountCreditMeta {
  const rec = row as Record<string, unknown>;
  return {
    ...row,
    credit_limit:
      rec.credit_limit !== undefined && rec.credit_limit !== null
        ? Number(rec.credit_limit)
        : meta?.credit_limit ?? null,
    billing_cycle_day:
      rec.billing_cycle_day !== undefined && rec.billing_cycle_day !== null
        ? Number(rec.billing_cycle_day)
        : meta?.billing_cycle_day ?? null,
    payment_due_day:
      rec.payment_due_day !== undefined && rec.payment_due_day !== null
        ? Number(rec.payment_due_day)
        : meta?.payment_due_day ?? null,
    reward_points:
      rec.reward_points !== undefined && rec.reward_points !== null
        ? Number(rec.reward_points)
        : meta?.reward_points ?? null,
  };
}
