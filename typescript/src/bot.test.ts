import { describe, expect, it } from "vitest";
import { GridBot } from "./bot.js";
import { parseConfig } from "./config.js";
import { ApiError } from "./errors.js";
import { memoryLogger } from "./log.js";
import type { StreamHandlers } from "./stream.js";
import { FakeBotApi, settle } from "./testing.js";

const KEYS = { BASED_API_KEY: "k".repeat(64), BASED_API_SECRET: "s".repeat(64) };
/** Levels 100…140 by 10 around a mark of 120, 0.1 BTC an order, 2x. */
const GRID = ["--lower", "100", "--upper", "140", "--grids", "4", "--qty", "0.1", "--leverage", "2"];

function setup(args: string[] = [], opts: { credentials?: boolean; dryRun?: boolean; sleep?: (ms: number) => Promise<void> } = {}) {
  const cfg = parseConfig([...GRID, ...(opts.dryRun ? ["--dry-run"] : []), ...args], opts.credentials === false ? {} : KEYS);
  const api = new FakeBotApi({ credentials: opts.credentials ?? true });
  const log = memoryLogger();
  let handlers: StreamHandlers | undefined;
  const bot = new GridBot(cfg, {
    api,
    log,
    run: "abcde",
    sleep: opts.sleep ?? (async () => {}),
    createStream: (h) => {
      handlers = h;
      return { start: async () => {}, stop: () => {}, isConnected: true };
    },
  });
  return { cfg, api, log, bot, stream: () => handlers! };
}

async function until(cond: () => boolean): Promise<void> {
  for (let i = 0; i < 100 && !cond(); i++) await settle();
  if (!cond()) throw new Error("timed out");
}

const ownOpen = (api: FakeBotApi) =>
  api
    .open()
    .filter((o) => o.clientOrderId.startsWith("zgrid-"))
    .map((o) => `${o.price}${o.side[0]}`)
    .sort();

