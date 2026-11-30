/**
 * The grid engine: what each level wants, the order working for it, and what happens on each fill. Network calls go
 * through EngineApi (rest.ts live, testing.ts in tests); everything else is synchronous state, so the stream, the
 * placement loop and the reconcile can interleave without tearing it.
 *
 * - **A level** wants a BUY, a SELL or nothing, for a target quantity. One order at a time works for it; the client
 *   order id names the level and side (ids.ts). Executions count toward the level's target by the order's cumulative
 *   executed quantity (`z`), so a fill seen twice (stream and REST) counts once.
 * - **Counter orders.** When a level's target is executed in full (the order FILLED, or several orders together after a
 *   partial one was cancelled and the rest placed again), the level wants nothing and the next level wants the other
 *   side for what was executed: a buy at i → a sell at i+1, a sell at i → a buy at i−1. Nothing is placed for a
 *   partial fill until the level is done, so a counter order is never placed twice.
 * - **Round trips.** The order that opens a position carries its average price to its counter order; when the counter
 *   fills, the difference is the round trip's profit (`gridProfit`).
 * - **Crossed levels.** If price runs two levels before a counter order rests (a sell at i+1 fills, then the buy at
 *   i−1 fills before the buy at i is on the book), level i wants both sides at once. The two fills are a round trip of
 *   their own, so the engine undoes both counters and goes back to a buy at i−1 and a sell at i+1. If level i's
 *   order is still working (on its way, or filled with the event to come), the engine cancels it and decides on its
 *   answer: filled, it was level i's own fill (its counter goes out as usual); unfilled, the undo above.
 * - **Orders that end early** (cancelled by the dead-man switch, by self-trade prevention, by hand) are placed again
 *   for what is left, after a short pause.
 * - **Refusals** back the level off (-2027 the leverage cap, -5022 post-only, the collar…) and it is tried again
 *   later. An order whose outcome is unknown (-1007, a dropped connection) keeps its client id and is looked up
 *   by it before anything is placed again: never twice. "No such order" counts only once the grace after the lost
 *   answer has passed, and never for an order the exchange acknowledged.
 * - **Reconcile** reads open orders and the position, takes any execution the stream missed, looks up orders that
 *   have gone without an event, cancels orders of this bot that no level owns, and places what is missing. Levels that
 *   changed while it read are left to the next round, so REST and the stream can race without harm.
 */

import type { ApiOrder, EngineApi, Side } from "./api.js";
import { formatSteps, signedUsd, stepsOfText } from "./decimal.js";
import { codeOf, describeError, FATAL, isUnknownOutcome, NOT_SENT } from "./errors.js";
import { isClosing, opposite, type GridPlan } from "./grid.js";
import { encodeClientOrderId, isOwnOrder, parseClientOrderId } from "./ids.js";
import type { Logger } from "./log.js";
import type { SymbolRules } from "./rules.js";

/** An order's state, from the stream (ORDER_TRADE_UPDATE) or from REST (an order read or answer). */
export interface OrderUpdate {
  clientOrderId: string;
  orderId?: number | undefined;
  side: Side;
  /** NEW, PARTIALLY_FILLED, FILLED, CANCELED, EXPIRED (REJECTED from reads). */
  status: string;
  /** The stream's execution type: NEW, TRADE, CANCELED, EXPIRED, AMENDMENT. */
  execType?: string | undefined;
  origQty: string;
  /** Executed so far (cumulative). */
  executedQty: string;
  avgPrice: string;
  lastQty?: string | undefined;
  lastPrice?: string | undefined;
  fee?: string | undefined;
  maker?: boolean | undefined;
  realizedPnl?: string | undefined;
  tradeId?: number | undefined;
}

export function updateFromOrder(o: ApiOrder): OrderUpdate {
  return { clientOrderId: o.clientOrderId, orderId: o.orderId, side: o.side, status: o.status, origQty: o.origQty, executedQty: o.executedQty, avgPrice: o.avgPrice };
}

/** ORDER_TRADE_UPDATE's `o`, read defensively. */
export function updateFromEvent(o: Record<string, unknown>): OrderUpdate | undefined {
  const s = (k: string): string | undefined => (typeof o[k] === "string" ? (o[k] as string) : typeof o[k] === "number" ? String(o[k]) : undefined);
  const c = s("c");
  const side = s("S");
  const status = s("X");
  if (!c || (side !== "BUY" && side !== "SELL") || !status) return undefined;
  return {
    clientOrderId: c,
    orderId: typeof o.i === "number" ? o.i : undefined,
    side,
    status,
    execType: s("x"),
    origQty: s("q") ?? "0",
    executedQty: s("z") ?? "0",
    avgPrice: s("ap") ?? "0",
    lastQty: s("l"),
    lastPrice: s("L"),
    fee: s("n"),
    maker: typeof o.m === "boolean" ? o.m : undefined,
    realizedPnl: s("rp"),
    tradeId: typeof o.t === "number" ? o.t : undefined,
  };
}

const LIVE = new Set(["NEW", "PARTIALLY_FILLED"]);
const ENDED = new Set(["CANCELED", "EXPIRED", "REJECTED", "EXPIRED_IN_MATCH"]);

type OrderStatus = "sending" | "open" | "unknown" | "cancelling";
type CancelReason = "conflict" | "resize" | "stale" | "shutdown";

interface LiveOrder {
  cid: string;
  orderId: number | undefined;
  side: Side;
  /** The grid level, or "M" for a market order. */
  level: number | "M";
  qtySteps: number;
  executedSteps: number;
  /** Quote executed (Σ qty × price). */
  quote: number;
  reduceOnly: boolean;
  market: boolean;
  status: OrderStatus;
  sentAt: number;
  cancelReason?: CancelReason | undefined;
  /** An order of this bot no level owns (found by reconcile): cancelled, its executions unmatched. */
  detached: boolean;
  /** Not the grid's (closing a position held before it started): left out of its figures. */
  external?: boolean;
}

