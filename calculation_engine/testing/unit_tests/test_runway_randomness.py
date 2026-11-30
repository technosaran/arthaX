import pytest


def test_runway_uses_local_generator_and_supports_reproducible_test_seed():
    np = pytest.importorskip("numpy")
    from api.index import calculate_runway_logic

    np.random.seed(123)
    expected_global_next = np.random.random()
    np.random.seed(123)

    first = calculate_runway_logic(1000, [100, 200, 150], random_seed=42)
    global_next = np.random.random()
    second = calculate_runway_logic(1000, [100, 200, 150], random_seed=42)

    assert first.monte_carlo == second.monte_carlo
    assert global_next == expected_global_next
