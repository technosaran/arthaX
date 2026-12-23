"""
Financial Calculation Engine - Base Calculator
Abstract base class providing timing, deterministic execution, and audit trail hooks.
"""

from abc import ABC, abstractmethod
import logging
import os
import time
import uuid
from datetime import datetime, timezone
from typing import Any, Dict, Optional
from pydantic import BaseModel

_CALC_LOG = logging.getLogger("arthax.calculator")


class CalculationMetadata(BaseModel):
    calculation_id: str
    calculation_type: str
    version: str
    contract_version: str = "2.0.0"
    formula_version: str
    input_schema_version: str = "1.0.0"
    output_schema_version: str = "1.0.0"
    authoritative_engine: str = "python_afce"
    execution_time_ms: float
    timestamp: str
    valuation_date: Optional[str] = None
    market_data_timestamp: Optional[str] = None
    status: str
    user_id: Optional[str] = None
    audit_durability: Optional[Dict[str, Any]] = None
    explanation: Optional[Dict[str, Any]] = None


class BaseCalculator(ABC):
    """
    Abstract base calculator ensuring deterministic execution,
    precise execution timing, and structured audit logs.
    """
    CALCULATION_TYPE = "GENERIC"
    ENGINE_VERSION = "1.0.0"
    FORMULA_VERSION = "1.0.0"
    CONTRACT_VERSION = "2.0.0"
    INPUT_SCHEMA_VERSION = "1.0.0"
    OUTPUT_SCHEMA_VERSION = "1.0.0"

    def execute(self, inputs: Any, user_id: Optional[str] = None, context: Optional[Dict[str, Any]] = None) -> Dict[str, Any]:
        """
        Executes the financial calculation with timing, validation, and audit recording.
        """
        calc_id = str(uuid.uuid4())
        start_time = time.perf_counter()
        status = "SUCCESS"
        error_msg = None

        audit_durability: Optional[Dict[str, Any]] = None
        try:
            result = self.calculate(inputs, context=context)
        except Exception as e:
            status = "FAILED"
            error_msg = str(e)
            raise e
        finally:
            elapsed_ms = round((time.perf_counter() - start_time) * 1000.0, 3)
            # Record audit event without ever masking the underlying financial calculation exception
            try:
                from ..audit.calculation_logger import record_calculation_audit
                use_async_audit = (
                    not os.getenv("PYTEST_CURRENT_TEST")
                    and not os.getenv("VERCEL")
                    and not os.getenv("VERCEL_ENV")
                    and os.getenv("ARTHAX_AUDIT_SYNC") != "1"
                )
                audit_rec = record_calculation_audit(
                    calculation_id=calc_id,
                    calculation_type=self.CALCULATION_TYPE,
                    user_id=user_id or "anonymous",
                    version=self.ENGINE_VERSION,
                    execution_time_ms=elapsed_ms,
                    status=status,
                    error=error_msg,
                    result_summary=self.summarize_result(result) if status == "SUCCESS" else None,
                    persist_async=use_async_audit,
                )
                audit_durability = {
                    "persisted": bool(audit_rec.get("persisted")),
                    "durably_preserved": bool(audit_rec.get("durably_preserved")),
                    "serverless_durable": bool(audit_rec.get("serverless_durable")),
                    "persistence_tier": audit_rec.get("persistence_tier"),
                }
            except Exception as audit_exc:
                _CALC_LOG.critical(
                    "Calculation audit hook failed for calculation_id=%s type=%s: %s",
                    calc_id,
                    self.CALCULATION_TYPE,
                    audit_exc,
                )
                audit_durability = {
                    "persisted": False,
                    "durably_preserved": False,
                    "serverless_durable": False,
                    "persistence_tier": "audit_hook_failed",
                    "error": str(audit_exc),
                }

        val_date = None
        market_ts = None
        if isinstance(inputs, dict):
            raw_vd = inputs.get("valuation_date")
            if raw_vd is not None and str(raw_vd).strip():
                val_date = str(raw_vd).strip()
            raw_md = inputs.get("market_data")
            raw_mts = (
                inputs.get("market_data_timestamp")
                or inputs.get("quote_timestamp")
                or (raw_md.get("timestamp") if isinstance(raw_md, dict) else None)
            )
            if raw_mts is not None and str(raw_mts).strip():
                market_ts = str(raw_mts).strip()

        if market_ts is None and isinstance(result, dict):
            res_mts = result.get("market_data_timestamp")
            if not res_mts and isinstance(result.get("valuation_metadata"), dict):
                vm = result["valuation_metadata"]
                fx_v = vm.get("fx_valuation")
                res_mts = vm.get("market_data_timestamp") or (fx_v.get("timestamp") if isinstance(fx_v, dict) else None)
            if res_mts is not None and str(res_mts).strip():
                market_ts = str(res_mts).strip()

        calc_ts = datetime.now(timezone.utc).isoformat()
        metadata = CalculationMetadata(
            calculation_id=calc_id,
            calculation_type=self.CALCULATION_TYPE,
            version=self.ENGINE_VERSION,
            contract_version=self.CONTRACT_VERSION,
            formula_version=self.FORMULA_VERSION,
            input_schema_version=self.INPUT_SCHEMA_VERSION,
            output_schema_version=self.OUTPUT_SCHEMA_VERSION,
            authoritative_engine="python_afce",
            execution_time_ms=elapsed_ms,
            timestamp=calc_ts,
            valuation_date=val_date,
            market_data_timestamp=market_ts,
            status=status,
            user_id=user_id,
            audit_durability=audit_durability,
            explanation=self.build_explanation(inputs, result, calc_ts),
        )

        return {
            "data": result,
            "metadata": metadata.model_dump(),
        }

    @abstractmethod
    def calculate(self, inputs: Any, context: Optional[Dict[str, Any]] = None) -> Any:
        """Core mathematical calculation logic. Must be deterministic and pure."""

    def build_explanation(self, inputs: Any, result: Any, calculated_at: str) -> Dict[str, Any]:
        """Builds a structured, non-PII explanation block for financial auditability."""
        source_counts: Dict[str, int] = {}
        if isinstance(inputs, dict):
            for key, val in inputs.items():
                if isinstance(val, list):
                    source_counts[str(key)] = len(val)

        completeness = "COMPLETE"
        recon_status = "VERIFIED"
        if isinstance(result, dict):
            vm = result.get("valuation_metadata")
            if isinstance(vm, dict) and (vm.get("unpriced_holdings_count") or vm.get("unavailable_holdings_count")):
                completeness = "INCOMPLETE_VALUATION"
            if result.get("cost_basis_status") == "INCOMPLETE_COST_BASIS" or result.get("unmatched_sell_lots"):
                completeness = "INCOMPLETE_COST_BASIS"
                recon_status = "REVIEW_REQUIRED"
            elif result.get("review_required_realized_trades") or result.get("review_required_opportunities"):
                completeness = "REVIEW_REQUIRED"
                recon_status = "REVIEW_REQUIRED"

        return {
            "formula_version": self.FORMULA_VERSION,
            "rounding_methodology": "ROUND_HALF_UP",
            "calculated_at": calculated_at,
            "data_completeness_status": completeness,
            "reconciliation_status": recon_status,
            "source_counts": source_counts,
        }

    def summarize_result(self, result: Any) -> Dict[str, Any]:
        """Summarizes high-level totals without sensitive PII for audit logging."""
        if isinstance(result, dict):
            # Extract common financial summary keys
            keys = [
                "total_expense", "total_net_expense", "total_income", "net_worth", "net_savings",
                "total_invested", "current_value", "total_current_value", "current_valuation",
                "unrealized_pnl", "total_unrealized_pnl", "total_pnl", "total_budget",
                "total_budgeted", "discrepancies_count", "reconciliation_status",
                "calculated_net_worth", "cagr", "xirr", "cagr_percent", "xirr_percent"
            ]
            return {k: str(result[k]) for k in keys if k in result}
        return {}
