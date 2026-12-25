"""
Statutory Indian Tax Policy, Regime Tables & Override Validation.
Shared by TaxEngine and holding horizon classifiers.
"""

import json
import re
from datetime import datetime
from decimal import Decimal
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

from ..core.exceptions import InvalidFinancialDataError
from ..core.precision import to_decimal
from ..core.validators import IST_TIMEZONE, now_ist


_TAX_POLICY_PATH = Path(__file__).resolve().parent.parent / "config" / "tax_policy.json"
with _TAX_POLICY_PATH.open("r", encoding="utf-8") as _f:
    _TAX_POLICY = json.load(_f)


def _decode_regime_cfg(raw: Dict[str, Any]) -> Dict[str, Any]:
    return {
        "standard_deduction": Decimal(str(raw["standard_deduction"])),
        "rebate_87a_max_income": Decimal(str(raw["rebate_87a_max_income"])),
        "rebate_87a_max_amount": Decimal(str(raw["rebate_87a_max_amount"])),
        "marginal_relief_87a": bool(raw["marginal_relief_87a"]),
        "slabs": [
            (Decimal(str(limit)) if limit is not None else None, Decimal(str(rate)))
            for limit, rate in raw["slabs"]
        ],
    }


OLD_REGIME_STANDARD = _decode_regime_cfg(_TAX_POLICY["old_regime_standard"])
BUDGET_2025_NEW_REGIME = _decode_regime_cfg(_TAX_POLICY["budget_2025_new_regime"])
# Explicit rule table for Tax Year 2026-27 (AY 2027-28) under Income-tax Act, 2025
# & Union Budget 2026 (Sec 202 new regime slabs; decoupled from BUDGET_2025_NEW_REGIME).
BUDGET_2026_NEW_REGIME = _decode_regime_cfg(_TAX_POLICY["budget_2026_new_regime"])

_CRYPTO_VDA_RAW = _TAX_POLICY["crypto_vda_default"]
_CRYPTO_VDA_DEFAULT = {
    "flat_rate": Decimal(str(_CRYPTO_VDA_RAW["flat_rate"])),
    "cess_rate": Decimal(str(_CRYPTO_VDA_RAW["cess_rate"])),
    "effective_rate": Decimal(str(_CRYPTO_VDA_RAW["effective_rate"])),
    "allow_loss_setoff": bool(_CRYPTO_VDA_RAW["allow_loss_setoff"]),
}

_POST_RAW = _TAX_POLICY["post_2024_cap_gains"]
_POST_2024_CAP_GAINS = {
    "equity": {
        "holding_threshold_days": int(_POST_RAW["equity"]["holding_threshold_days"]),
        "stcg_rate": Decimal(str(_POST_RAW["equity"]["stcg_rate"])),
        "ltcg_rate": Decimal(str(_POST_RAW["equity"]["ltcg_rate"])),
        "ltcg_exemption_limit": Decimal(str(_POST_RAW["equity"]["ltcg_exemption_limit"])),
    },
    "debt_mutual_funds": dict(_POST_RAW["debt_mutual_funds"]),
    "bullion": {
        "holding_threshold_days": int(_POST_RAW["bullion"]["holding_threshold_days"]),
        "stcg_rate": str(_POST_RAW["bullion"]["stcg_rate"]),
        "ltcg_rate": Decimal(str(_POST_RAW["bullion"]["ltcg_rate"])),
    },
    "bonds_listed": {
        "holding_threshold_days": int(_POST_RAW["bonds_listed"]["holding_threshold_days"]),
        "stcg_rate": str(_POST_RAW["bonds_listed"]["stcg_rate"]),
        "ltcg_rate": Decimal(str(_POST_RAW["bonds_listed"]["ltcg_rate"])),
    },
    "crypto_vda": _CRYPTO_VDA_DEFAULT,
    "fno_derivatives": dict(_POST_RAW["fno_derivatives"]),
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


_REGIME_REFS = {
    "budget_2025_new_regime": BUDGET_2025_NEW_REGIME,
    "budget_2026_new_regime": BUDGET_2026_NEW_REGIME,
}


def _build_ay_entry(ay_raw: Dict[str, Any]) -> Dict[str, Any]:
    cap_base = (
        {
            "equity": dict(_POST_2024_CAP_GAINS["equity"]),
            "debt_mutual_funds": dict(_POST_2024_CAP_GAINS["debt_mutual_funds"]),
            "bullion": dict(_POST_2024_CAP_GAINS["bullion"]),
            "bonds_listed": dict(_POST_2024_CAP_GAINS["bonds_listed"]),
            "crypto_vda": _CRYPTO_VDA_DEFAULT,
            "fno_derivatives": dict(_POST_2024_CAP_GAINS["fno_derivatives"]),
        }
        if ay_raw.get("use_post_2024_cap_gains")
        else {
            "equity": {
                "holding_threshold_days": int(ay_raw["equity"]["holding_threshold_days"]),
                "stcg_rate": Decimal(str(ay_raw["equity"]["stcg_rate"])),
                "ltcg_rate": Decimal(str(ay_raw["equity"]["ltcg_rate"])),
                "ltcg_exemption_limit": Decimal(str(ay_raw["equity"]["ltcg_exemption_limit"])),
            },
            "debt_mutual_funds": {"tax_treatment": "SLAB_RATE"},
            "bullion": {
                "holding_threshold_days": int(ay_raw["bullion"]["holding_threshold_days"]),
                "stcg_rate": str(ay_raw["bullion"]["stcg_rate"]),
                "ltcg_rate": Decimal(str(ay_raw["bullion"]["ltcg_rate"])),
            },
            "bonds_listed": {
                "holding_threshold_days": int(ay_raw["bonds_listed"]["holding_threshold_days"]),
                "stcg_rate": str(ay_raw["bonds_listed"]["stcg_rate"]),
                "ltcg_rate": Decimal(str(ay_raw["bonds_listed"]["ltcg_rate"])),
            },
            "crypto_vda": _CRYPTO_VDA_DEFAULT,
            "fno_derivatives": {"tax_treatment": "SLAB_RATE"},
        }
    )
    if "new_regime_ref" in ay_raw:
        new_regime = _REGIME_REFS[ay_raw["new_regime_ref"]]
    else:
        new_regime = _decode_regime_cfg(ay_raw["new_regime"])

    return {
        **cap_base,
        "assessment_year": ay_raw["assessment_year"],
        "financial_year": ay_raw["financial_year"],
        "version": ay_raw["version"],
        "statute_reference": ay_raw["statute_reference"],
        "effective_date": ay_raw["effective_date"],
        "statutory_verification_status": ay_raw.get("statutory_verification_status", "PENDING_EXTERNAL_CA_REVIEW"),
        "is_advisory_only": bool(ay_raw.get("is_advisory_only", True)),
        "official_source_urls": list(ay_raw.get("official_source_urls") or []),
        "new_regime": new_regime,
        "old_regime": OLD_REGIME_STANDARD,
    }


TAX_RULES_BY_AY: Dict[str, Dict[str, Any]] = {
    ay_key: _build_ay_entry(ay_raw)
    for ay_key, ay_raw in _TAX_POLICY["assessment_years"].items()
}

# Retained for backward compatibility with existing callers/tests
BUDGET_2024_TAX_RULES = _clone_rules(TAX_RULES_BY_AY["2025-2026"])

LATEST_STATUTORY_AY = str(_TAX_POLICY["latest_statutory_ay"])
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
        resolved["statutory_verification_status"] = "PROJECTED_CARRY_FORWARD"
        resolved["is_advisory_only"] = True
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