interface Level {
  index: number;
  price: number;
  text: string;
  want: Side | null;
  targetSteps: number;
  /** Executed toward `want` so far, over however many orders it took. */
  cycleSteps: number;
  cycleQuote: number;
  /** The opening price this level's order closes against: set on counter orders of opening fills. */
  basis: number | undefined;
  order: LiveOrder | null;
  /**
   * A want for the other side that arrived while an order for the current want was working: it may have executed
   * (in flight, or a fill not seen yet), so the level decides once that order answers (`resolvePending`).
   */
  pending: { side: Side; steps: number; basis: number | undefined } | undefined;
  blockedUntil: number;
  failures: number;
  /** Bumped on every change: reconcile skips levels that changed while it read. */
  version: number;
}

export interface EngineStats {
  /** Executions credited (each TRADE event, or a quantity found executed by REST). */
  fills: number;
  /** Levels executed in full (each places a counter order). */
  completed: number;
  roundTrips: number;
  /** Realized by matched buy/sell pairs, at their average prices; before fees. */
  gridProfit: number;
  /** Quote traded. */
  volume: number;
  /** Fees at the commissionRate rates (maker or taker per fill). */
  feesEstimated: number;
  /** Fees the stream reported (`n`). */
  feesReported: number;
  /** Realized PnL the stream reported (`rp`). */
  realizedReported: number;
  /** Executed quantity no grid leg owns (signed lot steps): it stays in the position unmatched. */
  orphanSteps: number;
}

export interface EngineSnapshot {
  buys: number;
  sells: number;
  /** Levels that want an order but have none working (backing off or queued). */
  waiting: number;
  unknown: number;
  /** The account's position, from the stream or REST. */
  positionSteps: number | undefined;
  /** What the grid's own executions add up to, plus the position kept at the start. */
  expectedSteps: number;
  stats: EngineStats;
}

export interface EngineOptions {
  plan: GridPlan;
  rules: SymbolRules;
  api: EngineApi;
  log: Logger;
  prefix: string;
  run: string;
  postOnly: boolean;
  makerRate: number;
  takerRate: number;
  /** No opening order may take |position| past this (lot steps). */
  maxPositionSteps: number;
  /** The position the account kept from before the grid (signed lot steps). */
  existingSteps?: number;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  /** Run `fn` after `ms`; returns a canceller. Default: setTimeout (unref'd). */
  schedule?: (fn: () => void, ms: number) => () => void;
  /** Something only a person can fix (the key refused): the bot stops. */
  onFatal?: (reason: string) => void;
  /** Pause before placing again an order that ended without filling (ms). */
  replaceDelayMs?: number;
  /** How long a sent order may be missing from openOrders before reconcile looks it up (ms). */
  graceMs?: number;
}

export interface ReconcileResult {
  open: number;
  adopted: number;
  lookedUp: number;
  stray: number;
}

/**
 * How long a refused level waits before trying again: by why it was refused, doubling per refusal. Refusals that a
 * price move undoes (post-only would take, the collar) stay short, since the price can come straight back.
 */
export function refusalBackoff(code: number | undefined, failures: number, retryAfterMs?: number): number {
  let base = 5_000;
  let max = 300_000;
  if (code === -5022) {
    base = 2_000;
    max = 30_000;
  } else if (code === -4016 || code === -4024) {
    base = 15_000;
    max = 120_000;
  } else if (code === -2027 || code === -2019) base = 30_000;
  else if (code === -2025 || code === -4088) base = 60_000;
  else if (code !== undefined && NOT_SENT.has(code)) base = Math.max(retryAfterMs ?? 0, 2_000);
  return Math.min(max, base * 2 ** Math.min(Math.max(failures - 1, 0), 6));
}

export class GridEngine {
  readonly stats: EngineStats = { fills: 0, completed: 0, roundTrips: 0, gridProfit: 0, volume: 0, feesEstimated: 0, feesReported: 0, realizedReported: 0, orphanSteps: 0 };
  private readonly levels: Level[];
  private readonly marketOrders = new Map<string, LiveOrder>();
  private readonly detached = new Map<string, LiveOrder>();
  /** Orders settled: their final executed quantity and when, so late events and stale snapshots are recognised. */
  private readonly finished = new Map<string, { steps: number; at: number }>();
  private readonly seenTrades = new Set<number>();
  private readonly cancels: LiveOrder[] = [];
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly schedule: (fn: () => void, ms: number) => () => void;
  private readonly replaceDelayMs: number;
  private readonly graceMs: number;
  private seq = 0;
  private started = false;
  private stopping = false;
  private pumping = false;
  private pumpAgain = false;
  private reconciling = false;
  private idle: Array<() => void> = [];
  private wake: { at: number; cancel: () => void } | undefined;
  private botSteps = 0;
  private position: number | undefined;
  private mark: number;
  private readonly warnedMax = new Set<number>();

  constructor(private readonly o: EngineOptions) {
    this.now = o.now ?? Date.now;
    this.sleep = o.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
    this.schedule =
      o.schedule ??
      ((fn, ms) => {
        const t = setTimeout(fn, ms);
        t.unref?.();
        return () => clearTimeout(t);
      });
    this.replaceDelayMs = o.replaceDelayMs ?? 2_000;
    this.graceMs = o.graceMs ?? 10_000;
    this.mark = o.plan.mark;
    this.levels = o.plan.levels.map((l) => ({
      index: l.index,
      price: l.price,
      text: l.text,
      want: null,
      targetSteps: 0,
      cycleSteps: 0,
      cycleQuote: 0,
      basis: undefined,
      order: null,
      pending: undefined,
      blockedUntil: 0,
      failures: 0,
      version: 0,
    }));
    for (const p of o.plan.orders) {
      const level = this.levels[p.level]!;
      level.want = p.side;
      level.targetSteps = p.qtySteps;
    }
  }

  private get lot() {
    return this.o.rules.lot;
  }

  private qty(steps: number): string {
    return formatSteps(steps, this.lot);
  }

  // ---- Inputs ----

