import { createApiRoute } from "@/lib/backend/routeHandler";
import { apiError, apiSuccess } from "@/utils/apiResponse";
import { supabaseAdmin } from "@/utils/supabase/admin";
import { addMoney, roundMoney, sumMoney } from "@/utils/money";
import { isMissingRelationError } from "@/utils/supabaseErrors";
import { getLocalDateString } from "@/utils/monthUtils";

export const GET = createApiRoute({
  auth: "required",
  rateLimit: { limit: 60, windowSeconds: 60, keyPrefix: "passive_income_get" },
  handler: async ({ userId, req }) => {
    const [
      incomeRes,
      stockTxRes,
      mfTxRes,
      bondsRes,
      bondTxRes,
      propRes,
      fdRes,
      stockHoldingsRes,
    ] = await Promise.all([
      supabaseAdmin
        .from("income")
        .select("id, title, amount, category, received_date, notes")
        .eq("user_id", userId!)
        .order("received_date", { ascending: false })
        .limit(1000),
      supabaseAdmin
        .from("stock_transactions")
        .select("id, symbol, type, amount, quantity, price, transaction_date, notes")
        .eq("user_id", userId!)
        .limit(1000),
      supabaseAdmin
        .from("mutual_fund_transactions")
        .select("id, scheme_name, type, amount, transaction_date, notes")
        .eq("user_id", userId!)
        .limit(1000),
      supabaseAdmin
        .from("bond_holdings")
        .select("id, quantity, face_value, avg_buy_price, current_price, coupon_rate")
        .eq("user_id", userId!),
      supabaseAdmin
        .from("bond_transactions")
        .select("id, bond_name, isin, type, amount, transaction_date")
        .eq("user_id", userId!)
        .limit(1000),
      supabaseAdmin
        .from("real_estate_properties")
        .select("id, name, monthly_rental_income, monthly_maintenance_expense, annual_property_tax")
        .eq("user_id", userId!),
      supabaseAdmin
        .from("fixed_deposits")
        .select("id, bank_name, deposit_name, principal_amount, interest_rate_pct, payout_method, status")
        .eq("user_id", userId!),
      supabaseAdmin
        .from("stock_holdings")
        .select("id, quantity, avg_buy_price")
        .eq("user_id", userId!),
    ]);

    const tableResults = [
      { table: "income", res: incomeRes },
      { table: "stock_transactions", res: stockTxRes },
      { table: "mutual_fund_transactions", res: mfTxRes },
      { table: "bond_holdings", res: bondsRes },
      { table: "bond_transactions", res: bondTxRes },
      { table: "real_estate_properties", res: propRes },
      { table: "fixed_deposits", res: fdRes },
      { table: "stock_holdings", res: stockHoldingsRes },
    ];
    const optErrors = tableResults
      .map((entry) => entry.res.error)
      .find((err) => err && !isMissingRelationError(err));
    if (optErrors) {
      return apiError("Failed to aggregate passive income.", "DATABASE_ERROR", 500, undefined, req);
    }
    const missingSchemaSources = tableResults
      .filter((entry) => entry.res.error && isMissingRelationError(entry.res.error))
      .map((entry) => entry.table);

    const today = getLocalDateString(new Date(), "Asia/Kolkata");
    let confirmedDividends = 0;
    let declaredDividends = 0;
    let confirmedInterestAndCoupons = 0;
    let confirmedRental = 0;

    const recentConfirmed: Array<{
      id: string;
      date: string;
      kind: "DIVIDEND" | "INTEREST_COUPON" | "RENTAL";
      title: string;
      amount: number;
      status: "CONFIRMED_RECEIVED" | "DECLARED_UPCOMING";
    }> = [];

    for (const row of incomeRes.data || []) {
      const cat = String(row.category || "").toLowerCase();
      const title = String(row.title || "").toLowerCase();
      const amt = Math.max(0, roundMoney(Number(row.amount) || 0));
      if (amt <= 0) continue;

      if (/\b(dividend|div)\b/.test(cat) || /\b(dividend)\b/.test(title)) {
        confirmedDividends = addMoney(confirmedDividends, amt);
        recentConfirmed.push({
          id: `inc_${row.id}`,
          date: String(row.received_date || ""),
          kind: "DIVIDEND",
          title: row.title || "Dividend Income",
          amount: amt,
          status: "CONFIRMED_RECEIVED",
        });
      } else if (
        /\b(interest|coupon|fd|rd)\b/.test(cat) ||
        /\b(interest|coupon|fd interest)\b/.test(title)
      ) {
        confirmedInterestAndCoupons = addMoney(confirmedInterestAndCoupons, amt);
        recentConfirmed.push({
          id: `inc_${row.id}`,
          date: String(row.received_date || ""),
          kind: "INTEREST_COUPON",
          title: row.title || "Interest / Coupon",
          amount: amt,
          status: "CONFIRMED_RECEIVED",
        });
      } else if (/\b(rent|rental)\b/.test(cat) || /\b(rent|rental)\b/.test(title)) {
        confirmedRental = addMoney(confirmedRental, amt);
        recentConfirmed.push({
          id: `inc_${row.id}`,
          date: String(row.received_date || ""),
          kind: "RENTAL",
          title: row.title || "Rental Income",
          amount: amt,
          status: "CONFIRMED_RECEIVED",
        });
      }
    }

    for (const st of stockTxRes.data || []) {
      const row = st as Record<string, unknown>;
      const txType = String(row.type || row.trade_type || "").toUpperCase();
      if (txType === "DIVIDEND") {
        const rawAmt =
          Number(row.amount ?? row.total_amount ?? 0) ||
          (Number(row.quantity) || 0) * (Number(row.price) || 0);
        const amt = Math.max(0, roundMoney(rawAmt));
        if (amt <= 0) continue;
        const txDate = String(row.transaction_date || row.trade_date || "").slice(0, 10);
        const isDeclaredFuture =
          (Boolean(txDate) && txDate > today) ||
          /\bdeclared\b/i.test(String(row.notes || ""));
        if (isDeclaredFuture) {
          declaredDividends = addMoney(declaredDividends, amt);
        } else {
          confirmedDividends = addMoney(confirmedDividends, amt);
        }
        recentConfirmed.push({
          id: `stk_div_${String(row.id)}`,
          date: txDate,
          kind: "DIVIDEND",
          title: `${String(row.symbol || "Stock")} Dividend`,
          amount: amt,
          status: isDeclaredFuture ? "DECLARED_UPCOMING" : "CONFIRMED_RECEIVED",
        });
      }
    }

    for (const mf of mfTxRes.data || []) {
      const row = mf as Record<string, unknown>;
      const txType = String(row.type || row.transaction_type || "").toUpperCase();
      if (txType.includes("DIVIDEND") || txType === "DRIP") {
        const amt = Math.max(0, roundMoney(Number(row.amount ?? row.total_amount ?? 0) || 0));
        if (amt <= 0) continue;
        const txDate = String(row.transaction_date || "").slice(0, 10);
        const isDeclaredFuture =
          (Boolean(txDate) && txDate > today) ||
          /\bdeclared\b/i.test(String(row.notes || ""));
        if (isDeclaredFuture) {
          declaredDividends = addMoney(declaredDividends, amt);
        } else {
          confirmedDividends = addMoney(confirmedDividends, amt);
        }
        recentConfirmed.push({
          id: `mf_div_${String(row.id)}`,
          date: txDate,
          kind: "DIVIDEND",
          title: `${String(row.scheme_name || "Mutual Fund")} IDCW/Dividend`,
          amount: amt,
          status: isDeclaredFuture ? "DECLARED_UPCOMING" : "CONFIRMED_RECEIVED",
        });
      }
    }

    for (const bt of bondTxRes.data || []) {
      const txType = String(bt.type || "").toUpperCase();
      if (txType === "COUPON_PAYOUT" || txType === "INTEREST") {
        const amt = Math.max(0, roundMoney(Number(bt.amount) || 0));
        if (amt > 0) {
          confirmedInterestAndCoupons = addMoney(confirmedInterestAndCoupons, amt);
          recentConfirmed.push({
            id: `bond_cpn_${bt.id}`,
            date: String(bt.transaction_date || "").slice(0, 10),
            kind: "INTEREST_COUPON",
            title: `${bt.bond_name || bt.isin || "Bond"} Coupon`,
            amount: amt,
            status: "CONFIRMED_RECEIVED",
          });
        }
      }
    }

    // Expected annualized coupon / interest from bonds + SGBs + Active FDs
    let expectedAnnualBondCoupons = 0;
    for (const b of bondsRes.data || []) {
      const row = b as Record<string, unknown>;
      const qty = Number(row.quantity ?? row.units ?? 1) || 1;
      const faceVal = Number(b.face_value ?? b.avg_buy_price ?? b.current_price ?? 0) || 0;
      const couponPct = Number(b.coupon_rate ?? 0) || 0;
      if (qty > 0 && faceVal > 0 && couponPct > 0) {
        expectedAnnualBondCoupons = addMoney(
          expectedAnnualBondCoupons,
          roundMoney((qty * faceVal * couponPct) / 100)
        );
      }
    }

    let expectedAnnualFdInterest = 0;
    for (const fd of fdRes.data || []) {
      if (String(fd.status || "ACTIVE").toUpperCase() !== "ACTIVE") continue;
      const p = Number(fd.principal_amount) || 0;
      const r = Number(fd.interest_rate_pct) || 0;
      if (p > 0 && r > 0) {
        expectedAnnualFdInterest = addMoney(expectedAnnualFdInterest, roundMoney((p * r) / 100));
      }
    }

    const expectedFixedIncomeInterest = addMoney(expectedAnnualBondCoupons, expectedAnnualFdInterest);

    // Expected annualized net rental from Real Estate properties
    const expectedAnnualGrossRental = sumMoney(
      (propRes.data || []).map((p) => roundMoney((Number(p.monthly_rental_income) || 0) * 12))
    );
    const expectedAnnualNetRental = sumMoney(
      (propRes.data || []).map((p) =>
        Math.max(
          0,
          roundMoney(
            ((Number(p.monthly_rental_income) || 0) - (Number(p.monthly_maintenance_expense) || 0)) * 12 -
              (Number(p.annual_property_tax) || 0)
          )
        )
      )
    );

    const stockPortfolioMarketVal = sumMoney(
      (stockHoldingsRes.data || []).map((h) => {
        const row = h as Record<string, unknown>;
        return roundMoney(
          (Number(row.quantity) || 0) *
            (Number(row.current_price ?? row.avg_buy_price ?? row.avg_price) || 0)
        );
      })
    );
    const dividendYieldPct =
      stockPortfolioMarketVal > 0
        ? Math.round((confirmedDividends / stockPortfolioMarketVal) * 10000) / 100
        : null;

    const totalConfirmedReceived = sumMoney([confirmedDividends, confirmedInterestAndCoupons, confirmedRental]);
    const totalExpectedAnnual = addMoney(expectedFixedIncomeInterest, expectedAnnualGrossRental);

    recentConfirmed.sort((a, b) => b.date.localeCompare(a.date));

    return apiSuccess(
      {
        confirmedReceived: {
          dividends: confirmedDividends,
          interestAndCoupons: confirmedInterestAndCoupons,
          rentalIncome: confirmedRental,
          total: totalConfirmedReceived,
          classification: "CONFIRMED_RECEIVED",
        },
        declaredIncome: {
          dividends: declaredDividends,
          classification: "DECLARED_UPCOMING",
        },
        expectedAnnualRunRate: {
          bondCouponsAndFdInterest: expectedFixedIncomeInterest,
          bondCouponsAnnual: expectedAnnualBondCoupons,
          fdInterestAnnual: expectedAnnualFdInterest,
          grossRentalIncome: expectedAnnualGrossRental,
          netRentalAfterMaintenanceAndTax: expectedAnnualNetRental,
          totalGrossAnnual: totalExpectedAnnual,
          estimatedMonthlyAverage: roundMoney(totalExpectedAnnual / 12),
          classification: "EXPECTED_ESTIMATED",
        },
        dividendYieldPct,
        recentConfirmed: recentConfirmed.slice(0, 25),
        degraded: missingSchemaSources.length > 0,
        missingSchemaSources,
        dataCompleteness: missingSchemaSources.length > 0 ? "PARTIAL" : "COMPLETE",
      },
      undefined,
      200,
      req
    );
  },
});
