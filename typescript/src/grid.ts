/**
 * Grid math, pure: the price levels, which side each level starts on, which orders close a position (and may be
 * reduce-only), and how much of the Based API's leverage cap the grid uses at every price in its range.
 *
 * The model. Levels p_0 < … < p_N (N = the grid count). The start index k is the level nearest the mark: it gets no
 * order (the gap); levels below it start with a buy, levels above with a sell. When a buy at level i fills, a sell
 * goes to i+1; when a sell at i fills, a buy goes to i−1. So with the price near level j the grid holds buys below j
 * and sells above it, and the grid's position is (anchor − j) × qty, where the anchor depends on the mode:
 *
 * - neutral: anchor = k. No position at the start; long below it, short above it.
 * - long:    anchor = N. Opens (N − k) × qty long at the start (a market buy, as Binance's long grid does), so the
 *            sells above are all closes; the position runs from 0 (top of the range) to N × qty (bottom).
 * - short:   anchor = 0. Opens k × qty short at the start; the buys below are all closes.
 *
 * A buy at level i closes (part of) a short iff i ≥ anchor; a sell at i closes a long iff i ≤ anchor. Closing orders
 * may go reduce-only, which the API's leverage cap doesn't count.
 */

import type { Side } from "./api.js";
import { formatSteps, stepsOf } from "./decimal.js";
import type { SymbolRules } from "./rules.js";

export type Mode = "neutral" | "long" | "short";
export type Spacing = "arithmetic" | "geometric";

/** The most grids (intervals) a plan may have: every level but one holds an order. */
export const MAX_GRIDS = 200;

/** The margin reserve the API's cap puts on opening orders, per unit of leverage (20 bps × L; https://docs.based.trade/differences). */
export const CAP_RESERVE_PER_LEVERAGE = 0.002;

export class GridError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "GridError";
  }
}

export interface GridLevel {
  index: number;
  /** The price in ticks: exact. */
  ticks: number;
  price: number;
  /** The price as sent. */
  text: string;
}

export interface GridSpec {
  lower: number;
  upper: number;
  grids: number;
  spacing: Spacing;
  mode: Mode;
  /** Quantity per order in the base asset, or… */
  qty?: number | undefined;
  /** …the quote amount per order: the quantity is the least that is worth at least this at the lowest level. */
  orderUsdt?: number | undefined;
  /** Send closing orders reduce-only (the leverage cap doesn't count them). */
  reduceOnlyCloses: boolean;
}

export interface PlannedOrder {
  level: number;
  side: Side;
  price: number;
  priceText: string;
  qtySteps: number;
  reduceOnly: boolean;
  notional: number;
}

export interface GridPlan {
  symbol: string;
  mode: Mode;
  spacing: Spacing;
  levels: GridLevel[];
  /** N: the number of intervals; there are N + 1 levels. */
  grids: number;
  /** k: the level nearest the mark at the start, left empty. */
  startIndex: number;
  anchor: number;
  mark: number;
  qtySteps: number;
  qtyText: string;
  /** Opened at market before the grid is placed: + long, − short, in lot steps. */
  initialPositionSteps: number;
  orders: PlannedOrder[];
  reduceOnlyCloses: boolean;
  /** The smallest and largest step between neighbouring levels, as a fraction of the lower one. */
  minStepPct: number;
  maxStepPct: number;
  /** What the quantity was asked as, when it had to be rounded onto the lot. */
  qtyNote: string | undefined;
}

