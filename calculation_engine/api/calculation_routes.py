"""
Financial Calculation Engine - FastAPI Calculation Routes
Provides production-grade endpoints for all AFCE calculation modules,
health status, validation metrics dashboard, and audit history.
"""

from typing import Dict, Any, Optional, List, Union
from fastapi import APIRouter, Depends, HTTPException, Query, Header
from fastapi.responses import JSONResponse
from pydantic import BaseModel, ConfigDict, Field, model_validator

from .auth import (
    verify_auth_dependency,
    resolve_authorized_user_id,
    require_admin_or_service,
    has_scope,
    is_production_env,
)
from .rate_limit import (
    rate_limit_dependency,
    rate_limit_ip_dependency,
)

from ..modules.expense_engine import ExpenseEngine
from ..modules.income_engine import IncomeEngine
from ..modules.budget_engine import BudgetEngine
from ..modules.networth_engine import NetWorthEngine
from ..modules.investment_engine import InvestmentEngine
from ..modules.portfolio_engine import PortfolioEngine
from ..modules.reconciliation_engine import ReconciliationEngine
from ..modules.tax_engine import TaxEngine
from ..modules.risk_allocation_engine import RiskAllocationEngine
from ..modules.debt_engine import DebtOptimizationEngine
from ..modules.goal_engine import GoalPlanningEngine
from ..modules.fno_engine import FnoQuantEngine
from ..modules.health_score_engine import HealthScoreEngine
from ..modules.wealth_forecast_engine import WealthForecastEngine
from ..modules.fixed_income_engine import FixedIncomeEngine
from ..modules.wealth_modules_engine import WealthModulesEngine
from ..modules.forex_engine import ForexEngine
from ..bank_ingestion import parser_registry
from ..bank_ingestion.gmail_service import GmailStatementIngestor
from ..investment_ingestion import investment_parser_registry
from ..intelligence import classifier, match_internal_transfers, TransactionClassificationInput
from ..audit.calculation_logger import (
    get_validation_metrics,
    get_calculation_history,
)

router = APIRouter(prefix="", tags=["Financial Calculations"])
public_router = APIRouter(prefix="", tags=["Health"])

# Initialized Singletons (Core ArthaX Financial Engine)
expense_engine = ExpenseEngine()
income_engine = IncomeEngine()
budget_engine = BudgetEngine()
networth_engine = NetWorthEngine()
investment_engine = InvestmentEngine()
portfolio_engine = PortfolioEngine()
reconciliation_engine = ReconciliationEngine()
tax_engine = TaxEngine()
risk_allocation_engine = RiskAllocationEngine()
debt_optimization_engine = DebtOptimizationEngine()
goal_planning_engine = GoalPlanningEngine()
fno_quant_engine = FnoQuantEngine()
health_score_engine = HealthScoreEngine()
wealth_forecast_engine = WealthForecastEngine()
fixed_income_engine = FixedIncomeEngine()
wealth_modules_engine = WealthModulesEngine()
forex_engine = ForexEngine()


# ---------------------------------------------------------------------------
# Request Models
# ---------------------------------------------------------------------------
class CalculationBaseRequest(BaseModel):
    user_id: Optional[str] = None
    currency: Optional[str] = "INR"


class ExpensesCalculationRequest(CalculationBaseRequest):
    transactions: List[Dict[str, Any]] = Field(default_factory=list, max_length=10000)
    target_month: Optional[str] = Field(None, max_length=16)
    target_year: Optional[int] = None


class IncomeCalculationRequest(CalculationBaseRequest):
    income_records: List[Dict[str, Any]] = Field(default_factory=list, max_length=10000)
    expense_records: Optional[List[Dict[str, Any]]] = Field(default_factory=list, max_length=10000)
    target_month: Optional[str] = Field(None, max_length=16)
    target_year: Optional[int] = None


class BudgetCalculationRequest(CalculationBaseRequest):
    budgets: List[Dict[str, Any]] = Field(default_factory=list, max_length=500)
    expenses: List[Dict[str, Any]] = Field(default_factory=list, max_length=10000)
    target_month: Optional[str] = Field(None, max_length=16)
    rollover_enabled: bool = False


class NetWorthCalculationRequest(CalculationBaseRequest):
    model_config = ConfigDict(extra="allow")
    accounts: List[Dict[str, Any]] = Field(default_factory=list, max_length=500)
    stocks: Optional[List[Dict[str, Any]]] = Field(default_factory=list, max_length=5000)
    mutual_funds: Optional[List[Dict[str, Any]]] = Field(default_factory=list, max_length=5000)
    bonds: Optional[List[Dict[str, Any]]] = Field(default_factory=list, max_length=5000)
    bullion: Optional[List[Dict[str, Any]]] = Field(default_factory=list, max_length=5000)
    crypto: Optional[List[Dict[str, Any]]] = Field(default_factory=list, max_length=5000)
    usd_inr_rate: Optional[float] = None
    usd_inr_rate_source: Optional[str] = Field(None, max_length=64)
    usd_inr_rate_timestamp: Optional[str] = Field(None, max_length=64)
    include_crypto_in_net_worth: Optional[bool] = True


class InvestmentCalculationRequest(CalculationBaseRequest):
    holdings: List[Dict[str, Any]] = Field(default_factory=list, max_length=5000)
    transactions: Optional[List[Dict[str, Any]]] = Field(default_factory=list, max_length=10000)


class PortfolioCalculationRequest(CalculationBaseRequest):
    model_config = ConfigDict(extra="allow")
    holdings: List[Dict[str, Any]] = Field(default_factory=list, max_length=5000)
    transactions: Optional[List[Dict[str, Any]]] = Field(default_factory=list, max_length=10000)
    current_valuation: Optional[float] = None
    valuation_date: Optional[str] = Field(None, max_length=32)
    sub_periods: Optional[List[Dict[str, Any]]] = Field(None, max_length=1000)
    annualize_twr: Optional[bool] = False
    twr_years: Optional[float] = None
    modified_dietz_inputs: Optional[Dict[str, Any]] = None


