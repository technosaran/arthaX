export interface FamilyMemberMatcherInput {
  id: string;
  name: string;
  relationship?: string | null;
  phone?: string | null;
  upi_vpa?: string | null;
  aliases?: string[] | string | null;
}

export type FamilyMatchMethod =
  | "UPI_VPA"
  | "PHONE_VPA"
  | "PHONE_NARRATION"
  | "COUNTERPARTY_EXACT"
  | "COUNTERPARTY"
  | "VPA_HANDLE"
  | "NARRATION";

export interface FamilyMatchResult {
  member: FamilyMemberMatcherInput;
  method: FamilyMatchMethod;
  confidence: number;
}

export interface FamilyExpenseLike {
  title?: string | null;
  notes?: string | null;
  tags?: string[] | null;
}

const FAMILY_MEMBER_TAG_PREFIX = "family_member:";

const BUSINESS_GUARD_RE =
  /\b(?:MEDICAL|PHARMACY|CHEMIST|HOSPITAL|CLINIC|DIAGNOSTIC|LAB|PATHOLOGY|HOTEL|RESTAURANT|CAFE|BAKERY|SWEETS|DHABA|CANTEEN|CATERERS|STORE|STORES|MART|SUPERMARKET|KIRANA|TRADERS|ENTERPRISES|AGENCIES|PVT\.?\s*LTD|PRIVATE\s+LIMITED|LLP|SERVICES|SOLUTIONS|MOTORS|AUTOMOBILES|PETROL|FUEL|FILLING|JEWELLERS|JEWELERS|ELECTRONICS|HARDWARE|FURNITURE|SALON|TAILORS|OPTICALS|BOOK\s*DEPOT|BOOK\s*STORE|COLLECTION|EMPORIUM)\b/i;

function escapeRegExp(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function parseUpiVpaList(raw?: string | null): string[] {
  if (!raw || typeof raw !== "string") return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const part of raw.split(/[,;\s]+/)) {
    const clean = part.trim().toLowerCase();
    if (clean && /^[a-z0-9._+-]{2,64}@[a-z0-9.-]{2,32}$/.test(clean) && !seen.has(clean)) {
      seen.add(clean);
      out.push(clean);
    }
  }
  return out;
}

export function normalizePhone10(raw?: string | null): string | null {
  if (!raw || typeof raw !== "string") return null;
  const digits = raw.replace(/\D/g, "");
  return digits.length >= 10 ? digits.slice(-10) : null;
}

export function extractMemberAliases(member: FamilyMemberMatcherInput): string[] {
  const rawList: string[] = [];
  if (member.name && member.name.trim()) {
    rawList.push(member.name.trim());
  }
  if (Array.isArray(member.aliases)) {
    for (const a of member.aliases) {
      if (typeof a === "string" && a.trim()) rawList.push(a.trim());
    }
  } else if (typeof member.aliases === "string" && member.aliases.trim()) {
    for (const a of member.aliases.split(",")) {
      if (a.trim()) rawList.push(a.trim());
    }
  }
  const seen = new Set<string>();
  const out: string[] = [];
  for (const alias of rawList) {
    const low = alias.toLowerCase();
    if (low.length >= 2 && !seen.has(low)) {
      seen.add(low);
      out.push(alias);
    }
  }
  return out;
}

export function extractUpiVpa(text?: string | null): string | null {
  if (!text) return null;
  const clean = text.trim();
  if (clean.includes("/")) {
    for (const seg of clean.split("/")) {
      const m = seg.trim().match(/([a-zA-Z0-9._+-]{2,64}@[a-zA-Z0-9.-]{2,32})/);
      if (m) return m[1].toLowerCase();
    }
  }
  const m = clean.match(/([a-zA-Z0-9._+]{2,64}@[a-zA-Z0-9.]{2,32})/);
  return m ? m[1].toLowerCase() : null;
}

