"""
ArthaX Python Financial Analytics & Machine Learning Service (FastAPI)
Deployed as a Vercel Serverless Function under /api/py/
Hardened for Production Security (CORS, JWT Authentication, Rate/Size Restrictions)
Enhanced with NumPy & SciPy for Vectorized Financial Intelligence, Monte Carlo Simulations & Versioned Indian Tax Engine (FY 2023-24 through FY 2026-27+)
"""

import importlib.util
import os
import sys
import shutil
from typing import List, Optional, Any, Dict
from fastapi import FastAPI, HTTPException, Depends, Header, Request
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse
from pydantic import BaseModel, ConfigDict, Field

# Load local environment files only outside isolated test/dotenv-disabled runs
_DISABLE_LOCAL_DOTENV = (
    os.getenv("ARTHAX_DISABLE_DOTENV") == "1"
    or bool(os.getenv("PYTEST_CURRENT_TEST"))
    or "pytest" in sys.modules
    or (os.getenv("NODE_ENV") or "").strip().lower() == "test"
    or (os.getenv("ARTHAX_ENV") or "").strip().lower() == "test"
)
if not _DISABLE_LOCAL_DOTENV:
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
NUMPY_AVAILABLE = importlib.util.find_spec("numpy") is not None

BASE_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
if BASE_DIR not in sys.path:
    sys.path.insert(0, BASE_DIR)

from calculation_engine.api.auth import (  # noqa: E402
    check_startup_env_alignment,
    is_production_env,
    verify_auth_dependency,
    resolve_authorized_user_id,
)
from calculation_engine.api.env_isolation import validate_python_environment  # noqa: E402
from calculation_engine.api.concurrency import (  # noqa: E402
    execute_with_backpressure,
    get_concurrency_snapshot,
)
from calculation_engine.api.rate_limit import (  # noqa: E402
    check_preauth_ip_rate_limit_async,
    rate_limit_dependency,
    rate_limit_health_memory_dependency,
    validate_rate_limit_configuration,
)
from calculation_engine.api.sentry_init import init_python_sentry  # noqa: E402

validate_python_environment()
check_startup_env_alignment()
validate_rate_limit_configuration()
IS_PROD = is_production_env()
SENTRY_ENABLED = init_python_sentry(is_production=IS_PROD)

app = FastAPI(
    title="ArthaX Financial Analytics Engine",
    version="2.0.0",
    description="Python microservice for forecasting, Monte Carlo runway simulation, anomaly detection, and versioned Indian Capital Gains Tax harvesting.",
    docs_url=None if IS_PROD else "/api/py/docs",
    openapi_url=None if IS_PROD else "/api/py/openapi.json",
    redoc_url=None,
)

# ---------------------------------------------------------------------------
# Strict CORS Protection & Pre-Auth IP Rate-Limit Middleware
# ---------------------------------------------------------------------------
def build_allowed_origins(is_prod: bool) -> List[str]:
    raw_origins = os.getenv("ALLOWED_ORIGINS", "")
    origins = [o.strip() for o in raw_origins.split(",") if o.strip()]
    app_url = os.getenv("NEXT_PUBLIC_APP_URL", "").strip().rstrip("/")
    if not origins:
        origins = ["https://arthax.vercel.app"]
        if not is_prod:
            origins = [
                "http://localhost:3000",
                "http://127.0.0.1:3000",
                "https://arthax.vercel.app",
            ]
    if app_url and app_url not in origins:
        origins.append(app_url)
    return origins


allowed_origins = build_allowed_origins(IS_PROD)


