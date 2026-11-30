/**
 * The user data stream (https://docs.based.trade/websocket/user-data-streams), on one combined connection with the symbol's mark price:
 * `wss://…/stream?streams=<listenKey>/<symbol>@markPrice@1s`. The mark arrives every second, which doubles as the
 * connection's heartbeat.
 *
 * - POST /fapi/v1/listenKey for the key, PUT every 30 minutes to keep it (it lasts 60); -1125 or `listenKeyExpired`:
 *   a new key, a new connection.
 * - A close with 1012 is the server restarting: reconnect at once, and the server sends what was missed. Any other
 *   close, an error, or 30 s without a message: reconnect with backoff (1 s doubling to 30 s), then reconcile by REST,
 *   since events sent while away aren't replayed. 4000, or `userStreamResync` with `c` false: reconcile.
 * - The listenKey is a credential of sorts (it reads the account): it is never logged.
 */

import type { Logger } from "./log.js";

export interface StreamApi {
  newListenKey(): Promise<string>;
  keepAliveListenKey(): Promise<void>;
}

export interface StreamHandlers {
  /** A user data event (ORDER_TRADE_UPDATE, ACCOUNT_UPDATE, …), unwrapped. */
  onUserEvent(event: Record<string, unknown>): void;
  onMark(price: number): void;
  /** The view may have missed events: read the state again by REST. */
  onResync(why: string): void;
}

export interface StreamOptions {
  api: StreamApi;
  wsBase: string;
  symbol: string;
  log: Logger;
  handlers: StreamHandlers;
  WebSocketImpl?: typeof WebSocket;
  now?: () => number;
  keepAliveMs?: number;
  silenceMs?: number;
}

const BACKOFF_MS = [1_000, 2_000, 4_000, 8_000, 16_000, 30_000];

export class UserStream {
  private ws: WebSocket | undefined;
  private listenKey = "";
  private stopped = false;
  private attempt = 0;
  private openedAt = 0;
  private lastMessageAt = 0;
  private resyncOnOpen = false;
  private keepAlive: ReturnType<typeof setInterval> | undefined;
  private watchdog: ReturnType<typeof setInterval> | undefined;
  private reconnectTimer: ReturnType<typeof setTimeout> | undefined;
  private readonly now: () => number;
  private connected = false;
  /** Resolves start() at the first open, whichever attempt it is. */
  private firstOpen: (() => void) | undefined;

  constructor(private readonly o: StreamOptions) {
    this.now = o.now ?? Date.now;
  }

  get isConnected(): boolean {
    return this.connected;
  }