function extractVpaPhone10(vpaLow: string): string | null {
  if (!vpaLow || !vpaLow.includes("@")) return null;
  const local = vpaLow.split("@")[0];
  const m = local.match(/^(?:91)?([6-9]\d{9})(?:$|[^0-9])/);
  return m ? m[1] : null;
}

function matchesWordBoundary(textLower: string, aliasLower: string): boolean {
  if (!textLower || aliasLower.length < 3) return false;
  return new RegExp(`\\b${escapeRegExp(aliasLower)}\\b`, "i").test(textLower);
}

/**
 * Matches a payment narration / UPI VPA / counterparty name against a user's family_members
 * in strict priority order (UPI VPA -> Phone -> Exact Name/Alias -> Word-boundary Alias),
 * rejecting ambiguous same-name matches, VPA mismatches, and P2M merchant collisions.
 */
export function matchFamilyMemberForTransfer(params: {
  members: FamilyMemberMatcherInput[];
  narration?: string | null;
  vpa?: string | null;
  counterpartyName?: string | null;
  upiMode?: string | null;
  requireIdentifierOnly?: boolean;
}): FamilyMatchResult | null {
  const { members, narration, counterpartyName, upiMode, requireIdentifierOnly = false } = params;
  if (!Array.isArray(members) || members.length === 0) return null;

  const cleanNarr = (narration || "").trim();
  const narrLow = cleanNarr.toLowerCase();
  const vpaLow = (params.vpa || extractUpiVpa(cleanNarr) || "").trim().toLowerCase();
  const vpaLocal = vpaLow.includes("@") ? vpaLow.split("@")[0].replace(/[._-]+/g, " ") : "";
  const vpaPhone10 = extractVpaPhone10(vpaLow);
  const cpLow = (counterpartyName || "").trim().replace(/\s+/g, " ").toLowerCase();

  // Tier 1: Exact UPI VPA match across all members
  if (vpaLow) {
    const vpaMatches = members.filter((m) => parseUpiVpaList(m.upi_vpa).includes(vpaLow));
    if (vpaMatches.length === 1) {
      return { member: vpaMatches[0], method: "UPI_VPA", confidence: 0.97 };
    }
    if (vpaMatches.length > 1) return null;
  }

  // Tier 2: Exact 10-digit Phone match in VPA or narration across all members
  const phoneVpaMatches: FamilyMemberMatcherInput[] = [];
  const phoneNarrMatches: FamilyMemberMatcherInput[] = [];
  for (const m of members) {
    const phone10 = normalizePhone10(m.phone);
    if (!phone10) continue;
    const phoneRe = new RegExp(`(?<!\\d)(?:91)?${escapeRegExp(phone10)}(?!\\d)`);
    if (vpaLow && phoneRe.test(vpaLow)) {
      phoneVpaMatches.push(m);
    } else if (narrLow && phoneRe.test(narrLow)) {
      phoneNarrMatches.push(m);
    }
  }
  if (phoneVpaMatches.length === 1) {
    return { member: phoneVpaMatches[0], method: "PHONE_VPA", confidence: 0.95 };
  }
  if (phoneVpaMatches.length > 1) return null;
  if (phoneNarrMatches.length === 1) {
    return { member: phoneNarrMatches[0], method: "PHONE_NARRATION", confidence: 0.94 };
  }
  if (phoneNarrMatches.length > 1) return null;

  if (requireIdentifierOnly) return null;

  // Guard against P2M / merchant QR codes / commercial keywords
  const resolvedMode = (upiMode || (/\bP2M\b/i.test(cleanNarr) ? "P2M" : "")).toUpperCase();
  if (resolvedMode === "P2M" || (vpaLow && vpaLow.includes(".merchant")) || BUSINESS_GUARD_RE.test(cleanNarr)) {
    return null;
  }

  // VPA / Phone mismatch guard: if the member has explicit UPI VPA(s) configured and tx has a different VPA,
  // or VPA encodes a different 10-digit phone number, do NOT fall back to name/alias matching.
  const eligibleForName = members.filter((m) => {
    const memberVpas = parseUpiVpaList(m.upi_vpa);
    if (vpaLow && memberVpas.length > 0) return false;
    const memberPhone = normalizePhone10(m.phone);
    if (vpaPhone10 && memberPhone && vpaPhone10 !== memberPhone) return false;
    return true;
  });
  if (eligibleForName.length === 0) return null;

  const eligibleIds = new Set(eligibleForName.map((m) => m.id));

  // Tier 3: Exact counterparty name / alias match (unambiguous across all members)
  if (cpLow) {
    const exactAll = members.filter((m) =>
      extractMemberAliases(m).some((a) => a.toLowerCase() === cpLow)
    );
    if (exactAll.length === 1 && eligibleIds.has(exactAll[0].id)) {
      return { member: exactAll[0], method: "COUNTERPARTY_EXACT", confidence: 0.92 };
    }
    if (exactAll.length > 1) return null;
  }

  const matchesAliasBoundary = (m: FamilyMemberMatcherInput, text: string) =>
    Boolean(text) && extractMemberAliases(m).some((a) => matchesWordBoundary(text, a.toLowerCase()));

  // Tier 4: Word-boundary match in counterparty, VPA local handle, or narration
  if (cpLow) {
    const hits = members.filter((m) => matchesAliasBoundary(m, cpLow));
    if (hits.length === 1 && eligibleIds.has(hits[0].id)) {
      return { member: hits[0], method: "COUNTERPARTY", confidence: 0.9 };
    }
    if (hits.length > 1) return null;
  }

  if (vpaLocal) {
    const hits = members.filter((m) => matchesAliasBoundary(m, vpaLocal));
    if (hits.length === 1 && eligibleIds.has(hits[0].id)) {
      return { member: hits[0], method: "VPA_HANDLE", confidence: 0.89 };
    }
    if (hits.length > 1) return null;
  }

  if (narrLow) {
    const hits = members.filter((m) => matchesAliasBoundary(m, narrLow));
    if (hits.length === 1 && eligibleIds.has(hits[0].id)) {
      return { member: hits[0], method: "NARRATION", confidence: 0.87 };
    }
  }

  return null;
}

