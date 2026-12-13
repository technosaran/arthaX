"""
Unit Tests: Goal Planning Engine
Tests category-aware inflation adjustment, exact & step-up SIP solvers,
GBM Monte Carlo (NumPy + pure-Python fallback), glide-path allocation,
and multi-goal priority/urgency surplus allocation.
"""

import pytest
from calculation_engine.modules.goal_engine import (
    GoalPlanningEngine,
    allocate_multi_goal_surplus,
    recommend_glide_path,
    resolve_category_inflation_pct,
    run_monte_carlo_gbm,
    simulate_deterministic_corpus,
)


@pytest.fixture
def engine():
    return GoalPlanningEngine()


def test_engine_metadata_and_execute_wrapper(engine):
    assert engine.CALCULATION_TYPE == "GOAL_PLANNING"
    assert engine.ENGINE_VERSION == "1.0.0"

    wrapped = engine.execute({
        "category": "Emergency Fund",
        "target_amount": 300000,
        "current_amount": 100000,
        "months_remaining": 24,
        "expected_return_pct": 7.0,
        "random_seed": 42,
    })
    assert wrapped["metadata"]["calculation_type"] == "GOAL_PLANNING"
    assert wrapped["metadata"]["version"] == "1.0.0"
    assert wrapped["metadata"]["status"] == "SUCCESS"
    assert wrapped["data"]["inflation_rate_pct"] == 6.0


@pytest.mark.parametrize(
    "category,expected_pct",
    [
        ("Education", 9.0),
        ("Child Education", 9.0),
        ("Health & Medical", 8.0),
        ("Vacation & Travel", 7.0),
        ("Home & Real Estate", 7.0),
        ("Emergency Fund", 6.0),
        ("Gadgets & Tech", 6.0),
        (None, 6.0),
    ],
)
def test_category_aware_inflation_defaults_and_override(engine, category, expected_pct):
    assert resolve_category_inflation_pct(category) == expected_pct
    assert resolve_category_inflation_pct(category, explicit_inflation_pct=0) == 0.0
    assert resolve_category_inflation_pct(category, explicit_inflation_pct=11.5) == 11.5

    res = engine.calculate({
        "category": category,
        "target_amount": 1000000,
        "current_amount": 0,
        "months_remaining": 60,  # 5 years
        "expected_return_pct": 12.0,
        "random_seed": 7,
    })
    expected_adj = round(1000000 * ((1 + expected_pct / 100.0) ** 5), 2)
    assert res["inflation_rate_pct"] == expected_pct
    assert res["inflation_adjusted_target"] == pytest.approx(expected_adj, abs=0.01)


