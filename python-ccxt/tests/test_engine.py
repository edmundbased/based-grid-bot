"""The fill -> counter-order logic, against a fake exchange that answers like ccxt does. No network."""

import asyncio
from decimal import Decimal as D

import ccxt
import pytest

from engine import GridEngine, classify, refusal_backoff
from fakes import SYMBOL, FakeExchange, api_error
from grid import Market, build_plan


def market() -> Market:
    return Market(symbol=SYMBOL, id="BTCUSDT", base="BTC", quote="USDT", tick=D("1"), step=D("0.001"),
                  min_qty=D("0.001"), max_qty=D("1000"), min_notional=D("5"), max_leverage=40)


class Clock:
    def __init__(self):
        self.t = 1000.0

    def now(self) -> float:
        return self.t

    async def sleep(self, s: float) -> None:
        self.t += s


def setup(mode="neutral"):
    """Levels 100, 110, 120, 130, 140; the mark at 120 (level 2, left empty); 0.1 BTC an order."""
    plan = build_plan(market(), 100, 140, 4, "arithmetic", mode, 120, qty=D("0.1"))
    ex, clock = FakeExchange(), Clock()
    engine = GridEngine(ex, market(), plan, prefix="t", run="abcde", clock=clock.now, sleep=clock.sleep)
    return ex, clock, engine


def run(test):
    """Run an async test body."""
    return asyncio.run(test())


def test_places_the_grid_nearest_the_mark_first_as_plain_gtc_limits():
    async def body():
        ex, _, engine = setup()
        await engine.place_missing()
        assert ex.book() == "100B 110B 130S 140S"
        assert [(p["price"], p["side"]) for p in ex.placed] == [(110.0, "buy"), (130.0, "sell"), (100.0, "buy"), (140.0, "sell")]
        for p in ex.placed:
            assert p["type"] == "limit" and p["params"]["timeInForce"] == "GTC" and "reduceOnly" not in p["params"]
            assert p["params"]["newClientOrderId"].startswith("t-abcde-")
    run(body)


def test_a_filled_buy_places_a_sell_one_level_up_and_its_fill_a_buy_back():
    async def body():
        ex, _, engine = setup()
        await engine.place_missing()
        await engine.on_order(ex.fill(ex.at(110.0, "buy")))
        assert ex.book() == "100B 120S 130S 140S"
        await engine.on_order(ex.fill(ex.at(120.0, "sell")))
        assert ex.book() == "100B 110B 130S 140S"
        assert engine.stats.round_trips == 1
        assert engine.stats.grid_profit == D("1.0")  # (120 - 110) x 0.1
    run(body)


def test_a_filled_sell_places_a_buy_one_level_down():
    async def body():
        ex, _, engine = setup()
        await engine.place_missing()
        await engine.on_order(ex.fill(ex.at(130.0, "sell")))
        assert ex.book() == "100B 110B 120B 140S"
    run(body)


def test_the_same_update_twice_counts_once():
    async def body():
        ex, _, engine = setup()
        await engine.place_missing()
        update = ex.fill(ex.at(110.0, "buy"))
        await engine.on_order(update)
        await engine.on_order(update)  # the stream, then the REST read of the same order
        assert ex.book() == "100B 120S 130S 140S"
        assert engine.stats.completed == 1
    run(body)


def test_a_partial_fill_places_nothing_until_the_level_is_done():
    async def body():
        ex, _, engine = setup()
        await engine.place_missing()
        cid = ex.at(110.0, "buy")
        await engine.on_order(ex.fill(cid, 0.04))
        assert ex.book() == "100B 110Bx0.06 130S 140S"
        await engine.on_order(ex.fill(cid))
        assert ex.book() == "100B 120S 130S 140S"
    run(body)


def test_an_order_ended_early_is_placed_again_for_the_rest_and_the_counter_covers_both():
    async def body():
        ex, clock, engine = setup()
        await engine.place_missing()
        cid = ex.at(110.0, "buy")
        await engine.on_order(ex.fill(cid, 0.04))
        await engine.on_order(ex.expire(cid))  # e.g. self-trade prevention
        assert ex.book() == "100B 130S 140S"
        await engine.place_missing()
        assert ex.book() == "100B 130S 140S"  # not before the pause
        clock.t += 2
        await engine.place_missing()
        assert ex.book() == "100B 110Bx0.06 130S 140S"
        await engine.on_order(ex.fill(ex.at(110.0, "buy")))
        assert ex.book() == "100B 120S 130S 140S"  # the counter is for the whole 0.1
    run(body)


def test_an_order_that_fills_as_it_is_placed_gets_its_counter_at_once():
    async def body():
        ex, _, engine = setup()
        await engine.place_missing()
        ex.instant.add((120.0, "sell"))  # the price is already back above 120 when the counter goes out
        await engine.on_order(ex.fill(ex.at(110.0, "buy")))
        assert ex.book() == "100B 110B 130S 140S"
        assert engine.stats.round_trips == 1
    run(body)


def test_a_leverage_cap_refusal_backs_the_level_off_and_tries_again():
    async def body():
        ex, clock, engine = setup()
        await engine.place_missing()
        ex.place_errors.append(api_error(ccxt.OperationRejected, -2027))
        await engine.on_order(ex.fill(ex.at(110.0, "buy")))
        assert ex.book() == "100B 130S 140S"
        clock.t += 29
        await engine.place_missing()
        assert ex.book() == "100B 130S 140S"
        clock.t += 2
        await engine.place_missing()
        assert ex.book() == "100B 120S 130S 140S"
    run(body)


