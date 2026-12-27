/**
 * ArthaX Enterprise Money & Fixed-Point Decimal Precision Utility
 * Eliminates IEEE 754 floating-point drift across all backend financial routes.
 * Uses integer-scaled cents (paise) math with 2 decimal places.
 */

export type MoneyInput = number | string | null | undefined;

/**
 * Thrown when a monetary input fails strict financial validation.
 */
export class InvalidMoneyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "InvalidMoneyError";
  }
}

export interface MoneyValidationOptions {
  allowNegative?: boolean;
  maxLimit?: number;
  minLimit?: number;
  fieldName?: string;
  maxDecimals?: number;
}

const DEFAULT_MAX_LIMIT = 100_000_000_000; // 100 Billion max limit
const DECIMAL_NUM_RE = /^([+-])?(?:(\d+)(?:\.(\d*))?|\.(\d+))$/;

/**
 * Pure BigInt decimal parser/rounder (symmetric half-away-from-zero / ROUND_HALF_UP),
 * matching calculation_engine/core/precision.py and mobile/src/engine/money.ts.
 */
export function parseDecimalToScaledBigInt(raw: string, scaleDigits: number): bigint | null {
  let cleaned = raw.replace(/[₹$€£,\s]/g, "").trim();
  if (!cleaned) return null;

  // Normalize scientific notation if present cleanly (e.g. 1e-5 or 1.25e4)
  if (/^[+-]?(?:\d+\.?\d*|\.\d+)[eE][+-]?\d+$/.test(cleaned)) {
    const n = Number(cleaned);
    if (!Number.isFinite(n)) return null;
    cleaned = n.toFixed(Math.max(scaleDigits + 6, 12));
  }

  const m = cleaned.match(DECIMAL_NUM_RE);
  if (!m) return null;
  const neg = m[1] === "-";
  const intPart = m[2] || "0";
  const fracPart = m[3] ?? m[4] ?? "";

  const paddedFrac = fracPart.padEnd(scaleDigits + 1, "0");
  const keepFrac = scaleDigits > 0 ? paddedFrac.slice(0, scaleDigits) : "";
  const roundDigit = Number(paddedFrac[scaleDigits] || "0");

  let scaledAbs = BigInt(intPart + keepFrac);
  if (roundDigit >= 5) {
    scaledAbs += BigInt(1);
  }
  return neg && scaledAbs !== BigInt(0) ? -scaledAbs : scaledAbs;
}

export function roundHalfAwayFromZeroDivBigInt(numerator: bigint, denominator: bigint): bigint {
  if (denominator === BigInt(0)) return BigInt(0);
  const neg = (numerator < BigInt(0)) !== (denominator < BigInt(0));
  const absNum = numerator < BigInt(0) ? -numerator : numerator;
  const absDen = denominator < BigInt(0) ? -denominator : denominator;
  const q = (absNum + absDen / BigInt(2)) / absDen;
  return neg && q !== BigInt(0) ? -q : q;
}

function cleanInputToDecimalString(val: unknown): string | null {
  if (val === null || val === undefined) return null;
  if (typeof val === "number") {
    if (!Number.isFinite(val)) return null;
    return String(val);
  }
  if (typeof val === "bigint") {
    return val.toString();
  }
  if (typeof val === "string") {
    return val;
  }
  return null;
}

function toCentsBigIntLossless(val: unknown): bigint | null {
  const str = cleanInputToDecimalString(val);
  if (str === null) return null;
  return parseDecimalToScaledBigInt(str, 2);
}

/**
 * Strict validator for monetary inputs prior to persistence or mission-critical ledger ops.
 * Rejects null, undefined, NaN, Infinity, non-numeric strings, bad signs, and overflow.
 * Returns the exact 2-decimal ROUND_HALF_UP number.
 */
