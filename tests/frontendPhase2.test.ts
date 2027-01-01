import { describe, it, expect, vi, afterEach } from "vitest";
import fs from "fs";
import path from "path";
import { fetchTransactionsPage, fetchTransfersPage } from "@/utils/apiClient";

function readRepoFile(relPath: string): string {
  return fs.readFileSync(path.resolve(__dirname, "..", relPath), "utf-8");
}

describe("Frontend Phase 2: Paginated API Client", () => {
  const originalFetch = globalThis.fetch;

  afterEach(() => {
    globalThis.fetch = originalFetch;
    vi.restoreAllMocks();
  });

  it("fetchTransactionsPage requests bounded page with server filters and returns nextCursor", async () => {
    const mockFetch = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          success: true,
          data: [{ id: "tx-1", title: "Coffee", amount: 180 }],
          meta: { nextCursor: "2027-02-01|tx-1", total: 142 },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      )
    );
    globalThis.fetch = mockFetch as unknown as typeof fetch;

    const res = await fetchTransactionsPage({
      type: "expense",
      limit: 100,
      month: "2027-02",
      category: "Food & Dining",
      search: "coffee",
    });

    expect(mockFetch).toHaveBeenCalledTimes(1);
    const [calledUrl] = mockFetch.mock.calls[0];
    expect(String(calledUrl)).toContain("/api/v1/transactions?");
    expect(String(calledUrl)).toContain("type=expense");
    expect(String(calledUrl)).toContain("limit=100");
    expect(String(calledUrl)).toContain("month=2027-02");
    expect(String(calledUrl)).toContain("category=Food+%26+Dining");
    expect(String(calledUrl)).toContain("search=coffee");
    expect(res).toEqual({
      ok: true,
      data: [{ id: "tx-1", title: "Coffee", amount: 180 }],
      nextCursor: "2027-02-01|tx-1",
      total: 142,
    });
  });

  it("fetchTransfersPage returns paginated transfers and error message on failure", async () => {
    const mockFetch = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            success: true,
            data: { transfers: [{ id: "tr-1", amount: 5000 }] },
            meta: { nextCursor: null },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        )
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            success: false,
            error: { message: "Database timeout" },
          }),
          { status: 500, headers: { "Content-Type": "application/json" } }
        )
      );
    globalThis.fetch = mockFetch as unknown as typeof fetch;

    const okRes = await fetchTransfersPage({ limit: 100, month: "2027-02" });
    expect(okRes).toEqual({
      ok: true,
      data: [{ id: "tr-1", amount: 5000 }],
      nextCursor: null,
    });

    const errRes = await fetchTransfersPage({ limit: 100 });
    expect(errRes).toEqual({
      ok: false,
      error: "Database timeout",
    });
  });
});

describe("Frontend Phase 2: Security Centre, Step-Up Reauth & Jobs DLQ", () => {
  it("implements TOTP MFA, honest WebAuthn capability, session revocation, and event timeline", () => {
    const mfaHook = readRepoFile("src/hooks/useSecurityMfa.ts");
    expect(mfaHook).toContain("auth.mfa.enroll");
    expect(mfaHook).toContain("auth.mfa.challengeAndVerify");
    expect(mfaHook).toContain("auth.mfa.unenroll");

    const secTab = readRepoFile("src/components/settings/SettingsSecurityCentreTab.tsx");
    expect(secTab).toContain("useSecurityMfa");
    expect(secTab).toContain("enrollTotpFactor");
    expect(secTab).toContain("verifyMfaCode");
    expect(secTab).toContain("unenrollMfaFactor");
    expect(secTab).toContain("PublicKeyCredential");
    expect(secTab).toContain("isUserVerifyingPlatformAuthenticatorAvailable");
    expect(secTab).toContain("/api/v1/security/status");
    expect(secTab).toContain("/api/v1/security/sessions/revoke");
    expect(secTab).toContain("StepUpReauthModal");

    const reauthModal = readRepoFile("src/components/settings/StepUpReauthModal.tsx");
    expect(reauthModal).toContain("/api/v1/security/reauth");
    expect(reauthModal).toContain('method === "totp"');
    expect(reauthModal).toContain('method === "password"');
    expect(reauthModal).toContain("verifyMfaCode");
  });

  it("wires Security Centre tab, Step-Up Reauth modal, EmptyState & Skeleton into SettingsSection and Jobs DLQ into SettingsIntegrationsHeader", () => {
    const settings = `${readRepoFile("src/components/SettingsSection.tsx")}\n${readRepoFile("src/components/settings/SettingsProfileTab.tsx")}`;
    expect(settings).toContain("SettingsSecurityCentreTab");
    expect(settings).toContain("StepUpReauthModal");
    expect(settings).toContain("STEP_UP_AUTH_REQUIRED");
    expect(settings).toContain("EmptyState");
    expect(settings).toContain("Skeleton");

    const header = readRepoFile("src/components/settings/SettingsIntegrationsHeader.tsx");
    expect(header).toContain("/api/v1/jobs/outbox?scope=user&limit=25");
    expect(header).toContain("/api/v1/jobs/outbox");
    expect(header).toContain('action: "retry"');
    expect(header).toContain("Dead-Letter Queue");
  });
});

