"""
Financial Calculation Engine - Multi-Bank UPI & Payment Narration Parser
Supports structured UPI/P2M/P2P, SBI UPI/DR/CR, HDFC hyphenated UPI, ICICI, Axis, Kotak,
plus NEFT/IMPS/RTGS/ACH counterparty and RRN/UTR extraction across Indian bank narrations.
"""

import re
from typing import Optional, Dict, Any
from .entity_database import is_merchant_qr_vpa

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
    "NYKAA": "Nykaa",
    "CROMA": "Croma",
    "DECATHLON": "Decathlon",
    "LENSKART": "Lenskart",
    "URBAN COMPANY": "Urban Company",
}

KNOWN_ACRONYMS = {
    "KFC", "PVR", "SBI", "HDFC", "ICICI", "LIC", "ATM", "DTH", "EMI", "ACT",
    "LPG", "SMS", "GST", "BSNL", "MTNL", "BPCL", "HPCL", "IOCL", "IRCTC",
    "CMC", "MIOT", "SIMS", "KIMS", "AIIMS", "JIPMER", "MRI", "CT",
}

_POS_TRUNCATION_EXPANSIONS = [
    (re.compile(r"\bHEA(?:L(?:TH?)?)?$", re.IGNORECASE), "Health"),
    (re.compile(r"\bHOSP(?:IT(?:AL?)?|I)?$", re.IGNORECASE), "Hospital"),
    (re.compile(r"\bPHARM(?:AC(?:Y)?)?$", re.IGNORECASE), "Pharmacy"),
    (re.compile(r"\bDIAG(?:NOST(?:ICS?)?)?$", re.IGNORECASE), "Diagnostics"),
    (re.compile(r"\bMED(?:ICALS?|IC)?$", re.IGNORECASE), "Medicals"),
    (re.compile(r"\bSUPMKT$", re.IGNORECASE), "Supermarket"),
]

KNOWN_BANK_CODES = {
    "SBIN", "HDFC", "ICIC", "UTIB", "KKBK", "IDIB", "PUNB", "BARB",
    "CNRB", "UBIN", "INDB", "IDFB", "YESB", "FDRL", "RATN", "SCBL",
    "HSBC", "CITI", "AMEX", "AIRP", "PYTM",
}

# Pre-compiled patterns for high-throughput narration parsing
_GATEWAY_PREFIX_RE = re.compile(
    r"^(?:RAZORPAY|RZPX|RZP|PAYU|PYU|PAYTM|CASHFREE|CF|BHARATPE|PINELABS|INSTAMOJO|INM|JUSPAY|STRIPE|GPAY|PP)\s*[*:/-]\s*",
    re.IGNORECASE,
)
_TRANSFER_ACTION_PREFIX_RE = re.compile(
    r"^(?:(?:TO|BY)\s+TRANSFER|(?:WDL|DEP)\s+TFR)\s*(?:[-:/]?\s*(?:ATM\s*(?:WDL|CARD|POS)?))?\s*[-:/]?\s*",
    re.IGNORECASE,
)
_NOISE_WORDS_RE = re.compile(
    r"\b(PAY\s*TO|PAID\s*TO|TRANSFER\s*TO|SENT\s*TO|PAYMENT\s+FROM|PAID|UPI|NONE|INET|POS|ECOM|PURCHASE|BY\s+ATM\s+CARD|ATM\s+CARD|ATM\s+WDL)\b",
    re.IGNORECASE,
)
_TRAILING_DR_CR_RE = re.compile(r"(?:[\s,./|()-]+)(?:DR|CR)\.?$", re.IGNORECASE)
_NOISE_SEGMENT_TOKENS = {
    "UPI", "DR", "CR", "P2M", "P2P", "P2A", "NA", "MB", "MOB",
    "TFR", "DEP", "DEP TFR", "DEP TFR UPI", "WDL", "WDL TFR", "WDL TFR UPI",
    "TRANSFER", "TRANSFER FROM", "TRANSFER TO", "TO TRANSFER UPI", "BY TRANSFER UPI",
    "TO TRANSFER POS", "WDL TFR POS", "POS PURCHASE", "DEBIT CARD", "CREDIT CARD",
    "ECOM", "PURCHASE", "NEFT", "IMPS", "RTGS", "ACH", "NACH", "INB", "IB", "POS",
    "ATM", "ATM WDL", "WDL TFR ATM", "ATM POS", "BY ATM CARD", "ATM CARD", "ATW",
}
_VIA_APP_RE = re.compile(r"^via\s+[a-z0-9\s._-]{2,32}$", re.IGNORECASE)
_LONG_DIGITS_RE = re.compile(r"\b\d{8,}\b")
_IFSC_RE = re.compile(r"^[A-Z]{4}0[A-Z0-9]{6}$")
_VPA_SEG_RE = re.compile(r"([a-zA-Z0-9._+-]{2,64}@[a-zA-Z0-9.-]{2,32})")
_VPA_DASH_RE = re.compile(
    r"(?:^|[\s/\-])([a-zA-Z0-9._+]+(?:-[a-zA-Z0-9._+]{1,3})?@[a-zA-Z0-9.]{2,32})(?=$|[\s/\-])"
)
_VPA_FALLBACK_RE = re.compile(r"([a-zA-Z0-9._+]{2,64}@[a-zA-Z0-9.]{2,32})")
_RRN_12_RE = re.compile(r"\b(\d{12})\b")
_RRN_TAG_RE = re.compile(r"(?:UPI|RRN|UTR)[/:-](\d{9,16})\b")
_DIGITS_6_16_RE = re.compile(r"^\d{6,16}$")
_DIGITS_6_18_RE = re.compile(r"^\d{6,18}$")
_DIGITS_8_18_RE = re.compile(r"^\d{8,18}$")
_KNOWN_MERCHANT_PATTERNS = [
    (re.compile(rf"\b{re.escape(kw)}\b"), formatted)
    for kw, formatted in sorted(KNOWN_MERCHANTS.items(), key=lambda kv: len(kv[0]), reverse=True)
]

