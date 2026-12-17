"""
Financial Calculation Engine - Hybrid Transaction Classifier
Multi-layer Indian banking classification waterfall covering refunds, statutory taxes,
charges, ATM/cash, salary/interest/dividend income, internal transfers, credit card bills,
loans/EMIs, investments/SIPs, insurance, merchant & VPA database, and UPI P2P/P2M resolution.
"""

import re
from decimal import Decimal
from typing import Optional, Dict, Any, List, Tuple
from .models import TransactionClassificationInput, ClassificationResult
from .entity_database import lookup_merchant_by_name, lookup_merchant_by_vpa, is_merchant_qr_vpa
from .ml_classifier import ml_classifier
from .upi_parser import (
    parse_upi_narration,
    parse_bank_transfer_narration,
    parse_card_pos_narration,
    clean_upi_counterparty,
)


# Pre-compiled channel & waterfall regexes (avoids per-row regex compilation overhead)
_CH_IMPS_RE = re.compile(r"\bIMPS\b")
_CH_NEFT_RE = re.compile(r"\bNEFT\b")
_CH_RTGS_RE = re.compile(r"\bRTGS\b")
_CH_ATM_RE = re.compile(r"\b(?:ATM|NFS|CDM)\b")

_REFUND_KW_RE = re.compile(
    r"\b(REFUND|REVERSAL|REVERSED|REV\s+TXN|CHARGEBACK|FAILED\s+TXN|CASHBACK|MERCHANT\s+REFUND)\b"
)
_RETURN_KW_RE = re.compile(r"\bRETURN\b")
_BANK_FEE_RE = re.compile(
    r"\b(SMS\s*CHARGES?|CONSOLIDATED.*CHARGES?|AMB\s*CHARGE|MIN\s*BAL|ANNUAL\s*FEE|CARD\s*FEE|"
    r"ISSUANCE\s*FEE|MAINTENANCE\s*CHARGE|RETURN\s*CHARGE|CHEQUE\s*BOUNCE|LATE\s*FEE|"
    r"FINANCE\s*CHARGE|FOREX\s*MARKUP|MARKUP\s*FEE|CONVENIENCE\s*FEE|PENALTY|PENAL)\b"
)
_TAX_RE = re.compile(
    r"\b(INCOME\s*TAX|ADVANCE\s*TAX|SELF\s*ASSESSMENT|CHALLAN\s*280|CBDT|TIN\s*NSDL|"
    r"GST\s*PAYMENT|CGST|SGST|IGST|TDS\s*PAYMENT|TRACES|OLTAS)\b"
)
_ATM_WDL_RE = re.compile(r"\b(ATM\s*WDL|ATM\s*CASH|CASH\s*WDL|CASH\s*WITHDRAWAL|NFS/ATM|ATM/)\b|\bATM\b")
_NON_ATM_MERCHANT_CUE_RE = re.compile(
    r"\b(POS|ECOM|PURCHASE|SWIPE|DEBIT\s*CARD|CREDIT\s*CARD|VISA|MASTERCARD|RUPAY|VPS|IPS|"
    r"M\s*/?\s*S|HOSPITAL|HOSP|HOSPI|CLINIC|PHARMACY|PHARMA|MEDICAL|MEDICALS|HEALTH|HEALTHCARE|"
    r"DIAGNOSTIC|SCAN|LAB|HOTEL|RESTAURANT|CAFE|BAKERY|BAKES|BHAVAN|DARSHINI|SUPERMARKET|"
    r"KIRANA|PROVISION|PETROL|BUNK|STORE|MART|SHOP|MALL|RAZORPAY|PAYTMQR)\b|\b(?:M\s*\/?\s*S\s+.*\bHEA|AMMA\s+HEA|SAKTHI\s+AMMA)\b",
    re.IGNORECASE,
)
_CASH_DEP_RE = re.compile(r"\b(CSH\s*DEP|CASH\s*DEP|CASH\s*DEPOSIT|CDM)\b")
_SALARY_RE = re.compile(r"\b(SALARY|PAYROLL|SAL\s*CR|STIPEND|WAGES|SALARY\s*CREDIT)\b")
_INTEREST_RE = re.compile(
    r"\b(INT\.?\s*PD|INTEREST\s*PAID|INTEREST\s*CREDIT|CR\s*INTEREST|SAVINGS\s*INT|FD\s*INT|QTRLY\s*INT)\b"
)
_DIVIDEND_RE = re.compile(r"\b(DIVIDEND|FINAL\s*DIV|INTERIM\s*DIV|ACH\s*CR.*DIV)\b")
_SELF_TRANSFER_RE = re.compile(
    r"\b(SELF\s*TRANSFER|SELF\s*TRF|OWN\s*A/?C|OWN\s*ACCOUNT|TO\s*OWN|INTER[_\s]ACCOUNT|"
    r"SWEEP\s*(?:TO|FROM)|AUTOSWEEP|MOD\s*TRF|INTERNAL\s*TRANSFER)\b"
)
_CC_BILL_RE = re.compile(
    r"\b(CC\s*BILL|CREDIT\s*CARD\s*BILL|CREDIT\s*CARD\s*PAY|CARD\s*PYMT|"
    r"HDFC\s*CARD|ICICI\s*CARD|AXIS\s*CARD|SBI\s*CARD|AMEX\s*BILL)\b"
)
_LOAN_EMI_RE = re.compile(
    r"\b(EMI|LOAN\s*REPAY|HOME\s*LOAN|AUTO\s*LOAN|PERSONAL\s*LOAN|CAR\s*LOAN|"
    r"BAJAJ\s*FIN|HDFC\s*LTD|LIC\s*HOUSING|HDB\s*FIN)\b"
)
_INVESTMENT_SIP_RE = re.compile(
    r"\b(SIP|MUTUAL\s*FUND|MF\s*PURCHASE|BSE\s*STAR|NSEMF|PPFAS|SBI\s*MF|HDFC\s*MF|NIPPON|MIRAE|NPS|PPF|EPFO|SGB)\b"
)

