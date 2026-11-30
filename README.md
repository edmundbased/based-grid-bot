# Based grid bot

Open-source grid trading bots for BTC perpetuals on the [Based API](https://docs.based.trade), in two flavours:

- **[`typescript/`](typescript/README.md)**: the full bot. Node 22, no runtime dependencies (built-in `fetch`,
  `WebSocket` and `node:crypto`), with stop-losses, a maximum position, Ed25519 keys and pacing by the rate-limit headers.
- **[`python-ccxt/`](python-ccxt/README.md)**: the same grid in Python on [ccxt](https://github.com/ccxt/ccxt), kept
  short to show how standard Binance tooling works against the Based API.

Both trade on the **testnet by default**. `--network mainnet` trades real money, after a warning and a 10-second
countdown (see [Networks](#networks)).

## What a grid bot does

A grid bot splits a price range into equal steps and rests a limit order on each one: buys below the current price,
sells above it. When a buy fills, it places a sell one step higher; when a sell fills, a buy one step lower. Each
buy/sell pair that completes earns one step on the order's quantity, less two maker fees. It makes money while the
price moves back and forth inside the range, and holds a growing position when the price trends one way: long as it
falls, short as it rises. Below the range it holds the most long; above it, the most short.

These bots:

- place N + 1 levels between a lower and an upper price (or ± a percentage around the mark), with equal price steps
  (arithmetic) or equal percentage steps (geometric), sized by a quantity or a USDT amount per order;
- leave the level nearest the mark empty, rest buys below it and sells above it, and answer every fill with the
  counter order one level away, as a plain GTC limit;
- start `neutral` (flat), or `long` / `short` (opening at market the position the grid then unwinds);
- check before they start that the grid fits the API's leverage cap and the market's filters, and refuse if it doesn't;
- follow fills on the user data stream, reconcile with REST every 30 s, keep a dead-man switch armed, and clean up on
  Ctrl-C.

## The Based API

The Based API is a **Binance USDⓈ-M Futures–compatible** API for the perpetuals on Atlas: the same `/fapi` paths,
parameters, signatures (HMAC-SHA256, or Ed25519), error codes and user data stream, at
`https://api-testnet.based.trade` (testnet) and `https://api.based.trade` (mainnet). Binance futures clients and ccxt's
`binanceusdm` work with nothing but a change of base URL. The differences that matter to a bot (leverage is a cap on
the resulting position, reduce-only orders trim, one-way mode only, hourly funding) are listed under
[Differences from Binance](https://docs.based.trade/differences).

## Networks

| `--network` | REST | WebSocket | API keys |
|---|---|---|---|
| `testnet` (default) | `https://api-testnet.based.trade` | `wss://api-testnet.based.trade` | <https://atlas-testnet.based.trade/api-keys> |
| `mainnet` (real funds) | `https://api.based.trade` | `wss://api.based.trade` | <https://atlas.based.one/api-keys> |

- Pick one with `--network testnet|mainnet` or the `BASED_NETWORK` environment variable; the flag wins. Each bot prints
  the network and its API keys page at the top of its plan.
- **A key works only on the network it was made on.** If the first signed request is refused (`-2014`/`-2015`), the
  bots say the key may belong to the other network.
- **`--network mainnet` is the opt-in for real funds.** A live mainnet run prints a warning and counts down 10 seconds
  before it sends anything (Ctrl-C aborts); `--yes` skips the countdown. Dry runs never count down.
- `--base-url` still points a bot at a host of your own (a proxy, say). On the API's own hosts it must agree with
  `--network`, else the bot refuses to start. Any host but the testnet and this machine counts as mainnet. The older
  `--allow-mainnet` still works, as the opt-in for a mainnet `--base-url`: on its own it changes nothing.
- Market rules (tick, lot, minimum notional), the mark and, with a key, the fees, the account and the leverage cap are read
  from the network the bot runs on. Without a key the plan assumes Atlas's base fee tier.

## Get an API key

Keys are per network: make a testnet key at <https://atlas-testnet.based.trade/api-keys> and a mainnet key at
<https://atlas.based.one/api-keys>.

1. Open the API keys page of the network and **connect the wallet** whose Atlas account the bot should trade (it needs
   trading enabled on Atlas and some USDT as margin: testnet USDT on the testnet).
2. Sign in on that page (the wallet signs a message; no transaction).
3. **Create a key** with permission **TRADE**. Give it an IP allowlist and an expiry if you can.
4. **Copy the API key and the secret.** The secret is shown once.

```bash
export BASED_API_KEY=...       # both bots read the key from the environment only
export BASED_API_SECRET=...
```

A TRADE key can place and cancel orders but never withdraw. Deleting it on the same page stops it at once. More in the
docs: [API keys](https://docs.based.trade/api-keys), [Authentication](https://docs.based.trade/authentication).

## Quick start

```bash
git clone https://github.com/edmundbased/based-grid-bot.git
cd based-grid-bot
```

**TypeScript** (Node 22+):

```bash
cd typescript
npm ci
npm run dry-run -- --range-pct 5 --grids 20 --order-usdt 50 --leverage 5      # no key needed: prints the plan
npm start -- --lower 57000 --upper 63000 --grids 24 --qty 0.001 --leverage 5   # live on testnet, with the key exported

# mainnet: real funds, a mainnet key
npm run dry-run -- --network mainnet --range-pct 5 --grids 20 --order-usdt 50 --leverage 5
npm start -- --network mainnet --lower 57000 --upper 63000 --grids 24 --qty 0.001 --leverage 5
```

**Python with ccxt** (Python 3.10+):

```bash
cd python-ccxt
python3 -m venv .venv && . .venv/bin/activate && pip install -r requirements.txt
python grid_bot.py --dry-run --range-pct 5 --grids 20 --order-usdt 50 --leverage 5
python grid_bot.py --lower 57000 --upper 63000 --grids 24 --qty 0.001 --leverage 5

# mainnet: real funds, a mainnet key
python grid_bot.py --network mainnet --dry-run --range-pct 5 --grids 20 --order-usdt 50 --leverage 5
python grid_bot.py --network mainnet --lower 57000 --upper 63000 --grids 24 --qty 0.001 --leverage 5
```

Start with `--dry-run`: it prints every level, the quantity after rounding to the market's lot, and the cross equity
the grid needs to fit the leverage cap. Stop a running bot with **Ctrl-C**: it cancels its orders, disarms the dead-man
switch (and closes the position, with `--close-on-exit`).

## How they use the API

| Endpoint | What for | TypeScript | Python (ccxt) |
|---|---|---|---|
| `GET /fapi/v1/exchangeInfo` | tick, lot, minimum notional, margin rates (and rate limits) | `exchangeInfo()` | `load_markets()` |
| `GET /fapi/v1/time` | the clock offset for signing | `serverTime()` | `adjustForTimeDifference` |
| `GET /fapi/v1/premiumIndex` | the mark price | `premiumIndex()`, and the `markPrice@1s` stream | `fetch_mark_price()` |
| `GET /fapi/v1/commissionRate` | maker and taker fees (the grid step must pay two maker fees) | `commissionRate()` | `fetch_trading_fee()` |
| `GET /fapi/v3/account`, `GET /fapi/v2/positionRisk` | cross equity for the cap check; the position | `account()`, `positionRisk()` | implicit `fapiPrivateV3GetAccount`, `fapiPrivateV2GetPositionRisk` |
| `GET /fapi/v1/leverageBracket` | the market's maximum leverage | `leverageBracket()` | from `exchangeInfo` |
| `POST /fapi/v1/marginType`, `POST /fapi/v1/leverage` | cross margin, the leverage | `setMarginType()`, `setLeverage()` | `set_margin_mode()`, `set_leverage()` |
| `POST /fapi/v1/order` | grid and counter orders (`LIMIT` GTC with a `newClientOrderId`); `MARKET` to open or close | `placeOrder()` | `create_order()` |
| `DELETE`, `GET /fapi/v1/order` | cancel, or look up an order by its client id | `cancelOrder()`, `getOrder()` | `cancel_order()`, `fetch_order()` |
| `DELETE /fapi/v1/batchOrders` | cancel up to 10 at once | `cancelOrders()` | (one by one) |
| `GET /fapi/v1/openOrders` | reconcile every 30 s; find leftovers by prefix | `openOrders()` | `fetch_open_orders()` |
| `POST /fapi/v1/countdownCancelAll` | the dead-man switch: 60 s, renewed every 20 s, 0 on a clean exit | `countdownCancelAll()` | implicit `fapiPrivatePostCountdownCancelAll` |
| `POST`/`PUT /fapi/v1/listenKey` + the user data stream | fills as they happen (`ORDER_TRADE_UPDATE`) | `wss://…/stream?streams=<listenKey>/btcusdt@markPrice@1s` | `watch_orders()` (`wss://…/private/ws?listenKey=…`) |

Reference: [REST trade endpoints](https://docs.based.trade/rest/trade),
[account endpoints](https://docs.based.trade/rest/account),
[user data streams](https://docs.based.trade/websocket/user-data-streams), [errors](https://docs.based.trade/errors),
[rate limits](https://docs.based.trade/rate-limits).

## Safety notes

- **Testnet first.** Mainnet is real money: it takes `--network mainnet`, and a live run there warns and counts down
  10 s before sending anything. Run `--dry-run`, then a small grid on testnet, and watch a few round trips and a Ctrl-C
  before anything else; then a mainnet `--dry-run` against your real account.
- **Leverage is a cap on the resulting position.** On each side, the position at the mark plus every resting opening
  order (at the higher of its price and the mark, plus a reserve of 0.2% × leverage) plus the new order may not pass
  cross equity × leverage; past it, an order is refused with `-2027`. A grid rests many orders, so it needs more equity
  than its position alone suggests: the dry run's **Needs** line says how much. Both bots refuse a grid that doesn't
  fit as placed. If counter orders somewhere inside the range wouldn't fit, the TypeScript bot refuses (unless
  `--force`) and the Python bot warns.
- **Reduce-only orders trim.** On Atlas, placing a reduce-only order takes quantity off your older orders on the same
  side, and on Atlas v0.0.4 (seen live on testnet, 2026-11-30) that reaches *opening* orders too: one reduce-only
  counter order can cancel much of a grid. So both bots send closing orders as plain limits; the TypeScript bot's
  `--reduce-only` opts in. Orders you place by hand on the same account and symbol are trimmed the same way.
- **The dead-man switch is per symbol and per account.** When it fires (the bot died, or lost the network for 60 s), it
  cancels **every** open order of the account on that symbol, including ones placed by hand or by another bot. It only
  cancels orders; a position stays. Run one bot per account and symbol, and not the TypeScript and the Python bot side
  by side (the TypeScript bot's `--deadman-sec 0` turns its switch off, if you must).
- **Self-trade prevention** is per wallet (expire maker): two bots quoting on one account cancel each other's orders.
- **After a crash** the dead-man switch cancels the orders but the position stays. The Python bot refuses to start
  while the symbol has a position; the TypeScript bot asks you to `--existing-position close` or `keep` it.
- **Keys** come from the environment only and are never printed. Use a TRADE key (it can't withdraw), give it an IP
  allowlist, and never commit a `.env` file (this repository's `.gitignore` excludes `.env` and `*.pem`).
- **Funding** is hourly on Atlas and isn't in the bots' profit figures, nor is the PnL of an unpaired position. Keep
  equity well above what the dry run says the grid needs: a trend through the range builds a position, and with it
  liquidation risk.

**Not financial advice.** These are examples of how to use an API. Trading perpetuals with leverage can lose more than
you expect, quickly. The software is provided "as is", without warranty of any kind (see [LICENSE](LICENSE)); you are
responsible for what it does with your account.

## Status

Both bots were run live on the testnet (Atlas v0.0.4) on 2026-11-30, each against a second account taking the other
side of its orders:

- **TypeScript:** grid round trips, the dead-man switch cancelling every order about 55 s after a `kill -9`, a restart
  with an existing position (`--existing-position keep`), and the Ctrl-C cleanup (orders cancelled, position closed,
  switch disarmed).
- **Python (ccxt):** a grid round trip (sell filled, counter buy placed and filled, the sell put back), the dead-man
  switch cancelling every order about 55 s after a `kill -9`, and the Ctrl-C cleanup.

**Mainnet** (`--network mainnet`) has been dry-run by both bots against the live API's public data (market rules, the
mark), but neither has traded there: we have placed no orders on mainnet.

Both also have offline test suites (vitest and pytest) against fake exchanges, including the network selection and the
mainnet countdown.

## Repository layout

```text
typescript/     the full bot: src/ (with *.test.ts), package.json, README.md
python-ccxt/    grid_bot.py, engine.py, grid.py, tests/, requirements.txt, README.md
SECURITY.md     how to report issues
LICENSE         MIT
```

## Links

- Based API docs: <https://docs.based.trade> ([quick start](https://docs.based.trade/quick-start),
  [differences from Binance](https://docs.based.trade/differences), [changelog](https://docs.based.trade/changelog))
- API keys: testnet <https://atlas-testnet.based.trade/api-keys>, mainnet <https://atlas.based.one/api-keys>
- Issues and security reports: see [SECURITY.md](SECURITY.md)

## License

[MIT](LICENSE). Copyright (c) 2026 Based.
