"""
Financial Calculation Engine - Gmail Statement Ingestion Service
Discovers bank statement emails via Google Gmail REST API, downloads attachments,
performs incremental checkpointing, identifies banks, decrypts protected PDFs,
validates balances, classifies transactions, and detects transfers.
"""

import base64
import html
import json
import logging
import re
import threading
import time
import urllib.request
import urllib.error
import urllib.parse
from datetime import datetime, timezone
from typing import Dict, Any, List, Optional, Tuple

from .parser_registry import parser_registry
from .generic_pdf_adapter import GenericPdfBankAdapter
from .generic_csv_adapter import GenericCsvBankAdapter
from .models import StatementParseResult
from .pdf_decryptor import compute_file_hash, prioritize_passwords_by_hint
from ..intelligence import classifier, match_internal_transfers, TransactionClassificationInput
from ..investment_ingestion import investment_parser_registry


logger = logging.getLogger("arthax.gmail_ingestion")

# Non-statement keywords for identifying informational leaflets, brochures, disclosures, etc.
NON_STATEMENT_KEYWORDS = [
    "terms",
    "condition",
    "mitc",
    "charges",
    "tariff",
    "schedule",
    "brochure",
    "guideline",
    "fair_practice",
    "security_tips",
    "advisory",
    "welcome",
    "disclosure",
    "policy",
    "faq",
    "user_guide",
    "form16",
    "interest_cert",
    "tds",
    "circular",
    "leaflet",
    "notice",
]


def is_non_statement_attachment(filename: str) -> bool:
    """
    Checks for non-statement indicators in filename (case-insensitive).
    Banks frequently attach informational pamphlets (e.g. Terms_and_Conditions.pdf, MITC.pdf,
    Schedule_of_Charges.pdf, Fair_Practice_Code.pdf, Security_Tips.pdf, Brochure.pdf, Welcome_Kit.pdf,
    Form16A.pdf, Interest_Cert.pdf).
    Returns True if the attachment is an informational leaflet and should NOT be parsed as a bank statement.
    """
    if not filename:
        return False

    fn_lower = filename.lower()
    fn_normalized = re.sub(r'[\s\-_]+', '_', fn_lower)
    fn_alphanumeric = re.sub(r'[^a-z0-9]', '', fn_lower)

    for kw in NON_STATEMENT_KEYWORDS:
        kw_lower = kw.lower()
        kw_norm = re.sub(r'[\s\-_]+', '_', kw_lower)
        kw_alpha = re.sub(r'[^a-z0-9]', '', kw_lower)

        if kw_lower in fn_lower or kw_norm in fn_normalized or kw_alpha in fn_alphanumeric:
            return True

    return False


def extract_email_body(payload: Dict[str, Any]) -> str:
    """
    Recursively extracts and decodes text/plain and text/html bodies from MIME payload.
    Handles URL-safe base64 decoding and cleans HTML tags with regex.
    """
    plain_parts: List[str] = []
    html_parts: List[str] = []

    def _decode_body_data(data_str: str) -> str:
        if not data_str:
            return ""
        pad = len(data_str) % 4
        if pad:
            data_str += "=" * (4 - pad)
        try:
            raw_bytes = base64.urlsafe_b64decode(data_str.encode("utf-8"))
            return raw_bytes.decode("utf-8", errors="replace")
        except Exception as e:
            logger.warning(f"Failed to decode message body data: {e}")
            return ""

    def _traverse(part: Dict[str, Any]):
        mime_type = part.get("mimeType", "").lower()
        body = part.get("body", {})
        raw_data = body.get("data")

        if raw_data:
            if "text/plain" in mime_type:
                decoded = _decode_body_data(raw_data)
                if decoded.strip():
                    plain_parts.append(decoded.strip())
            elif "text/html" in mime_type:
                decoded = _decode_body_data(raw_data)
                if decoded.strip():
                    cleaned = re.sub(r'<[^>]+>', ' ', decoded)
                    cleaned = html.unescape(cleaned)
                    cleaned = re.sub(r'\s+', ' ', cleaned).strip()
                    if cleaned:
                        html_parts.append(cleaned)

        for sub_part in part.get("parts", []):
            _traverse(sub_part)

    _traverse(payload)

    if plain_parts and html_parts:
        plain_combined = "\n".join(plain_parts)
        html_combined = "\n".join(html_parts)
        if html_combined.lower() in plain_combined.lower():
            return plain_combined
        elif plain_combined.lower() in html_combined.lower():
            return html_combined
        return f"{plain_combined}\n{html_combined}".strip()
    elif plain_parts:
        return "\n".join(plain_parts).strip()
    elif html_parts:
        return "\n".join(html_parts).strip()
    return ""


