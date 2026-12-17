import { NextRequest, NextResponse } from "next/server";
import crypto from "crypto";
import { supabaseAdmin } from "@/utils/supabase/admin";
import { parseExpenseMessage, matchAccount, AccountSummary } from "@/utils/expenseParser";
import { classifyFinancialMessage } from "@/utils/financeParser";
import { sendWhatsAppTextMessage } from "@/utils/whatsapp";
import { invalidateCachedData, getUserCacheKey, CACHE_KEYS } from "@/utils/redis";
import { invalidateUserCaches } from "@/lib/backend/cacheInvalidation";
import { getLocalDateString } from "@/utils/monthUtils";
import { constantTimeCompare, isPlaceholderSecret, isProductionOrPreviewEnv } from "@/utils/crypto";
import { rateLimit, checkAndSetIdempotency, releaseIdempotency } from "@/utils/rateLimit";
import { fetchUserFamilyMembers } from "@/lib/backend/classificationContext";
import { resolveFamilyExpenseAttribution } from "@/utils/familyMatcher";

export const maxDuration = 60;
const MAX_WA_BATCH_MESSAGES = 20;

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
  const isProduction = isProductionOrPreviewEnv();
  const isTest = process.env.NODE_ENV === "test" || Boolean(process.env.VITEST);

  if (isProduction && (!configuredToken || isPlaceholderSecret(configuredToken))) {
    return NextResponse.json({ error: "Server configuration error: WHATSAPP_VERIFY_TOKEN missing or placeholder." }, { status: 500 });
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
    // High-ceiling gateway guard by IP (Meta delivers multi-tenant bursts from shared egress IPs);
    // stricter per-sender rate limits execute inside message processing below.
    const gatewayRl = await rateLimit(`wa_gateway:${clientIp}`, 600, 60);
    if (!gatewayRl.success) {
      return NextResponse.json({ error: "Rate limit exceeded" }, { status: 429 });
    }

    const declaredLength = Number(req.headers.get("content-length") || "0");
    if (Number.isFinite(declaredLength) && declaredLength > 512 * 1024) {
      return NextResponse.json({ error: "Payload too large" }, { status: 413 });
    }

    const rawBody = await req.text();
    if (Buffer.byteLength(rawBody, "utf8") > 512 * 1024) {
      return NextResponse.json({ error: "Payload too large" }, { status: 413 });
    }
    const appSecret = process.env.WHATSAPP_APP_SECRET;
    const signature = req.headers.get("x-hub-signature-256");

    // Enforce HMAC-SHA256 signature verification in all non-test environments
    const isTest = process.env.NODE_ENV === "test" || Boolean(process.env.VITEST);
    if (!isTest && (!appSecret || (isProductionOrPreviewEnv() && isPlaceholderSecret(appSecret)))) {
      return NextResponse.json({ error: "Server configuration error: WHATSAPP_APP_SECRET missing or placeholder." }, { status: 500 });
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

    // 1. Support direct testing or official Meta Cloud API batched payloads
    type InboundWaMessage = {
      messageText: string;
      senderPhone: string;
      phoneNumberId: string;
      explicitUserId: string;
      messageId: string | null;
      nonTextReply?: boolean;
    };

    const inboundQueue: InboundWaMessage[] = [];
    const defaultPhoneNumberId = process.env.WHATSAPP_PHONE_NUMBER_ID || "";

    if (typeof body.text === "string") {
      inboundQueue.push({
        messageText: body.text,
        senderPhone: typeof body.phone === "string" ? body.phone : "test_user",
        phoneNumberId: defaultPhoneNumberId,
        // Prevent cross-user privilege escalation: explicit user_id is strictly accepted in automated unit tests only
        explicitUserId: isTest && typeof body.user_id === "string" ? body.user_id : "",
        messageId: typeof body.message_id === "string" ? body.message_id : `direct_${Date.now()}`,
      });
    } else if (Array.isArray(body.entry)) {
      for (const rawEntry of body.entry) {
        const entryObj = rawEntry as {
          changes?: Array<{
            value?: {
              metadata?: { phone_number_id?: string };
              messages?: Array<{ id?: string; from?: string; type?: string; text?: { body?: string } }>;
            };
          }>;
        };
        for (const change of entryObj.changes || []) {
          const changeVal = change?.value;
          if (!changeVal) continue;
          const metaPhoneId = changeVal.metadata?.phone_number_id || defaultPhoneNumberId;
          for (const msgObj of changeVal.messages || []) {
            if (inboundQueue.length >= MAX_WA_BATCH_MESSAGES) break;
            if (msgObj.type === "text" && msgObj.text?.body) {
              inboundQueue.push({
                messageText: msgObj.text.body,
                senderPhone: msgObj.from || "",
                phoneNumberId: metaPhoneId,
                explicitUserId: "",
                messageId: msgObj.id || null,
              });
            } else {
              inboundQueue.push({
                messageText: "",
                senderPhone: msgObj.from || "",
                phoneNumberId: metaPhoneId,
                explicitUserId: "",
                messageId: msgObj.id || null,
                nonTextReply: true,
              });
            }
          }
          if (inboundQueue.length >= MAX_WA_BATCH_MESSAGES) break;
        }
        if (inboundQueue.length >= MAX_WA_BATCH_MESSAGES) break;
      }

      if (inboundQueue.length === 0) {
        return NextResponse.json({ status: "acknowledged_status_update" });
      }
    }

    const handleSingleMessage = async (item: InboundWaMessage): Promise<NextResponse> => {
      const { messageText, senderPhone, phoneNumberId, explicitUserId, messageId, nonTextReply } = item;
      if (nonTextReply) {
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

      if (!messageText.trim()) {
        return NextResponse.json({ error: "Empty or unrecognized message" }, { status: 400 });
      }

      if (senderPhone) {
        const senderRl = await rateLimit(`wa_sender:${senderPhone}`, 30, 60);
        if (!senderRl.success) {
          return NextResponse.json({ error: "Sender rate limit exceeded" }, { status: 429 });
        }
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
        const matches = (fuzzyMembers || []).filter((m) => trailingTen(m.phone) === senderTen && Boolean(m.user_id));
        const distinctUserIds = Array.from(new Set(matches.map((m) => m.user_id)));
        if (distinctUserIds.length === 1) {
          userId = distinctUserIds[0];
        } else if (distinctUserIds.length > 1) {
          console.warn(`[WhatsApp Webhook] Ambiguous phone mapping across ${distinctUserIds.length} tenants; rejecting.`);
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
    const claimedKey = messageId ? `wa_msg:${messageId}` : null;
    if (messageId && claimedKey) {
      const isFresh = await checkAndSetIdempotency(claimedKey, 600, { failClosed: true });
      if (!isFresh) {
        return NextResponse.json({
          status: "already_processed",
          duplicate: true,
        });
      }
    }

    try {
      if (messageId && claimedKey) {
        const escapedMsgId = messageId.replace(/[\\%_]/g, (ch) => `\\${ch}`);
        const [expDup, incDup, trfDup] = await Promise.all([
          supabaseAdmin
            .from("expenses")
            .select("id")
            .ilike("notes", `%${escapedMsgId}%`)
            .eq("user_id", userId)
            .limit(1)
            .maybeSingle(),
          supabaseAdmin
            .from("income")
            .select("id")
            .ilike("notes", `%${escapedMsgId}%`)
            .eq("user_id", userId)
            .limit(1)
            .maybeSingle(),
          supabaseAdmin
            .from("transfers")
            .select("id")
            .ilike("notes", `%${escapedMsgId}%`)
            .eq("user_id", userId)
            .limit(1)
            .maybeSingle(),
        ]);

        if (expDup?.data || incDup?.data || trfDup?.data) {
          return NextResponse.json({
            status: "already_processed",
            duplicate: true,
            ...(expDup?.data?.id ? { expense_id: expDup.data.id } : {}),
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
      if (claimedKey) await releaseIdempotency(claimedKey).catch(() => {});
      return NextResponse.json({ error: "Failed to load accounts" }, { status: 500 });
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
      if (!Number.isFinite(intent.data.amount) || intent.data.amount <= 0) {
        if (claimedKey) await releaseIdempotency(claimedKey).catch(() => {});
        return NextResponse.json({ success: false, message: "Invalid transfer amount" }, { status: 400 });
      }
      const fromAcc = matchAccount(intent.data.fromAccountQuery, userAccounts);
      const toAcc = matchAccount(intent.data.toAccountQuery, userAccounts);
      if (!fromAcc || !toAcc) {
        const helpMsg =
          `Could not identify both accounts for transfer in:\n"${messageText}"\n\n` +
          `Try: *Transfer 5000 from HDFC to Cash*`;
        if (senderPhone && senderPhone !== "test_user") {
          await sendWhatsAppTextMessage({ phoneNumberId, to: senderPhone, message: helpMsg });
        }
        if (claimedKey) await releaseIdempotency(claimedKey).catch(() => {});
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
        if (claimedKey) await releaseIdempotency(claimedKey).catch(() => {});
        return NextResponse.json({ error: "Failed to record transfer" }, { status: 500 });
      }

      await invalidateUserCaches(userId, ["ACCOUNTS", "TRANSFERS", "PORTFOLIO", "LEDGER", "ANALYTICS"]).catch(() => {});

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
      if (!Number.isFinite(intent.data.amount) || intent.data.amount <= 0) {
        if (claimedKey) await releaseIdempotency(claimedKey).catch(() => {});
        return NextResponse.json({ success: false, message: "Invalid income amount" }, { status: 400 });
      }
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
        if (claimedKey) await releaseIdempotency(claimedKey).catch(() => {});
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

    if (!Number.isFinite(parsed.amount) || !parsed.amount || parsed.amount <= 0) {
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

      if (claimedKey) await releaseIdempotency(claimedKey).catch(() => {});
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
      if (claimedKey) await releaseIdempotency(claimedKey).catch(() => {});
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
    } catch (innerErr) {
      if (claimedKey) await releaseIdempotency(claimedKey).catch(() => {});
      throw innerErr;
    }
    }; // end handleSingleMessage

    if (inboundQueue.length === 0) {
      return NextResponse.json({ error: "Empty or unrecognized message" }, { status: 400 });
    }
    if (inboundQueue.length === 1) {
      return await handleSingleMessage(inboundQueue[0]);
    }

    const batchResponses = await Promise.all(
      inboundQueue.map(async (item) => {
        const resp = await handleSingleMessage(item);
        const payload = await resp.json().catch(() => ({}));
        return { status: resp.status, messageId: item.messageId, ...payload };
      })
    );
    return NextResponse.json({
      status: "batch_processed",
      count: batchResponses.length,
      results: batchResponses,
    });
  } catch (err: unknown) {
    console.error("[WhatsApp Webhook] Error:", err);
    return NextResponse.json({ error: "Internal server error" }, { status: 500 });
  }
}
