"""
Financial Calculation Engine - Transaction Intelligence Unit Tests
Tests classification waterfall, UPI parsing, merchant resolution, refunds, and transfer matching.
"""

from decimal import Decimal
from datetime import date

from calculation_engine.intelligence.models import TransactionClassificationInput
from calculation_engine.intelligence.classifier import classifier
from calculation_engine.intelligence.upi_parser import parse_upi_narration
from calculation_engine.intelligence.transfer_matcher import match_internal_transfers


# ---------------------------------------------------------------------------
# 1. UPI Narration Parser Tests
# ---------------------------------------------------------------------------
def test_upi_parser_extracts_vpa_and_rrn():
    raw = "UPI/P2M/631982736122/SWIGGY/swiggy@icici/PAYTOORDER"
    res = parse_upi_narration(raw)
    assert res is not None
    assert res["channel"] == "UPI"
    assert res["mode"] == "P2M"
    assert res["vpa"] == "swiggy@icici"
    assert res["reference_number"] == "631982736122"
    assert res["counterparty_name"] == "SWIGGY"


def test_upi_parser_handles_p2p():
    raw = "UPI/P2P/123456789012/Rahul Sharma/rahul@okhdfcbank/Dinner split"
    res = parse_upi_narration(raw)
    assert res is not None
    assert res["mode"] == "P2P"
    assert res["vpa"] == "rahul@okhdfcbank"
    assert res["counterparty_name"] == "Rahul Sharma"


# ---------------------------------------------------------------------------
# 2. Classifier Waterfall Tests
# ---------------------------------------------------------------------------
def test_salary_classification():
    inp = TransactionClassificationInput(
        amount=Decimal("120000.00"),
        direction="CREDIT",
        original_narration="SALARY CREDIT NOV 2026 CMS/0019283746 ACME CORP",
        transaction_date=date(2026, 11, 1),
    )
    res = classifier.classify(inp)
    assert res.category == "Salary"
    assert res.transaction_type == "SALARY"
    assert res.confidence >= Decimal("0.9500")


def test_refund_classification_never_confused_with_income():
    inp = TransactionClassificationInput(
        amount=Decimal("2499.00"),
        direction="CREDIT",
        original_narration="REFUND AMAZON PAY RETAIL RETURN 12345",
        transaction_date=date(2026, 11, 4),
    )
    res = classifier.classify(inp)
    assert res.transaction_type == "REFUND"
    assert res.is_refund is True
    assert res.merchant_name == "Amazon"
    assert res.category == "Shopping"
    assert res.confidence >= Decimal("0.9500")


def test_merchant_upi_food_dining():
    inp = TransactionClassificationInput(
        amount=Decimal("450.00"),
        direction="DEBIT",
        original_narration="UPI/P2M/6319827361/SWIGGY/swiggy@icici/FOODORDER",
        transaction_date=date(2026, 11, 5),
    )
    res = classifier.classify(inp)
    assert res.merchant_name == "Swiggy"
    assert res.category == "Food & Dining"
    assert res.transaction_type == "FOOD_DINING"
    assert res.channel == "UPI"
    assert res.confidence >= Decimal("0.9000")


def test_atm_cash_withdrawal():
    inp = TransactionClassificationInput(
        amount=Decimal("10000.00"),
        direction="DEBIT",
        original_narration="ATM WDL NFS/ATM/S1NB00123/BANGALORE",
        transaction_date=date(2026, 11, 8),
    )
    res = classifier.classify(inp)
    assert res.category == "Cash & ATM"
    assert res.transaction_type == "ATM_WITHDRAWAL"
    assert res.channel == "ATM"
    assert res.confidence >= Decimal("0.9800")


def test_bank_charges_classification():
    inp = TransactionClassificationInput(
        amount=Decimal("17.70"),
        direction="DEBIT",
        original_narration="CONSOLIDATED SMS CHARGES Q3 2026",
        transaction_date=date(2026, 11, 10),
    )
    res = classifier.classify(inp)
    assert res.category == "Bank Charges"
    assert res.transaction_type == "BANK_CHARGES"
    assert res.confidence >= Decimal("0.9500")