def extract_password_hint_from_email(snippet: str = "", body: str = "") -> Dict[str, Any]:
    """
    Inspects email snippet and body text for password instructions:
    - Detects keywords: password, to open, protected, format, ddmm, mobile, pan, account number, @
    - Identifies specific rule indicators:
      * YONO SBI rule: presence of dob / ddmm AND @ AND mobile / phone
      * Standard SBI / Indian Bank rule: dob / ddmm AND mobile (without @)
      * PAN rule: pan / permanent account number
      * Account number rule: account number / a/c no
      * Name rule: name / first 4 letters
    - Returns dictionary with detected rules, boolean flags, keywords, and extracted hint text.
    """
    snippet_str = snippet or ""
    body_str = body or ""
    combined = f"{snippet_str} {body_str}".strip()
    combined_lower = combined.lower()

    # Detect keywords
    keywords_found: List[str] = []

    if "password" in combined_lower or "passcode" in combined_lower:
        keywords_found.append("password")
    if "to open" in combined_lower or "to unlock" in combined_lower:
        keywords_found.append("to open")
    if "protected" in combined_lower or "encrypted" in combined_lower:
        keywords_found.append("protected")
    if "format" in combined_lower:
        keywords_found.append("format")
    if "ddmm" in combined_lower or "dd-mm" in combined_lower or "dd/mm" in combined_lower:
        keywords_found.append("ddmm")
    if "mobile" in combined_lower or "phone" in combined_lower:
        keywords_found.append("mobile")
    if re.search(r'\bpan\b', combined_lower) or "permanent account number" in combined_lower:
        keywords_found.append("pan")
    if "account number" in combined_lower or "account no" in combined_lower or re.search(r'\ba/c\s*(?:no|number)\b', combined_lower):
        keywords_found.append("account number")
    if "@" in combined:
        keywords_found.append("@")

    # Rule indicators
    has_dob = any(k in combined_lower for k in ("dob", "ddmm", "date of birth"))
    has_mobile = any(k in combined_lower for k in ("mobile", "phone"))
    has_at = "@" in combined

    # YONO SBI rule: presence of dob / ddmm AND @ AND mobile / phone
    is_yono_sbi = bool(has_dob and has_at and has_mobile)

    # Standard SBI / Indian Bank rule: dob / ddmm AND mobile (without @)
    is_dob_mobile = bool(has_dob and has_mobile and not has_at)

    # PAN rule: pan / permanent account number
    is_pan = bool(re.search(r'\bpan\b', combined_lower) or "permanent account number" in combined_lower)

    # Account number rule: account number / a/c no
    is_account_number = bool(
        "account number" in combined_lower
        or "account no" in combined_lower
        or re.search(r'\ba/c\s*(?:no|number)\b', combined_lower)
    )

    # Name rule: name / first 4 letters
    is_name = bool(
        "first 4 letters" in combined_lower
        or "first 4 characters" in combined_lower
        or "first four letters" in combined_lower
        or ("name" in combined_lower and any(w in combined_lower for w in ("first", "letters", "characters")))
    )

    rules_detected: List[str] = []
    if is_yono_sbi:
        rules_detected.append("yono_sbi")
    if is_dob_mobile:
        rules_detected.append("dob_mobile")
        rules_detected.append("standard_sbi")
    if is_pan:
        rules_detected.append("pan")
    if is_account_number:
        rules_detected.append("account_number")
    if is_name:
        rules_detected.append("name")

    # Extract hint sentences
    sentences = re.split(r'[\r\n]+|(?:(?<=[.!?])\s+)', combined)
    relevant_sentences: List[str] = []
    for s in sentences:
        s_clean = s.strip()
        if not s_clean:
            continue
        s_lower = s_clean.lower()
        if any(k in s_lower for k in ("password", "to open", "protected", "passcode", "format", "ddmm", "dob", "pan", "secret")):
            if s_clean not in relevant_sentences:
                relevant_sentences.append(s_clean)

    hint_text = " ".join(relevant_sentences[:5]).strip()
    if not hint_text and snippet_str:
        hint_text = snippet_str.strip()

    has_password_hint = bool(
        rules_detected
        or relevant_sentences
        or any(k in combined_lower for k in ("password", "to open", "protected", "passcode"))
    )

    return {
        "has_password_hint": has_password_hint,
        "hint_text": hint_text,
        "rules_detected": rules_detected,
        "keywords_found": keywords_found,
        "is_yono_sbi": is_yono_sbi,
        "is_dob_mobile": is_dob_mobile,
        "is_standard_sbi": is_dob_mobile,
        "is_pan": is_pan,
        "is_account_number": is_account_number,
        "is_name": is_name,
    }


def detect_bank_from_metadata(
    sender: str,
    subject: str,
    filename: str = "",
    body: str = "",
    snippet: str = "",
) -> str:
    """
    Detects bank identifier from email headers, subject, attachment filename, and body/snippet.
    Prioritizes headers/filename, falling back to body/snippet if generic.
    """
    def _match(text: str) -> str:
        combined = text.lower()
        if "sbi" in combined or "state bank of india" in combined or "sbin" in combined or "yonobysbi" in combined or "yono" in combined:
            return "SBI"
        if "indianbank" in combined or "indian bank" in combined or "indbank" in combined or "idib" in combined:
            return "INDIAN_BANK"
        if "hdfc" in combined:
            return "HDFC"
        if "icici" in combined:
            return "ICICI"
        if "axis" in combined or "utib" in combined:
            return "AXIS"
        if "kotak" in combined or "kkbk" in combined:
            return "KOTAK"
        if "pnb" in combined or "punjab national bank" in combined:
            return "PNB"
        if "baroda" in combined or "bob" in combined:
            return "BANK_OF_BARODA"
        if "canara" in combined:
            return "CANARA_BANK"
        if "union bank" in combined or "unionbank" in combined:
            return "UNION_BANK"
        if "standard chartered" in combined or "scbl" in combined:
            return "STANDARD_CHARTERED"
        if "indusind" in combined:
            return "INDUSIND"
        if "idfc" in combined:
            return "IDFC_FIRST"
        if "federal" in combined:
            return "FEDERAL_BANK"
        if "cams" in combined or "kfintech" in combined or "ecas" in combined:
            return "MUTUAL_FUND_CAS"
        return "GENERIC"

    primary = _match(f"{sender} {subject} {filename}")
    if primary != "GENERIC":
        return primary

    if body or snippet:
        secondary = _match(f"{snippet} {body}")
        if secondary != "GENERIC":
            return secondary

    return "GENERIC"


# Comprehensive Gmail search query for statement discovery across major banks
DEFAULT_GMAIL_STATEMENT_QUERY = (
    "(subject:statement OR subject:estatement OR subject:e-statement OR subject:passbook "
    "OR subject:\"account statement\" OR subject:\"statement of account\" OR subject:\"bank statement\" "
    "OR subject:eCAS OR subject:\"consolidated account statement\" "
    "OR from:sbi.co.in OR from:sbi.bank.in OR from:alerts.sbi.bank.in OR from:onlinesbi.sbi OR from:sbicard.com "
    "OR from:hdfcbank.net OR from:hdfcbank.com OR from:hdfcbank.bank.in OR from:hdfcbankcard.com "
    "OR from:icicibank.com OR from:icicibank.bank.in OR from:icicibankltd.com "
    "OR from:axisbank.com OR from:axis.bank.in OR from:axisbank.net "
    "OR from:kotak.com OR from:kotakbank.com OR from:kotak.bank.in "
    "OR from:pnb.co.in OR from:pnbindia.in "
    "OR from:bankofbaroda.com OR from:bankofbaroda.co.in OR from:bobfinancial.com "
    "OR from:canarabank.com OR from:unionbankofindia.co.in OR from:idbibank.co.in "
    "OR from:indianbank.co.in OR from:indianbank.in OR from:indianbank.bank.in OR from:alerts.indianbank.co.in OR from:estatement.indianbank.co.in OR from:estatement.indianbank.in OR from:indbankonline.com "
    "OR from:indusind.com OR from:indusindbank.com OR from:idfcfirstbank.com OR from:federalbank.co.in "
    "OR from:yesbank.in OR from:yes.bank.in OR from:rblbank.com OR from:aubank.in "
    "OR from:sc.com OR from:hsbc.co.in OR from:citibank.co.in OR from:americanexpress.com "
    "OR from:camsonline.com OR from:kfintech.com) "
    "-from:reportsmailer.zerodha.net -from:zerodha.com -from:cdslstatement.com -from:nsdl.co.in "
    "has:attachment (filename:pdf OR filename:csv)"
)

