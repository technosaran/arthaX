"""
ArthaX Python Financial Analytics & Machine Learning Service (FastAPI)
Deployed as a Vercel Serverless Function under /api/py/
Hardened for Production Security (CORS, JWT Authentication, Rate/Size Restrictions)
Enhanced with NumPy & SciPy for Vectorized Financial Intelligence, Monte Carlo Simulations & Versioned Indian Tax Engine (FY 2023-24 through FY 2026-27+)
"""

import os
import sys
import hmac
import math
from datetime import datetime
from typing import List, Optional, Any, Union, Dict
from fastapi import FastAPI, HTTPException, Depends, Header
from fastapi.middleware.cors import CORSMiddleware
from pydantic import BaseModel, ConfigDict, Field

# Load local environment files if available
try:
    from dotenv import load_dotenv
    _base_dir = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
    load_dotenv(os.path.join(_base_dir, ".env.local"))
    load_dotenv(os.path.join(_base_dir, ".env"))
except ImportError:
    pass

# Ensure stdlib urllib HTTPS requests have a valid CA bundle on macOS Python builds
if not os.getenv("SSL_CERT_FILE"):
    try:
        import ssl
        if not ssl.get_default_verify_paths().cafile:
            import certifi
            os.environ.setdefault("SSL_CERT_FILE", certifi.where())
    except Exception:
        pass

# High-Performance Mathematical & Statistical Libraries
try:
    import numpy as np
    NUMPY_AVAILABLE = True
except ImportError:
    NUMPY_AVAILABLE = False

BASE_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
if BASE_DIR not in sys.path:
    sys.path.insert(0, BASE_DIR)

from calculation_engine.api.auth import (  # noqa: E402
    is_production_env,
    verify_auth_dependency,
    resolve_authorized_user_id,
)

IS_PROD = is_production_env()

app = FastAPI(
    title="ArthaX Financial Analytics Engine",
    version="2.0.0",
    description="Python microservice for forecasting, Monte Carlo runway simulation, anomaly detection, and versioned Indian Capital Gains Tax harvesting.",
    docs_url=None if IS_PROD else "/api/py/docs",
    openapi_url=None if IS_PROD else "/api/py/openapi.json",
    redoc_url=None,
)

# ---------------------------------------------------------------------------
# Strict CORS Protection
# ---------------------------------------------------------------------------
raw_origins = os.getenv("ALLOWED_ORIGINS", "")
allowed_origins = [o.strip() for o in raw_origins.split(",") if o.strip()]
app_url = os.getenv("NEXT_PUBLIC_APP_URL", "").strip().rstrip("/")
if not allowed_origins:
    allowed_origins = [
        "http://localhost:3000",
        "http://127.0.0.1:3000",
        "https://arthax.vercel.app",
    ]
if app_url and app_url not in allowed_origins:
    allowed_origins.append(app_url)

app.add_middleware(
    CORSMiddleware,
    allow_origins=allowed_origins,
    allow_credentials=True,
    allow_methods=["GET", "POST", "OPTIONS"],
    allow_headers=[
        "Authorization",
        "Content-Type",
        "X-Admin-Key",
        "X-Cron-Secret",
        "X-Internal-Service-Key",
        "X-Service-Delegation-Token",
        "X-User-Id",
        "X-Request-Id",
    ],
)

# Auth & path setup handled above before app initialization

# ---------------------------------------------------------------------------
# Data Models with Bounds & Validation
# ---------------------------------------------------------------------------
class RunwayRequest(BaseModel):
    liquid_cash: float = Field(..., ge=0, le=1e12, description="Total liquid assets in bank accounts and cash")
    monthly_expenses: List[float] = Field(..., min_length=1, max_length=120, description="List of monthly total expenses")
    monthly_income: Optional[List[float]] = Field(None, max_length=120, description="Optional list of monthly total income")
    recurring_monthly_commitments: Optional[float] = Field(None, ge=0, le=1e11, description="Known monthly recurring obligations")

