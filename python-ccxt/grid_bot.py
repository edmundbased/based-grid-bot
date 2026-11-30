#!/usr/bin/env python3
"""
A grid bot for BTC perpetuals on the Based API, written with ccxt: the Based API is Binance USDⓈ-M Futures compatible,
so ccxt's `binanceusdm` exchange works against it once its URLs point at Based (https://docs.based.trade).

    python grid_bot.py --dry-run --range-pct 5 --grids 20 --order-usdt 50 --leverage 5
    python grid_bot.py --network mainnet --dry-run --range-pct 5 --grids 20 --order-usdt 50 --leverage 5

Testnet by default; `--network mainnet` trades real funds, after a 10 s countdown (--yes skips it). Credentials come
from the environment only (BASED_API_KEY, BASED_API_SECRET) and are never printed. Exit codes: 0 stopped as asked (or a
dry run that fits), 1 refused or failed, 2 bad options, 130 a second Ctrl-C.
"""

from __future__ import annotations

import argparse
import asyncio
import logging
import os
import re
import signal
import sys
import time
from dataclasses import dataclass, field
from decimal import Decimal
from urllib.parse import urlparse

import ccxt
import ccxt.pro

from engine import GridEngine, api_code, classify, describe
from grid import (
    BASE_MAKER,
    BASE_TAKER,
    PREFIX_RE,
    ZERO,
    CapCheck,
    GridError,
    Market,
    Plan,
    build_plan,
    cap_check,
    dec,
    fee_problem,
    fmt,
    money,
    new_run_tag,
    pct,
    price_text,
)

# The Based API's two networks: REST and WebSocket hosts, and the page where that network's API keys are made.
NETWORKS = {
    "testnet": {"rest": "https://api-testnet.based.trade", "ws": "wss://api-testnet.based.trade", "keys": "https://atlas-testnet.based.trade/api-keys"},
    "mainnet": {"rest": "https://api.based.trade", "ws": "wss://api.based.trade", "keys": "https://atlas.based.one/api-keys"},
}
TESTNET_URL = NETWORKS["testnet"]["rest"]
MAINNET_URL = NETWORKS["mainnet"]["rest"]
MAINNET_COUNTDOWN_S = 10  # seconds to change one's mind before a live mainnet run sends anything
READ_RETRY_S = 1.0  # first pause before a start-up read is tried again (then doubled)
DEFAULT_SYMBOL = "BTC/USDT:USDT"

DEADMAN_MS = 60_000  # countdownCancelAll window...
DEADMAN_RENEW_S = 20  # ...renewed every 20 s
RECONCILE_S = 30
STATUS_S = 15
STREAM_SETTLE_S = 2  # let the user data stream connect before placing

log = logging.getLogger("grid")


# ---- The exchange: ccxt's binanceusdm, pointed at the Based API ----

# ccxt's names for Binance's USDⓈ-M REST roots, and the /fapi version each one is.
FAPI_ROOTS = {"fapiPublic": 1, "fapiPublicV2": 2, "fapiPublicV3": 3, "fapiPrivate": 1, "fapiPrivateV2": 2, "fapiPrivateV3": 3}


class BasedUSDM(ccxt.pro.binanceusdm):
    """
    ccxt's binanceusdm (REST and WebSocket) with two small changes for a host that isn't binance.com:

    - ccxt picks Binance's per-market error map by hostname; every Based API URL is USDⓈ-M futures, so use that map
      (it is what turns -2019 into InsufficientFunds, -2013 into OrderNotFound, ...).
    - Keep the API's own error code and Retry-After on every exception: the bot branches on the code
      (https://docs.based.trade/errors), and -2027 (the leverage cap) is an OperationRejected in ccxt's map.
    """

    def get_exceptions_by_url(self, url, exactOrBroad):  # noqa: N803 - ccxt's signature
        return self.safe_dict(self.exceptions.get("linear", {}), exactOrBroad, {})

    def handle_errors(self, code, reason, url, method, headers, body, response, requestHeaders, requestBody):  # noqa: N803
        try:
            return super().handle_errors(code, reason, url, method, headers, body, response, requestHeaders, requestBody)
        except ccxt.BaseError as e:
            e.based_code = response.get("code") if isinstance(response, dict) else None
            retry_after = next((v for k, v in (headers or {}).items() if k.lower() == "retry-after"), None)
            try:
                e.retry_after = float(retry_after) if retry_after is not None else None
            except ValueError:
                e.retry_after = None
            raise


