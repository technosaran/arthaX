"""
Shared USD/INR FX Policy Loader & Resolver.
Reads the canonical FX fallback configuration from calculation_engine/config/fx_policy.json
so Python and TypeScript engines enforce identical unavailable/staleness semantics.
"""

from __future__ import annotations

import json
from dataclasses import dataclass
from datetime import datetime, timezone
from decimal import Decimal
from functools import lru_cache
from pathlib import Path
from typing import Any, Dict, Optional

from .precision import quantize_currency, to_decimal

_FX_POLICY_PATH = Path(__file__).resolve().parent.parent / "config" / "fx_policy.json"


@lru_cache(maxsize=1)
def get_fx_policy() -> Dict[str, Any]:
    with _FX_POLICY_PATH.open("r", encoding="utf-8") as fh:
        return json.load(fh)


@dataclass(frozen=True)
class FxResolution:
    rate: Optional[Decimal]
    rate_str: Optional[str]
    available: bool
    source: str
    timestamp: Optional[str]
    age_hours: Optional[float]
    is_stale: bool
    fallback_policy: str
    warning: Optional[str]


def resolve_usd_inr_fx(
    raw_fx: Any,
    raw_source: Any = None,
    raw_timestamp: Any = None,
    has_crypto: bool = False,
) -> FxResolution:
    """
    Resolve USD/INR FX rate according to the shared fx_policy.json contract.
    When no valid positive rate is supplied (or source is explicitly UNAVAILABLE),
    marks FX as unavailable rather than substituting a stale hardcoded rate.
    """
    policy = get_fx_policy()
    sources = policy.get("sources", {})
    unavailable_source = str(sources.get("unavailable", "UNAVAILABLE"))
    explicit_source = str(sources.get("explicit", "EXPLICIT"))
    fallback_policy = str(policy.get("fallback_policy", "UNAVAILABLE"))
    stale_threshold_hours = float(policy.get("stale_threshold_hours", 24))
    allow_hardcoded = bool(policy.get("allow_hardcoded_fallback", False))
    hardcoded_rate = policy.get("hardcoded_fallback_rate")

    source_str = str(raw_source).strip() if raw_source is not None and str(raw_source).strip() else ""
    parsed_rate = to_decimal(raw_fx, default="0.00", strict=False) if raw_fx is not None else Decimal("0.00")
    explicitly_unavailable = source_str.upper() == unavailable_source.upper()

    if explicitly_unavailable or parsed_rate <= Decimal("0"):
        if allow_hardcoded and hardcoded_rate is not None and to_decimal(hardcoded_rate, default="0", strict=False) > Decimal("0"):
            fallback_dec = to_decimal(hardcoded_rate)
            warning = (
                "Crypto INR valuation uses a configured fallback USD-INR rate and may not reflect live market FX."
                if has_crypto
                else None
            )
            return FxResolution(
                rate=fallback_dec,
                rate_str=str(quantize_currency(fallback_dec)),
                available=False,
                source=unavailable_source,
                timestamp=None,
                age_hours=None,
                is_stale=True,
                fallback_policy=fallback_policy,
                warning=warning,
            )

        warning = (
            "USD-INR FX rate is unavailable; crypto holdings are reported in USD only and excluded from INR totals."
            if has_crypto
            else None
        )
        return FxResolution(
            rate=None,
            rate_str=None,
            available=False,
            source=unavailable_source,
            timestamp=None,
            age_hours=None,
            is_stale=True,
            fallback_policy=fallback_policy,
            warning=warning,
        )

    fx_source = source_str or explicit_source
    fx_timestamp_raw = str(raw_timestamp).strip() if raw_timestamp is not None and str(raw_timestamp).strip() else None
    fx_is_stale = False
    fx_age_hours: Optional[float] = None

    if fx_timestamp_raw:
        try:
            parsed_fx_ts = datetime.fromisoformat(fx_timestamp_raw.replace("Z", "+00:00"))
            if parsed_fx_ts.tzinfo is None:
                parsed_fx_ts = parsed_fx_ts.replace(tzinfo=timezone.utc)
            fx_age_hours = round((datetime.now(timezone.utc) - parsed_fx_ts).total_seconds() / 3600.0, 2)
            if fx_age_hours > stale_threshold_hours:
                fx_is_stale = True
        except Exception:
            fx_is_stale = True

    warning: Optional[str] = None
    if has_crypto and fx_is_stale:
        if fx_age_hours is not None:
            warning = f"Crypto USD-INR FX rate is stale ({fx_age_hours}h old)."
        else:
            warning = "Crypto USD-INR FX rate timestamp is invalid or stale."

    return FxResolution(
        rate=parsed_rate,
        rate_str=str(quantize_currency(parsed_rate)),
        available=True,
        source=fx_source,
        timestamp=fx_timestamp_raw,
        age_hours=fx_age_hours,
        is_stale=fx_is_stale,
        fallback_policy=fallback_policy,
        warning=warning,
    )
