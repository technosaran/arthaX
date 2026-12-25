"""
Verification suite for ArthaX 2027 Product Evolution:
- HealthScoreEngine (7 components, completeness, delta explanation)
- WealthForecastEngine (30/60/90 cashflow, best/base/adverse wealth, non-mutating scenario simulator)
- FixedIncomeEngine (YTM, duration, accrued interest, FD maturity)
- WealthModulesEngine (Real Estate, Insurance HLV, Retirement EPF/PPF/NPS)
- CreditCardStatementAdapter & pure-Python XLSX reader + formula sanitization
- Security & calculation consistency fixes (PortfolioEngine undated/DRIP, RiskAllocationEngine sleeve detection,
  TaxEngine post-setoff 87A, extract_client_ip Render XFF precedence, StatementMetadata.account_holder_name)
"""

import io
import zipfile
from decimal import Decimal
from fastapi.testclient import TestClient
from starlette.requests import Request

from api.index import app
from calculation_engine.api.auth import create_service_delegation_token
from calculation_engine.api.rate_limit import extract_client_ip
from calculation_engine.bank_ingestion import parser_registry
from calculation_engine.bank_ingestion.credit_card_adapter import CreditCardStatementAdapter
from calculation_engine.bank_ingestion.models import StatementMetadata
from calculation_engine.modules.fixed_income_engine import FixedIncomeEngine, calculate_accrued_interest, solve_bond_ytm
from calculation_engine.modules.health_score_engine import HealthScoreEngine
from calculation_engine.modules.portfolio_engine import PortfolioEngine
from calculation_engine.modules.risk_allocation_engine import RiskAllocationEngine, _resolve_holding_sleeve
from calculation_engine.modules.tax_engine import TaxEngine
from calculation_engine.modules.wealth_forecast_engine import WealthForecastEngine
from calculation_engine.modules.wealth_modules_engine import WealthModulesEngine


def _build_minimal_xlsx(rows: list[list[str]]) -> bytes:
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w", zipfile.ZIP_DEFLATED) as zf:
        zf.writestr(
            "[Content_Types].xml",
            '<?xml version="1.0" encoding="UTF-8"?>'
            '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">'
            '<Default Extension="xml" ContentType="application/xml"/>'
            "</Types>",
        )
        zf.writestr(
            "xl/styles.xml",
            '<?xml version="1.0" encoding="UTF-8"?>'
            '<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">'
            '<cellXfs count="2">'
            '<xf numFmtId="0"/>'
            '<xf numFmtId="14"/>'
            "</cellXfs>"
            "</styleSheet>",
        )
        row_xml_parts = []
        for r_idx, row in enumerate(rows, start=1):
            cells = []
            for c_idx, val in enumerate(row):
                col_letter = chr(ord("A") + c_idx)
                ref = f"{col_letter}{r_idx}"
                if r_idx > 1 and c_idx == 0 and val.isdigit():
                    cells.append(f'<c r="{ref}" s="1"><v>{val}</v></c>')
                else:
                    escaped = val.replace("&", "&amp;").replace("<", "&lt;").replace(">", "&gt;")
                    cells.append(f'<c r="{ref}" t="inlineStr"><is><t>{escaped}</t></is></c>')
            row_xml_parts.append(f'<row r="{r_idx}">{"".join(cells)}</row>')
        zf.writestr(
            "xl/worksheets/sheet1.xml",
            '<?xml version="1.0" encoding="UTF-8"?>'
            '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">'
            f'<sheetData>{"".join(row_xml_parts)}</sheetData>'
            "</worksheet>",
        )
    return buf.getvalue()


