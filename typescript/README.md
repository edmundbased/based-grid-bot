# Based grid bot: TypeScript

Part of [based-grid-bot](https://github.com/edmundbased/based-grid-bot): see the [top-level README](../README.md) for an
overview and a Python version built on ccxt.

A grid trading bot for perpetuals (BTCUSDT by default) that trades **only through the Based API**, the Binance
USDⓈ-M Futures–compatible API at `api-testnet.based.trade` / `api.based.trade`: signed REST under `/fapi` and the user
data stream. It has no runtime dependencies: Node 22's `fetch`, `WebSocket` and `node:crypto` are all it uses.

**Testnet by default.** `--network mainnet` trades real funds, after a warning and a 10 s countdown (see
[Networks](#networks)). Always run `--dry-run` first.

## What it does

It places a ladder of limit orders between a lower and an upper price and trades the price moving between them:

- The range is split into N grids (N + 1 price levels, equal steps or equal percentages). The level nearest the mark
  at start is left empty; levels below it get a buy, levels above it a sell.
- When a **buy at level i fills**, it places a **sell at level i + 1**; when a **sell at level i fills**, a **buy at
  level i − 1**. Each buy/sell pair that completes earns one grid step on the quantity, less two maker fees.
- **Modes.** `neutral` starts flat: it goes long as the price falls and short as it rises. `long` opens, at market,
  the quantity of the sells above the start (as Binance's long grid does), so every sell closes part of it: the
  position runs from 0 at the top of the range to N × qty at the bottom. `short` is the mirror image.
- **Closing orders are plain GTC limits** by default. They close the grid's position just the same and the leverage
  cap counts them. `--reduce-only` sends them reduce-only instead (the cap then skips them, so a grid needs less
  margin), but on Atlas every reduce-only order placed trims your older orders on the same side, opening ones
  included, so the rest of the grid gets cancelled and re-placed after each fill (see "Safety notes").

It keeps itself honest: it follows the user data stream, reconciles with REST every 30 s, renews a dead-man switch,
paces itself inside the rate limits, and cleans up on exit (below).

## Networks

| `--network` | REST | WebSocket | API keys |
|---|---|---|---|
| `testnet` (default) | `https://api-testnet.based.trade` | `wss://api-testnet.based.trade` | <https://atlas-testnet.based.trade/api-keys> |
| `mainnet` (real funds) | `https://api.based.trade` | `wss://api.based.trade` | <https://atlas.based.one/api-keys> |

- `--network testnet|mainnet`, or `BASED_NETWORK` in the environment (the flag wins). The plan's first lines name the
  network and its API keys page.
- **A key works only on the network it was made on.** If the first signed request is refused with `-2014`/`-2015`, the
  bot says the key may belong to the other network.
- **`--network mainnet` is the opt-in for real funds.** A live mainnet run prints a warning and counts down 10 s before
  it sends anything (cancels, leverage, orders); Ctrl-C during the countdown aborts with nothing sent. `--yes` skips the
  countdown. A dry run never counts down.
- `--base-url` (or `BASED_API_URL`) points the bot at a host of your own; the WebSocket is the same host, or `--ws-url`.
  On the API's own hosts `--base-url` must agree with `--network`, else the bot refuses to start; any other host but
  this machine counts as mainnet. `--allow-mainnet`, the older opt-in, still works for a mainnet `--base-url`; on its
  own it changes nothing.
- The market's rules, the mark and, with a key, the fees, the account and the leverage bracket all come from the network
  the bot runs on; without a key the plan assumes Atlas's base fee tier.

## Get a TRADE API key

Keys are per network: testnet keys at <https://atlas-testnet.based.trade/api-keys>, mainnet keys at
<https://atlas.based.one/api-keys>.

1. Open the network's **API keys page** and **connect the wallet** whose Atlas account the bot should trade. The wallet
   must have enabled trading on Atlas (the app asks the first time you connect) and hold some USDT as margin (testnet
   USDT on the testnet).
2. **Sign in** on the API keys page: the wallet signs a message proving it owns the address (free, no transaction).
3. **Create a key** with permission **TRADE**. Pick **HMAC** (simplest) or **Ed25519** (no shared secret: generate a
   pair with `openssl genpkey -algorithm ed25519 -out based-ed25519.pem` and paste the public key from
   `openssl pkey -in based-ed25519.pem -pubout`). Set an **IP allowlist** with the machine the bot runs on, and an expiry.
   The wallet signs once more, to bind the key's trading key to the account.
4. **Copy the API key and, for HMAC, the secret.** The secret is shown once.

```bash
export BASED_API_KEY=...        # 64 letters and digits
export BASED_API_SECRET=...     # HMAC; or pass --ed25519-key based-ed25519.pem instead
```

The bot reads credentials only from the environment (or the PEM file), never from flags, and never prints them. A
TRADE key can place and cancel orders but can never withdraw. Deleting the key on that page stops it at once (and fires
its countdowns, cancelling the symbol's orders).

## Run it

Node 22 or later (`nvm use` picks it up from `.nvmrc`).

```bash
git clone https://github.com/edmundbased/based-grid-bot.git
cd based-grid-bot/typescript
npm ci    # dev tools only (tsx, TypeScript, vitest, ESLint); the bot itself has no runtime dependencies

# 1. Dry run, no key: prints the plan, checks the filters and what equity the grid needs; sends nothing.
npm run dry-run -- --range-pct 5 --grids 20 --order-usdt 50 --leverage 5

# 2. Dry run with the key exported: also reads the account, fee rates and leverage bracket, and checks the grid fits.
npm run dry-run -- --lower 57000 --upper 63000 --grids 24 --qty 0.001 --leverage 5

# 3. Live, on testnet, with a stop-loss outside the range that closes the position.
npm start -- --lower 57000 --upper 63000 --grids 24 --qty 0.001 --leverage 5 \
  --stop-below 55000 --stop-above 65000 --close-on-stop

# 4. Mainnet (real funds, a mainnet key): the same, with --network mainnet. Dry-run it first.
npm run dry-run -- --network mainnet --lower 57000 --upper 63000 --grids 24 --qty 0.001 --leverage 5
npm start -- --network mainnet --lower 57000 --upper 63000 --grids 24 --qty 0.001 --leverage 5 \
  --stop-below 55000 --stop-above 65000 --close-on-stop
```

`npx tsx src/main.ts <options>` works too. Use `npm ci` rather than `npm install`: npm 10 (the one Node 22 ships)
can fail to resolve this dev-dependency tree from scratch ("Cannot read properties of null (reading 'edgesOut')"), but
installs it fine from the committed lockfile; npm 11 handles both.
Stop it with **Ctrl-C** (or SIGTERM): it cancels its orders, disarms the dead-man switch, closes the position if
`--close-on-exit`, and prints a summary. A second Ctrl-C exits at once and leaves the cleanup to the dead-man switch.

A dry run against the testnet on 2026-11-30 (BTCUSDT's tick is 1 and its lot 0.00001 there; the mark was 59,516):

```text
Based grid bot · testnet · DRY RUN: nothing is placed
  API          https://api-testnet.based.trade (testnet), clock offset +66 ms
  API keys     https://atlas-testnet.based.trade/api-keys (a key works only on the network it was made on)
  Market       BTCUSDT, tick 1, lot 0.00001, min qty 0.00001, min notional 10 USDT, max leverage 40x
  Mark         59,516
  Range        56,540 – 62,492 (±5% around the mark), 20 grids, arithmetic: 0.48%–0.53% a grid
  Mode         neutral: buys below the start, sells above; no position opened at the start
  Each order   0.00089 BTC (≈ 52.97 USDT at the mark); from --order-usdt 50: the least quantity worth that at the lowest level
  ...
     11  SELL          59,814      0.00089           53.23
     10  ·             59,516   (start: no order)
      9  BUY           59,218      0.00089           52.70
  ...
  Needs        cross equity ≥ 236.62 USDT for every order inside the range to fit the cap (start alone: 109.94; tightest: buy side near 62,492)
  Liquidation  equity must be > 19.12 USDT to stay above maintenance margin across the range (worst near 62,492; fees and funding not counted)
```

While it runs, a status line every 15 s:

```text
INFO  mark 59642 | pos 0.00178 BTC | orders 9B/10S | fills 7 | round trips 3 | grid profit +0.7941 | fees≈0.0569 | net≈+0.7372 USDT | equity 1,000.74 | weight 23/2400
```

`grid profit` is realized by matched pairs (each counter order against the order that opened it, at their average
fill prices). `fees` is estimated from `GET /fapi/v1/commissionRate` (maker or taker per fill); the summary also shows
the fees the stream reported.

## Options

Every flag can also be set in the environment as `GRID_<FLAG>` (`--range-pct 5` is `GRID_RANGE_PCT=5`, `--post-only`
is `GRID_POST_ONLY=1`); a flag wins over its variable. `--help` lists them.

| Flag | Default | What |
|---|---|---|
| **Connection** | | |
| `--network NET` | testnet | `testnet` or `mainnet` (also `BASED_NETWORK`): the REST and WebSocket hosts (see [Networks](#networks)). mainnet is real funds. |
| `--base-url URL` | the network's | A custom REST host (also `BASED_API_URL`); must agree with `--network` on the API's own hosts. |
| `--allow-mainnet` | off | The older opt-in, for a `--base-url` on the mainnet (or a custom) host. On its own it changes nothing. |
| `--ws-url URL` | the network's | WebSocket base, if different. |
| `--ed25519-key PATH` | | Ed25519 private key (PEM) to sign with, instead of `BASED_API_SECRET` (also `BASED_API_ED25519_KEY`). |
| `--recv-window MS` | 5000 | `recvWindow` of signed requests. |
| `BASED_API_KEY`, `BASED_API_SECRET` (env) | | The TRADE key; not needed for `--dry-run`. |
| **Grid** | | |
| `--symbol SYMBOL` | BTCUSDT | `BTCUSDT` or Atlas's `BTCUSDT-PERP`. |
| `--lower PRICE --upper PRICE` | | The range, or… |
| `--range-pct PCT` | | …± PCT % around the mark at start. |
| `--grids N` | 20 | Grids (intervals), 2–200; N + 1 levels, N orders resting. |
| `--spacing arithmetic\|geometric` | arithmetic | Equal price steps, or equal percentage steps. |
| `--mode neutral\|long\|short` | neutral | See above. |
| `--qty QTY` | | Quantity per order in BTC, rounded down to the lot step, or… |
| `--order-usdt USDT` | | …the quote per order: the least quantity worth at least that at the lowest level. |
| `--leverage L` | 3 | Set with `POST /fapi/v1/leverage`; whole number up to the market's maximum. Margin is cross. |
| `--post-only` | off | Grid orders as GTX: refused rather than taking liquidity (retried later). |
| `--reduce-only` | off | Send closing orders reduce-only (the cap skips them; Atlas then trims older same-side orders after each fill). |
| `--id-prefix TEXT` | zgrid | `clientOrderId` prefix that marks this bot's orders (1–12 letters/digits). |
| **Safety** | | |
| `--max-position QTY` | the grid's maximum + one order | Largest \|position\| in BTC: opening orders that could pass it are held back; passing it stops the bot. Refuses a grid that would pass it inside its range. |
| `--stop-below PRICE` | | Stop when the mark falls to PRICE (must be below the range). |
| `--stop-above PRICE` | | Stop when the mark rises to PRICE (must be above the range). |
| `--stop-out-of-range` | off | Stop when the mark leaves the range. |
| `--close-on-stop` | off | On a stop, also close the position (reduce-only market). Otherwise the position stays. |
| `--close-on-exit` | off | On Ctrl-C / SIGTERM, also close the position. |
| `--existing-position refuse\|keep\|close` | refuse | When the symbol already has a position at start: refuse; keep it (the grid runs on top, reduce-only off); or close it at market first. |
| `--force` | off | Start even if the grid could pass the leverage cap or near liquidation inside its range (never if the orders placed at the start don't fit). |
| **Run** | | |
| `--dry-run` | off | Print the plan and the checks; send nothing. Needs no key (with one, it also reads the account). |
| `--yes` | off | Mainnet: start without the 10 s countdown (the warning is still printed). |
| `--status-sec S` | 15 | Status line period. |
| `--reconcile-sec S` | 30 | REST reconcile period. |
| `--deadman-sec S` | 60 | `countdownCancelAll` window, renewed every S/3 s; 0 turns it off. |
| `--verbose` | off | Debug log (every order sent, pacing). |

Exit codes: 0 stopped as asked, 1 refused or failed, 2 stopped by a safety stop, 130 a second Ctrl-C.

## How it works

**Start-up.** Clock offset from `GET /fapi/v1/time` (and again on any `-1021`) → `exchangeInfo` (tick, lot, min/max
quantity, min notional, rate limits) → mark (`premiumIndex`) → the plan → account, position, leverage bracket and fee
rates → the checks below → on mainnet, the warning and the 10 s countdown → cancel the bot's own leftover orders (by
`clientOrderId` prefix, `DELETE batchOrders`; never anyone else's) → cross margin → `POST /fapi/v1/leverage` → user
data stream → arm the dead-man switch → open a long/short grid's position at market → place the grid, nearest the
mark first.

**Checks before starting** (the dry run prints them all):

- Every price on the tick, every quantity on the lot and between `minQty`/`maxQty`, every order at or above the minimum
  notional (`--qty` is rounded down to the lot and said so); neighbouring levels can't round to the same price.
- **The leverage cap.** Here leverage is the API's cap on the resulting position: on the order's side, the position at
  the mark plus every resting *opening* order (at the higher of its price and the mark, × (1 + 0.2% × L)) may not pass
  cross equity × L, else `-2027 … at most X more`. Reduce-only orders don't count. The bot walks the price across the
  whole range, with the grid's orders as they would rest at each level and the PnL the position makes or loses getting
  there, and finds the least equity for which nothing it places would be refused: the plan's **Needs** line. It
  refuses to start if the orders placed at the start don't fit, and (unless `--force`) if the grid would pass the cap or
  approach maintenance margin somewhere in its range.
- The narrowest grid step must pay two maker fees, else every round trip loses money.
- The stops must be outside the range; `--max-position` must hold the grid's own maximum.

**Fills.** `ORDER_TRADE_UPDATE` drives everything. Executions are counted by the order's cumulative executed quantity,
so the same fill seen twice (stream, REST, a resync) counts once. **Partial fills** place nothing; the counter order
goes out once the level's quantity has executed in full, for exactly what executed. An order that ends part-filled
without the bot asking (the dead-man switch, self-trade prevention, a manual cancel) is placed again for the rest after
2 s, and the counter order then covers both. If the price runs two levels before a counter order rests (a sell at
i + 1 and then the buy at i − 1 both fill), those two fills are a round trip of their own: the bot books it and goes
back to a buy at i − 1 and a sell at i + 1. When a level is asked for one side while its order for the other is still
working (on its way, or filled with the event still to come), the bot cancels that order and decides on its answer:
filled, it was the level's own fill and its counter goes out as usual; unfilled, the two wants meet as above.

**Client order ids** are `<prefix>-<run>-<level><B|S>-<seq>` (e.g. `zgrid-k3x9q-12B-1f`): the level and side say where
an order belongs, so the bot rebuilds its view from `GET openOrders`; the run tag and sequence make every id new.

**Reconcile** (every `--reconcile-sec`, after a stream reconnect, and on `userStreamResync` with `c: false`): reads
`openOrders` and the position; takes any execution the stream missed; looks up (`GET /fapi/v1/order` by client id) any
order that left the book without an event and applies the final states in the order the orders ended (a missed fill
places its counter); cancels orders with the bot's prefix that no level owns; places levels that are missing. Levels
that changed while it read are left to the next round, so REST and the stream can race without placing anything twice.
A new order whose answer was lost (a dropped connection, `-1007`) keeps its id and is looked up before anything is
placed again: "no such order" counts as never placed only 10 s after the answer was lost (the API itself looks for 5 s
before answering `-1007`), never for an order the exchange acknowledged. A long or short grid reads its position again
before sending more of its opening market order.

**Dead-man switch.** `POST /fapi/v1/countdownCancelAll` with `--deadman-sec` (60 s), renewed every third of it (20 s).
If the bot dies or loses the network, the API cancels the symbol's open orders when it runs out. On a clean exit it is
disarmed with 0, but only once none of the bot's orders are left open; otherwise it stays armed as the backstop.

**Rate limits.** The client reads `X-MBX-USED-WEIGHT-1M`, `X-MBX-ORDER-COUNT-10S/1M` and `X-Based-Writes-Left` from
every answer and waits for the next (clock-aligned) window before going past 80% of the request weight or 40 of the 50
new orders per 10 s, and slows down while the account's write budget is low. On 429 / 418 / `-1008` it waits out
`Retry-After` (those were refused before reaching Atlas): a ban or the IP's request weight holds every request; an
account budget (history reads, new orders, writes) or a busy platform holds only requests of that kind, so the dead-man
switch's renewals and cancels go on. Reads and orders sit out at most 10 s inside a call; a longer wait is left to the
next reconcile or the level's back-off. Steady state is about 50 weight a minute.

**Errors** are logged with the code, what it means, and the API's own message, and never crash the bot: `-2027` (cap)
and `-2019` back the level off from 30 s and `-2022` (reduce-only with nothing to reduce) from 5 s, doubling per refusal
up to 5 min; `-5022` (post-only would take) from 2 s up to 30 s and the collar (`-4016`/`-4024`) from 15 s up to 2 min,
since the price can come straight back; `-1021` resyncs the clock;
`-1003`/`-1008`/`-1015` wait for `Retry-After`. A refused key or signature (`-2014`, `-2015`, `-1022`) stops the bot.

**Exit.** Stop placing → cancel the bot's orders and check they're gone → settle any order whose fate isn't known
(cancel or look it up by client id once the API can no longer be placing it, up to 20 s) and sweep the book again →
close the position if asked (reduce-only market orders) → disarm the dead-man switch, but only if nothing of the bot's
is open or unaccounted for (otherwise it stays armed and cancels the symbol's orders when it runs out) → summary:
fills, round trips, grid profit, fees, the position.

## Safety notes, before a live run

- **Start on testnet.** Mainnet is real money: it takes `--network mainnet`, and a live run there counts down 10 s
  before sending anything (Ctrl-C aborts). Dry-run on mainnet with your mainnet key before the first live run.
- **The dead-man switch is per symbol and per account**: when it fires it cancels **every** open order of the account on
  that symbol, including ones placed by hand or by another bot. Two bots on one account and symbol also share it (one
  disarming it disarms it for both): give each bot its own account, or `--deadman-sec 0` on all but one.
- **One bot per account and symbol.** Self-trade prevention is the wallet's (EXPIRE_MAKER): two bots quoting on one
  account cancel each other's resting orders when they cross. If you must share an account, give each its own
  `--id-prefix`, or each will cancel the other's orders as leftovers.
- **A position at start is refused** unless you say what to do with it (`--existing-position`). After a crash the
  dead-man switch cancels the orders but the position stays; restart with `--existing-position close` or `keep`.
- **`--close-on-exit` / `--close-on-stop` close the whole position on the symbol**, including one kept from before.
- **Stops are the bot's, not the exchange's.** Atlas's stop orders aren't live yet, so a stop works only while the bot
  runs and sees the mark; if it is down, only the dead-man switch acts (and it only cancels orders; it doesn't close).
- **Reduce-only orders trim.** On Atlas, placing a reduce-only order takes quantity off your older orders on the same
  side so that together they never close more than the position, and an order trimmed to nothing is cancelled. On
  Atlas v0.0.4 (seen live on testnet, 2026-11-30) this reaches OPENING orders too: a reduce-only buy against a short
  cancelled an older plain buy. With `--reduce-only`, every counter order after a fill therefore cancels most of the grid's other
  orders on that side, which the bot re-places 2 s later (they lose their place in the queue). That's why closing
  orders are plain limits by default. Orders you place by hand on the same account and symbol are trimmed the same way.
- **Funding** is hourly on Atlas and isn't in the profit figures. Neither is the realized PnL of an unpaired position.
- **Far levels.** Atlas has a wider collar for resting orders than for taking ones; levels far from the mark (the plan
  warns past 25%) may be refused until the price comes closer, and are retried.
- **Liquidation.** The plan's **Liquidation** line is an estimate from the first bracket's maintenance rate; the API's
  own figures are estimates too. Keep equity well above it.

## Development

```bash
npm test               # grid math, the fill state machine, reconcile, the REST client, the bot
npm run typecheck
npm run lint
```

The tests run against a fake exchange (`src/testing.ts`) behind the same interface the REST client implements, so the
engine's behaviour (counter orders, partial fills, missed events, races, refusals) is tested without a network.

| File | What |
|---|---|
| `src/main.ts` | Entry: config, signer, signals. |
| `src/config.ts` | Flags and environment. |
| `src/grid.ts` | Levels, the plan, the leverage-cap walk across the range. |
| `src/engine.ts` | The state machine: levels, fills, counter orders, reconcile. |
| `src/bot.ts` | Start-up, timers, safety stops, exit. |
| `src/rest.ts` | Signed REST client, pacing and retries. |
| `src/stream.ts` | User data stream and mark price, reconnects. |
| `src/rules.ts`, `src/decimal.ts`, `src/ids.ts` | exchangeInfo filters, exact decimals, client order ids. |
| `src/report.ts`, `src/log.ts`, `src/errors.ts` | Output, logging with redaction, error codes. |
