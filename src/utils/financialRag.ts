import { STATUTORY_TAX_PRESETS, LATEST_STATUTORY_AY } from "@/utils/taxRules";
import { supabaseAdmin } from "@/utils/supabase/admin";
import { computePrevMonth, getCurrentMonthYear, getLocalDateString } from "@/utils/monthUtils";
import { formatTransactionDisplay } from "@/utils/transactionDisplay";
import { isFamilyTransfer } from "@/utils/expenseFilter";
import { computeCreditCardMetrics } from "@/utils/creditCardMetrics";
import { getUserAccountCreditMetaMap, mergeAccountRowWithCreditMeta } from "@/lib/backend/accountCreditMeta";
import {
  expandExpenseCategoryAllocations,
  getSignedNetExpenseAmount,
  parseExpenseSemantics,
} from "@/utils/transactionSemantics";
import { invokePythonAfce, unwrapPythonAfceData } from "@/lib/backend/pythonAfceClient";

export interface RagDocumentChunk {
  id: string;
  source:
    | "statutory_tax"
    | "wealth_strategy"
    | "user_ledger"
    | "user_budget"
    | "user_portfolio"
    | "user_credit"
    | "user_goals"
    | "user_query_analytics";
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

const FINANCIAL_SYNONYM_MAP: Record<string, string[]> = {
  elss: ["80c", "tax", "mutual", "fund"],
  ppf: ["80c", "tax", "deduction"],
  nps: ["80ccd", "tax", "deduction"],
  hra: ["rent", "old", "regime"],
  it: ["tax", "regime"],
  itr: ["tax", "regime", "loss"],
  card: ["credit", "utilization", "due", "limit"],
  cards: ["credit", "utilization", "due", "limit"],
  utilization: ["credit", "card", "limit"],
  due: ["credit", "card", "statement"],
  rainy: ["emergency", "runway", "buffer"],
  reserve: ["emergency", "runway", "liquid"],
  stocks: ["equity", "ltcg", "stcg", "portfolio"],
  shares: ["equity", "ltcg", "stcg", "stocks"],
  gold: ["bullion", "sgb"],
  silver: ["bullion"],
  bitcoin: ["crypto", "vda"],
  btc: ["crypto", "vda"],
  eth: ["crypto", "vda"],
  goal: ["goals", "target", "milestone"],
  savings: ["income", "expense", "runway", "goal"],
  merchant: ["merchants", "spend", "spending", "payee"],
  payees: ["merchants", "merchant", "spend"],
  burn: ["expense", "spending", "runway", "trend"],
};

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
        `Rebalance annually when equity/debt/gold drift exceeds 5% from target allocation, and use the ₹1.25L annual LTCG exemption window before March 31. ` +
        `Keep credit card utilization below 30% of limit before statement generation to protect credit scores.`,
      tags: ["xirr", "cagr", "sip", "portfolio", "hhi", "concentration", "diversification", "rebalance", "allocation", "utilization"],
    },
    {
      id: "wealth-debt-avalanche-snowball",
      source: "wealth_strategy",
      title: "Debt Avalanche vs Snowball Paydown Strategy",
      content:
        `Debt Avalanche targets the highest APR/interest-rate liability first (such as 36%–42% credit card revolving balances or high-cost personal loans), ` +
        `minimizing total interest paid and mathematically shortening the debt-free timeline. ` +
        `Debt Snowball targets the smallest principal balance first to create quick psychological wins and behavioral momentum while paying minimums on other debts. ` +
        `Always compare total interest saved vs months-to-freedom before choosing between Avalanche and Snowball.`,
      tags: ["debt", "avalanche", "snowball", "apr", "interest", "loan", "credit", "card", "payoff", "repayment", "emi"],
    },
    {
      id: "tax-fno-audit-greeks",
      source: "statutory_tax",
      title: "F&O Tax Audit (Sec 44AB) & Options Greeks Risk",
      content:
        `Futures & Options (F&O) trading on recognized Indian exchanges is classified as non-speculative business income u/s 43(5) and reported in ITR-3. ` +
        `F&O Turnover for Section 44AB tax audit is the sum of absolute profits and absolute losses (plus option premium received on sales); ` +
        `tax audit applies if turnover exceeds ₹10 Crore (with >=95% digital transactions) or if declaring profit below 6% u/s 44AD after opting out. ` +
        `Options Greeks quantify risk: Delta (spot sensitivity), Gamma (delta curvature), Theta (daily time decay), Vega (IV sensitivity), and Rho (rate sensitivity).`,
      tags: ["fno", "futures", "options", "audit", "44ab", "43(5)", "turnover", "greeks", "delta", "gamma", "theta", "vega", "iv", "itr3"],
    },
    {
      id: "wealth-goal-glidepath-stepup-sip",
      source: "wealth_strategy",
      title: "Goal Glide-Path De-Risking & Step-Up SIP",
      content:
        `A Step-Up SIP increases your monthly SIP contribution by a fixed annual percentage (e.g., 5%–15% per year aligned with salary hikes) ` +
        `to combat inflation and reach long-term wealth goals significantly faster than a flat SIP. ` +
        `Goal Glide-Path de-risking progressively shifts corpus from equity (100% -> 60% -> 20%) into debt/liquid funds 1 to 3 years before the target goal date ` +
        `to protect accumulated capital from sequence-of-returns crashes near withdrawal.`,
      tags: ["goal", "goals", "glide", "glidepath", "stepup", "step-up", "sip", "inflation", "corpus", "derisk", "allocation", "target"],
    },
    {
      id: "tax-advance-tax-234c",
      source: "statutory_tax",
      title: "Advance Tax Quarterly Schedule & Section 234C Interest",
      content:
        `Under the Income Tax Act, taxpayers with net tax liability >= ₹10,000 (after TDS/TCS) must pay Advance Tax in 4 cumulative installments: ` +
        `June 15 (15%), September 15 (45%), December 15 (75%), and March 15 (100%). ` +
        `Section 234C charges 1% simple interest per month for 3 months on Q1–Q3 cumulative shortfalls and 1% for 1 month on Q4 shortfall ` +
        `(note: unexpected capital gains realized later in the year are exempt from prior-quarter 234C shortfall interest if paid in remaining installments).`,
      tags: ["advance", "tax", "234c", "234b", "installment", "quarterly", "shortfall", "interest", "june", "september", "december", "march", "tds"],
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

function expandQueryTokens(tokens: string[]): string[] {
  const expanded = new Set<string>(tokens);
  for (const t of tokens) {
    const syns = FINANCIAL_SYNONYM_MAP[t];
    if (syns) {
      for (const s of syns) expanded.add(s);
    }
  }
  return Array.from(expanded);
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

function vectorCosine(a: number[], b: number[]): number {
  if (a.length === 0 || a.length !== b.length) return 0;
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    normA += a[i] * a[i];
    normB += b[i] * b[i];
  }
  if (normA === 0 || normB === 0) return 0;
  return dot / (Math.sqrt(normA) * Math.sqrt(normB));
}

const staticEmbeddingCache = new Map<string, number[]>();

async function fetchGeminiEmbedding(text: string): Promise<number[] | null> {
  const apiKey = process.env.GEMINI_API_KEY?.trim();
  if (!apiKey) return null;

  const clean = String(text || "").trim().slice(0, 1800);
  if (!clean) return null;

  for (const model of ["text-embedding-004", "gemini-embedding-001"]) {
    try {
      const res = await fetch(
        `https://generativelanguage.googleapis.com/v1beta/models/${model}:embedContent`,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "x-goog-api-key": apiKey,
          },
          signal: AbortSignal.timeout(4000),
          body: JSON.stringify({
            content: { parts: [{ text: clean }] },
          }),
        }
      );
      if (!res.ok) continue;
      const json = await res.json();
      const values = json?.embedding?.values;
      if (Array.isArray(values) && values.length > 0) {
        return values.map(Number);
      }
    } catch {
      continue;
    }
  }
  return null;
}