def make_exchange(base_url: str, ws_base: str | None = None, api_key: str | None = None, secret: str | None = None) -> BasedUSDM:
    ex = BasedUSDM(
        {
            "apiKey": api_key or "",
            "secret": secret or "",
            "enableRateLimit": True,
            "options": {
                "fetchCurrencies": False,  # a spot/margin endpoint the Based API doesn't have
                "adjustForTimeDifference": True,  # sign with the server's clock (GET /fapi/v1/time)
            },
        }
    )
    ex.urls["api"].update({name: f"{base_url}/fapi/v{v}" for name, v in FAPI_ROOTS.items()})
    ex.urls["api"]["fapiData"] = f"{base_url}/futures/data"
    # ccxt.pro opens the user data stream at <ws>/private/ws?listenKey=..., Binance's routed form, which the Based API
    # serves on both networks (https://docs.based.trade/websocket/user-data-streams).
    ex.urls["api"]["ws"]["linear"] = (ws_base or re.sub(r"^http", "ws", base_url)) + "/ws"
    return ex


# ---- Logging, with secrets scrubbed ----


class Redact(logging.Filter):
    """Never print the API key, the secret, a request signature or a listenKey, whatever logs the line."""

    PATTERNS = [
        (re.compile(r"(signature=)[^&\s\"']+"), r"\1***"),
        (re.compile(r"(listenKey=)[^&\s\"']+"), r"\1***"),
        (re.compile(r"(/ws/)[A-Za-z0-9]{20,}"), r"\1***"),
    ]

    def __init__(self, secrets: list[str | None]):
        super().__init__()
        self.secrets = [s for s in secrets if s and len(s) >= 8]

    def scrub(self, text: str) -> str:
        for s in self.secrets:
            text = text.replace(s, "***")
        for pattern, repl in self.PATTERNS:
            text = pattern.sub(repl, text)
        return text

    def filter(self, record: logging.LogRecord) -> bool:
        record.msg, record.args = self.scrub(record.getMessage()), None
        return True


def setup_logging(verbose: bool, secrets: list[str | None]) -> Redact:
    handler = logging.StreamHandler(sys.stdout)
    handler.setFormatter(logging.Formatter("%(asctime)s %(levelname)-7s %(message)s", "%H:%M:%S"))
    redact = Redact(secrets)
    handler.addFilter(redact)
    root = logging.getLogger()
    root.handlers[:] = [handler]
    root.setLevel(logging.WARNING)
    log.setLevel(logging.DEBUG if verbose else logging.INFO)
    return redact


# ---- Options ----


class ConfigError(ValueError):
    """Options that can't be used together."""


def host_kind(base_url: str) -> str:
    """testnet or mainnet (the API's own hosts), local (this machine), or custom."""
    host = urlparse(base_url).hostname or ""
    for name, net in NETWORKS.items():
        if host == urlparse(net["rest"]).hostname:
            return name
    if host in ("localhost", "127.0.0.1", "::1"):
        return "local"
    return "custom"


def network_of(base_url: str) -> str:
    """The network a REST base trades on. A custom host counts as mainnet (real funds): it may be one."""
    kind = host_kind(base_url)
    return "mainnet" if kind == "custom" else kind


def resolve_network(network: str | None, base_url: str | None, allow_mainnet: bool, live: bool) -> tuple[str, str, str, str | None]:
    """
    (network, REST base, WebSocket base, keys page) from --network / BASED_NETWORK and --base-url / BASED_API_URL.
    A --base-url on a known host must agree with an explicit --network; trading on mainnet needs --network mainnet
    (or --allow-mainnet, the older opt-in, with a --base-url).
    """
    if network is not None:
        network = network.strip().lower()
        if network not in NETWORKS:
            raise ConfigError(f"--network must be testnet or mainnet (got {network})")
    if base_url is None:
        net = NETWORKS[network or "testnet"]
        return network or "testnet", net["rest"], net["ws"], net["keys"]
    base_url = base_url.rstrip("/")
    kind = host_kind(base_url)
    if network and kind in NETWORKS and kind != network:
        raise ConfigError(f"--base-url {base_url} is the {kind} API but --network is {network}: drop --base-url (--network picks the host) or make them agree")
    if network == "testnet" and kind == "custom":
        raise ConfigError(f"--base-url {base_url} isn't the testnet host, so it may trade real funds: use --network mainnet with it, or --network testnet without --base-url")
    resolved = "mainnet" if kind == "custom" else kind
    if resolved == "mainnet" and live and network != "mainnet" and not allow_mainnet:
        what = "the mainnet API" if kind == "mainnet" else "not the testnet"
        raise ConfigError(f"{base_url} is {what}: trading there uses real funds. Pass --network mainnet (or --allow-mainnet) to mean it.")
    keys_network = kind if kind in NETWORKS else network
    return resolved, base_url, re.sub(r"^http", "ws", base_url), NETWORKS[keys_network]["keys"] if keys_network else None