# ---------------------------------------------------------------------------
# 3. Internal Transfer Matcher Tests
# ---------------------------------------------------------------------------
def test_transfer_matcher_detects_twin_legs():
    txs = [
        {
            "id": "tx_deb_1",
            "account_id": "acc_sbi_1",
            "amount": Decimal("25000.00"),
            "direction": "DEBIT",
            "date": date(2026, 11, 1),
            "transaction_reference": "UTR123456789012",
            "narration": "TRANSFER TO HDFC INTER_ACCOUNT",
        },
        {
            "id": "tx_cred_1",
            "account_id": "acc_hdfc_2",
            "amount": Decimal("25000.00"),
            "direction": "CREDIT",
            "date": date(2026, 11, 2),  # Next day settlement
            "transaction_reference": "UTR123456789012",
            "narration": "TRANSFER FROM SBI SAVINGS",
        },
    ]
    matches = match_internal_transfers(txs)
    assert len(matches) == 1
    m = matches[0]
    assert m.matched is True
    assert m.debit_tx_id == "tx_deb_1"
    assert m.credit_tx_id == "tx_cred_1"
    assert m.amount == Decimal("25000.00")
    assert m.from_account_id == "acc_sbi_1"
    assert m.to_account_id == "acc_hdfc_2"
    assert m.days_difference == 1


def test_transfer_matcher_rejects_unrelated_generic_transfer_narrations():
    txs = [
        {
            "id": "tx_deb_unrelated",
            "account_id": "acc_sbi_1",
            "amount": Decimal("5000.00"),
            "direction": "DEBIT",
            "date": date(2026, 11, 1),
            "narration": "NEFT TRANSFER TO LANDLORD",
        },
        {
            "id": "tx_cred_unrelated",
            "account_id": "acc_hdfc_2",
            "amount": Decimal("5000.00"),
            "direction": "CREDIT",
            "date": date(2026, 11, 2),
            "narration": "IMPS TRANSFER FROM ACME",
        },
    ]
    assert match_internal_transfers(txs) == []


def test_transfer_matcher_leaves_ambiguous_reference_candidates_unmatched():
    txs = [
        {
            "id": "tx_deb",
            "account_id": "acc_sbi_1",
            "amount": Decimal("5000.00"),
            "direction": "DEBIT",
            "date": date(2026, 11, 1),
            "transaction_reference": "UTR123456789012",
        },
        {
            "id": "tx_cred_1",
            "account_id": "acc_hdfc_1",
            "amount": Decimal("5000.00"),
            "direction": "CREDIT",
            "date": date(2026, 11, 1),
            "transaction_reference": "UTR123456789012",
        },
        {
            "id": "tx_cred_2",
            "account_id": "acc_hdfc_2",
            "amount": Decimal("5000.00"),
            "direction": "CREDIT",
            "date": date(2026, 11, 2),
            "transaction_reference": "UTR123456789012",
        },
    ]
    assert match_internal_transfers(txs) == []


def test_transfer_matcher_rejects_single_leg_generic_keyword_without_reference():
    txs = [
        {
            "id": "tx_deb_weak",
            "account_id": "acc_sbi_1",
            "amount": Decimal("5000.00"),
            "direction": "DEBIT",
            "date": date(2026, 11, 1),
            "narration": "NEFT TRANSFER TO VENDOR",
        },
        {
            "id": "tx_cred_weak",
            "account_id": "acc_hdfc_2",
            "amount": Decimal("5000.00"),
            "direction": "CREDIT",
            "date": date(2026, 11, 2),
            "narration": "CASHBACK REWARD CREDIT",
        },
    ]
    assert match_internal_transfers(txs) == []


