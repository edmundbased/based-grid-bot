/**
 * The slice of the Based API (Binance USDⓈ-M Futures compatible, under /fapi) the bot uses, as an interface: the
 * REST client (rest.ts) implements it against the network, and tests implement it with a fake (testing.ts). Shapes are
 * Binance's; only the fields the bot reads are typed.
 */

export type Side = "BUY" | "SELL";

export interface ExchangeFilter {
  filterType: string;
  [key: string]: unknown;
}

export interface ExchangeSymbol {
  symbol: string;
  status: string;
  baseAsset: string;
  quoteAsset: string;
  maintMarginPercent?: string;
  requiredMarginPercent?: string;
  filters: ExchangeFilter[];
  orderTypes?: string[];
  timeInForce?: string[];
  /** The Based API's own: Atlas's name for the market (BTCUSDT-PERP). */
  atlasSymbol?: string;
  /** NORMAL, REDUCE_ONLY or CLOSE_ONLY. */
  atlasMode?: string;
}

export interface RateLimit {
  rateLimitType: string;
  interval: string;
  intervalNum: number;
  limit: number;
}

export interface ExchangeInfo {
  serverTime?: number;
  rateLimits: RateLimit[];
  symbols: ExchangeSymbol[];
}

export interface PremiumIndex {
  symbol: string;
  markPrice: string;
  indexPrice?: string;
  lastFundingRate?: string;
  time?: number;
}

export interface AccountInfo {
  totalWalletBalance: string;
  totalMarginBalance: string;
  totalCrossWalletBalance: string;
  totalCrossUnPnl: string;
  availableBalance: string;
  totalUnrealizedProfit?: string;
  positions?: Array<{ symbol: string; positionAmt: string }>;
}

export interface PositionRisk {
  symbol: string;
  positionAmt: string;
  entryPrice: string;
  markPrice: string;
  unRealizedProfit: string;
  liquidationPrice?: string;
  leverage: string;
  marginType: string;
}

export interface LeverageBracket {
  symbol: string;
  brackets: Array<{ bracket: number; initialLeverage: number; notionalCap: number; notionalFloor: number; maintMarginRatio: number }>;
}

export interface CommissionRate {
  symbol: string;
  makerCommissionRate: string;
  takerCommissionRate: string;
}

/** An order as the API answers it (new, cancel, query, openOrders). */
export interface ApiOrder {
  orderId: number;
  symbol: string;
  status: string;
  clientOrderId: string;
  price: string;
  avgPrice: string;
  origQty: string;
  executedQty: string;
  cumQuote?: string;
  timeInForce?: string;
  type: string;
  reduceOnly?: boolean;
  side: Side;
  time?: number;
  updateTime?: number;
}

/** A Binance error body, as a batch answers a refused item. */
export interface ApiErrorBody {
  code: number;
  msg: string;
}

export interface NewOrder {
  symbol: string;
  side: Side;
  type: "LIMIT" | "MARKET";
  quantity: string;
  price?: string;
  /** GTC, or GTX for post-only; ignored on MARKET. */
  timeInForce?: "GTC" | "GTX" | "IOC";
  reduceOnly?: boolean;
  newClientOrderId: string;
  newOrderRespType?: "ACK" | "RESULT";
}

/** What the grid engine needs: orders, their state, and the position. */
export interface EngineApi {
  placeOrder(order: NewOrder): Promise<ApiOrder>;
  cancelOrder(symbol: string, clientOrderId: string): Promise<ApiOrder>;
  /** One order by its client id; throws ApiError -2013 when the API knows no such order. */
  getOrder(symbol: string, clientOrderId: string): Promise<ApiOrder>;
  openOrders(symbol: string): Promise<ApiOrder[]>;
  positionRisk(symbol: string): Promise<PositionRisk[]>;
}

/** Everything the bot calls. */
export interface GridApi extends EngineApi {
  serverTime(): Promise<number>;
  exchangeInfo(): Promise<ExchangeInfo>;
  premiumIndex(symbol: string): Promise<PremiumIndex>;
  account(): Promise<AccountInfo>;
  leverageBracket(symbol: string): Promise<LeverageBracket[]>;
  commissionRate(symbol: string): Promise<CommissionRate>;
  setLeverage(symbol: string, leverage: number): Promise<{ leverage: number; symbol: string }>;
  setMarginType(symbol: string, marginType: "CROSSED" | "ISOLATED"): Promise<unknown>;
  /** Up to 10 orders by client id; each answers its order or its own error, in the order given. */
  cancelOrders(symbol: string, clientOrderIds: string[]): Promise<Array<ApiOrder | ApiErrorBody>>;
  /** The per-symbol dead-man switch: cancel the symbol's open orders after `countdownMs` without a renewal; 0 stops it. */
  countdownCancelAll(symbol: string, countdownMs: number): Promise<unknown>;
  newListenKey(): Promise<string>;
  keepAliveListenKey(): Promise<void>;
}

export function isErrorBody(v: unknown): v is ApiErrorBody {
  return typeof v === "object" && v !== null && typeof (v as ApiErrorBody).code === "number" && typeof (v as ApiErrorBody).msg === "string" && !("orderId" in v);
}
