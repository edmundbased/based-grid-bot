import { describe, expect, it } from "vitest";
import type { ApiOrder } from "./api.js";
import { GridEngine, refusalBackoff, updateFromEvent } from "./engine.js";
import { ApiError } from "./errors.js";
import { buildPlan, type Mode } from "./grid.js";
import { parseClientOrderId } from "./ids.js";
import { memoryLogger } from "./log.js";
import { FakeClock, FakeExchange, settle, testRules } from "./testing.js";

/** Levels 100, 110, 120, 130, 140; the mark at 120 (level 2, the gap); 0.1 BTC an order. */
function setup(opts: { mode?: Mode; reduceOnly?: boolean; maxPositionSteps?: number } = {}) {
  const rules = testRules();
  const plan = buildPlan({ lower: 100, upper: 140, grids: 4, spacing: "arithmetic", mode: opts.mode ?? "neutral", qty: 0.1, reduceOnlyCloses: opts.reduceOnly ?? true }, rules, 120);
  const ex = new FakeExchange();
  const clock = new FakeClock();
  const log = memoryLogger();
  const fatal: string[] = [];
  const engine = new GridEngine({
    plan,
    rules,
    api: ex,
    log,
    prefix: "t",
    run: "abcde",
    postOnly: false,
    makerRate: 0.00015,
    takerRate: 0.00045,
    maxPositionSteps: opts.maxPositionSteps ?? 1_000,
    now: clock.now,
    sleep: clock.sleep,
    schedule: clock.schedule,
    onFatal: (r) => fatal.push(r),
  });
  return { rules, plan, ex, clock, log, engine, fatal };
}

/** The open orders, lowest price first: "110B" or "120S/r" (reduce-only), with the quantity when it isn't 0.1. */
function book(ex: FakeExchange): string {
  return ex
    .open()
    .sort((a, b) => Number(a.price) - Number(b.price))
    .map((o) => `${o.price}${o.side[0]}${o.reduceOnly ? "/r" : ""}${Number(o.origQty) - Number(o.executedQty) !== 0.1 ? `:${(Number(o.origQty) - Number(o.executedQty)).toFixed(3)}` : ""}`)
    .join(" ");
}

const at = (ex: FakeExchange, price: number, side: "BUY" | "SELL"): ApiOrder => {
  const o = ex.at(price, side);
  if (!o) throw new Error(`no ${side} at ${price}; book: ${book(ex)}`);
  return o;
};

async function started(opts: Parameters<typeof setup>[0] = {}) {
  const s = setup(opts);
  s.engine.start();
  await settle();
  return s;
}

describe("placing the grid", () => {
  it("places every level but the start, nearest the mark first, level and side in the client id", async () => {
    const { ex, engine } = await started();
    expect(ex.placed.map((o) => o.price)).toEqual(["110", "130", "100", "140"]);
    expect(book(ex)).toBe("100B 110B 130S 140S");
    for (const o of ex.placed) {
      expect(o).toMatchObject({ type: "LIMIT", timeInForce: "GTC", quantity: "0.1", newOrderRespType: "RESULT", reduceOnly: false });
      const id = parseClientOrderId(o.newClientOrderId)!;
      expect(id).toMatchObject({ prefix: "t", run: "abcde", side: o.side });
      expect(Number(o.price)).toBe(100 + 10 * (id.level as number));
    }
    expect(engine.snapshot()).toMatchObject({ buys: 2, sells: 2, waiting: 0 });
  });

  it("sends GTX when post-only", async () => {
    const s = setup();
    const engine = new GridEngine({ ...engineOptions(s), postOnly: true });
    engine.start();
    await settle();
    expect(s.ex.placed.every((o) => o.timeInForce === "GTX")).toBe(true);
  });
});

function engineOptions(s: ReturnType<typeof setup>) {
  return {
    plan: s.plan,
    rules: s.rules,
    api: s.ex,
    log: s.log,
    prefix: "t",
    run: "abcde",
    postOnly: false,
    makerRate: 0.00015,
    takerRate: 0.00045,
    maxPositionSteps: 1_000,
    now: s.clock.now,
    sleep: s.clock.sleep,
    schedule: s.clock.schedule,
  };
}