export function validateMonetaryAmount(
  val: unknown,
  options?: MoneyValidationOptions
): number {
  const fieldName = options?.fieldName || "Monetary amount";
  const allowNegative = options?.allowNegative ?? false;
  const maxLimit = options?.maxLimit ?? DEFAULT_MAX_LIMIT;
  const minLimit = options?.minLimit ?? (allowNegative ? -DEFAULT_MAX_LIMIT : 0);

  if (val === null || val === undefined) {
    throw new InvalidMoneyError(`${fieldName} cannot be null or undefined`);
  }

  let strVal: string;
  if (typeof val === "number") {
    if (isNaN(val)) {
      throw new InvalidMoneyError(`${fieldName} cannot be NaN`);
    }
    if (!isFinite(val)) {
      throw new InvalidMoneyError(`${fieldName} cannot be infinite`);
    }
    strVal = String(val);
  } else if (typeof val === "string") {
    const trimmed = val.replace(/[₹$€£,\s]/g, "").trim();
    if (trimmed === "") {
      throw new InvalidMoneyError(`${fieldName} cannot be empty`);
    }
    const validNumericPattern = /^-?\d+(\.\d+)?$/;
    if (!validNumericPattern.test(trimmed)) {
      throw new InvalidMoneyError(`${fieldName} contains invalid characters or malformed format: "${val}"`);
    }
    strVal = trimmed;
  } else {
    throw new InvalidMoneyError(`${fieldName} must be a number or string, received ${typeof val}`);
  }

  const centsBig = parseDecimalToScaledBigInt(strVal, 2);
  if (centsBig === null) {
    throw new InvalidMoneyError(`${fieldName} parsed to invalid number: "${val}"`);
  }

  const cents = Number(centsBig);
  if (!Number.isSafeInteger(cents)) {
    throw new InvalidMoneyError(`${fieldName} exceeds safe integer numeric precision`);
  }

  const roundedNum = fromCents(cents);

  if (!allowNegative && centsBig < BigInt(0)) {
    throw new InvalidMoneyError(`${fieldName} cannot be negative (received ${roundedNum})`);
  }

  if (roundedNum < minLimit) {
    throw new InvalidMoneyError(`${fieldName} (${roundedNum}) is below allowed minimum (${minLimit})`);
  }

  if (roundedNum > maxLimit) {
    throw new InvalidMoneyError(`${fieldName} (${roundedNum}) exceeds maximum allowed limit (${maxLimit})`);
  }

  return roundedNum;
}

/**
 * Converts a monetary value to integer cents/paise with strict validation.
 * Throws InvalidMoneyError on invalid input or integer overflow.
 */
export function toCentsStrict(val: unknown, fieldName = "Monetary amount"): number {
  const valid = validateMonetaryAmount(val, { fieldName, allowNegative: true });
  const centsBig = parseDecimalToScaledBigInt(String(valid), 2);
  if (centsBig === null) {
    throw new InvalidMoneyError(`${fieldName} integer paise conversion failed`);
  }
  const cents = Number(centsBig);
  if (!Number.isSafeInteger(cents)) {
    throw new InvalidMoneyError(`${fieldName} integer paise value exceeds safe integer range`);
  }
  return cents;
}

/**
 * Safe aliases for paise precision
 */
export const toPaise = toCentsStrict;
export const fromPaise = fromCents;

/**
 * Strict division of monetary values using integer paise arithmetic.
 * Throws InvalidMoneyError on division by zero or invalid inputs.
 */
export function divMoneyStrict(
  a: unknown,
  divisor: unknown,
  fieldName = "Division operation"
): number {
  const centsA = BigInt(toCentsStrict(a, `${fieldName} (numerator)`));
  const centsDiv = BigInt(toCentsStrict(divisor, `${fieldName} (denominator)`));

  if (centsDiv === BigInt(0)) {
    throw new InvalidMoneyError(`${fieldName}: Division by zero is prohibited`);
  }

  // Exact integer scaling with half-up rounding
  const isNegative = (centsA < BigInt(0)) !== (centsDiv < BigInt(0));
  const absA = centsA < BigInt(0) ? -centsA : centsA;
  const absDiv = centsDiv < BigInt(0) ? -centsDiv : centsDiv;
  const divCentsAbs = (absA * BigInt(100) + (absDiv / BigInt(2))) / absDiv;
  const divCents = isNegative ? -divCentsAbs : divCentsAbs;
  const numCents = Number(divCents);
  if (!Number.isSafeInteger(numCents)) {
    throw new InvalidMoneyError(`${fieldName}: Division result exceeds safe integer precision`);
  }
  return fromCents(numCents);
}

/**
 * Strict percentage calculation: (part / total) * 100
 * Uses integer paise arithmetic and DOES NOT clamp legitimate financial percentages (e.g. >100% ROI or negative returns).
 * Throws InvalidMoneyError if total is zero or inputs are malformed.
 */