DEFAULT_GMAIL_CAS_QUERY = (
    "(from:camsonline.com OR from:kfintech.com OR from:nsdl.co.in OR from:nsdl.com "
    "OR from:cdslstatement.com OR from:cdslindia.com OR from:cdslindia.co.in "
    "OR from:mfcentral.com OR from:groww.in "
    "OR (from:reportsmailer.zerodha.net (subject:tradebook OR subject:\"Holdings Statement\" OR subject:eCAS OR subject:\"Consolidated Account Statement\" OR filename:tradebook OR filename:holdings OR filename:csv)) "
    "OR subject:\"Consolidated Account Statement\" OR subject:\"e-CAS\" OR subject:eCAS "
    "OR subject:\"NSDL CAS\" OR subject:\"CDSL CAS\" OR subject:tradebook OR subject:\"Holdings Statement\") "
    "has:attachment (filename:pdf OR filename:csv)"
)


def evaluate_pan_match(saved_pan: Optional[str], cas_pan_masked: Optional[str]) -> str:
    """
    Evaluates masked CAS PAN against the user's saved 10-character PAN.
    Returns explicit outcome: MATCHED | MISMATCH | UNVERIFIED.
    Missing or malformed PAN must never automatically be considered a verified match.
    """
    if not saved_pan or not cas_pan_masked:
        return "UNVERIFIED"
    s = re.sub(r"[^A-Za-z0-9]", "", saved_pan).upper()
    m = re.sub(r"[^A-Za-z0-9*X]", "", cas_pan_masked).upper()
    if not re.fullmatch(r"[A-Z]{5}\d{4}[A-Z]", s) or len(m) != 10:
        return "UNVERIFIED"
    visible_chars = 0
    for ch_s, ch_m in zip(s, m):
        if ch_m in ("*", "X"):
            continue
        visible_chars += 1
        if ch_s != ch_m:
            return "MISMATCH"
    if visible_chars < 4:
        return "UNVERIFIED"
    return "MATCHED"


def pan_matches_masked(saved_pan: Optional[str], cas_pan_masked: Optional[str]) -> bool:
    """Strict boolean helper returning True only when PAN explicitly matches."""
    return evaluate_pan_match(saved_pan, cas_pan_masked) == "MATCHED"


def detect_cas_source_label(sender: str = "", subject: str = "", filename: str = "") -> str:
    combined = f"{sender or ''} {subject or ''} {filename or ''}".lower()
    if "nsdl" in combined:
        return "NSDL e-CAS"
    if "cdsl" in combined:
        return "CDSL e-CAS"
    if "kfintech" in combined or "karvy" in combined:
        return "KFintech CAS"
    if "cams" in combined or "mfcentral" in combined:
        return "CAMS CAS"
    if (filename or "").lower().endswith(".csv"):
        return "Broker CSV"
    return "CAS Statement"


def is_investment_cas_email(sender: str, subject: str, filename: str) -> bool:
    s = (sender or "").lower()
    sub = (subject or "").lower()
    fn = (filename or "").lower()
    if any(
        k in s
        for k in (
            "camsonline.com",
            "kfintech.com",
            "nsdl.co.in",
            "nsdl.com",
            "cdslstatement.com",
            "cdslindia.com",
            "cdslindia.co.in",
            "mfcentral.com",
            "groww.in",
        )
    ):
        return True
    if ("zerodha" in s or "reportsmailer" in s) and (
        fn.endswith(".csv")
        or any(k in fn for k in ("tradebook", "holdings", "e-cas", "ecas", "cas_statement"))
        or any(k in sub for k in ("tradebook", "holdings statement", "consolidated account statement", "e-cas", "ecas"))
    ):
        return True
    if any(k in sub for k in ("consolidated account statement", "e-cas", "ecas", "nsdl cas", "cdsl cas", "holdings statement", "tradebook")):
        return True
    if any(k in fn for k in ("e-cas", "ecas", "nsdl_cas", "cdsl_cas", "cams_cas", "cas_statement", "tradebook", "holdings.csv")):
        return True
    return False

GMAIL_API_BASE_URL = "https://gmail.googleapis.com/gmail/v1/users/me"


class GmailRateLimitError(RuntimeError):
    """Raised when Gmail API per-user quota / rate limit is exhausted."""

    def __init__(
        self,
        message: str,
        retry_after_seconds: int = 65,
        is_minute_quota: bool = True,
    ):
        super().__init__(message)
        self.retry_after_seconds = retry_after_seconds
        self.is_minute_quota = is_minute_quota