# Non-UPI structured Indian bank transfers (NEFT / IMPS / RTGS / ACH / NACH)
_NEFT_RTGS_RE = re.compile(
    r"^(?:NEFT|RTGS)\s*(?:CR|DR)?[-/](?:([A-Z]{4}0[A-Z0-9]{6})[-/])?([A-Za-z0-9\s.&'()/-]{2,60}?)(?:[-/](?:REF|UTR)?([A-Za-z0-9]{6,22}))?$",
    re.IGNORECASE,
)
_IMPS_SLASH_RE = re.compile(
    r"^IMPS[-/](?:P2[AM][-/])?(\d{8,16})[-/](?:P2[AM][-/])?([^/-]{2,50})",
    re.IGNORECASE,
)
_ACH_NACH_RE = re.compile(
    r"^(?:NACH|ACH|ECS)\s*(?:DR|CR|D|C)?\s*[-/:]\s*([A-Za-z0-9\s.&'()-]{2,60}?)(?:[-/]\s*\d{4,})?$",
    re.IGNORECASE,
)
_CARD_POS_CUE_RE = re.compile(
    r"\b(?:POS|ECOM|DEBIT\s*CARD|CREDIT\s*CARD|ATM\s*[-/]?\s*POS|BY\s+ATM\s+CARD|ATM\s*CARD|ATM\s*PURCHASE|CARD\s*(?:PURCHASE|SWIPE|TXN|ENDING|[xX*]+\d{4})|PURCHASE)\b|\b(?:ATW|ATM)[/-](?=.*\b(?:POS|M\s*/?\s*S|HOSP|HEA|HEALTH|PHARM|CLINIC|HOTEL|RESTAURANT|MART|STORE)\b)",
    re.IGNORECASE,
)
_MESSRS_PREFIX_RE = re.compile(r"^(?:M\s*/\s*S|M\s+S)\s+", re.IGNORECASE)


def _expand_pos_truncation(text: str) -> str:
    s = text.strip()
    if not s:
        return s
    for pat, replacement in _POS_TRUNCATION_EXPANSIONS:
        if pat.search(s):
            s = pat.sub(replacement, s)
            break
    return s


