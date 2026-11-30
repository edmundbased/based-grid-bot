/**
 * A symbol's trading rules from GET /fapi/v1/exchangeInfo: tick, lot, sizes, minimum notional, the taker collar and
 * the margin rates. Quantities are in lot steps, prices in ticks (decimal.ts).
 */

import type { ExchangeFilter, ExchangeInfo, ExchangeSymbol } from "./api.js";
import { parseStep, stepsOf, type Step } from "./decimal.js";

export interface SymbolRules {
  symbol: string;
  status: string;
  atlasMode: string | undefined;
  baseAsset: string;
  quoteAsset: string;
  tick: Step;
  minPrice: number;
  maxPrice: number;
  lot: Step;
  minQtySteps: number;
  maxQtySteps: number;
  /** MARKET orders' largest size, in lot steps. */
  marketMaxQtySteps: number;
  minNotional: number;
  /** The most resting orders one account may have here (MAX_NUM_ORDERS), when listed. */
  maxNumOrders: number | undefined;
  /** PERCENT_PRICE: the collar for orders that take liquidity, as multipliers of the mark. */
  percentUp: number | undefined;
  percentDown: number | undefined;
  /** First bracket's maintenance rate, a fraction (maintMarginPercent ÷ 100). */
  maintMarginRate: number;
  /** The market's maximum leverage: 100 ÷ requiredMarginPercent, rounded down. */
  maxLeverage: number;
}

export interface ApiLimits {
  weightPerMinute: number;
  ordersPer10s: number;
  ordersPerMinute: number;
}

/** The documented defaults, used until exchangeInfo says otherwise. */
export const DEFAULT_LIMITS: ApiLimits = { weightPerMinute: 2400, ordersPer10s: 50, ordersPerMinute: 600 };

function filter(s: ExchangeSymbol, type: string): ExchangeFilter | undefined {
  return s.filters.find((f) => f.filterType === type);
}

function str(f: ExchangeFilter | undefined, key: string): string | undefined {
  const v = f?.[key];
  return typeof v === "string" ? v : typeof v === "number" ? String(v) : undefined;
}

function num(f: ExchangeFilter | undefined, key: string): number | undefined {
  const s = str(f, key);
  const n = s === undefined ? NaN : Number(s);
  return Number.isFinite(n) ? n : undefined;
}

/** Find `symbol` (BTCUSDT, or Atlas's BTCUSDT-PERP) in exchangeInfo. */
export function findSymbol(info: ExchangeInfo, symbol: string): ExchangeSymbol | undefined {
  const want = symbol.toUpperCase();
  return info.symbols.find((s) => s.symbol.toUpperCase() === want || s.atlasSymbol?.toUpperCase() === want);
}

export function rulesFrom(info: ExchangeInfo, symbol: string): SymbolRules {
  const s = findSymbol(info, symbol);
  if (!s) throw new Error(`${symbol} is not listed in exchangeInfo`);
  const price = filter(s, "PRICE_FILTER");
  const lotFilter = filter(s, "LOT_SIZE");
  const marketLot = filter(s, "MARKET_LOT_SIZE");
  const tickText = str(price, "tickSize");
  const stepText = str(lotFilter, "stepSize");
  if (!tickText || !stepText) throw new Error(`${s.symbol}: exchangeInfo lacks PRICE_FILTER.tickSize or LOT_SIZE.stepSize`);
  const tick = parseStep(tickText);
  const lot = parseStep(stepText);
  const required = Number(s.requiredMarginPercent ?? "");
  const maint = Number(s.maintMarginPercent ?? "");
  const percent = filter(s, "PERCENT_PRICE");
  const maxNum = num(filter(s, "MAX_NUM_ORDERS"), "limit");
  return {
    symbol: s.symbol,
    status: s.status,
    atlasMode: s.atlasMode,
    baseAsset: s.baseAsset,
    quoteAsset: s.quoteAsset,
    tick,
    minPrice: num(price, "minPrice") ?? tick.value,
    maxPrice: num(price, "maxPrice") ?? Number.MAX_SAFE_INTEGER,
    lot,
    minQtySteps: Math.max(1, stepsOf(num(lotFilter, "minQty") ?? lot.value, lot, "ceil")),
    maxQtySteps: stepsOf(num(lotFilter, "maxQty") ?? Number.MAX_SAFE_INTEGER * lot.value, lot, "floor"),
    marketMaxQtySteps: stepsOf(num(marketLot, "maxQty") ?? num(lotFilter, "maxQty") ?? Number.MAX_SAFE_INTEGER * lot.value, lot, "floor"),
    minNotional: num(filter(s, "MIN_NOTIONAL"), "notional") ?? 0,
    maxNumOrders: maxNum,
    percentUp: num(percent, "multiplierUp"),
    percentDown: num(percent, "multiplierDown"),
    maintMarginRate: Number.isFinite(maint) && maint > 0 ? maint / 100 : 0.025,
    maxLeverage: Number.isFinite(required) && required > 0 ? Math.max(1, Math.floor(100 / required + 1e-9)) : 1,
  };
}

export function limitsFrom(info: ExchangeInfo): ApiLimits {
  const out = { ...DEFAULT_LIMITS };
  for (const r of info.rateLimits ?? []) {
    if (r.rateLimitType === "REQUEST_WEIGHT" && r.interval === "MINUTE" && r.intervalNum === 1) out.weightPerMinute = r.limit;
    if (r.rateLimitType === "ORDERS" && r.interval === "SECOND" && r.intervalNum === 10) out.ordersPer10s = r.limit;
    if (r.rateLimitType === "ORDERS" && r.interval === "MINUTE" && r.intervalNum === 1) out.ordersPerMinute = r.limit;
  }
  return out;
}
