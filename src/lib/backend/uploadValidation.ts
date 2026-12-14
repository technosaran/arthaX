const ALLOWED_PDF_MIME_TYPES = new Set([
  "application/pdf",
  "application/x-pdf",
]);

const ALLOWED_CSV_MIME_TYPES = new Set([
  "text/csv",
  "application/csv",
  "text/plain",
  "application/vnd.ms-excel",
]);

export type ValidatedStatementFile =
  | {
      ok: true;
      sanitizedFilename: string;
      extension: ".pdf" | ".csv";
      bytes: Buffer;
    }
  | {
      ok: false;
      error: string;
      code: string;
    };

/**
 * Strips path traversal segments, directory prefixes, and control characters from an uploaded filename.
 */
export function sanitizeUploadFilename(rawName: string): string {
  const baseName = rawName.split(/[/\\]/).pop() || "";
  const cleaned = baseName
    .replace(/\.\.+/g, ".")
    .replace(/[\x00-\x1f\x7f]/g, "")
    .replace(/[^A-Za-z0-9._-]/g, "_")
    .replace(/^\.+/, "")
    .slice(0, 160);
  return cleaned || "statement";
}

/**
 * Validates extension, MIME type, filename safety, and binary/text signatures for statement uploads.
 */
export async function validateUploadedStatementFile(file: File): Promise<ValidatedStatementFile> {
  const rawName = (file.name || "").trim();
  const baseName = (rawName.split(/[/\\]/).pop() || "").trim();
  const lower = baseName.toLowerCase();

  let extension: ".pdf" | ".csv";
  if (lower.endsWith(".pdf")) {
    extension = ".pdf";
  } else if (lower.endsWith(".csv")) {
    extension = ".csv";
  } else {
    return {
      ok: false,
      code: "BAD_REQUEST",
      error: "Only PDF and CSV statement files are supported.",
    };
  }

  const mime = (file.type || "").split(";")[0].trim().toLowerCase();
  if (mime) {
    const allowedSet = extension === ".pdf" ? ALLOWED_PDF_MIME_TYPES : ALLOWED_CSV_MIME_TYPES;
    if (!allowedSet.has(mime)) {
      return {
        ok: false,
        code: "BAD_REQUEST",
        error: `Unsupported MIME type '${mime}' for ${extension.toUpperCase()} upload.`,
      };
    }
  }

  const bytes = Buffer.from(await file.arrayBuffer());
  if (bytes.byteLength === 0) {
    return {
      ok: false,
      code: "BAD_REQUEST",
      error: "Uploaded statement file is empty.",
    };
  }

  if (extension === ".pdf") {
    if (bytes.byteLength < 5 || bytes.subarray(0, 5).toString("ascii") !== "%PDF-") {
      return {
        ok: false,
        code: "BAD_REQUEST",
        error: "Invalid PDF file: missing %PDF- header signature.",
      };
    }
  } else {
    if (bytes.includes(0)) {
      return {
        ok: false,
        code: "BAD_REQUEST",
        error: "Invalid CSV file: unexpected null bytes detected.",
      };
    }
    try {
      new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    } catch {
      return {
        ok: false,
        code: "BAD_REQUEST",
        error: "Invalid CSV file: content must be valid UTF-8 text.",
      };
    }
  }

  let sanitizedFilename = sanitizeUploadFilename(baseName);
  if (!sanitizedFilename.toLowerCase().endsWith(extension)) {
    sanitizedFilename = `${sanitizedFilename}${extension}`;
  }

  return {
    ok: true,
    sanitizedFilename,
    extension,
    bytes,
  };
}
