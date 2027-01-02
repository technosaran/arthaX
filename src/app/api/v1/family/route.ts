import { z } from "zod";
import { createApiRoute } from "@/lib/backend/routeHandler";
import { supabaseAdmin } from "@/utils/supabase/admin";
import { apiError, apiNotFound, apiSuccess, safeServerErrorMessage } from "@/utils/apiResponse";
import { invalidateUserCaches } from "@/lib/backend/cacheInvalidation";
import { verifyUserAccountOwnership } from "@/lib/backend/accountOwnership";
import { fetchAllPagedRows, isValidUuid } from "@/lib/backend/queryParams";
import { syncFamilyMemberCurrentSpending } from "@/lib/backend/familySpending";
import { postExpenseJournal } from "@/lib/backend/ledgerJournal";
import { isMissingColumnError } from "@/utils/supabaseErrors";
import { roundMoney } from "@/utils/money";
import { getLocalDateString } from "@/utils/monthUtils";
import { isFamilyTransfer } from "@/utils/expenseFilter";
import { buildFamilyMemberTag } from "@/utils/familyMatcher";
import { logger } from "@/utils/logger";

const MemberFieldsSchema = z.object({
  name: z.string().trim().min(1, "Member name is required").max(100),
  relationship: z.string().trim().min(1).max(60).default("Family"),
  role: z.enum(["admin", "member", "dependent", "viewer"]).default("member"),
  monthly_allowance: z.number().finite().min(0).max(100_000_000).default(0),
  avatar_color: z.string().trim().max(30).default("#10B981"),
  phone: z.string().trim().max(30).optional().nullable(),
  email: z.string().trim().max(120).optional().nullable(),
  notes: z.string().max(500).optional().nullable(),
  upi_vpa: z.string().trim().max(200).optional().nullable(),
  aliases: z.array(z.string().trim().min(1).max(100)).max(20).optional().nullable(),
});

const LogFamilyTransferSchema = z.object({
  action: z.literal("log_transfer"),
  member_id: z.string().uuid("Invalid family member ID"),
  amount: z.number().finite().positive("Transfer amount must be greater than 0").max(100_000_000),
  account_id: z.string().uuid("Invalid account ID").optional().nullable(),
  transfer_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Date must be YYYY-MM-DD").optional(),
  notes: z.string().max(500).optional().nullable(),
  new_spending: z.number().finite().min(0).optional(),
});

const AssignFamilyTransferSchema = z.object({
  action: z.literal("assign_transfer"),
  expense_id: z.string().uuid("Invalid expense ID"),
  member_id: z.string().uuid("Invalid family member ID"),
});

const CreateFamilyPostSchema = z.union([
  LogFamilyTransferSchema,
  AssignFamilyTransferSchema,
  MemberFieldsSchema.extend({
    action: z.literal("create_member").optional(),
  }),
]);

const UpdateFamilyMemberSchema = z
  .object({
    id: z.string().uuid("Invalid member UUID"),
    name: z.string().trim().min(1).max(100).optional(),
    relationship: z.string().trim().min(1).max(60).optional(),
    role: z.enum(["admin", "member", "dependent", "viewer"]).optional(),
    monthly_allowance: z.number().finite().min(0).max(100_000_000).optional(),
    current_spending: z.number().finite().min(0).max(100_000_000).optional(),
    avatar_color: z.string().trim().max(30).optional(),
    phone: z.string().trim().max(30).optional().nullable(),
    email: z.string().trim().max(120).optional().nullable(),
    notes: z.string().max(500).optional().nullable(),
    upi_vpa: z.string().trim().max(200).optional().nullable(),
    aliases: z.array(z.string().trim().min(1).max(100)).max(20).optional().nullable(),
  })
  .refine(
    (d) =>
      d.name !== undefined ||
      d.relationship !== undefined ||
      d.role !== undefined ||
      d.monthly_allowance !== undefined ||
      d.current_spending !== undefined ||
      d.avatar_color !== undefined ||
      d.phone !== undefined ||
      d.email !== undefined ||
      d.notes !== undefined ||
      d.upi_vpa !== undefined ||
      d.aliases !== undefined,
    { message: "At least one updatable field is required." }
  );

