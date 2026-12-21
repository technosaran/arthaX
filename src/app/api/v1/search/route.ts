import { createApiRoute } from "@/lib/backend/routeHandler";
import { apiError, apiSuccess } from "@/utils/apiResponse";
import { supabaseAdmin } from "@/utils/supabase/admin";
import { isMissingRelationError } from "@/utils/supabaseErrors";
import { coalesceInFlight } from "@/utils/coalesce";
import { getTenantVersionedCache, setTenantVersionedCache } from "@/utils/tenantCache";

export interface GlobalSearchResultItem {
  id: string;
  entityType:
    | "transaction"
    | "account"
    | "loan"
    | "fixed_deposit"
    | "vehicle"
    | "stock"
    | "mutual_fund"
    | "bond"
    | "bullion"
    | "crypto"
    | "fno"
    | "goal"
    | "family_member"
    | "insurance"
    | "real_estate"
    | "retirement"
    | "document";
  title: string;
  subtitle: string;
  amountOrValue?: number | string | null;
  targetTab: string;
  subTab?: string;
}

export const GET = createApiRoute({
  auth: "required",
  rateLimit: { limit: 90, windowSeconds: 60, keyPrefix: "global_search" },
  handler: async ({ userId, query, req }) => {
    const rawQ = (query.get("q") || "").trim();
    if (!rawQ) {
      return apiSuccess({ results: [], query: "" }, undefined, 200, req);
    }
    const q = rawQ.toLowerCase();
    const limit = Math.min(50, Math.max(5, Number(query.get("limit") || 30) || 30));
    const bypassCache = query.get("refresh") === "true";

    const cacheLookup = await getTenantVersionedCache<Record<string, unknown>>(
      userId!,
      "search",
      `${q}:${limit}`,
      { bypassCache }
    );
    if (!bypassCache && cacheLookup.hit && cacheLookup.data) {
      return apiSuccess(cacheLookup.data, { cached: true }, 200, req);
    }

    const searchOutcome = await coalesceInFlight(
      bypassCache ? `${cacheLookup.coalesceKey}:refresh` : cacheLookup.coalesceKey,
      async () => {
    type SearchSourceStatus = "AVAILABLE" | "MISSING_SCHEMA" | "ERROR";
    const safeSelect = async (
      sourceName: string,
      table: string,
      cols = "*",
      max = 150
    ): Promise<{ sourceName: string; data: Array<Record<string, unknown>>; status: SearchSourceStatus; errorMessage?: string }> => {
      try {
        const res = await supabaseAdmin.from(table).select(cols).eq("user_id", userId!).limit(max);
        if (res.error) {
          if (isMissingRelationError(res.error)) {
            return { sourceName, data: [], status: "MISSING_SCHEMA", errorMessage: res.error.message };
          }
          return { sourceName, data: [], status: "ERROR", errorMessage: res.error.message };
        }
        return {
          sourceName,
          data: (res.data || []) as unknown as Array<Record<string, unknown>>,
          status: "AVAILABLE",
        };
      } catch (err) {
        return {
          sourceName,
          data: [],
          status: "ERROR",
          errorMessage: err instanceof Error ? err.message : "Query exception",
        };
      }
    };

    const [
      accounts,
      expenses,
      income,
      loans,
      fds,
      vehicles,
      stocks,
      mfs,
      bonds,
      bullion,
      crypto,
      fno,
      goals,
      family,
      insurance,
      realEstate,
      retirement,
      docs,
    ] = await Promise.all([
      safeSelect("accounts", "accounts", "id, name, type, balance, classification"),
      safeSelect("expenses", "expenses", "id, title, category, amount, expense_date"),
      safeSelect("income", "income", "id, title, category, amount, received_date"),
      safeSelect("loans", "loans", "id, name, loan_type, lender, outstanding_principal"),
      safeSelect("fixed_deposits", "fixed_deposits", "id, bank_name, deposit_name, principal_amount, maturity_date"),
      safeSelect("vehicles", "vehicles", "id, name, vehicle_type, current_estimated_value"),
      safeSelect("stock_holdings", "stock_holdings", "id, symbol, company_name, sector, quantity, avg_buy_price"),
      safeSelect("mutual_fund_holdings", "mutual_fund_holdings", "id, scheme_name, fund_house, category, invested_amount"),
      safeSelect("bond_holdings", "bond_holdings", "id, name, isin, issuer_name, bond_type, face_value, quantity"),
      safeSelect("bullion_holdings", "bullion_holdings", "id, metal, purity, weight_grams, storage_location"),
      safeSelect("crypto_holdings", "crypto_holdings", "id, asset, name, total_value_usd"),
      safeSelect("fno_positions", "fno_positions", "id, symbol, instrument_type, status, quantity"),
      safeSelect("family_goals", "family_goals", "id, title, category, target_amount, current_amount"),
      safeSelect("family_members", "family_members", "id, name, relationship, role"),
      safeSelect("insurance_policies", "insurance_policies", "id, policy_name, provider, policy_type, coverage_amount, nominee_name"),
      safeSelect("real_estate_properties", "real_estate_properties", "id, name, property_type, current_valuation"),
      safeSelect("retirement_accounts", "retirement_accounts", "id, account_name, scheme_type, current_balance"),
      safeSelect("financial_document_vault", "financial_document_vault", "id, title, document_type, issuer_or_counterparty, financial_year, tags"),
    ]);

    const allSources = [
      accounts,
      expenses,
      income,
      loans,
      fds,
      vehicles,
      stocks,
      mfs,
      bonds,
      bullion,
      crypto,
      fno,
      goals,
      family,
      insurance,
      realEstate,
      retirement,
      docs,
    ];
    const failedSources = allSources.filter((s) => s.status === "ERROR").map((s) => s.sourceName);
    const missingSchemaSources = allSources.filter((s) => s.status === "MISSING_SCHEMA").map((s) => s.sourceName);

    const coreAllErrored =
      accounts.status === "ERROR" && expenses.status === "ERROR" && income.status === "ERROR";
    if (failedSources.length === allSources.length || coreAllErrored) {
      return {
        errorResponse: {
          message: "Financial search is temporarily unavailable because database queries failed.",
          code: "DATABASE_UNAVAILABLE",
          status: 503 as const,
          details: { failedSources, missingSchemaSources },
        },
      };
    }

    const matches = (parts: Array<unknown>) =>
      parts
        .filter((p) => p !== null && p !== undefined)
        .join(" ")
        .toLowerCase()
        .includes(q);

    const results: GlobalSearchResultItem[] = [];

    for (const a of accounts.data) {
      if (matches([a.name, a.type, a.classification])) {
        results.push({
          id: `acc_${a.id}`,
          entityType: "account",
          title: String(a.name || "Account"),
          subtitle: `${a.type || "Bank"} • ${a.classification || "asset"}`,
          amountOrValue: Number(a.balance || 0),
          targetTab: "accounts",
        });
      }
    }
    for (const e of expenses.data) {
      if (matches([e.title, e.category, e.expense_date])) {
        results.push({
          id: `exp_${e.id}`,
          entityType: "transaction",
          title: String(e.title || "Expense"),
          subtitle: `Expense · ${e.category || "Other"} · ${e.expense_date || ""}`,
          amountOrValue: -Math.abs(Number(e.amount || 0)),
          targetTab: "expenses",
        });
      }
    }
    for (const i of income.data) {
      if (matches([i.title, i.category, i.received_date])) {
        results.push({
          id: `inc_${i.id}`,
          entityType: "transaction",
          title: String(i.title || "Income"),
          subtitle: `Income · ${i.category || "Income"} · ${i.received_date || ""}`,
          amountOrValue: Number(i.amount || 0),
          targetTab: "income",
        });
      }
    }
    for (const l of loans.data) {
      if (matches([l.name, l.loan_type, l.lender])) {
        results.push({
          id: `loan_${l.id}`,
          entityType: "loan",
          title: String(l.name || "Loan"),
          subtitle: `${l.loan_type || "Loan"} · ${l.lender || ""}`,
          amountOrValue: Number(l.outstanding_principal || 0),
          targetTab: "loans",
        });
      }
    }
    for (const fd of fds.data) {
      if (matches([fd.deposit_name, fd.bank_name, fd.maturity_date])) {
        results.push({
          id: `fd_${fd.id}`,
          entityType: "fixed_deposit",
          title: String(fd.deposit_name || fd.bank_name || "Fixed Deposit"),
          subtitle: `FD · ${fd.bank_name} · Matures ${fd.maturity_date}`,
          amountOrValue: Number(fd.principal_amount || 0),
          targetTab: "wealth",
          subTab: "fixed_deposits",
        });
      }
    }
    for (const v of vehicles.data) {
      if (matches([v.name, v.vehicle_type])) {
        results.push({
          id: `veh_${v.id}`,
          entityType: "vehicle",
          title: String(v.name || "Vehicle"),
          subtitle: `Vehicle · ${v.vehicle_type || "CAR"}`,
          amountOrValue: Number(v.current_estimated_value || 0),
          targetTab: "wealth",
          subTab: "vehicles",
        });
      }
    }
    for (const s of stocks.data) {
      if (matches([s.symbol, s.company_name, s.sector])) {
        results.push({
          id: `stk_${s.id}`,
          entityType: "stock",
          title: String(s.symbol || s.company_name || "Stock"),
          subtitle: `${s.company_name || "Equity"} · ${s.sector || ""}`,
          amountOrValue: Number(s.quantity || 0) * Number(s.avg_buy_price || 0),
          targetTab: "stocks",
        });
      }
    }
    for (const m of mfs.data) {
      if (matches([m.scheme_name, m.fund_house, m.category])) {
        results.push({
          id: `mf_${m.id}`,
          entityType: "mutual_fund",
          title: String(m.scheme_name || "Mutual Fund"),
          subtitle: `${m.fund_house || "MF"} · ${m.category || ""}`,
          amountOrValue: Number(m.invested_amount || 0),
          targetTab: "mutual-funds",
        });
      }
    }
    for (const b of bonds.data) {
      if (matches([b.name, b.isin, b.issuer_name, b.bond_type])) {
        results.push({
          id: `bnd_${b.id}`,
          entityType: "bond",
          title: String(b.name || b.isin || "Bond"),
          subtitle: `${b.bond_type || "BOND"} · ${b.issuer_name || ""}`,
          amountOrValue: Number(b.face_value || 0) * Number(b.quantity || 1),
          targetTab: "bonds",
        });
      }
    }
    for (const g of bullion.data) {
      if (matches([g.metal, g.purity, g.storage_location])) {
        results.push({
          id: `bul_${g.id}`,
          entityType: "bullion",
          title: `${g.metal || "Gold"} (${g.purity || ""})`,
          subtitle: `${g.weight_grams || 0}g · ${g.storage_location || "Vault"}`,
          amountOrValue: null,
          targetTab: "gold-silver",
        });
      }
    }
    for (const c of crypto.data) {
      if (matches([c.asset, c.name])) {
        results.push({
          id: `cry_${c.id}`,
          entityType: "crypto",
          title: String(c.asset || c.name || "Crypto"),
          subtitle: `${c.name || "Spot Holding"} (USD)`,
          amountOrValue: Number(c.total_value_usd || 0),
          targetTab: "crypto",
        });
      }
    }
    for (const f of fno.data) {
      if (matches([f.symbol, f.instrument_type, f.status])) {
        results.push({
          id: `fno_${f.id}`,
          entityType: "fno",
          title: String(f.symbol || "F&O Position"),
          subtitle: `${f.instrument_type || "F&O"} · ${f.status || ""}`,
          amountOrValue: Number(f.quantity || 0),
          targetTab: "fno",
        });
      }
    }
    for (const goal of goals.data) {
      if (matches([goal.title, goal.category])) {
        results.push({
          id: `goal_${goal.id}`,
          entityType: "goal",
          title: String(goal.title || "Goal"),
          subtitle: `Goal · ${goal.category || "General"}`,
          amountOrValue: Number(goal.target_amount || 0),
          targetTab: "goals",
        });
      }
    }
    for (const fm of family.data) {
      if (matches([fm.name, fm.relationship, fm.role])) {
        results.push({
          id: `fam_${fm.id}`,
          entityType: "family_member",
          title: String(fm.name || "Member"),
          subtitle: `Family · ${fm.relationship || fm.role || "Member"}`,
          amountOrValue: null,
          targetTab: "family",
        });
      }
    }
    for (const ins of insurance.data) {
      if (matches([ins.policy_name, ins.provider, ins.policy_type, ins.nominee_name])) {
        results.push({
          id: `ins_${ins.id}`,
          entityType: "insurance",
          title: String(ins.policy_name || "Insurance Policy"),
          subtitle: `${ins.policy_type} · ${ins.provider || ""}`,
          amountOrValue: Number(ins.coverage_amount || 0),
          targetTab: "wealth",
          subTab: "insurance",
        });
      }
    }
    for (const re of realEstate.data) {
      if (matches([re.name, re.property_type])) {
        results.push({
          id: `re_${re.id}`,
          entityType: "real_estate",
          title: String(re.name || "Property"),
          subtitle: `Real Estate · ${re.property_type || ""}`,
          amountOrValue: Number(re.current_valuation || 0),
          targetTab: "wealth",
          subTab: "real_estate",
        });
      }
    }
    for (const ret of retirement.data) {
      if (matches([ret.account_name, ret.scheme_type])) {
        results.push({
          id: `ret_${ret.id}`,
          entityType: "retirement",
          title: String(ret.account_name || "Retirement Account"),
          subtitle: `Retirement · ${ret.scheme_type || ""}`,
          amountOrValue: Number(ret.current_balance || 0),
          targetTab: "wealth",
          subTab: "retirement",
        });
      }
    }
    for (const doc of docs.data) {
      if (matches([doc.title, doc.document_type, doc.issuer_or_counterparty, doc.financial_year, ...(Array.isArray(doc.tags) ? doc.tags : [])])) {
        results.push({
          id: `doc_${doc.id}`,
          entityType: "document",
          title: String(doc.title || "Vault Document"),
          subtitle: `${doc.document_type} · ${doc.issuer_or_counterparty || doc.financial_year || ""}`,
          amountOrValue: null,
          targetTab: "wealth",
          subTab: "documents",
        });
      }
    }

    if (accounts.status === "ERROR") {
      return {
        errorResponse: {
          message: "Global search failed on core accounts table.",
          code: "DATABASE_UNAVAILABLE",
          status: 503 as const,
          details: { failedSources, missingSchemaSources },
        },
      };
    }

    const degraded = failedSources.length > 0 || missingSchemaSources.length > 0;
    const status = degraded ? "PARTIAL_RESULTS" : "COMPLETE";

    return {
      payload: {
        query: rawQ,
        status,
        degraded,
        failedSources,
        missingSchemaSources,
        totalMatches: results.length,
        results: results.slice(0, limit),
      },
      cacheable: failedSources.length === 0 && !degraded,
    };
      }
    );

    if ("errorResponse" in searchOutcome && searchOutcome.errorResponse) {
      const err = searchOutcome.errorResponse;
      return apiError(err.message, err.code, err.status, err.details, req);
    }

    if (searchOutcome.cacheable) {
      setTenantVersionedCache(
        userId!,
        "search",
        `${q}:${limit}`,
        cacheLookup.version,
        cacheLookup.cacheKey,
        searchOutcome.payload,
        { ttlSeconds: 60 }
      );
    }

    return apiSuccess(searchOutcome.payload, undefined, 200, req);
  },
});