class ReconciliationCalculationRequest(CalculationBaseRequest):
    model_config = ConfigDict(extra="allow")
    accounts: List[Dict[str, Any]] = Field(default_factory=list, max_length=500)
    expenses: List[Dict[str, Any]] = Field(default_factory=list, max_length=10000)
    income: List[Dict[str, Any]] = Field(default_factory=list, max_length=10000)
    transfers: Optional[List[Dict[str, Any]]] = Field(default_factory=list, max_length=10000)
    holdings: Optional[List[Dict[str, Any]]] = Field(default_factory=list, max_length=5000)
    reported_net_worth: Optional[float] = None
    canonical_transactions: Optional[List[Dict[str, Any]]] = Field(None, max_length=10000)
    statements: Optional[List[Dict[str, Any]]] = Field(None, max_length=500)
    account_periods: Optional[List[Dict[str, Any]]] = Field(None, max_length=500)
    lots: Optional[List[Dict[str, Any]]] = Field(None, max_length=10000)


class TaxCalculationRequest(CalculationBaseRequest):
    model_config = ConfigDict(extra="allow")
    transactions: List[Dict[str, Any]] = Field(default_factory=list, max_length=10000)
    realized_trades: Optional[List[Dict[str, Any]]] = Field(default_factory=list, max_length=10000)
    unrealized_holdings: Optional[List[Dict[str, Any]]] = Field(default_factory=list, max_length=5000)
    buy_lots: Optional[List[Dict[str, Any]]] = Field(None, max_length=10000)
    sell_orders: Optional[List[Dict[str, Any]]] = Field(None, max_length=10000)
    assessment_year: Optional[str] = None
    tax_slab_rate: Optional[float] = Field(0.30, ge=0.0, le=0.45)
    filter_by_fy: Optional[bool] = False
    custom_rules: Optional[Dict[str, Any]] = None
    gross_salary: Optional[float] = None
    annual_income: Optional[float] = None
    deductions_80c: Optional[float] = 0.0
    deductions_80d: Optional[float] = 0.0
    nps_80ccd_1b: Optional[float] = 0.0
    nps_80ccd_2: Optional[float] = 0.0
    home_loan_interest_24b: Optional[float] = 0.0
    hra_exemption: Optional[float] = 0.0
    other_deductions: Optional[float] = 0.0
    tax_regime: Optional[str] = None
    normal_taxable_income: Optional[float] = None
    net_tax_payable: Optional[float] = None
    tds_tcs_paid: Optional[float] = 0.0
    advance_tax_paid_by_quarter: Optional[Dict[str, Any]] = None
    is_cumulative_paid: Optional[bool] = False
    capital_gains_tax_by_quarter: Optional[Dict[str, Any]] = None


class TaxRegimeComparisonRequest(CalculationBaseRequest):
    model_config = ConfigDict(extra="allow")
    gross_income: float = Field(..., ge=0.0)
    assessment_year: Optional[str] = None
    custom_rules: Optional[Dict[str, Any]] = None
    deductions_80c: Optional[float] = Field(0.0, ge=0.0)
    deductions_80d: Optional[float] = Field(0.0, ge=0.0)
    nps_80ccd_1b: Optional[float] = Field(0.0, ge=0.0)
    nps_80ccd_2: Optional[float] = Field(0.0, ge=0.0)
    home_loan_interest_24b: Optional[float] = Field(0.0, ge=0.0)
    hra_exemption: Optional[float] = Field(0.0, ge=0.0)
    other_deductions: Optional[float] = Field(0.0, ge=0.0)


class RiskAllocationRequest(CalculationBaseRequest):
    model_config = ConfigDict(extra="allow")
    holdings: List[Dict[str, Any]] = Field(default_factory=list, max_length=5000)
    target_allocation: Optional[Dict[str, Any]] = None
    target_weights: Optional[Dict[str, Any]] = None
    monthly_investment_surplus: Optional[Union[int, float, str]] = None
    monthly_surplus: Optional[Union[int, float, str]] = None
    return_series: Optional[List[float]] = Field(None, max_length=5000)
    valuation_series: Optional[List[Union[int, float, Dict[str, Any]]]] = Field(None, max_length=5000)
    periods_per_year: Optional[int] = Field(None, ge=1, le=366)
    frequency: Optional[str] = Field(None, max_length=32)
    risk_free_rate: Optional[float] = Field(None, ge=0.0, le=1.0)


class DebtOptimizationRequest(CalculationBaseRequest):
    model_config = ConfigDict(extra="allow")
    loan: Optional[Dict[str, Any]] = None
    principal: Optional[Union[int, float, str]] = None
    apr_pct: Optional[Union[int, float, str]] = None
    tenure_months: Optional[int] = Field(None, ge=1, le=600)
    emi: Optional[Union[int, float, str]] = None
    extra_monthly_prepayment: Optional[Union[int, float, str]] = None
    lump_sum_prepayments: Optional[Union[List[Dict[str, Any]], Dict[str, Any]]] = None
    include_schedule: Optional[bool] = True
    debts: Optional[List[Dict[str, Any]]] = Field(None, max_length=500)
    extra_monthly_budget: Optional[Union[int, float, str]] = 0
    arbitrage: Optional[Dict[str, Any]] = None
    credit_cards: Optional[List[Dict[str, Any]]] = Field(None, max_length=500)
    monthly_net_income: Optional[Union[int, float, str]] = None
    total_monthly_emis: Optional[Union[int, float, str]] = None


class GoalPlanningRequest(CalculationBaseRequest):
    model_config = ConfigDict(extra="allow")
    category: Optional[str] = Field(None, max_length=64)
    target_amount: Optional[Union[int, float, str]] = None
    current_amount: Optional[Union[int, float, str]] = 0
    months_remaining: Optional[int] = Field(None, ge=0, le=1200)
    target_date: Optional[str] = Field(None, max_length=32)
    reference_date: Optional[str] = Field(None, max_length=32)
    inflation_rate_pct: Optional[Union[int, float, str]] = None
    expected_return_pct: Optional[Union[int, float, str]] = None
    annual_step_up_pct: Optional[Union[int, float, str]] = 0
    planned_monthly_sip: Optional[Union[int, float, str]] = None
    volatility_pct: Optional[Union[int, float, str]] = None
    num_simulations: Optional[int] = Field(None, ge=10, le=50000)
    random_seed: Optional[int] = None
    goals: Optional[List[Dict[str, Any]]] = Field(None, max_length=500)
    available_monthly_surplus: Optional[Union[int, float, str]] = 0