class MonteCarloMetrics(BaseModel):
    p10_conservative_months: float
    p50_median_months: float
    p90_optimistic_months: float
    probability_depleted_6m: float
    probability_depleted_12m: float

class RunwayResponse(BaseModel):
    average_monthly_burn: float
    median_monthly_burn: Optional[float] = None
    ewma_monthly_burn: Optional[float] = None
    burn_volatility_std: Optional[float] = None
    net_monthly_burn: Optional[float] = None
    committed_burn_ratio: Optional[float] = None
    runway_months: float
    status: str
    burn_trend: str
    trend_slope: Optional[float] = None
    forecast_insight: Optional[str] = None
    monte_carlo: Optional[MonteCarloMetrics] = None

class TransactionToCategorize(BaseModel):
    title: str = Field(..., min_length=1, max_length=250)
    amount: Optional[float] = Field(None, ge=0, le=1e11)
    labeled_examples: Optional[List[Dict[str, Any]]] = Field(None, max_length=500)

class CategorizationResponse(BaseModel):
    category: str
    confidence: float
    method: str

class TransactionItem(BaseModel):
    model_config = ConfigDict(extra="allow")
    id: Optional[str] = Field(None, max_length=100)
    title: Optional[str] = Field("", max_length=250)
    amount: float = Field(..., ge=0, le=1e11)
    date: Optional[str] = Field(None, max_length=50)
    category: Optional[str] = Field(None, max_length=100)
    is_recurring: Optional[bool] = None

class AnomalyDetectionRequest(BaseModel):
    transactions: List[TransactionItem] = Field(
        ..., min_length=1, max_length=1000, description="Transactions to analyze for spending anomalies"
    )

class RecurringPredictRequest(BaseModel):
    transactions: List[TransactionItem] = Field(
        default_factory=list, max_length=5000, description="Historical expense transactions"
    )
    horizon_days: int = Field(30, ge=1, le=365)
    reference_date: Optional[str] = Field(None, max_length=20)

class RealizedTradeInput(BaseModel):
    model_config = ConfigDict(extra="allow")
    id: Optional[str] = None
    symbol: str
    asset_class: str = "equity"  # equity, mutual_fund, debt_fund, bullion, fno
    buy_date: str
    sell_date: str
    buy_amount: float
    sell_amount: float
    quantity: Optional[float] = 1.0
    gain: Optional[float] = None
    holding_days: Optional[int] = None
    classification_source: Optional[str] = None
    amfi_code: Optional[str] = None
    scheme_code: Optional[str] = None
    classification_date: Optional[str] = None
    equity_allocation_pct: Optional[float] = None

class UnrealizedHoldingInput(BaseModel):
    model_config = ConfigDict(extra="allow")
    id: Optional[str] = None
    symbol: str
    asset_class: str = "equity"  # equity, mutual_fund, debt_fund, bullion
    buy_date: str
    invested_amount: float
    current_value: float
    quantity: Optional[float] = 1.0
    classification_source: Optional[str] = None
    amfi_code: Optional[str] = None
    scheme_code: Optional[str] = None
    classification_date: Optional[str] = None
    equity_allocation_pct: Optional[float] = None

class TaxAnalysisRequest(BaseModel):
    assessment_year: Optional[str] = None
    tax_slab_rate: float = Field(0.30, ge=0.0, le=0.45)
    custom_rules: Optional[Dict[str, Any]] = None
    filter_by_fy: bool = False
    realized_trades: List[RealizedTradeInput] = Field(default_factory=list, max_length=5000)
    unrealized_holdings: List[UnrealizedHoldingInput] = Field(default_factory=list, max_length=5000)

