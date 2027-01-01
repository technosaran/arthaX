import { NextRequest, NextResponse } from "next/server";
import { getBaseUrl } from "@/config/seo";
import { supabaseAdmin } from "@/utils/supabase/admin";
import { matchAccount, parseExpenseMessage, AccountSummary } from "@/utils/expenseParser";
import { classifyFinancialMessage } from "@/utils/financeParser";
import {
  sendTelegramMessage,
  verifyTelegramSecret,
  escapeTelegramHtml,
  sanitizeTelegramAiHtml,
  answerTelegramCallbackQuery,
  formatExpenseConfirmation,
  formatIncomeConfirmation,
  formatTransferConfirmation,
  formatBalanceSummary,
  formatRecentExpenses,
  formatSpendingSummary,
  formatBudgetSummary,
  formatBudgetSetConfirmation,
  formatUndoConfirmation,
  formatWelcomeMessage,
  formatHelpMessage,
  formatStatusMessage,
  formatStockAddConfirmation,
  formatMutualFundsSummary,
  formatBullionSummary,
  getStandardInlineKeyboard,
  getExpenseActionKeyboard,
  getIncomeActionKeyboard,
  getUnlinkedInlineKeyboard,
  extractTelegramLinkCandidate,
  normalizeLinkTokenCandidates,
  hashTelegramLinkToken,
  formatCurrencyINR,
  getTelegramFileBuffer,
  getAmbiguousExpenseKeyboard,
} from "@/utils/telegram";
import {
  handleTelegramPortfolioQuery,
  handleTelegramQuoteQuery,
  handleTelegramStocksQuery,
} from "@/lib/backend/telegramPortfolioCommands";
import { invalidateCachedData, getUserCacheKey, CACHE_KEYS } from "@/utils/redis";
import { invalidateUserCaches } from "@/lib/backend/cacheInvalidation";
import {
  postExpenseJournal,
  postIncomeJournal,
  postReversalJournalForSource,
  postTransferJournal,
} from "@/lib/backend/ledgerJournal";
import { normalizeCategoryName } from "@/utils/budgetUtils";
import { getLocalDateString, getCurrentMonthYear, formatMonthDisplay } from "@/utils/monthUtils";
import { generateFinancialAnswer, parseFinancialInputWithGemini, ParsedFinancialAI } from "@/utils/gemini";
import { buildLiveUserRagContext } from "@/utils/financialRag";
import { fetchUserFamilyMembers } from "@/lib/backend/classificationContext";
import { ensureFamilyMemberCard } from "@/lib/backend/familyAutoCreate";
import {
  buildFamilyMemberTag,
  parseAddToFamilyIntent,
  resolveFamilyExpenseAttribution,
} from "@/utils/familyMatcher";
import { rateLimit, releaseIdempotency } from "@/utils/rateLimit";
import * as rateLimitMod from "@/utils/rateLimit";
import { isValidUuid } from "@/lib/backend/queryParams";
import { safeServerErrorMessage } from "@/utils/apiResponse";
import { logger } from "@/utils/logger";

export const maxDuration = 60;

interface TelegramUpdate {
  update_id: number;
  message?: {
    message_id: number;
    date: number;
    text?: string;
    caption?: string;
    photo?: Array<{
      file_id: string;
      file_unique_id: string;
      width: number;
      height: number;
      file_size?: number;
    }>;
    voice?: {
      file_id: string;
      file_unique_id: string;
      duration: number;
      mime_type?: string;
      file_size?: number;
    };
    audio?: {
      file_id: string;
      file_unique_id: string;
      duration: number;
      mime_type?: string;
      file_size?: number;
      title?: string;
    };
    document?: {
      file_id: string;
      file_unique_id: string;
      file_name?: string;
      mime_type?: string;
      file_size?: number;
    };
    chat: {
      id: number | string;
      type: string;
      first_name?: string;
      username?: string;
    };
    from?: {
      id: number | string;
      first_name?: string;
      last_name?: string;
      username?: string;
    };
  };
  edited_message?: TelegramUpdate["message"];
  callback_query?: {
    id: string;
    data?: string;
    from: {
      id: number | string;
      first_name?: string;
      username?: string;
    };
    message?: TelegramUpdate["message"];
  };
}

/**
 * Diagnostic & Health Check Endpoint (GET)
 */
export async function GET() {
  const isConfigured = Boolean(process.env.TELEGRAM_BOT_TOKEN);
  const botUsername = process.env.TELEGRAM_BOT_USERNAME || "Artha_X_bot";

  if (!isConfigured) {
    return NextResponse.json({
      status: "unconfigured",
      configured: false,
      message: "TELEGRAM_BOT_TOKEN is not set in environment variables.",
      bot_username: botUsername,
    });
  }

  return NextResponse.json({
    status: "ok",
    configured: true,
    bot_username: botUsername,
  });
}

/**
 * High-Performance Multi-Tenant Telegram Bot Webhook (POST)
 * Supports all financial actions: Expenses, Income, Transfers, Budgets, Balances,
 * Visual Charts, Stocks, Net Worth, Mutual Funds, Bullion, Undo, Status, and Gemini AI (Voice, Photos, Text).
 */
