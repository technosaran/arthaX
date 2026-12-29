import { z } from "zod";
import { createApiRoute } from "@/lib/backend/routeHandler";
import { apiError, apiSuccess } from "@/utils/apiResponse";
import { supabaseAdmin } from "@/utils/supabase/admin";
import { isMissingRelationError } from "@/utils/supabaseErrors";
import { parseIntParam } from "@/lib/backend/queryParams";
import { postBalancedLedgerJournal } from "@/lib/backend/ledgerJournal";
import { toCents } from "@/utils/money";

const ManualJournalSchema = z.object({
  entryDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Expected YYYY-MM-DD"),
  description: z.string().trim().min(2).max(250),
  entryType: z.enum(["ORIGINAL", "REVERSAL", "ADJUSTMENT"]).default("ADJUSTMENT"),
  reversesJournalId: z.string().uuid().optional().nullable(),
  idempotencyKey: z.string().trim().min(4).max(128).optional(),
  currency: z.string().trim().length(3).default("INR"),
  postings: z
    .array(
      z.object({
        accountCode: z.string().trim().min(1).max(80),
        direction: z.enum(["DEBIT", "CREDIT"]),
        amount: z.number().finite().positive(),
        memo: z.string().trim().max(200).optional(),
      })
    )
    .min(2)
    .max(20),
});

interface JournalRow {
  id: string;
  entry_date: string;
  description: string;
  entry_type: string;
  source_table: string | null;
  source_id: string | null;
  reverses_journal_id: string | null;
  currency: string;
  metadata: Record<string, unknown>;
  created_at: string;
}

interface PostingRow {
  id: string;
  journal_id: string;
  ledger_account_id: string;
  direction: "DEBIT" | "CREDIT";
  amount_paise: number;
  currency: string;
  memo: string | null;
}

interface LedgerAccountRow {
  id: string;
  account_code: string;
  name: string;
  account_type: "ASSET" | "LIABILITY" | "EQUITY" | "INCOME" | "EXPENSE";
  normal_balance: "DEBIT" | "CREDIT";
  currency: string;
  linked_account_id: string | null;
}