@app.middleware("http")
async def _preauth_ip_rate_limit_middleware(request: Request, call_next):
    import uuid
    req_id = (request.headers.get("x-request-id") or request.headers.get("x-correlation-id") or "").strip()
    if not req_id or len(req_id) > 64:
        req_id = f"pyreq_{uuid.uuid4().hex[:16]}"
    max_body_bytes = int(os.getenv("ARTHAX_PY_MAX_BODY_BYTES", str(20 * 1024 * 1024)))
    raw_cl = (request.headers.get("content-length") or "").strip()
    if raw_cl:
        try:
            if int(raw_cl) > max_body_bytes:
                return JSONResponse(
                    status_code=413,
                    content={"detail": "Request payload exceeds maximum allowed size.", "requestId": req_id},
                    headers={"X-Request-Id": req_id},
                )
        except ValueError:
            return JSONResponse(
                status_code=400,
                content={"detail": "Invalid Content-Length header.", "requestId": req_id},
                headers={"X-Request-Id": req_id},
            )
    elif request.method in ("POST", "PUT", "PATCH", "DELETE"):
        # Enforce body-size cap on chunked requests omitting Content-Length before Pydantic buffers into RAM
        orig_receive = request._receive
        total_seen = 0

        async def _bounded_receive():
            nonlocal total_seen
            msg = await orig_receive()
            if msg.get("type") == "http.request":
                body_chunk = msg.get("body") or b""
                total_seen += len(body_chunk)
                if total_seen > max_body_bytes:
                    raise ValueError("__ARTHAX_BODY_TOO_LARGE__")
            return msg

        request._receive = _bounded_receive
    blocked = await check_preauth_ip_rate_limit_async(request)
    if blocked is not None:
        if blocked.backend == "fail_closed":
            return JSONResponse(
                status_code=503,
                content={
                    "detail": "Distributed rate limiter unavailable.",
                    "code": "RATE_LIMIT_UNAVAILABLE",
                    "requestId": req_id,
                },
                headers={
                    "X-Request-Id": req_id,
                    "Retry-After": str(max(1, blocked.retry_after)),
                },
            )
        return JSONResponse(
            status_code=429,
            content={"detail": "Too many requests from this IP. Please retry shortly.", "requestId": req_id},
            headers={
                "X-Request-Id": req_id,
                "Retry-After": str(max(1, blocked.retry_after)),
                "X-RateLimit-Limit": str(blocked.limit),
                "X-RateLimit-Remaining": "0",
                "X-RateLimit-Reset": str(blocked.reset_at),
            },
        )
    try:
        response = await execute_with_backpressure(request, call_next, req_id)
    except ValueError as ve:
        if str(ve) == "__ARTHAX_BODY_TOO_LARGE__":
            return JSONResponse(
                status_code=413,
                content={"detail": "Request payload exceeds maximum allowed size.", "requestId": req_id},
                headers={"X-Request-Id": req_id},
            )
        raise
    response.headers.setdefault("X-Request-Id", req_id)
    return response


app.add_middleware(
    CORSMiddleware,
    allow_origins=allowed_origins,
    allow_credentials=True,
    allow_methods=["GET", "POST", "OPTIONS"],
    allow_headers=[
        "Authorization",
        "Content-Type",
        "X-User-Id",
        "X-Request-Id",
    ],
)

# Auth & path setup handled above before app initialization

# ---------------------------------------------------------------------------
# Data Models with Bounds & Validation
# ---------------------------------------------------------------------------
class RunwayRequest(BaseModel):
    liquid_cash: float = Field(..., ge=0, le=1e12, allow_inf_nan=False, description="Total liquid assets in bank accounts and cash")
    monthly_expenses: List[float] = Field(..., min_length=1, max_length=120, description="List of monthly total expenses")
    monthly_income: Optional[List[float]] = Field(None, max_length=120, description="Optional list of monthly total income")
    recurring_monthly_commitments: Optional[float] = Field(None, ge=0, le=1e11, allow_inf_nan=False, description="Known monthly recurring obligations")

class MonteCarloMetrics(BaseModel):
    p10_conservative_months: float
    p50_median_months: float
    p90_optimistic_months: float
    probability_depleted_6m: float
    probability_depleted_12m: float
    cashflow_at_risk_95_monthly: Optional[float] = None
    models_income_volatility: Optional[bool] = None

class RunwayResponse(BaseModel):
    average_monthly_burn: float
    median_monthly_burn: Optional[float] = None
    ewma_monthly_burn: Optional[float] = None
    holt_projected_burn: Optional[float] = None
    burn_volatility_std: Optional[float] = None
    income_volatility_std: Optional[float] = None
    net_monthly_burn: Optional[float] = None
    committed_burn_ratio: Optional[float] = None
    cashflow_at_risk_95_monthly: Optional[float] = None
    safe_daily_discretionary_spend: Optional[float] = None
    runway_months: float
    status: str
    burn_trend: str
    trend_slope: Optional[float] = None
    forecast_insight: Optional[str] = None
    monte_carlo: Optional[MonteCarloMetrics] = None

class TransactionToCategorize(BaseModel):
    title: str = Field(..., min_length=1, max_length=250)
    amount: Optional[float] = Field(None, ge=0, le=1e11, allow_inf_nan=False)
    labeled_examples: Optional[List[Dict[str, Any]]] = Field(None, max_length=500)

