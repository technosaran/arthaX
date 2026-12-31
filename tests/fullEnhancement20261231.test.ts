import { describe, it, expect, vi, beforeEach } from "vitest";
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { NextRequest } from "next/server";
import type { User } from "@supabase/supabase-js";
import { validateXlsxArchiveBuffer, validateUploadedStatementFile } from "@/lib/backend/uploadValidation";
import { convertForexAmount, type ForexQuote } from "@/utils/forexCalculations";

function buildZipBuffer(
  entries: Array<{ name: string; content: Buffer; declaredUncompressedSize?: number }>
): Buffer {
  const localParts: Buffer[] = [];
  const cdParts: Buffer[] = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, "utf8");
    const compressed = zlib.deflateRawSync(entry.content);
    const uncompSize = entry.declaredUncompressedSize ?? entry.content.length;

    const local = Buffer.alloc(30 + nameBuf.length);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0, 6);
    local.writeUInt16LE(8, 8);
    local.writeUInt16LE(0, 10);
    local.writeUInt16LE(0, 12);
    local.writeUInt32LE(0, 14);
    local.writeUInt32LE(compressed.length, 18);
    local.writeUInt32LE(uncompSize, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);
    nameBuf.copy(local, 30);

    const cd = Buffer.alloc(46 + nameBuf.length);
    cd.writeUInt32LE(0x02014b50, 0);
    cd.writeUInt16LE(20, 4);
    cd.writeUInt16LE(20, 6);
    cd.writeUInt16LE(0, 8);
    cd.writeUInt16LE(8, 10);
    cd.writeUInt16LE(0, 12);
    cd.writeUInt16LE(0, 14);
    cd.writeUInt32LE(0, 16);
    cd.writeUInt32LE(compressed.length, 20);
    cd.writeUInt32LE(uncompSize, 24);
    cd.writeUInt16LE(nameBuf.length, 28);
    cd.writeUInt16LE(0, 30);
    cd.writeUInt16LE(0, 32);
    cd.writeUInt16LE(0, 34);
    cd.writeUInt16LE(0, 36);
    cd.writeUInt32LE(0, 38);
    cd.writeUInt32LE(offset, 42);
    nameBuf.copy(cd, 46);

    localParts.push(local, compressed);
    cdParts.push(cd);
    offset += local.length + compressed.length;
  }

  const cdBuf = Buffer.concat(cdParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cdBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, cdBuf, eocd]);
}

