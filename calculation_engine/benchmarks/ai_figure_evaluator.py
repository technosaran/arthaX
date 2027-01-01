"""
AI Assistant Figure-Verification Evaluation Harness.
Strictly verifies that monetary (INR), percentage, duration, and count claims emitted
by AI responses match authoritative deterministic Calculation Engine outputs using Decimal
arithmetic, explicit dimensional checks, and mandatory metric binding (rejecting arbitrary
cross-metric fallback matches and ungrounded figures).
"""

from __future__ import annotations

import re
from dataclasses import dataclass
from decimal import Decimal, InvalidOperation
from typing import Any, Dict, Literal, Optional, Tuple

Dimension = Literal["CURRENCY_INR", "PERCENT", "MONTHS", "COUNT"]

_MONEY_OR_PCT_RE = re.compile(
    r"(?P<sign>-)?\s*(?P<prefix>₹|INR\s*|Rs\.?\s*)?"
    r"(?P<num>\d{1,3}(?:,\d{2,3})+(?:\.\d+)?|\d+(?:\.\d+)?)"
    r"(?:\s*(?P<unit>%|(?:percent|cr|crore|crores|l|lac|lacs|lakh|lakhs|k|thousand|months?|mos?|yrs?|years?)\b))?",
    re.IGNORECASE,
)

_CLAUSE_SPLIT_RE = re.compile(r"(?:\.(?!\d)|[!?\n;])")

# Canonical metric aliases mapped to (metric_key, expected_dimension, aliases)
_METRIC_SPEC: Tuple[Tuple[str, Dimension, Tuple[str, ...]], ...] = (
    ("net_worth", "CURRENCY_INR", ("net worth", "networth", "total net worth")),
    ("total_assets", "CURRENCY_INR", ("total assets", "gross assets")),
    ("total_liabilities", "CURRENCY_INR", ("total liabilities", "liabilities", "total debt", "outstanding debt")),
    ("liquid_cash", "CURRENCY_INR", ("liquid cash", "cash balance", "bank balance", "starting balance", "total liquid accounts")),
    ("monthly_income", "CURRENCY_INR", ("monthly income", "total income")),
    ("monthly_expense", "CURRENCY_INR", ("monthly expense", "monthly spend", "monthly burn", "total expense")),
    ("monthly_emi", "CURRENCY_INR", ("monthly emi", "emi")),
    ("total_interest", "CURRENCY_INR", ("total interest", "interest payable")),
    ("projected_balance_30d", "CURRENCY_INR", ("30-day projected", "30 day projected", "30d projected balance")),
    ("projected_balance_60d", "CURRENCY_INR", ("60-day projected", "60 day projected", "60d projected balance")),
    ("projected_balance_90d", "CURRENCY_INR", ("90-day projected", "90 day projected", "90d projected balance")),
    ("new_regime_tax", "CURRENCY_INR", ("new regime tax", "new tax regime")),
    ("old_regime_tax", "CURRENCY_INR", ("old regime tax", "old tax regime")),
    ("tax_savings", "CURRENCY_INR", ("tax savings", "save in taxes", "tax saved")),
    ("effective_tax_rate", "PERCENT", ("effective tax rate", "effective rate")),
    ("savings_rate", "PERCENT", ("savings rate",)),
    ("runway_months", "MONTHS", ("cash runway", "runway")),
)

_METRIC_DIMENSIONS: Dict[str, Dimension] = {m: d for m, d, _ in _METRIC_SPEC}


@dataclass(frozen=True)
class ExtractedClaim:
    raw_text: str
    decimal_value: Decimal
    dimension: Dimension
    matched_metric: Optional[str]


def _extract_local_clause(text_lower: str, start_idx: int) -> str:
    """Returns up to 52 trailing chars bounded by the active sentence/clause."""
    window = text_lower[max(0, start_idx - 52) : start_idx]
    parts = _CLAUSE_SPLIT_RE.split(window)
    return parts[-1] if parts else window


def _parse_scaled_decimal_and_dim(
    raw_num: str,
    is_negative: bool,
    has_currency_prefix: bool,
    unit: Optional[str],
    matched_metric: Optional[str],
) -> Optional[Tuple[Decimal, Dimension]]:
    try:
        base_dec = Decimal(raw_num.replace(",", ""))
    except (InvalidOperation, ValueError):
        return None
    if is_negative:
        base_dec = -base_dec

    u = (unit or "").lower().strip()
    if u in ("%", "percent"):
        if has_currency_prefix:
            # Explicit contradiction inside token itself (e.g. "₹20%")
            return base_dec, "CURRENCY_INR"
        return base_dec, "PERCENT"
    if u in ("cr", "crore", "crores"):
        return base_dec * Decimal("10000000"), "CURRENCY_INR"
    if u in ("l", "lac", "lacs", "lakh", "lakhs"):
        return base_dec * Decimal("100000"), "CURRENCY_INR"
    if u in ("k", "thousand"):
        return base_dec * Decimal("1000"), "CURRENCY_INR"
    if u in ("month", "months", "mo", "mos"):
        return base_dec, "MONTHS"
    if u in ("yr", "yrs", "year", "years"):
        return base_dec * Decimal("12"), "MONTHS"

    if has_currency_prefix:
        return base_dec, "CURRENCY_INR"
    if matched_metric:
        return base_dec, _METRIC_DIMENSIONS.get(matched_metric, "COUNT")
    return None