  /** Start placing the grid. */
  start(): void {
    this.started = true;
    this.kick();
  }

  onMark(price: number): void {
    if (Number.isFinite(price) && price > 0) this.mark = price;
  }

  /** The account's position on the symbol (signed lot steps), from the stream or REST. */
  onPosition(steps: number): void {
    this.position = steps;
  }

  onOrderUpdate(u: OrderUpdate): void {
    const id = parseClientOrderId(u.clientOrderId);
    if (!id || id.prefix !== this.o.prefix) return;
    if (id.run !== this.o.run) {
      this.o.log.debug(`update for ${u.clientOrderId}, an order of an earlier run: ignored`);
      return;
    }
    this.noteTrade(u);
    const order = this.tracked(u.clientOrderId, id.level);
    if (order) {
      this.apply(order, u, u.status);
      return;
    }
    const done = this.finished.get(u.clientOrderId);
    if (done) {
      const z = stepsOfText(u.executedQty, this.lot);
      if (z > done.steps) {
        const extra = z - done.steps;
        const signed = u.side === "BUY" ? extra : -extra;
        this.botSteps += signed;
        this.stats.orphanSteps += signed;
        done.steps = z;
        this.o.log.warn(`${u.clientOrderId} executed ${this.qty(extra)} more after it was settled: unmatched in the position`);
      }
      return;
    }
    // An order of this run that nothing tracks (not normally possible: every order is registered before it is sent).
    if (LIVE.has(u.status)) this.o.log.warn(`${u.clientOrderId} is open but not tracked: the next reconcile adopts or cancels it`);
  }

  // ---- Updates ----

  private tracked(cid: string, level: number | "M"): LiveOrder | undefined {
    if (level === "M") return this.marketOrders.get(cid) ?? this.detached.get(cid);
    const own = this.levels[level]?.order;
    if (own?.cid === cid) return own;
    return this.detached.get(cid);
  }

  private isTracked(order: LiveOrder): boolean {
    if (order.detached) return this.detached.get(order.cid) === order;
    if (order.level === "M") return this.marketOrders.get(order.cid) === order;
    return this.levels[order.level]?.order === order;
  }

  /** Fees and realized PnL the stream reports, once per trade id. */
  private noteTrade(u: OrderUpdate): void {
    if (u.execType !== "TRADE" || u.tradeId === undefined || this.seenTrades.has(u.tradeId)) return;
    this.seenTrades.add(u.tradeId);
    if (this.seenTrades.size > 50_000) this.seenTrades.clear();
    const fee = Number(u.fee ?? "0");
    const rp = Number(u.realizedPnl ?? "0");
    if (Number.isFinite(fee)) this.stats.feesReported += fee;
    if (Number.isFinite(rp)) this.stats.realizedReported += rp;
  }

  private apply(order: LiveOrder, u: OrderUpdate, status: string): void {
    if (u.orderId !== undefined && u.orderId > 0) order.orderId = u.orderId;
    const z = stepsOfText(u.executedQty, this.lot);
    if (z > order.executedSteps) {
      const delta = z - order.executedSteps;
      const avg = Number(u.avgPrice);
      const total = avg > 0 ? avg * z * this.lot.value : NaN;
      const fallbackPrice = Number(u.lastPrice) || avg || (order.level === "M" ? this.mark : (this.levels[order.level]?.price ?? this.mark));
      const dQuote = Number.isFinite(total) && total > order.quote ? total - order.quote : delta * this.lot.value * fallbackPrice;
      order.executedSteps = z;
      order.quote += dQuote;
      this.credit(order, delta, dQuote, u.maker);
    }
    const orig = stepsOfText(u.origQty, this.lot);
    if (orig > 0) order.qtySteps = orig;
    if (status === "FILLED") this.finish(order, status, true);
    else if (ENDED.has(status)) this.finish(order, status, false);
    else {
      if (order.status === "sending" || order.status === "unknown") order.status = "open";
      if (!order.detached && typeof order.level === "number") this.levels[order.level]!.version++;
    }
  }

  private credit(order: LiveOrder, delta: number, dQuote: number, maker: boolean | undefined): void {
    if (order.external) return;
    const signed = order.side === "BUY" ? delta : -delta;
    this.botSteps += signed;
    this.stats.fills++;
    this.stats.volume += dQuote;
    this.stats.feesEstimated += dQuote * ((maker ?? !order.market) ? this.o.makerRate : this.o.takerRate);
    if (order.detached) {
      this.stats.orphanSteps += signed;
      this.o.log.warn(`${order.cid} (no level owns it) executed ${this.qty(delta)}: unmatched in the position`);
      return;
    }
    if (order.level === "M") return;
    const level = this.levels[order.level]!;
    if (level.want === order.side) {
      level.cycleSteps += delta;
      level.cycleQuote += dQuote;
    } else {
      this.stats.orphanSteps += signed;
      this.o.log.warn(`level ${level.index}: ${order.side} ${order.cid} executed ${this.qty(delta)} after the level moved on to ${level.want ?? "nothing"}: unmatched in the position`);
    }
  }

  private settle(order: LiveOrder): void {
    this.finished.set(order.cid, { steps: order.executedSteps, at: this.now() });
    if (this.finished.size > 20_000) {
      for (const k of [...this.finished.keys()].slice(0, 5_000)) this.finished.delete(k);
    }
    if (order.detached) this.detached.delete(order.cid);
    else if (order.level === "M") this.marketOrders.delete(order.cid);
    else {
      const level = this.levels[order.level]!;
      if (level.order === order) level.order = null;
      level.version++;
    }
  }

