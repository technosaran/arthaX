import { NextResponse } from "next/server";
import { supabaseAdmin } from "@/utils/supabase/admin";
import {
  escapeTelegramHtml,
  formatPortfolioOverview,
  formatStockQuote,
  formatStocksSummary,
  getStandardInlineKeyboard,
  sendTelegramMessage,
} from "@/utils/telegram";
import { fetchStockQuote } from "@/lib/backend/marketValuation";
import { addMoney, mulMoney, roundMoney, subMoney, sumMoney } from "@/utils/money";

export async function handleTelegramPortfolioQuery(params: {
  userId: string;
  chatId: number | string;
  userName: string;
  voicePrefix: string;
  webAppUrl: string;
}) {
  const { userId, chatId, userName, voicePrefix, webAppUrl } = params;
  const [accountsRes, stocksRes, mfRes, bondsRes, bullionRes, cryptoRes] = await Promise.all([
    supabaseAdmin.from("accounts").select("balance, type, classification, is_active, archived_at").eq("user_id", userId),
    supabaseAdmin.from("stock_holdings").select("quantity, avg_buy_price, current_price").eq("user_id", userId),
    supabaseAdmin.from("mutual_fund_holdings").select("invested_amount, units, current_nav, avg_nav").eq("user_id", userId),
    supabaseAdmin.from("bond_holdings").select("quantity, avg_buy_price, invested_amount, current_price, face_value").eq("user_id", userId),
    supabaseAdmin.from("bullion_holdings").select("total_buy_price, weight_grams, quantity, metal, current_rate_per_gram").eq("user_id", userId),
    supabaseAdmin.from("crypto_holdings").select("total_value_usd, total_quantity, current_price_usd").eq("user_id", userId),
  ]);

  let liquidAssets = 0;
  let liabilitiesTotal = 0;
  (accountsRes.data || [])
    .filter((a) => a.is_active !== false && !a.archived_at)
    .forEach((a) => {
      const bal = roundMoney(Number(a.balance) || 0);
      const isLiab = a.classification === "liability" || /credit|loan/i.test(a.type || "");
      if (isLiab) {
        if (bal >= 0) {
          liabilitiesTotal = addMoney(liabilitiesTotal, bal);
        } else {
          liquidAssets = addMoney(liquidAssets, Math.abs(bal));
        }
      } else {
        liquidAssets = addMoney(liquidAssets, bal);
      }
    });

  const stocksTotal = sumMoney(
    (stocksRes.data || []).map((s) => {
      const qty = Number(s.quantity) || 0;
      if (qty <= 0) return 0;
      const unitPx = Number((s as { current_price?: number }).current_price) || Number(s.avg_buy_price) || 0;
      return mulMoney(qty, unitPx);
    })
  );
  const mfTotal = sumMoney(
    (mfRes.data || []).map((m) => {
      const units = Number(m.units) || 0;
      if (units <= 0) return 0;
      const nav = Number(m.current_nav) || Number(m.avg_nav) || 0;
      return mulMoney(units, nav);
    })
  );
  const bondsTotal = sumMoney(
    (bondsRes.data || []).map((b) => {
      const qty = Number(b.quantity ?? 1);
      if (qty <= 0) return 0;
      const face = b.face_value !== undefined && b.face_value !== null ? Number(b.face_value) : 1000;
      const fallback = b.avg_buy_price !== undefined && b.avg_buy_price !== null ? Number(b.avg_buy_price) : face;
      const p = Number(b.current_price) || fallback;
      return mulMoney(qty, p);
    })
  );
  const bullionTotal = sumMoney(
    (bullionRes.data || []).map((b) => {
      const qty = b.quantity == null ? 1 : Number(b.quantity);
      const w = Number(b.weight_grams) || 0;
      if (qty <= 0 || w <= 0) return 0;
      const liveRate = Number((b as { current_rate_per_gram?: number }).current_rate_per_gram) || 0;
      if (liveRate > 0) {
        return mulMoney(w * qty, liveRate);
      }
      return roundMoney(Number(b.total_buy_price) || 0);
    })
  );
  const cryptoUsd = sumMoney(
    (cryptoRes.data || []).map(
      (c) => Number(c.total_value_usd) || mulMoney(Number(c.total_quantity) || 0, Number(c.current_price_usd) || 0)
    )
  );

  // Strict currency separation policy (`STRICT_INR_USD_SEPARATED`): INR netWorth excludes USD crypto
  const totalAssets = addMoney(liquidAssets, sumMoney([stocksTotal, mfTotal, bondsTotal, bullionTotal]));
  const netWorth = subMoney(totalAssets, liabilitiesTotal);

  await sendTelegramMessage({
    chatId,
    text: `${voicePrefix}${formatPortfolioOverview({
      accountsTotal: liquidAssets,
      stocksTotal,
      mfTotal,
      bullionTotal,
      bondsTotal,
      cryptoUsd,
      liabilitiesTotal,
      netWorth,
      userName,
    })}`,
    replyMarkup: getStandardInlineKeyboard(webAppUrl),
  });

  return NextResponse.json({
    success: true,
    status: "portfolio_sent",
    currencyPolicy: "STRICT_INR_USD_SEPARATED",
  });
}

