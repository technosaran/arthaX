import { NextResponse } from "next/server";
import { supabaseAdmin } from "@/utils/supabase/admin";
import type { AccountSummary } from "@/utils/expenseParser";
import type { ParsedFinancialAI } from "@/utils/gemini";
import { generateFinancialAnswer } from "@/utils/gemini";
import { buildLiveUserRagContext } from "@/utils/financialRag";
import {
  sendTelegramMessage,
  escapeTelegramHtml,
  sanitizeTelegramAiHtml,
  formatRecentExpenses,
  formatSpendingSummary,
  formatBudgetSetConfirmation,
  formatStockAddConfirmation,
  formatMutualFundsSummary,
  formatBullionSummary,
  getStandardInlineKeyboard,
  formatCurrencyINR,
} from "@/utils/telegram";
import { invalidateCachedData, getUserCacheKey, CACHE_KEYS } from "@/utils/redis";
import { invalidateUserCaches } from "@/lib/backend/cacheInvalidation";
import { getLocalDateString, getCurrentMonthYear, formatMonthDisplay } from "@/utils/monthUtils";
import { safeServerErrorMessage } from "@/utils/apiResponse";
import { logger } from "@/utils/logger";

export async function handleTelegramChartCommand(params: {
  userId: string;
  chatId: number | string;
  voicePrefix: string;
  webAppUrl: string;
}) {
  const { userId, chatId, voicePrefix, webAppUrl } = params;
  const currentMonth = getCurrentMonthYear();
  const monthStart = `${currentMonth}-01`;
  const today = getLocalDateString(new Date(), "Asia/Kolkata");
  const monthName = formatMonthDisplay(currentMonth);

  const { data: monthExpenses } = await supabaseAdmin
    .from("expenses")
    .select("amount, category")
    .eq("user_id", userId)
    .gte("expense_date", monthStart)
    .lte("expense_date", today);

  const categoryTotals: Record<string, number> = {};
  let totalSpent = 0;

  (monthExpenses || []).forEach((e) => {
    const amt = Number(e.amount) || 0;
    totalSpent += amt;
    categoryTotals[e.category] = (categoryTotals[e.category] || 0) + amt;
  });

  const sortedCategories = Object.entries(categoryTotals).sort((a, b) => b[1] - a[1]);

  if (sortedCategories.length === 0 || totalSpent === 0) {
    await sendTelegramMessage({
      chatId,
      text:
        `${voicePrefix}📊 <b>No expenses recorded for ${escapeTelegramHtml(monthName)} yet!</b>\n\n` +
        `Start logging expenses by voice, photo, or text (e.g. <code>Dinner 450 HDFC</code>) to generate your visual spending chart.`,
      replyMarkup: getStandardInlineKeyboard(webAppUrl),
    });
    return NextResponse.json({ status: "chart_empty" });
  }

  const topCat = sortedCategories[0];
  const caption =
    `${voicePrefix}📈 <b>Spending Breakdown (${escapeTelegramHtml(monthName)})</b>\n\n` +
    `💰 <b>Total Spent:</b> ${formatCurrencyINR(totalSpent)}\n` +
    `🏆 <b>Top Expense:</b> ${escapeTelegramHtml(topCat[0])} (${formatCurrencyINR(topCat[1])})\n` +
    `🧾 <b>Transactions:</b> ${monthExpenses?.length || 0}\n\n`;

  const barLines = sortedCategories.slice(0, 8).map(([cat, amt]) => {
    const pct = Math.round((amt / totalSpent) * 100);
    const filled = Math.max(1, Math.min(10, Math.round(pct / 10)));
    const bar = `${"█".repeat(filled)}${"░".repeat(10 - filled)}`;
    return `<code>${bar}</code> <b>${escapeTelegramHtml(cat)}</b> — ${formatCurrencyINR(amt)} (${pct}%)`;
  });

  await sendTelegramMessage({
    chatId,
    text:
      `${caption}<b>Category Chart:</b>\n` +
      barLines.join("\n") +
      `\n\n<i>⚡ Rendered locally by arthaX (zero third-party data sharing)</i>`,
    replyMarkup: getStandardInlineKeyboard(webAppUrl),
  });

  return NextResponse.json({ success: true, status: "chart_sent" });
}