  private finish(order: LiveOrder, status: string, filled: boolean): void {
    if (!this.isTracked(order)) return;
    this.settle(order);
    if (order.detached || order.level === "M") return;
    const level = this.levels[order.level]!;
    if (level.pending && !level.order) {
      this.resolvePending(level);
      return;
    }
    if (level.want !== order.side) {
      // Cancelled because the level moved on: its new want is placed by the loop.
      this.kick();
      return;
    }
    const remaining = level.targetSteps - level.cycleSteps;
    if (remaining <= 0) {
      level.failures = 0;
      this.complete(level);
      this.kick();
      return;
    }
    if (this.stopping || order.cancelReason === "shutdown") return;
    if (!filled && order.cancelReason === undefined) {
      this.o.log.warn(
        `level ${level.index} ${order.side} ${order.cid} ended ${status} with ${this.qty(remaining)} of ${this.qty(level.targetSteps)} left: ` +
          `placing it again in ${(this.replaceDelayMs / 1000).toFixed(0)} s`,
      );
      level.blockedUntil = Math.max(level.blockedUntil, this.now() + this.replaceDelayMs);
    }
    if (!this.placeable(level, remaining) && level.cycleSteps > 0) {
      this.o.log.warn(`level ${level.index}: the ${this.qty(remaining)} left is below the minimum order, so the level counts as done with ${this.qty(level.cycleSteps)}`);
      this.complete(level);
    }
    this.kick();
  }

  /** The level's target is executed: the counter order goes to the next level. */
  private complete(level: Level): void {
    const side = level.want!;
    const filled = level.cycleSteps;
    const qty = filled * this.lot.value;
    const avg = qty > 0 ? level.cycleQuote / qty : level.price;
    this.stats.completed++;
    let carry: number | undefined;
    if (level.basis !== undefined) {
      const profit = side === "SELL" ? (avg - level.basis) * qty : (level.basis - avg) * qty;
      this.stats.gridProfit += profit;
      this.stats.roundTrips++;
      this.o.log.info(`level ${level.index} ${side} ${this.qty(filled)} filled at ${avg.toFixed(2)}: round trip ${signedUsd(profit, 4)} ${this.o.rules.quoteAsset}`);
    } else {
      carry = avg;
      this.o.log.info(`level ${level.index} ${side} ${this.qty(filled)} filled at ${avg.toFixed(2)}`);
    }
    level.want = null;
    level.targetSteps = 0;
    level.cycleSteps = 0;
    level.cycleQuote = 0;
    level.basis = undefined;
    level.version++;
    const next = this.levels[side === "BUY" ? level.index + 1 : level.index - 1];
    if (!next) {
      this.stats.orphanSteps += side === "BUY" ? filled : -filled;
      this.o.log.warn(`level ${level.index} is the edge of the grid: no counter order; ${this.qty(filled)} stays in the position`);
      return;
    }
    this.setWant(next, opposite(side), filled, carry);
  }

  private setWant(level: Level, side: Side, steps: number, basis: number | undefined): void {
    if (level.want === side) {
      // Two legs for one level and side (an irregular grid): the level takes both, in one order.
      const before = level.targetSteps;
      level.basis = mergeBasis(level.basis, before, basis, steps);
      level.targetSteps += steps;
      this.o.log.warn(`level ${level.index} already wanted a ${side}: it now wants ${this.qty(level.targetSteps)}`);
      if (level.order && level.order.status !== "cancelling") this.cancel(level.order, "resize");
    } else if (level.want !== null) {
      if (level.order) {
        // The order working for the old want may have executed: in flight, or filled with the event still to come.
        // Cancel it and decide once it answers, so a fill is never taken for nothing (or the other way round).
        const p = level.pending;
        level.pending = p && p.side === side ? { side, steps: p.steps + steps, basis: mergeBasis(p.basis, p.steps, basis, steps) } : { side, steps, basis };
        if (p && p.side !== side) this.o.log.warn(`level ${level.index}: a ${p.side} waiting on ${level.order.cid} replaced by a ${side}`);
        this.o.log.info(`level ${level.index} now wants a ${side} while its ${level.want} ${level.order.cid} works: cancelling that first`);
        this.cancel(level.order, "conflict");
        level.version++;
        return;
      }
      this.cross(level, side, steps, basis);
      return;
    } else {
      level.want = side;
      level.targetSteps = steps;
      level.cycleSteps = 0;
      level.cycleQuote = 0;
      level.basis = basis;
      level.failures = 0;
      level.blockedUntil = 0;
    }
    level.version++;
    this.kick();
  }

  /**
   * Level x is asked for `side` while it still wants the other side: a sell at x+1 and a buy at x−1 both filled before
   * the counter order between them rested. Those two fills are a round trip; undo both counters (back to a buy at x−1
   * and a sell at x+1). When that isn't clean (x's order already executed some, or a neighbour is busy), the newest
   * want wins and what x had executed stays unmatched.
   */
  private cross(level: Level, side: Side, steps: number, basis: number | undefined): void {
    const old = { side: level.want!, steps: level.targetSteps, basis: level.basis, progress: level.cycleSteps };
    const below = this.levels[level.index - 1];
    const above = this.levels[level.index + 1];
    if (level.order && level.order.status !== "cancelling") this.cancel(level.order, "conflict");
    const clean = old.progress === 0 && below && above && below.want === null && above.want === null && !below.order && !above.order;
    if (!clean) {
      if (old.progress > 0) this.stats.orphanSteps += old.side === "BUY" ? old.progress : -old.progress;
      this.o.log.warn(`level ${level.index}: wanted ${old.side} (${this.qty(old.progress)} executed), now ${side}: the newest wins`);
      level.want = side;
      level.targetSteps = steps;
      level.cycleSteps = 0;
      level.cycleQuote = 0;
      level.basis = basis;
      level.blockedUntil = 0;
      level.version++;
      this.kick();
      return;
    }
    const buyWant = old.side === "BUY" ? old : { side, steps, basis };
    const sellWant = old.side === "SELL" ? old : { side, steps, basis };
    let buyBasis: number | undefined = buyWant.basis;
    let sellBasis: number | undefined = sellWant.basis;
    if (buyWant.basis !== undefined && sellWant.basis !== undefined) {
      // Sold at x+1 (the buy want's basis), bought at x−1 (the sell want's): both opened, so they close each other.
      const qty = Math.min(buyWant.steps, sellWant.steps) * this.lot.value;
      const profit = (buyWant.basis - sellWant.basis) * qty;
      this.stats.gridProfit += profit;
      this.stats.roundTrips++;
      buyBasis = undefined;
      sellBasis = undefined;
      this.o.log.info(`levels ${below!.index}–${above!.index}: a sell and a buy filled across level ${level.index}: round trip ${signedUsd(profit, 4)} ${this.o.rules.quoteAsset}`);
    }
    this.o.log.info(`price crossed level ${level.index} both ways before its order rested: back to a buy at ${below!.index} and a sell at ${above!.index}`);
    level.want = null;
    level.targetSteps = 0;
    level.cycleSteps = 0;
    level.cycleQuote = 0;
    level.basis = undefined;
    level.version++;
    for (const [l, s, t, b] of [
      [below!, "BUY", buyWant.steps, buyBasis],
      [above!, "SELL", sellWant.steps, sellBasis],
    ] as const) {
      l.want = s;
      l.targetSteps = t;
      l.cycleSteps = 0;
      l.cycleQuote = 0;
      l.basis = b;
      l.failures = 0;
      l.blockedUntil = 0;
      l.version++;
    }
    this.kick();
  }

