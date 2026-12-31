import { execFileSync } from "node:child_process";
import { describe, it, expect, vi, afterEach } from "vitest";
import { NextRequest } from "next/server";
import { resolvePythonExecutable } from "@/utils/pythonService";
import { retrieveFinancialRagContext } from "@/utils/financialRag";
import * as authHelper from "@/utils/auth";
import * as aiAskRoute from "@/app/api/v1/ai/ask/route";
import { callPythonAfceAsgi } from "./helpers/pythonAfceTestBridge";

describe("ML, Hybrid RAG & Analytics Upgrades", () => {
  it("retrieves Indian statutory tax rules and user chunks via Hybrid RAG", () => {
    const regimeRag = retrieveFinancialRagContext(
      "Should I pick new tax regime or old regime with 80C and 87A rebate?"
    );
    expect(regimeRag.chunks.length).toBeGreaterThan(0);
    expect(regimeRag.chunks[0].id).toBe("tax-new-vs-old-regime");
    expect(regimeRag.formattedContext).toContain("75,000");

    const cgRag = retrieveFinancialRagContext("What is LTCG and STCG tax on equity stocks?");
    expect(cgRag.chunks.some((c) => c.id === "tax-equity-capital-gains")).toBe(true);
    expect(cgRag.formattedContext).toContain("1,25,000");

    const ledgerRag = retrieveFinancialRagContext(
      "How much did I spend on Food & Dining this month?",
      [
        {
          id: "user-recent-expenses",
          source: "user_ledger",
          title: "User Expenses (2026-12)",
          content: "Month-to-date total expense: ₹18,500. Top categories: Food & Dining: ₹6,200.",
          tags: ["spend", "expense", "food & dining"],
        },
      ]
    );
    expect(ledgerRag.chunks.some((c) => c.id === "user-recent-expenses")).toBe(true);
  });

  it("detects category-stratified spikes and duplicate charges via Python AFCE", async () => {
    const res = await callPythonAfceAsgi<{
      detection_mode: string;
      items: Array<{ id: string }>;
    }>("/api/py/analytics/anomalies", {
      transactions: [
        { id: "r1", title: "Rent", category: "Rent & Housing", amount: 25000, date: "2026-09-01" },
        { id: "r2", title: "Rent", category: "Rent & Housing", amount: 25000, date: "2026-10-01" },
        { id: "r3", title: "Rent", category: "Rent & Housing", amount: 25000, date: "2026-11-01" },
        { id: "r4", title: "Rent", category: "Rent & Housing", amount: 25000, date: "2026-12-01" },
        { id: "f1", title: "Swiggy", category: "Food & Dining", amount: 210, date: "2026-12-02" },
        { id: "f2", title: "Zomato", category: "Food & Dining", amount: 230, date: "2026-12-03" },
        { id: "f3", title: "Chai", category: "Food & Dining", amount: 180, date: "2026-12-04" },
        { id: "f4", title: "Lunch", category: "Food & Dining", amount: 220, date: "2026-12-05" },
        { id: "f_spike", title: "Group Dinner", category: "Food & Dining", amount: 3500, date: "2026-12-06" },
        { id: "d1", title: "Apollo Pharmacy", category: "Health & Medical", amount: 640, date: "2026-12-07" },
        { id: "d2", title: "Apollo Pharmacy", category: "Health & Medical", amount: 640, date: "2026-12-07" },
      ],
    });

    expect(res.detection_mode).toBe("category_stratified_mad");
    const ids = res.items.map((i) => i.id);
    expect(ids).toContain("f_spike");
    expect(ids).toContain("d2");
    expect(ids).not.toContain("r1");
  });

  it("computes EWMA burn, net burn, and forecast insight via Python AFCE", async () => {
    const res = await callPythonAfceAsgi<{
      average_monthly_burn: number;
      ewma_monthly_burn: number;
      net_monthly_burn: number;
      committed_burn_ratio: number;
      forecast_insight: string;
    }>("/api/py/forecast/runway", {
      liquid_cash: 400000,
      monthly_expenses: [40000, 45000, 55000, 60000],
      monthly_income: [80000, 80000, 80000, 80000],
      recurring_monthly_commitments: 25000,
    });

    expect(res.average_monthly_burn).toBe(50000);
    expect(res.ewma_monthly_burn).toBeGreaterThan(50000);
    expect(res.net_monthly_burn).toBeLessThan(0);
    expect(res.committed_burn_ratio).toBe(0.5);
    expect(res.forecast_insight).toContain("Cashflow-positive");
  });

  it("predicts cadence-based recurring bills and upcoming 30-day commitments via Python RecurringBillPredictor", () => {
    const pyExe = resolvePythonExecutable();
    expect(pyExe).toBeTruthy();
    const payload = {
      reference_date: "2026-12-01",
      horizon_days: 30,
      transactions: [
        { id: "n1", title: "UPI/NETFLIX INDIA", amount: 649, date: "2026-09-15", category: "Entertainment" },
        { id: "n2", title: "UPI/NETFLIX INDIA", amount: 649, date: "2026-10-15", category: "Entertainment" },
        { id: "n3", title: "UPI/NETFLIX INDIA", amount: 649, date: "2026-11-15", category: "Entertainment" },
        { id: "j1", title: "JIOFIBER", amount: 1178, date: "2026-10-05", category: "Utilities", is_recurring: true },
        { id: "j2", title: "JIOFIBER", amount: 1178, date: "2026-11-05", category: "Utilities", is_recurring: true },
      ],
    };
    const res = JSON.parse(
      execFileSync(
        pyExe!,
        ["-c", "import json,sys; from datetime import date; from calculation_engine.intelligence.recurring_predictor import predict_recurring_subscriptions; p=json.loads(sys.stdin.read()); print(json.dumps(predict_recurring_subscriptions(p['transactions'], horizon_days=p['horizon_days'], reference_date=date.fromisoformat(p['reference_date']))))"],
        { input: JSON.stringify(payload), encoding: "utf8" }
      )
    );
    expect(res.subscriptions_detected).toBe(2);
    expect(res.untracked_count).toBe(1);
    expect(res.upcoming_horizon_total).toBe(1827);
  });

  it("computes portfolio asset allocation, single-position risk alerts, and tax harvesting signals in Python", () => {
    const pyExe = resolvePythonExecutable();
    expect(pyExe).toBeTruthy();
    const payload = {
      valuation_date: "2026-12-11",
      holdings: [
        {
          symbol: "TCS",
          asset_class: "equity",
          quantity: 20,
          avg_buy_price: 3000,
          current_price: 4500,
          purchase_date: "2024-06-01",
        },
        {
          symbol: "PAYTM",
          asset_class: "equity",
          quantity: 10,
          avg_buy_price: 1000,
          current_price: 700,
          purchase_date: "2026-06-01",
        },
      ],
    };
    const res = JSON.parse(
      execFileSync(
        pyExe!,
        ["-c", "import json,sys; from calculation_engine.modules.portfolio_engine import PortfolioEngine; print(json.dumps(PortfolioEngine().calculate(json.loads(sys.stdin.read()))))"],
        { input: JSON.stringify(payload), encoding: "utf8" }
      )
    );

    expect(res.asset_class_allocation[0].asset_class).toBe("equity");
    expect(res.concentration_analytics.single_position_risk_alerts.length).toBe(1);
    expect(res.tax_harvesting_signals.ltcg_125k_exemption_harvestable).toBe("30000.00");
    expect(res.tax_harvesting_signals.stcl_harvestable_losses).toBe("3000.00");
  });

  describe("POST /api/v1/ai/ask", () => {
    afterEach(() => {
      vi.restoreAllMocks();
    });

    it("rejects unauthenticated callers with 401", async () => {
      vi.spyOn(authHelper, "getAuthenticatedUser").mockResolvedValue({
        user: null,
        userId: null,
        error: "Unauthorized",
      });
      const req = new NextRequest("http://localhost:3000/api/v1/ai/ask", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ question: "What is equity LTCG tax?", includeLiveContext: false }),
      });
      const res = await aiAskRoute.POST(req);
      expect(res.status).toBe(401);
    });

    it("returns grounded Hybrid RAG fallback answer when authenticated and Gemini key is unset", async () => {
      const prevKey = process.env.GEMINI_API_KEY;
      delete process.env.GEMINI_API_KEY;
      try {
        vi.spyOn(authHelper, "getAuthenticatedUser").mockResolvedValue({
          user: { id: "11111111-1111-4111-8111-111111111111" } as never,
          userId: "11111111-1111-4111-8111-111111111111",
          error: null,
        });
        const req = new NextRequest("http://localhost:3000/api/v1/ai/ask", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ question: "Explain equity LTCG and STCG tax rules", includeLiveContext: false }),
        });
        const res = await aiAskRoute.POST(req);
        expect(res.status).toBe(200);
        const body = await res.json();
        expect(body.success).toBe(true);
        expect(body.data.mode).toBe("rag_fallback");
        expect(body.data.answer).toContain("1,25,000");
        expect(Array.isArray(body.data.sources)).toBe(true);
        expect(body.data.sources.length).toBeGreaterThan(0);
      } finally {
        if (prevKey !== undefined) process.env.GEMINI_API_KEY = prevKey;
      }
    });

    it("does not cross-contaminate user RAG chunks in staticEmbeddingCache across different users", async () => {
      const { retrieveFinancialRagHybridAsync } = await import("@/utils/financialRag");
      const prevKey = process.env.GEMINI_API_KEY;
      process.env.GEMINI_API_KEY = "test-key";
      const fetchCalls: string[] = [];
      const origFetch = globalThis.fetch;
      globalThis.fetch = (async (_url: string, init?: RequestInit) => {
        const bodyText = String(init?.body || "");
        fetchCalls.push(bodyText);
        // Deterministic distinct embedding vectors per text content
        const hasUserB = bodyText.includes("USER_B_UNIQUE_MERCHANT");
        const vec = hasUserB ? [0, 1, 0] : [1, 0, 0];
        return new Response(JSON.stringify({ embedding: { values: vec } }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }) as unknown as typeof fetch;

      try {
        const sharedPrefix =
          "Month-to-date net expense: ₹12,000. Top categories: Food & Dining: ₹5,000. Recent items: ";
        const userAChunk = {
          id: "user-recent-expenses",
          source: "user_ledger" as const,
          title: "User Expenses (2026-12)",
          content: `${sharedPrefix}USER_A_UNIQUE_MERCHANT`,
          tags: ["spend", "expense", "food"],
        };
        const userBChunk = {
          id: "user-recent-expenses",
          source: "user_ledger" as const,
          title: "User Expenses (2026-12)",
          content: `${sharedPrefix}USER_B_UNIQUE_MERCHANT`,
          tags: ["spend", "expense", "food"],
        };

        await retrieveFinancialRagHybridAsync("food spend this month", [userAChunk], 3);
        const callsAfterUserA = fetchCalls.length;
        const resB = await retrieveFinancialRagHybridAsync("food spend this month", [userBChunk], 3);

        // User B's dynamic chunk must be embedded freshly (not served User A's cached vector)
        expect(fetchCalls.length).toBeGreaterThan(callsAfterUserA);
        expect(fetchCalls.slice(callsAfterUserA).some((b) => b.includes("USER_B_UNIQUE_MERCHANT"))).toBe(true);
        expect(resB.formattedContext).toContain("USER_B_UNIQUE_MERCHANT");
        expect(resB.formattedContext).not.toContain("USER_A_UNIQUE_MERCHANT");
      } finally {
        globalThis.fetch = origFetch;
        if (prevKey !== undefined) process.env.GEMINI_API_KEY = prevKey;
        else delete process.env.GEMINI_API_KEY;
      }
    });
  });

  describe("Engine Parity & Regression Fixes", () => {
    it("models positive income volatility in Python AFCE Cash Runway Monte Carlo", async () => {
      const monthly_expenses = [45000, 48000, 46000, 47000];
      const noIncomeRunway = await callPythonAfceAsgi<{
        monte_carlo?: {
          models_income_volatility: boolean;
          p50_median_months: number;
          probability_depleted_12m: number;
        };
      }>("/api/py/forecast/runway", {
        liquid_cash: 250000,
        monthly_expenses,
        monthly_income: [],
      });
      const positiveIncomeRunway = await callPythonAfceAsgi<{
        monte_carlo?: {
          models_income_volatility: boolean;
          p50_median_months: number;
          probability_depleted_12m: number;
        };
      }>("/api/py/forecast/runway", {
        liquid_cash: 250000,
        monthly_expenses,
        monthly_income: [35000, 38000, 36000, 37000],
      });

      expect(positiveIncomeRunway.monte_carlo?.models_income_volatility).toBe(true);
      expect(noIncomeRunway.monte_carlo?.models_income_volatility).toBe(false);
      expect(positiveIncomeRunway.monte_carlo!.p50_median_months).toBeGreaterThan(
        noIncomeRunway.monte_carlo!.p50_median_months
      );
      expect(positiveIncomeRunway.monte_carlo!.probability_depleted_12m).toBeLessThan(
        noIncomeRunway.monte_carlo!.probability_depleted_12m
      );
    });

    it("unifies cross-key isin/symbol FIFO buckets and infers SPLIT ratio when split_ratio is omitted", () => {
      const pyExe = resolvePythonExecutable();
      expect(pyExe).toBeTruthy();
      const payload = {
        valuation_date: "2026-01-01",
        holdings: [],
        transactions: [
          {
            symbol: "INFY",
            isin: "INE009A01021",
            type: "BUY",
            quantity: 10,
            price: 1000,
            amount: 10000,
            transaction_date: "2025-01-01",
          },
          {
            isin: "INE009A01021",
            type: "SPLIT",
            quantity: 10,
            transaction_date: "2025-03-01",
          },
          {
            symbol: "INFY",
            type: "SELL",
            quantity: 20,
            price: 700,
            amount: 14000,
            transaction_date: "2025-06-01",
          },
        ],
      };
      const res = JSON.parse(
        execFileSync(
          pyExe!,
          ["-c", "import json,sys; from calculation_engine.modules.portfolio_engine import PortfolioEngine; print(json.dumps(PortfolioEngine().calculate(json.loads(sys.stdin.read()))))"],
          { input: JSON.stringify(payload), encoding: "utf8" }
        )
      );

      expect(res.realized_pnl_incomplete).toBe(false);
      expect(res.realized_pnl).toBe("4000.00");
      expect(res.total_pnl).toBe("4000.00");
    });
  });
});