export async function handleTelegramAddStockCommand(params: {
  userId: string;
  chatId: number | string;
  voicePrefix: string;
  webAppUrl: string;
  isFamilyMemberChat: boolean;
  addStockMatch: RegExpMatchArray | null;
  aiMediaParsed: ParsedFinancialAI | null;
}) {
  const { userId, chatId, voicePrefix, webAppUrl, isFamilyMemberChat, addStockMatch, aiMediaParsed } = params;
  if (isFamilyMemberChat) {
    await sendTelegramMessage({
      chatId,
      text: "🔒 Only the primary account owner can modify stock holdings.",
    });
    return NextResponse.json({ status: "forbidden_family_scope" });
  }
  const sym = (addStockMatch ? addStockMatch[1] : aiMediaParsed?.symbol)!.toUpperCase().trim();
  const qty = addStockMatch ? parseFloat(addStockMatch[2]) : aiMediaParsed?.quantity || 1;
  const price = addStockMatch ? parseFloat(addStockMatch[3]) : aiMediaParsed?.price || 0;
  if (!Number.isFinite(qty) || qty <= 0 || !Number.isFinite(price) || price <= 0) {
    await sendTelegramMessage({
      chatId,
      text: `${voicePrefix}⚠️ <b>Invalid stock quantity or price.</b> Please use finite positive numbers.`,
      replyMarkup: getStandardInlineKeyboard(webAppUrl),
    });
    return NextResponse.json({ success: false, error: "Invalid stock quantity or price" }, { status: 400 });
  }
  const exchange = ((addStockMatch?.[4] || aiMediaParsed?.exchange || "NSE").toUpperCase() === "BSE"
    ? "BSE"
    : "NSE") as "NSE" | "BSE";

  const { data: existing, error: stockLookupErr } = await supabaseAdmin
    .from("stock_holdings")
    .select("id, quantity, avg_buy_price, updated_at")
    .eq("user_id", userId)
    .eq("symbol", sym)
    .eq("exchange", exchange)
    .maybeSingle();

  if (stockLookupErr) {
    logger.error("Failed looking up stock holding via Telegram", "TelegramWebhook", stockLookupErr, { userId });
    return NextResponse.json(
      { success: false, error: safeServerErrorMessage(stockLookupErr, "Failed to look up stock holding") },
      { status: 500 }
    );
  }

  let holdingId = existing?.id;
  const createdNewStockHolding = !existing;
  const newQty = existing ? (Number(existing.quantity) || 0) + qty : qty;

  if (existing) {
    const existingQty = Number(existing.quantity) || 0;
    const existingAvg = Number(existing.avg_buy_price) || 0;
    const newAvg = newQty > 0 ? (existingQty * existingAvg + qty * price) / newQty : price;

    const { error: stockUpdErr } = await supabaseAdmin
      .from("stock_holdings")
      .update({
        quantity: newQty,
        avg_buy_price: +newAvg.toFixed(2),
        updated_at: new Date().toISOString(),
      })
      .eq("id", existing.id)
      .eq("user_id", userId)
      .eq("quantity", existing.quantity);

    if (stockUpdErr) {
      logger.error("Failed updating stock holding via Telegram", "TelegramWebhook", stockUpdErr, { userId });
      return NextResponse.json(
        { success: false, error: safeServerErrorMessage(stockUpdErr, "Failed to update stock holding") },
        { status: 500 }
      );
    }
  } else {
    const { data: newHolding, error: stockInsErr } = await supabaseAdmin
      .from("stock_holdings")
      .insert({
        user_id: userId,
        symbol: sym,
        exchange,
        company_name: sym,
        quantity: qty,
        avg_buy_price: price,
      })
      .select("id")
      .single();

    if (stockInsErr || !newHolding?.id) {
      logger.error("Failed creating stock holding via Telegram", "TelegramWebhook", stockInsErr, { userId });
      return NextResponse.json(
        { success: false, error: safeServerErrorMessage(stockInsErr, "Failed to create stock holding") },
        { status: 500 }
      );
    }
    holdingId = newHolding.id;
  }

  if (holdingId) {
    const today = getLocalDateString(new Date(), "Asia/Kolkata");
    const { error: stockTxErr } = await supabaseAdmin.from("stock_transactions").insert({
      user_id: userId,
      holding_id: holdingId,
      symbol: sym,
      exchange,
      type: "BUY",
      quantity: qty,
      price,
      transaction_date: today,
      notes: "Recorded via Telegram",
    });
    if (stockTxErr) {
      logger.error("Failed recording stock transaction via Telegram; rolling back", "TelegramWebhook", stockTxErr, { userId });
      if (createdNewStockHolding) {
        await supabaseAdmin.from("stock_holdings").delete().eq("id", holdingId).eq("user_id", userId);
      } else if (existing) {
        await supabaseAdmin
          .from("stock_holdings")
          .update({
            quantity: existing.quantity,
            avg_buy_price: existing.avg_buy_price,
            updated_at: existing.updated_at,
          })
          .eq("id", existing.id)
          .eq("user_id", userId)
          .eq("quantity", newQty);
      }
      return NextResponse.json(
        { success: false, error: safeServerErrorMessage(stockTxErr, "Failed to record stock transaction") },
        { status: 500 }
      );
    }
  }

  await invalidateUserCaches(userId, ["STOCKS", "PORTFOLIO", "ANALYTICS"]);

  await sendTelegramMessage({
    chatId,
    text: `${voicePrefix}${formatStockAddConfirmation({ symbol: sym, quantity: qty, price, exchange })}`,
    replyMarkup: getStandardInlineKeyboard(webAppUrl),
  });

  return NextResponse.json({ success: true, status: "stock_added" });
}