/**
 * Hybrid BM25 + Financial Synonym + Character Trigram Retriever over Indian financial/tax rules
 * and user-specific ledger/budget/portfolio/credit chunks.
 */
export function retrieveFinancialRagContext(
  query: string,
  extraUserChunks: RagDocumentChunk[] = [],
  topK = 4
): RagRetrievalResult {
  const docs = [...STATIC_KNOWLEDGE_CHUNKS, ...extraUserChunks];
  const baseTokens = tokenize(query);
  const queryTokens = expandQueryTokens(baseTokens);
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

    // Direct boost for query-targeted computed chunks
    const queryAnalyticsBoost = doc.source === "user_query_analytics" ? 3.5 : 0;

    const triSim = trigramCosine(queryTri, charTrigrams(`${doc.title} ${doc.tags.join(" ")}`));
    const lexicalRaw = bm25 + tagBonus + queryAnalyticsBoost;
    const combinedRaw = lexicalRaw + triSim * 2.0;

    return {
      doc,
      lexicalRaw,
      triSim,
      combinedRaw,
    };
  });

  const relevantCandidates = scored.filter((d) => d.combinedRaw >= 0.45);
  if (relevantCandidates.length === 0) {
    return { chunks: [], formattedContext: "" };
  }

  // Rank separately by BM25 lexical score and character-trigram similarity, then fuse via RRF
  const bm25Ranked = [...relevantCandidates].sort((a, b) => b.lexicalRaw - a.lexicalRaw);
  const triRanked = [...relevantCandidates].sort((a, b) => b.triSim - a.triSim);

  const bm25RankMap = new Map<string, number>();
  bm25Ranked.forEach((item, idx) => bm25RankMap.set(item.doc.id, idx + 1));

  const triRankMap = new Map<string, number>();
  triRanked.forEach((item, idx) => triRankMap.set(item.doc.id, idx + 1));

  const rrfK = 60;
  const relevant = relevantCandidates
    .map((item) => {
      const bRank = bm25RankMap.get(item.doc.id) ?? relevantCandidates.length + 1;
      const tRank = triRankMap.get(item.doc.id) ?? relevantCandidates.length + 1;
      const rrfScore = 1 / (rrfK + bRank) + 0.75 / (rrfK + tRank);
      // Preserve strong ordering signal from query-targeted analytics and exact lexical hits
      const tieBreak = Math.min(0.015, item.combinedRaw * 0.0015);
      const analyticsBonus = item.doc.source === "user_query_analytics" ? 0.02 : 0;
      return {
        ...item.doc,
        score: Number((rrfScore + tieBreak + analyticsBonus).toFixed(4)),
      };
    })
    .sort((a, b) => b.score - a.score)
    .slice(0, topK);

  const formattedContext = relevant
    .map((c, i) => `[RAG-${i + 1} | ${c.title}]\n${c.content}`)
    .join("\n\n");

  return {
    chunks: relevant,
    formattedContext,
  };
}

