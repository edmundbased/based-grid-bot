from decimal import Decimal as D

import pytest

from grid import (
    GridError,
    Market,
    base36,
    build_plan,
    cap_check,
    client_id,
    fee_problem,
    grid_levels,
    order_qty,
    parse_client_id,
    start_index,
)


def market(**over) -> Market:
    m = dict(symbol="BTC/USDT:USDT", id="BTCUSDT", base="BTC", quote="USDT", tick=D("1"), step=D("0.001"),
             min_qty=D("0.001"), max_qty=D("1000"), min_notional=D("5"), max_leverage=40)
    m.update(over)
    return Market(**m)


def test_market_from_ccxt_structure():
    m = Market.from_ccxt({
        "symbol": "BTC/USDT:USDT", "id": "BTCUSDT", "base": "BTC", "quote": "USDT",
        "precision": {"amount": 1e-05, "price": 1.0},
        "limits": {"amount": {"min": 1e-05, "max": 80.0}, "cost": {"min": 10.0}},
        "info": {"requiredMarginPercent": "2.5000"},
    })
    assert (m.tick, m.step, m.min_qty, m.max_qty, m.min_notional, m.max_leverage) == (D("1"), D("0.00001"), D("0.00001"), D("80"), D("10"), 40)


def test_arithmetic_levels_include_both_ends():
    assert grid_levels(D(100), D(140), 4, "arithmetic", D(1)) == [100, 110, 120, 130, 140]


def test_geometric_levels_keep_a_constant_ratio_on_the_tick():
    assert grid_levels(D(100), D(400), 2, "geometric", D(1)) == [100, 200, 400]
    # 100 x 2^(1/3) = 125.99, 100 x 2^(2/3) = 158.74
    assert grid_levels(D(100), D(200), 3, "geometric", D(1)) == [100, 126, 159, 200]


def test_levels_round_to_the_tick_and_must_stay_distinct():
    assert grid_levels(D("100"), D("101"), 2, "arithmetic", D("0.5")) == [D(100), D("100.5"), D(101)]
    with pytest.raises(GridError, match="round to the same price"):
        grid_levels(D(100), D(102), 4, "arithmetic", D(1))
    with pytest.raises(GridError):
        grid_levels(D(100), D(140), 1, "arithmetic", D(1))


def test_start_is_the_level_nearest_the_mark():
    levels = [D(100), D(110), D(120), D(130), D(140)]
    assert start_index(levels, D(118)) == 2
    assert start_index(levels, D(115)) == 1  # a tie goes to the lower level
    with pytest.raises(GridError, match="outside the range"):
        start_index(levels, D(99))


def test_order_size_from_qty_or_quote():
    assert order_qty(market(), D(100), qty=D("0.1239")) == D("0.123")  # rounded down to the lot
    assert order_qty(market(), D(100), order_usdt=D(50)) == D("0.5")
    assert order_qty(market(), D(100), order_usdt=D(51)) == D("0.51")
    assert order_qty(market(step=D("0.01")), D(300), order_usdt=D(10)) == D("0.04")  # 0.0333 rounded up
    with pytest.raises(GridError, match="minimum notional"):
        order_qty(market(), D(100), qty=D("0.01"))
    with pytest.raises(GridError, match="below the minimum"):
        order_qty(market(), D(100), qty=D("0.0004"))


def test_neutral_plan_buys_below_sells_above_and_leaves_the_start_empty():
    plan = build_plan(market(), 100, 140, 4, "arithmetic", "neutral", 120, qty=D("0.1"))
    assert plan.start == 2
    assert plan.orders == [(0, "buy"), (1, "buy"), (3, "sell"), (4, "sell")]
    assert plan.initial_position == 0


def test_long_and_short_plans_open_the_closing_side_first():
    long = build_plan(market(), 100, 140, 4, "arithmetic", "long", 120, qty=D("0.1"))
    short = build_plan(market(), 100, 140, 4, "arithmetic", "short", 120, qty=D("0.1"))
    assert long.initial_position == D("0.2")  # the two sells above
    assert short.initial_position == D("-0.2")  # the two buys below
    assert long.orders == short.orders


def test_a_step_that_cannot_pay_two_maker_fees_is_refused():
    wide = build_plan(market(), 100, 140, 4, "arithmetic", "neutral", 120, qty=D("0.1"))
    assert fee_problem(wide, D("0.00015")) is None
    narrow = build_plan(market(tick=D("0.01")), 100, D("100.2"), 20, "arithmetic", "neutral", 100, qty=D("0.1"))
    assert "two maker fees" in fee_problem(narrow, D("0.00015"))


def test_cap_check_counts_position_and_resting_orders_at_the_higher_of_price_and_mark():
    plan = build_plan(market(), 100, 140, 4, "arithmetic", "neutral", 120, qty=D("0.1"))
    cap = cap_check(plan, 120, 2)
    reserve = D("1.004")  # 1 + 0.2% x 2
    # Buys below the mark count at the mark; sells above it at their own price.
    assert cap.start_buy == D("0.1") * (120 + 120) * reserve
    assert cap.start_sell == D("0.1") * (130 + 140) * reserve
    assert cap.start_equity == cap.start_sell / 2
    # At the top of the range the grid is short 0.2 and rests four buys at the mark of 140.
    short_pnl = -(D("0.2") * 140) + D("0.1") * (130 + 140)
    assert cap.range_worst == 4
    assert cap.range_equity == (D("0.1") * 140 * 4 * reserve) / 2 - short_pnl


def test_cap_check_matches_the_typescript_bot_on_the_same_grid():
    # The TypeScript bot's dry run on testnet, 2026-11-30: mark 59,732, +/-5%, 20 grids, --order-usdt 50, 5x.
    m = market(step=D("0.00001"), min_qty=D("0.00001"), min_notional=D("10"))
    mark = D(59732)
    plan = build_plan(m, mark * D("0.95"), mark * D("1.05"), 20, "arithmetic", "neutral", mark, order_usdt=D(50))
    assert (plan.levels[0], plan.levels[-1], plan.qty) == (D(56745), D(62719), D("0.00089"))
    cap = cap_check(plan, mark, 5)
    assert (round(cap.start_buy, 2), round(cap.start_sell, 2)) == (D("536.93"), D("551.70"))
    assert round(cap.start_equity, 2) == D("110.34")
    assert round(cap.range_equity, 2) == D("237.48")
    assert plan.levels[cap.range_worst] == D(62719)


def test_client_ids_name_the_level_and_side():
    cid = client_id("pygrid", "k3x9q", 12, "buy", 51)
    assert cid == "pygrid-k3x9q-12B-1f"
    assert parse_client_id(cid) == ("pygrid", "k3x9q", 12, "buy", 51)
    assert parse_client_id(client_id("pygrid", "k3x9q", "M", "sell", 1)).level == "M"
    assert parse_client_id("x-broker-123") is None
    assert base36(0) == "0" and base36(36) == "10"
    with pytest.raises(GridError):
        client_id("abcdefghijkl", "k3x9q", 1234, "buy", 36**12)  # 38 characters