  private cancel(order: LiveOrder, reason: CancelReason): void {
    if (order.status === "cancelling") return;
    order.status = "cancelling";
    order.cancelReason = reason;
    this.cancels.push(order);
    this.kick();
  }

  /**
   * The order that held up a pending want has answered. If it executed its want in full, that want is done (its counter
   * goes out as usual) and the pending want follows; if it executed nothing, the two wants meet (`cross`).
   */
  private resolvePending(level: Level): void {
    const p = level.pending!;
    level.pending = undefined;
    if (level.want !== null && level.cycleSteps > 0 && level.targetSteps - level.cycleSteps <= 0) this.complete(level);
    if (level.want === null) this.setWant(level, p.side, p.steps, p.basis);
    else this.cross(level, p.side, p.steps, p.basis);
    this.kick();
  }

  private forget(order: LiveOrder): void {
    if (!this.isTracked(order)) return;
    this.settle(order);
    if (!order.detached && typeof order.level === "number") {
      const level = this.levels[order.level]!;
      if (level.pending && !level.order) this.resolvePending(level);
    }
  }

  // ---- The placement loop ----

  private kick(): void {
    if (this.stopping || !this.started) return;
    this.pumpAgain = true;
    if (!this.pumping) void this.pump();
  }

  private needsOrder(level: Level): boolean {
    return level.want !== null && level.order === null && level.blockedUntil <= this.now();
  }

  private async pump(): Promise<void> {
    this.pumping = true;
    try {
      while (this.pumpAgain && !this.stopping) {
        this.pumpAgain = false;
        while (this.cancels.length > 0 && !this.stopping) await this.sendCancel(this.cancels.shift()!);
        const todo = this.levels.filter((l) => this.needsOrder(l)).sort((a, b) => Math.abs(a.price - this.mark) - Math.abs(b.price - this.mark));
        for (const level of todo) {
          if (this.stopping) break;
          if (this.cancels.length > 0) {
            this.pumpAgain = true;
            break;
          }
          if (this.needsOrder(level)) await this.place(level);
        }
      }
    } catch (e) {
      this.o.log.error(`placement loop: ${describeError(e)}`);
    } finally {
      this.pumping = false;
      for (const r of this.idle.splice(0)) r();
      this.scheduleWake();
    }
  }

  /** Wake the loop when the first backed-off level may try again. */
  private scheduleWake(): void {
    if (this.stopping) return;
    const now = this.now();
    let at = Infinity;
    for (const l of this.levels) if (l.want !== null && l.order === null && l.blockedUntil > now) at = Math.min(at, l.blockedUntil);
    if (at === Infinity || (this.wake && this.wake.at <= at && this.wake.at > now)) return;
    this.wake?.cancel();
    const wake = {
      at,
      cancel: this.schedule(() => {
        if (this.wake === wake) this.wake = undefined;
        this.kick();
      }, at - now + 5),
    };
    this.wake = wake;
  }

  private placeable(level: Level, steps: number): boolean {
    const reduceOnly = this.reduceOnly(level.want ?? "BUY", level.index);
    return steps >= this.o.rules.minQtySteps && (reduceOnly || steps * this.lot.value * level.price >= this.o.rules.minNotional);
  }

  private reduceOnly(side: Side, level: number): boolean {
    return this.o.plan.reduceOnlyCloses && isClosing(side, level, this.o.plan.anchor);
  }

  /** The account's position as best known: the stream's or REST's, else the start's plus the grid's executions. */
  private positionNow(): number {
    return this.position ?? (this.o.existingSteps ?? 0) + this.botSteps;
  }

  private async place(level: Level): Promise<void> {
    const side = level.want!;
    const remaining = level.targetSteps - level.cycleSteps;
    if (remaining <= 0) {
      this.complete(level);
      return;
    }
    const reduceOnly = this.reduceOnly(side, level.index);
    if (!this.placeable(level, remaining)) {
      this.o.log.warn(`level ${level.index} ${side} ${this.qty(remaining)} is below the symbol's minimum order: skipped`);
      if (level.cycleSteps > 0) this.complete(level);
      else level.blockedUntil = this.now() + 300_000;
      return;
    }
    const pos = this.positionNow();
    const after = side === "BUY" ? pos + remaining : -pos + remaining;
    if (!reduceOnly && after > this.o.maxPositionSteps) {
      if (!this.warnedMax.has(level.index)) {
        this.warnedMax.add(level.index);
        this.o.log.warn(`level ${level.index} ${side} ${this.qty(remaining)} held back: it could take the position past --max-position ${this.qty(this.o.maxPositionSteps)}`);
      }
      level.blockedUntil = this.now() + 15_000;
      return;
    }
    this.warnedMax.delete(level.index);
    const cid = encodeClientOrderId(this.o.prefix, this.o.run, level.index, side, ++this.seq);
    const order: LiveOrder = {
      cid,
      orderId: undefined,
      side,
      level: level.index,
      qtySteps: remaining,
      executedSteps: 0,
      quote: 0,
      reduceOnly,
      market: false,
      status: "sending",
      sentAt: this.now(),
      detached: false,
    };
    level.order = order;
    level.version++;
    try {
      const r = await this.o.api.placeOrder({
        symbol: this.o.plan.symbol,
        side,
        type: "LIMIT",
        timeInForce: this.o.postOnly ? "GTX" : "GTC",
        quantity: this.qty(remaining),
        price: level.text,
        reduceOnly,
        newClientOrderId: cid,
        newOrderRespType: "RESULT",
      });
      level.failures = 0;
      this.o.log.debug(`placed level ${level.index} ${side} ${this.qty(remaining)} @ ${level.text}${reduceOnly ? " reduce-only" : ""} (${cid}, ${r.status})`);
      if (this.isTracked(order)) this.apply(order, updateFromOrder(r), r.status);
    } catch (e) {
      this.placeFailed(level, order, e);
    }
  }

