"""The bot's whole run against a fake exchange: start-up checks, the stream, a fill, the dead-man switch, Ctrl-C."""

import asyncio
from decimal import Decimal as D

import pytest

import grid_bot
from fakes import FakeBotExchange
from grid_bot import Bot, parse_args, prepare

KEYS = {"BASED_API_KEY": "k" * 64, "BASED_API_SECRET": "s" * 64}
GRID = ["--lower", "100", "--upper", "140", "--grids", "4", "--qty", "0.1", "--leverage", "2"]


@pytest.fixture(autouse=True)
def fast_timers(monkeypatch):
    for name, value in {"DEADMAN_RENEW_S": 0.05, "RECONCILE_S": 0.05, "STATUS_S": 0.05, "STREAM_SETTLE_S": 0}.items():
        monkeypatch.setattr(grid_bot, name, value)


async def until(cond, timeout: float = 5.0) -> None:
    for _ in range(int(timeout / 0.01)):
        if cond():
            return
        await asyncio.sleep(0.01)
    raise AssertionError("timed out")


async def start(extra: list[str] | None = None):
    ex = FakeBotExchange()
    args = parse_args([*GRID, *(extra or [])], env=KEYS)
    prepared = await prepare(ex, args)
    assert not prepared.problems
    bot = Bot(ex, args, prepared)
    task = asyncio.create_task(bot.run_until_stopped())
    await until(lambda: ex.book() == "100B 110B 130S 140S")
    return ex, bot, task


def test_runs_follows_a_fill_and_cleans_up_when_stopped():
    async def body():
        ex, bot, task = await start()
        assert ex.leverage == [2]
        assert ex.countdowns[0] == 60_000  # armed before the grid was placed
        await ex.updates.put(ex.fill(ex.at(110.0, "buy")))  # what watch_orders brings
        await until(lambda: ex.book() == "100B 120S 130S 140S")
        await until(lambda: len(ex.countdowns) >= 3)  # renewed
        bot.request_stop("SIGINT")
        assert await task == 0
        assert ex.book() == ""  # every order of the bot cancelled
        assert ex.countdowns[-1] == 0  # then disarmed
        assert ex.position == D("0.1")  # the position is kept without --close-on-exit
    asyncio.run(body())


def test_close_on_exit_closes_with_a_reduce_only_market_order(capsys):
    async def body():
        ex, bot, task = await start(["--close-on-exit"])
        await ex.updates.put(ex.fill(ex.at(110.0, "buy")))
        await until(lambda: ex.book() == "100B 120S 130S 140S")
        bot.request_stop("SIGINT")
        assert await task == 0
        last = ex.placed[-1]
        assert (last["type"], last["side"], last["params"].get("reduceOnly")) == ("market", "sell", True)
        assert ex.position == 0
    asyncio.run(body())
    assert "position 0 BTC (closed)" in capsys.readouterr().out


def test_refuses_to_start_on_an_existing_position():
    async def body():
        ex = FakeBotExchange(position=0.5)
        prepared = await prepare(ex, parse_args(GRID, env=KEYS))
        assert any("already has a position" in p for p in prepared.problems)
    asyncio.run(body())


def test_refuses_a_grid_that_does_not_fit_the_leverage_cap():
    async def body():
        ex = FakeBotExchange()

        async def poor_account(params=None):
            return {"totalCrossWalletBalance": "10", "totalCrossUnPnl": "0"}

        ex.fapiPrivateV3GetAccount = poor_account
        prepared = await prepare(ex, parse_args(GRID, env=KEYS))
        # The sells at 130 and 140 alone count 0.1 x 270 x 1.004 = 27.1 > 10 x 2.
        assert any("doesn't fit the leverage cap" in p for p in prepared.problems)
    asyncio.run(body())


# ---- Mainnet ----

import ccxt  # noqa: E402

from fakes import api_error  # noqa: E402
from grid import GridError  # noqa: E402


def writes(ex: FakeBotExchange) -> int:
    """Everything sent that changes something: cancels, leverage, the dead-man switch, orders."""
    return len(ex.cancelled) + len(ex.leverage) + len(ex.countdowns) + len(ex.placed)