/**
 * Dense Vector + BM25 Reciprocal Rank Fusion (RRF) retriever.
 * Uses Gemini Embeddings when configured and silently falls back to lexical Hybrid RAG otherwise.
 */
export async function retrieveFinancialRagHybridAsync(
  query: string,
  extraUserChunks: RagDocumentChunk[] = [],
  topK = 5
): Promise<RagRetrievalResult> {
  const lexicalResult = retrieveFinancialRagContext(
    query,
    extraUserChunks,
    Math.max(topK + 4, STATIC_KNOWLEDGE_CHUNKS.length + extraUserChunks.length)
  );
  if (lexicalResult.chunks.length === 0) {
    return lexicalResult;
  }

  const apiKey = process.env.GEMINI_API_KEY?.trim();
  if (!apiKey) {
    const sliced = lexicalResult.chunks.slice(0, topK);
    return {
      chunks: sliced,
      formattedContext: sliced.map((c, i) => `[RAG-${i + 1} | ${c.title}]\n${c.content}`).join("\n\n"),
    };
  }

  try {
    const queryVec = await fetchGeminiEmbedding(query);
    if (!queryVec) {
      const sliced = lexicalResult.chunks.slice(0, topK);
      return {
        chunks: sliced,
        formattedContext: sliced.map((c, i) => `[RAG-${i + 1} | ${c.title}]\n${c.content}`).join("\n\n"),
      };
    }

    const candidates = lexicalResult.chunks.slice(0, 10);
    const chunkVecs = await Promise.all(
      candidates.map(async (c) => {
        const isStaticChunk = c.source === "statutory_tax" || c.source === "wealth_strategy";
        const cacheKey = isStaticChunk ? `${c.id}:${c.content.slice(0, 80)}` : "";
        const cached = isStaticChunk ? staticEmbeddingCache.get(cacheKey) : undefined;
        if (cached) return { id: c.id, sim: vectorCosine(queryVec, cached) };

        const vec = await fetchGeminiEmbedding(`${c.title}\n${c.content}`);
        if (vec && isStaticChunk && staticEmbeddingCache.size < 200) {
          staticEmbeddingCache.set(cacheKey, vec);
        }
        return { id: c.id, sim: vec ? vectorCosine(queryVec, vec) : 0 };
      })
    );

    const vectorRanks = [...chunkVecs]
      .sort((a, b) => b.sim - a.sim)
      .reduce((map, item, idx) => {
        map.set(item.id, idx + 1);
        return map;
      }, new Map<string, number>());

    const triRanks = [...candidates]
      .map((c) => ({
        id: c.id,
        sim: trigramCosine(charTrigrams(query), charTrigrams(`${c.title} ${c.tags.join(" ")}`)),
      }))
      .sort((a, b) => b.sim - a.sim)
      .reduce((map, item, idx) => {
        map.set(item.id, idx + 1);
        return map;
      }, new Map<string, number>());

    const rrfK = 60;
    const fused = candidates
      .map((chunk, lexIdx) => {
        const lexRank = lexIdx + 1;
        const triRank = triRanks.get(chunk.id) ?? candidates.length + 1;
        const vecRank = vectorRanks.get(chunk.id) ?? candidates.length + 1;
        const rrfScore = 1 / (rrfK + lexRank) + 0.7 / (rrfK + triRank) + 1.15 / (rrfK + vecRank);
        const queryAnalyticsBonus = chunk.source === "user_query_analytics" ? 0.02 : 0;
        return {
          ...chunk,
          score: Number((rrfScore + queryAnalyticsBonus).toFixed(4)),
        };
      })
      .sort((a, b) => b.score - a.score)
      .slice(0, topK);

    return {
      chunks: fused,
      formattedContext: fused.map((c, i) => `[RAG-${i + 1} | ${c.title}]\n${c.content}`).join("\n\n"),
    };
  } catch {
    const sliced = lexicalResult.chunks.slice(0, topK);
    return {
      chunks: sliced,
      formattedContext: sliced.map((c, i) => `[RAG-${i + 1} | ${c.title}]\n${c.content}`).join("\n\n"),
    };
  }
}

const MONTH_NAME_MAP: Record<string, number> = {
  january: 1, jan: 1,
  february: 2, feb: 2,
  march: 3, mar: 3,
  april: 4, apr: 4,
  may: 5,
  june: 6, jun: 6,
  july: 7, jul: 7,
  august: 8, aug: 8,
  september: 9, sep: 9, sept: 9,
  october: 10, oct: 10,
  november: 11, nov: 11,
  december: 12, dec: 12,
};

interface ExpenseRecord {
  title: string;
  amount: number | string;
  category: string;
  expense_date: string;
  notes?: string | null;
  tags?: string[] | null;
  transaction_type?: string | null;
  transfer_id?: string | null;
}

const ANALYTICS_QUERY_NOISE_TOKENS = new Set([
  "spend", "spent", "spending", "month", "months", "monthly", "last", "prev",
  "previous", "total", "much", "many", "average", "avg", "paid", "pay", "cost",
  "expense", "expenses", "this", "year", "money", "tell", "show",
]);

