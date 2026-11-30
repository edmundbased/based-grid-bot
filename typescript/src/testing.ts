/**
 * Test doubles, no network: a fake exchange behind EngineApi that rests, fills and cancels orders as the Based API
 * would answer them, a controllable clock, and small symbol rules. Used by the tests only.
 */

import type { AccountInfo, ApiErrorBody, ApiOrder, CommissionRate, EngineApi, ExchangeInfo, LeverageBracket, NewOrder, PositionRisk, PremiumIndex, Side } from "./api.js";
import { parseStep } from "./decimal.js";
import type { OrderUpdate } from "./engine.js";
import { ApiError, NetworkError } from "./errors.js";
import type { SymbolRules } from "./rules.js";

export function testRules(overrides: Partial<SymbolRules> = {}): SymbolRules {
  return {
    symbol: "BTCUSDT",
    status: "TRADING",
    atlasMode: "NORMAL",
    baseAsset: "BTC",
    quoteAsset: "USDT",
    tick: parseStep("1"),
    minPrice: 1,
    maxPrice: 1_000_000,
    lot: parseStep("0.001"),
    minQtySteps: 1,
    maxQtySteps: 1_000_000,
    marketMaxQtySteps: 1_000_000,
    minNotional: 5,
    maxNumOrders: 5000,
    percentUp: 1.0125,
    percentDown: 0.9875,
    maintMarginRate: 0.0125,
    maxLeverage: 40,
    ...overrides,
  };
}

/** A clock and a timer queue the test moves by hand. */
export class FakeClock {
  t = 1_800_000_000_000;
  private timers: Array<{ at: number; fn: () => void; live: boolean }> = [];

  now = (): number => this.t;

  schedule = (fn: () => void, ms: number): (() => void) => {
    const timer = { at: this.t + ms, fn, live: true };
    this.timers.push(timer);
    return () => {
      timer.live = false;
    };
  };

  sleep = async (ms: number): Promise<void> => {
    this.t += ms;
  };

  /** Move time on and run what fell due. */
  advance(ms: number): void {
    this.t += ms;
    const due = this.timers.filter((x) => x.live && x.at <= this.t);
    this.timers = this.timers.filter((x) => x.live && x.at > this.t);
    for (const x of due) x.fn();
  }
}

interface FakeOrder {
  order: ApiOrder;
  quote: number;
}

/** An exchange that keeps orders and a position, answering as the API does. */
export class FakeExchange implements EngineApi {
  readonly orders = new Map<string, FakeOrder>();
  readonly placed: NewOrder[] = [];
  readonly cancelled: string[] = [];
  readonly lookups: string[] = [];
  /** Errors for the next placeOrder calls, in order (undefined lets one through). */
  readonly placeErrors: Array<unknown> = [];
  /** Lose the next N orders' answers, and let each reach the book only at its `landOnLookup`-th lookup. */
  lateAnswers = 0;
  landOnLookup = 3;
  private readonly late = new Map<string, { o: NewOrder; lookups: number }>();
  /** Accept the next N orders but lose their answers (a dropped connection after the order reached the exchange). */
  dropAnswers = 0;
  /** Hold a placement until this resolves (an order waiting in the pacer, or slow to answer). */
  beforePlace: ((o: NewOrder) => Promise<void>) | undefined;
  /** Make every getOrder throw this. */
  failLookups: unknown;
  /** Stamp updateTime on every change (the API does; off to test answers in any order). */
  stampTimes = true;
  private tick = 0;
  /** Make getOrder throw this for a client id. */
  readonly lookupErrors = new Map<string, unknown>();
  position = 0;
  private nextId = 1;
  private nextTrade = 1;
  /** Called after an order is accepted (before its answer is returned): lets a test race events. */
  onPlaced: ((o: ApiOrder) => void) | undefined;
  /** Market orders fill at this price (default: the order's own limit is ignored, 120). */
  marketPrice = 120;
  /** Fraction of a market order that fills (the rest expires). */
  marketFill = 1;

  constructor(private readonly symbol = "BTCUSDT") {}

