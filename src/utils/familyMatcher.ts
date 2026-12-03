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