export async function handleTelegramMfCommand(params: {
  userId: string;
  chatId: number | string;
  voicePrefix: string;
  webAppUrl: string;
  isFamilyMemberChat: boolean;
}) {
  const { userId, chatId, voicePrefix, webAppUrl, isFamilyMemberChat } = params;
  if (isFamilyMemberChat) {
    await sendTelegramMessage({
      chatId,
      text: "🔒 Only the primary account owner can view owner mutual fund holdings.",
    });
    return NextResponse.json({ status: "forbidden_family_scope" });
  }
  const { data: holdings } = await supabaseAdmin
    .from("mutual_fund_holdings")
    .select("scheme_name, units, avg_nav, current_nav, invested_amount, is_sip_active, sip_amount")
    .eq("user_id", userId)
    .gt("units", 0)
    .order("invested_amount", { ascending: false });

  const mfList = holdings || [];
  let totalInvested = 0;
  let totalCurrent = 0;

  const mapped = mfList.map((m) => {
    const inv = Number(m.invested_amount) || 0;
    const units = Number(m.units) || 0;
    const nav = Number(m.current_nav) || Number(m.avg_nav) || 0;
    const curVal = units * nav || inv;
    totalInvested += inv;
    totalCurrent += curVal;
    return {
      scheme_name: m.scheme_name,
      units,
      avg_nav: Number(m.avg_nav) || 0,
      current_nav: Number(m.current_nav) || undefined,
      invested_amount: inv,
      is_sip_active: m.is_sip_active,
      sip_amount: Number(m.sip_amount) || 0,
    };
  });

  const totalPnl = totalCurrent - totalInvested;

  await sendTelegramMessage({
    chatId,
    text: `${voicePrefix}${formatMutualFundsSummary({
      holdings: mapped,
      totalInvested,
      totalCurrent,
      totalPnl,
    })}`,
    replyMarkup: getStandardInlineKeyboard(webAppUrl),
  });

  return NextResponse.json({ success: true, status: "mf_sent" });
}

