"""
Financial Calculation Engine - Indian Capital Gains Tax & Tax-Loss Harvesting Engine
Supports versioned statutory tax rules across Financial Years / Assessment Years:
- FY 2023-24 (AY 2024-25): Finance Act, 2023 (Pre-Budget 2024)
- FY 2024-25 (AY 2025-26): Union Budget 2024 (Finance (No. 2) Act, 2024)
- FY 2025-26 (AY 2026-27): Union Budget 2025 (Finance Act, 2025)
- FY 2026-27+ (AY 2027-28+): Income-tax Act, 2025 & Union Budget 2026
Also supports user-defined rule overrides for future budgets without code updates.
"""

import re
from datetime import datetime, date
from decimal import Decimal
from typing import List, Dict, Any, Optional, Tuple
from collections import defaultdict, deque

from ..core.precision import (
    to_decimal,
    quantize_currency,
    safe_percentage,
)
from ..core.exceptions import InvalidFinancialDataError
from ..core.validators import parse_iso_date, IST_TIMEZONE, now_ist
from ..core.base_calculator import BaseCalculator


OLD_REGIME_STANDARD = {
    "standard_deduction": Decimal("50000.00"),
    "rebate_87a_max_income": Decimal("500000.00"),
    "rebate_87a_max_amount": Decimal("12500.00"),
    "marginal_relief_87a": False,
    "slabs": [
        (Decimal("250000.00"), Decimal("0.00")),
        (Decimal("500000.00"), Decimal("0.05")),
        (Decimal("1000000.00"), Decimal("0.20")),
        (None, Decimal("0.30")),
    ],
}

BUDGET_2025_NEW_REGIME = {
    "standard_deduction": Decimal("75000.00"),
    "rebate_87a_max_income": Decimal("1200000.00"),
    "rebate_87a_max_amount": Decimal("60000.00"),
    "marginal_relief_87a": True,
    "slabs": [
        (Decimal("400000.00"), Decimal("0.00")),
        (Decimal("800000.00"), Decimal("0.05")),
        (Decimal("1200000.00"), Decimal("0.10")),
        (Decimal("1600000.00"), Decimal("0.15")),
        (Decimal("2000000.00"), Decimal("0.20")),
        (Decimal("2400000.00"), Decimal("0.25")),
        (None, Decimal("0.30")),
    ],
}

# Explicit rule table for Tax Year 2026-27 (AY 2027-28) under Income-tax Act, 2025
# & Union Budget 2026 (Sec 202 new regime slabs; decoupled from BUDGET_2025_NEW_REGIME).
BUDGET_2026_NEW_REGIME = {
    "standard_deduction": Decimal("75000.00"),
    "rebate_87a_max_income": Decimal("1200000.00"),
    "rebate_87a_max_amount": Decimal("60000.00"),
    "marginal_relief_87a": True,
    "slabs": [
        (Decimal("400000.00"), Decimal("0.00")),
        (Decimal("800000.00"), Decimal("0.05")),
        (Decimal("1200000.00"), Decimal("0.10")),
        (Decimal("1600000.00"), Decimal("0.15")),
        (Decimal("2000000.00"), Decimal("0.20")),
        (Decimal("2400000.00"), Decimal("0.25")),
        (None, Decimal("0.30")),
    ],
}

_CRYPTO_VDA_DEFAULT = {
    "flat_rate": Decimal("0.30"),
    "cess_rate": Decimal("0.04"),
    "effective_rate": Decimal("0.312"),
    "allow_loss_setoff": False,
}

_POST_2024_CAP_GAINS = {
    "equity": {
        "holding_threshold_days": 365,
        "stcg_rate": Decimal("0.20"),
        "ltcg_rate": Decimal("0.125"),
        "ltcg_exemption_limit": Decimal("125000.00"),
    },
    "debt_mutual_funds": {"tax_treatment": "SLAB_RATE"},
    "bullion": {
        "holding_threshold_days": 730,
        "stcg_rate": "SLAB_RATE",
        "ltcg_rate": Decimal("0.125"),
    },
    "bonds_listed": {
        "holding_threshold_days": 365,
        "stcg_rate": "SLAB_RATE",
        "ltcg_rate": Decimal("0.125"),
    },
    "crypto_vda": _CRYPTO_VDA_DEFAULT,
    "fno_derivatives": {"tax_treatment": "SLAB_RATE"},
}

def _clone_rules(rules: Dict[str, Any]) -> Dict[str, Any]:
    """Fast structural clone avoiding expensive copy.deepcopy over immutable Decimals/tuples."""
    return {
        **rules,
        "equity": dict(rules["equity"]),
        "debt_mutual_funds": dict(rules["debt_mutual_funds"]),
        "bullion": dict(rules["bullion"]),
        "bonds_listed": dict(rules["bonds_listed"]),
        "crypto_vda": dict(rules["crypto_vda"]),
        "fno_derivatives": dict(rules["fno_derivatives"]),
        "new_regime": {**rules["new_regime"], "slabs": list(rules["new_regime"]["slabs"])},
        "old_regime": {**rules["old_regime"], "slabs": list(rules["old_regime"]["slabs"])},
    }

# Retained for backward compatibility with existing callers/tests
BUDGET_2024_TAX_RULES = _clone_rules({
    **_POST_2024_CAP_GAINS,
    "version": "Union Budget 2024 (Finance (No. 2) Act, 2024)",
    "statute_reference": "Income-tax Act, 1961 (post 23 Jul 2024 reform)",
    "effective_date": "2024-07-23",
    "new_regime": {
        "standard_deduction": Decimal("75000.00"),
        "rebate_87a_max_income": Decimal("700000.00"),
        "rebate_87a_max_amount": Decimal("25000.00"),
        "marginal_relief_87a": True,
        "slabs": [
            (Decimal("300000.00"), Decimal("0.00")),
            (Decimal("700000.00"), Decimal("0.05")),
            (Decimal("1000000.00"), Decimal("0.10")),
            (Decimal("1200000.00"), Decimal("0.15")),
            (Decimal("1500000.00"), Decimal("0.20")),
            (None, Decimal("0.30")),
        ],
    },
    "old_regime": OLD_REGIME_STANDARD,
})

TAX_RULES_BY_AY: Dict[str, Dict[str, Any]] = {
    "2024-2025": {
        "assessment_year": "2024-2025",
        "financial_year": "2023-2024",
        "version": "Finance Act, 2023 (Pre-Budget 2024)",
        "statute_reference": "Income-tax Act, 1961 (FY 2023-24)",
        "effective_date": "2023-04-01",
        "equity": {
            "holding_threshold_days": 365,
            "stcg_rate": Decimal("0.15"),
            "ltcg_rate": Decimal("0.10"),
            "ltcg_exemption_limit": Decimal("100000.00"),
        },
        "debt_mutual_funds": {"tax_treatment": "SLAB_RATE"},
        "bullion": {"holding_threshold_days": 1095, "stcg_rate": "SLAB_RATE", "ltcg_rate": Decimal("0.20")},
        "bonds_listed": {"holding_threshold_days": 365, "stcg_rate": "SLAB_RATE", "ltcg_rate": Decimal("0.10")},
        "crypto_vda": _CRYPTO_VDA_DEFAULT,
        "fno_derivatives": {"tax_treatment": "SLAB_RATE"},
        "new_regime": {
            "standard_deduction": Decimal("50000.00"),
            "rebate_87a_max_income": Decimal("700000.00"),
            "rebate_87a_max_amount": Decimal("25000.00"),
            "marginal_relief_87a": True,
            "slabs": [
                (Decimal("300000.00"), Decimal("0.00")),
                (Decimal("600000.00"), Decimal("0.05")),
                (Decimal("900000.00"), Decimal("0.10")),
                (Decimal("1200000.00"), Decimal("0.15")),
                (Decimal("1500000.00"), Decimal("0.20")),
                (None, Decimal("0.30")),
            ],
        },
        "old_regime": OLD_REGIME_STANDARD,
    },
    "2025-2026": {
        **BUDGET_2024_TAX_RULES,
        "assessment_year": "2025-2026",
        "financial_year": "2024-2025",
    },
    "2026-2027": {
        **BUDGET_2024_TAX_RULES,
        "assessment_year": "2026-2027",
        "financial_year": "2025-2026",
        "version": "Union Budget 2025 (Finance Act, 2025)",
        "statute_reference": "Income-tax Act, 1961 (Sec 115BAC & Sec 87A ₹12L Rebate)",
        "effective_date": "2025-04-01",
        "new_regime": BUDGET_2025_NEW_REGIME,
    },
    "2027-2028": {
        **BUDGET_2024_TAX_RULES,
        "assessment_year": "2027-2028",
        "financial_year": "2026-2027",
        "version": "Income-tax Act, 2025 & Union Budget 2026",
        "statute_reference": "Income-tax Act, 2025 (effective 1 Apr 2026)",
        "effective_date": "2026-04-01",
        "new_regime": BUDGET_2026_NEW_REGIME,
    },
}

LATEST_STATUTORY_AY = "2027-2028"
_AY_RE_SHORT = re.compile(r"^(\d{4})-(\d{2})$")
_AY_RE_FULL = re.compile(r"^(\d{4})-(\d{4})$")
_AY_PREFIX = re.compile(r"^(AY|FY)\s*", flags=re.IGNORECASE)


def get_current_indian_ay(now: Optional[datetime] = None) -> str:
    """Returns current Indian Assessment Year under April-March fiscal cycle (Asia/Kolkata)."""
    if now is None:
        ref = now_ist()
    elif now.tzinfo is not None:
        ref = now.astimezone(IST_TIMEZONE)
    else:
        ref = now
    fy_start = ref.year if ref.month >= 4 else ref.year - 1
    ay_start = fy_start + 1
    return f"{ay_start}-{ay_start + 1}"


def normalize_assessment_year(raw: Optional[str] = None) -> str:
    """
    Normalizes AY strings like '2026-27' or 'AY 2026-2027' to 'YYYY-YYYY'.
    Raises ValueError on malformed or non-consecutive assessment years instead of silently substituting.
    """
    if raw is None or str(raw).strip() == "":
        return get_current_indian_ay()
    cleaned = _AY_PREFIX.sub("", str(raw).strip())
    if m := _AY_RE_SHORT.match(cleaned):
        start = int(m.group(1))
        end_short = int(m.group(2))
        if not (2000 <= start <= 2100) or ((start + 1) % 100) != end_short:
            raise ValueError(
                f"Invalid assessment year {raw!r}: end year suffix must follow start year (e.g. '2026-27')."
            )
        return f"{start}-{start + 1}"
    if m := _AY_RE_FULL.match(cleaned):
        start = int(m.group(1))
        end = int(m.group(2))
        if not (2000 <= start <= 2100) or end != start + 1:
            raise ValueError(
                f"Invalid assessment year {raw!r}: expected consecutive years (e.g. '2026-2027')."
            )
        return f"{start}-{end}"
    raise ValueError(
        f"Unsupported assessment year format: {raw!r}. Expected 'YYYY-YY' or 'YYYY-YYYY'."
    )


def get_fiscal_year_date_range(assessment_year: str) -> Tuple[str, str, str]:
    """Returns (financial_year, start_date, end_date) for an Assessment Year."""
    ay_start = int(normalize_assessment_year(assessment_year)[:4])
    fy_start = ay_start - 1
    return f"{fy_start}-{ay_start}", f"{fy_start}-04-01", f"{ay_start}-03-31"


