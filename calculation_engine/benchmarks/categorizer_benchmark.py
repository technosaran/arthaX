"""
Local Transaction Categorizer Evaluation Suite (Separated Tracks):
Explicitly separates evaluation across 3 distinct tracks:
1. Zero-shot generalization (unseen Indian merchants, VPA handles, POS/IMPS/NEFT).
2. User personalization & tenant isolation (with vs without labeled_examples).
3. Abstention, ambiguity, false-positive guard & confidence calibration (ECE).
"""

from __future__ import annotations

import statistics
import time
from dataclasses import dataclass
from datetime import date
from decimal import Decimal
from typing import Any, Dict, List, Optional, Sequence

from calculation_engine.intelligence.classifier import _HEURISTIC_RULES, classifier
from calculation_engine.intelligence.ml_classifier import ml_classifier
from calculation_engine.intelligence.models import TransactionClassificationInput


@dataclass(frozen=True)
class LabeledNarrationCase:
    narration: str
    amount: float
    expected_category: str
    labeled_examples: Optional[List[Dict[str, Any]]] = None
    expect_abstain_without_history: bool = False


def build_generalization_corpus() -> List[LabeledNarrationCase]:
    """Zero-shot unseen narrations with zero user personalization hints."""
    return [
        # Food & Dining
        LabeledNarrationCase("UPI/P2M/918273645501/CHAI SUTTA BAR/paytm@ptybl/FILTER", 140.0, "Food & Dining"),
        LabeledNarrationCase("UPI/P2M/918273645502/SARAVANA BHAVAN/okicici/IDLI DOSA", 280.0, "Food & Dining"),
        LabeledNarrationCase("UPI/P2M/918273645503/UDUPI UPCHAR/ybl/MASALA THALI", 190.0, "Food & Dining"),
        LabeledNarrationCase("UPI/P2M/918273645504/BIRYANI BLUES/axl/LUNCH", 495.0, "Food & Dining"),
        LabeledNarrationCase("POS/00441122/ADYAR ANANDA BHAVAN/SNACKS", 320.0, "Food & Dining"),
        # Groceries
        LabeledNarrationCase("UPI/P2M/918273645505/NANDINI MILK BOOTH/ybl/CURD", 86.0, "Groceries"),
        LabeledNarrationCase("UPI/P2M/918273645506/SRI KIRANA TRADERS/okaxis/PROVISION", 620.0, "Groceries"),
        LabeledNarrationCase("UPI/P2M/918273645507/ZEPTO/paytm@icici/GROCERY", 512.0, "Groceries"),
        LabeledNarrationCase("UPI/P2M/918273645508/BIGBASKET/okhdfc/STAPLES", 1240.0, "Groceries"),
        LabeledNarrationCase("UPI/P2M/918273645520/HERITAGE MILK/ybl/DAIRY", 125.0, "Groceries"),
        # Transportation
        LabeledNarrationCase("UPI/P2M/918273645509/HPCL FUEL STATION/ybl/PETROL", 1100.0, "Transportation"),
        LabeledNarrationCase("UPI/P2M/918273645510/NAMMA METRO SMART CARD/paytm/PASS", 300.0, "Transportation"),
        LabeledNarrationCase("UPI/P2M/918273645511/UBER INDIA/okicici/AIRPORT RIDE", 445.0, "Transportation"),
        LabeledNarrationCase("UPI/P2M/918273645521/NHAI FASTAG TOLL/icici/HIGHWAY", 240.0, "Transportation"),
        # Travel
        LabeledNarrationCase("UPI/P2M/918273645512/INDIGO AIRLINES/hdfc/BOARDING", 5600.0, "Travel"),
        LabeledNarrationCase("UPI/P2M/918273645513/MAKEMYTRIP FLIGHT/icici/TRIP", 7800.0, "Travel"),
        LabeledNarrationCase("UPI/P2M/918273645522/IRCTC RAILWAY TATKAL/sbi/TICKET", 1640.0, "Travel"),
        # Utilities
        LabeledNarrationCase("UPI/P2M/918273645514/TATA POWER ELECTRICITY BILL/okaxis", 1850.0, "Utilities"),
        LabeledNarrationCase("UPI/P2M/918273645515/AIRTEL FIBERNET BROADBAND/ybl", 999.0, "Utilities"),
        LabeledNarrationCase("UPI/P2M/918273645523/ACT FIBERNET WIFI/okhdfc/MONTHLY", 1062.0, "Utilities"),
        # Healthcare & Fitness
        LabeledNarrationCase("UPI/P2M/918273645516/ANYTIME CROSSFIT/paytmqr/PASS", 1800.0, "Healthcare & Fitness"),
        LabeledNarrationCase("UPI/P2M/918273645517/APOLLO PHARMACY/ybl/TABLETS", 360.0, "Healthcare & Fitness"),
        LabeledNarrationCase("UPI/P2M/918273645524/THYROCARE DIAGNOSTICS/ybl/LAB TEST", 950.0, "Healthcare & Fitness"),
        # Shopping
        LabeledNarrationCase("UPI/P2M/918273645518/AMAZON INDIA MARKETPLACE/axl/ORDER", 1499.0, "Shopping"),
        LabeledNarrationCase("UPI/P2M/918273645519/MYNTRA APPAREL/ybl/TSHIRT", 1199.0, "Shopping"),
        LabeledNarrationCase("UPI/P2M/918273645525/DECATHLON SPORTS GEAR/okaxis/SHOP", 2299.0, "Shopping"),
        # Entertainment / Subscriptions
        LabeledNarrationCase("UPI/P2M/918273645526/PVR INOX CINEMAS/ybl/TICKETS", 780.0, "Entertainment"),
        LabeledNarrationCase("UPI/P2M/918273645527/SPOTIFY INDIA PREMIUM/okicici", 119.0, "Entertainment"),
        # Education
        LabeledNarrationCase("UPI/P2M/918273645528/UDEMY COURSERA ONLINE/ybl/COURSE", 1499.0, "Education"),
        LabeledNarrationCase("UPI/P2M/918273645529/SAPNA BOOK HOUSE/okhdfc/TEXTBOOK", 650.0, "Education"),
    ]


