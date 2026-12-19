/**
 * Zerodha Kite standard brokerage and statutory charges calculations for F&O derivatives.
 * Applicable to NSE / BSE Futures and Options.
 */

import { roundMoney } from "@/utils/money";

export type FnoSttScheduleVersion = "PRE_OCT_2024" | "FINANCE_ACT_2_2024" | "FINANCE_ACT_2026";
export type FnoChargeSource = "BROKER_CONTRACT_NOTE" | "ESTIMATED_STATUTORY_FALLBACK";

export interface FnoSttSchedule {
  version: FnoSttScheduleVersion;
  effectiveDate: string;
  tradeDate: string;
  futSellSttRate: number;
  optSellSttRate: number;
  optExerciseSttRate: number;
}

export interface ZerodhaChargesOptions {
  tradeDate?: string | null;
  isExercise?: boolean;
}

export interface ZerodhaChargesBreakdown {
  brokerage: number;
  stt: number;
  exchangeCharges: number;
  sebiCharges: number;
  stampDuty: number;
  gst: number;
  totalCharges: number;
  turnover: number;
  sttScheduleVersion?: FnoSttScheduleVersion;
  sttEffectiveDate?: string;
  chargeSource?: FnoChargeSource;
}

function normalizeFnoTradeDateIso(tradeDate?: string | null): string {
  if (typeof tradeDate === "string") {
    const trimmed = tradeDate.trim();
    if (/^\d{4}-\d{2}-\d{2}/.test(trimmed)) {
      return trimmed.slice(0, 10);
    }
  }
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Kolkata",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(new Date());
}

/**
 * Resolves date-effective Indian F&O statutory STT rates:
 * - Pre-Oct 1, 2024: FUT sell 0.0125%, OPT sell 0.0625%, OPT exercise 0.125%
 * - Oct 1, 2024 – Mar 31, 2026 (Finance (No. 2) Act, 2024): FUT sell 0.02%, OPT sell 0.10%, OPT exercise 0.125%
 * - Apr 1, 2026+ (Finance Act, 2026): FUT sell 0.05%, OPT sell 0.15%, OPT exercise 0.15%
 */
export function resolveFnoSttSchedule(tradeDate?: string | null): FnoSttSchedule {
  const effDate = normalizeFnoTradeDateIso(tradeDate);
  if (effDate >= "2026-04-01") {
    return {
      version: "FINANCE_ACT_2026",
      effectiveDate: "2026-04-01",
      tradeDate: effDate,
      futSellSttRate: 0.0005,
      optSellSttRate: 0.0015,
      optExerciseSttRate: 0.0015,
    };
  }
  if (effDate >= "2024-10-01") {
    return {
      version: "FINANCE_ACT_2_2024",
      effectiveDate: "2024-10-01",
      tradeDate: effDate,
      futSellSttRate: 0.0002,
      optSellSttRate: 0.001,
      optExerciseSttRate: 0.00125,
    };
  }
  return {
    version: "PRE_OCT_2024",
    effectiveDate: "2013-06-01",
    tradeDate: effDate,
    futSellSttRate: 0.000125,
    optSellSttRate: 0.000625,
    optExerciseSttRate: 0.00125,
  };
}

