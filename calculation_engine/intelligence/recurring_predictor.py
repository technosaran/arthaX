"""
Financial Calculation Engine - Cadence-Based Recurring Bill & Subscription Predictor
Detects recurring payments (subscriptions, utilities, rent, SIPs, EMIs) from historical
transaction dates and amounts using inter-arrival cadence regularity and amount stability.
"""

from __future__ import annotations

import math
import re
from collections import defaultdict
from datetime import date, timedelta
from typing import Any, Dict, List, Optional, Tuple

from ..core.validators import parse_iso_date, today_ist

_BOILERPLATE_RE = re.compile(
    r"\b(?:upi|imps|neft|rtgs|nach|ach|ecs|pos|ecom|dr|cr|wdl|tfr|dep|p2m|p2p|mandate|autopay)\b",
    re.IGNORECASE,
)
_LONG_NUM_RE = re.compile(r"\b\d{4,}\b")
_NON_WORD_RE = re.compile(r"[^a-z0-9\s]+")

_CADENCE_SPECS: List[Tuple[str, int, int, int, float]] = [
    # (name, min_days, max_days, tolerance_days, monthly_multiplier)
    ("WEEKLY", 5, 9, 2, 4.333),
    ("BIWEEKLY", 12, 17, 3, 2.167),
    ("MONTHLY", 25, 35, 5, 1.0),
    ("BIMONTHLY", 55, 68, 6, 0.5),
    ("QUARTERLY", 82, 98, 8, 1.0 / 3.0),
    ("SEMI_ANNUAL", 170, 195, 10, 1.0 / 6.0),
    ("ANNUAL", 350, 380, 12, 1.0 / 12.0),
]


def _normalize_merchant_key(raw_title: str) -> Tuple[str, str]:
    clean = str(raw_title or "").strip()
    clean = re.sub(r"^(?:money sent to|paid to|via)\s+", "", clean, flags=re.IGNORECASE).strip()
    low = clean.lower()
    low = _LONG_NUM_RE.sub(" ", low)
    low = _BOILERPLATE_RE.sub(" ", low)
    low = _NON_WORD_RE.sub(" ", low)
    tokens = [t for t in low.split() if len(t) >= 2]
    key = " ".join(tokens[:4])
    display = " ".join(clean.split())[:60] or key.title()
    return key, display


def _median(vals: List[float]) -> float:
    s = sorted(vals)
    n = len(s)
    mid = n // 2
    if n % 2 == 0:
        return (s[mid - 1] + s[mid]) / 2.0
    return s[mid]


def _match_cadence(median_gap: float) -> Optional[Tuple[str, int, float]]:
    for name, lo, hi, tol, factor in _CADENCE_SPECS:
        if lo <= median_gap <= hi:
            return name, tol, factor
    return None