export async function handleTelegramBullionCommand(params: {
  userId: string;
  chatId: number | string;
  voicePrefix: string;
  webAppUrl: string;
  isFamilyMemberChat: boolean;
}) {
  const { userId, chatId, voicePrefix, webAppUrl, isFamilyMemberChat } = params;
  if (isFamilyMemberChat) {
    await sendTelegramMessage({
      chatId,
      text: "🔒 Only the primary account owner can view owner bullion holdings.",
    });
    return NextResponse.json({ status: "forbidden_family_scope" });
  }
  const { data: holdings } = await supabaseAdmin
    .from("bullion_holdings")
    .select("metal, weight_grams, total_buy_price, purity, quantity")
    .eq("user_id", userId);

  let goldGrams = 0;
  let goldValue = 0;
  let silverGrams = 0;
  let silverValue = 0;

  (holdings || []).forEach((b) => {
    const qty = b.quantity == null ? 1 : Number(b.quantity);
    const weightPer = Number(b.weight_grams) || 0;
    if (qty <= 0 || weightPer <= 0) return;
    const w = weightPer * qty;
    const val = Number(b.total_buy_price) || 0;
    if (b.metal === "GOLD") {
      goldGrams += w;
      goldValue += val > 0 ? val : w * 8000;
    } else if (b.metal === "SILVER") {
      silverGrams += w;
      silverValue += val > 0 ? val : w * 95;
    }
  });

  const totalValue = goldValue + silverValue;

  await sendTelegramMessage({
    chatId,
    text: `${voicePrefix}${formatBullionSummary({
      goldGrams,
      goldValue,
      silverGrams,
      silverValue,
      totalValue,
    })}`,
    replyMarkup: getStandardInlineKeyboard(webAppUrl),
  });

  return NextResponse.json({ success: true, status: "bullion_sent" });
}

export function isTelegramSetBudgetText(rawText: string): boolean {
  const trimmed = rawText.trim();
  if (!trimmed) return false;
  if (/^\/setbudget(?:\s|$)/i.test(trimmed)) return true;
  // Don't hijack "/budget" or "/budgets" or "my budget" overview queries
  if (/^\/budgets?\s*$/i.test(trimmed)) return false;
  if (
    /^(?:set|update|change)\s+(?:a\s+|my\s+)?(?:.+\s+)?budget(?:\s+for)?\b/i.test(trimmed) ||
    /^(?:\/?budget)\s+(?:for\s+)?(?:rs\.?|inr|₹)?\s*[0-9,]+(?:\.[0-9]+)?\s+(?:for\s+)?[a-zA-Z&][a-zA-Z\s&]*$/i.test(trimmed) ||
    /^(?:\/?budget)\s+(?:for\s+)?[a-zA-Z&][a-zA-Z\s&]*?\s*(?:to|is|at|=|for)?\s*(?:rs\.?|inr|₹)?\s*[0-9,]+(?:\.[0-9]+)?$/i.test(trimmed)
  ) {
    return true;
  }
  return false;
}

