import { supabaseAdmin } from "@/utils/supabase/admin";
import { isMissingColumnError, isMissingRelationError } from "@/utils/supabaseErrors";
import { logger } from "@/utils/logger";
import {
  DEFAULT_TARGET_ALLOCATION,
  type AllocationCategory,
  type AutoSnapshotSchedule,
  type SipPlanItem,
  type SubTargetMap,
  normalizeTargetAllocation,
} from "@/utils/allocationEngine";

export type { AutoSnapshotSchedule };

export interface PortfolioPreferences {
  targetAllocation: Record<AllocationCategory, number>;
  subTargets: SubTargetMap;
  sipBudget: number;
  sipPlan: SipPlanItem[];
  autoSnapshotSchedule: AutoSnapshotSchedule;
}

export const DEFAULT_PORTFOLIO_PREFERENCES: PortfolioPreferences = {
  targetAllocation: { ...DEFAULT_TARGET_ALLOCATION },
  subTargets: {},
  sipBudget: 50000,
  sipPlan: [],
  autoSnapshotSchedule: "off",
};

export async function readPortfolioPreferences(userId: string): Promise<{
  prefs: PortfolioPreferences;
  persisted: boolean;
}> {
  const { data, error } = await supabaseAdmin
    .from("user_settings")
    .select("retirement_assumptions")
    .eq("id", userId)
    .maybeSingle();

  if (error) {
    if (isMissingColumnError(error, ["retirement_assumptions"]) || isMissingRelationError(error)) {
      return { prefs: { ...DEFAULT_PORTFOLIO_PREFERENCES }, persisted: false };
    }
    logger.error("Failed to read portfolio preferences", "UserPreferences", error, { userId });
    throw new Error("Failed to load portfolio preferences from database.");
  }

  const retObj =
    data?.retirement_assumptions && typeof data.retirement_assumptions === "object"
      ? (data.retirement_assumptions as Record<string, unknown>)
      : {};
  const rawPrefs =
    retObj.portfolio_preferences && typeof retObj.portfolio_preferences === "object"
      ? (retObj.portfolio_preferences as Record<string, unknown>)
      : {};

  const targetAllocation = normalizeTargetAllocation(
    (rawPrefs.targetAllocation as Partial<Record<string, number>> | undefined) ?? null
  );
  const subTargets =
    rawPrefs.subTargets && typeof rawPrefs.subTargets === "object"
      ? (rawPrefs.subTargets as SubTargetMap)
      : {};
  const sipBudget =
    typeof rawPrefs.sipBudget === "number" && Number.isFinite(rawPrefs.sipBudget) && rawPrefs.sipBudget >= 0
      ? rawPrefs.sipBudget
      : DEFAULT_PORTFOLIO_PREFERENCES.sipBudget;
  const sipPlan = Array.isArray(rawPrefs.sipPlan) ? (rawPrefs.sipPlan as SipPlanItem[]) : [];
  const schedule = rawPrefs.autoSnapshotSchedule;
  const autoSnapshotSchedule: AutoSnapshotSchedule =
    schedule === "weekly" || schedule === "biweekly" || schedule === "monthly" ? schedule : "off";

  return {
    prefs: {
      targetAllocation,
      subTargets,
      sipBudget,
      sipPlan,
      autoSnapshotSchedule,
    },
    persisted: true,
  };
}

export async function writePortfolioPreferences(
  userId: string,
  patch: Partial<PortfolioPreferences>
): Promise<{ prefs: PortfolioPreferences; persisted: boolean }> {
  const { data: existingRow, error: readErr } = await supabaseAdmin
    .from("user_settings")
    .select("name, retirement_assumptions")
    .eq("id", userId)
    .maybeSingle();

  if (readErr) {
    if (isMissingColumnError(readErr, ["retirement_assumptions"]) || isMissingRelationError(readErr)) {
      return {
        prefs: { ...DEFAULT_PORTFOLIO_PREFERENCES, ...patch },
        persisted: false,
      };
    }
    logger.error("Failed to read existing user settings for preferences update", "UserPreferences", readErr, { userId });
    throw new Error("Failed to read portfolio preferences.");
  }

  const currentRet =
    existingRow?.retirement_assumptions && typeof existingRow.retirement_assumptions === "object"
      ? (existingRow.retirement_assumptions as Record<string, unknown>)
      : {};
  const existingPrefs = (await readPortfolioPreferences(userId)).prefs;
  const mergedPrefs: PortfolioPreferences = {
    ...existingPrefs,
    ...patch,
  };

  const nextRet = {
    ...currentRet,
    portfolio_preferences: mergedPrefs,
  };

  const { error: upsertErr } = await supabaseAdmin.from("user_settings").upsert(
    {
      id: userId,
      name: existingRow?.name || "User",
      retirement_assumptions: nextRet,
      updated_at: new Date().toISOString(),
    },
    { onConflict: "id" }
  );

  if (upsertErr) {
    if (isMissingColumnError(upsertErr, ["retirement_assumptions"]) || isMissingRelationError(upsertErr)) {
      return { prefs: mergedPrefs, persisted: false };
    }
    logger.error("Failed to save portfolio preferences", "UserPreferences", upsertErr, { userId });
    throw new Error("Failed to persist portfolio preferences.");
  }

  return { prefs: mergedPrefs, persisted: true };
}