class GmailStatementIngestor:
    def __init__(self, access_token: Optional[str] = None, min_request_interval_sec: float = 0.08):
        self.access_token = access_token
        self._request_lock = threading.Lock()
        self._pace_event = threading.Event()
        self._last_request_ts = 0.0
        self._min_request_interval_sec = max(0.0, float(min_request_interval_sec))

    def _pace_request(self) -> None:
        """Enforces gentle minimum spacing between Gmail API HTTP requests across threads."""
        if self._min_request_interval_sec <= 0:
            return
        with self._request_lock:
            now = time.monotonic()
            elapsed = now - self._last_request_ts
            if self._last_request_ts > 0 and elapsed < self._min_request_interval_sec:
                self._pace_event.wait(self._min_request_interval_sec - elapsed)
            self._last_request_ts = time.monotonic()

    def build_query(self, custom_query: Optional[str] = None, after_date: Optional[str] = None) -> str:
        q = custom_query or DEFAULT_GMAIL_STATEMENT_QUERY
        if after_date:
            clean_date = str(after_date).strip()
            if not re.fullmatch(r"\d{4}[/-]\d{2}[/-]\d{2}", clean_date):
                raise ValueError("Invalid after_date format; expected YYYY-MM-DD or YYYY/MM/DD.")
            q += f" after:{clean_date}"
        return q

    def build_cas_query(self, after_date: Optional[str] = None) -> str:
        q = DEFAULT_GMAIL_CAS_QUERY
        if after_date:
            clean_date = str(after_date).strip()
            if not re.fullmatch(r"\d{4}[/-]\d{2}[/-]\d{2}", clean_date):
                raise ValueError("Invalid cas_after_date format; expected YYYY-MM-DD or YYYY/MM/DD.")
            q += f" after:{clean_date}"
        return q

    def _make_api_request(self, endpoint_url: str, max_retries: int = 3) -> Dict[str, Any]:
        """
        Performs authenticated HTTP GET to Gmail API using standard library urllib
        with exponential backoff retries for transient failures (HTTP 429, 500, 502, 503, 504
        and Google rateLimitExceeded / userRateLimitExceeded 403 errors).
        """
        if not self.access_token:
            raise ValueError("Gmail API access token is required")

        req = urllib.request.Request(
            endpoint_url,
            headers={
                "Authorization": f"Bearer {self.access_token}",
                "Accept": "application/json",
                "User-Agent": "ArthaX-Financial-Engine/2.0 (Google-Gmail-API)",
            },
        )

        self._pace_request()
        for attempt in range(max_retries + 1):
            try:
                with urllib.request.urlopen(req, timeout=15) as resp:
                    data = resp.read()
                    return json.loads(data.decode("utf-8"))
            except urllib.error.HTTPError as err:
                err_body = err.read().decode("utf-8", errors="ignore")
                raw_retry_after = err.headers.get("Retry-After") if err.headers else None
                retry_after_seconds = 65
                if raw_retry_after:
                    try:
                        retry_after_seconds = max(15, min(300, int(float(str(raw_retry_after).strip()))))
                    except Exception:
                        retry_after_seconds = 65

                is_minute_quota_403 = err.code == 403 and any(
                    r in err_body for r in ("totalQueryCostPerMinutePerUser", "total_query_cost", "Units per minute")
                )
                is_rate_limit_403 = err.code == 403 and (
                    is_minute_quota_403
                    or any(r in err_body for r in ("rateLimitExceeded", "userRateLimitExceeded", "quotaExceeded"))
                )

                # Per-minute quota exhaustion cannot recover inside sub-second retries; fail fast cleanly.
                if is_minute_quota_403 or (err.code == 429 and retry_after_seconds > 15 and raw_retry_after):
                    logger.warning(
                        f"Gmail API per-minute quota exceeded (HTTP {err.code}). Halting burst and cooling down for {retry_after_seconds}s."
                    )
                    raise GmailRateLimitError(
                        f"Gmail API error {err.code}: {err_body}",
                        retry_after_seconds=retry_after_seconds,
                        is_minute_quota=True,
                    )

                is_retryable = err.code in (429, 500, 502, 503, 504) or is_rate_limit_403
                if is_retryable and attempt < max_retries:
                    backoff = (0.25 * (2 ** attempt)) + (0.05 * attempt)
                    logger.warning(
                        f"Gmail API HTTP {err.code} on {endpoint_url}. Retrying in {backoff:.2f}s (attempt {attempt+1}/{max_retries})..."
                    )
                    time.sleep(backoff)
                    continue
                logger.error(f"Gmail API HTTP error {err.code}: {err_body}")
                if err.code == 429 or is_rate_limit_403:
                    raise GmailRateLimitError(
                        f"Gmail API error {err.code}: {err_body}",
                        retry_after_seconds=retry_after_seconds,
                        is_minute_quota=is_rate_limit_403,
                    )
                raise RuntimeError(f"Gmail API error {err.code}: {err_body}")
            except GmailRateLimitError:
                raise
            except Exception as e:
                if attempt < max_retries:
                    backoff = (0.25 * (2 ** attempt)) + (0.05 * attempt)
                    time.sleep(backoff)
                    continue
                logger.error(f"Gmail API request failure: {str(e)}")
                raise

    def search_messages(
        self,
        max_results: int = 15,
        query: Optional[str] = None,
        page_token: Optional[str] = None,
    ) -> List[Dict[str, Any]]:
        """
        Searches user mailbox for statement emails matching query.
        Returns list of message summaries.
        """
        msgs, _ = self.search_messages_page(max_results=max_results, query=query, page_token=page_token)
        return msgs

    def search_messages_page(
        self,
        max_results: int = 15,
        query: Optional[str] = None,
        page_token: Optional[str] = None,
    ) -> Tuple[List[Dict[str, Any]], Optional[str]]:
        """
        Searches user mailbox and returns a tuple: (messages, next_page_token).
        """
        q = self.build_query(query)
        encoded_q = urllib.parse.quote(q)
        url = f"{GMAIL_API_BASE_URL}/messages?q={encoded_q}&maxResults={min(max_results, 50)}"
        if page_token:
            url += f"&pageToken={urllib.parse.quote(page_token)}"
        res = self._make_api_request(url)
        return res.get("messages", []), res.get("nextPageToken")

    def search_all_messages(
        self,
        max_total_messages: int = 50,
        query: Optional[str] = None,
    ) -> List[Dict[str, Any]]:
        """
        Paginates through Gmail messages up to max_total_messages using page tokens.
        """
        all_messages: List[Dict[str, Any]] = []
        page_token: Optional[str] = None

        while len(all_messages) < max_total_messages:
            batch_size = min(max_total_messages - len(all_messages), 50)
            msgs, next_token = self.search_messages_page(max_results=batch_size, query=query, page_token=page_token)
            if not msgs:
                break
            all_messages.extend(msgs)
            page_token = next_token
            if not page_token:
                break

        return all_messages

    def fetch_message_detail(self, message_id: str) -> Dict[str, Any]:
        """Fetches full MIME message payload for a given message ID."""
        safe_msg_id = urllib.parse.quote(str(message_id), safe="")
        url = f"{GMAIL_API_BASE_URL}/messages/{safe_msg_id}?format=full"
        return self._make_api_request(url)

    def extract_email_body(self, message_payload: Dict[str, Any]) -> str:
        """Extracts and decodes plain/HTML text from message payload."""
        return extract_email_body(message_payload)

    def extract_attachment_parts(self, message_payload: Dict[str, Any]) -> List[Dict[str, Any]]:
        """Recursively traverses MIME message structure to find PDF and CSV attachments (including inline data)."""
        attachments: List[Dict[str, Any]] = []
        seen_keys = set()

        def _append_unique(att_dict: Dict[str, Any]):
            key = (att_dict.get("attachmentId") or "", att_dict.get("filename", "").lower(), att_dict.get("size", 0))
            if key in seen_keys:
                return
            seen_keys.add(key)
            attachments.append(att_dict)

        def _decode_data(data_str: str) -> bytes:
            if not data_str:
                return b""
            pad = len(data_str) % 4
            if pad:
                data_str += "=" * (4 - pad)
            return base64.urlsafe_b64decode(data_str.encode("utf-8"))

        def _traverse_parts(parts: List[Dict[str, Any]]):
            for part in parts:
                filename = part.get("filename", "")
                mime_type = part.get("mimeType", "")
                body = part.get("body", {})
                attachment_id = body.get("attachmentId")
                raw_data = body.get("data")

                is_target_file = (
                    filename.lower().endswith(".pdf")
                    or filename.lower().endswith(".csv")
                    or "pdf" in mime_type.lower()
                    or "csv" in mime_type.lower()
                )

                if is_target_file and (attachment_id or raw_data):
                    att_dict: Dict[str, Any] = {
                        "filename": filename or "statement.pdf",
                        "mimeType": mime_type,
                        "size": body.get("size", 0),
                    }
                    if attachment_id:
                        att_dict["attachmentId"] = attachment_id
                    if raw_data:
                        try:
                            decoded = _decode_data(raw_data)
                            att_dict["data"] = decoded
                            if not att_dict["size"]:
                                att_dict["size"] = len(decoded)
                        except Exception as e:
                            logger.warning(f"Failed to decode inline attachment data: {e}")
                    _append_unique(att_dict)

                sub_parts = part.get("parts", [])
                if sub_parts:
                    _traverse_parts(sub_parts)

        payload = message_payload.get("payload", {})
        parts = payload.get("parts", [])
        if parts:
            _traverse_parts(parts)
        else:
            # Single-part payload
            fn = payload.get("filename", "")
            mime_type = payload.get("mimeType", "")
            body = payload.get("body", {})
            att_id = body.get("attachmentId")
            raw_data = body.get("data")
            is_target_file = (
                fn.lower().endswith(".pdf")
                or fn.lower().endswith(".csv")
                or "pdf" in mime_type.lower()
                or "csv" in mime_type.lower()
            )
            if is_target_file and (att_id or raw_data):
                att_dict = {
                    "filename": fn or "statement.pdf",
                    "mimeType": mime_type,
                    "size": body.get("size", 0),
                }
                if att_id:
                    att_dict["attachmentId"] = att_id
                if raw_data:
                    try:
                        decoded = _decode_data(raw_data)
                        att_dict["data"] = decoded
                        if not att_dict["size"]:
                            att_dict["size"] = len(decoded)
                    except Exception as e:
                        logger.warning(f"Failed to decode inline attachment data: {e}")
                _append_unique(att_dict)

        return attachments

    def download_attachment(self, message_id: str, attachment_id: str) -> bytes:
        """Downloads attachment raw bytes and URL-safe base64 decodes them."""
        from .pdf_decryptor import MAX_PDF_SIZE_BYTES
        safe_msg_id = urllib.parse.quote(str(message_id), safe="")
        safe_att_id = urllib.parse.quote(str(attachment_id), safe="")
        url = f"{GMAIL_API_BASE_URL}/messages/{safe_msg_id}/attachments/{safe_att_id}"
        res = self._make_api_request(url)
        raw_b64 = res.get("data", "")
        if not raw_b64:
            return b""
        # Base64 expands 4/3; check upper bound before decoding
        if len(raw_b64) > (MAX_PDF_SIZE_BYTES * 4 // 3) + 64:
            raise ValueError(f"Attachment exceeds maximum allowed size ({MAX_PDF_SIZE_BYTES} bytes).")
        # Decode RFC 4648 unpadded URL-safe base64 safely
        padded = raw_b64 + "=" * (-len(raw_b64) % 4)
        decoded = base64.urlsafe_b64decode(padded.encode("utf-8"))
        if len(decoded) > MAX_PDF_SIZE_BYTES:
            raise ValueError(f"Decoded attachment exceeds maximum allowed size ({MAX_PDF_SIZE_BYTES} bytes).")
        return decoded

    def process_raw_attachments(
        self,
        attachments: List[Dict[str, Any]],
        password_candidates: Optional[List[str]] = None,
        email_metadata: Optional[Dict[str, Any]] = None,
    ) -> List[StatementParseResult]:
        """
        Processes a list of raw attachments:
        [ { "filename": "sbi_nov26.pdf", "content_bytes": b"...", "message_id": "..." }, ... ]
        """
        results: List[StatementParseResult] = []
        password_hints = None
        if email_metadata:
            snippet = email_metadata.get("snippet", "")
            body = email_metadata.get("email_body", "")
            password_hints = extract_password_hint_from_email(snippet=snippet, body=body)
            email_metadata["password_hints"] = password_hints

        for att in attachments:
            fname = att.get("filename", "statement.pdf")
            content = att.get("content_bytes", b"")
            if not content:
                continue

            # Intelligent Attachment Filtering: Skip non-statement brochures, terms, and notices
            if is_non_statement_attachment(fname):
                logger.info(f"Skipping non-statement informational attachment {fname}")
                continue

            try:
                prioritized_passwords = prioritize_passwords_by_hint(password_candidates, password_hints)
                res = parser_registry.parse_statement(
                    content=content,
                    filename=fname,
                    passwords=prioritized_passwords,
                    metadata=email_metadata,
                    password_hints=password_hints,
                )
                if email_metadata:
                    res.raw_metadata["email_metadata"] = email_metadata
                if password_hints:
                    res.raw_metadata["password_hints"] = password_hints
                results.append(res)
            except Exception as e:
                logger.error(f"Error parsing attachment {fname}: {e}")
                fallback_gen = GenericPdfBankAdapter() if fname.lower().endswith(".pdf") else GenericCsvBankAdapter()
                err_res = fallback_gen._build_empty_failure(
                    fname,
                    "unknown",
                    f"Exception during attachment ingestion: {str(e)}",
                )
                if email_metadata:
                    err_res.raw_metadata["email_metadata"] = email_metadata
                if password_hints:
                    err_res.raw_metadata["password_hints"] = password_hints
                results.append(err_res)

        return results

    def sync_statements(
        self,
        password_candidates: Optional[List[str]] = None,
        after_date: Optional[str] = None,
        max_messages: int = 10,
        custom_query: Optional[str] = None,
        family_members: Optional[List[Dict[str, Any]]] = None,
        user_rules: Optional[List[Dict[str, Any]]] = None,
        include_cas: bool = False,
        cas_after_date: Optional[str] = None,
        saved_pan: Optional[str] = None,
        skip_message_ids: Optional[List[str]] = None,
        skip_attachment_keys: Optional[List[str]] = None,
        owner_names: Optional[List[str]] = None,
        labeled_examples: Optional[List[Dict[str, Any]]] = None,
    ) -> Dict[str, Any]:
        """
        Full end-to-end automated pipeline:
        Gmail search (paginated) -> message detail -> attachment extract -> download -> parse -> classify -> transfer match.
        When include_cas=True, also discovers and parses CAMS/KFintech/NSDL/CDSL CAS PDFs with PAN-mismatch guard.
        Never marks sync successful if individual statements failed.
        """
        messages = self.search_all_messages(
            max_total_messages=max_messages,
            query=self.build_query(custom_query, after_date),
        )
        cas_messages: List[Dict[str, Any]] = []
        if include_cas and not custom_query:
            cas_messages = self.search_all_messages(
                max_total_messages=max_messages,
                query=self.build_cas_query(cas_after_date or after_date),
            )

        skip_msg_set = {str(x) for x in (skip_message_ids or []) if x}
        skip_att_set = {str(x) for x in (skip_attachment_keys or []) if x}

        # Merge messages deduplicated by id, tagging CAS discovery
        seen_msg_ids = set()
        combined_messages: List[Tuple[Dict[str, Any], bool]] = []
        messages_skipped_cached = 0
        for m in messages:
            mid = m.get("id")
            if mid and mid not in seen_msg_ids:
                seen_msg_ids.add(mid)
                if mid in skip_msg_set:
                    messages_skipped_cached += 1
                    continue
                combined_messages.append((m, False))
        for m in cas_messages:
            mid = m.get("id")
            if mid and mid not in seen_msg_ids:
                seen_msg_ids.add(mid)
                if mid in skip_msg_set:
                    messages_skipped_cached += 1
                    continue
                combined_messages.append((m, True))

        if not combined_messages:
            return {
                "success": True,
                "status": "COMPLETED",
                "has_failures": False,
                "failed_count": 0,
                "failed_statements": [],
                "messages_scanned": 0,
                "messages_skipped_cached": messages_skipped_cached,
                "statements_processed": 0,
                "total_transactions_extracted": 0,
                "transfers_matched": 0,
                "statements": [],
                "investment_statements": [],
                "skipped_pan_mismatch": [],
                "review_required_cas": [],
                "rate_limited": False,
                "checkpoint": self.compute_sync_checkpoint(None, 0, status="COMPLETED"),
            }

        parsed_statements: List[Dict[str, Any]] = []
        investment_statements: List[Dict[str, Any]] = []
        skipped_pan_mismatch: List[Dict[str, Any]] = []
        review_required_cas: List[Dict[str, Any]] = []
        failed_statements: List[Dict[str, Any]] = []
        total_transactions = 0
        all_transactions_for_matching: List[Dict[str, Any]] = []
        accounts_map_for_matching: Dict[str, Dict[str, Any]] = {}
        derived_owner_names: List[str] = list(owner_names or [])
        tx_by_id: Dict[str, Dict[str, Any]] = {}
        rate_limited = False
        retry_after_seconds: Optional[int] = None
        rate_limit_error: Optional[str] = None

        # Fetch full MIME details with bounded concurrency (max 2 workers + request pacing)
        msg_ids = [m["id"] for m, _ in combined_messages if m.get("id")]
        fetched_details: Dict[str, Tuple[Optional[Dict[str, Any]], Optional[str], Optional[GmailRateLimitError]]] = {}

        def _fetch_one(mid: str) -> Tuple[str, Optional[Dict[str, Any]], Optional[str], Optional[GmailRateLimitError]]:
            try:
                return mid, self.fetch_message_detail(mid), None, None
            except GmailRateLimitError as rl_exc:
                return mid, None, str(rl_exc), rl_exc
            except Exception as exc:
                return mid, None, str(exc), None

        if len(msg_ids) > 1:
            from concurrent.futures import ThreadPoolExecutor
            with ThreadPoolExecutor(max_workers=min(2, len(msg_ids))) as pool:
                for mid, detail, err_str, rl_exc in pool.map(_fetch_one, msg_ids):
                    fetched_details[mid] = (detail, err_str, rl_exc)
                    if rl_exc is not None and not rate_limited:
                        rate_limited = True
                        retry_after_seconds = rl_exc.retry_after_seconds
                        rate_limit_error = str(rl_exc)
        elif len(msg_ids) == 1:
            mid, detail, err_str, rl_exc = _fetch_one(msg_ids[0])
            fetched_details[mid] = (detail, err_str, rl_exc)
            if rl_exc is not None:
                rate_limited = True
                retry_after_seconds = rl_exc.retry_after_seconds
                rate_limit_error = str(rl_exc)

        for msg_summary, from_cas_query in combined_messages:
            msg_id = msg_summary.get("id")
            if not msg_id:
                continue

            msg_detail, fetch_err, rl_exc = fetched_details.get(msg_id, (None, "Missing detail", None))
            if rl_exc is not None:
                # Stop hammering Gmail API once quota is exhausted
                rate_limited = True
                retry_after_seconds = rl_exc.retry_after_seconds
                rate_limit_error = str(rl_exc)
                break
            if fetch_err or msg_detail is None:
                logger.warning(f"Failed to fetch message detail for {msg_id}: {fetch_err}")
                failed_statements.append({
                    "success": False,
                    "message_id": msg_id,
                    "error_code": "MESSAGE_FETCH_FAILED",
                    "errors": [f"Failed to fetch message details: {fetch_err}"],
                })
                continue

            # Extract email headers
            headers = msg_detail.get("payload", {}).get("headers", [])
            header_map = {h.get("name", "").lower(): h.get("value", "") for h in headers}
            sender = header_map.get("from", "")
            subject = header_map.get("subject", "")
            email_date = header_map.get("date", "")

            sender_lower = sender.lower()
            is_cas_msg = from_cas_query or is_investment_cas_email(sender, subject, "")
            if not is_cas_msg and any(b in sender_lower for b in ("zerodha", "reportsmailer", "cdslstatement", "nsdl.co")):
                logger.info(f"Skipping non-bank broker/depository message {msg_id} from {sender}")
                continue

            # Extract email snippet and body text
            snippet = msg_detail.get("snippet", "")
            payload = msg_detail.get("payload", {})
            email_body = self.extract_email_body(payload)

            # Detect password hints from snippet and body
            password_hints = extract_password_hint_from_email(snippet=snippet, body=email_body)

            email_meta = {
                "message_id": msg_id,
                "sender": sender,
                "subject": subject,
                "date": email_date,
                "snippet": snippet,
                "email_body": email_body,
                "password_hints": password_hints,
            }

            attachments = self.extract_attachment_parts(msg_detail)
            for att_idx, att_meta in enumerate(attachments):
                att_id = att_meta.get("attachmentId")
                fn = att_meta.get("filename", "statement.pdf")
                inline_bytes = att_meta.get("data")
                if not att_id and not inline_bytes:
                    continue
                from .pdf_decryptor import MAX_PDF_SIZE_BYTES
                declared_size = int(att_meta.get("size") or 0)
                if declared_size > MAX_PDF_SIZE_BYTES:
                    logger.warning(f"Skipping oversized attachment {fn} ({declared_size} bytes) from msg {msg_id}")
                    continue

                fn_lower = fn.lower()
                if att_id and f"{msg_id}:{att_id}" in skip_att_set:
                    logger.info(f"Skipping already processed attachment {fn} ({att_id}) from msg {msg_id}")
                    continue

                # Broker retention / margin / securities PDFs (e.g. HXH648-funds.pdf) are not parseable statements
                if (
                    fn_lower.endswith("-funds.pdf")
                    or fn_lower.endswith("-securities.pdf")
                    or any(nb in fn_lower for nb in ("margin-statement", "retention-statement", "quarterly-retention"))
                ):
                    logger.info(f"Skipping non-statement broker retention/margin attachment {fn} from msg {msg_id}")
                    continue

                att_is_cas = is_cas_msg or is_investment_cas_email(sender, subject, fn)
                if not att_is_cas and "cas_statement" in fn_lower:
                    logger.info(f"Skipping non-bank broker attachment {fn} from msg {msg_id}")
                    continue

                # Intelligent Attachment Filtering: Skip non-statement brochures, terms, and notices
                if is_non_statement_attachment(fn):
                    logger.info(f"Skipping non-statement informational attachment {fn} from msg {msg_id}")
                    continue

                if rate_limited:
                    break

                try:
                    if inline_bytes:
                        content_bytes = inline_bytes
                    else:
                        content_bytes = self.download_attachment(msg_id, att_id)

                    if not content_bytes:
                        continue

                    file_hash = compute_file_hash(content_bytes)
                    prioritized_passwords = prioritize_passwords_by_hint(password_candidates, password_hints)

                    if att_is_cas:
                        cas_source_label = detect_cas_source_label(sender, subject, fn)
                        cas_hint = (
                            "BROKER_CSV"
                            if fn_lower.endswith(".csv")
                            else ("NSDL" if "nsdl" in f"{sender_lower} {fn_lower}" else ("CDSL" if "cdsl" in f"{sender_lower} {fn_lower}" else "CAMS"))
                        )
                        cas_res = investment_parser_registry.parse_statement(
                            content=content_bytes,
                            filename=fn,
                            passwords=prioritized_passwords,
                            source_hint=cas_hint,
                        )
                        if cas_res.parsing_success:
                            pan_outcome = evaluate_pan_match(saved_pan, cas_res.pan_masked)
                            if pan_outcome == "MISMATCH":
                                skipped_pan_mismatch.append({
                                    "status": "SKIPPED_PAN_MISMATCH",
                                    "pan_verification_status": "MISMATCH",
                                    "file_name": fn,
                                    "file_hash": file_hash,
                                    "message_id": msg_id,
                                    "pan_masked": cas_res.pan_masked,
                                })
                                continue
                            if pan_outcome == "UNVERIFIED":
                                cas_quarantine_dict = cas_res.model_dump(mode="json")
                                cas_quarantine_dict["pan_verification_status"] = "UNVERIFIED"
                                cas_quarantine_dict["identity_verification_status"] = "UNVERIFIED"
                                cas_quarantine_dict["message_id"] = msg_id
                                cas_quarantine_dict["attachment_id"] = att_id or "inline"
                                cas_quarantine_dict["email_date"] = email_date
                                cas_quarantine_dict["require_approval_for_unverified"] = True
                                review_required_cas.append({
                                    "success": False,
                                    "is_cas": True,
                                    "bank_name": cas_source_label,
                                    "detected_bank": cas_source_label,
                                    "status": "REVIEW_REQUIRED",
                                    "pan_verification_status": "UNVERIFIED",
                                    "file_name": fn,
                                    "file_hash": file_hash,
                                    "message_id": msg_id,
                                    "attachment_id": att_id or "inline",
                                    "pan_masked": cas_res.pan_masked,
                                    "error_code": "PAN_UNVERIFIED_REVIEW_REQUIRED",
                                    "errors": ["CAS PAN could not be verified against saved profile PAN; manual review required before automatic import."],
                                    "email_metadata": email_meta,
                                    "statement_payload": cas_quarantine_dict,
                                })
                                continue
                            cas_dict = cas_res.model_dump(mode="json")
                            cas_dict["pan_verification_status"] = pan_outcome
                            cas_dict["identity_verification_status"] = pan_outcome
                            cas_dict["bank_name"] = cas_source_label
                            cas_dict["detected_bank"] = cas_source_label
                            cas_dict["message_id"] = msg_id
                            cas_dict["attachment_id"] = att_id or "inline"
                            cas_dict["email_date"] = email_date
                            investment_statements.append(cas_dict)
                            continue
                        elif cas_res.error_code in ("PASSWORD_REQUIRED", "PASSWORD_INCORRECT"):
                            failed_statements.append({
                                "success": False,
                                "is_cas": True,
                                "bank_name": cas_source_label,
                                "detected_bank": cas_source_label,
                                "file_name": fn,
                                "file_hash": file_hash,
                                "message_id": msg_id,
                                "attachment_id": att_id or "inline",
                                "error_code": cas_res.error_code,
                                "errors": cas_res.errors,
                                "email_metadata": email_meta,
                                "password_hints": password_hints,
                            })
                            continue
                        else:
                            # If attachment wasn't actually CAS (e.g. from CAMS misc email), fall through only if non-CAS
                            if from_cas_query and not is_investment_cas_email(sender, subject, fn):
                                pass
                            else:
                                failed_statements.append({
                                    "success": False,
                                    "is_cas": True,
                                    "bank_name": cas_source_label,
                                    "detected_bank": cas_source_label,
                                    "file_name": fn,
                                    "file_hash": file_hash,
                                    "message_id": msg_id,
                                    "attachment_id": att_id or "inline",
                                    "error_code": cas_res.error_code,
                                    "errors": cas_res.errors,
                                    "email_metadata": email_meta,
                                })
                                continue

                    detected_bank = detect_bank_from_metadata(
                        sender, subject, fn, body=email_body, snippet=snippet
                    )

                    parse_res = parser_registry.parse_statement(
                        content=content_bytes,
                        filename=fn,
                        passwords=prioritized_passwords,
                        bank_hint=detected_bank,
                        metadata=email_meta,
                        password_hints=password_hints,
                    )

                    # Enrich transactions with Transaction Intelligence
                    enriched_txs = []
                    acct_key = f"{parse_res.bank_name or detected_bank}:{parse_res.metadata.account_number_masked or msg_id}"
                    masked_acct = str(parse_res.metadata.account_number_masked or "")
                    digits_only = re.sub(r"\D", "", masked_acct)
                    accounts_map_for_matching[acct_key] = {
                        "name": parse_res.bank_name or detected_bank,
                        "bank_name": detected_bank,
                        "last_four": digits_only[-4:] if len(digits_only) >= 4 else "",
                    }
                    holder_name = getattr(parse_res.metadata, "account_holder_name", None)
                    if holder_name and str(holder_name).strip():
                        derived_owner_names.append(str(holder_name).strip())
                    for idx, tx in enumerate(parse_res.transactions):
                        classification = classifier.classify(
                            TransactionClassificationInput(
                                amount=tx.amount,
                                direction=tx.direction,
                                original_narration=tx.original_narration,
                                transaction_date=tx.transaction_date,
                                transaction_reference=tx.transaction_reference,
                                bank_name=parse_res.bank_name or detected_bank,
                                family_members=family_members,
                                user_rules=user_rules,
                                labeled_examples=labeled_examples,
                            )
                        )
                        tx_dict = tx.model_dump()
                        tx_uid = f"{msg_id}:{att_id or f'inline_{att_idx}'}:{idx}"
                        tx_dict["id"] = tx_uid
                        tx_dict["account_id"] = acct_key
                        tx_dict["category"] = classification.category
                        tx_dict["transaction_type"] = classification.transaction_type
                        tx_dict["classification_confidence"] = float(classification.confidence)
                        tx_dict["classification_reason"] = classification.reason
                        tx_dict["merchant_name"] = classification.merchant_name
                        tx_dict["merchant_category"] = classification.merchant_category
                        tx_dict["counterparty_name"] = classification.counterparty_name
                        tx_dict["counterparty_identifier"] = classification.counterparty_identifier
                        tx_dict["counterparty_type"] = classification.counterparty_type
                        tx_dict["channel"] = classification.channel
                        tx_dict["is_refund"] = classification.is_refund
                        tx_dict["is_transfer"] = classification.is_transfer
                        tx_dict["matched_family_member_id"] = classification.matched_family_member_id
                        tx_dict["matched_family_member_name"] = classification.matched_family_member_name
                        if classification.tags:
                            tx_dict["tags"] = classification.tags
                        enriched_txs.append(tx_dict)
                        tx_by_id[tx_uid] = tx_dict
                        all_transactions_for_matching.append(tx_dict)

                    stmt_dict = parse_res.model_dump()
                    stmt_dict["transactions"] = enriched_txs
                    stmt_dict["email_metadata"] = email_meta
                    stmt_dict["password_hints"] = password_hints
                    stmt_dict["detected_bank"] = detected_bank
                    stmt_dict["file_hash"] = file_hash
                    stmt_dict["message_id"] = msg_id
                    stmt_dict["attachment_id"] = att_id or "inline"
                    parsed_statements.append(stmt_dict)
                    total_transactions += len(enriched_txs)

                    if not parse_res.success:
                        failed_statements.append({
                            "success": False,
                            "file_name": fn,
                            "file_hash": file_hash,
                            "message_id": msg_id,
                            "attachment_id": att_id or "inline",
                            "errors": parse_res.errors,
                            "email_metadata": email_meta,
                            "password_hints": password_hints,
                        })

                except GmailRateLimitError as rl_err:
                    logger.warning(
                        f"Gmail API quota exhausted while downloading {fn} from msg {msg_id}; stopping remaining attachment downloads."
                    )
                    rate_limited = True
                    retry_after_seconds = rl_err.retry_after_seconds
                    rate_limit_error = str(rl_err)
                    break

                except Exception as parse_err:
                    logger.error(f"Error processing attachment {fn} from msg {msg_id}: {parse_err}")
                    fail_info = {
                        "success": False,
                        "file_name": fn,
                        "message_id": msg_id,
                        "attachment_id": att_id,
                        "errors": [str(parse_err)],
                        "email_metadata": email_meta,
                        "password_hints": password_hints,
                        "transactions": [],
                    }
                    parsed_statements.append(fail_info)
                    failed_statements.append(fail_info)

            if rate_limited:
                break

        # Match internal transfers across all extracted transactions and propagate flag
        transfer_matches = match_internal_transfers(
            all_transactions_for_matching,
            accounts_map=accounts_map_for_matching,
            owner_names=derived_owner_names or None,
        )
        for tm in transfer_matches:
            for tid in (tm.debit_tx_id, tm.credit_tx_id):
                if tid in tx_by_id:
                    tx_by_id[tid]["is_transfer"] = True
                    tx_by_id[tid]["transaction_type"] = "INTERNAL_TRANSFER"
                    tx_by_id[tid]["category"] = "Transfer"

        has_failures = len(failed_statements) > 0
        total_attempted_items = len(parsed_statements) + len(investment_statements) + sum(1 for f in failed_statements if f.get("is_cas"))
        overall_status = (
            "FAILED"
            if (has_failures and total_attempted_items > 0 and len(failed_statements) >= total_attempted_items)
            else ("PARTIAL_FAILURE" if has_failures else "COMPLETED")
        )
        overall_success = not has_failures

        return {
            "success": overall_success and not rate_limited,
            "status": overall_status,
            "has_failures": has_failures,
            "failed_count": len(failed_statements),
            "failed_statements": failed_statements,
            "messages_scanned": len(combined_messages),
            "messages_skipped_cached": messages_skipped_cached,
            "statements_processed": len(parsed_statements),
            "total_transactions_extracted": total_transactions,
            "transfers_matched": len(transfer_matches),
            "statements": parsed_statements,
            "investment_statements": investment_statements,
            "skipped_pan_mismatch": skipped_pan_mismatch,
            "review_required_cas": review_required_cas,
            "rate_limited": rate_limited,
            "retry_after_seconds": retry_after_seconds,
            "rate_limit_error": rate_limit_error,
            "checkpoint": self.compute_sync_checkpoint(
                None,
                len(parsed_statements) + len(investment_statements),
                status=overall_status,
            ),
        }

    def compute_sync_checkpoint(
        self,
        new_history_id: Optional[str],
        items_processed: int,
        status: str = "COMPLETED",
    ) -> Dict[str, Any]:
        """Returns structured JSON checkpoint state for database persistence."""
        return {
            "last_sync_timestamp": datetime.now(timezone.utc).isoformat(),
            "history_id": new_history_id,
            "items_processed": items_processed,
            "status": status,
        }