export function parseTelegramSetBudgetInput(rawText: string): { category: string; amount: number } | null {
  let clean = rawText
    .trim()
    .replace(/^\/setbudget\s*/i, "")
    .replace(/^\/budget\s*/i, "")
    .replace(/^(?:set|update|change)\s+(?:a\s+|my\s+)?/i, "")
    .trim();

  // Pattern 1: "<category> budget [to|=|at|for] <amount>" (e.g. "rent budget 10", "food budget to 8000")
  const catBudgetAmt = clean.match(
    /^([a-zA-Z&][a-zA-Z\s&]*?)\s+budget\s*(?:to|is|at|=|for)?\s*(?:rs\.?|inr|₹)?\s*([0-9,]+(?:\.[0-9]+)?)$/i
  );
  if (catBudgetAmt) {
    return {
      category: catBudgetAmt[1].trim(),
      amount: parseFloat(catBudgetAmt[2].replace(/,/g, "")),
    };
  }

  // Strip leading "budget [for]" (e.g. "budget 100 food", "budget for food 5000", "set budget food 8000")
  clean = clean.replace(/^budget\s*(?:for\s+)?/i, "").trim();

  // Pattern 2: "<amount> [for] <category>" (e.g. "100 food", "₹5,000 for groceries")
  const amtBeforeCat = clean.match(
    /^(?:rs\.?|inr|₹)?\s*([0-9,]+(?:\.[0-9]+)?)\s*(?:for|on|in)?\s+([a-zA-Z&][a-zA-Z\s&]*)$/i
  );
  if (amtBeforeCat) {
    return {
      category: amtBeforeCat[2].trim(),
      amount: parseFloat(amtBeforeCat[1].replace(/,/g, "")),
    };
  }

  // Pattern 3: "<category> [to|=|at|for] <amount>" (e.g. "Food 8000", "rent to 15000")
  const catBeforeAmt = clean.match(
    /^([a-zA-Z&][a-zA-Z\s&]*?)\s*(?:to|is|at|=|for)?\s*(?:rs\.?|inr|₹)?\s*([0-9,]+(?:\.[0-9]+)?)$/i
  );
  if (catBeforeAmt) {
    return {
      category: catBeforeAmt[1].trim(),
      amount: parseFloat(catBeforeAmt[2].replace(/,/g, "")),
    };
  }

  return null;
}

export async function handleTelegramSetBudgetCommand(params: {
  userId: string;
  chatId: number | string;
  rawText: string;
  voicePrefix: string;
  webAppUrl: string;
  isFamilyMemberChat: boolean;
  aiMediaParsed: ParsedFinancialAI | null;
}) {
  const { userId, chatId, rawText, voicePrefix, webAppUrl, isFamilyMemberChat, aiMediaParsed } = params;
  if (isFamilyMemberChat) {
    await sendTelegramMessage({
      chatId,
      text: "🔒 Only the primary account owner can modify monthly budgets.",
    });
    return NextResponse.json({ status: "forbidden_family_scope" });
  }
  let catInput = aiMediaParsed?.category || "";
  let amt = aiMediaParsed?.amount || 0;

  if (!catInput || !Number.isFinite(amt) || amt <= 0) {
    const parsed = parseTelegramSetBudgetInput(rawText);
    if (parsed) {
      catInput = parsed.category;
      amt = parsed.amount;
    }
  }

  const MAX_TELEGRAM_BUDGET = 10_000_000;
  if (!catInput || catInput.length > 60 || !Number.isFinite(amt) || amt <= 0 || amt > MAX_TELEGRAM_BUDGET) {
    await sendTelegramMessage({
      chatId,
      text:
        `${voicePrefix}🎯 <b>Set Category Budget:</b>\n\nUse format: <code>/setbudget &lt;Category&gt; &lt;Amount&gt;</code>\n\n` +
        `<b>Examples:</b>\n` +
        `• <code>/setbudget Food 8000</code>\n` +
        `• <code>/setbudget Shopping 5000</code>\n` +
        `• <code>/setbudget Transport 3000</code>`,
    });
    return NextResponse.json({ status: "setbudget_prompted" });
  }

  const standardCategories = [
    "Food & Dining",
    "Groceries & Essentials",
    "Transport & Fuel",
    "Utilities & Bills",
    "Housing & Rent",
    "Shopping & Lifestyle",
    "Electronics & Gadgets",
    "Health & Medical",
    "Fitness & Sports",
    "Entertainment & OTT",
    "Subscriptions & SaaS",
    "Personal Care & Grooming",
    "Education & Learning",
    "Vehicle & Servicing",
    "Investments & Wealth",
    "Family & Child Care",
    "Gifts & Celebrations",
    "Other & Contingency",
  ];

  const resolvedCat = standardCategories.find((c) => c.toLowerCase().includes(catInput.toLowerCase())) || catInput;
  const currentMonth = getCurrentMonthYear();
  const monthName = formatMonthDisplay(currentMonth);

  const { data: existing } = await supabaseAdmin
    .from("budgets")
    .select("id")
    .eq("user_id", userId)
    .eq("category", resolvedCat)
    .eq("month_year", currentMonth)
    .maybeSingle();

  if (existing?.id) {
    const { error: budgetUpdErr } = await supabaseAdmin
      .from("budgets")
      .update({ amount: amt })
      .eq("id", existing.id)
      .eq("user_id", userId);
    if (budgetUpdErr) {
      logger.error("Failed to update budget from Telegram webhook", "TelegramWebhook", budgetUpdErr, {
        userId,
        resolvedCat,
      });
      return NextResponse.json({ success: false, error: "Failed to save budget." }, { status: 500 });
    }
  } else {
    const { error: budgetInsErr } = await supabaseAdmin.from("budgets").insert({
      user_id: userId,
      category: resolvedCat,
      amount: amt,
      month_year: currentMonth,
      period: "monthly",
      alert_threshold: 80,
    });
    if (budgetInsErr) {
      logger.error("Failed to insert budget from Telegram webhook", "TelegramWebhook", budgetInsErr, {
        userId,
        resolvedCat,
      });
      return NextResponse.json({ success: false, error: "Failed to save budget." }, { status: 500 });
    }
  }

  await invalidateCachedData([getUserCacheKey(userId, CACHE_KEYS.BUDGETS)]);

  await sendTelegramMessage({
    chatId,
    text: `${voicePrefix}${formatBudgetSetConfirmation({ category: resolvedCat, amount: amt, monthName })}`,
    replyMarkup: getStandardInlineKeyboard(webAppUrl),
  });

  return NextResponse.json({ success: true, status: "budget_set", category: resolvedCat, amount: amt });
}

