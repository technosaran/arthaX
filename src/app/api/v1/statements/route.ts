import { supabaseAdmin } from "@/utils/supabase/admin";
import { apiError, apiNotFound, apiSuccess } from "@/utils/apiResponse";
import { createApiRoute } from "@/lib/backend/routeHandler";
import { isValidUuid, parseIntParam } from "@/lib/backend/queryParams";
import { invalidateUserCaches } from "@/lib/backend/cacheInvalidation";
import { postReversalJournalForSource } from "@/lib/backend/ledgerJournal";
import { getLocalDateString } from "@/utils/monthUtils";
import { isProductionOrPreviewEnv } from "@/utils/crypto";
import { logger } from "@/utils/logger";

export const GET = createApiRoute({
  auth: "required",
  rateLimit: { limit: 120, windowSeconds: 60 },
  handler: async ({ userId, req }) => {
    const { searchParams } = new URL(req.url);
    const limit = parseIntParam(searchParams.get("limit"), 50, 1, 100);

    const [bankRes, invRes] = await Promise.all([
      supabaseAdmin
        .from("bank_statements")
        .select("*, account:accounts(name, type, last_four)")
        .eq("user_id", userId!)
        .order("created_at", { ascending: false })
        .limit(limit),
      supabaseAdmin
        .from("investment_statements")
        .select("*")
        .eq("user_id", userId!)
        .order("created_at", { ascending: false })
        .limit(limit),
    ]);

    if (bankRes.error) {
      logger.error("Failed to list bank statements", "StatementsAPI", { error: bankRes.error.message });
      return apiError("Failed to load bank statements.", "DATABASE_ERROR", 500, undefined, req);
    }

    const statements = bankRes.data || [];
    const investmentStatements = invRes.error ? [] : invRes.data || [];

    return apiSuccess(
      {
        statements,
        investmentStatements,
        count: statements.length,
      },
      undefined,
      200,
      req
    );
  },
});

