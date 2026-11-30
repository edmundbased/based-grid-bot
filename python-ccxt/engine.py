"""
The grid engine: what each level wants, the order working for it, and what happens on each fill. It talks to the
exchange only through four ccxt methods (create_order, cancel_order, fetch_order, fetch_open_orders), so the tests
run it against a fake exchange with no network.

- A level wants a buy, a sell or nothing, for a target quantity; one order at a time works for it, named by its
  client order id (grid.client_id). Fills count by the order's cumulative `filled`, so an update seen twice (the
  stream, then REST) counts once.
- Counter orders. When a level's target has filled, the level wants nothing and the next one wants the other side
  for the same quantity: a buy at i -> a sell at i + 1, a sell at i -> a buy at i - 1. They are plain GTC limits, never
  reduce-only: on Atlas a reduce-only order trims your older orders on the same side, opening ones included.
- Partial fills place nothing; the counter goes out once the level's quantity has filled in full. An order that ends
  early without the bot asking (the dead-man switch, self-trade prevention, a manual cancel) is placed again for the
  rest after a short pause.
- Refusals back the level off and it is tried again later (-2027 the leverage cap: 30 s, doubling). An order whose
  answer was lost (a timeout, a dropped connection) keeps its client id and is looked up by it before anything is
  placed again, so it is never placed twice.
- Every entry point takes one lock: the stream, the reconcile and the placements never interleave.
"""

from __future__ import annotations

import asyncio
import logging
import re
import time
from dataclasses import dataclass
from decimal import Decimal

import ccxt

from grid import ZERO, Market, Plan, client_id, dec, fmt, parse_client_id

# Refused before anything reached the exchange: safe to send again later.
NOT_SENT_CODES = {-1003, -1008, -1015, -1021}
# The exchange didn't confirm: the order may exist. Look it up by client id; never resend blind.
UNKNOWN_CODES = {-1000, -1001, -1006, -1007}
# The key or its permissions: nothing works until a person fixes it.
FATAL_CODES = {-1022, -2014, -2015, -4087}

HINTS = {
    -1003: "rate limited",
    -1008: "the platform is busy; nothing was sent",
    -1015: "too many orders for this account; nothing was sent",
    -1021: "timestamp outside recvWindow",
    -2015: "API key refused: not a TRADE key, IP not on its allowlist, expired, made on the other network, or trading not enabled",
    -2019: "not enough margin",
    -2025: "too many open orders",
    -2027: "leverage cap: this side's position and resting orders would pass cross equity x leverage",
    -4016: "price above the collar around the mark",
    -4024: "price below the collar around the mark",
    -4088: "trading is paused",
    -5022: "post-only order would have taken liquidity",
}


def api_code(e: BaseException) -> int | None:
    """The Based API's own error code (-2027, ...): attached by the exchange class, else read from the message."""
    code = getattr(e, "based_code", None)
    if code is not None:
        try:
            return int(code)
        except (TypeError, ValueError):
            return None
    m = re.search(r'"code"\s*:\s*(-?\d+)', str(e))
    return int(m[1]) if m else None


def describe(e: BaseException) -> str:
    code = api_code(e)
    hint = f" ({HINTS[code]})" if code in HINTS else ""
    text = str(e).replace("\n", " ")
    return f"{type(e).__name__}{hint}: {text[:300]}"


def classify(e: BaseException) -> str:
    """
    What a failed request means for an order:
    "fatal" (the key is refused), "not_sent" (rate limited, safe to retry), "unknown" (it may exist: look it up),
    or "refused" (the exchange said no: back off and try again later).
    """
    code = api_code(e)
    if code in FATAL_CODES or (isinstance(e, ccxt.AuthenticationError) and code != -4088):
        return "fatal"
    if code in NOT_SENT_CODES or isinstance(e, (ccxt.DDoSProtection, ccxt.RateLimitExceeded, ccxt.InvalidNonce)):
        return "not_sent"
    # ccxt's OperationFailed (timeouts, dropped connections, 5xx, unreadable answers) means the request didn't complete;
    # its ExchangeError means the exchange answered no.
    if code in UNKNOWN_CODES or isinstance(e, ccxt.OperationFailed) or not isinstance(e, ccxt.BaseError):
        return "unknown"
    return "refused"