describe("fills and counter orders", () => {
  it("a filled buy places a sell one level up; that sell filling places the buy again: one round trip", async () => {
    const { ex, engine } = await started();
    engine.onOrderUpdate(ex.fill(at(ex, 110, "BUY").clientOrderId));
    await settle();
    // The sell at 120 closes the long the buy opened: reduce-only.
    expect(book(ex)).toBe("100B 120S/r 130S 140S");
    engine.onOrderUpdate(ex.fill(at(ex, 120, "SELL").clientOrderId));
    await settle();
    expect(book(ex)).toBe("100B 110B 130S 140S");
    const { stats } = engine.snapshot();
    expect(stats).toMatchObject({ fills: 2, completed: 2, roundTrips: 1 });
    expect(stats.gridProfit).toBeCloseTo(1); // (120 − 110) × 0.1
    expect(stats.volume).toBeCloseTo(23);
    expect(stats.feesEstimated).toBeCloseTo(23 * 0.00015);
    expect(stats.feesReported).toBeCloseTo(23 * 0.00015);
    expect(engine.snapshot().expectedSteps).toBe(0);
  });

  it("a filled sell places a buy one level down, reduce-only (it closes the short)", async () => {
    const { ex, engine } = await started();
    engine.onOrderUpdate(ex.fill(at(ex, 130, "SELL").clientOrderId));
    await settle();
    expect(book(ex)).toBe("100B 110B 120B/r 140S");
    engine.onOrderUpdate(ex.fill(at(ex, 140, "SELL").clientOrderId));
    await settle();
    expect(book(ex)).toBe("100B 110B 120B/r 130B/r");
    expect(engine.snapshot().expectedSteps).toBe(-200);
  });

  it("waits for FILLED: a partial fill places nothing, then the counter covers the whole order, once", async () => {
    const { ex, engine } = await started();
    const buy = at(ex, 110, "BUY").clientOrderId;
    const placed = ex.placed.length;
    engine.onOrderUpdate(ex.fill(buy, 0.04));
    await settle();
    expect(ex.placed.length).toBe(placed);
    expect(engine.snapshot().expectedSteps).toBe(40);
    const last = ex.fill(buy, 0.06);
    engine.onOrderUpdate(last);
    engine.onOrderUpdate(last); // the same event twice
    engine.onOrderUpdate({ ...last, execType: undefined, tradeId: undefined }); // and as REST read it
    await engine.reconcile();
    await settle();
    expect(ex.placed.length).toBe(placed + 1);
    expect(ex.placed.at(-1)).toMatchObject({ side: "SELL", price: "120", quantity: "0.1", reduceOnly: true });
    expect(engine.snapshot().stats.fills).toBe(2);
    expect(engine.snapshot().expectedSteps).toBe(100);
  });

  it("an order ended part-filled (the dead-man switch, self-trade prevention) is placed again for the rest; the counter covers both", async () => {
    const { ex, engine, clock } = await started();
    const first = at(ex, 110, "BUY").clientOrderId;
    engine.onOrderUpdate(ex.fill(first, 0.04));
    engine.onOrderUpdate(ex.expire(first));
    await settle();
    expect(book(ex)).toBe("100B 130S 140S");
    clock.advance(2_100);
    await settle();
    expect(book(ex)).toBe("100B 110B:0.060 130S 140S");
    const second = at(ex, 110, "BUY").clientOrderId;
    expect(second).not.toBe(first);
    engine.onOrderUpdate(ex.fill(second));
    await settle();
    expect(book(ex)).toBe("100B 120S/r 130S 140S");
    expect(ex.placed.at(-1)!.quantity).toBe("0.1");
  });

  it("an order cancelled with nothing executed is placed again whole", async () => {
    const { ex, engine, clock } = await started();
    engine.onOrderUpdate(ex.expire(at(ex, 140, "SELL").clientOrderId, "EXPIRED"));
    clock.advance(2_100);
    await settle();
    expect(book(ex)).toBe("100B 110B 130S 140S");
  });

  it("ignores other bots' and earlier runs' orders on the stream", async () => {
    const { ex, engine } = await started();
    const placed = ex.placed.length;
    engine.onOrderUpdate({ clientOrderId: "other-abcde-1B-1", side: "BUY", status: "FILLED", origQty: "0.1", executedQty: "0.1", avgPrice: "110" });
    engine.onOrderUpdate({ clientOrderId: "t-zzzzz-1B-1", side: "BUY", status: "FILLED", origQty: "0.1", executedQty: "0.1", avgPrice: "110" });
    engine.onOrderUpdate({ clientOrderId: "0x3f2a9c1b00000000000000000000beef", side: "BUY", status: "FILLED", origQty: "0.1", executedQty: "0.1", avgPrice: "110" });
    await settle();
    expect(ex.placed.length).toBe(placed);
    expect(engine.snapshot().stats.fills).toBe(0);
  });
});

