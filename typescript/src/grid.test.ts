import { describe, expect, it } from "vitest";
import { formatSteps, parseStep, stepsOf } from "./decimal.js";
import { analyseCap, buildPlan, gridLevels, GridError, isClosing, profitProblem, resolveQty, startIndexFor, type GridSpec } from "./grid.js";
import { rulesFrom } from "./rules.js";
import { testRules } from "./testing.js";

const rules = testRules();
const spec = (over: Partial<GridSpec> = {}): GridSpec => ({ lower: 100, upper: 140, grids: 4, spacing: "arithmetic", mode: "neutral", qty: 0.1, reduceOnlyCloses: true, ...over });

describe("decimals", () => {
  it("keeps steps exact", () => {
    const lot = parseStep("0.00001");
    expect(lot).toMatchObject({ scale: 5, units: 1n });
    expect(stepsOf(0.0017, lot)).toBe(170);
    expect(stepsOf(0.0017, lot, "ceil")).toBe(170); // 170.00000000000003 is 170, not 171
    expect(formatSteps(170, lot)).toBe("0.0017");
    expect(formatSteps(-170, lot)).toBe("-0.0017");
    expect(formatSteps(3, parseStep("0.5"))).toBe("1.5");
    expect(formatSteps(59655, parseStep("1"))).toBe("59655");
    expect(formatSteps(596551, parseStep("0.10"))).toBe("59655.1");
    expect(stepsOf(0.00123, parseStep("0.001"), "floor")).toBe(1);
    expect(stepsOf(0.00123, parseStep("0.001"), "ceil")).toBe(2);
    expect(() => parseStep("0")).toThrow();
    expect(() => parseStep("1e-5")).toThrow();
  });
});

describe("grid levels", () => {
  it("spaces arithmetic levels evenly, ends included", () => {
    expect(gridLevels(100, 140, 4, "arithmetic", rules).map((l) => l.text)).toEqual(["100", "110", "120", "130", "140"]);
  });

  it("spaces geometric levels by a constant ratio, rounded to the tick", () => {
    expect(gridLevels(100, 400, 2, "geometric", rules).map((l) => l.price)).toEqual([100, 200, 400]);
    // 100 × 2^(1/3) = 125.99, 100 × 2^(2/3) = 158.74
    expect(gridLevels(100, 200, 3, "geometric", rules).map((l) => l.text)).toEqual(["100", "126", "159", "200"]);
  });

  it("rounds every level to the tick and writes it exactly", () => {
    const half = testRules({ tick: parseStep("0.5") });
    expect(gridLevels(100.2, 101.9, 2, "arithmetic", half).map((l) => l.text)).toEqual(["100", "101", "102"]);
    const tenth = testRules({ tick: parseStep("0.1"), minPrice: 0.1 });
    expect(gridLevels(0.3, 0.6, 3, "arithmetic", tenth).map((l) => l.text)).toEqual(["0.3", "0.4", "0.5", "0.6"]);
  });

  it("refuses a grid too dense for the tick, and bad ranges", () => {
    expect(() => gridLevels(100, 102, 5, "arithmetic", rules)).toThrow(/round to the same price/);
    expect(() => gridLevels(140, 100, 4, "arithmetic", rules)).toThrow(GridError);
    expect(() => gridLevels(100, 140, 1, "arithmetic", rules)).toThrow(/--grids/);
    expect(() => gridLevels(100, 140, 201, "arithmetic", rules)).toThrow(/--grids/);
  });

  it("starts at the level nearest the mark, which must be inside the range", () => {
    const levels = gridLevels(100, 140, 4, "arithmetic", rules);
    expect(startIndexFor(levels, 120)).toBe(2);
    expect(startIndexFor(levels, 114)).toBe(1);
    expect(startIndexFor(levels, 116)).toBe(2);
    expect(startIndexFor(levels, 100)).toBe(0);
    expect(() => startIndexFor(levels, 99)).toThrow(/outside the range/);
  });
});