function buildQueryTargetedAnalyticsChunk(
  query: string,
  cleanExpenses: ExpenseRecord[],
  monthKeys: string[],
  currentMonth: string
): RagDocumentChunk | null {
  const qLower = query.toLowerCase();
  const qTokens = tokenize(query);
  const merchantQueryTokens = qTokens.filter(
    (t) => t.length >= 3 && !ANALYTICS_QUERY_NOISE_TOKENS.has(t) && !MONTH_NAME_MAP[t]
  );
  if (qTokens.length === 0 || cleanExpenses.length === 0) return null;

  // 1. Check for specific merchant / payee match inside user's 6-month history
  const matchedMerchants = new Map<string, { total: number; count: number; lastDate: string; cats: Set<string> }>();
  for (const e of cleanExpenses) {
    const net = Math.max(0, getSignedNetExpenseAmount(e));
    if (net <= 0) continue;
    const disp = formatTransactionDisplay({
      title: e.title,
      notes: e.notes,
      category: e.category,
      tags: e.tags,
      direction: "DEBIT",
    }).displayTitle;

    const hay = `${e.title || ""} ${disp}`.toLowerCase();
    const matchedToken = merchantQueryTokens.find((t) => hay.includes(t));
    if (!matchedToken) continue;

    const key = disp || e.title;
    const prev = matchedMerchants.get(key) || { total: 0, count: 0, lastDate: "", cats: new Set<string>() };
    prev.total += net;
    prev.count += 1;
    if (e.expense_date > prev.lastDate) prev.lastDate = e.expense_date;
    prev.cats.add(e.category);
    matchedMerchants.set(key, prev);
  }

  // 2. Check for specific month mention (e.g., "last month", "november", "october")
  let targetMonth: string | null = null;
  if (/\b(?:last|prev|previous)\s+month\b/.test(qLower)) {
    targetMonth = computePrevMonth(currentMonth, "2020-01");
  } else {
    for (const [mWord, mNum] of Object.entries(MONTH_NAME_MAP)) {
      if (new RegExp(`\\b${mWord}\\b`).test(qLower)) {
        const suffix = `-${String(mNum).padStart(2, "0")}`;
        targetMonth = monthKeys.find((k) => k.endsWith(suffix)) || null;
        if (targetMonth) break;
      }
    }
  }

  const lines: string[] = [];

  if (matchedMerchants.size > 0) {
    const topMatches = Array.from(matchedMerchants.entries())
      .sort((a, b) => b[1].total - a[1].total)
      .slice(0, 6);
    const totalMatched = topMatches.reduce((s, [, info]) => s + info.total, 0);
    const summary = topMatches
      .map(
        ([name, info]) =>
          `${name}: ₹${Math.round(info.total).toLocaleString("en-IN")} (${info.count} txns, avg ₹${Math.round(info.total / info.count).toLocaleString("en-IN")}, last ${info.lastDate})`
      )
      .join("; ");
    lines.push(
      `Query-Matched Payee Stats (6M window, ₹${Math.round(totalMatched).toLocaleString("en-IN")} total): ${summary}`
    );
  }

  if (targetMonth) {
    const monthRows = cleanExpenses.filter((e) => e.expense_date?.startsWith(targetMonth!));
    const monthTotal = monthRows.reduce((s, e) => s + Math.max(0, getSignedNetExpenseAmount(e)), 0);
    const catMap = new Map<string, number>();
    for (const r of monthRows) {
      for (const alloc of expandExpenseCategoryAllocations(r)) {
        catMap.set(alloc.category, (catMap.get(alloc.category) || 0) + Math.max(0, alloc.amount));
      }
    }
    const topMonthCats = Array.from(catMap.entries())
      .sort((a, b) => b[1] - a[1])
      .slice(0, 4)
      .map(([c, v]) => `${c}: ₹${Math.round(v).toLocaleString("en-IN")}`)
      .join(", ");
    lines.push(
      `Target Month (${targetMonth}) Verified Net Spend: ₹${Math.round(monthTotal).toLocaleString("en-IN")} across ${monthRows.length} transactions${topMonthCats ? ` (${topMonthCats})` : ""}.`
    );
  }

  if (lines.length === 0) return null;

  return {
    id: "user-query-targeted-analytics",
    source: "user_query_analytics",
    title: "Exact Query-Matched User Metrics",
    content: lines.join(" "),
    tags: [...qTokens, "query", "exact", "merchant", "month"],
  };
}

