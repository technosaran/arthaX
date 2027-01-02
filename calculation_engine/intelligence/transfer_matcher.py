"""
Financial Calculation Engine - Internal Transfer Matching Engine
Pairs matching debit and credit legs across user-owned accounts within a settlement window.
Guarantees transfers are never double-counted as external income or expense.
Enforces 1-to-1 uniqueness and evidence-based matching (references, UPI IDs, narrations)
so ambiguous or coincidental transactions are left unmatched.
"""

from decimal import Decimal
import re
from typing import List, Dict, Any, Optional, Set, Tuple
from ..core.precision import to_decimal
from ..core.validators import parse_iso_date
from .models import TransferMatchResult


def extract_transaction_reference(text: Optional[str]) -> Optional[str]:
    """Unified transaction reference (UTR / RRN / NEFT / IMPS / Cheque) extractor."""
    if not text:
        return None
    s = str(text)
    m_upi = re.search(r"UPI/(?:(?:P2M|P2P|P2A|DR|CR)/)?(\d{9,16})\b", s, re.IGNORECASE)
    if m_upi:
        return m_upi.group(1)
    m_12 = re.search(r"\b(\d{12})\b", s)
    if m_12:
        return m_12.group(1)
    m_tagged = re.search(
        r"(?:IMPS/|NEFT/|RTGS/|CMS/|UTR[:\s/-]*|RRN[:\s/-]*|CHQ[:\s/-]*)([A-Za-z0-9]{8,25})",
        s,
        re.IGNORECASE,
    )
    if m_tagged:
        return m_tagged.group(1)
    m_neft = re.search(r"\b(NEFT[A-Z0-9]{6,22}|IMPS/\d+|UPI/\d+)\b", s)
    if m_neft:
        return m_neft.group(1)
    return None


TOLERANCE = Decimal("0.01")
MAX_SETTLEMENT_WINDOW_DAYS = 3

STRONG_SELF_TRANSFER_REGEX = re.compile(
    r"\b(?:SELF\s+TRANSFER|OWN\s*A/?C|TO\s+OWN\s+ACCOUNT|FROM\s+OWN\s+ACCOUNT|INTERNAL\s+TRANSFER|CC\s+BILL\s+PAY|CREDIT\s+CARD\s+PAYMENT|AUTOSWEEP|SWEEP\s+TRANSFER)\b",
    re.IGNORECASE,
)

BANK_IFSC_ALIASES: List[Tuple[str, re.Pattern[str]]] = [
    ("SBIN", re.compile(r"\b(?:SBI|STATE\s+BANK|SBIN)\b", re.IGNORECASE)),
    ("IDIB", re.compile(r"\b(?:INDIAN\s+BANK|IDIB)\b", re.IGNORECASE)),
    ("HDFC", re.compile(r"\b(?:HDFC)\b", re.IGNORECASE)),
    ("ICIC", re.compile(r"\b(?:ICICI|ICIC)\b", re.IGNORECASE)),
    ("UTIB", re.compile(r"\b(?:AXIS|UTIB)\b", re.IGNORECASE)),
    ("KKBK", re.compile(r"\b(?:KOTAK|KKBK)\b", re.IGNORECASE)),
    ("CNRB", re.compile(r"\b(?:CANARA|CNRB)\b", re.IGNORECASE)),
    ("BARB", re.compile(r"\b(?:BARODA|BOB|BARB)\b", re.IGNORECASE)),
    ("PUNB", re.compile(r"\b(?:PNB|PUNJAB\s+NATIONAL|PUNB)\b", re.IGNORECASE)),
    ("UBIN", re.compile(r"\b(?:UNION\s+BANK|UBIN)\b", re.IGNORECASE)),
    ("IOBA", re.compile(r"\b(?:IOB|INDIAN\s+OVERSEAS|IOBA)\b", re.IGNORECASE)),
    ("BKID", re.compile(r"\b(?:BANK\s+OF\s+INDIA|BOI|BKID)\b", re.IGNORECASE)),
    ("YESB", re.compile(r"\b(?:YES\s+BANK|YESB)\b", re.IGNORECASE)),
    ("INDB", re.compile(r"\b(?:INDUSIND|INDB)\b", re.IGNORECASE)),
    ("FDRL", re.compile(r"\b(?:FEDERAL|FDRL)\b", re.IGNORECASE)),
    ("IDFB", re.compile(r"\b(?:IDFC|IDFB)\b", re.IGNORECASE)),
    ("MAHB", re.compile(r"\b(?:BANK\s+OF\s+MAHARASHTRA|MAHB)\b", re.IGNORECASE)),
    ("KVBL", re.compile(r"\b(?:KARUR\s+VYSYA|KVB|KVBL)\b", re.IGNORECASE)),
    ("TMBL", re.compile(r"\b(?:TAMILNAD\s+MERCANTILE|TMB|TMBL)\b", re.IGNORECASE)),
    ("CUBL", re.compile(r"\b(?:CITY\s+UNION|CUB|CUBL)\b", re.IGNORECASE)),
]