export const GET = createApiRoute({
  auth: "required",
  rateLimit: { limit: 120, windowSeconds: 60 },
  handler: async ({ userId, req }) => {
    const [mRes, aRes, expRes] = await Promise.all([
      supabaseAdmin
        .from("family_members")
        .select("*")
        .eq("user_id", userId!)
        .order("created_at", { ascending: true }),
      supabaseAdmin
        .from("accounts")
        .select("id, name, type, balance")
        .eq("user_id", userId!)
        .order("name", { ascending: true }),
      fetchAllPagedRows<{
        id: string;
        amount: number | string;
        expense_date: string;
        title: string;
        notes?: string | null;
        category?: string | null;
        account_id?: string | null;
        tags?: string[] | null;
        created_at?: string;
      }>(() =>
        supabaseAdmin
          .from("expenses")
          .select("id, amount, expense_date, title, notes, category, account_id, tags, created_at")
          .eq("user_id", userId!)
          .or("category.eq.Family & Child Care,title.ilike.%Money sent to%,tags.cs.{family},tags.cs.{family_support}")
          .order("expense_date", { ascending: false })
          .order("id", { ascending: false })
      ),
    ]);

    if (mRes.error || aRes.error || expRes.error) {
      const err = mRes.error || aRes.error || expRes.error;
      const errCode =
        err &&
        typeof err === "object" &&
        "code" in err &&
        ((err as { code?: unknown }).code === "PAGINATION_LIMIT_EXCEEDED" ||
          (err as { code?: unknown }).code === "PAGINATION_CONCURRENCY_ERROR")
          ? String((err as { code: unknown }).code)
          : "DATABASE_ERROR";
      logger.error("Failed to fetch family data", "FamilyAPI", err, { userId, code: errCode });
      return apiError(
        errCode === "DATABASE_ERROR"
          ? "Failed to load family tracking data."
          : (err as { message?: string }).message || "Family pagination safety check failed.",
        errCode,
        500,
        undefined,
        req
      );
    }

    const members = (mRes.data || []).map((item) => ({
      ...(item as Record<string, unknown>),
      monthly_allowance: Number((item as Record<string, unknown>).monthly_allowance) || 0,
      current_spending: Number((item as Record<string, unknown>).current_spending) || 0,
    }));

    const accounts = (aRes.data || []).map((acc) => ({
      id: acc.id,
      name: acc.name,
      type: acc.type,
      balance: Number(acc.balance) || 0,
    }));

    const expenses = (expRes.data || [])
      .filter((e) => isFamilyTransfer(e) || e.category === "Family & Child Care")
      .map((e) => ({
        id: e.id,
        amount: Number(e.amount) || 0,
        expense_date: e.expense_date,
        title: e.title,
        category: e.category ?? null,
        notes: e.notes ?? null,
        account_id: e.account_id ?? null,
        tags: e.tags || [],
        created_at: e.created_at,
      }));

    return apiSuccess({ members, accounts, expenses }, undefined, 200, req);
  },
});

