"""
Synthetic & Edge-Case Statement-Parsing Benchmark (Identity-Matched Precision/Recall/F1).
Scores StatementParserRegistry across SBI, HDFC, ICICI, Axis, Kotak, and Indian Bank using
transaction-identity matching (penalizing extra, duplicate, missing, and misdated/mis-signed
transactions) and includes messy real-world variations (newest-first ordering, same-day repeats,
missing opening balance headers, negative overdraft balances, and AES-256 encrypted PDFs).
"""

from __future__ import annotations

import time
from dataclasses import dataclass
from datetime import date
from decimal import Decimal
from typing import Any, Dict, List, Optional, Sequence

import pymupdf

from calculation_engine.bank_ingestion.parser_registry import parser_registry


@dataclass(frozen=True)
class GroundTruthTx:
    transaction_date: date
    amount: Decimal
    direction: str
    narration_token: str


@dataclass(frozen=True)
class SyntheticStatementCase:
    bank: str
    filename: str
    fmt: str
    content: bytes
    expected_open: Decimal
    expected_close: Decimal
    transactions: Sequence[GroundTruthTx]
    passwords: Optional[List[str]] = None
    variation: str = "standard"


def _build_pdf_bytes(lines: Sequence[str], password: Optional[str] = None) -> bytes:
    doc = pymupdf.open()
    page = doc.new_page()
    y = 45
    for line in lines:
        page.insert_text((36, y), line, fontsize=9)
        y += 16
    if password:
        raw = doc.tobytes(
            encryption=pymupdf.PDF_ENCRYPT_AES_256,
            owner_pw=password,
            user_pw=password,
            permissions=pymupdf.PDF_PERM_ACCESSIBILITY | pymupdf.PDF_PERM_PRINT,
        )
    else:
        raw = doc.tobytes()
    doc.close()
    return raw


