import zlib from "node:zlib";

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

function isSafeOoxmlEntryName(name: string): boolean {
  if (!name || name.includes("\0") || name.includes("\\")) return false;
  if (name.startsWith("/") || name.startsWith("..")) return false;
  const segments = name.split("/");
  return !segments.some((seg) => seg === "..");
}

function findEocdOffset(bytes: Buffer): number {
  const minOffset = Math.max(0, bytes.byteLength - 65557);
  for (let i = bytes.byteLength - 22; i >= minOffset; i--) {
    if (
      bytes[i] === 0x50 &&
      bytes[i + 1] === 0x4b &&
      bytes[i + 2] === 0x05 &&
      bytes[i + 3] === 0x06
    ) {
      return i;
    }
  }
  return -1;
}

const MAX_XLSX_ENTRIES = 256;
const MAX_XLSX_TOTAL_UNCOMPRESSED = 20 * 1024 * 1024;
const MAX_XLSX_ENTRY_UNCOMPRESSED = 10 * 1024 * 1024;
const MAX_XLSX_COMPRESSION_RATIO = 100;

/**
 * Validates OOXML ZIP central directory structure, zip-slip paths, zip-bomb size/ratio limits,
 * and XXE declarations inside embedded XML/RELS parts at the Next.js edge.
 */
export function validateXlsxArchiveBuffer(
  bytes: Buffer
): { ok: true } | { ok: false; error: string } {
  if (
    bytes.byteLength < 22 ||
    bytes[0] !== 0x50 ||
    bytes[1] !== 0x4b ||
    bytes[2] !== 0x03 ||
    bytes[3] !== 0x04
  ) {
    return {
      ok: false,
      error: "Invalid XLSX file: missing ZIP/OpenXML header signature.",
    };
  }

  const eocdOffset = findEocdOffset(bytes);
  if (eocdOffset < 0) {
    return {
      ok: false,
      error: "Invalid XLSX archive: missing ZIP end-of-central-directory record.",
    };
  }

  const entryCount = bytes.readUInt16LE(eocdOffset + 10);
  const cdSize = bytes.readUInt32LE(eocdOffset + 12);
  const cdOffset = bytes.readUInt32LE(eocdOffset + 16);

  if (
    entryCount === 0 ||
    entryCount > MAX_XLSX_ENTRIES ||
    cdOffset + cdSize > eocdOffset
  ) {
    return {
      ok: false,
      error: "Invalid or oversized XLSX archive structure.",
    };
  }

  let cursor = cdOffset;
  let totalUncompressed = 0;
  let hasContentTypes = false;
  let hasXlPart = false;

  for (let i = 0; i < entryCount; i++) {
    if (cursor + 46 > eocdOffset || bytes.readUInt32LE(cursor) !== 0x02014b50) {
      return {
        ok: false,
        error: "Corrupted XLSX central directory entry.",
      };
    }

    const compressionMethod = bytes.readUInt16LE(cursor + 10);
    const compressedSize = bytes.readUInt32LE(cursor + 20);
    const uncompressedSize = bytes.readUInt32LE(cursor + 24);
    const nameLen = bytes.readUInt16LE(cursor + 28);
    const extraLen = bytes.readUInt16LE(cursor + 30);
    const commentLen = bytes.readUInt16LE(cursor + 32);
    const localHeaderOffset = bytes.readUInt32LE(cursor + 42);

    if (cursor + 46 + nameLen + extraLen + commentLen > cdOffset + cdSize) {
      return { ok: false, error: "Truncated XLSX directory entry." };
    }

    const entryName = bytes
      .subarray(cursor + 46, cursor + 46 + nameLen)
      .toString("utf8");
    cursor += 46 + nameLen + extraLen + commentLen;

    if (!isSafeOoxmlEntryName(entryName)) {
      return {
        ok: false,
        error: "Unsafe file path detected inside XLSX archive.",
      };
    }

    if (entryName === "[Content_Types].xml") hasContentTypes = true;
    if (entryName.startsWith("xl/")) hasXlPart = true;

    if (uncompressedSize > MAX_XLSX_ENTRY_UNCOMPRESSED) {
      return {
        ok: false,
        error: "XLSX entry exceeds maximum permitted uncompressed size.",
      };
    }
    totalUncompressed += uncompressedSize;
    if (totalUncompressed > MAX_XLSX_TOTAL_UNCOMPRESSED) {
      return {
        ok: false,
        error: "XLSX total uncompressed content exceeds safety limit.",
      };
    }
    if (
      compressedSize > 0 &&
      uncompressedSize / compressedSize > MAX_XLSX_COMPRESSION_RATIO
    ) {
      return {
        ok: false,
        error: "Suspicious XLSX compression ratio detected.",
      };
    }

    const lowerEntry = entryName.toLowerCase();
    if (
      !entryName.endsWith("/") &&
      (lowerEntry.endsWith(".xml") || lowerEntry.endsWith(".rels"))
    ) {
      if (
        localHeaderOffset + 30 > cdOffset ||
        bytes.readUInt32LE(localHeaderOffset) !== 0x04034b50
      ) {
        return { ok: false, error: "Invalid XLSX local file header." };
      }
      const lNameLen = bytes.readUInt16LE(localHeaderOffset + 26);
      const lExtraLen = bytes.readUInt16LE(localHeaderOffset + 28);
      const dataStart = localHeaderOffset + 30 + lNameLen + lExtraLen;
      const dataEnd = dataStart + compressedSize;
      if (dataEnd > cdOffset) {
        return { ok: false, error: "Truncated XLSX XML payload." };
      }

      const rawSlice = bytes.subarray(dataStart, dataEnd);
      let xmlBuf: Buffer;
      try {
        if (compressionMethod === 0) {
          xmlBuf = rawSlice;
        } else if (compressionMethod === 8) {
          xmlBuf = zlib.inflateRawSync(rawSlice, {
            maxOutputLength: MAX_XLSX_ENTRY_UNCOMPRESSED,
          });
        } else {
          continue;
        }
      } catch {
        return {
          ok: false,
          error: "XLSX archive failed bounded decompression check.",
        };
      }

      if (xmlBuf.byteLength > MAX_XLSX_ENTRY_UNCOMPRESSED) {
        return {
          ok: false,
          error: "XLSX XML entry exceeded decompressed safety limit.",
        };
      }

      const xmlText = xmlBuf.toString("utf8");
      if (/<!\s*(DOCTYPE|ENTITY)\b/i.test(xmlText)) {
        return {
          ok: false,
          error: "Unsafe XML DOCTYPE or ENTITY declaration detected in XLSX archive.",
        };
      }
    }
  }

  if (!hasContentTypes || !hasXlPart) {
    return {
      ok: false,
      error: "Invalid XLSX archive: missing required OpenXML structure.",
    };
  }

  return { ok: true };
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
    const xlsxCheck = validateXlsxArchiveBuffer(bytes);
    if (!xlsxCheck.ok) {
      return {
        ok: false,
        code: "BAD_REQUEST",
        error: xlsxCheck.error,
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
