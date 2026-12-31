import { execFileSync } from "node:child_process";
import { describe, expect, it } from "vitest";
import { resolvePythonExecutable } from "@/utils/pythonService";
import { detectAndParseWhatIfQuery } from "@/lib/backend/nlWhatIfEngine";
import { postBalancedLedgerJournal, postExpenseJournal, postTransferJournal } from "@/lib/backend/ledgerJournal";
import { handleRecordExpense } from "@/mcp/tools/recordAction";
import { callPythonAfceAsgi } from "./helpers/pythonAfceTestBridge";

describe("Phase 2 Financial Engine & Accounting Upgrades", () => {
  it("computes 1/3/5/10y wealth milestones and ordered Monte Carlo bands in Python WealthForecastEngine", () => {
    const pyExe = resolvePythonExecutable();
    expect(pyExe).toBeTruthy();
    const payload = {
      currency: "INR",
      current_net_worth: 1_500_000,
      current_investments: 1_200_000,
      monthly_investment: 35_000,
      horizon_years: 12,
      annual_volatility_pct: 14,
      random_seed: 123,
      num_simulations: 250,
    };
    const res = JSON.parse(
      execFileSync(
        pyExe!,
        ["-c", "import json,sys; from calculation_engine.modules.wealth_forecast_engine import forecast_wealth_scenarios; print(json.dumps(forecast_wealth_scenarios(json.loads(sys.stdin.read()))))"],
        { input: JSON.stringify(payload), encoding: "utf8" }
      )
    ) as {
      milestone_horizons: Record<string, { base_nominal: number }>;
      monte_carlo_bands: Array<{ year: number; p10_nominal: number; p25_nominal: number; p50_median_nominal: number; p75_nominal: number; p90_nominal: number }>;
      assumptions_vs_historical: { is_assumption_driven: boolean; historical_backtest_used: boolean };
    };

    expect(Object.keys(res.milestone_horizons)).toEqual(["1y", "3y", "5y", "10y"]);
    expect(res.milestone_horizons["10y"].base_nominal).toBeGreaterThan(res.milestone_horizons["5y"].base_nominal);
    expect(res.milestone_horizons["5y"].base_nominal).toBeGreaterThan(res.milestone_horizons["3y"].base_nominal);
    expect(res.milestone_horizons["3y"].base_nominal).toBeGreaterThan(res.milestone_horizons["1y"].base_nominal);
    expect(res.monte_carlo_bands.map((b) => b.year)).toEqual([1, 3, 5, 10, 12]);
    for (const band of res.monte_carlo_bands) {
      expect(band.p10_nominal).toBeLessThanOrEqual(band.p25_nominal);
      expect(band.p25_nominal).toBeLessThanOrEqual(band.p50_median_nominal);
      expect(band.p50_median_nominal).toBeLessThanOrEqual(band.p75_nominal);
      expect(band.p75_nominal).toBeLessThanOrEqual(band.p90_nominal);
    }
    expect(res.assumptions_vs_historical.is_assumption_driven).toBe(true);
    expect(res.assumptions_vs_historical.historical_backtest_used).toBe(false);
  });

  it("computes sector concentration, MF overlap, and benchmark disclosure in Python RiskAllocationEngine", () => {
    const pyExe = resolvePythonExecutable();
    expect(pyExe).toBeTruthy();
    const payload = {
      currency: "INR",
      holdings: [
        { symbol: "TCS", asset_class: "equity", sector: "IT", current_value: 400_000 },
        { symbol: "INFY", asset_class: "equity", sector: "IT", current_value: 200_000 },
        { scheme_name: "HDFC Nifty 50 Index Direct Growth", asset_class: "mutual_fund", category: "Index", amc_name: "HDFC", current_value: 200_000 },
        { scheme_name: "UTI Nifty 50 Index Direct Growth", asset_class: "mutual_fund", category: "Index", amc_name: "UTI", current_value: 200_000 },
      ],
      return_series: [0.02, -0.01, 0.03, 0.015, -0.005, 0.025],
    };
    const res = JSON.parse(
      execFileSync(
        pyExe!,
        ["-c", "import json,sys; from calculation_engine.modules.risk_allocation_engine import RiskAllocationEngine; print(json.dumps(RiskAllocationEngine().calculate(json.loads(sys.stdin.read()))))"],
        { input: JSON.stringify(payload), encoding: "utf8" }
      )
    );

    expect(res.concentration_risk.sector_concentration?.sectors[0]).toEqual({
      sector: "IT",
      current_value: "600000.00",
      weight_pct: 60,
    });
    expect(res.mutual_fund_overlap?.fund_count).toBe(2);
    expect(res.mutual_fund_overlap?.redundant_pair_count).toBe(1);
    expect(res.mutual_fund_overlap?.requires_constituent_holdings_for_exact_overlap).toBe(true);
    expect(res.benchmark_comparison?.source_disclosure).toBe(
      "STATIC_LONG_TERM_REFERENCE_BENCHMARKS_NOT_LIVE_TRI_FEED"
    );
  });

  it("honors bullion purity_percentage and Wealth Vault deduplication in Python NetWorthEngine", async () => {
    const res = await callPythonAfceAsgi<{
      assets_breakdown: { gold: string; silver: string; real_estate: string };
      bullion_purity_summary: { gold_pure_weight_grams: string };
      total_liabilities: string;
    }>("/api/py/calculations/networth", {
      accounts: [
        { id: "acc-1", name: "HDFC Savings", type: "Bank", classification: "asset", balance: "100000.00" },
        { id: "loan-acc", name: "Home Loan Linked", type: "Loan", classification: "liability", balance: "500000.00" },
      ],
      bullion: [
        {
          metal: "GOLD",
          purity: "22K",
          purity_percentage: 91.67,
          weight_grams: 10,
          fine_rate_per_gram: 9990,
        },
      ],
      real_estate: [
        { current_valuation: 2_000_000, outstanding_loan: 500_000, linked_loan_account_id: "loan-acc" },
        { current_valuation: 500_000, outstanding_loan: 100_000 },
      ],
      retirement_accounts: [{ current_balance: 300_000 }],
      fixed_deposits: [
        { principal_amount: 150_000, status: "ACTIVE" },
        { principal_amount: 50_000, status: "ACTIVE", linked_account_id: "acc-1" },
      ],
      vehicles: [{ current_estimated_value: 250_000 }],
      loans: [
        { outstanding_principal: 500_000, status: "ACTIVE", linked_account_id: "loan-acc" },
        { outstanding_principal: 75_000, status: "ACTIVE" },
      ],
    });

    expect(res.assets_breakdown.gold).toBe("91670.00");
    expect(res.bullion_purity_summary.gold_pure_weight_grams).toBe("9.167");
    expect(res.assets_breakdown.real_estate).toBe("2500000.00");
    expect(res.total_liabilities).toBe("675000.00");
  });

  it("surfaces unparsed clauses in NL What-If parser instead of silently dropping them", () => {
    const parsed = detectAndParseWhatIfQuery(
      "What if I prepay loan ₹2,00,000 and switch to old tax regime and retire early?"
    );
    expect(parsed.isWhatIf).toBe(true);
    expect(parsed.isValid).toBe(true);
    expect(parsed.unparsedClauses?.length).toBeGreaterThanOrEqual(2);
  });

  it("rejects unbalanced double-entry postings before DB write", async () => {
    const res = await postBalancedLedgerJournal({
      userId: "user-123",
      entryDate: "2027-01-15",
      description: "Unbalanced test",
      sourceTable: "expenses",
      sourceId: "00000000-0000-0000-0000-000000000001",
      postings: [
        { accountCode: "5000_EXPENSE", direction: "DEBIT", amountPaise: 10000 },
        { accountCode: "1000_CASH", direction: "CREDIT", amountPaise: 9000 },
      ],
    });
    expect(res.posted).toBe(false);
    expect(res.skippedReason).toBe("UNBALANCED_POSTINGS");
  });

  it("constructs balanced integer-paise postings with deterministic idempotency keys for expenses and transfers", async () => {
    const rpcCalls: Array<{ fn: string; args: Record<string, unknown> }> = [];
    const mockDb = {
      from: (table: string) => {
        if (table === "accounts") {
          return {
            select: () => ({
              eq: () => ({
                eq: () => ({
                  maybeSingle: async () => ({
                    data: { name: "HDFC Savings", classification: "asset", type: "bank" },
                    error: null,
                  }),
                }),
              }),
            }),
          };
        }
        return {
          upsert: async () => ({ error: null }),
        };
      },
      rpc: async (fn: string, args: Record<string, unknown>) => {
        rpcCalls.push({ fn, args });
        return { data: "journal-uuid-1", error: null };
      },
    };

    const expRes = await postExpenseJournal({
      userId: "user-123",
      expenseId: "00000000-0000-0000-0000-000000000010",
      accountId: "acc-hdfc",
      amount: 123.45,
      date: "2027-02-01",
      title: "Groceries",
      category: "Food & Dining",
      db: mockDb,
    });
    expect(expRes).toEqual({ posted: true, journalId: "journal-uuid-1" });

    const trfRes = await postTransferJournal({
      userId: "user-123",
      transferId: "00000000-0000-0000-0000-000000000020",
      fromAccountId: "acc-hdfc",
      toAccountId: "acc-icici",
      amount: 5000.5,
      date: "2027-02-02",
      notes: "Sweep",
      db: mockDb,
    });
    expect(trfRes).toEqual({ posted: true, journalId: "journal-uuid-1" });
    expect(rpcCalls).toHaveLength(2);

    const expPostings = rpcCalls[0].args.p_postings as Array<{ direction: string; amount_paise: number }>;
    expect(expPostings).toEqual([
      { account_code: "5000_EXPENSE", direction: "DEBIT", amount_paise: 12345, memo: "Food & Dining" },
      { account_code: "ASSET:acc-hdfc", direction: "CREDIT", amount_paise: 12345, memo: "Groceries" },
    ]);
    expect(rpcCalls[0].args.p_idempotency_key).toBe("exp:00000000-0000-0000-0000-000000000010:orig");

    const trfPostings = rpcCalls[1].args.p_postings as Array<{ account_code: string; direction: string; amount_paise: number }>;
    expect(trfPostings).toEqual([
      { account_code: "ASSET:acc-icici", direction: "DEBIT", amount_paise: 500050, memo: "Transfer In" },
      { account_code: "ASSET:acc-hdfc", direction: "CREDIT", amount_paise: 500050, memo: "Transfer Out" },
    ]);
    expect(rpcCalls[1].args.p_idempotency_key).toBe("trf:00000000-0000-0000-0000-000000000020:orig");
  });

  it("enforces 2027 launch cutoff guard in MCP recordAction", async () => {
    const prev = process.env.ENFORCE_LAUNCH_CUTOFF;
    process.env.ENFORCE_LAUNCH_CUTOFF = "1";
    try {
      await expect(
        handleRecordExpense(
          {} as never,
          "user-123",
          { accountId: "acc-1", amount: 500, category: "Food & Dining", title: "Tea", date: "2026-12-31" }
        )
      ).rejects.toThrow(/2027/i);
    } finally {
      if (prev === undefined) delete process.env.ENFORCE_LAUNCH_CUTOFF;
      else process.env.ENFORCE_LAUNCH_CUTOFF = prev;
    }
  });
});
