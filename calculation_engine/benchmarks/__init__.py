"""
CI Evaluation & Benchmarking Suites for ArthaX Calculation Engine.
Includes:
1. Synthetic per-bank statement-parsing field-level benchmark.
2. AI assistant figure-verification evaluator against AFCE deterministic outputs.
3. Walk-forward cash-flow forecasting backtester vs Simple Moving Average baseline.
4. Local TF-IDF + Naive Bayes transaction categorizer vs heuristic & LLM reference benchmark.
"""

from .statement_benchmark import run_statement_parsing_benchmark
from .ai_figure_evaluator import evaluate_ai_response_figures
from .cashflow_backtest import run_cashflow_forecast_backtest
from .categorizer_benchmark import benchmark_transaction_categorizer

__all__ = [
    "run_statement_parsing_benchmark",
    "evaluate_ai_response_figures",
    "run_cashflow_forecast_backtest",
    "benchmark_transaction_categorizer",
]