def test_health_score_engine_deterministic_and_partial_data():
    engine = HealthScoreEngine()
    res = engine.calculate({
        "monthly_income": 150000,
        "monthly_expense": 90000,
        "monthly_emi_obligations": 20000,
        "liquid_cash": 600000,
        "total_assets": 2500000,
        "hhi_score": 1200,
        "asset_sleeves_count": 4,
        "monthly_expense_history": [88000, 91000, 90000, 92000],
        "credit_limit": 300000,
        "credit_used": 25000,
        "previous_score": 78.0,
    })
    assert res["overall_score"] is not None
    assert res["overall_score"] >= 80.0
    assert res["grade"] == "EXCELLENT"
    assert res["data_completeness_pct"] == 100.0
    assert res["score_delta"] is not None
    assert "improved" in (res["change_explanation"] or "") or "declined" in (res["change_explanation"] or "") or "unchanged" in (res["change_explanation"] or "")

    # Partial data: missing components remain MISSING rather than fabricated
    partial = engine.calculate({"monthly_income": 100000, "monthly_expense": 60000})
    assert partial["data_completeness_pct"] == 20.0
    missing = [c for c in partial["components"] if c["status"] == "MISSING"]
    assert len(missing) == 6
    assert all(c["score"] is None for c in missing)


def test_wealth_forecast_30_60_90_scenarios_and_simulator():
    engine = WealthForecastEngine()

    cf = engine.calculate({
        "mode": "cashflow_30_60_90",
        "liquid_cash": 100000,
        "expected_monthly_income": 80000,
        "recurring_monthly_expenses": 30000,
        "monthly_emi_obligations": 25000,
        "monthly_sip_obligations": 20000,
        "upcoming_bills_30d": 15000,
        "predicted_variable_monthly_spend": 15000,
    })
    assert len(cf["horizons"]) == 3
    assert cf["data_classification"]["starting_liquid_balance"] == "ACTUAL"
    assert cf["data_classification"]["expected_income"] == "ESTIMATED"
    assert cf["data_classification"]["predicted_variable_spend"] == "PREDICTED"
    assert cf["horizons"][0]["projected_cash_balance"] == 75000.0

    wf = engine.calculate({
        "mode": "wealth_forecast",
        "current_net_worth": 2000000,
        "current_investments": 1500000,
        "monthly_investment": 30000,
        "horizon_years": 15,
        "inflation_pct": 6.0,
        "current_age": 30,
        "retirement_age": 55,
        "expected_monthly_retirement_expense": 80000,
    })
    assert wf["summary"]["best_case_end_nominal"] > wf["summary"]["base_case_end_nominal"] > wf["summary"]["adverse_case_end_nominal"]
    assert wf["summary"]["base_case_end_real"] < wf["summary"]["base_case_end_nominal"]
    assert wf["retirement_estimate"] is not None

    sim = engine.calculate({
        "mode": "scenario_simulate",
        "liquid_cash": 300000,
        "invested_market_assets": 1000000,
        "total_liabilities": 500000,
        "monthly_income": 120000,
        "monthly_expense": 70000,
        "monthly_investment": 30000,
        "salary_change_pct": -10,
        "job_loss_months": 3,
        "market_shock_pct": -20,
        "loan_principal": 500000,
        "loan_interest_rate_pct": 9.0,
        "loan_remaining_months": 60,
        "loan_prepayment_amount": 100000,
    })
    assert sim["mutated_records"] is False
    assert sim["delta"]["immediate_net_worth_delta"] < 0
    assert sim["loan_prepayment_impact"]["months_saved"] > 0
    assert sim["loan_prepayment_impact"]["interest_saved"] > 0