class FnoQuantRequest(CalculationBaseRequest):
    model_config = ConfigDict(extra="allow")
    option: Optional[Dict[str, Any]] = None
    iv_solve: Optional[Dict[str, Any]] = None
    legs: Optional[List[Dict[str, Any]]] = Field(None, max_length=200)
    spot: Optional[float] = Field(None, gt=0)
    risk_free_rate: Optional[float] = None
    dividend_yield: Optional[float] = None
    default_iv: Optional[float] = Field(None, gt=0)
    default_expiry_days: Optional[float] = Field(None, ge=0)
    trades: Optional[List[Dict[str, Any]]] = Field(None, max_length=10000)
    charges: Optional[Dict[str, Any]] = None

    @model_validator(mode="after")
    def _validate_legs_require_spot(self):
        if self.legs is not None and self.spot is None:
            raise ValueError("spot is required when analyzing F&O strategy legs")
        return self


class HealthScoreRequest(CalculationBaseRequest):
    model_config = ConfigDict(extra="allow")
    monthly_income: Optional[Union[int, float, str]] = None
    monthly_expense: Optional[Union[int, float, str]] = None
    monthly_emi_obligations: Optional[Union[int, float, str]] = None
    liquid_cash: Optional[Union[int, float, str]] = None
    total_assets: Optional[Union[int, float, str]] = None
    total_liabilities: Optional[Union[int, float, str]] = None
    hhi_score: Optional[Union[int, float, str]] = None
    asset_sleeves_count: Optional[int] = None
    monthly_expense_history: Optional[List[Union[int, float, str]]] = None
    credit_limit: Optional[Union[int, float, str]] = None
    credit_used: Optional[Union[int, float, str]] = None
    upcoming_obligations_30d: Optional[Union[int, float, str]] = None
    previous_score: Optional[float] = None


class WealthForecastRequest(CalculationBaseRequest):
    model_config = ConfigDict(extra="allow")
    mode: Optional[str] = "wealth_forecast"


class FixedIncomeRequest(CalculationBaseRequest):
    model_config = ConfigDict(extra="allow")
    as_of_date: Optional[str] = None
    instruments: List[Dict[str, Any]] = Field(default_factory=list, max_length=1000)


class WealthModulesRequest(CalculationBaseRequest):
    model_config = ConfigDict(extra="allow")
    module: Optional[str] = "retirement"


class ForexCalculationRequest(CalculationBaseRequest):
    model_config = ConfigDict(extra="allow")
    mode: Optional[str] = "evaluate"
    positions: Optional[List[Dict[str, Any]]] = Field(None, max_length=5000)
    quotes: Optional[Dict[str, Dict[str, Any]]] = None
    square_off: Optional[Dict[str, Any]] = None


class StatementParseRequest(CalculationBaseRequest):
    filename: str = Field(max_length=255)
    content_base64: str = Field(..., max_length=14 * 1024 * 1024)
    passwords: Optional[List[str]] = Field(default_factory=list, max_length=25)
    account_id: Optional[str] = Field(None, max_length=128)
    family_members: Optional[List[Dict[str, Any]]] = Field(default_factory=list, max_length=200)
    user_rules: Optional[List[Dict[str, Any]]] = Field(default_factory=list, max_length=500)
    labeled_examples: Optional[List[Dict[str, Any]]] = Field(default_factory=list, max_length=500)


class InvestmentStatementParseRequest(CalculationBaseRequest):
    filename: str = Field(max_length=255)
    content_base64: str = Field(..., max_length=14 * 1024 * 1024)
    passwords: Optional[List[str]] = Field(default_factory=list, max_length=25)
    source_hint: Optional[str] = Field(None, max_length=128)


class GmailSyncRequest(CalculationBaseRequest):
    access_token: str = Field(..., max_length=4096)
    password_candidates: Optional[List[str]] = Field(default_factory=list, max_length=50)
    after_date: Optional[str] = Field(None, max_length=32)
    max_messages: Optional[int] = Field(10, ge=1, le=50)
    custom_query: Optional[str] = Field(None, max_length=500)
    family_members: Optional[List[Dict[str, Any]]] = Field(default_factory=list, max_length=200)
    user_rules: Optional[List[Dict[str, Any]]] = Field(default_factory=list, max_length=500)
    labeled_examples: Optional[List[Dict[str, Any]]] = Field(default_factory=list, max_length=500)
    include_cas: bool = True
    cas_after_date: Optional[str] = Field(None, max_length=32)
    include_alerts: bool = True
    saved_pan: Optional[str] = Field(None, max_length=32)
    skip_message_ids: Optional[List[str]] = Field(default_factory=list, max_length=500)
    skip_attachment_keys: Optional[List[str]] = Field(default_factory=list, max_length=1000)
    time_budget_seconds: Optional[float] = Field(None, ge=5.0, le=300.0)


class TransactionClassifyBatchRequest(CalculationBaseRequest):
    transactions: List[Dict[str, Any]] = Field(default_factory=list, max_length=5000)
    family_members: Optional[List[Dict[str, Any]]] = Field(default_factory=list, max_length=200)
    user_rules: Optional[List[Dict[str, Any]]] = Field(default_factory=list, max_length=500)
    labeled_examples: Optional[List[Dict[str, Any]]] = Field(default_factory=list, max_length=500)


# ---------------------------------------------------------------------------
# API Endpoints
# ---------------------------------------------------------------------------
def resolve_user_id(
    payload_user_id: Optional[str],
    x_user_id: Optional[str],
    auth: Optional[dict] = None,
) -> Optional[str]:
    if auth is None:
        raise HTTPException(status_code=401, detail="Unauthorized: Authentication context is required")
    return resolve_authorized_user_id(auth, payload_user_id=payload_user_id, x_user_id=x_user_id)