/** The N + 1 prices from `lower` to `upper`, rounded to the tick; neighbours must stay distinct. */
export function gridLevels(lower: number, upper: number, grids: number, spacing: Spacing, rules: SymbolRules): GridLevel[] {
  if (!(Number.isFinite(lower) && Number.isFinite(upper)) || lower <= 0) throw new GridError(`the range must be positive prices (got ${lower} – ${upper})`);
  if (upper <= lower) throw new GridError(`the upper price (${upper}) must be above the lower (${lower})`);
  if (!Number.isInteger(grids) || grids < 2 || grids > MAX_GRIDS) throw new GridError(`--grids must be a whole number from 2 to ${MAX_GRIDS} (got ${grids})`);
  const levels: GridLevel[] = [];
  for (let i = 0; i <= grids; i++) {
    const raw = i === 0 ? lower : i === grids ? upper : spacing === "geometric" ? lower * Math.pow(upper / lower, i / grids) : lower + ((upper - lower) * i) / grids;
    const ticks = stepsOf(raw, rules.tick, "round");
    const prev = levels[i - 1];
    if (prev && ticks <= prev.ticks) {
      throw new GridError(
        `levels ${i - 1} and ${i} round to the same price (${prev.text}) at a tick of ${rules.tick.text}: use fewer grids or a wider range`,
      );
    }
    const price = ticks * rules.tick.value;
    if (price < rules.minPrice || price > rules.maxPrice) throw new GridError(`level ${i} (${price}) is outside the symbol's price filter (${rules.minPrice} – ${rules.maxPrice})`);
    levels.push({ index: i, ticks, price, text: formatSteps(ticks, rules.tick) });
  }
  return levels;
}

/** The level nearest the mark; the mark must be inside the range. */
export function startIndexFor(levels: readonly GridLevel[], mark: number): number {
  const first = levels[0]!;
  const last = levels[levels.length - 1]!;
  if (mark < first.price || mark > last.price) throw new GridError(`the mark (${mark}) is outside the range ${first.text} – ${last.text}`);
  let best = 0;
  for (const l of levels) if (Math.abs(l.price - mark) < Math.abs(levels[best]!.price - mark)) best = l.index;
  return best;
}

export function anchorFor(mode: Mode, startIndex: number, grids: number): number {
  return mode === "long" ? grids : mode === "short" ? 0 : startIndex;
}

/** Whether an order at `level` closes (part of) the grid's position: such orders may be reduce-only. */
export function isClosing(side: Side, level: number, anchor: number): boolean {
  return side === "BUY" ? level >= anchor : level <= anchor;
}

export function opposite(side: Side): Side {
  return side === "BUY" ? "SELL" : "BUY";
}

/** The quantity per order in lot steps, checked against LOT_SIZE and MIN_NOTIONAL at the lowest level. */
export function resolveQty(spec: Pick<GridSpec, "qty" | "orderUsdt">, lowest: number, rules: SymbolRules): { steps: number; note: string | undefined } {
  let steps: number;
  let note: string | undefined;
  if (spec.qty !== undefined) {
    if (!(spec.qty > 0)) throw new GridError(`--qty must be positive (got ${spec.qty})`);
    steps = stepsOf(spec.qty, rules.lot, "floor");
    const text = formatSteps(steps, rules.lot);
    if (Number(text) !== spec.qty) note = `--qty ${spec.qty} rounded down to the lot step ${rules.lot.text}: ${text}`;
  } else if (spec.orderUsdt !== undefined) {
    if (!(spec.orderUsdt > 0)) throw new GridError(`--order-usdt must be positive (got ${spec.orderUsdt})`);
    steps = stepsOf(spec.orderUsdt / lowest, rules.lot, "ceil");
    note = `from --order-usdt ${spec.orderUsdt}: the least quantity worth that at the lowest level`;
  } else {
    throw new GridError("give the size of each order: --qty (base asset) or --order-usdt (quote)");
  }
  const min = formatSteps(rules.minQtySteps, rules.lot);
  if (steps < rules.minQtySteps) throw new GridError(`the quantity per order is below the minimum of ${min} ${rules.baseAsset}`);
  if (steps > rules.maxQtySteps) throw new GridError(`the quantity per order is above the maximum of ${formatSteps(rules.maxQtySteps, rules.lot)} ${rules.baseAsset}`);
  const notional = steps * rules.lot.value * lowest;
  if (notional < rules.minNotional) {
    const need = formatSteps(Math.max(rules.minQtySteps, stepsOf(rules.minNotional / lowest, rules.lot, "ceil")), rules.lot);
    throw new GridError(
      `an order of ${formatSteps(steps, rules.lot)} ${rules.baseAsset} at the lowest level (${lowest}) is worth ${notional.toFixed(2)} ${rules.quoteAsset}, ` +
        `below the minimum notional of ${rules.minNotional}: use at least --qty ${need}`,
    );
  }
  return { steps, note };
}

