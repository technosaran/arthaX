import { roundMoney } from "@/utils/money";

export function medianNumTS(vals: number[]): number {
  const s = [...vals].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 === 0 ? (s[mid - 1] + s[mid]) / 2 : s[mid];
}

// ---------------------------------------------------------------------------
// 3. Cash Runway Forecast Engine (TS Embedded Fallback)
// ---------------------------------------------------------------------------
export interface CashRunwayInputs {
  liquid_cash?: number;
  monthly_expenses?: number[];
  monthly_income?: number[];
  recurring_monthly_commitments?: number;
}

/**
 * Computes deterministic liquidity runway, EWMA burn, burn volatility, linear trend,
 * net cash burn, and conservative/median/optimistic depletion percentiles when Python `/forecast/runway` is unreachable.
 */
export function executeCashRunwayTS(inputs: CashRunwayInputs) {
  const liquidCash = Math.max(0, Number(inputs.liquid_cash || 0));
  const validExpenses = (inputs.monthly_expenses || [])
    .map((x) => Number(x))
    .filter((x) => Number.isFinite(x) && x >= 0);

  const validIncome = (inputs.monthly_income || [])
    .map((x) => Number(x))
    .filter((x) => Number.isFinite(x) && x >= 0);
  const avgIncome =
    validIncome.length > 0 ? validIncome.reduce((acc, v) => acc + v, 0) / validIncome.length : null;
  const incomeStd =
    avgIncome !== null && validIncome.length > 1
      ? Math.sqrt(validIncome.reduce((acc, v) => acc + (v - avgIncome) ** 2, 0) / validIncome.length)
      : 0;
  const recurringCommitments =
    inputs.recurring_monthly_commitments !== undefined &&
    inputs.recurring_monthly_commitments !== null &&
    Number.isFinite(Number(inputs.recurring_monthly_commitments))
      ? Math.max(0, Number(inputs.recurring_monthly_commitments))
      : null;
  const safeDailyDiscretionary =
    avgIncome !== null
      ? roundMoney(Math.max(0, (avgIncome - (recurringCommitments ?? 0)) / 30))
      : null;

  if (validExpenses.length === 0) {
    return {
      average_monthly_burn: 0,
      median_monthly_burn: 0,
      ewma_monthly_burn: 0,
      holt_projected_burn: 0,
      burn_volatility_std: 0,
      income_volatility_std: avgIncome !== null ? roundMoney(incomeStd) : null,
      net_monthly_burn: avgIncome !== null ? roundMoney(-avgIncome) : null,
      committed_burn_ratio: null,
      cashflow_at_risk_95_monthly: null,
      safe_daily_discretionary_spend: safeDailyDiscretionary,
      runway_months: 999,
      status: "infinite",
      burn_trend: "stable",
      trend_slope: 0,
      forecast_insight: "No burn data provided; liquid runway is unconstrained.",
      monte_carlo: null,
    };
  }

  let ewmaBurn = validExpenses[0];
  for (let i = 1; i < validExpenses.length; i++) {
    ewmaBurn = 0.4 * validExpenses[i] + 0.6 * ewmaBurn;
  }

  // Holt's Damped-Trend Double Exponential Smoothing (level + trend forecast for next month)
  let holtProjectedBurn = ewmaBurn;
  if (validExpenses.length >= 2) {
    const alpha = 0.45;
    const beta = 0.25;
    const phi = 0.85;
    let level = validExpenses[0];
    let holtTrend = validExpenses[1] - validExpenses[0];
    for (let i = 1; i < validExpenses.length; i++) {
      const prevLevel = level;
      level = alpha * validExpenses[i] + (1 - alpha) * (level + phi * holtTrend);
      holtTrend = beta * (level - prevLevel) + (1 - beta) * phi * holtTrend;
    }
    holtProjectedBurn = Math.max(0, roundMoney(level + phi * holtTrend));
  }

  const burnRate = validExpenses.reduce((acc, v) => acc + v, 0) / validExpenses.length;
  const sorted = [...validExpenses].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  const medianBurn =
    sorted.length % 2 === 0 ? (sorted[mid - 1] + sorted[mid]) / 2 : sorted[mid];
  const variance =
    validExpenses.length > 1
      ? validExpenses.reduce((acc, v) => acc + (v - burnRate) ** 2, 0) / validExpenses.length
      : 0;
  const stdDev = Math.sqrt(variance);

  let trendSlope = 0;
  let trend = "stable";
  if (validExpenses.length >= 3 && burnRate > 0) {
    const n = validExpenses.length;
    const meanX = (n - 1) / 2;
    let num = 0;
    let den = 0;
    for (let i = 0; i < n; i++) {
      num += (i - meanX) * (validExpenses[i] - burnRate);
      den += (i - meanX) ** 2;
    }
    const slope = den > 0 ? num / den : 0;
    trendSlope = roundMoney(slope);
    if (slope > 0.05 * burnRate) trend = "increasing_burn";
    else if (slope < -0.05 * burnRate) trend = "decreasing_burn";
  } else if (validExpenses.length === 2) {
    const recent = validExpenses[validExpenses.length - 1];
    const previous = validExpenses[validExpenses.length - 2];
    if (recent > previous * 1.15) trend = "increasing_burn";
    else if (recent < previous * 0.85) trend = "decreasing_burn";
  }

  const effectiveBurn = validExpenses.length >= 3 ? ewmaBurn : burnRate;
  const netBurn = avgIncome !== null ? roundMoney(effectiveBurn - avgIncome) : null;
  const committedRatio =
    recurringCommitments !== null && burnRate > 0
      ? +Math.min(1, recurringCommitments / Math.max(burnRate, 1)).toFixed(3)
      : null;

  if (burnRate <= 0) {
    return {
      average_monthly_burn: 0,
      median_monthly_burn: 0,
      ewma_monthly_burn: 0,
      holt_projected_burn: 0,
      burn_volatility_std: 0,
      income_volatility_std: avgIncome !== null ? roundMoney(incomeStd) : null,
      net_monthly_burn: netBurn,
      committed_burn_ratio: committedRatio,
      cashflow_at_risk_95_monthly: null,
      safe_daily_discretionary_spend: safeDailyDiscretionary,
      runway_months: 999,
      status: "infinite",
      burn_trend: "stable",
      trend_slope: 0,
      forecast_insight: "Zero average burn detected; liquid runway is unconstrained.",
      monte_carlo: null,
    };
  }

  const runway = +(liquidCash / burnRate).toFixed(1);
  const status = runway < 3.0 ? "critical" : runway < 6.0 ? "caution" : "healthy";

  let monteCarlo: {
    p10_conservative_months: number;
    p50_median_months: number;
    p90_optimistic_months: number;
    probability_depleted_6m: number;
    probability_depleted_12m: number;
    cashflow_at_risk_95_monthly: number;
    models_income_volatility: boolean;
  } | null = null;
  let cashflowAtRisk95: number | null = null;
  if (validExpenses.length >= 2 && (stdDev > 0 || incomeStd > 0)) {
    const simCenter = validExpenses.length >= 3 ? 0.5 * burnRate + 0.5 * ewmaBurn : burnRate;
    const floorBurn = Math.max(1, (recurringCommitments ?? 0) * 0.85);
    const nSims = 500;
    const maxHorizon = 120;

    // Deterministic seeded Mulberry32 + Box-Muller Net-Cashflow Monte Carlo matching Python
    let seed = 42;
    const nextRand = () => {
      seed = (seed + 0x6d2b79f5) | 0;
      let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
    const nextGauss = (mean: number, std: number) => {
      if (std <= 0) return mean;
      const u1 = Math.max(1e-12, nextRand());
      const u2 = nextRand();
      const z = Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * u2);
      return mean + std * z;
    };

    const exhaustionMonths: number[] = new Array(nSims);
    const allOutflows: number[] = [];
    const expScale = Math.max(stdDev, 1);

    for (let s = 0; s < nSims; s++) {
      let cum = 0;
      let depletedAt = maxHorizon;
      for (let m = 1; m <= maxHorizon; m++) {
        const burnM = Math.max(floorBurn, stdDev > 0 ? nextGauss(simCenter, expScale) : simCenter);
        let netM = burnM;
        if (avgIncome !== null) {
          const incM = Math.max(0, incomeStd > 0 ? nextGauss(avgIncome, incomeStd) : avgIncome);
          netM = burnM - incM;
        }
        allOutflows.push(netM);
        cum += netM;
        if (depletedAt === maxHorizon && cum >= liquidCash) {
          depletedAt = m;
        }
      }
      exhaustionMonths[s] = depletedAt;
    }

    exhaustionMonths.sort((a, b) => a - b);
    allOutflows.sort((a, b) => a - b);
    const pctSorted = (arr: number[], p: number) => {
      const pos = (p / 100) * (arr.length - 1);
      const lo = Math.floor(pos);
      const hi = Math.min(arr.length - 1, lo + 1);
      return arr[lo] + (pos - lo) * (arr[hi] - arr[lo]);
    };

    const p10 = +pctSorted(exhaustionMonths, 10).toFixed(1);
    const p50 = +pctSorted(exhaustionMonths, 50).toFixed(1);
    const p90 = +pctSorted(exhaustionMonths, 90).toFixed(1);
    const prob6m = +(exhaustionMonths.filter((m) => m <= 6).length / nSims).toFixed(3);
    const prob12m = +(exhaustionMonths.filter((m) => m <= 12).length / nSims).toFixed(3);
    cashflowAtRisk95 = roundMoney(pctSorted(allOutflows, 95));

    monteCarlo = {
      p10_conservative_months: p10,
      p50_median_months: p50,
      p90_optimistic_months: p90,
      probability_depleted_6m: prob6m,
      probability_depleted_12m: prob12m,
      cashflow_at_risk_95_monthly: cashflowAtRisk95,
      models_income_volatility: Boolean(avgIncome !== null && incomeStd > 0),
    };
  }

  let forecastInsight = `Liquid buffer covers ~${runway.toFixed(1)} months at ₹${Math.round(burnRate).toLocaleString("en-IN")}/mo average burn.`;
  if (netBurn !== null && netBurn <= 0) {
    forecastInsight = `Cashflow-positive by ₹${Math.round(Math.abs(netBurn)).toLocaleString("en-IN")}/mo; liquid buffer (${runway.toFixed(1)}m gross) is compounding.`;
  } else if (trend === "increasing_burn") {
    forecastInsight = `Recent burn (EWMA ₹${Math.round(ewmaBurn).toLocaleString("en-IN")}/mo, Holt ₹${Math.round(holtProjectedBurn).toLocaleString("en-IN")}/mo) is trending upward; target 6+ months liquid buffer.`;
  } else if (committedRatio !== null && committedRatio >= 0.6) {
    forecastInsight = `${Math.round(committedRatio * 100)}% of burn is fixed recurring commitments; discretionary flexibility is low.`;
  }

  return {
    average_monthly_burn: roundMoney(burnRate),
    median_monthly_burn: roundMoney(medianBurn),
    ewma_monthly_burn: roundMoney(ewmaBurn),
    holt_projected_burn: roundMoney(holtProjectedBurn),
    burn_volatility_std: roundMoney(stdDev),
    income_volatility_std: avgIncome !== null ? roundMoney(incomeStd) : null,
    net_monthly_burn: netBurn,
    committed_burn_ratio: committedRatio,
    cashflow_at_risk_95_monthly: cashflowAtRisk95,
    safe_daily_discretionary_spend: safeDailyDiscretionary,
    runway_months: runway,
    status,
    burn_trend: trend,
    trend_slope: trendSlope,
    forecast_insight: forecastInsight,
    monte_carlo: monteCarlo,
  };
}

