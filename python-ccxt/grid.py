"""
Grid math, with no network: the price levels, the size of each order, which side each level starts on, client order
ids, and how much of the Based API's leverage cap the grid uses. Prices and quantities are Decimals snapped onto the
market's tick and lot step, so what is sent is exact.

The model. Levels p_0 < ... < p_N (N = the number of grids). The level nearest the mark at the start (k) gets no order;
levels below it start with a buy, levels above it with a sell. When a buy at level i fills, a sell goes to level i + 1;
when a sell at i fills, a buy goes to i - 1. So with the price near level j the grid rests buys below j and sells
above it, and each buy/sell pair that completes earns one grid step on the quantity, less two maker fees.

Modes. `neutral` starts flat. `long` first buys at market the quantity of all the sells above the start, so every sell
closes part of that position; `short` is the mirror image. The orders are the same in every mode.
"""

from __future__ import annotations

import random
import re
from dataclasses import dataclass
from decimal import ROUND_CEILING, ROUND_FLOOR, ROUND_HALF_UP, Decimal
from typing import NamedTuple

MAX_GRIDS = 200

# The API's leverage cap adds a reserve of 0.2% x leverage to every resting opening order
# (https://docs.based.trade/differences).
CAP_RESERVE_PER_LEVERAGE = Decimal("0.002")

# Atlas's base fee tier (https://docs.based.trade/differences, "Fees"): assumed when there is no key to read
# GET /fapi/v1/commissionRate.
BASE_MAKER = Decimal("0.00015")
BASE_TAKER = Decimal("0.00045")

ZERO = Decimal(0)


class GridError(ValueError):
    """A grid that can't be placed as asked."""


def dec(x) -> Decimal:
    """A Decimal from a number or a string, without float noise (0.1 stays 0.1)."""
    return x if isinstance(x, Decimal) else Decimal(str(x))


def snap(value: Decimal, step: Decimal, rounding: str = ROUND_HALF_UP) -> Decimal:
    """`value` rounded onto a whole number of `step`s."""
    return (value / step).to_integral_value(rounding=rounding) * step


def fmt(value: Decimal) -> str:
    """Plain decimal text without trailing zeros: 59000, 0.00089."""
    return format(value.normalize(), "f")


def price_text(value: Decimal) -> str:
    """A price for display: 59,433."""
    return f"{value.normalize():,f}"


def money(value: Decimal, places: int = 2) -> str:
    """A quote amount for display: 1,234.56."""
    return f"{value:,.{places}f}"


def pct(fraction: Decimal, places: int = 2) -> str:
    return f"{fraction * 100:.{places}f}%"


@dataclass(frozen=True)
class Market:
    """What the bot needs to know about a market, from ccxt's market structure (GET /fapi/v1/exchangeInfo)."""

    symbol: str  # ccxt's unified symbol, BTC/USDT:USDT
    id: str  # the API's own, BTCUSDT
    base: str
    quote: str
    tick: Decimal  # PRICE_FILTER.tickSize
    step: Decimal  # LOT_SIZE.stepSize
    min_qty: Decimal
    max_qty: Decimal | None
    min_notional: Decimal  # MIN_NOTIONAL.notional
    max_leverage: int

    @classmethod
    def from_ccxt(cls, m: dict) -> Market:
        limits = m.get("limits") or {}
        amount = limits.get("amount") or {}
        cost = limits.get("cost") or {}
        info = m.get("info") or {}
        # exchangeInfo lists the initial margin rate: 2.5 (%) is 40x.
        required = info.get("requiredMarginPercent")
        max_leverage = max(1, int(Decimal(100) / dec(required))) if required else 1
        step = dec(m["precision"]["amount"]).normalize()
        return cls(
            symbol=m["symbol"],
            id=m["id"],
            base=m["base"],
            quote=m["quote"],
            tick=dec(m["precision"]["price"]).normalize(),
            step=step,
            min_qty=dec(amount.get("min") or step),
            max_qty=dec(amount["max"]) if amount.get("max") else None,
            min_notional=dec(cost.get("min") or 0),
            max_leverage=max_leverage,
        )