export function buildPlan(spec: GridSpec, rules: SymbolRules, mark: number): GridPlan {
  const levels = gridLevels(spec.lower, spec.upper, spec.grids, spec.spacing, rules);
  const k = startIndexFor(levels, mark);
  const anchor = anchorFor(spec.mode, k, spec.grids);
  const { steps: qtySteps, note } = resolveQty(spec, levels[0]!.price, rules);
  if (rules.maxNumOrders !== undefined && spec.grids > rules.maxNumOrders) {
    throw new GridError(`${spec.grids} grids would rest more orders than ${rules.symbol} allows one account (${rules.maxNumOrders})`);
  }
  const orders: PlannedOrder[] = [];
  for (const l of levels) {
    if (l.index === k) continue;
    const side: Side = l.index < k ? "BUY" : "SELL";
    orders.push({
      level: l.index,
      side,
      price: l.price,
      priceText: l.text,
      qtySteps,
      reduceOnly: spec.reduceOnlyCloses && isClosing(side, l.index, anchor),
      notional: qtySteps * rules.lot.value * l.price,
    });
  }
  let minStep = Infinity;
  let maxStep = 0;
  for (let i = 1; i < levels.length; i++) {
    const s = (levels[i]!.price - levels[i - 1]!.price) / levels[i - 1]!.price;
    minStep = Math.min(minStep, s);
    maxStep = Math.max(maxStep, s);
  }
  return {
    symbol: rules.symbol,
    mode: spec.mode,
    spacing: spec.spacing,
    levels,
    grids: spec.grids,
    startIndex: k,
    anchor,
    mark,
    qtySteps,
    qtyText: formatSteps(qtySteps, rules.lot),
    initialPositionSteps: (anchor - k) * qtySteps,
    orders,
    reduceOnlyCloses: spec.reduceOnlyCloses,
    minStepPct: minStep,
    maxStepPct: maxStep,
    qtyNote: note,
  };
}

/** A grid whose step can't pay two maker fees loses money on every round trip. */
export function profitProblem(plan: GridPlan, makerRate: number): string | undefined {
  const fees = 2 * makerRate;
  if (plan.minStepPct > fees) return undefined;
  return (
    `the narrowest grid step (${(plan.minStepPct * 100).toFixed(3)}%) doesn't cover two maker fees (${(fees * 100).toFixed(3)}%): ` +
    "every round trip would lose money. Use fewer grids or a wider range"
  );
}

export interface CapInputs {
  leverage: number;
  takerRate: number;
  /** A position the account already had, kept (signed, lot steps). */
  existingSteps?: number;
  /** Cross equity (cross wallet + cross unrealized PnL), when known. */
  equity?: number | undefined;
}

/** The account at one price of the range, with the grid in its regular state there. */
export interface CapPoint {
  /** The grid's gap is at this level; the mark is its price (the mark itself at the start). */
  level: number;
  mark: number;
  /** The account's position, signed, in the base asset. */
  position: number;
  /** PnL since the start at this mark (ignoring fees and funding). */
  pnl: number;
  /** What the cap counts on each side: the position at the mark and resting opening orders × the reserve. */
  buySide: number;
  sellSide: number;
  /** The maintenance margin the API estimates for the position (notional × (maintenance rate + taker fee)). */
  maintenance: number;
}

