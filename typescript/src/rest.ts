/**
 * The Based API over REST (GridApi), as any Binance USDⓈ-M client would call it:
 *
 * - **Signing** (https://docs.based.trade/authentication): every parameter goes in the query string; the signature covers exactly that
 *   string (`totalParams`). HMAC-SHA256 as lower-case hex, or Ed25519 as base64, percent-encoded. `X-MBX-APIKEY`
 *   carries the key. The secret is used only to sign and is never logged.
 * - **Clock**: `timestamp` is the local clock plus the offset measured from GET /fapi/v1/time; a -1021 resyncs it.
 * - **Pacing** (https://docs.based.trade/rate-limits): windows are fixed and aligned to the clock. The client reads X-MBX-USED-WEIGHT-1M,
 *   X-MBX-ORDER-COUNT-10S/-1M and X-Based-Writes-Left from every answer and waits for the next window before going
 *   past 80% of the weight or 40 of the 50 orders per 10 s; it slows down while the account's write budget is low.
 * - **Refusals with Retry-After** (429 -1003/-1015, 418, 503 -1008) were refused before reaching Atlas. What waits is
 *   what was refused: a ban (418) or the IP's request weight stops every request; an account's history budget, its
 *   order or write share, or a busy platform stops only requests of the same kind, so the dead-man switch's renewals
 *   and cancels go on. A short wait is retried in the call; a long one is the caller's to schedule. A new order whose
 *   answer was lost (a network error, a 5xx, -1000/-1001/-1006/-1007) is never sent again blind; the caller looks it
 *   up by client id (engine.ts).
 */

import { createHmac, createPrivateKey, sign as signEd25519 } from "node:crypto";
import type {
  AccountInfo,
  ApiErrorBody,
  ApiOrder,
  CommissionRate,
  ExchangeInfo,
  GridApi,
  LeverageBracket,
  NewOrder,
  PositionRisk,
  PremiumIndex,
} from "./api.js";
import { ApiError, codeOf, describeError, NetworkError, NOT_SENT } from "./errors.js";
import type { Logger } from "./log.js";
import { DEFAULT_LIMITS, type ApiLimits } from "./rules.js";

export interface Signer {
  readonly kind: "HMAC-SHA256" | "Ed25519";
  /** The `signature` parameter's value for `payload`, ready to append to the query string. */
  sign(payload: string): string;
}

export function hmacSigner(secret: string): Signer {
  return { kind: "HMAC-SHA256", sign: (payload) => createHmac("sha256", secret).update(payload).digest("hex") };
}

export function ed25519Signer(pem: string): Signer {
  const key = createPrivateKey(pem);
  if (key.asymmetricKeyType !== "ed25519") throw new Error(`the private key is ${key.asymmetricKeyType ?? "not a key"}, not Ed25519`);
  return { kind: "Ed25519", sign: (payload) => encodeURIComponent(signEd25519(null, Buffer.from(payload), key).toString("base64")) };
}

export type Params = Record<string, string | number | boolean | undefined>;

