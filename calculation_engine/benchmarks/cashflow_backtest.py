"""
Walk-Forward Cash-Flow Forecasting Backtest Suite.
Evaluates ArthaX's EWMA + Holt Damped-Trend forecasters against Simple Moving Average
(SMA-3 and expanding SMA) baselines across trend, step-up/down, festive Indian FY
seasonality, irregular income, sparse zero-gap months, and large purchase shock regimes.
"""

from __future__ import annotations

import math
from typing import Any, Callable, Dict, List, Sequence

from calculation_engine.intelligence.forecast_anomaly_engine import _compute_holt_damped_burn
from calculation_engine.modules.wealth_forecast_engine import forecast_cashflow_30_60_90


def _predict_sma_k(history: Sequence[float], k: int = 3) -> float:
    if not history:
        return 0.0
    window = history[-k:] if len(history) >= k else history
    return float(sum(window) / len(window))


def _predict_ewma(history: Sequence[float], alpha: float = 0.40) -> float:
    if not history:
        return 0.0
    val = float(history[0])
    for x in history[1:]:
        val = alpha * float(x) + (1.0 - alpha) * val
    return val


def _predict_holt_damped(history: Sequence[float]) -> float:
    if not history:
        return 0.0
    ewma_val = _predict_ewma(history, alpha=0.40)
    return float(_compute_holt_damped_burn(history, ewma_val))


def _error_metrics(actuals: Sequence[float], preds: Sequence[float]) -> Dict[str, float]:
    n = len(actuals)
    if n == 0:
        raise ValueError("Backtest produced zero out-of-sample evaluation steps.")
    abs_errs = [abs(a - p) for a, p in zip(actuals, preds)]
    sq_errs = [(a - p) ** 2 for a, p in zip(actuals, preds)]
    pct_errs = [abs(a - p) / max(100.0, abs(a)) for a, p in zip(actuals, preds)]
    return {
        "steps": n,
        "mae": round(sum(abs_errs) / n, 2),
        "rmse": round(math.sqrt(sum(sq_errs) / n), 2),
        "mape": round((sum(pct_errs) / n) * 100.0, 2),
    }


def _validate_series(name: str, series: Sequence[float], min_train_len: int) -> None:
    if len(series) <= min_train_len:
        raise ValueError(
            f"Backtest series '{name}' length ({len(series)}) must exceed min_train_len ({min_train_len})."
        )
    for idx, val in enumerate(series):
        if isinstance(val, bool) or not math.isfinite(float(val)) or float(val) < 0:
            raise ValueError(f"Backtest series '{name}' has invalid value at index {idx}: {val}")


def _evaluate_series(
    name: str,
    series: Sequence[float],
    min_train_len: int = 4,
) -> Dict[str, Any]:
    _validate_series(name, series, min_train_len)
    predictors: Dict[str, Callable[[Sequence[float]], float]] = {
        "sma_all": lambda h: _predict_sma_k(h, k=len(h)),
        "sma_3": lambda h: _predict_sma_k(h, k=3),
        "ewma_040": lambda h: _predict_ewma(h, alpha=0.40),
        "holt_damped": _predict_holt_damped,
    }
    preds_by_model: Dict[str, List[float]] = {k: [] for k in predictors}
    actuals: List[float] = []

    for split_idx in range(min_train_len, len(series)):
        train = series[:split_idx]
        actual = float(series[split_idx])
        actuals.append(actual)
        for model_name, fn in predictors.items():
            preds_by_model[model_name].append(fn(train))

    return {model_name: _error_metrics(actuals, plist) for model_name, plist in preds_by_model.items()}


def build_synthetic_cashflow_regimes() -> Dict[str, List[float]]:
    """
    Household monthly outflow series spanning trend drift, abrupt shifts, Indian FY Q4/festival
    seasonality, lumpy freelance/irregular outflows, one-off purchase shock, and missing/zero gap.
    """
    return {
        "lifestyle_step_up": [
            32000.0, 32800.0, 31500.0, 33100.0,
            46500.0, 47200.0, 48000.0, 48900.0, 49500.0, 50200.0, 51000.0, 51600.0,
        ],
        "inflation_and_rent_drift": [
            40000.0, 41200.0, 42500.0, 43900.0, 45200.0, 46800.0,
            48300.0, 49900.0, 51500.0, 53100.0, 54800.0, 56500.0,
        ],
        "post_emi_reduction": [
            65000.0, 64500.0, 65200.0, 64800.0,
            45000.0, 44200.0, 43600.0, 43100.0, 42800.0, 42400.0, 42000.0, 41800.0,
        ],
        "indian_fy_festival_and_march_tax": [
            35000.0, 36200.0, 35800.0, 36500.0,
            37000.0, 38100.0, 64000.0, 40500.0, 39800.0, 41000.0, 41500.0, 58000.0,
        ],
        "one_off_large_purchase_shock": [
            28000.0, 29000.0, 28500.0, 29200.0,
            95000.0, 29500.0, 30000.0, 30500.0, 31000.0, 30800.0, 31200.0, 31500.0,
        ],
        "irregular_lumpy_obligations": [
            30000.0, 42000.0, 31000.0, 44000.0,
            33000.0, 46000.0, 34000.0, 48000.0, 36000.0, 50000.0, 37000.0, 51000.0,
        ],
        "missing_zero_gap_recovery": [
            26000.0, 26500.0, 27000.0, 27500.0,
            0.0, 28500.0, 29200.0, 29800.0, 30500.0, 31200.0, 31800.0, 32500.0,
        ],
    }