export function buildFamilyMemberTag(memberId: string): string {
  return `${FAMILY_MEMBER_TAG_PREFIX}${memberId}`;
}

export function extractFamilyMemberIdFromTags(tags?: string[] | null): string | null {
  if (!Array.isArray(tags)) return null;
  for (const tag of tags) {
    if (typeof tag === "string" && tag.startsWith(FAMILY_MEMBER_TAG_PREFIX)) {
      const id = tag.slice(FAMILY_MEMBER_TAG_PREFIX.length).trim();
      if (id) return id;
    }
  }
  return null;
}

export interface FamilyExpenseAttributionResult {
  matchedMember: FamilyMemberMatcherInput | null;
  method: FamilyMatchMethod | null;
  title: string;
  category: string;
  tags: string[];
}

/**
 * Resolves automatic family member attribution for any incoming expense payload
 * (bank import, Telegram/WhatsApp/Siri webhook, REST API, or manual expense form).
 * Only promotes to "Family & Child Care" when a configured family member matches
 * deterministically; otherwise preserves the original title, category, and tags.
 */
export function resolveFamilyExpenseAttribution(params: {
  members: FamilyMemberMatcherInput[];
  title?: string | null;
  category?: string | null;
  notes?: string | null;
  tags?: string[] | null;
  narration?: string | null;
  vpa?: string | null;
  defaultTitle?: string;
  defaultCategory?: string;
}): FamilyExpenseAttributionResult {
  const baseTitle = (params.title || params.defaultTitle || "Expense").trim();
  const baseCategory = (params.category || params.defaultCategory || "Other & Contingency").trim();
  const baseTags = Array.isArray(params.tags)
    ? Array.from(new Set(params.tags.map((t) => String(t).trim()).filter(Boolean)))
    : [];

  if (!Array.isArray(params.members) || params.members.length === 0) {
    return {
      matchedMember: null,
      method: null,
      title: baseTitle,
      category: baseCategory,
      tags: baseTags,
    };
  }

  const combinedNarration = (
    params.narration ||
    `${params.title || ""} ${params.notes || ""}`
  ).trim();
  const resolvedVpa =
    params.vpa ||
    extractUpiVpa(params.narration) ||
    extractUpiVpa(params.title) ||
    extractUpiVpa(params.notes);

  const match = matchFamilyMemberForTransfer({
    members: params.members,
    narration: combinedNarration,
    vpa: resolvedVpa,
    counterpartyName: params.title,
  });

  if (!match) {
    return {
      matchedMember: null,
      method: null,
      title: baseTitle,
      category: baseCategory,
      tags: baseTags,
    };
  }

  const finalTitle = baseTitle.toLowerCase().startsWith("money sent to ")
    ? baseTitle
    : `Money sent to ${match.member.name}`;

  const mergedTags = Array.from(
    new Set([
      ...baseTags.filter((t) => !t.startsWith(FAMILY_MEMBER_TAG_PREFIX)),
      "family",
      "family_support",
      buildFamilyMemberTag(match.member.id),
    ])
  );

  return {
    matchedMember: match.member,
    method: match.method,
    title: finalTitle,
    category: "Family & Child Care",
    tags: mergedTags,
  };
}