  private placeFailed(level: Level, order: LiveOrder, e: unknown): void {
    const what = `level ${level.index} ${order.side} ${this.qty(order.qtySteps)} @ ${level.text}${order.reduceOnly ? " reduce-only" : ""}`;
    if (isUnknownOutcome(e)) {
      if (this.isTracked(order)) {
        if (order.status === "sending") order.status = "unknown";
        // The API may still be placing it (it looks for up to 5 s before answering -1007): the grace runs from now.
        order.sentAt = this.now();
      }
      this.o.log.warn(`${what}: ${describeError(e)}; outcome unknown, ${order.cid} is looked up before anything is placed again`);
      return;
    }
    const hadPending = level.pending !== undefined;
    this.forget(order);
    if (hadPending) {
      this.o.log.warn(`${what} refused: ${describeError(e)}`);
      return;
    }
    level.failures++;
    const code = codeOf(e);
    const wait = refusalBackoff(code, level.failures, (e as { retryAfterMs?: number }).retryAfterMs);
    level.blockedUntil = this.now() + wait;
    this.o.log.warn(`${what} refused: ${describeError(e)}; trying again in ${Math.round(wait / 1000)} s`);
    if (code !== undefined && (FATAL.has(code) || code === -4087)) this.o.onFatal?.(describeError(e));
  }

  private async sendCancel(order: LiveOrder): Promise<void> {
    if (!this.isTracked(order)) return;
    try {
      const r = await this.o.api.cancelOrder(this.o.plan.symbol, order.cid);
      if (this.isTracked(order)) this.apply(order, updateFromOrder(r), r.status);
    } catch (e) {
      const code = codeOf(e);
      if (code === -2011 || code === -2013) {
        // Already ended (filled, or cancelled): its final state says which.
        await this.lookup(order);
        return;
      }
      this.o.log.warn(`cancelling ${order.cid}: ${describeError(e)}; trying again in 5 s`);
      this.schedule(() => {
        if (this.isTracked(order)) {
          this.cancels.push(order);
          this.kick();
        }
      }, 5_000);
    }
  }

  /** An order's final word from REST: the order, "missing" (-2013), or undefined (the read failed). */
  private async fetchFinal(order: LiveOrder): Promise<ApiOrder | "missing" | undefined> {
    try {
      return await this.o.api.getOrder(this.o.plan.symbol, order.cid);
    } catch (e) {
      if (codeOf(e) === -2013) return "missing";
      this.o.log.warn(`looking up ${order.cid}: ${describeError(e)}`);
      return undefined;
    }
  }

  /**
   * Apply a looked-up state. An order the API doesn't know is forgotten (its level places again) only when it can't
   * still appear: not while this process is still sending it, not within the grace after its answer was lost, and
   * never once the exchange has acknowledged it.
   */
  private applyFinal(order: LiveOrder, r: ApiOrder | "missing" | undefined): void {
    if (r === undefined || !this.isTracked(order)) return;
    if (r !== "missing") {
      this.apply(order, updateFromOrder(r), r.status);
      return;
    }
    if (order.status === "sending" || order.orderId !== undefined || this.now() - order.sentAt < this.graceMs) {
      this.o.log.debug(`${order.cid}: not found yet; looked up again later`);
      return;
    }
    this.o.log.warn(`${order.cid}: no such order, so it was never placed${order.level === "M" ? "" : "; its level is placed again"}`);
    this.forget(order);
    this.kick();
  }

  private async lookup(order: LiveOrder): Promise<void> {
    this.applyFinal(order, await this.fetchFinal(order));
  }

  // ---- Market orders (opening a long or short grid's position) ----

  /** A MARKET order, settled: what it executed and for how much. */
  async marketOrder(side: Side, steps: number, reduceOnly: boolean, opts: { external?: boolean } = {}): Promise<{ executedSteps: number; quote: number }> {
    const cid = encodeClientOrderId(this.o.prefix, this.o.run, "M", side, ++this.seq);
    const order: LiveOrder = {
      cid,
      orderId: undefined,
      side,
      level: "M",
      qtySteps: steps,
      executedSteps: 0,
      quote: 0,
      reduceOnly,
      market: true,
      status: "sending",
      sentAt: this.now(),
      detached: false,
      external: opts.external ?? false,
    };
    this.marketOrders.set(cid, order);
    try {
      const r = await this.o.api.placeOrder({ symbol: this.o.plan.symbol, side, type: "MARKET", quantity: this.qty(steps), reduceOnly, newClientOrderId: cid, newOrderRespType: "RESULT" });
      if (this.isTracked(order)) this.apply(order, updateFromOrder(r), r.status);
    } catch (e) {
      if (!isUnknownOutcome(e)) {
        this.forget(order);
        throw e;
      }
      order.status = "unknown";
      order.sentAt = this.now();
      this.o.log.warn(`market ${side} ${this.qty(steps)}: ${describeError(e)}; looking it up`);
    }
    // A market order ends at once (filled, or the rest expired); look it up until it has, past the grace in which a
    // lost one may still appear.
    const until = this.now() + this.graceMs + 5_000;
    while (this.isTracked(order) && this.now() < until) {
      await this.sleep(1_000);
      await this.lookup(order);
    }
    if (this.isTracked(order)) {
      this.o.log.warn(`market order ${cid} is still ${order.status === "unknown" ? "unaccounted for" : "open"}; counting what it executed so far`);
      this.forget(order);
    }
    return { executedSteps: order.executedSteps, quote: order.quote };
  }