@router.post("/calculations/expenses", dependencies=[Depends(rate_limit_dependency)])
def calculate_expenses(
    payload: ExpensesCalculationRequest,
    x_user_id: Optional[str] = Header(None),
    auth: dict = Depends(verify_auth_dependency),
):
    from ..core.exceptions import CalculationEngineException
    user_id = resolve_user_id(payload.user_id, x_user_id, auth)
    inputs = payload.model_dump()
    try:
        return expense_engine.execute(inputs, user_id=user_id)
    except (ValueError, CalculationEngineException) as err:
        raise HTTPException(status_code=422, detail=str(err))


@router.post("/calculations/income", dependencies=[Depends(rate_limit_dependency)])
def calculate_income(
    payload: IncomeCalculationRequest,
    x_user_id: Optional[str] = Header(None),
    auth: dict = Depends(verify_auth_dependency),
):
    from ..core.exceptions import CalculationEngineException
    user_id = resolve_user_id(payload.user_id, x_user_id, auth)
    inputs = payload.model_dump()
    try:
        return income_engine.execute(inputs, user_id=user_id)
    except (ValueError, CalculationEngineException) as err:
        raise HTTPException(status_code=422, detail=str(err))


@router.post("/calculations/budget", dependencies=[Depends(rate_limit_dependency)])
def calculate_budget(
    payload: BudgetCalculationRequest,
    x_user_id: Optional[str] = Header(None),
    auth: dict = Depends(verify_auth_dependency),
):
    from ..core.exceptions import CalculationEngineException
    user_id = resolve_user_id(payload.user_id, x_user_id, auth)
    inputs = payload.model_dump()
    try:
        return budget_engine.execute(inputs, user_id=user_id)
    except (ValueError, CalculationEngineException) as err:
        raise HTTPException(status_code=422, detail=str(err))


@router.post("/calculations/networth", dependencies=[Depends(rate_limit_dependency)])
def calculate_networth(
    payload: NetWorthCalculationRequest,
    x_user_id: Optional[str] = Header(None),
    auth: dict = Depends(verify_auth_dependency),
):
    from ..core.exceptions import CalculationEngineException
    user_id = resolve_user_id(payload.user_id, x_user_id, auth)
    inputs = payload.model_dump()
    try:
        return networth_engine.execute(inputs, user_id=user_id)
    except (ValueError, CalculationEngineException) as err:
        raise HTTPException(status_code=422, detail=str(err))


@router.post("/calculations/investments", dependencies=[Depends(rate_limit_dependency)])
def calculate_investments(
    payload: InvestmentCalculationRequest,
    x_user_id: Optional[str] = Header(None),
    auth: dict = Depends(verify_auth_dependency),
):
    from ..core.exceptions import CalculationEngineException
    user_id = resolve_user_id(payload.user_id, x_user_id, auth)
    inputs = payload.model_dump()
    try:
        return investment_engine.execute(inputs, user_id=user_id)
    except (ValueError, CalculationEngineException) as err:
        raise HTTPException(status_code=422, detail=str(err))


@router.post("/calculations/portfolio", dependencies=[Depends(rate_limit_dependency)])
def calculate_portfolio(
    payload: PortfolioCalculationRequest,
    x_user_id: Optional[str] = Header(None),
    auth: dict = Depends(verify_auth_dependency),
):
    from ..core.exceptions import CalculationEngineException
    user_id = resolve_user_id(payload.user_id, x_user_id, auth)
    inputs = payload.model_dump()
    try:
        return portfolio_engine.execute(inputs, user_id=user_id)
    except (ValueError, CalculationEngineException) as err:
        raise HTTPException(status_code=422, detail=str(err))


@router.post("/calculations/reconciliation", dependencies=[Depends(rate_limit_dependency)])
def calculate_reconciliation(
    payload: ReconciliationCalculationRequest,
    x_user_id: Optional[str] = Header(None),
    auth: dict = Depends(verify_auth_dependency),
):
    from ..core.exceptions import CalculationEngineException
    user_id = resolve_user_id(payload.user_id, x_user_id, auth)
    inputs = payload.model_dump()
    try:
        return reconciliation_engine.execute(inputs, user_id=user_id)
    except (ValueError, CalculationEngineException) as err:
        raise HTTPException(status_code=422, detail=str(err))


@router.post("/calculations/tax", dependencies=[Depends(rate_limit_dependency)])
def calculate_tax(
    payload: TaxCalculationRequest,
    x_user_id: Optional[str] = Header(None),
    auth: dict = Depends(verify_auth_dependency),
):
    from ..core.exceptions import CalculationEngineException
    user_id = resolve_user_id(payload.user_id, x_user_id, auth)
    inputs = payload.model_dump()
    try:
        return tax_engine.execute(inputs, user_id=user_id)
    except (ValueError, CalculationEngineException) as ve:
        raise HTTPException(status_code=422, detail=str(ve))