STOPWORD_IDENTITY_TOKENS = {
    "TRANSFER", "TRANSFERS", "NEFT", "IMPS", "RTGS", "FROM", "WITH", "BANK",
    "INDIA", "INDIAN", "SAVINGS", "CREDIT", "DEBIT", "DEPOSIT", "WITHDRAWAL",
    "ACCOUNT", "PAYMENT", "SELF", "CHRG", "BRANCH", "FUNDS", "OKICICI",
    "OKAXIS", "OKHDFCBANK", "OKSBI", "PAYTM", "ICICI", "HDFC", "AXIS",
    "LANDLORD", "ACME", "VENDOR", "CASHBACK", "REWARD", "SALARY", "RENT",
}


def extract_transfer_reference(narr: str, explicit_ref: Optional[str] = None) -> Optional[str]:
    """Extracts stable transaction reference or UPI RRN/UTR token (must include digits)."""
    for candidate in (explicit_ref, narr):
        if not candidate:
            continue
        value = candidate.strip()
        if re.fullmatch(r"[0-9A-Za-z]{8,22}", value) and re.search(r"\d", value):
            return value.upper()
        extracted = extract_transaction_reference(value)
        if extracted and re.search(r"\d", extracted):
            return extracted.upper()
        for match in re.finditer(
            r"(?:UPI|UTR|RRN|REF|IMPS|NEFT|RTGS)(?:\/[A-Z0-9]+)?[\/:#\s-]+([0-9A-Za-z]{8,22})",
            value,
            re.IGNORECASE,
        ):
            tok = match.group(1).upper()
            if re.search(r"\d", tok):
                return tok
    return None


def _extract_numeric_rrn_tokens(text_upper: str) -> Set[str]:
    if not text_upper or not re.search(r"\b(?:UPI|IMPS|NEFT|RTGS|TFR|UTR|RRN)\b|[A-Z]{4}0[A-Z0-9]{6}", text_upper):
        return set()
    return {
        tok
        for tok in re.findall(r"(?<![0-9A-Z])[0-9]{10,16}(?![0-9A-Z])", text_upper)
    }


def _extract_ifsc_prefixes(text_upper: str) -> Set[str]:
    if not text_upper:
        return set()
    return set(re.findall(r"\b([A-Z]{4})0[A-Z0-9]{6}\b", text_upper))


def _infer_account_ifsc_prefix(acc_meta: Optional[Dict[str, Any]]) -> Optional[str]:
    if not acc_meta:
        return None
    label = f"{acc_meta.get('name') or ''} {acc_meta.get('bank_name') or ''}".strip()
    if not label:
        return None
    for prefix, pattern in BANK_IFSC_ALIASES:
        if pattern.search(label):
            return prefix
    return None


def _has_bounded_last_four(text_upper: str, last_four: Optional[str]) -> bool:
    if not last_four or last_four == "0000" or not re.fullmatch(r"\d{4}", str(last_four).strip()):
        return False
    clean = str(last_four).strip()
    return bool(re.search(rf"(?:^|[^\d]){clean}(?:$|[^\d])", text_upper))


def _build_owner_identity_tokens(owner_names: Optional[List[str]]) -> Set[str]:
    tokens: Set[str] = set()
    if not owner_names:
        return tokens
    for raw in owner_names:
        if not raw:
            continue
        upper = raw.upper()
        parts = [p for p in re.findall(r"[A-Z]{2,}", upper) if p not in {"MR", "MRS", "MISS", "MS", "DR", "SHRI", "SMT"} and p not in STOPWORD_IDENTITY_TOKENS]
        for p in parts:
            if len(p) >= 4:
                tokens.add(p)
        joined = "".join(parts)
        if len(joined) >= 5:
            tokens.add(joined)
    return tokens


def _extract_vpa_locals(text_upper: str) -> List[str]:
    locals_out: List[str] = []
    for match in re.findall(r"([A-Z0-9._+-]{2,64})@[A-Z0-9.-]{2,32}", text_upper):
        locals_out.append(re.sub(r"[^A-Z0-9]", "", match))
    return locals_out