export async function POST(req: NextRequest) {
  let claimedUpdateKey: string | null = null;
  try {
    // -------------------------------------------------------------
    // 1. Authenticate Request via Secret Token
    // -------------------------------------------------------------
    const secretHeader = req.headers.get("x-telegram-bot-api-secret-token");
    if (!verifyTelegramSecret(secretHeader)) {
      logger.warn("Invalid Telegram webhook secret token detected.", "TelegramWebhook", {
        hasHeader: Boolean(secretHeader),
      });
      return NextResponse.json({ error: "Unauthorized: Invalid secret token" }, { status: 401 });
    }

    const MAX_TG_BODY_BYTES = 1024 * 1024;
    const declaredLength = Number(req.headers.get("content-length") || "0");
    if (Number.isFinite(declaredLength) && declaredLength > MAX_TG_BODY_BYTES) {
      return NextResponse.json({ error: "Payload too large" }, { status: 413 });
    }

    let update: TelegramUpdate;
    try {
      const rawBody = await req.text();
      if (Buffer.byteLength(rawBody, "utf8") > MAX_TG_BODY_BYTES) {
        return NextResponse.json({ error: "Payload too large" }, { status: 413 });
      }
      update = JSON.parse(rawBody) as TelegramUpdate;
    } catch {
      return NextResponse.json({ error: "Invalid JSON payload" }, { status: 400 });
    }

    const isCallback = Boolean(update.callback_query);
    const callbackId = update.callback_query?.id;
    const message = update.message || update.edited_message || update.callback_query?.message;

    const voiceObj = message?.voice;
    const audioObj = message?.audio;
    const photoArray = message?.photo;
    const documentObj = message?.document;
    const hasMedia = Boolean(voiceObj || audioObj || (photoArray && photoArray.length > 0) || documentObj);

    const captionText = message?.caption || "";
    let rawText = (update.callback_query?.data || message?.text || captionText).trim();
    const chatId = message?.chat?.id || update.callback_query?.from?.id;
    const senderUsername = message?.from?.username || update.callback_query?.from?.username || "";
    const senderFirstName = message?.from?.first_name || update.callback_query?.from?.first_name || "Friend";
    const messageId = message?.message_id;

    if (!chatId || (!rawText && !hasMedia)) {
      return NextResponse.json({ status: "acknowledged_empty" });
    }

    const chatIdStr = String(chatId);
    const botUsername = process.env.TELEGRAM_BOT_USERNAME || "Artha_X_bot";
    const webAppUrl = getBaseUrl();

    // Deduplicate updates to prevent double processing (fail closed with 503 if Redis is unavailable)
    if (update.update_id !== undefined && update.update_id !== null) {
      const updateKey = `tg_update:${update.update_id}`;
      const hasStrict = Object.prototype.hasOwnProperty.call(rateLimitMod, "checkAndSetIdempotencyStrict");
      const strictIdempFn = hasStrict
        ? (rateLimitMod as { checkAndSetIdempotencyStrict?: typeof rateLimitMod.checkAndSetIdempotencyStrict }).checkAndSetIdempotencyStrict
        : undefined;
      const idempStatus =
        typeof strictIdempFn === "function"
          ? await strictIdempFn(updateKey, 600)
          : (await rateLimitMod.checkAndSetIdempotency(updateKey, 600, { failClosed: true }))
            ? "acquired"
            : "duplicate";
      if (idempStatus === "unavailable") {
        return NextResponse.json({ status: "idempotency_backend_unavailable" }, { status: 503 });
      }
      if (idempStatus === "duplicate") {
        return NextResponse.json({ status: "duplicate_update_ignored" });
      }
      claimedUpdateKey = updateKey;
    }

    // Rate limiting per chat: 45 messages per minute (fail closed in prod on backend outage)
    const rl = await rateLimitMod.rateLimit(`tg_chat:${chatIdStr}`, 45, 60, { failClosed: true });
    if (!rl.success) {
      if (rl.backend === "fail_closed") {
        return NextResponse.json({ status: "rate_limit_unavailable" }, { status: 503 });
      }
      // Throttle outbound warning replies so burst traffic does not trigger outbound Telegram API floods
      const shouldNotify = await rateLimitMod.checkAndSetIdempotency(`tg_rl_notice:${chatIdStr}`, 30);
      if (shouldNotify) {
        await sendTelegramMessage({
          chatId,
          text: "⚠️ <i>You are sending messages too quickly. Please pause for a moment.</i>",
        });
      }
      return NextResponse.json({ status: "rate_limited" }, { status: 429 });
    }

    if (isCallback && callbackId) {
      await answerTelegramCallbackQuery(callbackId);
    }

    // -------------------------------------------------------------
    // 2. Strict Multi-Tenant User Resolution (Zero Cross-Talk)
    // -------------------------------------------------------------
    let userId: string | null = null;
    let userName = senderFirstName;
    let isFamilyMemberChat = false;

    // Check user_settings by telegram_chat_id
    const { data: userRecord } = await supabaseAdmin
      .from("user_settings")
      .select("id, name, telegram_chat_id, telegram_username")
      .eq("telegram_chat_id", chatIdStr)
      .limit(1)
      .maybeSingle();

    if (userRecord?.id) {
      userId = userRecord.id;
      userName = userRecord.name || userName;
    }

    // Check family_members by telegram_chat_id
    if (!userId) {
      const { data: familyMember } = await supabaseAdmin
        .from("family_members")
        .select("user_id, name")
        .eq("telegram_chat_id", chatIdStr)
        .limit(1)
        .maybeSingle();

      if (familyMember?.user_id) {
        userId = familyMember.user_id;
        userName = familyMember.name || userName;
        isFamilyMemberChat = true;
      }
    }

    // -------------------------------------------------------------
    // 3. Pairing & Linking Commands (/link or link tokens generated from dashboard)
    // -------------------------------------------------------------
    const isExplicitLinkCmd =
      /^\/(?:start|link|connect)(?:@[a-zA-Z0-9_]+)?[\s=:]+[^\s]+$/i.test(rawText.trim()) ||
      /^(?:link|connect|pair)[\s=:]+[^\s]+$/i.test(rawText.trim());
    const linkCandidate = (!userId || isExplicitLinkCmd) ? extractTelegramLinkCandidate(rawText) : null;

    if (linkCandidate) {
      const linkRl = await rateLimit(`tg_link_attempt:${chatIdStr}`, 8, 300, { failClosed: true });
      if (!linkRl.success) {
        if (linkRl.backend === "fail_closed") {
          return NextResponse.json({ status: "rate_limit_unavailable" }, { status: 503 });
        }
        await sendTelegramMessage({
          chatId,
          text: "⚠️ <b>Too Many Link Attempts</b>\n\nPlease wait 5 minutes before trying another pairing code.",
          replyMarkup: getUnlinkedInlineKeyboard(webAppUrl),
        });
        return NextResponse.json({ success: false, error: "Link rate limit exceeded" }, { status: 429 });
      }

      let matchedUserId: string | null = null;
      let matchedUserName: string = "User";
      let matchedTokenHash: string | null = null;
      let tokenExpired = false;

      const tokenCandidates = normalizeLinkTokenCandidates(linkCandidate);
      const tokenHashes = Array.from(new Set(tokenCandidates.map((c) => hashTelegramLinkToken(c))));
      const nowIso = new Date().toISOString();

      // Match strictly by hashed, unexpired Link Token in user_settings (Prevents Account Takeover)
      const { data: targetUser, error: lookupErr } = await supabaseAdmin
        .from("user_settings")
        .select("id, name, telegram_link_token_hash, telegram_link_token_expires_at")
        .in("telegram_link_token_hash", tokenHashes)
        .limit(1)
        .maybeSingle();

      if (lookupErr) {
        logger.error("Telegram link token lookup failed", "TelegramBot", lookupErr, { chatId: chatIdStr });
        return NextResponse.json({ success: false, error: "Temporary error verifying link code." }, { status: 500 });
      }

      if (targetUser?.id && targetUser.telegram_link_token_hash) {
        const expMs = targetUser.telegram_link_token_expires_at
          ? Date.parse(targetUser.telegram_link_token_expires_at)
          : NaN;
        if (!Number.isFinite(expMs) || expMs <= Date.now()) {
          tokenExpired = true;
        } else {
          matchedUserId = targetUser.id;
          matchedUserName = targetUser.name || "User";
          matchedTokenHash = targetUser.telegram_link_token_hash;
        }
      }

      if (matchedUserId && matchedTokenHash) {
        // Clear any stale chat binding before linking this chatId to the new user
        const { error: clearUsErr } = await supabaseAdmin
          .from("user_settings")
          .update({ telegram_chat_id: null, telegram_username: null })
          .eq("telegram_chat_id", chatIdStr)
          .neq("id", matchedUserId);
        const { error: clearFmErr } = await supabaseAdmin
          .from("family_members")
          .update({ telegram_chat_id: null, telegram_username: null })
          .eq("telegram_chat_id", chatIdStr);

        if (clearUsErr || clearFmErr) {
          logger.error("Failed clearing prior Telegram chat binding", "TelegramBot", clearUsErr || clearFmErr, {
            matchedUserId,
          });
          return NextResponse.json({ success: false, error: "Failed to prepare Telegram link" }, { status: 500 });
        }

        // Atomically consume the one-time token (must still match hash and be unexpired)
        const { data: boundRows, error: bindErr } = await supabaseAdmin
          .from("user_settings")
          .update({
            telegram_chat_id: chatIdStr,
            telegram_username: senderUsername || null,
            telegram_linked_at: nowIso,
            telegram_link_token: null,
            telegram_link_token_hash: null,
            telegram_link_token_expires_at: null,
            updated_at: nowIso,
          })
          .eq("id", matchedUserId)
          .eq("telegram_link_token_hash", matchedTokenHash)
          .gt("telegram_link_token_expires_at", nowIso)
          .select("id");

        if (bindErr) {
          logger.error("Failed binding Telegram chat to user_settings", "TelegramBot", bindErr, { matchedUserId });
          return NextResponse.json({ success: false, error: "Failed to complete Telegram link" }, { status: 500 });
        }
        if (!boundRows || boundRows.length === 0) {
          await sendTelegramMessage({
            chatId,
            text:
              `⏳ <b>Link Code Expired or Already Used</b>\n\n` +
              `Generate a fresh pairing code in <b>arthaX &gt; Settings &gt; Integrations &gt; Telegram</b>.`,
            replyMarkup: getUnlinkedInlineKeyboard(webAppUrl),
          });
          return NextResponse.json({ success: false, error: "Expired or already consumed link code" }, { status: 409 });
        }

        try {
          await invalidateCachedData([
            getUserCacheKey(matchedUserId, CACHE_KEYS.PORTFOLIO),
            getUserCacheKey(matchedUserId, CACHE_KEYS.ACCOUNTS),
            getUserCacheKey(matchedUserId, CACHE_KEYS.SETTINGS),
          ]);
        } catch {}

        logger.info(`Telegram chat ${chatIdStr} linked to user ${matchedUserId}`, "TelegramBot");

        await sendTelegramMessage({
          chatId,
          text:
            `🎉 <b>arthaX Workspace Successfully Connected!</b>\n\n` +
            `Welcome <b>${escapeTelegramHtml(matchedUserName)}</b>. Your Telegram chat is now paired.\n\n` +
            `<b>You can perform all actions directly from this chat:</b>\n` +
            `• 🎙️ <b>Voice:</b> Send a voice note to log transactions, check balances, or check investments.\n` +
            `• 📸 <b>Photos:</b> Send receipts, bills, or UPI payment screenshots to scan & log.\n` +
            `• 💳 <b>Balances:</b> <code>/balance</code> or ask "what is my balance?"\n` +
            `• 📈 <b>Charts:</b> <code>/chart</code> to get an instant visual breakdown image\n` +
            `• 💼 <b>Portfolio:</b> <code>/portfolio</code> for total net worth\n` +
            `• 💹 <b>Stocks:</b> <code>/stocks</code> or <code>/quote RELIANCE</code>\n` +
            `• 🎯 <b>Budgets:</b> <code>/budget</code> or <code>/setbudget Food 5000</code>\n` +
            `• 💰 <b>Transactions:</b> <code>Dinner 500 HDFC</code> or <code>Salary 85000 HDFC</code>\n\n` +
            `Tap the quick actions below to explore:`,
          replyMarkup: getStandardInlineKeyboard(webAppUrl),
        });

        return NextResponse.json({ success: true, linked: true, user_id: matchedUserId });
      } else if (linkCandidate) {
        await sendTelegramMessage({
          chatId,
          text: tokenExpired
            ? `⏳ <b>Link Code Expired</b>\n\nThis pairing code has expired (codes are valid for 15 minutes).\n\nOpen <b>arthaX &gt; Settings &gt; Integrations &gt; Telegram</b> to generate a new code.`
            : `❌ <b>Invalid Link Code</b>\n\n` +
              `We couldn't find an arthaX account matching <code>${escapeTelegramHtml(linkCandidate)}</code>.\n\n` +
              `Open <b>arthaX &gt; Settings &gt; Integrations &gt; Telegram</b> to generate a pairing code.`,
          replyMarkup: getUnlinkedInlineKeyboard(webAppUrl),
        });
        return NextResponse.json({ success: false, error: tokenExpired ? "Expired link code" : "Invalid link code" });
      }
    }

    // -------------------------------------------------------------
    // 4. Handle Unlinked Users (Strict Multi-Tenant Protection)
    // -------------------------------------------------------------
    if (!userId) {
      if (rawText === "/help" || rawText === "help") {
        await sendTelegramMessage({
          chatId,
          text: formatHelpMessage(botUsername),
          replyMarkup: getUnlinkedInlineKeyboard(webAppUrl),
        });
        return NextResponse.json({ status: "help_sent_unlinked" });
      }

      await sendTelegramMessage({
        chatId,
        text: formatWelcomeMessage({
          botUsername,
          isLinked: false,
          userName: senderFirstName,
        }),
        replyMarkup: getUnlinkedInlineKeyboard(webAppUrl),
      });

      return NextResponse.json({
        status: "unlinked_instructions_sent",
        chat_id: chatIdStr,
      });
    }

    // Handle /start or /help for already linked users
    if (rawText === "/start" || rawText === "start" || rawText === "/help" || rawText === "help") {
      if (isFamilyMemberChat) {
        await sendTelegramMessage({
          chatId,
          text:
            `👋 <b>Welcome to arthaX Family Mode (${escapeTelegramHtml(userName)})</b>\n\n` +
            `You can log shared or personal cash expenses directly here (e.g. <code>Lunch 250</code> or receipt photo).\n` +
            `<i>Workspace balances, budgets, charts, and owner accounts remain private to the primary owner.</i>`,
        });
        return NextResponse.json({ status: "welcome_sent_linked" });
      }
      await sendTelegramMessage({
        chatId,
        text:
          rawText.includes("help")
            ? formatHelpMessage(botUsername)
            : formatWelcomeMessage({
                botUsername,
                isLinked: true,
                userName,
              }),
        replyMarkup: getStandardInlineKeyboard(webAppUrl),
      });
      return NextResponse.json({ status: "welcome_sent_linked" });
    }

    // Default-Deny Family Authorization Guard:
    // Family member chats are NEVER permitted to invoke inline callbacks (cat:, undo:, action:*)
    // or slash commands (/chart, /budgets, /recent, /summary, /portfolio, /balance, etc.).
    if (isFamilyMemberChat && (isCallback || rawText.trim().startsWith("/"))) {
      await sendTelegramMessage({
        chatId,
        text: "🔒 Family member chats can only log expenses (no owner workspace commands or category edits).",
      });
      return NextResponse.json({ status: "forbidden_family_scope" });
    }

    // Fetch user accounts for context & balance resolution
    const { data: accounts } = await supabaseAdmin
      .from("accounts")
      .select("id, name, type, balance, last_four")
      .eq("user_id", userId);

    const userAccounts: AccountSummary[] = (accounts || []).map((a) => ({
      id: a.id,
      name: a.name,
      type: a.type,
      balance: Number(a.balance) || 0,
      last_four: a.last_four,
    }));

    // -------------------------------------------------------------
    // 5. Interactive Inline Callback Queries (1-Tap Buttons)
    // -------------------------------------------------------------
    if (isCallback && rawText.startsWith("cat:")) {
      const parts = rawText.split(":");
      const expenseId = parts[1];
      const newCategory = parts.slice(2).join(":");

      if (expenseId && isValidUuid(expenseId) && newCategory) {
        const { error: updErr } = await supabaseAdmin
          .from("expenses")
          .update({ category: newCategory })
          .eq("id", expenseId)
          .eq("user_id", userId);

        if (updErr) {
          const safeErr = safeServerErrorMessage(updErr, "Failed to update category.");
          await sendTelegramMessage({ chatId, text: `⚠️ <b>Could not update category:</b> ${escapeTelegramHtml(safeErr)}` });
          return NextResponse.json({ success: false, error: safeErr });
        }

        await invalidateUserCaches(userId, ["EXPENSES", "PORTFOLIO", "BUDGETS", "ANALYTICS"]);

        await sendTelegramMessage({
          chatId,
          text: `✅ <b>Category Updated!</b>\n\nCategorized under <b>${escapeTelegramHtml(newCategory)}</b>.`,
          replyMarkup: getExpenseActionKeyboard(expenseId),
        });
        return NextResponse.json({ success: true, updated_category: newCategory });
      }
      return NextResponse.json({ success: false, error: "Invalid category callback" });
    }

    if (isCallback && rawText.startsWith("undo:")) {
      if (isFamilyMemberChat) {
        await sendTelegramMessage({
          chatId,
          text: "🔒 Only the primary account owner can undo or delete workspace transactions.",
        });
        return NextResponse.json({ status: "forbidden_family_scope" });
      }
      const parts = rawText.split(":");
      const undoType = parts[1]; // "expense" | "income"
      const targetId = parts[2];

      if (undoType === "expense" && targetId && isValidUuid(targetId)) {
        const { data: delResult, error: delErr } = await supabaseAdmin.rpc("fn_delete_expense_atomic", {
          p_expense_id: targetId,
          p_user_id: userId,
        });

        if (delErr) {
          const safeErr = safeServerErrorMessage(delErr, "Failed to undo expense.");
          await sendTelegramMessage({ chatId, text: `⚠️ <b>Could not undo expense:</b> ${escapeTelegramHtml(safeErr)}` });
          return NextResponse.json({ error: safeErr });
        }

        await postReversalJournalForSource({
          userId,
          sourceTable: "expenses",
          sourceId: targetId,
          reversalDate: getLocalDateString(new Date(), "Asia/Kolkata"),
          reason: "Telegram undo expense",
        });

        await invalidateUserCaches(userId, ["EXPENSES", "ACCOUNTS", "PORTFOLIO", "LEDGER", "BUDGETS", "ANALYTICS"]);

        await sendTelegramMessage({
          chatId,
          text: formatUndoConfirmation({
            type: "expense",
            title: delResult?.title || "Expense",
            amount: Number(delResult?.reversed_amount ?? delResult?.amount ?? 0),
            accountName: delResult?.account_name || "Account",
            restoredBalance: delResult?.account_new_balance ?? delResult?.new_balance,
          }),
        });
        return NextResponse.json({ success: true, undone: "expense" });
      }

      if (undoType === "income" && targetId && isValidUuid(targetId)) {
        const { data: delResult, error: delErr } = await supabaseAdmin.rpc("fn_delete_income_atomic", {
          p_income_id: targetId,
          p_user_id: userId,
        });

        if (delErr) {
          const safeErr = safeServerErrorMessage(delErr, "Failed to undo income.");
          await sendTelegramMessage({ chatId, text: `⚠️ <b>Could not undo income:</b> ${escapeTelegramHtml(safeErr)}` });
          return NextResponse.json({ error: safeErr });
        }

        await postReversalJournalForSource({
          userId,
          sourceTable: "income",
          sourceId: targetId,
          reversalDate: getLocalDateString(new Date(), "Asia/Kolkata"),
          reason: "Telegram undo income",
        });

        await invalidateUserCaches(userId, ["INCOME", "ACCOUNTS", "PORTFOLIO", "LEDGER", "ANALYTICS"]);

        await sendTelegramMessage({
          chatId,
          text: formatUndoConfirmation({
            type: "income",
            title: delResult?.title || "Income",
            amount: Number(delResult?.reversed_amount ?? delResult?.amount ?? 0),
            accountName: delResult?.account_name || "Account",
            restoredBalance: delResult?.account_new_balance ?? delResult?.new_balance,
          }),
        });
        return NextResponse.json({ success: true, undone: "income" });
      }
      return NextResponse.json({ success: false, error: "Invalid undo callback" });
    }

    // -------------------------------------------------------------
    // 6. Multimodal Voice Audio & Photo Parsing (Gemini AI)
    // -------------------------------------------------------------
    let voiceTranscription = "";
    let voicePrefix = "";
    let aiMediaParsed: ParsedFinancialAI | null = null;
    const isAudio = Boolean(voiceObj || audioObj);
    const isPhoto = Boolean(
      (photoArray && photoArray.length > 0) || (documentObj && documentObj.mime_type?.startsWith("image/"))
    );

    if (hasMedia) {
      const fileId =
        voiceObj?.file_id ||
        audioObj?.file_id ||
        photoArray?.[photoArray.length - 1]?.file_id ||
        documentObj?.file_id;

      if (fileId) {
        const fileRes = await getTelegramFileBuffer(fileId);
        if (fileRes) {
          aiMediaParsed = await parseFinancialInputWithGemini({
            text: captionText,
            mediaBase64: fileRes.buffer.toString("base64"),
            mediaMimeType: fileRes.mimeType,
            userName,
            accountsSummary: userAccounts.map((a) => ({ name: a.name, balance: a.balance, type: a.type })),
          });

          if (isAudio && aiMediaParsed?.transcribedText) {
            voiceTranscription = aiMediaParsed.transcribedText;
            voicePrefix = `🎙️ <i>"${escapeTelegramHtml(voiceTranscription)}"</i>\n\n`;
            if (!rawText) {
              rawText = voiceTranscription;
            }
          }

          // Handle Photo of Receipt / Invoice / UPI Payment Screenshot directly
          if (isPhoto && aiMediaParsed) {
            const expenseDate = getLocalDateString(new Date(), "Asia/Kolkata");

            if (aiMediaParsed.intent === "income" && (aiMediaParsed.amount || 0) > 0) {
              if (isFamilyMemberChat) {
                await sendTelegramMessage({
                  chatId,
                  text: "🔒 Only the primary account owner can record workspace income.",
                });
                return NextResponse.json({ status: "forbidden_family_scope" });
              }
              // Photo of Payment Received / Salary Slip / Credit Screenshot
              const targetAccount = matchAccount(aiMediaParsed.accountQuery, userAccounts);
              const { data: rpcResult, error: rpcErr } = await supabaseAdmin.rpc("fn_record_income_atomic", {
                p_user_id: userId,
                p_title: aiMediaParsed.title || "Payment Received",
                p_amount: aiMediaParsed.amount,
                p_category: aiMediaParsed.category || "Salary",
                p_frequency: "One-time",
                p_account_id: targetAccount?.id || null,
                p_received_date: expenseDate,
                p_notes: `Scanned from photo (${captionText || "Payment Screenshot"})`,
                p_tags: ["telegram", "photo", "income"],
              });

              if (!rpcErr) {
                if (rpcResult?.income_id) {
                  await postIncomeJournal({
                    userId,
                    incomeId: String(rpcResult.income_id),
                    accountId: targetAccount?.id || null,
                    amount: aiMediaParsed.amount!,
                    date: expenseDate,
                    title: aiMediaParsed.title || "Payment Received",
                    category: aiMediaParsed.category || "Salary",
                  });
                }
                await invalidateUserCaches(userId, ["INCOME", "ACCOUNTS", "PORTFOLIO", "LEDGER", "ANALYTICS"]);

                await sendTelegramMessage({
                  chatId,
                  text:
                    `📸 <b>Payment Received Scanned &amp; Logged!</b>\n\n` +
                    formatIncomeConfirmation({
                      amount: aiMediaParsed.amount!,
                      category: aiMediaParsed.category || "Salary",
                      title: aiMediaParsed.title || "Payment Received",
                      accountName: rpcResult?.account_name || targetAccount?.name || "None",
                      newBalance: rpcResult?.new_balance,
                    }),
                  replyMarkup: getIncomeActionKeyboard(rpcResult?.income_id),
                });
                return NextResponse.json({ success: true, photo_income_id: rpcResult?.income_id });
              }
            } else if ((aiMediaParsed.amount || 0) > 0) {
              // Photo of Receipt / Bill / Debit Screenshot
              const targetAccount = matchAccount(aiMediaParsed.accountQuery, userAccounts);
              if (isFamilyMemberChat && targetAccount) {
                await sendTelegramMessage({
                  chatId,
                  text: "🔒 Only the primary account owner can record expenses against owner bank accounts.",
                });
                return NextResponse.json({ status: "forbidden_family_scope" });
              }
              const amt = aiMediaParsed.amount!;
              const rawPhotoTitle = aiMediaParsed.title || "Receipt Scan";
              const rawPhotoCategory = aiMediaParsed.category || "Other & Contingency";
              const photoNotes = `🧾 Receipt Photo Scan${captionText ? ` ("${captionText}")` : ""}`;

              const addToFamilySpec = parseAddToFamilyIntent({
                text: captionText,
                extractedTitle: rawPhotoTitle,
              });

              let title = rawPhotoTitle;
              let category = rawPhotoCategory;
              let finalTags = ["telegram", "receipt", "photo"];
              let matchedFamily = false;
              let familyBanner = "";

              if (addToFamilySpec) {
                try {
                  const ensured = await ensureFamilyMemberCard({ userId, spec: addToFamilySpec });
                  title = `Money sent to ${ensured.member.name}`;
                  category = "Family & Child Care";
                  finalTags = [
                    "telegram",
                    "receipt",
                    "photo",
                    "family",
                    "family_support",
                    buildFamilyMemberTag(ensured.member.id),
                  ];
                  matchedFamily = true;
                  const statusLabel = ensured.created
                    ? "Family Card Created"
                    : ensured.updated
                      ? "Family Card Updated"
                      : "Matched Family Card";
                  familyBanner = `👨‍👩‍👧‍👦 <b>${statusLabel}:</b> ${escapeTelegramHtml(ensured.member.name)} (${escapeTelegramHtml(addToFamilySpec.relationship)})\n\n`;
                } catch (famErr) {
                  logger.warn("Failed to auto-create family card from photo", "TelegramWebhook", {
                    error: famErr instanceof Error ? famErr.message : String(famErr),
                  });
                }
              }

              if (!matchedFamily) {
                const familyMembers = await fetchUserFamilyMembers(userId).catch(() => []);
                const familyAttr = resolveFamilyExpenseAttribution({
                  members: familyMembers,
                  title: rawPhotoTitle,
                  category: rawPhotoCategory,
                  notes: photoNotes,
                  narration: `${rawPhotoTitle} ${captionText}`,
                  tags: ["telegram", "receipt", "photo"],
                });
                title = familyAttr.title;
                category = familyAttr.category;
                finalTags = familyAttr.tags;
                matchedFamily = Boolean(familyAttr.matchedMember);
              }

              const { data: rpcResult, error: rpcErr } = await supabaseAdmin.rpc("fn_record_expense_atomic", {
                p_user_id: userId,
                p_title: title,
                p_amount: amt,
                p_category: category,
                p_account_id: targetAccount?.id || null,
                p_expense_date: expenseDate,
                p_notes: photoNotes,
                p_tags: finalTags,
              });

              if (!rpcErr) {
                if (rpcResult?.expense_id) {
                  await postExpenseJournal({
                    userId,
                    expenseId: String(rpcResult.expense_id),
                    accountId: targetAccount?.id || null,
                    amount: amt,
                    date: expenseDate,
                    title,
                    category,
                  });
                }
                await invalidateUserCaches(userId, [
                  "EXPENSES",
                  "ACCOUNTS",
                  "PORTFOLIO",
                  "LEDGER",
                  "BUDGETS",
                  "ANALYTICS",
                  ...(matchedFamily ? ["FAMILY_MEMBERS" as const] : []),
                ]);

                await sendTelegramMessage({
                  chatId,
                  text:
                    `${familyBanner}🧾 <b>Receipt Scanned &amp; Logged!</b>\n\n` +
                    formatExpenseConfirmation({
                      amount: amt,
                      category,
                      title,
                      accountName: rpcResult?.account_name || targetAccount?.name || "None",
                      newBalance: targetAccount ? rpcResult?.new_balance : undefined,
                    }),
                  replyMarkup: isFamilyMemberChat ? undefined : getExpenseActionKeyboard(rpcResult?.expense_id),
                });
                return NextResponse.json({ success: true, expense_id: rpcResult?.expense_id });
              }
            }
          }
        }
      }
    }

    // Default-Deny Family Chat Routing:
    // After /start, /help, and receipt photo logging, family chats are ONLY allowed
    // to log plain-text expenses without referencing owner bank accounts.
    // All analytics, charts, budgets, summaries, recent lists, portfolio queries,
    // transfers, income, and AI queries are denied by default.
    if (isFamilyMemberChat) {
      const familyIntent = classifyFinancialMessage(rawText, userAccounts);
      const isNaturalOwnerQuery =
        /^(?:chart|spending chart|pie chart|show chart|view chart|visual breakdown|budgets?|my budget|how are my budgets|budget status|how much did i spend|monthly spend|total spent|summary|my spend|spending|today spend|recent|history)$/i.test(
          rawText.trim()
        ) ||
        Boolean(aiMediaParsed?.intent && aiMediaParsed.intent !== "expense");

      if (isNaturalOwnerQuery || familyIntent.type !== "expense") {
        await sendTelegramMessage({
          chatId,
          text: "🔒 Only the primary account owner can view workspace analytics, budgets, summaries, or execute non-expense actions.",
        });
        return NextResponse.json({ status: "forbidden_family_scope" });
      }

      const targetAccount = matchAccount(familyIntent.data.accountQuery, userAccounts);
      if (targetAccount) {
        await sendTelegramMessage({
          chatId,
          text: "🔒 Only the primary account owner can record expenses against owner bank accounts.",
        });
        return NextResponse.json({ status: "forbidden_family_scope" });
      }

      const expenseDate = getLocalDateString(new Date(), "Asia/Kolkata");
      const familyIdempotencyTag = messageId ? `[telegram_${messageId}]` : null;
      const notesContent = familyIdempotencyTag
        ? `Family via Telegram ${familyIdempotencyTag} ("${rawText}")`
        : `Family via Telegram ("${rawText}")`;

      const familyMembers = await fetchUserFamilyMembers(userId).catch(() => []);
      const familyAttr = resolveFamilyExpenseAttribution({
        members: familyMembers,
        title: familyIntent.data.title,
        category: familyIntent.data.category,
        notes: notesContent,
        narration: `${rawText} ${familyIntent.data.title || ""}`,
        tags: ["telegram", "family"],
      });

      const { data: rpcResult, error: rpcErr } = await supabaseAdmin.rpc("fn_record_expense_atomic", {
        p_user_id: userId,
        p_title: familyAttr.title,
        p_amount: familyIntent.data.amount,
        p_category: familyAttr.category,
        p_account_id: null,
        p_expense_date: expenseDate,
        p_notes: notesContent,
        p_tags: familyAttr.tags,
      });

      if (rpcErr) {
        logger.error("Telegram family expense RPC failed", "TelegramWebhook", rpcErr, { userId });
        await sendTelegramMessage({
          chatId,
          text: `${voicePrefix}⚠️ <b>Error recording expense:</b> Could not save this entry right now.`,
        });
        return NextResponse.json({ error: "Failed to record expense" }, { status: 500 });
      }

      if (rpcResult?.expense_id) {
        await postExpenseJournal({
          userId,
          expenseId: String(rpcResult.expense_id),
          accountId: null,
          amount: familyIntent.data.amount,
          date: expenseDate,
          title: familyAttr.title,
          category: familyAttr.category,
        });
      }

      await invalidateUserCaches(userId, [
        "EXPENSES",
        "PORTFOLIO",
        "LEDGER",
        "BUDGETS",
        "ANALYTICS",
        ...(familyAttr.matchedMember ? ["FAMILY_MEMBERS" as const] : []),
      ]);

      await sendTelegramMessage({
        chatId,
        text: `${voicePrefix}${formatExpenseConfirmation({
          amount: familyIntent.data.amount,
          category: familyAttr.category,
          title: familyAttr.title,
          accountName: "Family / Cash",
        })}`,
      });

      return NextResponse.json({
        success: true,
        data: {
          expense_id: rpcResult?.expense_id,
          account: "Family / Cash",
        },
      });
    }

    // -------------------------------------------------------------
    // 7. Route Voice Intents or Text Commands to Unified Handlers
    // -------------------------------------------------------------
    const intentHint = aiMediaParsed?.intent;

    // A. Chart Action (/chart, "spending chart", voice "show my chart", or action:chart)
    const isChartQuery =
      intentHint === "chart_query" ||
      rawText === "/chart" ||
      rawText === "action:chart" ||
      /^(?:chart|spending chart|pie chart|show chart|view chart|visual breakdown)$/i.test(rawText.trim());

    if (isChartQuery) {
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

      // Render chart locally with Unicode bars so category totals are never sent to third-party chart services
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

    // B. Total Net Worth & Portfolio Overview (/portfolio, /networth, voice, or action:portfolio)
    const isPortfolioQuery =
      intentHint === "portfolio_query" ||
      rawText === "/portfolio" ||
      rawText === "/networth" ||
      rawText === "action:portfolio" ||
      /^(?:portfolio|net worth|my net worth|total assets|wealth summary)$/i.test(rawText.trim());

    if (isPortfolioQuery) {
      if (isFamilyMemberChat) {
        await sendTelegramMessage({
          chatId,
          text: "🔒 Only the primary account owner can view full workspace portfolio summaries.",
        });
        return NextResponse.json({ status: "forbidden_family_scope" });
      }
      return handleTelegramPortfolioQuery({ userId, chatId, userName, voicePrefix, webAppUrl });
    }

    // C. Stocks Portfolio (/stocks, "my stocks", voice, or action:stocks)
    const isStocksQuery =
      intentHint === "stocks_query" ||
      rawText === "/stocks" ||
      rawText === "/holdings" ||
      rawText === "action:stocks" ||
      /^(?:stocks|my stocks|stock holdings|shares|stock portfolio)$/i.test(rawText.trim());

    if (isStocksQuery) {
      if (isFamilyMemberChat) {
        await sendTelegramMessage({
          chatId,
          text: "🔒 Only the primary account owner can view owner stock holdings.",
        });
        return NextResponse.json({ status: "forbidden_family_scope" });
      }
      return handleTelegramStocksQuery({ userId, chatId, voicePrefix, webAppUrl });
    }

    // D. Live Stock Quote (/quote <symbol>, voice "quote Tata Motors", "price of RELIANCE")
    const quoteMatch = rawText.match(/^\/quote\s+([a-zA-Z0-9_.:]+)$/i) ||
      rawText.match(/^(?:quote|price of|stock price of|ltp of)\s+([a-zA-Z0-9_.:]+)$/i);

    if (quoteMatch || (intentHint === "quote_query" && aiMediaParsed?.symbol)) {
      const targetSymbol = (quoteMatch ? quoteMatch[1] : aiMediaParsed?.symbol) || "";
      return handleTelegramQuoteQuery({ targetSymbol, chatId, voicePrefix, webAppUrl });
    }

    // E. Add Stock Holding (/addstock <symbol> <quantity> <price> [exchange])
    const addStockMatch = rawText.match(/^\/addstock\s+([a-zA-Z0-9_.]+)\s+([0-9.]+)\s+([0-9.]+)(?:\s+(NSE|BSE))?$/i);
    if (addStockMatch || (intentHint === "add_stock" && aiMediaParsed?.symbol && (aiMediaParsed?.quantity || 0) > 0 && (aiMediaParsed?.price || 0) > 0)) {
      if (isFamilyMemberChat) {
        await sendTelegramMessage({
          chatId,
          text: "🔒 Only the primary account owner can modify stock holdings.",
        });
        return NextResponse.json({ status: "forbidden_family_scope" });
      }
      const sym = (addStockMatch ? addStockMatch[1] : aiMediaParsed?.symbol)!.toUpperCase().trim();
      const qty = addStockMatch ? parseFloat(addStockMatch[2]) : (aiMediaParsed?.quantity || 1);
      const price = addStockMatch ? parseFloat(addStockMatch[3]) : (aiMediaParsed?.price || 0);
      if (!Number.isFinite(qty) || qty <= 0 || !Number.isFinite(price) || price <= 0) {
        await sendTelegramMessage({
          chatId,
          text: `${voicePrefix}⚠️ <b>Invalid stock quantity or price.</b> Please use finite positive numbers.`,
          replyMarkup: getStandardInlineKeyboard(webAppUrl),
        });
        return NextResponse.json({ success: false, error: "Invalid stock quantity or price" }, { status: 400 });
      }
      const exchange = ((addStockMatch?.[4] || aiMediaParsed?.exchange || "NSE").toUpperCase() === "BSE" ? "BSE" : "NSE") as "NSE" | "BSE";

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
        const newAvg = newQty > 0 ? ((existingQty * existingAvg) + (qty * price)) / newQty : price;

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

    // F. Mutual Funds Portfolio (/mf, /mutualfunds, voice, or action:mf)
    const isMfQuery =
      intentHint === "mf_query" ||
      rawText === "/mf" ||
      rawText === "/mutualfunds" ||
      rawText === "action:mf" ||
      /^(?:mutual funds|my mf|mutual fund portfolio|sips|my sips)$/i.test(rawText.trim());

    if (isMfQuery) {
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

    // G. Bullion & Precious Metals (/bullion, /gold, /silver, voice, or action:bullion)
    const isBullionQuery =
      intentHint === "bullion_query" ||
      rawText === "/bullion" ||
      rawText === "/gold" ||
      rawText === "/silver" ||
      rawText === "action:bullion" ||
      /^(?:gold|silver|bullion|my gold|my silver|precious metals)$/i.test(rawText.trim());

    if (isBullionQuery) {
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

    // H. Set / Update Budget (/setbudget <category> <amount>, voice "set food budget to 8000")
    const isSetBudget =
      intentHint === "set_budget" ||
      rawText.startsWith("/setbudget") ||
      /^set\s+budget\s*(?:for)?\s*/i.test(rawText.trim());

    if (isSetBudget) {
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
        const clean = rawText.replace(/^\/setbudget\s*/i, "").replace(/^set\s+budget\s*(?:for)?\s*/i, "").trim();
        const match = clean.match(/^([a-zA-Z\s&]+?)\s*(?:to|=)?\s*(?:rs\.?|inr|₹)?\s*([0-9]+(?:\.[0-9]+)?)$/i);
        if (match) {
          catInput = match[1].trim();
          amt = parseFloat(match[2]);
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
          logger.error("Failed to update budget from Telegram webhook", "TelegramWebhook", budgetUpdErr, { userId, resolvedCat });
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
          logger.error("Failed to insert budget from Telegram webhook", "TelegramWebhook", budgetInsErr, { userId, resolvedCat });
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

    // I. Undo Last Transaction (/undo, "undo", "cancel last", voice "undo last transaction")
    const isUndo =
      intentHint === "undo" ||
      rawText === "/undo" ||
      /^(undo|cancel last|delete last|remove last|undo last)$/i.test(rawText.trim());

    if (isUndo) {
      if (isFamilyMemberChat) {
        await sendTelegramMessage({
          chatId,
          text: "🔒 Only the primary account owner can undo or delete workspace transactions.",
        });
        return NextResponse.json({ status: "forbidden_family_scope" });
      }
      const { data: latestExp } = await supabaseAdmin
        .from("expenses")
        .select("id, title, amount")
        .eq("user_id", userId)
        .order("created_at", { ascending: false })
        .limit(1)
        .maybeSingle();

      if (latestExp) {
        const { data: delResult, error: delErr } = await supabaseAdmin.rpc("fn_delete_expense_atomic", {
          p_expense_id: latestExp.id,
          p_user_id: userId,
        });

        if (!delErr) {
          await postReversalJournalForSource({
            userId,
            sourceTable: "expenses",
            sourceId: latestExp.id,
            reversalDate: getLocalDateString(new Date(), "Asia/Kolkata"),
            reason: "Telegram /undo command",
          });
          await invalidateUserCaches(userId, ["EXPENSES", "ACCOUNTS", "PORTFOLIO", "LEDGER", "BUDGETS", "ANALYTICS"]);

          await sendTelegramMessage({
            chatId,
            text: `${voicePrefix}${formatUndoConfirmation({
              type: "expense",
              title: delResult?.title || latestExp.title,
              amount: Number(delResult?.reversed_amount ?? delResult?.amount ?? latestExp.amount),
              accountName: delResult?.account_name || "Account",
              restoredBalance: delResult?.account_new_balance ?? delResult?.new_balance,
            })}`,
          });
          return NextResponse.json({ success: true, undone: latestExp.id });
        }
      }

      await sendTelegramMessage({
        chatId,
        text: `${voicePrefix}ℹ️ <b>Nothing to undo:</b> No recent transactions found in your workspace.`,
      });
      return NextResponse.json({ status: "nothing_to_undo" });
    }

    // J. Status Command (/status or action:status)
    if (rawText === "/status" || rawText === "status" || rawText === "action:status") {
      if (isFamilyMemberChat) {
        await sendTelegramMessage({
          chatId,
          text: "🔒 Only the primary account owner can view workspace status.",
        });
        return NextResponse.json({ status: "forbidden_family_scope" });
      }
      const { data: accountsList } = await supabaseAdmin
        .from("accounts")
        .select("id, name, balance, classification, type, is_active, archived_at")
        .eq("user_id", userId);
      const activeAccs = (accountsList || []).filter((a) => a.is_active !== false && !a.archived_at);
      const totalAccounts = activeAccs.length;
      const totalPortfolio = activeAccs.reduce((sum, a) => {
        const bal = Number(a.balance) || 0;
        const isLiab = a.classification === "liability" || /credit|loan/i.test(a.type || "");
        return isLiab ? sum - Math.abs(bal) : sum + bal;
      }, 0);

      const { data: userSet } = await supabaseAdmin
        .from("user_settings")
        .select("telegram_linked_at")
        .eq("id", userId)
        .maybeSingle();

      await sendTelegramMessage({
        chatId,
        text: `${voicePrefix}${formatStatusMessage({
          userName,
          accountCount: totalAccounts,
          totalPortfolio,
          botUsername,
          linkedAt: userSet?.telegram_linked_at || null,
        })}`,
        replyMarkup: getStandardInlineKeyboard(webAppUrl),
      });

      return NextResponse.json({ status: "status_sent" });
    }

    // K. Disconnect Chat (/unlink)
    if (rawText === "/unlink") {
      if (isFamilyMemberChat) {
        await sendTelegramMessage({
          chatId,
          text: "🔒 Only the primary account owner can unlink Telegram from this workspace.",
        });
        return NextResponse.json({ status: "forbidden_family_scope" });
      }
      // Only clear user_settings when THIS chat is the primary user's linked chat
      await supabaseAdmin
        .from("user_settings")
        .update({ telegram_chat_id: null, telegram_username: null, telegram_linked_at: null })
        .eq("id", userId)
        .eq("telegram_chat_id", chatIdStr);

      await supabaseAdmin
        .from("family_members")
        .update({ telegram_chat_id: null, telegram_username: null })
        .eq("telegram_chat_id", chatIdStr)
        .eq("user_id", userId);

      await sendTelegramMessage({
        chatId,
        text:
          `👋 <b>Telegram Disconnected</b>\n\n` +
          `Your Telegram chat is no longer linked to arthaX. You can re-link at any time using <code>/link &lt;token&gt;</code>.`,
        replyMarkup: getUnlinkedInlineKeyboard(webAppUrl),
      });

      return NextResponse.json({ status: "unlinked_successfully" });
    }

    // L. Balance Inquiry (/balance, /accounts, voice "what is my balance?", or action:balance)
    const isBalance =
      intentHint === "balance_query" ||
      rawText === "/balance" ||
      rawText === "/accounts" ||
      rawText === "action:balance" ||
      /^(?:what is my balance|check balance|my balance|balance|accounts|how much in|what are my balances)/i.test(rawText.trim());

    if (isBalance) {
      if (isFamilyMemberChat) {
        await sendTelegramMessage({
          chatId,
          text: "🔒 Only the primary account owner can view owner bank account balances.",
        });
        return NextResponse.json({ status: "forbidden_family_scope" });
      }
      const targetAcc = userAccounts.find((a) => rawText.toLowerCase().includes(a.name.toLowerCase()));
      if (targetAcc) {
        await sendTelegramMessage({
          chatId,
          text: `${voicePrefix}💳 <b>${escapeTelegramHtml(targetAcc.name)} Balance:</b> ₹${targetAcc.balance.toLocaleString("en-IN")}`,
          replyMarkup: getStandardInlineKeyboard(webAppUrl),
        });
        return NextResponse.json({ status: "balance_sent" });
      }

      await sendTelegramMessage({
        chatId,
        text: `${voicePrefix}${formatBalanceSummary(userAccounts)}`,
        replyMarkup: getStandardInlineKeyboard(webAppUrl),
      });
      return NextResponse.json({ status: "balance_sent" });
    }

    // M. Category Budgets Overview (/budget, /budgets, voice, or action:budget)
    const isBudget =
      intentHint === "budget_query" ||
      rawText === "/budget" ||
      rawText === "/budgets" ||
      rawText === "action:budget" ||
      /^(?:budgets|my budget|how are my budgets|budget status)$/i.test(rawText.trim());

    if (isBudget) {
      const currentMonth = getCurrentMonthYear();
      const monthStart = `${currentMonth}-01`;
      const today = getLocalDateString(new Date(), "Asia/Kolkata");
      const monthName = formatMonthDisplay(currentMonth);

      const [budgetRecordsRes, expensesRes] = await Promise.all([
        supabaseAdmin
          .from("budgets")
          .select("category, amount, month_year")
          .eq("user_id", userId)
          .eq("month_year", currentMonth),
        supabaseAdmin
          .from("expenses")
          .select("category, amount, title, notes, transaction_type, transfer_id, tags")
          .eq("user_id", userId)
          .gte("expense_date", monthStart)
          .lte("expense_date", today),
      ]);

      const spentMap: Record<string, number> = {};
      (expensesRes.data || []).forEach((e) => {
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
        const norm = normalizeCategoryName(e.category || "Other").toLowerCase();
        spentMap[norm] = (spentMap[norm] || 0) + (Number(e.amount) || 0);
      });

      const budgetList = (budgetRecordsRes.data || []).map((b) => {
        const budgeted = Number(b.amount) || 0;
        const norm = normalizeCategoryName(b.category || "Other").toLowerCase();
        const spent = Math.max(0, spentMap[norm] || 0);
        const percent = budgeted > 0 ? Math.round((spent / budgeted) * 100) : 0;
        return { category: b.category, budgeted, spent, percent };
      });

      await sendTelegramMessage({
        chatId,
        text: `${voicePrefix}${formatBudgetSummary({ budgets: budgetList, monthName })}`,
        replyMarkup: getStandardInlineKeyboard(webAppUrl),
      });

      return NextResponse.json({ status: "budget_sent" });
    }

    // N. Recent Expenses (/recent, /history, voice, or action:recent)
    if (rawText === "/recent" || rawText === "/history" || rawText === "action:recent") {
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

    // O. Spending Summary (/summary, /today, /report, voice, or action:summary)
    const isSpending =
      intentHint === "spending_query" ||
      rawText === "/summary" ||
      rawText === "/today" ||
      rawText === "/report" ||
      rawText === "action:summary" ||
      /^(?:how much did i spend|monthly spend|total spent|summary|my spend|spending|today spend)$/i.test(rawText.trim());

    if (isSpending) {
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

    // P. AI Financial Advice (/ai <query>, /ask <query>, voice question, or advice intent)
    const isAiPrompt = rawText.startsWith("/ai") || rawText.startsWith("/ask") || (intentHint === "advice" && Boolean(aiMediaParsed?.adviceResponse));
    if (isAiPrompt) {
      if (isFamilyMemberChat) {
        await sendTelegramMessage({
          chatId,
          text: "🔒 Only the primary account owner can query AI financial insights.",
        });
        return NextResponse.json({ status: "forbidden_family_scope" });
      }
      const queryPrompt = rawText.replace(/^\/(?:ai|ask)\s*/i, "").trim() || voiceTranscription;

      if (!queryPrompt) {
        await sendTelegramMessage({
          chatId,
          text:
            `🤖 <b>arthaX AI Financial Assistant</b>\n\n` +
            `Ask me anything about budgeting, saving, or wealth management:\n` +
            `• <code>/ai How can I save 20% on groceries?</code>\n` +
            `• <code>/ai Explain debt avalanche vs snowball</code>\n` +
            `• <code>/ai Can I afford a 15k vacation next month?</code>\n` +
            `• Or simply send a voice note with your question!`,
        });
        return NextResponse.json({ status: "ai_help_prompted" });
      }

      if (aiMediaParsed?.adviceResponse) {
        await sendTelegramMessage({
          chatId,
          text: `${voicePrefix}💡 <b>arthaX AI</b>\n\n${sanitizeTelegramAiHtml(aiMediaParsed.adviceResponse)}`,
          replyMarkup: getStandardInlineKeyboard(webAppUrl),
        });
        return NextResponse.json({ success: true, status: "ai_answered" });
      }

      const ragData = await buildLiveUserRagContext(userId, queryPrompt);
      const geminiRes = await generateFinancialAnswer({
        prompt: queryPrompt,
        userName,
        financialContext: ragData.liveSummary || undefined,
        ragContext: ragData.ragContext,
        accountsSummary: userAccounts.map((a) => ({ name: a.name, balance: a.balance, type: a.type })),
      });

      if (geminiRes.success && geminiRes.text) {
        await sendTelegramMessage({
          chatId,
          text: `${voicePrefix}💡 <b>arthaX AI</b>\n\n${sanitizeTelegramAiHtml(geminiRes.text)}`,
          replyMarkup: getStandardInlineKeyboard(webAppUrl),
        });
        return NextResponse.json({ success: true, status: "ai_answered", response: geminiRes.text });
      } else {
        await sendTelegramMessage({
          chatId,
          text: `${voicePrefix}⚠️ <i>AI service temporarily unavailable. Please try again shortly.</i>`,
        });
        return NextResponse.json({ success: false, error: geminiRes.error });
      }
    }

    // -------------------------------------------------------------
    // 8. Natural Language & Regex Transaction Parser
    // -------------------------------------------------------------
    const idempotencyTag = messageId ? `[telegram_${messageId}]` : null;

    // Explicit "add ... to family" command (creates/updates Family card ONLY when user asks)
    const explicitAddFamilySpec = parseAddToFamilyIntent({ text: rawText });
    if (explicitAddFamilySpec) {
      if (isFamilyMemberChat) {
        await sendTelegramMessage({
          chatId,
          text: "🔒 Only the primary account owner can add or update family cards.",
        });
        return NextResponse.json({ status: "forbidden_family_scope" });
      }
      try {
        const ensured = await ensureFamilyMemberCard({ userId, spec: explicitAddFamilySpec });
        const parsedAmountCtx = parseExpenseMessage(explicitAddFamilySpec.cleanedAmountText, userAccounts);
        const transferAmount =
          parsedAmountCtx.amount && parsedAmountCtx.amount > 0 && parsedAmountCtx.amount <= 10_000_000
            ? parsedAmountCtx.amount
            : 0;

        let expenseId: string | undefined;
        let accountName = "None";
        let newBalance: number | undefined;

        if (transferAmount > 0) {
          const targetAccount = matchAccount(parsedAmountCtx.accountQuery, userAccounts);
          const expenseDate = getLocalDateString(new Date(), "Asia/Kolkata");
          const notesContent = idempotencyTag
            ? `Automated via Telegram ${idempotencyTag} ("${rawText}")`
            : `Automated via Telegram ("${rawText}")`;

          const { data: rpcResult, error: rpcErr } = await supabaseAdmin.rpc("fn_record_expense_atomic", {
            p_user_id: userId,
            p_title: `Money sent to ${ensured.member.name}`,
            p_amount: transferAmount,
            p_category: "Family & Child Care",
            p_account_id: targetAccount?.id || null,
            p_expense_date: expenseDate,
            p_notes: notesContent,
            p_tags: [
              "telegram",
              "automated",
              "family",
              "family_support",
              buildFamilyMemberTag(ensured.member.id),
            ],
          });

          if (!rpcErr && rpcResult) {
            expenseId = rpcResult.expense_id;
            accountName = rpcResult.account_name || targetAccount?.name || "None";
            newBalance = targetAccount ? rpcResult.new_balance : undefined;
            if (expenseId) {
              await postExpenseJournal({
                userId,
                expenseId: String(expenseId),
                accountId: targetAccount?.id || null,
                amount: transferAmount,
                date: expenseDate,
                title: `Money sent to ${ensured.member.name}`,
                category: "Family & Child Care",
              });
            }
          }
        }

        await invalidateCachedData([
          getUserCacheKey(userId, CACHE_KEYS.FAMILY_MEMBERS),
          ...(transferAmount > 0
            ? [
                getUserCacheKey(userId, CACHE_KEYS.EXPENSES),
                getUserCacheKey(userId, CACHE_KEYS.ACCOUNTS),
                getUserCacheKey(userId, CACHE_KEYS.PORTFOLIO),
                getUserCacheKey(userId, CACHE_KEYS.LEDGER),
                getUserCacheKey(userId, CACHE_KEYS.BUDGETS),
              ]
            : []),
        ]);

        const cardActionLabel = ensured.created
          ? "Family Card Created"
          : ensured.updated
            ? "Family Card Updated"
            : "Family Card Matched";
        const detailLines = [
          `• <b>Name:</b> ${escapeTelegramHtml(ensured.member.name)}`,
          `• <b>Relation:</b> ${escapeTelegramHtml(explicitAddFamilySpec.relationship)}`,
          ensured.member.upi_vpa ? `• <b>UPI ID:</b> <code>${escapeTelegramHtml(ensured.member.upi_vpa)}</code>` : null,
          ensured.member.phone ? `• <b>Phone:</b> <code>${escapeTelegramHtml(ensured.member.phone)}</code>` : null,
          Array.isArray(ensured.member.aliases) && ensured.member.aliases.length > 0
            ? `• <b>Aliases:</b> ${escapeTelegramHtml(ensured.member.aliases.join(", "))}`
            : null,
        ]
          .filter(Boolean)
          .join("\n");

        const transferSection =
          transferAmount > 0
            ? `\n\n` +
              formatExpenseConfirmation({
                amount: transferAmount,
                category: "Family & Child Care",
                title: `Money sent to ${ensured.member.name}`,
                accountName,
                newBalance,
              })
            : "";

        await sendTelegramMessage({
          chatId,
          text: `${voicePrefix}👨‍👩‍👧‍👦 <b>${cardActionLabel}!</b>\n\n${detailLines}${transferSection}`,
          replyMarkup: expenseId ? getExpenseActionKeyboard(expenseId) : getStandardInlineKeyboard(webAppUrl),
        });

        return NextResponse.json({
          success: true,
          family_member_id: ensured.member.id,
          created: ensured.created,
          expense_id: expenseId,
        });
      } catch (famErr) {
        logger.error("Failed to process add-to-family command", "TelegramWebhook", famErr);
        await sendTelegramMessage({
          chatId,
          text: `${voicePrefix}⚠️ <b>Could not add family member right now.</b> Please try again.`,
        });
        return NextResponse.json({ success: false, error: "Failed to create family member" }, { status: 500 });
      }
    }

    // Pure Standalone Number (e.g. "623", "500") -> 1-Tap Category Picker Keyboard
    const isPureNumber = /^(?:rs\.?|inr|₹)?\s*([0-9]+(?:\.[0-9]+)?)\s*(?:rs\.?|inr|₹)?$/i.test(rawText.trim());
    if (isPureNumber) {
      const pureAmount = parseFloat(rawText.replace(/[^0-9.]/g, ""));
      if (Number.isFinite(pureAmount) && pureAmount > 0) {
        if (isFamilyMemberChat) {
          await sendTelegramMessage({
            chatId,
            text: "🔒 Only the primary account owner can log quick bank-account expenses.",
          });
          return NextResponse.json({ status: "forbidden_family_scope" });
        }
        const expenseDate = getLocalDateString(new Date(), "Asia/Kolkata");
        const defaultAccount = userAccounts[0] || null;

        const { data: rpcResult, error: rpcErr } = await supabaseAdmin.rpc("fn_record_expense_atomic", {
          p_user_id: userId,
          p_title: "Quick Expense",
          p_amount: pureAmount,
          p_category: "Other & Contingency",
          p_account_id: defaultAccount?.id || null,
          p_expense_date: expenseDate,
          p_notes: `Automated via Telegram ("${rawText}")`,
          p_tags: ["telegram", "quick_number"],
        });

        if (!rpcErr) {
          if (rpcResult?.expense_id) {
            await postExpenseJournal({
              userId,
              expenseId: String(rpcResult.expense_id),
              accountId: defaultAccount?.id || null,
              amount: pureAmount,
              date: expenseDate,
              title: "Quick Expense",
              category: "Other & Contingency",
            });
          }
          await invalidateUserCaches(userId, ["EXPENSES", "ACCOUNTS", "PORTFOLIO", "LEDGER", "BUDGETS", "ANALYTICS"]);

          const accountName = rpcResult?.account_name || defaultAccount?.name || "Cash";
          await sendTelegramMessage({
            chatId,
            text:
              `${voicePrefix}⚡ <b>Logged ${formatCurrencyINR(pureAmount)}</b> from <b>${escapeTelegramHtml(accountName)}</b>\n\n` +
              `Tap below to set the category:`,
            replyMarkup: getAmbiguousExpenseKeyboard(rpcResult?.expense_id),
          });

          return NextResponse.json({ success: true, expense_id: rpcResult?.expense_id });
        }
      }
    }

    // AI Semantic Resolution & Intent Extraction
    let aiParsed: ParsedFinancialAI | null = aiMediaParsed;
    if (!aiParsed && process.env.GEMINI_API_KEY && !rawText.startsWith("/")) {
      aiParsed = await parseFinancialInputWithGemini({
        text: rawText,
        userName,
        accountsSummary: userAccounts.map((a) => ({ name: a.name, balance: a.balance, type: a.type })),
      });
    }

    if (aiParsed?.intent === "advice" && aiParsed.adviceResponse) {
      await sendTelegramMessage({
        chatId,
        text: `${voicePrefix}💡 <b>arthaX AI</b>\n\n${sanitizeTelegramAiHtml(aiParsed.adviceResponse)}`,
        replyMarkup: getStandardInlineKeyboard(webAppUrl),
      });
      return NextResponse.json({ success: true, status: "ai_advice" });
    }

    // Direct /expense command e.g. "/expense Coffee 150 Cash"
    const directExpMatch = rawText.match(/^\/expense\s+([a-zA-Z0-9\s&]+?)\s+(?:rs\.?|inr|₹)?\s*([0-9]+(?:\.[0-9]+)?)(?:\s+([a-zA-Z0-9]+))?$/i);
    if (directExpMatch) {
      const expAmt = parseFloat(directExpMatch[2]);
      if (Number.isFinite(expAmt) && expAmt > 0) {
        aiParsed = {
          intent: "expense",
          title: directExpMatch[1].trim(),
          amount: expAmt,
          category: "Other & Contingency",
          accountQuery: directExpMatch[3]?.trim() || "",
          confidence: 1,
        };
      }
    }

    // Direct /income command e.g. "/income Freelance 25000 SBI"
    const directIncMatch = rawText.match(/^\/income\s+([a-zA-Z0-9\s&]+?)\s+(?:rs\.?|inr|₹)?\s*([0-9]+(?:\.[0-9]+)?)(?:\s+([a-zA-Z0-9]+))?$/i);
    if (directIncMatch) {
      const incAmt = parseFloat(directIncMatch[2]);
      if (Number.isFinite(incAmt) && incAmt > 0) {
        aiParsed = {
          intent: "income",
          title: directIncMatch[1].trim(),
          amount: incAmt,
          category: "Salary",
          accountQuery: directIncMatch[3]?.trim() || "",
          confidence: 1,
        };
      }
    }

    // Fallback to classic intent classifier if AI did not return a definitive financial action
    const intent =
      aiParsed && aiParsed.intent && aiParsed.intent !== "unknown" && aiParsed.intent !== "advice" && (aiParsed.amount || 0) > 0
        ? {
            type: aiParsed.intent as "expense" | "income" | "transfer",
            data: {
              amount: aiParsed.amount || 0,
              title: aiParsed.title || (aiParsed.intent === "income" ? "Income" : "Expense"),
              category: aiParsed.category || (aiParsed.intent === "income" ? "Salary" : "Other & Contingency"),
              accountQuery: aiParsed.accountQuery,
              fromAccountQuery: aiParsed.fromAccountQuery || "",
              toAccountQuery: aiParsed.toAccountQuery || "",
              rawText,
            },
          }
        : classifyFinancialMessage(rawText, userAccounts);

    // Case A: Transfer between accounts
    if (intent.type === "transfer") {
      if (isFamilyMemberChat) {
        await sendTelegramMessage({
          chatId,
          text: "🔒 Only the primary account owner can execute transfers between accounts.",
        });
        return NextResponse.json({ status: "forbidden_family_scope" });
      }
      const fromAcc = matchAccount(intent.data.fromAccountQuery, userAccounts);
      const toAcc = matchAccount(intent.data.toAccountQuery, userAccounts);

      if (!fromAcc || !toAcc || fromAcc.id === toAcc.id) {
        await sendTelegramMessage({
          chatId,
          text:
            `${voicePrefix}⚠️ <b>Could not match distinct accounts for transfer</b>\n\n` +
            `From: <code>${escapeTelegramHtml(intent.data.fromAccountQuery)}</code>\n` +
            `To: <code>${escapeTelegramHtml(intent.data.toAccountQuery)}</code>\n\n` +
            `Your accounts: ${userAccounts.map((a) => `<b>${escapeTelegramHtml(a.name)}</b>`).join(", ")}`,
        });
        return NextResponse.json({ success: false, error: "Account match failed" });
      }

      const todayDate = getLocalDateString(new Date(), "Asia/Kolkata");
      const { data: tResult, error: tErr } = await supabaseAdmin.rpc("fn_record_transfer_atomic", {
        p_user_id: userId,
        p_from_account_id: fromAcc.id,
        p_to_account_id: toAcc.id,
        p_amount: intent.data.amount,
        p_transfer_date: todayDate,
        p_notes: `Automated via Telegram ("${rawText}")`,
      });

      if (tErr) {
        logger.error("Telegram transfer RPC failed", "TelegramWebhook", tErr, { userId });
        await sendTelegramMessage({
          chatId,
          text: `${voicePrefix}⚠️ <b>Transfer failed:</b> Unable to complete the transfer right now. Please try again shortly.`,
        });
        return NextResponse.json({ error: "Transfer failed" }, { status: 500 });
      }

      if (tResult?.transfer_id) {
        await postTransferJournal({
          userId,
          transferId: String(tResult.transfer_id),
          fromAccountId: fromAcc.id,
          toAccountId: toAcc.id,
          amount: intent.data.amount,
          date: todayDate,
          notes: `Automated via Telegram ("${rawText}")`,
        });
      }

      await invalidateCachedData([
        getUserCacheKey(userId, CACHE_KEYS.ACCOUNTS),
        getUserCacheKey(userId, CACHE_KEYS.TRANSFERS),
        getUserCacheKey(userId, CACHE_KEYS.PORTFOLIO),
        getUserCacheKey(userId, CACHE_KEYS.LEDGER),
      ]);

      await sendTelegramMessage({
        chatId,
        text: `${voicePrefix}${formatTransferConfirmation({
          amount: intent.data.amount,
          fromAccountName: fromAcc.name,
          toAccountName: toAcc.name,
          fromBalance: tResult?.from_new_balance,
          toBalance: tResult?.to_new_balance,
        })}`,
        replyMarkup: getStandardInlineKeyboard(webAppUrl),
      });

      return NextResponse.json({ success: true, transfer: true });
    }

    // Case B: Income (Credits / Salary / Freelance / Dividends)
    if (intent.type === "income") {
      if (isFamilyMemberChat) {
        await sendTelegramMessage({
          chatId,
          text: "🔒 Only the primary account owner can record workspace income.",
        });
        return NextResponse.json({ status: "forbidden_family_scope" });
      }
      const targetAccount = matchAccount(intent.data.accountQuery, userAccounts);
      const todayDate = getLocalDateString(new Date(), "Asia/Kolkata");
      const notesContent = idempotencyTag
        ? `Automated via Telegram ${idempotencyTag} ("${rawText}")`
        : `Automated via Telegram ("${rawText}")`;

      const { data: rpcResult, error: rpcErr } = await supabaseAdmin.rpc("fn_record_income_atomic", {
        p_user_id: userId,
        p_title: intent.data.title,
        p_amount: intent.data.amount,
        p_category: intent.data.category,
        p_frequency: "One-time",
        p_account_id: targetAccount?.id || null,
        p_received_date: todayDate,
        p_notes: notesContent,
        p_tags: ["telegram", "automated", "income"],
      });

      if (rpcErr) {
        logger.error("Telegram income RPC failed", "TelegramWebhook", rpcErr, { userId });
        await sendTelegramMessage({
          chatId,
          text: `${voicePrefix}⚠️ <b>Error recording income:</b> Could not save this entry right now. Please try again.`,
        });
        return NextResponse.json({ error: "Failed to record income" }, { status: 500 });
      }

      if (rpcResult?.income_id) {
        await postIncomeJournal({
          userId,
          incomeId: String(rpcResult.income_id),
          accountId: targetAccount?.id || null,
          amount: intent.data.amount,
          date: todayDate,
          title: intent.data.title,
          category: intent.data.category,
        });
      }

      await invalidateCachedData([
        getUserCacheKey(userId, CACHE_KEYS.INCOME),
        getUserCacheKey(userId, CACHE_KEYS.ACCOUNTS),
        getUserCacheKey(userId, CACHE_KEYS.PORTFOLIO),
        getUserCacheKey(userId, CACHE_KEYS.LEDGER),
      ]);

      const updatedBalance = rpcResult?.new_balance;
      const accountName = rpcResult?.account_name || (targetAccount ? targetAccount.name : "None");

      await sendTelegramMessage({
        chatId,
        text: `${voicePrefix}${formatIncomeConfirmation({
          amount: intent.data.amount,
          category: intent.data.category,
          title: intent.data.title,
          accountName,
          newBalance: updatedBalance,
        })}`,
        replyMarkup: getIncomeActionKeyboard(rpcResult?.income_id),
      });

      return NextResponse.json({ success: true, income_id: rpcResult?.income_id });
    }

    // Case C: Expense (Standard purchase, debit alert, Swiggy, Uber, etc.)
    if (intent.type === "expense") {
      const targetAccount = matchAccount(intent.data.accountQuery, userAccounts);
      if (isFamilyMemberChat && targetAccount) {
        await sendTelegramMessage({
          chatId,
          text: "🔒 Only the primary account owner can record expenses against owner bank accounts.",
        });
        return NextResponse.json({ status: "forbidden_family_scope" });
      }
      const expenseDate = getLocalDateString(new Date(), "Asia/Kolkata");
      const notesContent = idempotencyTag
        ? `Automated via Telegram ${idempotencyTag} ("${rawText}")`
        : `Automated via Telegram ("${rawText}")`;

      const familyMembers = await fetchUserFamilyMembers(userId).catch(() => []);
      const familyAttr = resolveFamilyExpenseAttribution({
        members: familyMembers,
        title: intent.data.title,
        category: intent.data.category,
        notes: notesContent,
        narration: `${rawText} ${intent.data.title || ""}`,
        tags: ["telegram", "automated"],
      });

      const finalTitle = familyAttr.title;
      const finalCategory = familyAttr.category;
      const finalTags = familyAttr.tags;

      const { data: rpcResult, error: rpcErr } = await supabaseAdmin.rpc("fn_record_expense_atomic", {
        p_user_id: userId,
        p_title: finalTitle,
        p_amount: intent.data.amount,
        p_category: finalCategory,
        p_account_id: targetAccount?.id || null,
        p_expense_date: expenseDate,
        p_notes: notesContent,
        p_tags: finalTags,
      });

      if (rpcErr) {
        logger.error("Telegram expense RPC failed", "TelegramWebhook", rpcErr, { userId });
        await sendTelegramMessage({
          chatId,
          text: `${voicePrefix}⚠️ <b>Error recording expense:</b> Could not save this entry right now. Please try again.`,
        });
        return NextResponse.json({ error: "Failed to record expense" }, { status: 500 });
      }

      if (rpcResult?.expense_id) {
        await postExpenseJournal({
          userId,
          expenseId: String(rpcResult.expense_id),
          accountId: targetAccount?.id || null,
          amount: intent.data.amount,
          date: expenseDate,
          title: finalTitle,
          category: finalCategory,
        });
      }

      await invalidateCachedData([
        getUserCacheKey(userId, CACHE_KEYS.EXPENSES),
        getUserCacheKey(userId, CACHE_KEYS.ACCOUNTS),
        getUserCacheKey(userId, CACHE_KEYS.PORTFOLIO),
        getUserCacheKey(userId, CACHE_KEYS.LEDGER),
        getUserCacheKey(userId, CACHE_KEYS.BUDGETS),
        ...(familyAttr.matchedMember ? [getUserCacheKey(userId, CACHE_KEYS.FAMILY_MEMBERS)] : []),
      ]);

      const updatedBalance = rpcResult?.new_balance;
      const accountName = rpcResult?.account_name || (targetAccount ? targetAccount.name : "None");

      await sendTelegramMessage({
        chatId,
        text: `${voicePrefix}${formatExpenseConfirmation({
          amount: intent.data.amount,
          category: finalCategory,
          title: finalTitle,
          accountName,
          newBalance: targetAccount ? updatedBalance : undefined,
        })}`,
        replyMarkup: getExpenseActionKeyboard(rpcResult?.expense_id),
      });

      return NextResponse.json({
        success: true,
        data: {
          expense_id: rpcResult?.expense_id,
          account: accountName,
          new_balance: updatedBalance,
        },
      });
    }

    // Case D: General Conversational Query -> Hybrid RAG + Gemini AI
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

    // Fallback if unrecognized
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
  } catch (err: unknown) {
    if (claimedUpdateKey) {
      await releaseIdempotency(claimedUpdateKey).catch(() => {});
    }
    const message = safeServerErrorMessage(err, "Internal server error");
    logger.error("Telegram webhook error", "TelegramWebhook", err);
    return NextResponse.json({ error: message }, { status: 500 });
  }
}