export async function handleTelegramRecentCommand(params: {
  userId: string;
  chatId: number | string;
  voicePrefix: string;
  webAppUrl: string;
}) {
  const { userId, chatId, voicePrefix, webAppUrl } = params;
  const { data: expenses } = await supabaseAdmin
    .from("expenses")
    .select("title, amount, category, expense_date, accounts(name)")
    .eq("user_id", userId)
    .order("created_at", { ascending: false })
    .limit(5);

  const mappedExpenses = (expenses || []).map((e) => {
    const acc = e.accounts as { name?: string } | { name?: string }[] | null;
    const accountName = Array.isArray(acc) ? acc[0]?.name : acc?.name;
    return {
      title: e.title,
      amount: Number(e.amount) || 0,
      category: e.category,
      expense_date: e.expense_date,
      account_name: accountName,
    };
  });

  await sendTelegramMessage({
    chatId,
    text: `${voicePrefix}${formatRecentExpenses(mappedExpenses)}`,
    replyMarkup: getStandardInlineKeyboard(webAppUrl),
  });

  return NextResponse.json({ status: "recent_sent" });
}

export async function handleTelegramSummaryCommand(params: {
  userId: string;
  chatId: number | string;
  voicePrefix: string;
  webAppUrl: string;
}) {
  const { userId, chatId, voicePrefix, webAppUrl } = params;
  const today = getLocalDateString(new Date(), "Asia/Kolkata");
  const currentMonth = getCurrentMonthYear();
  const monthStart = `${currentMonth}-01`;

  const { data: monthExpenses } = await supabaseAdmin
    .from("expenses")
    .select("amount, category, expense_date, title, transaction_type, transfer_id, tags")
    .eq("user_id", userId)
    .gte("expense_date", monthStart)
    .lte("expense_date", today);

  let todayTotal = 0;
  let monthTotal = 0;
  const categoryTotals: Record<string, number> = {};

  (monthExpenses || []).forEach((e) => {
    const txType = String(e.transaction_type || "").toLowerCase();
    const tags = Array.isArray(e.tags) ? e.tags : [];
    if (
      txType === "transfer_out" ||
      txType === "transfer_in" ||
      txType === "transfer" ||
      Boolean(e.transfer_id) ||
      tags.some((t) => ["family", "family_support", "transfer", "internal_transfer"].includes(String(t || "").toLowerCase())) ||
      String(e.category || "").toLowerCase() === "transfer" ||
      String(e.title || "").toLowerCase().includes("money sent to")
    ) {
      return;
    }
    const amt = Number(e.amount) || 0;
    monthTotal += amt;
    if (e.expense_date === today) {
      todayTotal += amt;
    }
    categoryTotals[e.category] = (categoryTotals[e.category] || 0) + amt;
  });

  let topCategory = "";
  let topCategoryAmt = 0;
  for (const [cat, amt] of Object.entries(categoryTotals)) {
    if (amt > topCategoryAmt) {
      topCategoryAmt = amt;
      topCategory = cat;
    }
  }

  await sendTelegramMessage({
    chatId,
    text: `${voicePrefix}${formatSpendingSummary({
      todayTotal,
      monthTotal,
      expenseCount: monthExpenses?.length || 0,
      topCategory,
    })}`,
    replyMarkup: getStandardInlineKeyboard(webAppUrl),
  });

  return NextResponse.json({ status: "summary_sent" });
}