# ---------------------------------------------------------------------------
# Vectorized Mathematical & Quantitative Implementations
# ---------------------------------------------------------------------------
def calculate_runway_logic(
    liquid_cash: float,
    monthly_expenses: List[float],
    random_seed: Optional[int] = None,
    monthly_income: Optional[List[float]] = None,
    recurring_monthly_commitments: Optional[float] = None,
) -> RunwayResponse:
    if not monthly_expenses:
        raise HTTPException(status_code=400, detail="At least one monthly expense figure is required.")

    valid_expenses = [x for x in monthly_expenses if not math.isnan(x) and not math.isinf(x) and x >= 0]
    if not valid_expenses:
        raise HTTPException(status_code=400, detail="Valid non-negative monthly expenses required.")

    # Compute Exponentially Weighted Moving Average (alpha=0.40) so recent months weigh more
    alpha = 0.40
    ewma_burn = valid_expenses[0]
    for val in valid_expenses[1:]:
        ewma_burn = alpha * val + (1.0 - alpha) * ewma_burn

    if NUMPY_AVAILABLE:
        arr = np.array(valid_expenses, dtype=np.float64)
        burn_rate = float(np.mean(arr))
        median_burn = float(np.median(arr))
        std_dev = float(np.std(arr)) if len(arr) > 1 else 0.0

        trend_slope = 0.0
        trend = "stable"
        if len(arr) >= 3:
            x_axis = np.arange(len(arr))
            try:
                slope = float(np.polyfit(x_axis, arr, 1)[0])
                trend_slope = round(slope, 2)
                if slope > 0.05 * burn_rate:
                    trend = "increasing_burn"
                elif slope < -0.05 * burn_rate:
                    trend = "decreasing_burn"
            except Exception:
                trend_slope = 0.0
        elif len(arr) == 2:
            if arr[-1] > arr[-2] * 1.15:
                trend = "increasing_burn"
            elif arr[-1] < arr[-2] * 0.85:
                trend = "decreasing_burn"

        # Vectorized Monte Carlo Simulation (500 Stochastic Paths) using isolated Generator
        monte_carlo_res = None
        if burn_rate > 0 and len(arr) >= 2 and std_dev > 0:
            rng = np.random.default_rng(random_seed)
            n_sims = 500
            max_horizon = 120
            # Center simulation on blended mean + EWMA burn for trend responsiveness
            sim_center = 0.5 * burn_rate + 0.5 * ewma_burn if len(arr) >= 3 else burn_rate
            simulated_burns = rng.normal(loc=sim_center, scale=max(std_dev, 1.0), size=(n_sims, max_horizon))
            floor_burn = max(1.0, float(recurring_monthly_commitments or 0.0) * 0.85)
            simulated_burns = np.clip(simulated_burns, a_min=floor_burn, a_max=None)
            cumulative_burn = np.cumsum(simulated_burns, axis=1)

            # Find first month where cumulative burn exceeds liquid_cash
            exceeds = cumulative_burn >= liquid_cash
            exhaustion_months = np.where(exceeds.any(axis=1), np.argmax(exceeds, axis=1) + 1, max_horizon)

            p10 = float(np.percentile(exhaustion_months, 10))
            p50 = float(np.percentile(exhaustion_months, 50))
            p90 = float(np.percentile(exhaustion_months, 90))
            prob_depleted_6m = float(np.mean(exhaustion_months <= 6))
            prob_depleted_12m = float(np.mean(exhaustion_months <= 12))

            monte_carlo_res = MonteCarloMetrics(
                p10_conservative_months=round(p10, 1),
                p50_median_months=round(p50, 1),
                p90_optimistic_months=round(p90, 1),
                probability_depleted_6m=round(prob_depleted_6m, 3),
                probability_depleted_12m=round(prob_depleted_12m, 3),
            )
    else:
        burn_rate = sum(valid_expenses) / len(valid_expenses)
        median_burn = burn_rate
        std_dev = 0.0
        trend_slope = 0.0
        trend = "stable"
        if len(valid_expenses) >= 2:
            recent = valid_expenses[-1]
            previous = valid_expenses[-2]
            if recent > previous * 1.15:
                trend = "increasing_burn"
            elif recent < previous * 0.85:
                trend = "decreasing_burn"
        monte_carlo_res = None

    valid_income = [
        x for x in (monthly_income or [])
        if not math.isnan(x) and not math.isinf(x) and x >= 0
    ]
    avg_income = (sum(valid_income) / len(valid_income)) if valid_income else None
    effective_burn = ewma_burn if len(valid_expenses) >= 3 else burn_rate
    net_burn = round(effective_burn - avg_income, 2) if avg_income is not None else None
    committed_ratio = (
        round(min(1.0, float(recurring_monthly_commitments) / max(burn_rate, 1.0)), 3)
        if recurring_monthly_commitments is not None and burn_rate > 0
        else None
    )

    if burn_rate <= 0:
        return RunwayResponse(
            average_monthly_burn=0.0,
            median_monthly_burn=0.0,
            ewma_monthly_burn=0.0,
            burn_volatility_std=0.0,
            net_monthly_burn=net_burn,
            committed_burn_ratio=committed_ratio,
            runway_months=999.0,
            status="infinite",
            burn_trend="stable",
            trend_slope=0.0,
            forecast_insight="Zero average burn detected; liquid runway is unconstrained.",
            monte_carlo=None,
        )

    runway = round(liquid_cash / burn_rate, 1)
    if runway < 3.0:
        status = "critical"
    elif runway < 6.0:
        status = "caution"
    else:
        status = "healthy"

    if net_burn is not None and net_burn <= 0:
        insight = f"Cashflow-positive by ₹{abs(net_burn):,.0f}/mo; liquid buffer ({runway:.1f}m gross) is compounding."
    elif trend == "increasing_burn":
        insight = f"Recent burn (EWMA ₹{ewma_burn:,.0f}/mo) is trending upward; target 6+ months liquid buffer."
    elif committed_ratio is not None and committed_ratio >= 0.6:
        insight = f"{committed_ratio * 100:.0f}% of burn is fixed recurring commitments; discretionary flexibility is low."
    else:
        insight = f"Liquid buffer covers ~{runway:.1f} months at ₹{burn_rate:,.0f}/mo average burn."

    return RunwayResponse(
        average_monthly_burn=round(burn_rate, 2),
        median_monthly_burn=round(median_burn, 2) if median_burn is not None else None,
        ewma_monthly_burn=round(ewma_burn, 2),
        burn_volatility_std=round(std_dev, 2) if std_dev is not None else None,
        net_monthly_burn=net_burn,
        committed_burn_ratio=committed_ratio,
        runway_months=runway,
        status=status,
        burn_trend=trend,
        trend_slope=trend_slope,
        forecast_insight=insight,
        monte_carlo=monte_carlo_res,
    )