def clean_upi_counterparty(raw: str) -> str:
    """Cleans counterparty name by stripping payment-gateway prefixes, noisy suffixes, and numeric codes."""
    if not raw:
        return ""
    s = _TRANSFER_ACTION_PREFIX_RE.sub("", raw.strip())
    s = _GATEWAY_PREFIX_RE.sub("", s)
    s = _NOISE_WORDS_RE.sub("", s)
    s = _TRAILING_DR_CR_RE.sub("", s)
    s = _LONG_DIGITS_RE.sub("", s)
    s = re.sub(r"\b(?:XX+|X{2,}|\*{2,})\d{2,6}\b", " ", s, flags=re.IGNORECASE)
    s = " ".join(s.replace("_", " ").split()).strip(" -,/*.")
    if not s or _is_noise_upi_segment(s):
        return ""
    s = _MESSRS_PREFIX_RE.sub("", s).strip()
    if not s or _is_noise_upi_segment(s):
        return ""
    s_up = s.upper()
    for pat, formatted in _KNOWN_MERCHANT_PATTERNS:
        if pat.search(s_up):
            return formatted
    if s.isupper():
        s_expanded = _expand_pos_truncation(s)
        words = s_expanded.split()
        if len(words) == 1 and words[0].upper() in KNOWN_ACRONYMS:
            return words[0].upper()
        return " ".join(w.upper() if w.upper() in KNOWN_ACRONYMS else w.title() for w in words)
    return _expand_pos_truncation(s)


def _strip_seg_noise(seg: str) -> str:
    s = _TRAILING_DR_CR_RE.sub("", seg.strip())
    return " ".join(s.split()).strip(" ,-/*.")


def _is_noise_upi_segment(seg: str) -> bool:
    stripped = _strip_seg_noise(seg)
    if not stripped:
        return True
    norm = re.sub(r"[^A-Z0-9\s]", " ", stripped.upper())
    norm = " ".join(norm.split())
    if not norm or norm in _NOISE_SEGMENT_TOKENS:
        return True
    if _VIA_APP_RE.match(stripped):
        return True
    return False


def _looks_like_bank_code(token: str) -> bool:
    clean = re.sub(r"[^A-Z0-9]", "", token.upper())
    return clean in KNOWN_BANK_CODES or bool(_IFSC_RE.match(clean))


def parse_bank_transfer_narration(narration: str) -> Optional[Dict[str, Any]]:
    """
    Parses structured Indian NEFT / RTGS / IMPS / ACH / NACH narrations
    when a transaction is not UPI, extracting channel, reference number, and counterparty_name.
    """
    if not narration:
        return None
    clean_narr = " ".join(str(narration).strip().split())
    upper = clean_narr.upper()

    m_imps = _IMPS_SLASH_RE.match(clean_narr)
    if m_imps:
        cp_raw = m_imps.group(2).strip()
        cp_clean = None if _looks_like_bank_code(cp_raw) else (clean_upi_counterparty(cp_raw) or cp_raw)
        return {
            "channel": "IMPS",
            "reference_number": m_imps.group(1),
            "counterparty_name": cp_clean,
        }

    m_neft = _NEFT_RTGS_RE.match(clean_narr)
    if m_neft:
        channel = "RTGS" if upper.startswith("RTGS") else "NEFT"
        cp_raw = (m_neft.group(2) or "").strip()
        # Strip trailing IFSC or reference segment from counterparty if captured together
        cp_parts = [p.strip() for p in re.split(r"[-/]", cp_raw) if p.strip() and not _looks_like_bank_code(p.strip()) and not _DIGITS_8_18_RE.match(p.strip())]
        cp_clean = clean_upi_counterparty(cp_parts[0]) if cp_parts else None
        return {
            "channel": channel,
            "reference_number": m_neft.group(3),
            "counterparty_name": cp_clean,
        }

    m_ach = _ACH_NACH_RE.match(clean_narr)
    if m_ach:
        cp_raw = m_ach.group(1).strip()
        cp_clean = clean_upi_counterparty(cp_raw) or cp_raw
        return {
            "channel": "NACH",
            "reference_number": None,
            "counterparty_name": cp_clean,
        }

    # IFSC-first slash-separated bank transfer (e.g. Indian Bank: SBIN0014619/R SARAN/..., CR)
    if "/" in clean_narr:
        slash_parts = [_strip_seg_noise(p) for p in clean_narr.split("/") if _strip_seg_noise(p)]
        if slash_parts and _IFSC_RE.match(re.sub(r"[^A-Z0-9]", "", slash_parts[0].upper())):
            ref_num = None
            cp_candidates: list[str] = []
            for p in slash_parts[1:]:
                if _DIGITS_6_18_RE.match(p):
                    if not ref_num:
                        ref_num = p
                    continue
                if "@" in p or _looks_like_bank_code(p) or _is_noise_upi_segment(p):
                    continue
                cleaned = clean_upi_counterparty(p)
                if cleaned:
                    cp_candidates.append(cleaned)
            channel = "NEFT" if "NEFT" in upper else ("IMPS" if "IMPS" in upper else ("RTGS" if "RTGS" in upper else "OTHER"))
            return {
                "channel": channel,
                "reference_number": ref_num,
                "counterparty_name": cp_candidates[0] if cp_candidates else None,
            }

    return None