@router.post("/calculations/tax/regimes", dependencies=[Depends(rate_limit_dependency)])
def calculate_tax_regimes(
    payload: TaxRegimeComparisonRequest,
    x_user_id: Optional[str] = Header(None),
    auth: dict = Depends(verify_auth_dependency),
):
    user_id = resolve_user_id(payload.user_id, x_user_id, auth)
    from decimal import Decimal
    import time
    import uuid
    from ..audit.calculation_logger import record_calculation_audit
    from ..core.exceptions import CalculationEngineException
    start_ts = time.perf_counter()
    audit_uid = user_id or "system"
    try:
        res = tax_engine.compare_regimes(
            gross_income=Decimal(str(payload.gross_income)),
            deductions_80c=Decimal(str(payload.deductions_80c or 0)),
            deductions_80d=Decimal(str(payload.deductions_80d or 0)),
            nps_80ccd_1b=Decimal(str(payload.nps_80ccd_1b or 0)),
            nps_80ccd_2=Decimal(str(payload.nps_80ccd_2 or 0)),
            home_loan_interest_24b=Decimal(str(payload.home_loan_interest_24b or 0)),
            hra_exemption=Decimal(str(payload.hra_exemption or 0)),
            other_deductions=Decimal(str(payload.other_deductions or 0)),
            special_rate_income=Decimal(str(getattr(payload, "special_rate_income", 0) or 0)),
            assessment_year=payload.assessment_year,
            custom_rules=payload.custom_rules,
        )
        elapsed_ms = round((time.perf_counter() - start_ts) * 1000.0, 3)
        record_calculation_audit(
            calculation_id=str(uuid.uuid4()),
            calculation_type="TAX_REGIMES",
            user_id=audit_uid,
            version=tax_engine.ENGINE_VERSION,
            execution_time_ms=elapsed_ms,
            status="SUCCESS",
            result_summary={
                "assessmentYear": res.get("assessmentYear"),
                "recommendedRegime": res.get("recommendedRegime"),
                "savingsAmount": res.get("savingsAmount"),
            },
        )
    except (ValueError, CalculationEngineException) as ve:
        elapsed_ms = round((time.perf_counter() - start_ts) * 1000.0, 3)
        record_calculation_audit(
            calculation_id=str(uuid.uuid4()),
            calculation_type="TAX_REGIMES",
            user_id=audit_uid,
            version=tax_engine.ENGINE_VERSION,
            execution_time_ms=elapsed_ms,
            status="FAILED",
            error=str(ve),
        )
        raise HTTPException(status_code=422, detail=str(ve))
    return {"success": True, "result": res}


@router.post("/calculations/portfolio-risk", dependencies=[Depends(rate_limit_dependency)])
def calculate_portfolio_risk(
    payload: RiskAllocationRequest,
    x_user_id: Optional[str] = Header(None),
    auth: dict = Depends(verify_auth_dependency),
):
    from ..core.exceptions import CalculationEngineException
    user_id = resolve_user_id(payload.user_id, x_user_id, auth)
    inputs = payload.model_dump(exclude_none=True)
    try:
        return risk_allocation_engine.execute(inputs, user_id=user_id)
    except (ValueError, CalculationEngineException) as err:
        raise HTTPException(status_code=422, detail=str(err))


@router.post("/calculations/debt", dependencies=[Depends(rate_limit_dependency)])
def calculate_debt_optimization(
    payload: DebtOptimizationRequest,
    x_user_id: Optional[str] = Header(None),
    auth: dict = Depends(verify_auth_dependency),
):
    from ..core.exceptions import CalculationEngineException
    user_id = resolve_user_id(payload.user_id, x_user_id, auth)
    inputs = payload.model_dump(exclude_none=True)
    try:
        return debt_optimization_engine.execute(inputs, user_id=user_id)
    except (ValueError, CalculationEngineException) as err:
        raise HTTPException(status_code=422, detail=str(err))


@router.post("/calculations/goals", dependencies=[Depends(rate_limit_dependency)])
def calculate_goal_planning(
    payload: GoalPlanningRequest,
    x_user_id: Optional[str] = Header(None),
    auth: dict = Depends(verify_auth_dependency),
):
    from ..core.exceptions import CalculationEngineException
    user_id = resolve_user_id(payload.user_id, x_user_id, auth)
    inputs = payload.model_dump(exclude_none=True)
    try:
        return goal_planning_engine.execute(inputs, user_id=user_id)
    except (ValueError, CalculationEngineException) as err:
        raise HTTPException(status_code=422, detail=str(err))


@router.post("/calculations/fno", dependencies=[Depends(rate_limit_dependency)])
def calculate_fno_quant(
    payload: FnoQuantRequest,
    x_user_id: Optional[str] = Header(None),
    auth: dict = Depends(verify_auth_dependency),
):
    from ..core.exceptions import CalculationEngineException
    user_id = resolve_user_id(payload.user_id, x_user_id, auth)
    inputs = payload.model_dump(exclude_none=True)
    try:
        return fno_quant_engine.execute(inputs, user_id=user_id)
    except (ValueError, CalculationEngineException, KeyError) as err:
        raise HTTPException(status_code=422, detail=str(err))


@router.post("/calculations/health-score", dependencies=[Depends(rate_limit_dependency)])
def calculate_health_score(
    payload: HealthScoreRequest,
    x_user_id: Optional[str] = Header(None),
    auth: dict = Depends(verify_auth_dependency),
):
    from ..core.exceptions import CalculationEngineException
    user_id = resolve_user_id(payload.user_id, x_user_id, auth)
    inputs = payload.model_dump(exclude_none=True)
    try:
        return health_score_engine.execute(inputs, user_id=user_id)
    except (ValueError, CalculationEngineException) as err:
        raise HTTPException(status_code=422, detail=str(err))


@router.post("/calculations/forecast/cashflow", dependencies=[Depends(rate_limit_dependency)])
def calculate_cashflow_30_60_90(
    payload: WealthForecastRequest,
    x_user_id: Optional[str] = Header(None),
    auth: dict = Depends(verify_auth_dependency),
):
    from ..core.exceptions import CalculationEngineException
    user_id = resolve_user_id(payload.user_id, x_user_id, auth)
    inputs = {**payload.model_dump(exclude_none=True), "mode": "cashflow_30_60_90"}
    try:
        return wealth_forecast_engine.execute(inputs, user_id=user_id)
    except (ValueError, CalculationEngineException) as err:
        raise HTTPException(status_code=422, detail=str(err))


@router.post("/calculations/wealth-forecast", dependencies=[Depends(rate_limit_dependency)])
def calculate_wealth_forecast(
    payload: WealthForecastRequest,
    x_user_id: Optional[str] = Header(None),
    auth: dict = Depends(verify_auth_dependency),
):
    from ..core.exceptions import CalculationEngineException
    user_id = resolve_user_id(payload.user_id, x_user_id, auth)
    inputs = {**payload.model_dump(exclude_none=True), "mode": "wealth_forecast"}
    try:
        return wealth_forecast_engine.execute(inputs, user_id=user_id)
    except (ValueError, CalculationEngineException) as err:
        raise HTTPException(status_code=422, detail=str(err))