def _decimals_match(
    claimed: Decimal,
    target: Decimal,
    abs_tolerance: Decimal,
    rel_tolerance: Decimal,
) -> bool:
    tol = max(abs_tolerance, abs(target) * rel_tolerance)
    return abs(claimed - target) <= tol


def extract_numeric_claims(ai_text: str) -> list[ExtractedClaim]:
    """
    Extracts dimension-tagged numeric claims (CURRENCY_INR, PERCENT, MONTHS) anchored
    to clause-local financial context or explicit currency/unit syntax.
    """
    claims: list[ExtractedClaim] = []
    text_lower = ai_text.lower()

    for m in _MONEY_OR_PCT_RE.finditer(ai_text):
        full = m.group(0).strip()
        has_currency_prefix = bool(m.group("prefix"))
        unit = m.group("unit")

        ctx_window = _extract_local_clause(text_lower, m.start())
        matched_metric: Optional[str] = None
        best_pos = -1
        best_len = -1
        for metric_key, _dim, aliases in _METRIC_SPEC:
            for alias in aliases:
                pos = ctx_window.rfind(alias)
                if pos < 0:
                    continue
                if pos > best_pos or (pos == best_pos and len(alias) > best_len):
                    best_pos = pos
                    best_len = len(alias)
                    matched_metric = metric_key

        parsed = _parse_scaled_decimal_and_dim(
            raw_num=m.group("num"),
            is_negative=bool(m.group("sign")),
            has_currency_prefix=has_currency_prefix,
            unit=unit,
            matched_metric=matched_metric,
        )
        if parsed is None:
            continue

        scaled_dec, dim = parsed
        claims.append(
            ExtractedClaim(
                raw_text=full,
                decimal_value=scaled_dec,
                dimension=dim,
                matched_metric=matched_metric,
            )
        )
    return claims


def evaluate_ai_response_figures(
    ai_text: str,
    authoritative_figures: Dict[str, Any],
    abs_tolerance: str | float | Decimal = "1.00",
    rel_tolerance: str | float | Decimal = "0.005",
    metric_dimensions: Optional[Dict[str, Dimension]] = None,
) -> Dict[str, Any]:
    """
    Verifies every financial claim in an AI response strictly against its bound
    authoritative metric and required dimension using exact Decimal arithmetic.
    Rejects unmapped claims, missing metric bindings, and dimensional mismatches
    (never falling back to matching across unrelated authoritative values).
    """
    abs_tol_dec = Decimal(str(abs_tolerance))
    rel_tol_dec = Decimal(str(rel_tolerance))
    dim_map: Dict[str, Dimension] = {**_METRIC_DIMENSIONS, **(metric_dimensions or {})}

    numeric_truth: Dict[str, Decimal] = {}
    for k, v in authoritative_figures.items():
        if v is None or isinstance(v, bool):
            continue
        try:
            numeric_truth[k] = Decimal(str(v))
        except (InvalidOperation, ValueError):
            continue

    claims = extract_numeric_claims(ai_text)
    verified: list[Dict[str, Any]] = []
    mismatched: list[Dict[str, Any]] = []
    ungrounded: list[Dict[str, Any]] = []

    for claim in claims:
        if not claim.matched_metric:
            ungrounded.append(
                {
                    "raw": claim.raw_text,
                    "reason": "missing_metric_mapping",
                    "dimension": claim.dimension,
                    "claimed": str(claim.decimal_value),
                }
            )
            continue

        if claim.matched_metric not in numeric_truth:
            ungrounded.append(
                {
                    "raw": claim.raw_text,
                    "reason": "missing_authoritative_metric",
                    "metric": claim.matched_metric,
                    "dimension": claim.dimension,
                    "claimed": str(claim.decimal_value),
                }
            )
            continue

        expected_dim = dim_map.get(claim.matched_metric, "CURRENCY_INR")
        if claim.dimension != expected_dim:
            mismatched.append(
                {
                    "raw": claim.raw_text,
                    "reason": "dimensional_mismatch",
                    "metric": claim.matched_metric,
                    "expected_dimension": expected_dim,
                    "claimed_dimension": claim.dimension,
                    "claimed": str(claim.decimal_value),
                    "expected": str(numeric_truth[claim.matched_metric]),
                }
            )
            continue

        expected_val = numeric_truth[claim.matched_metric]
        if _decimals_match(claim.decimal_value, expected_val, abs_tol_dec, rel_tol_dec):
            verified.append(
                {
                    "raw": claim.raw_text,
                    "metric": claim.matched_metric,
                    "dimension": claim.dimension,
                    "claimed": str(claim.decimal_value),
                    "expected": str(expected_val),
                }
            )
        else:
            mismatched.append(
                {
                    "raw": claim.raw_text,
                    "reason": "value_mismatch",
                    "metric": claim.matched_metric,
                    "dimension": claim.dimension,
                    "claimed": str(claim.decimal_value),
                    "expected": str(expected_val),
                }
            )

    total = len(claims)
    failures = len(mismatched) + len(ungrounded)
    precision = (len(verified) / total) if total > 0 else 1.0
    hallucination_rate = (failures / total) if total > 0 else 0.0

    return {
        "passed": failures == 0,
        "total_claims": total,
        "verified_claims": len(verified),
        "mismatched_claims": mismatched,
        "ungrounded_claims": ungrounded,
        "claim_precision": round(precision, 4),
        "hallucination_rate": round(hallucination_rate, 4),
    }