export const POST = createApiRoute({
  auth: "required",
  rateLimit: { limit: 60, windowSeconds: 60, failClosed: true },
  idempotent: true,
  schema: CreateFamilyPostSchema,
  handler: async ({ userId, body, req }) => {
    if ("action" in body && body.action === "log_transfer") {
      const { data: member, error: memErr } = await supabaseAdmin
        .from("family_members")
        .select("id, name, relationship, current_spending")
        .eq("id", body.member_id)
        .eq("user_id", userId!)
        .maybeSingle();

      if (memErr) {
        logger.error("Failed to fetch family member for transfer", "FamilyAPI", memErr, { userId });
        return apiError("Could not record money transfer to family member.", "DATABASE_ERROR", 500, undefined, req);
      }
      if (!member) {
        return apiNotFound("Family member not found or unauthorized.", req);
      }

      if (body.account_id) {
        const ownership = await verifyUserAccountOwnership(userId!, body.account_id);
        if (!ownership.valid) {
          return apiError(
            ownership.message || "Forbidden account_id",
            "FORBIDDEN",
            ownership.reason === "DATABASE_ERROR" ? 500 : 403,
            undefined,
            req
          );
        }
      }

      const effectiveDate = body.transfer_date || getLocalDateString(new Date(), "Asia/Kolkata");
      const amount = roundMoney(body.amount);

      const { data: rpcResult, error: expError } = await supabaseAdmin.rpc("fn_record_expense_atomic", {
        p_user_id: userId!,
        p_title: `Money sent to ${member.name}`,
        p_amount: amount,
        p_category: "Family & Child Care",
        p_account_id: body.account_id || null,
        p_expense_date: effectiveDate,
        p_notes: body.notes?.trim() || `Family support transfer to ${member.name} (${member.relationship})`,
        p_tags: ["family", "transfer", buildFamilyMemberTag(String(member.id))],
      });

      if (expError) {
        logger.error("Failed to record family transfer expense RPC", "FamilyAPI", expError, { userId });
        return apiError("Could not record money transfer to family member.", "DATABASE_ERROR", 500, undefined, req);
      }

      const createdExpenseId = (rpcResult as { expense_id?: string } | null)?.expense_id;
      if (createdExpenseId) {
        await postExpenseJournal({
          userId: userId!,
          expenseId: createdExpenseId,
          accountId: body.account_id || null,
          amount,
          date: effectiveDate,
          title: `Money sent to ${member.name}`,
          category: "Family & Child Care",
        });
      }

      const syncResult = await syncFamilyMemberCurrentSpending(userId!, [String(member.id)]);

      await invalidateUserCaches(
        userId!,
        ["ACCOUNTS", "EXPENSES", "LEDGER", "BUDGETS", "PORTFOLIO", "ANALYTICS", "FAMILY_MEMBERS"],
        { monthPrefix: effectiveDate.slice(0, 7) }
      );

      if (!syncResult.ok) {
        return apiSuccess(
          {
            expense: rpcResult,
            member_id: member.id,
            current_spending: null,
            spending_sync: {
              status: "failed",
              error: safeServerErrorMessage(syncResult.error, "Family spending sync failed."),
            },
          },
          undefined,
          201,
          req
        );
      }

      return apiSuccess(
        {
          expense: rpcResult,
          member_id: member.id,
          current_spending: syncResult.totals[String(member.id)] ?? 0,
          spending_sync: { status: "synced", month: syncResult.month },
        },
        undefined,
        201,
        req
      );
    }

    if ("action" in body && body.action === "assign_transfer") {
      const [memberRes, expenseRes] = await Promise.all([
        supabaseAdmin
          .from("family_members")
          .select("id, name, relationship")
          .eq("id", body.member_id)
          .eq("user_id", userId!)
          .maybeSingle(),
        supabaseAdmin
          .from("expenses")
          .select("id, title, notes, tags, expense_date")
          .eq("id", body.expense_id)
          .eq("user_id", userId!)
          .maybeSingle(),
      ]);

      if (memberRes.error || expenseRes.error) {
        logger.error("Failed to fetch member or expense for assignment", "FamilyAPI", memberRes.error || expenseRes.error, { userId });
        return apiError("Could not link transfer to family member.", "DATABASE_ERROR", 500, undefined, req);
      }
      if (!memberRes.data) {
        return apiNotFound("Family member not found or unauthorized.", req);
      }
      if (!expenseRes.data) {
        return apiNotFound("Transfer expense not found or unauthorized.", req);
      }

      const member = memberRes.data;
      const exp = expenseRes.data;
      const existingTags = Array.isArray(exp.tags) ? exp.tags : [];
      const nextTags = Array.from(
        new Set([
          ...existingTags.filter((t: string) => !t.startsWith("family_member:")),
          "family",
          "family_support",
          buildFamilyMemberTag(String(member.id)),
        ])
      );
      const nextTitle = `Money sent to ${member.name}`;
      const nextNotes =
        exp.notes?.trim() ||
        (exp.title && exp.title.trim().toLowerCase() !== nextTitle.toLowerCase()
          ? exp.title.trim()
          : `Family support transfer to ${member.name} (${member.relationship})`);

      const { error: updErr } = await supabaseAdmin
        .from("expenses")
        .update({
          category: "Family & Child Care",
          title: nextTitle,
          notes: nextNotes,
          tags: nextTags,
        })
        .eq("id", exp.id)
        .eq("user_id", userId!);

      if (updErr) {
        logger.error("Failed updating expense during family member assignment", "FamilyAPI", updErr, { userId });
        return apiError("Could not link transfer to family member.", "DATABASE_ERROR", 500, undefined, req);
      }

      const syncResult = await syncFamilyMemberCurrentSpending(userId!, [String(member.id)]);
      const monthPrefix =
        typeof exp.expense_date === "string" ? exp.expense_date.slice(0, 7) : undefined;
      await invalidateUserCaches(
        userId!,
        ["ACCOUNTS", "EXPENSES", "LEDGER", "BUDGETS", "PORTFOLIO", "ANALYTICS", "FAMILY_MEMBERS"],
        { monthPrefix }
      );

      return apiSuccess(
        {
          assigned: true,
          expense_id: exp.id,
          member_id: member.id,
          spending_sync: syncResult.ok
            ? { status: "synced", month: syncResult.month, totals: syncResult.totals }
            : {
                status: "failed",
                error: safeServerErrorMessage(syncResult.error, "Family spending sync failed."),
              },
        },
        undefined,
        200,
        req
      );
    }

    const baseInsert = {
      user_id: userId!,
      name: body.name,
      relationship: body.relationship,
      role: body.role ?? "member",
      monthly_allowance: roundMoney(body.monthly_allowance),
      current_spending: 0,
      avatar_color: body.avatar_color,
      phone: body.phone || null,
      email: body.email || null,
      notes: body.notes || null,
    };

    let { data, error } = await supabaseAdmin
      .from("family_members")
      .insert({
        ...baseInsert,
        upi_vpa: body.upi_vpa || null,
        aliases: body.aliases || [],
      })
      .select("*")
      .single();

    if (error && isMissingColumnError(error, ["upi_vpa", "aliases"])) {
      ({ data, error } = await supabaseAdmin.from("family_members").insert(baseInsert).select("*").single());
    }

    if (error) {
      logger.error("Failed to create family member", "FamilyAPI", error, { userId });
      return apiError("Could not save family member details.", "DATABASE_ERROR", 500, undefined, req);
    }

    await invalidateUserCaches(userId!, ["FAMILY_MEMBERS"]);
    return apiSuccess(data, undefined, 201, req);
  },
});