def _text_contains_owner_token(text_upper: str, owner_tokens: Set[str]) -> bool:
    if not owner_tokens or not text_upper:
        return False
    vpa_locals = _extract_vpa_locals(text_upper)
    for tok in owner_tokens:
        if re.search(rf"\b{re.escape(tok)}\b", text_upper):
            return True
        if any(tok in local for local in vpa_locals):
            return True
    return False


def _extract_person_tokens(text_upper: str) -> Set[str]:
    words = {
        w
        for w in re.findall(r"\b[A-Z]{4,}\b", text_upper)
        if w not in STOPWORD_IDENTITY_TOKENS
    }
    for local in _extract_vpa_locals(text_upper):
        for w in re.findall(r"[A-Z]{4,}", local):
            if w not in STOPWORD_IDENTITY_TOKENS:
                words.add(w)
    return words


def _shares_counterparty_identity(d_upper: str, c_upper: str) -> bool:
    d_tokens = _extract_person_tokens(d_upper)
    c_tokens = _extract_person_tokens(c_upper)
    if not d_tokens or not c_tokens:
        return False
    if d_tokens & c_tokens:
        return True
    d_vpas = _extract_vpa_locals(d_upper)
    c_vpas = _extract_vpa_locals(c_upper)
    if any(tok in vpa for tok in c_tokens for vpa in d_vpas):
        return True
    if any(tok in vpa for tok in d_tokens for vpa in c_vpas):
        return True
    return False


def evaluate_transfer_evidence(
    deb: Dict[str, Any],
    cr: Dict[str, Any],
    accounts_map: Optional[Dict[str, Dict[str, Any]]] = None,
    owner_names: Optional[List[str]] = None,
) -> Tuple[bool, Decimal, str]:
    """
    Evaluates evidence between candidate debit and credit legs.
    Returns (is_match, confidence, reason).
    """
    d_narr = f"{deb.get('original_narration', '') or ''} {deb.get('normalized_narration', '') or ''} {deb.get('narration', '') or ''}".upper()
    c_narr = f"{cr.get('original_narration', '') or ''} {cr.get('normalized_narration', '') or ''} {cr.get('narration', '') or ''}".upper()

    d_ref = extract_transfer_reference(d_narr, deb.get("transaction_reference"))
    c_ref = extract_transfer_reference(c_narr, cr.get("transaction_reference"))

    # 1. Exact Reference Match or Shared 10-16 digit RRN/UTR (highest confidence)
    if d_ref and c_ref:
        norm_d_ref = re.sub(r"[^A-Z0-9]", "", d_ref.upper())
        norm_c_ref = re.sub(r"[^A-Z0-9]", "", c_ref.upper())
        if norm_d_ref == norm_c_ref:
            return True, Decimal("0.9900"), f"Exact reference identifier match ({d_ref})"
        if len(norm_d_ref) >= 6 and len(norm_c_ref) >= 6:
            return False, Decimal("0.0000"), f"Mismatched transfer references ({d_ref} != {c_ref})"

    shared_rrns = _extract_numeric_rrn_tokens(d_narr) & _extract_numeric_rrn_tokens(c_narr)
    if shared_rrns:
        return True, Decimal("0.9900"), f"Shared numeric RRN identifier match ({next(iter(sorted(shared_rrns)))})"

    d_acc_id = str(deb.get("account_id") or "")
    c_acc_id = str(cr.get("account_id") or "")
    src_acc = accounts_map.get(d_acc_id) if accounts_map else None
    dest_acc = accounts_map.get(c_acc_id) if accounts_map else None

    # 2. Cross-account bounded 4-digit account suffix hint
    if accounts_map and (
        _has_bounded_last_four(d_narr, dest_acc.get("last_four") if dest_acc else None)
        or _has_bounded_last_four(c_narr, src_acc.get("last_four") if src_acc else None)
    ):
        return True, Decimal("0.9500"), "Account identifier cross-reference evidence in narration"

    owner_tokens = _build_owner_identity_tokens(owner_names)
    d_has_owner = _text_contains_owner_token(d_narr, owner_tokens)
    c_has_owner = _text_contains_owner_token(c_narr, owner_tokens)

    # 3. Cross-bank IFSC prefix reference + owner or shared counterparty identity
    if accounts_map:
        src_ifsc = _infer_account_ifsc_prefix(src_acc)
        dest_ifsc = _infer_account_ifsc_prefix(dest_acc)
        d_ifscs = _extract_ifsc_prefixes(d_narr)
        c_ifscs = _extract_ifsc_prefixes(c_narr)
        cross_bank_ifsc_hit = (dest_ifsc and dest_ifsc in d_ifscs) or (src_ifsc and src_ifsc in c_ifscs)
        if cross_bank_ifsc_hit and (d_has_owner or c_has_owner or _shares_counterparty_identity(d_narr, c_narr)):
            return True, Decimal("0.9400"), "Cross-bank IFSC and account-holder identity match"

    # 4. Explicit dual-leg UPI/TFR confirmation naming the account owner on both legs
    has_d_channel = bool(re.search(r"\b(?:UPI|TFR|TRANSFER|IMPS|NEFT|RTGS)\b", d_narr))
    has_c_channel = bool(re.search(r"\b(?:UPI|TFR|TRANSFER|IMPS|NEFT|RTGS)\b", c_narr))
    if owner_tokens and has_d_channel and has_c_channel and d_has_owner and c_has_owner:
        return True, Decimal("0.9100"), "Dual-leg UPI/transfer account-holder confirmation"

    # 5. Strong explicit self-transfer phrase
    if STRONG_SELF_TRANSFER_REGEX.search(d_narr) or STRONG_SELF_TRANSFER_REGEX.search(c_narr):
        return True, Decimal("0.8500"), "Strong self-transfer narration confirmation"

    return False, Decimal("0.0000"), "Insufficient evidence: exact transfer reference match required"