@router.post("/calculations/scenario-simulate", dependencies=[Depends(rate_limit_dependency)])
def calculate_scenario_simulation(
    payload: WealthForecastRequest,
    x_user_id: Optional[str] = Header(None),
    auth: dict = Depends(verify_auth_dependency),
):
    from ..core.exceptions import CalculationEngineException
    user_id = resolve_user_id(payload.user_id, x_user_id, auth)
    inputs = {**payload.model_dump(exclude_none=True), "mode": "scenario_simulate"}
    try:
        return wealth_forecast_engine.execute(inputs, user_id=user_id)
    except (ValueError, CalculationEngineException) as err:
        raise HTTPException(status_code=422, detail=str(err))


@router.post("/calculations/fixed-income", dependencies=[Depends(rate_limit_dependency)])
def calculate_fixed_income(
    payload: FixedIncomeRequest,
    x_user_id: Optional[str] = Header(None),
    auth: dict = Depends(verify_auth_dependency),
):
    from ..core.exceptions import CalculationEngineException
    user_id = resolve_user_id(payload.user_id, x_user_id, auth)
    inputs = payload.model_dump(exclude_none=True)
    try:
        return fixed_income_engine.execute(inputs, user_id=user_id)
    except (ValueError, CalculationEngineException) as err:
        raise HTTPException(status_code=422, detail=str(err))


@router.post("/calculations/wealth-modules", dependencies=[Depends(rate_limit_dependency)])
def calculate_wealth_modules(
    payload: WealthModulesRequest,
    x_user_id: Optional[str] = Header(None),
    auth: dict = Depends(verify_auth_dependency),
):
    from ..core.exceptions import CalculationEngineException
    user_id = resolve_user_id(payload.user_id, x_user_id, auth)
    inputs = payload.model_dump(exclude_none=True)
    try:
        return wealth_modules_engine.execute(inputs, user_id=user_id)
    except (ValueError, CalculationEngineException) as err:
        raise HTTPException(status_code=422, detail=str(err))


@router.post("/calculations/forex", dependencies=[Depends(rate_limit_dependency)])
def calculate_forex(
    payload: ForexCalculationRequest,
    x_user_id: Optional[str] = Header(None),
    auth: dict = Depends(verify_auth_dependency),
):
    from ..core.exceptions import CalculationEngineException
    user_id = resolve_user_id(payload.user_id, x_user_id, auth)
    inputs = payload.model_dump(exclude_none=True)
    try:
        return forex_engine.execute(inputs, user_id=user_id)
    except (ValueError, CalculationEngineException) as err:
        raise HTTPException(status_code=422, detail=str(err))


@public_router.get("/calculations/health", dependencies=[Depends(rate_limit_ip_dependency)])
def calculation_engine_health():
    engines = [
        ("ExpenseEngine", expense_engine),
        ("IncomeEngine", income_engine),
        ("BudgetEngine", budget_engine),
        ("NetWorthEngine", networth_engine),
        ("InvestmentEngine", investment_engine),
        ("PortfolioEngine", portfolio_engine),
        ("ReconciliationEngine", reconciliation_engine),
        ("TaxEngine", tax_engine),
        ("RiskAllocationEngine", risk_allocation_engine),
        ("DebtOptimizationEngine", debt_optimization_engine),
        ("GoalPlanningEngine", goal_planning_engine),
        ("FnoQuantEngine", fno_quant_engine),
        ("HealthScoreEngine", health_score_engine),
        ("WealthForecastEngine", wealth_forecast_engine),
        ("FixedIncomeEngine", fixed_income_engine),
        ("WealthModulesEngine", wealth_modules_engine),
        ("ForexEngine", forex_engine),
    ]
    loaded_modules = [name for name, inst in engines if inst is not None]
    fx_ready = True
    try:
        from ..core.fx_policy import get_fx_policy
        fx_ready = isinstance(get_fx_policy(), dict)
    except Exception:
        fx_ready = False
    ready = len(loaded_modules) == len(engines) and fx_ready
    return {
        "status": "healthy" if ready else "degraded",
        "ready": ready,
        "engine": "ArthaX Financial Calculation Engine (AFCE)",
        "engine_provenance": "python_fastapi_afce",
        "version": "2.2.0",
        "precision_engine": "Python Decimal (Zero Floating-Point Error)",
        "active_modules": loaded_modules,
        "checks": {
            "engines_loaded": len(loaded_modules) == len(engines),
            "module_count": len(loaded_modules),
            "fx_policy_loaded": fx_ready,
        },
    }


@router.get("/calculations/validation", dependencies=[Depends(rate_limit_dependency)])
def get_validation_dashboard(_auth: dict = Depends(require_admin_or_service)):
    """
    Returns calculation accuracy pass rates, total executed, failed details,
    and execution latency for the admin/developer dashboard.
    """
    return get_validation_metrics()


@router.get("/calculations/history", dependencies=[Depends(rate_limit_dependency)])
def get_history(
    limit: int = Query(50, ge=1, le=500),
    type: Optional[str] = Query(None),
    status: Optional[str] = Query(None),
    user_id: Optional[str] = Query(None),
    x_user_id: Optional[str] = Header(None),
    auth: dict = Depends(verify_auth_dependency),
):
    """
    Returns immutable calculation audit trail records scoped strictly to the requesting user.
    """
    if auth.get("auth_method") == "cron_service":
        raise HTTPException(status_code=403, detail="Forbidden: Cron credential cannot query calculation history.")

    auth_method = auth.get("auth_method")
    is_admin_caller = bool(
        auth.get("is_admin")
        or has_scope(auth, ("admin", "history:global"))
        or (auth_method == "development_bypass" and not is_production_env())
    )

    if is_admin_caller:
        if x_user_id and user_id and x_user_id != user_id:
            raise HTTPException(status_code=403, detail="Forbidden: Conflicting user IDs supplied")
        effective_user_id = user_id if user_id is not None else x_user_id
    else:
        effective_user_id = resolve_authorized_user_id(auth, payload_user_id=user_id, x_user_id=x_user_id)

    return {
        "history": get_calculation_history(limit=limit, calculation_type=type, status=status, user_id=effective_user_id)
    }


