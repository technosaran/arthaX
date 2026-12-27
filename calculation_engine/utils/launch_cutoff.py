"""
Live Launch Cutoff Guard (2027-01-01)

Prevents Gmail search queries, alert extractors, and statement parsers from
fetching or persisting pre-2027-01-01 data in live/dev/production runtimes.
"""

from __future__ import annotations

import os
import re
import sys
from datetime import datetime, timedelta, timezone
from typing import Any, Optional

LAUNCH_CUTOFF_DATE = "2027-01-01"
LAUNCH_CUTOFF_GMAIL_DATE = "2027/01/01"
_IST = timezone(timedelta(hours=5, minutes=30))


def is_launch_cutoff_active() -> bool:
    explicit = (os.getenv("ENFORCE_LAUNCH_CUTOFF") or "").strip()
    if explicit == "1":
        return True
    if explicit == "0":
        return False

    is_test_env = (
        bool(os.getenv("PYTEST_CURRENT_TEST"))
        or "pytest" in sys.modules
        or (os.getenv("NODE_ENV") or "").strip().lower() == "test"
        or (os.getenv("ARTHAX_ENV") or "").strip().lower() == "test"
    )
    return not is_test_env


def extract_iso_date_prefix(value: Any) -> Optional[str]:
    if value is None:
        return None
    if isinstance(value, datetime):
        dt = value if value.tzinfo else value.replace(tzinfo=_IST)
        return dt.astimezone(_IST).strftime("%Y-%m-%d")

    raw = str(value).strip()
    if not raw:
        return None

    m = re.match(r"^(\d{4})[-/](\d{2})[-/](\d{2})(?:$|T|\s)", raw)
    if m and not re.search(r"(?:Z|[+-]\d{2}:?\d{2})$", raw, re.IGNORECASE):
        return f"{m.group(1)}-{m.group(2)}-{m.group(3)}"

    try:
        normalized_iso = raw[:-1] + "+00:00" if raw.endswith(("Z", "z")) else raw
        dt = datetime.fromisoformat(normalized_iso)
        if dt.tzinfo is None:
            dt = dt.replace(tzinfo=_IST)
        return dt.astimezone(_IST).strftime("%Y-%m-%d")
    except ValueError:
        pass

    if m:
        return f"{m.group(1)}-{m.group(2)}-{m.group(3)}"
    return None


def is_before_launch_cutoff(value: Any) -> bool:
    if not is_launch_cutoff_active():
        return False
    iso = extract_iso_date_prefix(value)
    if not iso:
        return False
    return iso < LAUNCH_CUTOFF_DATE


def clamp_after_date(after_date: Optional[str]) -> Optional[str]:
    if not is_launch_cutoff_active():
        return after_date
    if not after_date or not str(after_date).strip():
        return LAUNCH_CUTOFF_GMAIL_DATE

    clean = str(after_date).strip()
    uses_slash = "/" in clean
    iso = extract_iso_date_prefix(clean)
    if not iso or iso < LAUNCH_CUTOFF_DATE:
        return LAUNCH_CUTOFF_GMAIL_DATE if uses_slash else LAUNCH_CUTOFF_DATE
    return clean


def enforce_query_after_cutoff(query: str) -> str:
    """
    Ensures any Gmail search query (including custom_query) enforces after:2027/01/01
    when the launch cutoff is active.
    """
    if not is_launch_cutoff_active():
        return query

    def _replace_after(match: re.Match[str]) -> str:
        clamped = clamp_after_date(match.group(1)) or LAUNCH_CUTOFF_GMAIL_DATE
        return f"after:{clamped}"

    if re.search(r"\bafter:\d{4}[/-]\d{2}[/-]\d{2}\b", query):
        updated = re.sub(r"\bafter:(\d{4}[/-]\d{2}[/-]\d{2})\b", _replace_after, query)
    else:
        updated = f"{query} after:{LAUNCH_CUTOFF_GMAIL_DATE}".strip()

    # Strip relative/upper-bound lookbacks like newer_than:1y, older_than:1y, before:YYYY/MM/DD
    # so caller queries cannot narrow or contradict the enforced launch floor.
    updated = re.sub(r"\b(?:newer_than|older_than|before):\S+\s*", "", updated, flags=re.IGNORECASE).strip()
    return updated