def run_cashflow_forecast_backtest(
    regimes: Dict[str, List[float]] | None = None,
    min_train_len: int = 4,
) -> Dict[str, Any]:
    """
    Runs validated walk-forward backtests comparing Holt Damped-Trend and EWMA against
    Simple Moving Average baselines across diverse financial regimes.
    """
    dataset = regimes if regimes is not None else build_synthetic_cashflow_regimes()
    if not dataset:
        raise ValueError("Backtest requires at least one non-empty regime series.")

    per_regime: Dict[str, Dict[str, Any]] = {}
    holt_maes: List[float] = []
    ewma_maes: List[float] = []
    sma3_maes: List[float] = []
    sma_all_maes: List[float] = []
    holt_rmses: List[float] = []
    sma3_rmses: List[float] = []

    for regime_name, series in dataset.items():
        m = _evaluate_series(regime_name, series, min_train_len=min_train_len)
        holt_mae = m["holt_damped"]["mae"]
        ewma_mae = m["ewma_040"]["mae"]
        sma3_mae = m["sma_3"]["mae"]
        sma_all_mae = m["sma_all"]["mae"]

        holt_maes.append(holt_mae)
        ewma_maes.append(ewma_mae)
        sma3_maes.append(sma3_mae)
        sma_all_maes.append(sma_all_mae)
        holt_rmses.append(m["holt_damped"]["rmse"])
        sma3_rmses.append(m["sma_3"]["rmse"])

        per_regime[regime_name] = {
            **m,
            "holt_beats_sma3_mae": holt_mae < sma3_mae,
            "holt_beats_sma_all_mae": holt_mae < sma_all_mae,
            "ewma_beats_sma_all_mae": ewma_mae < sma_all_mae,
        }

    avg_holt_mae = sum(holt_maes) / len(holt_maes)
    avg_ewma_mae = sum(ewma_maes) / len(ewma_maes)
    avg_sma3_mae = sum(sma3_maes) / len(sma3_maes)
    avg_sma_all_mae = sum(sma_all_maes) / len(sma_all_maes)
    avg_holt_rmse = sum(holt_rmses) / len(holt_rmses)
    avg_sma3_rmse = sum(sma3_rmses) / len(sma3_rmses)

    cashflow_projection = forecast_cashflow_30_60_90(
        {
            "liquid_cash": 150000,
            "expected_monthly_income": 95000,
            "recurring_monthly_expenses": 22000,
            "monthly_emi_obligations": 15000,
            "monthly_sip_obligations": 12000,
            "upcoming_bills_30d": 3500,
            "predicted_variable_monthly_spend": round(avg_holt_mae + 20000, 2),
        }
    )

    return {
        "regimes": per_regime,
        "summary": {
            "regime_count": len(per_regime),
            "avg_holt_mae": round(avg_holt_mae, 2),
            "avg_ewma_mae": round(avg_ewma_mae, 2),
            "avg_sma3_mae": round(avg_sma3_mae, 2),
            "avg_sma_all_mae": round(avg_sma_all_mae, 2),
            "avg_holt_rmse": round(avg_holt_rmse, 2),
            "avg_sma3_rmse": round(avg_sma3_rmse, 2),
            "holt_mae_improvement_vs_sma3_pct": round(
                ((avg_sma3_mae - avg_holt_mae) / max(1.0, avg_sma3_mae)) * 100.0, 2
            ),
            "holt_mae_improvement_vs_sma_all_pct": round(
                ((avg_sma_all_mae - avg_holt_mae) / max(1.0, avg_sma_all_mae)) * 100.0, 2
            ),
            "holt_beats_sma3": avg_holt_mae < avg_sma3_mae and avg_holt_rmse < avg_sma3_rmse,
            "holt_beats_sma_all": avg_holt_mae < avg_sma_all_mae,
        },
        "forecast_sample_horizons": cashflow_projection["horizons"],
    }