def test_classifier_assigns_counterparty_type():
    merchant_res = classifier.classify(
        TransactionClassificationInput(
            amount=Decimal("450.00"),
            direction="DEBIT",
            original_narration="UPI/P2M/6319827361/SWIGGY/swiggy@icici/FOODORDER",
            transaction_date=date(2026, 11, 5),
        )
    )
    assert merchant_res.counterparty_type == "MERCHANT"

    p2p_res = classifier.classify(
        TransactionClassificationInput(
            amount=Decimal("2000.00"),
            direction="DEBIT",
            original_narration="UPI/P2P/123456789012/Rahul Sharma/rahul@okhdfcbank/Dinner split",
            transaction_date=date(2026, 11, 6),
        )
    )
    assert p2p_res.counterparty_type == "INDIVIDUAL"


def test_transfer_matcher_ignores_same_account():
    # An adjustment on the same account is NOT an inter-account transfer
    txs = [
        {
            "id": "tx_deb_1",
            "account_id": "acc_sbi_1",
            "amount": Decimal("1000.00"),
            "direction": "DEBIT",
            "date": date(2026, 11, 1),
        },
        {
            "id": "tx_cred_1",
            "account_id": "acc_sbi_1",
            "amount": Decimal("1000.00"),
            "direction": "CREDIT",
            "date": date(2026, 11, 1),
        },
    ]
    matches = match_internal_transfers(txs)
    assert len(matches) == 0


def test_family_matcher_disambiguates_same_name_by_vpa_and_rejects_strangers():
    family = [
        {"id": "fam-bro", "name": "Rahul", "relationship": "Sibling", "upi_vpa": "rahul.bro@okaxis", "phone": "9876543210"},
        {"id": "fam-cousin", "name": "Rahul", "relationship": "Relative", "upi_vpa": "rahul.cousin@ybl", "phone": "9123456789"},
    ]

    # 1. Exact VPA matches the right Rahul (even when both share exact same name)
    res_cousin = classifier.classify(
        TransactionClassificationInput(
            amount=Decimal("2500.00"),
            direction="DEBIT",
            original_narration="UPI/P2P/123456789012/Rahul/rahul.cousin@ybl/Support",
            transaction_date=date(2026, 12, 1),
            family_members=family,
        )
    )
    assert res_cousin.category == "Family & Child Care"
    assert res_cousin.matched_family_member_id == "fam-cousin"
    assert "family_member:fam-cousin" in res_cousin.tags

    # 2. Stranger with same name and different VPA must NOT match either family member
    res_stranger = classifier.classify(
        TransactionClassificationInput(
            amount=Decimal("1200.00"),
            direction="DEBIT",
            original_narration="UPI/P2P/123456789013/Rahul Sharma/rahul.work@okicici/Dinner",
            transaction_date=date(2026, 12, 1),
            family_members=family,
        )
    )
    assert res_stranger.matched_family_member_id is None
    assert res_stranger.category != "Family & Child Care"
    assert res_stranger.counterparty_type == "INDIVIDUAL"


def test_family_matcher_priority_tiers_p2m_guard_and_hyphenated_vpa():
    family = [
        {"id": "fam-1", "name": "Rahul", "relationship": "Relative"},
        {"id": "fam-2", "name": "Rahul Kumar", "relationship": "Sibling", "upi_vpa": "rahul-1@okaxis"},
        {"id": "fam-3", "name": "Ram", "relationship": "Parent"},
    ]

    # Exact hyphenated VPA on member[1] must beat weak name match on member[0]
    res_vpa = classifier.classify(
        TransactionClassificationInput(
            amount=Decimal("5000.00"),
            direction="DEBIT",
            original_narration="UPI/P2P/631982736122/RAHUL/rahul-1@okaxis/Monthly support",
            transaction_date=date(2026, 12, 2),
            family_members=family,
        )
    )
    assert res_vpa.matched_family_member_id == "fam-2"
    assert res_vpa.counterparty_identifier == "rahul-1@okaxis"

    # P2M / medical store sharing first name "Ram" must NOT match family member "Ram"
    res_p2m = classifier.classify(
        TransactionClassificationInput(
            amount=Decimal("480.00"),
            direction="DEBIT",
            original_narration="UPI/P2M/631982736199/SRI RAM MEDICALS/sriram@ybl/MEDICINE",
            transaction_date=date(2026, 12, 2),
            family_members=family,
        )
    )
    assert res_p2m.matched_family_member_id is None
    assert res_p2m.category == "Healthcare & Fitness"