def _normalize_slabs(raw_slabs: Any) -> Optional[List[Tuple[Optional[Decimal], Decimal]]]:
    if not isinstance(raw_slabs, list) or not raw_slabs:
        raise ValueError("Tax slab overrides must be a non-empty list.")
    parsed: List[Tuple[Optional[Decimal], Decimal]] = []
    for item in raw_slabs:
        if isinstance(item, (list, tuple)) and len(item) >= 2:
            up_to, rate = item[0], item[1]
        elif isinstance(item, dict):
            up_to = item.get("upTo", item.get("up_to"))
            rate = item.get("rate")
        else:
            raise ValueError("Each tax slab override must contain a threshold and rate.")
        if isinstance(item, dict) and "rate" not in item:
            raise ValueError("Each tax slab override must contain a rate.")
        parsed.append(
            (None if up_to is None else _tax_rule_decimal(up_to, "slab threshold"),
             _tax_rule_decimal(rate, "slab rate"))
        )
    return parsed


def _tax_rule_decimal(value: Any, label: str) -> Decimal:
    try:
        return to_decimal(value)
    except InvalidFinancialDataError as exc:
        raise ValueError(f"Invalid {label}: {exc.message}") from exc


def _apply_mapped_overrides(
    target: Dict[str, Any],
    override: Any,
    spec: List[Tuple[str, str, str, Any]],
) -> None:
    if not isinstance(override, dict):
        return
    for dest_key, camel_key, snake_key, caster in spec:
        source_key = camel_key if camel_key in override else snake_key if snake_key in override else None
        if source_key is None:
            continue
        raw_value = override[source_key]
        if caster is to_decimal:
            target[dest_key] = _tax_rule_decimal(raw_value, dest_key)
        elif caster is int:
            if isinstance(raw_value, bool):
                raise ValueError(f"Tax rule {dest_key} must be a non-negative integer.")
            target[dest_key] = int(raw_value)
        elif caster is bool:
            if not isinstance(raw_value, bool):
                raise ValueError(f"Tax rule {dest_key} must be a boolean.")
            target[dest_key] = raw_value
        else:
            target[dest_key] = caster(raw_value)


_REGIME_FIELD_SPEC = [
    ("standard_deduction", "standardDeduction", "standard_deduction", to_decimal),
    ("rebate_87a_max_income", "rebate87aMaxIncome", "rebate_87a_max_income", to_decimal),
    ("rebate_87a_max_amount", "rebate87aMaxAmount", "rebate_87a_max_amount", to_decimal),
    ("marginal_relief_87a", "marginalRelief87a", "marginal_relief_87a", bool),
]
_EQUITY_FIELD_SPEC = [
    ("holding_threshold_days", "ltcgThresholdDays", "holding_threshold_days", int),
    ("stcg_rate", "stcgRate", "stcg_rate", to_decimal),
    ("ltcg_rate", "ltcgRate", "ltcg_rate", to_decimal),
    ("ltcg_exemption_limit", "ltcgExemptionLimit", "ltcg_exemption_limit", to_decimal),
]
_LTCG_ASSET_FIELD_SPEC = [
    ("holding_threshold_days", "ltcgThresholdDays", "holding_threshold_days", int),
    ("ltcg_rate", "ltcgRate", "ltcg_rate", to_decimal),
]
_CRYPTO_FIELD_SPEC = [
    ("flat_rate", "flatRate", "flat_rate", to_decimal),
    ("cess_rate", "cessRate", "cess_rate", to_decimal),
    ("allow_loss_setoff", "allowLossSetoff", "allow_loss_setoff", bool),
]


def _apply_regime_override(base: Dict[str, Any], override: Any) -> None:
    if not isinstance(override, dict):
        return
    _apply_mapped_overrides(base, override, _REGIME_FIELD_SPEC)
    if "slabs" in override:
        base["slabs"] = _normalize_slabs(override["slabs"])


def _validate_resolved_tax_rules(rules: Dict[str, Any]) -> None:
    def require_nonnegative(value: Any, label: str) -> None:
        amount = _tax_rule_decimal(value, label)
        if amount < Decimal("0"):
            raise ValueError(f"Tax rule {label} cannot be negative.")

    def require_rate(value: Any, label: str, allow_slab_rate: bool = False) -> None:
        if allow_slab_rate and value == "SLAB_RATE":
            return
        rate = _tax_rule_decimal(value, label)
        if rate < Decimal("0") or rate > Decimal("1"):
            raise ValueError(f"Tax rate {label} must be between 0 and 1.")

    for asset_key in ("equity", "bullion", "bonds_listed"):
        asset_rules = rules[asset_key]
        days = asset_rules.get("holding_threshold_days")
        if isinstance(days, bool) or not isinstance(days, int) or days < 0:
            raise ValueError(f"Tax rule {asset_key}.holding_threshold_days must be a non-negative integer.")
        require_rate(asset_rules.get("stcg_rate"), f"{asset_key}.stcg_rate", allow_slab_rate=True)
        require_rate(asset_rules.get("ltcg_rate"), f"{asset_key}.ltcg_rate")
        if "ltcg_exemption_limit" in asset_rules:
            require_nonnegative(asset_rules["ltcg_exemption_limit"], f"{asset_key}.ltcg_exemption_limit")

    crypto_rules = rules["crypto_vda"]
    for key in ("flat_rate", "cess_rate", "effective_rate"):
        require_rate(crypto_rules.get(key), f"crypto_vda.{key}")

    for regime_key in ("new_regime", "old_regime"):
        regime = rules[regime_key]
        for key in ("standard_deduction", "rebate_87a_max_income", "rebate_87a_max_amount"):
            require_nonnegative(regime.get(key), f"{regime_key}.{key}")

        slabs = regime.get("slabs")
        if not isinstance(slabs, list) or not slabs or slabs[-1][0] is not None:
            raise ValueError(f"Tax rule {regime_key}.slabs must end with an unlimited final slab.")
        previous_threshold: Optional[Decimal] = None
        for index, (threshold, rate) in enumerate(slabs):
            if threshold is None:
                if index != len(slabs) - 1:
                    raise ValueError(f"Tax rule {regime_key}.slabs may only have an unlimited final slab.")
            else:
                bound = _tax_rule_decimal(threshold, f"{regime_key}.slabs[{index}].threshold")
                if bound < Decimal("0") or (
                    previous_threshold is not None and bound <= previous_threshold
                ):
                    raise ValueError(f"Tax rule {regime_key}.slabs thresholds must be non-negative and increasing.")
                previous_threshold = bound
            require_rate(rate, f"{regime_key}.slabs[{index}].rate")


def resolve_tax_rules(
    assessment_year: Optional[str] = None,
    custom_rules: Optional[Dict[str, Any]] = None,
) -> Dict[str, Any]:
    """Resolves statutory tax preset for the given Assessment Year and merges optional overrides."""
    norm_ay = normalize_assessment_year(assessment_year)
    fy_str, fy_start, fy_end = get_fiscal_year_date_range(norm_ay)

    if norm_ay in TAX_RULES_BY_AY:
        resolved = _clone_rules(TAX_RULES_BY_AY[norm_ay])
        is_projected = False
    else:
        template_key = "2024-2025" if int(norm_ay[:4]) < 2024 else LATEST_STATUTORY_AY
        resolved = _clone_rules(TAX_RULES_BY_AY[template_key])
        resolved["assessment_year"] = norm_ay
        resolved["financial_year"] = fy_str
        resolved["effective_date"] = fy_start
        resolved["version"] = f"{resolved['version']} (Auto-carried forward — editable)"
        is_projected = True

    resolved.update({"fy_start": fy_start, "fy_end": fy_end, "is_projected": is_projected})

    has_override = isinstance(custom_rules, dict) and len(custom_rules) > 0
    if has_override:
        assert custom_rules is not None
        _apply_mapped_overrides(resolved["equity"], custom_rules.get("equity"), _EQUITY_FIELD_SPEC)
        _apply_mapped_overrides(resolved["bullion"], custom_rules.get("bullion"), _LTCG_ASSET_FIELD_SPEC)
        _apply_mapped_overrides(
            resolved["bonds_listed"],
            custom_rules.get("bondsListed") or custom_rules.get("bonds_listed"),
            _LTCG_ASSET_FIELD_SPEC,
        )
        crypto_ov = custom_rules.get("cryptoVda") or custom_rules.get("crypto_vda")
        if isinstance(crypto_ov, dict):
            _apply_mapped_overrides(resolved["crypto_vda"], crypto_ov, _CRYPTO_FIELD_SPEC)
            if "effectiveRate" in crypto_ov or "effective_rate" in crypto_ov:
                resolved["crypto_vda"]["effective_rate"] = to_decimal(
                    crypto_ov.get("effectiveRate", crypto_ov.get("effective_rate"))
                )
            elif any(k in crypto_ov for k in ("flatRate", "flat_rate", "cessRate", "cess_rate")):
                resolved["crypto_vda"]["effective_rate"] = (
                    resolved["crypto_vda"]["flat_rate"] * (Decimal("1.00") + resolved["crypto_vda"]["cess_rate"])
                )

        _apply_regime_override(resolved["new_regime"], custom_rules.get("newRegime") or custom_rules.get("new_regime"))
        _apply_regime_override(resolved["old_regime"], custom_rules.get("oldRegime") or custom_rules.get("old_regime"))

        custom_ver = custom_rules.get("rulesVersion") or custom_rules.get("version")
        resolved["version"] = str(custom_ver).strip() if custom_ver else f"{resolved['version']} + Custom Rules"

    _validate_resolved_tax_rules(resolved)
    resolved["is_customized"] = has_override
    return resolved


def build_disclaimer(rules: Dict[str, Any]) -> str:
    return (
        f"Estimated Indian capital gains tax analysis for FY {rules['financial_year']} "
        f"(AY {rules['assessment_year']}) using {rules['version']}. "
        "Calculations are simulated for personal portfolio planning and tax-loss harvesting only. "
        "They do not constitute certified tax filings under the Income Tax Department. "
        "Please consult a certified Chartered Accountant or tax advisor before filing ITR."
    )


DISCLAIMER_TEXT = build_disclaimer(TAX_RULES_BY_AY[LATEST_STATUTORY_AY])


SEC_50AA_EFFECTIVE = date(2023, 4, 1)
FA2_2024_EFFECTIVE = date(2024, 7, 23)
SEC_50AA_AMEND_EFFECTIVE = date(2025, 4, 1)
_PLACEHOLDER_REFS = {"", "unknown", "n/a", "na", "none", "null", "undefined", "-", "0", "000000"}
_UNTRUSTED_VERIFIERS = {"user", "client", "self", "manual", "browser"}
_AMFI_CODE_RE = re.compile(r"^\d{5,7}$")


def _evaluate_mf_provenance(item: Dict[str, Any], eval_date: date) -> Tuple[bool, str, str]:
    """
    Validates AMFI/RTA provenance when mutual-fund or ETF classification metadata is supplied.
    Rejects client self-attestation, generic ETF classifications, invalid AMFI codes, and stale timestamps.
    Returns (is_verified, metadata_status, reason).
    """
    verified_by = str(item.get("verified_by") or "").strip().lower()
    if (
        item.get("server_verified") is False
        or item.get("is_user_declared") is True
        or (verified_by and verified_by in _UNTRUSTED_VERIFIERS)
    ):
        return False, "USER_DECLARED", "USER_DECLARED_METADATA_REQUIRES_VERIFICATION"

    raw_src = str(item.get("classification_source") or "").strip().upper()
    if not raw_src:
        # Generic 'mutual_fund', 'etf', or 'unknown_mf' without any verified source must be reviewed
        return False, "UNVERIFIED", "UNVERIFIED_SOURCE_METADATA_REVIEW_REQUIRED"
    if raw_src == "USER_DECLARED":
        return False, "USER_DECLARED", "USER_DECLARED_METADATA_REQUIRES_VERIFICATION"
    if raw_src not in ("AMFI_VERIFIED", "RTA_VERIFIED"):
        return False, "UNVERIFIED", "UNVERIFIED_SOURCE_METADATA_REVIEW_REQUIRED"

    asset_str = str(item.get("asset_class") or "").strip().lower()
    if asset_str in ("etf", "mutual_fund", "unknown", "unknown_mf", "other", "misc"):
        return False, "UNVERIFIED", "GENERIC_OR_UNKNOWN_INSTRUMENT_CATEGORY_REVIEW_REQUIRED"

    src_ref = str(item.get("source_reference") or (item.get("amfi_code") if raw_src == "AMFI_VERIFIED" else "") or "").strip()
    if src_ref.lower() in _PLACEHOLDER_REFS:
        return False, "UNVERIFIED", "MISSING_SOURCE_REFERENCE_REVIEW_REQUIRED"
    if raw_src == "AMFI_VERIFIED" and not _AMFI_CODE_RE.fullmatch(src_ref):
        return False, "UNVERIFIED", "INVALID_AMFI_SCHEME_CODE_REVIEW_REQUIRED"

    cls_dt = parse_iso_date(item.get("classification_date"))
    if cls_dt is None:
        return False, "UNVERIFIED", "MISSING_CLASSIFICATION_DATE_REVIEW_REQUIRED"
    age_days = (eval_date - cls_dt).days
    if age_days > 365:
        return False, "STALE", "STALE_FUND_METADATA_REQUIRES_REFRESH"
    if age_days < -1:
        return False, "UNVERIFIED", "INVALID_CLASSIFICATION_DATE_REVIEW_REQUIRED"
    return True, "VERIFIED", "VERIFIED"


