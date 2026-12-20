import { z } from "zod";
import { createApiRoute } from "@/lib/backend/routeHandler";
import { apiSuccess } from "@/utils/apiResponse";
import { supabaseAdmin } from "@/utils/supabase/admin";
import { generateFinancialAnswer, stripUnsafeHtmlAndNormalizePlainText } from "@/utils/gemini";
import { buildLiveUserRagContext, retrieveFinancialRagHybridAsync } from "@/utils/financialRag";

const AskAiSchema = z.object({
  question: z.string().trim().min(2, "Question must be at least 2 characters").max(1000),
  includeLiveContext: z.boolean().optional().default(true),
});

function buildDeterministicRagFallback(
  liveSummary: string,
  ragContext: string,
  accountsText: string
): string {
  const parts: string[] = [];
  if (accountsText) parts.push(`Accounts: ${accountsText}`);
  if (liveSummary) parts.push(`Live Summary: ${liveSummary}`);
  if (ragContext) {
    parts.push(
      ragContext
        .replace(/\[RAG-\d+\s*\|\s*([^\]]+)\]\n/g, "• $1: ")
        .trim()
    );
  }
  return (
    parts.join("\n\n") ||
    "Unable to retrieve matching financial context for this query right now. Please try rephrasing with specific categories, tax terms, or asset classes."
  );
}

export const POST = createApiRoute({
  auth: "required",
  rateLimit: { limit: 20, windowSeconds: 60, failClosed: true, keyPrefix: "ai_ask" },
  schema: AskAiSchema,
  handler: async ({ userId, body, req }) => {
    const { question, includeLiveContext } = body;

    let accountsSummary: Array<{ name: string; balance: number; type: string }> = [];
    let liveSummary = "";
    let ragContext = "";
    let sources: Array<{ id: string; title: string; source: string; score: number }> = [];

    if (includeLiveContext) {
      const [accountsRes, ragData] = await Promise.all([
        typeof supabaseAdmin?.from === "function"
          ? Promise.resolve(
              supabaseAdmin
                .from("accounts")
                .select("name, balance, type")
                .eq("user_id", userId!)
                .limit(20)
            ).catch(() => ({ data: null }))
          : Promise.resolve({ data: null }),
        buildLiveUserRagContext(userId!, question),
      ]);

      if (Array.isArray(accountsRes?.data)) {
        // Data minimization: redact raw account identifiers/last-four numbers before passing context to LLM
        accountsSummary = accountsRes.data.map((a, idx) => ({
          name: String(a.name || `Account ${idx + 1}`).replace(/\b\d{4,}\b/g, "XXXX"),
          balance: Number(a.balance || 0),
          type: String(a.type || "bank"),
        }));
      }
      liveSummary = ragData.liveSummary;
      ragContext = ragData.ragContext;
      sources = ragData.sources;
    } else {
      const staticRag = await retrieveFinancialRagHybridAsync(question, [], 4);
      ragContext = staticRag.formattedContext;
      sources = staticRag.chunks.map((c) => ({
        id: c.id,
        title: c.title,
        source: c.source,
        score: c.score,
      }));
    }

    const geminiRes = await generateFinancialAnswer({
      question,
      financialContext: liveSummary || undefined,
      ragContext,
      accountsSummary,
    });

    if (geminiRes.success && geminiRes.answer) {
      return apiSuccess(
        {
          answer: stripUnsafeHtmlAndNormalizePlainText(geminiRes.answer),
          mode: "gemini_rag",
          liveSummary: liveSummary || null,
          sources,
        },
        undefined,
        200,
        req
      );
    }

    const accountsText = accountsSummary
      .map((a) => `${a.name} (${a.type}: ₹${Math.round(a.balance).toLocaleString("en-IN")})`)
      .join(", ");

    return apiSuccess(
      {
        answer: stripUnsafeHtmlAndNormalizePlainText(
          buildDeterministicRagFallback(liveSummary, ragContext, accountsText)
        ),
        mode: "rag_fallback",
        liveSummary: liveSummary || null,
        sources,
      },
      undefined,
      200,
      req
    );
  },
});