def build_personalization_corpus() -> List[LabeledNarrationCase]:
    """Opaque P2P personalization cases (zero lexical hints; must revert when labeled_examples absent)."""
    return [
        LabeledNarrationCase(
            "UPI/P2P/998877661122/RAMESH/ramesh@okicici/OCT",
            1800.0,
            "Groceries",
            labeled_examples=[
                {"narration": "UPI/P2P/111222333/RAMESH/ramesh@okicici/MILK", "category": "Groceries", "amount": 1800},
                {"narration": "UPI/P2P/111222444/RAMESH/ramesh@okicici/DAIRY", "category": "Groceries", "amount": 1800},
            ],
            expect_abstain_without_history=True,
        ),
        LabeledNarrationCase(
            "UPI/P2P/998877661133/SUNITA/sunita@ybl/OCT",
            3500.0,
            "Education",
            labeled_examples=[
                {"narration": "UPI/P2P/333444555/SUNITA/sunita@ybl/COACHING", "category": "Education", "amount": 3500},
                {"narration": "UPI/P2P/333444666/SUNITA/sunita@ybl/CLASS", "category": "Education", "amount": 3500},
            ],
            expect_abstain_without_history=True,
        ),
        LabeledNarrationCase(
            "UPI/P2P/998877661144/KARTHIK RAO/karthik@okaxis/OCT",
            22000.0,
            "Rent & Housing",
            labeled_examples=[
                {"narration": "UPI/P2P/555666777/KARTHIK RAO/karthik@okaxis/SEP", "category": "Rent & Housing", "amount": 22000},
                {"narration": "UPI/P2P/555666888/KARTHIK RAO/karthik@okaxis/AUG", "category": "Rent & Housing", "amount": 22000},
            ],
            expect_abstain_without_history=True,
        ),
        LabeledNarrationCase(
            "UPI/P2P/998877661155/LAKSHMI DEVI/lakshmi@oksbi/OCT",
            4500.0,
            "Home & Maintenance",
            labeled_examples=[
                {"narration": "UPI/P2P/777888999/LAKSHMI DEVI/lakshmi@oksbi/CLEANING", "category": "Home & Maintenance", "amount": 4500},
                {"narration": "UPI/P2P/777888000/LAKSHMI DEVI/lakshmi@oksbi/MAID", "category": "Home & Maintenance", "amount": 4500},
            ],
            expect_abstain_without_history=True,
        ),
    ]