def parse_args(argv: list[str] | None = None, env: dict | None = None) -> argparse.Namespace:
    env = os.environ if env is None else env
    p = argparse.ArgumentParser(
        prog="grid_bot.py",
        description="A grid bot for Based API perpetuals, with ccxt. Testnet by default. "
        "Credentials: BASED_API_KEY and BASED_API_SECRET in the environment.",
        epilog=f"API keys: testnet {NETWORKS['testnet']['keys']}, mainnet {NETWORKS['mainnet']['keys']}. "
        "A key works only on the network it was made on.",
    )
    p.add_argument("--network", type=str.lower, choices=list(NETWORKS), default=env.get("BASED_NETWORK") or None,
                   help="testnet (default) or mainnet, which trades real funds (also BASED_NETWORK)")
    p.add_argument("--base-url", default=env.get("BASED_API_URL") or None, help="a custom REST host instead of the network's (also BASED_API_URL)")
    p.add_argument("--allow-mainnet", action="store_true", help="older opt-in, kept as an alias of --network mainnet for a --base-url on the mainnet (or a custom) host")
    p.add_argument("--symbol", default=DEFAULT_SYMBOL, help=f"ccxt symbol (default {DEFAULT_SYMBOL})")
    p.add_argument("--lower", type=Decimal, help="lowest grid price (with --upper)")
    p.add_argument("--upper", type=Decimal, help="highest grid price (with --lower)")
    p.add_argument("--range-pct", type=Decimal, help="or: a range of +/- PCT %% around the mark at start")
    p.add_argument("--grids", type=int, default=20, help="number of grids (intervals), 2-200 (default 20)")
    p.add_argument("--spacing", choices=["arithmetic", "geometric"], default="arithmetic")
    p.add_argument("--mode", choices=["neutral", "long", "short"], default="neutral")
    p.add_argument("--qty", type=Decimal, help="quantity per order in BTC, rounded down to the lot step")
    p.add_argument("--order-usdt", type=Decimal, help="or: USDT per order (the least quantity worth that at the lowest level)")
    p.add_argument("--leverage", type=int, default=3, help="set with POST /fapi/v1/leverage; margin is cross (default 3)")
    p.add_argument("--id-prefix", default="pygrid", help="clientOrderId prefix marking this bot's orders (default pygrid)")
    p.add_argument("--close-on-exit", action="store_true", help="on Ctrl-C, also close the position (reduce-only market)")
    p.add_argument("--dry-run", action="store_true", help="print the plan and the checks; send nothing (needs no key)")
    p.add_argument("--yes", action="store_true", help=f"mainnet: start without the {MAINNET_COUNTDOWN_S} s countdown (Ctrl-C to abort)")
    p.add_argument("--verbose", action="store_true")
    args = p.parse_args(argv)

    try:
        args.network, args.base_url, args.ws_base, args.keys_page = resolve_network(args.network, args.base_url, args.allow_mainnet, live=not args.dry_run)
    except ConfigError as e:
        p.error(str(e))
    args.api_key = (env.get("BASED_API_KEY") or "").strip() or None
    args.api_secret = (env.get("BASED_API_SECRET") or "").strip() or None
    if (args.range_pct is None) == (args.lower is None and args.upper is None):
        p.error("give the range as --lower and --upper, or as --range-pct")
    if args.range_pct is None and (args.lower is None or args.upper is None):
        p.error("--lower and --upper go together")
    if args.range_pct is not None and not 0 < args.range_pct < 90:
        p.error("--range-pct must be between 0 and 90")
    if (args.qty is None) == (args.order_usdt is None):
        p.error("give the size of each order: --qty or --order-usdt, one of them")
    if args.leverage < 1:
        p.error("--leverage must be at least 1")
    if not PREFIX_RE.match(args.id_prefix):
        p.error("--id-prefix must be 1-12 letters or digits")
    if not args.dry_run and not (args.api_key and args.api_secret):
        p.error("set BASED_API_KEY and BASED_API_SECRET (a TRADE key); --dry-run needs none")
    return args


