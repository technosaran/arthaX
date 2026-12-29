import crypto from "node:crypto";
import zlib from "node:zlib";
import { z } from "zod";
import { createApiRoute } from "@/lib/backend/routeHandler";
import { apiError, apiSuccess } from "@/utils/apiResponse";
import { supabaseAdmin } from "@/utils/supabase/admin";
import { isValidUuid } from "@/lib/backend/queryParams";
import { isMissingRelationError } from "@/utils/supabaseErrors";

const ALLOWED_DOCUMENT_TYPES = [
  "BANK_STATEMENT",
  "INVESTMENT_STATEMENT",
  "INSURANCE_POLICY",
  "TAX_DOCUMENT",
  "LOAN_DOCUMENT",
  "PROPERTY_DOCUMENT",
  "RECEIPT",
  "ESTATE_NOMINEE",
] as const;

const ALLOWED_UPLOAD_MIME_TYPES = new Set([
  "application/pdf",
  "image/png",
  "image/jpeg",
  "text/csv",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
]);

const ALLOWED_MIME_TO_EXT: Record<string, string[]> = {
  "application/pdf": [".pdf"],
  "image/png": [".png"],
  "image/jpeg": [".jpg", ".jpeg"],
  "text/csv": [".csv"],
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet": [".xlsx"],
};
const MAX_VAULT_BYTES = 10 * 1024 * 1024; // 10 MB
const VAULT_BUCKET = "financial-vault";

const DocumentMetadataSchema = z.object({
  document_type: z.enum(ALLOWED_DOCUMENT_TYPES).default("RECEIPT"),
  title: z.string().trim().min(1).max(180),
  issuer_or_counterparty: z.string().trim().max(160).default(""),
  document_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable().optional(),
  expiry_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable().optional(),
  nominee_or_beneficiary: z.string().trim().max(160).nullable().optional(),
  retention_until: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable().optional(),
  financial_year: z.string().trim().max(16).nullable().optional(),
  tags: z.array(z.string().trim().min(1).max(40)).max(15).optional(),
  parent_document_id: z.string().uuid().nullable().optional(),
  linked_entity_type: z.string().trim().max(40).nullable().optional(),
  linked_entity_id: z.string().trim().max(80).nullable().optional(),
  allow_duplicate: z.boolean().optional(),
  notes: z.string().max(1000).nullable().optional(),
});

const MAX_XLSX_ENTRIES = 256;
const MAX_XLSX_UNCOMPRESSED_BYTES = 35 * 1024 * 1024;
const MAX_XLSX_COMPRESSION_RATIO = 100;
const MAX_XLSX_XML_SCAN_BYTES = 512 * 1024;

const LINKED_ENTITY_TABLE_MAP: Record<string, string> = {
  ACCOUNT: "accounts",
  BANK_ACCOUNT: "accounts",
  ACCOUNTS: "accounts",
  LOAN: "loans",
  LOANS: "loans",
  FIXED_DEPOSIT: "fixed_deposits",
  FD: "fixed_deposits",
  FIXED_DEPOSITS: "fixed_deposits",
  VEHICLE: "vehicles",
  VEHICLES: "vehicles",
  REAL_ESTATE: "real_estate_properties",
  PROPERTY: "real_estate_properties",
  REAL_ESTATE_PROPERTIES: "real_estate_properties",
  INSURANCE: "insurance_policies",
  INSURANCE_POLICY: "insurance_policies",
  INSURANCE_POLICIES: "insurance_policies",
  RETIREMENT: "retirement_accounts",
  RETIREMENT_ACCOUNT: "retirement_accounts",
  RETIREMENT_ACCOUNTS: "retirement_accounts",
  GOAL: "family_goals",
  FAMILY_GOAL: "family_goals",
  FAMILY_GOALS: "family_goals",
  STOCK: "stock_holdings",
  STOCK_HOLDING: "stock_holdings",
  STOCK_HOLDINGS: "stock_holdings",
  MUTUAL_FUND: "mutual_fund_holdings",
  MF: "mutual_fund_holdings",
  MUTUAL_FUND_HOLDINGS: "mutual_fund_holdings",
  BOND: "bond_holdings",
  BOND_HOLDINGS: "bond_holdings",
  BULLION: "bullion_holdings",
  BULLION_HOLDINGS: "bullion_holdings",
  EXPENSE: "expenses",
  EXPENSES: "expenses",
  INCOME: "income",
  TRANSFER: "transfers",
  TRANSFERS: "transfers",
};