export function percentMoneyStrict(
  part: unknown,
  total: unknown,
  fieldName = "Percentage operation",
  options?: { clamp?: boolean }
): number {
  const validPart = validateMonetaryAmount(part, { fieldName: `${fieldName} (part)`, allowNegative: true });
  const validTotal = validateMonetaryAmount(total, { fieldName: `${fieldName} (total)`, allowNegative: true });

  if (validTotal === 0) {
    throw new InvalidMoneyError(`${fieldName}: Total cannot be zero for percentage calculation`);
  }

  // Exact integer paise arithmetic with symmetric half-up rounding: (part * 10000) / total
  const partPaise = parseDecimalToScaledBigInt(String(validPart), 2) ?? BigInt(0);
  const totPaise = parseDecimalToScaledBigInt(String(validTotal), 2) ?? BigInt(1);
  const pctScaled = Number(roundHalfAwayFromZeroDivBigInt(partPaise * BigInt(10000), totPaise)) / 100;

  if (options?.clamp) {
    return Math.max(0, Math.min(100, pctScaled));
  }
  return Object.is(pctScaled, -0) ? 0 : pctScaled;
}

/**
 * Strict Decimal addition: a + b using safe integer paise arithmetic.
 */
export function addMoneyStrict(a: unknown, b: unknown): number {
  const centsA = toCentsStrict(a, "Operand A");
  const centsB = toCentsStrict(b, "Operand B");
  const sum = centsA + centsB;
  if (!Number.isSafeInteger(sum)) {
    throw new InvalidMoneyError("Addition result exceeds safe integer precision");
  }
  return fromCents(sum);
}

/**
 * Strict Decimal subtraction: a - b using safe integer paise arithmetic.
 */
export function subMoneyStrict(a: unknown, b: unknown): number {
  const centsA = toCentsStrict(a, "Operand A");
  const centsB = toCentsStrict(b, "Operand B");
  const diff = centsA - centsB;
  if (!Number.isSafeInteger(diff)) {
    throw new InvalidMoneyError("Subtraction result exceeds safe integer precision");
  }
  return fromCents(diff);
}

/**
 * Strict Decimal multiplication: a * factor using safe integer paise arithmetic.
 */
export function mulMoneyStrict(a: unknown, factor: unknown): number {
  const centsA = BigInt(toCentsStrict(a, "Operand A"));

  const factorStr = cleanInputToDecimalString(factor);
  if (factorStr === null) {
    throw new InvalidMoneyError("Factor must be a finite number, bigint, or numeric string");
  }
  const SCALE_DIGITS = 8;
  const SCALE = BigInt(100_000_000);
  const scaledFactor = parseDecimalToScaledBigInt(factorStr, SCALE_DIGITS);
  if (scaledFactor === null) {
    throw new InvalidMoneyError(`Factor "${factor}" is not a valid number`);
  }

  const prodCents = roundHalfAwayFromZeroDivBigInt(centsA * scaledFactor, SCALE);
  const numCents = Number(prodCents);
  if (!Number.isSafeInteger(numCents)) {
    throw new InvalidMoneyError("Multiplication result exceeds safe integer precision");
  }
  return fromCents(numCents);
}

/**
 * Safely parses any numeric, string, or nullish input into a clean number.
 * Strips currency symbols (₹, $, €, £), commas, and whitespace.
 * Returns 0 if input is NaN, Infinity, null, or unparseable.
 */
export function parseCleanNumber(val: MoneyInput): number {
  if (val === null || val === undefined) return 0;
  if (typeof val === "number") {
    if (isNaN(val) || !isFinite(val)) return 0;
    return val;
  }
  if (typeof val === "string") {
    const cleaned = val
      .replace(/[₹$€£,\s]/g, "")
      .trim();
    if (!cleaned) return 0;
    const parsed = parseFloat(cleaned);
    if (isNaN(parsed) || !isFinite(parsed)) return 0;
    return parsed;
  }
  return 0;
}

/**
 * Converts a monetary number to integer cents/paise (scaled by 100) using exact string decimal scaling
 * and symmetric ROUND_HALF_UP rounding, eliminating IEEE-754 drift (e.g. 1.005 -> 101 paise).
 */
export function toCents(val: MoneyInput): number {
  const cents = toCentsBigIntLossless(val);
  if (cents === null) return 0;
  return Number(cents);
}

/**
 * Converts integer cents/paise back to a 2-decimal number.
 * Fails closed on unsafe integer overflow matching mobile/src/engine/money.ts.
 */