/**
 * Queries 6 months of user expenses, income, credit cards, budgets, goals, and multi-asset holdings
 * from Supabase and packages them into hybrid RAG chunks + concise live summary for arthaX AI.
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

  const monthKeys: string[] = [currentMonth];
  let cursor = currentMonth;
  for (let i = 1; i < 6; i++) {
    cursor = computePrevMonth(cursor, "2020-01");
    monthKeys.unshift(cursor);
  }
  const sixMonthsStart = `${monthKeys[0]}-01`;

  try {
    const [
      expensesRes,
      incomeRes,
      budgetsRes,
      accountsRes,
      ccMetaMap,
      goalsRes,
      stocksRes,
      mfRes,
      bondsRes,
      bullionRes,
      cryptoRes,
    ] = await Promise.all([
      supabaseAdmin
        .from("expenses")
        .select("title, amount, category, expense_date, notes, tags, transaction_type, transfer_id")
        .eq("user_id", userId)
        .gte("expense_date", sixMonthsStart)
        .lte("expense_date", istToday)
        .order("expense_date", { ascending: false })
        .limit(1500),
      supabaseAdmin
        .from("income")
        .select("title, amount, category, received_date")
        .eq("user_id", userId)
        .gte("received_date", sixMonthsStart)
        .lte("received_date", istToday)
        .limit(500),
      supabaseAdmin
        .from("budgets")
        .select("category, amount, month_year")
        .eq("user_id", userId)
        .eq("month_year", currentMonth),
      supabaseAdmin
        .from("accounts")
        .select("id, name, type, classification, balance, last_four, credit_limit, billing_cycle_day, payment_due_day, reward_points")
        .eq("user_id", userId),
      getUserAccountCreditMetaMap(userId).catch(() => ({})),
      supabaseAdmin
        .from("family_goals")
        .select("title, current_amount, target_amount, target_date")
        .eq("user_id", userId)
        .limit(20),
      supabaseAdmin
        .from("stock_holdings")
        .select("symbol, exchange, quantity, avg_buy_price")
        .eq("user_id", userId)
        .limit(50),
      supabaseAdmin
        .from("mutual_fund_holdings")
        .select("scheme_name, units, avg_nav, current_nav, invested_amount")
        .eq("user_id", userId)
        .limit(50),
      supabaseAdmin
        .from("bond_holdings")
        .select("quantity, avg_buy_price, invested_amount, current_price, face_value")
        .eq("user_id", userId)
        .limit(30),
      supabaseAdmin
        .from("bullion_holdings")
        .select("metal, weight_grams, quantity, total_buy_price")
        .eq("user_id", userId)
        .limit(20),
      supabaseAdmin
        .from("crypto_holdings")
        .select("asset, total_value_usd")
        .eq("user_id", userId)
        .limit(30),
    ]);

    const allExpenses = Array.isArray(expensesRes.data) ? (expensesRes.data as ExpenseRecord[]) : [];
    const allIncomes = Array.isArray(incomeRes.data) ? incomeRes.data : [];
    const budgets = Array.isArray(budgetsRes.data) ? budgetsRes.data : [];
    const rawAccounts = Array.isArray(accountsRes.data) ? accountsRes.data : [];
    const goals = Array.isArray(goalsRes.data) ? goalsRes.data : [];
    const stocks = Array.isArray(stocksRes.data) ? stocksRes.data : [];
    const mfs = Array.isArray(mfRes.data) ? mfRes.data : [];
    const bonds = Array.isArray(bondsRes.data) ? bondsRes.data : [];
    const bullion = Array.isArray(bullionRes.data) ? bullionRes.data : [];
    const crypto = Array.isArray(cryptoRes.data) ? cryptoRes.data : [];

    const cleanExpenses = allExpenses.filter((e) => {
      if (isFamilyTransfer(e)) return false;
      const txType = String(e.transaction_type || "").toLowerCase();
      if (/transfer/.test(txType) || e.transfer_id) return false;
      if (parseExpenseSemantics(e).excludeFromCashflow) return false;
      return true;
    });

    const currentMonthExpenses = cleanExpenses.filter((e) => e.expense_date?.startsWith(currentMonth));
    const currentMonthIncomes = allIncomes.filter((i) => String(i.received_date || "").startsWith(currentMonth));

    const totalExpense = currentMonthExpenses.reduce(
      (sum, e) => sum + Math.max(0, getSignedNetExpenseAmount(e)),
      0
    );
    const totalIncome = currentMonthIncomes.reduce(
      (sum, i) => sum + Math.max(0, Number(i.amount || 0)),
      0
    );

    const catMap = new Map<string, number>();
    for (const e of currentMonthExpenses) {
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

    // 0. Query-Targeted Analytics Chunk (merchant / past month specific)
    const targetedChunk = buildQueryTargetedAnalyticsChunk(query, cleanExpenses, monthKeys, currentMonth);
    if (targetedChunk) {
      userChunks.push(targetedChunk);
    }

    // 1. Current Month Expenses + Split/Refund-Adjusted Top Payees
    if (currentMonthExpenses.length > 0) {
      const recentList = currentMonthExpenses
        .slice(0, 15)
        .map((e) => {
          const rawDisp = formatTransactionDisplay({
            title: e.title,
            notes: e.notes,
            category: e.category,
            tags: e.tags,
            direction: "DEBIT",
          }).displayTitle;
          const disp = rawDisp
            .replace(/\b[A-Z]{5}\d{4}[A-Z]\b/g, "[PAN_MASKED]")
            .replace(/\b\d{6,16}\b/g, (m) => `****${m.slice(-4)}`);
          return `${e.expense_date}: ${disp} (${e.category}) ₹${Math.round(Math.max(0, getSignedNetExpenseAmount(e)))}`;
        })
        .join("; ");
      userChunks.push({
        id: "user-recent-expenses",
        source: "user_ledger",
        title: `User Expenses (${currentMonth})`,
        content: `Month-to-date net expense: ₹${Math.round(totalExpense).toLocaleString("en-IN")}. Top categories: ${topCats.join(", ")}. Recent items: ${recentList}`,
        tags: ["spend", "spending", "expense", "expenses", "month", ...Array.from(catMap.keys()).map((c) => c.toLowerCase())],
      });
    }

    // 2. 6-Month Cashflow Trend + Top Merchants
    const monthlySummaryLines: string[] = [];
    for (const ym of monthKeys) {
      const mExp = cleanExpenses
        .filter((e) => e.expense_date?.startsWith(ym))
        .reduce((s, e) => s + Math.max(0, getSignedNetExpenseAmount(e)), 0);
      const mInc = allIncomes
        .filter((i) => String(i.received_date || "").startsWith(ym))
        .reduce((s, i) => s + Math.max(0, Number(i.amount || 0)), 0);
      if (mExp > 0 || mInc > 0) {
        monthlySummaryLines.push(
          `${ym}: In ₹${Math.round(mInc).toLocaleString("en-IN")} / Out ₹${Math.round(mExp).toLocaleString("en-IN")}`
        );
      }
    }
    const merchantTotals = new Map<string, { spend: number; count: number }>();
    for (const e of cleanExpenses) {
      const disp = formatTransactionDisplay({
        title: e.title,
        notes: e.notes,
        category: e.category,
        tags: e.tags,
        direction: "DEBIT",
      }).displayTitle;
      const cur = merchantTotals.get(disp) || { spend: 0, count: 0 };
      cur.spend += Math.max(0, getSignedNetExpenseAmount(e));
      cur.count += 1;
      merchantTotals.set(disp, cur);
    }
    const topMerchants6m = Array.from(merchantTotals.entries())
      .sort((a, b) => b[1].spend - a[1].spend)
      .slice(0, 6)
      .map(([name, m]) => `${name}: ₹${Math.round(m.spend).toLocaleString("en-IN")} (${m.count}x)`);

    if (monthlySummaryLines.length > 0 || topMerchants6m.length > 0) {
      userChunks.push({
        id: "user-6m-trend-merchants",
        source: "user_ledger",
        title: "6-Month Cashflow History & Top Payees",
        content: `Monthly Cashflow: ${monthlySummaryLines.join(" | ")}. Top 6M Merchants: ${topMerchants6m.join(", ")}.`,
        tags: ["history", "trend", "last", "month", "months", "compare", "merchant", "merchants", "top", "income", "burn", "savings"],
      });
    }

    // 3. Monthly Budgets Status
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

    // 4. Credit Card Limits, Utilization & Upcoming Due Dates
    const ccSummaries: string[] = [];
    for (const acc of rawAccounts) {
      const merged = mergeAccountRowWithCreditMeta(
        acc as Record<string, unknown>,
        (ccMetaMap as Record<string, Record<string, unknown>>)[String(acc.id)]
      );
      const metrics = computeCreditCardMetrics(merged);
      if (metrics.isCreditCard) {
        const parts = [`${acc.name}: balance ₹${Math.round(metrics.outstanding).toLocaleString("en-IN")}`];
        if (metrics.creditLimit) parts.push(`limit ₹${Math.round(metrics.creditLimit).toLocaleString("en-IN")} (${metrics.utilizationPercent}% util)`);
        if (metrics.nextDueDate) parts.push(`due ${metrics.nextDueDate} (${metrics.daysUntilDue}d)`);
        if (metrics.rewardPoints !== null) parts.push(`${metrics.rewardPoints} pts`);
        ccSummaries.push(parts.join(", "));
      }
    }
    if (ccSummaries.length > 0) {
      userChunks.push({
        id: "user-credit-cards",
        source: "user_credit",
        title: "Credit Card Utilization & Due Dates",
        content: ccSummaries.join(" | "),
        tags: ["credit", "card", "cards", "limit", "utilization", "due", "statement", "bill", "rewards", "debt"],
      });
    }

    // 5. Financial Goals
    if (goals.length > 0) {
      const goalLines = goals.slice(0, 8).map((g) => {
        const cur = Number(g.current_amount || 0);
        const tgt = Number(g.target_amount || 0);
        const pct = tgt > 0 ? Math.round((cur / tgt) * 100) : 0;
        return `${g.title}: ₹${Math.round(cur).toLocaleString("en-IN")} / ₹${Math.round(tgt).toLocaleString("en-IN")} (${pct}%${g.target_date ? `, target ${g.target_date}` : ""})`;
      });
      userChunks.push({
        id: "user-goals",
        source: "user_goals",
        title: "Savings & Financial Goals",
        content: goalLines.join("; "),
        tags: ["goal", "goals", "target", "milestone", "saving", "savings"],
      });
    }

    // 6. Comprehensive Multi-Asset Portfolio (Fixed exact Supabase table names)
    if (stocks.length > 0 || mfs.length > 0 || bonds.length > 0 || bullion.length > 0 || crypto.length > 0) {
      const stockVal = stocks.reduce(
        (acc, s) => acc + Number(s.quantity || 0) * Number(s.avg_buy_price || 0),
        0
      );
      const mfVal = mfs.reduce(
        (acc, m) => acc + (Number(m.invested_amount || 0) || Number(m.units || 0) * (Number(m.current_nav || 0) || Number(m.avg_nav || 0))),
        0
      );
      const bondVal = bonds.reduce(
        (acc, b) => acc + (Number(b.invested_amount || 0) || Number(b.quantity || 0) * (Number(b.current_price || 0) || Number(b.avg_buy_price || 0) || Number(b.face_value || 1000))),
        0
      );
      const bullionVal = bullion.reduce((acc, b) => acc + Number(b.total_buy_price || 0), 0);
      const cryptoUsd = crypto.reduce((acc, c) => acc + Number(c.total_value_usd || 0), 0);

      const topSymbols = stocks.slice(0, 8).map((s) => String(s.symbol || "")).filter(Boolean);
      userChunks.push({
        id: "user-portfolio-holdings",
        source: "user_portfolio",
        title: "User Multi-Asset Investment Portfolio",
        content:
          `Stocks (${stocks.length} holdings, cost ₹${Math.round(stockVal).toLocaleString("en-IN")}): ${topSymbols.join(", ")}. ` +
          `Mutual Funds (${mfs.length} schemes, est. ₹${Math.round(mfVal).toLocaleString("en-IN")}). ` +
          `Bonds (${bonds.length}, est. ₹${Math.round(bondVal).toLocaleString("en-IN")}). ` +
          `Gold/Silver Bullion (₹${Math.round(bullionVal).toLocaleString("en-IN")}). ` +
          `Crypto ($${Math.round(cryptoUsd).toLocaleString("en-US")} USD across ${crypto.length} assets).`,
        tags: ["portfolio", "stocks", "equity", "mutual", "fund", "sip", "holdings", "invest", "investment", "ltcg", "stcg", "bonds", "gold", "bullion", "crypto", ...topSymbols.map((s) => s.toLowerCase())],
      });
    }

    // 7. Deterministic Financial Health Score & 30/60/90 Cash Flow Forecast (Zero LLM Math)
    let liquidCashTotal = 0;
    let totalLiabilitiesVal = 0;
    let totalCreditLimit = 0;
    let totalCreditUsed = 0;
    for (const acc of rawAccounts) {
      const merged = mergeAccountRowWithCreditMeta(
        acc as Record<string, unknown>,
        (ccMetaMap as Record<string, Record<string, unknown>>)[String(acc.id)]
      );
      const metrics = computeCreditCardMetrics(merged);
      const bal = Number(acc.balance || 0);
      const isLiab = acc.classification === "liability" || /credit|loan/i.test(String(acc.type || ""));
      if (metrics.isCreditCard) {
        totalCreditUsed += Math.max(0, metrics.outstanding);
        if (metrics.creditLimit) totalCreditLimit += metrics.creditLimit;
      }
      if (isLiab) {
        if (bal >= 0) totalLiabilitiesVal += bal;
        else liquidCashTotal += Math.abs(bal);
      } else {
        liquidCashTotal += bal;
      }
    }

    const stockTotalEst = stocks.reduce(
      (acc, s) => acc + Number(s.quantity || 0) * Number(s.avg_buy_price || 0),
      0
    );
    const mfTotalEst = mfs.reduce(
      (acc, m) => acc + (Number(m.invested_amount || 0) || Number(m.units || 0) * (Number(m.current_nav || 0) || Number(m.avg_nav || 0))),
      0
    );
    const bondTotalEst = bonds.reduce(
      (acc, b) => acc + (Number(b.invested_amount || 0) || Number(b.quantity || 0) * (Number(b.current_price || 0) || Number(b.avg_buy_price || 0) || Number(b.face_value || 1000))),
      0
    );
    const bullionTotalEst = bullion.reduce((acc, b) => acc + Number(b.total_buy_price || 0), 0);
    const totalAssetsEst = liquidCashTotal + stockTotalEst + mfTotalEst + bondTotalEst + bullionTotalEst;
    const netWorthEst = totalAssetsEst - totalLiabilitiesVal;

    const monthlyExpenseVals = monthKeys
      .map((ym) =>
        cleanExpenses
          .filter((e) => e.expense_date?.startsWith(ym))
          .reduce((s, e) => s + Math.max(0, getSignedNetExpenseAmount(e)), 0)
      )
      .filter((v) => v > 0);
    const avgMonthlySpend =
      monthlyExpenseVals.length > 0
        ? monthlyExpenseVals.reduce((s, v) => s + v, 0) / monthlyExpenseVals.length
        : totalExpense;

    const sleeveVals = [stockTotalEst, mfTotalEst, bondTotalEst, bullionTotalEst, liquidCashTotal].filter((v) => v > 0);
    const sleevesCount = sleeveVals.length;
    const invSum = sleeveVals.reduce((s, v) => s + v, 0);
    const hhiApprox =
      invSum > 0
        ? sleeveVals.reduce((s, v) => s + ((v / invSum) * 100) ** 2, 0)
        : null;

    const [healthCall, cashflowCall] = await Promise.all([
      invokePythonAfce<Record<string, unknown>>({
        path: "/api/py/calculations/health-score",
        userId,
        method: "POST",
        body: {
          ...(totalIncome > 0 ? { monthly_income: totalIncome } : {}),
          ...(totalExpense > 0 || avgMonthlySpend > 0
            ? { monthly_expense: totalExpense > 0 ? totalExpense : avgMonthlySpend }
            : {}),
          liquid_cash: liquidCashTotal,
          ...(totalAssetsEst > 0 ? { total_assets: totalAssetsEst } : {}),
          total_liabilities: totalLiabilitiesVal,
          ...(hhiApprox !== null ? { hhi_score: Math.round(hhiApprox) } : {}),
          ...(sleevesCount > 0 ? { asset_sleeves_count: sleevesCount } : {}),
          ...(monthlyExpenseVals.length >= 3 ? { monthly_expense_history: monthlyExpenseVals } : {}),
          ...(totalCreditLimit > 0 ? { credit_limit: totalCreditLimit, credit_used: totalCreditUsed } : {}),
        },
        timeoutMs: 3500,
      }),
      invokePythonAfce<Record<string, unknown>>({
        path: "/api/py/calculations/forecast/cashflow",
        userId,
        method: "POST",
        body: {
          liquid_cash: liquidCashTotal,
          expected_monthly_income: totalIncome,
          predicted_variable_monthly_spend: avgMonthlySpend,
          upcoming_bills_30d: totalCreditUsed,
        },
        timeoutMs: 3500,
      }),
    ]);

    const healthScore = healthCall.ok && healthCall.data
      ? unwrapPythonAfceData<{
          overall_score?: number | null;
          grade?: string;
          data_completeness_pct?: number;
          positive_drivers?: string[];
          negative_drivers?: string[];
        }>(healthCall.data)
      : null;

    const cashflowForecast = cashflowCall.ok && cashflowCall.data
      ? unwrapPythonAfceData<{
          horizons?: Array<{ projected_cash_balance?: number }>;
          shortfall_warnings?: string[];
        }>(cashflowCall.data)
      : null;

    const horizons = Array.isArray(cashflowForecast?.horizons) ? cashflowForecast!.horizons : [];
    const h30 = horizons[0];
    const h60 = horizons[1];
    const h90 = horizons[2];

    const drivers = healthScore
      ? [...(healthScore.positive_drivers || []), ...(healthScore.negative_drivers || [])].slice(0, 4)
      : [];

    userChunks.push({
      id: "user-health-and-forecast",
      source: "user_query_analytics",
      title: "Verified Net Worth, Financial Health Score & 30/60/90 Cash Forecast",
      content:
        `[FACT] Liquid Cash: ₹${Math.round(liquidCashTotal).toLocaleString("en-IN")}, Total Assets (est. INR ex-crypto): ₹${Math.round(totalAssetsEst).toLocaleString("en-IN")}, Liabilities: ₹${Math.round(totalLiabilitiesVal).toLocaleString("en-IN")}, Net Worth: ₹${Math.round(netWorthEst).toLocaleString("en-IN")}. ` +
        (healthScore
          ? `[FACT] Financial Health Score: ${healthScore.overall_score ?? "N/A"}/100 (${healthScore.grade ?? "N/A"}, completeness ${healthScore.data_completeness_pct ?? 0}%). Drivers: ${drivers.join("; ") || "Insufficient history"}. `
          : `[UNAVAILABLE] Financial Health Score calculation engine (Python AFCE) is temporarily unavailable. `) +
        (cashflowForecast && horizons.length >= 3
          ? `[PREDICTION] 30/60/90-day projected cash balance: 30d ₹${Math.round(Number(h30?.projected_cash_balance || 0)).toLocaleString("en-IN")}, 60d ₹${Math.round(Number(h60?.projected_cash_balance || 0)).toLocaleString("en-IN")}, 90d ₹${Math.round(Number(h90?.projected_cash_balance || 0)).toLocaleString("en-IN")}.`
          : `[UNAVAILABLE] 30/60/90-day cashflow forecast calculation engine (Python AFCE) is temporarily unavailable.`),
      tags: ["net", "worth", "health", "score", "forecast", "runway", "cashflow", "30", "60", "90", "fall", "20%", "shock", "obligations"],
    });

    // 8. Automated Deterministic Financial Insights (Anomalies, Overruns, Concentration)
    const automatedInsights: string[] = [];
    for (const b of budgets) {
      const limit = Number(b.amount || 0);
      const spent = catMap.get(String(b.category)) || 0;
      if (limit > 0 && spent > limit) {
        automatedInsights.push(`[FACT] Budget overrun in ${b.category}: spent ₹${Math.round(spent).toLocaleString("en-IN")} vs limit ₹${Math.round(limit).toLocaleString("en-IN")}.`);
      }
    }
    if (monthlyExpenseVals.length >= 2) {
      const prevExp = monthlyExpenseVals[monthlyExpenseVals.length - 2];
      const curExp = monthlyExpenseVals[monthlyExpenseVals.length - 1];
      if (prevExp > 0 && curExp > prevExp * 1.2) {
        automatedInsights.push(`[FACT] Latest month spending increased ${Math.round(((curExp - prevExp) / prevExp) * 100)}% vs prior month.`);
      }
    }
    if (hhiApprox !== null && hhiApprox > 2500) {
      automatedInsights.push(`[ESTIMATE] Portfolio concentration warning (HHI ${Math.round(hhiApprox)} > 2500).`);
    }
    if (cashflowForecast?.shortfall_warnings && cashflowForecast.shortfall_warnings.length > 0) {
      automatedInsights.push(`[PREDICTION] ${cashflowForecast.shortfall_warnings[0]}`);
    }
    if (automatedInsights.length > 0) {
      userChunks.push({
        id: "user-automated-insights",
        source: "user_query_analytics",
        title: "Automated Deterministic Financial Insights",
        content: automatedInsights.join(" "),
        tags: ["why", "increase", "anomaly", "insight", "insights", "warning", "overrun", "concentration", "risk"],
      });
    }

    const rag = await retrieveFinancialRagHybridAsync(query, userChunks, 5);
    const liveSummary = [
      `[FACT] Net Worth (INR ex-crypto): ₹${Math.round(netWorthEst).toLocaleString("en-IN")}`,
      healthScore
        ? `Health Score: ${healthScore.overall_score ?? "N/A"}/100 (${healthScore.grade ?? "N/A"})`
        : "Health Score: Unavailable (Python AFCE offline)",
      `Month (${currentMonth}) Income: ₹${Math.round(totalIncome).toLocaleString("en-IN")}`,
      `Net Expense: ₹${Math.round(totalExpense).toLocaleString("en-IN")}`,
      topCats.length > 0 ? `Top Categories: ${topCats.slice(0, 3).join(", ")}` : "",
      ccSummaries.length > 0 ? `Cards Tracked: ${ccSummaries.length}` : "",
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