def build_ambiguous_abstention_corpus() -> List[str]:
    """Opaque/gibberish/unidentifiable P2P strings where safe abstention is required."""
    return [
        "XYZ9182 ALPHABETA QWER1234",
        "UPI/P2P/991122334455/ANKIT VERMA/ankit123@okicici/SETTLE",
        "UPI/P2P/881122334466/ROHAN SHARMA/rohan@ybl/SPLIT",
        "IMPS/99228833/SURESH KUMAR/REF9911",
        "NEFT/88119922/DEEPAK GUPTA/TXN",
        "ACH DR 991188223344",
    ]


def _classify_heuristic_only(narration: str) -> str:
    upper = narration.upper()
    for category, _tx_type, regex in _HEURISTIC_RULES:
        if regex.search(upper):
            return category
    return "Other Expense"


def _compute_macro_f1(y_true: Sequence[str], y_pred: Sequence[str]) -> float:
    labels = sorted(set(y_true))
    f1_scores: List[float] = []
    for lbl in labels:
        tp = sum(1 for t, p in zip(y_true, y_pred) if t == lbl and p == lbl)
        fp = sum(1 for t, p in zip(y_true, y_pred) if t != lbl and p == lbl)
        fn = sum(1 for t, p in zip(y_true, y_pred) if t == lbl and p != lbl)
        prec = tp / (tp + fp) if (tp + fp) > 0 else 0.0
        rec = tp / (tp + fn) if (tp + fn) > 0 else 0.0
        f1 = (2 * prec * rec / (prec + rec)) if (prec + rec) > 0 else 0.0
        f1_scores.append(f1)
    return round(sum(f1_scores) / max(1, len(f1_scores)), 4)


def _percentile(values: Sequence[float], pct: float) -> float:
    if not values:
        return 0.0
    ordered = sorted(values)
    idx = min(len(ordered) - 1, int(round((pct / 100.0) * (len(ordered) - 1))))
    return round(ordered[idx], 4)


