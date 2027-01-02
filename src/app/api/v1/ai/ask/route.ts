import { z } from "zod";
import { createApiRoute } from "@/lib/backend/routeHandler";
import { apiSuccess } from "@/utils/apiResponse";
import { supabaseAdmin } from "@/utils/supabase/admin";
import { generateFinancialAnswer, stripUnsafeHtmlAndNormalizePlainText } from "@/utils/gemini";
import { buildLiveUserRagContext, retrieveFinancialRagHybridAsync } from "@/utils/financialRag";
import { detectAndParseWhatIfQuery, runDeterministicNlWhatIf } from "@/lib/backend/nlWhatIfEngine";
import { computeMonthlyCashflowTotals } from "@/utils/expenseFilter";
import {
  computeBullionHoldingValuation,
  fetchBatchStockQuotes,
  fetchLiveBullionRates,
  resolveStockUnitPrice,
} from "@/lib/backend/marketValuation";
import { getMonthBounds } from "@/lib/backend/queryParams";
import { getCurrentMonthYear } from "@/utils/monthUtils";
import { addMoney, mulMoney, roundMoney, sumMoney } from "@/utils/money";
import { isMissingRelationError } from "@/utils/supabaseErrors";

const AskAiSchema = z.object({
  question: z.string().trim().min(2, "Question must be at least 2 characters").max(1000),
  includeLiveContext: z.boolean().optional().default(true),
  threadId: z.string().uuid().optional().nullable(),
});

async function persistAiTurn(params: {
  userId: string;
  threadId?: string | null;
  question: string;
  answer: string;
  mode: string;
  sources: Array<{ id: string; title: string; source: string; score: number }>;
  simulation: unknown;
}): Promise<string | null> {
  if (typeof supabaseAdmin?.from !== "function") return params.threadId ?? null;
  try {
    let activeThreadId = params.threadId || null;
    if (activeThreadId) {
      const { data: existing } = await supabaseAdmin
        .from("ai_copilot_threads")
        .select("id")
        .eq("id", activeThreadId)
        .eq("user_id", params.userId)
        .maybeSingle();
      if (!existing) activeThreadId = null;
    }
    if (!activeThreadId) {
      const { data: created, error: tErr } = await supabaseAdmin
        .from("ai_copilot_threads")
        .insert({
          user_id: params.userId,
          title: params.question.slice(0, 80),
        })
        .select("id")
        .maybeSingle();
      if (tErr || !created?.id) return null;
      activeThreadId = String(created.id);
    } else {
      await supabaseAdmin
        .from("ai_copilot_threads")
        .update({ updated_at: new Date().toISOString() })
        .eq("id", activeThreadId)
        .eq("user_id", params.userId);
    }

    await supabaseAdmin.from("ai_copilot_messages").insert([
      {
        thread_id: activeThreadId,
        user_id: params.userId,
        role: "user",
        content: params.question,
      },
      {
        thread_id: activeThreadId,
        user_id: params.userId,
        role: "assistant",
        content: params.answer,
        mode: params.mode,
        sources: params.sources,
        simulation: params.simulation ?? null,
      },
    ]);
    return activeThreadId;
  } catch {
    return params.threadId ?? null;
  }
}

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

