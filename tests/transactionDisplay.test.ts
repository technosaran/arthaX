import { describe, it, expect } from "vitest";
import { formatTransactionDisplay } from "@/utils/transactionDisplay";

describe("Transaction Row Display Formatting", () => {
  it("extracts clean counterparty and subtitle from noisy Indian Bank UPI narrations", () => {
    const res = formatTransactionDisplay({
      title: "Via Navi , Cr",
      notes: "Bank statement import: SBIN0011942/ALBERT JOHN/albert@ybl/Via Navi , Cr",
      category: "Other Inflow",
      frequency: "Monthly",
      tags: ["statement_import", "verified"],
      direction: "CREDIT",
    });

    expect(res.displayTitle).toBe("Albert John");
    expect(res.displaySubtitle).toContain("UPI");
    expect(res.displaySubtitle).toContain("Via Navi");
    expect(res.displaySubtitle).not.toContain("Bank statement import:");
    expect(res.visibleTags).toEqual([]);
    expect(res.displayFrequency).toBeNull();
  });

  it("replaces literal ', CR' titles using narration counterparty", () => {
    const res = formatTransactionDisplay({
      title: ", CR",
      notes: "Bank statement import: SBIN0014619/R SARAN/9876543210, CR",
      category: "Other Inflow",
      frequency: "Monthly",
      tags: ["statement_import", "verified"],
      direction: "CREDIT",
    });

    expect(res.displayTitle).toBe("R Saran");
    expect(res.displaySubtitle).toContain("SBIN0014619");
    expect(res.displaySubtitle).not.toContain(", CR");
  });

  it("formats raw CDM cash deposit narrations cleanly", () => {
    const res = formatTransactionDisplay({
      title: "CSH DEP (CDM) SELF SBI S5NL01",
      notes: "Bank statement import: CSH DEP (CDM) SELF SBI S5NL01",
      category: "Other Inflow",
      frequency: "Monthly",
      tags: ["statement_import", "verified"],
      direction: "CREDIT",
    });

    expect(res.displayTitle).toBe("Cash Deposit (SBI CDM)");
    expect(res.displaySubtitle).toContain("Self");
  });

  it("preserves Salary monthly frequency and user-authored notes/tags", () => {
    const res = formatTransactionDisplay({
      title: "ACME Payroll",
      notes: "November Salary",
      category: "Salary",
      frequency: "Monthly",
      tags: ["statement_import", "verified", "work"],
      direction: "CREDIT",
    });

    expect(res.displayTitle).toBe("ACME Payroll");
    expect(res.displaySubtitle).toBe("November Salary");
    expect(res.displayFrequency).toBe("Monthly");
    expect(res.visibleTags).toEqual(["work"]);
  });

  it("cleans WDL TFR UPI debits and VPA-only IFSC transfers on Expenses", () => {
    const wdlRes = formatTransactionDisplay({
      title: "WDL TFR UPI/DR/634000482872/ZOMATO/ICIC/zomato@icici/UPI",
      notes: "Bank statement import: WDL TFR UPI/DR/634000482872/ZOMATO/ICIC/zomato@icici/UPI",
      category: "Other & Contingency",
      tags: ["statement_import", "verified"],
      direction: "DEBIT",
    });

    expect(wdlRes.displayTitle).toBe("Zomato");
    expect(wdlRes.displaySubtitle).toContain("UPI");
    expect(wdlRes.displaySubtitle).toContain("••482872");
    expect(wdlRes.visibleTags).toEqual([]);

    const vpaOnlyRes = formatTransactionDisplay({
      title: "SBIN0014619/IAMSARAN.AI@OKAXIS",
      notes: "Bank statement import: SBIN0014619/IAMSARAN.AI@OKAXIS",
      category: "Other & Contingency",
      tags: ["statement_import", "verified"],
      direction: "DEBIT",
    });

    expect(vpaOnlyRes.displayTitle).toBe("Iamsaran Ai");
    expect(vpaOnlyRes.displaySubtitle).toContain("UPI");
    expect(vpaOnlyRes.displaySubtitle).toContain("SBIN0014619");
  });

  it("formats SBI POS debit card hospital alert & truncated merchant titles cleanly", () => {
    const posRes = formatTransactionDisplay({
      title: "M S SRI SAKTHI AMMA HEA",
      notes: "Gmail alert import: POS/634513793001/M S SRI SAKTHI AMMA HEA/VELLORE",
      category: "Health & Medical",
      tags: ["gmail_alert", "debit_card"],
      direction: "DEBIT",
    });

    expect(posRes.displayTitle).toBe("Sri Sakthi Amma Health");
    expect(posRes.displaySubtitle).toContain("Card (POS)");
    expect(posRes.displaySubtitle).toContain("••793001");
    expect(posRes.visibleTags).toEqual(["debit_card"]);

    const healedAtmPosRes = formatTransactionDisplay({
      title: "ATM Withdrawal",
      notes: "Bank statement import: WDL TFR ATM POS 634509070001 M S SRI SAKTHI AMMA HEA",
      category: "Other & Contingency",
      tags: ["statement_import"],
      direction: "DEBIT",
    });

    expect(healedAtmPosRes.displayTitle).toBe("Sri Sakthi Amma Health");
    expect(healedAtmPosRes.displaySubtitle).toContain("Card (POS)");
    expect(healedAtmPosRes.displaySubtitle).toContain("••070001");
  });

  it("avoids duplicating 'Inflow' in fallback subtitles for 'Other Inflow'", () => {
    const res = formatTransactionDisplay({
      title: "Bank Credit",
      notes: "Bank statement import: Bank Credit",
      category: "Other Inflow",
      tags: ["statement_import"],
      direction: "CREDIT",
    });

    expect(res.displaySubtitle).toBe("Other Inflow");
  });
});