# ---- Reads ----


async def retry_read(what: str, fn, attempts: int = 3):
    """
    A start-up read, which is safe to repeat: tried again on a timeout, a dropped connection or a rate limit (ccxt
    doesn't retry), at most `attempts` times in all. Anything else, and the last failure, is raised.
    """
    for attempt in range(1, attempts + 1):
        try:
            return await fn()
        except ccxt.BaseError as e:
            if attempt == attempts or classify(e) not in ("unknown", "not_sent"):
                raise
            wait = getattr(e, "retry_after", None) or READ_RETRY_S * 2 ** (attempt - 1)
            log.warning(f"{what}: {describe(e)}; again in {wait:.0f} s ({attempt}/{attempts - 1})")
            await asyncio.sleep(wait)


async def read_position(ex: BasedUSDM, market: Market) -> Decimal:
    """The symbol's position, signed (+ long, - short), from GET /fapi/v2/positionRisk."""
    rows = await ex.fapiPrivateV2GetPositionRisk({"symbol": market.id})
    row = next((r for r in rows if r.get("symbol") == market.id), None)
    return dec(row["positionAmt"]) if row else ZERO


async def read_equity(ex: BasedUSDM) -> Decimal:
    """Cross equity, as the leverage cap counts it: cross wallet + cross unrealized PnL (GET /fapi/v3/account)."""
    acct = await ex.fapiPrivateV3GetAccount()
    return dec(acct["totalCrossWalletBalance"]) + dec(acct["totalCrossUnPnl"])


async def arm_deadman(ex: BasedUSDM, market: Market, ms: int) -> None:
    """POST /fapi/v1/countdownCancelAll: cancel the symbol's open orders if not renewed within `ms`; 0 disarms."""
    await ex.fapiPrivatePostCountdownCancelAll({"symbol": market.id, "countdownTime": ms})


# ---- The plan and the checks ----


@dataclass
class Prepared:
    market: Market
    plan: Plan
    cap: CapCheck
    mark: Decimal
    leverage: int
    maker: Decimal
    taker: Decimal
    fees_assumed: bool = True
    equity: Decimal | None = None
    position: Decimal | None = None
    problems: list[str] = field(default_factory=list)
    warnings: list[str] = field(default_factory=list)


async def prepare(ex: BasedUSDM, args: argparse.Namespace) -> Prepared:
    """Everything up to the decision to start; no writes."""
    await retry_read("exchangeInfo", ex.load_markets)  # GET /fapi/v1/exchangeInfo (and /fapi/v1/time for the clock)
    if args.symbol not in ex.markets:
        raise GridError(f"{args.symbol} isn't listed; try {DEFAULT_SYMBOL}")
    raw = ex.market(args.symbol)
    market = Market.from_ccxt(raw)
    mark = dec((await retry_read("premiumIndex", lambda: ex.fetch_mark_price(market.symbol)))["markPrice"])  # GET /fapi/v1/premiumIndex
    if args.range_pct is not None:
        lower, upper = mark * (1 - args.range_pct / 100), mark * (1 + args.range_pct / 100)
    else:
        lower, upper = args.lower, args.upper
    plan = build_plan(market, lower, upper, args.grids, args.spacing, args.mode, mark, args.qty, args.order_usdt)
    leverage = args.leverage
    p = Prepared(market, plan, cap_check(plan, mark, leverage), mark, leverage, BASE_MAKER, BASE_TAKER)

    info = raw.get("info") or {}
    if info.get("status") not in (None, "TRADING"):
        p.problems.append(f"{market.id} is {info.get('status')}, not TRADING")
    if info.get("atlasMode") not in (None, "NORMAL"):
        p.problems.append(f"{market.id} is {info.get('atlasMode')} on Atlas: a grid can't open positions")
    if leverage > market.max_leverage:
        p.problems.append(f"--leverage {leverage} is above {market.id}'s maximum of {market.max_leverage}x")

    if args.api_key and args.api_secret:
        try:
            fee = await retry_read("commissionRate", lambda: ex.fetch_trading_fee(market.symbol))  # the first signed call
        except ccxt.BaseError as e:
            if api_code(e) in (-2014, -2015):
                where = f"this is {args.network}" + (f", whose keys are made at {args.keys_page}" if args.keys_page else "")
                raise GridError(f"{describe(e)}. This key may belong to the other network: keys work only on the network they were made on ({where})") from e
            raise
        p.maker, p.taker, p.fees_assumed = dec(fee["maker"]), dec(fee["taker"]), False
        p.equity = await retry_read("account", lambda: read_equity(ex))
        p.position = await retry_read("positionRisk", lambda: read_position(ex, market))
        if p.position != 0:
            p.problems.append(f"{market.id} already has a position of {fmt(p.position)} {market.base}: close it first")
        need = p.cap.start_equity
        if need > p.equity:
            side = max(p.cap.start_buy, p.cap.start_sell)
            p.problems.append(
                f"the grid doesn't fit the leverage cap: {money(side)} on one side > equity {money(p.equity)} x {leverage} = "
                f"{money(p.equity * leverage)}, so orders past it would be refused -2027. "
                "Use a smaller --qty / --order-usdt, fewer --grids or more --leverage"
            )
        elif p.cap.range_equity > p.equity:
            p.warnings.append(
                f"inside the range the grid would pass the leverage cap (it needs cross equity >= {money(p.cap.range_equity)}, "
                f"the account has {money(p.equity)}): counter orders there would be refused -2027 and the grid would thin out"
            )
    problem = fee_problem(plan, p.maker)
    if problem:
        p.problems.append(problem)
    farthest = max(plan.levels[-1] / mark - 1, 1 - plan.levels[0] / mark)
    if farthest > Decimal("0.25"):
        p.warnings.append(f"levels up to {pct(farthest, 0)} from the mark: the collar may refuse the farthest (-4016/-4024) until the price comes closer")
    if plan.initial_position:
        side = "buy" if plan.initial_position > 0 else "sell"
        p.warnings.append(f"starts with a market {side} of {fmt(abs(plan.initial_position))} {market.base}")
    if args.network == "mainnet":
        p.warnings.append(f"{args.base_url} is MAINNET: real funds")
    return p


