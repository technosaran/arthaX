import { createApiRoute } from "@/lib/backend/routeHandler";
import { apiError, apiSuccess } from "@/utils/apiResponse";
import { supabaseAdmin } from "@/utils/supabase/admin";
import { isMissingRelationError } from "@/utils/supabaseErrors";

export interface NomineeCoverageRow {
  assetClass: string;
  id: string;
  name: string;
  nomineeName: string | null;
  nomineeRelation: string | null;
  nomineeSharePct: number | null;
  hasNominee: boolean;
}

export const GET = createApiRoute({
  auth: "required",
  rateLimit: { limit: 60, windowSeconds: 60, keyPrefix: "wealth_nominees_get" },
  handler: async ({ userId, req }) => {
    const safeFetch = async (table: string) => {
      try {
        const res = await supabaseAdmin.from(table).select("*").eq("user_id", userId!).limit(200);
        if (res.error && !isMissingRelationError(res.error)) return { data: [], error: res.error };
        return { data: (res.data || []) as Array<Record<string, unknown>>, error: null };
      } catch {
        return { data: [] as Array<Record<string, unknown>>, error: null };
      }
    };

    const [accounts, insurance, retirement, fds, realEstate, stocks, mfs, bonds, docs] =
      await Promise.all([
        safeFetch("accounts"),
        safeFetch("insurance_policies"),
        safeFetch("retirement_accounts"),
        safeFetch("fixed_deposits"),
        safeFetch("real_estate_properties"),
        safeFetch("stock_holdings"),
        safeFetch("mutual_fund_holdings"),
        safeFetch("bond_holdings"),
        safeFetch("financial_document_vault"),
      ]);

    if (accounts.error) {
      return apiError("Failed to compute nominee coverage matrix.", "DATABASE_ERROR", 500, undefined, req);
    }

    const items: NomineeCoverageRow[] = [];
    const pushRows = (
      assetClass: string,
      rows: Array<Record<string, unknown>>,
      getName: (r: Record<string, unknown>) => string
    ) => {
      for (const r of rows) {
        const nom = typeof r.nominee_name === "string" && r.nominee_name.trim() ? r.nominee_name.trim() : null;
        items.push({
          assetClass,
          id: String(r.id),
          name: getName(r),
          nomineeName: nom,
          nomineeRelation:
            typeof r.nominee_relation === "string" && r.nominee_relation.trim()
              ? r.nominee_relation.trim()
              : null,
          nomineeSharePct:
            r.nominee_share_pct !== null && r.nominee_share_pct !== undefined
              ? Number(r.nominee_share_pct)
              : null,
          hasNominee: Boolean(nom),
        });
      }
    };

    pushRows("BANK_ACCOUNT", accounts.data.filter((a) => String(a.last_four || "") !== "CASH"), (a) => String(a.name || "Account"));
    pushRows("INSURANCE", insurance.data, (i) => String(i.policy_name || "Policy"));
    pushRows("RETIREMENT", retirement.data, (r) => String(r.account_name || "Retirement"));
    pushRows("FIXED_DEPOSIT", fds.data, (f) => String(f.deposit_name || f.bank_name || "FD"));
    pushRows("REAL_ESTATE", realEstate.data, (p) => String(p.name || "Property"));
    pushRows("STOCK", stocks.data, (s) => String(s.symbol || "Stock"));
    pushRows("MUTUAL_FUND", mfs.data, (m) => String(m.scheme_name || "Mutual Fund"));
    pushRows("BOND", bonds.data, (b) => String(b.name || b.bond_name || b.isin || "Bond"));

    const coveredCount = items.filter((i) => i.hasNominee).length;
    const missingCount = items.length - coveredCount;
    const coveragePct = items.length > 0 ? Math.round((coveredCount / items.length) * 1000) / 10 : 100;

    const estateDocs = docs.data.filter(
      (d) => String(d.document_type || "").toUpperCase() === "ESTATE_NOMINEE" || Boolean(d.nominee_or_beneficiary)
    );

    return apiSuccess(
      {
        summary: {
          totalAssetsTracked: items.length,
          coveredCount,
          missingCount,
          coveragePct,
          estateDocumentsCount: estateDocs.length,
        },
        items,
        estateDocuments: estateDocs,
      },
      undefined,
      200,
      req
    );
  },
});
