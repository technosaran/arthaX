from calculation_engine.modules.wealth_forecast_engine import WealthForecastEngine


def test_wealth_stress_testing_interest_inflation_fx_real_estate():
    engine = WealthForecastEngine()
    res = engine.calculate(
        {
            "mode": "scenario_simulate",
            "currency": "INR",
            "liquid_cash": 600000,
            "invested_market_assets": 1500000,
            "other_assets": 5500000,
            "total_liabilities": 2500000,
            "monthly_income": 180000,
            "monthly_expense": 85000,
            "monthly_investment": 50000,
            "horizon_years": 10,
            "base_annual_return_pct": 11.0,
            "inflation_pct": 6.0,
            "market_shock_pct": -20.0,
            "interest_rate_delta_pct": 2.0,
            "inflation_delta_pct": 2.5,
            "fx_usd_inr_shock_pct": 10.0,
            "real_estate_shock_pct": -15.0,
            "real_estate_assets": 4000000,
            "fx_exposed_assets": 500000,
            "bond_exposure": 1000000,
            "fixed_income_duration_years": 4.0,
            "loan_principal": 2500000,
            "loan_interest_rate_pct": 8.5,
            "loan_remaining_months": 180,
        }
    )

    assert res["mutated_records"] is False
    assert res["scenario_classification"] == "HYPOTHETICAL_STRESS_TEST_NOT_A_FORECAST"
    assert res["stress_impacts"]["real_estate_delta"] == -600000.0
    assert res["stress_impacts"]["fx_delta"] == 50000.0
    assert res["stress_impacts"]["bond_rate_delta"] == -80000.0
    assert res["stress_impacts"]["monthly_emi_delta"] > 0.0
    assert res["simulated"]["stressed_inflation_pct"] == 8.5
    assert res["simulated"]["real_horizon_net_worth"] < res["simulated"]["projected_horizon_net_worth"]
    assert res["simulated"]["immediate_net_worth"] < res["baseline"]["immediate_net_worth"]
