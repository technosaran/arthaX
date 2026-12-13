import { STATUTORY_TAX_PRESETS, LATEST_STATUTORY_AY } from "@/utils/taxRules";
import { supabaseAdmin } from "@/utils/supabase/admin";
import { getCurrentMonthYear, getLocalDateString } from "@/utils/monthUtils";
import { expandExpenseCategoryAllocations, getSignedNetExpenseAmount, parseExpenseSemantics } from "@/utils/transactionSemantics";

export interface RagDocumentChunk {
  id: string;
  source: "statutory_tax" | "wealth_strategy" | "user_ledger" | "user_budget" | "user_portfolio";
  title: string;
  content: string;
  tags: string[];
}

export interface RagRetrievalResult {
  chunks: Array<RagDocumentChunk & { score: number }>;
  formattedContext: string;
}

const STOPWORDS = new Set([
  "the", "is", "are", "was", "were", "a", "an", "and", "or", "for", "to", "of", "in",
  "on", "at", "by", "with", "how", "what", "when", "where", "which", "can", "i", "my",
  "me", "should", "do", "does", "much", "about", "this", "that", "from", "into",
]);

function buildStatutoryKnowledgeChunks(): RagDocumentChunk[] {
  const latest = STATUTORY_TAX_PRESETS[LATEST_STATUTORY_AY];
  const fy2526 = STATUTORY_TAX_PRESETS["2026-2027"];

  const newSlabsDesc = latest.rules.newRegime.slabs
    .map((s, idx) => {
      const prev = idx === 0 ? 0 : latest.rules.newRegime.slabs[idx - 1].upTo || 0;
      const range = s.upTo ? `₹${(prev / 100000).toFixed(0)}L–₹${(s.upTo / 100000).toFixed(0)}L` : `>₹${(prev / 100000).toFixed(0)}L`;
      return `${range}: ${(s.rate * 100).toFixed(0)}%`;
    })
    .join(", ");

  return [
    {
      id: "tax-new-vs-old-regime",
      source: "statutory_tax",
      title: `Indian Income Tax Regimes (${fy2526.shortLabel} & ${latest.shortLabel})`,
      content:
        `New Regime (${latest.rulesVersion}): Standard deduction ₹${latest.rules.newRegime.standardDeduction.toLocaleString("en-IN")}. ` +
        `Slabs: ${newSlabsDesc}. Section 87A rebate makes taxable income up to ₹${(latest.rules.newRegime.rebate87aMaxIncome / 100000).toFixed(0)}L zero-tax ` +
        `(max rebate ₹${latest.rules.newRegime.rebate87aMaxAmount.toLocaleString("en-IN")} with marginal relief). ` +
        `Old Regime: Standard deduction ₹50,000; 87A rebate up to ₹5L; slabs 0-2.5L 0%, 2.5-5L 5%, 5-10L 20%, >10L 30%; ` +
        `allows 80C (₹1.5L), 80D health insurance, 80CCD(1B) NPS (₹50K), Sec 24(b) home loan interest (₹2L), and HRA.`,
      tags: ["tax", "regime", "new", "old", "80c", "80d", "nps", "hra", "87a", "rebate", "slab", "salary", "deduction"],
    },
    {
      id: "tax-equity-capital-gains",
      source: "statutory_tax",
      title: "Equity & Mutual Fund Capital Gains + Tax-Loss Harvesting (India)",
      content:
        `Listed Equities & Equity Mutual Funds (>=65% equity): Holding >= ${latest.rules.equity.ltcgThresholdDays} days qualifies as LTCG at ` +
        `${(latest.rules.equity.ltcgRate * 100).toFixed(1)}% above ₹${latest.rules.equity.ltcgExemptionLimit.toLocaleString("en-IN")} annual exemption. ` +
        `Holding < 365 days is STCG taxed at ${(latest.rules.equity.stcgRate * 100).toFixed(0)}%. ` +
        `Tax-Loss Harvesting rules: Short-Term Capital Loss (STCL) can offset both STCG and LTCG; Long-Term Capital Loss (LTCL) can offset LTCG only. ` +
        `Unabsorbed losses carry forward up to 8 assessment years if ITR is filed on time.`,
      tags: ["capital", "gains", "ltcg", "stcg", "equity", "stocks", "mutual", "fund", "harvesting", "loss", "setoff", "exemption"],
    },
    {
      id: "tax-bullion-bonds-crypto",
      source: "statutory_tax",
      title: "Gold/Silver Bullion, Listed Bonds, SGB & Crypto VDA Taxation (India)",
      content:
        `Physical Gold & Silver: LTCG threshold is ${latest.rules.bullion.ltcgThresholdDays} days (24 months) taxed at ${(latest.rules.bullion.ltcgRate * 100).toFixed(1)}%; shorter holding is slab rate. ` +
        `Sovereign Gold Bonds (SGB): Capital gains are tax-free if held to 8-year maturity; interest (2.5% p.a.) is taxable at slab rate. ` +
        `Listed Bonds: LTCG threshold ${latest.rules.bondsListed.ltcgThresholdDays} days at ${(latest.rules.bondsListed.ltcgRate * 100).toFixed(1)}%. ` +
        `Crypto / Virtual Digital Assets (VDA): Flat 30% tax + 4% cess (${(latest.rules.cryptoVda.effectiveRate * 100).toFixed(1)}% effective) plus 1% TDS; losses CANNOT be set off against any income.`,
      tags: ["gold", "silver", "bullion", "sgb", "bond", "bonds", "crypto", "vda", "bitcoin", "tds", "30%"],
    },
    {
      id: "wealth-emergency-runway",
      source: "wealth_strategy",
      title: "Emergency Fund Runway & Debt Paydown Strategy",
      content:
        `Target 6 months of essential monthly burn in liquid bank savings or liquid/overnight funds (<3 months is critical, 3–6 months caution, >=6 months healthy). ` +
        `Debt Avalanche pays highest APR debt first (always clear Indian credit card revolving debt at 36%–42% APR before investing). ` +
        `Debt Snowball pays smallest balance first for behavioral momentum. Keep fixed EMI/rent commitments below 50% of net take-home pay.`,
      tags: ["runway", "emergency", "fund", "debt", "avalanche", "snowball", "credit", "card", "emi", "loan", "liquid", "buffer"],
    },
    {
      id: "wealth-portfolio-xirr-hhi",
      source: "wealth_strategy",
      title: "Portfolio XIRR, Concentration Risk (HHI) & SIP Discipline",
      content:
        `Use XIRR (not simple CAGR) to evaluate staggered SIPs and multiple buy/sell cashflows. ` +
        `Concentration risk via Herfindahl-Hirschman Index (HHI = sum of squared portfolio weights * 10000): <1500 is well diversified, 1500–2500 moderate, >2500 concentrated. ` +
        `Rebalance annually when equity/debt/gold drift exceeds 5% from target allocation, and use the ₹1.25L annual LTCG exemption window before March 31.`,
      tags: ["xirr", "cagr", "sip", "portfolio", "hhi", "concentration", "diversification", "rebalance", "allocation"],
    },
  ];
}