export const PATCH = createApiRoute({
  auth: "required",
  rateLimit: { limit: 60, windowSeconds: 60, failClosed: true },
  idempotent: true,
  schema: UpdateFamilyMemberSchema,
  handler: async ({ userId, body, req }) => {
    const basePatch: Record<string, unknown> = {};
    if (body.name !== undefined) basePatch.name = body.name;
    if (body.relationship !== undefined) basePatch.relationship = body.relationship;
    if (body.role !== undefined) basePatch.role = body.role;
    if (body.monthly_allowance !== undefined) basePatch.monthly_allowance = roundMoney(body.monthly_allowance);
    if (body.current_spending !== undefined) basePatch.current_spending = roundMoney(body.current_spending);
    if (body.avatar_color !== undefined) basePatch.avatar_color = body.avatar_color;
    if (body.phone !== undefined) basePatch.phone = body.phone || null;
    if (body.email !== undefined) basePatch.email = body.email || null;
    if (body.notes !== undefined) basePatch.notes = body.notes || null;

    const fullPatch: Record<string, unknown> = { ...basePatch };
    if (body.upi_vpa !== undefined) fullPatch.upi_vpa = body.upi_vpa || null;
    if (body.aliases !== undefined) fullPatch.aliases = body.aliases || [];

    let { data, error } = await supabaseAdmin
      .from("family_members")
      .update(fullPatch)
      .eq("id", body.id)
      .eq("user_id", userId!)
      .select("*")
      .maybeSingle();

    if (error && isMissingColumnError(error, ["upi_vpa", "aliases"])) {
      if (Object.keys(basePatch).length === 0) {
        return apiSuccess({ id: body.id }, undefined, 200, req);
      }
      ({ data, error } = await supabaseAdmin
        .from("family_members")
        .update(basePatch)
        .eq("id", body.id)
        .eq("user_id", userId!)
        .select("*")
        .maybeSingle());
    }

    if (error) {
      logger.error("Failed to update family member", "FamilyAPI", error, { userId, memberId: body.id });
      return apiError("Could not update family member details.", "DATABASE_ERROR", 500, undefined, req);
    }

    if (!data) {
      return apiNotFound("Family member not found or unauthorized.", req);
    }

    await invalidateUserCaches(userId!, ["FAMILY_MEMBERS"]);
    return apiSuccess(data, undefined, 200, req);
  },
});