/** Parameters as a query string, in the order given; undefined values are left out. */
export function encodeParams(params: Params): string {
  return Object.entries(params)
    .filter(([, v]) => v !== undefined)
    .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(String(v))}`)
    .join("&");
}

/** What a request is, for pacing and retries. */
type Kind = "read" | "order" | "cancel" | "control" | "stream";

type Auth = "none" | "key" | "signed";

const RETRIES: Record<Kind, number> = { read: 3, order: 2, cancel: 3, control: 2, stream: 3 };

/** The longest Retry-After a read or an order waits out inside the call. */
const MAX_INLINE_WAIT_MS = 10_000;

export interface RestOptions {
  baseUrl: string;
  apiKey?: string | undefined;
  signer?: Signer | undefined;
  recvWindow?: number;
  log: Logger;
  fetchImpl?: typeof fetch;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  timeoutMs?: number;
}

export interface Usage {
  weightUsed: number;
  weightLimit: number;
  orders10s: number;
  orders1m: number;
  writesLeft: number | undefined;
}

export class BasedRest implements GridApi {
  private offsetMs = 0;
  private limits: ApiLimits = DEFAULT_LIMITS;
  private readonly fetchImpl: typeof fetch;
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly recvWindow: number;
  private readonly timeoutMs: number;
  private readonly baseUrl: string;
  /** Until when requests wait after a Retry-After: "all" for a ban or the IP's weight, else per kind of request. */
  private readonly pausedUntil = new Map<Kind | "all", number>();
  private weight = { used: 0, minute: -1 };
  private orders10s = { count: 0, window: -1 };
  private orders1m = { count: 0, window: -1 };
  private writes: { left: number | undefined; at: number } = { left: undefined, at: 0 };

  constructor(private readonly opts: RestOptions) {
    this.baseUrl = opts.baseUrl.replace(/\/+$/, "");
    this.fetchImpl = opts.fetchImpl ?? fetch;
    this.now = opts.now ?? Date.now;
    this.sleep = opts.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
    this.recvWindow = opts.recvWindow ?? 5000;
    this.timeoutMs = opts.timeoutMs ?? 10_000;
  }

  get hasCredentials(): boolean {
    return Boolean(this.opts.apiKey && this.opts.signer);
  }

  setLimits(limits: ApiLimits): void {
    this.limits = limits;
  }

  /** The server's clock now, as far as this client knows it. */
  serverNow(): number {
    return this.now() + this.offsetMs;
  }

  get clockOffsetMs(): number {
    return this.offsetMs;
  }

  usage(): Usage {
    const minute = Math.floor(this.serverNow() / 60_000);
    const w10 = Math.floor(this.serverNow() / 10_000);
    return {
      weightUsed: this.weight.minute === minute ? this.weight.used : 0,
      weightLimit: this.limits.weightPerMinute,
      orders10s: this.orders10s.window === w10 ? this.orders10s.count : 0,
      orders1m: this.orders1m.window === minute ? this.orders1m.count : 0,
      writesLeft: this.writes.left,
    };
  }

  /** Measure the clock offset: three samples, the one with the shortest round trip, its midpoint. */
  async syncTime(): Promise<number> {
    let best: { rtt: number; offset: number } | undefined;
    for (let i = 0; i < 3; i++) {
      const t0 = this.now();
      const serverTime = await this.serverTime();
      const t1 = this.now();
      const rtt = t1 - t0;
      const offset = serverTime - (t0 + rtt / 2);
      if (!best || rtt < best.rtt) best = { rtt, offset };
    }
    this.offsetMs = Math.round(best!.offset);
    return this.offsetMs;
  }

  // ---- Public ----

  async serverTime(): Promise<number> {
    const r = await this.call<{ serverTime: number }>("GET", "/fapi/v1/time", {}, "none", "read");
    return r.serverTime;
  }

  exchangeInfo(): Promise<ExchangeInfo> {
    return this.call<ExchangeInfo>("GET", "/fapi/v1/exchangeInfo", {}, "none", "read");
  }

  premiumIndex(symbol: string): Promise<PremiumIndex> {
    return this.call<PremiumIndex>("GET", "/fapi/v1/premiumIndex", { symbol }, "none", "read");
  }

  // ---- Account ----

  account(): Promise<AccountInfo> {
    return this.call<AccountInfo>("GET", "/fapi/v3/account", {}, "signed", "read");
  }

  positionRisk(symbol: string): Promise<PositionRisk[]> {
    return this.call<PositionRisk[]>("GET", "/fapi/v2/positionRisk", { symbol }, "signed", "read");
  }

  async leverageBracket(symbol: string): Promise<LeverageBracket[]> {
    const r = await this.call<LeverageBracket | LeverageBracket[]>("GET", "/fapi/v1/leverageBracket", { symbol }, "signed", "read");
    return Array.isArray(r) ? r : [r];
  }

  commissionRate(symbol: string): Promise<CommissionRate> {
    return this.call<CommissionRate>("GET", "/fapi/v1/commissionRate", { symbol }, "signed", "read");
  }

  openOrders(symbol: string): Promise<ApiOrder[]> {
    return this.call<ApiOrder[]>("GET", "/fapi/v1/openOrders", { symbol }, "signed", "read");
  }

  getOrder(symbol: string, clientOrderId: string): Promise<ApiOrder> {
    return this.call<ApiOrder>("GET", "/fapi/v1/order", { symbol, origClientOrderId: clientOrderId }, "signed", "read");
  }

  // ---- Trade ----

  setLeverage(symbol: string, leverage: number): Promise<{ leverage: number; symbol: string }> {
    return this.call("POST", "/fapi/v1/leverage", { symbol, leverage }, "signed", "control");
  }

  setMarginType(symbol: string, marginType: "CROSSED" | "ISOLATED"): Promise<unknown> {
    return this.call("POST", "/fapi/v1/marginType", { symbol, marginType }, "signed", "control");
  }

  placeOrder(o: NewOrder): Promise<ApiOrder> {
    const params: Params = {
      symbol: o.symbol,
      side: o.side,
      type: o.type,
      timeInForce: o.type === "LIMIT" ? (o.timeInForce ?? "GTC") : undefined,
      quantity: o.quantity,
      price: o.type === "LIMIT" ? o.price : undefined,
      reduceOnly: o.reduceOnly ? "true" : undefined,
      newClientOrderId: o.newClientOrderId,
      newOrderRespType: o.newOrderRespType ?? "RESULT",
    };
    return this.call<ApiOrder>("POST", "/fapi/v1/order", params, "signed", "order");
  }

  cancelOrder(symbol: string, clientOrderId: string): Promise<ApiOrder> {
    return this.call<ApiOrder>("DELETE", "/fapi/v1/order", { symbol, origClientOrderId: clientOrderId }, "signed", "cancel");
  }

  async cancelOrders(symbol: string, clientOrderIds: string[]): Promise<Array<ApiOrder | ApiErrorBody>> {
    if (clientOrderIds.length === 0) return [];
    if (clientOrderIds.length > 10) throw new Error("at most 10 orders per batch cancel");
    return this.call("DELETE", "/fapi/v1/batchOrders", { symbol, origClientOrderIdList: JSON.stringify(clientOrderIds) }, "signed", "cancel");
  }

  countdownCancelAll(symbol: string, countdownMs: number): Promise<unknown> {
    return this.call("POST", "/fapi/v1/countdownCancelAll", { symbol, countdownTime: countdownMs }, "signed", "control");
  }

  // ---- User data stream ----

  async newListenKey(): Promise<string> {
    const r = await this.call<{ listenKey: string }>("POST", "/fapi/v1/listenKey", {}, "key", "stream");
    return r.listenKey;
  }

  async keepAliveListenKey(): Promise<void> {
    await this.call("PUT", "/fapi/v1/listenKey", {}, "key", "stream");
  }

  // ---- Plumbing ----

  private async call<T>(method: string, path: string, params: Params, auth: Auth, kind: Kind): Promise<T> {
    let attempt = 0;
    let resynced = false;
    for (;;) {
      await this.pace(kind);
      try {
        return await this.once<T>(method, path, params, auth, kind);
      } catch (e) {
        attempt++;
        if (codeOf(e) === -1021 && !resynced) {
          resynced = true;
          const before = this.offsetMs;
          await this.syncTime().catch(() => undefined);
          this.opts.log.warn(`${method} ${path}: -1021 timestamp outside recvWindow; clock offset ${before} → ${this.offsetMs} ms, sending again`);
          continue;
        }
        if (attempt > RETRIES[kind] || !this.retryable(e, method, kind)) throw e;
        // A long wait (a history budget to the minute's end, a ban) isn't sat out inside one call, except by the calls
        // that must go through: cancels, the dead-man switch, the listenKey.
        if (e instanceof ApiError && (e.retryAfterMs ?? 0) > MAX_INLINE_WAIT_MS && (kind === "read" || kind === "order")) throw e;
        const wait = this.backoff(e, attempt);
        this.opts.log.warn(`${method} ${path}: ${describeError(e)}; again in ${(wait / 1000).toFixed(1)} s (${attempt}/${RETRIES[kind]})`);
        await this.sleep(wait);
      }
    }
  }

  /** Whether sending the request again is safe and worth it. */
  private retryable(e: unknown, method: string, kind: Kind): boolean {
    if (e instanceof ApiError && e.code !== undefined) {
      if (NOT_SENT.has(e.code)) return e.status !== 418 || (e.retryAfterMs ?? 0) <= 120_000;
      // The API couldn't reach Atlas: a read or a cancel can go again; a new order's outcome is the caller's to find.
      if (e.code === -1001) return kind !== "order";
      return false;
    }
    // A dropped connection or a proxy's 5xx: reads, cancels and listenKey calls are idempotent; a new order is not.
    if (e instanceof NetworkError || (e instanceof ApiError && e.status >= 500)) return method === "GET" || kind === "cancel" || kind === "stream" || kind === "control";
    return false;
  }

  private backoff(e: unknown, attempt: number): number {
    const fallback = Math.min(10_000, 500 * 2 ** (attempt - 1));
    return e instanceof ApiError && e.retryAfterMs !== undefined ? Math.max(e.retryAfterMs, 250) : fallback;
  }

  /** Wait while a Retry-After runs, or until the next window when this request would go near a limit. */
  private async pace(kind: Kind): Promise<void> {
    for (let guard = 0; guard < 100; guard++) {
      const now = this.now();
      const server = now + this.offsetMs;
      const minute = Math.floor(server / 60_000);
      const w10 = Math.floor(server / 10_000);
      let wait = Math.max(0, (this.pausedUntil.get("all") ?? 0) - now, (this.pausedUntil.get(kind) ?? 0) - now);
      let why = wait > 0 ? "Retry-After" : "";
      if (this.weight.minute === minute && this.weight.used >= 0.8 * this.limits.weightPerMinute) {
        const w = (minute + 1) * 60_000 - server + 50;
        if (w > wait) {
          wait = w;
          why = `request weight ${this.weight.used}/${this.limits.weightPerMinute}`;
        }
      }
      if (kind === "order") {
        if (this.orders10s.window === w10 && this.orders10s.count >= Math.max(1, this.limits.ordersPer10s - 10)) {
          const w = (w10 + 1) * 10_000 - server + 50;
          if (w > wait) {
            wait = w;
            why = `orders ${this.orders10s.count}/${this.limits.ordersPer10s} in 10 s`;
          }
        }
        if (this.orders1m.window === minute && this.orders1m.count >= Math.floor(0.9 * this.limits.ordersPerMinute)) {
          const w = (minute + 1) * 60_000 - server + 50;
          if (w > wait) {
            wait = w;
            why = `orders ${this.orders1m.count}/${this.limits.ordersPerMinute} a minute`;
          }
        }
      }
      if ((kind === "order" || kind === "cancel") && this.writes.left !== undefined && this.writes.left < 5 && now - this.writes.at < 2000 && wait < 300) {
        wait = 300;
        why = `write budget low (${this.writes.left} left)`;
      }
      if (wait <= 0) return;
      this.opts.log.debug(`pacing ${(wait / 1000).toFixed(2)} s: ${why}`);
      await this.sleep(wait);
    }
  }

  private noteHeaders(h: Headers): void {
    const server = this.serverNow();
    const minute = Math.floor(server / 60_000);
    const w = h.get("x-mbx-used-weight-1m");
    if (w !== null && Number.isFinite(Number(w))) this.weight = { used: Number(w), minute };
    const o10 = h.get("x-mbx-order-count-10s");
    if (o10 !== null && Number.isFinite(Number(o10))) this.orders10s = { count: Number(o10), window: Math.floor(server / 10_000) };
    const o1 = h.get("x-mbx-order-count-1m");
    if (o1 !== null && Number.isFinite(Number(o1))) this.orders1m = { count: Number(o1), window: minute };
    const wl = h.get("x-based-writes-left");
    if (wl !== null && Number.isFinite(Number(wl))) this.writes = { left: Number(wl), at: this.now() };
  }

  private async once<T>(method: string, path: string, params: Params, auth: Auth, kind: Kind): Promise<T> {
    let query = encodeParams(params);
    if (auth === "signed") {
      if (!this.opts.signer) throw new Error(`${method} ${path} needs an API secret or Ed25519 key`);
      query = encodeParams({ ...params, recvWindow: this.recvWindow, timestamp: Math.round(this.serverNow()) });
      query += `&signature=${this.opts.signer.sign(query)}`;
    }
    const headers: Record<string, string> = {};
    if (auth !== "none") {
      if (!this.opts.apiKey) throw new Error(`${method} ${path} needs an API key (BASED_API_KEY)`);
      headers["X-MBX-APIKEY"] = this.opts.apiKey;
    }
    const url = `${this.baseUrl}${path}${query ? `?${query}` : ""}`;
    let res: Response;
    let text: string;
    try {
      res = await this.fetchImpl(url, { method, headers, signal: AbortSignal.timeout(this.timeoutMs) });
      text = await res.text();
    } catch (e) {
      // Never put the URL in the message: it carries the signature.
      throw new NetworkError(`${method} ${path}: ${e instanceof Error ? e.message : String(e)}`);
    }
    this.noteHeaders(res.headers);
    let body: unknown;
    try {
      body = text ? JSON.parse(text) : undefined;
    } catch {
      body = undefined;
    }
    const err = body as { code?: unknown; msg?: unknown } | undefined;
    const code = typeof err?.code === "number" ? err.code : undefined;
    const msg = typeof err?.msg === "string" ? err.msg : text.slice(0, 200);
    if (!res.ok || (code !== undefined && code < 0 && !Array.isArray(body))) {
      const retryAfterMs = parseRetryAfter(res.headers.get("retry-after"));
      if (retryAfterMs !== undefined && (res.status === 429 || res.status === 418 || res.status === 503)) {
        // The IP's request weight (and a ban) stop everything; an account budget or a busy platform, this kind only.
        const ipWide = res.status === 418 || (code === -1003 && !/history|kline/i.test(msg));
        const scope: Kind | "all" = ipWide ? "all" : kind;
        this.pausedUntil.set(scope, Math.max(this.pausedUntil.get(scope) ?? 0, this.now() + retryAfterMs));
      }
      throw new ApiError(res.status, code, msg, retryAfterMs);
    }
    if (kind === "order") this.opts.log.debug(`${method} ${path} ${params.side ?? ""} ${params.quantity ?? ""} @ ${params.price ?? "market"} ${params.newClientOrderId ?? ""}: HTTP ${res.status}`);
    return body as T;
  }
}

/** Retry-After in seconds (Binance's form) or an HTTP date, as milliseconds. */
export function parseRetryAfter(v: string | null): number | undefined {
  if (v === null || v.trim() === "") return undefined;
  const s = Number(v);
  if (Number.isFinite(s)) return Math.max(0, s * 1000);
  const at = Date.parse(v);
  return Number.isFinite(at) ? Math.max(0, at - Date.now()) : undefined;
}
