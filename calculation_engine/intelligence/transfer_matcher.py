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
from ..bank_ingestion.base_adapter import extract_transaction_reference
from ..core.precision import to_decimal
from ..core.validators import parse_iso_date
from .models import TransferMatchResult


TOLERANCE = Decimal("0.01")
MAX_SETTLEMENT_WINDOW_DAYS = 3


def extract_transfer_reference(narr: str, explicit_ref: Optional[str] = None) -> Optional[str]:
    """Extracts stable transaction reference or UPI RRN/UTR token."""
    for candidate in (explicit_ref, narr):
        if not candidate:
            continue
        value = candidate.strip()
        if re.fullmatch(r"[0-9A-Za-z]{8,22}", value):
            return value.upper()
        extracted = extract_transaction_reference(value)
        if extracted:
            return extracted.upper()
        match = re.search(
            r"(?:UPI|UTR|RRN|REF|IMPS|NEFT|RTGS)(?:\/[A-Z0-9]+)?[\/:#\s-]*([0-9A-Za-z]{8,22})",
            value,
            re.IGNORECASE,
        )
        if match:
            return match.group(1).upper()
    return None


def evaluate_transfer_evidence(deb: Dict[str, Any], cr: Dict[str, Any]) -> Tuple[bool, Decimal, str]:
    """
    Evaluates evidence between candidate debit and credit legs.
    Returns (is_match, confidence, reason).
    """
    d_ref = extract_transfer_reference(
        deb.get("original_narration", "") + " " + deb.get("normalized_narration", ""),
        deb.get("transaction_reference")
    )
    c_ref = extract_transfer_reference(
        cr.get("original_narration", "") + " " + cr.get("normalized_narration", ""),
        cr.get("transaction_reference")
    )

    # 1. Exact Reference Match (highest confidence)
    if d_ref and c_ref and d_ref == c_ref:
        return True, Decimal("0.9900"), f"Exact reference identifier match ({d_ref})"

    return False, Decimal("0.0000"), "Insufficient evidence: exact transfer reference match required"


def match_internal_transfers(
    transactions: List[Dict[str, Any]],
    user_account_ids: Optional[Set[str]] = None,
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

            # Only exact transaction references are strong enough for automatic pairing.
            is_match, confidence, reason = evaluate_transfer_evidence(deb, cr)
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