export const DELETE = createApiRoute({
  auth: "required",
  rateLimit: { limit: 60, windowSeconds: 60, failClosed: true },
  handler: async ({ userId, query, req }) => {
    const id = query.get("id")?.trim();
    const deleteType = query.get("type")?.trim() || "member";
    if (!isValidUuid(id)) {
      return apiError("Missing or invalid UUID.", "VALIDATION_ERROR", 400, undefined, req);
    }

    if (deleteType === "transfer") {
      const memberIdParam = query.get("member_id")?.trim() || null;
      if (memberIdParam && !isValidUuid(memberIdParam)) {
        return apiError("Invalid member_id UUID.", "VALIDATION_ERROR", 400, undefined, req);
      }

      const { data: existingExpense } = await supabaseAdmin
        .from("expenses")
        .select("id, amount, expense_date")
        .eq("id", id)
        .eq("user_id", userId!)
        .maybeSingle();

      const { error: delErr } = await supabaseAdmin.rpc("fn_delete_expense_atomic", {
        p_expense_id: id,
        p_user_id: userId!,
      });

      if (delErr) {
        const msg = (delErr.message || "").toLowerCase();
        if (delErr.code === "P0002" || msg.includes("not found") || msg.includes("unauthorized")) {
          return apiNotFound("Transfer expense not found or unauthorized.", req);
        }
        logger.error("Failed to reverse family transfer", "FamilyAPI", delErr, { userId, expenseId: id });
        return apiError("Could not reverse transfer record.", "DATABASE_ERROR", 500, undefined, req);
      }

      const syncResult = memberIdParam
        ? await syncFamilyMemberCurrentSpending(userId!, [memberIdParam])
        : await syncFamilyMemberCurrentSpending(userId!);

      const monthPrefix =
        typeof existingExpense?.expense_date === "string"
          ? existingExpense.expense_date.slice(0, 7)
          : undefined;

      await invalidateUserCaches(
        userId!,
        ["ACCOUNTS", "EXPENSES", "LEDGER", "BUDGETS", "PORTFOLIO", "ANALYTICS", "FAMILY_MEMBERS"],
        { monthPrefix }
      );

      return apiSuccess(
        {
          deleted: true,
          id,
          type: "transfer",
          spending_sync: syncResult.ok
            ? { status: "synced", month: syncResult.month, totals: syncResult.totals }
            : {
                status: "failed",
                error: safeServerErrorMessage(syncResult.error, "Family spending sync failed."),
              },
        },
        undefined,
        200,
        req
      );
    }

    const { data, error } = await supabaseAdmin
      .from("family_members")
      .delete()
      .eq("id", id)
      .eq("user_id", userId!)
      .select("id")
      .maybeSingle();

    if (error) {
      logger.error("Failed to delete family member", "FamilyAPI", error, { userId, memberId: id });
      return apiError("Could not remove family member.", "DATABASE_ERROR", 500, undefined, req);
    }

    if (!data) {
      return apiNotFound("Family member not found or unauthorized.", req);
    }

    await invalidateUserCaches(userId!, ["FAMILY_MEMBERS"]);
    return apiSuccess({ deleted: true, id, type: "member" }, undefined, 200, req);
  },
});
