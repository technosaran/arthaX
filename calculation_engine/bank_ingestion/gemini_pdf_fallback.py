"""
Financial Calculation Engine - Gemini Multimodal PDF Statement Fallback
Activated ONLY when deterministic bank & generic PDF adapters extract 0 transactions
(e.g., scanned image-based PDFs or unseen layouts) AND GEMINI_API_KEY is configured.
All extracted transactions remain strictly gated by `validate_statement_math()`.
"""

from __future__ import annotations

import base64
import gc
import json
import os
import re
from decimal import Decimal
from typing import Any, Dict, List, Optional

from .models import ParsedTransactionItem, StatementMetadata, StatementParseResult
from .pdf_decryptor import open_pdf_document, release_pdf_memory
from .statement_validator import validate_statement_math
from ..core.validators import parse_iso_date

_MAX_VISION_PAGES = 4


def _extract_json_payload(raw_text: str) -> Optional[Dict[str, Any]]:
    cleaned = re.sub(r"^```(?:json)?\s*", "", str(raw_text or "").strip(), flags=re.IGNORECASE)
    cleaned = re.sub(r"\s*```$", "", cleaned).strip()
    start = cleaned.find("{")
    end = cleaned.rfind("}")
    if start == -1 or end <= start:
        return None
    try:
        parsed = json.loads(cleaned[start : end + 1])
        return parsed if isinstance(parsed, dict) else None
    except Exception:
        return None


def _to_money_decimal(val: Any) -> Optional[Decimal]:
    if val is None:
        return None
    try:
        s = re.sub(r"[₹,\s]", "", str(val).strip())
        if not s:
            return None
        d = Decimal(s)
        return d.quantize(Decimal("0.01")) if d.is_finite() else None
    except Exception:
        return None