export const GET = createApiRoute({
  auth: "required",
  rateLimit: { limit: 60, windowSeconds: 60, keyPrefix: "ledger_journals_get" },
  handler: async ({ userId, query, req }) => {
    const limit = parseIntParam(query.get("limit"), 50, 1, 200);
    const db = supabaseAdmin as unknown as {
      from: (table: string) => {
        select: (cols: string) => {
          eq: (col: string, val: unknown) => {
            order?: (col: string, opts: { ascending: boolean }) => {
              limit: (n: number) => Promise<{ data: unknown[] | null; error: { code?: string; message?: string } | null }>;
            };
            in?: (col: string, vals: unknown[]) => Promise<{ data: unknown[] | null; error: { code?: string; message?: string } | null }>;
          };
        };
      };
    };

    const [journalsRes, accountsRes] = await Promise.all([
      db
        .from("ledger_journals")
        .select("*")
        .eq("user_id", userId!)
        .order!("entry_date", { ascending: false })
        .limit(limit),
      (supabaseAdmin as unknown as {
        from: (t: string) => {
          select: (c: string) => {
            eq: (c: string, v: unknown) => Promise<{ data: unknown[] | null; error: { code?: string; message?: string } | null }>;
          };
        };
      })
        .from("ledger_accounts")
        .select("*")
        .eq("user_id", userId!),
    ]);

    if (journalsRes.error) {
      if (isMissingRelationError(journalsRes.error)) {
        return apiSuccess(
          {
            journals: [],
            accounts: [],
            trialBalance: [],
            totalDebitsInr: 0,
            totalCreditsInr: 0,
            isBalanced: true,
            migrationPending: true,
          },
          undefined,
          200,
          req
        );
      }
      return apiError("Failed to fetch ledger journals.", "DATABASE_ERROR", 500, undefined, req);
    }

    const journals = (journalsRes.data || []) as JournalRow[];
    const accounts = (accountsRes.data || []) as LedgerAccountRow[];
    const accountById = new Map(accounts.map((a) => [a.id, a]));

    let postings: PostingRow[] = [];
    if (journals.length > 0) {
      const { data: postRows } = await db
        .from("ledger_postings")
        .select("*")
        .eq("user_id", userId!)
        .in!(
          "journal_id",
          journals.map((j) => j.id)
        );
      postings = (postRows || []) as PostingRow[];
    }

    const postingsByJournal = new Map<string, Array<PostingRow & { account?: LedgerAccountRow | null; amountInr: number }>>();
    const trialMap = new Map<string, { accountType: string; debitsPaise: number; creditsPaise: number }>();

    let totalDebitsPaise = 0;
    let totalCreditsPaise = 0;

    for (const p of postings) {
      const acct = accountById.get(p.ledger_account_id) || null;
      const amtPaise = Number(p.amount_paise || 0);
      const list = postingsByJournal.get(p.journal_id) || [];
      list.push({ ...p, account: acct, amountInr: amtPaise / 100 });
      postingsByJournal.set(p.journal_id, list);

      if (p.direction === "DEBIT") totalDebitsPaise += amtPaise;
      else totalCreditsPaise += amtPaise;

      const tKey = acct?.account_type || "OTHER";
      const tEntry = trialMap.get(tKey) || { accountType: tKey, debitsPaise: 0, creditsPaise: 0 };
      if (p.direction === "DEBIT") tEntry.debitsPaise += amtPaise;
      else tEntry.creditsPaise += amtPaise;
      trialMap.set(tKey, tEntry);
    }

    const enrichedJournals = journals.map((j) => ({
      ...j,
      postings: postingsByJournal.get(j.id) || [],
    }));

    const trialBalance = Array.from(trialMap.values()).map((t) => ({
      accountType: t.accountType,
      debitsInr: t.debitsPaise / 100,
      creditsInr: t.creditsPaise / 100,
      netInr: (t.debitsPaise - t.creditsPaise) / 100,
    }));

    return apiSuccess(
      {
        journals: enrichedJournals,
        accounts,
        trialBalance,
        totalDebitsInr: totalDebitsPaise / 100,
        totalCreditsInr: totalCreditsPaise / 100,
        isBalanced: totalDebitsPaise === totalCreditsPaise,
        migrationPending: false,
      },
      undefined,
      200,
      req
    );
  },
});

export const POST = createApiRoute({
  auth: "required",
  rateLimit: { limit: 30, windowSeconds: 60, failClosed: true, keyPrefix: "ledger_journals_post" },
  idempotent: true,
  schema: ManualJournalSchema,
  handler: async ({ userId, body, req }) => {
    const postings = body.postings.map((p) => ({
      accountCode: p.accountCode,
      direction: p.direction,
      amountPaise: toCents(p.amount),
      memo: p.memo,
    }));

    const debitSum = postings.filter((p) => p.direction === "DEBIT").reduce((a, p) => a + p.amountPaise, 0);
    const creditSum = postings.filter((p) => p.direction === "CREDIT").reduce((a, p) => a + p.amountPaise, 0);
    if (debitSum <= 0 || debitSum !== creditSum) {
      return apiError(
        `Unbalanced double-entry journal: debits (${debitSum / 100}) must equal credits (${creditSum / 100}).`,
        "VALIDATION_ERROR",
        422,
        undefined,
        req
      );
    }

    const res = await postBalancedLedgerJournal({
      userId: userId!,
      entryDate: body.entryDate,
      description: body.description,
      entryType: body.entryType,
      sourceTable: "manual_journal",
      sourceId: body.reversesJournalId || crypto.randomUUID(),
      reversesJournalId: body.reversesJournalId ?? null,
      idempotencyKey: body.idempotencyKey,
      currency: body.currency,
      postings,
    });

    if (!res.posted) {
      return apiError(
        res.skippedReason === "SCHEMA_NOT_APPLIED"
          ? "Double-entry ledger schema is not yet applied."
          : `Failed to post ledger journal: ${res.skippedReason || "unknown error"}`,
        res.skippedReason === "SCHEMA_NOT_APPLIED" ? "SERVICE_UNAVAILABLE" : "DATABASE_ERROR",
        res.skippedReason === "SCHEMA_NOT_APPLIED" ? 503 : 500,
        undefined,
        req
      );
    }

    return apiSuccess({ journalId: res.journalId, balanced: true }, undefined, 201, req);
  },
});
