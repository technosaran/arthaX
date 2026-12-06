import { NextRequest, NextResponse } from "next/server";
import crypto from "crypto";
import { supabaseAdmin } from "@/utils/supabase/admin";
import { parseExpenseMessage, matchAccount, AccountSummary } from "@/utils/expenseParser";
import { classifyFinancialMessage } from "@/utils/financeParser";
import { sendWhatsAppTextMessage } from "@/utils/whatsapp";
import { invalidateCachedData, getUserCacheKey, CACHE_KEYS } from "@/utils/redis";
import { invalidateUserCaches } from "@/lib/backend/cacheInvalidation";
import { getLocalDateString } from "@/utils/monthUtils";
import { constantTimeCompare } from "@/utils/crypto";
import { rateLimit, checkAndSetIdempotency } from "@/utils/rateLimit";
import { fetchUserFamilyMembers } from "@/lib/backend/classificationContext";
import { resolveFamilyExpenseAttribution } from "@/utils/familyMatcher";

/**
 * Webhook Verification Handler (GET)
 * Meta WhatsApp Cloud API uses this endpoint during webhook configuration to verify ownership.
 */
export async function GET(req: NextRequest) {
  const { searchParams } = new URL(req.url);
  const mode = searchParams.get("hub.mode");
  const token = searchParams.get("hub.verify_token");
  const challenge = searchParams.get("hub.challenge");

  const configuredToken = process.env.WHATSAPP_VERIFY_TOKEN;
  const isProduction =
    process.env.NODE_ENV === "production" || Boolean(process.env.VERCEL_ENV);
  const isTest = process.env.NODE_ENV === "test" || Boolean(process.env.VITEST);

  if (isProduction && !configuredToken) {
    return NextResponse.json({ error: "Server configuration error: WHATSAPP_VERIFY_TOKEN missing." }, { status: 500 });
  }

  const verifyToken = configuredToken || (isTest ? "arthax_secure_whatsapp_token_2026" : "");

  if (mode === "subscribe" && token && constantTimeCompare(token, verifyToken)) {
    return new Response(challenge || "", { status: 200 });
  }

  return NextResponse.json({ error: "Verification failed. Token mismatch." }, { status: 403 });
}

/**
 * Validates Meta WhatsApp HMAC-SHA256 signature
 */
function verifyMetaSignature(rawBody: string, signatureHeader: string | null, appSecret: string): boolean {
  if (!signatureHeader || !signatureHeader.startsWith("sha256=")) {
    return false;
  }
  const expectedHash = signatureHeader.replace("sha256=", "").trim();
  const hmac = crypto.createHmac("sha256", appSecret);
  const calculatedHash = hmac.update(rawBody).digest("hex");

  try {
    return crypto.timingSafeEqual(
      Buffer.from(expectedHash, "hex"),
      Buffer.from(calculatedHash, "hex")
    );
  } catch {
    return false;
  }
}

/**
 * Incoming Webhook Message Handler (POST)
 * Receives messages from WhatsApp Cloud API, parses them, logs expenses atomically,
 * updates caches, and sends a WhatsApp confirmation.
 */