export function fromCents(cents: number): number {
  if (isNaN(cents) || !isFinite(cents)) return 0;
  if (!Number.isSafeInteger(cents)) {
    throw new InvalidMoneyError("Monetary result exceeds IEEE-754 safe integer precision");
  }
  const res = cents / 100;
  return Object.is(res, -0) ? 0 : res;
}

/**
 * Exact Decimal addition: a + b
 */
export function addMoney(a: MoneyInput, b: MoneyInput): number {
  const centsA = toCentsBigIntLossless(a) ?? BigInt(0);
  const centsB = toCentsBigIntLossless(b) ?? BigInt(0);
  return fromCents(Number(centsA + centsB));
}

/**
 * Exact Decimal subtraction: a - b
 */
export function subMoney(a: MoneyInput, b: MoneyInput): number {
  const centsA = toCentsBigIntLossless(a) ?? BigInt(0);
  const centsB = toCentsBigIntLossless(b) ?? BigInt(0);
  return fromCents(Number(centsA - centsB));
}

/**
 * Exact Decimal multiplication: a * factor
 * Quantized to 2 decimal places using exact decimal BigInt arithmetic and ROUND_HALF_UP.
 */
export function mulMoney(a: MoneyInput, factor: MoneyInput): number {
  const SCALE_DIGITS = 8;
  const TOTAL_SCALE = BigInt(10) ** BigInt(SCALE_DIGITS * 2 - 2);
  const strA = cleanInputToDecimalString(a);
  const strF = cleanInputToDecimalString(factor);
  if (strA === null || strF === null) return 0;
  const scaledA = parseDecimalToScaledBigInt(strA, SCALE_DIGITS);
  const scaledF = parseDecimalToScaledBigInt(strF, SCALE_DIGITS);
  if (scaledA === null || scaledF === null) return 0;
  const prodCents = roundHalfAwayFromZeroDivBigInt(scaledA * scaledF, TOTAL_SCALE);
  return fromCents(Number(prodCents));
}

/**
 * Exact Decimal division: a / divisor
 * Quantized to 2 decimal places using BigInt ROUND_HALF_UP. Returns 0 if divisor is 0.
 */
export function divMoney(a: MoneyInput, divisor: MoneyInput): number {
  const SCALE_DIGITS = 8;
  const strA = cleanInputToDecimalString(a);
  const strD = cleanInputToDecimalString(divisor);
  if (strA === null || strD === null) return 0;
  const scaledA = parseDecimalToScaledBigInt(strA, SCALE_DIGITS);
  const scaledD = parseDecimalToScaledBigInt(strD, SCALE_DIGITS);
  if (scaledA === null || scaledD === null || scaledD === BigInt(0)) return 0;
  const quotientCents = roundHalfAwayFromZeroDivBigInt(scaledA * BigInt(100), scaledD);
  return fromCents(Number(quotientCents));
}

/**
 * Sums an array of monetary values without floating-point drift.
 */
export function sumMoney(vals: MoneyInput[]): number {
  if (!Array.isArray(vals) || vals.length === 0) return 0;
  let total = BigInt(0);
  for (const curr of vals) {
    total += toCentsBigIntLossless(curr) ?? BigInt(0);
  }
  return fromCents(Number(total));
}

/**
 * Rounds a number strictly to 2 decimal places (ROUND_HALF_UP).
 */
export function roundMoney(val: MoneyInput): number {
  return fromCents(toCents(val));
}

/**
 * Calculates percentage: (part / total) * 100
 * Clamped between 0 and 100 by default for standard UI progress/budget widgets.
 * Pass { clamp: false } or use percentMoneyStrict() for true unclamped financial percentage changes (ROI/PnL).
 */
export function percentMoney(part: MoneyInput, total: MoneyInput, options?: { clamp?: boolean }): number {
  const strT = cleanInputToDecimalString(total);
  const strP = cleanInputToDecimalString(part);
  if (strT === null || strP === null) return 0;
  const totScaled = parseDecimalToScaledBigInt(strT, 6);
  const partScaled = parseDecimalToScaledBigInt(strP, 6);
  if (totScaled === null || partScaled === null || totScaled <= BigInt(0)) return 0;
  const pctCents = roundHalfAwayFromZeroDivBigInt(partScaled * BigInt(10000), totScaled);
  const rounded = fromCents(Number(pctCents));
  if (options?.clamp === false) {
    return rounded;
  }
  return Math.max(0, Math.min(100, rounded));
}