const STATIC_KNOWLEDGE_CHUNKS = buildStatutoryKnowledgeChunks();

function tokenize(text: string): string[] {
  return String(text || "")
    .toLowerCase()
    .replace(/[^a-z0-9₹%.\s]/g, " ")
    .split(/\s+/)
    .map((t) => t.trim())
    .filter((t) => t.length >= 2 && !STOPWORDS.has(t));
}

function charTrigrams(text: string): Map<string, number> {
  const clean = ` ${String(text || "").toLowerCase().replace(/[^a-z0-9]/g, "")} `;
  const map = new Map<string, number>();
  for (let i = 0; i <= clean.length - 3; i++) {
    const tri = clean.slice(i, i + 3);
    map.set(tri, (map.get(tri) || 0) + 1);
  }
  return map;
}

function trigramCosine(a: Map<string, number>, b: Map<string, number>): number {
  if (a.size === 0 || b.size === 0) return 0;
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (const [k, va] of a.entries()) {
    normA += va * va;
    const vb = b.get(k);
    if (vb) dot += va * vb;
  }
  for (const vb of b.values()) {
    normB += vb * vb;
  }
  if (normA === 0 || normB === 0) return 0;
  return dot / (Math.sqrt(normA) * Math.sqrt(normB));
}

/**
 * Hybrid BM25 + Character Trigram Cosine Retriever over Indian financial/tax rules
 * and optional user-specific ledger/budget/portfolio chunks.
 */