def test_fixed_income_ytm_accrued_and_calendar():
    from datetime import date
    ytm_par = solve_bond_ytm(clean_or_dirty_price=1000.0, face_value=1000.0, coupon_rate_pct=8.0, years_to_maturity=5.0, frequency_per_year=2)
    assert ytm_par["status"] == "CONVERGED"
    assert abs(ytm_par["ytm_pct"] - 8.0) < 0.05

    ytm_disc = solve_bond_ytm(clean_or_dirty_price=920.0, face_value=1000.0, coupon_rate_pct=8.0, years_to_maturity=5.0, frequency_per_year=2)
    assert ytm_disc["ytm_pct"] > 8.0

    acc = calculate_accrued_interest(1000.0, 8.0, date(2026, 1, 1), date(2026, 4, 1), frequency_per_year=2, day_count="30_360")
    assert acc["accrued_interest"] == 20.0

    engine = FixedIncomeEngine()
    res = engine.calculate({
        "as_of_date": "2026-06-01",
        "instruments": [
            {
                "name": "NHAI 8% Bond",
                "instrument_type": "BOND",
                "quantity": 10,
                "face_value": 1000,
                "current_price": 980,
                "coupon_rate": 8.0,
                "coupon_frequency": 2,
                "last_coupon_date": "2026-03-01",
                "maturity_date": "2029-03-01",
            },
            {
                "name": "HDFC FD",
                "instrument_type": "FD",
                "quantity": 1,
                "face_value": 100000,
                "current_price": 100000,
                "coupon_rate": 7.25,
                "maturity_date": "2027-06-01",
                "reinvest_years": 2,
            },
        ],
    })
    assert res["instruments_count"] == 2
    assert res["weighted_average_ytm_pct"] is not None
    assert len(res["upcoming_calendar"]) >= 2


def test_wealth_modules_real_estate_insurance_retirement():
    engine = WealthModulesEngine()

    re_res = engine.calculate({
        "module": "real_estate",
        "loans_already_counted_in_accounts": True,
        "properties": [{
            "name": "Apartment A",
            "purchase_cost": 8000000,
            "current_valuation": 10000000,
            "outstanding_loan": 3000000,
            "monthly_rental_income": 30000,
            "monthly_maintenance_expense": 5000,
            "years_held": 4,
        }],
    })
    assert re_res["net_real_estate_equity"] == 7000000.0
    assert re_res["net_worth_additional_liability"] == 0.0  # Double-counting prevented

    ins_res = engine.calculate({
        "module": "insurance",
        "as_of_date": "2026-06-01",
        "annual_income": 1800000,
        "total_liabilities": 2000000,
        "dependents_count": 2,
        "policies": [
            {"policy_name": "Term Plan", "policy_type": "TERM", "coverage_amount": 10000000, "annual_premium": 18000, "renewal_date": "2026-06-20"},
            {"policy_name": "Health Shield", "policy_type": "HEALTH", "coverage_amount": 500000, "annual_premium": 15000, "nominee_name": "Spouse"},
        ],
    })
    assert len(ins_res["upcoming_renewals_60d"]) == 1
    assert "Term Plan" in ins_res["policies_missing_nominee"]
    assert ins_res["health_coverage_gap"] > 0

    ret_res = engine.calculate({
        "module": "retirement",
        "current_age": 32,
        "retirement_age": 58,
        "life_expectancy": 85,
        "epf_balance": 800000,
        "ppf_balance": 400000,
        "nps_balance": 300000,
        "monthly_epf_contribution": 15000,
        "monthly_ppf_contribution": 5000,
        "monthly_nps_contribution": 10000,
        "expected_monthly_retirement_expense": 75000,
    })
    assert ret_res["projected_total_corpus_at_retirement"] > 0
    assert len(ret_res["drawdown_schedule"]) == 27