  async placeOrder(o: NewOrder): Promise<ApiOrder> {
    this.placed.push(o);
    if (this.beforePlace) await this.beforePlace(o);
    if (this.placeErrors.length) {
      const e = this.placeErrors.shift();
      if (e !== undefined) throw e;
    }
    if (this.lateAnswers > 0) {
      // The answer is lost and the order reaches the book only later (after `landOnLookup` lookups of it).
      this.lateAnswers--;
      this.late.set(o.newClientOrderId, { o, lookups: 0 });
      throw new NetworkError("POST /fapi/v1/order: socket hang up");
    }
    const order = this.create(o);
    this.onPlaced?.({ ...order });
    if (this.dropAnswers > 0) {
      this.dropAnswers--;
      throw new NetworkError("POST /fapi/v1/order: socket hang up");
    }
    return { ...this.orders.get(o.newClientOrderId)!.order };
  }

  private create(o: NewOrder): ApiOrder {
    if (this.orders.has(o.newClientOrderId)) throw new ApiError(400, -4116, "ClientOrderId is duplicated.");
    const order: ApiOrder = {
      orderId: this.nextId++,
      symbol: o.symbol,
      status: "NEW",
      clientOrderId: o.newClientOrderId,
      price: o.type === "MARKET" ? "0" : o.price!,
      avgPrice: "0",
      origQty: o.quantity,
      executedQty: "0",
      type: o.type,
      reduceOnly: Boolean(o.reduceOnly),
      side: o.side,
      timeInForce: o.timeInForce ?? "GTC",
    };
    this.orders.set(o.newClientOrderId, { order, quote: 0 });
    if (o.type === "MARKET") {
      const qty = Number(o.quantity) * this.marketFill;
      if (qty > 0) this.execute(o.newClientOrderId, qty, this.marketPrice);
      const f = this.orders.get(o.newClientOrderId)!;
      if (f.order.status !== "FILLED") f.order.status = "EXPIRED";
    }
    return order;
  }

  async cancelOrder(_symbol: string, cid: string): Promise<ApiOrder> {
    this.cancelled.push(cid);
    const f = this.orders.get(cid);
    if (!f || !["NEW", "PARTIALLY_FILLED"].includes(f.order.status)) throw new ApiError(400, -2011, "Unknown order sent.");
    f.order.status = "CANCELED";
    return { ...f.order };
  }

  async getOrder(_symbol: string, cid: string): Promise<ApiOrder> {
    this.lookups.push(cid);
    if (this.failLookups) throw this.failLookups;
    const late = this.late.get(cid);
    if (late && ++late.lookups >= this.landOnLookup) {
      this.late.delete(cid);
      this.create(late.o);
    }
    const err = this.lookupErrors.get(cid);
    if (err) throw err;
    const f = this.orders.get(cid);
    if (!f) throw new ApiError(400, -2013, "Order does not exist.");
    return { ...f.order };
  }

  async openOrders(): Promise<ApiOrder[]> {
    return [...this.orders.values()].filter((f) => ["NEW", "PARTIALLY_FILLED"].includes(f.order.status)).map((f) => ({ ...f.order }));
  }

  async positionRisk(): Promise<PositionRisk[]> {
    return [{ symbol: this.symbol, positionAmt: this.position.toFixed(8), entryPrice: "0", markPrice: "0", unRealizedProfit: "0", leverage: "5", marginType: "cross" }];
  }

  /** Execute `qty` of an order at `price` (its limit by default): the ORDER_TRADE_UPDATE the stream would send. */
  fill(cid: string, qty?: number, price?: number, maker = true): OrderUpdate {
    const f = this.orders.get(cid);
    if (!f) throw new Error(`no order ${cid}`);
    const left = Number(f.order.origQty) - Number(f.order.executedQty);
    const q = qty ?? left;
    const px = price ?? Number(f.order.price);
    this.execute(cid, q, px);
    const o = f.order;
    return {
      clientOrderId: cid,
      orderId: o.orderId,
      side: o.side,
      status: o.status,
      execType: "TRADE",
      origQty: o.origQty,
      executedQty: o.executedQty,
      avgPrice: o.avgPrice,
      lastQty: q.toFixed(8),
      lastPrice: String(px),
      fee: (q * px * 0.00015).toFixed(8),
      maker,
      realizedPnl: "0",
      tradeId: this.nextTrade++,
    };
  }

  /** An order ended by the exchange (the dead-man switch, self-trade prevention): the stream's CANCELED event. */
  expire(cid: string, status = "CANCELED"): OrderUpdate {
    const f = this.orders.get(cid)!;
    f.order.status = status;
    const o = f.order;
    return { clientOrderId: cid, orderId: o.orderId, side: o.side, status, execType: status, origQty: o.origQty, executedQty: o.executedQty, avgPrice: o.avgPrice };
  }