describe("Frontend Phase 2: Financial Intelligence, Provenance & Reconciliation", () => {
  it("lazy-loads WealthIntelligencePanel and deduplicates analytics & runway via TanStack Query", () => {
    const dashboard = readRepoFile("src/components/DashboardSection.tsx");
    expect(dashboard).toMatch(/dynamic\(\s*\(\)\s*=>\s*import\("@\/components\/WealthIntelligencePanel"\)/);
    expect(dashboard).toContain("analyticsQueryKey");
    expect(dashboard).toContain("runwayQueryKey");
    expect(dashboard).not.toContain('fetch(\n        `/api/v1/analytics');
    expect(dashboard).not.toContain('fetch("/api/v1/calculations/forecast/runway"');

    const intel = readRepoFile("src/components/WealthIntelligencePanel.tsx");
    expect(intel).toContain("useAnalyticsQuery");
    expect(intel).not.toContain('fetch("/api/v1/analytics")');
    expect(intel).toContain("WealthForecastTab");
    expect(intel).toContain("PortfolioRiskTab");
    expect(intel).toContain("ReconciliationCentreTab");
    expect(intel).toContain("CalculationExplainabilityDrawer");
  });

  it("includes 1/3/5/10y milestones, Monte Carlo fan chart, Risk Analytics, and Provenance drawer", () => {
    const forecastTab = readRepoFile("src/components/intelligence/WealthForecastTab.tsx");
    expect(forecastTab).toContain('"1y", "3y", "5y", "10y"');
    expect(forecastTab).toContain("monte_carlo_bands");
    expect(forecastTab).toContain("Assumptions vs Historical Data");
    expect(forecastTab).toContain('role="img"');
    expect(forecastTab).toContain("<title");

    const riskTab = readRepoFile("src/components/intelligence/PortfolioRiskTab.tsx");
    expect(riskTab).toContain("Annualized Volatility");
    expect(riskTab).toContain("Sharpe Ratio");
    expect(riskTab).toContain("Historical VaR (95%)");
    expect(riskTab).toContain("Max Drawdown");
    expect(riskTab).toContain("Sector Concentration");
    expect(riskTab).toContain("Data-Limitation Disclosure");

    const drawer = readRepoFile("src/components/intelligence/CalculationExplainabilityDrawer.tsx");
    expect(drawer).toContain("calculation_id");
    expect(drawer).toContain("formula_version");
    expect(drawer).toContain("rounding_policy");
    expect(drawer).toContain("source_timestamp");
  });

  it("enhances LedgerSection & ReconciliationCentreTab with double-entry journals and audit history", () => {
    const ledger = readRepoFile("src/components/LedgerSection.tsx");
    expect(ledger).toContain("/api/v1/ledger/journals");
    expect(ledger).toContain("Double-Entry Journals");
    expect(ledger).toContain("migrationPending");
    expect(ledger).toContain("ReconciliationCentreTab");
    expect(ledger).toContain("fetchTransactionsPage");
    expect(ledger).toContain("fetchTransfersPage");
    expect(ledger).not.toContain("fetchAllTransactionsByType");
    expect(ledger).not.toContain("fetchAllTransfers");
    expect(ledger).toContain("memo(");

    const recon = readRepoFile("src/components/intelligence/ReconciliationCentreTab.tsx");
    expect(recon).toContain("confidence_score");
    expect(recon).toContain("difference_amount");
    expect(recon).toContain("source_document");
    expect(recon).toContain("suggested_correction");
    expect(recon).toContain("Approve");
    expect(recon).toContain("Dismiss");
    expect(recon).toContain("Resolution Audit History");
  });
});

describe("Frontend Phase 2: Pagination, Memoization, Empty/Skeleton & Chart A11y", () => {
  it("replaces eager 5000-row loads in ExpensesSection and IncomeSection with paginated loading and memoized rows", () => {
    const expenses = readRepoFile("src/components/ExpensesSection.tsx");
    expect(expenses).toContain("fetchTransactionsPage");
    expect(expenses).not.toContain("fetchAllTransactionsByType");
    expect(expenses).toContain("Load more expenses");
    expect(expenses).toContain("memo(function ExpenseRowItem");

    const income = readRepoFile("src/components/IncomeSection.tsx");
    expect(income).toContain("fetchTransactionsPage");
    expect(income).not.toContain("fetchAllTransactionsByType");
    expect(income).toContain("Load more income");
    expect(income).toContain("memo(function IncomeRowItem");
  });

  it("adds SVG role=img, aria-label, title, and keyboard navigation to charts", () => {
    const lineChart = readRepoFile("src/components/charts/InteractiveLineChart.tsx");
    expect(lineChart).toContain('role="img"');
    expect(lineChart).toContain("aria-label=");
    expect(lineChart).toContain("<title");
    expect(lineChart).toContain("ArrowLeft");
    expect(lineChart).toContain("ArrowRight");
    expect(lineChart).toContain("Home");
    expect(lineChart).toContain("End");
    expect(lineChart).toContain("tabIndex={0}");
    expect(lineChart).toContain("memo(InteractiveLineChart)");

    const donutChart = readRepoFile("src/components/charts/InteractiveDonutChart.tsx");
    expect(donutChart).toContain('role="img"');
    expect(donutChart).toContain("aria-label=");
    expect(donutChart).toContain("<title");
    expect(donutChart).toContain("ArrowLeft");
    expect(donutChart).toContain("ArrowRight");
    expect(donutChart).toContain("Home");
    expect(donutChart).toContain("End");
    expect(donutChart).toContain("tabIndex={0}");
    expect(donutChart).toContain("memo(InteractiveDonutChart)");
  });

  it("adds EmptyState and Skeleton states to LoansSection and ForexSection", () => {
    const loans = readRepoFile("src/components/LoansSection.tsx");
    expect(loans).toContain("EmptyState");
    expect(loans).toContain("StatCardSkeleton");
    expect(loans).toContain("CardSkeleton");

    const forex = readRepoFile("src/components/ForexSection.tsx");
    expect(forex).toContain("EmptyState");
    expect(forex).toContain("StatCardSkeleton");
    expect(forex).toContain("CardSkeleton");
  });

  it("propagates meta.earliestMonth through paginated clients and month steppers", async () => {
    const mockFetch = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            success: true,
            data: [],
            meta: { nextCursor: null, total: 0, earliestMonth: "2026-10" },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        )
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            success: true,
            data: { transfers: [] },
            meta: { nextCursor: null, earliestMonth: null },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        )
      );
    globalThis.fetch = mockFetch as unknown as typeof fetch;

    const txRes = await fetchTransactionsPage({ type: "expense", month: "2027-01" });
    expect(txRes).toEqual({
      ok: true,
      data: [],
      nextCursor: null,
      total: 0,
      earliestMonth: "2026-10",
    });

    const trRes = await fetchTransfersPage({ month: "2027-01" });
    expect(trRes).toEqual({
      ok: true,
      data: [],
      nextCursor: null,
      earliestMonth: null,
    });

    for (const file of [
      "src/components/ExpensesSection.tsx",
      "src/components/IncomeSection.tsx",
      "src/components/LedgerSection.tsx",
    ]) {
      const content = readRepoFile(file);
      expect(content).toContain("serverEarliestMonth");
      expect(content).toContain("earliestMonth");
      expect(content).toContain("latestQueryRef");
      expect(content).toContain("AbortController");
    }
  });

  it("aborts superseded paginated transaction fetches without retrying", async () => {
    const controller = new AbortController();
    controller.abort();
    const mockFetch = vi.fn().mockRejectedValue(new DOMException("Aborted", "AbortError"));
    globalThis.fetch = mockFetch as unknown as typeof fetch;

    await expect(
      fetchTransactionsPage({ type: "income", month: "2026-09", signal: controller.signal })
    ).rejects.toThrow();
    expect(mockFetch).toHaveBeenCalledTimes(1);
    const [, init] = mockFetch.mock.calls[0] as [string, RequestInit];
    expect(init.signal).toBe(controller.signal);
  });
});