describe("reconcile", () => {
  it("finds a fill the stream missed (the order is gone from openOrders) and places its counter", async () => {
    const { ex, engine, clock } = await started();
    const buy = at(ex, 110, "BUY").clientOrderId;
    ex.fill(buy); // no event reaches the engine
    clock.advance(10_001);
    const r = await engine.reconcile();
    await settle();
    expect(r).toMatchObject({ lookedUp: 1, stray: 0 });
    expect(ex.lookups).toEqual([buy]);
    expect(book(ex)).toBe("100B 120S/r 130S 140S");
    expect(engine.snapshot().positionSteps).toBe(100);
  });

  it("credits a partial fill it sees in openOrders without placing anything, and doesn't count it twice", async () => {
    const { ex, engine } = await started();
    const buy = at(ex, 110, "BUY").clientOrderId;
    ex.fill(buy, 0.04);
    const placed = ex.placed.length;
    await engine.reconcile();
    await settle();
    expect(ex.placed.length).toBe(placed);
    expect(engine.snapshot().expectedSteps).toBe(40);
    engine.onOrderUpdate(ex.fill(buy, 0.06));
    await settle();
    expect(engine.snapshot().expectedSteps).toBe(100);
    expect(ex.placed.at(-1)).toMatchObject({ side: "SELL", price: "120", quantity: "0.1" });
  });

  it("an order whose answer was lost is looked up by its client id, not placed twice", async () => {
    const s = setup();
    s.ex.dropAnswers = 1; // the first order (110) reaches the exchange; its answer doesn't come back
    s.engine.start();
    await settle();
    expect(book(s.ex)).toBe("100B 110B 130S 140S");
    expect(s.engine.snapshot().unknown).toBe(1);
    s.clock.advance(10_001);
    await s.engine.reconcile();
    await settle();
    expect(s.engine.snapshot().unknown).toBe(0);
    expect(s.ex.placed.filter((o) => o.price === "110")).toHaveLength(1);
    expect(book(s.ex)).toBe("100B 110B 130S 140S");
  });

  it("an order whose outcome is unknown and that never reached the exchange is placed again after the lookup", async () => {
    const s = setup();
    s.ex.placeErrors.push(new ApiError(503, -1007, "Timeout waiting for response from Atlas."));
    s.engine.start();
    await settle();
    expect(book(s.ex)).toBe("100B 130S 140S");
    s.clock.advance(5_000);
    await s.engine.reconcile(); // inside the grace period: left alone
    expect(s.ex.lookups).toEqual([]);
    s.clock.advance(5_001);
    await s.engine.reconcile();
    await settle();
    expect(s.ex.lookups).toHaveLength(1);
    expect(book(s.ex)).toBe("100B 110B 130S 140S");
  });

  it("cancels orders with the bot's prefix that no level owns (an earlier run's)", async () => {
    const { ex, engine } = await started();
    await ex.placeOrder({ symbol: "BTCUSDT", side: "BUY", type: "LIMIT", price: "105", quantity: "0.1", newClientOrderId: "t-zzzzz-1B-9" });
    await ex.placeOrder({ symbol: "BTCUSDT", side: "SELL", type: "LIMIT", price: "150", quantity: "0.1", newClientOrderId: "t-zzzzz-150S-a" }); // a level this grid hasn't
    await ex.placeOrder({ symbol: "BTCUSDT", side: "BUY", type: "LIMIT", price: "104", quantity: "0.1", newClientOrderId: "manual-order" });
    const r = await engine.reconcile();
    await settle();
    expect(r.stray).toBe(2);
    expect(ex.cancelled).toEqual(["t-zzzzz-1B-9", "t-zzzzz-150S-a"]);
    expect(book(ex)).toBe("100B 104B 110B 130S 140S");
  });

  it("leaves alone what changed while it read: a stale snapshot can't revive a filled order", async () => {
    const { ex, engine, clock } = await started();
    const snapshot = await ex.openOrders();
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    ex.openOrders = async () => {
      await gate;
      return snapshot;
    };
    clock.advance(10_001);
    const reconciling = engine.reconcile();
    engine.onOrderUpdate(ex.fill(at(ex, 110, "BUY").clientOrderId)); // the stream, while REST is on its way
    await settle();
    release();
    await reconciling;
    await settle();
    expect(ex.cancelled).toEqual([]);
    expect(ex.lookups).toEqual([]);
    expect(book(ex)).toBe("100B 120S/r 130S 140S");
  });
});