// ---------------------------------------------------------------------------
// 4. Anomaly Detection Engine (TS Embedded Fallback — Category-Stratified MAD + IQR + Duplicate Guard)
// ---------------------------------------------------------------------------
function computeBaselineStatsTS(vals: number[]) {
  const n = vals.length;
  const mean = vals.reduce((s, v) => s + v, 0) / n;
  const std = Math.sqrt(vals.reduce((s, v) => s + (v - mean) ** 2, 0) / n);
  const sorted = [...vals].sort((a, b) => a - b);
  const mid = Math.floor(n / 2);
  const median = n % 2 === 0 ? (sorted[mid - 1] + sorted[mid]) / 2 : sorted[mid];
  const absDevs = vals.map((v) => Math.abs(v - median)).sort((a, b) => a - b);
  const mad = n % 2 === 0 ? (absDevs[mid - 1] + absDevs[mid]) / 2 : absDevs[mid];
  const q1 = sorted[Math.floor(n / 4)];
  const q3 = sorted[Math.floor((3 * n) / 4)];
  return { mean, std, median, mad, q1, q3, iqr: Math.max(0, q3 - q1) };
}

function parseAnomalyTxMsTS(tx: Record<string, unknown>): number | null {
  const raw = String(tx.date ?? tx.expense_date ?? tx.transaction_date ?? "").trim();
  if (!raw) return null;
  if (/^\d{4}-\d{2}-\d{2}$/.test(raw)) {
    const ms = Date.parse(`${raw}T00:00:00Z`);
    return Number.isFinite(ms) ? ms : null;
  }
  const ms = Date.parse(raw);
  return Number.isFinite(ms) ? ms : null;
}