def test_classifier_detects_family_member_by_vpa_phone_and_alias():
    family = [
        {
            "id": "fam-mom",
            "name": "Mom",
            "relationship": "Parent",
            "phone": "+91 98765 43210",
            "upi_vpa": "sunita.sharma@okaxis",
            "aliases": ["Sunita Sharma", "Amma"],
        }
    ]

    by_vpa = classifier.classify(
        TransactionClassificationInput(
            amount=Decimal("5000.00"),
            direction="DEBIT",
            original_narration="UPI/P2P/631982736999/SUNITA/sunita.sharma@okaxis/MONTHLY",
            transaction_date=date(2026, 11, 5),
            family_members=family,
        )
    )
    assert by_vpa.counterparty_type == "FAMILY_MEMBER"
    assert by_vpa.category == "Family & Child Care"
    assert by_vpa.transaction_type == "FAMILY_TRANSFER"
    assert by_vpa.matched_family_member_id == "fam-mom"
    assert by_vpa.matched_family_member_name == "Mom"
    assert by_vpa.merchant_name == "Money sent to Mom"
    assert "family" in by_vpa.tags
    assert "family_support" in by_vpa.tags

    by_phone = classifier.classify(
        TransactionClassificationInput(
            amount=Decimal("2500.00"),
            direction="DEBIT",
            original_narration="UPI/P2P/631982737000/9876543210/9876543210@ybl/GROCERY",
            transaction_date=date(2026, 11, 6),
            family_members=family,
        )
    )
    assert by_phone.counterparty_type == "FAMILY_MEMBER"
    assert by_phone.category == "Family & Child Care"
    assert by_phone.matched_family_member_name == "Mom"

    by_alias = classifier.classify(
        TransactionClassificationInput(
            amount=Decimal("3000.00"),
            direction="DEBIT",
            original_narration="NEFT/HDFC000123/SUNITA SHARMA/SUPPORT",
            transaction_date=date(2026, 11, 7),
            family_members=family,
        )
    )
    assert by_alias.counterparty_type == "FAMILY_MEMBER"
    assert by_alias.category == "Family & Child Care"
    assert by_alias.merchant_name == "Money sent to Mom"


def test_classifier_applies_user_classification_rules():
    rules = [
        {
            "match_field": "UPI_VPA",
            "match_pattern": "landlord@okicici",
            "assigned_category": "Housing & Rent",
            "assigned_type": "EXPENSE",
        }
    ]
    res = classifier.classify(
        TransactionClassificationInput(
            amount=Decimal("22000.00"),
            direction="DEBIT",
            original_narration="UPI/P2P/631982737111/RAMESH/landlord@okicici/NOV",
            transaction_date=date(2026, 11, 2),
            user_rules=rules,
        )
    )
    assert res.category == "Housing & Rent"
    assert res.confidence == Decimal("0.9900")
    assert res.reason.startswith("USER_RULE:")


def test_user_rule_matches_collapsed_rrn_narration_pattern():
    rules = [
        {
            "match_field": "NARATION_CONTAINS",
            "match_pattern": "UPI/DR//MEERA D/KVBL/devanmeera/UPI -",
            "assigned_category": "Housing & Rent",
            "assigned_type": "EXPENSE",
        }
    ]
    res = classifier.classify(
        TransactionClassificationInput(
            amount=Decimal("18000.00"),
            direction="DEBIT",
            original_narration="TO TRANSFER-UPI/DR/634412345678/MEERA D/KVBL/devanmeera/UPI",
            transaction_date=date(2026, 12, 5),
            user_rules=rules,
        )
    )
    assert res.category == "Housing & Rent"
    assert res.confidence == Decimal("0.9900")
    assert res.reason.startswith("USER_RULE:")


