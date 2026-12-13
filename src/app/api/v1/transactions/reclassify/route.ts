import { NextRequest } from "next/server";
import { supabaseAdmin } from "@/utils/supabase/admin";
import { apiSuccess } from "@/utils/apiResponse";
import { createApiRoute } from "@/lib/backend/routeHandler";
import { invalidateUserCaches } from "@/lib/backend/cacheInvalidation";
import { reclassifyUserTransactions } from "@/lib/backend/reclassifyTransactions";

export const maxDuration = 60;

export const POST = createApiRoute({
  rateLimit: { limit: 20, windowSeconds: 60 },
  handler: async ({ userId, req }: { userId?: string | null; req: NextRequest }) => {
    const result = await reclassifyUserTransactions(supabaseAdmin, userId!);

    if (result.updated > 0) {
      await invalidateUserCaches(userId!, ["EXPENSES", "INCOME", "LEDGER", "ANALYTICS"]);
    }

    return apiSuccess(result, undefined, 200, req);
  },
});