describe("quantity", () => {
  it("rounds --qty down to the lot and says so", () => {
    const r = resolveQty({ qty: 0.1234 }, 100, rules);
    expect(r.steps).toBe(123);
    expect(r.note).toMatch(/rounded down.*0\.123/);
    expect(resolveQty({ qty: 0.1 }, 100, rules).note).toBeUndefined();
  });

  it("derives the quantity from --order-usdt at the lowest level, rounding up", () => {
    expect(resolveQty({ orderUsdt: 25 }, 100, rules).steps).toBe(250);
    expect(resolveQty({ orderUsdt: 25.05 }, 100, rules).steps).toBe(251);
  });

  it("checks LOT_SIZE and MIN_NOTIONAL", () => {
    expect(() => resolveQty({ qty: 0.01 }, 100, rules)).toThrow(/minimum notional of 5: use at least --qty 0.05/);
    expect(() => resolveQty({ qty: 0.0004 }, 100, rules)).toThrow(/below the minimum/);
    expect(() => resolveQty({ qty: 2 }, 100, testRules({ maxQtySteps: 1000 }))).toThrow(/above the maximum/);
    expect(() => resolveQty({}, 100, rules)).toThrow(/--qty/);
  });
});

describe("plans", () => {
  it("neutral: buys below the start, sells above, the start empty, nothing reduce-only", () => {
    const plan = buildPlan(spec(), rules, 121);
    expect(plan.startIndex).toBe(2);
    expect(plan.anchor).toBe(2);
    expect(plan.initialPositionSteps).toBe(0);
    expect(plan.orders.map((o) => `${o.level}${o.side[0]}${o.reduceOnly ? "r" : ""}`)).toEqual(["0B", "1B", "3S", "4S"]);
    expect(plan.qtyText).toBe("0.1");
    expect(plan.orders[0]!.notional).toBeCloseTo(10);
  });

  it("long: opens the sells' quantity at market, every sell closes (reduce-only)", () => {
    const plan = buildPlan(spec({ mode: "long" }), rules, 120);
    expect(plan.anchor).toBe(4);
    expect(plan.initialPositionSteps).toBe(200);
    expect(plan.orders.map((o) => `${o.level}${o.side[0]}${o.reduceOnly ? "r" : ""}`)).toEqual(["0B", "1B", "3Sr", "4Sr"]);
  });

  it("short: opens the buys' quantity short, every buy closes", () => {
    const plan = buildPlan(spec({ mode: "short" }), rules, 120);
    expect(plan.anchor).toBe(0);
    expect(plan.initialPositionSteps).toBe(-200);
    expect(plan.orders.map((o) => `${o.level}${o.side[0]}${o.reduceOnly ? "r" : ""}`)).toEqual(["0Br", "1Br", "3S", "4S"]);
  });

  it("without --reduce-only nothing is reduce-only", () => {
    expect(buildPlan(spec({ mode: "long", reduceOnlyCloses: false }), rules, 120).orders.some((o) => o.reduceOnly)).toBe(false);
  });

  it("an order closes the grid's position on the anchor's far side", () => {
    // neutral with the start at 2: a buy at 2 or above closes a short; a sell at 2 or below closes a long.
    expect(isClosing("BUY", 1, 2)).toBe(false);
    expect(isClosing("BUY", 2, 2)).toBe(true);
    expect(isClosing("SELL", 3, 2)).toBe(false);
    expect(isClosing("SELL", 2, 2)).toBe(true);
  });

  it("refuses a step that can't pay two maker fees", () => {
    const tight = buildPlan(spec({ lower: 10000, upper: 10010, grids: 5, qty: 0.001 }), rules, 10004);
    expect(tight.minStepPct).toBeCloseTo(0.0002, 6);
    expect(profitProblem(tight, 0.00015)).toMatch(/doesn't cover two maker fees/);
    expect(profitProblem(buildPlan(spec(), rules, 120), 0.00015)).toBeUndefined();
  });

  it("reads the filters from exchangeInfo (the testnet's BTCUSDT)", () => {
    const r = rulesFrom(
      {
        rateLimits: [],
        symbols: [
          {
            symbol: "BTCUSDT",
            status: "TRADING",
            baseAsset: "BTC",
            quoteAsset: "USDT",
            maintMarginPercent: "1.2500",
            requiredMarginPercent: "2.5000",
            atlasSymbol: "BTCUSDT-PERP",
            atlasMode: "NORMAL",
            filters: [
              { filterType: "PRICE_FILTER", minPrice: "1", maxPrice: "500000000000", tickSize: "1" },
              { filterType: "LOT_SIZE", minQty: "0.00001", maxQty: "80", stepSize: "0.00001" },
              { filterType: "MARKET_LOT_SIZE", minQty: "0.00001", maxQty: "80", stepSize: "0.00001" },
              { filterType: "MAX_NUM_ORDERS", limit: 5000 },
              { filterType: "MIN_NOTIONAL", notional: "10" },
              { filterType: "PERCENT_PRICE", multiplierUp: "1.0125", multiplierDown: "0.9875", multiplierDecimal: 4 },
            ],
          },
        ],
      },
      "btcusdt-perp",
    );
    expect(r).toMatchObject({ symbol: "BTCUSDT", minQtySteps: 1, maxQtySteps: 8_000_000, minNotional: 10, maxNumOrders: 5000, maxLeverage: 40, maintMarginRate: 0.0125 });
    expect(r.tick.text).toBe("1");
    expect(r.lot.scale).toBe(5);
    const plan = buildPlan({ lower: 56583, upper: 62539, grids: 20, spacing: "arithmetic", mode: "neutral", orderUsdt: 50, reduceOnlyCloses: true }, r, 59561);
    expect(plan.qtyText).toBe("0.00089");
    expect(plan.orders).toHaveLength(20);
    expect(plan.orders.every((o) => o.notional >= 50 && Number.isInteger(o.price))).toBe(true);
  });
});

describe("the leverage cap across the range", () => {
  // Levels 100…140 by 10, start at 120, 0.1 a level, 2x: reserve 1 + 0.2% × 2.
  const plan = buildPlan(spec(), rules, 120);
  const cap = analyseCap(plan, rules, { leverage: 2, takerRate: 0.00045 });

  it("counts resting opening orders at the higher of their price and the mark, with the reserve", () => {
    expect(cap.reserve).toBeCloseTo(1.004);
    // Buys at 100 and 110 count at the mark (120): 0.1 × 120 × 2 × 1.004; sells at their prices.
    expect(cap.start.buySide).toBeCloseTo(24.096, 6);
    expect(cap.start.sellSide).toBeCloseTo(27.108, 6);
    expect(cap.requiredEquityAtStart).toBeCloseTo(13.554, 6);
  });

  it("walks the range: the position, its PnL and the orders resting at each level", () => {
    const bottom = cap.points[0]!;
    expect(bottom.position).toBeCloseTo(0.2);
    expect(bottom.pnl).toBeCloseTo(-1); // bought at 110 and 100, marked at 100
    expect(bottom.buySide).toBeCloseTo(20); // the long at the mark; no buys left
    expect(bottom.sellSide).toBeCloseTo(27.108); // the sells at 130 and 140; those at 110 and 120 are reduce-only
    const top = cap.points[4]!;
    expect(top.position).toBeCloseTo(-0.2);
    expect(top.pnl).toBeCloseTo(-1);
    // Buys at 100 and 110 still open longs and count at the mark (140); those at 120 and 130 close the short.
    expect(top.buySide).toBeCloseTo(28.112);
  });

  it("finds the equity the whole range needs, and where it binds", () => {
    expect(cap.requiredEquity).toBeCloseTo(15.056, 6);
    expect(cap.requiredAt).toEqual({ level: 4, side: "BUY" });
    expect(cap.maxLong).toBeCloseTo(0.2);
    expect(cap.maxShort).toBeCloseTo(0.2);
    // 0.2 × 140 × (1.25% + 0.045%) + the 1 lost getting there.
    expect(cap.liquidationEquity).toBeCloseTo(1.3626, 6);
    expect(cap.liquidationAt).toBe(4);
  });

  it("counts closing orders too when they aren't reduce-only", () => {
    const plain = analyseCap(buildPlan(spec({ reduceOnlyCloses: false }), rules, 120), rules, { leverage: 2, takerRate: 0.00045 });
    expect(plain.points[4]!.buySide).toBeCloseTo(56.224);
    expect(plain.requiredEquity).toBeCloseTo(29.112, 6);
  });

  it("includes a long grid's opening position", () => {
    const long = analyseCap(buildPlan(spec({ mode: "long" }), rules, 120), rules, { leverage: 2, takerRate: 0.00045 });
    expect(long.start.position).toBeCloseTo(0.2);
    expect(long.start.buySide).toBeCloseTo(0.2 * 120 + 24.096);
    expect(long.start.sellSide).toBe(0);
    expect(long.maxLong).toBeCloseTo(0.4);
    expect(long.maxShort).toBe(0);
  });

  it("includes a position kept from before", () => {
    const kept = analyseCap(buildPlan(spec({ reduceOnlyCloses: false }), rules, 120), rules, { leverage: 2, takerRate: 0.00045, existingSteps: 50 });
    expect(kept.start.position).toBeCloseTo(0.05);
    expect(kept.maxLong).toBeCloseTo(0.25);
  });
});