  /**
   * A long or short grid opens its position at market before the grid is placed, so the closing orders (all the sells
   * of a long grid, all the buys of a short one) have it to close. They carry its average price as their basis.
   */
  async openInitialPosition(): Promise<{ steps: number; avg: number } | undefined> {
    const plan = this.o.plan;
    const want = plan.initialPositionSteps;
    if (want === 0) return undefined;
    const side: Side = want > 0 ? "BUY" : "SELL";
    let left = Math.abs(want);
    let done = 0;
    let quote = 0;
    for (let attempt = 0; attempt < 3 && left >= this.o.rules.minQtySteps; attempt++) {
      const r = await this.marketOrder(side, Math.min(left, this.o.rules.marketMaxQtySteps), false);
      done += r.executedSteps;
      quote += r.quote;
      left = Math.abs(want) - done;
      if (left < this.o.rules.minQtySteps) break;
      // Before sending more, read what the account holds: an order whose answer was lost may have filled after all.
      let held: number;
      try {
        const risk = await this.o.api.positionRisk(plan.symbol);
        const pos = stepsOfText((risk.find((p) => p.symbol === plan.symbol) ?? risk[0])?.positionAmt, this.lot);
        this.onPosition(pos);
        held = (pos - (this.o.existingSteps ?? 0)) * (side === "BUY" ? 1 : -1);
      } catch (e) {
        this.o.log.warn(`reading the position before opening more: ${describeError(e)}; not sending more`);
        break;
      }
      if (held > done) {
        const extra = held - done;
        this.o.log.warn(`the position holds ${this.qty(extra)} more than the answers said: counting it at the mark`);
        quote += extra * this.lot.value * this.mark;
        this.botSteps += side === "BUY" ? extra : -extra;
        done = held;
        left = Math.abs(want) - done;
      }
      if (r.executedSteps === 0) await this.sleep(1_000);
    }
    if (done === 0) throw new Error(`the market ${side} opening the ${plan.mode} grid's ${this.qty(Math.abs(want))} executed nothing`);
    const avg = quote / (done * this.lot.value);
    this.o.log.info(`opened ${this.qty(done)} ${plan.mode} at ${avg.toFixed(2)} (market ${side})`);
    // Its closing orders, nearest the start first: those the position covers take the entry as their basis.
    const closing = this.levels
      .filter((l) => l.want !== null && isClosing(l.want, l.index, plan.anchor))
      .sort((a, b) => Math.abs(a.index - plan.startIndex) - Math.abs(b.index - plan.startIndex));
    let cover = done;
    for (const l of closing) {
      if (cover >= l.targetSteps) {
        l.basis = avg;
        cover -= l.targetSteps;
      } else if (cover >= this.o.rules.minQtySteps) {
        this.o.log.warn(`level ${l.index}: only ${this.qty(cover)} of its ${this.qty(l.targetSteps)} is covered by the opened position`);
        l.targetSteps = cover;
        l.basis = avg;
        cover = 0;
      } else {
        this.o.log.warn(`level ${l.index}: the opened position doesn't cover it; it gets no order`);
        l.want = null;
        l.targetSteps = 0;
      }
      l.version++;
    }
    if (cover > 0) this.stats.orphanSteps += side === "BUY" ? cover : -cover;
    return { steps: side === "BUY" ? done : -done, avg };
  }

  // ---- Reconcile ----

