#!/usr/bin/env python3
"""
ArthaX Python AFCE & Ingestion Workload Benchmark
Measures actual wall time, latency, and peak Python memory across realistic retail
and stress-scale (1,000 and 10,000 row) workloads, and checks optional Polars/DuckDB availability.

Usage:
  node scripts/runPython.mjs scripts/benchmarkCalculations.py
"""

from __future__ import annotations

import csv
import io
import json
import sys
import time
import tracemalloc
from datetime import date, timedelta
from pathlib import Path
from typing import Any, Callable, Dict, List

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from calculation_engine.modules.goal_engine import GoalPlanningEngine
from calculation_engine.modules.networth_engine import NetWorthEngine
from calculation_engine.modules.portfolio_engine import PortfolioEngine
from calculation_engine.modules.risk_allocation_engine import RiskAllocationEngine
from calculation_engine.modules.tax_engine import TaxEngine


def _measure(label: str, fn: Callable[[], Any]) -> Dict[str, Any]:
    tracemalloc.start()
    t0 = time.perf_counter()
    res = fn()
    elapsed_ms = (time.perf_counter() - t0) * 1000.0
    _, peak_bytes = tracemalloc.get_traced_memory()
    tracemalloc.stop()
    return {
        "benchmark": label,
        "elapsed_ms": round(elapsed_ms, 2),
        "peak_memory_kb": round(peak_bytes / 1024.0, 1),
        "ok": res is not None,
    }


def _make_holdings(n: int) -> List[Dict[str, Any]]:
    return [
        {
            "symbol": f"SYM{i % 200}",
            "quantity": 10 + (i % 50),
            "avg_price": 100.0 + (i % 100),
            "current_price": 120.0 + (i % 110),
            "purchase_date": "2024-06-15",
            "asset_class": "equity" if i % 2 == 0 else "debt_bonds",
        }
        for i in range(n)
    ]


def _make_transactions(n: int) -> List[Dict[str, Any]]:
    base = date(2024, 1, 1)
    rows: List[Dict[str, Any]] = []
    for i in range(n):
        d = (base + timedelta(days=i % 700)).isoformat()
        is_sell = i % 5 == 4
        rows.append(
            {
                "symbol": f"SYM{i % 100}",
                "type": "SELL" if is_sell else "BUY",
                "quantity": 2 if is_sell else 10,
                "price": 135.0 if is_sell else 110.0,
                "amount": 270.0 if is_sell else 1100.0,
                "transaction_date": d,
                "asset_class": "equity",
            }
        )
    return rows


def _make_csv_payload(n: int) -> str:
    buf = io.StringIO()
    writer = csv.writer(buf)
    writer.writerow(["Date", "Narration", "Ref", "Debit", "Credit", "Balance"])
    bal = 500000.0
    for i in range(n):
        if i % 10 == 0:
            bal += 25000.0
            writer.writerow(["2026-06-01", f"SALARY CREDIT {i}", f"REF{i}", "", "25000.00", f"{bal:.2f}"])
        else:
            bal -= 250.0
            writer.writerow(["2026-06-02", f"UPI MERCHANT {i}", f"UTR{i}", "250.00", "", f"{bal:.2f}"])
    return buf.getvalue()


def main() -> None:
    results: List[Dict[str, Any]] = []

    nw_engine = NetWorthEngine()
    port_engine = PortfolioEngine()
    tax_engine = TaxEngine()
    risk_engine = RiskAllocationEngine()
    goal_engine = GoalPlanningEngine()

    for size in (1000, 10000):
        holdings = _make_holdings(size)
        txs = _make_transactions(size)
        csv_text = _make_csv_payload(size)

        results.append(
            _measure(
                f"NetWorthEngine_{size}_holdings",
                lambda h=holdings: nw_engine.calculate(
                    {
                        "accounts": [{"id": "a1", "name": "HDFC", "type": "Savings", "classification": "asset", "balance": 250000}],
                        "stocks": h,
                    }
                ),
            )
        )

        results.append(
            _measure(
                f"PortfolioEngine_{size}_txs",
                lambda h=holdings[: min(200, size)], t=txs: port_engine.calculate(
                    {"valuation_date": "2026-12-29", "holdings": h, "transactions": t}
                ),
            )
        )

        results.append(
            _measure(
                f"TaxEngine_FIFO_{size}_trades",
                lambda t=txs: tax_engine.calculate(
                    {
                        "assessment_year": "2026-2027",
                        "tax_slab_rate": 0.30,
                        "transactions": t,
                    }
                ),
            )
        )

        results.append(
            _measure(
                f"RiskAllocationEngine_{size}_holdings",
                lambda h=holdings: risk_engine.calculate(
                    {
                        "holdings": [
                            {
                                "symbol": item["symbol"],
                                "asset_class": item["asset_class"],
                                "current_value": item["quantity"] * item["current_price"],
                            }
                            for item in h
                        ],
                        "return_series": [0.012, -0.008, 0.015, 0.004, -0.011, 0.019] * 4,
                    }
                ),
            )
        )

        results.append(
            _measure(
                f"CSV_DictReader_Parse_{size}_rows",
                lambda raw=csv_text: list(csv.DictReader(io.StringIO(raw))),
            )
        )

    results.append(
        _measure(
            "GoalPlanningEngine_MonteCarlo_2000_paths",
            lambda: goal_engine.calculate(
                {
                    "target_amount": 10000000,
                    "current_amount": 1500000,
                    "months_remaining": 180,
                    "expected_return_pct": 12.0,
                    "inflation_rate_pct": 6.0,
                    "planned_monthly_sip": 40000,
                    "num_simulations": 2000,
                    "random_seed": 42,
                }
            ),
        )
    )

    optional_engines: Dict[str, str] = {}
    for pkg in ("polars", "duckdb", "pyarrow", "numpy"):
        try:
            mod = __import__(pkg)
            optional_engines[pkg] = getattr(mod, "__version__", "installed")
        except ImportError:
            optional_engines[pkg] = "not_installed"

    print(
        json.dumps(
            {
                "python_version": sys.version.split()[0],
                "optional_engines": optional_engines,
                "benchmarks": results,
            },
            indent=2,
        )
    )


if __name__ == "__main__":
    main()