def format_plan(p: Prepared, args: argparse.Namespace, title: str) -> str:
    m, plan, cap = p.market, p.plan, p.cap
    q = plan.qty
    lines = [title]

    def row(k: str, v: str) -> None:
        lines.append(f"  {k:<13}{v}")

    lo, hi = plan.step_range()
    steps = pct(lo) if hi - lo < Decimal("0.00005") else f"{pct(lo)}-{pct(hi)}"
    row("API", f"{args.base_url} ({args.network})")
    if args.keys_page:
        row("API keys", f"{args.keys_page} (a key works only on the network it was made on)")
    row("Market", f"{m.symbol} ({m.id}), tick {fmt(m.tick)}, lot {fmt(m.step)}, min notional {fmt(m.min_notional)} {m.quote}, max leverage {m.max_leverage}x")
    row("Mark", price_text(p.mark))
    row("Range", f"{price_text(plan.levels[0])} - {price_text(plan.levels[-1])}, {plan.grids} grids, {args.spacing}: {steps} a grid")
    if plan.mode == "neutral":
        row("Mode", "neutral: buys below the start, sells above; no position opened at the start")
    else:
        row("Mode", f"{plan.mode}: opens {fmt(abs(plan.initial_position))} {m.base} at market first; every {'sell' if plan.mode == 'long' else 'buy'} closes part of it")
    row("Each order", f"{fmt(q)} {m.base} (about {money(q * p.mark)} {m.quote} at the mark), GTC limit, never reduce-only")
    row("Leverage", f"{p.leverage}x cross")
    row("Fees", f"maker {pct(p.maker, 4)}, taker {pct(p.taker, 4)}" + (" (base tier, assumed: no key)" if p.fees_assumed else " (commissionRate)"))
    row("Per grid", f"about {money((lo - 2 * p.maker) * q * p.mark, 4)} {m.quote} a round trip after two maker fees")
    lines.append("")
    lines.append(f"  {'Level':>5}  {'Side':<5} {'Price':>12} {'Qty':>10}")
    sides = dict(plan.orders)
    for i in reversed(range(len(plan.levels))):
        price = price_text(plan.levels[i])
        if i == plan.start:
            lines.append(f"  {i:>5}  {'.':<5} {price:>12}   (start: no order)")
        else:
            lines.append(f"  {i:>5}  {sides[i].upper():<5} {price:>12} {fmt(q):>10}")
    lines.append("")
    row("Cap at start", f"buy side {money(cap.start_buy)}, sell side {money(cap.start_sell)} {m.quote} <= cross equity x {p.leverage}")
    row("Needs", f"cross equity >= {money(cap.start_equity)} {m.quote} to place the grid; >= {money(cap.range_equity)} for every "
        f"counter order inside the range to fit (tightest near {price_text(plan.levels[cap.range_worst])})")
    if p.equity is not None:
        fits = "fits" if p.equity >= cap.range_equity else ("fits at the start" if p.equity >= cap.start_equity else "DOESN'T FIT")
        row("Account", f"cross equity {money(p.equity)} {m.quote}: {fits}")
    else:
        row("Account", "not read (no key): the lines above say what it needs")
    lines += [f"  WARNING      {w}" for w in p.warnings]
    lines += [f"  REFUSED      {x}" for x in p.problems]
    return "\n".join(lines)