describe("2026-12-31 Full-Stack Enhancements", () => {
  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
  });

  it("enforces OOXML structure, zip-slip, zip-bomb, and XXE validation on XLSX uploads", async () => {
    const validZip = buildZipBuffer([
      { name: "[Content_Types].xml", content: Buffer.from("<Types></Types>", "utf8") },
      { name: "xl/workbook.xml", content: Buffer.from("<workbook/>", "utf8") },
    ]);
    expect(validateXlsxArchiveBuffer(validZip)).toEqual({ ok: true });

    const validFile = new File([new Uint8Array(validZip)], "statement.xlsx", {
      type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    });
    const fileResult = await validateUploadedStatementFile(validFile, { allowXlsx: true });
    expect(fileResult.ok).toBe(true);

    const missingStructure = buildZipBuffer([
      { name: "random.txt", content: Buffer.from("hello", "utf8") },
    ]);
    expect(validateXlsxArchiveBuffer(missingStructure).ok).toBe(false);

    const zipSlip = buildZipBuffer([
      { name: "[Content_Types].xml", content: Buffer.from("<Types/>", "utf8") },
      { name: "../evil.xml", content: Buffer.from("<evil/>", "utf8") },
    ]);
    expect(validateXlsxArchiveBuffer(zipSlip).ok).toBe(false);

    const zipBomb = buildZipBuffer([
      { name: "[Content_Types].xml", content: Buffer.from("<Types/>", "utf8") },
      {
        name: "xl/sheet1.xml",
        content: Buffer.from("<sheetData/>", "utf8"),
        declaredUncompressedSize: 25 * 1024 * 1024,
      },
    ]);
    expect(validateXlsxArchiveBuffer(zipBomb).ok).toBe(false);

    const xxeZip = buildZipBuffer([
      { name: "[Content_Types].xml", content: Buffer.from("<Types/>", "utf8") },
      {
        name: "xl/sharedStrings.xml",
        content: Buffer.from('<!DOCTYPE foo [<!ENTITY xxe SYSTEM "file:///etc/passwd">]><sst/>', "utf8"),
      },
    ]);
    const xxeRes = validateXlsxArchiveBuffer(xxeZip);
    expect(xxeRes.ok).toBe(false);
    if (!xxeRes.ok) {
      expect(xxeRes.error).toMatch(/DOCTYPE|ENTITY/i);
    }
  });

  it("converts FX amounts across direct, inverse, and USD-triangulated crosses", () => {
    const quotes: Record<string, ForexQuote> = {
      "USD/INR": {
        pair: "USD/INR",
        baseCurrency: "USD",
        quoteCurrency: "INR",
        rate: 85.0,
        previousClose: 84.5,
        change: 0.5,
        changePercent: 0.59,
        lastUpdated: "2026-12-31T10:00:00.000Z",
      },
      "EUR/USD": {
        pair: "EUR/USD",
        baseCurrency: "EUR",
        quoteCurrency: "USD",
        rate: 1.1,
        previousClose: 1.09,
        change: 0.01,
        changePercent: 0.92,
        lastUpdated: "2026-12-31T10:00:00.000Z",
      },
    };

    expect(convertForexAmount(100, "USD", "USD", quotes)).toEqual({ converted: 100, effectiveRate: 1 });
    expect(convertForexAmount(100, "USD", "INR", quotes)).toEqual({ converted: 8500, effectiveRate: 85 });
    expect(convertForexAmount(8500, "INR", "USD", quotes)?.converted).toBe(100);
    expect(convertForexAmount(100, "EUR", "INR", quotes)?.converted).toBe(9350);
    expect(convertForexAmount(100, "CHF", "INR", quotes)).toBeNull();
  });

  it("emits mirror double-entry ledger journals from secondary family and statement purge paths", async () => {
    const userId = "11111111-1111-4111-8111-111111111111";
    const memberId = "22222222-2222-4222-8222-222222222222";
    const stmtId = "33333333-3333-4333-8333-333333333333";
    const expId = "44444444-4444-4444-8444-444444444444";
    const incId = "55555555-5555-4555-8555-555555555555";

    const postExpenseJournalMock = vi.fn().mockResolvedValue({ posted: true, journalId: "j-exp" });
    const postReversalMock = vi.fn().mockResolvedValue({ posted: true, journalId: "j-rev" });

    vi.doMock("@/utils/auth", () => ({
      getAuthenticatedUser: vi.fn().mockResolvedValue({
        user: { id: userId } as User,
        userId,
        error: null,
      }),
    }));
    vi.doMock("@/utils/rateLimit", () => ({
      rateLimit: vi.fn().mockResolvedValue({ success: true, backend: "memory" }),
      checkAndSetIdempotency: vi.fn().mockResolvedValue(true),
      checkAndSetIdempotencyStrict: vi.fn().mockResolvedValue("acquired"),
    }));
    vi.doMock("@/lib/backend/cacheInvalidation", () => ({
      invalidateUserCaches: vi.fn().mockResolvedValue(undefined),
    }));
    vi.doMock("@/lib/backend/familySpending", () => ({
      syncFamilyMemberCurrentSpending: vi.fn().mockResolvedValue({ ok: true, totals: { [memberId]: 1500 }, month: "2026-12" }),
    }));
    vi.doMock("@/lib/backend/ledgerJournal", () => ({
      postExpenseJournal: postExpenseJournalMock,
      postIncomeJournal: vi.fn().mockResolvedValue({ posted: true }),
      postTransferJournal: vi.fn().mockResolvedValue({ posted: true }),
      postReversalJournalForSource: postReversalMock,
    }));
    vi.doMock("@/utils/supabase/admin", () => ({
      supabaseAdmin: {
        from: vi.fn((table: string) => {
          if (table === "family_members") {
            return {
              select: vi.fn(() => ({
                eq: vi.fn(() => ({
                  eq: vi.fn(() => ({
                    maybeSingle: vi.fn().mockResolvedValue({
                      data: { id: memberId, name: "Mom", relationship: "Mother", current_spending: 0 },
                      error: null,
                    }),
                  })),
                })),
              })),
            };
          }
          if (table === "bank_statements") {
            return {
              select: vi.fn(() => ({
                eq: vi.fn(() => ({
                  eq: vi.fn(() => ({
                    maybeSingle: vi.fn().mockResolvedValue({
                      data: { id: stmtId, file_name: "hdfc.pdf", account_id: null },
                      error: null,
                    }),
                  })),
                })),
              })),
            };
          }
          if (table === "expenses") {
            return {
              select: vi.fn(() => ({
                eq: vi.fn(() => ({
                  eq: vi.fn(() => ({
                    limit: vi.fn().mockResolvedValue({ data: [{ id: expId }], error: null }),
                  })),
                })),
              })),
            };
          }
          if (table === "income") {
            return {
              select: vi.fn(() => ({
                eq: vi.fn(() => ({
                  eq: vi.fn(() => ({
                    limit: vi.fn().mockResolvedValue({ data: [{ id: incId }], error: null }),
                  })),
                })),
              })),
            };
          }
          return {};
        }),
        rpc: vi.fn(async (fn: string) => {
          if (fn === "fn_record_expense_atomic") {
            return { data: { expense_id: expId }, error: null };
          }
          if (fn === "fn_delete_bank_statement_atomic") {
            return { data: { purged_expenses: 1, purged_income: 1, purged_canonical: 2 }, error: null };
          }
          return { data: null, error: null };
        }),
      },
    }));

    const { POST: familyPost } = await import("@/app/api/v1/family/route");
    const famRes = await familyPost(
      new NextRequest("https://arthax.vercel.app/api/v1/family", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          origin: "https://arthax.vercel.app",
        },
        body: JSON.stringify({
          action: "log_transfer",
          member_id: memberId,
          amount: 1500,
          transfer_date: "2026-12-31",
        }),
      })
    );
    expect(famRes.status).toBe(201);
    expect(postExpenseJournalMock).toHaveBeenCalledWith(
      expect.objectContaining({
        userId,
        expenseId: expId,
        amount: 1500,
        category: "Family & Child Care",
      })
    );

    const { DELETE: stmtDelete } = await import("@/app/api/v1/statements/route");
    const stmtRes = await stmtDelete(
      new NextRequest(`https://arthax.vercel.app/api/v1/statements?id=${stmtId}&purge_transactions=true`, {
        method: "DELETE",
        headers: { origin: "https://arthax.vercel.app" },
      })
    );
    expect(stmtRes.status).toBe(200);
    expect(postReversalMock).toHaveBeenCalledTimes(2);
    expect(postReversalMock).toHaveBeenCalledWith(
      expect.objectContaining({ userId, sourceTable: "expenses", sourceId: expId })
    );
    expect(postReversalMock).toHaveBeenCalledWith(
      expect.objectContaining({ userId, sourceTable: "income", sourceId: incId })
    );
  });

  it("wires enhanced Forex Desk converter/ticker/toggle, Dashboard accessibility, Intelligence tablist, and Telegram ledger parity", () => {
    const readRepo = (rel: string) => fs.readFileSync(path.join(process.cwd(), rel), "utf8");

    const forexUi = readRepo("src/components/ForexSection.tsx");
    expect(forexUi).toContain("Live FX Spot Desk");
    expect(forexUi).toContain("Instant FX Converter");
    expect(forexUi).toContain("convertForexAmount");
    expect(forexUi).toContain('displayCurrency === "USD"');
    expect(forexUi).toContain("buildCsvContent");
    expect(forexUi).toContain("Export CSV");
    expect(forexUi).toContain("pnlPercentOnMargin");

    const dashboardUi = readRepo("src/components/DashboardSection.tsx");
    expect(dashboardUi).toContain("Quick Desks");
    expect(dashboardUi).toContain('id: "forex"');
    expect(dashboardUi).toContain("onNavigate?.(desk.id)");
    expect(dashboardUi).not.toContain('role="button"');

    const intelUi = readRepo("src/components/WealthIntelligencePanel.tsx");
    expect(intelUi).toContain('role="tablist"');
    expect(intelUi).toContain('role="tab"');
    expect(intelUi).toContain("Quick Prompts:");

    const telegramRoute = readRepo("src/app/api/webhooks/telegram/route.ts");
    expect(telegramRoute).toContain("postExpenseJournal");
    expect(telegramRoute).toContain("postIncomeJournal");
    expect(telegramRoute).toContain("postTransferJournal");
    expect(telegramRoute).toContain("postReversalJournalForSource");

    const authCallback = readRepo("src/app/auth/callback/route.ts");
    expect(authCallback).toContain("logger.error");
    expect(authCallback).not.toContain("console.error");
  });

  it("scans malformed open or unpriced closed Forex positions in reconciliationScanner", async () => {
    vi.doMock("@/utils/supabase/admin", () => ({
      supabaseAdmin: {
        from: vi.fn((table: string) => {
          if (table === "forex_positions") {
            return {
              select: vi.fn(() => ({
                eq: vi.fn(() => ({
                  limit: vi.fn().mockResolvedValue({
                    data: [
                      { id: "fx-1", pair: "USD/INR", status: "OPEN", units: 0, entry_rate: 85, realized_pnl: null },
                      { id: "fx-2", pair: "EUR/USD", status: "CLOSED", units: 1000, entry_rate: 1.08, realized_pnl: null },
                    ],
                    error: null,
                  }),
                })),
              })),
            };
          }
          const emptyChain: Record<string, unknown> = {
            select: vi.fn(() => emptyChain),
            eq: vi.fn(() => emptyChain),
            order: vi.fn(() => emptyChain),
            limit: vi.fn(async () => ({ data: [], error: null })),
          };
          return emptyChain;
        }),
      },
    }));

    const { scanUserReconciliationIssues } = await import("@/lib/backend/reconciliationScanner");
    const issues = await scanUserReconciliationIssues("11111111-1111-4111-8111-111111111111");
    expect(issues.some((i) => i.source_module === "forex" && i.issue_type === "QUANTITY_DISCREPANCY")).toBe(true);
    expect(issues.some((i) => i.source_module === "forex" && i.issue_type === "COST_BASIS_INCOMPLETE")).toBe(true);
  });
});