def _summarize_track(
    cases: Sequence[LabeledNarrationCase],
    include_history: bool,
) -> Dict[str, Any]:
    y_true = [c.expected_category for c in cases]
    h_preds: List[str] = []
    ml_preds: List[str] = []
    hy_preds: List[str] = []
    ml_confidences: List[float] = []
    ml_correct_flags: List[int] = []
    h_lats: List[float] = []
    ml_lats: List[float] = []
    hy_lats: List[float] = []

    for c in cases:
        t0 = time.perf_counter()
        h_preds.append(_classify_heuristic_only(c.narration))
        h_lats.append((time.perf_counter() - t0) * 1000.0)

        examples = c.labeled_examples if include_history else None
        t1 = time.perf_counter()
        pred = ml_classifier.predict(
            c.narration,
            amount=c.amount,
            labeled_examples=examples,
            min_confidence=0.45,
            min_margin=0.05,
        )
        ml_lats.append((time.perf_counter() - t1) * 1000.0)
        cat_ml = pred.category if pred is not None else "Other Expense"
        ml_preds.append(cat_ml)
        if pred is not None:
            ml_confidences.append(float(pred.confidence))
            ml_correct_flags.append(1 if cat_ml == c.expected_category else 0)

        t2 = time.perf_counter()
        hy = classifier.classify(
            TransactionClassificationInput(
                amount=Decimal(str(c.amount)),
                direction="DEBIT",
                original_narration=c.narration,
                transaction_date=date(2026, 12, 10),
                labeled_examples=examples,
            )
        )
        hy_lats.append((time.perf_counter() - t2) * 1000.0)
        hy_preds.append(hy.category)

    def _m(preds: Sequence[str], lats: Sequence[float]) -> Dict[str, Any]:
        acc = sum(1 for t, p in zip(y_true, preds) if t == p) / max(1, len(y_true))
        return {
            "accuracy": round(acc, 4),
            "macro_f1": _compute_macro_f1(y_true, preds),
            "p50_latency_ms": round(statistics.median(lats), 4) if lats else 0.0,
            "p95_latency_ms": _percentile(lats, 95),
            "marginal_cost_per_1k_tx_usd": 0.0,
        }

    ece = (
        round(abs((sum(ml_confidences) / len(ml_confidences)) - (sum(ml_correct_flags) / len(ml_correct_flags))), 4)
        if ml_confidences
        else 0.0
    )

    return {
        "corpus_size": len(cases),
        "heuristic_regex_only": _m(h_preds, h_lats),
        "local_tfidf_nb_ml": {**_m(ml_preds, ml_lats), "confidence_calibration_gap": ece},
        "hybrid_production_classifier": _m(hy_preds, hy_lats),
    }


def benchmark_transaction_categorizer() -> Dict[str, Any]:
    """
    Separately evaluates zero-shot generalization, multi-tenant personalization
    (including isolation without labeled_examples), and safe abstention/false positives.
    """
    gen_cases = build_generalization_corpus()
    pers_cases = build_personalization_corpus()
    ambig_cases = build_ambiguous_abstention_corpus()

    gen_metrics = _summarize_track(gen_cases, include_history=False)
    pers_metrics = _summarize_track(pers_cases, include_history=True)
    pers_without_history = _summarize_track(pers_cases, include_history=False)

    # Abstention & False Positive guard: ML must abstain OR Hybrid must flag needs_review on opaque P2P
    false_positives = 0
    abstained_cleanly = 0
    for narr in ambig_cases:
        pred = ml_classifier.predict(narr, amount=1500.0)
        hy = classifier.classify(
            TransactionClassificationInput(
                amount=Decimal("1500.00"),
                direction="DEBIT",
                original_narration=narr,
                transaction_date=date(2026, 12, 10),
            )
        )
        if pred is None and (hy.category in ("Person-to-Person", "Other Expense") or hy.needs_review):
            abstained_cleanly += 1
        else:
            false_positives += 1

    return {
        "tracks": {
            "generalization": gen_metrics,
            "personalization": pers_metrics,
            "personalization_isolation_without_history": pers_without_history,
            "abstention_and_ambiguity": {
                "corpus_size": len(ambig_cases),
                "safe_abstention_count": abstained_cleanly,
                "false_positive_count": false_positives,
                "safe_abstention_rate": round(abstained_cleanly / max(1, len(ambig_cases)), 4),
            },
        },
        "gemini_flash_api_reference": {
            "notes": "External HTTPS network dependency; kept strictly as fallback while local hybrid remains default.",
            "network_dependency": True,
        },
        "generalization_ml_beats_heuristic": (
            gen_metrics["local_tfidf_nb_ml"]["accuracy"] > gen_metrics["heuristic_regex_only"]["accuracy"]
        ),
        "generalization_hybrid_beats_heuristic": (
            gen_metrics["hybrid_production_classifier"]["accuracy"] > gen_metrics["heuristic_regex_only"]["accuracy"]
        ),
    }