def test_exact_fixed_and_step_up_sip_solvers_and_funding_statuses(engine):
    # 10 years (120 months), 12% expected return, 10% annual step-up
    res = engine.calculate({
        "category": "Education",
        "target_amount": 1000000,
        "current_amount": 100000,
        "months_remaining": 120,
        "expected_return_pct": 12.0,
        "annual_step_up_pct": 10.0,
        "random_seed": 42,
    })

    adj_target = res["inflation_adjusted_target"]
    fixed_sip = res["required_monthly_sip"]
    stepup_sip = res["required_step_up_initial_sip"]

    assert fixed_sip > 0
    assert 0 < stepup_sip < fixed_sip

    # Verify fixed SIP reaches inflation_adjusted_target within ~1 paisa/month compounding tolerance
    fv_fixed = simulate_deterministic_corpus(100000, fixed_sip, 120, 12.0, 0.0)
    assert abs(fv_fixed - adj_target) < 5.0

    # Verify step-up SIP reaches inflation_adjusted_target within 1-paisa SIP precision
    fv_stepup = simulate_deterministic_corpus(100000, stepup_sip, 120, 12.0, 10.0)
    fv_stepup_minus_1p = simulate_deterministic_corpus(100000, stepup_sip - 0.01, 120, 12.0, 10.0)
    fv_stepup_plus_1p = simulate_deterministic_corpus(100000, stepup_sip + 0.01, 120, 12.0, 10.0)
    assert fv_stepup_minus_1p <= adj_target <= fv_stepup_plus_1p or abs(fv_stepup - adj_target) < 5.0

    # Zero step-up matches fixed SIP to the exact paisa
    res_no_step = engine.calculate({
        "category": "Education",
        "target_amount": 1000000,
        "current_amount": 100000,
        "months_remaining": 120,
        "expected_return_pct": 12.0,
        "annual_step_up_pct": 0.0,
        "planned_monthly_sip": fixed_sip,
        "random_seed": 42,
    })
    assert res_no_step["required_step_up_initial_sip"] == res_no_step["required_monthly_sip"]
    assert res_no_step["funding_status"] == "ON_TRACK"
    assert res_no_step["funding_gap"] <= 5.0

    # SLIGHT_GAP (85% of required SIP) & AT_RISK (40% of required SIP)
    res_slight = engine.calculate({
        "category": "Education",
        "target_amount": 1000000,
        "current_amount": 0,
        "months_remaining": 60,
        "expected_return_pct": 12.0,
        "planned_monthly_sip": round(res_no_step["required_monthly_sip"] * 0.85, 2),
        "random_seed": 42,
    })
    # Compute exact 85% of that specific goal's required SIP
    req_60 = res_slight["required_monthly_sip"]
    res_slight = engine.calculate({
        "category": "Education",
        "target_amount": 1000000,
        "current_amount": 0,
        "months_remaining": 60,
        "expected_return_pct": 12.0,
        "planned_monthly_sip": round(req_60 * 0.85, 2),
        "random_seed": 42,
    })
    assert res_slight["funding_status"] == "SLIGHT_GAP"

    res_risk = engine.calculate({
        "category": "Education",
        "target_amount": 1000000,
        "current_amount": 0,
        "months_remaining": 60,
        "expected_return_pct": 12.0,
        "planned_monthly_sip": round(req_60 * 0.40, 2),
        "random_seed": 42,
    })
    assert res_risk["funding_status"] == "AT_RISK"

    # FUNDED when current_amount already covers target
    res_funded = engine.calculate({
        "category": "Emergency Fund",
        "target_amount": 500000,
        "current_amount": 600000,
        "months_remaining": 12,
        "expected_return_pct": 6.0,
        "random_seed": 42,
    })
    assert res_funded["funding_status"] == "FUNDED"
    assert res_funded["required_monthly_sip"] == 0.0
    assert res_funded["funding_gap"] == 0.0


def test_monte_carlo_gbm_reproducibility_and_80pct_topup(engine):
    np = pytest.importorskip("numpy")
    np.random.seed(999)
    expected_next = np.random.random()
    np.random.seed(999)

    base_inputs = {
        "category": "Home & Real Estate",
        "target_amount": 2000000,
        "current_amount": 200000,
        "months_remaining": 84,
        "expected_return_pct": 12.0,
        "volatility_pct": 16.0,
        "planned_monthly_sip": 15000,
        "num_simulations": 1000,
        "random_seed": 12345,
    }

    res1 = engine.calculate(base_inputs)
    global_next = np.random.random()
    res2 = engine.calculate(base_inputs)

    # Local generator must not mutate global numpy RNG state
    assert global_next == expected_next
    assert res1["monte_carlo"] == res2["monte_carlo"]

    mc = res1["monte_carlo"]
    assert mc["p10_corpus"] <= mc["p50_corpus"] <= mc["p90_corpus"]
    assert 0.0 <= mc["probability_of_success"] < 0.80
    assert mc["shortfall_at_p50"] == pytest.approx(
        max(0.0, res1["inflation_adjusted_target"] - mc["p50_corpus"]), abs=0.02
    )

    topup = mc["recommended_monthly_topup_for_80pct_confidence"]
    assert topup > 0

    # Adding recommended top-up with same seed must lift success >= 80%
    lifted = engine.calculate({
        **base_inputs,
        "planned_monthly_sip": base_inputs["planned_monthly_sip"] + topup,
    })
    assert lifted["monte_carlo"]["probability_of_success"] >= 0.80
    assert lifted["monte_carlo"]["recommended_monthly_topup_for_80pct_confidence"] == 0.0


def test_monte_carlo_pure_python_fallback_reproducible():
    mc1 = run_monte_carlo_gbm(
        target_corpus=1500000,
        current_amount=100000,
        base_monthly_sip=10000,
        months_remaining=60,
        expected_return_pct=12.0,
        volatility_pct=15.0,
        num_simulations=400,
        random_seed=77,
        force_pure_python=True,
    )
    mc2 = run_monte_carlo_gbm(
        target_corpus=1500000,
        current_amount=100000,
        base_monthly_sip=10000,
        months_remaining=60,
        expected_return_pct=12.0,
        volatility_pct=15.0,
        num_simulations=400,
        random_seed=77,
        force_pure_python=True,
    )
    assert mc1 == mc2
    assert mc1["p10_corpus"] <= mc1["p50_corpus"] <= mc1["p90_corpus"]

    mc_lifted = run_monte_carlo_gbm(
        target_corpus=1500000,
        current_amount=100000,
        base_monthly_sip=10000 + mc1["recommended_monthly_topup_for_80pct_confidence"],
        months_remaining=60,
        expected_return_pct=12.0,
        volatility_pct=15.0,
        num_simulations=400,
        random_seed=77,
        force_pure_python=True,
    )
    assert mc_lifted["probability_of_success"] >= 0.80


