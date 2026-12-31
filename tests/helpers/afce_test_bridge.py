"""
Fast persistent ASGI/module runner for Vitest integration and parity tests.
Reads one JSON request per line from stdin and outputs one JSON response per line.
Runs against canonical Python AFCE (api.index:app) with INTERNAL_SERVICE_KEY test auth.
"""

import json
import os
import sys
from pathlib import Path

ROOT = str(Path(__file__).resolve().parents[2])
if ROOT not in sys.path:
    sys.path.insert(0, ROOT)

os.environ.setdefault("ARTHAX_ENV", "test")
os.environ.setdefault("NODE_ENV", "test")
os.environ.setdefault("ARTHAX_DISABLE_DOTENV", "1")
os.environ.setdefault("INTERNAL_SERVICE_KEY", "vitest-afce-bridge-internal-key-202612")
os.environ.setdefault("SERVICE_DELEGATION_SECRET", "vitest-afce-bridge-delegation-secret-202612")

from fastapi.testclient import TestClient  # noqa: E402
from api.index import app  # noqa: E402
from calculation_engine.api.auth import create_service_delegation_token  # noqa: E402
from calculation_engine.modules.fixed_income_engine import (  # noqa: E402
    calculate_accrued_interest,
    calculate_fd_maturity,
    calculate_fd_premature_withdrawal,
    compounding_periods_per_year,
    solve_bond_ytm,
)
from calculation_engine.modules.tax_engine import TaxEngine  # noqa: E402
from calculation_engine.core.validators import parse_iso_date  # noqa: E402
from calculation_engine.modules.forex_engine import (  # noqa: E402
    calculate_forex_realized_pnl,
    convert_forex_amount,
    evaluate_forex_portfolio,
    get_forex_pip_size,
    normalize_forex_pair,
    resolve_combined_forex_realized_pnl,
    resolve_rate_to_inr,
)
from calculation_engine.modules.portfolio_engine import (  # noqa: E402
    analyze_mutual_fund_overlap,
    compare_portfolio_against_benchmark,
)
from calculation_engine.modules.fno_engine import (  # noqa: E402
    analyze_strategy,
    calculate_icai_fno_turnover,
    calculate_next_exit_execution_metrics,
    calculate_option_greeks,
    calculate_zerodha_charges,
    evaluate_fno_portfolio,
    normal_cdf,
    reconcile_position_executions,
    resolve_contract_or_estimated_fno_charges,
    resolve_fno_stt_schedule,
    solve_implied_volatility,
)

client = TestClient(app)


def handle_req(req: dict) -> dict:
    req_id = req.get("id")
    kind = req.get("kind") or "asgi"
    try:
        if kind == "asgi":
            method = str(req.get("method") or "POST").upper()
            path = str(req.get("path") or "/api/py/calculations/health")
            body = req.get("body")
            uid = str(req.get("userId") or "11111111-1111-4111-8111-111111111111")
            headers = {
                "X-Internal-Service-Key": os.environ["INTERNAL_SERVICE_KEY"],
                "X-Service-Delegation-Token": create_service_delegation_token(uid),
                "X-User-Id": uid,
            }
            if method == "GET":
                resp = client.get(path, headers=headers)
            else:
                resp = client.post(path, json=body or {}, headers=headers)
            return {
                "id": req_id,
                "ok": 200 <= resp.status_code < 300,
                "status": resp.status_code,
                "data": resp.json(),
            }

        fn = str(req.get("fn") or "")
        args = req.get("args") or {}
        if fn == "fd_maturity":
            out = calculate_fd_maturity(**args)
        elif fn == "fd_premature":
            out = calculate_fd_premature_withdrawal(**args)
        elif fn == "compounding_periods_per_year":
            out = compounding_periods_per_year(args.get("freq"))
        elif fn == "bond_accrued":
            from datetime import date as _dt
            b_args = dict(args)
            for dk in ("last_coupon_date", "settlement_date"):
                if isinstance(b_args.get(dk), str):
                    b_args[dk] = _dt.fromisoformat(b_args[dk][:10])
            out = calculate_accrued_interest(**b_args)
        elif fn == "bond_ytm":
            out = solve_bond_ytm(**args)
        elif fn == "forex_normalize":
            out = normalize_forex_pair(args.get("pair", ""))
        elif fn == "forex_pip_size":
            out = get_forex_pip_size(args.get("quote_currency", ""))
        elif fn == "forex_rate_to_inr":
            out = resolve_rate_to_inr(args.get("currency", ""), args.get("quotes") or {})
        elif fn == "forex_convert":
            out = convert_forex_amount(**args)
        elif fn == "forex_realized_pnl":
            out = calculate_forex_realized_pnl(args)
        elif fn == "forex_combined_realized_pnl":
            out = resolve_combined_forex_realized_pnl(args)
        elif fn == "forex_evaluate":
            out = evaluate_forex_portfolio(args.get("positions") or [], args.get("quotes") or {})
        elif fn == "mf_overlap":
            out = analyze_mutual_fund_overlap(args.get("funds") or [])
        elif fn == "benchmark_compare":
            out = compare_portfolio_against_benchmark(**args)
        elif fn == "fno_charges":
            out = {
                k: (str(v) if hasattr(v, "quantize") else v)
                for k, v in calculate_zerodha_charges(**args).items()
            }
        elif fn == "fno_contract_charges":
            out = {
                k: (str(v) if hasattr(v, "quantize") else v)
                for k, v in resolve_contract_or_estimated_fno_charges(**args).items()
            }
        elif fn == "fno_greeks":
            out = calculate_option_greeks(**args)
        elif fn == "fno_iv":
            out = solve_implied_volatility(**args)
        elif fn == "fno_strategy":
            out = analyze_strategy(**args)
        elif fn == "fno_icai":
            out = calculate_icai_fno_turnover(args.get("trades") or [])
        elif fn == "fno_reconcile":
            out = reconcile_position_executions(**args)
        elif fn == "fno_next_exit":
            out = calculate_next_exit_execution_metrics(**args)
        elif fn == "fno_stt_schedule":
            out = resolve_fno_stt_schedule(args.get("trade_date"))
        elif fn == "fno_normal_cdf":
            out = normal_cdf(float(args.get("x", 0.0)))
        elif fn == "fno_evaluate":
            out = evaluate_fno_portfolio(**args)
        elif fn == "tax_surcharge":
            out = TaxEngine().calculate_surcharge_with_marginal_relief(**args)
        elif fn == "tax_advance":
            out = TaxEngine().calculate_advance_tax_schedule(**args)
        elif fn == "tax_gain_harvesting":
            t_args = dict(args)
            if isinstance(t_args.get("eval_date"), str):
                t_args["eval_date"] = parse_iso_date(t_args["eval_date"])
            out = TaxEngine().analyze_tax_gain_harvesting(**t_args)
        elif fn == "tax_breakeven":
            out = TaxEngine().solve_regime_breakeven_deductions(**args)
        else:
            return {"id": req_id, "ok": False, "status": 400, "error": f"Unknown fn: {fn}"}

        return {"id": req_id, "ok": True, "status": 200, "data": out}
    except Exception as exc:
        return {"id": req_id, "ok": False, "status": 500, "error": str(exc)}


def main():
    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        req = json.loads(line)
        res = handle_req(req)
        sys.stdout.write(json.dumps(res, default=str) + "\n")
        sys.stdout.flush()


if __name__ == "__main__":
    main()