def categorize_transaction_logic(
    title: str,
    amount: Optional[float] = None,
    labeled_examples: Optional[List[Dict[str, Any]]] = None,
) -> CategorizationResponse:
    """
    Delegates single-transaction categorization to the hybrid Indian banking
    TransactionClassifier so merchant DB, UPI P2P/P2M, EMIs, refunds, statutory rules,
    and TF-IDF/Naive Bayes ML adaptation stay unified.
    """
    t = title.lower().strip()
    inflow_hints = ("salary", "payroll", "dividend", "interest credit", "int.pd", "bonus")
    direction = "CREDIT" if any(k in t for k in inflow_hints) else "DEBIT"

    try:
        from decimal import Decimal
        from calculation_engine.core.validators import today_ist
        from calculation_engine.intelligence import classifier, TransactionClassificationInput

        amt_dec = Decimal(str(amount if amount and amount > 0 else 1.0))
        res = classifier.classify(
            TransactionClassificationInput(
                amount=amt_dec,
                direction=direction,
                original_narration=title,
                transaction_date=today_ist(),
                labeled_examples=labeled_examples,
            )
        )
        return CategorizationResponse(
            category=res.category,
            confidence=round(float(res.confidence), 4),
            method=res.reason,
        )
    except Exception:
        return CategorizationResponse(category="Other & Contingency", confidence=0.40, method="default_fallback")

