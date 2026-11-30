"""A fake exchange that keeps orders like the Based API does and answers with ccxt structures. No network."""

import asyncio
from decimal import Decimal as D

import ccxt

SYMBOL = "BTC/USDT:USDT"


def api_error(cls, code: int):
    """A ccxt exception as the bot's exchange class raises it: the API's code attached."""
    e = cls(f'binanceusdm {{"code":{code},"msg":"refused"}}')
    e.based_code = code
    return e


class FakeExchange:
    """Keeps orders like the exchange does and answers with ccxt order structures."""

    def __init__(self):
        self.orders: dict[str, dict] = {}
        self.placed: list[dict] = []
        self.cancelled: list[str] = []
        self.place_errors: list = []  # raised by the next create_order calls, in order (None lets one through)
        self.drop_answers = 0  # accept the next N orders but lose the answer
        self.lose_orders = 0  # the next N orders never reach the book, and the answer is lost
        self.instant: set[tuple[float, str]] = set()  # (price, side) that fill as soon as they are placed
        self.market_price = 120.0
        self.t = 0

    async def create_order(self, symbol, type, side, amount, price=None, params=None):
        params = params or {}
        cid = params["newClientOrderId"]
        self.placed.append({"cid": cid, "type": type, "side": side, "amount": amount, "price": price, "params": dict(params)})
        if self.place_errors:
            e = self.place_errors.pop(0)
            if e is not None:
                raise e
        if self.lose_orders:
            self.lose_orders -= 1
            raise ccxt.RequestTimeout("binanceusdm POST /fapi/v1/order timed out")
        self.t += 1
        self.orders[cid] = {
            "id": str(len(self.orders) + 1), "clientOrderId": cid, "symbol": symbol, "type": type, "side": side,
            "amount": D(str(amount)), "price": price, "filled": D(0), "cost": D(0), "status": "open",
            "reduceOnly": bool(params.get("reduceOnly")), "timestamp": self.t, "lastUpdateTimestamp": self.t,
        }
        if type == "market":
            self._execute(cid, None, self.market_price)
        elif (price, side) in self.instant:
            self._execute(cid, None, price)
        if self.drop_answers:
            self.drop_answers -= 1
            raise ccxt.RequestTimeout("binanceusdm POST /fapi/v1/order timed out")
        return self._view(cid)

    async def cancel_order(self, id, symbol, params):
        cid = params["origClientOrderId"]
        self.cancelled.append(cid)
        o = self.orders.get(cid)
        if not o or o["status"] != "open":
            raise api_error(ccxt.OrderNotFound, -2011)
        o["status"] = "canceled"
        return self._view(cid)

    async def fetch_order(self, id, symbol, params):
        cid = params["origClientOrderId"]
        if cid not in self.orders:
            raise api_error(ccxt.OrderNotFound, -2013)
        return self._view(cid)

    async def fetch_open_orders(self, symbol):
        return [self._view(c) for c, o in self.orders.items() if o["status"] == "open"]

    # ---- What the test does to the market ----

    def fill(self, cid, qty=None, price=None) -> dict:
        """Fill (part of) an order; returns the update watch_orders would bring."""
        self._execute(cid, qty, price)
        return self._view(cid)

    def expire(self, cid) -> dict:
        """The exchange ends an order (self-trade prevention, the dead-man switch)."""
        self.orders[cid]["status"] = "expired"
        return self._view(cid)

    def at(self, price, side) -> str:
        return next(c for c, o in self.orders.items() if o["status"] == "open" and o["price"] == price and o["side"] == side)

    def book(self) -> str:
        """The open orders, lowest price first: "110B", or "110Bx0.06" when the quantity isn't 0.1."""
        out = []
        for o in sorted((o for o in self.orders.values() if o["status"] == "open"), key=lambda o: o["price"]):
            left = o["amount"] - o["filled"]
            out.append(f"{o['price']:g}{o['side'][0].upper()}" + ("" if left == D("0.1") else f"x{left.normalize()}"))
        return " ".join(out)

    def _execute(self, cid, qty, price):
        o = self.orders[cid]
        q = D(str(qty)) if qty is not None else o["amount"] - o["filled"]
        o["filled"] += q
        o["cost"] += q * D(str(price if price is not None else o["price"]))
        o["status"] = "closed" if o["filled"] >= o["amount"] else "open"
        self.t += 1
        o["lastUpdateTimestamp"] = self.t

    def _view(self, cid) -> dict:
        o = dict(self.orders[cid])
        o["average"] = float(o["cost"] / o["filled"]) if o["filled"] else None
        o["amount"], o["filled"], o["cost"] = float(o["amount"]), float(o["filled"]), float(o["cost"])
        o["remaining"] = o["amount"] - o["filled"]
        return o


class FakeBotExchange(FakeExchange):
    """Everything else the bot calls: markets, the mark, the account, leverage, the dead-man switch, watch_orders."""

    def __init__(self, position: float = 0.0):
        super().__init__()
        self.position = D(str(position))
        self.countdowns: list[int] = []
        self.leverage: list[int] = []
        self.updates: asyncio.Queue = asyncio.Queue()
        self.markets = {SYMBOL: {
            "symbol": SYMBOL, "id": "BTCUSDT", "base": "BTC", "quote": "USDT",
            "precision": {"amount": 0.001, "price": 1.0},
            "limits": {"amount": {"min": 0.001, "max": 1000.0}, "cost": {"min": 5.0}},
            "info": {"status": "TRADING", "atlasMode": "NORMAL", "requiredMarginPercent": "2.5000"},
        }}

    async def load_markets(self):
        return self.markets

    def market(self, symbol):
        return self.markets[symbol]

    async def fetch_mark_price(self, symbol):
        return {"symbol": symbol, "markPrice": 120.0}

    async def fetch_trading_fee(self, symbol):
        return {"symbol": symbol, "maker": 0.00015, "taker": 0.00045}

    async def fapiPrivateV3GetAccount(self, params=None):  # noqa: N802 - ccxt's implicit method name
        return {"totalCrossWalletBalance": "1000", "totalCrossUnPnl": "0"}

    async def fapiPrivateV2GetPositionRisk(self, params=None):  # noqa: N802
        return [{"symbol": "BTCUSDT", "positionAmt": str(self.position)}]

    async def fapiPrivatePostCountdownCancelAll(self, params):  # noqa: N802
        self.countdowns.append(params["countdownTime"])
        return {"symbol": params["symbol"], "countdownTime": str(params["countdownTime"])}

    async def set_margin_mode(self, mode, symbol):
        raise ccxt.MarginModeAlreadySet('binanceusdm {"code":-4046,"msg":"No need to change margin type."}')

    async def set_leverage(self, leverage, symbol):
        self.leverage.append(leverage)
        return {"leverage": leverage}

    async def watch_orders(self, symbol):
        return [await self.updates.get()]

    async def close(self):
        pass

    def _execute(self, cid, qty, price):
        before = self.orders[cid]["filled"]
        super()._execute(cid, qty, price)
        delta = self.orders[cid]["filled"] - before
        self.position += delta if self.orders[cid]["side"] == "buy" else -delta