def refusal_backoff(code: int | None, failures: int, retry_after: float | None = None) -> float:
    """
    Seconds a refused level waits before trying again, doubling per refusal. Refusals a price move undoes (post-only
    would take, the collar) stay short, since the price can come straight back.
    """
    base, cap = 5.0, 300.0
    if code == -5022:
        base, cap = 2.0, 30.0
    elif code in (-4016, -4024):
        base, cap = 15.0, 120.0
    elif code in (-2027, -2019):
        base = 30.0
    elif code in (-2025, -4088):
        base = 60.0
    elif code in NOT_SENT_CODES or retry_after:
        base = max(retry_after or 0.0, 2.0)
    return min(cap, base * 2 ** min(max(failures - 1, 0), 6))


@dataclass
class Level:
    index: int
    price: Decimal
    side: str | None = None  # what the level wants: "buy", "sell" or None
    target: Decimal = ZERO  # for how much
    done: Decimal = ZERO  # filled toward it by earlier orders (one ended part-filled)
    done_cost: Decimal = ZERO
    basis: Decimal | None = None  # the opening fill's price, when this want closes a round trip
    cid: str | None = None  # the order working for it
    filled: Decimal = ZERO  # what that order has filled
    cost: Decimal = ZERO
    acked: bool = False  # the exchange answered for that order, so it exists
    sent_at: float = 0.0
    retry_at: float = 0.0
    failures: int = 0


@dataclass
class Stats:
    completed: int = 0  # levels filled in full (each places a counter order)
    round_trips: int = 0
    grid_profit: Decimal = ZERO  # matched buy/sell pairs at their fill prices, before fees
    volume: Decimal = ZERO
    unmatched: Decimal = ZERO  # signed quantity filled that no counter order covers


