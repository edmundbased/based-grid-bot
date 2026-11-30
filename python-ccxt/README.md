# Based grid bot: Python with ccxt

The same grid as the [TypeScript bot](../typescript/README.md), written with [ccxt](https://github.com/ccxt/ccxt) to
show that standard Binance tooling trades on the Based API once its URLs point at Based. It keeps the essentials and
stays readable: three modules, about 1,500 lines with their comments.

**Testnet by default.** `--network mainnet` trades real funds, after a warning and a 10 s countdown (see
[Networks](#networks)). Always run `--dry-run` first.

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

# 4. Mainnet (real funds, a mainnet key): the same with --network mainnet. Dry-run it first.
python grid_bot.py --network mainnet --dry-run --lower 57000 --upper 63000 --grids 24 --qty 0.001 --leverage 5
python grid_bot.py --network mainnet --lower 57000 --upper 63000 --grids 24 --qty 0.001 --leverage 5
```

## Networks

| `--network` | REST | WebSocket (ccxt.pro) | API keys |
|---|---|---|---|
| `testnet` (default) | `https://api-testnet.based.trade` | `wss://api-testnet.based.trade/private/ws?listenKey=…` | <https://atlas-testnet.based.trade/api-keys> |
| `mainnet` (real funds) | `https://api.based.trade` | `wss://api.based.trade/private/ws?listenKey=…` | <https://atlas.based.one/api-keys> |

- `--network testnet|mainnet`, or `BASED_NETWORK` (the flag wins). The plan's first lines name the network and its API
  keys page. **A key works only on the network it was made on**: if the first signed call is refused (`-2014`/`-2015`),
  the bot says the key may belong to the other network.
- **`--network mainnet` is the opt-in for real funds.** A live mainnet run prints a warning and counts down 10 s before
  it sends anything; Ctrl-C during the countdown aborts with nothing sent, and `--yes` skips it. Dry runs never count
  down.
- `--base-url` (or `BASED_API_URL`) points the bot at a host of your own. On the API's own hosts it must agree with
  `--network`, else the bot refuses to start; any other host but this machine counts as mainnet. `--allow-mainnet`, the
  older opt-in, still works for a mainnet `--base-url`; on its own it changes nothing.

A dry run against the testnet on 2026-11-30 (the level table trimmed):

```text
Based grid bot (Python, ccxt) - testnet - DRY RUN: nothing is placed
  API          https://api-testnet.based.trade (testnet)
  API keys     https://atlas-testnet.based.trade/api-keys (a key works only on the network it was made on)
  Market       BTC/USDT:USDT (BTCUSDT), tick 1, lot 0.00001, min notional 10 USDT, max leverage 40x
  Mark         59,381
  Range        56,412 - 62,350, 20 grids, arithmetic: 0.48%-0.53% a grid
  Mode         neutral: buys below the start, sells above; no position opened at the start
  Each order   0.00089 BTC (about 52.85 USDT at the mark), GTC limit, never reduce-only
  Leverage     5x cross
  Fees         maker 0.0150%, taker 0.0450% (base tier, assumed: no key)
  Per grid     about 0.2371 USDT a round trip after two maker fees

  Level  Side         Price        Qty
     20  SELL        62,350    0.00089
     ...
     11  SELL        59,678    0.00089
     10  .           59,381   (start: no order)
      9  BUY         59,084    0.00089
     ...
      0  BUY         56,412    0.00089

  Cap at start buy side 533.78, sell side 548.45 USDT <= cross equity x 5
  Needs        cross equity >= 109.69 USDT to place the grid; >= 236.08 for every counter order inside the range to fit (tightest near 62,350)
  Account      not read (no key): the lines above say what it needs
```

While it runs, a status line every 15 s:

```text
12:04:31 INFO    mark 59642 | pos 0.00178 BTC | orders 9B/10S | fills 7 | round trips 3 | grid profit +0.7941 | fees~0.0569 USDT
```

| Flag | Default | What |
|---|---|---|
| `--network NET` | testnet | `testnet` or `mainnet` (also `BASED_NETWORK`): picks the REST and WebSocket hosts. mainnet is real funds. |
| `--base-url URL` | the network's | A custom REST host (also `BASED_API_URL`); the WebSocket is the same host. |
| `--allow-mainnet` | off | The older opt-in, for a `--base-url` on the mainnet (or a custom) host. On its own it changes nothing. |
| `--yes` | off | Mainnet: start without the 10 s countdown (the warning is still printed). |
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
base, ws = "https://api-testnet.based.trade", "wss://api-testnet.based.trade"   # mainnet: api.based.trade
for name, v in {"fapiPublic": 1, "fapiPublicV2": 2, "fapiPublicV3": 3,
                "fapiPrivate": 1, "fapiPrivateV2": 2, "fapiPrivateV3": 3}.items():
    ex.urls["api"][name] = f"{base}/fapi/v{v}"
ex.urls["api"]["fapiData"] = f"{base}/futures/data"
ex.urls["api"]["ws"]["linear"] = f"{ws}/ws"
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
2. **Start-up** (`grid_bot.py`): on mainnet, the warning and the 10 s countdown → cancel this bot's leftover orders (by `clientOrderId` prefix, never anyone else's) →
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
fill → counter-order logic against a fake exchange, the error mapping, the network options, the mainnet countdown, and
a whole run (start-up, a fill, Ctrl-C).

| File | What |
|---|---|
| `grid_bot.py` | Entry: options, ccxt pointed at Based, the checks, start-up, timers, exit. |
| `engine.py` | Levels, fills, counter orders, refusals, the reconcile. |
| `grid.py` | Levels, sizes, the plan, the leverage-cap check, client order ids. |
| `tests/` | pytest; `fakes.py` is the fake exchange. |