export const DELETE = createApiRoute({
  auth: "required",
  rateLimit: { limit: 30, windowSeconds: 60, failClosed: true },
  handler: async ({ userId, query, req }) => {
    const id = query.get("id");
    if (!id || !isValidUuid(id)) {
      return apiError("Missing or invalid statement id UUID.", "VALIDATION_ERROR", 400, undefined, req);
    }

    const purgeTransactions = query.get("purge_transactions") === "true";

    const { data: existing, error: fetchErr } = await supabaseAdmin
      .from("bank_statements")
      .select("id, file_name, account_id")
      .eq("id", id)
      .eq("user_id", userId!)
      .maybeSingle();

    if (fetchErr) {
      logger.error("Failed to fetch statement for deletion", "StatementsAPI", { error: fetchErr.message });
      return apiError("Failed to look up bank statement.", "DATABASE_ERROR", 500, undefined, req);
    }
    if (!existing) {
      return apiNotFound("Bank statement not found.", req);
    }

    let purgedExpensesCount = 0;
    let purgedIncomeCount = 0;
    let purgedCanonicalCount = 0;
    let deletedAtomically = false;
    let linkedExpenseIdsForReversal: string[] = [];
    let linkedIncomeIdsForReversal: string[] = [];

    if (purgeTransactions) {
      try {
        const [expPreRes, incPreRes] = await Promise.all([
          supabaseAdmin
            .from("expenses")
            .select("id")
            .eq("user_id", userId!)
            .eq("source_statement_id", id)
            .limit(500),
          supabaseAdmin
            .from("income")
            .select("id")
            .eq("user_id", userId!)
            .eq("source_statement_id", id)
            .limit(500),
        ]);
        linkedExpenseIdsForReversal = (expPreRes.data || []).map((r) => String(r.id)).filter(Boolean);
        linkedIncomeIdsForReversal = (incPreRes.data || []).map((r) => String(r.id)).filter(Boolean);
      } catch {
        // Non-fatal in minimal test mocks without chained .limit()
      }
    }

    try {
      const { data: rpcRes, error: rpcErr } = await supabaseAdmin.rpc("fn_delete_bank_statement_atomic", {
        p_statement_id: id,
        p_user_id: userId!,
        p_purge_transactions: purgeTransactions,
      });
      if (!rpcErr && rpcRes) {
        deletedAtomically = true;
        purgedExpensesCount = Number((rpcRes as Record<string, unknown>).purged_expenses ?? 0);
        purgedIncomeCount = Number((rpcRes as Record<string, unknown>).purged_income ?? 0);
        purgedCanonicalCount = Number((rpcRes as Record<string, unknown>).purged_canonical ?? 0);
      } else if (rpcErr) {
        const msg = String(rpcErr.message || "").toLowerCase();
        const isMissingRpc =
          rpcErr.code === "PGRST202" ||
          rpcErr.code === "42883" ||
          msg.includes("does not exist") ||
          msg.includes("could not find the function");
        if (!isMissingRpc) {
          logger.error("Atomic statement delete RPC failed", "StatementsAPI", { error: rpcErr.message });
          return apiError("Failed to delete bank statement.", "DATABASE_ERROR", 500, undefined, req);
        }
      }
    } catch (rpcInvokeErr) {
      logger.warn("Atomic statement delete RPC fallback", "StatementsAPI", {
        error: rpcInvokeErr instanceof Error ? rpcInvokeErr.message : String(rpcInvokeErr),
      });
    }

    if (!deletedAtomically) {
      if (isProductionOrPreviewEnv()) {
        return apiError(
          "Atomic statement deletion service is currently unavailable. Please retry.",
          "SERVICE_UNAVAILABLE",
          503,
          undefined,
          req
        );
      }
      if (purgeTransactions) {
        const [expRes, incRes] = await Promise.all([
          supabaseAdmin
            .from("expenses")
            .select("id")
            .eq("user_id", userId!)
            .eq("source_statement_id", id),
          supabaseAdmin
            .from("income")
            .select("id")
            .eq("user_id", userId!)
            .eq("source_statement_id", id),
        ]);

        if (expRes.error || incRes.error) {
          logger.error("Failed to fetch linked transactions for statement purge", "StatementsAPI", {
            expError: expRes.error?.message,
            incError: incRes.error?.message,
          });
          return apiError("Failed to look up statement transactions.", "DATABASE_ERROR", 500, undefined, req);
        }

        const CHUNK_SIZE = 10;
        const expRows = expRes.data || [];
        for (let i = 0; i < expRows.length; i += CHUNK_SIZE) {
          const chunk = expRows.slice(i, i + CHUNK_SIZE);
          const outcomes = await Promise.all(
            chunk.map((exp) =>
              supabaseAdmin.rpc("fn_delete_expense_atomic", {
                p_expense_id: exp.id,
                p_user_id: userId!,
              })
            )
          );
          for (const out of outcomes) {
            if (out.error) {
              logger.error("Failed atomic expense delete during statement purge", "StatementsAPI", {
                error: out.error.message,
              });
              return apiError("Failed to purge linked expense transactions.", "DATABASE_ERROR", 500, undefined, req);
            }
            purgedExpensesCount += 1;
          }
        }

        const incRows = incRes.data || [];
        for (let i = 0; i < incRows.length; i += CHUNK_SIZE) {
          const chunk = incRows.slice(i, i + CHUNK_SIZE);
          const outcomes = await Promise.all(
            chunk.map((inc) =>
              supabaseAdmin.rpc("fn_delete_income_atomic", {
                p_income_id: inc.id,
                p_user_id: userId!,
              })
            )
          );
          for (const out of outcomes) {
            if (out.error) {
              logger.error("Failed atomic income delete during statement purge", "StatementsAPI", {
                error: out.error.message,
              });
              return apiError("Failed to purge linked income transactions.", "DATABASE_ERROR", 500, undefined, req);
            }
            purgedIncomeCount += 1;
          }
        }

        const { data: deletedCanon, error: delCanonErr } = await supabaseAdmin
          .from("canonical_transactions")
          .delete()
          .eq("statement_id", id)
          .eq("user_id", userId!)
          .select("id");
        if (delCanonErr) {
          logger.error("Failed deleting canonical rows during statement purge", "StatementsAPI", {
            error: delCanonErr.message,
          });
          return apiError("Failed to purge canonical transactions.", "DATABASE_ERROR", 500, undefined, req);
        }
        purgedCanonicalCount = deletedCanon?.length || 0;
      }

      const { error: delStmtErr } = await supabaseAdmin
        .from("bank_statements")
        .delete()
        .eq("id", id)
        .eq("user_id", userId!);

      if (delStmtErr) {
        logger.error("Failed to delete bank statement", "StatementsAPI", { error: delStmtErr.message });
        return apiError("Failed to delete bank statement.", "DATABASE_ERROR", 500, undefined, req);
      }
    }

    if (purgeTransactions) {
      const reversalDate = getLocalDateString(new Date(), "Asia/Kolkata");
      const CHUNK_SIZE = 10;
      for (let i = 0; i < linkedExpenseIdsForReversal.length; i += CHUNK_SIZE) {
        await Promise.all(
          linkedExpenseIdsForReversal.slice(i, i + CHUNK_SIZE).map((expenseId) =>
            postReversalJournalForSource({
              userId: userId!,
              sourceTable: "expenses",
              sourceId: expenseId,
              reversalDate,
              reason: "Statement purged",
              idempotencySuffix: `stmt:${id}`,
            })
          )
        );
      }
      for (let i = 0; i < linkedIncomeIdsForReversal.length; i += CHUNK_SIZE) {
        await Promise.all(
          linkedIncomeIdsForReversal.slice(i, i + CHUNK_SIZE).map((incomeId) =>
            postReversalJournalForSource({
              userId: userId!,
              sourceTable: "income",
              sourceId: incomeId,
              reversalDate,
              reason: "Statement purged",
              idempotencySuffix: `stmt:${id}`,
            })
          )
        );
      }
    }

    await invalidateUserCaches(userId, [
      "ACCOUNTS",
      "EXPENSES",
      "INCOME",
      "LEDGER",
      "PORTFOLIO",
      "ANALYTICS",
    ]);

    return apiSuccess(
      {
        deletedStatementId: id,
        fileName: existing.file_name,
        purgedTransactions: purgeTransactions,
        purgedExpensesCount,
        purgedIncomeCount,
        purgedCanonicalCount,
      },
      undefined,
      200,
      req
    );
  },
});
