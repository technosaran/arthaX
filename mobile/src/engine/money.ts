/**
 * ArthaX Enterprise Money & Fixed-Point Decimal Precision Engine (Mobile Layer)
 * Eliminates IEEE 754 floating-point drift across all mobile financial calculations.
 * Uses pure string decimal parsing and BigInt integer-paise arithmetic (2 decimal places).
 *
 * Aligns strict validation semantics with Web (src/utils/money.ts) and Python (core/precision.py):
 * - Null, undefined, NaN, Infinity, empty strings, malformed formats, and unsupported types throw InvalidMoneyError.
 * - Optional fields that intentionally default to zero on null/undefined use optionalMoney(...) explicitly.
 */

export type MoneyInput = number | string | bigint | null | undefined;

/**
 * Thrown when a monetary input fails strict financial validation.
 */
export class InvalidMoneyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'InvalidMoneyError';
  }
}

export interface MoneyValidationOptions {
  allowNegative?: boolean;
  maxLimit?: number;
  minLimit?: number;
  fieldName?: string;
}

const DEFAULT_MAX_LIMIT = 100_000_000_000; // 100 Billion max limit
const MAX_SAFE_PAISE = BigInt(Number.MAX_SAFE_INTEGER);
const STRICT_LITERAL_RE = /^-?\d+(?:\.\d+)?$/;

/**
 * Parses a decimal string (including scientific notation) directly into integer paise (BigInt)
 * using half-away-from-zero rounding on the 3rd fractional digit without IEEE-754 float math.
 *
 * Rejects null, undefined, NaN, Infinity, empty strings, unsupported types, and malformed strings.
 */
export function parseDecimalToPaiseBigInt(val: MoneyInput, fieldName = 'Monetary amount'): bigint {
  if (val === null || val === undefined) {
    throw new InvalidMoneyError(`${fieldName} cannot be null or undefined`);
  }

  let rawStr: string;
  if (typeof val === 'number') {
    if (!Number.isFinite(val)) {
      throw new InvalidMoneyError(`${fieldName} cannot be NaN or infinite`);
    }
    rawStr = Object.is(val, -0) ? '0' : val.toString();
  } else if (typeof val === 'bigint') {
    rawStr = val.toString();
  } else if (typeof val === 'string') {
    rawStr = val.replace(/[₹$€£,\s]/g, '').trim();
    if (!rawStr) {
      throw new InvalidMoneyError(`${fieldName} cannot be empty`);
    }
  } else {
    throw new InvalidMoneyError(`${fieldName} must be a finite number, bigint, or numeric string, received ${typeof val}`);
  }

  const m = rawStr.match(/^([+-])?(?:(\d+)(?:\.(\d*))?|\.(\d+))(?:[eE]([+-]?\d+))?$/);
  if (!m) {
    throw new InvalidMoneyError(`${fieldName} contains invalid characters or malformed format: "${String(val)}"`);
  }

  const negative = m[1] === '-';
  const intPart = m[2] || '0';
  const fracPart = m[3] || m[4] || '';
  const exp = m[5] ? parseInt(m[5], 10) : 0;
  if (!Number.isFinite(exp) || Math.abs(exp) > 100) {
    throw new RangeError(`${fieldName} exponent ${rawStr} exceeds supported decimal precision`);
  }

  // Shift decimal point by (exp + 2) so paise units sit at the integer boundary
  const digits = intPart + fracPart;
  const shift = exp + 2 - fracPart.length;

  let scaledIntDigits: string;
  let remainderDigits = '';

  if (shift >= 0) {
    scaledIntDigits = digits + '0'.repeat(shift);
  } else {
    const cut = digits.length + shift;
    if (cut > 0) {
      scaledIntDigits = digits.slice(0, cut);
      remainderDigits = digits.slice(cut);
    } else {
      scaledIntDigits = '0';
      remainderDigits = '0'.repeat(-cut) + digits;
    }
  }

  let paise = BigInt(scaledIntDigits || '0');
  // Half-away-from-zero rounding when first discarded digit >= 5
  if (remainderDigits.length > 0 && remainderDigits.charCodeAt(0) >= 53) {
    paise += BigInt(1);
  }

  const signed = negative ? -paise : paise;
  if (signed > MAX_SAFE_PAISE || signed < -MAX_SAFE_PAISE) {
    throw new RangeError(`Monetary value ${rawStr} exceeds safe integer paise precision`);
  }
  return signed;
}

/**
 * Parses a decimal string or finite number into scaled integer numerator and 10^scale denominator.
 * Rejects null, undefined, NaN, Infinity, empty strings, unsupported types, and malformed strings.
 */