describe("the bot", () => {
  it("dry run without a key: prints the plan, sends nothing", async () => {
    const { bot, api, log } = setup([], { credentials: false, dryRun: true });
    expect(await bot.dryRun()).toBe(0);
    const out = log.lines.join("\n");
    expect(out).toContain("DRY RUN");
    expect(out).toMatch(/3\s+SELL\s+130\s+0\.1/);
    expect(out).toMatch(/2\s+·\s+120\s+\(start: no order\)/);
    expect(out).toContain("not read (no key)");
    expect(api.placed).toEqual([]);
    expect(api.calls).toEqual([]);
  });

  it("starts: cancels only its own leftovers, sets the leverage, arms the dead-man switch, places the grid; Ctrl-C cleans up", async () => {
    const { bot, api, log, stream } = setup();
    await api.placeOrder({ symbol: "BTCUSDT", side: "BUY", type: "LIMIT", price: "105", quantity: "0.1", newClientOrderId: "zgrid-old01-1B-1" });
    await api.placeOrder({ symbol: "BTCUSDT", side: "BUY", type: "LIMIT", price: "104", quantity: "0.1", newClientOrderId: "manual-1" });
    const done = bot.start();
    await until(() => ownOpen(api).length === 4);
    expect(api.cancelled).toEqual(["zgrid-old01-1B-1"]);
    expect(api.leverages).toEqual([2]);
    expect(api.countdowns).toEqual([60_000]);
    expect(ownOpen(api)).toEqual(["100B", "110B", "130S", "140S"]);

    // A fill on the stream: the counter order goes up one level.
    const buy = api.at(110, "BUY")!;
    const ev = api.fill(buy.clientOrderId);
    stream().onUserEvent({
      e: "ORDER_TRADE_UPDATE",
      o: { s: "BTCUSDT", c: ev.clientOrderId, S: "BUY", X: "FILLED", x: "TRADE", q: "0.1", z: "0.1", ap: "110", l: "0.1", L: "110", n: "0.00165", m: true, t: 7, i: buy.orderId },
    });
    await until(() => ownOpen(api).includes("120S"));

    bot.requestStop("SIGINT", false);
    expect(await done).toBe(0);
    expect(ownOpen(api)).toEqual([]);
    expect(api.open().map((o) => o.clientOrderId)).toEqual(["manual-1"]);
    expect(api.countdowns.at(-1)).toBe(0);
    const out = log.lines.join("\n");
    expect(out).toContain("Summary");
    expect(out).toContain("dead-man switch disarmed");
    expect(out).toMatch(/position 0\.1 BTC \(kept\)/);
    expect(out).not.toContain("s".repeat(64));
  });

  it("keeps the dead-man switch armed when an order's fate can't be settled at exit", async () => {
    const { bot, api, stream, log } = setup();
    const done = bot.start();
    await until(() => ownOpen(api).length === 4);
    // The counter order's answer is lost and nothing can be looked up: it may be on the book.
    api.placeErrors.push(new ApiError(503, -1007, "Timeout waiting for response from Atlas."));
    api.failLookups = new ApiError(503, -1008, "Server is currently overloaded with other requests.");
    const buy = api.at(110, "BUY")!;
    const ev = api.fill(buy.clientOrderId);
    stream().onUserEvent({ e: "ORDER_TRADE_UPDATE", o: { s: "BTCUSDT", c: ev.clientOrderId, S: "BUY", X: "FILLED", x: "TRADE", q: "0.1", z: "0.1", ap: "110", i: buy.orderId } });
    await until(() => api.placed.length === 5);
    bot.requestStop("SIGINT", false);
    expect(await done).toBe(0);
    expect(api.countdowns).toEqual([60_000]);
    expect(log.lines.join("\n")).toMatch(/LEFT ARMED: 1 order\(s\) of unknown fate/);
  });

  it("a stop-loss stops the bot and closes the position with a reduce-only market order", async () => {
    const { bot, api, stream, log } = setup(["--stop-below", "95", "--close-on-stop"]);
    const done = bot.start();
    await until(() => ownOpen(api).length === 4);
    const buy = api.at(110, "BUY")!;
    api.fill(buy.clientOrderId);
    stream().onUserEvent({ e: "ACCOUNT_UPDATE", a: { m: "ORDER", B: [], P: [{ s: "BTCUSDT", pa: "0.1", ep: "110" }] } });
    stream().onMark(94);
    expect(await done).toBe(2);
    expect(api.placed.at(-1)).toMatchObject({ type: "MARKET", side: "SELL", quantity: "0.1", reduceOnly: true });
    expect(api.position).toBeCloseTo(0);
    expect(ownOpen(api)).toEqual([]);
    expect(log.lines.join("\n")).toMatch(/stop-loss: the mark 94 reached 95/);
  });

  it("refuses to start when the grid can't fit the leverage cap, and sends nothing", async () => {
    const { bot, api, log } = setup();
    api.equity = 10; // the grid needs about 15 at 2x
    expect(await bot.start()).toBe(1);
    expect(log.lines.join("\n")).toMatch(/REFUSED .*leverage cap/);
    expect(api.placed).toEqual([]);
    expect(api.leverages).toEqual([]);
    expect(api.countdowns).toEqual([]);
  });

  it("refuses a symbol that already has a position, unless told what to do with it", async () => {
    const { bot, api, log } = setup();
    api.position = 0.05;
    expect(await bot.start()).toBe(1);
    expect(log.lines.join("\n")).toMatch(/already has a position of 0\.05 BTC/);
    expect(api.placed).toEqual([]);
  });

  it("--existing-position close closes it at market before placing the grid", async () => {
    const { bot, api } = setup(["--existing-position", "close"]);
    api.position = 0.05;
    const done = bot.start();
    await until(() => ownOpen(api).length === 4);
    expect(api.placed[0]).toMatchObject({ type: "MARKET", side: "SELL", quantity: "0.05", reduceOnly: true });
    expect(api.position).toBeCloseTo(0);
    bot.requestStop("SIGTERM", false);
    expect(await done).toBe(0);
  });

  it("by default a long grid's closing sells are plain limits (Atlas trims older same-side orders for reduce-only ones)", async () => {
    const { bot, api } = setup(["--mode", "long", "--close-on-exit"]);
    const done = bot.start();
    await until(() => ownOpen(api).length === 4);
    expect(api.open().filter((o) => o.side === "SELL").some((o) => o.reduceOnly)).toBe(false);
    bot.requestStop("SIGINT", true);
    expect(await done).toBe(0);
  });

  it("a long grid buys its position first, then rests reduce-only sells (--reduce-only); --close-on-exit sells it back", async () => {
    const { bot, api } = setup(["--mode", "long", "--close-on-exit", "--reduce-only"]);
    const done = bot.start();
    await until(() => ownOpen(api).length === 4);
    expect(api.placed[0]).toMatchObject({ type: "MARKET", side: "BUY", quantity: "0.2" });
    expect(api.open().filter((o) => o.side === "SELL").every((o) => o.reduceOnly)).toBe(true);
    bot.requestStop("SIGINT", true);
    expect(await done).toBe(0);
    expect(api.placed.at(-1)).toMatchObject({ type: "MARKET", side: "SELL", quantity: "0.2", reduceOnly: true });
    expect(api.position).toBeCloseTo(0);
  });
});

