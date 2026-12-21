/**
 * Deterministic Portfolio Insights:
 * 1. Mutual Fund style/AMC/strategy overlap matrix (flags duplicate category & theme crowding)
 * 2. Nifty 50 / Debt / Gold benchmark comparison helper
 * 3. Cross-asset equity & MF return summary
 */

export interface MutualFundOverlapInput {
  id: string;
  scheme_name: string;
  scheme_code?: string | null;
  amc_name?: string | null;
  category?: string | null;
  invested_amount?: number;
  current_value?: number;
}

export interface MutualFundOverlapPair {
  schemeA: string;
  schemeB: string;
  overlapScorePct: number;
  reason: string;
}

export interface MutualFundOverlapReport {
  fundCount: number;
  pairs: MutualFundOverlapPair[];
  redundantPairCount: number;
  amcConcentration: Array<{ amc: string; weightPct: number; value: number }>;
  categoryConcentration: Array<{ category: string; weightPct: number; value: number }>;
}

const INDEX_STOP_WORDS = new Set([
  "direct",
  "regular",
  "growth",
  "idcw",
  "plan",
  "fund",
  "mutual",
  "scheme",
  "option",
  "dividend",
  "payout",
  "reinvestment",
  "etf",
  "india",
  "the",
  "and",
  "of",
]);

function extractStrategyTokens(name: string): string[] {
  return name
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, " ")
    .split(/\s+/)
    .filter((w) => w.length >= 3 && !INDEX_STOP_WORDS.has(w));
}

export function analyzeMutualFundOverlap(funds: MutualFundOverlapInput[]): MutualFundOverlapReport {
  const valid = funds.filter((f) => f.scheme_name);
  const totalValue = valid.reduce((acc, f) => acc + Math.max(0, Number(f.current_value ?? f.invested_amount ?? 0)), 0);

  const pairs: MutualFundOverlapPair[] = [];
  for (let i = 0; i < valid.length; i++) {
    for (let j = i + 1; j < valid.length; j++) {
      const a = valid[i];
      const b = valid[j];
      const tokA = new Set(extractStrategyTokens(a.scheme_name));
      const tokB = new Set(extractStrategyTokens(b.scheme_name));
      const shared = [...tokA].filter((t) => tokB.has(t));
      const unionSize = new Set([...tokA, ...tokB]).size || 1;
      const jaccard = shared.length / unionSize;

      const sameCat =
        a.category && b.category && a.category.trim().toLowerCase() === b.category.trim().toLowerCase();
      const sameAmc =
        a.amc_name && b.amc_name && a.amc_name.trim().toLowerCase() === b.amc_name.trim().toLowerCase();

      // Index trackers on same benchmark share very high stock constituent overlap
      const bothNifty50 = /nifty\s*50\b/i.test(a.scheme_name) && /nifty\s*50\b/i.test(b.scheme_name) && !/next\s*50/i.test(a.scheme_name) && !/next\s*50/i.test(b.scheme_name);
      const bothSensex = /sensex/i.test(a.scheme_name) && /sensex/i.test(b.scheme_name);

      let score = Math.round(jaccard * 65 + (sameCat ? 25 : 0) + (sameAmc ? 10 : 0));
      if (bothNifty50 || bothSensex) score = Math.max(score, 95);
      score = Math.min(99, score);

      if (score >= 45) {
        const reasons: string[] = [];
        if (bothNifty50 || bothSensex) reasons.push("Same underlying benchmark index");
        if (sameCat) reasons.push(`Same category (${a.category})`);
        if (sameAmc) reasons.push(`Same AMC (${a.amc_name})`);
        if (shared.length > 0) reasons.push(`Shared strategy keywords: ${shared.slice(0, 3).join(", ")}`);
        pairs.push({
          schemeA: a.scheme_name,
          schemeB: b.scheme_name,
          overlapScorePct: score,
          reason: reasons.join(" · "),
        });
      }
    }
  }
  pairs.sort((a, b) => b.overlapScorePct - a.overlapScorePct);

  const amcMap = new Map<string, number>();
  const catMap = new Map<string, number>();
  for (const f of valid) {
    const val = Math.max(0, Number(f.current_value ?? f.invested_amount ?? 0));
    const amc = (f.amc_name || "Unspecified AMC").trim();
    const cat = (f.category || "Other").trim();
    amcMap.set(amc, (amcMap.get(amc) || 0) + val);
    catMap.set(cat, (catMap.get(cat) || 0) + val);
  }

  const toConc = (map: Map<string, number>) =>
    Array.from(map.entries())
      .map(([k, val]) => ({
        key: k,
        value: Math.round(val * 100) / 100,
        weightPct: totalValue > 0 ? Math.round((val / totalValue) * 1000) / 10 : 0,
      }))
      .sort((a, b) => b.value - a.value);

  return {
    fundCount: valid.length,
    pairs: pairs.slice(0, 12),
    redundantPairCount: pairs.filter((p) => p.overlapScorePct >= 70).length,
    amcConcentration: toConc(amcMap).map((x) => ({ amc: x.key, weightPct: x.weightPct, value: x.value })),
    categoryConcentration: toConc(catMap).map((x) => ({ category: x.key, weightPct: x.weightPct, value: x.value })),
  };
}

export interface BenchmarkComparisonResult {
  portfolioReturnPct: number;
  benchmarkName: string;
  benchmarkReferenceAnnualPct: number;
  excessReturnPct: number;
  outperforming: boolean;
  disclaimer: string;
}

export const REFERENCE_BENCHMARKS = [
  { id: "NIFTY_50_TRI", name: "Nifty 50 TRI (Long-term Reference)", annualCagrPct: 12.5 },
  { id: "CRISIL_GILT", name: "CRISIL 10Y Gilt Index Reference", annualCagrPct: 7.2 },
  { id: "IN_INFLATION", name: "Indian CPI Inflation Reference", annualCagrPct: 6.0 },
] as const;

export function comparePortfolioAgainstBenchmark(
  portfolioReturnPct: number,
  benchmarkId: (typeof REFERENCE_BENCHMARKS)[number]["id"] = "NIFTY_50_TRI"
): BenchmarkComparisonResult {
  const bench = REFERENCE_BENCHMARKS.find((b) => b.id === benchmarkId) || REFERENCE_BENCHMARKS[0];
  const excess = Math.round((portfolioReturnPct - bench.annualCagrPct) * 100) / 100;
  return {
    portfolioReturnPct: Math.round(portfolioReturnPct * 100) / 100,
    benchmarkName: bench.name,
    benchmarkReferenceAnnualPct: bench.annualCagrPct,
    excessReturnPct: excess,
    outperforming: excess >= 0,
    disclaimer:
      "Comparison uses static long-term annualized reference benchmarks rather than live daily TRI point-in-time index feeds.",
  };
}