/**
 * Computes percentage of an amount: amount * (percent / 100)
 * Explicit symmetric companion to mobile/src/engine/money.ts applyPercentageMoney().
 */
export function applyPercentageMoney(amount: MoneyInput, percent: MoneyInput): number {
  const strA = cleanInputToDecimalString(amount);
  const strPct = cleanInputToDecimalString(percent);
  if (strA === null || strPct === null) return 0;
  const SCALE_DIGITS = 8;
  const scaledA = parseDecimalToScaledBigInt(strA, 2);
  const scaledPct = parseDecimalToScaledBigInt(strPct, SCALE_DIGITS);
  if (scaledA === null || scaledPct === null) return 0;
  const prodCents = roundHalfAwayFromZeroDivBigInt(
    scaledA * scaledPct,
    BigInt(10) ** BigInt(SCALE_DIGITS) * BigInt(100)
  );
  return fromCents(Number(prodCents));
}

const INR_FORMATTER_2DP = new Intl.NumberFormat("en-IN", {
  style: "currency",
  currency: "INR",
  minimumFractionDigits: 2,
  maximumFractionDigits: 2,
});

const INR_FORMATTER_FLEX = new Intl.NumberFormat("en-IN", {
  style: "currency",
  currency: "INR",
  maximumFractionDigits: 2,
});

const INR_FORMATTER_0DP = new Intl.NumberFormat("en-IN", {
  style: "currency",
  currency: "INR",
  maximumFractionDigits: 0,
});

const USD_FORMATTER_2DP = new Intl.NumberFormat("en-US", {
  style: "currency",
  currency: "USD",
  minimumFractionDigits: 2,
  maximumFractionDigits: 2,
});

/**
 * Formats a monetary number in Indian standard currency format (Lakhs / Crores, 2 decimals).
 */
export function formatINR(val: MoneyInput): string {
  return INR_FORMATTER_2DP.format(roundMoney(val));
}

/**
 * Formats a monetary number in INR up to 2 decimal places without forcing trailing .00.
 */
export function formatINRFlex(val: MoneyInput): string {
  return INR_FORMATTER_FLEX.format(roundMoney(val));
}

/**
 * Formats a monetary number in Indian standard currency format, omitting trailing .00 for whole numbers
 * while preserving 2 decimal places for fractional amounts (e.g. ₹1,50,000 or ₹1,50,000.50).
 */
export function formatINRClean(val: MoneyInput): string {
  const formatted = formatINR(val);
  return formatted.endsWith(".00") ? formatted.slice(0, -3) : formatted;
}

/**
 * Formats a monetary number rounded to whole INR rupees (₹1,50,000).
 */
export function formatINRWhole(val: MoneyInput): string {
  return INR_FORMATTER_0DP.format(Math.round(parseCleanNumber(val)));
}

/**
 * Formats a monetary number in USD currency format.
 */
export function formatUSD(val: MoneyInput): string {
  return USD_FORMATTER_2DP.format(roundMoney(val));
}

export interface AccountBalanceCandidate {
  type?: string | null;
  name?: string | null;
  classification?: string | null;
  balance?: MoneyInput;
}

/**
 * Computes consistent Decimal-precision account asset & liability totals.
 * Negative balances on liability accounts (e.g. credit card overpayment / refund)
 * are treated as credit surplus (liquid asset) rather than increasing debt via Math.abs.
 */
export function summarizeAccountBalances(accounts: AccountBalanceCandidate[]): {
  liquidAssets: number;
  totalLiabilities: number;
  netAccountBalance: number;
} {
  let liquidAssets = 0;
  let totalLiabilities = 0;

  for (const acc of accounts) {
    const bal = roundMoney(acc.balance ?? 0);
    const classStr = (acc.classification || "").trim().toLowerCase();
    const typeStr = (acc.type || "").trim().toLowerCase();
    const nameStr = (acc.name || "").trim().toLowerCase();
    const isLiab =
      classStr === "liability" ||
      (classStr !== "asset" && (/credit|loan|borrow/.test(typeStr) || nameStr.includes("credit")));

    if (isLiab) {
      if (bal >= 0) {
        totalLiabilities = addMoney(totalLiabilities, bal);
      } else {
        liquidAssets = addMoney(liquidAssets, Math.abs(bal));
      }
    } else {
      liquidAssets = addMoney(liquidAssets, bal);
    }
  }

  return {
    liquidAssets,
    totalLiabilities,
    netAccountBalance: subMoney(liquidAssets, totalLiabilities),
  };
}