class GridEngine:
    def __init__(
        self,
        exchange,
        market: Market,
        plan: Plan,
        *,
        prefix: str,
        run: str,
        log: logging.Logger | None = None,
        clock=time.monotonic,
        sleep=asyncio.sleep,
        grace: float = 10.0,
        replace_delay: float = 2.0,
    ):
        self.ex = exchange
        self.market = market
        self.plan = plan
        self.prefix = prefix
        self.run = run
        self.log = log or logging.getLogger("grid")
        self.clock = clock
        self.sleep = sleep
        self.grace = grace
        self.replace_delay = replace_delay
        self.mark = plan.levels[plan.start]
        self.stats = Stats()
        self.levels = [Level(i, p) for i, p in enumerate(plan.levels)]
        for i, side in plan.orders:
            self.levels[i].side = side
            self.levels[i].target = plan.qty
        self.seq = 0
        self.lock = asyncio.Lock()
        self.stopping = False
        self.fatal: str | None = None

    # ---- Entry points (each holds the lock) ----

    async def place_missing(self) -> None:
        """Place every level that wants an order and has none, nearest the mark first."""
        async with self.lock:
            await self._place_missing()

    async def on_order(self, order: dict) -> None:
        """An order update: from watch_orders, or any ccxt order structure."""
        async with self.lock:
            parsed = parse_client_id(order.get("clientOrderId"))
            if not parsed or parsed.prefix != self.prefix or parsed.run != self.run or parsed.level == "M":
                return
            if 0 <= parsed.level < len(self.levels):
                level = self.levels[parsed.level]
                if level.cid == order["clientOrderId"]:
                    await self._apply(level, order)
                # else: an order this level has already settled (a late or repeated update)

    async def reconcile(self) -> None:
        """Compare with REST: fills the stream missed, orders that left the book, strays; then place what's missing."""
        async with self.lock:
            if not self.stopping:
                await self._reconcile()

    async def stop(self) -> None:
        """Stop placing; returns once nothing is in flight."""
        async with self.lock:
            self.stopping = True

    # ---- Placing ----

    async def _place_missing(self) -> None:
        todo = [lv for lv in self.levels if lv.side and lv.cid is None and lv.retry_at <= self.clock()]
        todo.sort(key=lambda lv: abs(lv.price - self.mark))
        for level in todo:
            if self.stopping or self.fatal:
                return
            if level.side and level.cid is None and level.retry_at <= self.clock():
                await self._place(level)

    async def _place(self, level: Level) -> None:
        if self.stopping or self.fatal:
            return
        remaining = level.target - level.done
        if remaining < self.market.min_qty or remaining * level.price < self.market.min_notional:
            if level.done > 0:
                self.log.warning(f"level {level.index}: the {fmt(remaining)} left is below the minimum order; counting it done")
                await self._complete(level)
            else:
                self.log.warning(f"level {level.index} {level.side} {fmt(remaining)} is below the minimum order: skipped")
                level.retry_at = self.clock() + 300
            return
        self.seq += 1
        cid = client_id(self.prefix, self.run, level.index, level.side, self.seq)
        level.cid, level.filled, level.cost, level.acked, level.sent_at = cid, ZERO, ZERO, False, self.clock()
        try:
            order = await self.ex.create_order(
                self.market.symbol,
                "limit",
                level.side,
                float(remaining),
                float(level.price),
                {"newClientOrderId": cid, "timeInForce": "GTC", "newOrderRespType": "RESULT"},
            )
        except Exception as e:  # noqa: BLE001 - every failure is sorted by classify()
            self._place_failed(level, e)
            return
        level.failures = 0
        self.log.debug(f"placed level {level.index} {level.side} {fmt(remaining)} @ {fmt(level.price)} ({cid})")
        await self._apply(level, order)  # it may have filled at once

    def _place_failed(self, level: Level, e: BaseException) -> None:
        what = f"level {level.index} {level.side} {fmt(level.target - level.done)} @ {fmt(level.price)}"
        kind = classify(e)
        if kind == "unknown":
            # The exchange may still be placing it: the grace before a lookup runs from now.
            level.sent_at = self.clock()
            self.log.warning(f"{what}: {describe(e)}; outcome unknown, {level.cid} is looked up before anything is placed again")
            return
        level.cid = None
        if kind == "fatal":
            self.fatal = describe(e)
            self.log.error(f"{what}: {self.fatal}")
            return
        level.failures += 1
        wait = refusal_backoff(api_code(e), level.failures, getattr(e, "retry_after", None))
        level.retry_at = self.clock() + wait
        self.log.warning(f"{what} refused: {describe(e)}; trying again in {wait:.0f} s")

    # ---- Fills ----

    async def _apply(self, level: Level, order: dict) -> None:
        """Take an order's state (an answer, a stream update, a REST read) for the level's working order."""
        if order.get("clientOrderId") != level.cid:
            return
        level.acked = True
        filled = dec(order.get("filled") or 0)
        if filled > level.filled:
            average = order.get("average") or order.get("price") or level.price
            level.filled, level.cost = filled, filled * dec(average)
        status = order.get("status")
        if status in ("closed", "canceled", "expired", "rejected"):
            await self._ended(level, status)

    async def _ended(self, level: Level, status: str) -> None:
        level.done += level.filled
        level.done_cost += level.cost
        cid = level.cid
        level.cid, level.filled, level.cost = None, ZERO, ZERO
        remaining = level.target - level.done
        if status == "closed" or remaining <= 0:
            await self._complete(level)
            return
        if self.stopping:
            return
        wait = self.replace_delay
        if status == "rejected":
            level.failures += 1
            wait = refusal_backoff(None, level.failures)
        self.log.warning(
            f"level {level.index} {level.side} {cid} ended {status} with {fmt(remaining)} of {fmt(level.target)} left: "
            f"placing it again in {wait:.0f} s"
        )
        level.retry_at = self.clock() + wait

    async def _complete(self, level: Level) -> None:
        """The level's target has filled: book it, and send the counter order to the next level."""
        side, qty, basis = level.side, level.done, level.basis
        avg = level.done_cost / qty if qty else level.price
        self.stats.completed += 1
        self.stats.volume += level.done_cost
        self._reset(level, None)
        carry = None
        if basis is not None:
            profit = (avg - basis) * qty if side == "sell" else (basis - avg) * qty
            self.stats.round_trips += 1
            self.stats.grid_profit += profit
            self.log.info(f"level {level.index} {side} {fmt(qty)} filled at {avg:.2f}: round trip {profit:+.4f} {self.market.quote}")
        else:
            carry = avg
            self.log.info(f"level {level.index} {side} {fmt(qty)} filled at {avg:.2f}")
        nxt = level.index + 1 if side == "buy" else level.index - 1
        if not 0 <= nxt < len(self.levels):
            self.stats.unmatched += qty if side == "buy" else -qty
            self.log.warning(f"level {level.index} is the edge of the grid: no counter order; {fmt(qty)} stays in the position")
            return
        await self._want(self.levels[nxt], "sell" if side == "buy" else "buy", qty, carry)

    @staticmethod
    def _reset(level: Level, side: str | None, qty: Decimal = ZERO, basis: Decimal | None = None) -> None:
        level.side, level.target, level.done, level.done_cost, level.basis = side, qty, ZERO, ZERO, basis
        level.failures, level.retry_at = 0, 0.0

    async def _want(self, level: Level, side: str, qty: Decimal, basis: Decimal | None) -> None:
        """Level `level` is asked for an order: the counter of a fill next to it."""
        if level.side is None:
            self._reset(level, side, qty, basis)
            await self._place(level)
            return

        if level.cid and not await self._cancel_and_absorb(level):
            # The working order's fate is unknown: it is left to the reconcile, and the newest want wins.
            self._reset(level, side, qty, basis)
            await self._place(level)
            return

        if level.side == side:
            # Two counters for one level and side (not normal in a regular grid): one bigger order.
            self.log.warning(f"level {level.index} already wanted a {side}: it now wants {fmt(level.target + qty)}")
            level.basis = _merge(level.basis, level.target, basis, qty)
            level.target += qty
            if level.done >= level.target:
                await self._complete(level)
            else:
                await self._place(level)
            return

        # The level still wants the other side: the price ran through it before its order rested. Its order (if any)
        # was cancelled above and what it filled added to the level, so a fill is never taken for nothing.
        if level.done >= level.target:
            # It had filled (its update not seen yet): its counter goes out as usual, then this want.
            await self._complete(level)
            await self._want(level, side, qty, basis)
            return
        below = self.levels[level.index - 1] if level.index > 0 else None
        above = self.levels[level.index + 1] if level.index + 1 < len(self.levels) else None
        clean = level.done == 0 and below and above and below.side is None and above.side is None
        if not clean:
            if level.done:
                self.stats.unmatched += level.done if level.side == "buy" else -level.done
            self.log.warning(f"level {level.index}: wanted a {level.side} ({fmt(level.done)} filled), now a {side}: the newest wins")
            self._reset(level, side, qty, basis)
            await self._place(level)
            return
        # A sell above and a buy below both filled across this level: a round trip of their own. Back to a buy below
        # and a sell above, as before.
        old = (level.target, level.basis)
        new = (qty, basis)
        buy_want, sell_want = (old, new) if level.side == "buy" else (new, old)
        buy_basis, sell_basis = buy_want[1], sell_want[1]
        if buy_basis is not None and sell_basis is not None:
            profit = (buy_basis - sell_basis) * min(buy_want[0], sell_want[0])
            self.stats.round_trips += 1
            self.stats.grid_profit += profit
            buy_basis = sell_basis = None
            self.log.info(f"levels {below.index}-{above.index}: a sell and a buy filled across level {level.index}: round trip {profit:+.4f}")
        self.log.info(f"price crossed level {level.index} both ways before its order rested: back to a buy at {below.index} and a sell at {above.index}")
        self._reset(level, None)
        self._reset(below, "buy", buy_want[0], buy_basis)
        self._reset(above, "sell", sell_want[0], sell_basis)
        await self._place(below)
        await self._place(above)

    async def _cancel_and_absorb(self, level: Level) -> bool:
        """
        Cancel the level's working order and add what it filled to the level. False when its fate can't be learned
        now: the order is then left to the reconcile (it cancels orders no level owns) and its fills stay unmatched.
        """
        cid = level.cid
        self.log.info(f"level {level.index}: cancelling its {level.side} {cid} to place the counter order there")
        final = await self._final_state(cid, cancel=True)
        if final == "error":
            self.log.warning(f"level {level.index}: couldn't cancel or read {cid}; leaving it to the reconcile")
            level.cid, level.filled, level.cost = None, ZERO, ZERO
            return False
        if isinstance(final, dict):
            filled = dec(final.get("filled") or 0)
            if filled > level.filled:
                level.filled, level.cost = filled, filled * dec(final.get("average") or level.price)
        level.done += level.filled
        level.done_cost += level.cost
        level.cid, level.filled, level.cost = None, ZERO, ZERO
        return True

    async def _final_state(self, cid: str, cancel: bool) -> dict | str | None:
        """An order's final state: cancel it (if asked) or read it. None if it never existed; "error" if unknown."""
        if cancel:
            try:
                return await self.ex.cancel_order(None, self.market.symbol, {"origClientOrderId": cid})
            except ccxt.OrderNotFound:
                pass  # already ended (filled), or never placed: read it
            except Exception as e:  # noqa: BLE001
                self.log.warning(f"cancelling {cid}: {describe(e)}")
        try:
            return await self.ex.fetch_order(None, self.market.symbol, {"origClientOrderId": cid})
        except ccxt.OrderNotFound:
            return None
        except Exception as e:  # noqa: BLE001
            self.log.warning(f"looking up {cid}: {describe(e)}")
            return "error"

    # ---- Reconcile ----

    async def _reconcile(self) -> None:
        open_orders = await self.ex.fetch_open_orders(self.market.symbol)
        mine = {o["clientOrderId"]: o for o in open_orders if (o.get("clientOrderId") or "").startswith(f"{self.prefix}-")}
        now = self.clock()
        missing = []
        for level in self.levels:
            if not level.cid:
                continue
            seen = mine.pop(level.cid, None)
            if seen is not None:
                await self._apply(level, seen)  # a fill the stream missed shows in `filled`
            elif now - level.sent_at >= self.grace:
                missing.append(level)
        finals = []
        for level in missing:
            cid = level.cid
            try:
                finals.append((level, await self.ex.fetch_order(None, self.market.symbol, {"origClientOrderId": cid})))
            except ccxt.OrderNotFound:
                if level.acked:
                    self.log.debug(f"{cid}: not found yet; looked up again next round")
                else:
                    self.log.warning(f"{cid}: no such order, so it was never placed; placing level {level.index} again")
                    level.cid = None
            except Exception as e:  # noqa: BLE001
                self.log.warning(f"looking up {cid}: {describe(e)}")
        # In the order they ended: a counter order lands on its neighbour, which may itself be one of these.
        finals.sort(key=lambda lo: lo[1].get("lastUpdateTimestamp") or lo[1].get("timestamp") or 0)
        for level, order in finals:
            if level.cid == order.get("clientOrderId"):
                await self._apply(level, order)
        for cid, o in mine.items():
            # This bot's prefix but no level owns it: an earlier run's, or one a level gave up on.
            self.log.warning(f"{cid} ({o.get('side')} {o.get('amount')} @ {o.get('price')}) is open but no level owns it: cancelling")
            try:
                await self.ex.cancel_order(None, self.market.symbol, {"origClientOrderId": cid})
            except ccxt.OrderNotFound:
                pass
            except Exception as e:  # noqa: BLE001
                self.log.warning(f"cancelling {cid}: {describe(e)}")
        await self._place_missing()

    # ---- Market orders and the start of a long or short grid ----

    async def market_order(self, side: str, qty: Decimal, reduce_only: bool = False) -> tuple[Decimal, Decimal]:
        """A MARKET order, settled: (filled, average price). A lost answer is looked up by client id."""
        async with self.lock:
            self.seq += 1
            cid = client_id(self.prefix, self.run, "M", side, self.seq)
            params = {"newClientOrderId": cid, "newOrderRespType": "RESULT"}
            if reduce_only:
                params["reduceOnly"] = True
            order = None
            try:
                order = await self.ex.create_order(self.market.symbol, "market", side, float(qty), None, params)
            except Exception as e:  # noqa: BLE001
                if classify(e) != "unknown":
                    raise
                self.log.warning(f"market {side} {fmt(qty)}: {describe(e)}; looking it up by {cid}")
            deadline = self.clock() + self.grace + 5
            while (order is None or order.get("status") == "open") and self.clock() < deadline:
                await self.sleep(1)
                found = await self._final_state(cid, cancel=False)
                if isinstance(found, dict):
                    order = found
            if order is None:
                return ZERO, ZERO
            return dec(order.get("filled") or 0), dec(order.get("average") or 0)

    def set_entry(self, filled: Decimal, avg: Decimal) -> None:
        """
        A long or short grid opened `filled` at market for `avg`: its closing orders (the sells of a long grid, the
        buys of a short one), nearest the start first, take that price as their basis, so their fills are round trips.
        """
        k = self.plan.start
        closing = [lv for lv in self.levels if lv.side and (lv.index > k if self.plan.mode == "long" else lv.index < k)]
        closing.sort(key=lambda lv: abs(lv.index - k))
        cover = filled
        for level in closing:
            if cover >= level.target:
                level.basis = avg
                cover -= level.target
            elif cover >= self.market.min_qty:
                self.log.warning(f"level {level.index}: only {fmt(cover)} of its {fmt(level.target)} is covered by the opened position")
                level.target, level.basis, cover = cover, avg, ZERO
            else:
                self.log.warning(f"level {level.index}: the opened position doesn't cover it; it gets no order")
                level.side, level.target = None, ZERO

    # ---- Reads ----

    def counts(self) -> tuple[int, int, int]:
        """(resting buys, resting sells, levels waiting to be placed)."""
        buys = sum(1 for lv in self.levels if lv.cid and lv.side == "buy")
        sells = sum(1 for lv in self.levels if lv.cid and lv.side == "sell")
        waiting = sum(1 for lv in self.levels if lv.side and not lv.cid)
        return buys, sells, waiting

    def unacknowledged(self) -> list[Level]:
        """Levels whose order was sent but never answered for: it may or may not exist."""
        return [lv for lv in self.levels if lv.cid and not lv.acked]


def _merge(a: Decimal | None, a_qty: Decimal, b: Decimal | None, b_qty: Decimal) -> Decimal | None:
    if a is None:
        return b
    if b is None:
        return a
    return (a * a_qty + b * b_qty) / (a_qty + b_qty)