# ---- Running ----


class Bot:
    def __init__(self, ex: BasedUSDM, args: argparse.Namespace, prepared: Prepared):
        self.ex, self.args, self.p = ex, args, prepared
        self.market = prepared.market
        self.run = new_run_tag()
        self.engine = GridEngine(ex, self.market, prepared.plan, prefix=args.id_prefix, run=self.run, log=log)
        self.engine.mark = prepared.mark
        self.stop_event = asyncio.Event()
        self.stop_reason = ""
        self.exit_code = 0
        self.deadman_armed = False
        self.started = time.monotonic()
        self.sleep = asyncio.sleep  # the mainnet countdown's clock; tests replace it

    def request_stop(self, reason: str, code: int = 0) -> None:
        if not self.stop_event.is_set():
            self.stop_reason, self.exit_code = reason, code
            log.warning(f"stopping: {reason}")
            self.stop_event.set()

    async def mainnet_countdown(self) -> bool:
        """
        Live on mainnet: a warning, then MAINNET_COUNTDOWN_S seconds to abort with Ctrl-C before anything is sent (none
        with --yes). False if a stop was asked for meanwhile.
        """
        bar = "!" * 78
        print(f"\n{bar}\n  MAINNET: this bot trades REAL MONEY on {self.args.base_url}.\n  Orders, fills and losses are real.\n{bar}\n")
        if self.args.yes:
            log.warning("--yes: starting on mainnet without the countdown")
            return not self.stop_event.is_set()
        for s in range(MAINNET_COUNTDOWN_S, 0, -1):
            if self.stop_event.is_set():
                return False
            log.warning(f"starting on MAINNET in {s} s: Ctrl-C to abort")
            await self.sleep(1)
        return not self.stop_event.is_set()

    async def run_until_stopped(self) -> int:
        if self.args.network == "mainnet" and not await self.mainnet_countdown():
            log.warning("aborted: nothing was sent")
            return self.exit_code
        sym = self.market.symbol
        tasks: list[asyncio.Task] = []
        try:
            left = await self.cancel_own_orders()  # leftovers of an earlier run, found by the clientOrderId prefix
            if left < 0:
                raise GridError("couldn't read the open orders to check for leftovers")
            if left > 0:
                raise GridError(f"{left} of this bot's earlier orders are still open")
            try:
                await self.ex.set_margin_mode("cross", sym)  # POST /fapi/v1/marginType
            except ccxt.MarginModeAlreadySet:
                pass
            except ccxt.BaseError as e:
                if api_code(e) != -4046:  # "No need to change margin type": already cross
                    raise
            await self.ex.set_leverage(self.p.leverage, sym)  # POST /fapi/v1/leverage
            log.info(f"{self.market.id}: cross margin, {self.p.leverage}x")

            tasks.append(asyncio.create_task(self.watch_orders()))
            await asyncio.sleep(STREAM_SETTLE_S)  # the reconcile catches anything sent before it connected

            await arm_deadman(self.ex, self.market, DEADMAN_MS)
            self.deadman_armed = True
            log.info(f"dead-man switch armed: {self.market.id}'s open orders are cancelled if the bot is silent for {DEADMAN_MS // 1000} s")
            tasks.append(asyncio.create_task(self.every(DEADMAN_RENEW_S, self.renew_deadman)))

            initial = self.p.plan.initial_position
            if initial:
                side = "buy" if initial > 0 else "sell"
                filled, avg = await self.engine.market_order(side, abs(initial))
                if filled == 0:
                    raise GridError(f"the market {side} opening the {self.p.plan.mode} grid filled nothing")
                log.info(f"opened {fmt(filled)} {self.p.plan.mode} at {avg:.2f}")
                self.engine.set_entry(filled, avg)

            log.info(f"placing {len(self.p.plan.orders)} orders, nearest the mark first")
            await self.engine.place_missing()
            tasks.append(asyncio.create_task(self.every(RECONCILE_S, self.reconcile)))
            tasks.append(asyncio.create_task(self.every(STATUS_S, self.status)))
        except Exception as e:  # noqa: BLE001 - any start-up failure stops the bot cleanly
            self.request_stop(f"start-up failed: {describe(e)}", 1)
        await self.stop_event.wait()
        for t in tasks:
            t.cancel()
        await asyncio.gather(*tasks, return_exceptions=True)
        await self.shutdown()
        return self.exit_code

    async def every(self, seconds: float, fn) -> None:
        while not self.stop_event.is_set():
            await asyncio.sleep(seconds)
            try:
                await fn()
            except asyncio.CancelledError:
                raise
            except Exception as e:  # noqa: BLE001
                log.warning(f"{fn.__name__}: {describe(e)}")
                if classify(e) == "fatal":
                    self.request_stop(f"the API refused the key: {describe(e)}", 1)
            if self.engine.fatal:
                self.request_stop(f"the API refused the key: {self.engine.fatal}", 1)

    async def watch_orders(self) -> None:
        """Follow fills on the user data stream (ccxt.pro watch_orders); after a drop, reconnect and reconcile."""
        delay = 1
        while not self.stop_event.is_set():
            try:
                orders = await self.ex.watch_orders(self.market.symbol)
                delay = 1
            except asyncio.CancelledError:
                raise
            except Exception as e:  # noqa: BLE001
                log.warning(f"user data stream: {describe(e)}; reconnecting in {delay} s, then reconciling")
                await asyncio.sleep(delay)
                delay = min(delay * 2, 30)
                await self.reconcile()
                continue
            for order in orders:
                await self.engine.on_order(order)

    async def renew_deadman(self) -> None:
        await arm_deadman(self.ex, self.market, DEADMAN_MS)

    async def reconcile(self) -> None:
        try:
            await self.engine.reconcile()
        except Exception as e:  # noqa: BLE001
            log.warning(f"reconcile: {describe(e)}")

    async def status(self) -> None:
        mark = dec((await self.ex.fetch_mark_price(self.market.symbol))["markPrice"])
        self.engine.mark = mark
        position = await read_position(self.ex, self.market)
        buys, sells, waiting = self.engine.counts()
        s = self.engine.stats
        fees = s.volume * self.p.maker
        log.info(
            f"mark {fmt(mark)} | pos {fmt(position)} {self.market.base} | orders {buys}B/{sells}S"
            + (f" +{waiting} waiting" if waiting else "")
            + f" | fills {s.completed} | round trips {s.round_trips} | grid profit {s.grid_profit:+.4f}"
            + f" | fees~{fees:.4f} {self.market.quote}"
        )

    async def cancel_own_orders(self) -> int:
        """Cancel every open order with this bot's prefix (any run); how many are still open after, -1 if unknown."""
        sym, prefix = self.market.symbol, f"{self.args.id_prefix}-"
        for _ in range(3):
            try:
                own = [o for o in await self.ex.fetch_open_orders(sym) if (o.get("clientOrderId") or "").startswith(prefix)]
            except Exception as e:  # noqa: BLE001
                log.warning(f"reading open orders: {describe(e)}")
                await asyncio.sleep(1)
                continue
            if not own:
                return 0
            log.info(f"cancelling {len(own)} order(s) of this bot")
            for o in own:
                try:
                    await self.ex.cancel_order(None, sym, {"origClientOrderId": o["clientOrderId"]})
                except ccxt.OrderNotFound:
                    pass
                except Exception as e:  # noqa: BLE001
                    log.warning(f"cancelling {o['clientOrderId']}: {describe(e)}")
            await asyncio.sleep(0.5)
        try:
            return sum(1 for o in await self.ex.fetch_open_orders(sym) if (o.get("clientOrderId") or "").startswith(prefix))
        except Exception:  # noqa: BLE001
            return -1

    async def close_position(self) -> str:
        """Close the symbol's whole position with reduce-only market orders."""
        closed_any = False
        for _ in range(3):
            position = await read_position(self.ex, self.market)
            if position == 0:
                return "closed" if closed_any else "flat"
            side = "sell" if position > 0 else "buy"
            log.info(f"closing {fmt(position)} {self.market.base}: reduce-only market {side}")
            try:
                filled, _ = await self.engine.market_order(side, abs(position), reduce_only=True)
                closed_any = closed_any or filled > 0
            except Exception as e:  # noqa: BLE001
                log.error(f"closing the position: {describe(e)}")
                await asyncio.sleep(1)
        position = await read_position(self.ex, self.market)
        return "closed" if position == 0 else f"NOT closed: {fmt(position)} {self.market.base} left"

    async def shutdown(self) -> None:
        await self.engine.stop()
        # An order sent whose answer was lost may still land: wait out its grace, then the sweep below catches it.
        pending = self.engine.unacknowledged()
        if pending:
            wait = max(0.0, max(lv.sent_at for lv in pending) + self.engine.grace - time.monotonic())
            log.info(f"{len(pending)} order(s) of unknown fate: waiting {wait:.0f} s before the last sweep")
            await asyncio.sleep(wait)
        left = await self.cancel_own_orders()
        closed = "kept"
        if self.args.close_on_exit:
            try:
                closed = await self.close_position()
            except Exception as e:  # noqa: BLE001
                closed = f"NOT closed: {describe(e)}"
        deadman = "not armed"
        if self.deadman_armed:
            if left == 0:
                try:
                    await arm_deadman(self.ex, self.market, 0)
                    deadman = "disarmed"
                except Exception as e:  # noqa: BLE001
                    deadman = f"disarm failed ({describe(e)}): it cancels {self.market.id}'s open orders when it runs out"
            else:
                deadman = f"LEFT ARMED: it cancels {self.market.id}'s open orders within {DEADMAN_MS // 1000} s"
        try:
            position = fmt(await read_position(self.ex, self.market))
        except Exception:  # noqa: BLE001
            position = "?"
        s = self.engine.stats
        mins, secs = divmod(int(time.monotonic() - self.started), 60)
        print(
            f"\nSummary (ran {mins} min {secs} s; stopped: {self.stop_reason})\n"
            f"  fills {s.completed}, round trips {s.round_trips}, volume {money(s.volume)} {self.market.quote}\n"
            f"  grid profit {s.grid_profit:+.4f} {self.market.quote} before fees (fees about {s.volume * self.p.maker:.4f})\n"
            f"  position {position} {self.market.base} ({closed})"
            + (f"; {fmt(s.unmatched)} filled outside the grid's pairs" if s.unmatched else "")
            + f"\n  orders left open: {left if left >= 0 else 'unknown'}; dead-man switch {deadman}"
        )