def test_classifier_handles_indian_local_shop_heuristics():
    kirana = classifier.classify(
        TransactionClassificationInput(
            amount=Decimal("240.00"),
            direction="DEBIT",
            original_narration="UPI/P2M/631982737200/BALAJI GENERAL STORE/q123@ybl/UPI",
            transaction_date=date(2026, 11, 12),
        )
    )
    assert kirana.category == "Groceries"

    salon = classifier.classify(
        TransactionClassificationInput(
            amount=Decimal("350.00"),
            direction="DEBIT",
            original_narration="UPI/P2M/631982737201/TRENDZ SALON/q456@ybl/UPI",
            transaction_date=date(2026, 11, 13),
        )
    )
    assert salon.category == "Personal Care & Grooming"

    hardware = classifier.classify(
        TransactionClassificationInput(
            amount=Decimal("680.00"),
            direction="DEBIT",
            original_narration="UPI/P2M/631982737202/LAXMI HARDWARE/q789@ybl/UPI",
            transaction_date=date(2026, 11, 14),
        )
    )
    assert hardware.category == "Home & Maintenance"


def test_upi_parser_handles_hyphenated_vpa_and_sets_clean_merchant_name():
    from calculation_engine.bank_ingestion.base_adapter import BaseBankAdapter, extract_transaction_reference

    # Hyphenated VPA in HDFC hyphen-delimited format must not split or lose VPA
    hdfc_upi = parse_upi_narration("UPI-RAHUL SHARMA-rahul-1@okaxis-HDFC0000123-631982736122-RENT")
    assert hdfc_upi is not None
    assert hdfc_upi["vpa"] == "rahul-1@okaxis"
    assert hdfc_upi["counterparty_name"] == "Rahul Sharma"
    assert hdfc_upi["note"] == "RENT"

    # P2P / unknown shop classification must set merchant_name so title isn't raw narration
    p2p_cls = classifier.classify(
        TransactionClassificationInput(
            amount=Decimal("1500.00"),
            direction="DEBIT",
            original_narration="UPI/P2P/631982736122/SURESH KUMAR/suresh@okicici/UPI",
            transaction_date=date(2026, 11, 15),
        )
    )
    assert p2p_cls.merchant_name == "Suresh Kumar"
    assert p2p_cls.counterparty_name == "Suresh Kumar"

    # Unified reference extraction across slash & visual lines
    assert extract_transaction_reference("UPI/P2M/631982736122/SWIGGY/swiggy@icici") == "631982736122"
    assert extract_transaction_reference("UPI/631982736122/SWIGGY") == "631982736122"

    # Visual PDF parser must ignore header/summary Opening Balance lines and keep middle narration numbers
    class _DummyAdapter(BaseBankAdapter):
        def can_parse(self, content, filename): return False
        def parse(self, content, filename, passwords=None): raise NotImplementedError

    dummy = _DummyAdapter()
    assert dummy.finalize_visual_pdf_tx({
        "date": date(2026, 11, 1),
        "raw_idx": 1,
        "lines": ["01/11/2026 OPENING BALANCE 50,000.00"],
    }) is None

    parsed_tx = dummy.finalize_visual_pdf_tx({
        "date": date(2026, 11, 5),
        "raw_idx": 2,
        "lines": ["05/11/2026 UPI DR SECTOR 18 SHOP 12 450.00 DR 49,550.00 CR"],
    })
    assert parsed_tx is not None
    assert "SECTOR 18 SHOP 12" in parsed_tx.normalized_narration
    assert "450.00" not in parsed_tx.normalized_narration

    # Merchant/shop UPI IDs without explicit P2M tag must NOT be classified as P2P_TRANSFER / INDIVIDUAL
    shop_upi_cls = classifier.classify(
        TransactionClassificationInput(
            amount=Decimal("240.00"),
            direction="DEBIT",
            original_narration="UPI/631982736999/SHARMA KIRANA/paytm-987654@ptybl/UPI",
            transaction_date=date(2026, 11, 20),
        )
    )
    assert shop_upi_cls.counterparty_type == "MERCHANT"
    assert shop_upi_cls.transaction_type != "P2P_TRANSFER"

    # Low-confidence uncategorized transactions must set needs_review=True & confidence_tier="LOW"
    low_conf = classifier.classify(
        TransactionClassificationInput(
            amount=Decimal("777.00"),
            direction="DEBIT",
            original_narration="MISC TXN 9918273",
            transaction_date=date(2026, 11, 21),
        )
    )
    assert low_conf.needs_review is True
    assert low_conf.confidence_tier == "LOW"

    # Unknown VPA without P2P mode or merchant cues must stay UNKNOWN + needs_review=True (never blindly guess INDIVIDUAL)
    unknown_vpa_debit = classifier.classify(
        TransactionClassificationInput(
            amount=Decimal("450.00"),
            direction="DEBIT",
            original_narration="UPI/DR/631982739999/XYZ9182/xyz9182@okicici/NOTE",
            transaction_date=date(2026, 11, 22),
        )
    )
    assert unknown_vpa_debit.counterparty_type == "UNKNOWN"
    assert unknown_vpa_debit.transaction_type == "UNKNOWN"
    assert unknown_vpa_debit.needs_review is True
    assert unknown_vpa_debit.confidence_tier == "LOW"

    unknown_vpa_credit = classifier.classify(
        TransactionClassificationInput(
            amount=Decimal("900.00"),
            direction="CREDIT",
            original_narration="UPI/CR/631982739888/ALPHABETA/alphabeta@ybl/REF",
            transaction_date=date(2026, 11, 22),
        )
    )
    assert unknown_vpa_credit.counterparty_type == "UNKNOWN"
    assert unknown_vpa_credit.transaction_type == "OTHER_CREDIT"
    assert unknown_vpa_credit.needs_review is True