_BUSINESS_GUARD_RE = re.compile(
    r"\b(?:M\s*/?\s*S|MEDICAL|MEDICALS|MEDICOS|PHARMA|PHARMACY|CHEMIST|HOSPITAL|HOSP|HOSPI|HOSPIT|"
    r"HEALTH|HEALTHCARE|CLINIC|POLYCLINIC|NURSING|DIAGNOSTIC|DIAGNOSTICS|LAB|LABS|PATHOLOGY|SCAN|MRI|XRAY|SURGICAL|"
    r"HOTEL|RESTAURANT|CAFE|BAKERY|BAKERS|BAKES|SWEETS|DHABA|CANTEEN|CATERERS|MESS|BHAVAN|TIFFIN|"
    r"SHOP|STORE|STORES|MART|SUPERMARKET|KIRANA|PROVISION|PROVISIONS|TRADERS|ENTERPRISE|ENTERPRISES|AGENCIES|AGENCY|"
    r"PVT\.?\s*LTD|PRIVATE\s+LIMITED|LLP|SERVICES|SOLUTIONS|MOTORS|AUTOMOBILES|BROS|BROTHERS|SONS|ASSOCIATES|"
    r"PETROL|FUEL|FUELS|FILLING|BUNK|PETROLEUM|JEWELLERS|JEWELERS|ELECTRONICS|HARDWARE|ELECTRICALS|FURNITURE|"
    r"SALON|SALOON|TAILORS|OPTICALS|SILKS|TEXTILES|GARMENTS|FOOTWEAR|MOBILES|COMPUTERS|XEROX|LAUNDRY|"
    r"BOOK\s*DEPOT|BOOK\s*STORE|COLLECTION|EMPORIUM|RETAIL|VENTURES|DAIRY|TELECOM|DIGITAL|TRUST)\b"
    r"|(?:M\s*/?\s*S\s+.*\bHEA\b)",
    re.IGNORECASE,
)

_HEURISTIC_RULES: List[Tuple[str, str, re.Pattern[str]]] = [
    ("Travel", "TRAVEL", re.compile(r"\b(HOTEL\s*STAY)\b")),
    ("Alcohol & Nightlife", "MERCHANT_EXPENSE", re.compile(r"\b(BAR\s*AND\s*RESTAURANT)\b")),
    ("Office & Coworking", "MERCHANT_EXPENSE", re.compile(r"\b(OFFICE\s*RENT)\b")),
    ("Pet Care & Vet", "MERCHANT_EXPENSE", re.compile(r"\b(PET\s*CARE|PET\s*SHOP|PET\s*FOOD)\b")),
    ("Education", "MERCHANT_EXPENSE", re.compile(r"\b(BOOK\s*STORE)\b")),
    ("Food & Dining", "FOOD_DINING", re.compile(r"\b(RESTAURANT|CAFE|COFFEE|BAKERY|BAKERS|BAKES|BIRYANI|PIZZA|HOTEL|DINING|CANTEEN|DHABA|SWEETS|MITHAI|FOOD|TIFFIN|SNACKS|JUICE|COOL\s*BAR|TEA\s*STALL|CHAI|MESS|DARSHINI|UDUPI|SHAWARMA|MOMOS|FAST\s*FOOD|ICE\s*CREAM)\b")),
    ("Groceries", "FOOD_DINING", re.compile(r"\b(GROCERY|GROCERIES|SUPERMARKET|SUPER\s*MARKET|SUPER\s*STORE|SUPMKT|MINI\s*MART|HYPERMARKET|BAZAAR|KIRANA|PROVISION|PROVISIONS|GENERAL\s*STORE|DEPARTMENTAL|VEGETABLE|VEGETABLES|FRUITS|DAIRY|MILK|PANEER|CURD|CHICKEN|MUTTON|MEAT|FISH|POULTRY|BROILERS|RATION|WATER\s*CAN)\b")),
    ("Transportation", "TRAVEL", re.compile(r"\b(PETROL|DIESEL|FUEL|FILLING\s*STATION|PUMP|BUNK|PETROLEUM|CNG|EV\s*CHARGING|CAB|TAXI|METRO|PARKING|TOLL|AUTO\s*RICKSHAW|FASTAG|TNSTC|SETC|KSRTC|BMTC)\b")),
    ("Vehicle & Servicing", "MERCHANT_EXPENSE", re.compile(r"\b(GARAGE|AUTO\s*CARE|CAR\s*WASH|CAR\s*SERVICE|BIKE\s*SERVICE|TYRE|TYRES|MOTORS|AUTOMOBILES|SPARES)\b")),
    ("Travel", "TRAVEL", re.compile(r"\b(AIRLINE|FLIGHT|AIRPORT|RAILWAY|TRAIN|HOTEL\s*STAY|RESORT|BOOKING|TRAVELS|TOURISM)\b")),
    ("Utilities", "UTILITIES", re.compile(r"\b(ELECTRICITY|POWER\s*BILL|EB\s*BILL|WATER\s*BILL|BROADBAND|FIBERNET|FIBER|WIFI|GAS\s*BILL|RECHARGE|PREPAID|POSTPAID|DTH|TELECOM|CABLE|CYLINDER|INDANE|HP\s*GAS|BHARAT\s*GAS)\b")),
    ("Healthcare & Fitness", "MERCHANT_EXPENSE", re.compile(r"\b(PHARMACY|PHARMA|CHEMIST|CHEMISTS|MEDICAL|MEDICALS|MEDICOS|MEDICINE|DISPENSARY|HOSPITAL|HOSP|HOSPI|HOSPIT|HEALTHCARE|HEALTH\s*CARE|HEALTH|CLINIC|POLYCLINIC|NURSING\s*HOME|DOCTOR|DENTAL|DIAGNOSTIC|DIAGNOSTICS|DIAG|LAB|LABS|PATHOLOGY|SCAN|SCANS|MRI|CT\s*SCAN|ULTRASOUND|X[\s-]?RAY|DIALYSIS|SURGICAL|SURGICALS|GYM|FITNESS|OPTICAL|OPTICALS|EYE\s*CARE|NETHRALAYA|OPHTHALM|MATERNITY|PEDIATRIC|PAEDIATRIC|ORTHO|CARDIO|NEURO|MEDICARE|LIFECARE|CONSULTATION|OPD\s*BILL|HOSPITAL\s*BILL|PHYSIO|AYURVED|HOMEO)\b|\b(?:M\s*/?\s*S\s+.*\bHEA|AMMA\s+HEA(?:LT?)?|SAKTHI\s+AMMA|SRI\s+SAKTH)\b")),
    ("Insurance", "INSURANCE", re.compile(r"\b(INSURANCE|POLICY|PREMIUM|GENERAL\s*INS|LIFE\s*INS|HEALTH\s*INS)\b")),
    ("Rent & Housing", "RENT", re.compile(r"\b(HOUSE\s*RENT|MONTHLY\s*RENT|FLAT\s*RENT|ROOM\s*RENT|PG\s*RENT|HOSTEL\s*RENT|SOCIETY\s*MAINT|MAINTENANCE\s*BILL|RENTAL|LANDLORD)\b")),
    ("Home & Maintenance", "MERCHANT_EXPENSE", re.compile(r"\b(HARDWARE|ELECTRICALS|PLUMBER|PLUMBING|ELECTRICIAN|CARPENTER|PAINTS|TILES|SANITARY|MAID|HOUSEKEEPING|CLEANING|LAUNDRY|IRON|IRONING|DRY\s*CLEAN|TAILOR|TAILORS|FURNITURE)\b")),
    ("Beauty & Skincare", "SHOPPING", re.compile(r"\b(COSMETICS|SKINCARE|BEAUTY\s*PARLOUR|MAKEUP|FRAGRANCE|PERFUME)\b")),
    ("Personal Care & Grooming", "MERCHANT_EXPENSE", re.compile(r"\b(SALON|SALOON|BARBER|PARLOUR|PARLOR|SPA|GROOMING|HAIR\s*CUT)\b")),
    ("Pet Care & Vet", "MERCHANT_EXPENSE", re.compile(r"\b(VETERINARY|VET\s*CLINIC|PET\s*CARE|PET\s*SHOP|PET\s*FOOD|GROOMING\s*PET)\b")),
    ("Charity & Community", "MERCHANT_EXPENSE", re.compile(r"\b(DONATION|CHARITY|NGO|TEMPLE|TRUST\s*DONATION|RELIEF\s*FUND)\b")),
    ("Office & Coworking", "MERCHANT_EXPENSE", re.compile(r"\b(COWORKING|CO-WORKING|WORK\s*SPACE|OFFICE\s*RENT)\b")),
    ("Alcohol & Nightlife", "MERCHANT_EXPENSE", re.compile(r"\b(LIQUOR|WINES|WINE\s*SHOP|BREWERY|MICROBREWERY|PUB|BAR\s*AND\s*RESTAURANT|SPIRITS)\b")),
    ("Education", "MERCHANT_EXPENSE", re.compile(r"\b(SCHOOL\s*FEE|TUITION|COLLEGE|UNIVERSITY|EXAM\s*FEE|COURSE\s*FEE|BOOKS|BOOK\s*STORE|STATIONERY|XEROX|PHOTOCOPY|PRINT\s*SHOP|COACHING|ACADEMY)\b")),
    ("Entertainment", "MERCHANT_EXPENSE", re.compile(r"\b(CINEMA|MULTIPLEX|MOVIE|THEATRE|TICKET|CONCERT|STREAMING)\b")),
    ("Shopping", "SHOPPING", re.compile(r"\b(STORES|EMPORIUM|FOOTWEAR|CHAPPAL|GARMENTS|TEXTILES|SILKS|SAREE|READYMADES|APPAREL|FASHION|ELECTRONICS|MOBILE\s*SHOP|MOBILES|COMPUTERS|JEWELLERS|JEWELERS|COURIER|FANCY\s*STORE|NOVELTY)\b")),
]