def test_xlsx_statement_ingestion_and_credit_card_adapter():
    # 1. XLSX workbook with serial date (46023 = 2026-01-01) and CSV formula injection string
    xlsx_bytes = _build_minimal_xlsx([
        ["HDFC Bank Statement", "", "", "", ""],
        ["Opening Balance: 10000.00", "", "", "", ""],
        ["Date", "Narration", "Debit", "Credit", "Balance"],
        ["46023", "=CMD|calc", "1000.00", "", "9000.00"],
        ["46024", "Salary Credit", "", "5000.00", "14000.00"],
    ])
    parsed = parser_registry.parse_statement(xlsx_bytes, "hdfc_jan2026.xlsx")
    assert parsed.success is True
    assert len(parsed.transactions) == 2
    assert not parsed.transactions[0].original_narration.startswith("=")  # formula injection stripped/sanitized
    assert "CMD|calc" in parsed.transactions[0].original_narration

    # 2. Credit Card CSV adapter with TAD/MAD liability equation
    cc_csv = (
        "HDFC Credit Card Statement\n"
        "Previous Balance: 5000.00\n"
        "Total Amount Due: 8500.00\n"
        "Minimum Amount Due: 425.00\n"
        "Payment Due Date: 2026-02-15\n"
        "Date,Description,Amount,Type\n"
        "2026-01-05,Amazon India,4500.00,DR\n"
        "2026-01-10,Bill Payment Thank You,1000.00,CR\n"
    ).encode("utf-8")
    cc_adapter = CreditCardStatementAdapter()
    assert cc_adapter.can_parse(cc_csv, "hdfc_credit_card.csv") is True
    cc_res = cc_adapter.parse(cc_csv, "hdfc_credit_card.csv")
    assert cc_res.success is True
    assert cc_res.metadata.account_type == "CREDIT_CARD"
    assert cc_res.validation.calculated_closing_balance == Decimal("8500.00")
    assert cc_res.raw_metadata["minimum_amount_due"] == "425.00"


def test_calculation_and_security_consistency_fixes(monkeypatch):
    # 1. PortfolioEngine flags undated trades and includes DRIP in buy_types
    pe = PortfolioEngine()
    p_res = pe.calculate({
        "holdings": [{"symbol": "INFY", "quantity": 10, "avg_buy_price": 1500, "current_price": 1600}],
        "transactions": [
            {"type": "DRIP", "symbol": "INFY", "quantity": 2, "price": 1500, "transaction_date": "2025-01-10"},
            {"type": "BUY", "symbol": "INFY", "quantity": 5, "price": 1550},  # undated!
        ],
    })
    assert p_res["undated_transactions_count"] == 1
    assert p_res["realized_pnl_incomplete"] is True
    assert p_res["review_required"] is True

    # 2. RiskAllocationEngine classifies debt MF and gold ETF accurately
    assert _resolve_holding_sleeve({"asset_class": "mutual_fund", "fund_category": "Short Duration Debt"}) == "debt_bonds"
    assert _resolve_holding_sleeve({"asset_class": "etf", "name": "Nippon India Gold BeES"}) == "bullion"
    assert _resolve_holding_sleeve({"asset_class": "mutual_fund", "category": "Liquid Fund"}) == "cash"

    # 3. TaxEngine uses post-setoff LTCG in 87A special_rate_income check
    te = TaxEngine()
    t_res = te.calculate({
        "assessment_year": "2027-2028",
        "gross_salary": 1200000,
        "transactions": [
            {"asset_class": "equity", "symbol": "A", "type": "BUY", "quantity": 10, "price": 1000, "date": "2023-01-01"},
            {"asset_class": "equity", "symbol": "A", "type": "SELL", "quantity": 10, "price": 3000, "date": "2026-06-01"},
            {"asset_class": "equity", "symbol": "B", "type": "BUY", "quantity": 10, "price": 3000, "date": "2023-01-01"},
            {"asset_class": "equity", "symbol": "B", "type": "SELL", "quantity": 10, "price": 1000, "date": "2026-06-05"},
        ],
    })
    # +20000 LTCG offset by -20000 LTCL -> net 0 LTCG, 87A rebate remains intact on normal tax
    assert t_res["regimeComparison"]["newRegime"]["taxAfterRebate"] == 0.0

    # 4. StatementMetadata has account_holder_name attribute
    meta = StatementMetadata(
        bank_name="HDFC",
        statement_period_start="2026-01-01",
        statement_period_end="2026-01-31",
        opening_balance=Decimal("1000.00"),
        closing_balance=Decimal("1000.00"),
        account_holder_name="Aarav Sharma",
    )
    assert meta.account_holder_name == "Aarav Sharma"

    # 5. Render extract_client_ip prefers XFF public hop over spoofed x-real-ip
    monkeypatch.setenv("RENDER", "true")
    scope = {
        "type": "http",
        "headers": [
            (b"x-real-ip", b"198.51.100.99"),
            (b"x-forwarded-for", b"203.0.113.45, 10.0.1.5"),
        ],
    }
    req = Request(scope)
    assert extract_client_ip(req) == "203.0.113.45"


