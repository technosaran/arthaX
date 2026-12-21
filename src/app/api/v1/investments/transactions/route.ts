import { z } from "zod";
import { createApiRoute } from "@/lib/backend/routeHandler";
import { apiError, apiSuccess } from "@/utils/apiResponse";
import { supabaseAdmin } from "@/utils/supabase/admin";
import { invalidateUserCaches } from "@/lib/backend/cacheInvalidation";
import { roundMoney } from "@/utils/money";

const CorporateActionSchema = z.object({
  assetClass: z.enum(["STOCK", "MUTUAL_FUND"]),
  holdingId: z.string().uuid().optional().nullable(),
  symbolOrCode: z.string().trim().min(1).max(60),
  name: z.string().trim().max(160).optional(),
  exchange: z.string().trim().max(16).default("NSE"),
  type: z.enum([
    "BUY",
    "SELL",
    "DIVIDEND",
    "SPLIT",
    "BONUS",
    "RIGHTS",
    "DEMERGER",
    "BUYBACK",
    "SWITCH_IN",
    "SWITCH_OUT",
  ]),
  quantity: z.number().finite().nonnegative().default(0),
  priceOrNav: z.number().finite().nonnegative().default(0),
  amount: z.number().finite().nonnegative().optional(),
  splitRatio: z.number().finite().positive().max(1000).optional().nullable(),
  charges: z.number().finite().nonnegative().default(0),
  transactionDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  notes: z.string().max(400).optional().nullable(),
});