class TransactionClassifier:
    def _detect_channel(self, upper: str) -> str:
        if "UPI" in upper or "@" in upper:
            return "UPI"
        if _CH_IMPS_RE.search(upper):
            return "IMPS"
        if _CH_NEFT_RE.search(upper):
            return "NEFT"
        if _CH_RTGS_RE.search(upper):
            return "RTGS"
        if any(k in upper for k in ("POS ", "POS/", "POS-", "DEBIT CARD", "CREDIT CARD", "ECOM", "SWIPE", "PURCHASE")):
            return "CARD"
        if _CH_ATM_RE.search(upper):
            return "ATM"
        if any(k in upper for k in ("NACH", "ACH ", "ECS ", "AUTOPAY", "MANDATE")):
            return "NACH"
        if any(k in upper for k in ("NETBANKING", "INB", "MB ", "MOBILE BANKING")):
            return "NETBANKING"
        if any(k in upper for k in ("INT.PD", "INTEREST PAID", "INTEREST CREDIT", "CREDIT INTEREST")):
            return "INTEREST"
        if any(k in upper for k in ("CHARGE", "FEE", "PENALTY", "SMS CHG", "MIN BAL", "AMB ")):
            return "BANK"
        if any(k in upper for k in ("CHQ", "CHEQUE", "CLG", "CLEARING")):
            return "CHEQUE"
        return "OTHER"

    def _normalize_narration(self, raw: str) -> str:
        return " ".join(str(raw or "").split())

    @staticmethod
    def _matches_narration_pattern(pattern: str, narr_low: str) -> bool:
        if not pattern or not narr_low:
            return False
        has_collapsed_slash = "//" in pattern
        normalized_pat = re.sub(r"\s+-+$", "", pattern) if "/" in pattern else pattern
        if not has_collapsed_slash:
            return normalized_pat in narr_low

        parts = [p.strip() for p in re.split(r"/{2,}", normalized_pat) if p.strip()]
        if not parts:
            return False
        cursor = 0
        for part in parts:
            idx = narr_low.find(part, cursor)
            if idx == -1:
                return False
            cursor = idx + len(part)
        return True

    def _apply_user_rules(
        self,
        tx: TransactionClassificationInput,
        narration: str,
        vpa: Optional[str],
        cp_name: Optional[str],
        channel_resolved: str,
    ) -> Optional[ClassificationResult]:
        if not tx.user_rules:
            return None

        narr_low = narration.lower()
        cp_low = (cp_name or "").lower()
        vpa_low = (vpa or "").lower()

        for rule in tx.user_rules:
            match_field = str(rule.get("match_field") or "").upper()
            pattern = str(rule.get("match_pattern") or "").strip().lower()
            assigned_category = str(rule.get("assigned_category") or "").strip()
            assigned_type = str(rule.get("assigned_type") or "EXPENSE").upper()

            if not pattern or len(pattern) < 2 or not assigned_category:
                continue

            matched = False
            if match_field in ("NARATION_CONTAINS", "NARRATION_CONTAINS"):
                matched = self._matches_narration_pattern(pattern, narr_low)
            elif match_field == "COUNTERPARTY":
                matched = bool(cp_low and pattern in cp_low) or (pattern in narr_low)
            elif match_field == "UPI_VPA":
                if vpa_low:
                    if "@" in pattern:
                        matched = vpa_low == pattern
                    else:
                        vpa_local_rule = vpa_low.split("@")[0]
                        matched = vpa_local_rule == pattern

            if not matched:
                continue

            is_transfer = assigned_type == "TRANSFER"
            is_refund = assigned_type == "REFUND"
            if assigned_type == "TRANSFER":
                tx_type = "INTERNAL_TRANSFER"
            elif assigned_type == "REFUND":
                tx_type = "REFUND"
            elif assigned_type == "INVESTMENT":
                tx_type = "INVESTMENT_PURCHASE"
            elif assigned_type == "INCOME":
                tx_type = "OTHER_CREDIT"
            else:
                tx_type = "FAMILY_TRANSFER" if assigned_category == "Family & Child Care" else "USER_RULE_EXPENSE"

            tags: List[str] = ["statement_import", "verified"]
            matched_member_id: Optional[str] = None
            matched_member_name: Optional[str] = None
            if assigned_category == "Family & Child Care" and not is_transfer:
                tags.extend(["family", "family_support"])
                fam_match = self._match_family_member(tx, narration, vpa, cp_name)
                if fam_match:
                    fam_member, _, _ = fam_match
                    if fam_member.get("id") is not None:
                        matched_member_id = str(fam_member.get("id"))
                        tags.append(f"family_member:{matched_member_id}")
                    if fam_member.get("name"):
                        matched_member_name = str(fam_member.get("name")).strip()

            return ClassificationResult(
                category=assigned_category,
                transaction_type=tx_type,
                confidence=Decimal("0.9900"),
                reason=f"USER_RULE:{rule.get('match_pattern')}",
                merchant_name=f"Money sent to {matched_member_name}" if matched_member_name and assigned_category == "Family & Child Care" else (cp_name or assigned_category),
                merchant_category=assigned_category,
                counterparty_name=matched_member_name or cp_name,
                counterparty_identifier=vpa,
                counterparty_type="OWN_ACCOUNT" if is_transfer else ("FAMILY_MEMBER" if assigned_category == "Family & Child Care" else "UNKNOWN"),
                channel=channel_resolved,
                is_transfer=is_transfer,
                is_refund=is_refund,
                normalized_narration=narration,
                matched_family_member_id=matched_member_id,
                matched_family_member_name=matched_member_name,
                tags=tags,
            )
        return None

    def _extract_member_vpas(self, member: Dict[str, Any]) -> List[str]:
        raw_vpa = member.get("upi_vpa") or member.get("vpa") or ""
        raw_vpas = member.get("upi_vpas") or []
        candidates: List[str] = []
        if isinstance(raw_vpa, str) and raw_vpa.strip():
            candidates.extend(re.split(r"[,;\s]+", raw_vpa.strip()))
        if isinstance(raw_vpas, list):
            candidates.extend(str(v) for v in raw_vpas if v)
        return [c.strip().lower() for c in candidates if c and "@" in c]

    def _extract_member_phone_10(self, member: Dict[str, Any]) -> Optional[str]:
        raw_phone = str(member.get("phone") or "").strip()
        digits = re.sub(r"\D", "", raw_phone)
        if len(digits) >= 10:
            return digits[-10:]
        return None

    def _extract_member_aliases(self, member: Dict[str, Any]) -> List[str]:
        aliases: List[str] = []
        name = str(member.get("name") or "").strip()
        if name:
            aliases.append(name)
        raw_aliases = member.get("aliases")
        if isinstance(raw_aliases, list):
            aliases.extend(str(a).strip() for a in raw_aliases if str(a).strip())
        elif isinstance(raw_aliases, str) and raw_aliases.strip():
            aliases.extend(a.strip() for a in raw_aliases.split(",") if a.strip())
        seen = set()
        out = []
        for a in aliases:
            low = a.lower()
            if len(low) >= 2 and low not in seen:
                seen.add(low)
                out.append(a)
        return out

    _BUSINESS_GUARD_RE = _BUSINESS_GUARD_RE

    def _extract_vpa_phone_10(self, vpa_low: str) -> Optional[str]:
        if not vpa_low or "@" not in vpa_low:
            return None
        local = vpa_low.split("@")[0]
        m = re.match(r"^(?:91)?([6-9]\d{9})(?:$|[^0-9])", local)
        return m.group(1) if m else None

    def _match_family_member(
        self,
        tx: TransactionClassificationInput,
        narration: str,
        vpa: Optional[str],
        cp_name: Optional[str],
        upi_mode: Optional[str] = None,
    ) -> Optional[Tuple[Dict[str, Any], Decimal, str]]:
        if not tx.family_members:
            return None

        members = [m for m in tx.family_members if isinstance(m, dict)]
        if not members:
            return None

        vpa_low = (vpa or "").strip().lower()
        vpa_local = vpa_low.split("@")[0].replace(".", " ").replace("_", " ").replace("-", " ") if "@" in vpa_low else ""
        vpa_phone_10 = self._extract_vpa_phone_10(vpa_low)
        cp_low = " ".join((cp_name or "").strip().lower().split())
        narr_low = narration.lower()

        # Tier 1: Exact UPI VPA match across ALL family members
        if vpa_low:
            vpa_matches: List[Dict[str, Any]] = []
            for member in members:
                if vpa_low in self._extract_member_vpas(member):
                    vpa_matches.append(member)
            if len(vpa_matches) == 1:
                return vpa_matches[0], Decimal("0.9700"), "FAMILY_MATCH:UPI_VPA"
            if len(vpa_matches) > 1:
                return None

        # Tier 2: Exact 10-digit Phone match in VPA or narration across ALL members
        phone_vpa_matches: List[Dict[str, Any]] = []
        phone_narr_matches: List[Dict[str, Any]] = []
        for member in members:
            phone_10 = self._extract_member_phone_10(member)
            if not phone_10:
                continue
            phone_re = rf"(?<!\d)(?:91)?{re.escape(phone_10)}(?!\d)"
            if vpa_low and re.search(phone_re, vpa_low):
                phone_vpa_matches.append(member)
            elif re.search(phone_re, narr_low):
                phone_narr_matches.append(member)

        if len(phone_vpa_matches) == 1:
            return phone_vpa_matches[0], Decimal("0.9500"), "FAMILY_MATCH:PHONE_VPA"
        if len(phone_vpa_matches) > 1:
            return None
        if len(phone_narr_matches) == 1:
            return phone_narr_matches[0], Decimal("0.9400"), "FAMILY_MATCH:PHONE_NARRATION"
        if len(phone_narr_matches) > 1:
            return None

        # Never use weak name/alias fallback on Person-to-Merchant (P2M) or clear business narrations
        if upi_mode == "P2M" or is_merchant_qr_vpa(vpa_low) or _BUSINESS_GUARD_RE.search(narration):
            return None

        eligible_for_name: List[Dict[str, Any]] = []
        for member in members:
            member_vpas = self._extract_member_vpas(member)
            if vpa_low and member_vpas:
                continue
            member_phone = self._extract_member_phone_10(member)
            if vpa_phone_10 and member_phone and vpa_phone_10 != member_phone:
                continue
            eligible_for_name.append(member)

        if not eligible_for_name:
            return None

        # Tier 3: Exact counterparty name / full alias match (requires unambiguous single member)
        if cp_low:
            exact_matches: List[Dict[str, Any]] = []
            for member in eligible_for_name:
                aliases_low = [a.lower() for a in self._extract_member_aliases(member)]
                if cp_low in aliases_low:
                    exact_matches.append(member)
            if len(exact_matches) == 1:
                return exact_matches[0], Decimal("0.9200"), "FAMILY_MATCH:COUNTERPARTY_EXACT"
            if len(exact_matches) > 1:
                return None

        # Tier 4: Word-boundary name / alias match (only if unambiguous across ALL family members)
        def _matches_any_alias_boundary(member: Dict[str, Any], text: str) -> bool:
            if not text:
                return False
            for alias in self._extract_member_aliases(member):
                alias_low = alias.lower()
                if len(alias_low) >= 3 and re.search(rf"\b{re.escape(alias_low)}\b", text):
                    return True
            return False

        if cp_low:
            all_cp_hits = [m for m in members if _matches_any_alias_boundary(m, cp_low)]
            if len(all_cp_hits) == 1 and all_cp_hits[0] in eligible_for_name:
                return all_cp_hits[0], Decimal("0.9000"), "FAMILY_MATCH:COUNTERPARTY"
            if len(all_cp_hits) > 1:
                return None

        if vpa_local:
            all_vpa_hits = [m for m in members if _matches_any_alias_boundary(m, vpa_local)]
            if len(all_vpa_hits) == 1 and all_vpa_hits[0] in eligible_for_name:
                return all_vpa_hits[0], Decimal("0.8900"), "FAMILY_MATCH:VPA_HANDLE"
            if len(all_vpa_hits) > 1:
                return None

        all_narr_hits = [m for m in members if _matches_any_alias_boundary(m, narr_low)]
        if len(all_narr_hits) == 1 and all_narr_hits[0] in eligible_for_name:
            return all_narr_hits[0], Decimal("0.8700"), "FAMILY_MATCH:NARRATION"

        return None

    def _infer_counterparty_type(
        self,
        res: ClassificationResult,
        tx: TransactionClassificationInput,
        upper: str,
        vpa: Optional[str],
    ) -> str:
        t_type = (res.transaction_type or "").upper()
        cat = (res.category or "").lower()

        if res.matched_family_member_id or t_type in ("FAMILY_TRANSFER", "FAMILY_CREDIT") or cat == "family & child care":
            return "FAMILY_MEMBER"
        if res.is_transfer or t_type in ("SELF_TRANSFER", "INTERNAL_TRANSFER"):
            return "OWN_ACCOUNT"
        if t_type in ("TAX", "STATUTORY") or any(k in upper for k in ("INCOME TAX", "GST", "TIN", "CHALLAN", "GOVT", "PASSPORT", "MUNICIPAL")):
            return "GOVERNMENT"
        if t_type in ("BANK_CHARGES", "INTEREST_INCOME", "ATM_WITHDRAWAL") or "interest" in cat or "bank charge" in cat:
            return "BANK"
        if t_type in ("INVESTMENT_PURCHASE", "INVESTMENT", "DIVIDEND") or any(k in upper for k in ("ZERODHA", "GROWW", "UPSTOX", "ANGEL", "CDSL", "NSDL", "CLEARING CORP")):
            return "BROKER"
        if t_type in ("P2P_TRANSFER", "P2P_CREDIT"):
            return "INDIVIDUAL"
        if res.merchant_name or is_merchant_qr_vpa(vpa) or t_type in ("FOOD_DINING", "TRAVEL", "UTILITIES", "INSURANCE", "MERCHANT_EXPENSE", "REFUND"):
            return "MERCHANT"
        return "UNKNOWN"

    def classify(self, tx: TransactionClassificationInput) -> ClassificationResult:
        res = self._classify_waterfall(tx)
        if res.counterparty_type == "UNKNOWN" and "AMBIGUOUS" not in res.reason:
            upper = self._normalize_narration(tx.original_narration).upper()
            res.counterparty_type = self._infer_counterparty_type(res, tx, upper, res.counterparty_identifier)
        if res.confidence >= Decimal("0.9000"):
            res.confidence_tier = "HIGH"
        elif res.confidence >= Decimal("0.7500"):
            res.confidence_tier = "MEDIUM"
        else:
            res.confidence_tier = "LOW"
            res.needs_review = True
        if "UNCATEGORIZED" in res.reason or (res.counterparty_type == "UNKNOWN" and res.category in ("Other Expense", "Other Inflow")):
            res.needs_review = True
        return res

    def _classify_waterfall(self, tx: TransactionClassificationInput) -> ClassificationResult:
        narration = self._normalize_narration(tx.original_narration)
        upper = narration.upper()
        direction = (tx.direction or "DEBIT").upper()

        upi_meta = parse_upi_narration(narration)
        transfer_meta = None if upi_meta else parse_bank_transfer_narration(narration)
        pos_meta = None if (upi_meta or transfer_meta) else parse_card_pos_narration(narration)
        channel_resolved = (
            upi_meta["channel"]
            if upi_meta
            else (
                transfer_meta["channel"]
                if transfer_meta
                else (pos_meta["channel"] if pos_meta else self._detect_channel(upper))
            )
        )

        vpa = upi_meta.get("vpa") if upi_meta else None
        cp_name = (
            upi_meta.get("counterparty_name")
            if upi_meta
            else (
                transfer_meta.get("counterparty_name")
                if transfer_meta
                else (pos_meta.get("counterparty_name") if pos_meta else None)
            )
        )

        # 0. Explicit User Classification Rules (highest priority override)
        user_rule_res = self._apply_user_rules(tx, narration, vpa, cp_name, channel_resolved)
        if user_rule_res:
            return user_rule_res

        # Pre-resolve merchant entity so refunds & purchases both get accurate merchant + category
        merchant_entity = None
        if vpa:
            merchant_entity = lookup_merchant_by_vpa(vpa)
        # Prefer specific underlying merchant from narration if VPA only resolved to a payment gateway
        if not merchant_entity or merchant_entity.get("category") == "Payment Gateway":
            name_entity = lookup_merchant_by_name(narration)
            if name_entity and (not merchant_entity or name_entity.get("category") != "Payment Gateway"):
                merchant_entity = name_entity

        # 1. Refunds, Reversals & Cashbacks (strictly on CREDIT with explicit refund/reversal signal)
        is_explicit_refund_kw = bool(
            _REFUND_KW_RE.search(upper)
            or (
                _RETURN_KW_RE.search(upper)
                and any(w in upper for w in ("REFUND", "RETAIL", "ORDER", "AMAZON", "FLIPKART", "MYNTRA", "MERCHANT"))
            )
        )
        if direction == "CREDIT" and is_explicit_refund_kw:
            m_name = merchant_entity["name"] if merchant_entity else cp_name
            m_cat = merchant_entity["category"] if merchant_entity else "Shopping"
            return ClassificationResult(
                category=m_cat,
                transaction_type="REFUND",
                confidence=Decimal("0.9600"),
                reason="RULE:CREDIT_REFUND_REVERSAL",
                merchant_name=m_name,
                merchant_category=m_cat,
                counterparty_name=cp_name or m_name,
                counterparty_identifier=vpa,
                channel=channel_resolved,
                is_refund=True,
                normalized_narration=narration,
            )

        # 2. Bank Charges, Fees & Penalties
        if direction == "DEBIT" and _BANK_FEE_RE.search(upper):
            return ClassificationResult(
                category="Bank Charges",
                transaction_type="BANK_CHARGES",
                confidence=Decimal("0.9700"),
                reason="RULE:BANK_FEE_OR_CHARGE",
                merchant_name=tx.bank_name or "Bank",
                merchant_category="Bank Charges",
                channel="BANK",
                normalized_narration=narration,
            )

        # 3. Direct Taxes & Government Statutory Payments
        if direction == "DEBIT" and _TAX_RE.search(upper):
            return ClassificationResult(
                category="Taxes",
                transaction_type="TAX_PAYMENT",
                confidence=Decimal("0.9600"),
                reason="RULE:STATUTORY_TAX_PAYMENT",
                merchant_name="Income Tax / Gov",
                merchant_category="Taxes",
                channel=channel_resolved,
                normalized_narration=narration,
            )

        # 4. ATM Cash Withdrawals & CDM Cash Deposits (never hijack POS / merchant card swipes)
        has_non_atm_merchant_signal = bool(
            _NON_ATM_MERCHANT_CUE_RE.search(upper)
            or (merchant_entity and merchant_entity.get("category") != "Payment Gateway")
            or (
                pos_meta
                and pos_meta.get("counterparty_name")
                and (
                    lookup_merchant_by_name(pos_meta["counterparty_name"])
                    or _BUSINESS_GUARD_RE.search(pos_meta["counterparty_name"])
                    or any(r[2].search(pos_meta["counterparty_name"].upper()) for r in _HEURISTIC_RULES)
                )
            )
        )
        if direction == "DEBIT" and _ATM_WDL_RE.search(upper) and not has_non_atm_merchant_signal:
            return ClassificationResult(
                category="Cash & ATM",
                transaction_type="ATM_WITHDRAWAL",
                confidence=Decimal("0.9850"),
                reason="RULE:ATM_CASH_WITHDRAWAL",
                merchant_name="ATM Withdrawal",
                merchant_category="Cash & ATM",
                channel="ATM",
                normalized_narration=narration,
            )

        if direction == "CREDIT" and _CASH_DEP_RE.search(upper):
            cash_label = "Cash Deposit (CDM)" if "CDM" in upper else "Cash Deposit"
            return ClassificationResult(
                category="Other Inflow",
                transaction_type="CASH_DEPOSIT",
                confidence=Decimal("0.9500"),
                reason="RULE:CASH_DEPOSIT",
                merchant_name=cash_label,
                merchant_category="Other Inflow",
                counterparty_name=cash_label,
                counterparty_type="BANK",
                channel="ATM",
                normalized_narration=narration,
            )

        # 5. Salary & Payroll Credits
        if direction == "CREDIT" and _SALARY_RE.search(upper):
            return ClassificationResult(
                category="Salary",
                transaction_type="SALARY",
                confidence=Decimal("0.9700"),
                reason="RULE:SALARY_CREDIT",
                counterparty_name=cp_name,
                counterparty_identifier=vpa,
                channel=channel_resolved,
                normalized_narration=narration,
            )

        # 6. Interest & Dividend Credits
        if direction == "CREDIT" and _INTEREST_RE.search(upper):
            return ClassificationResult(
                category="Interest & Dividends",
                transaction_type="INTEREST_INCOME",
                confidence=Decimal("0.9600"),
                reason="RULE:INTEREST_CREDIT",
                merchant_name=tx.bank_name or "Bank",
                merchant_category="Interest & Dividends",
                channel="INTEREST",
                normalized_narration=narration,
            )

        if direction == "CREDIT" and _DIVIDEND_RE.search(upper):
            return ClassificationResult(
                category="Interest & Dividends",
                transaction_type="DIVIDEND",
                confidence=Decimal("0.9500"),
                reason="RULE:DIVIDEND_CREDIT",
                counterparty_name=cp_name,
                channel="NACH" if "ACH" in upper else channel_resolved,
                normalized_narration=narration,
            )

        # 7. Explicit Internal / Self Account Transfers
        if _SELF_TRANSFER_RE.search(upper):
            return ClassificationResult(
                category="Transfer",
                transaction_type="INTERNAL_TRANSFER",
                confidence=Decimal("0.9500"),
                reason="RULE:EXPLICIT_SELF_TRANSFER",
                counterparty_name=cp_name,
                counterparty_identifier=vpa,
                channel=channel_resolved,
                is_transfer=True,
                normalized_narration=narration,
            )

        # 8. Credit Card Bill Payments
        if direction == "DEBIT" and (
            _CC_BILL_RE.search(upper)
            or (merchant_entity and merchant_entity["name"] in ("CRED", "CheQ"))
        ):
            return ClassificationResult(
                category="Credit Card Payment",
                transaction_type="CREDIT_CARD_PAYMENT",
                confidence=Decimal("0.9400"),
                reason="RULE:CREDIT_CARD_BILL",
                merchant_name=merchant_entity["name"] if merchant_entity else "Credit Card Bill",
                merchant_category="Credit Card Payment",
                counterparty_identifier=vpa,
                channel=channel_resolved,
                normalized_narration=narration,
            )

        # 9. Loan EMI & NACH Auto-Debits
        if direction == "DEBIT" and _LOAN_EMI_RE.search(upper):
            return ClassificationResult(
                category="Loans & EMIs",
                transaction_type="LOAN_EMI",
                confidence=Decimal("0.9400"),
                reason="RULE:LOAN_OR_EMI",
                merchant_name=cp_name or "Loan EMI",
                merchant_category="Loans & EMIs",
                channel="NACH" if "NACH" in upper or "ACH" in upper else channel_resolved,
                normalized_narration=narration,
            )

        # 10. Mutual Funds / SIPs / Investments
        if direction == "DEBIT" and _INVESTMENT_SIP_RE.search(upper):
            return ClassificationResult(
                category="Investments",
                transaction_type="INVESTMENT_PURCHASE",
                confidence=Decimal("0.9400"),
                reason="RULE:INVESTMENT_SIP",
                merchant_name=merchant_entity["name"] if merchant_entity else cp_name,
                merchant_category="Investments",
                counterparty_identifier=vpa,
                channel=channel_resolved,
                normalized_narration=narration,
            )

        # 11. Known Indian Merchant / VPA Database Match (except un-resolved Payment Gateway only)
        if merchant_entity and merchant_entity.get("category") != "Payment Gateway":
            return ClassificationResult(
                category=merchant_entity["category"],
                transaction_type=merchant_entity["type"],
                confidence=Decimal("0.9400"),
                reason=f"ENTITY_DB:{merchant_entity['name'].upper()}",
                merchant_name=merchant_entity["name"],
                merchant_category=merchant_entity["category"],
                counterparty_name=cp_name or merchant_entity["name"],
                counterparty_identifier=vpa,
                channel=channel_resolved,
                normalized_narration=narration,
            )

        # 11b. Family Member Automatic Detection (UPI VPA, phone number, unambiguous name/alias)
        upi_mode = upi_meta.get("mode") if upi_meta else None
        family_match = self._match_family_member(tx, narration, vpa, cp_name, upi_mode=upi_mode)
        if family_match:
            member, conf, reason = family_match
            member_name = str(member.get("name") or cp_name or "Family Member").strip()
            member_id = str(member.get("id")) if member.get("id") is not None else None
            member_tag = [f"family_member:{member_id}"] if member_id else []
            if direction == "DEBIT":
                return ClassificationResult(
                    category="Family & Child Care",
                    transaction_type="FAMILY_TRANSFER",
                    confidence=conf,
                    reason=reason,
                    merchant_name=f"Money sent to {member_name}",
                    merchant_category="Family & Child Care",
                    counterparty_name=member_name,
                    counterparty_identifier=vpa,
                    counterparty_type="FAMILY_MEMBER",
                    channel=channel_resolved,
                    normalized_narration=narration,
                    matched_family_member_id=member_id,
                    matched_family_member_name=member_name,
                    tags=["statement_import", "verified", "family", "family_support", *member_tag],
                )
            return ClassificationResult(
                category="Family Inflow",
                transaction_type="FAMILY_CREDIT",
                confidence=conf,
                reason=reason,
                counterparty_name=member_name,
                counterparty_identifier=vpa,
                counterparty_type="FAMILY_MEMBER",
                channel=channel_resolved,
                normalized_narration=narration,
                matched_family_member_id=member_id,
                matched_family_member_name=member_name,
                tags=["statement_import", "verified", "family", *member_tag],
            )

        # 12. Domain Keyword Heuristics (Pre-compiled Indian banking patterns, debit outflow only)
        if direction == "DEBIT":
            for cat, t_type, compiled_re in _HEURISTIC_RULES:
                if compiled_re.search(upper):
                    resolved_merchant_name = cp_name or (merchant_entity["name"] if merchant_entity else None)
                    if not resolved_merchant_name:
                        resolved_merchant_name = clean_upi_counterparty(narration) or None
                    return ClassificationResult(
                        category=cat,
                        transaction_type=t_type,
                        confidence=Decimal("0.8500"),
                        reason=f"HEURISTIC:{t_type}",
                        merchant_name=resolved_merchant_name,
                        merchant_category=cat,
                        counterparty_name=cp_name or resolved_merchant_name,
                        counterparty_identifier=vpa,
                        channel=channel_resolved,
                        normalized_narration=narration,
                    )

        # 12b. Payment Gateway only fallback (kept low-confidence so AI enrichment can inspect counterparty)
        if merchant_entity:
            return ClassificationResult(
                category=merchant_entity["category"],
                transaction_type=merchant_entity["type"],
                confidence=Decimal("0.7000"),
                reason=f"ENTITY_DB:{merchant_entity['name'].upper()}",
                merchant_name=cp_name or merchant_entity["name"],
                merchant_category=merchant_entity["category"],
                counterparty_name=cp_name or merchant_entity["name"],
                counterparty_identifier=vpa,
                channel=channel_resolved,
                normalized_narration=narration,
            )

        # 13. UPI P2P / Named Counterparty Resolution (and NEFT/IMPS/ACH counterparties)
        if (upi_meta or transfer_meta) and cp_name:
            display_cp = clean_upi_counterparty(cp_name) or cp_name
            looks_merchant = bool(
                is_merchant_qr_vpa(vpa)
                or _BUSINESS_GUARD_RE.search(display_cp)
                or _BUSINESS_GUARD_RE.search(narration)
            )
            is_p2m = bool((upi_meta and upi_meta.get("mode") == "P2M") or looks_merchant)
            # Only classify as P2P_TRANSFER / INDIVIDUAL when explicit P2P/P2A protocol evidence exists.
            # Arbitrary unknown VPAs without P2P or merchant evidence must stay UNKNOWN + needs_review=True.
            is_p2p = bool(not is_p2m and upi_meta and upi_meta.get("mode") == "P2P")
            if is_p2m:
                resolved_cp_type = "MERCHANT"
                resolved_conf = Decimal("0.7500")
            elif is_p2p:
                resolved_cp_type = "INDIVIDUAL"
                resolved_conf = Decimal("0.7500")
            else:
                resolved_cp_type = "UNKNOWN"
                resolved_conf = Decimal("0.6000")

            # 13a. Hybrid ML / User-Adapted Counterparty Classification before falling back to "Other Expense"
            if direction == "DEBIT" and not is_p2p:
                ml_query = f"{display_cp} {vpa or ''} {narration}".strip()
                ml_pred = ml_classifier.predict(
                    ml_query,
                    amount=float(tx.amount),
                    labeled_examples=tx.labeled_examples,
                )
                if ml_pred is not None:
                    return ClassificationResult(
                        category=ml_pred.category,
                        transaction_type=ml_pred.transaction_type,
                        confidence=Decimal(f"{ml_pred.confidence:.4f}"),
                        reason=f"ML_HYBRID:{ml_pred.method}",
                        merchant_name=display_cp,
                        merchant_category=ml_pred.category,
                        counterparty_name=display_cp,
                        counterparty_identifier=vpa,
                        counterparty_type="MERCHANT" if resolved_cp_type != "INDIVIDUAL" else "INDIVIDUAL",
                        channel=channel_resolved,
                        needs_review=ml_pred.confidence < 0.78,
                        normalized_narration=narration,
                    )
            elif is_p2p and tx.labeled_examples:
                ml_pred = ml_classifier.predict(
                    f"{display_cp} {vpa or ''} {narration}".strip(),
                    amount=float(tx.amount),
                    labeled_examples=tx.labeled_examples,
                )
                if ml_pred is not None and ml_pred.method == "NB_TFIDF_USER_ADAPTED":
                    return ClassificationResult(
                        category=ml_pred.category,
                        transaction_type=ml_pred.transaction_type,
                        confidence=Decimal(f"{ml_pred.confidence:.4f}"),
                        reason=f"ML_HYBRID:{ml_pred.method}",
                        merchant_name=display_cp,
                        merchant_category=ml_pred.category,
                        counterparty_name=display_cp,
                        counterparty_identifier=vpa,
                        counterparty_type="INDIVIDUAL",
                        channel=channel_resolved,
                        needs_review=False,
                        normalized_narration=narration,
                    )

            if direction == "CREDIT":
                return ClassificationResult(
                    category="Other Inflow",
                    transaction_type="P2P_CREDIT" if is_p2p else "OTHER_CREDIT",
                    confidence=resolved_conf,
                    reason=(
                        "UPI:COUNTERPARTY_CREDIT"
                        if (upi_meta and (is_p2m or is_p2p))
                        else ("UPI:AMBIGUOUS_COUNTERPARTY_CREDIT" if upi_meta else "BANK:COUNTERPARTY_CREDIT")
                    ),
                    merchant_name=display_cp,
                    counterparty_name=display_cp,
                    counterparty_identifier=vpa,
                    counterparty_type=resolved_cp_type,
                    channel=channel_resolved,
                    needs_review=not (is_p2m or is_p2p),
                    normalized_narration=narration,
                )
            return ClassificationResult(
                category="Person-to-Person" if is_p2p else "Other Expense",
                transaction_type="P2P_TRANSFER" if is_p2p else ("MERCHANT_EXPENSE" if is_p2m else "UNKNOWN"),
                confidence=resolved_conf,
                reason=(
                    "UPI:COUNTERPARTY_DEBIT"
                    if (upi_meta and (is_p2m or is_p2p))
                    else ("UPI:AMBIGUOUS_COUNTERPARTY_DEBIT" if upi_meta else "BANK:COUNTERPARTY_DEBIT")
                ),
                merchant_name=display_cp,
                counterparty_name=display_cp,
                counterparty_identifier=vpa,
                counterparty_type=resolved_cp_type,
                channel=channel_resolved,
                needs_review=not (is_p2m or is_p2p),
                normalized_narration=narration,
            )

        # 13b. Hybrid ML Fallback for non-UPI / POS / NACH / Card narrations
        if direction == "DEBIT":
            resolved_pos_cp = cp_name or (clean_upi_counterparty(narration) or None)
            ml_pred = ml_classifier.predict(
                narration,
                amount=float(tx.amount),
                labeled_examples=tx.labeled_examples,
            )
            if ml_pred is not None:
                return ClassificationResult(
                    category=ml_pred.category,
                    transaction_type=ml_pred.transaction_type,
                    confidence=Decimal(f"{ml_pred.confidence:.4f}"),
                    reason=f"ML_HYBRID:{ml_pred.method}",
                    merchant_name=resolved_pos_cp,
                    merchant_category=ml_pred.category,
                    counterparty_name=resolved_pos_cp,
                    counterparty_identifier=vpa,
                    channel=channel_resolved,
                    needs_review=ml_pred.confidence < 0.78,
                    normalized_narration=narration,
                )

        # 14. Clean Direction Fallback
        fallback_cp = cp_name or (pos_meta.get("counterparty_name") if pos_meta else None)
        if direction == "DEBIT":
            return ClassificationResult(
                category="Other Expense",
                transaction_type="MERCHANT_EXPENSE" if (pos_meta or _BUSINESS_GUARD_RE.search(narration)) else "UNKNOWN",
                confidence=Decimal("0.6000"),
                reason="HEURISTIC:UNCATEGORIZED_DEBIT",
                merchant_name=fallback_cp,
                counterparty_name=fallback_cp,
                counterparty_type="MERCHANT" if (pos_meta or _BUSINESS_GUARD_RE.search(narration)) else "UNKNOWN",
                channel=channel_resolved,
                normalized_narration=narration,
            )
        return ClassificationResult(
            category="Other Inflow",
            transaction_type="UNKNOWN",
            confidence=Decimal("0.5000"),
            reason="HEURISTIC:UNCATEGORIZED_CREDIT",
            merchant_name=fallback_cp,
            counterparty_name=fallback_cp,
            channel=channel_resolved,
            normalized_narration=narration,
        )


# Global singleton
classifier = TransactionClassifier()
