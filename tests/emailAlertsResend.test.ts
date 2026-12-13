import { describe, it, expect, vi, afterEach } from "vitest";
import { NextRequest } from "next/server";
import {
  escapeHtml,
  renderFinancialAlertsEmailHtml,
  sendResendEmail,
} from "@/utils/resendMailer";
import * as authHelper from "@/utils/auth";
import * as notificationsRoute from "@/app/api/v1/notifications/email/route";

describe("Resend Email Alerts & HTML Template Engine", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("escapes HTML payloads safely and renders CC due, budget, and anomaly sections", () => {
    expect(escapeHtml('<script>alert("xss")</script>')).toBe(
      "&lt;script&gt;alert(&quot;xss&quot;)&lt;/script&gt;"
    );

    const rendered = renderFinancialAlertsEmailHtml({
      userName: "Saran <Admin>",
      monthLabel: "December 2026",
      totalIncome: 120000,
      totalExpense: 42000,
      savingsRatePercent: 65,
      topCategories: [{ category: "Food & Dining", amount: 9500 }],
      ccDueAlerts: [
        {
          accountName: "HDFC Regalia",
          outstanding: 28000,
          creditLimit: 100000,
          utilizationPercent: 28,
          nextDueDate: "2026-12-16",
          daysUntilDue: 3,
        },
      ],
      budgetAlerts: [
        {
          category: "Shopping & Lifestyle",
          spent: 9200,
          limit: 8000,
          percentUsed: 115,
          isOverBudget: true,
        },
      ],
      anomalyAlerts: [
        {
          title: "<b>MegaMart</b>",
          category: "Groceries & Essentials",
          amount: 14500,
          date: "2026-12-10",
          reason: "4.5x higher than usual Groceries spend",
          anomalyType: "category_spike",
        },
      ],
    });

    expect(rendered.subject).toContain("3 items need attention");
    expect(rendered.html).toContain("Saran &lt;Admin&gt;");
    expect(rendered.html).toContain("&lt;b&gt;MegaMart&lt;/b&gt;");
    expect(rendered.html).toContain("HDFC Regalia");
    expect(rendered.html).toContain("115% used");
    expect(rendered.text).toContain("Credit Card Due Alerts:");
  });

  it("skips gracefully when RESEND_API_KEY is missing and dispatches cleanly when configured", async () => {
    const prevKey = process.env.RESEND_API_KEY;
    delete process.env.RESEND_API_KEY;

    const skipped = await sendResendEmail({
      to: "user@example.com",
      subject: "Test",
      html: "<p>Test</p>",
    });
    expect(skipped.success).toBe(false);
    expect(skipped.skipped).toBe(true);

    process.env.RESEND_API_KEY = "re_test_dummy_123";
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(JSON.stringify({ id: "email_abc123" }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      })
    );

    const sent = await sendResendEmail({
      to: "user@example.com",
      subject: "Digest",
      html: "<p>Hello</p>",
    });
    expect(sent.success).toBe(true);
    expect(sent.id).toBe("email_abc123");
    expect(fetchSpy).toHaveBeenCalledWith(
      "https://api.resend.com/emails",
      expect.objectContaining({ method: "POST" })
    );

    if (prevKey !== undefined) process.env.RESEND_API_KEY = prevKey;
    else delete process.env.RESEND_API_KEY;
  });

  it("enforces auth and returns 503 when RESEND_API_KEY is missing on POST trigger", async () => {
    vi.spyOn(authHelper, "getAuthenticatedUser").mockResolvedValue({
      user: null,
      userId: null,
      error: "Unauthorized",
    });
    const unauthReq = new NextRequest("http://localhost:3000/api/v1/notifications/email");
    const unauthRes = await notificationsRoute.GET(unauthReq);
    expect(unauthRes.status).toBe(401);

    const prevKey = process.env.RESEND_API_KEY;
    delete process.env.RESEND_API_KEY;
    vi.spyOn(authHelper, "getAuthenticatedUser").mockResolvedValue({
      user: { id: "11111111-1111-4111-8111-111111111111" } as never,
      userId: "11111111-1111-4111-8111-111111111111",
      error: null,
    });
    const postReq = new NextRequest("http://localhost:3000/api/v1/notifications/email", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "send_test" }),
    });
    const postRes = await notificationsRoute.POST(postReq);
    expect(postRes.status).toBe(503);

    if (prevKey !== undefined) process.env.RESEND_API_KEY = prevKey;
    else delete process.env.RESEND_API_KEY;
  });
});
