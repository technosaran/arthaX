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
from .entity_database import lookup_merchant_by_name, lookup_merchant_by_vpa
from .upi_parser import parse_upi_narration, clean_upi_counterparty


class TransactionClassifier:
    def _detect_channel(self, upper: str) -> str:
        if "UPI" in upper or "@" in upper:
            return "UPI"
        if re.search(r"\bIMPS\b", upper):
            return "IMPS"
        if re.search(r"\bNEFT\b", upper):
            return "NEFT"
        if re.search(r"\bRTGS\b", upper):
            return "RTGS"
        if re.search(r"\b(?:ATM|NFS|CDM)\b", upper):
            return "ATM"
        if any(k in upper for k in ("NACH", "ACH ", "ECS ", "AUTOPAY", "MANDATE")):
            return "NACH"
        if any(k in upper for k in ("POS ", "POS/", "POS-", "DEBIT CARD", "CREDIT CARD", "ECOM", "SWIPE")):
            return "CARD"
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
            if match_field == "NARATION_CONTAINS":
                matched = pattern in narr_low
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
        # Deduplicate preserving order
        seen = set()
        out = []
        for a in aliases:
            low = a.lower()
            if len(low) >= 2 and low not in seen:
                seen.add(low)
                out.append(a)
        return out

    _BUSINESS_GUARD_RE = re.compile(
        r"\b(MEDICAL|PHARMACY|CHEMIST|HOSPITAL|CLINIC|DIAGNOSTIC|LAB|PATHOLOGY|"
        r"HOTEL|RESTAURANT|CAFE|BAKERY|SWEETS|DHABA|CANTEEN|CATERERS|"
        r"STORE|STORES|MART|SUPERMARKET|KIRANA|TRADERS|ENTERPRISES|AGENCIES|"
        r"PVT\.?\s*LTD|PRIVATE\s+LIMITED|LLP|SERVICES|SOLUTIONS|MOTORS|AUTOMOBILES|"
        r"PETROL|FUEL|FILLING|JEWELLERS|JEWELERS|ELECTRONICS|HARDWARE|FURNITURE|"
        r"SALON|TAILORS|OPTICALS|BOOK\s*DEPOT|BOOK\s*STORE|COLLECTION|EMPORIUM)\b",
        re.IGNORECASE,
    )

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
        if upi_mode == "P2M" or (vpa_low and ".merchant" in vpa_low) or self._BUSINESS_GUARD_RE.search(narration):
            return None

        # Filter candidates eligible for Name / Alias matching:
        # If the tx carries a UPI VPA and a member already has explicit UPI VPAs configured
        # (none of which matched in Tier 1), do NOT falsely attribute a different person's VPA to them.
        # Same if the VPA carries a distinct 10-digit phone number that contradicts the member's phone.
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
        # Check against ALL members for ambiguity detection so two members sharing an alias never collide.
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
        if res.merchant_name or (vpa and ".merchant" in vpa.lower()) or t_type in ("FOOD_DINING", "TRAVEL", "UTILITIES", "INSURANCE", "MERCHANT_EXPENSE", "REFUND"):
            return "MERCHANT"
        return "UNKNOWN"

    def classify(self, tx: TransactionClassificationInput) -> ClassificationResult:
        res = self._classify_waterfall(tx)
        if res.counterparty_type == "UNKNOWN":
            upper = self._normalize_narration(tx.original_narration).upper()
            res.counterparty_type = self._infer_counterparty_type(res, tx, upper, res.counterparty_identifier)
        return res

    def _classify_waterfall(self, tx: TransactionClassificationInput) -> ClassificationResult:
        narration = self._normalize_narration(tx.original_narration)
        upper = narration.upper()
        direction = (tx.direction or "DEBIT").upper()

        upi_meta = parse_upi_narration(narration)
        channel_resolved = upi_meta["channel"] if upi_meta else self._detect_channel(upper)

        vpa = upi_meta.get("vpa") if upi_meta else None
        cp_name = upi_meta.get("counterparty_name") if upi_meta else None

        # 0. Explicit User Classification Rules (highest priority override)
        user_rule_res = self._apply_user_rules(tx, narration, vpa, cp_name, channel_resolved)
        if user_rule_res:
            return user_rule_res

        # Pre-resolve merchant entity so refunds & purchases both get accurate merchant + category
        merchant_entity = None
        if vpa:
            merchant_entity = lookup_merchant_by_vpa(vpa)
        if not merchant_entity:
            merchant_entity = lookup_merchant_by_name(narration)

        # 1. Refunds, Reversals & Cashbacks (strictly on CREDIT with explicit refund/reversal signal)
        is_explicit_refund_kw = bool(
            re.search(
                r"\b(REFUND|REVERSAL|REVERSED|REV\s+TXN|CHARGEBACK|FAILED\s+TXN|CASHBACK|MERCHANT\s+REFUND)\b",
                upper,
            )
            or (
                re.search(r"\bRETURN\b", upper)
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
        if direction == "DEBIT" and re.search(
            r"\b(SMS\s*CHARGES?|CONSOLIDATED.*CHARGES?|AMB\s*CHARGE|MIN\s*BAL|ANNUAL\s*FEE|CARD\s*FEE|"
            r"ISSUANCE\s*FEE|MAINTENANCE\s*CHARGE|RETURN\s*CHARGE|CHEQUE\s*BOUNCE|LATE\s*FEE|"
            r"FINANCE\s*CHARGE|FOREX\s*MARKUP|MARKUP\s*FEE|CONVENIENCE\s*FEE|PENALTY|PENAL)\b",
            upper,
        ):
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
        if direction == "DEBIT" and re.search(
            r"\b(INCOME\s*TAX|ADVANCE\s*TAX|SELF\s*ASSESSMENT|CHALLAN\s*280|CBDT|TIN\s*NSDL|"
            r"GST\s*PAYMENT|CGST|SGST|IGST|TDS\s*PAYMENT|TRACES|OLTAS)\b",
            upper,
        ):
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

        # 4. ATM Cash Withdrawals
        if direction == "DEBIT" and re.search(r"\b(ATM\s*WDL|ATM\s*CASH|CASH\s*WDL|CASH\s*WITHDRAWAL|NFS/ATM|ATM/)\b|\bATM\b", upper):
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

        # 5. Salary & Payroll Credits
        if direction == "CREDIT" and re.search(r"\b(SALARY|PAYROLL|SAL\s*CR|STIPEND|WAGES|SALARY\s*CREDIT)\b", upper):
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
        if direction == "CREDIT" and re.search(
            r"\b(INT\.?\s*PD|INTEREST\s*PAID|INTEREST\s*CREDIT|CR\s*INTEREST|SAVINGS\s*INT|FD\s*INT|QTRLY\s*INT)\b",
            upper,
        ):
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

        if direction == "CREDIT" and re.search(r"\b(DIVIDEND|FINAL\s*DIV|INTERIM\s*DIV|ACH\s*CR.*DIV)\b", upper):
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
        if re.search(
            r"\b(SELF\s*TRANSFER|SELF\s*TRF|OWN\s*A/?C|OWN\s*ACCOUNT|TO\s*OWN|INTER[_\s]ACCOUNT|"
            r"SWEEP\s*(?:TO|FROM)|AUTOSWEEP|MOD\s*TRF|INTERNAL\s*TRANSFER)\b",
            upper,
        ):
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
            re.search(
                r"\b(CC\s*BILL|CREDIT\s*CARD\s*BILL|CREDIT\s*CARD\s*PAY|CARD\s*PYMT|"
                r"HDFC\s*CARD|ICICI\s*CARD|AXIS\s*CARD|SBI\s*CARD|AMEX\s*BILL)\b",
                upper,
            )
            or (merchant_entity and merchant_entity["name"] == "CRED")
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
        if direction == "DEBIT" and re.search(
            r"\b(EMI|LOAN\s*REPAY|HOME\s*LOAN|AUTO\s*LOAN|PERSONAL\s*LOAN|CAR\s*LOAN|"
            r"BAJAJ\s*FIN|HDFC\s*LTD|LIC\s*HOUSING|HDB\s*FIN)\b",
            upper,
        ):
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
        if direction == "DEBIT" and re.search(
            r"\b(SIP|MUTUAL\s*FUND|MF\s*PURCHASE|BSE\s*STAR|NSEMF|PPFAS|SBI\s*MF|HDFC\s*MF|NIPPON|MIRAE|NPS|PPF|EPFO|SGB)\b",
            upper,
        ):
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

        # 11. Known Indian Merchant / VPA Database Match
        if merchant_entity:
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

        # 12. Domain Keyword Heuristics (Clean Indian banking terms — no spurious local literals)
        heuristic_rules = [
            ("Food & Dining", "FOOD_DINING", r"\b(RESTAURANT|CAFE|COFFEE|BAKERY|BIRYANI|PIZZA|HOTEL|DINING|CANTEEN|DHABA|SWEETS|FOOD|TIFFIN|SNACKS|JUICE|TEA\s*STALL|CHAI)\b"),
            ("Groceries", "FOOD_DINING", r"\b(GROCERY|GROCERIES|SUPERMARKET|SUPER\s*MARKET|SUPER\s*STORE|KIRANA|PROVISION|GENERAL\s*STORE|DEPARTMENTAL|VEGETABLE|VEGETABLES|FRUITS|DAIRY|MILK|CHICKEN|MUTTON|MEAT|FISH)\b"),
            ("Transportation", "TRAVEL", r"\b(PETROL|DIESEL|FUEL|FILLING\s*STATION|PUMP|CAB|TAXI|METRO|PARKING|TOLL|AUTO\s*RICKSHAW|FASTAG)\b"),
            ("Vehicle & Servicing", "MERCHANT_EXPENSE", r"\b(GARAGE|AUTO\s*CARE|CAR\s*WASH|CAR\s*SERVICE|BIKE\s*SERVICE|TYRE|TYRES|MOTORS|AUTOMOBILES)\b"),
            ("Travel", "TRAVEL", r"\b(AIRLINE|FLIGHT|AIRPORT|RAILWAY|TRAIN|HOTEL\s*STAY|RESORT|BOOKING)\b"),
            ("Utilities", "UTILITIES", r"\b(ELECTRICITY|POWER\s*BILL|WATER\s*BILL|BROADBAND|FIBERNET|WIFI|GAS\s*BILL|RECHARGE|POSTPAID|DTH|TELECOM|CYLINDER|INDANE|HP\s*GAS|BHARAT\s*GAS)\b"),
            ("Healthcare & Fitness", "MERCHANT_EXPENSE", r"\b(PHARMACY|CHEMIST|MEDICAL|MEDICALS|MEDICINE|HOSPITAL|CLINIC|DOCTOR|DENTAL|DIAGNOSTIC|LAB|PATHOLOGY|GYM|FITNESS|OPTICAL|OPTICALS)\b"),
            ("Insurance", "INSURANCE", r"\b(INSURANCE|POLICY|PREMIUM|GENERAL\s*INS|LIFE\s*INS|HEALTH\s*INS)\b"),
            ("Rent & Housing", "RENT", r"\b(HOUSE\s*RENT|MONTHLY\s*RENT|FLAT\s*RENT|ROOM\s*RENT|PG\s*RENT|HOSTEL\s*RENT|SOCIETY\s*MAINT|MAINTENANCE\s*BILL|RENTAL|LANDLORD)\b"),
            ("Home & Maintenance", "MERCHANT_EXPENSE", r"\b(HARDWARE|PLUMBER|PLUMBING|ELECTRICIAN|CARPENTER|PAINTS|MAID|HOUSEKEEPING|CLEANING|LAUNDRY|DRY\s*CLEAN)\b"),
            ("Personal Care & Grooming", "MERCHANT_EXPENSE", r"\b(SALON|SALOON|BARBER|PARLOUR|PARLOR|SPA|GROOMING|HAIR\s*CUT)\b"),
            ("Education", "MERCHANT_EXPENSE", r"\b(SCHOOL\s*FEE|TUITION|COLLEGE|UNIVERSITY|EXAM\s*FEE|COURSE\s*FEE|BOOKS|STATIONERY|XEROX)\b"),
            ("Entertainment", "MERCHANT_EXPENSE", r"\b(CINEMA|MULTIPLEX|MOVIE|THEATRE|TICKET|CONCERT|STREAMING)\b"),
            ("Shopping", "SHOPPING", r"\b(STORES|EMPORIUM|TAILORS|FOOTWEAR|GARMENTS|TEXTILES|APPAREL|FASHION|ELECTRONICS|MOBILE\s*SHOP|JEWELLERS|JEWELERS|COURIER)\b"),
        ]
        for cat, t_type, pattern in heuristic_rules:
            if re.search(pattern, upper):
                return ClassificationResult(
                    category=cat,
                    transaction_type=t_type,
                    confidence=Decimal("0.8400"),
                    reason=f"HEURISTIC:{t_type}",
                    merchant_name=cp_name,
                    merchant_category=cat,
                    counterparty_name=cp_name,
                    counterparty_identifier=vpa,
                    channel=channel_resolved,
                    normalized_narration=narration,
                )

        # 13. UPI P2P / Named Counterparty Resolution
        if upi_meta and cp_name:
            display_cp = clean_upi_counterparty(cp_name) or cp_name
            if direction == "CREDIT":
                return ClassificationResult(
                    category="Other Inflow",
                    transaction_type="P2P_CREDIT" if upi_meta.get("mode") == "P2P" else "OTHER_CREDIT",
                    confidence=Decimal("0.7500"),
                    reason="UPI:COUNTERPARTY_CREDIT",
                    merchant_name=display_cp,
                    counterparty_name=display_cp,
                    counterparty_identifier=vpa,
                    channel="UPI",
                    normalized_narration=narration,
                )
            return ClassificationResult(
                category="Person-to-Person" if upi_meta.get("mode") == "P2P" else "Other Expense",
                transaction_type="P2P_TRANSFER" if upi_meta.get("mode") == "P2P" else "MERCHANT_EXPENSE",
                confidence=Decimal("0.7500"),
                reason="UPI:COUNTERPARTY_DEBIT",
                merchant_name=display_cp,
                counterparty_name=display_cp,
                counterparty_identifier=vpa,
                channel="UPI",
                normalized_narration=narration,
            )

        # 14. Clean Direction Fallback
        if direction == "DEBIT":
            return ClassificationResult(
                category="Other Expense",
                transaction_type="UNKNOWN",
                confidence=Decimal("0.6000"),
                reason="HEURISTIC:UNCATEGORIZED_DEBIT",
                channel=channel_resolved,
                normalized_narration=narration,
            )
        return ClassificationResult(
            category="Other Inflow",
            transaction_type="UNKNOWN",
            confidence=Decimal("0.5000"),
            reason="HEURISTIC:UNCATEGORIZED_CREDIT",
            channel=channel_resolved,
            normalized_narration=narration,
        )


# Global singleton
classifier = TransactionClassifier()