export async function handleTelegramFallbackOrAiQuery(params: {
  userId: string;
  chatId: number | string;
  rawText: string;
  userName: string;
  voicePrefix: string;
  webAppUrl: string;
  isFamilyMemberChat: boolean;
  userAccounts: AccountSummary[];
}) {
  const { userId, chatId, rawText, userName, voicePrefix, webAppUrl, isFamilyMemberChat, userAccounts } = params;
  if (process.env.GEMINI_API_KEY && !isFamilyMemberChat) {
    const ragData = await buildLiveUserRagContext(userId, rawText);
    const geminiRes = await generateFinancialAnswer({
      prompt: rawText,
      userName,
      financialContext: ragData.liveSummary || undefined,
      ragContext: ragData.ragContext,
      accountsSummary: userAccounts.map((a) => ({
        name: a.name,
        balance: a.balance,
        type: a.type,
      })),
    });

    if (geminiRes.success && geminiRes.text) {
      await sendTelegramMessage({
        chatId,
        text: `${voicePrefix}💡 <b>arthaX AI</b>\n\n${sanitizeTelegramAiHtml(geminiRes.text)}`,
        replyMarkup: getStandardInlineKeyboard(webAppUrl),
      });

      return NextResponse.json({
        success: true,
        status: "ai_answered",
        response: geminiRes.text,
      });
    }
  }

  await sendTelegramMessage({
    chatId,
    text:
      `${voicePrefix}❓ <b>Could not recognize transaction or command</b>\n\n` +
      `Message received: <i>"${escapeTelegramHtml(rawText)}"</i>\n\n` +
      `<b>Examples:</b>\n` +
      `• <b>Voice:</b> Hold the mic button and say <i>"Spent 350 on coffee with HDFC"</i>\n` +
      `• <b>Photo:</b> Send any receipt, bill, or UPI payment screenshot\n` +
      `• <b>Expense:</b> <code>Dinner 500 HDFC</code>\n` +
      `• <b>Income:</b> <code>Salary 85000 HDFC</code>\n` +
      `• <b>Transfer:</b> <code>Transfer 5000 HDFC to Cash</code>\n` +
      `• <b>Chart:</b> <code>/chart</code>\n` +
      `• <b>Portfolio:</b> <code>/portfolio</code>\n` +
      `• <b>Stocks:</b> <code>/stocks</code> or <code>/quote RELIANCE</code>\n` +
      `• <b>AI:</b> <code>/ai How to save more?</code>`,
    replyMarkup: getStandardInlineKeyboard(webAppUrl),
  });

  return NextResponse.json({ success: false, message: "Unrecognized message" });
}
