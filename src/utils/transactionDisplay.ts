import { isSemanticSystemTag } from "@/utils/transactionSemantics";

const INTERNAL_SYSTEM_TAGS = new Set(["statement_import", "gmail_alert", "verified", "family", "family_support"]);

const STATEMENT_PREFIX_RE = /^(?:(?:Bank\s+)?Statement\s+import|Gmail\s+alert\s+import):\s*/i;
const TRAILING_DR_CR_RE = /(?:[\s,./|()-]+)(?:DR|CR)\.?$/i;
const ONLY_DR_CR_NOISE_RE = /^[\s,./|()-]*(?:DR|CR|NA|UPI|TFR|DEP|WDL|MB|MOB|INB|IB|POS|ECOM|PURCHASE|P2P|P2M|P2A)[\s,./|()-]*$/i;
const VIA_APP_RE = /^via\s+([a-z0-9\s._-]{2,28})$/i;
const IFSC_RE = /^[A-Z]{4}0[A-Z0-9]{6}$/;
const KNOWN_BANK_CODES = new Set([
  "SBIN", "HDFC", "ICIC", "UTIB", "KKBK", "IDIB", "PUNB", "BARB",
  "CNRB", "UBIN", "INDB", "IDFB", "YESB", "FDRL", "RATN", "SCBL",
  "HSBC", "CITI", "AMEX", "AIRP", "PYTM", "SBI", "HDFCBANK", "ICICI",
]);
const PURE_DIGITS_RE = /^\d{6,20}$/;
const NOISE_SEGMENT_SET = new Set([
  "UPI", "DR", "CR", "P2M", "P2P", "P2A", "NA", "MB", "MOB",
  "TFR", "DEP", "DEP TFR", "DEP TFR UPI", "WDL", "WDL TFR", "WDL TFR UPI", "WDL TFR POS",
  "TRANSFER", "TRANSFER FROM", "TRANSFER TO", "TO TRANSFER UPI", "BY TRANSFER UPI", "TO TRANSFER POS",
  "TO TRANSFER", "BY TRANSFER", "NEFT", "IMPS", "RTGS", "ACH", "NACH", "INB", "IB",
  "POS", "POS PURCHASE", "ECOM", "POS ECOM", "DEBIT CARD", "PURCHASE",
  "ATM", "ATM WDL", "WDL TFR ATM", "ATM POS", "BY ATM CARD", "ATM CARD", "ATW",
]);
const POS_TRUNCATION_MAP: Record<string, string> = {
  HEA: "Health",
  HEAL: "Health",
  HEALT: "Health",
  HOSP: "Hospital",
  HOSPI: "Hospital",
  HOSPIT: "Hospital",
  PHARM: "Pharmacy",
  DIAG: "Diagnostics",
  DIAGN: "Diagnostics",
  SUPMKT: "Supermarket",
  RESTR: "Restaurant",
  TRVL: "Travels",
  ENTR: "Enterprises",
};

function stripTrailingDrCr(value: string): string {
  return value.trim().replace(TRAILING_DR_CR_RE, "").replace(/^[\s,./-]+|[\s,./-]+$/g, "").trim();
}

function toReadableCase(value: string): string {
  const clean = value.replace(/\s+/g, " ").trim();
  if (!clean) return "";
  if (clean === clean.toUpperCase() && /[A-Z]/.test(clean)) {
    return clean
      .split(" ")
      .map((w) => {
        if (KNOWN_BANK_CODES.has(w) || /^(?:CDM|ATM|UPI|NEFT|IMPS|RTGS|EMI|GST|TDS|SIP)$/i.test(w)) {
          return w.toUpperCase();
        }
        return w.charAt(0).toUpperCase() + w.slice(1).toLowerCase();
      })
      .join(" ");
  }
  return clean;
}