export async function handleTelegramStocksQuery(params: {
  userId: string;
  chatId: number | string;
  voicePrefix: string;
  webAppUrl: string;
}) {
  const { userId, chatId, voicePrefix, webAppUrl } = params;
  const { data: holdings } = await supabaseAdmin
    .from("stock_holdings")
    .select("symbol, exchange, company_name, quantity, avg_buy_price")
    .eq("user_id", userId)
    .gt("quantity", 0)
    .order("symbol", { ascending: true });

  const stockList = holdings || [];
  let totalInvested = 0;

  const mappedHoldings = stockList.map((s) => {
    const qty = Number(s.quantity) || 0;
    const avg = Number(s.avg_buy_price) || 0;
    const invested = qty * avg;
    totalInvested += invested;
    return {
      symbol: s.symbol,
      exchange: s.exchange || "NSE",
      quantity: qty,
      avg_buy_price: avg,
    };
  });

  await sendTelegramMessage({
    chatId,
    text: `${voicePrefix}${formatStocksSummary({
      holdings: mappedHoldings,
      totalInvested,
      totalCurrent: totalInvested,
      totalPnl: 0,
      totalPnlPercent: 0,
    })}`,
    replyMarkup: getStandardInlineKeyboard(webAppUrl),
  });

  return NextResponse.json({ success: true, status: "stocks_sent" });
}

export async function handleTelegramQuoteQuery(params: {
  targetSymbol: string;
  chatId: number | string;
  voicePrefix: string;
  webAppUrl: string;
}) {
  const { targetSymbol, chatId, voicePrefix, webAppUrl } = params;
  const [sym, ex] = targetSymbol.split(":");
  const cleanSym = sym.trim().toUpperCase().replace(/\.(NS|BO)$/, "");
  const exchange: "NSE" | "BSE" = ex && ex.trim().toUpperCase() === "BSE" ? "BSE" : "NSE";

  const quote = await fetchStockQuote(cleanSym, exchange);
  if (!quote || quote.currentPrice === 0) {
    await sendTelegramMessage({
      chatId,
      text:
        `${voicePrefix}⚠️ <b>Quote Not Found:</b> Could not fetch live quote for <code>${escapeTelegramHtml(cleanSym)}:${exchange}</code>.\n\n` +
        `Please check the ticker symbol (e.g. <code>RELIANCE</code>, <code>TCS</code>, <code>INFY</code>, <code>TATAMOTORS</code>).`,
    });
    return NextResponse.json({ success: false, error: "Stock quote not found" });
  }

  await sendTelegramMessage({
    chatId,
    text: `${voicePrefix}${formatStockQuote(quote)}`,
    replyMarkup: getStandardInlineKeyboard(webAppUrl),
  });

  return NextResponse.json({ success: true, status: "quote_sent", symbol: cleanSym });
}