describe("mainnet", () => {
  /** Writes the fake exchange has seen: cancels, leverage, the dead-man switch, orders. */
  const writes = (api: FakeBotApi) => api.cancelled.length + api.leverages.length + api.countdowns.length + api.placed.length;

  it("dry run: says MAINNET and the network's keys page, and counts nothing down", async () => {
    const sleeps: number[] = [];
    const { bot, log } = setup(["--network", "mainnet"], { credentials: false, dryRun: true, sleep: async (ms) => void sleeps.push(ms) });
    expect(await bot.dryRun()).toBe(0);
    const out = log.lines.join("\n");
    expect(out).toContain("Based grid bot · MAINNET (real funds) · DRY RUN");
    expect(out).toContain("https://api.based.trade (mainnet)");
    expect(out).toContain("API keys     https://atlas.based.one/api-keys");
    expect(out).not.toContain("Ctrl-C to abort");
    expect(sleeps).toEqual([]);
  });

  it("testnet: says so, with the testnet keys page, and starts without a countdown", async () => {
    const { bot, api, log } = setup([], { dryRun: false });
    const done = bot.start();
    await until(() => api.placed.length === 4);
    const out = log.lines.join("\n");
    expect(out).toContain("Based grid bot · testnet · LIVE");
    expect(out).toContain("API keys     https://atlas-testnet.based.trade/api-keys");
    expect(out).not.toContain("REAL MONEY");
    bot.requestStop("SIGINT", false);
    expect(await done).toBe(0);
  });

  it("live: warns, then counts down 10 s before anything is sent", async () => {
    const seen: Array<{ ms: number; writes: number }> = [];
    const box: { api?: FakeBotApi } = {};
    const t = setup(["--network", "mainnet"], { sleep: async (ms) => void seen.push({ ms, writes: writes(box.api!) }) });
    const api = (box.api = t.api);
    const done = t.bot.start();
    await until(() => api.placed.length === 4);
    const out = t.log.lines.join("\n");
    expect(out).toContain("MAINNET: this bot trades REAL MONEY on https://api.based.trade");
    expect(out).toContain("starting on MAINNET in 10 s: Ctrl-C to abort");
    expect(out).toContain("starting on MAINNET in 1 s");
    expect(seen.slice(0, 10)).toEqual(Array.from({ length: 10 }, () => ({ ms: 1000, writes: 0 })));
    t.bot.requestStop("SIGINT", false);
    expect(await done).toBe(0);
  });

  it("Ctrl-C during the countdown aborts with nothing sent", async () => {
    let calls = 0;
    const box: { bot?: GridBot } = {};
    const t = setup(["--network", "mainnet"], {
      sleep: async () => {
        if (++calls === 3) box.bot!.requestStop("SIGINT", true);
      },
    });
    box.bot = t.bot;
    expect(await t.bot.start()).toBe(0);
    expect(writes(t.api)).toBe(0);
    expect(t.log.lines.join("\n")).toContain("aborted: nothing was sent");
  });

  it("--yes skips the countdown but not the warning", async () => {
    const sleeps: number[] = [];
    const { bot, api, log } = setup(["--network", "mainnet", "--yes"], { sleep: async (ms) => void sleeps.push(ms) });
    const done = bot.start();
    await until(() => api.placed.length === 4);
    const out = log.lines.join("\n");
    expect(out).toContain("REAL MONEY");
    expect(out).not.toContain("Ctrl-C to abort");
    expect(sleeps.filter((ms) => ms === 1000)).toEqual([]);
    bot.requestStop("SIGINT", false);
    expect(await done).toBe(0);
  });

  it("a key refused on the first signed call may belong to the other network", async () => {
    const { bot, api } = setup(["--network", "mainnet"], { dryRun: true });
    api.account = async () => {
      throw new ApiError(401, -2015, "Invalid API-key, IP, or permissions for action.");
    };
    await expect(bot.dryRun()).rejects.toThrow(/may belong to the other network: keys work only on the network they were made on \(this is mainnet, whose keys are made at https:\/\/atlas\.based\.one\/api-keys\)/);
  });
});
