# Based grid bot: Python with ccxt

The same grid as the [TypeScript bot](../typescript/README.md), written with [ccxt](https://github.com/ccxt/ccxt) to
show that standard Binance tooling trades on the Based API once its URLs point at Based. It keeps the essentials and
stays readable: three modules, about 1,500 lines with their comments.

**Testnet by default.** Any other host needs `--allow-mainnet`. Always run `--dry-run` first.

## Set up

Python 3.10 or later.

```bash
git clone https://github.com/edmundbased/based-grid-bot.git
cd based-grid-bot/python-ccxt
python3 -m venv .venv && . .venv/bin/activate
pip install -r requirements.txt          # ccxt==4.5.91; add -r requirements-dev.txt for the tests
```

## Run it

```bash
# 1. Dry run, no key: prints the plan and what equity the grid needs; sends nothing.
python grid_bot.py --dry-run --range-pct 5 --grids 20 --order-usdt 50 --leverage 5

# 2. With a TRADE key (see the top-level README for how to get one). The dry run then also reads the account,
#    the fee rates and the position, and checks the grid fits the leverage cap.
export BASED_API_KEY=...        # never on the command line, never in a file you commit
export BASED_API_SECRET=...
python grid_bot.py --dry-run --lower 57000 --upper 63000 --grids 24 --qty 0.001 --leverage 5

# 3. Live, on testnet. Ctrl-C cancels its orders and disarms the dead-man switch.
python grid_bot.py --lower 57000 --upper 63000 --grids 24 --qty 0.001 --leverage 5
```

A dry run against the testnet on 2026-11-30 (the level table trimmed):

```text
Based grid bot (Python, ccxt) - DRY RUN: nothing is placed
  API          https://api-testnet.based.trade (testnet)
  Market       BTC/USDT:USDT (BTCUSDT), tick 1, lot 0.00001, min notional 10 USDT, max leverage 40x
  Mark         59,731
  Range        56,744 - 62,718, 20 grids, arithmetic: 0.48%-0.53% a grid
  Mode         neutral: buys below the start, sells above; no position opened at the start
  Each order   0.00089 BTC (about 53.16 USDT at the mark), GTC limit, never reduce-only
  Leverage     5x cross
  Fees         maker 0.0150%, taker 0.0450% (base tier, assumed: no key)
  Per grid     about 0.2387 USDT a round trip after two maker fees

  Level  Side         Price        Qty
     20  SELL        62,718    0.00089
     ...
     11  SELL        60,030    0.00089
     10  .           59,731   (start: no order)
      9  BUY         59,432    0.00089
     ...
      0  BUY         56,744    0.00089

  Cap at start buy side 536.92, sell side 551.69 USDT <= cross equity x 5
  Needs        cross equity >= 110.34 USDT to place the grid; >= 237.47 for every counter order inside the range to fit (tightest near 62,718)
  Account      not read (no key): the lines above say what it needs
```

While it runs, a status line every 15 s:

```text
12:04:31 INFO    mark 59642 | pos 0.00178 BTC | orders 9B/10S | fills 7 | round trips 3 | grid profit +0.7941 | fees~0.0569 USDT
```

| Flag | Default | What |
|---|---|---|
| `--base-url URL` | `https://api-testnet.based.trade` | REST base (also `BASED_API_URL`); the WebSocket is the same host. |
| `--allow-mainnet` | off | Required to trade on any host but the testnet. Real funds. |
| `--symbol` | `BTC/USDT:USDT` | ccxt's unified symbol. |
| `--lower`, `--upper` / `--range-pct` | | The range: two prices, or ± a percentage around the mark at start. |
| `--grids N` | 20 | Intervals, 2–200: N + 1 levels, N orders resting. |
| `--spacing` | arithmetic | `arithmetic` (equal price steps) or `geometric` (equal percentage steps). |
| `--mode` | neutral | `neutral` starts flat; `long` / `short` first open, at market, the position the grid's closing side unwinds. |
| `--qty` / `--order-usdt` | | Quantity per order in BTC (rounded down to the lot), or USDT per order. |
| `--leverage L` | 3 | Set with `set_leverage`; margin is set to cross. |
| `--id-prefix` | pygrid | `clientOrderId` prefix that marks this bot's orders. |
| `--close-on-exit` | off | On Ctrl-C, also close the position with a reduce-only market order. |
| `--dry-run` | off | Print the plan and the checks; send nothing. |
| `--verbose` | off | Debug log. |

Exit codes: 0 stopped as asked (or a dry run that fits), 1 refused or failed, 2 bad options, 130 a second Ctrl-C.

## Pointing ccxt at the Based API

`grid_bot.py` (`make_exchange`) is all it takes:

```python
import ccxt.pro

ex = ccxt.pro.binanceusdm({"apiKey": key, "secret": secret,
                           "options": {"fetchCurrencies": False, "adjustForTimeDifference": True}})
base = "https://api-testnet.based.trade"
for name, v in {"fapiPublic": 1, "fapiPublicV2": 2, "fapiPublicV3": 3,
                "fapiPrivate": 1, "fapiPrivateV2": 2, "fapiPrivateV3": 3}.items():
    ex.urls["api"][name] = f"{base}/fapi/v{v}"
ex.urls["api"]["fapiData"] = f"{base}/futures/data"
ex.urls["api"]["ws"]["linear"] = "wss://api-testnet.based.trade/ws"
```

- `fetchCurrencies: False` skips a spot/margin endpoint the Based API doesn't have.
- ccxt.pro opens the user data stream at `<ws>/private/ws?listenKey=…`, Binance's routed form, which the Based API
  serves ([user data streams](https://docs.based.trade/websocket/user-data-streams)). ccxt gets and renews the
  listenKey itself.
- **Errors.** ccxt picks Binance's per-market error map by hostname, so on another host it falls back to a generic
  map in which `-2027` and `-2019` are plain `ExchangeError`s. The bot's `BasedUSDM` subclass selects the USDⓈ-M map
  (`-2019` → `InsufficientFunds`, `-2013` → `OrderNotFound`, `-5022` → `OrderNotFillable`…) and keeps the API's own
  `code` and `Retry-After` on every exception, because ccxt files `-2027` (the leverage cap) under `OperationRejected`,
  not `InvalidOrder`. Branch on the code ([errors](https://docs.based.trade/errors)).

What it calls:

| ccxt | Based API |
|---|---|
| `load_markets()` | `GET /fapi/v1/exchangeInfo` (tick, lot, minimum notional, margin rates), `GET /fapi/v1/time` |
| `fetch_mark_price()` | `GET /fapi/v1/premiumIndex` |
| `fetch_trading_fee()` | `GET /fapi/v1/commissionRate` |
| `fapiPrivateV3GetAccount()` (implicit) | `GET /fapi/v3/account`: cross equity for the cap check |
| `fapiPrivateV2GetPositionRisk()` (implicit) | `GET /fapi/v2/positionRisk`: the signed position |
| `set_margin_mode("cross")`, `set_leverage()` | `POST /fapi/v1/marginType`, `POST /fapi/v1/leverage` |
| `create_order()` | `POST /fapi/v1/order` (`LIMIT` GTC with `newClientOrderId`; `MARKET` to open or close) |
| `cancel_order()`, `fetch_order()` with `origClientOrderId` | `DELETE` / `GET /fapi/v1/order` |
| `fetch_open_orders()` | `GET /fapi/v1/openOrders` |
| `fapiPrivatePostCountdownCancelAll()` (implicit) | `POST /fapi/v1/countdownCancelAll` |
| `watch_orders()` (ccxt.pro) | `POST`/`PUT /fapi/v1/listenKey` and the user data stream's `ORDER_TRADE_UPDATE` |

## How it works

1. **Plan and checks** (`grid.py`, no network): the levels on the tick, the quantity on the lot, the minimum notional
   at the lowest level, the narrowest step against two maker fees, and the **leverage cap**. The API caps the resulting
   position, per side: the position at the mark, plus the resting orders on that side at the higher of their price and
   the mark × (1 + 0.2% × leverage), plus the new order, may not pass cross equity × leverage, else `-2027`. The bot
   refuses to start if the grid as placed doesn't fit, and warns if counter orders somewhere inside the range wouldn't
   (it walks the price across the range level by level). It also refuses if the symbol already has a position.
2. **Start-up** (`grid_bot.py`): cancel this bot's leftover orders (by `clientOrderId` prefix, never anyone else's) →
   cross margin → leverage → `watch_orders` → arm the dead-man switch → a long or short grid's market order → the grid,
   nearest the mark first.
3. **Fills** (`engine.py`): a filled buy at level i places a sell at i + 1; a filled sell at i, a buy at i − 1. Partial
   fills place nothing until the level's quantity has filled. An order that ends early (self-trade prevention, the
   dead-man switch, a manual cancel) is placed again for the rest after 2 s. If the price runs through a level before
   its counter order rests, the two fills that met there are booked as a round trip of their own and the grid goes back
   to a buy below and a sell above.
4. **Every 30 s a reconcile**: `fetch_open_orders`, then `fetch_order` by client id for any order that left the book
   without an update (a missed fill places its counter), cancel orders with the prefix that no level owns, and place
   what's missing.
5. **Errors**: rate limits (`RateLimitExceeded`, `DDoSProtection`) and refusals (`InsufficientFunds`, `-2027`,
   `InvalidOrder`) back the level off and try again (30 s for the cap, doubling up to 5 min). A timeout or a dropped
   connection (`NetworkError`) means the order may exist: it keeps its client id and is looked up before anything is
   placed again. A refused key (`AuthenticationError`) stops the bot.
6. **Dead-man switch**: `countdownCancelAll` with 60 s, renewed every 20 s. If the bot dies, the API cancels the
   symbol's open orders. On a clean exit it is disarmed (0), but only once none of the bot's orders are left.
7. **Ctrl-C**: stop placing → cancel the bot's orders → close the position if `--close-on-exit` → disarm → summary. A
   second Ctrl-C exits at once and leaves the cleanup to the dead-man switch.

Compared with the TypeScript bot it leaves out: Ed25519 keys, stop-losses, `--max-position`, keeping or closing an
existing position at start, `--post-only`, the opt-in reduce-only closes, and pacing by the rate-limit headers (it
relies on ccxt's rate limiter and backs off on refusals).

## Tests

```bash
pip install -r requirements-dev.txt
python -m pytest
```

No network: the grid math (including a check that the cap figures match the TypeScript bot's on the same grid), the
fill → counter-order logic against a fake exchange, the error mapping, and a whole run (start-up, a fill, Ctrl-C).

| File | What |
|---|---|
| `grid_bot.py` | Entry: options, ccxt pointed at Based, the checks, start-up, timers, exit. |
| `engine.py` | Levels, fills, counter orders, refusals, the reconcile. |
| `grid.py` | Levels, sizes, the plan, the leverage-cap check, client order ids. |
| `tests/` | pytest; `fakes.py` is the fake exchange. |