class CategorizationResponse(BaseModel):
    category: str
    confidence: float
    method: str

class TransactionItem(BaseModel):
    model_config = ConfigDict(extra="allow")
    id: Optional[str] = Field(None, max_length=100)
    title: Optional[str] = Field("", max_length=250)
    amount: float = Field(..., ge=0, le=1e11, allow_inf_nan=False)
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
    id: Optional[str] = Field(None, max_length=128)
    symbol: str = Field(..., min_length=1, max_length=128)
    asset_class: str = Field("equity", max_length=64)  # equity, mutual_fund, debt_fund, bullion, fno
    buy_date: str = Field(..., min_length=4, max_length=32)
    sell_date: str = Field(..., min_length=4, max_length=32)
    buy_amount: float = Field(..., ge=0, le=1e13, allow_inf_nan=False)
    sell_amount: float = Field(..., ge=0, le=1e13, allow_inf_nan=False)
    quantity: Optional[float] = Field(1.0, gt=0, le=1e12, allow_inf_nan=False)
    gain: Optional[float] = Field(None, ge=-1e13, le=1e13, allow_inf_nan=False)
    holding_days: Optional[int] = Field(None, ge=0, le=50000)
    classification_source: Optional[str] = Field(None, max_length=64)
    amfi_code: Optional[str] = Field(None, max_length=64)
    scheme_code: Optional[str] = Field(None, max_length=64)
    classification_date: Optional[str] = Field(None, max_length=32)
    equity_allocation_pct: Optional[float] = Field(None, ge=0.0, le=100.0, allow_inf_nan=False)

class UnrealizedHoldingInput(BaseModel):
    model_config = ConfigDict(extra="allow")
    id: Optional[str] = Field(None, max_length=128)
    symbol: str = Field(..., min_length=1, max_length=128)
    asset_class: str = Field("equity", max_length=64)  # equity, mutual_fund, debt_fund, bullion
    buy_date: str = Field(..., min_length=4, max_length=32)
    invested_amount: float = Field(..., ge=0, le=1e13, allow_inf_nan=False)
    current_value: float = Field(..., ge=0, le=1e13, allow_inf_nan=False)
    quantity: Optional[float] = Field(1.0, gt=0, le=1e12, allow_inf_nan=False)
    classification_source: Optional[str] = Field(None, max_length=64)
    amfi_code: Optional[str] = Field(None, max_length=64)
    scheme_code: Optional[str] = Field(None, max_length=64)
    classification_date: Optional[str] = Field(None, max_length=32)
    equity_allocation_pct: Optional[float] = Field(None, ge=0.0, le=100.0, allow_inf_nan=False)

