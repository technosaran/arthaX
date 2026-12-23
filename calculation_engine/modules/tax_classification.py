"""
Indian Income Tax Provenance Verification & Holding Horizon Classification.
Implements Section 50AA, Finance (No. 2) Act 2024, and AMFI/RTA provenance checks.
"""

import re
from datetime import date
from typing import Any, Dict, Optional, Tuple

from ..core.validators import now_ist, parse_iso_date
from .tax_rules_policy import get_current_indian_ay, resolve_tax_rules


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