describe("missed fills and in-flight orders (review findings)", () => {
  for (const stamped of [true, false]) {
    it(`a run of buys the stream missed gets every counter order${stamped ? "" : " (answers without times, looked up lowest first)"}`, async () => {
      const { ex, engine, clock } = await started();
      ex.stampTimes = stamped;
      // The price falls through 110, then 100; no event reaches the engine.
      ex.fill(at(ex, 110, "BUY").clientOrderId);
      ex.fill(at(ex, 100, "BUY").clientOrderId);
      clock.advance(10_001);
      await engine.reconcile();
      await settle();
      await engine.reconcile(); // the cancel the conflict asked for, and its answer
      await settle();
      expect(book(ex)).toBe("110S/r 120S/r 130S 140S");
      expect(engine.snapshot().stats.orphanSteps).toBe(0);
      expect(engine.snapshot().expectedSteps).toBe(200);
    });
  }

  it("a counter order still on its way that fills is its level's fill, not a crossing", async () => {
    const { ex, engine } = await started();
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    ex.beforePlace = async (o) => {
      if (o.price === "120" && o.side === "SELL") await gate;
    };
    // The sell at 120 fills on arrival: the price spiked past it while it waited.
    ex.onPlaced = (o) => {
      if (o.price === "120" && o.side === "SELL") ex.fill(o.clientOrderId);
    };
    engine.onOrderUpdate(ex.fill(at(ex, 110, "BUY").clientOrderId)); // the sell at 120 goes out, and waits
    await settle();
    engine.onOrderUpdate(ex.fill(at(ex, 130, "SELL").clientOrderId)); // level 120 now also wants a buy
    await settle();
    release();
    await settle();
    // 110 bought and sold at 120 (a round trip), 130 sold: short 0.1, buys below 130 and the sell at 140.
    expect(book(ex)).toBe("100B 110B 120B/r 140S");
    const { stats } = engine.snapshot();
    expect(stats.roundTrips).toBe(1);
    expect(stats.gridProfit).toBeCloseTo(1);
    expect(stats.orphanSteps).toBe(0);
    expect(engine.snapshot().expectedSteps).toBe(-100);
  });

  it("a counter order on its way that rests is cancelled first, then the crossing undoes both", async () => {
    const { ex, engine } = await started();
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    ex.beforePlace = async (o) => {
      if (o.price === "120" && o.side === "SELL") await gate;
    };
    engine.onOrderUpdate(ex.fill(at(ex, 110, "BUY").clientOrderId));
    await settle();
    engine.onOrderUpdate(ex.fill(at(ex, 130, "SELL").clientOrderId));
    await settle();
    release();
    await settle();
    expect(book(ex)).toBe("100B 110B 130S 140S");
    expect(engine.snapshot().stats.gridProfit).toBeCloseTo(2); // bought 110, sold 130
  });

  it("doesn't take 'no such order' for never placed while the answer could still come", async () => {
    const { ex, engine, clock } = setup();
    ex.placeErrors.push(new ApiError(503, -1007, "Timeout waiting for response from Atlas."));
    let first = true;
    ex.beforePlace = async () => {
      if (first) clock.advance(30_000); // the first order waits 30 s in the pacer before it goes out
      first = false;
    };
    engine.start();
    await settle();
    clock.advance(5_000); // 5 s after its answer was lost: the API may still be placing it
    await engine.reconcile();
    await settle();
    expect(ex.lookups).toEqual([]);
    clock.advance(5_100);
    await engine.reconcile();
    await settle();
    expect(ex.lookups).toHaveLength(1);
    expect(book(ex)).toBe("100B 110B 130S 140S");
  });

  it("a market order whose answer was lost is found, not sent twice", async () => {
    const s = setup({ mode: "long" });
    s.ex.dropAnswers = 1;
    const opened = await s.engine.openInitialPosition();
    expect(opened?.steps).toBe(200);
    expect(s.ex.placed.filter((o) => o.type === "MARKET")).toHaveLength(1);
    expect(s.ex.position).toBeCloseTo(0.2);
  });

  it("a market order that reaches the book after its answer was lost is waited for, not sent twice", async () => {
    const s = setup({ mode: "long" });
    s.ex.lateAnswers = 1;
    s.ex.landOnLookup = 4; // not found for the first three lookups, a second apart
    const opened = await s.engine.openInitialPosition();
    expect(s.ex.placed.filter((o) => o.type === "MARKET")).toHaveLength(1);
    expect(opened?.steps).toBe(200);
    expect(s.ex.position).toBeCloseTo(0.2);
  });

  it("a market order whose outcome stays unknown isn't sent again if the position shows it filled", async () => {
    const s = setup({ mode: "long" });
    s.ex.dropAnswers = 1;
    s.ex.failLookups = new ApiError(503, -1008, "Server is currently overloaded");
    const opened = await s.engine.openInitialPosition();
    expect(s.ex.placed.filter((o) => o.type === "MARKET")).toHaveLength(1);
    expect(opened?.steps).toBe(200);
  });

  it("settles orders of unknown fate before the dead-man switch may go", async () => {
    const { ex, engine } = setup();
    ex.placeErrors.push(new ApiError(503, -1007, "Timeout"));
    engine.start();
    await settle();
    await engine.stop();
    // The order never reached the exchange: after the grace, the lookup says so and nothing is left in doubt.
    expect(await engine.settleUnresolved()).toBe(0);
    const s2 = setup();
    s2.ex.dropAnswers = 1;
    s2.ex.failLookups = new ApiError(503, -1008, "busy");
    s2.engine.start();
    await settle();
    await s2.engine.stop();
    // The order did reach it: cancelled by its client id.
    expect(await s2.engine.settleUnresolved()).toBe(0);
    expect(s2.ex.cancelled).toHaveLength(1);
    const s3 = setup();
    s3.ex.placeErrors.push(new ApiError(503, -1007, "Timeout"));
    s3.ex.failLookups = new ApiError(503, -1008, "busy");
    s3.engine.start();
    await settle();
    await s3.engine.stop();
    // Neither cancel nor lookup can tell: still unknown.
    expect(await s3.engine.settleUnresolved()).toBe(1);
  });
});