async function fetchAuthoritativeWhatIfBaseline(userId: string) {
  const activeMonth = getCurrentMonthYear();
  const { start: monthStart, nextMonthStart } = getMonthBounds(activeMonth);
  const missingInformation: string[] = [];

  if (typeof supabaseAdmin?.from !== "function") {
    return {
      liquidCash: 0,
      investedMarketAssets: 0,
      otherAssets: 0,
      totalLiabilities: 0,
      monthlyIncome: 0,
      monthlyExpense: 0,
      hasAccountsData: false,
      hasCashflowData: false,
      missingInformation: ["Database client unavailable for authoritative baseline lookup."],
    };
  }

  const safeTable = async <T,>(
    fn: () => PromiseLike<{ data?: T[] | null; error?: { code?: string | null; message?: string | null } | null }>
  ): Promise<{ rows: T[]; errored: boolean }> => {
    try {
      const res = await fn();
      if (!res) return { rows: [], errored: false };
      if (res.error) {
        return { rows: [], errored: !isMissingRelationError(res.error) };
      }
      return { rows: Array.isArray(res.data) ? res.data : [], errored: false };
    } catch {
      return { rows: [], errored: true };
    }
  };

  const [accRes, incRes, expRes, stocksRes, mfRes, bondsRes, bullionRes, propRes, retRes, loansRes, fdsRes, vehiclesRes] = await Promise.all([
    safeTable<{ balance?: number; type?: string; classification?: string }>(() =>
      supabaseAdmin.from("accounts").select("balance, type, classification").eq("user_id", userId)
    ),
    safeTable<{ amount: number | string; category?: string; transaction_type?: string; transfer_id?: string | null }>(() =>
      supabaseAdmin
        .from("income")
        .select("amount, category, transaction_type, transfer_id")
        .eq("user_id", userId)
        .gte("received_date", monthStart)
        .lt("received_date", nextMonthStart)
    ),
    safeTable<{ title?: string; amount: number | string; category?: string; notes?: string; tags?: string[]; transaction_type?: string; transfer_id?: string | null }>(() =>
      supabaseAdmin
        .from("expenses")
        .select("title, amount, category, notes, tags, transaction_type, transfer_id")
        .eq("user_id", userId)
        .gte("expense_date", monthStart)
        .lt("expense_date", nextMonthStart)
    ),
    safeTable<{ symbol?: string; exchange?: string | null; quantity?: number; current_price?: number; avg_buy_price?: number }>(() =>
      supabaseAdmin.from("stock_holdings").select("symbol, exchange, quantity, avg_buy_price").eq("user_id", userId)
    ),
    safeTable<{ units?: number; current_nav?: number; avg_nav?: number; invested_amount?: number; sip_amount?: number }>(() =>
      supabaseAdmin
        .from("mutual_fund_holdings")
        .select("units, current_nav, avg_nav, invested_amount, sip_amount")
        .eq("user_id", userId)
    ),
    safeTable<{ quantity?: number; current_price?: number; avg_buy_price?: number; face_value?: number }>(() =>
      supabaseAdmin.from("bond_holdings").select("quantity, current_price, avg_buy_price, face_value").eq("user_id", userId)
    ),
    safeTable<{ metal?: string; purity?: string; purity_percentage?: number; total_buy_price?: number; weight_grams?: number; quantity?: number }>(() =>
      supabaseAdmin
        .from("bullion_holdings")
        .select("metal, purity, purity_percentage, total_buy_price, weight_grams, quantity")
        .eq("user_id", userId)
    ),
    safeTable<{ current_valuation?: number; outstanding_loan?: number; linked_loan_account_id?: string | null }>(() =>
      supabaseAdmin
        .from("real_estate_properties")
        .select("current_valuation, outstanding_loan, linked_loan_account_id")
        .eq("user_id", userId)
    ),
    safeTable<{ current_balance?: number; monthly_contribution?: number }>(() =>
      supabaseAdmin.from("retirement_accounts").select("current_balance, monthly_contribution").eq("user_id", userId)
    ),
    safeTable<{ outstanding_principal?: number; emi_amount?: number; annual_interest_rate?: number; remaining_months?: number; linked_account_id?: string | null; status?: string }>(() =>
      supabaseAdmin
        .from("loans")
        .select("outstanding_principal, emi_amount, annual_interest_rate, remaining_months, linked_account_id, status")
        .eq("user_id", userId)
    ),
    safeTable<{ principal_amount?: number; linked_account_id?: string | null; status?: string }>(() =>
      supabaseAdmin
        .from("fixed_deposits")
        .select("principal_amount, linked_account_id, status")
        .eq("user_id", userId)
    ),
    safeTable<{ current_estimated_value?: number }>(() =>
      supabaseAdmin.from("vehicles").select("current_estimated_value").eq("user_id", userId)
    ),
  ]);

  if (accRes.errored) missingInformation.push("Accounts query failed.");
  if (incRes.errored || expRes.errored) missingInformation.push("Monthly income/expense query failed.");
  if (stocksRes.errored || mfRes.errored || bondsRes.errored || bullionRes.errored) {
    missingInformation.push("Investment holdings query failed; portfolio assets may be understated.");
  }
  if (propRes.errored || retRes.errored || loansRes.errored || fdsRes.errored || vehiclesRes.errored) {
    missingInformation.push("Wealth Vault query failed; property, loan, FD, vehicle, or retirement assets may be understated.");
  }

  let liquidCash = 0;
  let totalLiabilities = 0;
  for (const a of accRes.rows) {
    const bal = roundMoney(Number(a.balance || 0));
    const isLiab = a.classification === "liability" || /credit|loan/i.test(String(a.type || ""));
    if (isLiab) {
      if (bal >= 0) totalLiabilities = addMoney(totalLiabilities, bal);
      else liquidCash = addMoney(liquidCash, Math.abs(bal));
    } else {
      liquidCash = addMoney(liquidCash, Math.max(0, bal));
    }
  }

  const cashflow = computeMonthlyCashflowTotals(
    expRes.rows.map((r) => ({ ...r, amount: r.amount ?? 0 })),
    incRes.rows.map((r) => ({ ...r, amount: r.amount ?? 0 }))
  );
  const stockPairs = stocksRes.rows
    .filter((s) => s.symbol)
    .map((s) => ({ symbol: String(s.symbol), exchange: s.exchange || "NSE" }));
  const [quotesRes, bullionRatesRes] = await Promise.all([
    stockPairs.length > 0 ? fetchBatchStockQuotes(stockPairs).catch(() => ({ quotes: {} })) : Promise.resolve({ quotes: {} }),
    bullionRes.rows.length > 0 ? fetchLiveBullionRates().catch(() => ({ rates: null })) : Promise.resolve({ rates: null }),
  ]);
  const quotesMap = quotesRes.quotes;

  const stocksVal = sumMoney(
    stocksRes.rows.map((s) => {
      const qty = Number(s.quantity || 0);
      if (qty <= 0) return 0;
      const rowCurPrice = Number(s.current_price || 0);
      if (s.symbol) {
        const resolved = resolveStockUnitPrice(
          {
            symbol: s.symbol,
            exchange: s.exchange || "NSE",
            current_price: rowCurPrice > 0 ? rowCurPrice : null,
            avg_buy_price: Number(s.avg_buy_price || 0),
          },
          quotesMap
        );
        return mulMoney(qty, resolved.unitPrice);
      }
      return mulMoney(qty, rowCurPrice > 0 ? rowCurPrice : Number(s.avg_buy_price || 0));
    })
  );
  const mfVal = sumMoney(
    mfRes.rows.map((m) => {
      const units = Number(m.units || 0);
      const nav = Number(m.current_nav || m.avg_nav || 0);
      const v = mulMoney(units, nav);
      return v > 0 ? v : 0;
    })
  );
  const bondsVal = sumMoney(
    bondsRes.rows.map((b) => {
      const qty = Number(b.quantity ?? 1);
      if (qty <= 0) return 0;
      const unitPrice = Number(b.current_price || b.avg_buy_price || b.face_value || 0);
      return mulMoney(qty, unitPrice);
    })
  );
  const bullionVal = sumMoney(
    bullionRes.rows.map((b) =>
      computeBullionHoldingValuation(
        b as {
          metal?: string | null;
          purity?: string | null;
          purity_percentage?: number | null;
          weight_grams?: number | null;
          quantity?: number | null;
          total_buy_price?: number | null;
        },
        bullionRes_rates(bullionRatesRes)
      ).currentValue
    )
  );

  const propVal = sumMoney(propRes.rows.map((p) => Math.max(0, roundMoney(Number(p.current_valuation || 0)))));
  const unlinkedPropertyLoans = sumMoney(
    propRes.rows.filter((p) => !p.linked_loan_account_id).map((p) => Math.max(0, roundMoney(Number(p.outstanding_loan || 0))))
  );
  const activeLoans = loansRes.rows.filter((l) => String(l.status || "ACTIVE").toUpperCase() === "ACTIVE");
  const unlinkedLoansOutstanding = sumMoney(
    activeLoans
      .filter((l) => !l.linked_account_id)
      .map((l) => Math.max(0, roundMoney(Number(l.outstanding_principal || 0))))
  );
  const activeFdsVal = sumMoney(
    fdsRes.rows
      .filter((f) => String(f.status || "ACTIVE").toUpperCase() === "ACTIVE" && !f.linked_account_id)
      .map((f) => Math.max(0, roundMoney(Number(f.principal_amount || 0))))
  );
  const vehiclesVal = sumMoney(
    vehiclesRes.rows.map((v) => Math.max(0, roundMoney(Number(v.current_estimated_value || 0))))
  );
  const retVal = sumMoney(retRes.rows.map((r) => Math.max(0, roundMoney(Number(r.current_balance || 0)))));
  const combinedLiabilities = addMoney(totalLiabilities, addMoney(unlinkedPropertyLoans, unlinkedLoansOutstanding));
  const explicitSips = addMoney(
    sumMoney(mfRes.rows.map((m) => Math.max(0, roundMoney(Number(m.sip_amount || 0))))),
    sumMoney(retRes.rows.map((r) => Math.max(0, roundMoney(Number(r.monthly_contribution || 0)))))
  );
  const representativeLoanRate = activeLoans.find((l) => Number(l.annual_interest_rate) > 0)?.annual_interest_rate;
  const representativeLoanMonths = activeLoans.find((l) => Number(l.remaining_months) > 0)?.remaining_months;

  return {
    liquidCash,
    investedMarketAssets: addMoney(stocksVal, mfVal),
    otherAssets: sumMoney([bondsVal, bullionVal, propVal, retVal, activeFdsVal, vehiclesVal]),
    totalLiabilities: combinedLiabilities,
    monthlyIncome: cashflow.totalIncome,
    monthlyExpense: cashflow.totalExpense,
    ...(explicitSips > 0 ? { monthlyPlannedSip: explicitSips } : {}),
    ...(combinedLiabilities > 0
      ? {
          loanPrincipal: combinedLiabilities,
          loanInterestRatePct: Number(representativeLoanRate) > 0 ? Number(representativeLoanRate) : 9.0,
          loanRemainingMonths: Number(representativeLoanMonths) > 0 ? Math.round(Number(representativeLoanMonths)) : 120,
        }
      : {}),
    hasAccountsData: !accRes.errored && accRes.rows.length > 0,
    hasCashflowData: !incRes.errored && !expRes.errored && (incRes.rows.length > 0 || expRes.rows.length > 0),
    missingInformation,
  };
}