export interface AddToFamilyIntentSpec {
  name: string;
  relationship: string;
  upiVpa: string | null;
  phone: string | null;
  aliases: string[];
  cleanedAmountText: string;
}

const RELATIONSHIP_KEYWORDS: Array<{ re: RegExp; relationship: string; label: string }> = [
  { re: /\b(?:mother-in-law|father-in-law|brother-in-law|sister-in-law|in-?laws?)\b/i, relationship: "In-law", label: "In-law" },
  { re: /\b(?:grandmother|grandma|grandfather|grandpa|grandparent)\b/i, relationship: "Grandparent", label: "Grandparent" },
  { re: /\b(?:mom|mother|amma|maa|mummy)\b/i, relationship: "Parent", label: "Mom" },
  { re: /\b(?:dad|father|appa|papa|pappa|daddy)\b/i, relationship: "Parent", label: "Dad" },
  { re: /\b(?:parent|parents)\b/i, relationship: "Parent", label: "Parent" },
  { re: /\b(?:wife|husband|spouse|partner)\b/i, relationship: "Spouse", label: "Spouse" },
  { re: /\b(?:daughter|son|child|kid)\b/i, relationship: "Child", label: "Child" },
  { re: /\b(?:sister|brother|sibling)\b/i, relationship: "Sibling", label: "Sibling" },
  { re: /\b(?:uncle|aunt|cousin|nephew|niece|relative)\b/i, relationship: "Relative", label: "Relative" },
];

const ADD_TO_FAMILY_TRIGGER_RE =
  /(?:\badd\b.{0,60}\bto\s+(?:my\s+)?family\b|\b(?:add|save|create)\s+(?:new\s+|a\s+)?family\s+(?:member|card)\b|\b(?:this\s+is|he\s+is|she\s+is)\s+(?:my\s+)?(?:mom|mother|amma|maa|dad|father|appa|papa|wife|husband|spouse|son|daughter|brother|sister|grandma|grandpa|relative|uncle|aunt|cousin)\b.{0,40}\b(?:add|save|create)\b.{0,20}\bfamily\b)/i;

function isMaskedToken(val?: string | null): boolean {
  if (!val) return true;
  return /[•*xX]{3,}/.test(val);
}

function toDisplayName(raw: string): string {
  return raw
    .trim()
    .split(/\s+/)
    .map((w) => (w.length <= 2 ? w.toUpperCase() : w[0].toUpperCase() + w.slice(1).toLowerCase()))
    .join(" ");
}