def _resolve_date_aware_holding(
    asset: str,
    buy_dt: Optional[date],
    eval_dt: date,
    holding_days: Optional[int],
    eq_threshold: int,
    bul_threshold: int,
    bond_threshold: int,
    equity_allocation_pct: Optional[float] = None,
) -> Dict[str, Any]:
    """
    Date-aware Indian ITA capital gains classification (IN-ITA-FA2-2024-v2).
    Never overrides validated acquisition/disposal dates with arbitrary client holding_days.
    """
    is_post_fa24 = eval_dt >= FA2_2024_EFFECTIVE
    is_post_50aa_amend = eval_dt >= SEC_50AA_AMEND_EFFECTIVE

    resolved_days: Optional[int] = None
    if buy_dt is not None:
        if eval_dt < buy_dt:
            return {
                "status": "UNVERIFIED",
                "rule": "CHRONOLOGICAL_DATE_INVERSION_REVIEW_REQUIRED",
                "threshold": None,
            }
        date_derived_days = (eval_dt - buy_dt).days
        if holding_days is not None and abs(int(holding_days) - date_derived_days) > 1:
            return {
                "status": "UNVERIFIED",
                "rule": "HOLDING_PERIOD_CONFLICT_REVIEW_REQUIRED",
                "threshold": None,
            }
        resolved_days = date_derived_days
    elif holding_days is not None:
        if int(holding_days) < 0:
            return {
                "status": "UNVERIFIED",
                "rule": "INVALID_HOLDING_DAYS_REVIEW_REQUIRED",
                "threshold": None,
            }
        resolved_days = int(holding_days)

    if asset in ("equity", "stock", "equity_mf", "equity_etf") or (
        asset == "hybrid_mf" and equity_allocation_pct is not None and equity_allocation_pct >= 65
    ):
        if resolved_days is None:
            return {"status": "UNVERIFIED", "rule": "ITA_SEC_111A_112A_HOLDING_REQUIRED", "threshold": eq_threshold}
        lt = resolved_days >= eq_threshold
        return {
            "status": "EQUITY_LTCG" if lt else "EQUITY_STCG",
            "is_long_term": lt,
            "threshold": eq_threshold,
            "rule": "ITA_SEC_112A_EQUITY" if lt else "ITA_SEC_111A_EQUITY",
        }

    if asset == "unlisted_equity":
        if resolved_days is None:
            return {"status": "UNVERIFIED", "rule": "ITA_UNLISTED_24M_HOLDING_REQUIRED", "threshold": 730}
        lt = resolved_days >= 730
        return {
            "status": ("NON_EQUITY_LTCG_12_5" if is_post_fa24 else "NON_EQUITY_LTCG_INDEXED_20") if lt else "SLAB_RATE",
            "is_long_term": lt,
            "threshold": 730,
            "rule": "ITA_SEC_112_UNLISTED_24M" if lt else "ITA_STCG_SLAB_RATE",
        }

    if asset in ("gold_etf", "silver_etf"):
        metal_tag = "SILVER_ETF" if asset == "silver_etf" else "GOLD_ETF"
        if not is_post_50aa_amend:
            if buy_dt is None:
                return {"status": "UNVERIFIED", "rule": "ITA_SEC_50AA_ACQUISITION_DATE_REQUIRED", "threshold": None}
            if buy_dt >= SEC_50AA_EFFECTIVE:
                return {"status": "SLAB_RATE", "is_long_term": False, "threshold": None, "rule": f"ITA_SEC_50AA_{metal_tag}_PRE_2025_SLAB_RATE"}
        threshold = 365 if is_post_fa24 else 1095
        if resolved_days is None:
            return {"status": "UNVERIFIED", "rule": f"ITA_{metal_tag}_HOLDING_REQUIRED", "threshold": threshold}
        lt = resolved_days >= threshold
        return {
            "status": ("NON_EQUITY_LTCG_12_5" if is_post_fa24 else "NON_EQUITY_LTCG_INDEXED_20") if lt else "SLAB_RATE",
            "is_long_term": lt,
            "threshold": threshold,
            "rule": f"ITA_FA2_2024_LISTED_{metal_tag}_12M" if lt else "ITA_STCG_SLAB_RATE",
        }

    if asset == "commodity_etf":
        if not is_post_50aa_amend:
            if buy_dt is None:
                return {"status": "UNVERIFIED", "rule": "ITA_SEC_50AA_ACQUISITION_DATE_REQUIRED", "threshold": None}
            if buy_dt >= SEC_50AA_EFFECTIVE:
                return {"status": "SLAB_RATE", "is_long_term": False, "threshold": None, "rule": "ITA_SEC_50AA_COMMODITY_ETF_PRE_2025_SLAB_RATE"}
        threshold = 730 if is_post_fa24 else 1095
        if resolved_days is None:
            return {"status": "UNVERIFIED", "rule": "ITA_COMMODITY_ETF_HOLDING_REQUIRED", "threshold": threshold}
        lt = resolved_days >= threshold
        return {
            "status": ("NON_EQUITY_LTCG_12_5" if is_post_fa24 else "NON_EQUITY_LTCG_INDEXED_20") if lt else "SLAB_RATE",
            "is_long_term": lt,
            "threshold": threshold,
            "rule": "ITA_FA2_2024_COMMODITY_ETF_24M_12_5PCT" if lt else "ITA_STCG_SLAB_RATE",
        }

    if asset == "hybrid_mf":
        if equity_allocation_pct is None:
            return {"status": "UNVERIFIED", "rule": "HYBRID_EQUITY_ALLOCATION_UNVERIFIED_REVIEW_REQUIRED", "threshold": None}
        if 35 <= equity_allocation_pct < 65:
            threshold = 730 if is_post_fa24 else 1095
            if resolved_days is None:
                return {"status": "UNVERIFIED", "rule": "ITA_HYBRID_24M_HOLDING_REQUIRED", "threshold": threshold}
            lt = resolved_days >= threshold
            return {
                "status": ("NON_EQUITY_LTCG_12_5" if is_post_fa24 else "NON_EQUITY_LTCG_INDEXED_20") if lt else "SLAB_RATE",
                "is_long_term": lt,
                "threshold": threshold,
                "rule": "ITA_FA2_2024_BALANCED_HYBRID_24M" if lt else "ITA_STCG_SLAB_RATE",
            }
        # < 35% equity falls into Section 50AA below

    if asset in ("debt_fund", "debt_mf", "specified_mutual_fund", "debt", "intl_mf", "hybrid_mf"):
        if buy_dt is None:
            return {"status": "UNVERIFIED", "rule": "ITA_SEC_50AA_ACQUISITION_DATE_REQUIRED", "threshold": None}
        if buy_dt >= SEC_50AA_EFFECTIVE:
            if asset == "intl_mf" and is_post_50aa_amend:
                if resolved_days is None:
                    return {"status": "UNVERIFIED", "rule": "ITA_INTL_MF_24M_HOLDING_REQUIRED", "threshold": 730}
                lt = resolved_days >= 730
                return {
                    "status": "NON_EQUITY_LTCG_12_5" if lt else "SLAB_RATE",
                    "is_long_term": lt,
                    "threshold": 730,
                    "rule": "ITA_FA2_2024_INTL_MF_POST_2025_24M_12_5PCT" if lt else "ITA_STCG_SLAB_RATE",
                }
            return {"status": "SLAB_RATE", "is_long_term": False, "threshold": None, "rule": "ITA_SEC_50AA_SPECIFIED_MF_SLAB_RATE"}

        gf_threshold = 730 if is_post_fa24 else 1095
        if resolved_days is None:
            return {"status": "UNVERIFIED", "rule": "ITA_PRE_50AA_HOLDING_REQUIRED", "threshold": gf_threshold}
        lt = resolved_days >= gf_threshold
        return {
            "status": ("NON_EQUITY_LTCG_12_5" if is_post_fa24 else "NON_EQUITY_LTCG_INDEXED_20") if lt else "SLAB_RATE",
            "is_long_term": lt,
            "threshold": gf_threshold,
            "rule": "ITA_PRE_50AA_FA2_24M_12_5PCT" if (lt and is_post_fa24) else ("ITA_PRE_50AA_36M_INDEXED_20PCT" if lt else "ITA_STCG_SLAB_RATE"),
        }

    if asset in ("bond", "bonds", "bonds_listed"):
        if resolved_days is None:
            return {"status": "UNVERIFIED", "rule": "ITA_BOND_HOLDING_REQUIRED", "threshold": bond_threshold}
        lt = resolved_days >= bond_threshold
        return {
            "status": "BOND_LTCG" if lt else "BOND_STCG",
            "is_long_term": lt,
            "threshold": bond_threshold,
            "rule": "ITA_BOND_LTCG" if lt else "ITA_STCG_SLAB_RATE",
        }

    if asset in ("bullion", "gold", "silver"):
        if resolved_days is None:
            return {"status": "UNVERIFIED", "rule": "ITA_BULLION_HOLDING_REQUIRED", "threshold": bul_threshold}
        lt = resolved_days >= bul_threshold
        return {
            "status": "BULLION_LTCG" if lt else "BULLION_STCG",
            "is_long_term": lt,
            "threshold": bul_threshold,
            "rule": "ITA_BULLION_LTCG" if lt else "ITA_STCG_SLAB_RATE",
        }

    return {"status": "UNVERIFIED", "rule": "UNKNOWN_ASSET_CLASS_REQUIRES_REVIEW", "threshold": None}