const LEADING_CHANNEL_PREFIX_RE =
  /^(?:(?:(?:TO|BY)\s+TRANSFER|WDL\s+TFR|DEP\s+TFR|BY\s+ATM\s+CARD|ATM\s*[-/]?\s*(?:POS|WDL|CARD)|ATM|ATW|POS\s+PURCHASE|POS|ECOM|DEBIT\s*CARD|CARD\s+PURCHASE|PURCHASE|\d{6,20})(?:[-\s]+|$)|(?:RAZORPAY|RZPX|RZP|PAYU|PYU|CASHFREE|CF|BHARATPE|PINELABS|INSTAMOJO|INM|JUSPAY|STRIPE)\s*[*:/-]\s*)/i;

const RANDOM_QR_VPA_RE = /^(?:paytmqr\d+|bharatpe\.\d+|q\d{5,}|gpay\.\d+|ybl\d{6,})$/i;

function cleanMerchantDisplaySegment(value: string): string {
  let stripped = value
    .replace(/\[?\b(?:Ref|RRN|UTR)\s*[:#]?\s*\d{6,20}\]?/gi, " ")
    .replace(/\b\d{6,20}\b/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  while (LEADING_CHANNEL_PREFIX_RE.test(stripped)) {
    stripped = stripped.replace(LEADING_CHANNEL_PREFIX_RE, "").trim();
  }
  stripped = stripped
    .replace(/\b(?:POS|ECOM|PURCHASE|BY\s+ATM\s+CARD|ATM\s+CARD|ATM\s+POS|ATM)\b(?=\s+(?:M\s*\/?\s*S\.?|[A-Z]{2,}))/gi, " ")
    .replace(/^M\s*\/?\s*S\.?\s+/i, "")
    .replace(/\s+/g, " ")
    .trim();
  if (!stripped) return "";

  const readableWords = toReadableCase(stripped).split(" ").filter(Boolean);
  if (readableWords.length >= 2) {
    const lastUpper = readableWords[readableWords.length - 1].toUpperCase().replace(/[^A-Z]/g, "");
    const expanded = POS_TRUNCATION_MAP[lastUpper];
    if (expanded) {
      readableWords[readableWords.length - 1] = expanded;
    }
  }
  return readableWords.join(" ");
}

const NON_ATM_MERCHANT_CUE_RE =
  /\b(?:POS|ECOM|PURCHASE|SWIPE|DEBIT\s*CARD|HOSPITAL|HOSP|HOSPI|HEALTH|HEALTHCARE|PHARM|CLINIC|DIAG|MEDICAL|RESTAURANT|HOTEL|CAFE|BAKERY|BAKES|BHAVAN|DARSHINI|SUPERMARKET|KIRANA|PROVISION|PETROL|BUNK|STORE|MART|SHOP|MALL)\b|\bM\s*\/?\s*S\.?\s+[A-Z]/i;

function isGarbledOrGenericTitle(title: string, narration: string): boolean {
  const trimmed = title.trim();
  if (!trimmed) return true;
  if (ONLY_DR_CR_NOISE_RE.test(trimmed)) return true;
  if (VIA_APP_RE.test(stripTrailingDrCr(trimmed))) return true;
  if (/^(?:Bank\s+(?:Credit|Debit)|Other\s+(?:Inflow|Income|Expense)|Card\s+Purchase)$/i.test(trimmed) && narration.length > 0) {
    return true;
  }
  if (/^ATM\s+(?:Cash\s+)?Withdrawal$/i.test(trimmed) && NON_ATM_MERCHANT_CUE_RE.test(narration)) {
    return true;
  }
  if (/^(?:CSH\s*DEP|CASH\s*DEP|DEP\s*TFR|WDL\s*TFR|TO\s*TRANSFER|BY\s*TRANSFER|POS[-/\s]|ECOM[-/\s]|ATM[-/\s]|ATW[-/\s]|M\s*\/?\s*S\.?\s+|UPI[-/]|NEFT[-/]|IMPS[-/]|(?:RAZORPAY|RZPX|RZP|PAYU|PYU|CASHFREE|BHARATPE|PINELABS|INSTAMOJO|JUSPAY|STRIPE)\s*[*:/-]|(?:PAYTMQR\d+|Q\d{5,})|[A-Z]{4}0[A-Z0-9]{6}\/)/i.test(trimmed)) {
    return true;
  }
  if (/\s+(?:HEA|HEAL|HOSP|HOSPI|PHARM|DIAG|SUPMKT|RESTR|TRVL)$/i.test(trimmed)) {
    return true;
  }
  if (trimmed.includes("@") && (trimmed.includes("/") || trimmed.includes("-"))) {
    return true;
  }
  return false;
}

interface ParsedNarrationSummary {
  cleanTitle: string | null;
  channel: string | null;
  viaApp: string | null;
  ifscOrBank: string | null;
  refNumber: string | null;
}

function parseStatementNarration(raw: string): ParsedNarrationSummary {
  const clean = raw.replace(/\s+/g, " ").trim();
  if (!clean) {
    return { cleanTitle: null, channel: null, viaApp: null, ifscOrBank: null, refNumber: null };
  }
  const upper = clean.toUpperCase();

  let channel: string | null = null;
  if (/\b(?:CSH\s*DEP|CASH\s*DEP|CASH\s*DEPOSIT)\b/.test(upper) || /\bCDM\b/.test(upper)) {
    channel = /\bCDM\b/.test(upper) ? "CDM Cash Deposit" : "Cash Deposit";
  } else if (/\bCREDIT\s*CARD\b/.test(upper)) {
    channel = "Credit Card";
  } else if (/\b(?:POS|DEBIT\s*CARD|ECOM|PURCHASE)\b/.test(upper) || NON_ATM_MERCHANT_CUE_RE.test(upper)) {
    channel = "Card (POS)";
  } else if (/\bATM\b|\bNFS\b/.test(upper)) {
    channel = "ATM";
  } else if (/\bUPI\b|@/.test(upper)) {
    channel = "UPI";
  } else if (/\bIMPS\b/.test(upper)) {
    channel = "IMPS";
  } else if (/\bNEFT\b/.test(upper)) {
    channel = "NEFT";
  } else if (/\bRTGS\b/.test(upper)) {
    channel = "RTGS";
  } else if (/\b(?:NACH|ACH|ECS)\b/.test(upper)) {
    channel = "NACH";
  } else if (clean.includes("/")) {
    channel = "Bank Transfer";
  }

  let viaApp: string | null = null;
  let ifscOrBank: string | null = null;
  let refNumber: string | null = null;
  let vpaHandle: string | null = null;
  const candidateNames: string[] = [];

  const bracketRefMatch = clean.match(/\[?\b(?:Ref|RRN|UTR)\s*[:#]?\s*(\d{6,20})\]?/i);
  if (bracketRefMatch) {
    refNumber = bracketRefMatch[1];
  } else if (!clean.includes("/")) {
    const inlineRefMatch = clean.match(/\b(\d{8,18})\b/);
    if (inlineRefMatch) {
      refNumber = inlineRefMatch[1];
    }
  }
  const cleanWithoutRefTag = clean.replace(/\[?\b(?:Ref|RRN|UTR)\s*[:#]?\s*\d{6,20}\]?/gi, " ").replace(/\s+/g, " ").trim();
  const upperWithoutRefTag = cleanWithoutRefTag.toUpperCase();

  if (/\b(?:CSH\s*DEP|CASH\s*DEP|CASH\s*DEPOSIT)\b/.test(upperWithoutRefTag)) {
    const bankMatch = upperWithoutRefTag.match(/\b(SBI|HDFC|ICICI|AXIS|KOTAK|INDIAN\s*BANK|PNB|BOB|CANARA)\b/);
    const bankLabel = bankMatch ? bankMatch[1].replace(/\s+/g, " ") : null;
    const isSelf = /\bSELF\b/.test(upperWithoutRefTag);
    const title = bankLabel
      ? `Cash Deposit (${bankLabel}${upperWithoutRefTag.includes("CDM") ? " CDM" : ""})`
      : upperWithoutRefTag.includes("CDM")
      ? "Cash Deposit (CDM)"
      : "Cash Deposit";
    if (isSelf) {
      ifscOrBank = "Self";
    }
    return { cleanTitle: title, channel: channel || "Cash Deposit", viaApp: null, ifscOrBank, refNumber };
  }

  if (/\b(?:ATM\s*WDL|CASH\s*WDL|CASH\s*WITHDRAWAL|NFS\/ATM)\b/.test(upperWithoutRefTag) && !NON_ATM_MERCHANT_CUE_RE.test(upperWithoutRefTag)) {
    return { cleanTitle: "ATM Cash Withdrawal", channel: "ATM", viaApp: null, ifscOrBank: null, refNumber };
  }

  const rawSegments = cleanWithoutRefTag.includes("/")
    ? cleanWithoutRefTag.split("/")
    : cleanWithoutRefTag.includes("-")
    ? cleanWithoutRefTag.split("-")
    : [cleanWithoutRefTag];

  for (const seg of rawSegments) {
    const stripped = stripTrailingDrCr(seg);
    if (!stripped) continue;

    const viaMatch = stripped.match(VIA_APP_RE);
    if (viaMatch) {
      viaApp = `Via ${toReadableCase(viaMatch[1])}`;
      if (!channel) channel = "UPI";
      continue;
    }

    const segUpper = stripped.toUpperCase().replace(/[^A-Z0-9\s]/g, " ").replace(/\s+/g, " ").trim();
    if (!segUpper || NOISE_SEGMENT_SET.has(segUpper) || ONLY_DR_CR_NOISE_RE.test(stripped)) {
      continue;
    }
    const alnumUpper = stripped.toUpperCase().replace(/[^A-Z0-9]/g, "");
    if (IFSC_RE.test(alnumUpper)) {
      if (!ifscOrBank) ifscOrBank = alnumUpper;
      continue;
    }
    if (KNOWN_BANK_CODES.has(alnumUpper)) {
      if (!ifscOrBank) ifscOrBank = alnumUpper;
      continue;
    }
    if (PURE_DIGITS_RE.test(stripped)) {
      if (!refNumber) refNumber = stripped;
      continue;
    }
    if (stripped.includes("@")) {
      if (!vpaHandle) {
        const local = stripped.split("@")[0]?.trim() || "";
        if (local && !/^\d{6,}$/.test(local) && !RANDOM_QR_VPA_RE.test(local)) {
          vpaHandle = local;
        }
      }
      continue;
    }
    const inlineVia = stripped.match(/\b(via\s+[a-z0-9\s._-]{2,24})$/i);
    const withoutInlineVia = inlineVia
      ? stripTrailingDrCr(stripped.slice(0, stripped.length - inlineVia[1].length))
      : stripped;
    if (inlineVia && !viaApp) {
      viaApp = toReadableCase(inlineVia[1]);
    }
    if (withoutInlineVia && !ONLY_DR_CR_NOISE_RE.test(withoutInlineVia)) {
      const cleanedCandidate = cleanMerchantDisplaySegment(withoutInlineVia);
      if (cleanedCandidate) {
        candidateNames.push(cleanedCandidate);
      }
    }
  }

  const fallbackVpaName = vpaHandle ? toReadableCase(vpaHandle.replace(/[._-]+/g, " ")) : null;

  return {
    cleanTitle: candidateNames[0] || fallbackVpaName || null,
    channel,
    viaApp,
    ifscOrBank,
    refNumber,
  };
}

export interface FormattedTransactionDisplay {
  displayTitle: string;
  displaySubtitle: string;
  visibleTags: string[];
  displayFrequency: string | null;
  rawTooltip: string;
}

/**
 * Formats bank statement-imported or manual income/expense rows into clean titles,
 * concise channel/reference subtitles, user-relevant tags, and accurate frequency labels.
 */
export function formatTransactionDisplay(params: {
  title: string;
  notes?: string | null;
  category: string;
  frequency?: string | null;
  tags?: string[] | null;
  direction?: "CREDIT" | "DEBIT";
}): FormattedTransactionDisplay {
  const { title, notes, category, frequency, tags, direction = "DEBIT" } = params;
  const rawTitle = (title || "").trim();
  const rawNotes = (notes || "").trim();
  const isStatementImport =
    Boolean(Array.isArray(tags) && (tags.includes("statement_import") || tags.includes("gmail_alert"))) ||
    STATEMENT_PREFIX_RE.test(rawNotes);

  const strippedNarration = rawNotes.replace(STATEMENT_PREFIX_RE, "").trim();
  const primarySource = strippedNarration || rawTitle;
  const parsed = parseStatementNarration(primarySource);
  const titleParsed = isGarbledOrGenericTitle(rawTitle, primarySource) ? parseStatementNarration(rawTitle) : null;

  let displayTitle = rawTitle;
  if (isGarbledOrGenericTitle(rawTitle, primarySource)) {
    displayTitle =
      parsed.cleanTitle ||
      titleParsed?.cleanTitle ||
      (parsed.channel && parsed.channel !== "Bank Transfer" ? `${parsed.channel} Payment` : null) ||
      stripTrailingDrCr(rawTitle) ||
      (direction === "CREDIT" ? `${category} Credit` : `${category} Expense`);
  }

  const fallbackCategoryLabel =
    direction === "CREDIT"
      ? /inflow$/i.test(category)
        ? category
        : `${category} Inflow`
      : /outflow$/i.test(category)
      ? category
      : `${category} Outflow`;
  let displaySubtitle = rawNotes || fallbackCategoryLabel;
  if (isStatementImport) {
    const parts: string[] = [];
    if (parsed.channel) parts.push(parsed.channel);
    if (parsed.viaApp) parts.push(parsed.viaApp);
    if (parsed.ifscOrBank) parts.push(parsed.ifscOrBank);
    if (parsed.refNumber) {
      parts.push(`Ref ${parsed.refNumber.length > 8 ? `••${parsed.refNumber.slice(-6)}` : parsed.refNumber}`);
    }

    if (parts.length > 0) {
      displaySubtitle = parts.join(" • ");
    } else if (strippedNarration && strippedNarration.toLowerCase() !== displayTitle.toLowerCase()) {
      displaySubtitle = stripTrailingDrCr(strippedNarration);
    } else {
      displaySubtitle = fallbackCategoryLabel;
    }
  }

  const visibleTags = Array.isArray(tags)
    ? tags.filter((t) => {
        const cleanTag = String(t || "").trim();
        if (!cleanTag) return false;
        if (INTERNAL_SYSTEM_TAGS.has(cleanTag)) return false;
        if (cleanTag.startsWith("family_member:")) return false;
        if (isSemanticSystemTag(cleanTag)) return false;
        return true;
      })
    : [];

  let displayFrequency: string | null = frequency || null;
  if (isStatementImport && direction === "CREDIT") {
    const isRecurringCategory = /^(salary|payroll|rental|rent)$/i.test(category || "");
    if (!isRecurringCategory && (!frequency || frequency === "Monthly")) {
      displayFrequency = null;
    }
  } else if (!displayFrequency && direction === "CREDIT") {
    displayFrequency = "Monthly";
  }

  const rawTooltip = strippedNarration && strippedNarration !== displayTitle
    ? `${displayTitle} (${strippedNarration})`
    : displayTitle;

  return {
    displayTitle,
    displaySubtitle,
    visibleTags,
    displayFrequency,
    rawTooltip,
  };
}