function parseFactorRatio(
  factor: MoneyInput,
  fieldName = 'Numeric factor'
): { num: bigint; den: bigint } {
  if (factor === null || factor === undefined) {
    throw new InvalidMoneyError(`${fieldName} cannot be null or undefined`);
  }

  let raw: string;
  if (typeof factor === 'number') {
    if (!Number.isFinite(factor)) {
      throw new InvalidMoneyError(`${fieldName} cannot be NaN or infinite`);
    }
    raw = Object.is(factor, -0) ? '0' : factor.toString();
  } else if (typeof factor === 'bigint') {
    raw = factor.toString();
  } else if (typeof factor === 'string') {
    raw = factor.replace(/,/g, '').trim();
    if (!raw) {
      throw new InvalidMoneyError(`${fieldName} cannot be empty`);
    }
  } else {
    throw new InvalidMoneyError(`${fieldName} must be a finite number, bigint, or numeric string, received ${typeof factor}`);
  }

  const m = raw.match(/^([+-])?(?:(\d+)(?:\.(\d*))?|\.(\d+))(?:[eE]([+-]?\d+))?$/);
  if (!m) {
    throw new InvalidMoneyError(`${fieldName} contains invalid characters or malformed format: "${String(factor)}"`);
  }

  const negative = m[1] === '-';
  const digits = (m[2] || '0') + (m[3] || m[4] || '');
  const fracLen = (m[3] || m[4] || '').length;
  const exp = m[5] ? parseInt(m[5], 10) : 0;
  if (!Number.isFinite(exp) || Math.abs(exp) > 100) {
    throw new RangeError(`${fieldName} exponent ${raw} exceeds supported decimal precision`);
  }

  const netShift = exp - fracLen;
  let num = BigInt(digits || '0');
  let den = BigInt(1);
  if (netShift >= 0) {
    num *= BigInt(10) ** BigInt(netShift);
  } else {
    den = BigInt(10) ** BigInt(-netShift);
  }
  return { num: negative ? -num : num, den };
}

function roundHalfAwayFromZeroDiv(num: bigint, den: bigint): bigint {
  if (den === BigInt(0)) {
    throw new InvalidMoneyError('Division by zero is prohibited');
  }
  const negative = (num < BigInt(0)) !== (den < BigInt(0));
  const absNum = num < BigInt(0) ? -num : num;
  const absDen = den < BigInt(0) ? -den : den;
  const quotient = absNum / absDen;
  const remainder = absNum % absDen;
  const rounded = remainder * BigInt(2) >= absDen ? quotient + BigInt(1) : quotient;
  return negative ? -rounded : rounded;
}

/**
 * Strict validator matching Web validateMonetaryAmount:
 * rejects null, undefined, NaN, Infinity, empty strings, malformed literals (including raw e-notation strings),
 * and enforces allowNegative / minLimit / maxLimit bounds.
 */
