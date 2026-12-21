import { createApiRoute } from "@/lib/backend/routeHandler";
import { apiError, apiSuccess } from "@/utils/apiResponse";
import { supabaseAdmin } from "@/utils/supabase/admin";
import { isValidUuid } from "@/lib/backend/queryParams";
import { isMissingRelationError } from "@/utils/supabaseErrors";

export const GET = createApiRoute({
  auth: "required",
  rateLimit: { limit: 60, windowSeconds: 60, keyPrefix: "ai_history_get" },
  handler: async ({ userId, query, req }) => {
    const threadId = query.get("threadId");
    if (threadId) {
      if (!isValidUuid(threadId)) {
        return apiError("Invalid threadId UUID.", "VALIDATION_ERROR", 400, undefined, req);
      }
      const { data: thread } = await supabaseAdmin
        .from("ai_copilot_threads")
        .select("*")
        .eq("id", threadId)
        .eq("user_id", userId!)
        .maybeSingle();
      if (!thread) {
        return apiError("Conversation thread not found.", "NOT_FOUND", 404, undefined, req);
      }
      const { data: messages, error } = await supabaseAdmin
        .from("ai_copilot_messages")
        .select("*")
        .eq("thread_id", threadId)
        .eq("user_id", userId!)
        .order("created_at", { ascending: true })
        .limit(100);
      if (error && !isMissingRelationError(error)) {
        return apiError("Failed to fetch conversation messages.", "DATABASE_ERROR", 500, undefined, req);
      }
      return apiSuccess({ thread, messages: messages || [] }, undefined, 200, req);
    }

    const { data: threads, error } = await supabaseAdmin
      .from("ai_copilot_threads")
      .select("id, title, created_at, updated_at")
      .eq("user_id", userId!)
      .order("updated_at", { ascending: false })
      .limit(25);

    if (error && !isMissingRelationError(error)) {
      return apiError("Failed to load conversation history.", "DATABASE_ERROR", 500, undefined, req);
    }
    return apiSuccess({ threads: threads || [] }, undefined, 200, req);
  },
});

export const DELETE = createApiRoute({
  auth: "required",
  rateLimit: { limit: 30, windowSeconds: 60, failClosed: true, keyPrefix: "ai_history_delete" },
  handler: async ({ userId, query, req }) => {
    const threadId = query.get("threadId");
    if (!threadId || !isValidUuid(threadId)) {
      return apiError("Valid threadId UUID is required.", "VALIDATION_ERROR", 400, undefined, req);
    }

    const { error } = await supabaseAdmin
      .from("ai_copilot_threads")
      .delete()
      .eq("id", threadId)
      .eq("user_id", userId!);
    if (error && !isMissingRelationError(error)) {
      return apiError("Failed to delete conversation thread.", "DATABASE_ERROR", 500, undefined, req);
    }
    return apiSuccess({ deleted: true, threadId }, undefined, 200, req);
  },
});
