import { addMoney, mulMoney, roundMoney, subMoney } from "@/utils/money";
import { calculateZerodhaCharges, type ZerodhaChargesBreakdown } from "./charges";
import {
  DEFAULT_RISK_FREE_RATE,
  assertFiniteNonNegative,
  assertFinitePositive,
  calculateOptionGreeks,
  computeExpiryDaysFromDate,
  extractQuoteIv,
  extractQuotePrice,
  matchOptionChainQuote,
  normalizeBrokerGreeksObject,
  roundTo,
  solveImpliedVolatility,
} from "./greeks";
import type {
  BrokerGreeksInput,
  BrokerGreeksSummary,
  InstrumentType,
  MissingMarketDataLeg,
  StrategyAnalysisOptions,
  StrategyAnalysisResult,
  StrategyLegInput,
  StrategyPayoffPoint,
  StressMatrixRow,
  StressMatrixScenario,
  TradeSide,
} from "./types";

const SPOT_SHOCKS = [-0.1, -0.05, 0.0, 0.05, 0.1] as const;
const IV_SHOCKS = [-0.05, 0.0, 0.05] as const;

interface NormalizedLeg {
  index: number;
  symbol?: string;
  instrument_type: InstrumentType;
  side: TradeSide;
  strike: number;
  quantity: number;
  entry_price: number;
  lot_size: number;
  expiry_days: number | null;
  expiry_date: string | null;
  iv: number | null;
  iv_source: string | null;
  missing_fields: string[];
  broker_greeks: BrokerGreeksInput | null;
}

function legExpiryPayoff(leg: NormalizedLeg, spotAtExpiry: number): number {
  const sign = leg.side === "BUY" ? 1 : -1;
  if (leg.instrument_type === "FUT") {
    return sign * (spotAtExpiry - leg.entry_price) * leg.quantity;
  }
  const intrinsic =
    leg.instrument_type === "CE"
      ? Math.max(spotAtExpiry - leg.strike, 0)
      : Math.max(leg.strike - spotAtExpiry, 0);
  return sign * (intrinsic - leg.entry_price) * leg.quantity;
}

function classifyStrategy(legs: NormalizedLeg[]): string {
  const n = legs.length;
  if (n === 0) return "Empty";
  if (n === 1) {
    const leg = legs[0];
    const map: Record<string, string> = {
      "FUT:BUY": "Long Futures",
      "FUT:SELL": "Short Futures",
      "CE:BUY": "Long Call",
      "CE:SELL": "Short Call",
      "PE:BUY": "Long Put",
      "PE:SELL": "Short Put",
    };
    return map[`${leg.instrument_type}:${leg.side}`] || "Custom";
  }

  if (n === 2) {
    const [l1, l2] = legs;
    const types = new Set([l1.instrument_type, l2.instrument_type]);
    if (types.has("CE") && types.has("PE")) {
      const ce = l1.instrument_type === "CE" ? l1 : l2;
      const pe = l1.instrument_type === "PE" ? l1 : l2;
      if (ce.side === pe.side) {
        const sameStrike = Math.abs(ce.strike - pe.strike) < 1e-6;
        if (ce.side === "BUY") return sameStrike ? "Long Straddle" : "Long Strangle";
        return sameStrike ? "Short Straddle" : "Short Strangle";
      }
    } else if (types.size === 1 && types.has("CE")) {
      const buyLeg = l1.side === "BUY" ? l1 : l2.side === "BUY" ? l2 : null;
      const sellLeg = l1.side === "SELL" ? l1 : l2.side === "SELL" ? l2 : null;
      if (buyLeg && sellLeg) {
        return buyLeg.strike < sellLeg.strike ? "Bull Call Spread" : "Bear Call Spread";
      }
    } else if (types.size === 1 && types.has("PE")) {
      const buyLeg = l1.side === "BUY" ? l1 : l2.side === "BUY" ? l2 : null;
      const sellLeg = l1.side === "SELL" ? l1 : l2.side === "SELL" ? l2 : null;
      if (buyLeg && sellLeg) {
        return buyLeg.strike > sellLeg.strike ? "Bear Put Spread" : "Bull Put Spread";
      }
    } else if (types.has("FUT") && types.has("CE")) {
      const fut = l1.instrument_type === "FUT" ? l1 : l2;
      const ce = l1.instrument_type === "CE" ? l1 : l2;
      if (fut.side === "BUY" && ce.side === "SELL") return "Covered Call";
    } else if (types.has("FUT") && types.has("PE")) {
      const fut = l1.instrument_type === "FUT" ? l1 : l2;
      const pe = l1.instrument_type === "PE" ? l1 : l2;
      if (fut.side === "BUY" && pe.side === "BUY") return "Protective Put";
    }
  }

  if (n === 4) {
    const puts = legs.filter((l) => l.instrument_type === "PE").sort((a, b) => a.strike - b.strike);
    const calls = legs.filter((l) => l.instrument_type === "CE").sort((a, b) => a.strike - b.strike);
    if (
      puts.length === 2 &&
      calls.length === 2 &&
      puts[0].side === "BUY" &&
      puts[1].side === "SELL" &&
      calls[0].side === "SELL" &&
      calls[1].side === "BUY"
    ) {
      return Math.abs(puts[1].strike - calls[0].strike) < 1e-6 ? "Iron Butterfly" : "Iron Condor";
    }
  }

  return "Custom";
}