export interface CapReport {
  leverage: number;
  reserve: number;
  points: CapPoint[];
  start: CapPoint;
  /** The least cross equity at the start for which nothing the grid places in its range passes the cap. */
  requiredEquity: number;
  requiredAt: { level: number; side: Side };
  /** The least for the orders placed at the start alone. */
  requiredEquityAtStart: number;
  /** Equity must stay above this at the start for the position to stay above maintenance margin across the range. */
  liquidationEquity: number;
  liquidationAt: number;
  /** The largest position the grid holds in the range (base asset; existing position included). */
  maxLong: number;
  maxShort: number;
  equity: number | undefined;
}

/**
 * The Based API's cap (cross): on the order's side, the position at the mark plus resting opening orders, each at the
 * higher of its price and the mark × (1 + 0.2% × L), may not pass cross equity × L. Reduce-only orders aren't counted.
 * This walks the price across the range one level at a time from the start, with the grid's orders as they would rest
 * there, and the PnL the position has made or lost getting there (equity moves with it).
 */
export function analyseCap(plan: GridPlan, rules: SymbolRules, inputs: CapInputs): CapReport {
  const L = inputs.leverage;
  const reserve = 1 + CAP_RESERVE_PER_LEVERAGE * L;
  const q = plan.qtySteps * rules.lot.value;
  const k = plan.startIndex;
  const existing = (inputs.existingSteps ?? 0) * rules.lot.value;
  const initial = plan.initialPositionSteps * rules.lot.value;
  const opening = (side: Side, level: number) => !(plan.reduceOnlyCloses && isClosing(side, level, plan.anchor));
  const points: CapPoint[] = [];
  for (let j = 0; j <= plan.grids; j++) {
    const mark = j === k ? plan.mark : plan.levels[j]!.price;
    // From the start to level j: the initial market order at the mark, then a fill at each level crossed.
    let position = existing + initial;
    let cash = -initial * plan.mark - existing * plan.mark;
    for (let c = k - 1; c >= j; c--) {
      position += q;
      cash -= q * plan.levels[c]!.price;
    }
    for (let c = k + 1; c <= j; c++) {
      position -= q;
      cash += q * plan.levels[c]!.price;
    }
    const pnl = position * mark + cash;
    let restingBuys = 0;
    let restingSells = 0;
    for (const l of plan.levels) {
      if (l.index < j && opening("BUY", l.index)) restingBuys += q * Math.max(l.price, mark);
      if (l.index > j && opening("SELL", l.index)) restingSells += q * Math.max(l.price, mark);
    }
    points.push({
      level: j,
      mark,
      position,
      pnl,
      buySide: Math.max(position, 0) * mark + restingBuys * reserve,
      sellSide: Math.max(-position, 0) * mark + restingSells * reserve,
      maintenance: Math.abs(position) * mark * (rules.maintMarginRate + inputs.takerRate),
    });
  }
  const start = points[k]!;
  let requiredEquity = 0;
  let requiredAt = { level: k, side: "BUY" as Side };
  let liquidationEquity = 0;
  let liquidationAt = k;
  for (const p of points) {
    for (const side of ["BUY", "SELL"] as const) {
      const need = (side === "BUY" ? p.buySide : p.sellSide) / L - p.pnl;
      if (need > requiredEquity) {
        requiredEquity = need;
        requiredAt = { level: p.level, side };
      }
    }
    const liq = p.maintenance - p.pnl;
    if (liq > liquidationEquity) {
      liquidationEquity = liq;
      liquidationAt = p.level;
    }
  }
  return {
    leverage: L,
    reserve,
    points,
    start,
    requiredEquity,
    requiredAt,
    requiredEquityAtStart: Math.max(start.buySide, start.sellSide) / L,
    liquidationEquity,
    liquidationAt,
    maxLong: Math.max(0, ...points.map((p) => p.position)),
    maxShort: Math.max(0, ...points.map((p) => -p.position)),
    equity: inputs.equity,
  };
}
