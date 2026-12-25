"""
Cross-Engine Golden Corpus & Hypothesis Property-Based Parity Tests (Python).
Mirrors tests/crossEngineGoldenParity.test.ts against the exact same shared
golden corpus JSON so TS and Python engines never silently diverge.
"""

import json
from decimal import Decimal
from pathlib import Path

from hypothesis import given, settings, strategies as st

from calculation_engine.core.precision import quantize_currency, to_decimal
from calculation_engine.modules.fixed_income_engine import calculate_fd_maturity
from calculation_engine.modules.networth_engine import NetWorthEngine
from calculation_engine.modules.tax_engine import TaxEngine


CORPUS_PATH = Path(__file__).resolve().parents[3] / "tests" / "fixtures" / "cross_engine_golden_corpus.json"
CORPUS = json.loads(CORPUS_PATH.read_text(encoding="utf-8"))


def _compare_regimes_from_dict(engine: TaxEngine, inp: dict) -> dict:
    return engine.compare_regimes(
        gross_income=to_decimal(inp.get("gross_income", 0)),
        deductions_80c=to_decimal(inp.get("deductions_80c", 0)),
        deductions_80d=to_decimal(inp.get("deductions_80d", 0)),
        nps_80ccd_1b=to_decimal(inp.get("nps_80ccd_1b", 0)),
        nps_80ccd_2=to_decimal(inp.get("nps_80ccd_2", 0)),
        home_loan_interest_24b=to_decimal(inp.get("home_loan_interest_24b", 0)),
        hra_exemption=to_decimal(inp.get("hra_exemption", 0)),
        other_deductions=to_decimal(inp.get("other_deductions", 0)),
        assessment_year=inp.get("assessment_year"),
    )


def test_python_matches_shared_rounding_golden_vectors():
    for v in CORPUS["rounding_half_up"]:
        got = float(quantize_currency(to_decimal(v["input"])))
        assert got == v["expected"]


def test_python_matches_shared_tax_regime_golden_vectors():
    engine = TaxEngine()
    for tc in CORPUS["tax_regimes"]:
        res = _compare_regimes_from_dict(engine, tc["inputs"])
        exp = tc["expected"]
        if "new_taxable_income" in exp:
            assert res["newRegime"]["taxableIncome"] == exp["new_taxable_income"], tc["name"]
        if "new_total_tax" in exp:
            assert res["newRegime"]["totalTax"] == exp["new_total_tax"], tc["name"]
        if "old_taxable_income" in exp:
            assert res["oldRegime"]["taxableIncome"] == exp["old_taxable_income"], tc["name"]
        if "recommended_regime" in exp:
            assert res["recommendedRegime"] == exp["recommended_regime"], tc["name"]


def test_python_matches_shared_fd_golden_vectors():
    for fd in CORPUS["fixed_income_fd"]:
        res = calculate_fd_maturity(
            principal=fd["principal"],
            annual_rate_pct=fd["rate_pct"],
            tenure_days=fd["tenure_days"],
            compounding_frequency=fd["compounding_per_year"],
            payout_method=fd["payout_method"],
        )
        assert res["maturity_value"] == fd["expected_maturity"], fd["name"]
        assert res["interest_earned"] == fd["expected_interest"], fd["name"]
        if "expected_total_payout" in fd:
            assert res["total_payout_received"] == fd["expected_total_payout"], fd["name"]


def test_python_matches_shared_net_worth_golden_vectors():
    engine = NetWorthEngine()
    for nw in CORPUS["net_worth"]:
        res = engine.calculate(nw["inputs"])
        exp = nw["expected"]
        assert float(to_decimal(res["total_assets"])) == exp["total_assets"], nw["name"]
        assert float(to_decimal(res["total_liabilities"])) == exp["total_liabilities"], nw["name"]
        assert float(to_decimal(res["net_worth"])) == exp["net_worth"], nw["name"]
        if "currency_policy" in exp:
            assert res["currency_policy"] == exp["currency_policy"], nw["name"]
        if "net_worth_inr_only" in exp:
            assert float(to_decimal(res["net_worth_inr_only"])) == exp["net_worth_inr_only"], nw["name"]
        if "net_worth_consolidated_inr" in exp:
            assert float(to_decimal(res["net_worth_consolidated_inr"])) == exp["net_worth_consolidated_inr"], nw["name"]
        if "calculation_status" in exp:
            assert res["calculation_status"] == exp["calculation_status"], nw["name"]


@settings(max_examples=75, deadline=None)
@given(val=st.decimals(min_value="-10000000", max_value="10000000", allow_nan=False, allow_infinity=False))
def test_property_rounding_antisymmetry(val: Decimal):
    assert quantize_currency(val) + quantize_currency(-val) == Decimal("0.00")


@settings(max_examples=50, deadline=None)
@given(
    g1=st.integers(min_value=0, max_value=4_000_000),
    delta=st.integers(min_value=1, max_value=1_000_000),
)
def test_property_tax_regime_monotonicity(g1: int, delta: int):
    engine = TaxEngine()
    r1 = _compare_regimes_from_dict(engine, {"gross_income": g1, "assessment_year": "2027-2028"})
    r2 = _compare_regimes_from_dict(engine, {"gross_income": g1 + delta, "assessment_year": "2027-2028"})
    assert r2["newRegime"]["totalTax"] >= r1["newRegime"]["totalTax"]
    assert r2["oldRegime"]["totalTax"] >= r1["oldRegime"]["totalTax"]


@settings(max_examples=50, deadline=None)
@given(
    principal=st.integers(min_value=1000, max_value=5_000_000),
    rate_bp=st.integers(min_value=100, max_value=1500),
    days=st.integers(min_value=30, max_value=1825),
)
def test_property_fd_cumulative_dominates_non_cumulative(principal: int, rate_bp: int, days: int):
    rate_pct = rate_bp / 100.0
    cum = calculate_fd_maturity(principal, rate_pct, days, 4, payout_method="CUMULATIVE")
    non_cum = calculate_fd_maturity(principal, rate_pct, days, 4, payout_method="MONTHLY_PAYOUT")
    assert cum["maturity_value"] >= non_cum["maturity_value"]


def test_base_calculator_execute_emits_structured_explanation_metadata():
    engine = NetWorthEngine()
    res = engine.execute(CORPUS["net_worth"][0]["inputs"], user_id="u-explain-1")
    expl = res["metadata"]["explanation"]
    assert expl["formula_version"] == engine.FORMULA_VERSION
    assert expl["rounding_methodology"] == "ROUND_HALF_UP"
    assert expl["data_completeness_status"] == "COMPLETE"
    assert expl["reconciliation_status"] == "VERIFIED"
    assert expl["source_counts"]["accounts"] == 3
    assert expl["source_counts"]["stocks"] == 1
    assert expl["source_counts"]["mutual_funds"] == 1
    assert expl["source_counts"]["bullion"] == 1