def build_synthetic_statement_corpus() -> List[SyntheticStatementCase]:
    """Diverse synthetic corpus spanning 6 banks and tricky formatting variations."""
    return [
        # 1. SBI chronological CSV with identical same-day charges
        SyntheticStatementCase(
            bank="SBI",
            filename="bench_sbi_same_day_repeats.csv",
            fmt="csv",
            variation="same_day_identical_amounts",
            content=(
                "Account No: 000099112233\n"
                "Txn Date,Value Date,Description,Ref No./Cheque No.,Branch Code,Debit,Credit,Balance\n"
                "01/11/2026,01/11/2026,UPI/P2M/1000112233/SWIGGY,UPI/101,0,250.00,,9750.00\n"
                "01/11/2026,01/11/2026,UPI/P2M/1000112299/SWIGGY,UPI/102,0,250.00,,9500.00\n"
                "02/11/2026,02/11/2026,SALARY CREDIT ACME CORP,SAL01,0,,55000.00,64500.00\n"
            ).encode("utf-8"),
            expected_open=Decimal("10000.00"),
            expected_close=Decimal("64500.00"),
            transactions=[
                GroundTruthTx(date(2026, 11, 1), Decimal("250.00"), "DEBIT", "SWIGGY"),
                GroundTruthTx(date(2026, 11, 1), Decimal("250.00"), "DEBIT", "SWIGGY"),
                GroundTruthTx(date(2026, 11, 2), Decimal("55000.00"), "CREDIT", "ACME"),
            ],
        ),
        # 2. SBI AES-256 encrypted PDF
        SyntheticStatementCase(
            bank="SBI",
            filename="bench_sbi_encrypted.pdf",
            fmt="pdf_encrypted",
            variation="encrypted_pdf",
            content=_build_pdf_bytes(
                [
                    "STATE BANK OF INDIA - ACCOUNT STATEMENT",
                    "Account Number: 30011223344   IFSC: SBIN0004321",
                    "Opening Balance: 15,000.00   Closing Balance: 18,850.00",
                    "04/11/2026 04/11/2026 UPI/DR/ZOMATO ORDER 650.00 Dr 14,350.00",
                    "06/11/2026 06/11/2026 NEFT CR CONSULTING FEE 4,500.00 Cr 18,850.00",
                ],
                password="SBIN9876",
            ),
            passwords=["WRONGPASS", "SBIN9876"],
            expected_open=Decimal("15000.00"),
            expected_close=Decimal("18850.00"),
            transactions=[
                GroundTruthTx(date(2026, 11, 4), Decimal("650.00"), "DEBIT", "ZOMATO"),
                GroundTruthTx(date(2026, 11, 6), Decimal("4500.00"), "CREDIT", "CONSULTING"),
            ],
        ),
        # 3. HDFC reverse-chronological (newest-first) order with missing opening header
        SyntheticStatementCase(
            bank="HDFC",
            filename="bench_hdfc_newest_first.csv",
            fmt="csv",
            variation="newest_first_missing_open_header",
            content=(
                "HDFC BANK LTD\n"
                "Date,Narration,Chq/Ref No,Value Dt,Withdrawal Amt,Deposit Amt,Closing Balance\n"
                "05/11/2026,UPI/BLINKIT GROCERIES,REF12,05/11/2026,1340.00,,35660.00\n"
                "01/11/2026,NEFT/55112233/CLIENT PAYOUT,REF11,01/11/2026,,12000.00,37000.00\n"
            ).encode("utf-8"),
            expected_open=Decimal("25000.00"),
            expected_close=Decimal("35660.00"),
            transactions=[
                GroundTruthTx(date(2026, 11, 1), Decimal("12000.00"), "CREDIT", "CLIENT"),
                GroundTruthTx(date(2026, 11, 5), Decimal("1340.00"), "DEBIT", "BLINKIT"),
            ],
        ),
        # 4. ICICI Overdraft / Negative Balance recovery
        SyntheticStatementCase(
            bank="ICICI",
            filename="bench_icici_overdraft.csv",
            fmt="csv",
            variation="negative_overdraft_balance",
            content=(
                "ICICI Bank Statement\nOpening Balance: -1000.00\n"
                "Transaction Date,Value Date,Cheque Number,Transaction Remarks,Withdrawal Amount (INR ),Deposit Amount (INR ),Balance (INR )\n"
                "02/11/2026,02/11/2026,CHQ10,UPI/UBER RIDES,540.00,, -1540.00\n"
                "04/11/2026,04/11/2026,CHQ11,DIVIDEND CREDIT INFY,,3540.00,2000.00\n"
            ).encode("utf-8"),
            expected_open=Decimal("-1000.00"),
            expected_close=Decimal("2000.00"),
            transactions=[
                GroundTruthTx(date(2026, 11, 2), Decimal("540.00"), "DEBIT", "UBER"),
                GroundTruthTx(date(2026, 11, 4), Decimal("3540.00"), "CREDIT", "DIVIDEND"),
            ],
        ),
        # 5. AXIS CSV
        SyntheticStatementCase(
            bank="AXIS",
            filename="bench_axis.csv",
            fmt="csv",
            content=(
                "AXIS BANK STATEMENT\nOpening Balance: 9000.00\n"
                "Tran Date,Value Date,Transaction Particulars,Chq No,Amount,DR/CR,Balance\n"
                "03/11/2026,03/11/2026,UPI/APOLLO PHARMACY,AX1,890.00,DR,8110.00\n"
                "05/11/2026,05/11/2026,INTEREST CREDIT,AX2,110.00,CR,8220.00\n"
            ).encode("utf-8"),
            expected_open=Decimal("9000.00"),
            expected_close=Decimal("8220.00"),
            transactions=[
                GroundTruthTx(date(2026, 11, 3), Decimal("890.00"), "DEBIT", "APOLLO"),
                GroundTruthTx(date(2026, 11, 5), Decimal("110.00"), "CREDIT", "INTEREST"),
            ],
        ),
        # 6. KOTAK CSV with refund reversal
        SyntheticStatementCase(
            bank="KOTAK",
            filename="bench_kotak.csv",
            fmt="csv",
            variation="refund_reversal",
            content=(
                "KOTAK MAHINDRA BANK\nCRN: 88776655\nOpening Balance: 20000.00\n"
                "Date,Description,Chq / Ref No,Amount,Dr / Cr,Balance\n"
                "01/11/2026,POS/DMART HYPERMARKET,KT1,3200.00,DR,16800.00\n"
                "03/11/2026,REFUND DMART REVERSAL,KT2,200.00,CR,17000.00\n"
            ).encode("utf-8"),
            expected_open=Decimal("20000.00"),
            expected_close=Decimal("17000.00"),
            transactions=[
                GroundTruthTx(date(2026, 11, 1), Decimal("3200.00"), "DEBIT", "DMART"),
                GroundTruthTx(date(2026, 11, 3), Decimal("200.00"), "CREDIT", "REFUND"),
            ],
        ),
        # 7. INDIAN BANK CSV
        SyntheticStatementCase(
            bank="INDIAN_BANK",
            filename="bench_indian_bank.csv",
            fmt="csv",
            content=(
                "INDIAN BANK\nAccount No: XXXXXX4333\n"
                "Date,Particulars,Cheque No,Withdrawals(Dr),Deposits(Cr),Balance\n"
                "10/11/2026,NEFT CR SALARY PAYOUT,,0.00,40000.00,50000.00\n"
                "11/11/2026,UPI/DR/BESCOM ELECTRICITY,,1450.00,0.00,48550.00\n"
            ).encode("utf-8"),
            expected_open=Decimal("10000.00"),
            expected_close=Decimal("48550.00"),
            transactions=[
                GroundTruthTx(date(2026, 11, 10), Decimal("40000.00"), "CREDIT", "SALARY"),
                GroundTruthTx(date(2026, 11, 11), Decimal("1450.00"), "DEBIT", "BESCOM"),
            ],
        ),
    ]


