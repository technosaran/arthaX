import { describe, it, expect } from "vitest";
import {
  extractMultimodalFeatures,
  MultimodalTransactionClassifier,
} from "@/utils/multimodalClassifier";
import {
  retrieveFinancialRagContext,
  retrieveFinancialRagHybridAsync,
} from "@/utils/financialRag";
import { callPythonAfceAsgi } from "./helpers/pythonAfceTestBridge";

describe("Multimodal Online ML Transaction Classifier", () => {
  it("extracts text, amount tier, calendar window, and payment rail features", () => {
    const feats = extractMultimodalFeatures("UPI/DR/RAJU LANDLORD/rent", {
      amount: 18000,
      date: "2026-12-03",
      rawInput: "UPI/DR/RAJU LANDLORD/rent",
    });

    expect(feats).toContain("amt:high_gt15k");
    expect(feats).toContain("amt:round_500");
    expect(feats).toContain("cal:early_month_1_10");
    expect(feats).toContain("ch:upi");
  });

  it("classifies unseen Indian merchants from seed priors and safely abstains on noise", () => {
    const clf = new MultimodalTransactionClassifier();

    const pharmacy = clf.predict("APOLLOPHARMACY RETAIL CHENNAI", {
      amount: 640,
      date: "2026-12-08",
    });
    expect(pharmacy?.category).toBe("Health & Medical");
    expect(pharmacy?.confidence).toBeGreaterThan(0.68);

    const utility = clf.predict("BESCOM ELECTRICITY BILL ONLINE", {
      amount: 1900,
      date: "2026-12-10",
    });
    expect(utility?.category).toBe("Utilities & Bills");

    const noise = clf.predict("QX9 Z81", { amount: 100 });
    expect(noise).toBeNull();
  });

  it("adapts online to per-user labeled corrections (user_calibrated_ml)", () => {
    const clf = new MultimodalTransactionClassifier([
      {
        title: "Suresh Sharma Landlord",
        narration: "UPI/SURESH SHARMA HOUSE RENT",
        amount: 18000,
        date: "2026-10-03",
        category: "Housing & Rent",
      },
      {
        title: "Suresh Sharma",
        narration: "UPI/SURESH SHARMA RENT",
        amount: 18000,
        date: "2026-11-04",
        category: "Housing & Rent",
      },
    ]);

    const pred = clf.predict("UPI TO SURESH SHARMA", {
      amount: 18000,
      date: "2026-12-03",
    });
    expect(pred?.category).toBe("Housing & Rent");
    expect(pred?.source).toBe("user_calibrated_ml");
  });
});

describe("Hybrid Synonym + Dense RAG Retrieval", () => {
  it("expands financial synonyms like ELSS and rainy-day emergency buffer", async () => {
    const elss = retrieveFinancialRagContext("How much ELSS deduction can I claim under old regime?");
    expect(elss.chunks.some((c) => c.id === "tax-new-vs-old-regime")).toBe(true);

    const runway = await retrieveFinancialRagHybridAsync("How big should my rainy day reserve buffer be?");
    expect(runway.chunks.some((c) => c.id === "wealth-emergency-runway")).toBe(true);
  });
});

describe("Python AFCE Holt Forecast & Per-Merchant Anomaly Baseline", () => {
  it("computes Holt double exponential smoothing projection alongside EWMA via Python AFCE", async () => {
    const res = await callPythonAfceAsgi<{
      holt_projected_burn: number;
      burn_trend: string;
    }>("/api/py/forecast/runway", {
      liquid_cash: 300000,
      monthly_expenses: [20000, 25000, 30000, 35000],
      monthly_income: [70000, 70000, 70000, 70000],
    });

    expect(res.holt_projected_burn).toBeGreaterThan(35000);
    expect(res.burn_trend).toBe("increasing_burn");
  });

  it("flags per-merchant spikes even when overall category contains legitimate high spends via Python AFCE", async () => {
    const res = await callPythonAfceAsgi<{
      items: Array<{ id: string; anomaly_type: string; anomaly_reason?: string }>;
    }>("/api/py/analytics/anomalies", {
      transactions: [
        // Legitimate high category spends inflate category median/IQR so category fence alone misses ₹1,950
        { id: "d1", title: "Fine Dine Bistro", category: "Food & Dining", amount: 2800, date: "2026-12-01" },
        { id: "d2", title: "Hotel Buffet", category: "Food & Dining", amount: 3200, date: "2026-12-02" },
        { id: "d3", title: "Family Dinner", category: "Food & Dining", amount: 2900, date: "2026-12-03" },
        { id: "d4", title: "Team Lunch", category: "Food & Dining", amount: 2600, date: "2026-12-04" },
        // Normal low merchant baseline (~220) with a sudden 1950 spike
        { id: "m1", title: "Chai Point", category: "Food & Dining", amount: 210, date: "2026-12-05" },
        { id: "m2", title: "Chai Point", category: "Food & Dining", amount: 220, date: "2026-12-06" },
        { id: "m3", title: "Chai Point", category: "Food & Dining", amount: 230, date: "2026-12-07" },
        { id: "m4", title: "Chai Point", category: "Food & Dining", amount: 220, date: "2026-12-08" },
        { id: "m_spike", title: "Chai Point", category: "Food & Dining", amount: 1950, date: "2026-12-09" },
      ],
    });

    const spike = res.items.find((i) => i.id === "m_spike");
    expect(spike).toBeDefined();
    expect(spike?.anomaly_type).toBe("merchant_spike");
    expect(String(spike?.anomaly_reason || "")).toContain("Chai Point");
  });

  it("abstains on P2P personal names and classifies monthly subscriptions accurately", () => {
    const clf = new MultimodalTransactionClassifier();

    expect(
      clf.predict("UPI/412345678901/ANKIT VERMA/ankit@oksbi", {
        amount: 500,
        date: "2026-12-05",
      })
    ).toBeNull();
    expect(
      clf.predict("UPI/412345678901/RAHUL SHARMA/rahul@okicici", {
        amount: 500,
        date: "2026-12-05",
      })
    ).toBeNull();

    const netflix = clf.predict("NETFLIX MONTHLY PLAN", {
      amount: 649,
      date: "2026-12-05",
    });
    expect(netflix?.category).toBe("Entertainment & OTT");

    const concat = clf.predict("APOLLOPHARMACY RETAIL CHENNAI", {
      amount: 640,
      date: "2026-12-08",
    });
    expect(concat?.category).toBe("Health & Medical");
    expect(concat?.needs_user_confirmation).toBe(true);
  });
});