# ---------------------------------------------------------------------------
# Statement Parsing & Transaction Intelligence Endpoints
# ---------------------------------------------------------------------------
@router.post("/statements/parse", dependencies=[Depends(rate_limit_dependency)])
def parse_bank_statement(
    payload: StatementParseRequest,
    x_user_id: Optional[str] = Header(None),
    auth: dict = Depends(verify_auth_dependency),
):
    """
    Parses bank statement content (PDF or CSV), performs mathematical balance validation,
    and runs hybrid classification on all extracted transactions.
    """
    resolve_user_id(payload.user_id, x_user_id, auth)
    import base64
    from fastapi import HTTPException
    try:
        content_bytes = base64.b64decode(payload.content_base64, validate=True)
    except Exception:
        raise HTTPException(status_code=400, detail="Invalid base64 payload")

    from ..bank_ingestion.pdf_decryptor import MAX_PDF_SIZE_BYTES
    if len(content_bytes) > MAX_PDF_SIZE_BYTES:
        raise HTTPException(status_code=413, detail="Statement file exceeds the 10 MiB size limit")

    parse_result = parser_registry.parse_statement(
        content=content_bytes,
        filename=payload.filename,
        passwords=payload.passwords,
    )

    if not parse_result.parsing_success or not parse_result.transactions:
        raise HTTPException(
            status_code=422,
            detail={
                "message": "Bank statement parsing failed",
                "errors": parse_result.errors,
                "bank_name": parse_result.bank_name,
                "file_hash": parse_result.file_hash,
                "parsing_success": False,
                "validation_passed": False,
                "reconciliation_status": parse_result.reconciliation_status or "FAILED",
                "import_eligible": False,
                "ocr_available": (parse_result.raw_metadata or {}).get("ocr_available"),
            },
        )

    # Enrich each extracted transaction through the Transaction Intelligence Engine
    classified_txs = []
    for tx in parse_result.transactions:
        classification = classifier.classify(
            TransactionClassificationInput(
                amount=tx.amount,
                direction=tx.direction,
                original_narration=tx.original_narration,
                transaction_date=tx.transaction_date,
                transaction_reference=tx.transaction_reference,
                bank_name=parse_result.bank_name,
                family_members=payload.family_members or None,
                user_rules=payload.user_rules or None,
                labeled_examples=payload.labeled_examples or None,
            )
        )
        tx_dict = tx.model_dump()
        tx_dict["category"] = classification.category
        tx_dict["transaction_type"] = classification.transaction_type
        tx_dict["classification_confidence"] = float(classification.confidence)
        tx_dict["classification_reason"] = classification.reason
        tx_dict["merchant_name"] = classification.merchant_name
        tx_dict["merchant_category"] = classification.merchant_category
        tx_dict["counterparty_name"] = classification.counterparty_name
        tx_dict["counterparty_identifier"] = classification.counterparty_identifier
        tx_dict["counterparty_type"] = classification.counterparty_type
        tx_dict["channel"] = classification.channel
        tx_dict["is_refund"] = classification.is_refund
        tx_dict["is_transfer"] = classification.is_transfer
        tx_dict["matched_family_member_id"] = classification.matched_family_member_id
        tx_dict["matched_family_member_name"] = classification.matched_family_member_name
        if classification.tags:
            tx_dict["tags"] = classification.tags
        classified_txs.append(tx_dict)

    res_dict = parse_result.model_dump()
    res_dict["transactions"] = classified_txs
    outer_success = bool(parse_result.validation_passed and parse_result.import_eligible)
    return {
        "success": outer_success,
        "parsing_success": bool(parse_result.parsing_success),
        "validation_passed": bool(parse_result.validation_passed),
        "reconciliation_status": parse_result.reconciliation_status,
        "import_eligible": bool(parse_result.import_eligible),
        "result": res_dict,
    }


@router.post("/transactions/classify", dependencies=[Depends(rate_limit_dependency)])
def classify_batch_transactions(
    payload: TransactionClassifyBatchRequest,
    x_user_id: Optional[str] = Header(None),
    auth: dict = Depends(verify_auth_dependency),
):
    """
    Classifies a batch of transactions and detects internal transfers across user accounts.
    """
    resolve_user_id(payload.user_id, x_user_id, auth)
    classified = []
    for raw in payload.transactions:
        from ..core.precision import to_decimal
        from ..core.validators import parse_iso_date
        amt = to_decimal(raw.get("amount", "0.00"))
        dir_val = str(raw.get("direction", "DEBIT")).upper()
        narration = str(raw.get("original_narration") or raw.get("narration") or raw.get("title") or "")
        d_val = raw.get("transaction_date") or raw.get("date")
        parsed_d = parse_iso_date(d_val)
        if not parsed_d:
            from ..core.validators import today_ist
            parsed_d = today_ist()

        c_res = classifier.classify(
            TransactionClassificationInput(
                id=raw.get("id"),
                account_id=raw.get("account_id"),
                amount=amt,
                direction=dir_val,
                original_narration=narration,
                transaction_date=parsed_d,
                transaction_reference=raw.get("transaction_reference") or raw.get("reference"),
                family_members=payload.family_members or None,
                user_rules=payload.user_rules or None,
                labeled_examples=payload.labeled_examples or None,
            )
        )
        res_item = dict(raw)
        res_item["category"] = c_res.category
        res_item["transaction_type"] = c_res.transaction_type
        res_item["confidence"] = float(c_res.confidence)
        res_item["confidence_tier"] = c_res.confidence_tier
        res_item["needs_review"] = c_res.needs_review
        res_item["reason"] = c_res.reason
        res_item["merchant_name"] = c_res.merchant_name
        res_item["merchant_category"] = c_res.merchant_category
        res_item["counterparty_name"] = c_res.counterparty_name
        res_item["counterparty_identifier"] = c_res.counterparty_identifier
        res_item["counterparty_type"] = c_res.counterparty_type
        res_item["channel"] = c_res.channel
        res_item["is_refund"] = c_res.is_refund
        res_item["is_transfer"] = c_res.is_transfer
        res_item["matched_family_member_id"] = c_res.matched_family_member_id
        res_item["matched_family_member_name"] = c_res.matched_family_member_name
        if c_res.tags:
            res_item["tags"] = c_res.tags
        classified.append(res_item)

    # Match internal transfers across the batch (normalize dates & directions consistently)
    normalized_for_matching = []
    for raw in payload.transactions:
        tx_norm = dict(raw)
        raw_dt = raw.get("transaction_date") or raw.get("date")
        parsed_dt = parse_iso_date(raw_dt)
        tx_norm["transaction_date"] = parsed_dt.isoformat() if parsed_dt else str(raw_dt or "")
        tx_norm["direction"] = str(raw.get("direction") or "DEBIT").upper()
        normalized_for_matching.append(tx_norm)

    transfer_matches = match_internal_transfers(normalized_for_matching)
    matched_debit_ids = {m.debit_tx_id: m for m in transfer_matches}
    matched_credit_ids = {m.credit_tx_id: m for m in transfer_matches}
    for row in classified:
        tx_id_str = str(row.get("id") or "")
        if tx_id_str in matched_debit_ids or tx_id_str in matched_credit_ids:
            row["is_transfer"] = True
            row["transaction_type"] = "INTERNAL_TRANSFER"
            row["category"] = "Transfers"
            row["requires_review"] = False

    return {
        "success": True,
        "classified_transactions": classified,
        "transfer_matches": [m.model_dump() for m in transfer_matches],
        "total_processed": len(classified),
        "transfers_detected": len(transfer_matches),
    }