export function validateMonetaryAmount(
  val: unknown,
  options?: MoneyValidationOptions
): number {
  const fieldName = options?.fieldName || 'Monetary amount';
  const allowNegative = options?.allowNegative ?? false;
  const maxLimit = options?.maxLimit ?? DEFAULT_MAX_LIMIT;
  const minLimit = options?.minLimit ?? (allowNegative ? -DEFAULT_MAX_LIMIT : 0);

  if (val === null || val === undefined) {
    throw new InvalidMoneyError(`${fieldName} cannot be null or undefined`);
  }

  if (typeof val === 'number') {
    if (!Number.isFinite(val)) {
      throw new InvalidMoneyError(`${fieldName} cannot be NaN or infinite`);
    }
  } else if (typeof val === 'string') {
    const trimmed = val.replace(/[₹$€£,\s]/g, '').trim();
    if (!trimmed) {
      throw new InvalidMoneyError(`${fieldName} cannot be empty`);
    }
    if (!STRICT_LITERAL_RE.test(trimmed)) {
      throw new InvalidMoneyError(`${fieldName} contains invalid characters or malformed format: "${val}"`);
    }
  } else if (typeof val !== 'bigint') {
    throw new InvalidMoneyError(`${fieldName} must be a number or string, received ${typeof val}`);
  }

  const centsBig = parseDecimalToPaiseBigInt(val as MoneyInput, fieldName);
  const roundedNum = fromCents(centsBig);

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
 * Explicit optional monetary helper for call sites where null/undefined legitimately means fallback (default 0).
 * Still throws InvalidMoneyError if a non-nullish value is malformed, empty, non-finite, or unsupported.
 */
export function optionalMoney(val: MoneyInput, fallback: number | string | bigint = 0): number {
  if (val === null || val === undefined) {
    return roundMoney(fallback);
  }
  return roundMoney(val);
}

export function toCents(val: MoneyInput): number {
  const cents = Number(parseDecimalToPaiseBigInt(val));
  return Object.is(cents, -0) ? 0 : cents;
}

export const toCentsStrict = toCents;
export const toPaise = toCents;

export function fromCents(cents: number | bigint): number {
  let cBig: bigint;
  if (typeof cents === 'bigint') {
    cBig = cents;
  } else {
    if (!Number.isFinite(cents)) {
      throw new InvalidMoneyError('Cents value cannot be NaN or infinite');
    }
    cBig = BigInt(Math.round(cents));
  }
  if (cBig > MAX_SAFE_PAISE || cBig < -MAX_SAFE_PAISE) {
    throw new RangeError('Cents value exceeds safe integer numeric precision');
  }
  const neg = cBig < BigInt(0);
  const abs = neg ? -cBig : cBig;
  const whole = abs / BigInt(100);
  const frac = abs % BigInt(100);
  const formatted = `${neg && abs > BigInt(0) ? '-' : ''}${whole.toString()}.${frac.toString().padStart(2, '0')}`;
  const out = Number(formatted);
  return Object.is(out, -0) ? 0 : out;
}

export const fromPaise = fromCents;

export function addMoney(a: MoneyInput, b: MoneyInput): number {
  return fromCents(parseDecimalToPaiseBigInt(a, 'Operand A') + parseDecimalToPaiseBigInt(b, 'Operand B'));
}

export const addMoneyStrict = addMoney;

export function subMoney(a: MoneyInput, b: MoneyInput): number {
  return fromCents(parseDecimalToPaiseBigInt(a, 'Operand A') - parseDecimalToPaiseBigInt(b, 'Operand B'));
}

export const subMoneyStrict = subMoney;

export function mulMoney(a: MoneyInput, factor: MoneyInput): number {
  const paiseA = parseDecimalToPaiseBigInt(a, 'Operand A');
  const ratio = parseFactorRatio(factor, 'Multiplication factor');
  return fromCents(roundHalfAwayFromZeroDiv(paiseA * ratio.num, ratio.den));
}

export const mulMoneyStrict = mulMoney;

export function divMoney(a: MoneyInput, divisor: MoneyInput): number {
  const paiseA = parseDecimalToPaiseBigInt(a, 'Division numerator');
  const ratio = parseFactorRatio(divisor, 'Division denominator');
  if (ratio.num === BigInt(0)) {
    throw new InvalidMoneyError('Division by zero is prohibited');
  }
  return fromCents(roundHalfAwayFromZeroDiv(paiseA * ratio.den, ratio.num));
}

export const divMoneyStrict = divMoney;

export function sumMoney(amounts: MoneyInput[]): number {
  if (!Array.isArray(amounts)) {
    throw new InvalidMoneyError('sumMoney requires an array of monetary values');
  }
  let total = BigInt(0);
  for (let i = 0; i < amounts.length; i += 1) {
    total += parseDecimalToPaiseBigInt(amounts[i], `amounts[${i}]`);
  }
  return fromCents(total);
}

export function roundMoney(val: MoneyInput): number {
  return fromCents(parseDecimalToPaiseBigInt(val));
}

export const roundMoneyStrict = roundMoney;

export function applyPercentageMoney(amount: MoneyInput, percent: MoneyInput): number {
  const paiseA = parseDecimalToPaiseBigInt(amount, 'Amount');
  const ratio = parseFactorRatio(percent, 'Percent');
  return fromCents(roundHalfAwayFromZeroDiv(paiseA * ratio.num, ratio.den * BigInt(100)));
}

/**
 * Calculates percentage: (part / total) * 100 matching web src/utils/money.ts.
 */
export function percentMoney(
  part: MoneyInput,
  total: MoneyInput,
  options?: { clamp?: boolean }
): number {
  const paiseP = parseDecimalToPaiseBigInt(part, 'Part');
  const paiseT = parseDecimalToPaiseBigInt(total, 'Total');
  if (paiseT <= BigInt(0)) return 0;
  const pctCents = roundHalfAwayFromZeroDiv(paiseP * BigInt(10000), paiseT);
  const rounded = fromCents(pctCents);
  if (options?.clamp === false) {
    return rounded;
  }
  return Math.max(0, Math.min(100, rounded));
}
