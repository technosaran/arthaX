/**
 * ArthaX Enterprise Money & Fixed-Point Decimal Precision Engine (Mobile Layer)
 * Eliminates IEEE 754 floating-point drift across all mobile financial calculations.
 * Uses pure string decimal parsing and BigInt integer-paise arithmetic (2 decimal places).
 */

export type MoneyInput = number | string | null | undefined;

const MAX_SAFE_PAISE = BigInt(Number.MAX_SAFE_INTEGER);

/**
 * Parses a decimal string (including scientific notation) directly into integer paise (BigInt)
 * using half-away-from-zero rounding on the 3rd fractional digit without IEEE-754 float math.
 */
export function parseDecimalToPaiseBigInt(val: MoneyInput): bigint {
  if (val === null || val === undefined) return BigInt(0);

  let rawStr: string;
  if (typeof val === 'number') {
    if (!Number.isFinite(val)) return BigInt(0);
    rawStr = Object.is(val, -0) ? '0' : val.toString();
  } else if (typeof val === 'string') {
    rawStr = val.replace(/[₹$€£,\s]/g, '').trim();
    if (!rawStr) return BigInt(0);
  } else {
    return BigInt(0);
  }

  const m = rawStr.match(/^([+-])?(?:(\d+)(?:\.(\d*))?|\.(\d+))(?:[eE]([+-]?\d+))?$/);
  if (!m) return BigInt(0);

  const negative = m[1] === '-';
  const intPart = m[2] || '0';
  const fracPart = m[3] || m[4] || '';
  const exp = m[5] ? parseInt(m[5], 10) : 0;
  if (!Number.isFinite(exp) || Math.abs(exp) > 100) return BigInt(0);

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
 */
function parseFactorRatio(factor: number | string): { num: bigint; den: bigint } | null {
  let raw = typeof factor === 'number' ? (Number.isFinite(factor) ? factor.toString() : '') : String(factor).trim();
  raw = raw.replace(/,/g, '');
  const m = raw.match(/^([+-])?(?:(\d+)(?:\.(\d*))?|\.(\d+))(?:[eE]([+-]?\d+))?$/);
  if (!m) return null;

  const negative = m[1] === '-';
  const digits = (m[2] || '0') + (m[3] || m[4] || '');
  const fracLen = (m[3] || m[4] || '').length;
  const exp = m[5] ? parseInt(m[5], 10) : 0;
  if (!Number.isFinite(exp) || Math.abs(exp) > 100) return null;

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
  if (den === BigInt(0)) return BigInt(0);
  const negative = (num < BigInt(0)) !== (den < BigInt(0));
  const absNum = num < BigInt(0) ? -num : num;
  const absDen = den < BigInt(0) ? -den : den;
  const quotient = absNum / absDen;
  const remainder = absNum % absDen;
  const rounded = remainder * BigInt(2) >= absDen ? quotient + BigInt(1) : quotient;
  return negative ? -rounded : rounded;
}

export function toCents(val: MoneyInput): number {
  const cents = Number(parseDecimalToPaiseBigInt(val));
  return Object.is(cents, -0) ? 0 : cents;
}

export function fromCents(cents: number | bigint): number {
  let cBig: bigint;
  if (typeof cents === 'bigint') {
    cBig = cents;
  } else {
    if (!Number.isFinite(cents)) return 0;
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

export function addMoney(a: MoneyInput, b: MoneyInput): number {
  return fromCents(parseDecimalToPaiseBigInt(a) + parseDecimalToPaiseBigInt(b));
}

export function subMoney(a: MoneyInput, b: MoneyInput): number {
  return fromCents(parseDecimalToPaiseBigInt(a) - parseDecimalToPaiseBigInt(b));
}

export function mulMoney(a: MoneyInput, factor: number | string): number {
  const paiseA = parseDecimalToPaiseBigInt(a);
  const ratio = parseFactorRatio(factor);
  if (!ratio) return 0;
  return fromCents(roundHalfAwayFromZeroDiv(paiseA * ratio.num, ratio.den));
}

export function divMoney(a: MoneyInput, divisor: number | string): number {
  const paiseA = parseDecimalToPaiseBigInt(a);
  const ratio = parseFactorRatio(divisor);
  if (!ratio || ratio.num === BigInt(0)) return 0;
  return fromCents(roundHalfAwayFromZeroDiv(paiseA * ratio.den, ratio.num));
}

export function sumMoney(amounts: MoneyInput[]): number {
  let total = BigInt(0);
  for (const curr of amounts) {
    total += parseDecimalToPaiseBigInt(curr);
  }
  return fromCents(total);
}

export function roundMoney(val: MoneyInput): number {
  return fromCents(parseDecimalToPaiseBigInt(val));
}

export function percentMoney(amount: MoneyInput, percent: number | string): number {
  const paiseA = parseDecimalToPaiseBigInt(amount);
  const ratio = parseFactorRatio(percent);
  if (!ratio || ratio.num === BigInt(0)) return 0;
  return fromCents(roundHalfAwayFromZeroDiv(paiseA * ratio.num, ratio.den * BigInt(100)));
}
