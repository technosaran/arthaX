"""
AI Assistant Figure-Verification Evaluation Harness.
Checks that monetary, percentage, and key numeric claims emitted by AI responses
match authoritative deterministic outputs from ArthaX's Python calculation engines.
"""

from __future__ import annotations

import re
from dataclasses import dataclass
from typing import Any, Dict, List, Optional, Tuple

_MONEY_OR_PCT_RE = re.compile(
    r"(?P<sign>-)?\s*(?:₹|INR\s*|Rs\.?\s*)?"
    r"(?P<num>\d{1,3}(?:,\d{2,3})+(?:\.\d+)?|\d+(?:\.\d+)?)"
    r"(?:\s*(?P<unit>%|percent|cr|crore|crores|l|lac|lacs|lakh|lakhs|k|thousand))?\b",
    re.IGNORECASE,
)

# Metric aliases -> canonical authoritative keys
_METRIC_ALIASES: Tuple[Tuple[str, Tuple[str, ...]], ...] = (
    ("net_worth", ("net worth", "networth", "total net worth")),
    ("total_assets", ("total assets", "gross assets")),
    ("total_liabilities", ("total liabilities", "liabilities", "total debt", "outstanding debt")),
    ("liquid_cash", ("liquid cash", "cash balance", "bank balance", "starting balance")),
    ("monthly_income", ("monthly income", "total income")),
    ("monthly_expense", ("monthly expense", "monthly spend", "monthly burn", "total expense")),
    ("monthly_emi", ("monthly emi", "emi")),
    ("projected_balance_30d", ("30-day projected", "30 day projected", "30d projected balance")),
    ("projected_balance_60d", ("60-day projected", "60 day projected", "60d projected balance")),
    ("projected_balance_90d", ("90-day projected", "90 day projected", "90d projected balance")),
    ("new_regime_tax", ("new regime tax", "new tax regime")),
    ("old_regime_tax", ("old regime tax", "old tax regime")),
    ("tax_savings", ("tax savings", "save in taxes", "tax saved")),
    ("runway_months", ("runway", "months of runway")),
)


@dataclass
class ExtractedClaim:
    raw_text: str
    numeric_value: float
    is_percentage: bool
    is_currency: bool
    matched_metric: Optional[str]


def _scale_unit(raw_num: float, unit: Optional[str]) -> Tuple[float, bool]:
    if not unit:
        return raw_num, False
    u = unit.lower().strip()
    if u in ("%", "percent"):
        return raw_num, True
    if u in ("cr", "crore", "crores"):
        return raw_num * 10_000_000.0, False
    if u in ("l", "lac", "lacs", "lakh", "lakhs"):
        return raw_num * 100_000.0, False
    if u in ("k", "thousand"):
        return raw_num * 1_000.0, False
    return raw_num, False


_CLAUSE_SPLIT_RE = re.compile(r"(?:\.(?!\d)|[!?\n;])")


def _extract_local_clause(text_lower: str, start_idx: int) -> str:
    """Returns up to 48 trailing chars restricted to the active sentence/clause."""
    window = text_lower[max(0, start_idx - 48) : start_idx]
    parts = _CLAUSE_SPLIT_RE.split(window)
    return parts[-1] if parts else window


def _values_match(claimed: float, target: float, abs_tol: float, rel_tol: float) -> bool:
    tol = max(abs_tol, abs(target) * rel_tol)
    return abs(claimed - target) <= tol


def extract_numeric_claims(ai_text: str) -> List[ExtractedClaim]:
    """
    Extracts monetary amounts (₹/INR/Rs or with Indian scaling units) and percentages,
    plus figures anchored to known financial metric keywords in local context.
    """
    claims: List[ExtractedClaim] = []
    text_lower = ai_text.lower()

    for m in _MONEY_OR_PCT_RE.finditer(ai_text):
        full = m.group(0)
        has_currency_prefix = bool(re.search(r"(?:₹|INR|Rs\.?)", full, re.IGNORECASE))
        unit = m.group("unit")
        num_str = m.group("num").replace(",", "")
        try:
            base_val = float(num_str)
        except ValueError:
            continue
        if m.group("sign"):
            base_val = -base_val
        scaled_val, is_pct = _scale_unit(base_val, unit)

        # Restrict context matching to the active sentence/clause and bind to closest alias
        ctx_window = _extract_local_clause(text_lower, m.start())
        matched_metric: Optional[str] = None
        best_pos = -1
        best_len = -1
        for metric_key, aliases in _METRIC_ALIASES:
            for alias in aliases:
                pos = ctx_window.rfind(alias)
                if pos > best_pos or (pos == best_pos and len(alias) > best_len):
                    best_pos = pos
                    best_len = len(alias)
                    matched_metric = metric_key

        # Skip bare integers like "30 days", "2027", "80C" unless tagged by currency, %, scale, or metric context
        has_scale = bool(unit and not is_pct)
        if not (has_currency_prefix or is_pct or has_scale or matched_metric):
            continue

        claims.append(
            ExtractedClaim(
                raw_text=full.strip(),
                numeric_value=round(scaled_val, 4),
                is_percentage=is_pct,
                is_currency=has_currency_prefix or has_scale,
                matched_metric=matched_metric,
            )
        )
    return claims


def evaluate_ai_response_figures(
    ai_text: str,
    authoritative_figures: Dict[str, Any],
    abs_tolerance: float = 1.0,
    rel_tolerance: float = 0.005,
) -> Dict[str, Any]:
    """
    Evaluates an AI response against authoritative calculation_engine outputs.
    Every contextual metric claim must match its corresponding authoritative key, and every
    currency/percentage figure must reconcile against at least one authoritative figure.
    """
    numeric_truth: Dict[str, float] = {}
    for k, v in authoritative_figures.items():
        try:
            numeric_truth[k] = float(v)
        except (TypeError, ValueError):
            continue

    claims = extract_numeric_claims(ai_text)
    verified: List[Dict[str, Any]] = []
    mismatched: List[Dict[str, Any]] = []
    ungrounded: List[Dict[str, Any]] = []

    truth_values = list(numeric_truth.values())

    for claim in claims:
        if claim.matched_metric and claim.matched_metric in numeric_truth:
            expected = numeric_truth[claim.matched_metric]
            if _values_match(claim.numeric_value, expected, abs_tolerance, rel_tolerance):
                verified.append(
                    {
                        "raw": claim.raw_text,
                        "metric": claim.matched_metric,
                        "claimed": claim.numeric_value,
                        "expected": expected,
                    }
                )
            else:
                mismatched.append(
                    {
                        "raw": claim.raw_text,
                        "metric": claim.matched_metric,
                        "claimed": claim.numeric_value,
                        "expected": expected,
                    }
                )
            continue

        # Fallback: verify standalone ₹ / % value against any authoritative output value
        matched_any = any(
            _values_match(claim.numeric_value, tval, abs_tolerance, rel_tolerance)
            for tval in truth_values
        )
        if matched_any:
            verified.append({"raw": claim.raw_text, "metric": None, "claimed": claim.numeric_value})
        else:
            ungrounded.append({"raw": claim.raw_text, "metric": claim.matched_metric, "claimed": claim.numeric_value})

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