async def main_async(args: argparse.Namespace) -> int:
    ex = make_exchange(args.base_url, args.ws_base, args.api_key, args.api_secret)
    try:
        if args.api_key:
            log.info(f"API key {args.api_key[:4]}... on {args.base_url} ({args.network})")
        network = "MAINNET (real funds)" if args.network == "mainnet" else args.network
        title = f"Based grid bot (Python, ccxt) - {network} - " + ("DRY RUN: nothing is placed" if args.dry_run else "LIVE")
        try:
            prepared = await prepare(ex, args)
        except GridError as e:
            log.error(str(e))
            return 1
        print(format_plan(prepared, args, title))
        if args.dry_run:
            print("\nDry run: the bot would refuse to start (above)." if prepared.problems else "\nDry run: the bot would place the orders above. Nothing was sent.")
            return 1 if prepared.problems else 0
        if prepared.problems:
            log.error("refusing to start (above)")
            return 1
        bot = Bot(ex, args, prepared)
        signals = 0

        def on_signal(name: str) -> None:
            nonlocal signals
            signals += 1
            if signals == 1:
                bot.request_stop(name)
                return
            log.error(f"{name} again: exiting now. The dead-man switch cancels {prepared.market.id}'s open orders within {DEADMAN_MS // 1000} s.")
            os._exit(130)

        loop = asyncio.get_running_loop()
        for sig in (signal.SIGINT, signal.SIGTERM):
            loop.add_signal_handler(sig, on_signal, sig.name)
        return await bot.run_until_stopped()
    finally:
        await ex.close()


def main(argv: list[str] | None = None) -> int:
    args = parse_args(argv)
    setup_logging(args.verbose, [args.api_key, args.api_secret])
    try:
        return asyncio.run(main_async(args))
    except ccxt.BaseError as e:
        log.error(describe(e))
        return 1


if __name__ == "__main__":
    sys.exit(main())
