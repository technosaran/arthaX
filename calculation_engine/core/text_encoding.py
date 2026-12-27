"""
Shared strict CSV / text byte decoding utilities.
Never silently substitutes characters via lossy errors='replace'.
Preserves raw base64 bytes and diagnostic details when decoding fails.
"""

import base64
from typing import Any, Dict, List, Optional, Tuple

MAX_CSV_ROWS = 50_000


def decode_csv_bytes(content: bytes) -> Tuple[Optional[str], Optional[str], Dict[str, Any]]:
    """
    Strictly decodes CSV/text byte payloads without silent lossy substitution.
    Order:
      1. utf-16 (only when UTF-16 LE/BE BOM is present)
      2. utf-8-sig (handles UTF-8 with or without UTF-8 BOM)
      3. cp1252 (explicit Windows-1252 fallback; undefined bytes 0x81/0x8D/0x8F/0x90/0x9D raise cleanly)
    Always preserves original bytes metadata for auditability and error reporting.
    """
    raw_b64 = base64.b64encode(content).decode("ascii")
    candidates: List[str] = ["utf-8-sig", "cp1252"]
    if content.startswith((b"\xff\xfe", b"\xfe\xff")):
        candidates = ["utf-16", "utf-8-sig", "cp1252"]

    decode_errors: List[str] = []
    for enc in candidates:
        try:
            decoded = content.decode(enc, errors="strict")
            if "\x00" in decoded:
                decode_errors.append(f"{enc}: decoded text contains NUL byte(s)")
                continue
            label = "utf-8-bom" if (enc == "utf-8-sig" and content.startswith(b"\xef\xbb\xbf")) else enc
            meta: Dict[str, Any] = {
                "source_encoding": label,
                "encoding_fallback_used": enc not in ("utf-8-sig", "utf-16"),
                "original_bytes_b64": raw_b64,
                "byte_length": len(content),
                "attempted_encodings": candidates,
            }
            return decoded, label, meta
        except UnicodeDecodeError as ude:
            decode_errors.append(
                f"{enc}: {ude.reason} at byte offset {ude.start}-{ude.end}"
            )

    fail_meta: Dict[str, Any] = {
        "source_encoding": None,
        "encoding_fallback_used": False,
        "original_bytes_b64": raw_b64,
        "byte_length": len(content),
        "attempted_encodings": candidates,
        "decode_errors": decode_errors,
    }
    return None, None, fail_meta
