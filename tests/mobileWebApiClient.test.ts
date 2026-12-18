import { describe, it, expect, vi } from "vitest";
import { createWebApiClient, normalizeApiBaseUrl } from "../mobile/src/api/webApiClientCore";

describe("Mobile Web API Client", () => {
  it("normalizes base URL and falls back to production Vercel origin", () => {
    expect(normalizeApiBaseUrl(undefined)).toBe("https://arthax.vercel.app");
    expect(normalizeApiBaseUrl("  https://arthax.vercel.app/// ")).toBe("https://arthax.vercel.app");
    expect(normalizeApiBaseUrl("http://localhost:3000/")).toBe("http://localhost:3000");
  });

  it("blocks cloud calls when in offline demo mode", async () => {
    const fetchSpy = vi.fn();
    const client = createWebApiClient({
      baseUrl: "https://arthax.vercel.app",
      getAccessToken: async () => "jwt-token",
      isDemoMode: async () => true,
      fetchImpl: fetchSpy as unknown as typeof fetch,
    });

    const res = await client.askAiAdvisor("What is my net worth?");
    expect(res.ok).toBe(false);
    expect(res.status).toBe(403);
    expect(res.code).toBe("DEMO_MODE_READ_ONLY");
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("returns 401 when no Supabase access token is available", async () => {
    const fetchSpy = vi.fn();
    const client = createWebApiClient({
      baseUrl: "https://arthax.vercel.app",
      getAccessToken: async () => null,
      fetchImpl: fetchSpy as unknown as typeof fetch,
    });

    const res = await client.triggerZerodhaSync();
    expect(res.ok).toBe(false);
    expect(res.status).toBe(401);
    expect(res.code).toBe("UNAUTHORIZED");
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("attaches Bearer token and unwraps apiSuccess data envelopes", async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({
        success: true,
        data: {
          answer: "Your liquid cash is Rs 5,00,000.",
          mode: "gemini_rag",
          liveSummary: "Liquid: 500000",
          sources: [],
        },
      }),
    });

    const client = createWebApiClient({
      baseUrl: "https://arthax.vercel.app/",
      getAccessToken: async () => "sb-access-token-123",
      fetchImpl: fetchMock as unknown as typeof fetch,
    });

    const res = await client.askAiAdvisor("How much liquid cash do I have?");
    expect(res.ok).toBe(true);
    expect(res.data?.answer).toBe("Your liquid cash is Rs 5,00,000.");
    expect(res.data?.mode).toBe("gemini_rag");

    expect(fetchMock).toHaveBeenCalledWith(
      "https://arthax.vercel.app/api/v1/ai/ask",
      expect.objectContaining({
        method: "POST",
        headers: expect.objectContaining({
          Authorization: "Bearer sb-access-token-123",
          "Content-Type": "application/json",
        }),
      })
    );
  });

  it("sends X-Idempotency-Key on Gmail sync and uses PATCH for email alert updates", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({ success: true, data: { message: "Synced 2 statements" } }),
      })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({
          success: true,
          data: {
            preferences: {
              enabled: true,
              emailOverride: null,
              creditCardDue: true,
              budgetAlerts: true,
              anomalyAlerts: true,
              weeklyDigest: true,
            },
            recipientEmail: "user@example.com",
          },
        }),
      });

    const client = createWebApiClient({
      baseUrl: "https://arthax.vercel.app",
      getAccessToken: async () => "tok-1",
      fetchImpl: fetchMock as unknown as typeof fetch,
    });

    const gmailRes = await client.triggerGmailSync({ maxMessages: 20 });
    expect(gmailRes.ok).toBe(true);
    expect(fetchMock.mock.calls[0][1].headers["X-Idempotency-Key"]).toMatch(/^mobile-gmail-/);

    const patchRes = await client.updateEmailAlertSettings({ enabled: true });
    expect(patchRes.ok).toBe(true);
    expect(fetchMock.mock.calls[1][0]).toBe("https://arthax.vercel.app/api/v1/notifications/email");
    expect(fetchMock.mock.calls[1][1].method).toBe("PATCH");
  });

  it("routes authoritative tax analysis and calculations through /api/v1/analytics/tax and /api/v1/calculations/*", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({
          success: true,
          data: {
            assessmentYear: "2026-2027",
            taxRulesVersion: "Budget 2025",
            _engine: "python_afce",
            realized: { equityLtcgGain: 200000, equityLtcgTaxable: 75000, totalEstimatedTax: 9375 },
          },
        }),
      })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({
          success: true,
          data: { contract_version: "2.0.0", authoritative_engine: "python_afce" },
        }),
      });

    const client = createWebApiClient({
      baseUrl: "https://arthax.vercel.app",
      getAccessToken: async () => "jwt-auth",
      fetchImpl: fetchMock as unknown as typeof fetch,
    });

    const taxRes = await client.fetchAuthoritativeTaxAnalysis("2026-2027");
    expect(taxRes.ok).toBe(true);
    expect(taxRes.data?._engine).toBe("python_afce");
    expect(taxRes.data?.realized?.equityLtcgTaxable).toBe(75000);
    expect(fetchMock.mock.calls[0][0]).toBe("https://arthax.vercel.app/api/v1/analytics/tax?ay=2026-2027");

    const calcRes = await client.fetchAuthoritativeCalculation("tax/regimes", { gross_income: 1275000 });
    expect(calcRes.ok).toBe(true);
    expect(fetchMock.mock.calls[1][0]).toBe("https://arthax.vercel.app/api/v1/calculations/tax/regimes");
    expect(fetchMock.mock.calls[1][1].method).toBe("POST");
  });
});
