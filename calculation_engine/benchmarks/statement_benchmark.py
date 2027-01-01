"""
Synthetic Statement-Parsing Benchmark (Per-Bank Field-Level Accuracy Scorer).
Generates deterministic synthetic CSV and AES-256 PDF statements across SBI, HDFC,
ICICI, Axis, Kotak, and Indian Bank, executes StatementParserRegistry, and scores
date, amount, direction, narration, and balance-reconciliation accuracy per bank.
"""

from __future__ import annotations

import time
from dataclasses import dataclass
from datetime import date
from decimal import Decimal
from typing import Any, Dict, List, Optional, Sequence, Tuple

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
    """Deterministic anonymized/synthetic corpus spanning 6 major Indian banks."""
    return [
        SyntheticStatementCase(
            bank="SBI",
            filename="bench_sbi.csv",
            fmt="csv",
            content=(
                "Account No: 000099112233\n"
                "Txn Date,Value Date,Description,Ref No./Cheque No.,Branch Code,Debit,Credit,Balance\n"
                "01/11/2026,01/11/2026,UPI/P2M/1000112233/SWIGGY,UPI/101,0,425.50,,9574.50\n"
                "02/11/2026,02/11/2026,SALARY CREDIT ACME CORP,SAL01,0,,55000.00,64574.50\n"
                "03/11/2026,03/11/2026,UPI/P2M/2000334455/AIRTEL,UPI/102,0,799.00,,63775.50\n"
            ).encode("utf-8"),
            expected_open=Decimal("10000.00"),
            expected_close=Decimal("63775.50"),
            transactions=[
                GroundTruthTx(date(2026, 11, 1), Decimal("425.50"), "DEBIT", "SWIGGY"),
                GroundTruthTx(date(2026, 11, 2), Decimal("55000.00"), "CREDIT", "ACME"),
                GroundTruthTx(date(2026, 11, 3), Decimal("799.00"), "DEBIT", "AIRTEL"),
            ],
        ),
        SyntheticStatementCase(
            bank="SBI",
            filename="bench_sbi_encrypted.pdf",
            fmt="pdf_encrypted",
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
        SyntheticStatementCase(
            bank="HDFC",
            filename="bench_hdfc.csv",
            fmt="csv",
            content=(
                "HDFC BANK LTD\nOpening Balance: 25000.00\n"
                "Date,Narration,Chq/Ref No,Value Dt,Withdrawal Amt,Deposit Amt,Closing Balance\n"
                "01/11/2026,NEFT/55112233/CLIENT PAYOUT,REF11,01/11/2026,,12000.00,37000.00\n"
                "05/11/2026,UPI/BLINKIT GROCERIES,REF12,05/11/2026,1340.00,,35660.00\n"
            ).encode("utf-8"),
            expected_open=Decimal("25000.00"),
            expected_close=Decimal("35660.00"),
            transactions=[
                GroundTruthTx(date(2026, 11, 1), Decimal("12000.00"), "CREDIT", "CLIENT"),
                GroundTruthTx(date(2026, 11, 5), Decimal("1340.00"), "DEBIT", "BLINKIT"),
            ],
        ),
        SyntheticStatementCase(
            bank="ICICI",
            filename="bench_icici.csv",
            fmt="csv",
            content=(
                "ICICI Bank Statement\nOpening Balance: 18000.00\n"
                "Transaction Date,Value Date,Cheque Number,Transaction Remarks,Withdrawal Amount (INR ),Deposit Amount (INR ),Balance (INR )\n"
                "02/11/2026,02/11/2026,CHQ10,UPI/UBER RIDES,540.00,,17460.00\n"
                "04/11/2026,04/11/2026,CHQ11,DIVIDEND CREDIT INFY,,1500.00,18960.00\n"
            ).encode("utf-8"),
            expected_open=Decimal("18000.00"),
            expected_close=Decimal("18960.00"),
            transactions=[
                GroundTruthTx(date(2026, 11, 2), Decimal("540.00"), "DEBIT", "UBER"),
                GroundTruthTx(date(2026, 11, 4), Decimal("1500.00"), "CREDIT", "DIVIDEND"),
            ],
        ),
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
        SyntheticStatementCase(
            bank="KOTAK",
            filename="bench_kotak.csv",
            fmt="csv",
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


def run_statement_parsing_benchmark(
    corpus: Optional[Sequence[SyntheticStatementCase]] = None,
) -> Dict[str, Any]:
    """
    Runs synthetic corpus through StatementParserRegistry and scores field-level accuracy per bank.
    """
    cases = list(corpus if corpus is not None else build_synthetic_statement_corpus())
    per_bank_stats: Dict[str, Dict[str, Any]] = {}

    total_fields_evaluated = 0
    total_fields_matched = 0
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

        bank_bucket = per_bank_stats.setdefault(
            case.bank,
            {
                "cases": 0,
                "tx_expected": 0,
                "tx_parsed": 0,
                "date_matches": 0,
                "amount_matches": 0,
                "direction_matches": 0,
                "narration_matches": 0,
                "balance_reconciled_cases": 0,
                "total_latency_ms": 0.0,
            },
        )
        bank_bucket["cases"] += 1
        bank_bucket["tx_expected"] += len(case.transactions)
        bank_bucket["tx_parsed"] += len(res.transactions)
        bank_bucket["total_latency_ms"] += elapsed_ms

        balance_ok = (
            res.success
            and res.validation.is_valid
            and res.metadata.opening_balance == case.expected_open
            and res.metadata.closing_balance == case.expected_close
        )
        if balance_ok:
            bank_bucket["balance_reconciled_cases"] += 1
            total_reconciled_cases += 1

        for idx, truth in enumerate(case.transactions):
            total_fields_evaluated += 4
            if idx >= len(res.transactions):
                continue
            parsed = res.transactions[idx]
            if parsed.transaction_date == truth.transaction_date:
                bank_bucket["date_matches"] += 1
                total_fields_matched += 1
            if parsed.amount == truth.amount:
                bank_bucket["amount_matches"] += 1
                total_fields_matched += 1
            if parsed.direction == truth.direction:
                bank_bucket["direction_matches"] += 1
                total_fields_matched += 1
            narr_combined = f"{parsed.original_narration} {parsed.normalized_narration}".upper()
            if truth.narration_token.upper() in narr_combined:
                bank_bucket["narration_matches"] += 1
                total_fields_matched += 1

    per_bank_scores: Dict[str, Dict[str, Any]] = {}
    for bank, stats in per_bank_stats.items():
        n_tx = max(1, stats["tx_expected"])
        n_cases = max(1, stats["cases"])
        date_acc = stats["date_matches"] / n_tx
        amt_acc = stats["amount_matches"] / n_tx
        dir_acc = stats["direction_matches"] / n_tx
        narr_acc = stats["narration_matches"] / n_tx
        recon_rate = stats["balance_reconciled_cases"] / n_cases
        overall = (date_acc + amt_acc + dir_acc + narr_acc + recon_rate) / 5.0
        per_bank_scores[bank] = {
            "cases": stats["cases"],
            "transactions_expected": stats["tx_expected"],
            "transactions_parsed": stats["tx_parsed"],
            "date_accuracy": round(date_acc, 4),
            "amount_accuracy": round(amt_acc, 4),
            "direction_accuracy": round(dir_acc, 4),
            "narration_accuracy": round(narr_acc, 4),
            "reconciliation_rate": round(recon_rate, 4),
            "overall_field_score": round(overall, 4),
            "avg_latency_ms": round(stats["total_latency_ms"] / n_cases, 2),
        }

    aggregate_field_accuracy = (
        total_fields_matched / total_fields_evaluated if total_fields_evaluated > 0 else 0.0
    )
    aggregate_reconciliation_rate = total_reconciled_cases / max(1, len(cases))

    return {
        "total_cases": len(cases),
        "banks_evaluated": sorted(per_bank_scores.keys()),
        "aggregate_field_accuracy": round(aggregate_field_accuracy, 4),
        "aggregate_reconciliation_rate": round(aggregate_reconciliation_rate, 4),
        "per_bank": per_bank_scores,
    }
