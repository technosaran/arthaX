const ALLOWED_PDF_MIME_TYPES = new Set([
  "application/pdf",
  "application/x-pdf",
]);

const ALLOWED_CSV_MIME_TYPES = new Set([
  "text/csv",
  "application/csv",
  "text/plain",
  // Excel on Windows commonly tags .csv uploads with application/vnd.ms-excel.
  "application/vnd.ms-excel",
]);

const ALLOWED_XLSX_MIME_TYPES = new Set([
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  "application/vnd.ms-excel",
  "application/zip",
  "application/octet-stream",
]);

const WINDOWS_1252_UNDEFINED_BYTES = new Set([0x81, 0x8d, 0x8f, 0x90, 0x9d]);

function hasBinarySignaturePrefix(bytes: Buffer): boolean {
  if (bytes.byteLength >= 2) {
    // UTF-16 LE / BE BOMs or MZ executable header
    if (
      (bytes[0] === 0xff && bytes[1] === 0xfe) ||
      (bytes[0] === 0xfe && bytes[1] === 0xff) ||
      (bytes[0] === 0x4d && bytes[1] === 0x5a) ||
      (bytes[0] === 0x1f && bytes[1] === 0x8b)
    ) {
      return true;
    }
  }
  if (bytes.byteLength >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return true;
  }
  if (bytes.byteLength >= 4) {
    if (
      (bytes[0] === 0x50 && bytes[1] === 0x4b && bytes[2] === 0x03 && bytes[3] === 0x04) ||
      (bytes[0] === 0x7f && bytes[1] === 0x45 && bytes[2] === 0x4c && bytes[3] === 0x46) ||
      (bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47)
    ) {
      return true;
    }
  }
  if (bytes.byteLength >= 5 && bytes.subarray(0, 5).toString("ascii") === "%PDF-") {
    return true;
  }
  return false;
}

function hasDisallowedAsciiControlBytes(bytes: Buffer): boolean {
  for (let i = 0; i < bytes.byteLength; i++) {
    const b = bytes[i];
    if (b === 0x09 || b === 0x0a || b === 0x0d) continue;
    if (b < 0x20 || b === 0x7f) return true;
  }
  return false;
}

function isValidSingleByteBankCsv(bytes: Buffer): boolean {
  let printableAsciiCount = 0;
  for (let i = 0; i < bytes.byteLength; i++) {
    const b = bytes[i];
    if (WINDOWS_1252_UNDEFINED_BYTES.has(b)) {
      return false;
    }
    if (b === 0x09 || b === 0x0a || b === 0x0d || (b >= 0x20 && b <= 0x7e)) {
      printableAsciiCount++;
    }
  }
  if (printableAsciiCount / bytes.byteLength < 0.7) {
    return false;
  }
  try {
    new TextDecoder("windows-1252", { fatal: true }).decode(bytes);
    return true;
  } catch {
    return false;
  }
}

export type ValidatedStatementFile =
  | {
      ok: true;
      sanitizedFilename: string;
      extension: ".pdf" | ".csv" | ".xlsx";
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
export async function validateUploadedStatementFile(
  file: File,
  options?: { allowXlsx?: boolean }
): Promise<ValidatedStatementFile> {
  const allowXlsx = Boolean(options?.allowXlsx);
  const rawName = (file.name || "").trim();
  const baseName = (rawName.split(/[/\\]/).pop() || "").trim();
  const lower = baseName.toLowerCase();

  let extension: ".pdf" | ".csv" | ".xlsx";
  if (lower.endsWith(".pdf")) {
    extension = ".pdf";
  } else if (lower.endsWith(".csv")) {
    extension = ".csv";
  } else if (allowXlsx && lower.endsWith(".xlsx")) {
    extension = ".xlsx";
  } else {
    return {
      ok: false,
      code: "BAD_REQUEST",
      error: allowXlsx
        ? "Only PDF, CSV, and XLSX statement files are supported."
        : "Only PDF and CSV statement files are supported.",
    };
  }

  const mime = (file.type || "").split(";")[0].trim().toLowerCase();
  if (mime) {
    const allowedSet =
      extension === ".pdf"
        ? ALLOWED_PDF_MIME_TYPES
        : extension === ".xlsx"
          ? ALLOWED_XLSX_MIME_TYPES
          : ALLOWED_CSV_MIME_TYPES;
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
  } else if (extension === ".xlsx") {
    if (
      bytes.byteLength < 4 ||
      bytes[0] !== 0x50 ||
      bytes[1] !== 0x4b ||
      bytes[2] !== 0x03 ||
      bytes[3] !== 0x04
    ) {
      return {
        ok: false,
        code: "BAD_REQUEST",
        error: "Invalid XLSX file: missing ZIP/OpenXML header signature.",
      };
    }
  } else {
    if (bytes.includes(0) || hasBinarySignaturePrefix(bytes)) {
      return {
        ok: false,
        code: "BAD_REQUEST",
        error: "Invalid CSV file: binary or unsupported stream detected.",
      };
    }
    if (hasDisallowedAsciiControlBytes(bytes)) {
      return {
        ok: false,
        code: "BAD_REQUEST",
        error: "Invalid CSV file: unexpected control characters detected.",
      };
    }
    let isValidUtf8 = false;
    try {
      new TextDecoder("utf-8", { fatal: true }).decode(bytes);
      isValidUtf8 = true;
    } catch {
      isValidUtf8 = false;
    }

    if (!isValidUtf8 && !isValidSingleByteBankCsv(bytes)) {
      return {
        ok: false,
        code: "BAD_REQUEST",
        error: "Invalid CSV file: content must be valid UTF-8 or Windows-1252/Latin-1 text.",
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