def grid_levels(lower: Decimal, upper: Decimal, grids: int, spacing: str, tick: Decimal) -> list[Decimal]:
    """The N + 1 prices from `lower` to `upper`, on the tick: equal steps (arithmetic) or equal ratios (geometric)."""
    if not 2 <= grids <= MAX_GRIDS:
        raise GridError(f"--grids must be from 2 to {MAX_GRIDS} (got {grids})")
    if lower <= 0 or upper <= lower:
        raise GridError(f"the range must be two positive prices, lower first (got {fmt(lower)} - {fmt(upper)})")
    levels: list[Decimal] = []
    for i in range(grids + 1):
        if i == 0:
            raw = lower
        elif i == grids:
            raw = upper
        elif spacing == "geometric":
            raw = lower * (upper / lower) ** (Decimal(i) / grids)
        else:
            raw = lower + (upper - lower) * i / grids
        price = snap(raw, tick)
        if levels and price <= levels[-1]:
            raise GridError(
                f"levels {i - 1} and {i} round to the same price ({fmt(price)}) at a tick of {fmt(tick)}: "
                "use fewer grids or a wider range"
            )
        levels.append(price)
    return levels


def start_index(levels: list[Decimal], mark: Decimal) -> int:
    """The level nearest the mark, which starts without an order. The mark must be inside the range."""
    if not levels[0] <= mark <= levels[-1]:
        raise GridError(f"the mark ({fmt(mark)}) is outside the range {fmt(levels[0])} - {fmt(levels[-1])}")
    return min(range(len(levels)), key=lambda i: (abs(levels[i] - mark), i))


def order_qty(market: Market, lowest: Decimal, qty=None, order_usdt=None) -> Decimal:
    """
    The quantity per order: `qty` rounded down to the lot step, or the least quantity worth `order_usdt` at the lowest
    level. Checked against the market's minimum and maximum quantity and its minimum notional.
    """
    if qty is not None:
        q = snap(dec(qty), market.step, ROUND_FLOOR)
    elif order_usdt is not None:
        q = snap(dec(order_usdt) / lowest, market.step, ROUND_CEILING)
    else:
        raise GridError("give the size of each order: --qty or --order-usdt")
    if q < market.min_qty:
        raise GridError(f"{fmt(q)} {market.base} per order is below the minimum of {fmt(market.min_qty)}")
    if market.max_qty is not None and q > market.max_qty:
        raise GridError(f"{fmt(q)} {market.base} per order is above the maximum of {fmt(market.max_qty)}")
    if q * lowest < market.min_notional:
        need = max(market.min_qty, snap(market.min_notional / lowest, market.step, ROUND_CEILING))
        raise GridError(
            f"{fmt(q)} {market.base} at the lowest level ({fmt(lowest)}) is worth {money(q * lowest)} {market.quote}, "
            f"below the minimum notional of {fmt(market.min_notional)}: use at least --qty {fmt(need)}"
        )
    return q


@dataclass
class Plan:
    levels: list[Decimal]
    start: int  # k: the level nearest the mark, left empty
    qty: Decimal
    mode: str
    initial_position: Decimal  # opened at market before the grid: + long, - short
    orders: list[tuple[int, str]]  # (level, "buy" | "sell") placed at the start

    @property
    def grids(self) -> int:
        return len(self.levels) - 1

    def step_range(self) -> tuple[Decimal, Decimal]:
        """The narrowest and widest step between neighbouring levels, as a fraction of the lower one."""
        steps = [(b - a) / a for a, b in zip(self.levels, self.levels[1:])]
        return min(steps), max(steps)


def build_plan(market: Market, lower, upper, grids: int, spacing: str, mode: str, mark, qty=None, order_usdt=None) -> Plan:
    if spacing not in ("arithmetic", "geometric"):
        raise GridError(f"--spacing must be arithmetic or geometric (got {spacing})")
    if mode not in ("neutral", "long", "short"):
        raise GridError(f"--mode must be neutral, long or short (got {mode})")
    levels = grid_levels(dec(lower), dec(upper), grids, spacing, market.tick)
    k = start_index(levels, dec(mark))
    q = order_qty(market, levels[0], qty, order_usdt)
    orders = [(i, "buy" if i < k else "sell") for i in range(len(levels)) if i != k]
    # long: every sell above the start closes part of the position bought at the start; short: every buy below.
    initial = {"neutral": ZERO, "long": (grids - k) * q, "short": -k * q}[mode]
    return Plan(levels=levels, start=k, qty=q, mode=mode, initial_position=initial, orders=orders)


def fee_problem(plan: Plan, maker: Decimal) -> str | None:
    """A grid whose narrowest step can't pay two maker fees loses money on every round trip."""
    narrowest, _ = plan.step_range()
    if narrowest > 2 * maker:
        return None
    return (
        f"the narrowest grid step ({pct(narrowest, 3)}) doesn't cover two maker fees ({pct(2 * maker, 3)}): "
        "every round trip would lose money. Use fewer grids or a wider range"
    )