def predict_recurring_subscriptions(
    transactions: List[Dict[str, Any]],
    reference_date: Optional[date] = None,
    horizon_days: int = 30,
) -> Dict[str, Any]:
    """
    Analyzes historical expense transactions to detect recurring subscriptions/bills
    and forecast upcoming obligations within `horizon_days`.
    """
    ref_date = reference_date or today_ist()
    horizon_days = max(1, min(int(horizon_days or 30), 365))
    horizon_end = ref_date + timedelta(days=horizon_days)

    clusters: Dict[str, List[Dict[str, Any]]] = defaultdict(list)

    for tx in transactions or []:
        tx_type = str(tx.get("transaction_type") or "").strip().lower()
        if bool(tx.get("is_transfer")) or tx.get("transfer_id") or tx_type in (
            "transfer",
            "transfer_out",
            "transfer_in",
            "internal_transfer",
            "self_transfer",
            "refund",
            "refund_payout",
            "reversal",
        ):
            continue

        try:
            amt = float(tx.get("amount", 0))
        except (TypeError, ValueError):
            continue
        if not math.isfinite(amt) or amt <= 0:
            continue

        parsed_d = parse_iso_date(tx.get("date") or tx.get("expense_date") or tx.get("transaction_date"))
        if not parsed_d:
            continue

        title_raw = str(tx.get("title") or tx.get("merchant_name") or tx.get("original_narration") or "").strip()
        key, display = _normalize_merchant_key(title_raw)
        if not key or len(key) < 3:
            continue

        clusters[key].append({
            "date": parsed_d,
            "amount": amt,
            "display": display,
            "category": str(tx.get("category") or "Other").strip(),
            "is_tracked": bool(tx.get("is_recurring") or tx.get("recurring_rule_id")),
            "id": str(tx.get("id") or ""),
        })

    detected: List[Dict[str, Any]] = []

    for key, rows in clusters.items():
        if len(rows) < 2:
            continue

        # Aggregate multiple entries on the exact same date if identical merchant
        by_date: Dict[date, List[Dict[str, Any]]] = defaultdict(list)
        for r in rows:
            by_date[r["date"]].append(r)

        sorted_dates = sorted(by_date.keys())
        if len(sorted_dates) < 2 or (sorted_dates[-1] - sorted_dates[0]).days < 5:
            continue

        gaps = [(sorted_dates[i] - sorted_dates[i - 1]).days for i in range(1, len(sorted_dates))]
        median_gap = _median([float(g) for g in gaps])
        cadence_info = _match_cadence(median_gap)
        if not cadence_info:
            continue

        cadence_name, tol_days, monthly_factor = cadence_info
        within_tol = sum(1 for g in gaps if abs(g - median_gap) <= tol_days)
        cadence_consistency = within_tol / len(gaps)
        if cadence_consistency < 0.60:
            continue

        amounts = [sum(item["amount"] for item in by_date[d]) for d in sorted_dates]
        mean_amt = sum(amounts) / len(amounts)
        std_amt = math.sqrt(sum((a - mean_amt) ** 2 for a in amounts) / len(amounts))
        amt_cv = (std_amt / mean_amt) if mean_amt > 0 else 1.0
        # Allow slightly looser variance (0.35) for utility/fuel bills, stricter for fixed SaaS
        if amt_cv > 0.35:
            continue

        typical_amt = round(_median(amounts), 2)
        monthly_equiv = round(typical_amt * monthly_factor, 2)
        is_tracked = any(r["is_tracked"] for r in rows)

        # Price Hike / Creep Detection comparing latest charge against prior median
        latest_amount = round(amounts[-1], 2)
        if len(amounts) >= 2:
            previous_median_amount = round(_median(amounts[:-1]), 2)
            price_change_pct = (
                round(((latest_amount - previous_median_amount) / previous_median_amount) * 100.0, 2)
                if previous_median_amount > 0
                else 0.0
            )
            is_price_hike = price_change_pct > 5.0
        else:
            previous_median_amount = latest_amount
            price_change_pct = 0.0
            is_price_hike = False

        step_days = max(1, int(round(median_gap)))
        last_seen = sorted_dates[-1]
        raw_next_due = last_seen + timedelta(days=step_days)
        grace_days = min(14, max(3, tol_days + 3, step_days // 3))

        if raw_next_due < ref_date and (ref_date - raw_next_due).days <= grace_days:
            # Within grace window: surface as overdue / missed expected charge
            next_due = raw_next_due
            is_overdue = True
            days_overdue = (ref_date - raw_next_due).days
        else:
            next_due = raw_next_due
            # Advance stale predictions if more than grace window old (up to 12 steps)
            steps = 0
            while next_due < ref_date - timedelta(days=3) and steps < 12:
                next_due += timedelta(days=step_days)
                steps += 1
            is_overdue = next_due < ref_date
            days_overdue = max(0, (ref_date - next_due).days) if is_overdue else 0

        # Confidence combines cadence regularity, amount stability, and occurrence count
        count_bonus = min(0.15, (len(sorted_dates) - 2) * 0.05)
        confidence = round(
            min(0.97, max(0.62, 0.55 + 0.22 * cadence_consistency + 0.15 * (1.0 - min(1.0, amt_cv / 0.35)) + count_bonus)),
            3,
        )

        latest_row = by_date[last_seen][-1]
        detected.append({
            "merchant_key": key,
            "title": latest_row["display"],
            "category": latest_row["category"],
            "cadence": cadence_name,
            "interval_days": step_days,
            "occurrences": len(sorted_dates),
            "typical_amount": typical_amt,
            "previous_median_amount": previous_median_amount,
            "latest_amount": latest_amount,
            "price_change_pct": price_change_pct,
            "is_price_hike": is_price_hike,
            "monthly_equivalent_burn": monthly_equiv,
            "amount_stability_cv": round(amt_cv, 3),
            "last_paid_date": last_seen.isoformat(),
            "next_expected_date": next_due.isoformat(),
            "is_overdue": is_overdue,
            "days_overdue": days_overdue,
            "due_within_horizon": ref_date <= next_due <= horizon_end,
            "is_already_tracked": is_tracked,
            "confidence": confidence,
        })

    detected.sort(key=lambda x: (not x["is_overdue"], not x["due_within_horizon"], x["next_expected_date"], -x["confidence"]))

    est_monthly_burn = round(sum(item["monthly_equivalent_burn"] for item in detected), 2)
    annualized_total = round(est_monthly_burn * 12.0, 2)
    upcoming_total = round(sum(item["typical_amount"] for item in detected if item["due_within_horizon"]), 2)
    untracked_count = sum(1 for item in detected if not item["is_already_tracked"])
    overdue_count = sum(1 for item in detected if item["is_overdue"])
    price_hikes_detected = sum(1 for item in detected if item["is_price_hike"])

    return {
        "reference_date": ref_date.isoformat(),
        "horizon_days": horizon_days,
        "subscriptions_detected": len(detected),
        "untracked_count": untracked_count,
        "overdue_count": overdue_count,
        "price_hikes_detected": price_hikes_detected,
        "estimated_monthly_recurring_burn": est_monthly_burn,
        "annualized_commitment_total": annualized_total,
        "upcoming_horizon_total": upcoming_total,
        "items": detected,
    }
