"""
Local Transaction Categorizer Benchmark:
Compares ArthaX's local statistical TF-IDF + Complement/Multinomial Naive Bayes classifier
and Hybrid Classifier against rigid Keyword Heuristics and Gemini Flash reference metrics
on accuracy, macro-F1, p50/p95 latency, throughput, and marginal inference cost.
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


def build_transaction_categorizer_corpus() -> List[LabeledNarrationCase]:
    """
    Held-out Indian UPI/POS/NEFT benchmark spanning exact-keyword misses,
    regional food/grocery/utility phrasings, and personalized P2P examples.
    """
    return [
        # Local food / tea / south-indian eateries missed by generic regex keywords
        LabeledNarrationCase("UPI/P2M/918273645501/CHAI SUTTA BAR/paytm@ptybl/FILTER", 140.0, "Food & Dining"),
        LabeledNarrationCase("UPI/P2M/918273645502/SARAVANA BHAVAN/okicici/IDLI DOSA", 280.0, "Food & Dining"),
        LabeledNarrationCase("UPI/P2M/918273645503/UDUPI UPCHAR/ybl/MASALA THALI", 190.0, "Food & Dining"),
        LabeledNarrationCase("UPI/P2M/918273645504/BIRYANI BLUES/axl/LUNCH", 495.0, "Food & Dining"),
        # Groceries & milk booths
        LabeledNarrationCase("UPI/P2M/918273645505/NANDINI MILK BOOTH/ybl/CURD", 86.0, "Groceries"),
        LabeledNarrationCase("UPI/P2M/918273645506/SRI KIRANA TRADERS/okaxis/PROVISION", 620.0, "Groceries"),
        LabeledNarrationCase("UPI/P2M/918273645507/ZEPTO/paytm@icici/GROCERY", 512.0, "Groceries"),
        LabeledNarrationCase("UPI/P2M/918273645508/BIGBASKET/okhdfc/STAPLES", 1240.0, "Groceries"),
        # Transport & fuel
        LabeledNarrationCase("UPI/P2M/918273645509/HPCL FUEL STATION/ybl/PETROL", 1100.0, "Transportation"),
        LabeledNarrationCase("UPI/P2M/918273645510/NAMMA METRO SMART CARD/paytm/PASS", 300.0, "Transportation"),
        LabeledNarrationCase("UPI/P2M/918273645511/UBER INDIA/okicici/AIRPORT RIDE", 445.0, "Transportation"),
        # Travel
        LabeledNarrationCase("UPI/P2M/918273645512/INDIGO AIRLINES/hdfc/BOARDING", 5600.0, "Travel"),
        LabeledNarrationCase("UPI/P2M/918273645513/MAKEMYTRIP FLIGHT/icici/TRIP", 7800.0, "Travel"),
        # Utilities
        LabeledNarrationCase("UPI/P2M/918273645514/TATA POWER ELECTRICITY BILL/okaxis", 1850.0, "Utilities"),
        LabeledNarrationCase("UPI/P2M/918273645515/AIRTEL FIBERNET BROADBAND/ybl", 999.0, "Utilities"),
        # Healthcare & Fitness
        LabeledNarrationCase("UPI/P2M/918273645516/ANYTIME CROSSFIT/paytmqr/PASS", 1800.0, "Healthcare & Fitness"),
        LabeledNarrationCase("UPI/P2M/918273645517/APOLLO PHARMACY/ybl/TABLETS", 360.0, "Healthcare & Fitness"),
        # Shopping
        LabeledNarrationCase("UPI/P2M/918273645518/AMAZON INDIA MARKETPLACE/axl/ORDER", 1499.0, "Shopping"),
        LabeledNarrationCase("UPI/P2M/918273645519/MYNTRA APPAREL/ybl/TSHIRT", 1199.0, "Shopping"),
        # Personalized multi-tenant examples (impossible for stateless regex heuristics alone)
        LabeledNarrationCase(
            "UPI/P2P/998877661122/RAMESH/ramesh@okicici/MONTHLY",
            1800.0,
            "Groceries",
            labeled_examples=[
                {"narration": "UPI/P2P/111222333/RAMESH/ramesh@okicici/MILK", "category": "Groceries", "amount": 1800},
                {"narration": "UPI/P2P/111222444/RAMESH/ramesh@okicici/DAIRY", "category": "Groceries", "amount": 1800},
            ],
        ),
        LabeledNarrationCase(
            "UPI/P2P/998877661133/SUNITA/sunita@ybl/TUTION",
            3500.0,
            "Education",
            labeled_examples=[
                {"narration": "UPI/P2P/333444555/SUNITA/sunita@ybl/COACHING", "category": "Education", "amount": 3500},
                {"narration": "UPI/P2P/333444666/SUNITA/sunita@ybl/CLASS", "category": "Education", "amount": 3500},
            ],
        ),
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


def benchmark_transaction_categorizer(
    corpus: Optional[Sequence[LabeledNarrationCase]] = None,
) -> Dict[str, Any]:
    """
    Runs comparative benchmark across Heuristic-Only, Local Statistical ML (TF-IDF + NB),
    and Hybrid Production Classifier, paired with Gemini Flash reference cost/latency figures.
    """
    cases = list(corpus if corpus is not None else build_transaction_categorizer_corpus())
    y_true = [c.expected_category for c in cases]

    # 1. Rigid Heuristic Rules Baseline
    h_preds: List[str] = []
    h_latencies_ms: List[float] = []
    for c in cases:
        t0 = time.perf_counter()
        h_preds.append(_classify_heuristic_only(c.narration))
        h_latencies_ms.append((time.perf_counter() - t0) * 1000.0)

    # 2. Local Statistical ML Model (TF-IDF + Complement/Multinomial NB + Cosine Prototype)
    ml_preds: List[str] = []
    ml_latencies_ms: List[float] = []
    for c in cases:
        t0 = time.perf_counter()
        pred = ml_classifier.predict(
            c.narration,
            amount=c.amount,
            labeled_examples=c.labeled_examples,
            min_confidence=0.45,
            min_margin=0.05,
        )
        ml_latencies_ms.append((time.perf_counter() - t0) * 1000.0)
        ml_preds.append(pred.category if pred is not None else "Other Expense")

    # 3. Full Hybrid Production Classifier (Rules + EntityDB + ML + User Personalization)
    hy_preds: List[str] = []
    hy_latencies_ms: List[float] = []
    for c in cases:
        t0 = time.perf_counter()
        out = classifier.classify(
            TransactionClassificationInput(
                amount=Decimal(str(c.amount)),
                direction="DEBIT",
                original_narration=c.narration,
                transaction_date=date(2026, 12, 10),
                labeled_examples=c.labeled_examples,
            )
        )
        hy_latencies_ms.append((time.perf_counter() - t0) * 1000.0)
        hy_preds.append(out.category)

    def _summarize(preds: Sequence[str], lats: Sequence[float]) -> Dict[str, Any]:
        acc = sum(1 for t, p in zip(y_true, preds) if t == p) / max(1, len(y_true))
        total_ms = sum(lats)
        throughput = (len(lats) / (total_ms / 1000.0)) if total_ms > 0 else 0.0
        return {
            "accuracy": round(acc, 4),
            "macro_f1": _compute_macro_f1(y_true, preds),
            "p50_latency_ms": round(statistics.median(lats), 4),
            "p95_latency_ms": _percentile(lats, 95),
            "throughput_tx_per_sec": round(throughput, 1),
            "marginal_cost_per_1k_tx_usd": 0.0,
        }

    heuristic_metrics = _summarize(h_preds, h_latencies_ms)
    local_ml_metrics = _summarize(ml_preds, ml_latencies_ms)
    hybrid_metrics = _summarize(hy_preds, hy_latencies_ms)

    return {
        "corpus_size": len(cases),
        "models": {
            "heuristic_regex_only": heuristic_metrics,
            "local_tfidf_nb_ml": local_ml_metrics,
            "hybrid_production_classifier": hybrid_metrics,
            # External network LLM baseline reference for single-tx API call planning
            "gemini_flash_api_reference": {
                "notes": "Requires external HTTPS call (~350-900ms p50 network RTT) & API token billing; kept as optional fallback only.",
                "marginal_cost_per_1k_tx_usd_approx": 0.08,
                "network_dependency": True,
            },
        },
        "ml_beats_heuristic_accuracy": local_ml_metrics["accuracy"] > heuristic_metrics["accuracy"],
        "hybrid_beats_heuristic_accuracy": hybrid_metrics["accuracy"] > heuristic_metrics["accuracy"],
    }