  /** Get a listenKey and connect; resolves once the first connection is open. */
  async start(): Promise<void> {
    this.listenKey = await this.o.api.newListenKey();
    this.o.log.redact(this.listenKey);
    this.keepAlive = setInterval(() => void this.renew(), this.o.keepAliveMs ?? 30 * 60_000);
    this.watchdog = setInterval(() => this.checkSilence(), 5_000);
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("the user data stream didn't open within 15 s")), 15_000);
      this.firstOpen = () => {
        clearTimeout(timer);
        resolve();
      };
      this.connect();
    });
  }

  stop(): void {
    this.stopped = true;
    clearInterval(this.keepAlive);
    clearInterval(this.watchdog);
    clearTimeout(this.reconnectTimer);
    try {
      this.ws?.close(1000);
    } catch {
      // closing a socket that never opened
    }
    this.ws = undefined;
    this.connected = false;
  }

  private url(): string {
    return `${this.o.wsBase.replace(/\/+$/, "")}/stream?streams=${this.listenKey}/${this.o.symbol.toLowerCase()}@markPrice@1s`;
  }

  private connect(): void {
    if (this.stopped) return;
    const Impl = this.o.WebSocketImpl ?? WebSocket;
    const ws = new Impl(this.url());
    this.ws = ws;
    this.lastMessageAt = this.now();
    ws.addEventListener("open", () => {
      if (this.ws !== ws) return;
      this.connected = true;
      this.openedAt = this.now();
      this.lastMessageAt = this.now();
      this.o.log.info(`user data stream connected${this.attempt > 0 ? ` (after ${this.attempt} attempt${this.attempt === 1 ? "" : "s"})` : ""}`);
      this.firstOpen?.();
      this.firstOpen = undefined;
      if (this.resyncOnOpen) {
        this.resyncOnOpen = false;
        this.o.handlers.onResync("the stream reconnected");
      }
    });
    ws.addEventListener("message", (ev: MessageEvent) => {
      if (this.ws !== ws) return;
      this.lastMessageAt = this.now();
      if (this.now() - this.openedAt > 60_000) this.attempt = 0;
      this.onMessage(typeof ev.data === "string" ? ev.data : String(ev.data));
    });
    ws.addEventListener("error", () => {
      // The close that follows says what to do.
    });
    ws.addEventListener("close", (ev: CloseEvent) => {
      if (this.ws !== ws) return;
      this.connected = false;
      this.ws = undefined;
      if (this.stopped) return;
      if (ev.code === 1012) {
        this.o.log.warn("user data stream: the server is restarting (1012); reconnecting, it sends what was missed");
        this.reconnect(0, false);
        return;
      }
      const why = ev.code === 4000 ? "the server asked for a reconcile (4000)" : `closed (${ev.code}${ev.reason ? ` ${ev.reason}` : ""})`;
      const delay = BACKOFF_MS[Math.min(this.attempt, BACKOFF_MS.length - 1)]!;
      this.o.log.warn(`user data stream ${why}; reconnecting in ${delay / 1000} s`);
      this.reconnect(delay, true);
    });
  }

  private reconnect(delay: number, resync: boolean): void {
    if (this.stopped) return;
    this.attempt++;
    if (resync) this.resyncOnOpen = true;
    clearTimeout(this.reconnectTimer);
    this.reconnectTimer = setTimeout(() => this.connect(), delay);
  }

  /** An open connection with nothing for 30 s (the mark comes every second), or an attempt that never opened. */
  private checkSilence(): void {
    if (this.stopped || !this.ws) return;
    const silent = this.now() - this.lastMessageAt;
    if (silent > (this.o.silenceMs ?? 30_000)) {
      this.o.log.warn(
        this.connected ? `user data stream silent for ${Math.round(silent / 1000)} s (the mark comes every second): reconnecting` : `user data stream didn't open in ${Math.round(silent / 1000)} s: trying again`,
      );
      const ws = this.ws;
      this.ws = undefined;
      this.connected = false;
      try {
        ws.close(4001, "silent");
      } catch {
        // already closing
      }
      this.reconnect(BACKOFF_MS[Math.min(this.attempt, BACKOFF_MS.length - 1)]!, true);
    }
  }

  private async renew(): Promise<void> {
    try {
      await this.o.api.keepAliveListenKey();
    } catch (e) {
      this.o.log.warn(`listenKey keepalive failed (${e instanceof Error ? e.message : String(e)}): getting a new one`);
      await this.newKey();
    }
  }

  private async newKey(): Promise<void> {
    try {
      const key = await this.o.api.newListenKey();
      this.o.log.redact(key);
      if (key !== this.listenKey) {
        this.listenKey = key;
        const ws = this.ws;
        this.ws = undefined;
        this.connected = false;
        try {
          ws?.close(1000);
        } catch {
          // already closing
        }
        this.reconnect(0, true);
      }
    } catch (e) {
      this.o.log.error(`couldn't get a listenKey: ${e instanceof Error ? e.message : String(e)}; trying again in 30 s`);
      setTimeout(() => void this.newKey(), 30_000).unref?.();
    }
  }

  private onMessage(text: string): void {
    let msg: unknown;
    try {
      msg = JSON.parse(text);
    } catch {
      this.o.log.debug(`stream: unreadable message (${text.length} bytes)`);
      return;
    }
    if (typeof msg !== "object" || msg === null) return;
    const m = msg as { stream?: unknown; data?: unknown; error?: { code?: number; msg?: string } };
    if (m.error) {
      this.o.log.warn(`stream error ${m.error.code ?? ""}: ${m.error.msg ?? ""}`);
      if (m.error.code === -1125) void this.newKey();
      return;
    }
    const data = (m.data !== undefined && typeof m.stream === "string" ? m.data : msg) as Record<string, unknown>;
    if (typeof data !== "object" || data === null) return;
    const e = data.e;
    if (e === "markPriceUpdate") {
      const p = Number(data.p);
      if (Number.isFinite(p) && p > 0) this.o.handlers.onMark(p);
      return;
    }
    if (e === "listenKeyExpired") {
      this.o.log.warn("listenKey expired: getting a new one");
      void this.newKey();
      return;
    }
    if (e === "userStreamGap") {
      this.o.log.warn("user data stream: the server lost its feed of the account; events wait for the resync");
      return;
    }
    if (e === "userStreamResync") {
      if (data.c === false) this.o.handlers.onResync(`the server's resync (${String(data.r)}) couldn't recover everything`);
      else this.o.log.info(`user data stream resynced (${String(data.r)})`);
      return;
    }
    this.o.handlers.onUserEvent(data);
  }
}

/** The WebSocket base for a REST base: same host, ws(s). */
export function wsBaseFor(restBase: string): string {
  return restBase.replace(/\/+$/, "").replace(/^http(s?):/, (_m, s: string) => `ws${s}:`);
}