  open(): ApiOrder[] {
    return [...this.orders.values()].filter((f) => ["NEW", "PARTIALLY_FILLED"].includes(f.order.status)).map((f) => f.order);
  }

  /** The open order at a price and side, if any. */
  at(price: number, side: Side): ApiOrder | undefined {
    return this.open().find((o) => Number(o.price) === price && o.side === side);
  }

  private execute(cid: string, qty: number, price: number): void {
    const f = this.orders.get(cid)!;
    const o = f.order;
    const executed = Number(o.executedQty) + qty;
    f.quote += qty * price;
    o.executedQty = executed.toFixed(8).replace(/\.?0+$/, "");
    o.avgPrice = (f.quote / executed).toFixed(8);
    o.status = executed + 1e-12 >= Number(o.origQty) ? "FILLED" : "PARTIALLY_FILLED";
    if (this.stampTimes) o.updateTime = ++this.tick;
    this.position += o.side === "BUY" ? qty : -qty;
  }
}

/** Let the engine's placement loop run to quiet (the fake answers at once, so microtasks suffice). */
export async function settle(): Promise<void> {
  for (let i = 0; i < 3; i++) await new Promise((r) => setImmediate(r));
}

/** The whole API the bot calls, on the fake exchange: BTCUSDT with tick 1, lot 0.001, min notional 5, 40x. */
export class FakeBotApi extends FakeExchange {
  readonly calls: string[] = [];
  readonly countdowns: number[] = [];
  readonly leverages: number[] = [];
  equity = 1_000;
  mark = 120;
  readonly hasCredentials: boolean;
  readonly clockOffsetMs = 0;

  constructor(opts: { credentials?: boolean } = {}) {
    super();
    this.hasCredentials = opts.credentials ?? true;
  }

  async syncTime(): Promise<number> {
    return 0;
  }

  usage() {
    return { weightUsed: 0, weightLimit: 2400, orders10s: 0, orders1m: 0, writesLeft: undefined };
  }

  setLimits(): void {}

  async serverTime(): Promise<number> {
    return Date.now();
  }

  async exchangeInfo(): Promise<ExchangeInfo> {
    return {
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
            { filterType: "PRICE_FILTER", minPrice: "1", maxPrice: "1000000", tickSize: "1" },
            { filterType: "LOT_SIZE", minQty: "0.001", maxQty: "1000", stepSize: "0.001" },
            { filterType: "MARKET_LOT_SIZE", minQty: "0.001", maxQty: "1000", stepSize: "0.001" },
            { filterType: "MIN_NOTIONAL", notional: "5" },
          ],
        },
      ],
    };
  }

  async premiumIndex(symbol: string): Promise<PremiumIndex> {
    return { symbol, markPrice: String(this.mark) };
  }

  async account(): Promise<AccountInfo> {
    this.calls.push("account");
    const e = this.equity.toFixed(8);
    return { totalWalletBalance: e, totalMarginBalance: e, totalCrossWalletBalance: e, totalCrossUnPnl: "0", availableBalance: e };
  }

  async leverageBracket(symbol: string): Promise<LeverageBracket[]> {
    return [{ symbol, brackets: [{ bracket: 1, initialLeverage: 40, notionalCap: 5_000_000, notionalFloor: 0, maintMarginRatio: 0.0125 }] }];
  }

  async commissionRate(symbol: string): Promise<CommissionRate> {
    return { symbol, makerCommissionRate: "0.00015", takerCommissionRate: "0.00045" };
  }

  async setLeverage(symbol: string, leverage: number): Promise<{ leverage: number; symbol: string }> {
    this.leverages.push(leverage);
    return { leverage, symbol };
  }

  async setMarginType(): Promise<unknown> {
    this.calls.push("marginType");
    return { code: 200, msg: "success" };
  }

  async cancelOrders(symbol: string, ids: string[]): Promise<Array<ApiOrder | ApiErrorBody>> {
    const out: Array<ApiOrder | ApiErrorBody> = [];
    for (const id of ids) {
      try {
        out.push(await this.cancelOrder(symbol, id));
      } catch (e) {
        out.push({ code: (e as ApiError).code ?? -1000, msg: (e as ApiError).msg });
      }
    }
    return out;
  }

  async countdownCancelAll(_symbol: string, ms: number): Promise<unknown> {
    this.countdowns.push(ms);
    return { symbol: "BTCUSDT", countdownTime: String(ms) };
  }

  async newListenKey(): Promise<string> {
    return "L".repeat(64);
  }

  async keepAliveListenKey(): Promise<void> {}
}
