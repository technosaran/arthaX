"""
Financial Calculation Engine - Multi-Bank UPI & Payment Narration Parser
Supports structured UPI/P2M/P2P, SBI UPI/DR/CR, HDFC hyphenated UPI, ICICI, Axis, Kotak,
plus NEFT/IMPS/RTGS counterparty and RRN/UTR extraction across Indian bank narrations.
"""

import re
from typing import Optional, Dict, Any

KNOWN_MERCHANTS = {
    "SWIGGY": "Swiggy",
    "ZOMATO": "Zomato",
    "AMAZON": "Amazon",
    "FLIPKART": "Flipkart",
    "BLINKIT": "Blinkit",
    "ZEPTO": "Zepto",
    "INSTAMART": "Swiggy Instamart",
    "BIGBASKET": "BigBasket",
    "UBER": "Uber",
    "OLA": "Ola Cabs",
    "RAPIDO": "Rapido",
    "NETFLIX": "Netflix",
    "SPOTIFY": "Spotify",
    "AIRTEL": "Airtel",
    "JIO": "Reliance Jio",
    "CRED": "CRED",
    "ZERODHA": "Zerodha",
    "GROWW": "Groww",
    "IRCTC": "IRCTC",
    "INDIGO": "IndiGo",
    "MYNTRA": "Myntra",
    "DMART": "DMart",
    "APOLLO": "Apollo Pharmacy",
    "NOBROKER": "NoBroker",
    "KFC": "KFC",
    "STARBUCKS": "Starbucks",
    "DOMINOS": "Domino's Pizza",
    "MCDONALDS": "McDonald's",
    "BOOKMYSHOW": "BookMyShow",
    "BLUSMART": "BluSmart",
    "NAMMA YATRI": "Namma Yatri",
    "PHARMEASY": "PharmEasy",
    "1MG": "Tata 1mg",
}

KNOWN_ACRONYMS = {"KFC", "PVR", "SBI", "HDFC", "ICICI", "LIC", "ATM", "DTH", "EMI", "ACT", "LPG", "SMS", "GST", "BSNL", "MTNL", "BPCL", "HPCL", "IOCL"}

KNOWN_BANK_CODES = {
    "SBIN", "HDFC", "ICIC", "UTIB", "KKBK", "IDIB", "PUNB", "BARB",
    "CNRB", "UBIN", "INDB", "IDFB", "YESB", "FDRL", "RATN", "SCBL",
    "HSBC", "CITI", "AMEX", "AIRP", "PYTM",
}


def clean_upi_counterparty(raw: str) -> str:
    """Cleans counterparty name by removing noisy UPI suffixes and numeric codes."""
    if not raw:
        return ""
    s = re.sub(
        r"\b(PAY\s*TO|PAID\s*TO|TRANSFER\s*TO|SENT\s*TO|PAID|UPI|NONE|INET|POS)\b",
        "",
        raw,
        flags=re.IGNORECASE,
    )
    s = re.sub(r"\b\d{8,}\b", "", s)
    s = " ".join(s.replace("_", " ").split()).strip(" -/")
    if not s:
        return ""
    for kw, formatted in KNOWN_MERCHANTS.items():
        if re.search(rf"\b{re.escape(kw)}\b", s.upper()):
            return formatted
    if s.isupper():
        words = s.split()
        if len(words) == 1 and words[0] in KNOWN_ACRONYMS:
            return words[0]
        return " ".join(w if w in KNOWN_ACRONYMS else w.title() for w in words)
    return s


def _looks_like_bank_code(token: str) -> bool:
    clean = re.sub(r"[^A-Z0-9]", "", token.upper())
    return clean in KNOWN_BANK_CODES or bool(re.match(r"^[A-Z]{4}0[A-Z0-9]{6}$", clean))


