"""
CI Evaluation & Benchmarking Suites for ArthaX Calculation Engine.
Includes:
1. AI assistant figure-verification evaluator against AFCE deterministic outputs.
2. Walk-forward cash-flow forecasting backtester vs Simple Moving Average baseline.
3. Local TF-IDF + Naive Bayes transaction categorizer vs heuristic & LLM reference benchmark.
"""

from .ai_figure_evaluator import evaluate_ai_response_figures
from .cashflow_backtest import run_cashflow_forecast_backtest
from .categorizer_benchmark import benchmark_transaction_categorizer

__all__ = [
    "evaluate_ai_response_figures",
    "run_cashflow_forecast_backtest",
    "benchmark_transaction_categorizer",
]
