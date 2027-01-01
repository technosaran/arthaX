export interface MerchantCleanupCandidate {
  displayName: string;
  rawTitles: string[];
}

const NOISY_PAYEE_TOKEN_RE =
  /\b(?:x{3,}|upi|neft|imps|rtgs|wdl|dep|tfr|pos|ecom|atw|razorpay|rzpx?|payu|cashfree|bharatpe|paytmqr)\b/i;

const NOISY_PAYEE_PUNCTUATION_RE = /[,/_*@#]|(?:\.[a-z0-9]*\d[a-z0-9]*)|(?:\d{4,})|\.{2,}/i;

const GENERIC_PLACEHOLDER_RE =
  /^(?:unknown\s+merchant|bank\s+(?:credit|debit)|card\s+purchase|other\s+(?:expense|inflow|income))$/i;

/**
 * Returns true when a merchant entry still has raw/unmerged variants,
 * noisy bank/UPI narration artifacts, or a generic placeholder name.
 */
export function needsMerchantCleanup(merchant: MerchantCleanupCandidate): boolean {
  const display = (merchant.displayName || "").trim();
  if (!display) return true;
  if (GENERIC_PLACEHOLDER_RE.test(display)) return true;
  if (display.length > 32) return true;
  if (NOISY_PAYEE_TOKEN_RE.test(display)) return true;
  if (NOISY_PAYEE_PUNCTUATION_RE.test(display)) return true;

  const normalizedDisplay = display.toLowerCase().replace(/\s+/g, " ");
  const rawTitles = (merchant.rawTitles || []).map((t) => t.trim()).filter(Boolean);
  if (rawTitles.length > 1) return true;
  if (
    rawTitles.some(
      (raw) =>
        raw.toLowerCase().replace(/\s+/g, " ") !== normalizedDisplay ||
        NOISY_PAYEE_TOKEN_RE.test(raw) ||
        NOISY_PAYEE_PUNCTUATION_RE.test(raw)
    )
  ) {
    return true;
  }

  return false;
}