def parse_upi_narration(narration: str) -> Optional[Dict[str, Any]]:
    """
    Parses multi-dialect Indian bank UPI narrations.
    Examples handled:
    - Standard NPCI: UPI/P2M/631982736122/SWIGGY/swiggy@icici/PAYTOORDER
    - SBI: TO TRANSFER-UPI/DR/631982736122/SWIGGY/ICIC/swiggy@icici/UPI
    - HDFC: UPI-SWIGGY-SWIGGY@ICICI-ICIC0000123-631982736122-ORDER
    - ICICI: UPI/swiggy@icici/Swiggy Order/631982736122
    - Kotak: UPI/631982736122/Swiggy/swiggy@icici
    Returns structured dict or None if not a UPI narration.
    """
    if not narration:
        return None
    clean_narr = " ".join(str(narration).strip().split())
    upper = clean_narr.upper()

    # Prefer full VPA inside slash-delimited tokens (allows hyphens in handle, e.g. rahul-1@okaxis)
    vpa: Optional[str] = None
    if "/" in clean_narr:
        for seg in clean_narr.split("/"):
            seg_clean = seg.strip()
            seg_vpa = re.search(r"([a-zA-Z0-9._+-]{2,64}@[a-zA-Z0-9.-]{2,32})", seg_clean)
            if seg_vpa:
                vpa = seg_vpa.group(1).lower()
                break

    if not vpa:
        # Domain after '@' in UPI VPAs never contains '-', so match domain strictly without '-'
        raw_vpa_m = re.search(
            r"(?:^|[\s/\-])([a-zA-Z0-9._+]+(?:-[a-zA-Z0-9._+]{1,3})?@[a-zA-Z0-9.]{2,32})(?=$|[\s/\-])",
            clean_narr,
        )
        if raw_vpa_m:
            cand = raw_vpa_m.group(1).lower()
            local_part, dom_part = cand.split("@", 1)
            if "-" in local_part:
                head, tail = local_part.rsplit("-", 1)
                # Only keep hyphen in VPA if tail is a short suffix (e.g. rahul-1@okaxis) and head isn't UPI/DR/CR
                if head.upper() in ("UPI", "DR", "CR", "POS", "ATM") or (len(tail) > 3 and not tail.isdigit()):
                    cand = f"{tail}@{dom_part}" if len(tail) >= 2 else ""
            if cand and len(cand.split("@", 1)[0]) >= 2:
                vpa = cand
        if not vpa:
            vpa_match = re.search(r"([a-zA-Z0-9._+]{2,64}@[a-zA-Z0-9.]{2,32})", clean_narr)
            if vpa_match:
                vpa = vpa_match.group(1).lower()

    is_upi = "UPI" in upper or bool(vpa)
    if not is_upi:
        return None

    mode = "P2M" if "P2M" in upper else ("P2P" if ("P2P" in upper or "P2A" in upper) else None)

    rrn: Optional[str] = None
    rrn_match = re.search(r"\b(\d{12})\b", clean_narr) or re.search(r"(?:UPI|RRN|UTR)[/:-](\d{9,16})\b", upper)
    if rrn_match:
        rrn = rrn_match.group(1)

    counterparty_name: Optional[str] = None
    note: Optional[str] = None

    # Branch 1: Slash-delimited format (NPCI / SBI / ICICI / Axis / Kotak)
    if "/" in clean_narr:
        # Locate the UPI token index cleanly even when prefixed like "TO TRANSFER-UPI/DR/..."
        raw_parts = [p.strip() for p in clean_narr.split("/") if p.strip()]
        upi_idx = next((idx for idx, part in enumerate(raw_parts) if "UPI" in part.upper()), 0)
        parts = raw_parts[upi_idx:]

        if len(parts) >= 4 and parts[1].upper() in ("P2M", "P2P", "P2A"):
            # NPCI standard: UPI / P2M / RRN / Counterparty / VPA / Note
            mode = "P2M" if parts[1].upper() == "P2M" else "P2P"
            if not rrn and re.match(r"^\d{6,16}$", parts[2]):
                rrn = parts[2]
            raw_cp = parts[3]
            if (
                not raw_cp.isdigit()
                and "@" not in raw_cp
                and raw_cp.upper() not in ("DR", "CR", "NA")
                and not _looks_like_bank_code(raw_cp)
            ):
                counterparty_name = raw_cp
            if len(parts) >= 5 and "@" in parts[4] and not vpa:
                vpa = parts[4].lower()
            if len(parts) >= 6:
                note = " ".join(parts[5:])
        else:
            # SBI / ICICI / Kotak / Axis slash variations
            candidate_names = []
            for p in parts[1:]:
                p_up = p.upper()
                if p_up in ("UPI", "DR", "CR", "P2M", "P2P", "P2A", "NA", "MB"):
                    continue
                if rrn and p == rrn:
                    continue
                if "@" in p or _looks_like_bank_code(p) or re.match(r"^\d{6,18}$", p):
                    continue
                candidate_names.append(p)
            if candidate_names:
                counterparty_name = clean_upi_counterparty(candidate_names[0]) or candidate_names[0]
            if len(candidate_names) > 1:
                note = " / ".join(candidate_names[1:])

    # Branch 2: Hyphen-delimited HDFC / IndusInd style: UPI-NAME-VPA-IFSC-RRN-NOTE
    elif "-" in clean_narr:
        narr_for_split = clean_narr
        if vpa:
            narr_for_split = re.sub(re.escape(vpa), " __VPA__ ", narr_for_split, flags=re.IGNORECASE)
        parts = [p.strip() for p in narr_for_split.split("-") if p.strip()]
        candidate_names = []
        for p in parts:
            p_up = p.upper()
            if p_up in ("UPI", "DR", "CR", "POS", "ATM", "__VPA__"):
                continue
            if rrn and p == rrn:
                continue
            if "@" in p or _looks_like_bank_code(p) or re.match(r"^\d{8,18}$", p):
                continue
            candidate_names.append(p)
        if candidate_names:
            counterparty_name = clean_upi_counterparty(candidate_names[0]) or candidate_names[0]
        if len(candidate_names) > 1:
            note = " ".join(candidate_names[1:])

    # Fallback counterparty from VPA prefix if name still missing
    if not counterparty_name and vpa:
        vpa_prefix = vpa.split("@")[0]
        if not vpa_prefix.isdigit():
            counterparty_name = clean_upi_counterparty(vpa_prefix.replace(".", " ")) or vpa_prefix

    return {
        "channel": "UPI",
        "mode": mode,
        "reference_number": rrn,
        "vpa": vpa,
        "counterparty_name": counterparty_name,
        "note": note,
    }