/**
 * Parses an explicit user instruction like "this is my mom, add to family" or
 * "add mom R Vallinayaki 9876541044 mom@okhdfcbank to family" into a structured
 * FamilyMember creation payload. Returns null unless the user explicitly asks to add to family.
 */
export function parseAddToFamilyIntent(params: {
  text?: string | null;
  extractedTitle?: string | null;
  extractedVpa?: string | null;
}): AddToFamilyIntentSpec | null {
  const rawText = (params.text || "").trim();
  if (!rawText || !ADD_TO_FAMILY_TRIGGER_RE.test(rawText)) {
    return null;
  }

  // Extract unmasked UPI VPA
  const vpaFromText = extractUpiVpa(rawText);
  const rawVpa =
    (vpaFromText && !isMaskedToken(vpaFromText) ? vpaFromText : null) ||
    (params.extractedVpa && !isMaskedToken(params.extractedVpa) ? params.extractedVpa.trim().toLowerCase() : null);

  // Extract unmasked 10-digit phone number (ignore masked digits & 12-digit RRN/ref numbers unless 10-digit mobile)
  let working = rawText;
  if (rawVpa) {
    working = working.replace(new RegExp(escapeRegExp(rawVpa), "ig"), " ");
  }
  const phoneMatches = working.match(/(?:\+?91[\s-]?)?[6-9]\d{9}\b/g) || [];
  const rawPhone = phoneMatches.length > 0 ? normalizePhone10(phoneMatches[0]) : null;
  if (phoneMatches.length > 0) {
    for (const pm of phoneMatches) {
      working = working.replace(pm, " ");
    }
  }

  const cleanedAmountText = working.trim();

  // Infer relationship & friendly label
  let relationship = "Relative";
  let relLabel: string | null = null;
  for (const entry of RELATIONSHIP_KEYWORDS) {
    if (entry.re.test(rawText)) {
      relationship = entry.relationship;
      relLabel = entry.label;
      break;
    }
  }

  // Strip command/boilerplate words and amounts to see if user typed a person name in text
  let nameCandidate = working
    .replace(/\b(?:add|save|create|new|card|member|this|is|my|to|in|into|as|for|from|via|with|family|sent|send|paid|pay|transfer|transferred|rs\.?|inr)\b/gi, " ")
    .replace(/₹\s*[0-9,.]+/g, " ")
    .replace(/\b[0-9]+(?:\.[0-9]+)?k?\b/gi, " ");

  for (const entry of RELATIONSHIP_KEYWORDS) {
    nameCandidate = nameCandidate.replace(entry.re, " ");
  }
  nameCandidate = nameCandidate.replace(/[,.;:!?()'"`~]+/g, " ").replace(/\s+/g, " ").trim();

  const genericExtracted = new Set(["expense", "receipt scan", "quick expense", "payment", "upi transfer", "transfer"]);
  const cleanExtractedTitle = (params.extractedTitle || "").replace(/\s+/g, " ").trim();
  const validExtractedTitle =
    cleanExtractedTitle &&
    !genericExtracted.has(cleanExtractedTitle.toLowerCase()) &&
    !isMaskedToken(cleanExtractedTitle)
      ? cleanExtractedTitle
      : "";

  const chosenRawName = validExtractedTitle || nameCandidate || relLabel || "Family Member";
  const finalName = toDisplayName(chosenRawName);

  // Build deduplicated aliases (relationship label, surname/given name tokens >= 3 chars, extracted title)
  const aliasSet = new Map<string, string>();
  const addAlias = (val?: string | null) => {
    const clean = (val || "").replace(/\s+/g, " ").trim();
    if (!clean || clean.length < 2) return;
    const low = clean.toLowerCase();
    if (low === finalName.toLowerCase()) return;
    if (!aliasSet.has(low)) aliasSet.set(low, clean);
  };

  if (relLabel) addAlias(relLabel);
  if (validExtractedTitle) addAlias(validExtractedTitle);
  if (nameCandidate) addAlias(nameCandidate);
  for (const part of finalName.split(/\s+/)) {
    if (part.length >= 4) addAlias(part);
  }

  return {
    name: finalName,
    relationship,
    upiVpa: rawVpa,
    phone: rawPhone,
    aliases: Array.from(aliasSet.values()),
    cleanedAmountText,
  };
}

/**
 * Deterministically attributes a family expense row to a specific FamilyMember.
 * 1. If `family_member:<uuid>` tag is present, matches strictly by UUID (zero same-name collisions).
 * 2. Next, checks UPI VPA / 10-digit phone in `notes` / `title` (handles untagged statement imports).
 * 3. Otherwise (legacy untagged rows), uses word-boundary matching against name/aliases and
 *    disambiguates duplicate names via relationship note when possible.
 */
export function doesExpenseMatchFamilyMember(
  expense: FamilyExpenseLike,
  member: FamilyMemberMatcherInput,
  allMembers: FamilyMemberMatcherInput[] = []
): boolean {
  const taggedMemberId = extractFamilyMemberIdFromTags(expense.tags);
  if (taggedMemberId) {
    return taggedMemberId === member.id;
  }

  const title = (expense.title || "").toLowerCase();
  const notes = (expense.notes || "").toLowerCase();
  const combined = `${title} ${notes}`.trim();
  const txVpa = extractUpiVpa(combined);

  // Check exact UPI VPA or 10-digit phone in narration/notes for untagged imported rows
  if (txVpa) {
    const memberVpas = parseUpiVpaList(member.upi_vpa);
    if (memberVpas.includes(txVpa)) {
      if (allMembers.length <= 1) return true;
      const vpaHits = allMembers.filter((m) => parseUpiVpaList(m.upi_vpa).includes(txVpa));
      if (vpaHits.length === 1) return true;
      if (vpaHits.length > 1) return false;
    }
    // If another member in the family explicitly owns txVpa, do not assign to this member
    if (allMembers.some((m) => m.id !== member.id && parseUpiVpaList(m.upi_vpa).includes(txVpa))) {
      return false;
    }
  }

  const phone10 = normalizePhone10(member.phone);
  if (phone10) {
    const phoneRe = new RegExp(`(?<!\\d)(?:91)?${escapeRegExp(phone10)}(?!\\d)`);
    if (phoneRe.test(combined)) {
      if (allMembers.length <= 1) return true;
      const phoneHits = allMembers.filter((m) => {
        const p = normalizePhone10(m.phone);
        return Boolean(p && new RegExp(`(?<!\\d)(?:91)?${escapeRegExp(p)}(?!\\d)`).test(combined));
      });
      if (phoneHits.length === 1) return true;
      if (phoneHits.length > 1) return false;
    }
  }

  // VPA mismatch guard for untagged rows
  const memberVpas = parseUpiVpaList(member.upi_vpa);
  if (txVpa && memberVpas.length > 0 && !memberVpas.includes(txVpa)) {
    return false;
  }

  const aliases = extractMemberAliases(member);
  const matchesThis = aliases.some((a) => {
    const low = a.toLowerCase();
    return matchesWordBoundary(title, low) || matchesWordBoundary(notes, low);
  });
  if (!matchesThis) return false;

  if (allMembers.length > 1) {
    const matchingMembers = allMembers.filter((other) => {
      const otherAliases = extractMemberAliases(other);
      return otherAliases.some((a) => {
        const low = a.toLowerCase();
        return matchesWordBoundary(title, low) || matchesWordBoundary(notes, low);
      });
    });

    if (matchingMembers.length > 1) {
      const relLow = (member.relationship || "").trim().toLowerCase();
      if (relLow && notes.includes(`(${relLow})`)) {
        const relMatches = matchingMembers.filter((m) => {
          const r = (m.relationship || "").trim().toLowerCase();
          return r && notes.includes(`(${r})`);
        });
        return relMatches.length === 1 && relMatches[0].id === member.id;
      }
      // Ambiguous legacy row across multiple same-name members: do not double-count
      return false;
    }
  }

  return true;
}