@router.post("/investments/parse-statement", dependencies=[Depends(rate_limit_dependency)])
def parse_investment_statement(
    payload: InvestmentStatementParseRequest,
    x_user_id: Optional[str] = Header(None),
    auth: dict = Depends(verify_auth_dependency),
):
    """
    Parses investment statements (CAMS/KFintech CAS PDF, NSDL/CDSL e-CAS PDF,
    or Zerodha/Groww/Generic Broker CSV) into normalized holdings & transactions.
    """
    resolve_user_id(payload.user_id, x_user_id, auth)
    import base64
    from fastapi import HTTPException
    try:
        content_bytes = base64.b64decode(payload.content_base64, validate=True)
    except Exception:
        raise HTTPException(status_code=400, detail="Invalid base64 payload")

    from ..bank_ingestion.pdf_decryptor import MAX_PDF_SIZE_BYTES
    if len(content_bytes) > MAX_PDF_SIZE_BYTES:
        raise HTTPException(status_code=413, detail="Statement file exceeds the 10 MiB size limit")

    parse_result = investment_parser_registry.parse_statement(
        content=content_bytes,
        filename=payload.filename,
        passwords=payload.passwords,
        source_hint=payload.source_hint,
    )

    if not parse_result.parsing_success:
        raise HTTPException(
            status_code=422,
            detail={
                "message": "Investment statement parsing failed",
                "error_code": parse_result.error_code or "PARSE_FAILED",
                "errors": parse_result.errors,
                "source_type": parse_result.source_type.value,
                "detected_source": parse_result.detected_source,
                "file_hash": parse_result.file_hash,
                "parsing_success": False,
            },
        )

    return parse_result.model_dump(mode="json")


@router.post("/statements/gmail/sync", dependencies=[Depends(rate_limit_dependency)])
def sync_gmail_statements(
    payload: GmailSyncRequest,
    x_user_id: Optional[str] = Header(None),
    auth: dict = Depends(verify_auth_dependency),
):
    """
    Synchronizes bank statements from user's Gmail mailbox using the Gmail REST API,
    extracts attachments, decrypts password-protected statements, validates balances,
    and classifies all extracted transactions.
    """
    resolve_user_id(payload.user_id, x_user_id, auth)
    ingestor = GmailStatementIngestor(access_token=payload.access_token)
    try:
        res = ingestor.sync_statements(
            password_candidates=payload.password_candidates,
            after_date=payload.after_date,
            max_messages=payload.max_messages or 10,
            custom_query=payload.custom_query,
            family_members=payload.family_members or None,
            user_rules=payload.user_rules or None,
            labeled_examples=payload.labeled_examples or None,
            include_cas=payload.include_cas,
            cas_after_date=payload.cas_after_date,
            include_alerts=payload.include_alerts,
            saved_pan=payload.saved_pan,
            skip_message_ids=payload.skip_message_ids or None,
            skip_attachment_keys=payload.skip_attachment_keys or None,
            time_budget_seconds=payload.time_budget_seconds,
        )
        return res
    except ValueError as ve:
        raise HTTPException(status_code=400, detail=str(ve))
    except RuntimeError as re_err:
        err_msg = str(re_err)
        if getattr(re_err, "is_minute_quota", False) or "totalQueryCostPerMinutePerUser" in err_msg or "rateLimitExceeded" in err_msg or "quotaExceeded" in err_msg:
            retry_after = int(getattr(re_err, "retry_after_seconds", 65) or 65)
            return JSONResponse(
                status_code=429,
                content={"detail": "Gmail API quota temporarily exceeded. Please retry after a short cooldown.", "retry_after_seconds": retry_after},
                headers={"Retry-After": str(retry_after)},
            )
        if "Gmail API error 401" in err_msg:
            raise HTTPException(status_code=401, detail="Gmail authorization token expired or invalid.")
        if "Gmail API error 403" in err_msg:
            raise HTTPException(status_code=403, detail="Gmail API permission denied or quota exceeded.")
        raise HTTPException(status_code=500, detail="Gmail statement synchronization failed.")
    except HTTPException:
        raise
    except Exception:
        raise HTTPException(status_code=500, detail="Gmail statement synchronization failed.")


