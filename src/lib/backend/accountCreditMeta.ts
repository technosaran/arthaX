import { redis } from "@/utils/redis";
import { isMissingColumnError as isMissingColumnErrorShared } from "@/utils/supabaseErrors";

export interface AccountCreditMeta {
  credit_limit?: number | null;
  billing_cycle_day?: number | null;
  payment_due_day?: number | null;
  reward_points?: number | null;
  apr_pct?: number | null;
  min_due_pct?: number | null;
  min_due_floor?: number | null;
  annual_fee?: number | null;
  late_fee?: number | null;
  fee_waiver_spend?: number | null;
  reward_point_value_inr?: number | null;
  utilization_alert_pct?: number | null;
  nominee_name?: string | null;
  nominee_relation?: string | null;
}

const META_KEY_PREFIX = "arthax:account_cc_meta:v1";

function userMetaKey(userId: string): string {
  return `${META_KEY_PREFIX}:${userId}`;
}

export function isMissingColumnError(err: { code?: string; message?: string } | null | undefined): boolean {
  return isMissingColumnErrorShared(err, [
    "credit_limit",
    "billing_cycle_day",
    "payment_due_day",
    "reward_points",
    "apr_pct",
    "min_due_pct",
    "min_due_floor",
    "annual_fee",
    "late_fee",
    "fee_waiver_spend",
    "reward_point_value_inr",
    "utilization_alert_pct",
    "nominee_name",
    "nominee_relation",
  ]);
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
  if (patch.apr_pct !== undefined) merged.apr_pct = patch.apr_pct;
  if (patch.min_due_pct !== undefined) merged.min_due_pct = patch.min_due_pct;
  if (patch.min_due_floor !== undefined) merged.min_due_floor = patch.min_due_floor;
  if (patch.annual_fee !== undefined) merged.annual_fee = patch.annual_fee;
  if (patch.late_fee !== undefined) merged.late_fee = patch.late_fee;
  if (patch.fee_waiver_spend !== undefined) merged.fee_waiver_spend = patch.fee_waiver_spend;
  if (patch.reward_point_value_inr !== undefined) merged.reward_point_value_inr = patch.reward_point_value_inr;
  if (patch.utilization_alert_pct !== undefined) merged.utilization_alert_pct = patch.utilization_alert_pct;
  if (patch.nominee_name !== undefined) merged.nominee_name = patch.nominee_name;
  if (patch.nominee_relation !== undefined) merged.nominee_relation = patch.nominee_relation;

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
    apr_pct:
      rec.apr_pct !== undefined && rec.apr_pct !== null
        ? Number(rec.apr_pct)
        : meta?.apr_pct ?? null,
    min_due_pct:
      rec.min_due_pct !== undefined && rec.min_due_pct !== null
        ? Number(rec.min_due_pct)
        : meta?.min_due_pct ?? null,
    min_due_floor:
      rec.min_due_floor !== undefined && rec.min_due_floor !== null
        ? Number(rec.min_due_floor)
        : meta?.min_due_floor ?? null,
    annual_fee:
      rec.annual_fee !== undefined && rec.annual_fee !== null
        ? Number(rec.annual_fee)
        : meta?.annual_fee ?? null,
    late_fee:
      rec.late_fee !== undefined && rec.late_fee !== null
        ? Number(rec.late_fee)
        : meta?.late_fee ?? null,
    fee_waiver_spend:
      rec.fee_waiver_spend !== undefined && rec.fee_waiver_spend !== null
        ? Number(rec.fee_waiver_spend)
        : meta?.fee_waiver_spend ?? null,
    reward_point_value_inr:
      rec.reward_point_value_inr !== undefined && rec.reward_point_value_inr !== null
        ? Number(rec.reward_point_value_inr)
        : meta?.reward_point_value_inr ?? null,
    utilization_alert_pct:
      rec.utilization_alert_pct !== undefined && rec.utilization_alert_pct !== null
        ? Number(rec.utilization_alert_pct)
        : meta?.utilization_alert_pct ?? null,
    nominee_name:
      typeof rec.nominee_name === "string" ? rec.nominee_name : meta?.nominee_name ?? null,
    nominee_relation:
      typeof rec.nominee_relation === "string" ? rec.nominee_relation : meta?.nominee_relation ?? null,
  };
}
