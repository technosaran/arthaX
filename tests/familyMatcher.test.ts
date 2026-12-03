import { describe, expect, it } from "vitest";
import {
  buildFamilyMemberTag,
  doesExpenseMatchFamilyMember,
  extractUpiVpa,
  matchFamilyMemberForTransfer,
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
});