@dataclass
class CapCheck:
    leverage: int
    start_buy: Decimal  # what the cap counts on each side once the grid is placed
    start_sell: Decimal
    start_equity: Decimal  # the least cross equity for that: max(start_buy, start_sell) / leverage
    range_equity: Decimal  # the least for every order inside the range to fit, the price walked level by level
    range_worst: int  # the level where that is tightest


def cap_check(plan: Plan, mark, leverage: int) -> CapCheck:
    """
    The Based API caps the RESULTING POSITION, per side: the position at the mark, plus every resting order on that
    side at the higher of its price and the mark x (1 + 0.2% x leverage), plus the new order, may not pass cross
    equity x leverage; past it the order is refused with -2027 (https://docs.based.trade/differences). This bot's
    orders are all plain limits, so every one counts.

    The start is checked as placed. Then the price is walked across the range one level at a time, with the grid's
    orders as they would rest there and the PnL the position made getting there (equity moves with it): the least
    equity for which no counter order would be refused anywhere in the range.
    """
    mark = dec(mark)
    lev = Decimal(leverage)
    reserve = 1 + CAP_RESERVE_PER_LEVERAGE * lev
    q, k, levels = plan.qty, plan.start, plan.levels

    def sides(j: int, at: Decimal, position: Decimal) -> tuple[Decimal, Decimal]:
        buys = sum((q * max(p, at) for p in levels[:j]), ZERO)
        sells = sum((q * max(p, at) for p in levels[j + 1 :]), ZERO)
        return max(position, ZERO) * at + buys * reserve, max(-position, ZERO) * at + sells * reserve

    start_buy, start_sell = sides(k, mark, plan.initial_position)
    worst, worst_at = ZERO, k
    for j in range(len(levels)):
        at = mark if j == k else levels[j]
        position = plan.initial_position
        cash = -plan.initial_position * mark
        for c in range(j, k):  # buys filled on the way down: levels k-1 ... j
            position += q
            cash -= q * levels[c]
        for c in range(k + 1, j + 1):  # sells filled on the way up: levels k+1 ... j
            position -= q
            cash += q * levels[c]
        pnl = position * at + cash
        buy, sell = sides(j, at, position)
        need = max(buy, sell) / lev - pnl
        if need > worst:
            worst, worst_at = need, j
    return CapCheck(leverage, start_buy, start_sell, max(start_buy, start_sell) / lev, worst, worst_at)


# ---- Client order ids ----
#
# <prefix>-<run>-<level><B|S>-<seq>, e.g. pygrid-k3x9q-12B-1f. The level and side say where an order belongs, so the bot
# can match what GET openOrders returns to its levels; the run tag (random per process) and the sequence number make
# every id new. Level "M" marks market orders. Binance's rule: at most 36 of [.A-Z:/a-z0-9_-].

PREFIX_RE = re.compile(r"^[A-Za-z0-9]{1,12}$")
_ID_RE = re.compile(r"^([A-Za-z0-9]{1,12})-([a-z0-9]{5})-(\d{1,4}|M)([BS])-([a-z0-9]{1,8})$")
_B36 = "0123456789abcdefghijklmnopqrstuvwxyz"


class ClientId(NamedTuple):
    prefix: str
    run: str
    level: int | str  # a level index, or "M"
    side: str  # "buy" | "sell"
    seq: int


def base36(n: int) -> str:
    out = ""
    while True:
        n, r = divmod(n, 36)
        out = _B36[r] + out
        if n == 0:
            return out


def new_run_tag(rng: random.Random | None = None) -> str:
    rng = rng or random.SystemRandom()
    return "".join(rng.choice(_B36) for _ in range(5))


def client_id(prefix: str, run: str, level: int | str, side: str, seq: int) -> str:
    cid = f"{prefix}-{run}-{level}{'B' if side == 'buy' else 'S'}-{base36(seq)}"
    if len(cid) > 36:
        raise GridError(f"client order id too long: {cid}")
    return cid


def parse_client_id(cid: str | None) -> ClientId | None:
    m = _ID_RE.match(cid or "")
    if not m:
        return None
    level = "M" if m[3] == "M" else int(m[3])
    return ClientId(m[1], m[2], level, "buy" if m[4] == "B" else "sell", int(m[5], 36))