def parse_card_pos_narration(narration: str) -> Optional[Dict[str, Any]]:
    """
    Extracts channel, reference number, and cleaned merchant name from POS / Debit Card /
    Credit Card / ECOM bank statement narrations (e.g. SBI 'WDL TFR POS 634513793001 M S SRI SAKTHI AMMA HEA',
    HDFC 'POS 432100XXXXXX3028 SRI SAKTHI AMMA HEA VELLORE', ICICI 'VPS/M S SRI SAKTHI/20261211/634513').
    """
    if not narration:
        return None
    clean_narr = " ".join(str(narration).strip().split())
    upper = clean_narr.upper()
    if "UPI" in upper or "@" in upper:
        return None
    if not _CARD_POS_CUE_RE.search(clean_narr) and not upper.startswith(("VPS/", "IPS/", "POS/", "POS-", "ECOM/", "ATW/", "ATM/POS", "ATM-POS")):
        return None

    ref_num: Optional[str] = None
    rrn_m = _RRN_12_RE.search(clean_narr) or re.search(r"\b(\d{6,16})\b", clean_narr)
    if rrn_m:
        ref_num = rrn_m.group(1)

    working = _TRANSFER_ACTION_PREFIX_RE.sub("", clean_narr).strip()
    if "/" in working:
        parts = [_strip_seg_noise(p) for p in working.split("/") if _strip_seg_noise(p)]
        cp_candidates: list[str] = []
        for p in parts:
            p_up = p.upper()
            if p_up in ("POS", "VPS", "IPS", "ECOM", "PURCHASE", "CARD", "DEBIT", "CREDIT", "DR", "CR", "ATM", "ATW", "ATM CARD", "BY ATM CARD", "ATM WDL"):
                continue
            if _DIGITS_6_18_RE.match(p) or re.match(r"^[xX*\d]{6,20}$", p):
                continue
            if _looks_like_bank_code(p) or _is_noise_upi_segment(p):
                continue
            cleaned = clean_upi_counterparty(p)
            if cleaned:
                cp_candidates.append(cleaned)
        if cp_candidates:
            return {
                "channel": "CARD",
                "reference_number": ref_num,
                "counterparty_name": cp_candidates[0],
            }

    # Space or hyphen-delimited POS narration: strip POS/ECOM/ATM-card/card mask/ref digits
    stripped = re.sub(
        r"\b(?:POS|VPS|IPS|ECOM|DEBIT\s*CARD|CREDIT\s*CARD|CARD\s*PURCHASE|PURCHASE|SWIPE|BY\s+ATM\s+CARD|ATM\s*CARD|ATM\s*[-/]?\s*POS|ATM\s*WDL|ATM|ATW)\b",
        " ",
        working,
        flags=re.IGNORECASE,
    )
    stripped = re.sub(r"\b[xX*\d]{4,}[xX*]+\d{2,4}\b", " ", stripped)
    stripped = re.sub(r"\b\d{6,18}\b", " ", stripped)
    stripped = re.sub(r"\b\d{2}[-/]\d{2}(?:[-/]\d{2,4})?\b", " ", stripped)
    cleaned_cp = clean_upi_counterparty(stripped)
    if cleaned_cp:
        return {
            "channel": "CARD",
            "reference_number": ref_num,
            "counterparty_name": cleaned_cp,
        }
    return None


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
            seg_vpa = _VPA_SEG_RE.search(seg_clean)
            if seg_vpa:
                vpa = seg_vpa.group(1).lower()
                break

    if not vpa:
        raw_vpa_m = _VPA_DASH_RE.search(clean_narr)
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
            vpa_match = _VPA_FALLBACK_RE.search(clean_narr)
            if vpa_match:
                vpa = vpa_match.group(1).lower()

    is_upi = "UPI" in upper or bool(vpa)
    if not is_upi:
        return None

    mode = "P2M" if "P2M" in upper else ("P2P" if ("P2P" in upper or "P2A" in upper) else None)
    if mode is None and vpa and is_merchant_qr_vpa(vpa):
        mode = "P2M"

    rrn: Optional[str] = None
    rrn_match = _RRN_12_RE.search(clean_narr) or _RRN_TAG_RE.search(upper)
    if rrn_match:
        rrn = rrn_match.group(1)

    counterparty_name: Optional[str] = None
    note: Optional[str] = None

    # Branch 1: Slash-delimited format (NPCI / SBI / ICICI / Axis / Kotak)
    if "/" in clean_narr:
        slash_safe_narr = re.sub(r"\bM\s*/\s*S\b", "MESSRS_SLASH_TOKEN", clean_narr, flags=re.IGNORECASE)
        raw_parts = [
            re.sub(r"\bMESSRS_SLASH_TOKEN\b", "M/S", p).strip()
            for p in slash_safe_narr.split("/")
            if p.strip()
        ]
        upi_idx = next((idx for idx, part in enumerate(raw_parts) if "UPI" in part.upper()), 0)
        parts = raw_parts[upi_idx:]

        if len(parts) >= 4 and parts[1].upper() in ("P2M", "P2P", "P2A"):
            mode = "P2M" if parts[1].upper() == "P2M" else "P2P"
            if not rrn and _DIGITS_6_16_RE.match(parts[2]):
                rrn = parts[2]
            raw_cp = parts[3]
            if (
                not raw_cp.isdigit()
                and "@" not in raw_cp
                and raw_cp.upper() not in ("DR", "CR", "NA")
                and not _looks_like_bank_code(raw_cp)
            ):
                stripped_gw = _GATEWAY_PREFIX_RE.sub("", raw_cp).strip()
                base_cp = stripped_gw or raw_cp
                counterparty_name = clean_upi_counterparty(base_cp) if _MESSRS_PREFIX_RE.match(base_cp) else base_cp
            if len(parts) >= 5 and "@" in parts[4] and not vpa:
                vpa = parts[4].lower()
            if len(parts) >= 6:
                note = " ".join(parts[5:])
        else:
            candidate_names = []
            app_notes = []
            for p in raw_parts:
                p_clean = _strip_seg_noise(p)
                if not p_clean:
                    continue
                p_up = p_clean.upper()
                if p_up in _NOISE_SEGMENT_TOKENS:
                    continue
                if _VIA_APP_RE.match(p_clean):
                    app_notes.append(p_clean.title())
                    continue
                if _is_noise_upi_segment(p_clean):
                    continue
                if rrn and p_clean == rrn:
                    continue
                if "@" in p_clean or _looks_like_bank_code(p_clean) or _DIGITS_6_18_RE.match(p_clean):
                    continue
                cleaned_cp = clean_upi_counterparty(p_clean)
                if cleaned_cp:
                    candidate_names.append(cleaned_cp)
            if candidate_names:
                counterparty_name = candidate_names[0]
            if len(candidate_names) > 1 or app_notes:
                note = " / ".join([*candidate_names[1:], *app_notes])

    # Branch 2: Hyphen-delimited HDFC / IndusInd style: UPI-NAME-VPA-IFSC-RRN-NOTE
    elif "-" in clean_narr:
        narr_for_split = clean_narr
        if vpa:
            narr_for_split = re.sub(re.escape(vpa), " __VPA__ ", narr_for_split, flags=re.IGNORECASE)
        parts = [p.strip() for p in narr_for_split.split("-") if p.strip()]
        candidate_names = []
        raw_note_parts = []
        for p in parts:
            p_clean = _strip_seg_noise(p)
            if not p_clean:
                continue
            p_up = p_clean.upper()
            if p_up in ("UPI", "DR", "CR", "POS", "ATM", "__VPA__") or _is_noise_upi_segment(p_clean):
                continue
            if rrn and p_clean == rrn:
                continue
            if "@" in p_clean or _looks_like_bank_code(p_clean) or _DIGITS_8_18_RE.match(p_clean):
                continue
            cleaned_cp = clean_upi_counterparty(p_clean)
            if cleaned_cp:
                candidate_names.append(cleaned_cp)
                raw_note_parts.append(p_clean)
        if candidate_names:
            counterparty_name = candidate_names[0]
        if len(raw_note_parts) > 1:
            note = " ".join(raw_note_parts[1:])

    # Fallback counterparty from VPA prefix if name still missing
    if not counterparty_name and vpa:
        vpa_prefix = vpa.split("@")[0]
        if not vpa_prefix.isdigit() and not is_merchant_qr_vpa(vpa):
            readable_vpa = re.sub(r"[._-]+", " ", vpa_prefix).strip().upper()
            counterparty_name = clean_upi_counterparty(readable_vpa) or vpa_prefix

    return {
        "channel": "UPI",
        "mode": mode,
        "reference_number": rrn,
        "vpa": vpa,
        "counterparty_name": counterparty_name,
        "note": note,
    }