def score_parsed_vs_ground_truth(
    expected: Sequence[GroundTruthTx],
    parsed: Sequence[Any],
) -> Dict[str, Any]:
    """
    Order-independent identity matching across (date, amount, direction, narration_token).
    Strictly penalizes missing ground-truth rows AND extra/spurious parsed rows in precision/recall/F1.
    """
    unmatched_parsed_indices = list(range(len(parsed)))
    matched_count = 0

    for truth in expected:
        matched_idx: Optional[int] = None
        for idx in unmatched_parsed_indices:
            p = parsed[idx]
            p_narr = f"{getattr(p, 'original_narration', '')} {getattr(p, 'normalized_narration', '')}".upper()
            if (
                getattr(p, "transaction_date", None) == truth.transaction_date
                and getattr(p, "amount", None) == truth.amount
                and getattr(p, "direction", None) == truth.direction
                and truth.narration_token.upper() in p_narr
            ):
                matched_idx = idx
                break
        if matched_idx is not None:
            matched_count += 1
            unmatched_parsed_indices.remove(matched_idx)

    missing_count = len(expected) - matched_count
    extra_count = len(unmatched_parsed_indices)

    precision = matched_count / max(1, len(parsed)) if (expected or parsed) else 1.0
    recall = matched_count / max(1, len(expected)) if expected else (0.0 if parsed else 1.0)
    f1 = (2 * precision * recall / (precision + recall)) if (precision + recall) > 0 else 0.0

    return {
        "matched": matched_count,
        "missing": missing_count,
        "extra": extra_count,
        "precision": round(precision, 4),
        "recall": round(recall, 4),
        "f1": round(f1, 4),
    }