export const POST = createApiRoute({
  auth: "required",
  rateLimit: { limit: 40, windowSeconds: 60, failClosed: true, keyPrefix: "inv_tx_post" },
  idempotent: true,
  schema: CorporateActionSchema,
  handler: async ({ userId, body, req }) => {
    const qty = Number(body.quantity || 0);
    const price = Number(body.priceOrNav || 0);
    const totalAmt = body.amount !== undefined ? roundMoney(body.amount) : roundMoney(qty * price);

    if (body.assetClass === "STOCK") {
      const sym = body.symbolOrCode.trim().toUpperCase();
      let holdingQuery = supabaseAdmin
        .from("stock_holdings")
        .select("*")
        .eq("user_id", userId!);
      if (body.holdingId) {
        holdingQuery = holdingQuery.eq("id", body.holdingId);
      } else {
        holdingQuery = holdingQuery.eq("symbol", sym);
      }
      const { data: holding } = await holdingQuery.maybeSingle();

      if (body.type === "SELL" || body.type === "BUYBACK") {
        if (!holding || Number(holding.quantity) < qty) {
          return apiError(
            `Insufficient shares held for ${sym} to record ${body.type}.`,
            "VALIDATION_ERROR",
            422,
            undefined,
            req
          );
        }
      }

      const { data: tx, error: txErr } = await supabaseAdmin
        .from("stock_transactions")
        .insert({
          user_id: userId!,
          holding_id: holding?.id ?? body.holdingId ?? null,
          symbol: sym,
          exchange: body.exchange,
          type: body.type,
          quantity: qty,
          price,
          amount: totalAmt,
          charges: body.charges,
          brokerage_charges: body.charges,
          split_ratio: body.splitRatio ?? null,
          transaction_date: body.transactionDate,
          notes: body.notes ?? null,
        })
        .select("*")
        .single();

      if (txErr) {
        return apiError(`Failed to record stock ${body.type} entry.`, "DATABASE_ERROR", 500, undefined, req);
      }

      // Synchronize stock holding quantities & average cost deterministically
      if (holding) {
        const curQty = Number(holding.quantity || 0);
        const curAvg = Number(holding.avg_buy_price || 0);
        let nextQty = curQty;
        let nextAvg = curAvg;

        if (body.type === "BUY" || body.type === "RIGHTS") {
          const totalCost = curQty * curAvg + qty * price + body.charges;
          nextQty = curQty + qty;
          nextAvg = nextQty > 0 ? roundMoney(totalCost / nextQty) : curAvg;
        } else if (body.type === "BONUS") {
          nextQty = curQty + qty;
          nextAvg = nextQty > 0 ? roundMoney((curQty * curAvg) / nextQty) : curAvg;
        } else if (body.type === "SPLIT" && body.splitRatio && body.splitRatio > 0) {
          nextQty = Math.round(curQty * body.splitRatio * 10000) / 10000;
          nextAvg = body.splitRatio > 0 ? roundMoney(curAvg / body.splitRatio) : curAvg;
        } else if (body.type === "SELL" || body.type === "BUYBACK") {
          nextQty = Math.max(0, Math.round((curQty - qty) * 10000) / 10000);
        }

        if (nextQty <= 0 && (body.type === "SELL" || body.type === "BUYBACK")) {
          await supabaseAdmin
            .from("stock_holdings")
            .update({ quantity: 0, updated_at: new Date().toISOString() })
            .eq("id", holding.id)
            .eq("user_id", userId!);
        } else {
          await supabaseAdmin
            .from("stock_holdings")
            .update({
              quantity: nextQty,
              avg_buy_price: nextAvg,
              updated_at: new Date().toISOString(),
            })
            .eq("id", holding.id)
            .eq("user_id", userId!);
        }
      }

      await invalidateUserCaches(userId!, ["PORTFOLIO", "ANALYTICS", "TAX"]);
      return apiSuccess({ transaction: tx }, undefined, 201, req);
    }

    // MUTUAL FUND
    let mfQuery = supabaseAdmin
      .from("mutual_fund_holdings")
      .select("*")
      .eq("user_id", userId!);
    if (body.holdingId) {
      mfQuery = mfQuery.eq("id", body.holdingId);
    } else {
      mfQuery = mfQuery.eq("scheme_code", body.symbolOrCode.trim());
    }
    const { data: mfHolding } = await mfQuery.maybeSingle();

    if (body.type === "SELL" || body.type === "SWITCH_OUT") {
      if (!mfHolding || Number(mfHolding.units) < qty) {
        return apiError(
          `Insufficient mutual fund units held to record ${body.type}.`,
          "VALIDATION_ERROR",
          422,
          undefined,
          req
        );
      }
    }

    const { data: mfTx, error: mfTxErr } = await supabaseAdmin
      .from("mutual_fund_transactions")
      .insert({
        user_id: userId!,
        holding_id: mfHolding?.id ?? body.holdingId ?? null,
        scheme_code: mfHolding?.scheme_code || body.symbolOrCode.trim(),
        scheme_name: mfHolding?.scheme_name || body.name || body.symbolOrCode.trim(),
        type: body.type,
        units: qty,
        nav: price,
        amount: totalAmt,
        charges: body.charges,
        split_ratio: body.splitRatio ?? null,
        transaction_date: body.transactionDate,
        notes: body.notes ?? null,
      })
      .select("*")
      .single();

    if (mfTxErr) {
      return apiError(`Failed to record mutual fund ${body.type} entry.`, "DATABASE_ERROR", 500, undefined, req);
    }

    if (mfHolding) {
      const curUnits = Number(mfHolding.units || 0);
      const curAvg = Number(mfHolding.avg_nav || 0);
      let nextUnits = curUnits;
      let nextAvg = curAvg;

      if (body.type === "BUY" || body.type === "SWITCH_IN" || body.type === "RIGHTS") {
        const totalCost = curUnits * curAvg + totalAmt + body.charges;
        nextUnits = curUnits + qty;
        nextAvg = nextUnits > 0 ? roundMoney(totalCost / nextUnits) : curAvg;
      } else if (body.type === "BONUS") {
        nextUnits = curUnits + qty;
        nextAvg = nextUnits > 0 ? roundMoney((curUnits * curAvg) / nextUnits) : curAvg;
      } else if (body.type === "SPLIT" && body.splitRatio && body.splitRatio > 0) {
        nextUnits = Math.round(curUnits * body.splitRatio * 10000) / 10000;
        nextAvg = roundMoney(curAvg / body.splitRatio);
      } else if (body.type === "SELL" || body.type === "SWITCH_OUT") {
        nextUnits = Math.max(0, Math.round((curUnits - qty) * 10000) / 10000);
      }

      await supabaseAdmin
        .from("mutual_fund_holdings")
        .update({
          units: nextUnits,
          avg_nav: nextAvg,
          invested_amount: roundMoney(nextUnits * nextAvg),
          updated_at: new Date().toISOString(),
        })
        .eq("id", mfHolding.id)
        .eq("user_id", userId!);
    }

    await invalidateUserCaches(userId!, ["PORTFOLIO", "ANALYTICS", "TAX"]);
    return apiSuccess({ transaction: mfTx }, undefined, 201, req);
  },
});