export function retrieveFinancialRagContext(
  query: string,
  extraUserChunks: RagDocumentChunk[] = [],
  topK = 4
): RagRetrievalResult {
  const docs = [...STATIC_KNOWLEDGE_CHUNKS, ...extraUserChunks];
  const queryTokens = tokenize(query);
  const queryTri = charTrigrams(query);

  if (docs.length === 0 || (queryTokens.length === 0 && queryTri.size === 0)) {
    return { chunks: [], formattedContext: "" };
  }

  const docTokenLists = docs.map((d) => tokenize(`${d.title} ${d.tags.join(" ")} ${d.content}`));
  const avgDocLen =
    docTokenLists.reduce((acc, lst) => acc + lst.length, 0) / Math.max(1, docTokenLists.length);

  const df = new Map<string, number>();
  for (const tokens of docTokenLists) {
    const uniq = new Set(tokens);
    for (const t of uniq) {
      df.set(t, (df.get(t) || 0) + 1);
    }
  }

  const N = docs.length;
  const k1 = 1.4;
  const b = 0.75;

  const scored = docs.map((doc, idx) => {
    const tokens = docTokenLists[idx];
    const tf = new Map<string, number>();
    for (const t of tokens) {
      tf.set(t, (tf.get(t) || 0) + 1);
    }

    let bm25 = 0;
    for (const qt of queryTokens) {
      const f = tf.get(qt) || 0;
      if (f === 0) continue;
      const docFreq = df.get(qt) || 0;
      const idf = Math.log(1 + (N - docFreq + 0.5) / (docFreq + 0.5));
      const num = f * (k1 + 1);
      const den = f + k1 * (1 - b + (b * tokens.length) / Math.max(1, avgDocLen));
      bm25 += idf * (num / den);
    }

    // Tag exact hit bonus
    const tagSet = new Set(doc.tags.map((t) => t.toLowerCase()));
    let tagBonus = 0;
    for (const qt of queryTokens) {
      if (tagSet.has(qt)) tagBonus += 0.75;
    }

    const triSim = trigramCosine(queryTri, charTrigrams(`${doc.title} ${doc.tags.join(" ")}`));
    const totalScore = bm25 + tagBonus + triSim * 2.0;

    return {
      ...doc,
      score: Number(totalScore.toFixed(4)),
    };
  });

  const relevant = scored
    .filter((d) => d.score >= 0.45)
    .sort((a, b) => b.score - a.score)
    .slice(0, topK);

  if (relevant.length === 0) {
    return { chunks: [], formattedContext: "" };
  }

  const formattedContext = relevant
    .map((c, i) => `[RAG-${i + 1} | ${c.title}]\n${c.content}`)
    .join("\n\n");

  return {
    chunks: relevant,
    formattedContext,
  };
}

/**
 * Queries live user expenses, budgets, and holdings from Supabase and packages
 * them into retrievable RAG chunks + concise live summary for arthaX AI.
 */
