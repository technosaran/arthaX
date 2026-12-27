import { supabaseAdmin } from "@/utils/supabase/admin";
import { apiError, apiSuccess, safeServerErrorMessage } from "@/utils/apiResponse";
import { createApiRoute } from "@/lib/backend/routeHandler";
import { encryptSensitiveData, decryptSensitiveData } from "@/utils/crypto";
import { invalidateUserCaches } from "@/lib/backend/cacheInvalidation";
import { upsertStatementPasswordHint } from "@/lib/backend/passwordHints";
import { generateBankPasswordPermutations, BankingIdentityDetails } from "@/utils/bankPasswords";
import { logger } from "@/utils/logger";
import { z } from "zod";

const IdentitySchema = z.object({
  name: z.string().trim().max(100).optional().nullable(),
  pan: z
    .string()
    .trim()
    .max(20)
    .refine((v) => !v || /^[A-Z]{5}\d{4}[A-Z]$/i.test(v), "Invalid PAN format (expected AAAAA9999A)")
    .optional()
    .nullable(),
  dob: z
    .string()
    .trim()
    .max(30)
    .refine(
      (v) => !v || /^\d{4}-\d{2}-\d{2}$/.test(v) || /^\d{2}[-/]\d{2}[-/]\d{4}$/.test(v),
      "Invalid DOB format"
    )
    .optional()
    .nullable(),
  phone: z
    .string()
    .trim()
    .max(25)
    .refine(
      (v) => !v || (v.replace(/\D/g, "").length >= 7 && /^[+\d\s()-]{7,25}$/.test(v)),
      "Invalid phone number format"
    )
    .optional()
    .nullable(),
  accountNumber: z.string().trim().max(50).optional().nullable(),
  bankPasswords: z
    .record(z.string().min(1).max(100), z.string().max(100))
    .refine((obj) => Object.keys(obj).length <= 30, "Maximum 30 bank passwords allowed per request")
    .optional()
    .nullable(),
});

/**
 * GET: Retrieve user's masked banking and personal identity
 */
export const GET = createApiRoute({
  auth: "required",
  rateLimit: { limit: 60, windowSeconds: 60 },
  handler: async ({ userId, req }) => {
    const hintsBase = supabaseAdmin
      .from("statement_password_hints")
      .select("id, bank_name, hint_pattern, encrypted_secret, updated_at")
      .eq("user_id", userId!);
    const { data: hints, error } = await (
      typeof (hintsBase as { order?: unknown }).order === "function"
        ? (hintsBase as unknown as {
            order: (
              col: string,
              opts: { ascending: boolean }
            ) => PromiseLike<{ data: Array<{ id?: string; bank_name?: string; hint_pattern?: string; encrypted_secret?: string | null; updated_at?: string }> | null; error: { message: string } | null }>;
          }).order("updated_at", { ascending: false })
        : hintsBase
    );

    if (error) {
      logger.error("Failed to load user identity hints", "UserIdentityAPI", { error: error.message });
      return apiError("Failed to load identity settings.", "DATABASE_ERROR", 500, undefined, req);
    }

    const identityHint = hints?.find((h) => h.hint_pattern === "BANKING_IDENTITY");
    const bankingIdentity = {
      hasPan: false,
      panMasked: null as string | null,
      hasDob: false,
      dobMasked: null as string | null,
      hasPhone: false,
      phoneMasked: null as string | null,
      hasAccountNumber: false,
      accountNumberMasked: null as string | null,
    };

    if (identityHint?.encrypted_secret) {
      try {
        const decrypted = decryptSensitiveData(identityHint.encrypted_secret, "statement-passwords");
        if (decrypted) {
          const parsed: BankingIdentityDetails = JSON.parse(decrypted);
          if (parsed.pan) {
            const cleanPan = parsed.pan.trim().toUpperCase();
            bankingIdentity.hasPan = true;
            bankingIdentity.panMasked = `${cleanPan.slice(0, 2)}****${cleanPan.slice(-2)}`;
          }
          if (parsed.dob) {
            bankingIdentity.hasDob = true;
            bankingIdentity.dobMasked = `****-**-${parsed.dob.trim().slice(-2)}`;
          }
          if (parsed.phone) {
            const cleanPhone = parsed.phone.replace(/\D/g, "");
            bankingIdentity.hasPhone = true;
            bankingIdentity.phoneMasked = `******${cleanPhone.slice(-4)}`;
          }
          if (parsed.accountNumber) {
            const cleanAcc = parsed.accountNumber.trim();
            bankingIdentity.hasAccountNumber = true;
            bankingIdentity.accountNumberMasked = cleanAcc.length > 4 ? `••••••••${cleanAcc.slice(-4)}` : "••••";
          }
        }
      } catch {
        // Safe decryption ignore
      }
    }

    const bankPasswordsList: Array<{ bank: string; configured: boolean; updatedAt?: string }> = [];
    if (hints && hints.length > 0) {
      for (const h of hints) {
        if (h.bank_name && h.bank_name !== "ALL" && h.encrypted_secret) {
          bankPasswordsList.push({
            bank: h.bank_name,
            configured: true,
            updatedAt: h.updated_at || undefined,
          });
        }
      }
    }

    return apiSuccess({ bankingIdentity, bankPasswords: bankPasswordsList }, undefined, 200, req);
  },
});