function normalizeAnomalyMerchantTS(rawTitle: string): { key: string; display: string } {
  const raw = String(rawTitle || "").trim();
  const key = raw
    .toLowerCase()
    .replace(/\d{3,}/g, " ")
    .replace(/\b(?:upi|imps|neft|rtgs|nach|ach|ecs|pos|ecom|dr|cr|wdl|tfr|dep|p2m|p2p)\b/gi, " ")
    .replace(/[^a-z0-9\s]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  const display = raw.replace(/\s+/g, " ").slice(0, 60) || key;
  return { key, display };
}

export function executeAnomalyDetectionTS(inputs: {
  transactions?: Array<Record<string, unknown>>;
}) {
  const transactions = inputs.transactions || [];
  if (transactions.length < 4) {
    return {
      total_analyzed: transactions.length,
      anomalies_found: 0,
      threshold_z_score: 2.5,
      detection_mode: "insufficient_samples",
      items: [],
    };
  }

  const valid: Array<{ tx: Record<string, unknown>; amt: number }> = [];
  for (const tx of transactions) {
    const amt = Number(tx?.amount ?? 0);
    if (Number.isFinite(amt) && amt > 0) {
      valid.push({ tx, amt });
    }
  }

  if (valid.length < 4) {
    return {
      total_analyzed: transactions.length,
      anomalies_found: 0,
      threshold_z_score: 2.5,
      detection_mode: "insufficient_samples",
      items: [],
    };
  }

  const amounts = valid.map((v) => v.amt);
  const globalStats = computeBaselineStatsTS(amounts);

  const catGroups = new Map<string, number[]>();
  const merchantGroups = new Map<
    string,
    {
      display: string;
      vals: number[];
      entries: Array<{ idx: number; amt: number; dtMs: number | null; isRec: boolean }>;
    }
  >();
  const normMerchs: Array<{ key: string; display: string }> = [];

  valid.forEach(({ tx, amt }, idx) => {
    const rawCat = String(tx.category ?? "").trim().toLowerCase();
    if (rawCat && rawCat !== "other" && rawCat !== "uncategorized" && rawCat !== "unknown") {
      const arr = catGroups.get(rawCat) || [];
      arr.push(amt);
      catGroups.set(rawCat, arr);
    }

    const rawTitle = String(tx.title ?? tx.merchant_name ?? "").trim();
    const merch = normalizeAnomalyMerchantTS(rawTitle);
    normMerchs.push(merch);
    if (merch.key.length >= 3) {
      const mGroup = merchantGroups.get(merch.key) || { display: merch.display, vals: [], entries: [] };
      mGroup.vals.push(amt);
      mGroup.entries.push({
        idx,
        amt,
        dtMs: parseAnomalyTxMsTS(tx),
        isRec: Boolean(tx.is_recurring),
      });
      merchantGroups.set(merch.key, mGroup);
    }
  });

  const catBaselines = new Map<string, ReturnType<typeof computeBaselineStatsTS>>();
  for (const [cat, vals] of catGroups.entries()) {
    if (vals.length >= 4) {
      catBaselines.set(cat, computeBaselineStatsTS(vals));
    }
  }

  const merchantBaselines = new Map<string, { display: string; stats: ReturnType<typeof computeBaselineStatsTS> }>();
  for (const [mKey, info] of merchantGroups.entries()) {
    if (info.vals.length >= 4) {
      merchantBaselines.set(mKey, {
        display: info.display,
        stats: computeBaselineStatsTS(info.vals),
      });
    }
  }

  // Track same-day identical non-recurring duplicate charges
  const seenDup = new Set<string>();
  const dupIndices = new Set<number>();
  valid.forEach(({ tx, amt }, idx) => {
    const titleNorm = String(tx.title ?? "").toLowerCase().replace(/\s+/g, " ").trim();
    const dateVal = String(tx.date ?? tx.expense_date ?? "").slice(0, 10);
    const isRec = Boolean(tx.is_recurring);
    const roundedAmt = Math.round(amt * 100) / 100;
    if (!isRec && titleNorm.length >= 3 && dateVal && roundedAmt >= 50) {
      const key = `${titleNorm}|${roundedAmt}|${dateVal}`;
      if (seenDup.has(key)) {
        dupIndices.add(idx);
      } else {
        seenDup.add(key);
      }
    }
  });

  // 48h Velocity Burst & Subscription/Periodic Price Creep detection
  const velocityBurstInfo = new Map<number, { count: number; total: number; median: number; display: string }>();
  const priceCreepInfo = new Map<number, { prior_median: number; pct_jump: number; display: string }>();
  const HOURS_48_MS = 48 * 3600 * 1000;

  for (const [, info] of merchantGroups.entries()) {
    const dated = info.entries
      .filter((e): e is { idx: number; amt: number; dtMs: number; isRec: boolean } => e.dtMs !== null)
      .sort((a, b) => a.dtMs - b.dtMs);
    if (dated.length < 3) continue;

    const mMedian = medianNumTS(dated.map((e) => e.amt));
    if (mMedian > 0) {
      let left = 0;
      for (let right = 0; right < dated.length; right++) {
        while (dated[right].dtMs - dated[left].dtMs > HOURS_48_MS) {
          left += 1;
        }
        const window = dated.slice(left, right + 1);
        if (window.length >= 3) {
          const winTotal = window.reduce((s, e) => s + e.amt, 0);
          if (winTotal > 2 * mMedian) {
            for (const w of window) {
              velocityBurstInfo.set(w.idx, {
                count: window.length,
                total: roundMoney(winTotal),
                median: roundMoney(mMedian),
                display: info.display,
              });
            }
          }
        }
      }
    }

    const anyRecurring = dated.some((e) => e.isRec);
    const gapsDays: number[] = [];
    for (let k = 1; k < dated.length; k++) {
      gapsDays.push((dated[k].dtMs - dated[k - 1].dtMs) / 86_400_000);
    }
    let isPeriodic = false;
    if (gapsDays.length > 0) {
      const medGap = medianNumTS(gapsDays);
      if (medGap >= 5) {
        const tol = Math.max(5, 0.25 * medGap);
        const withinTol = gapsDays.filter((g) => Math.abs(g - medGap) <= tol).length;
        if (withinTol / gapsDays.length >= 0.6) {
          isPeriodic = true;
        }
      }
    }

    if (anyRecurring || isPeriodic) {
      const priorMedian = medianNumTS(dated.slice(0, -1).map((e) => e.amt));
      const latest = dated[dated.length - 1];
      if (priorMedian > 0 && latest.amt > priorMedian * 1.12) {
        const pctJump = +(((latest.amt - priorMedian) / priorMedian) * 100).toFixed(1);
        priceCreepInfo.set(latest.idx, {
          prior_median: roundMoney(priorMedian),
          pct_jump: pctJump,
          display: info.display,
        });
      }
    }
  }

  const threshold = 2.5;
  const items: Array<Record<string, unknown>> = [];

  valid.forEach(({ tx, amt }, idx) => {
    const rawCat = String(tx.category ?? "").trim();
    const normCat = rawCat.toLowerCase();
    const normMerch = normMerchs[idx].key;
    const merchantBaseEntry = merchantBaselines.get(normMerch);

    const usedCat = catBaselines.has(normCat);
    const base = usedCat ? catBaselines.get(normCat)! : globalStats;

    const zScore = base.std > 0 ? +((amt - base.mean) / base.std).toFixed(2) : 0;
    const modZ = base.mad > 0 ? +((0.6745 * Math.abs(amt - base.median)) / base.mad).toFixed(2) : 0;
    const iqrFence = base.iqr > 0 ? base.q3 + 1.5 * base.iqr : Infinity;
    const isCatOrGlobalSpike =
      zScore >= threshold ||
      modZ >= 3.5 ||
      (base.iqr > 0 && amt > iqrFence && amt > base.median * 2.0);

    let isMerchantSpike = false;
    let merchantModZ = 0;
    if (merchantBaseEntry && merchantBaseEntry.stats.median > 0) {
      const mStats = merchantBaseEntry.stats;
      merchantModZ = mStats.mad > 0 ? +((0.6745 * Math.abs(amt - mStats.median)) / mStats.mad).toFixed(2) : 0;
      const mIqrFence = mStats.iqr > 0 ? mStats.q3 + 1.5 * mStats.iqr : Infinity;
      if (
        (amt >= mStats.median * 2.5 && (mStats.mad === 0 || merchantModZ >= 3.0)) ||
        (mStats.iqr > 0 && amt > mIqrFence && amt >= mStats.median * 2.5)
      ) {
        isMerchantSpike = true;
      }
    }

    const isSpike = isCatOrGlobalSpike || isMerchantSpike;
    const isDup = dupIndices.has(idx);
    const vb = velocityBurstInfo.get(idx);
    const pc = priceCreepInfo.get(idx);
    if (!isSpike && !isDup && !vb && !pc) return;

    const dateVal = String(tx.date ?? tx.expense_date ?? "");
    let anomalyType = "global_spike";
    let reason = "";
    let score = 0.7;
    let baselineMedian = roundMoney(base.median);

    if (isDup && !isSpike) {
      anomalyType = "duplicate_charge";
      reason = `Possible duplicate charge: identical ₹${Math.round(amt).toLocaleString("en-IN")} transaction on ${dateVal.slice(0, 10)}`;
      score = 0.82;
    } else if (isMerchantSpike && !isCatOrGlobalSpike && merchantBaseEntry) {
      anomalyType = "merchant_spike";
      const ratio = +(amt / Math.max(merchantBaseEntry.stats.median, 1)).toFixed(1);
      reason = `${ratio}x higher than your usual ${merchantBaseEntry.display} spend (median ₹${Math.round(merchantBaseEntry.stats.median).toLocaleString("en-IN")})`;
      score = +Math.min(0.97, Math.max(0.68, merchantModZ / 6.0)).toFixed(2);
      baselineMedian = roundMoney(merchantBaseEntry.stats.median);
    } else if (pc && !isSpike) {
      anomalyType = "price_creep";
      reason = `Recurring ${pc.display} charge jumped +${pc.pct_jump.toFixed(1)}% (₹${Math.round(amt).toLocaleString("en-IN")} vs prior median ₹${Math.round(pc.prior_median).toLocaleString("en-IN")})`;
      score = +Math.min(0.9, Math.max(0.65, 0.55 + pc.pct_jump / 100)).toFixed(2);
      baselineMedian = pc.prior_median;
    } else if (vb && !isSpike) {
      anomalyType = "velocity_burst";
      reason = `Velocity burst: ${vb.count} ${vb.display} transactions within 48h totaling ₹${Math.round(vb.total).toLocaleString("en-IN")} (>2x median ₹${Math.round(vb.median).toLocaleString("en-IN")})`;
      score = 0.78;
      baselineMedian = vb.median;
    } else {
      anomalyType = usedCat ? "category_spike" : "global_spike";
      const ratio = +(amt / Math.max(base.median, 1)).toFixed(1);
      reason = usedCat
        ? `${ratio}x higher than typical ${rawCat} spend (median ₹${Math.round(base.median).toLocaleString("en-IN")})`
        : `${ratio}x higher than overall median spend (₹${Math.round(base.median).toLocaleString("en-IN")})`;
      score = +Math.min(0.99, Math.max(0.55, Math.max(zScore / 4.0, modZ / 6.0))).toFixed(2);
    }

    items.push({
      id: String(tx.id ?? ""),
      title: String(tx.title ?? ""),
      category: rawCat || null,
      amount: amt,
      date: dateVal,
      z_score: zScore,
      modified_z_score: modZ,
      is_anomaly: true,
      anomaly_type: anomalyType,
      anomaly_score: score,
      baseline_median: baselineMedian,
      anomaly_reason: reason,
    });
  });

  items.sort((a, b) => Number(b.anomaly_score || 0) - Number(a.anomaly_score || 0) || Number(b.amount || 0) - Number(a.amount || 0));

  return {
    total_analyzed: transactions.length,
    anomalies_found: items.length,
    mean_amount: roundMoney(globalStats.mean),
    std_deviation: roundMoney(globalStats.std),
    threshold_z_score: threshold,
    detection_mode: catBaselines.size > 0 ? "category_stratified_mad" : "global_mad",
    items,
  };
}