function validateXlsxStructure(buf: Buffer): boolean {
  if (buf.length < 22 || buf[0] !== 0x50 || buf[1] !== 0x4b || buf[2] !== 0x03 || buf[3] !== 0x04) {
    return false;
  }

  let eocdOffset = -1;
  const searchStart = Math.max(0, buf.length - 65557);
  for (let i = buf.length - 22; i >= searchStart; i -= 1) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset < 0) return false;

  const entryCount = buf.readUInt16LE(eocdOffset + 10);
  const cdSize = buf.readUInt32LE(eocdOffset + 12);
  const cdOffset = buf.readUInt32LE(eocdOffset + 16);
  if (entryCount <= 0 || entryCount > MAX_XLSX_ENTRIES || cdOffset + cdSize > eocdOffset) {
    return false;
  }

  let cursor = cdOffset;
  let totalUncompressed = 0;
  let hasContentTypes = false;
  let hasWorkbook = false;

  for (let idx = 0; idx < entryCount; idx += 1) {
    if (cursor + 46 > cdOffset + cdSize || buf.readUInt32LE(cursor) !== 0x02014b50) {
      return false;
    }

    const compMethod = buf.readUInt16LE(cursor + 10);
    const compSize = buf.readUInt32LE(cursor + 20);
    const uncompSize = buf.readUInt32LE(cursor + 24);
    const nameLen = buf.readUInt16LE(cursor + 28);
    const extraLen = buf.readUInt16LE(cursor + 30);
    const commentLen = buf.readUInt16LE(cursor + 32);
    const localHeaderOffset = buf.readUInt32LE(cursor + 42);

    if (compMethod !== 0 && compMethod !== 8) return false;
    if (compSize === 0 && uncompSize > 1024) return false;
    if (compSize > 0 && uncompSize / compSize > MAX_XLSX_COMPRESSION_RATIO) return false;

    totalUncompressed += uncompSize;
    if (totalUncompressed > MAX_XLSX_UNCOMPRESSED_BYTES) return false;

    const nameEnd = cursor + 46 + nameLen;
    if (nameEnd > cdOffset + cdSize) return false;
    const entryName = buf.subarray(cursor + 46, nameEnd).toString("utf8");
    const lowerName = entryName.toLowerCase();
    if (lowerName.includes("..")) return false;

    if (entryName === "[Content_Types].xml") hasContentTypes = true;
    if (entryName === "xl/workbook.xml" || lowerName.startsWith("xl/")) hasWorkbook = true;

    if ((lowerName.endsWith(".xml") || lowerName.endsWith(".rels")) && uncompSize > 0 && uncompSize <= MAX_XLSX_XML_SCAN_BYTES) {
      if (localHeaderOffset + 30 > buf.length || buf.readUInt32LE(localHeaderOffset) !== 0x04034b50) {
        return false;
      }
      const lNameLen = buf.readUInt16LE(localHeaderOffset + 26);
      const lExtraLen = buf.readUInt16LE(localHeaderOffset + 28);
      const dataStart = localHeaderOffset + 30 + lNameLen + lExtraLen;
      const dataEnd = dataStart + compSize;
      if (dataEnd > buf.length) return false;

      const compressedSlice = buf.subarray(dataStart, dataEnd);
      let xmlText: string;
      try {
        const raw =
          compMethod === 8
            ? zlib.inflateRawSync(compressedSlice, { maxOutputLength: MAX_XLSX_XML_SCAN_BYTES })
            : compressedSlice;
        xmlText = raw.toString("utf8");
      } catch {
        return false;
      }
      if (/<!(?:DOCTYPE|ENTITY)\b/i.test(xmlText)) {
        return false;
      }
    }

    cursor = nameEnd + extraLen + commentLen;
  }

  return hasContentTypes && hasWorkbook;
}