async def mainnet_bot(extra: list[str] | None = None, on_sleep=None):
    ex = FakeBotExchange()
    args = parse_args(["--network", "mainnet", *GRID, *(extra or [])], env=KEYS)
    prepared = await prepare(ex, args)
    bot = Bot(ex, args, prepared)
    seen: list[tuple[float, int]] = []

    async def sleep(s):
        seen.append((s, writes(ex)))
        if on_sleep:
            on_sleep(bot, len(seen))

    bot.sleep = sleep
    return ex, bot, seen


def test_live_on_mainnet_warns_then_counts_down_before_sending_anything(capsys):
    async def body():
        ex, bot, seen = await mainnet_bot()
        task = asyncio.create_task(bot.run_until_stopped())
        await until(lambda: ex.book() == "100B 110B 130S 140S")
        assert seen == [(1, 0)] * 10
        bot.request_stop("SIGINT")
        assert await task == 0
    asyncio.run(body())
    out = capsys.readouterr().out
    assert "MAINNET: this bot trades REAL MONEY on https://api.based.trade" in out


def test_ctrl_c_during_the_countdown_aborts_with_nothing_sent():
    async def body():
        ex, bot, seen = await mainnet_bot(["--close-on-exit"], on_sleep=lambda b, n: b.request_stop("SIGINT") if n == 3 else None)
        assert await bot.run_until_stopped() == 0
        assert len(seen) == 3
        assert writes(ex) == 0
    asyncio.run(body())


def test_yes_skips_the_countdown_but_not_the_warning(capsys):
    async def body():
        ex, bot, seen = await mainnet_bot(["--yes"])
        task = asyncio.create_task(bot.run_until_stopped())
        await until(lambda: ex.book() == "100B 110B 130S 140S")
        assert seen == []
        bot.request_stop("SIGINT")
        assert await task == 0
    asyncio.run(body())
    assert "REAL MONEY" in capsys.readouterr().out


def test_testnet_starts_without_a_countdown(capsys):
    async def body():
        ex, bot, task = await start()
        bot.request_stop("SIGINT")
        assert await task == 0
    asyncio.run(body())
    assert "REAL MONEY" not in capsys.readouterr().out


def test_a_key_refused_on_the_first_signed_call_may_belong_to_the_other_network():
    async def body():
        ex = FakeBotExchange()

        async def refused(symbol):
            raise api_error(ccxt.AuthenticationError, -2015)

        ex.fetch_trading_fee = refused
        with pytest.raises(GridError, match=r"may belong to the other network: keys work only on the network they were made on "
                                             r"\(this is mainnet, whose keys are made at https://atlas\.based\.one/api-keys\)"):
            await prepare(ex, parse_args(["--network", "mainnet", *GRID], env=KEYS))
    asyncio.run(body())


def test_a_mainnet_dry_run_names_the_network_and_its_keys_page_and_never_counts_down(monkeypatch, capsys):
    monkeypatch.setattr(grid_bot, "make_exchange", lambda *a, **k: FakeBotExchange())
    args = parse_args(["--network", "mainnet", "--dry-run", *GRID], env={})
    assert asyncio.run(grid_bot.main_async(args)) == 0
    out = capsys.readouterr().out
    assert "Based grid bot (Python, ccxt) - MAINNET (real funds) - DRY RUN: nothing is placed" in out
    assert "API keys     https://atlas.based.one/api-keys" in out
    assert "Ctrl-C to abort" not in out and "REAL MONEY" not in out


def test_start_up_reads_are_tried_again_after_a_timeout_but_not_after_a_refusal(monkeypatch):
    monkeypatch.setattr(grid_bot, "READ_RETRY_S", 0)

    async def body():
        ex = FakeBotExchange()
        real, failures = ex.fetch_mark_price, [ccxt.RequestTimeout("binanceusdm GET premiumIndex timed out")]

        async def flaky(symbol):
            if failures:
                raise failures.pop()
            return await real(symbol)

        ex.fetch_mark_price = flaky
        prepared = await prepare(ex, parse_args(["--dry-run", *GRID], env={}))
        assert prepared.mark == 120 and not failures

        async def refused(symbol):
            raise api_error(ccxt.BadSymbol, -1121)

        calls = []
        ex.fetch_mark_price = lambda symbol: calls.append(symbol) or refused(symbol)
        with pytest.raises(ccxt.BadSymbol):
            await prepare(ex, parse_args(["--dry-run", *GRID], env={}))
        assert len(calls) == 1
    asyncio.run(body())