  async reconcile(): Promise<ReconcileResult> {
    const result: ReconcileResult = { open: 0, adopted: 0, lookedUp: 0, stray: 0 };
    if (this.reconciling || this.stopping) return result;
    this.reconciling = true;
    const startedAt = this.now();
    const versions = this.levels.map((l) => l.version);
    try {
      const [open, risk] = await Promise.all([this.o.api.openOrders(this.o.plan.symbol), this.o.api.positionRisk(this.o.plan.symbol)]);
      const pos = risk.find((p) => p.symbol === this.o.plan.symbol) ?? risk[0];
      if (pos) this.onPosition(stepsOfText(pos.positionAmt, this.lot));
      const mine = new Map<string, ApiOrder>();
      for (const o of open) if (isOwnOrder(o.clientOrderId, this.o.prefix)) mine.set(o.clientOrderId, o);
      result.open = mine.size;
      const missing: LiveOrder[] = [];
      for (const level of this.levels) {
        const order = level.order;
        if (!order) continue;
        const seen = mine.get(order.cid);
        if (seen) {
          mine.delete(order.cid);
          // An execution the stream missed shows in executedQty; the status stays the stream's to change.
          if (level.version === versions[level.index] && this.isTracked(order)) this.apply(order, updateFromOrder(seen), LIVE.has(seen.status) ? seen.status : "NEW");
          continue;
        }
        if (startedAt - order.sentAt < this.graceMs || level.version !== versions[level.index]) continue;
        missing.push(order);
      }
      for (const order of this.marketOrders.values()) if (startedAt - order.sentAt >= this.graceMs) missing.push(order);
      for (const o of mine.values()) {
        const done = this.finished.get(o.clientOrderId);
        // Settled while the snapshot was on its way: the snapshot is older.
        if (done && done.at >= startedAt - 1_000) continue;
        if (this.detached.has(o.clientOrderId)) continue;
        const id = parseClientOrderId(o.clientOrderId);
        const level = id && id.run === this.o.run && typeof id.level === "number" ? this.levels[id.level] : undefined;
        if (!done && level && level.version === versions[level.index] && level.order === null && level.want === o.side) {
          const order: LiveOrder = {
            cid: o.clientOrderId,
            orderId: o.orderId,
            side: o.side,
            level: level.index,
            qtySteps: stepsOfText(o.origQty, this.lot),
            executedSteps: 0,
            quote: 0,
            reduceOnly: Boolean(o.reduceOnly),
            market: false,
            status: "open",
            sentAt: startedAt,
            detached: false,
          };
          level.order = order;
          level.version++;
          this.apply(order, updateFromOrder(o), o.status);
          result.adopted++;
          this.o.log.warn(`adopted ${o.clientOrderId} for level ${level.index}`);
          continue;
        }
        result.stray++;
        this.o.log.warn(`${o.clientOrderId} (${o.side} ${o.origQty} @ ${o.price}) is open but no level owns it: cancelling`);
        const order: LiveOrder = {
          cid: o.clientOrderId,
          orderId: o.orderId,
          side: o.side,
          // Not a level of this grid (an earlier run's may be out of its range).
          level: "M",
          qtySteps: stepsOfText(o.origQty, this.lot),
          executedSteps: stepsOfText(o.executedQty, this.lot),
          quote: 0,
          reduceOnly: Boolean(o.reduceOnly),
          market: false,
          status: "open",
          sentAt: startedAt,
          detached: true,
        };
        this.detached.set(order.cid, order);
        this.cancel(order, "stale");
      }
      // Look every missing order up first, then apply them in the order they ended: a counter order lands on its
      // neighbour, which may itself be one of the missing (a run of fills the stream didn't bring).
      const finals: Array<{ order: LiveOrder; r: ApiOrder | "missing" | undefined }> = [];
      for (const order of missing) {
        if (!this.isTracked(order)) continue;
        result.lookedUp++;
        finals.push({ order, r: await this.fetchFinal(order) });
      }
      const endedAt = (r: ApiOrder | "missing" | undefined) => (typeof r === "object" ? (r.updateTime ?? r.time ?? Infinity) : Infinity);
      finals.sort((a, b) => endedAt(a.r) - endedAt(b.r));
      for (const f of finals) this.applyFinal(f.order, f.r);
    } finally {
      this.reconciling = false;
    }
    this.kick();
    return result;
  }

  // ---- Stopping ----

  /** Orders of this run whose fate isn't known yet: still being sent, answer lost, or a cancel not yet answered. */
  private unresolved(): LiveOrder[] {
    const all = [...this.levels.flatMap((l) => (l.order ? [l.order] : [])), ...this.marketOrders.values(), ...this.detached.values()];
    return all.filter((o) => o.status !== "open");
  }

  /**
   * Before the dead-man switch is disarmed: cancel, or look up, every order whose fate isn't known, once the API can
   * no longer be placing it (the grace after it went out, at most `maxWaitMs` in all). How many are still unknown.
   */
  async settleUnresolved(maxWaitMs = 20_000): Promise<number> {
    const deadline = this.now() + maxWaitMs;
    for (const order of this.unresolved()) {
      const wait = Math.min(order.sentAt + this.graceMs, deadline) - this.now();
      if (wait > 0) await this.sleep(wait);
      if (!this.isTracked(order)) continue;
      try {
        const r = await this.o.api.cancelOrder(this.o.plan.symbol, order.cid);
        if (this.isTracked(order)) this.apply(order, updateFromOrder(r), r.status);
      } catch (e) {
        const code = codeOf(e);
        if (code === -2011 || code === -2013) await this.lookup(order);
        else this.o.log.warn(`cancelling ${order.cid}: ${describeError(e)}`);
      }
    }
    const left = this.unresolved();
    for (const o of left) this.o.log.warn(`${o.cid} (${o.side} ${this.qty(o.qtySteps)}): its fate is still unknown`);
    return left.length;
  }

  /** Stop placing; resolves once the order in flight (if any) has its answer. */
  async stop(timeoutMs = 15_000): Promise<void> {
    this.stopping = true;
    this.wake?.cancel();
    this.wake = undefined;
    if (!this.pumping) return;
    await Promise.race([new Promise<void>((r) => this.idle.push(r)), this.sleep(timeoutMs)]);
  }

  get isStopping(): boolean {
    return this.stopping;
  }

  // ---- Reads ----

  snapshot(): EngineSnapshot {
    let buys = 0;
    let sells = 0;
    let waiting = 0;
    let unknown = 0;
    for (const l of this.levels) {
      if (l.order) {
        if (l.order.side === "BUY") buys++;
        else sells++;
        if (l.order.status === "unknown") unknown++;
      } else if (l.want !== null) waiting++;
    }
    return { buys, sells, waiting, unknown, positionSteps: this.position, expectedSteps: (this.o.existingSteps ?? 0) + this.botSteps, stats: { ...this.stats } };
  }

  /** Every order of this run that may be on the book. */
  liveClientOrderIds(): string[] {
    const ids: string[] = [];
    for (const l of this.levels) if (l.order) ids.push(l.order.cid);
    for (const o of this.detached.values()) ids.push(o.cid);
    return ids;
  }

  /** What each level wants and works, for tests and the debug log. */
  levelStates(): Array<{ index: number; want: Side | null; target: string; executed: string; order: { cid: string; side: Side; qty: string; status: OrderStatus; reduceOnly: boolean } | null; basis: number | undefined }> {
    return this.levels.map((l) => ({
      index: l.index,
      want: l.want,
      target: this.qty(l.targetSteps),
      executed: this.qty(l.cycleSteps),
      order: l.order ? { cid: l.order.cid, side: l.order.side, qty: this.qty(l.order.qtySteps), status: l.order.status, reduceOnly: l.order.reduceOnly } : null,
      basis: l.basis,
    }));
  }
}

function mergeBasis(a: number | undefined, aSteps: number, b: number | undefined, bSteps: number): number | undefined {
  if (a === undefined) return b;
  if (b === undefined) return a;
  return (a * aSteps + b * bSteps) / (aSteps + bSteps);
}