function hasValidMagicBytes(mime: string, buf: Buffer): boolean {
  if (buf.length === 0) return false;
  if (mime === "application/pdf") {
    return buf.subarray(0, 5).toString("latin1") === "%PDF-";
  }
  if (mime === "image/png") {
    return buf.length >= 8 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47;
  }
  if (mime === "image/jpeg") {
    return buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff;
  }
  if (mime === "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet") {
    return validateXlsxStructure(buf);
  }
  if (mime === "text/csv") {
    const sample = buf.subarray(0, Math.min(buf.length, 512));
    if (sample.includes(0)) return false;
    const textSample = sample.toString("utf8");
    return /[\w,"'\n\r]/.test(textSample) && !textSample.includes("\uFFFD");
  }
  return false;
}

export const GET = createApiRoute({
  auth: "required",
  rateLimit: { limit: 60, windowSeconds: 60, keyPrefix: "vault_docs_get" },
  handler: async ({ userId, query, req }) => {
    const signId = query.get("signed_id");
    if (signId) {
      if (!isValidUuid(signId)) {
        return apiError("Invalid document id.", "VALIDATION_ERROR", 400, undefined, req);
      }
      const { data: doc, error: docErr } = await supabaseAdmin
        .from("financial_document_vault")
        .select("*")
        .eq("id", signId)
        .eq("user_id", userId!)
        .maybeSingle();
      if (docErr) return apiError("Failed to look up document.", "DATABASE_ERROR", 500, undefined, req);
      if (!doc) return apiError("Document not found.", "NOT_FOUND", 404, undefined, req);
      if (!doc.storage_path || !String(doc.storage_path).startsWith(`${userId!}/`)) {
        return apiError("No private file object attached to this record.", "NOT_FOUND", 404, undefined, req);
      }

      const storageClient = (supabaseAdmin as unknown as {
        storage?: {
          from: (b: string) => {
            createSignedUrl: (p: string, expiresIn: number) => Promise<{ data: { signedUrl: string } | null; error: { message: string } | null }>;
          };
        };
      }).storage;
      if (!storageClient) {
        return apiError("Private storage service unavailable.", "SERVICE_UNAVAILABLE", 503, undefined, req);
      }
      const { data: signed, error: signErr } = await storageClient
        .from(VAULT_BUCKET)
        .createSignedUrl(doc.storage_path, 60);
      if (signErr || !signed?.signedUrl) {
        return apiError("Could not generate signed access URL.", "STORAGE_ERROR", 500, undefined, req);
      }
      return apiSuccess({ signedUrl: signed.signedUrl, expiresInSeconds: 60 }, undefined, 200, req);
    }

    const q = (query.get("q") || "").trim().toLowerCase();
    const docTypeFilter = (query.get("document_type") || "").trim().toUpperCase();
    const fyFilter = (query.get("financial_year") || "").trim();
    const tagFilter = (query.get("tag") || "").trim().toLowerCase();

    const { data, error } = await supabaseAdmin
      .from("financial_document_vault")
      .select("*")
      .eq("user_id", userId!)
      .order("created_at", { ascending: false })
      .limit(200);

    if (error && !isMissingRelationError(error)) {
      return apiError("Failed to fetch financial document vault.", "DATABASE_ERROR", 500, undefined, req);
    }

    const filtered = (data || []).filter((doc) => {
      if (docTypeFilter && String(doc.document_type || "").toUpperCase() !== docTypeFilter) {
        return false;
      }
      if (fyFilter && String(doc.financial_year || "") !== fyFilter) {
        return false;
      }
      if (tagFilter) {
        const docTags = Array.isArray(doc.tags) ? doc.tags.map((t: unknown) => String(t).toLowerCase()) : [];
        if (!docTags.some((t: string) => t.includes(tagFilter))) return false;
      }
      if (q) {
        const haystack = [
          doc.title,
          doc.issuer_or_counterparty,
          doc.nominee_or_beneficiary,
          doc.file_name,
          doc.financial_year,
          doc.notes,
          ...(Array.isArray(doc.tags) ? doc.tags : []),
        ]
          .filter(Boolean)
          .join(" ")
          .toLowerCase();
        if (!haystack.includes(q)) return false;
      }
      return true;
    });

    return apiSuccess({ documents: filtered, privateBucket: VAULT_BUCKET }, undefined, 200, req);
  },
});

export const POST = createApiRoute({
  auth: "required",
  rateLimit: { limit: 20, windowSeconds: 60, failClosed: true, keyPrefix: "vault_docs_post" },
  maxBodySize: MAX_VAULT_BYTES + 262_144,
  handler: async ({ userId, body, req }) => {
    const contentType = (req.headers.get("content-type") || "").toLowerCase();
    let payloadRaw: Record<string, unknown> = (body && typeof body === "object" ? body : {}) as Record<string, unknown>;
    let storagePath: string | null = null;
    let fileName: string | null = null;
    let mimeType: string | null = null;
    let fileSizeBytes: number | null = null;
    let sha256Hash: string | null = null;
    let pendingUpload: { safeName: string; candidatePath: string; buf: Buffer; mime: string } | null = null;

    if (contentType.includes("multipart/form-data")) {
      const form = await req.formData();
      payloadRaw = {
        document_type: String(form.get("document_type") || "RECEIPT"),
        title: String(form.get("title") || ""),
        issuer_or_counterparty: String(form.get("issuer_or_counterparty") || ""),
        document_date: form.get("document_date") ? String(form.get("document_date")) : null,
        expiry_date: form.get("expiry_date") ? String(form.get("expiry_date")) : null,
        nominee_or_beneficiary: form.get("nominee_or_beneficiary")
          ? String(form.get("nominee_or_beneficiary"))
          : null,
        retention_until: form.get("retention_until") ? String(form.get("retention_until")) : null,
        financial_year: form.get("financial_year") ? String(form.get("financial_year")) : null,
        tags: form.get("tags")
          ? String(form.get("tags"))
              .split(",")
              .map((t) => t.trim())
              .filter(Boolean)
          : undefined,
        parent_document_id: form.get("parent_document_id") ? String(form.get("parent_document_id")) : null,
        linked_entity_type: form.get("linked_entity_type") ? String(form.get("linked_entity_type")) : null,
        linked_entity_id: form.get("linked_entity_id") ? String(form.get("linked_entity_id")) : null,
        allow_duplicate: String(form.get("allow_duplicate") || "").toLowerCase() === "true",
        notes: form.get("notes") ? String(form.get("notes")) : null,
      };
      const file = form.get("file");
      if (file instanceof File) {
        if (file.size <= 0 || file.size > MAX_VAULT_BYTES) {
          return apiError("Uploaded file must be between 1 byte and 10 MB.", "BAD_REQUEST", 400, undefined, req);
        }
        const mime = (file.type || "application/octet-stream").toLowerCase();
        if (!ALLOWED_UPLOAD_MIME_TYPES.has(mime)) {
          return apiError("Unsupported file type for Financial Document Vault.", "UNSUPPORTED_MEDIA_TYPE", 415, undefined, req);
        }
        const safeName = file.name.replace(/[^a-zA-Z0-9._-]/g, "_").slice(-80) || "document";
        const ext = safeName.includes(".") ? safeName.slice(safeName.lastIndexOf(".")).toLowerCase() : "";
        const validExts = ALLOWED_MIME_TO_EXT[mime] || [];
        if (validExts.length > 0 && !validExts.includes(ext)) {
          return apiError(
            `File extension "${ext || "none"}" does not match declared MIME type.`,
            "BAD_REQUEST",
            400,
            undefined,
            req
          );
        }
        const buf = Buffer.from(await file.arrayBuffer());
        if (!hasValidMagicBytes(mime, buf)) {
          return apiError("Uploaded file failed content signature validation.", "BAD_REQUEST", 400, undefined, req);
        }
        pendingUpload = {
          safeName,
          candidatePath: `${userId!}/${crypto.randomUUID()}_${safeName}`,
          buf,
          mime,
        };
      }
    }

    // Validate metadata BEFORE touching private storage so invalid requests never leave orphaned objects
    const parsed = DocumentMetadataSchema.safeParse(payloadRaw);
    if (!parsed.success) {
      return apiError("Invalid document vault metadata.", "VALIDATION_ERROR", 422, parsed.error.format(), req);
    }

    if (parsed.data.linked_entity_id) {
      if (!isValidUuid(parsed.data.linked_entity_id)) {
        return apiError("linked_entity_id must be a valid UUID.", "VALIDATION_ERROR", 400, undefined, req);
      }
      const normalizedType = (parsed.data.linked_entity_type || "").trim().toUpperCase();
      const targetTable = LINKED_ENTITY_TABLE_MAP[normalizedType];
      if (!targetTable) {
        return apiError(
          "linked_entity_type must be a supported workspace entity type when linked_entity_id is set.",
          "VALIDATION_ERROR",
          400,
          undefined,
          req
        );
      }
      const { data: ownedEntity, error: ownedErr } = await supabaseAdmin
        .from(targetTable as "accounts")
        .select("id")
        .eq("id", parsed.data.linked_entity_id)
        .eq("user_id", userId!)
        .maybeSingle();
      if (ownedErr || !ownedEntity) {
        return apiError(
          "Referenced linked entity was not found in your workspace.",
          "NOT_FOUND",
          404,
          undefined,
          req
        );
      }
    }

    let nextVersion = 1;
    if (parsed.data.parent_document_id) {
      const { data: parentDoc } = await supabaseAdmin
        .from("financial_document_vault")
        .select("id, version")
        .eq("id", parsed.data.parent_document_id)
        .eq("user_id", userId!)
        .maybeSingle();
      if (!parentDoc) {
        return apiError("Parent document not found for versioning.", "NOT_FOUND", 404, undefined, req);
      }
      nextVersion = (Number(parentDoc.version) || 1) + 1;
    }

    if (pendingUpload) {
      sha256Hash = crypto.createHash("sha256").update(pendingUpload.buf).digest("hex");
      if (!parsed.data.allow_duplicate) {
        const { data: dup } = await supabaseAdmin
          .from("financial_document_vault")
          .select("id, title")
          .eq("user_id", userId!)
          .eq("sha256_hash", sha256Hash)
          .limit(1)
          .maybeSingle();
        if (dup) {
          return apiError(
            `Duplicate file detected: "${dup.title}" matches this exact document hash.`,
            "DUPLICATE_DOCUMENT",
            409,
            { existingDocumentId: dup.id, existingTitle: dup.title },
            req
          );
        }
      }
    }

    const storageClient = (supabaseAdmin as unknown as {
      storage?: {
        from: (b: string) => {
          upload: (p: string, data: Buffer, opts: { contentType: string; upsert: boolean }) => Promise<{ error: { message: string } | null }>;
          remove?: (paths: string[]) => Promise<{ error: { message: string } | null }>;
        };
      };
    }).storage;

    if (pendingUpload) {
      if (!storageClient || typeof storageClient.from !== "function") {
        return apiError("Private storage service is unavailable for file upload.", "SERVICE_UNAVAILABLE", 503, undefined, req);
      }
      const uploadTimeoutMs = 15_000;
      let timeoutHandle: ReturnType<typeof setTimeout> | undefined;
      let upErr: { message: string } | null = null;
      try {
        const uploadResult = await Promise.race([
          storageClient
            .from(VAULT_BUCKET)
            .upload(pendingUpload.candidatePath, pendingUpload.buf, { contentType: pendingUpload.mime, upsert: false }),
          new Promise<never>((_, reject) => {
            timeoutHandle = setTimeout(() => reject(new Error("VAULT_STORAGE_UPLOAD_TIMEOUT")), uploadTimeoutMs);
          }),
        ]);
        upErr = uploadResult?.error || null;
      } catch (err) {
        if (err instanceof Error && err.message === "VAULT_STORAGE_UPLOAD_TIMEOUT") {
          return apiError("Private vault storage upload timed out.", "STORAGE_TIMEOUT", 504, undefined, req);
        }
        return apiError("Failed to upload file to private vault storage.", "STORAGE_ERROR", 500, undefined, req);
      } finally {
        if (timeoutHandle) clearTimeout(timeoutHandle);
      }
      if (upErr) {
        return apiError("Failed to upload file to private vault storage.", "STORAGE_ERROR", 500, undefined, req);
      }
      storagePath = pendingUpload.candidatePath;
      fileName = pendingUpload.safeName;
      mimeType = pendingUpload.mime;
      fileSizeBytes = pendingUpload.buf.length;
    }

    const { allow_duplicate: _allowDup, ...insertMeta } = parsed.data;
    const { data, error } = await supabaseAdmin
      .from("financial_document_vault")
      .insert({
        ...insertMeta,
        version: nextVersion,
        user_id: userId!,
        storage_path: storagePath,
        file_name: fileName,
        mime_type: mimeType,
        file_size_bytes: fileSizeBytes,
        sha256_hash: sha256Hash,
      })
      .select("*")
      .single();

    if (error) {
      if (storagePath && storageClient) {
        try {
          await storageClient.from(VAULT_BUCKET).remove?.([storagePath]);
        } catch {
          // Best-effort rollback cleanup
        }
      }
      return apiError("Failed to save document vault record.", "DATABASE_ERROR", 500, undefined, req);
    }
    return apiSuccess({ document: data }, undefined, 201, req);
  },
});

export const DELETE = createApiRoute({
  auth: "required",
  rateLimit: { limit: 30, windowSeconds: 60, failClosed: true, keyPrefix: "vault_docs_delete" },
  handler: async ({ userId, query, req }) => {
    const id = query.get("id");
    if (!id || !isValidUuid(id)) {
      return apiError("Valid UUID id is required.", "VALIDATION_ERROR", 400, undefined, req);
    }
    const { data: existing } = await supabaseAdmin
      .from("financial_document_vault")
      .select("id, storage_path")
      .eq("id", id)
      .eq("user_id", userId!)
      .maybeSingle();

    if (!existing) {
      return apiError("Document not found.", "NOT_FOUND", 404, undefined, req);
    }

    if (existing.storage_path && String(existing.storage_path).startsWith(`${userId!}/`)) {
      const storageClient = (supabaseAdmin as unknown as {
        storage?: {
          from: (b: string) => {
            remove: (paths: string[]) => Promise<{ error: { message: string } | null }>;
          };
        };
      }).storage;
      if (storageClient) {
        const { error: rmErr } = await storageClient.from(VAULT_BUCKET).remove([existing.storage_path]);
        if (rmErr) {
          return apiError("Failed to delete underlying private storage object.", "STORAGE_ERROR", 500, undefined, req);
        }
      }
    }

    const { error } = await supabaseAdmin
      .from("financial_document_vault")
      .delete()
      .eq("id", id)
      .eq("user_id", userId!);
    if (error) {
      return apiError("Failed to delete document record.", "DATABASE_ERROR", 500, undefined, req);
    }
    return apiSuccess({ deleted: true, id }, undefined, 200, req);
  },
});