def test_transfer_matcher_matches_cross_bank_ifsc_and_owner_vpa_and_rejects_strangers():
    accounts_map = {
        "acc_sbi": {"name": "SBI Savings Account", "last_four": "3722"},
        "acc_ib": {"name": "Indian Bank Account", "last_four": "4333"},
    }
    txs = [
        # Pair 1: SBI -> Indian Bank (13,000) where IB narration shows SBIN IFSC + owner name
        {
            "id": "tx_sbi_deb_13k",
            "account_id": "acc_sbi",
            "amount": Decimal("13000.00"),
            "direction": "DEBIT",
            "date": date(2026, 12, 4),
            "original_narration": "WDL TFR UPI/DR/633810471392/R SARAN/IDIB",
        },
        {
            "id": "tx_ib_cred_13k",
            "account_id": "acc_ib",
            "amount": Decimal("13000.00"),
            "direction": "CREDIT",
            "date": date(2026, 12, 4),
            "original_narration": "SBIN0014619/R SARAN/UPI",
        },
        # Pair 2: Indian Bank -> SBI (5,000) where IB narration shows SBIN IFSC + owner VPA handle
        {
            "id": "tx_ib_deb_5k",
            "account_id": "acc_ib",
            "amount": Decimal("5000.00"),
            "direction": "DEBIT",
            "date": date(2026, 12, 5),
            "original_narration": "SBIN0014619/IAMSARAN.AI@OKAXIS",
        },
        {
            "id": "tx_sbi_cred_5k",
            "account_id": "acc_sbi",
            "amount": Decimal("5000.00"),
            "direction": "CREDIT",
            "date": date(2026, 12, 5),
            "original_narration": "DEP TFR UPI/CR/633980011223/Mr R Saran",
        },
        # Unrelated non-transfer with SBIN IFSC from a stranger/landlord MUST NOT match
        {
            "id": "tx_sbi_deb_landlord",
            "account_id": "acc_sbi",
            "amount": Decimal("9000.00"),
            "direction": "DEBIT",
            "date": date(2026, 12, 6),
            "original_narration": "WDL TFR UPI/DR/634000482872/LANDLORD",
        },
        {
            "id": "tx_ib_cred_friend",
            "account_id": "acc_ib",
            "amount": Decimal("9000.00"),
            "direction": "CREDIT",
            "date": date(2026, 12, 6),
            "original_narration": "SBIN0014619/ROHIT KUMAR/REIMBURSEMENT",
        },
    ]

    matches = match_internal_transfers(
        txs,
        accounts_map=accounts_map,
        owner_names=["R Saran"],
    )
    matched_pairs = {(m.debit_tx_id, m.credit_tx_id) for m in matches}
    assert ("tx_sbi_deb_13k", "tx_ib_cred_13k") in matched_pairs
    assert ("tx_ib_deb_5k", "tx_sbi_cred_5k") in matched_pairs
    assert ("tx_sbi_deb_landlord", "tx_ib_cred_friend") not in matched_pairs
    assert len(matches) == 2