function bullionRes_rates(res: { rates: Awaited<ReturnType<typeof fetchLiveBullionRates>>["rates"] } | null | undefined) {
  return res?.rates ?? null;
}

function scrubPiiBeforeLlm(raw: string): string {
  return raw
    .replace(/[A-Z]{5}\d{4}[A-Z]/gi, "[PAN]")
    .replace(/\b\d{4}[\s-]?\d{4}[\s-]?\d{4}\b/g, "[ID]")
    .replace(/\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g, "[EMAIL]")
    .replace(/\b\d{9,18}\b/g, "[ACCT]");
}

const AI_ADVISORY_DISCLAIMER =
  "Note: Figures are grounded in your recorded workspace data; projections and tax/investment insights are educational simulations, not certified SEBI investment or CA tax advice.";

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
    let simulationResult: Awaited<ReturnType<typeof runDeterministicNlWhatIf>> | null = null;

    const whatIfIntent = detectAndParseWhatIfQuery(question);

    if (includeLiveContext) {
      const [accountsRes, ragData, baselineFinancials] = await Promise.all([
        typeof supabaseAdmin?.from === "function"
          ? Promise.resolve(
              supabaseAdmin
                .from("accounts")
                .select("name, balance, type, classification")
                .eq("user_id", userId!)
                .limit(20)
            ).catch(() => ({ data: null }))
          : Promise.resolve({ data: null }),
        buildLiveUserRagContext(userId!, question),
        whatIfIntent.isWhatIf ? fetchAuthoritativeWhatIfBaseline(userId!) : Promise.resolve(null),
      ]);

      if (Array.isArray(accountsRes?.data)) {
        // Data minimization: redact raw account identifiers/last-four numbers before passing context to LLM
        accountsSummary = accountsRes.data.map((a, idx) => ({
          name: String(a.name || `Account ${idx + 1}`).replace(/\b\d{4,}\b/g, "XXXX"),
          balance: Number(a.balance || 0),
          type: String(a.type || "bank"),
        }));
      }

      if (whatIfIntent.isWhatIf && baselineFinancials) {
        simulationResult = await runDeterministicNlWhatIf(whatIfIntent, baselineFinancials, userId!);
      }

      liveSummary = simulationResult
        ? `${simulationResult.summaryText}\n\n${ragData.liveSummary}`
        : ragData.liveSummary;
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
      if (whatIfIntent.isWhatIf) {
        simulationResult = await runDeterministicNlWhatIf(
          whatIfIntent,
          {
            liquidCash: 0,
            investedMarketAssets: 0,
            otherAssets: 0,
            totalLiabilities: 0,
            monthlyIncome: 0,
            monthlyExpense: 0,
            hasAccountsData: false,
            hasCashflowData: false,
            missingInformation: ["Live context disabled (includeLiveContext=false)."],
          },
          userId!
        );
        liveSummary = simulationResult.summaryText;
      }
    }

    const geminiRes = await generateFinancialAnswer({
      question: scrubPiiBeforeLlm(question),
      financialContext: liveSummary ? scrubPiiBeforeLlm(liveSummary) : undefined,
      ragContext: scrubPiiBeforeLlm(ragContext),
      accountsSummary,
    });

    if (geminiRes.success && geminiRes.answer) {
      const cleanAnswer = stripUnsafeHtmlAndNormalizePlainText(geminiRes.answer);
      const savedThreadId = await persistAiTurn({
        userId: userId!,
        threadId: body.threadId,
        question,
        answer: cleanAnswer,
        mode: "gemini_rag",
        sources,
        simulation: simulationResult,
      });
      return apiSuccess(
        {
          answer: cleanAnswer,
          disclaimer: AI_ADVISORY_DISCLAIMER,
          mode: "gemini_rag",
          liveSummary: liveSummary || null,
          simulation: simulationResult,
          sources,
          threadId: savedThreadId,
        },
        undefined,
        200,
        req
      );
    }

    const accountsText = accountsSummary
      .map((a) => `${a.name} (${a.type}: ₹${Math.round(a.balance).toLocaleString("en-IN")})`)
      .join(", ");

    const cleanFallback = stripUnsafeHtmlAndNormalizePlainText(
      buildDeterministicRagFallback(liveSummary, ragContext, accountsText)
    );
    const savedThreadId = await persistAiTurn({
      userId: userId!,
      threadId: body.threadId,
      question,
      answer: cleanFallback,
      mode: "rag_fallback",
      sources,
      simulation: simulationResult,
    });

    return apiSuccess(
      {
        answer: cleanFallback,
        disclaimer: AI_ADVISORY_DISCLAIMER,
        mode: "rag_fallback",
        liveSummary: liveSummary || null,
        simulation: simulationResult,
        sources,
        threadId: savedThreadId,
      },
      undefined,
      200,
      req
    );
  },
});