def test_glide_path_asset_allocation_buckets():
    g_short = recommend_glide_path(12)
    assert (g_short["equity_pct"], g_short["debt_pct"], g_short["gold_pct"]) == (0.0, 100.0, 0.0)

    g_med_short = recommend_glide_path(24)
    assert (g_med_short["equity_pct"], g_med_short["debt_pct"], g_med_short["gold_pct"]) == (20.0, 80.0, 0.0)

    g_med = recommend_glide_path(48)
    assert (g_med["equity_pct"], g_med["debt_pct"], g_med["gold_pct"]) == (50.0, 40.0, 10.0)

    g_long = recommend_glide_path(84)
    assert (g_long["equity_pct"], g_long["debt_pct"], g_long["gold_pct"]) == (75.0, 15.0, 10.0)
    assert g_long["taper_starts_at_months_remaining"] == 24


def test_multi_goal_priority_and_urgency_surplus_allocator(engine):
    goals = [
        {
            "id": "g-low",
            "title": "Euro Trip",
            "priority": "low",
            "target_date": "2027-06-01",
            "required_monthly_sip": 15000,
        },
        {
            "id": "g-high-later",
            "title": "Home Downpayment",
            "priority": "high",
            "target_date": "2029-12-01",
            "required_monthly_sip": 25000,
        },
        {
            "id": "g-critical",
            "title": "Emergency Corpus",
            "priority": "critical",
            "target_date": "2027-03-01",
            "required_monthly_sip": 20000,
        },
        {
            "id": "g-high-sooner",
            "title": "Child Schooling",
            "priority": "high",
            "target_date": "2027-09-01",
            "required_monthly_sip": 15000,
        },
    ]

    alloc = allocate_multi_goal_surplus(
        goals=goals,
        available_monthly_surplus=45000,
        reference_date="2026-12-01",
    )

    ranked_ids = [a["id"] for a in alloc["allocations"]]
    assert ranked_ids == ["g-critical", "g-high-sooner", "g-high-later", "g-low"]

    by_id = {a["id"]: a for a in alloc["allocations"]}
    # 45k -> 20k critical (100%), 15k high-sooner (100%), 10k/25k high-later (40%), 0/15k low (0%)
    assert by_id["g-critical"]["allocated_monthly_sip"] == 20000.0
    assert by_id["g-critical"]["funded_pct"] == 100.0
    assert by_id["g-critical"]["recommended_action"] == "FULLY_FUND_SIP"

    assert by_id["g-high-sooner"]["allocated_monthly_sip"] == 15000.0
    assert by_id["g-high-sooner"]["funded_pct"] == 100.0

    assert by_id["g-high-later"]["allocated_monthly_sip"] == 10000.0
    assert by_id["g-high-later"]["unmet_surplus_needed"] == 15000.0
    assert by_id["g-high-later"]["funded_pct"] == 40.0
    assert by_id["g-high-later"]["recommended_action"] == "PARTIAL_FUND_AND_STEP_UP_OR_EXTEND"

    assert by_id["g-low"]["allocated_monthly_sip"] == 0.0
    assert by_id["g-low"]["unmet_surplus_needed"] == 15000.0
    assert by_id["g-low"]["recommended_action"] == "DEFER_OR_INCREASE_SURPLUS"

    assert alloc["total_required_monthly_sip"] == 75000.0
    assert alloc["total_allocated_monthly_sip"] == 45000.0
    assert alloc["total_unmet_surplus_needed"] == 30000.0
    assert alloc["unallocated_surplus"] == 0.0
    assert alloc["overall_funded_pct"] == 60.0

    # Also test via engine.calculate multi-goal-only mode
    res = engine.calculate({"goals": goals, "available_monthly_surplus": 45000, "reference_date": "2026-12-01"})
    assert res["multi_goal_allocation"] == alloc