def classify_holding_tax_horizon(
    holding: Dict[str, Any],
    eval_dt: Optional[date] = None,
    assessment_year: Optional[str] = None,
) -> Dict[str, Any]:
    """
    Centralized statutory holding-period tax classifier shared across PortfolioEngine
    and TaxEngine so portfolio holdings views never diverge from TaxEngine rules.
    """
    resolved_eval_dt = eval_dt or now_ist().date()
    rules = resolve_tax_rules(assessment_year or get_current_indian_ay())
    eq_threshold = int(rules["equity"]["holding_threshold_days"])
    bul_threshold = int(rules["bullion"]["holding_threshold_days"])
    bond_threshold = int(rules["bonds_listed"]["holding_threshold_days"])

    raw_asset = str(holding.get("asset_class") or holding.get("assetClass") or "").strip().lower()
    if not raw_asset:
        if holding.get("scheme_code") or holding.get("folio_number") or holding.get("fund_house"):
            raw_asset = "mutual_fund"
        elif holding.get("coupon_rate") is not None or holding.get("bond_type") or holding.get("maturity_date"):
            raw_asset = "bond"
        elif holding.get("weight_grams") is not None or holding.get("metal"):
            raw_asset = "bullion"
        else:
            raw_asset = "equity"

    buy_dt = parse_iso_date(holding.get("purchase_date") or holding.get("buy_date") or holding.get("created_at"))
    days_held = max(0, (resolved_eval_dt - buy_dt).days) if buy_dt else None

    if raw_asset in ("mutual_fund", "unknown_mf", "etf", "equity_mf", "debt_mf", "hybrid_mf", "intl_mf", "gold_etf", "silver_etf", "commodity_etf"):
        # Require provenance verification when MF category is ambiguous or provenance metadata is attached
        has_prov_fields = any(
            k in holding for k in ("classification_source", "server_verified", "is_user_declared", "verified_by")
        )
        if has_prov_fields or raw_asset in ("mutual_fund", "unknown_mf", "etf"):
            verified, _mf_status, mf_reason = _evaluate_mf_provenance(holding, resolved_eval_dt)
            if not verified or raw_asset in ("mutual_fund", "unknown_mf", "etf"):
                return {
                    "tax_holding_status": "REVIEW_REQUIRED",
                    "days_held": days_held,
                    "days_to_ltcg": None,
                    "threshold_days": None,
                    "rule": mf_reason if not verified else "UNVERIFIED_MUTUAL_FUND_CATEGORY_REVIEW_REQUIRED",
                }

    eq_pct_raw = holding.get("equity_allocation_pct")
    eq_pct = float(eq_pct_raw) if eq_pct_raw is not None else None
    classification = _resolve_date_aware_holding(
        asset=raw_asset,
        buy_dt=buy_dt,
        eval_dt=resolved_eval_dt,
        holding_days=days_held,
        eq_threshold=eq_threshold,
        bul_threshold=bul_threshold,
        bond_threshold=bond_threshold,
        equity_allocation_pct=eq_pct,
    )
    status = str(classification.get("status") or "UNVERIFIED")
    threshold = classification.get("threshold")
    if status == "UNVERIFIED":
        mapped_status = "REVIEW_REQUIRED" if raw_asset not in ("equity", "stock", "bond", "bonds", "bonds_listed", "bullion", "gold", "silver") or buy_dt is not None else "UNKNOWN"
        days_to_ltcg = None
    elif status == "SLAB_RATE":
        mapped_status = "SLAB_RATE"
        days_to_ltcg = None
    elif classification.get("is_long_term"):
        mapped_status = "LTCG_QUALIFIED"
        days_to_ltcg = 0
    else:
        mapped_status = "STCG_ACTIVE"
        days_to_ltcg = max(0, int(threshold) - days_held) if (threshold is not None and days_held is not None) else None

    return {
        "tax_holding_status": mapped_status,
        "days_held": days_held,
        "days_to_ltcg": days_to_ltcg,
        "threshold_days": threshold,
        "rule": classification.get("rule"),
    }


