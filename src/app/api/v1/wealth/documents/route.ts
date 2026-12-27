import crypto from "node:crypto";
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
    return buf.length >= 4 && buf[0] === 0x50 && buf[1] === 0x4b && buf[2] === 0x03 && buf[3] === 0x04;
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