/**
 * POST: Save or update user's banking identity details (PAN, DOB, Phone, Account Number, Name)
 */
export const POST = createApiRoute({
  auth: "required",
  rateLimit: { limit: 20, windowSeconds: 60, failClosed: true },
  schema: IdentitySchema,
  handler: async ({ userId, body, req }) => {
    const { name, pan, dob, phone, accountNumber } = body;

    // Optional name update on user_settings
    if (name && name.trim()) {
      const { error: settingsErr } = await supabaseAdmin.from("user_settings").upsert({
        id: userId!,
        name: name.trim(),
        updated_at: new Date().toISOString(),
      });
      if (settingsErr) {
        logger.error("Failed updating user_settings name", "IdentityAPI", settingsErr, { userId });
        return apiError(safeServerErrorMessage(settingsErr, "Failed to update profile name."), "DATABASE_ERROR", 500, undefined, req);
      }
    }

    // Retrieve existing identity to allow partial updates
    let existingIdentity: BankingIdentityDetails = {};
    const hintsQuery = supabaseAdmin.from("statement_password_hints");
    if (hintsQuery && typeof hintsQuery.select === "function") {
      try {
        const hintBase = hintsQuery
          .select("encrypted_secret")
          .eq("user_id", userId!)
          .eq("hint_pattern", "BANKING_IDENTITY");
        const orderedHint =
          typeof (hintBase as { order?: unknown }).order === "function"
            ? (hintBase as unknown as { order: (c: string, o: { ascending: boolean }) => typeof hintBase }).order(
                "updated_at",
                { ascending: false }
              )
            : hintBase;
        const limitedHint =
          typeof (orderedHint as { limit?: unknown }).limit === "function"
            ? (orderedHint as unknown as { limit: (n: number) => typeof hintBase }).limit(1)
            : orderedHint;
        const { data: existingHint } = await limitedHint.maybeSingle();

        if (existingHint?.encrypted_secret) {
          const decrypted = decryptSensitiveData(existingHint.encrypted_secret, "statement-passwords");
          if (decrypted) existingIdentity = JSON.parse(decrypted);
        }
      } catch {
        // Safe ignore
      }
    }

    const hasNewInput =
      (pan && pan.trim()) ||
      (dob && dob.trim()) ||
      (phone && phone.trim()) ||
      (accountNumber && accountNumber.trim());

    if (hasNewInput || Object.keys(existingIdentity).length > 0) {
      const identityObj: BankingIdentityDetails = {
        pan: pan !== undefined ? (pan?.trim().toUpperCase() || null) : (existingIdentity.pan || null),
        dob: dob !== undefined ? (dob?.trim() || null) : (existingIdentity.dob || null),
        phone: phone !== undefined ? (phone?.trim() || null) : (existingIdentity.phone || null),
        accountNumber: accountNumber !== undefined ? (accountNumber?.trim() || null) : (existingIdentity.accountNumber || null),
      };

      const encryptedIdentity = encryptSensitiveData(JSON.stringify(identityObj), "statement-passwords");
      const idRes = await upsertStatementPasswordHint({
        userId: userId!,
        bankName: "ALL",
        hintPattern: "BANKING_IDENTITY",
        encryptedSecret: encryptedIdentity,
      });
      if (idRes.error) {
        logger.error("Failed saving banking identity", "UserIdentityAPI", idRes.error, { userId });
        return apiError(safeServerErrorMessage(idRes.error, "Failed to save identity details."), "DATABASE_ERROR", 500, undefined, req);
      }

      // Store specific Account Number candidate for Indian Bank & Axis auto-decryption
      if (identityObj.accountNumber) {
        const encryptedAcc = encryptSensitiveData(identityObj.accountNumber, "statement-passwords");
        const accRes = await upsertStatementPasswordHint({
          userId: userId!,
          bankName: "INDIAN_BANK",
          hintPattern: "ACCOUNT_NUMBER",
          encryptedSecret: encryptedAcc,
        });
        if (accRes.error) {
          logger.error("Failed saving account number password hint", "UserIdentityAPI", accRes.error, { userId });
          return apiError(safeServerErrorMessage(accRes.error, "Failed to save identity details."), "DATABASE_ERROR", 500, undefined, req);
        }
      }

      // Auto-generate permutations for SBI, HDFC, ICICI, Axis, Kotak, Indian Bank, etc.
      const permutations = generateBankPasswordPermutations(identityObj);
      if (permutations.length > 0) {
        const primaryHint = permutations[0];
        const encryptedPrimary = encryptSensitiveData(primaryHint, "statement-passwords");
        const permRes = await upsertStatementPasswordHint({
          userId: userId!,
          bankName: "ALL",
          hintPattern: "AUTO_PERMUTATION",
          encryptedSecret: encryptedPrimary,
        });
        if (permRes.error) {
          logger.error("Failed saving generated password hint", "UserIdentityAPI", permRes.error, { userId });
          return apiError(safeServerErrorMessage(permRes.error, "Failed to save identity details."), "DATABASE_ERROR", 500, undefined, req);
        }
      }
    }

    // Save individual bank-specific passwords if provided
    if (body.bankPasswords && typeof body.bankPasswords === "object") {
      for (const [bank, pwd] of Object.entries(body.bankPasswords)) {
        if (!pwd || typeof pwd !== "string" || !pwd.trim()) continue;
        const normBank = bank.trim().toUpperCase();
        const encrypted = encryptSensitiveData(pwd.trim(), "statement-passwords");
        const saveRes = await upsertStatementPasswordHint({
          userId: userId!,
          bankName: normBank,
          hintPattern: "BANK_PASSWORD",
          encryptedSecret: encrypted,
        });
        if (saveRes.error) {
          logger.error("Failed saving bank password hint", "UserIdentityAPI", saveRes.error, { userId });
          return apiError(safeServerErrorMessage(saveRes.error, "Failed to save bank password."), "DATABASE_ERROR", 500, undefined, req);
        }
      }
    }

    await invalidateUserCaches(userId, ["ACCOUNTS", "PORTFOLIO", "LEDGER"]);

    return apiSuccess(
      {
        message: "Personal and banking identity details encrypted and saved successfully.",
      },
      undefined,
      200,
      req
    );
  },
});