def get_field_val(item: Any, name: str, default: Any = "") -> Any:
    if isinstance(item, dict):
        return item.get(name, default)
    return getattr(item, name, default)

def _compute_stats_baseline(vals: List[float]) -> Dict[str, float]:
    n = len(vals)
    if NUMPY_AVAILABLE:
        arr = np.array(vals, dtype=np.float64)
        mean = float(np.mean(arr))
        std = float(np.std(arr))
        median = float(np.median(arr))
        mad = float(np.median(np.abs(arr - median)))
        q1 = float(np.percentile(arr, 25))
        q3 = float(np.percentile(arr, 75))
    else:
        mean = sum(vals) / n
        std = math.sqrt(sum((x - mean) ** 2 for x in vals) / n)
        s = sorted(vals)
        mid = n // 2
        median = (s[mid - 1] + s[mid]) / 2.0 if n % 2 == 0 else s[mid]
        devs = sorted(abs(x - median) for x in vals)
        mad = (devs[mid - 1] + devs[mid]) / 2.0 if n % 2 == 0 else devs[mid]
        q1 = s[n // 4]
        q3 = s[(3 * n) // 4]
    return {
        "mean": mean,
        "std": std,
        "median": median,
        "mad": mad,
        "q1": q1,
        "q3": q3,
        "iqr": max(0.0, q3 - q1),
    }

def detect_anomalies_logic(transactions: List[Any]):
    if not transactions or len(transactions) < 4:
        return {
            "total_analyzed": len(transactions),
            "anomalies_found": 0,
            "threshold_z_score": 2.5,
            "detection_mode": "insufficient_samples",
            "items": [],
        }

    valid_items = []
    amounts_list = []
    for tx in transactions:
        try:
            amt = float(get_field_val(tx, "amount", 0))
            if amt > 0 and not math.isnan(amt) and not math.isinf(amt):
                amounts_list.append(amt)
                valid_items.append(tx)
        except (ValueError, TypeError):
            continue

    if len(amounts_list) < 4:
        return {
            "total_analyzed": len(transactions),
            "anomalies_found": 0,
            "threshold_z_score": 2.5,
            "detection_mode": "insufficient_samples",
            "items": [],
        }

    threshold = 2.5
    global_stats = _compute_stats_baseline(amounts_list)
    mean = global_stats["mean"]
    std_dev = global_stats["std"]

    # Group by category for stratified robust anomaly detection (prevents rent/EMI from masking food spikes)
    cat_groups: Dict[str, List[float]] = {}
    for i, tx in enumerate(valid_items):
        raw_cat = str(get_field_val(tx, "category", "") or "").strip()
        norm_cat = raw_cat.lower()
        if norm_cat and norm_cat not in ("other", "uncategorized", "unknown"):
            cat_groups.setdefault(norm_cat, []).append(amounts_list[i])

    cat_baselines: Dict[str, Dict[str, float]] = {
        c: _compute_stats_baseline(vals)
        for c, vals in cat_groups.items()
        if len(vals) >= 4
    }

    # Track potential duplicate non-recurring charges on the same day
    seen_dup_keys: Dict[tuple, int] = {}
    dup_indices = set()
    for i, tx in enumerate(valid_items):
        title_norm = " ".join(str(get_field_val(tx, "title", "") or "").lower().split())
        date_val = str(get_field_val(tx, "date", get_field_val(tx, "expense_date", "")) or "")[:10]
        is_rec = bool(get_field_val(tx, "is_recurring", False))
        amt = round(amounts_list[i], 2)
        if not is_rec and title_norm and len(title_norm) >= 3 and date_val and amt >= 50.0:
            key = (title_norm, amt, date_val)
            if key in seen_dup_keys:
                dup_indices.add(i)
            else:
                seen_dup_keys[key] = i

    results = []
    anomalies_count = 0

    for i, tx in enumerate(valid_items):
        amt = amounts_list[i]
        raw_cat = str(get_field_val(tx, "category", "") or "").strip()
        norm_cat = raw_cat.lower()
        used_cat_baseline = norm_cat in cat_baselines
        base = cat_baselines[norm_cat] if used_cat_baseline else global_stats

        z_score = round((amt - base["mean"]) / base["std"], 2) if base["std"] > 0 else 0.0
        mod_z = round((0.6745 * abs(amt - base["median"])) / base["mad"], 2) if base["mad"] > 0 else 0.0
        iqr_fence = base["q3"] + 1.5 * base["iqr"] if base["iqr"] > 0 else float("inf")

        is_spike = bool(
            z_score >= threshold
            or mod_z >= 3.5
            or (base["iqr"] > 0 and amt > iqr_fence and amt > base["median"] * 2.0)
        )
        is_dup = i in dup_indices
        is_anomaly = is_spike or is_dup

        if is_anomaly:
            anomalies_count += 1
            if is_dup and not is_spike:
                anomaly_type = "duplicate_charge"
                reason = f"Possible duplicate charge: identical ₹{amt:,.0f} transaction on {str(get_field_val(tx, 'date', get_field_val(tx, 'expense_date', '')))[:10]}"
                score = 0.82
            elif used_cat_baseline:
                anomaly_type = "category_spike"
                ratio = round(amt / max(base["median"], 1.0), 1)
                reason = f"{ratio}x higher than typical {raw_cat} spend (median ₹{base['median']:,.0f})"
                score = round(min(0.99, max(0.55, max(z_score / 4.0, mod_z / 6.0))), 2)
            else:
                anomaly_type = "global_spike"
                ratio = round(amt / max(base["median"], 1.0), 1)
                reason = f"{ratio}x higher than overall median spend (₹{base['median']:,.0f})"
                score = round(min(0.99, max(0.55, max(z_score / 4.0, mod_z / 6.0))), 2)

            date_val = str(get_field_val(tx, "date", get_field_val(tx, "expense_date", "")))
            results.append({
                "id": str(get_field_val(tx, "id", "")),
                "title": str(get_field_val(tx, "title", "")),
                "category": raw_cat or None,
                "amount": amt,
                "date": date_val,
                "z_score": z_score,
                "modified_z_score": mod_z,
                "is_anomaly": True,
                "anomaly_type": anomaly_type,
                "anomaly_score": score,
                "baseline_median": round(base["median"], 2),
                "anomaly_reason": reason,
            })

    results.sort(key=lambda r: (r["anomaly_score"], r["amount"]), reverse=True)

    return {
        "total_analyzed": len(transactions),
        "anomalies_found": anomalies_count,
        "mean_amount": round(mean, 2),
        "std_deviation": round(std_dev, 2),
        "threshold_z_score": threshold,
        "detection_mode": "category_stratified_mad" if cat_baselines else "global_mad",
        "items": results,
    }

def calculate_cgt_and_harvesting_logic(payload: TaxAnalysisRequest, user_id: Optional[str] = None):
    """
    Delegates capital gains and tax-loss harvesting computation to the versioned
    AFCE TaxEngine (supporting FY 2023-24 through FY 2026-27+ and custom rule overrides).
    """
    from calculation_engine.modules.tax_engine import TaxEngine
    from calculation_engine.core.exceptions import InvalidFinancialDataError

    engine = TaxEngine()
    inputs = {
        "assessment_year": payload.assessment_year,
        "tax_slab_rate": payload.tax_slab_rate,
        "custom_rules": payload.custom_rules,
        "filter_by_fy": payload.filter_by_fy,
        "realized_trades": [t.model_dump() for t in payload.realized_trades],
        "unrealized_holdings": [h.model_dump() for h in payload.unrealized_holdings],
    }
    try:
        if user_id:
            return engine.execute(inputs, user_id=user_id)["data"]
        return engine.calculate(inputs)
    except (ValueError, InvalidFinancialDataError) as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc

# ---------------------------------------------------------------------------
# API Endpoints
# ---------------------------------------------------------------------------
@app.get("/api/py/health")
@app.get("/health")
def health_check():
    return {
        "status": "healthy",
        "service": "arthax-python-analytics",
        "runtime": "vercel-serverless-python",
        "version": "2.0.0",
        "numpy_accelerated": NUMPY_AVAILABLE,
        "auth_enabled": IS_PROD,
    }

@app.post("/api/py/forecast/runway", response_model=RunwayResponse)
@app.post("/forecast/runway", response_model=RunwayResponse)
def calculate_runway(
    payload: RunwayRequest,
    x_user_id: Optional[str] = Header(None),
    auth=Depends(verify_auth_dependency),
):
    resolve_authorized_user_id(auth, x_user_id=x_user_id)
    return calculate_runway_logic(
        payload.liquid_cash,
        payload.monthly_expenses,
        monthly_income=payload.monthly_income,
        recurring_monthly_commitments=payload.recurring_monthly_commitments,
    )

@app.post("/api/py/categorize", response_model=CategorizationResponse)
@app.post("/categorize", response_model=CategorizationResponse)
def categorize_transaction(
    payload: TransactionToCategorize,
    x_user_id: Optional[str] = Header(None),
    auth=Depends(verify_auth_dependency),
):
    resolve_authorized_user_id(auth, x_user_id=x_user_id)
    return categorize_transaction_logic(
        payload.title,
        payload.amount,
        labeled_examples=payload.labeled_examples,
    )

@app.post("/api/py/analytics/anomalies")
@app.post("/analytics/anomalies")
def detect_anomalies(
    payload: AnomalyDetectionRequest,
    x_user_id: Optional[str] = Header(None),
    auth=Depends(verify_auth_dependency),
):
    resolve_authorized_user_id(auth, x_user_id=x_user_id)
    return detect_anomalies_logic(payload.transactions)

@app.post("/api/py/analytics/recurring-predict")
@app.post("/analytics/recurring-predict")
def predict_recurring_bills(
    payload: RecurringPredictRequest,
    x_user_id: Optional[str] = Header(None),
    auth=Depends(verify_auth_dependency),
):
    resolve_authorized_user_id(auth, x_user_id=x_user_id)
    from calculation_engine.core.validators import parse_iso_date
    from calculation_engine.intelligence.recurring_predictor import predict_recurring_subscriptions
    ref_d = parse_iso_date(payload.reference_date) if payload.reference_date else None
    return predict_recurring_subscriptions(
        [t.model_dump() for t in payload.transactions],
        reference_date=ref_d,
        horizon_days=payload.horizon_days,
    )

@app.post("/api/py/analytics/tax")
@app.post("/analytics/tax")
def calculate_cgt_and_harvesting(
    payload: TaxAnalysisRequest,
    x_user_id: Optional[str] = Header(None),
    auth=Depends(verify_auth_dependency),
):
    resolved_uid = resolve_authorized_user_id(auth, x_user_id=x_user_id)
    return calculate_cgt_and_harvesting_logic(payload, user_id=resolved_uid)

# ---------------------------------------------------------------------------
# Mount ArthaX Financial Calculation Engine (AFCE)
# ---------------------------------------------------------------------------
from calculation_engine.api.calculation_routes import router as calculation_router
app.include_router(calculation_router, prefix="/api", dependencies=[Depends(verify_auth_dependency)])
app.include_router(calculation_router, prefix="/api/py", dependencies=[Depends(verify_auth_dependency)])
app.include_router(calculation_router, prefix="", dependencies=[Depends(verify_auth_dependency)])

