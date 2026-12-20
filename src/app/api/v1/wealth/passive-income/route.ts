import { createApiRoute } from "@/lib/backend/routeHandler";
import { apiError, apiSuccess } from "@/utils/apiResponse";
import { supabaseAdmin } from "@/utils/supabase/admin";
import { addMoney, roundMoney, sumMoney } from "@/utils/money";
import { isMissingRelationError } from "@/utils/supabaseErrors";

export const GET = createApiRoute({
  auth: "required",
  rateLimit: { limit: 60, windowSeconds: 60, keyPrefix: "passive_income_get" },
  handler: async ({ userId, req }) => {
    const [incomeRes, stockTxRes, mfTxRes, bondsRes, propRes] = await Promise.all([
      supabaseAdmin
        .from("income")
        .select("id, title, amount, category, received_date, notes")
        .eq("user_id", userId!)
        .order("received_date", { ascending: false })
        .limit(1000),
      supabaseAdmin
        .from("stock_transactions")
        .select("id, symbol, trade_type, quantity, price, total_amount, trade_date")
        .eq("user_id", userId!)
        .limit(1000),
      supabaseAdmin
        .from("mutual_fund_transactions")
        .select("id, scheme_name, transaction_type, amount, transaction_date")
        .eq("user_id", userId!)
        .limit(1000),
      supabaseAdmin
        .from("bond_holdings")
        .select("*")
        .eq("user_id", userId!),
      supabaseAdmin
        .from("real_estate_properties")
        .select("id, name, monthly_rental_income, monthly_maintenance_expense, annual_property_tax")
        .eq("user_id", userId!),
    ]);

    const optErrors = [
      incomeRes.error,
      stockTxRes.error,
      mfTxRes.error,
      bondsRes.error,
      propRes.error,
    ].find((err) => err && !isMissingRelationError(err));
    if (optErrors) {
      return apiError("Failed to aggregate passive income.", "DATABASE_ERROR", 500, undefined, req);
    }

    let confirmedDividends = 0;
    let confirmedInterestAndCoupons = 0;
    let confirmedRental = 0;

    const recentConfirmed: Array<{
      id: string;
      date: string;
      kind: "DIVIDEND" | "INTEREST_COUPON" | "RENTAL";
      title: string;
      amount: number;
      status: "CONFIRMED_RECEIVED";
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
      } else if (/\b(interest|coupon|fd|rd)\b/.test(cat) || /\b(interest|coupon|fd interest)\b/.test(title)) {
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
      if (String(st.trade_type || "").toUpperCase() === "DIVIDEND") {
        const amt = Math.max(0, roundMoney(Number(st.total_amount) || 0));
        if (amt > 0) {
          confirmedDividends = addMoney(confirmedDividends, amt);
          recentConfirmed.push({
            id: `stk_div_${st.id}`,
            date: String(st.trade_date || ""),
            kind: "DIVIDEND",
            title: `${st.symbol} Dividend`,
            amount: amt,
            status: "CONFIRMED_RECEIVED",
          });
        }
      }
    }

    for (const mf of mfTxRes.data || []) {
      if (String(mf.transaction_type || "").toUpperCase().includes("DIVIDEND")) {
        const amt = Math.max(0, roundMoney(Number(mf.amount) || 0));
        if (amt > 0) {
          confirmedDividends = addMoney(confirmedDividends, amt);
          recentConfirmed.push({
            id: `mf_div_${mf.id}`,
            date: String(mf.transaction_date || ""),
            kind: "DIVIDEND",
            title: `${mf.scheme_name || "Mutual Fund"} IDCW/Dividend`,
            amount: amt,
            status: "CONFIRMED_RECEIVED",
          });
        }
      }
    }

    // Expected annualized coupon / interest from fixed-income holdings
    let expectedAnnualBondCoupons = 0;
    for (const b of bondsRes.data || []) {
      const qty = Number(b.quantity ?? b.units ?? 1) || 1;
      const faceVal = Number(b.face_value ?? b.avg_buy_price ?? b.current_price ?? 0) || 0;
      const couponPct = Number(b.coupon_rate ?? 0) || 0;
      if (qty > 0 && faceVal > 0 && couponPct > 0) {
        expectedAnnualBondCoupons = addMoney(
          expectedAnnualBondCoupons,
          roundMoney((qty * faceVal * couponPct) / 100)
        );
      }
    }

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

    const totalConfirmedReceived = sumMoney([confirmedDividends, confirmedInterestAndCoupons, confirmedRental]);
    const totalExpectedAnnual = addMoney(expectedAnnualBondCoupons, expectedAnnualGrossRental);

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
        expectedAnnualRunRate: {
          bondCouponsAndFdInterest: expectedAnnualBondCoupons,
          grossRentalIncome: expectedAnnualGrossRental,
          netRentalAfterMaintenanceAndTax: expectedAnnualNetRental,
          totalGrossAnnual: totalExpectedAnnual,
          estimatedMonthlyAverage: roundMoney(totalExpectedAnnual / 12),
          classification: "EXPECTED_ESTIMATED",
        },
        recentConfirmed: recentConfirmed.slice(0, 25),
      },
      undefined,
      200,
      req
    );
  },
});