class TaxEngine(BaseCalculator):
    CALCULATION_TYPE = "TAX"

    def match_lots_fifo(
        self,
        buy_lots: List[Dict[str, Any]],
        sell_orders: List[Dict[str, Any]],
        split_events: Optional[List[Dict[str, Any]]] = None,
    ) -> List[Dict[str, Any]]:
        """
        Executes strict First-In, First-Out (FIFO) matching between purchase lots and sell orders.
        - Never fabricates missing transaction dates with date.today(); emits explicit MISSING_DATE records.
        - Matches lots only across compatible normalized asset classes and respects chronological buy-before-sell timing.
        - Incorporates optional split/bonus corporate actions and deductible brokerage/transaction costs (excluding STT).
        - Reports unmatched sell inventory as INCOMPLETE without injecting fabricated gains.
        """
        inventory: Dict[str, deque] = defaultdict(deque)
        realized_trades: List[Dict[str, Any]] = []

        parsed_buys: List[Tuple[date, int, Dict[str, Any]]] = []
        for idx, b in enumerate(buy_lots):
            sym = str(b.get("symbol") or b.get("symbol_or_name") or "").strip().upper()
            qty = to_decimal(b.get("quantity", 0))
            price = to_decimal(b.get("price") or b.get("avg_buy_price", 0))
            is_zero_cost_allotment = bool(
                price == Decimal("0")
                and ("price" in b or "avg_buy_price" in b)
                and (
                    b.get("is_bonus")
                    or str(b.get("transaction_subtype") or b.get("lot_type") or b.get("type") or "").strip().upper() in ("BONUS", "GIFT", "ESOP_GRANT")
                )
            )
            if not sym or qty <= Decimal("0") or price < Decimal("0") or (price == Decimal("0") and not is_zero_cost_allotment):
                continue
            b_date = parse_iso_date(b.get("buy_date") or b.get("transaction_date") or b.get("date") or b.get("created_at"))
            if b_date is None:
                realized_trades.append({
                    "symbol": sym,
                    "asset_class": str(b.get("asset_class") or "equity").strip().lower(),
                    "quantity": float(qty),
                    "unmatched_quantity": float(qty),
                    "buy_price": float(price),
                    "sell_price": None,
                    "buy_amount": float(qty * price),
                    "sell_amount": None,
                    "gain": 0.0,
                    "buy_date": None,
                    "sell_date": None,
                    "holding_days": 0,
                    "cost_basis_status": "MISSING_DATE",
                    "is_estimated_cost_basis": True,
                    "reason": "MISSING_BUY_DATE_REVIEW_REQUIRED",
                })
                continue
            parsed_buys.append((b_date, idx, b))

        parsed_buys.sort(key=lambda item: (item[0], item[1]))

        for b_date, _idx, b in parsed_buys:
            sym = str(b.get("symbol") or b.get("symbol_or_name") or "").strip().upper()
            raw_qty = to_decimal(b.get("quantity", 0))
            raw_price = to_decimal(b.get("price") or b.get("avg_buy_price", 0))
            split_ratio = to_decimal(b.get("split_ratio") or 1)
            bonus_ratio = to_decimal(b.get("bonus_ratio") or 0)
            multiplier = split_ratio if split_ratio > Decimal("0") else Decimal("1")
            if bonus_ratio > Decimal("0"):
                multiplier = multiplier * (Decimal("1") + bonus_ratio)

            adj_qty = raw_qty * multiplier
            buy_brokerage = to_decimal(b.get("brokerage") or b.get("charges") or b.get("transaction_cost") or 0)
            if buy_brokerage < Decimal("0"):
                buy_brokerage = Decimal("0")
            # Deductible acquisition cost = (raw_qty * raw_price + buy_brokerage), spread across adjusted units
            total_buy_cost = (raw_qty * raw_price) + buy_brokerage
            effective_buy_price = total_buy_cost / adj_qty
            lot_ac = str(b.get("asset_class") or "").strip().lower()

            inventory[sym].append({
                "lot_id": b.get("id"),
                "symbol": sym,
                "remaining_qty": adj_qty,
                "buy_price": effective_buy_price,
                "buy_date": b_date,
                "asset_class": lot_ac or "equity",
                "explicit_asset_class": lot_ac,
            })

        parsed_sells: List[Tuple[date, int, str, Dict[str, Any]]] = []
        for idx, s in enumerate(sell_orders):
            sym = str(s.get("symbol") or s.get("symbol_or_name") or "").strip().upper()
            sell_qty = to_decimal(s.get("quantity", 0))
            sell_price = to_decimal(s.get("price", 0))
            if not sym or sell_qty <= Decimal("0") or sell_price <= Decimal("0"):
                continue
            s_date = parse_iso_date(s.get("sell_date") or s.get("transaction_date") or s.get("date") or s.get("created_at"))
            if s_date is None:
                realized_trades.append({
                    "symbol": sym,
                    "asset_class": str(s.get("asset_class") or "equity").strip().lower(),
                    "quantity": float(sell_qty),
                    "unmatched_quantity": float(sell_qty),
                    "buy_price": None,
                    "sell_price": float(sell_price),
                    "buy_amount": None,
                    "sell_amount": float(sell_qty * sell_price),
                    "gain": 0.0,
                    "buy_date": None,
                    "sell_date": None,
                    "holding_days": 0,
                    "cost_basis_status": "MISSING_DATE",
                    "is_estimated_cost_basis": True,
                    "reason": "MISSING_SELL_DATE_REVIEW_REQUIRED",
                })
                continue
            parsed_sells.append((s_date, idx, "SELL", s))

        seen_splits = set()
        for idx, sp in enumerate(split_events or []):
            sym = str(sp.get("symbol") or sp.get("symbol_or_name") or "").strip().upper()
            ratio = to_decimal(sp.get("split_ratio") or 1)
            sp_date = parse_iso_date(sp.get("split_date") or sp.get("transaction_date") or sp.get("date") or sp.get("created_at"))
            if sym and ratio > Decimal("0") and sp_date is not None:
                split_key = (sym, sp_date.isoformat(), str(ratio))
                if split_key in seen_splits:
                    continue
                seen_splits.add(split_key)
                parsed_sells.append((sp_date, idx, "SPLIT", sp))

        parsed_sells.sort(key=lambda item: (item[0], 0 if item[2] == "SPLIT" else 1, item[1]))

        for s_date, _idx, ev_kind, s in parsed_sells:
            if ev_kind == "SPLIT":
                sym = str(s.get("symbol") or s.get("symbol_or_name") or "").strip().upper()
                ratio = to_decimal(s.get("split_ratio") or 1)
                for lot in inventory[sym]:
                    if lot["buy_date"] <= s_date:
                        lot["remaining_qty"] = lot["remaining_qty"] * ratio
                        lot["buy_price"] = lot["buy_price"] / ratio
                continue
            sym = str(s.get("symbol") or s.get("symbol_or_name") or "").strip().upper()
            sell_qty = to_decimal(s.get("quantity", 0))
            sell_price = to_decimal(s.get("price", 0))
            sell_brokerage = to_decimal(s.get("brokerage") or s.get("charges") or s.get("transaction_cost") or 0)
            if sell_brokerage < Decimal("0"):
                sell_brokerage = Decimal("0")
            explicit_sell_ac = str(s.get("asset_class") or "").strip().lower()
            asset_class = explicit_sell_ac or "equity"

            unfilled_sell = sell_qty
            queue = inventory[sym]
            deferred_incompatible: deque = deque()

            while unfilled_sell > Decimal("0") and queue:
                current_lot = queue[0]
                lot_explicit_ac = current_lot["explicit_asset_class"]
                if explicit_sell_ac and lot_explicit_ac and explicit_sell_ac != lot_explicit_ac:
                    deferred_incompatible.append(queue.popleft())
                    continue
                if current_lot["buy_date"] > s_date:
                    deferred_incompatible.append(queue.popleft())
                    continue

                matched_qty = min(unfilled_sell, current_lot["remaining_qty"])
                alloc_sell_brokerage = (
                    sell_brokerage * (matched_qty / sell_qty) if sell_qty > Decimal("0") else Decimal("0")
                )

                buy_amt = matched_qty * current_lot["buy_price"]
                sell_amt = (matched_qty * sell_price) - alloc_sell_brokerage
                gain = sell_amt - buy_amt
                holding_days = (s_date - current_lot["buy_date"]).days

                realized_trades.append({
                    "symbol": sym,
                    "asset_class": explicit_sell_ac or current_lot["asset_class"],
                    "quantity": float(matched_qty),
                    "buy_price": float(current_lot["buy_price"]),
                    "sell_price": float(sell_price),
                    "buy_amount": float(buy_amt),
                    "sell_amount": float(sell_amt),
                    "gain": float(gain),
                    "buy_date": current_lot["buy_date"].isoformat(),
                    "sell_date": s_date.isoformat(),
                    "holding_days": holding_days,
                })

                current_lot["remaining_qty"] -= matched_qty
                unfilled_sell -= matched_qty

                if current_lot["remaining_qty"] <= Decimal("0"):
                    queue.popleft()

            while deferred_incompatible:
                queue.appendleft(deferred_incompatible.pop())

            # If sell could not be matched with historical prior buys, record incomplete cost basis separately
            # rather than fabricating unverified acquisition cost into definitive tax liability.
            if unfilled_sell > Decimal("0"):
                sell_proceeds = unfilled_sell * sell_price
                realized_trades.append({
                    "symbol": sym,
                    "asset_class": asset_class,
                    "quantity": float(unfilled_sell),
                    "unmatched_quantity": float(unfilled_sell),
                    "buy_price": None,
                    "sell_price": float(sell_price),
                    "buy_amount": None,
                    "sell_amount": float(sell_proceeds),
                    "gain": 0.0,
                    "buy_date": None,
                    "sell_date": s_date.isoformat(),
                    "holding_days": 0,
                    "cost_basis_status": "INCOMPLETE",
                    "is_estimated_cost_basis": True,
                    "reason": "UNMATCHED_SELL_INSUFFICIENT_FIFO_INVENTORY",
                })

        return realized_trades

    def calculate(self, inputs: Dict[str, Any], context: Optional[Dict[str, Any]] = None) -> Dict[str, Any]:
        """
        Calculates capital gains tax liability and harvesting opportunities.
        Inputs:
            assessment_year: string (default "2025-26")
            tax_slab_rate: float (default 0.30)
            realized_trades: List[Dict] (or matched FIFO from buy_lots + sell_orders)
            buy_lots: Optional List[Dict] for FIFO matching
            sell_orders: Optional List[Dict] for FIFO matching
            unrealized_holdings: List[Dict] [{ id, symbol, asset_class, buy_date, invested_amount, current_value }]
        """
        ay = normalize_assessment_year(inputs.get("assessment_year"))
        slab_rate_dec: Decimal = to_decimal(inputs.get("tax_slab_rate", "0.30"))
        custom_rules = inputs.get("custom_rules") or inputs.get("tax_rules_override")
        rules = resolve_tax_rules(ay, custom_rules)
        eq_rules = rules["equity"]
        bul_rules = rules["bullion"]
        bond_rules = rules["bonds_listed"]
        crypto_rules = rules["crypto_vda"]
        filter_by_fy = bool(inputs.get("filter_by_fy", False))
        fy_start = rules["fy_start"]
        fy_end = rules["fy_end"]
        now = now_ist()

        # 1. Determine realized trades (either directly supplied or matched via FIFO)
        realized_trades = inputs.get("realized_trades", [])
        buy_lots = inputs.get("buy_lots", [])
        sell_orders = inputs.get("sell_orders", [])

        split_events: List[Dict[str, Any]] = []
        if not realized_trades and not (buy_lots or sell_orders) and inputs.get("transactions"):
            txs = inputs.get("transactions", [])
            buy_lots = [t for t in txs if str(t.get("type", "")).upper() in ("BUY", "SIP", "PURCHASE", "SWITCH_IN", "BONUS")]
            sell_orders = [t for t in txs if str(t.get("type", "")).upper() in ("SELL", "REDEEM", "SWP", "MATURITY_REDEMPTION", "SWITCH_OUT")]
            split_events = [t for t in txs if str(t.get("type", "")).upper() == "SPLIT"]

        if not realized_trades and sell_orders:
            realized_trades = self.match_lots_fifo(buy_lots, sell_orders, split_events=split_events)

        if filter_by_fy and realized_trades:
            filtered = []
            for trade in realized_trades:
                raw_sell_dt = trade.get("sell_date")
                parsed_sell_dt = parse_iso_date(raw_sell_dt)
                sell_dt = parsed_sell_dt.isoformat() if parsed_sell_dt else str(raw_sell_dt or "")[:10]
                if not sell_dt or (fy_start <= sell_dt <= fy_end):
                    filtered.append(trade)
            realized_trades = filtered

        # 2. Categorize Realized Gains & Losses
        equity_ltcg_gain = Decimal("0.00")
        equity_stcg_gain = Decimal("0.00")
        debt_gain = Decimal("0.00")
        non_equity_ltcg_12_5_gain = Decimal("0.00")
        non_equity_ltcg_indexed_gain = Decimal("0.00")
        bullion_ltcg_gain = Decimal("0.00")
        bullion_stcg_gain = Decimal("0.00")
        bonds_ltcg_gain = Decimal("0.00")
        bonds_stcg_gain = Decimal("0.00")
        crypto_gain = Decimal("0.00")
        crypto_losses = Decimal("0.00")
        fno_income = Decimal("0.00")

        eq_threshold = int(eq_rules["holding_threshold_days"])
        bul_threshold = int(bul_rules["holding_threshold_days"])
        bond_threshold = int(bond_rules["holding_threshold_days"])

        unmatched_sell_lots: List[Dict[str, Any]] = []
        review_required_realized_trades: List[Dict[str, Any]] = []
        total_unmatched_sell_proceeds = Decimal("0.00")
        total_reference_estimated_gain = Decimal("0.00")

        for trade in realized_trades:
            is_incomplete_basis = bool(
                trade.get("is_estimated_cost_basis")
                or str(trade.get("cost_basis_status") or "").upper() == "INCOMPLETE"
            )
            if is_incomplete_basis or str(trade.get("cost_basis_status") or "").upper() == "MISSING_DATE":
                proceeds = to_decimal(trade.get("sell_amount") or 0)
                est_gain = to_decimal(trade.get("estimated_gain") or 0)
                cb_status = str(trade.get("cost_basis_status") or "INCOMPLETE").upper()
                total_unmatched_sell_proceeds += proceeds
                total_reference_estimated_gain += est_gain
                unmatched_sell_lots.append({
                    "symbol": str(trade.get("symbol") or "UNKNOWN"),
                    "assetClass": str(trade.get("asset_class") or "equity"),
                    "sellDate": trade.get("sell_date"),
                    "unmatchedQuantity": float(trade.get("unmatched_quantity") or trade.get("quantity") or 0),
                    "sellProceeds": float(quantize_currency(proceeds)),
                    "costBasisStatus": cb_status,
                    "reason": trade.get("reason") or cb_status,
                })
                if cb_status == "MISSING_DATE":
                    review_required_realized_trades.append({
                        "symbol": str(trade.get("symbol") or "UNKNOWN"),
                        "assetClass": str(trade.get("asset_class") or "equity"),
                        "gain": 0.0,
                        "reason": str(trade.get("reason") or "MISSING_DATE_REVIEW_REQUIRED"),
                    })
                continue

            raw_gain = trade.get("gain")
            if raw_gain is None and "sell_amount" in trade and "buy_amount" in trade:
                net_gain = to_decimal(trade.get("sell_amount", 0)) - to_decimal(trade.get("buy_amount", 0))
            else:
                net_gain = to_decimal(raw_gain if raw_gain is not None else 0)

            raw_buy = trade.get("buy_date")
            raw_sell = trade.get("sell_date")
            b_dt = parse_iso_date(raw_buy)
            s_dt = parse_iso_date(raw_sell) if raw_sell not in (None, "") else now.date()
            if (raw_buy not in (None, "") and b_dt is None) or (raw_sell not in (None, "") and s_dt is None):
                review_required_realized_trades.append({
                    "symbol": str(trade.get("symbol") or "UNKNOWN"),
                    "assetClass": str(trade.get("asset_class") or "equity").lower(),
                    "gain": float(quantize_currency(net_gain)),
                    "reason": "INVALID_TRANSACTION_DATE_REVIEW_REQUIRED",
                })
                continue
            holding_days = trade.get("holding_days")

            asset = str(trade.get("asset_class") or "equity").lower()

            if asset in ("crypto", "cryptocurrency", "vda", "bitcoin", "ethereum"):
                if net_gain > Decimal("0.00"):
                    crypto_gain += net_gain
                else:
                    crypto_losses += abs(net_gain)
                continue
            if asset in ("fno", "derivative", "option", "future"):
                fno_income += net_gain
                continue

            if asset in ("mutual_fund", "unknown_mf", "etf") or (
                asset in ("equity_mf", "debt_mf", "hybrid_mf", "intl_mf", "gold_etf", "silver_etf", "commodity_etf")
                and (
                    "classification_source" in trade
                    or trade.get("server_verified") is False
                    or trade.get("is_user_declared") is True
                    or trade.get("verified_by") is not None
                )
            ):
                verified, _status, reason = _evaluate_mf_provenance(trade, now.date())
                if not verified or asset in ("mutual_fund", "unknown_mf", "etf"):
                    review_required_realized_trades.append({
                        "symbol": str(trade.get("symbol") or "UNKNOWN"),
                        "assetClass": asset,
                        "gain": float(quantize_currency(net_gain)),
                        "reason": reason if not verified else "UNVERIFIED_MUTUAL_FUND_CATEGORY_REVIEW_REQUIRED",
                    })
                    continue

            eq_pct = trade.get("equity_allocation_pct")
            eq_pct_f = float(eq_pct) if eq_pct is not None else None
            outcome = _resolve_date_aware_holding(
                asset=asset,
                buy_dt=b_dt,
                eval_dt=s_dt,
                holding_days=int(holding_days) if holding_days is not None else None,
                eq_threshold=eq_threshold,
                bul_threshold=bul_threshold,
                bond_threshold=bond_threshold,
                equity_allocation_pct=eq_pct_f,
            )
            status = outcome["status"]
            if status == "UNVERIFIED":
                review_required_realized_trades.append({
                    "symbol": str(trade.get("symbol") or "UNKNOWN"),
                    "assetClass": asset,
                    "gain": float(quantize_currency(net_gain)),
                    "reason": outcome["rule"],
                })
            elif status == "EQUITY_LTCG":
                equity_ltcg_gain += net_gain
            elif status == "EQUITY_STCG":
                equity_stcg_gain += net_gain
            elif status == "NON_EQUITY_LTCG_12_5":
                non_equity_ltcg_12_5_gain += net_gain
            elif status == "NON_EQUITY_LTCG_INDEXED_20":
                non_equity_ltcg_indexed_gain += net_gain
            elif status == "SLAB_RATE":
                debt_gain += net_gain
            elif status == "BULLION_LTCG":
                bullion_ltcg_gain += net_gain
            elif status == "BULLION_STCG":
                bullion_stcg_gain += net_gain
            elif status == "BOND_LTCG":
                bonds_ltcg_gain += net_gain
            elif status == "BOND_STCG":
                bonds_stcg_gain += net_gain

        # 3. Inter-Asset Loss Set-Off Rules (Sections 70 & 71)
        # STCL can offset both STCG and LTCG.
        # LTCL can ONLY offset LTCG.
        # Crypto losses cannot offset any gains (Sec 115BBH) unless customized.
        adjusted_equity_ltcg = equity_ltcg_gain
        adjusted_equity_stcg = equity_stcg_gain
        adjusted_non_equity_ltcg_12_5 = non_equity_ltcg_12_5_gain
        adjusted_non_equity_ltcg_indexed = non_equity_ltcg_indexed_gain
        adjusted_debt_stcg = debt_gain
        adjusted_bullion_ltcg = bullion_ltcg_gain
        adjusted_bullion_stcg = bullion_stcg_gain
        adjusted_bonds_ltcg = bonds_ltcg_gain
        adjusted_bonds_stcg = bonds_stcg_gain

        # Step 3a: Pool remaining STCL (after intra-bucket netting) across STCG gains first, then LTCG gains
        stcg_buckets = {
            "equity_stcg": adjusted_equity_stcg,
            "debt_stcg": adjusted_debt_stcg,
            "bullion_stcg": adjusted_bullion_stcg,
            "bonds_stcg": adjusted_bonds_stcg,
        }
        ltcg_buckets = {
            "non_equity_ltcg_indexed": adjusted_non_equity_ltcg_indexed,
            "non_equity_ltcg_12_5": adjusted_non_equity_ltcg_12_5,
            "bullion_ltcg": adjusted_bullion_ltcg,
            "bonds_ltcg": adjusted_bonds_ltcg,
            "equity_ltcg": adjusted_equity_ltcg,
        }

        total_stcl_pool = sum((abs(v) for v in stcg_buckets.values() if v < Decimal("0.00")), Decimal("0.00"))
        for k in list(stcg_buckets.keys()):
            if stcg_buckets[k] < Decimal("0.00"):
                stcg_buckets[k] = Decimal("0.00")

        # Offset highest-rate STCG (slab / 30% -> 20% equity STCG) before LTCG
        for k in ("debt_stcg", "bullion_stcg", "bonds_stcg", "equity_stcg"):
            if total_stcl_pool <= Decimal("0.00"):
                break
            if stcg_buckets[k] > Decimal("0.00"):
                used = min(total_stcl_pool, stcg_buckets[k])
                stcg_buckets[k] -= used
                total_stcl_pool -= used

        # Remaining STCL offsets LTCG (highest rate first)
        for k in ("non_equity_ltcg_indexed", "non_equity_ltcg_12_5", "bullion_ltcg", "bonds_ltcg", "equity_ltcg"):
            if total_stcl_pool <= Decimal("0.00"):
                break
            if ltcg_buckets[k] > Decimal("0.00"):
                used = min(total_stcl_pool, ltcg_buckets[k])
                ltcg_buckets[k] -= used
                total_stcl_pool -= used

        # Step 3b: Pool LTCL (can ONLY offset positive LTCG buckets)
        total_ltcl_pool = sum((abs(v) for v in ltcg_buckets.values() if v < Decimal("0.00")), Decimal("0.00"))
        for k in list(ltcg_buckets.keys()):
            if ltcg_buckets[k] < Decimal("0.00"):
                ltcg_buckets[k] = Decimal("0.00")

        for k in ("non_equity_ltcg_indexed", "non_equity_ltcg_12_5", "bullion_ltcg", "bonds_ltcg", "equity_ltcg"):
            if total_ltcl_pool <= Decimal("0.00"):
                break
            if ltcg_buckets[k] > Decimal("0.00"):
                used = min(total_ltcl_pool, ltcg_buckets[k])
                ltcg_buckets[k] -= used
                total_ltcl_pool -= used

        adjusted_equity_ltcg = ltcg_buckets["equity_ltcg"]
        adjusted_equity_stcg = stcg_buckets["equity_stcg"]
        adjusted_non_equity_ltcg_12_5 = ltcg_buckets["non_equity_ltcg_12_5"]
        adjusted_non_equity_ltcg_indexed = ltcg_buckets["non_equity_ltcg_indexed"]
        adjusted_debt_stcg = stcg_buckets["debt_stcg"]
        adjusted_bullion_ltcg = ltcg_buckets["bullion_ltcg"]
        adjusted_bullion_stcg = stcg_buckets["bullion_stcg"]
        adjusted_bonds_ltcg = ltcg_buckets["bonds_ltcg"]
        adjusted_bonds_stcg = stcg_buckets["bonds_stcg"]

        # 4. Tax Liability Computation
        ltcg_exemption = eq_rules["ltcg_exemption_limit"]
        taxable_equity_ltcg = max(Decimal("0.00"), adjusted_equity_ltcg - ltcg_exemption)
        equity_ltcg_tax = taxable_equity_ltcg * eq_rules["ltcg_rate"]
        equity_stcg_tax = max(Decimal("0.00"), adjusted_equity_stcg) * eq_rules["stcg_rate"]

        non_equity_ltcg_gain = non_equity_ltcg_12_5_gain + non_equity_ltcg_indexed_gain
        non_equity_ltcg_tax = (
            max(Decimal("0.00"), adjusted_non_equity_ltcg_12_5) * Decimal("0.125")
            + max(Decimal("0.00"), adjusted_non_equity_ltcg_indexed) * Decimal("0.20")
        )
        debt_tax = max(Decimal("0.00"), adjusted_debt_stcg) * slab_rate_dec
        bullion_ltcg_tax = max(Decimal("0.00"), adjusted_bullion_ltcg) * bul_rules["ltcg_rate"]
        bullion_stcg_tax = max(Decimal("0.00"), adjusted_bullion_stcg) * slab_rate_dec
        bonds_ltcg_tax = max(Decimal("0.00"), adjusted_bonds_ltcg) * bond_rules["ltcg_rate"]
        bonds_stcg_tax = max(Decimal("0.00"), adjusted_bonds_stcg) * slab_rate_dec
        fno_tax = max(Decimal("0.00"), fno_income) * slab_rate_dec

        # Crypto flat 30% (+4% cess = 31.2%) on gross gains (or net if custom allows loss setoff)
        crypto_taxable = (
            max(Decimal("0.00"), crypto_gain - crypto_losses)
            if crypto_rules.get("allow_loss_setoff")
            else crypto_gain
        )
        crypto_tax = crypto_taxable * crypto_rules["effective_rate"]

        total_realized_gains = (
            equity_ltcg_gain
            + equity_stcg_gain
            + non_equity_ltcg_gain
            + debt_gain
            + bullion_ltcg_gain
            + bullion_stcg_gain
            + bonds_ltcg_gain
            + bonds_stcg_gain
            + crypto_gain
            + fno_income
        )

        total_estimated_tax = (
            equity_ltcg_tax
            + equity_stcg_tax
            + non_equity_ltcg_tax
            + debt_tax
            + bullion_ltcg_tax
            + bullion_stcg_tax
            + bonds_ltcg_tax
            + bonds_stcg_tax
            + crypto_tax
            + fno_tax
        )

        # 5. Analyze Unrealized Holdings for Tax-Loss Harvesting Opportunities
        unrealized_holdings: List[Dict[str, Any]] = inputs.get("unrealized_holdings", [])
        harvesting_opportunities = []
        potential_unverified_holding_candidates: List[Dict[str, Any]] = []
        review_required_candidates: List[Dict[str, Any]] = []
        total_harvestable_loss = Decimal("0.00")
        total_potential_tax_savings = Decimal("0.00")
        potential_unverified_loss = Decimal("0.00")

        for holding in unrealized_holdings:
            inv = to_decimal(holding.get("invested_amount", 0))
            cur = to_decimal(holding.get("current_value", 0))

            if cur < inv and inv > Decimal("0.00"):
                loss = inv - cur
                raw_buy = holding.get("buy_date")
                b_dt = parse_iso_date(raw_buy)
                explicit_days = holding.get("holding_days")
                parsed_explicit_days: Optional[int] = None
                if explicit_days is not None:
                    try:
                        parsed_explicit_days = int(explicit_days)
                    except (TypeError, ValueError):
                        parsed_explicit_days = None
                holding_days = parsed_explicit_days if parsed_explicit_days is not None else ((now.date() - b_dt).days if (b_dt and now.date() >= b_dt) else None)
                months = round(max(0, holding_days) / 30.4, 1) if holding_days is not None else 0.0

                asset = str(holding.get("asset_class") or "equity").lower()
                is_crypto = asset in ("crypto", "cryptocurrency", "vda")

                if is_crypto and not crypto_rules.get("allow_loss_setoff", False):
                    tax_rate = Decimal("0.00")
                    gain_type = "VDA_LOSS_UNOFFSETTABLE"
                    potential_savings = Decimal("0.00")
                    rec = "Under Section 115BBH, Virtual Digital Asset (Crypto) losses cannot be set off against any gains or carried forward."
                    harvesting_opportunities.append({
                        "id": str(holding.get("id") or holding.get("symbol") or "holding"),
                        "symbol": str(holding.get("symbol") or holding.get("name") or "Asset"),
                        "assetClass": holding.get("asset_class", "equity"),
                        "buyDate": holding.get("buy_date") or "",
                        "investedAmount": float(quantize_currency(inv)),
                        "currentValue": float(quantize_currency(cur)),
                        "unrealizedLoss": float(quantize_currency(loss)),
                        "holdingPeriodMonths": months,
                        "gainType": gain_type,
                        "potentialTaxSavings": float(quantize_currency(potential_savings)),
                        "effectiveTaxRate": float(quantize_currency(tax_rate * Decimal("100"))),
                        "recommendation": rec,
                    })
                    continue
                elif is_crypto:
                    tax_rate = crypto_rules["effective_rate"]
                    gain_type = "VDA"
                    potential_savings = loss * tax_rate
                    rec = f"Harvest ₹{loss:,.2f} VDA loss under custom rule override to save ~₹{potential_savings:,.2f}."
                    harvesting_opportunities.append({
                        "id": str(holding.get("id") or holding.get("symbol") or "holding"),
                        "symbol": str(holding.get("symbol") or holding.get("name") or "Asset"),
                        "assetClass": holding.get("asset_class", "equity"),
                        "buyDate": holding.get("buy_date") or "",
                        "investedAmount": float(quantize_currency(inv)),
                        "currentValue": float(quantize_currency(cur)),
                        "unrealizedLoss": float(quantize_currency(loss)),
                        "holdingPeriodMonths": months,
                        "gainType": gain_type,
                        "potentialTaxSavings": float(quantize_currency(potential_savings)),
                        "effectiveTaxRate": float(quantize_currency(tax_rate * Decimal("100"))),
                        "recommendation": rec,
                    })
                    total_harvestable_loss += loss
                    total_potential_tax_savings += potential_savings
                    continue

                if asset in ("mutual_fund", "unknown_mf", "etf") or (
                    asset in ("equity_mf", "debt_mf", "hybrid_mf", "intl_mf", "gold_etf", "silver_etf", "commodity_etf")
                    and (
                        "classification_source" in holding
                        or holding.get("server_verified") is False
                        or holding.get("is_user_declared") is True
                        or holding.get("verified_by") is not None
                    )
                ):
                    verified, meta_status, meta_reason = _evaluate_mf_provenance(holding, now.date())
                    if not verified or asset in ("mutual_fund", "unknown_mf", "etf"):
                        rev = {
                            "id": str(holding.get("id") or holding.get("symbol") or "holding"),
                            "symbol": str(holding.get("symbol") or holding.get("name") or "Asset"),
                            "assetClass": asset,
                            "unrealizedLoss": float(quantize_currency(loss)),
                            "taxTreatment": "REVIEW_REQUIRED",
                            "taxTreatmentStatus": "USER_DECLARED_UNVERIFIED" if meta_status == "USER_DECLARED" else "REVIEW_REQUIRED",
                            "metadataStatus": meta_status,
                            "eligible": False,
                            "requiresReview": True,
                            "reason": meta_reason if not verified else "UNVERIFIED_MUTUAL_FUND_CATEGORY_REVIEW_REQUIRED",
                        }
                        review_required_candidates.append(rev)
                        continue

                if raw_buy not in (None, "") and b_dt is None:
                    rev = {
                        "id": str(holding.get("id") or holding.get("symbol") or "holding"),
                        "symbol": str(holding.get("symbol") or holding.get("name") or "Asset"),
                        "assetClass": holding.get("asset_class", asset),
                        "unrealizedLoss": float(quantize_currency(loss)),
                        "taxTreatment": "REVIEW_REQUIRED",
                        "taxTreatmentStatus": "POTENTIAL_UNVERIFIED_HOLDING",
                        "holdingPeriodStatus": "UNVERIFIED",
                        "eligible": False,
                        "requiresReview": True,
                        "reason": "INVALID_ACQUISITION_DATE_REVIEW_REQUIRED",
                    }
                    potential_unverified_holding_candidates.append(rev)
                    review_required_candidates.append(rev)
                    continue

                eq_pct = holding.get("equity_allocation_pct")
                eq_pct_f = float(eq_pct) if eq_pct is not None else None
                outcome = _resolve_date_aware_holding(
                    asset=asset,
                    buy_dt=b_dt,
                    eval_dt=now.date(),
                    holding_days=holding_days,
                    eq_threshold=eq_threshold,
                    bul_threshold=bul_threshold,
                    bond_threshold=bond_threshold,
                    equity_allocation_pct=eq_pct_f,
                )

                if outcome["status"] == "UNVERIFIED":
                    potential_unverified_loss += loss
                    rev = {
                        "id": str(holding.get("id") or holding.get("symbol") or "holding"),
                        "symbol": str(holding.get("symbol") or holding.get("name") or "Asset"),
                        "assetClass": holding.get("asset_class", asset),
                        "unrealizedLoss": float(quantize_currency(loss)),
                        "taxTreatment": "REVIEW_REQUIRED",
                        "taxTreatmentStatus": "POTENTIAL_UNVERIFIED_HOLDING",
                        "holdingPeriodStatus": "UNVERIFIED",
                        "eligible": False,
                        "requiresReview": True,
                        "reason": outcome["rule"],
                    }
                    potential_unverified_holding_candidates.append(rev)
                    review_required_candidates.append(rev)
                    continue

                st = outcome["status"]
                if st == "SLAB_RATE":
                    tax_rate = slab_rate_dec
                    gain_type = "SLAB"
                    rec = f"Harvest ₹{loss:,.2f} debt/non-equity loss to offset other gains and save up to ₹{(loss * tax_rate):,.2f}."
                elif st == "NON_EQUITY_LTCG_12_5":
                    tax_rate = Decimal("0.125")
                    gain_type = "LTCG"
                    rec = f"Harvest ₹{loss:,.2f} non-equity LTCG loss to offset taxable LTCG gains and save ~₹{(loss * tax_rate):,.2f}."
                elif st == "NON_EQUITY_LTCG_INDEXED_20":
                    tax_rate = Decimal("0.20")
                    gain_type = "LTCG"
                    rec = f"Harvest ₹{loss:,.2f} non-equity LTCG loss to offset taxable LTCG gains and save ~₹{(loss * tax_rate):,.2f}."
                elif st in ("BOND_LTCG", "BOND_STCG"):
                    is_lt = st == "BOND_LTCG"
                    gain_type = "LTCG" if is_lt else "STCG"
                    tax_rate = bond_rules["ltcg_rate"] if is_lt else slab_rate_dec
                    rec = f"Harvest ₹{loss:,.2f} bond loss to offset taxable {gain_type} gains and save ~₹{(loss * tax_rate):,.2f} in taxes."
                elif st in ("BULLION_LTCG", "BULLION_STCG"):
                    is_lt = st == "BULLION_LTCG"
                    gain_type = "LTCG" if is_lt else "STCG"
                    tax_rate = bul_rules["ltcg_rate"] if is_lt else slab_rate_dec
                    rec = f"Harvest ₹{loss:,.2f} bullion loss to offset taxable {gain_type} gains and save ~₹{(loss * tax_rate):,.2f} in taxes."
                else:
                    is_lt = st == "EQUITY_LTCG"
                    gain_type = "LTCG" if is_lt else "STCG"
                    tax_rate = eq_rules["ltcg_rate"] if is_lt else eq_rules["stcg_rate"]
                    rec = f"Harvest ₹{loss:,.2f} loss to offset taxable {gain_type} gains and save ~₹{(loss * tax_rate):,.2f} in taxes."

                potential_savings = loss * tax_rate
                harvesting_opportunities.append({
                    "id": str(holding.get("id") or holding.get("symbol") or "holding"),
                    "symbol": str(holding.get("symbol") or holding.get("name") or "Asset"),
                    "assetClass": holding.get("asset_class", "equity"),
                    "buyDate": holding.get("buy_date") or "",
                    "investedAmount": float(quantize_currency(inv)),
                    "currentValue": float(quantize_currency(cur)),
                    "unrealizedLoss": float(quantize_currency(loss)),
                    "holdingPeriodMonths": months,
                    "gainType": gain_type,
                    "potentialTaxSavings": float(quantize_currency(potential_savings)),
                    "effectiveTaxRate": float(quantize_currency(tax_rate * Decimal("100"))),
                    "applicableRule": outcome["rule"],
                    "recommendation": rec,
                })
                total_harvestable_loss += loss
                total_potential_tax_savings += potential_savings

        # Sort opportunities by potential tax savings descending
        harvesting_opportunities.sort(key=lambda x: x["potentialTaxSavings"], reverse=True)

        advice = []
        if taxable_equity_ltcg > Decimal("0.00"):
            advice.append(
                f"Your equity LTCG of ₹{adjusted_equity_ltcg:,.2f} exceeds the Section 112A ₹{ltcg_exemption:,.0f} exemption limit by ₹{taxable_equity_ltcg:,.2f}. Consider harvesting available long-term losses before March 31st to reduce tax liability."
            )
        elif adjusted_equity_ltcg > Decimal("0.00"):
            rem = ltcg_exemption - adjusted_equity_ltcg
            advice.append(
                f"You have ₹{rem:,.2f} in remaining tax-free LTCG exemption under Section 112A for AY {rules['assessment_year']}."
            )

        if adjusted_equity_stcg > Decimal("0.00") and total_harvestable_loss > Decimal("0.00"):
            stcg_pct = float(quantize_currency(eq_rules["stcg_rate"] * Decimal("100")))
            advice.append(
                f"You have ₹{adjusted_equity_stcg:,.2f} in taxable STCG (taxed at {stcg_pct:g}%). You can harvest available short-term losses to directly neutralize this liability."
            )

        if crypto_losses > Decimal("0.00") and not crypto_rules.get("allow_loss_setoff", False):
            advice.append(
                f"Note: You have ₹{crypto_losses:,.2f} in cryptocurrency losses. Section 115BBH strictly prohibits setting off crypto losses against capital gains from stocks, mutual funds, or other crypto."
            )

        if unmatched_sell_lots:
            advice.append(
                f"Action Required: {len(unmatched_sell_lots)} sell lot(s) totaling ₹{total_unmatched_sell_proceeds:,.2f} lack historical buy cost basis and are excluded from verified tax liability until you enter the original acquisition cost."
            )

        # Optional: Include Income Tax Old vs New Regime Comparison if gross income provided
        regime_comparison = None
        gross_salary = inputs.get("gross_salary") or inputs.get("annual_income")
        if gross_salary is not None and to_decimal(gross_salary) > Decimal("0.00"):
            regime_comparison = self.compare_regimes(
                gross_income=to_decimal(gross_salary),
                deductions_80c=to_decimal(inputs.get("deductions_80c", 0)),
                deductions_80d=to_decimal(inputs.get("deductions_80d", 0)),
                nps_80ccd_1b=to_decimal(inputs.get("nps_80ccd_1b", 0)),
                home_loan_interest_24b=to_decimal(inputs.get("home_loan_interest_24b", 0)),
                hra_exemption=to_decimal(inputs.get("hra_exemption", 0)),
                other_deductions=to_decimal(inputs.get("other_deductions", 0)),
                assessment_year=rules["assessment_year"],
                custom_rules=custom_rules,
            )

        adjusted_taxable_ltcg = taxable_equity_ltcg
        adjusted_stcg = adjusted_equity_stcg
        cost_basis_status = "INCOMPLETE_COST_BASIS" if unmatched_sell_lots else "COMPLETE"
        return {
            "disclaimer": build_disclaimer(rules),
            "assessmentYear": rules["assessment_year"],
            "financialYear": rules["financial_year"],
            "fiscalYearStart": rules["fy_start"],
            "fiscalYearEnd": rules["fy_end"],
            "taxSlabRate": float(slab_rate_dec),
            "taxRulesVersion": rules["version"],
            "statuteReference": rules["statute_reference"],
            "isCustomized": rules["is_customized"],
            "costBasisStatus": cost_basis_status,
            "verifiedTaxReady": len(unmatched_sell_lots) == 0 and len(review_required_realized_trades) == 0,
            "unmatchedSellLots": unmatched_sell_lots,
            "reviewRequiredRealizedTrades": review_required_realized_trades,
            "estimatedUnmatchedSummary": {
                "count": len(unmatched_sell_lots),
                "totalProceeds": float(quantize_currency(total_unmatched_sell_proceeds)),
                "referenceEstimatedGain": float(quantize_currency(total_reference_estimated_gain)),
                "includedInDefinitiveTax": False,
            },
            "realized": {
                "equityLtcgGain": float(quantize_currency(equity_ltcg_gain)),
                "equityLtcgTaxable": float(quantize_currency(adjusted_taxable_ltcg)),
                "equityLtcgTax": float(quantize_currency(equity_ltcg_tax)),
                "equityStcgGain": float(quantize_currency(adjusted_stcg)),
                "equityStcgTax": float(quantize_currency(equity_stcg_tax)),
                "nonEquityLtcgGain": float(quantize_currency(non_equity_ltcg_gain)),
                "nonEquityLtcgTax": float(quantize_currency(non_equity_ltcg_tax)),
                "debtGain": float(quantize_currency(debt_gain)),
                "debtTax": float(quantize_currency(debt_tax)),
                "bullionLtcgGain": float(quantize_currency(bullion_ltcg_gain)),
                "bullionLtcgTax": float(quantize_currency(bullion_ltcg_tax)),
                "bullionStcgGain": float(quantize_currency(bullion_stcg_gain)),
                "bullionStcgTax": float(quantize_currency(bullion_stcg_tax)),
                "bondsLtcgGain": float(quantize_currency(bonds_ltcg_gain)),
                "bondsLtcgTax": float(quantize_currency(bonds_ltcg_tax)),
                "bondsStcgGain": float(quantize_currency(bonds_stcg_gain)),
                "bondsStcgTax": float(quantize_currency(bonds_stcg_tax)),
                "cryptoGain": float(quantize_currency(crypto_gain)),
                "cryptoLosses": float(quantize_currency(crypto_losses)),
                "cryptoTax": float(quantize_currency(crypto_tax)),
                "fnoIncome": float(quantize_currency(fno_income)),
                "fnoTax": float(quantize_currency(fno_tax)),
                "totalRealizedGains": float(quantize_currency(total_realized_gains)),
                "totalEstimatedTax": float(quantize_currency(total_estimated_tax)),
            },
            "harvestingOpportunities": harvesting_opportunities,
            "potentialUnverifiedHoldingCandidates": potential_unverified_holding_candidates,
            "reviewRequiredCandidates": review_required_candidates,
            "potentialUnverifiedHoldingLoss": float(quantize_currency(potential_unverified_loss)),
            "totalHarvestableLoss": float(quantize_currency(total_harvestable_loss)),
            "totalPotentialTaxSavings": float(quantize_currency(total_potential_tax_savings)),
            "regimeComparison": regime_comparison,
            "advice": advice,
        }

    def _calculate_progressive_slab_tax(
        self,
        taxable_income: Decimal,
        slabs: List[Tuple[Optional[Decimal], Decimal]],
    ) -> Decimal:
        """Calculates slab tax dynamically across ordered progressive brackets."""
        if taxable_income <= Decimal("0.00") or not slabs:
            return Decimal("0.00")
        tax = Decimal("0.00")
        prev_cap = Decimal("0.00")
        for up_to, rate in slabs:
            if taxable_income <= prev_cap:
                break
            upper = taxable_income if up_to is None else min(taxable_income, up_to)
            band_width = max(Decimal("0.00"), upper - prev_cap)
            tax += band_width * rate
            if up_to is None:
                break
            prev_cap = up_to
        return tax

    def _calculate_new_regime_base_tax(
        self,
        taxable_income: Decimal,
        slabs: Optional[List[Tuple[Optional[Decimal], Decimal]]] = None,
    ) -> Decimal:
        """Calculates New Regime (Section 115BAC) slab tax before rebate, surcharge and cess."""
        active_slabs = slabs if slabs is not None else TAX_RULES_BY_AY[LATEST_STATUTORY_AY]["new_regime"]["slabs"]
        return self._calculate_progressive_slab_tax(taxable_income, active_slabs)

    def _calculate_old_regime_base_tax(
        self,
        taxable_income: Decimal,
        slabs: Optional[List[Tuple[Optional[Decimal], Decimal]]] = None,
    ) -> Decimal:
        """Calculates Old Regime slab tax before rebate, surcharge and cess."""
        active_slabs = slabs if slabs is not None else OLD_REGIME_STANDARD["slabs"]
        return self._calculate_progressive_slab_tax(taxable_income, active_slabs)

    def _calculate_surcharge_with_marginal_relief(
        self,
        taxable_income: Decimal,
        base_tax: Decimal,
        is_new_regime: bool,
        slabs: Optional[List[Tuple[Optional[Decimal], Decimal]]] = None,
    ) -> Tuple[Decimal, Decimal]:
        """
        Calculates Surcharge on high net worth incomes and applies statutory Marginal Relief.
        Returns (final_surcharge, marginal_relief_amount).
        """
        if taxable_income <= Decimal("5000000.00"):
            return Decimal("0.00"), Decimal("0.00")

        base_calc = (
            (lambda inc: self._calculate_new_regime_base_tax(inc, slabs=slabs))
            if is_new_regime
            else (lambda inc: self._calculate_old_regime_base_tax(inc, slabs=slabs))
        )

        # 1. Determine nominal surcharge rate
        if taxable_income <= Decimal("10000000.00"):
            nominal_rate = Decimal("0.10")
            threshold = Decimal("5000000.00")
            tax_at_threshold = base_calc(threshold)
            prior_surcharge_at_threshold = Decimal("0.00")
        elif taxable_income <= Decimal("20000000.00"):
            nominal_rate = Decimal("0.15")
            threshold = Decimal("10000000.00")
            tax_at_threshold = base_calc(threshold)
            prior_surcharge_at_threshold = tax_at_threshold * Decimal("0.10")
        elif taxable_income <= Decimal("50000000.00"):
            nominal_rate = Decimal("0.25")
            threshold = Decimal("20000000.00")
            tax_at_threshold = base_calc(threshold)
            prior_surcharge_at_threshold = tax_at_threshold * Decimal("0.15")
        else:
            # > 5 Crores: New Regime caps surcharge at 25%; Old Regime charges 37%
            nominal_rate = Decimal("0.25") if is_new_regime else Decimal("0.37")
            threshold = Decimal("50000000.00")
            tax_at_threshold = base_calc(threshold)
            prior_surcharge_at_threshold = tax_at_threshold * Decimal("0.25")

        nominal_surcharge = base_tax * nominal_rate

        # Marginal Relief Rule:
        # Total (tax + surcharge) shall not exceed (tax + surcharge on threshold) + (income - threshold)
        max_payable = (tax_at_threshold + prior_surcharge_at_threshold) + (taxable_income - threshold)
        total_under_nominal = base_tax + nominal_surcharge

        if total_under_nominal > max_payable:
            surcharge_relief = total_under_nominal - max_payable
            final_surcharge = max(Decimal("0.00"), nominal_surcharge - surcharge_relief)
            return quantize_currency(final_surcharge), quantize_currency(surcharge_relief)
        else:
            return quantize_currency(nominal_surcharge), Decimal("0.00")

    def compare_regimes(
        self,
        gross_income: Decimal,
        deductions_80c: Decimal = Decimal("0.00"),
        deductions_80d: Decimal = Decimal("0.00"),
        nps_80ccd_1b: Decimal = Decimal("0.00"),
        nps_80ccd_2: Decimal = Decimal("0.00"),
        home_loan_interest_24b: Decimal = Decimal("0.00"),
        hra_exemption: Decimal = Decimal("0.00"),
        other_deductions: Decimal = Decimal("0.00"),
        assessment_year: Optional[str] = None,
        custom_rules: Optional[Dict[str, Any]] = None,
    ) -> Dict[str, Any]:
        """
        Versioned Old vs New Tax Regime Comparator across Financial/Assessment Years.
        Calculates tax liability under both regimes with Section 87A rebate,
        Section 87A marginal relief, Section 80CCD(2) Corporate NPS deductions,
        and High-Net-Worth Surcharge with Marginal Relief.
        """
        rules = resolve_tax_rules(assessment_year, custom_rules)
        new_cfg = rules["new_regime"]
        old_cfg = rules["old_regime"]
        cess_rate = Decimal("0.04")

        gross_income = max(Decimal("0.00"), to_decimal(gross_income))
        deductions_80c = max(Decimal("0.00"), to_decimal(deductions_80c))
        deductions_80d = max(Decimal("0.00"), to_decimal(deductions_80d))
        nps_80ccd_1b = max(Decimal("0.00"), to_decimal(nps_80ccd_1b))
        nps_80ccd_2 = max(Decimal("0.00"), to_decimal(nps_80ccd_2))
        home_loan_interest_24b = max(Decimal("0.00"), to_decimal(home_loan_interest_24b))
        hra_exemption = max(Decimal("0.00"), to_decimal(hra_exemption))
        other_deductions = max(Decimal("0.00"), to_decimal(other_deductions))

        # ---------------------------------------------------------
        # 1. New Tax Regime (Section 115BAC / Income-tax Act 2025)
        # ---------------------------------------------------------
        new_std_deduction = new_cfg["standard_deduction"]
        new_taxable_income = max(Decimal("0.00"), gross_income - new_std_deduction - nps_80ccd_2)

        new_base_tax = self._calculate_new_regime_base_tax(new_taxable_income, slabs=new_cfg["slabs"])
        new_marginal_relief_87a = Decimal("0.00")
        new_rebate_87a = Decimal("0.00")

        new_rebate_limit = new_cfg["rebate_87a_max_income"]
        new_rebate_cap = new_cfg["rebate_87a_max_amount"]

        # Section 87A Rebate & Marginal Relief
        if new_taxable_income <= new_rebate_limit:
            new_rebate_87a = min(new_base_tax, new_rebate_cap)
            new_tax_after_87a = max(Decimal("0.00"), new_base_tax - new_rebate_87a)
        elif new_cfg.get("marginal_relief_87a", True):
            # Proviso to Section 87A: tax payable shall not exceed (taxable_income - rebate_limit)
            excess_income_over_limit = new_taxable_income - new_rebate_limit
            if new_base_tax > excess_income_over_limit:
                new_marginal_relief_87a = new_base_tax - excess_income_over_limit
                new_tax_after_87a = excess_income_over_limit
            else:
                new_tax_after_87a = new_base_tax
        else:
            new_tax_after_87a = new_base_tax

        # Surcharge on High Net Worth Incomes
        new_surcharge, new_surcharge_relief = self._calculate_surcharge_with_marginal_relief(
            new_taxable_income, new_tax_after_87a, is_new_regime=True, slabs=new_cfg["slabs"]
        )

        new_tax_with_surcharge = new_tax_after_87a + new_surcharge
        new_cess = quantize_currency(new_tax_with_surcharge * cess_rate)
        new_total_tax = new_tax_with_surcharge + new_cess

        # ---------------------------------------------------------
        # 2. Old Tax Regime
        # ---------------------------------------------------------
        old_std_deduction = old_cfg["standard_deduction"]
        capped_80c = min(deductions_80c, Decimal("150000.00"))
        capped_80d = min(deductions_80d, Decimal("100000.00"))
        capped_nps = min(nps_80ccd_1b, Decimal("50000.00"))
        capped_24b = min(home_loan_interest_24b, Decimal("200000.00"))

        total_old_deductions = (
            old_std_deduction
            + capped_80c
            + capped_80d
            + capped_nps
            + nps_80ccd_2
            + capped_24b
            + hra_exemption
            + other_deductions
        )

        old_taxable_income = max(Decimal("0.00"), gross_income - total_old_deductions)
        old_base_tax = self._calculate_old_regime_base_tax(old_taxable_income, slabs=old_cfg["slabs"])
        old_rebate_87a = Decimal("0.00")

        old_rebate_limit = old_cfg["rebate_87a_max_income"]
        old_rebate_cap = old_cfg["rebate_87a_max_amount"]

        # Section 87A Rebate for Old Regime (up to 5L)
        if old_taxable_income <= old_rebate_limit:
            old_rebate_87a = min(old_base_tax, old_rebate_cap)
            old_tax_after_87a = max(Decimal("0.00"), old_base_tax - old_rebate_87a)
        else:
            old_tax_after_87a = old_base_tax

        # Surcharge on High Net Worth Incomes (Old Regime)
        old_surcharge, old_surcharge_relief = self._calculate_surcharge_with_marginal_relief(
            old_taxable_income, old_tax_after_87a, is_new_regime=False, slabs=old_cfg["slabs"]
        )

        old_tax_with_surcharge = old_tax_after_87a + old_surcharge
        old_cess = quantize_currency(old_tax_with_surcharge * cess_rate)
        old_total_tax = old_tax_with_surcharge + old_cess

        # ---------------------------------------------------------
        # 3. Recommendation & Savings
        # ---------------------------------------------------------
        if new_total_tax < old_total_tax:
            recommended_regime = "NEW_REGIME"
            savings_amount = old_total_tax - new_total_tax
            advice_summary = (
                f"New Tax Regime saves ₹{savings_amount:,.2f} under {rules['version']} "
                f"(₹{new_std_deduction:,.0f} standard deduction, Section 87A relief up to ₹{new_rebate_limit:,.0f})."
            )
        elif old_total_tax < new_total_tax:
            recommended_regime = "OLD_REGIME"
            savings_amount = new_total_tax - old_total_tax
            advice_summary = (
                f"Old Tax Regime saves ₹{savings_amount:,.2f} due to high deductions "
                f"(₹{total_old_deductions:,.2f} total claimed across 80C, 80D, HRA, and Home Loan)."
            )
        else:
            recommended_regime = "EQUAL"
            savings_amount = Decimal("0.00")
            advice_summary = "Both tax regimes yield the exact same tax liability."

        return {
            "assessmentYear": rules["assessment_year"],
            "financialYear": rules["financial_year"],
            "taxRulesVersion": rules["version"],
            "statuteReference": rules["statute_reference"],
            "recommendedRegime": recommended_regime,
            "savingsAmount": float(quantize_currency(savings_amount)),
            "advice": advice_summary,
            "newRegime": {
                "grossIncome": float(quantize_currency(gross_income)),
                "standardDeduction": float(quantize_currency(new_std_deduction)),
                "corporateNpsDeduction": float(quantize_currency(nps_80ccd_2)),
                "taxableIncome": float(quantize_currency(new_taxable_income)),
                "baseIncomeTax": float(quantize_currency(new_base_tax)),
                "section87aRebate": float(quantize_currency(new_rebate_87a)),
                "section87aMarginalRelief": float(quantize_currency(new_marginal_relief_87a)),
                "taxAfterRebate": float(quantize_currency(new_tax_after_87a)),
                "surcharge": float(quantize_currency(new_surcharge)),
                "surchargeMarginalRelief": float(quantize_currency(new_surcharge_relief)),
                "cess": float(quantize_currency(new_cess)),
                "totalTax": float(quantize_currency(new_total_tax)),
                "effectiveRatePercent": float(safe_percentage(new_total_tax, gross_income)),
            },
            "oldRegime": {
                "grossIncome": float(quantize_currency(gross_income)),
                "standardDeduction": float(quantize_currency(old_std_deduction)),
                "corporateNpsDeduction": float(quantize_currency(nps_80ccd_2)),
                "totalDeductions": float(quantize_currency(total_old_deductions)),
                "taxableIncome": float(quantize_currency(old_taxable_income)),
                "baseIncomeTax": float(quantize_currency(old_base_tax)),
                "section87aRebate": float(quantize_currency(old_rebate_87a)),
                "taxAfterRebate": float(quantize_currency(old_tax_after_87a)),
                "surcharge": float(quantize_currency(old_surcharge)),
                "surchargeMarginalRelief": float(quantize_currency(old_surcharge_relief)),
                "cess": float(quantize_currency(old_cess)),
                "totalTax": float(quantize_currency(old_total_tax)),
                "effectiveRatePercent": float(safe_percentage(old_total_tax, gross_income)),
            },
        }