class TaxAnalysisRequest(BaseModel):
    assessment_year: Optional[str] = None
    tax_slab_rate: float = Field(0.30, ge=0.0, le=0.45, allow_inf_nan=False)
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
    from calculation_engine.core.exceptions import InvalidFinancialDataError
    from calculation_engine.intelligence.forecast_anomaly_engine import calculate_advanced_runway

    try:
        res = calculate_advanced_runway(
            liquid_cash=liquid_cash,
            monthly_expenses=monthly_expenses,
            random_seed=random_seed,
            monthly_income=monthly_income,
            recurring_monthly_commitments=recurring_monthly_commitments,
        )
    except InvalidFinancialDataError as exc:
        raise HTTPException(status_code=400, detail=str(exc)) from exc

    mc_raw = res.get("monte_carlo")
    mc_obj = MonteCarloMetrics(**mc_raw) if isinstance(mc_raw, dict) else None
    cfar_95 = mc_raw.get("cashflow_at_risk_95_monthly") if isinstance(mc_raw, dict) else None

    return RunwayResponse(
        average_monthly_burn=res["average_monthly_burn"],
        median_monthly_burn=res.get("median_monthly_burn"),
        ewma_monthly_burn=res.get("ewma_monthly_burn"),
        holt_projected_burn=res.get("holt_projected_burn"),
        burn_volatility_std=res.get("burn_volatility_std"),
        income_volatility_std=res.get("income_volatility_std"),
        net_monthly_burn=res.get("net_monthly_burn"),
        committed_burn_ratio=res.get("committed_burn_ratio"),
        cashflow_at_risk_95_monthly=cfar_95,
        safe_daily_discretionary_spend=res.get("safe_daily_discretionary_spend"),
        runway_months=res["runway_months"],
        status=res["status"],
        burn_trend=res["burn_trend"],
        trend_slope=res.get("trend_slope"),
        forecast_insight=res.get("forecast_insight"),
        monte_carlo=mc_obj,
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

def detect_anomalies_logic(transactions: List[Any]):
    from calculation_engine.intelligence.forecast_anomaly_engine import detect_advanced_anomalies

    return detect_advanced_anomalies(transactions)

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
def resolve_runtime_platform() -> str:
    if os.getenv("RENDER") or os.getenv("RENDER_SERVICE_ID"):
        return "render-container-python"
    if os.getenv("VERCEL") or os.getenv("VERCEL_ENV"):
        return "vercel-serverless-python"
    return "local-python"


@app.get("/api/py/health", dependencies=[Depends(rate_limit_health_memory_dependency)])
@app.get("/health", dependencies=[Depends(rate_limit_health_memory_dependency)])
def health_check():
    afce_ready = True
    try:
        from calculation_engine.core.precision import to_decimal
        to_decimal("1.00")
    except Exception:
        afce_ready = False
    return {
        "status": "healthy" if afce_ready else "degraded",
        "ready": afce_ready,
        "service": "arthax-python-analytics",
        "engine_provenance": "python_fastapi_afce",
        "runtime": resolve_runtime_platform(),
        "ocr_available": shutil.which("tesseract") is not None,
        "version": "2.0.0",
        "numpy_accelerated": NUMPY_AVAILABLE,
        "auth_enabled": IS_PROD,
        "concurrency": get_concurrency_snapshot(),
    }

@app.post("/api/py/forecast/runway", response_model=RunwayResponse, dependencies=[Depends(rate_limit_dependency)])
@app.post("/forecast/runway", response_model=RunwayResponse, dependencies=[Depends(rate_limit_dependency)])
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

@app.post("/api/py/categorize", response_model=CategorizationResponse, dependencies=[Depends(rate_limit_dependency)])
@app.post("/categorize", response_model=CategorizationResponse, dependencies=[Depends(rate_limit_dependency)])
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

@app.post("/api/py/analytics/anomalies", dependencies=[Depends(rate_limit_dependency)])
@app.post("/analytics/anomalies", dependencies=[Depends(rate_limit_dependency)])
def detect_anomalies(
    payload: AnomalyDetectionRequest,
    x_user_id: Optional[str] = Header(None),
    auth=Depends(verify_auth_dependency),
):
    from calculation_engine.core.exceptions import InvalidFinancialDataError
    resolve_authorized_user_id(auth, x_user_id=x_user_id)
    try:
        return detect_anomalies_logic(payload.transactions)
    except (ValueError, InvalidFinancialDataError) as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc

@app.post("/api/py/analytics/recurring-predict", dependencies=[Depends(rate_limit_dependency)])
@app.post("/analytics/recurring-predict", dependencies=[Depends(rate_limit_dependency)])
def predict_recurring_bills(
    payload: RecurringPredictRequest,
    x_user_id: Optional[str] = Header(None),
    auth=Depends(verify_auth_dependency),
):
    resolve_authorized_user_id(auth, x_user_id=x_user_id)
    from calculation_engine.core.exceptions import InvalidFinancialDataError
    from calculation_engine.core.validators import parse_iso_date
    from calculation_engine.intelligence.recurring_predictor import predict_recurring_subscriptions
    try:
        ref_d = parse_iso_date(payload.reference_date) if payload.reference_date else None
        return predict_recurring_subscriptions(
            [t.model_dump() for t in payload.transactions],
            reference_date=ref_d,
            horizon_days=payload.horizon_days,
        )
    except (ValueError, InvalidFinancialDataError) as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc

@app.post("/api/py/analytics/tax", dependencies=[Depends(rate_limit_dependency)])
@app.post("/analytics/tax", dependencies=[Depends(rate_limit_dependency)])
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
from calculation_engine.api.calculation_routes import (
    public_router as public_calculation_router,
    router as calculation_router,
)
app.include_router(public_calculation_router, prefix="/api")
app.include_router(public_calculation_router, prefix="/api/py")
app.include_router(public_calculation_router, prefix="")
app.include_router(calculation_router, prefix="/api", dependencies=[Depends(verify_auth_dependency)])
app.include_router(calculation_router, prefix="/api/py", dependencies=[Depends(verify_auth_dependency)])
app.include_router(calculation_router, prefix="", dependencies=[Depends(verify_auth_dependency)])