/**
 * Multi-leg F&O strategy payoff, exact breakeven root finding, Zerodha charges,
 * strategy classification, aggregated portfolio Greeks, and Spot x IV shock matrix.
 */
export function analyzeFnoStrategy(
  legs: StrategyLegInput[],
  spot: number,
  options?: StrategyAnalysisOptions
): StrategyAnalysisResult {
  if (!Array.isArray(legs) || legs.length === 0) {
    throw new Error("Strategy must contain at least one leg");
  }
  assertFinitePositive(spot, "spot");

  const r = options?.riskFreeRate ?? DEFAULT_RISK_FREE_RATE;
  const q = options?.dividendYield ?? 0;
  const explicitDefaultIv =
    options?.defaultIv !== undefined && options?.defaultIv !== null && Number.isFinite(options.defaultIv) && options.defaultIv >= 0
      ? options.defaultIv
      : null;
  const explicitDefaultExpiryDays =
    options?.defaultExpiryDays !== undefined &&
    options?.defaultExpiryDays !== null &&
    Number.isFinite(options.defaultExpiryDays) &&
    options.defaultExpiryDays >= 0
      ? options.defaultExpiryDays
      : null;

  const normalizedLegs: NormalizedLeg[] = [];
  let netEntryCashflow = 0;
  let totalCharges = 0;
  const legCharges: ZerodhaChargesBreakdown[] = [];

  for (let i = 0; i < legs.length; i++) {
    const raw = legs[i];
    const lotSize = raw.lot_size ?? 1;
    const qty = raw.quantity ?? (raw.lots !== undefined ? raw.lots * lotSize : NaN);
    assertFinitePositive(qty, `legs[${i}].quantity`);
    assertFiniteNonNegative(raw.entry_price, `legs[${i}].entry_price`);

    const strikeRaw = raw.strike ?? raw.strike_price;
    const strike =
      raw.instrument_type === "FUT"
        ? strikeRaw ?? raw.entry_price
        : (() => {
            if (strikeRaw === undefined) throw new Error(`legs[${i}] option leg requires strike`);
            assertFinitePositive(strikeRaw, `legs[${i}].strike`);
            return strikeRaw;
          })();

    const chainQuote = matchOptionChainQuote(options?.optionChain, {
      symbol: raw.symbol,
      instrument_type: raw.instrument_type,
      strike: raw.instrument_type === "FUT" ? null : strike,
      expiry_date: raw.expiry_date,
    });

    const missingFields: string[] = [];
    let resolvedExpiryDays: number | null = null;
    const resolvedExpiryDate = raw.expiry_date ?? chainQuote?.expiry_date ?? null;

    if (raw.instrument_type === "FUT") {
      resolvedExpiryDays =
        raw.expiry_days !== undefined && raw.expiry_days !== null && Number.isFinite(raw.expiry_days)
          ? Math.max(0, raw.expiry_days)
          : computeExpiryDaysFromDate(resolvedExpiryDate, options?.valuationDate) ?? explicitDefaultExpiryDays;
    } else {
      if (raw.expiry_days !== undefined && raw.expiry_days !== null && Number.isFinite(raw.expiry_days) && raw.expiry_days >= 0) {
        resolvedExpiryDays = raw.expiry_days;
      } else {
        const fromDate = computeExpiryDaysFromDate(resolvedExpiryDate, options?.valuationDate);
        if (fromDate !== null) {
          resolvedExpiryDays = fromDate;
        } else if (explicitDefaultExpiryDays !== null) {
          resolvedExpiryDays = explicitDefaultExpiryDays;
        } else {
          missingFields.push("expiry");
        }
      }
    }

    let resolvedIv: number | null = null;
    let ivSource: string | null = null;
    if (raw.instrument_type === "FUT") {
      resolvedIv = null;
      ivSource = "FUTURES_LINEAR";
    } else {
      if (raw.iv !== undefined && raw.iv !== null && Number.isFinite(raw.iv) && raw.iv >= 0) {
        resolvedIv = raw.iv;
        ivSource = "INPUT_IV";
      } else {
        const chainIv = extractQuoteIv(chainQuote);
        if (chainIv !== null) {
          resolvedIv = chainIv;
          ivSource = "OPTION_CHAIN_IV";
        } else if (explicitDefaultIv !== null) {
          resolvedIv = explicitDefaultIv;
          ivSource = "CALLER_DEFAULT_IV";
        } else if (resolvedExpiryDays !== null && resolvedExpiryDays <= 0) {
          resolvedIv = 0;
          ivSource = "EXPIRED";
        } else {
          const marketPx =
            extractQuotePrice({ market_price: raw.market_price, ltp: raw.ltp }) ?? extractQuotePrice(chainQuote);
          if (marketPx !== null && marketPx > 0 && resolvedExpiryDays !== null && resolvedExpiryDays > 0) {
            const solved = solveImpliedVolatility(
              marketPx,
              spot,
              strike,
              resolvedExpiryDays / 365,
              r,
              raw.instrument_type,
              q
            );
            if (solved.converged && solved.iv !== null) {
              resolvedIv = solved.iv;
              ivSource = chainQuote ? "SOLVED_FROM_OPTION_CHAIN" : "SOLVED_FROM_MARKET_PRICE";
            } else {
              missingFields.push(`iv_solve_failed:${solved.reason}`);
            }
          } else {
            missingFields.push("iv_or_option_price");
          }
        }
      }
    }

    const brokerGreeks =
      normalizeBrokerGreeksObject(raw.broker_greeks) ?? normalizeBrokerGreeksObject(chainQuote);

    const leg: NormalizedLeg = {
      index: i,
      symbol: raw.symbol,
      instrument_type: raw.instrument_type,
      side: raw.side,
      strike,
      quantity: qty,
      entry_price: raw.entry_price,
      lot_size: lotSize,
      expiry_days: resolvedExpiryDays,
      expiry_date: resolvedExpiryDate,
      iv: resolvedIv,
      iv_source: ivSource,
      missing_fields: missingFields,
      broker_greeks: brokerGreeks,
    };
    normalizedLegs.push(leg);

    if (leg.instrument_type !== "FUT") {
      const legCashflow = mulMoney(leg.entry_price, leg.quantity);
      netEntryCashflow =
        leg.side === "SELL"
          ? addMoney(netEntryCashflow, legCashflow)
          : subMoney(netEntryCashflow, legCashflow);
    }

    const ch = calculateZerodhaCharges(leg.instrument_type, leg.side, leg.quantity, leg.entry_price);
    legCharges.push(ch);
    totalCharges = addMoney(totalCharges, ch.totalCharges);
  }

  const cashflowType: "NET_CREDIT" | "NET_DEBIT" | "NEUTRAL" =
    netEntryCashflow > 0 ? "NET_CREDIT" : netEntryCashflow < 0 ? "NET_DEBIT" : "NEUTRAL";

  const optionStrikes = Array.from(
    new Set(normalizedLegs.filter((l) => l.instrument_type !== "FUT").map((l) => l.strike))
  ).sort((a, b) => a - b);

  const maxK = optionStrikes.length > 0 ? optionStrikes[optionStrikes.length - 1] : spot;
  const rightTailSlope = normalizedLegs.reduce((acc, l) => {
    if (l.instrument_type === "CE" || l.instrument_type === "FUT") {
      return acc + (l.side === "BUY" ? 1 : -1) * l.quantity;
    }
    return acc;
  }, 0);

  const kinkPoints = Array.from(
    new Set([0, spot, ...optionStrikes, Math.max(spot * 2, maxK * 2)])
  ).sort((a, b) => a - b);

  const kinkPayoffs = kinkPoints.map((x) =>
    normalizedLegs.reduce((sum, l) => sum + legExpiryPayoff(l, x), 0)
  );

  const breakevens: number[] = [];
  const pushBreakeven = (val: number) => {
    const rounded = roundMoney(val);
    if (breakevens.length === 0 || Math.abs(breakevens[breakevens.length - 1] - rounded) > 1e-4) {
      breakevens.push(rounded);
    }
  };

  for (let i = 0; i < kinkPoints.length - 1; i++) {
    const x0 = kinkPoints[i];
    const x1 = kinkPoints[i + 1];
    const y0 = kinkPayoffs[i];
    const y1 = kinkPayoffs[i + 1];

    if (Math.abs(y0) < 1e-6) {
      pushBreakeven(x0);
    } else if (y0 * y1 < 0) {
      pushBreakeven(x0 - (y0 * (x1 - x0)) / (y1 - y0));
    }
  }

  const lastX = kinkPoints[kinkPoints.length - 1];
  const lastY = kinkPayoffs[kinkPayoffs.length - 1];
  if (Math.abs(lastY) < 1e-6) {
    pushBreakeven(lastX);
  } else if (Math.abs(rightTailSlope) > 1e-9 && lastY * rightTailSlope < 0) {
    const farRoot = lastX - lastY / rightTailSlope;
    if (farRoot > lastX) pushBreakeven(farRoot);
  }

  // ±25% spot grid + all strikes inside the window
  const lowGrid = spot * 0.75;
  const highGrid = spot * 1.25;
  const gridSet = new Set<number>();
  for (let i = 0; i <= 40; i++) {
    gridSet.add(roundMoney(lowGrid + ((highGrid - lowGrid) * i) / 40));
  }
  for (const k of optionStrikes) {
    if (k >= lowGrid && k <= highGrid) gridSet.add(roundMoney(k));
  }
  gridSet.add(roundMoney(spot));

  const payoffCurve: StrategyPayoffPoint[] = Array.from(gridSet)
    .sort((a, b) => a - b)
    .map((px) => {
      const gross = roundMoney(normalizedLegs.reduce((sum, l) => sum + legExpiryPayoff(l, px), 0));
      return {
        spot: px,
        payoff: gross,
        netPayoff: subMoney(gross, totalCharges),
      };
    });

  const finiteMax = Math.max(...kinkPayoffs);
  const finiteMin = Math.min(...kinkPayoffs);
  const maxProfit: number | "UNLIMITED" =
    rightTailSlope > 1e-9 ? "UNLIMITED" : roundMoney(finiteMax);
  const maxLoss: number | "UNLIMITED" =
    rightTailSlope < -1e-9 ? "UNLIMITED" : roundMoney(Math.abs(Math.min(0, finiteMin)));
  const netMaxProfit: number | "UNLIMITED" =
    maxProfit === "UNLIMITED" ? "UNLIMITED" : subMoney(finiteMax, totalCharges);
  const netMaxLoss: number | "UNLIMITED" =
    maxLoss === "UNLIMITED" ? "UNLIMITED" : roundMoney(Math.abs(Math.min(0, subMoney(finiteMin, totalCharges))));

  const riskRewardRatio =
    typeof maxProfit === "number" && typeof maxLoss === "number" && maxProfit >= 0 && maxLoss > 0
      ? roundTo(maxProfit / maxLoss, 4)
      : null;

  // Portfolio aggregated BSM Theoretical Greeks (fail-closed if any option leg lacks expiry or IV/price)
  const missingLegs: MissingMarketDataLeg[] = normalizedLegs
    .filter((l) => l.instrument_type !== "FUT" && l.missing_fields.length > 0)
    .map((l) => ({
      index: l.index,
      ...(l.symbol ? { symbol: l.symbol } : {}),
      missingFields: l.missing_fields,
    }));

  const missingReasons = Array.from(
    new Set(missingLegs.flatMap((m) => m.missingFields))
  );
  const bsmComputable = missingLegs.length === 0;

  let netDelta = 0;
  let netGamma = 0;
  let netThetaPerDay = 0;
  let netVegaPer1Pct = 0;
  let netRho = 0;

  if (bsmComputable) {
    for (const leg of normalizedLegs) {
      const sign = leg.side === "BUY" ? 1 : -1;
      if (leg.instrument_type === "FUT") {
        netDelta += sign * leg.quantity;
      } else {
        const tYears = Math.max(0, leg.expiry_days!) / 365;
        const g = calculateOptionGreeks(
          spot,
          leg.strike,
          tYears,
          r,
          leg.iv!,
          leg.instrument_type,
          q
        );
        netDelta += sign * leg.quantity * g.delta;
        netGamma += sign * leg.quantity * g.gamma;
        netThetaPerDay += sign * leg.quantity * g.thetaPerDay;
        netVegaPer1Pct += sign * leg.quantity * g.vegaPer1Pct;
        netRho += sign * leg.quantity * g.rho;
      }
    }
  }

  // Broker-reported Greeks aggregation (strictly separated from theoretical BSM)
  let brokerCoveredCount = 0;
  let brokerDelta = 0;
  let brokerGamma = 0;
  let brokerTheta = 0;
  let brokerVega = 0;
  let brokerRho = 0;
  let hasBrokerDelta = true;
  let hasBrokerGamma = true;
  let hasBrokerTheta = true;
  let hasBrokerVega = true;
  let hasBrokerRho = true;
  const brokerSources = new Set<string>();

  for (const leg of normalizedLegs) {
    if (!leg.broker_greeks) {
      continue;
    }
    brokerCoveredCount++;
    if (leg.broker_greeks.source) brokerSources.add(leg.broker_greeks.source);
    const scale = leg.broker_greeks.is_position_scaled ? 1 : (leg.side === "BUY" ? 1 : -1) * leg.quantity;
    if (leg.broker_greeks.delta !== null && leg.broker_greeks.delta !== undefined) {
      brokerDelta += scale * leg.broker_greeks.delta;
    } else {
      hasBrokerDelta = false;
    }
    if (leg.broker_greeks.gamma !== null && leg.broker_greeks.gamma !== undefined) {
      brokerGamma += scale * leg.broker_greeks.gamma;
    } else {
      hasBrokerGamma = false;
    }
    if (leg.broker_greeks.theta_per_day !== null && leg.broker_greeks.theta_per_day !== undefined) {
      brokerTheta += scale * leg.broker_greeks.theta_per_day;
    } else {
      hasBrokerTheta = false;
    }
    if (leg.broker_greeks.vega_per_1pct !== null && leg.broker_greeks.vega_per_1pct !== undefined) {
      brokerVega += scale * leg.broker_greeks.vega_per_1pct;
    } else {
      hasBrokerVega = false;
    }
    if (leg.broker_greeks.rho !== null && leg.broker_greeks.rho !== undefined) {
      brokerRho += scale * leg.broker_greeks.rho;
    } else {
      hasBrokerRho = false;
    }
  }

  const brokerAllCovered = brokerCoveredCount === normalizedLegs.length && normalizedLegs.length > 0;
  const brokerGreeks: BrokerGreeksSummary = {
    available: brokerAllCovered,
    status: brokerAllCovered ? "REPORTED" : brokerCoveredCount > 0 ? "PARTIAL" : "UNAVAILABLE",
    methodology: "BROKER_REPORTED",
    coveredLegsCount: brokerCoveredCount,
    missingLegsCount: normalizedLegs.length - brokerCoveredCount,
    sources: Array.from(brokerSources),
    netDelta: brokerAllCovered && hasBrokerDelta ? roundTo(brokerDelta, 4) : null,
    netGamma: brokerAllCovered && hasBrokerGamma ? roundTo(brokerGamma, 6) : null,
    netThetaPerDay: brokerAllCovered && hasBrokerTheta ? roundTo(brokerTheta, 4) : null,
    netVegaPer1Pct: brokerAllCovered && hasBrokerVega ? roundTo(brokerVega, 4) : null,
    netRho: brokerAllCovered && hasBrokerRho ? roundTo(brokerRho, 4) : null,
  };

  // Spot x IV Shock Stress Matrix (fail-closed null PnL when market data incomplete)
  const rows: StressMatrixRow[] = SPOT_SHOCKS.map((sShock) => {
    const shockedSpot = spot * (1 + sShock);
    const scenarios: StressMatrixScenario[] = IV_SHOCKS.map((ivShock) => {
      if (!bsmComputable) {
        return {
          spotShockPct: roundTo(sShock * 100, 2),
          ivShockPct: roundTo(ivShock * 100, 2),
          shockedSpot: roundMoney(shockedSpot),
          pnl: null,
          netPnl: null,
          available: false,
        };
      }
      let totalPnl = 0;
      for (const leg of normalizedLegs) {
        const sign = leg.side === "BUY" ? 1 : -1;
        if (leg.instrument_type === "FUT") {
          totalPnl += sign * (shockedSpot - leg.entry_price) * leg.quantity;
        } else {
          const tYears = Math.max(0, leg.expiry_days!) / 365;
          const shockedIv = Math.max(0.005, leg.iv! + ivShock);
          const g = calculateOptionGreeks(
            shockedSpot,
            leg.strike,
            tYears,
            r,
            shockedIv,
            leg.instrument_type,
            q
          );
          totalPnl += sign * (g.theoreticalPrice - leg.entry_price) * leg.quantity;
        }
      }
      const roundedPnl = roundMoney(totalPnl);
      return {
        spotShockPct: roundTo(sShock * 100, 2),
        ivShockPct: roundTo(ivShock * 100, 2),
        shockedSpot: roundMoney(shockedSpot),
        pnl: roundedPnl,
        netPnl: subMoney(roundedPnl, totalCharges),
        available: true,
      };
    });

    return {
      spotShockPct: roundTo(sShock * 100, 2),
      shockedSpot: roundMoney(shockedSpot),
      scenarios,
    };
  });

  return {
    strategyName: classifyStrategy(normalizedLegs),
    spot: roundMoney(spot),
    netEntryCashflow,
    cashflowType,
    totalCharges,
    legCharges,
    breakevens,
    maxProfit,
    maxLoss,
    netMaxProfit,
    netMaxLoss,
    riskRewardRatio,
    payoffCurve,
    portfolioGreeks: {
      available: bsmComputable,
      status: bsmComputable ? "COMPUTED" : "INCOMPLETE_MARKET_DATA",
      methodology: "BSM_THEORETICAL",
      missingReasons,
      missingLegs,
      netDelta: bsmComputable ? roundTo(netDelta, 4) : null,
      netGamma: bsmComputable ? roundTo(netGamma, 6) : null,
      netThetaPerDay: bsmComputable ? roundTo(netThetaPerDay, 4) : null,
      netVegaPer1Pct: bsmComputable ? roundTo(netVegaPer1Pct, 4) : null,
      netRho: bsmComputable ? roundTo(netRho, 4) : null,
    },
    brokerGreeks,
    stressMatrix: {
      available: bsmComputable,
      status: bsmComputable ? "COMPUTED" : "INCOMPLETE_MARKET_DATA",
      missingReasons,
      spotShocksPct: SPOT_SHOCKS.map((x) => roundTo(x * 100, 2)),
      ivShocksPct: IV_SHOCKS.map((x) => roundTo(x * 100, 2)),
      rows,
    },
  };
}
