import { describe, expect, it } from "vitest";
import {
  buildFamilyMemberTag,
  doesExpenseMatchFamilyMember,
  extractUpiVpa,
  matchFamilyMemberForTransfer,
  parseAddToFamilyIntent,
  resolveFamilyExpenseAttribution,
  type FamilyMemberMatcherInput,
} from "../src/utils/familyMatcher";

describe("Family Transfer Matching & Same-Name Disambiguation", () => {
  const members: FamilyMemberMatcherInput[] = [
    {
      id: "uuid-rahul-bro",
      name: "Rahul",
      relationship: "Sibling",
      upi_vpa: "rahul.bro@okaxis, rahul-1@ybl",
      phone: "+91 98765 43210",
      aliases: ["Rahul Kumar"],
    },
    {
      id: "uuid-rahul-cousin",
      name: "Rahul",
      relationship: "Relative",
      upi_vpa: "rahul.cousin@okicici",
      phone: "9123456789",
    },
    {
      id: "uuid-ram",
      name: "Ram",
      relationship: "Parent",
    },
  ];

  it("extracts hyphenated VPAs from slash-delimited UPI narrations", () => {
    expect(extractUpiVpa("UPI/P2P/631982736122/RAHUL/rahul-1@ybl/Support")).toBe("rahul-1@ybl");
  });

  it("disambiguates two family members with the same name using exact UPI VPA or phone", () => {
    const matchCousin = matchFamilyMemberForTransfer({
      members,
      narration: "UPI/P2P/123456789012/Rahul/rahul.cousin@okicici/Allowance",
      counterpartyName: "Rahul",
    });
    expect(matchCousin?.member.id).toBe("uuid-rahul-cousin");
    expect(matchCousin?.method).toBe("UPI_VPA");

    const matchBroByPhone = matchFamilyMemberForTransfer({
      members,
      narration: "Paid 2000 to 9876543210@paytm via HDFC",
    });
    expect(matchBroByPhone?.member.id).toBe("uuid-rahul-bro");
    expect(matchBroByPhone?.method).toBe("PHONE_VPA");
  });

  it("rejects same-name stranger when transaction has a non-matching UPI VPA", () => {
    const strangerMatch = matchFamilyMemberForTransfer({
      members,
      narration: "UPI/P2P/123456789012/Rahul Sharma/rahul.colleague@okhdfcbank/Lunch split",
      counterpartyName: "Rahul Sharma",
    });
    expect(strangerMatch).toBeNull();
  });

  it("rejects ambiguous name-only match when multiple family members share that name", () => {
    const ambiguous = matchFamilyMemberForTransfer({
      members,
      narration: "Paid 1000 to Rahul",
      counterpartyName: "Rahul",
    });
    expect(ambiguous).toBeNull();
  });

  it("rejects P2M merchant or medical store narrations matching a family member name", () => {
    const p2m = matchFamilyMemberForTransfer({
      members,
      narration: "UPI/P2M/631982736199/SRI RAM MEDICALS/sriram@ybl/MEDS",
      counterpartyName: "SRI RAM MEDICALS",
    });
    expect(p2m).toBeNull();
  });

  it("attributes tagged family expenses strictly by family_member:<uuid> without same-name collision", () => {
    const exp = {
      title: "Money sent to Rahul",
      notes: "Statement import: UPI/P2P/123456789012/RAHUL/rahul.cousin@okicici",
      tags: ["family", "family_support", buildFamilyMemberTag("uuid-rahul-cousin")],
    };

    expect(doesExpenseMatchFamilyMember(exp, members[0], members)).toBe(false);
    expect(doesExpenseMatchFamilyMember(exp, members[1], members)).toBe(true);
  });

  it("does not match word substring 'Ram' against 'Ramesh' and disambiguates legacy rows by relationship", () => {
    const rameshExp = {
      title: "Money sent to Ramesh",
      notes: "UPI payment to Ramesh",
      tags: ["family"],
    };
    expect(doesExpenseMatchFamilyMember(rameshExp, members[2], members)).toBe(false);

    const legacySiblingExp = {
      title: "Money sent to Rahul",
      notes: "Family support transfer to Rahul (Sibling)",
      tags: ["family", "transfer"],
    };
    expect(doesExpenseMatchFamilyMember(legacySiblingExp, members[0], members)).toBe(true);
    expect(doesExpenseMatchFamilyMember(legacySiblingExp, members[1], members)).toBe(false);
  });

  it("auto-promotes matching manual/receipt/API expenses into Family & Child Care with deterministic tags", () => {
    const matched = resolveFamilyExpenseAttribution({
      members,
      title: "UPI to rahul.bro@okaxis",
      category: "Other & Contingency",
      notes: "🧾 Receipt Photo Scan",
      tags: ["telegram", "receipt", "photo"],
    });

    expect(matched.matchedMember?.id).toBe("uuid-rahul-bro");
    expect(matched.title).toBe("Money sent to Rahul");
    expect(matched.category).toBe("Family & Child Care");
    expect(matched.tags).toEqual(
      expect.arrayContaining(["telegram", "receipt", "photo", "family", "family_support", "family_member:uuid-rahul-bro"])
    );

    const unmatched = resolveFamilyExpenseAttribution({
      members,
      title: "Swiggy Order",
      category: "Food & Dining",
      notes: "Lunch",
      tags: ["telegram"],
    });
    expect(unmatched.matchedMember).toBeNull();
    expect(unmatched.title).toBe("Swiggy Order");
    expect(unmatched.category).toBe("Food & Dining");
    expect(unmatched.tags).toEqual(["telegram"]);
  });

  it("parses explicit add-to-family Telegram prompts without auto-creating on normal transfers", () => {
    // 1. Screenshot caption "this is my mom add to family" with Gemini-extracted recipient "R VALLINAYAKI"
    const fromPhoto = parseAddToFamilyIntent({
      text: "this is my mom add to family",
      extractedTitle: "R VALLINAYAKI",
      extractedVpa: "••••home@okhdfcbank",
    });
    expect(fromPhoto).not.toBeNull();
    expect(fromPhoto?.name).toBe("R Vallinayaki");
    expect(fromPhoto?.relationship).toBe("Parent");
    expect(fromPhoto?.upiVpa).toBeNull(); // Masked VPA is safely ignored
    expect(fromPhoto?.aliases).toEqual(expect.arrayContaining(["Mom", "Vallinayaki"]));

    // 2. Explicit text command with phone, VPA, and amount
    const fromText = parseAddToFamilyIntent({
      text: "sent 1500 to mom R Vallinayaki 9876541044 r.valli@okhdfcbank add to family",
    });
    expect(fromText).not.toBeNull();
    expect(fromText?.name).toBe("R Vallinayaki");
    expect(fromText?.relationship).toBe("Parent");
    expect(fromText?.phone).toBe("9876541044");
    expect(fromText?.upiVpa).toBe("r.valli@okhdfcbank");
    expect(fromText?.cleanedAmountText).not.toContain("9876541044");
    expect(fromText?.cleanedAmountText).toContain("1500");

    // 3. Normal transfer message MUST NOT trigger card creation
    expect(parseAddToFamilyIntent({ text: "sent 1500 to mom" })).toBeNull();
    expect(parseAddToFamilyIntent({ text: "paid 500 to Swiggy" })).toBeNull();
  });

  it("matches both Indian Bank full VPA and SBI truncated counterparty narrations for the same member", () => {
    const momList: FamilyMemberMatcherInput[] = [
      {
        id: "uuid-mom",
        name: "R Vallinayaki",
        relationship: "Parent",
        upi_vpa: "technosaran.home@okhdfcbank",
        aliases: ["Mom", "R Valli", "Vallinayaki"],
      },
    ];

    const indianBankMatch = matchFamilyMemberForTransfer({
      members: momList,
      narration:
        "SBIN0014619/R VALLINAYAKI,XXXXX81044/TECHNOSARAN.HOME@OKHDFCBANK,UPI/63180571533 3/UPI, UPI DR",
      vpa: "technosaran.home@okhdfcbank",
      counterpartyName: "3",
    });
    expect(indianBankMatch?.member.id).toBe("uuid-mom");
    expect(indianBankMatch?.method).toBe("UPI_VPA");

    const sbiTruncatedMatch = matchFamilyMemberForTransfer({
      members: momList,
      narration: "WDL TFR UPI/DR/633258835498/R VALLI/SBIN/technosara/UPI 0097695162091",
      vpa: null,
      counterpartyName: "R Valli",
    });
    expect(sbiTruncatedMatch?.member.id).toBe("uuid-mom");
    expect(sbiTruncatedMatch?.method).toBe("COUNTERPARTY_EXACT");
  });
});