def try_gemini_pdf_fallback(
    content: bytes,
    filename: str,
    file_hash: str,
    passwords: Optional[List[str]] = None,
    bank_hint: Optional[str] = None,
) -> Optional[StatementParseResult]:
    """
    Attempts structured extraction on unparsed/scanned PDFs using Gemini Vision.
    Returns None immediately if GEMINI_API_KEY is unset or extraction yields no valid rows.
    """
    api_key = (os.getenv("GEMINI_API_KEY") or "").strip()
    if not api_key:
        return None

    try:
        import httpx
    except ImportError:
        return None

    doc = None
    page_parts: List[Dict[str, Any]] = []
    text_fallback: List[str] = []
    try:
        doc, _ = open_pdf_document(content, passwords, bank_hint=bank_hint)
        page_limit = min(_MAX_VISION_PAGES, doc.page_count)
        for i in range(page_limit):
            page = doc[i]
            txt = (page.get_text() or "").strip()
            if txt:
                text_fallback.append(f"--- Page {i + 1} ---\n{txt[:4000]}")
            # Render page image for scanned/tabular layout preservation (bounded DPI/memory for 512MB containers)
            pix = page.get_pixmap(dpi=110, alpha=False)
            img_b64 = base64.b64encode(pix.tobytes("png")).decode("ascii")
            pix = None
            gc.collect()
            page_parts.append({
                "inline_data": {
                    "mime_type": "image/png",
                    "data": img_b64,
                }
            })
    except Exception:
        return None
    finally:
        if doc is not None:
            try:
                doc.close()
            except Exception:
                pass
        release_pdf_memory(collect_gc=False)

    if not page_parts:
        return None

    prompt = (
        "You are a strict Indian bank statement extractor. Extract metadata and EVERY transaction row from these pages.\n"
        "Return ONLY valid JSON with schema:\n"
        "{\n"
        '  "bank_name": string,\n'
        '  "account_number_masked": string|null,\n'
        '  "period_start": "YYYY-MM-DD",\n'
        '  "period_end": "YYYY-MM-DD",\n'
        '  "opening_balance": number,\n'
        '  "closing_balance": number,\n'
        '  "transactions": [\n'
        '    {"date": "YYYY-MM-DD", "direction": "DEBIT"|"CREDIT", "amount": number, "narration": string, "reference": string|null, "balance": number|null}\n'
        "  ]\n"
        "}\n"
        "Rules: amounts must be strictly positive numbers; use exact YYYY-MM-DD dates; never invent rows."
    )
    if text_fallback:
        prompt += "\n\nExtracted text hints:\n" + "\n".join(text_fallback[:3])

    model = (os.getenv("GEMINI_MODEL") or "gemini-2.5-flash").strip()
    parts: List[Dict[str, Any]] = [{"text": prompt}, *page_parts]

    try:
        with httpx.Client(timeout=18.0) as client:
            resp = client.post(
                f"https://generativelanguage.googleapis.com/v1beta/models/{model}:generateContent",
                headers={"Content-Type": "application/json", "x-goog-api-key": api_key},
                json={
                    "contents": [{"parts": parts}],
                    "generationConfig": {
                        "temperature": 0.0,
                        "maxOutputTokens": 4096,
                        "responseMimeType": "application/json",
                    },
                },
            )
            if resp.status_code != 200:
                return None
            payload = resp.json()
    except Exception:
        return None

    try:
        raw_text = payload["candidates"][0]["content"]["parts"][0]["text"]
    except (KeyError, IndexError, TypeError):
        return None

    parsed = _extract_json_payload(raw_text)
    if not parsed:
        return None

    raw_txs = parsed.get("transactions")
    if not isinstance(raw_txs, list) or len(raw_txs) == 0:
        return None

    tx_items: List[ParsedTransactionItem] = []
    for idx, row in enumerate(raw_txs):
        if not isinstance(row, dict):
            continue
        tx_date = parse_iso_date(row.get("date"))
        amt = _to_money_decimal(row.get("amount"))
        direction = str(row.get("direction") or "").strip().upper()
        narr = " ".join(str(row.get("narration") or "").split())
        if not tx_date or amt is None or amt <= Decimal("0.00") or direction not in ("DEBIT", "CREDIT") or not narr:
            continue
        bal = _to_money_decimal(row.get("balance"))
        ref = str(row.get("reference") or "").strip() or None
        tx_items.append(
            ParsedTransactionItem(
                transaction_date=tx_date,
                amount=amt,
                direction=direction,
                original_narration=narr,
                normalized_narration=narr,
                transaction_reference=ref,
                balance_after_transaction=bal,
                raw_row_index=idx + 1,
                direction_confidence=0.9,
                direction_reason="GEMINI_VISION_FALLBACK",
            )
        )

    if not tx_items:
        return None

    dates = [t.transaction_date for t in tx_items]
    period_start = parse_iso_date(parsed.get("period_start")) or min(dates)
    period_end = parse_iso_date(parsed.get("period_end")) or max(dates)
    opening_raw = _to_money_decimal(parsed.get("opening_balance"))
    closing_raw = _to_money_decimal(parsed.get("closing_balance"))
    has_explicit_balances = opening_raw is not None and closing_raw is not None
    opening_bal = opening_raw if opening_raw is not None else Decimal("0.00")
    closing_bal = closing_raw if closing_raw is not None else Decimal("0.00")
    bank_name = str(parsed.get("bank_name") or bank_hint or "BANK").strip().upper() or "BANK"

    metadata = StatementMetadata(
        bank_name=bank_name,
        account_number_masked=str(parsed.get("account_number_masked") or "").strip() or None,
        statement_period_start=period_start,
        statement_period_end=period_end,
        opening_balance=opening_bal,
        closing_balance=closing_bal,
    )

    validation = validate_statement_math(metadata, tx_items)
    if not has_explicit_balances:
        validation.is_valid = False
        validation.reconciliation_tier = "REVIEW_REQUIRED"
        if "MISSING_EXPLICIT_BALANCES" not in validation.errors:
            validation.errors.append("MISSING_EXPLICIT_BALANCES")
        validation.warnings.append(
            "Vision fallback did not extract explicit opening and closing balances; manual review required."
        )
    elif not validation.is_valid:
        validation.reconciliation_tier = "REVIEW_REQUIRED"

    return StatementParseResult(
        success=validation.is_valid,
        status="RECONCILED" if validation.is_valid else "REVIEW_REQUIRED",
        bank_name=bank_name,
        metadata=metadata,
        transactions=tx_items,
        validation=validation,
        parser_version="gemini-vision-fallback-1.0",
        file_hash=file_hash,
        file_name=filename,
        errors=list(validation.errors),
        raw_metadata={"extraction_method": "gemini_vision_fallback"},
    )