def test_new_fastapi_calculation_endpoints(monkeypatch):
    monkeypatch.setenv("INTERNAL_SERVICE_KEY", "test-internal-key-evolution-2027")
    monkeypatch.setenv("SERVICE_DELEGATION_SECRET", "test-delegation-secret-evolution-2027")

    def _make_headers():
        return {
            "X-Internal-Service-Key": "test-internal-key-evolution-2027",
            "X-Service-Delegation-Token": create_service_delegation_token("user-evo-1"),
            "X-User-Id": "user-evo-1",
        }

    client = TestClient(app)

    r_health = client.get("/api/calculations/health")
    assert r_health.status_code == 200
    assert r_health.json()["checks"]["module_count"] == 16

    r_hs = client.post(
        "/api/calculations/health-score",
        json={"monthly_income": 100000, "monthly_expense": 50000, "liquid_cash": 400000},
        headers=_make_headers(),
    )
    assert r_hs.status_code == 200
    assert r_hs.json()["data"]["overall_score"] > 0

    r_cf = client.post(
        "/api/calculations/forecast/cashflow",
        json={"liquid_cash": 200000, "expected_monthly_income": 90000, "predicted_variable_monthly_spend": 40000},
        headers=_make_headers(),
    )
    assert r_cf.status_code == 200
    assert len(r_cf.json()["data"]["horizons"]) == 3

    r_sim = client.post(
        "/api/calculations/scenario-simulate",
        json={"liquid_cash": 200000, "invested_market_assets": 500000, "market_shock_pct": -20},
        headers=_make_headers(),
    )
    assert r_sim.status_code == 200
    assert r_sim.json()["data"]["mutated_records"] is False

    r_fi = client.post(
        "/api/calculations/fixed-income",
        json={"instruments": [{"name": "GOI 2030", "quantity": 1, "face_value": 1000, "current_price": 1000, "coupon_rate": 7.1, "years_to_maturity": 4}]},
        headers=_make_headers(),
    )
    assert r_fi.status_code == 200
    assert r_fi.json()["data"]["instruments_count"] == 1

    r_wm = client.post(
        "/api/calculations/wealth-modules",
        json={"module": "retirement", "current_age": 30, "retirement_age": 60, "epf_balance": 500000},
        headers=_make_headers(),
    )
    assert r_wm.status_code == 200
    assert r_wm.json()["data"]["years_to_retirement"] == 30


def test_upstox_angel_one_and_xlsx_investment_ingestion():
    from calculation_engine.investment_ingestion import investment_parser_registry
    from calculation_engine.investment_ingestion.models import StatementSource

    upstox_csv = (
        "Company Name,ISIN,Net Qty,Avg Price,LTP\n"
        "TCS,INE467B01029,10,3500.00,3900.00\n"
    ).encode("utf-8")
    up_res = investment_parser_registry.parse_statement(upstox_csv, "upstox_holdings.csv")
    assert up_res.parsing_success is True
    assert up_res.source_type == StatementSource.UPSTOX_CSV
    assert up_res.holdings[0].name == "TCS"
    assert up_res.holdings[0].broker_or_rta == "UPSTOX"

    angel_xlsx = _build_minimal_xlsx([
        ["Scrip Name", "ISIN", "DP Qty", "Buy Avg", "CMP"],
        ["INFY", "INE009A01021", "20", "1400.00", "1650.00"],
    ])
    an_res = investment_parser_registry.parse_statement(angel_xlsx, "angel_one_portfolio.xlsx")
    assert an_res.parsing_success is True
    assert an_res.source_type == StatementSource.ANGEL_ONE_CSV
    assert an_res.holdings[0].name == "INFY"
    assert an_res.holdings[0].broker_or_rta == "ANGEL_ONE"