def run_statement_parsing_benchmark(
    corpus: Optional[Sequence[SyntheticStatementCase]] = None,
) -> Dict[str, Any]:
    """
    Runs synthetic corpus through StatementParserRegistry and scores identity-matched
    transaction precision, recall, F1, and balance reconciliation per bank.
    """
    cases = list(corpus if corpus is not None else build_synthetic_statement_corpus())
    per_bank_stats: Dict[str, Dict[str, Any]] = {}

    total_matched = 0
    total_missing = 0
    total_extra = 0
    total_reconciled_cases = 0

    for case in cases:
        t0 = time.perf_counter()
        res = parser_registry.parse_statement(
            content=case.content,
            filename=case.filename,
            bank_hint=case.bank,
            passwords=case.passwords,
        )
        elapsed_ms = (time.perf_counter() - t0) * 1000.0

        tx_score = score_parsed_vs_ground_truth(case.transactions, res.transactions)
        bank_bucket = per_bank_stats.setdefault(
            case.bank,
            {
                "cases": 0,
                "tx_expected": 0,
                "tx_parsed": 0,
                "matched": 0,
                "missing": 0,
                "extra": 0,
                "balance_reconciled_cases": 0,
                "total_latency_ms": 0.0,
                "variations": [],
            },
        )
        bank_bucket["cases"] += 1
        bank_bucket["tx_expected"] += len(case.transactions)
        bank_bucket["tx_parsed"] += len(res.transactions)
        bank_bucket["matched"] += tx_score["matched"]
        bank_bucket["missing"] += tx_score["missing"]
        bank_bucket["extra"] += tx_score["extra"]
        bank_bucket["total_latency_ms"] += elapsed_ms
        bank_bucket["variations"].append(case.variation)

        total_matched += tx_score["matched"]
        total_missing += tx_score["missing"]
        total_extra += tx_score["extra"]

        balance_ok = (
            res.success
            and res.validation.is_valid
            and res.metadata.opening_balance == case.expected_open
            and res.metadata.closing_balance == case.expected_close
        )
        if balance_ok:
            bank_bucket["balance_reconciled_cases"] += 1
            total_reconciled_cases += 1

    per_bank_scores: Dict[str, Dict[str, Any]] = {}
    for bank, stats in per_bank_stats.items():
        n_cases = max(1, stats["cases"])
        precision = stats["matched"] / max(1, stats["matched"] + stats["extra"])
        recall = stats["matched"] / max(1, stats["matched"] + stats["missing"])
        f1 = (2 * precision * recall / (precision + recall)) if (precision + recall) > 0 else 0.0
        recon_rate = stats["balance_reconciled_cases"] / n_cases
        per_bank_scores[bank] = {
            "cases": stats["cases"],
            "variations": stats["variations"],
            "transactions_expected": stats["tx_expected"],
            "transactions_parsed": stats["tx_parsed"],
            "matched": stats["matched"],
            "missing_transactions": stats["missing"],
            "extra_transactions": stats["extra"],
            "precision": round(precision, 4),
            "recall": round(recall, 4),
            "f1": round(f1, 4),
            "reconciliation_rate": round(recon_rate, 4),
            "overall_field_score": round((f1 + recon_rate) / 2.0, 4),
            "avg_latency_ms": round(stats["total_latency_ms"] / n_cases, 2),
        }

    agg_precision = total_matched / max(1, total_matched + total_extra)
    agg_recall = total_matched / max(1, total_matched + total_missing)
    agg_f1 = (2 * agg_precision * agg_recall / (agg_precision + agg_recall)) if (agg_precision + agg_recall) > 0 else 0.0
    aggregate_reconciliation_rate = total_reconciled_cases / max(1, len(cases))

    return {
        "total_cases": len(cases),
        "banks_evaluated": sorted(per_bank_scores.keys()),
        "aggregate_precision": round(agg_precision, 4),
        "aggregate_recall": round(agg_recall, 4),
        "aggregate_f1": round(agg_f1, 4),
        "aggregate_extra_transactions": total_extra,
        "aggregate_missing_transactions": total_missing,
        "aggregate_reconciliation_rate": round(aggregate_reconciliation_rate, 4),
        "per_bank": per_bank_scores,
        "benchmark_scope_note": "Synthetic/anonymized bank statement corpus across formatting variations; live bank PDF exports may exhibit additional vendor layout drift.",
    }