export function calculateZerodhaCharges(
  instrumentType: "CE" | "PE" | "FUT",
  side: "BUY" | "SELL",
  quantity: number,
  price: number,
  options?: ZerodhaChargesOptions
): ZerodhaChargesBreakdown {
  if (!Number.isFinite(quantity) || !Number.isFinite(price) || quantity <= 0 || price < 0) {
    return {
      brokerage: 0,
      stt: 0,
      exchangeCharges: 0,
      sebiCharges: 0,
      stampDuty: 0,
      gst: 0,
      totalCharges: 0,
      turnover: 0,
    };
  }

  const sched = resolveFnoSttSchedule(options?.tradeDate);
  const isExercise = Boolean(options?.isExercise);
  const turnover = roundMoney(quantity * price);

  // Zerodha Flat Brokerage: ₹20 per executed order or 0.03% (whichever is lower)
  const brokerage = Math.min(20, roundMoney(turnover * 0.0003));

  // Date-effective STT (Finance Act 2026 / Finance (No. 2) Act 2024 / pre-Oct 2024)
  let stt = 0;
  if (side === "SELL" || (instrumentType !== "FUT" && isExercise)) {
    const sttRate =
      instrumentType === "FUT"
        ? sched.futSellSttRate
        : isExercise
          ? sched.optExerciseSttRate
          : sched.optSellSttRate;
    stt = roundMoney(turnover * sttRate);
  }

  // Exchange transaction charges (NSE)
  const exchangeCharges =
    instrumentType === "FUT"
      ? roundMoney(turnover * 0.000019)
      : roundMoney(turnover * 0.000495);

  // SEBI turnover charges: ₹10 / crore (0.000001)
  const sebiCharges = roundMoney(turnover * 0.000001);

  // Stamp Duty (on BUY side only): 0.002% for futures, 0.003% for options
  let stampDuty = 0;
  if (side === "BUY") {
    stampDuty = roundMoney(turnover * (instrumentType === "FUT" ? 0.00002 : 0.00003));
  }

  // GST: 18% on (Brokerage + Exchange Charges + SEBI Charges)
  const gst = roundMoney((brokerage + exchangeCharges + sebiCharges) * 0.18);

  const totalCharges = roundMoney(brokerage + stt + exchangeCharges + sebiCharges + stampDuty + gst);

  return {
    brokerage,
    stt,
    exchangeCharges,
    sebiCharges,
    stampDuty,
    gst,
    totalCharges,
    turnover,
    sttScheduleVersion: sched.version,
    sttEffectiveDate: sched.effectiveDate,
    chargeSource: "ESTIMATED_STATUTORY_FALLBACK",
  };
}

export interface ContractNoteChargeOverrides {
  brokerage?: number | null;
  stt?: number | null;
  exchange_charges?: number | null;
  sebi_charges?: number | null;
  stamp_duty?: number | null;
  gst?: number | null;
  total_charges?: number | null;
  charges?: number | null;
}

/**
 * Prioritizes broker contract-note actual charges when supplied; falls back to
 * date-effective statutory estimation otherwise.
 */
export function resolveContractOrEstimatedFnoCharges(params: {
  instrumentType: "CE" | "PE" | "FUT";
  side: "BUY" | "SELL";
  quantity: number;
  price: number;
  tradeDate?: string | null;
  isExercise?: boolean;
  contractCharges?: ContractNoteChargeOverrides | null;
}): ZerodhaChargesBreakdown {
  const { instrumentType, side, quantity, price, tradeDate, isExercise, contractCharges } = params;
  const est = calculateZerodhaCharges(instrumentType, side, quantity, price, {
    tradeDate,
    isExercise,
  });

  if (contractCharges) {
    const parts = [
      contractCharges.brokerage,
      contractCharges.stt,
      contractCharges.exchange_charges,
      contractCharges.sebi_charges,
      contractCharges.stamp_duty,
      contractCharges.gst,
    ];
    const hasParts = parts.some((v) => v !== null && v !== undefined && Number.isFinite(Number(v)));
    const explicitTotal =
      contractCharges.total_charges !== null &&
      contractCharges.total_charges !== undefined &&
      Number.isFinite(Number(contractCharges.total_charges))
        ? roundMoney(Number(contractCharges.total_charges))
        : contractCharges.charges !== null &&
            contractCharges.charges !== undefined &&
            Number.isFinite(Number(contractCharges.charges))
          ? roundMoney(Number(contractCharges.charges))
          : null;

    if (hasParts || explicitTotal !== null) {
      const brokerage = hasParts ? roundMoney(Number(contractCharges.brokerage ?? 0)) : 0;
      const stt = hasParts ? roundMoney(Number(contractCharges.stt ?? 0)) : 0;
      const exchangeCharges = hasParts ? roundMoney(Number(contractCharges.exchange_charges ?? 0)) : 0;
      const sebiCharges = hasParts ? roundMoney(Number(contractCharges.sebi_charges ?? 0)) : 0;
      const stampDuty = hasParts ? roundMoney(Number(contractCharges.stamp_duty ?? 0)) : 0;
      const gst = hasParts ? roundMoney(Number(contractCharges.gst ?? 0)) : 0;
      const totalCharges =
        explicitTotal !== null
          ? explicitTotal
          : roundMoney(brokerage + stt + exchangeCharges + sebiCharges + stampDuty + gst);

      return {
        brokerage,
        stt,
        exchangeCharges,
        sebiCharges,
        stampDuty,
        gst,
        totalCharges,
        turnover: est.turnover,
        chargeSource: "BROKER_CONTRACT_NOTE",
      };
    }
  }

  return est;
}