describe("refusals", () => {
  it("backs a level off on -2027 (the leverage cap) and tries it again later", async () => {
    const s = setup();
    s.ex.placeErrors.push(new ApiError(400, -2027, "Exceeded the maximum allowable position at current leverage. at most 0.05 BTC more"));
    s.engine.start();
    await settle();
    expect(book(s.ex)).toBe("100B 130S 140S");
    expect(s.log.lines.some((l) => l.includes("-2027 (leverage cap") && l.includes("at most 0.05 BTC more") && l.includes("again in 30 s"))).toBe(true);
    s.clock.advance(29_000);
    await settle();
    expect(book(s.ex)).toBe("100B 130S 140S");
    s.clock.advance(1_100);
    await settle();
    expect(book(s.ex)).toBe("100B 110B 130S 140S");
  });

  it("stops the bot when the key is refused", async () => {
    const s = setup();
    s.ex.placeErrors.push(new ApiError(401, -2015, "Invalid API-key, IP, or permissions for action."));
    s.engine.start();
    await settle();
    expect(s.fatal).toHaveLength(1);
  });

  it("backs off longer for each refusal and by reason", () => {
    expect(refusalBackoff(-5022, 1)).toBe(2_000);
    expect(refusalBackoff(-5022, 10)).toBe(30_000);
    expect(refusalBackoff(-4024, 10)).toBe(120_000);
    expect(refusalBackoff(-2027, 1)).toBe(30_000);
    expect(refusalBackoff(-2027, 2)).toBe(60_000);
    expect(refusalBackoff(-2010, 20)).toBe(300_000);
    expect(refusalBackoff(-1008, 1, 7_000)).toBe(7_000);
  });
});

describe("price crossing two levels before a counter order rests", () => {
  it("undoes both counters: back to a buy below and a sell above, and books the round trip", async () => {
    const { ex, engine } = await started();
    ex.placeErrors.push(new ApiError(400, -2027, "at most 0 BTC more")); // the buy at 120 won't rest
    engine.onOrderUpdate(ex.fill(at(ex, 130, "SELL").clientOrderId));
    await settle();
    expect(book(ex)).toBe("100B 110B 140S");
    engine.onOrderUpdate(ex.fill(at(ex, 110, "BUY").clientOrderId)); // price ran down past 120 to 110
    await settle();
    expect(book(ex)).toBe("100B 110B 130S 140S");
    const { stats } = engine.snapshot();
    expect(stats.roundTrips).toBe(1);
    expect(stats.gridProfit).toBeCloseTo(2); // sold at 130, bought at 110
    expect(stats.orphanSteps).toBe(0);
  });
});