def match_internal_transfers(
    transactions: List[Dict[str, Any]],
    user_account_ids: Optional[Set[str]] = None,
    accounts_map: Optional[Dict[str, Dict[str, Any]]] = None,
    owner_names: Optional[List[str]] = None,
) -> List[TransferMatchResult]:
    """
    Identifies matching debit and credit pairs across different user accounts.
    Guarantees 1-to-1 matching: one debit can only match one credit,
    and one credit can only match one debit.
    """
    candidate_pairs: List[Tuple[Dict[str, Any], Dict[str, Any], int, Decimal, str]] = []

    debits = [
        t for t in transactions
        if t.get("direction") == "DEBIT" and t.get("id") and t.get("account_id")
    ]
    credits = [
        t for t in transactions
        if t.get("direction") == "CREDIT" and t.get("id") and t.get("account_id")
    ]

    for deb in debits:
        d_acc = str(deb["account_id"])
        d_amt = to_decimal(deb.get("amount"), strict=False)
        if d_amt <= Decimal("0.00"):
            continue
        d_date = parse_iso_date(deb.get("transaction_date") or deb.get("date"))
        if not d_date:
            continue

        for cr in credits:
            c_acc = str(cr["account_id"])
            # Must be across different accounts
            if d_acc == c_acc:
                continue
            if user_account_ids is not None and (
                d_acc not in user_account_ids or c_acc not in user_account_ids
            ):
                continue

            c_amt = to_decimal(cr.get("amount"), strict=False)
            if c_amt <= Decimal("0.00"):
                continue
            # Amount must match within tolerance
            if abs(d_amt - c_amt) > TOLERANCE:
                continue

            c_date = parse_iso_date(cr.get("transaction_date") or cr.get("date"))
            if not c_date:
                continue

            days_diff = abs((c_date - d_date).days)
            if days_diff > MAX_SETTLEMENT_WINDOW_DAYS:
                continue

            is_match, confidence, reason = evaluate_transfer_evidence(
                deb, cr, accounts_map=accounts_map, owner_names=owner_names
            )
            if not is_match or confidence < Decimal("0.8000"):
                continue

            candidate_pairs.append(
                (deb, cr, days_diff, confidence, reason)
            )

    debit_candidate_counts: Dict[str, int] = {}
    credit_candidate_counts: Dict[str, int] = {}
    for deb, cr, _, _, _ in candidate_pairs:
        d_id = str(deb["id"])
        c_id = str(cr["id"])
        debit_candidate_counts[d_id] = debit_candidate_counts.get(d_id, 0) + 1
        credit_candidate_counts[c_id] = credit_candidate_counts.get(c_id, 0) + 1

    matches: List[TransferMatchResult] = []
    for deb, cr, days_diff, confidence, _ in candidate_pairs:
        d_id = str(deb["id"])
        c_id = str(cr["id"])
        if debit_candidate_counts[d_id] != 1 or credit_candidate_counts[c_id] != 1:
            continue
        d_acc = str(deb["account_id"])
        c_acc = str(cr["account_id"])
        matches.append(
                TransferMatchResult(
                    matched=True,
                    debit_tx_id=d_id,
                    credit_tx_id=c_id,
                    amount=Decimal(str(deb["amount"])),
                    from_account_id=d_acc,
                    to_account_id=c_acc,
                    days_difference=days_diff,
                    confidence=confidence,
                )
            )

    return matches
