import { z } from "zod";
import { createApiRoute } from "@/lib/backend/routeHandler";
import { apiError, apiSuccess } from "@/utils/apiResponse";
import { invalidateUserCaches } from "@/lib/backend/cacheInvalidation";
import { reconcileInternalTransfers } from "@/utils/transfers";

const ReconcileTransfersSchema = z
  .object({
    lookback_days: z.number().int().min(1).max(3650).optional(),
  })
  .optional();

export const POST = createApiRoute({
  auth: "required",
  rateLimit: { limit: 20, windowSeconds: 60, failClosed: true, keyPrefix: "transfers_reconcile" },
  schema: ReconcileTransfersSchema,
  handler: async ({ userId, body, req }) => {
    const lookbackDays = body?.lookback_days ?? 3650;
    const result = await reconcileInternalTransfers(userId!, lookbackDays);

    if (!result.success) {
      return apiError(
        result.error || "Failed to reconcile internal transfers.",
        "DATABASE_ERROR",
        500,
        undefined,
        req
      );
    }

    if (result.transfersReconciled > 0 || result.expensesCleaned > 0 || result.incomeCleaned > 0) {
      await invalidateUserCaches(userId!, [
        "ACCOUNTS",
        "TRANSFERS",
        "EXPENSES",
        "INCOME",
        "LEDGER",
        "PORTFOLIO",
        "ANALYTICS",
      ]);
    }

    return apiSuccess(result, undefined, 200, req);
  },
});