export async function POST(req: NextRequest) {
  try {
    const clientIp =
      req.headers.get("x-real-ip") ||
      req.headers.get("x-forwarded-for")?.split(",")[0]?.trim() ||
      "anonymous";
    const rl = await rateLimit(`wa_webhook:${clientIp}`, 60, 60);
    if (!rl.success) {
      return NextResponse.json({ error: "Rate limit exceeded" }, { status: 429 });
    }

    const rawBody = await req.text();
    const appSecret = process.env.WHATSAPP_APP_SECRET;
    const signature = req.headers.get("x-hub-signature-256");

    // Enforce HMAC-SHA256 signature verification in all non-test environments
    const isTest = process.env.NODE_ENV === "test" || Boolean(process.env.VITEST);
    if (!isTest && !appSecret) {
      return NextResponse.json({ error: "Server configuration error: WHATSAPP_APP_SECRET missing." }, { status: 500 });
    }

    if (appSecret) {
      const isValid = verifyMetaSignature(rawBody, signature, appSecret);
      if (!isValid) {
        console.warn("[WhatsApp Webhook] Invalid HMAC signature detected.");
        return NextResponse.json({ error: "Unauthorized: Invalid webhook signature." }, { status: 401 });
      }
    }

    let body: Record<string, unknown>;
    try {
      body = JSON.parse(rawBody);
    } catch {
      return NextResponse.json({ error: "Invalid JSON payload" }, { status: 400 });
    }

    // 1. Support direct testing or official Meta Cloud API payload
    let messageText = "";
    let senderPhone = "";
    let phoneNumberId = process.env.WHATSAPP_PHONE_NUMBER_ID || "";
    let explicitUserId = "";
    let messageId: string | null = null;

    if (typeof body.text === "string") {
      messageText = body.text;
      senderPhone = typeof body.phone === "string" ? body.phone : "test_user";
      // Prevent cross-user privilege escalation: explicit user_id is strictly accepted in automated unit tests only
      if (isTest) {
        explicitUserId = typeof body.user_id === "string" ? body.user_id : "";
      }
      messageId = typeof body.message_id === "string" ? body.message_id : `direct_${Date.now()}`;
    } else if (Array.isArray(body.entry) && body.entry[0]) {
      const entryObj = body.entry[0] as { changes?: Array<{ value?: { metadata?: { phone_number_id?: string }; messages?: Array<{ id?: string; from?: string; type?: string; text?: { body?: string } }> } }> };
      const changeVal = entryObj.changes?.[0]?.value;
      if (changeVal) {
        phoneNumberId = changeVal.metadata?.phone_number_id || phoneNumberId;
        const messageObj = changeVal.messages?.[0];

        if (!messageObj) {
          return NextResponse.json({ status: "acknowledged_status_update" });
        }

        senderPhone = messageObj.from || "";
        messageId = messageObj.id || null;

        if (messageObj.type === "text" && messageObj.text?.body) {
          messageText = messageObj.text.body;
        } else {
          if (senderPhone) {
            await sendWhatsAppTextMessage({
              phoneNumberId,
              to: senderPhone,
              message:
                "Please send text messages or copy-paste transaction SMS to log expenses.\n\n" +
                "*Examples:*\n" +
                "• *Dinner 500 HDFC*\n" +
                "• *Petrol 1200 Cash*\n" +
                "• *Groceries 450 SBI*\n" +
                "• *Uber 320*",
            });
          }
          return NextResponse.json({ status: "ignored_non_text_message" });
        }
      }
    }

    if (!messageText.trim()) {
      return NextResponse.json({ error: "Empty or unrecognized message" }, { status: 400 });
    }

    // -------------------------------------------------------------
    // 2. Resolve User ID strictly (Eliminated unsafe unauthenticated fallback)
    // -------------------------------------------------------------
    let userId = explicitUserId || null;

    const trailingTen = (raw: string | undefined | null) => {
      const digits = String(raw || "").replace(/\D/g, "");
      return digits.length >= 10 ? digits.slice(-10) : "";
    };
    const senderTen = trailingTen(senderPhone);
    const authorizedPhone = process.env.WHATSAPP_AUTHORIZED_PHONE;
    const authorizedUserId = process.env.WHATSAPP_AUTHORIZED_USER_ID;
    const authPhoneMatches = Boolean(
      authorizedPhone &&
        (senderPhone === authorizedPhone ||
          (senderTen && senderTen === trailingTen(authorizedPhone)))
    );
    if (authorizedUserId && (authPhoneMatches || (isTest && senderPhone === "test_user"))) {
      userId = authorizedUserId;
    }

    // Check if phone matches user in family_members (exact match first, then 10-digit suffix)
    if (!userId && senderPhone && senderPhone !== "test_user") {
      const { data: exactMember } = await supabaseAdmin
        .from("family_members")
        .select("user_id")
        .eq("phone", senderPhone)
        .limit(1)
        .maybeSingle();

      if (exactMember?.user_id) {
        userId = exactMember.user_id;
      } else if (senderTen) {
        const { data: fuzzyMembers } = await supabaseAdmin
          .from("family_members")
          .select("user_id, phone")
          .ilike("phone", `%${senderTen}`)
          .limit(5);
        const matched = (fuzzyMembers || []).find((m) => trailingTen(m.phone) === senderTen);
        if (matched?.user_id) {
          userId = matched.user_id;
        }
      }
    }

    if (!userId) {
      console.warn(`[WhatsApp Webhook] Unmapped sender phone: ${senderPhone}. Rejecting to prevent cross-tenant corruption.`);
      if (senderPhone && senderPhone !== "test_user") {
        await sendWhatsAppTextMessage({
          phoneNumberId,
          to: senderPhone,
          message:
            "Your WhatsApp number is not linked to an active ArthaX account. Please configure your phone number in ArthaX Settings.",
        });
      }
      return NextResponse.json({ error: "User resolution failed. Phone not linked." }, { status: 403 });
    }

    // -------------------------------------------------------------
    // 3. Idempotency Check: Prevent duplicate logging on webhook retries
    // -------------------------------------------------------------
    if (messageId) {
      const isFresh = await checkAndSetIdempotency(`wa_msg:${messageId}`, 600);
      if (!isFresh) {
        return NextResponse.json({
          status: "already_processed",
          duplicate: true,
        });
      }

      const escapedMsgId = messageId.replace(/[\\%_]/g, (ch) => `\\${ch}`);
      const { data: existingExpense } = await supabaseAdmin
        .from("expenses")
        .select("id, title, amount")
        .ilike("notes", `%${escapedMsgId}%`)
        .eq("user_id", userId)
        .limit(1)
        .maybeSingle();

      if (existingExpense) {
        return NextResponse.json({
          status: "already_processed",
          duplicate: true,
          expense_id: existingExpense.id,
        });
      }
    }

    // -------------------------------------------------------------
    // 4. Fetch Accounts for this User
    // -------------------------------------------------------------
    const { data: accounts, error: accErr } = await supabaseAdmin
      .from("accounts")
      .select("id, name, type, balance, last_four, classification, is_active, archived_at")
      .eq("user_id", userId);

    if (accErr) {
      console.error("[WhatsApp Webhook] Error fetching accounts:", accErr);
    }

    const userAccounts: AccountSummary[] = (accounts || [])
      .filter((a) => a.is_active !== false && !a.archived_at)
      .map((a) => ({
        id: a.id,
        name: a.name,
        type: a.type,
        balance: Number(a.balance) || 0,
        last_four: a.last_four,
      }));

    // -------------------------------------------------------------
    // 5. Classify Intent & Parse Message (Transfer vs Income vs Expense)
    // -------------------------------------------------------------
    const intent = classifyFinancialMessage(messageText, userAccounts);
    const txDate = getLocalDateString(new Date(), "Asia/Kolkata");
    const notesContent = messageId
      ? `Automated via WhatsApp [${messageId}] ("${messageText}")`
      : `Automated via WhatsApp ("${messageText}")`;
    const currencyFormatter = new Intl.NumberFormat("en-IN", {
      style: "currency",
      currency: "INR",
      maximumFractionDigits: 2,
    });

    if (intent.type === "transfer") {
      const fromAcc = matchAccount(intent.data.fromAccountQuery, userAccounts);
      const toAcc = matchAccount(intent.data.toAccountQuery, userAccounts);
      if (!fromAcc || !toAcc) {
        const helpMsg =
          `Could not identify both accounts for transfer in:\n"${messageText}"\n\n` +
          `Try: *Transfer 5000 from HDFC to Cash*`;
        if (senderPhone && senderPhone !== "test_user") {
          await sendWhatsAppTextMessage({ phoneNumberId, to: senderPhone, message: helpMsg });
        }
        return NextResponse.json({ success: false, message: "Could not identify transfer accounts" });
      }

      const { data: tResult, error: tErr } = await supabaseAdmin.rpc("fn_record_transfer_atomic", {
        p_user_id: userId,
        p_from_account_id: fromAcc.id,
        p_to_account_id: toAcc.id,
        p_amount: intent.data.amount,
        p_transfer_date: txDate,
        p_notes: notesContent,
      });

      if (tErr) {
        console.error("[WhatsApp Webhook] Atomic transfer failed:", tErr);
        return NextResponse.json({ error: "Failed to record transfer" }, { status: 500 });
      }

      await invalidateUserCaches(userId, ["ACCOUNTS", "TRANSFERS", "PORTFOLIO", "LEDGER"]).catch(() => {});

      const replyMsg =
        `*Transfer Logged!*\n\n` +
        `*Amount:* ${currencyFormatter.format(intent.data.amount)}\n` +
        `*From:* ${fromAcc.name}\n` +
        `*To:* ${toAcc.name}\n\n` +
        `_Logged automatically in ArthaX_`;

      if (senderPhone && senderPhone !== "test_user") {
        await sendWhatsAppTextMessage({ phoneNumberId, to: senderPhone, message: replyMsg });
      }

      return NextResponse.json({
        success: true,
        data: {
          transfer_id: tResult?.transfer_id,
          from_account: fromAcc.name,
          to_account: toAcc.name,
          amount: intent.data.amount,
          reply_preview: replyMsg,
        },
      });
    }

    if (intent.type === "income") {
      const targetAccount = matchAccount(intent.data.accountQuery, userAccounts);
      const { data: incResult, error: incErr } = await supabaseAdmin.rpc("fn_record_income_atomic", {
        p_user_id: userId,
        p_title: intent.data.title,
        p_amount: intent.data.amount,
        p_category: intent.data.category,
        p_frequency: "one-time",
        p_account_id: targetAccount?.id || null,
        p_received_date: txDate,
        p_notes: notesContent,
        p_tags: ["whatsapp", "automated", "income"],
      });

      if (incErr) {
        console.error("[WhatsApp Webhook] Atomic income creation failed:", incErr);
        return NextResponse.json({ error: "Failed to record income" }, { status: 500 });
      }

      await invalidateUserCaches(
        userId,
        ["INCOME", "ACCOUNTS", "PORTFOLIO", "LEDGER", "ANALYTICS"],
        { monthPrefix: txDate.slice(0, 7) }
      ).catch(() => {});

      const accountName = incResult?.account_name || (targetAccount ? targetAccount.name : "None (Unassigned)");
      const replyMsg =
        `*Income Logged!*\n\n` +
        `*Amount:* ${currencyFormatter.format(intent.data.amount)}\n` +
        `*Category:* ${intent.data.category}\n` +
        `*Source:* ${intent.data.title}\n` +
        `*Account:* ${accountName}\n\n` +
        `_Logged automatically in ArthaX_`;

      if (senderPhone && senderPhone !== "test_user") {
        await sendWhatsAppTextMessage({ phoneNumberId, to: senderPhone, message: replyMsg });
      }

      return NextResponse.json({
        success: true,
        data: {
          income_id: incResult?.income_id,
          credited_account: accountName,
          amount: intent.data.amount,
          reply_preview: replyMsg,
        },
      });
    }

    const parsed = intent.type === "expense" ? intent.data : parseExpenseMessage(messageText, userAccounts);

    if (!parsed.amount || parsed.amount <= 0) {
      const helpMsg =
        `Could not find a valid amount in:\n"${messageText}"\n\n` +
        `*Try formats like:*\n` +
        `• *Dinner 500 HDFC*\n` +
        `• *Petrol 1200 Cash*\n` +
        `• *Salary 85000 HDFC*\n` +
        `• *Transfer 5000 from HDFC to SBI*`;

      if (senderPhone && senderPhone !== "test_user") {
        await sendWhatsAppTextMessage({ phoneNumberId, to: senderPhone, message: helpMsg });
      }

      return NextResponse.json({
        success: false,
        message: "No valid amount parsed",
        sample_format: "Dinner 500 HDFC",
      });
    }

    // -------------------------------------------------------------
    // 6. Match Target Account
    // -------------------------------------------------------------
    const targetAccount = matchAccount(parsed.accountQuery, userAccounts);

    // -------------------------------------------------------------
    // 7. Insert Expense via ATOMIC RPC (Row-locked balance deduction & audit log)
    // -------------------------------------------------------------
    const expenseDate = parsed.parsedDate || txDate;

    const familyMembers = await fetchUserFamilyMembers(userId).catch(() => []);
    const familyAttr = resolveFamilyExpenseAttribution({
      members: familyMembers,
      title: parsed.title,
      category: parsed.category,
      notes: notesContent,
      narration: messageText,
      tags: ["whatsapp", "automated"],
    });

    const finalTitle = familyAttr.title;
    const finalCategory = familyAttr.category;
    const finalTags = familyAttr.tags;

    const { data: rpcResult, error: rpcErr } = await supabaseAdmin.rpc("fn_record_expense_atomic", {
      p_user_id: userId,
      p_title: finalTitle,
      p_amount: parsed.amount,
      p_category: finalCategory,
      p_account_id: targetAccount?.id || null,
      p_expense_date: expenseDate,
      p_notes: notesContent,
      p_tags: finalTags,
    });

    if (rpcErr) {
      console.error("[WhatsApp Webhook] Atomic expense creation failed:", rpcErr);
      return NextResponse.json({ error: "Failed to record expense" }, { status: 500 });
    }

    const updatedBalance = rpcResult?.new_balance ?? 0;
    const accountName = rpcResult?.account_name || (targetAccount ? targetAccount.name : "None (Unassigned)");

    // -------------------------------------------------------------
    // 8. Invalidate Multi-Tier Redis Caches
    // -------------------------------------------------------------
    try {
      await invalidateUserCaches(
        userId,
        ["EXPENSES", "ACCOUNTS", "PORTFOLIO", "LEDGER", "BUDGETS", "ANALYTICS"],
        { monthPrefix: expenseDate.slice(0, 7) }
      );
      if (familyAttr.matchedMember) {
        await invalidateCachedData([getUserCacheKey(userId, CACHE_KEYS.FAMILY_MEMBERS)]);
      }
    } catch (cErr) {
      console.warn("[WhatsApp Webhook] Redis cache invalidation warning:", cErr);
    }

    // -------------------------------------------------------------
    // 9. Format Confirmation Message & Reply to WhatsApp
    // -------------------------------------------------------------
    const replyMsg =
      `*Expense Logged!*\n\n` +
      `*Amount:* ${currencyFormatter.format(parsed.amount)}\n` +
      `*Category:* ${finalCategory}\n` +
      `*Note:* ${finalTitle}\n` +
      `*Account:* ${accountName}\n` +
      (targetAccount ? `*New Balance:* ${currencyFormatter.format(updatedBalance)}\n\n` : "\n") +
      `_Logged automatically in ArthaX_`;

    if (senderPhone && senderPhone !== "test_user") {
      await sendWhatsAppTextMessage({
        phoneNumberId,
        to: senderPhone,
        message: replyMsg,
      });
    }

    return NextResponse.json({
      success: true,
      data: {
        expense_id: rpcResult?.expense_id,
        deducted_account: accountName,
        new_balance: updatedBalance,
        confirmation_sent: senderPhone !== "test_user",
        reply_preview: replyMsg,
      },
    });
  } catch (err: unknown) {
    console.error("[WhatsApp Webhook] Error:", err);
    return NextResponse.json({ error: "Internal server error" }, { status: 500 });
  }
}
