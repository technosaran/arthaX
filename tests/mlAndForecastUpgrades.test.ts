import { describe, it, expect } from "vitest";
import {
  MultimodalTransactionClassifier,
  extractMultimodalFeatures,
  normalizeMerchantText,
} from "@/utils/multimodalClassifier";
import {
  retrieveFinancialRagContext,
  retrieveFinancialRagHybridAsync,
} from "@/utils/financialRag";

describe("Upgraded Multimodal Classifier (Subwords, Cosine+NB Hybrid, Margin & Entropy)", () => {
  it("normalizes merchant narrations by stripping UPI/IMPS/NEFT, VPA suffixes, and numeric refs", () => {
    const cleaned = normalizeMerchantText(
      "UPI/P2M/918273645511/SARAVANA BHAVAN/paytmqr998@ptybl/SBIN0001234"
    );
    expect(cleaned).toContain("saravana");
    expect(cleaned).toContain("bhavan");
    expect(cleaned).not.toContain("ptybl");
    expect(cleaned).not.toContain("918273645511");
    expect(cleaned).not.toContain("sbin0001234");
  });

  it("extracts 3-5 char subword features and returns margin_top2, entropy, and needs_user_confirmation", () => {
    const feats = extractMultimodalFeatures("APOLLOPHARMACY CHENNAI", { amount: 640 });
    expect(feats.some((f) => f.startsWith("c3:"))).toBe(true);
    expect(feats.some((f) => f.startsWith("c4:"))).toBe(true);
    expect(feats.some((f) => f.startsWith("c5:"))).toBe(true);

    const clf = new MultimodalTransactionClassifier();
    const pred = clf.predict("APOLLOPHARMACY RETAIL CHENNAI", {
      amount: 640,
      date: "2026-12-08",
    });
    expect(pred).not.toBeNull();
    expect(pred?.category).toBe("Health & Medical");
    expect(pred?.margin_top2).toBe(pred?.margin);
    expect(pred?.entropy).toBeGreaterThanOrEqual(0);
    expect(pred?.entropy).toBeLessThanOrEqual(1);
    expect(typeof pred?.needs_user_confirmation).toBe("boolean");
  });

  it("abstains on gibberish / insufficient evidence", () => {
    const clf = new MultimodalTransactionClassifier();
    expect(clf.predict("QX9 Z81", { amount: 100 })).toBeNull();
  });
});

describe("Upgraded Financial RAG (BM25 + RRF + New Strategy Chunks)", () => {
  it("retrieves Debt Avalanche vs Snowball, F&O Audit & Greeks, Glide-Path Step-Up SIP, and Advance Tax 234C", async () => {
    const debt = retrieveFinancialRagContext("Should I use debt avalanche or snowball for credit card APR?");
    expect(debt.chunks.some((c) => c.id === "wealth-debt-avalanche-snowball")).toBe(true);

    const fno = retrieveFinancialRagContext("How does F&O tax audit 44AB turnover and option Greeks theta work?");
    expect(fno.chunks.some((c) => c.id === "tax-fno-audit-greeks")).toBe(true);

    const goal = retrieveFinancialRagContext("How does a goal glidepath and step-up SIP protect my target corpus?");
    expect(goal.chunks.some((c) => c.id === "wealth-goal-glidepath-stepup-sip")).toBe(true);

    const advTax = await retrieveFinancialRagHybridAsync(
      "What are the Section 234C quarterly advance tax deadlines for June September December March?"
    );
    expect(advTax.chunks.some((c) => c.id === "tax-advance-tax-234c")).toBe(true);
  });
});