describe("long and short grids", () => {
  it("long: opens the sells' quantity at market, then closes it with reduce-only sells that carry the entry", async () => {
    const s = setup({ mode: "long" });
    s.ex.marketPrice = 120;
    const opened = await s.engine.openInitialPosition();
    expect(opened).toEqual({ steps: 200, avg: 120 });
    expect(s.ex.placed[0]).toMatchObject({ type: "MARKET", side: "BUY", quantity: "0.2", reduceOnly: false });
    expect(parseClientOrderId(s.ex.placed[0]!.newClientOrderId)?.level).toBe("M");
    s.engine.start();
    await settle();
    expect(book(s.ex)).toBe("100B 110B 130S/r 140S/r");
    s.engine.onOrderUpdate(s.ex.fill(at(s.ex, 130, "SELL").clientOrderId));
    await settle();
    expect(s.engine.snapshot().stats.gridProfit).toBeCloseTo(1); // (130 − 120) × 0.1
    expect(book(s.ex)).toBe("100B 110B 120B 140S/r");
    expect(s.engine.snapshot().stats.feesEstimated).toBeCloseTo(0.2 * 120 * 0.00045 + 13 * 0.00015);
  });

  it("long: a market order that fills short covers the nearest closes; the farthest gets what is left", async () => {
    const s = setup({ mode: "long" });
    s.ex.marketFill = 0.5; // 0.1 of 0.2, then 0.05 of 0.1, then 0.025 of 0.05
    const opened = await s.engine.openInitialPosition();
    expect(opened?.steps).toBe(175);
    s.engine.start();
    await settle();
    expect(book(s.ex)).toBe("100B 110B 130S/r 140S/r:0.075");
  });

  it("short: opens short at market; the buys below are reduce-only closes", async () => {
    const s = setup({ mode: "short" });
    await s.engine.openInitialPosition();
    s.engine.start();
    await settle();
    expect(s.ex.placed[0]).toMatchObject({ type: "MARKET", side: "SELL", quantity: "0.2" });
    expect(book(s.ex)).toBe("100B/r 110B/r 130S 140S");
  });
});

describe("safety", () => {
  it("holds back an opening order that could take the position past --max-position", async () => {
    const { ex, engine, clock, log } = await started({ maxPositionSteps: 100 });
    engine.onOrderUpdate(ex.fill(at(ex, 110, "BUY").clientOrderId)); // long 0.1
    engine.onOrderUpdate(ex.expire(at(ex, 100, "BUY").clientOrderId)); // the buy at 100 must go again
    clock.advance(2_100);
    await settle();
    expect(book(ex)).toBe("120S/r 130S 140S");
    expect(log.lines.some((l) => l.includes("held back") && l.includes("--max-position 0.1"))).toBe(true);
    engine.onOrderUpdate(ex.fill(at(ex, 120, "SELL").clientOrderId)); // flat again: room for it
    clock.advance(15_100);
    await settle();
    expect(book(ex)).toBe("100B 110B 130S 140S");
  });

  it("places nothing once stopped", async () => {
    const { ex, engine } = await started();
    await engine.stop();
    const placed = ex.placed.length;
    engine.onOrderUpdate(ex.fill(at(ex, 110, "BUY").clientOrderId));
    await settle();
    expect(ex.placed.length).toBe(placed);
    expect(engine.liveClientOrderIds()).toHaveLength(3);
  });
});

describe("stream events", () => {
  it("reads ORDER_TRADE_UPDATE as the docs show it", () => {
    const u = updateFromEvent({ s: "BTCUSDT", c: "grid-btc-0001", S: "BUY", o: "LIMIT", f: "GTC", q: "0.002", p: "78100.1", ap: "78100.1", x: "TRADE", X: "FILLED", i: 4611875, l: "0.002", z: "0.002", L: "78100.1", N: "USDT", n: "0.01562", t: 810431500015, m: true, R: false, rp: "0" });
    expect(u).toEqual({
      clientOrderId: "grid-btc-0001",
      orderId: 4611875,
      side: "BUY",
      status: "FILLED",
      execType: "TRADE",
      origQty: "0.002",
      executedQty: "0.002",
      avgPrice: "78100.1",
      lastQty: "0.002",
      lastPrice: "78100.1",
      fee: "0.01562",
      maker: true,
      realizedPnl: "0",
      tradeId: 810431500015,
    });
    expect(updateFromEvent({ c: "x", S: "HOLD", X: "NEW" })).toBeUndefined();
  });
});