export async function buildLiveUserRagContext(
  userId: string,
  query: string
): Promise<{
  liveSummary: string;
  ragContext: string;
  sources: Array<{ id: string; title: string; source: RagDocumentChunk["source"]; score: number }>;
}> {
  const currentMonth = getCurrentMonthYear();
  const istToday = getLocalDateString(new Date(), "Asia/Kolkata");
  const startOfMonth = `${currentMonth}-01`;

  try {
    const [expensesRes, incomeRes, budgetsRes, stocksRes, mfRes] = await Promise.all([
      supabaseAdmin
        .from("expenses")
        .select("title, amount, category, expense_date, transaction_type, tags")
        .eq("user_id", userId)
        .gte("expense_date", startOfMonth)
        .lte("expense_date", istToday)
        .order("expense_date", { ascending: false })
        .limit(80),
      supabaseAdmin
        .from("income")
        .select("title, amount, category, received_date")
        .eq("user_id", userId)
        .gte("received_date", startOfMonth)
        .lte("received_date", istToday)
        .limit(30),
      supabaseAdmin
        .from("budgets")
        .select("category, amount, month_year")
        .eq("user_id", userId)
        .eq("month_year", currentMonth),
      supabaseAdmin
        .from("stocks")
        .select("symbol, quantity, avg_buy_price, current_price")
        .eq("user_id", userId)
        .limit(30),
      supabaseAdmin
        .from("mutual_funds")
        .select("scheme_name, units, avg_nav, current_nav, invested_amount")
        .eq("user_id", userId)
        .limit(30),
    ]);

    const expenses = Array.isArray(expensesRes.data) ? expensesRes.data : [];
    const incomes = Array.isArray(incomeRes.data) ? incomeRes.data : [];
    const budgets = Array.isArray(budgetsRes.data) ? budgetsRes.data : [];
    const stocks = Array.isArray(stocksRes.data) ? stocksRes.data : [];
    const mfs = Array.isArray(mfRes.data) ? mfRes.data : [];

    const totalExpense = expenses
      .filter(
        (e) =>
          !/transfer/i.test(String(e.transaction_type || "")) &&
          !parseExpenseSemantics(e).excludeFromCashflow
      )
      .reduce((sum, e) => sum + Math.max(0, getSignedNetExpenseAmount(e)), 0);
    const totalIncome = incomes.reduce((sum, i) => sum + Math.max(0, Number(i.amount || 0)), 0);

    const catMap = new Map<string, number>();
    for (const e of expenses) {
      if (/transfer/i.test(String(e.transaction_type || ""))) continue;
      if (parseExpenseSemantics(e).excludeFromCashflow) continue;
      for (const alloc of expandExpenseCategoryAllocations(e)) {
        const cat = alloc.category || "Other";
        catMap.set(cat, (catMap.get(cat) || 0) + Math.max(0, alloc.amount));
      }
    }
    const topCats = Array.from(catMap.entries())
      .sort((a, b) => b[1] - a[1])
      .slice(0, 5)
      .map(([c, v]) => `${c}: ₹${Math.round(v).toLocaleString("en-IN")}`);

    const userChunks: RagDocumentChunk[] = [];

    if (expenses.length > 0) {
      const recentList = expenses
        .slice(0, 20)
        .map((e) => `${e.expense_date}: ${e.title} (${e.category}) ₹${Math.round(Number(e.amount || 0))}`)
        .join("; ");
      userChunks.push({
        id: "user-recent-expenses",
        source: "user_ledger",
        title: `User Expenses (${currentMonth})`,
        content: `Month-to-date total expense: ₹${Math.round(totalExpense).toLocaleString("en-IN")}. Top categories: ${topCats.join(", ")}. Recent items: ${recentList}`,
        tags: ["spend", "spending", "expense", "expenses", "month", ...Array.from(catMap.keys()).map((c) => c.toLowerCase())],
      });
    }

    if (budgets.length > 0) {
      const budgetDesc = budgets
        .map((b) => {
          const spent = catMap.get(String(b.category)) || 0;
          return `${b.category}: spent ₹${Math.round(spent)} / budget ₹${Math.round(Number(b.amount || 0))}`;
        })
        .join("; ");
      userChunks.push({
        id: "user-budgets",
        source: "user_budget",
        title: `User Monthly Budgets (${currentMonth})`,
        content: budgetDesc,
        tags: ["budget", "budgets", "limit", "overspent", "saving", "save"],
      });
    }

    if (stocks.length > 0 || mfs.length > 0) {
      const stockVal = stocks.reduce(
        (acc, s) => acc + Number(s.quantity || 0) * (Number(s.current_price || 0) || Number(s.avg_buy_price || 0)),
        0
      );
      const mfVal = mfs.reduce(
        (acc, m) => acc + (Number(m.units || 0) * (Number(m.current_nav || 0) || Number(m.avg_nav || 0)) || Number(m.invested_amount || 0)),
        0
      );
      const topSymbols = stocks.slice(0, 8).map((s) => String(s.symbol || "")).filter(Boolean);
      userChunks.push({
        id: "user-portfolio-holdings",
        source: "user_portfolio",
        title: "User Equity & Mutual Fund Portfolio",
        content:
          `Stocks (${stocks.length} holdings, est. ₹${Math.round(stockVal).toLocaleString("en-IN")}): ${topSymbols.join(", ")}. ` +
          `Mutual Funds (${mfs.length} schemes, est. ₹${Math.round(mfVal).toLocaleString("en-IN")}).`,
        tags: ["portfolio", "stocks", "equity", "mutual", "fund", "sip", "holdings", "invest", "investment", "ltcg", "stcg", ...topSymbols.map((s) => s.toLowerCase())],
      });
    }

    const rag = retrieveFinancialRagContext(query, userChunks, 4);
    const liveSummary = [
      `Month (${currentMonth}) Income: ₹${Math.round(totalIncome).toLocaleString("en-IN")}`,
      `Expense: ₹${Math.round(totalExpense).toLocaleString("en-IN")}`,
      topCats.length > 0 ? `Top Categories: ${topCats.slice(0, 3).join(", ")}` : "",
    ]
      .filter(Boolean)
      .join(" | ");

    return {
      liveSummary,
      ragContext: rag.formattedContext,
      sources: rag.chunks.map((c) => ({ id: c.id, title: c.title, source: c.source, score: c.score })),
    };
  } catch {
    const rag = retrieveFinancialRagContext(query, [], 3);
    return {
      liveSummary: "",
      ragContext: rag.formattedContext,
      sources: rag.chunks.map((c) => ({ id: c.id, title: c.title, source: c.source, score: c.score })),
    };
  }
}