def test_card_pos_hospital_and_local_merchants_classify_cleanly():
    from calculation_engine.intelligence.upi_parser import parse_card_pos_narration

    # Real SBI Debit Card POS hospital narration & alert narration (including ATM-tagged POS rows)
    for narr, expected_ref in [
        ("WDL TFR POS 634513793001 M S SRI SAKTHI AMMA HEA", "634513793001"),
        ("WDL TFR ATM POS 634509070001 M S SRI SAKTHI AMMA HEA", "634509070001"),
        ("BY ATM CARD 634513793001 M S SRI SAKTHI AMMA HEA", "634513793001"),
        ("POS/634513793001/M S SRI SAKTHI AMMA HEA/VELLORE", "634513793001"),
    ]:
        parsed_pos = parse_card_pos_narration(narr)
        assert parsed_pos is not None
        assert parsed_pos["reference_number"] == expected_ref
        assert parsed_pos["counterparty_name"] == "Sri Sakthi Amma Health"

        res = classifier.classify(
            TransactionClassificationInput(
                amount=Decimal("8324.00"),
                direction="DEBIT",
                original_narration=narr,
                transaction_date=date(2026, 12, 11),
            )
        )
        assert res.counterparty_type == "MERCHANT"
        assert res.merchant_name == "Sri Sakthi Amma Health"
        assert res.category == "Healthcare & Fitness"

    # Local neighbourhood Indian businesses should never collapse into vague 'Other Expense'
    local_eatery = classifier.classify(
        TransactionClassificationInput(
            amount=Decimal("180.00"),
            direction="DEBIT",
            original_narration="TO TRANSFER-UPI/DR/634410001122/M S MURUGAN BHAVAN/SBIN/murugan@oksbi/UPI",
            transaction_date=date(2026, 12, 10),
        )
    )
    assert local_eatery.counterparty_type == "MERCHANT"
    assert local_eatery.merchant_name == "Murugan Bhavan"
    assert local_eatery.category == "Food & Dining"

    local_kirana = classifier.classify(
        TransactionClassificationInput(
            amount=Decimal("420.00"),
            direction="DEBIT",
            original_narration="TO TRANSFER-UPI/DR/634420001133/SRI LAKSHMI PROVISION/IDIB/slp@okicici/UPI",
            transaction_date=date(2026, 12, 10),
        )
    )
    assert local_kirana.counterparty_type == "MERCHANT"
    assert "Grocer" in local_kirana.category

    # SBI 9-char truncated UPI hospital narration + generic UPI with hospital remarks
    hosp_upi = classifier.classify(
        TransactionClassificationInput(
            amount=Decimal("1500.00"),
            direction="DEBIT",
            original_narration="TO TRANSFER-UPI/DR/634412345678/SRI SAKTH/UTIB/sakthi@okaxis/OPD",
            transaction_date=date(2026, 12, 10),
        )
    )
    assert hosp_upi.channel == "UPI"
    assert hosp_upi.category == "Healthcare & Fitness"
    assert hosp_upi.merchant_name == "Sri Sakthi Amma Health"