def test_a_lost_answer_is_never_placed_twice_and_is_found_by_the_reconcile():
    async def body():
        ex, clock, engine = setup()
        ex.drop_answers = 1  # the first order reaches the book, its answer doesn't reach the bot
        await engine.place_missing()
        assert len(ex.placed) == 4
        await engine.reconcile()  # it shows in openOrders: adopted, nothing placed again
        assert len(ex.placed) == 4
        assert ex.book() == "100B 110B 130S 140S"
        assert not engine.unacknowledged()
    run(body)


def test_an_order_that_never_landed_is_placed_again_after_the_grace():
    async def body():
        ex, clock, engine = setup()
        ex.lose_orders = 1
        await engine.place_missing()
        assert ex.book() == "100B 130S 140S"
        await engine.reconcile()  # within the grace: it may still land, so nothing is placed
        assert len(ex.placed) == 4
        clock.t += 11
        await engine.reconcile()  # GET /fapi/v1/order says no such order: placed again, with a new id
        assert ex.book() == "100B 110B 130S 140S"
        assert ex.placed[-1]["params"]["newClientOrderId"] != ex.placed[0]["params"]["newClientOrderId"]
    run(body)


def test_the_reconcile_takes_a_fill_the_stream_missed():
    async def body():
        ex, clock, engine = setup()
        await engine.place_missing()
        ex.fill(ex.at(110.0, "buy"))  # no update reaches the bot
        clock.t += 11
        await engine.reconcile()
        assert ex.book() == "100B 120S 130S 140S"
    run(body)


def test_the_reconcile_cancels_orders_with_the_prefix_that_no_level_owns():
    async def body():
        ex, _, engine = setup()
        await ex.create_order(SYMBOL, "limit", "buy", 0.1, 90.0, {"newClientOrderId": "t-zzzzz-0B-1"})  # an earlier run's
        await ex.create_order(SYMBOL, "limit", "buy", 0.1, 95.0, {"newClientOrderId": "manual-1"})  # not this bot's
        await engine.reconcile()
        assert ex.book() == "95B 100B 110B 130S 140S"
    run(body)


def test_price_crossing_a_level_both_ways_before_its_order_rests_is_a_round_trip():
    async def body():
        ex, _, engine = setup()
        await engine.place_missing()
        await engine.on_order(ex.fill(ex.at(130.0, "sell")))  # counter: a buy at 120, resting
        assert ex.book() == "100B 110B 120B 140S"
        # Then the buy at 110 fills before the buy at 120 does (it went through 120 before that order rested).
        await engine.on_order(ex.fill(ex.at(110.0, "buy")))
        assert ex.book() == "100B 110B 130S 140S"
        assert engine.stats.round_trips == 1
        assert engine.stats.grid_profit == D("2.0")  # sold 130, bought 110
    run(body)


def test_a_level_whose_order_filled_unseen_completes_before_taking_the_new_want():
    async def body():
        ex, _, engine = setup()
        await engine.place_missing()
        await engine.on_order(ex.fill(ex.at(130.0, "sell")))
        ex.fill(ex.at(120.0, "buy"))  # filled, the update not seen yet
        await engine.on_order(ex.fill(ex.at(110.0, "buy")))
        # The buy at 120 closed the sell at 130 (its counter: a sell at 130 again); 120 now wants the sell for 110.
        assert ex.book() == "100B 120S 130S 140S"
        assert engine.stats.round_trips == 1
    run(body)


def test_a_refused_key_stops_placing():
    async def body():
        ex, _, engine = setup()
        ex.place_errors.append(api_error(ccxt.AuthenticationError, -2015))
        await engine.place_missing()
        assert engine.fatal and "-2015" in engine.fatal
        assert len(ex.placed) == 1
    run(body)


def test_a_long_grid_opens_at_market_and_its_sells_close_round_trips():
    async def body():
        ex, _, engine = setup("long")
        filled, avg = await engine.market_order("buy", D("0.2"))
        assert (filled, avg) == (D("0.2"), D("120"))
        engine.set_entry(filled, avg)
        await engine.place_missing()
        await engine.on_order(ex.fill(ex.at(130.0, "sell")))
        assert engine.stats.round_trips == 1 and engine.stats.grid_profit == D("1.0")
    run(body)


def test_a_market_order_with_a_lost_answer_is_looked_up():
    async def body():
        ex, _, engine = setup()
        ex.drop_answers = 1
        filled, _ = await engine.market_order("sell", D("0.1"), reduce_only=True)
        assert filled == D("0.1")
        assert ex.placed[0]["params"]["reduceOnly"] is True
    run(body)


@pytest.mark.parametrize(
    "error, kind",
    [
        (api_error(ccxt.OperationRejected, -2027), "refused"),
        (api_error(ccxt.InsufficientFunds, -2019), "refused"),
        (api_error(ccxt.OrderNotFillable, -5022), "refused"),
        (api_error(ccxt.RateLimitExceeded, -1015), "not_sent"),
        (ccxt.DDoSProtection("429"), "not_sent"),
        (api_error(ccxt.RequestTimeout, -1007), "unknown"),
        (ccxt.NetworkError("connection reset"), "unknown"),
        (api_error(ccxt.OperationFailed, -1001), "unknown"),
        (api_error(ccxt.AuthenticationError, -2015), "fatal"),
        (api_error(ccxt.PermissionDenied, -4088), "refused"),
    ],
)
def test_errors_are_sorted_by_what_they_mean_for_an_order(error, kind):
    assert classify(error) == kind


def test_refusals_back_off_by_reason():
    assert refusal_backoff(-2027, 1) == 30
    assert refusal_backoff(-2027, 2) == 60
    assert refusal_backoff(-5022, 10) == 30  # capped short: the price can come straight back
    assert refusal_backoff(-1015, 1, retry_after=7) == 7
    assert refusal_backoff(None, 20) == 300
