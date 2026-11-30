import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { memoryLogger } from "./log.js";
import { UserStream, wsBaseFor } from "./stream.js";

/** A WebSocket the test drives: open it, send it messages, close it from the server's side. */
class FakeSocket {
  static all: FakeSocket[] = [];
  private listeners = new Map<string, Array<(ev: unknown) => void>>();
  closedWith: number | undefined;
  constructor(readonly url: string) {
    FakeSocket.all.push(this);
  }
  addEventListener(type: string, fn: (ev: unknown) => void): void {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), fn]);
  }
  private emit(type: string, ev: unknown): void {
    for (const fn of this.listeners.get(type) ?? []) fn(ev);
  }
  close(code = 1000): void {
    this.closedWith = code;
  }
  open(): void {
    this.emit("open", {});
  }
  send(data: unknown): void {
    this.emit("message", { data: JSON.stringify(data) });
  }
  serverClose(code: number): void {
    this.emit("close", { code, reason: "" });
  }
}

const KEY = "Q".repeat(64);

function setup() {
  FakeSocket.all = [];
  const events: Array<Record<string, unknown>> = [];
  const marks: number[] = [];
  const resyncs: string[] = [];
  let keys = 0;
  const api = {
    newListenKey: vi.fn(async () => (keys++ === 0 ? KEY : "R".repeat(64))),
    keepAliveListenKey: vi.fn(async () => {}),
  };
  const log = memoryLogger();
  const stream = new UserStream({
    api,
    wsBase: "wss://api-testnet.based.trade",
    symbol: "BTCUSDT",
    log,
    WebSocketImpl: FakeSocket as unknown as typeof WebSocket,
    handlers: { onUserEvent: (e) => events.push(e), onMark: (p) => marks.push(p), onResync: (w) => resyncs.push(w) },
  });
  const last = () => FakeSocket.all.at(-1)!;
  return { stream, api, log, events, marks, resyncs, last };
}

async function started(s: ReturnType<typeof setup>) {
  const p = s.stream.start();
  await vi.advanceTimersByTimeAsync(0);
  s.last().open();
  await p;
}

describe("the user data stream", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("connects to the combined stream of the listenKey and the mark, and sorts its messages", async () => {
    const s = setup();
    await started(s);
    expect(s.last().url).toBe(`wss://api-testnet.based.trade/stream?streams=${KEY}/btcusdt@markPrice@1s`);
    s.last().send({ stream: "btcusdt@markPrice@1s", data: { e: "markPriceUpdate", s: "BTCUSDT", p: "59655.0000000000" } });
    s.last().send({ stream: KEY, data: { e: "ORDER_TRADE_UPDATE", o: { c: "x" } } });
    s.last().send({ stream: KEY, data: { e: "userStreamResync", r: "DRIFT", c: true } });
    s.last().send({ stream: KEY, data: { e: "userStreamResync", r: "RECONNECT", c: false } });
    expect(s.marks).toEqual([59655]);
    expect(s.events).toEqual([{ e: "ORDER_TRADE_UPDATE", o: { c: "x" } }]);
    expect(s.resyncs).toHaveLength(1);
    expect(s.log.lines.join("\n")).not.toContain(KEY);
    s.stream.stop();
  });

  it("after a server restart (1012) reconnects at once and doesn't reconcile; after another close it backs off and does", async () => {
    const s = setup();
    await started(s);
    s.last().serverClose(1012);
    await vi.advanceTimersByTimeAsync(0);
    expect(FakeSocket.all).toHaveLength(2);
    s.last().open();
    expect(s.resyncs).toEqual([]);
    s.last().serverClose(1006);
    await vi.advanceTimersByTimeAsync(500);
    expect(FakeSocket.all).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(FakeSocket.all).toHaveLength(3);
    s.last().open();
    expect(s.resyncs).toEqual(["the stream reconnected"]);
    s.stream.stop();
  });

  it("reconnects a connection silent for 30 s", async () => {
    const s = setup();
    await started(s);
    await vi.advanceTimersByTimeAsync(36_000);
    expect(FakeSocket.all[0]!.closedWith).toBe(4001);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(FakeSocket.all.length).toBeGreaterThan(1);
    s.stream.stop();
  });

  it("keeps the listenKey alive every 30 minutes", async () => {
    const s = setup();
    await started(s);
    await vi.advanceTimersByTimeAsync(30 * 60_000 - 1_000);
    expect(s.api.keepAliveListenKey).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1_010);
    expect(s.api.keepAliveListenKey).toHaveBeenCalledTimes(1);
    s.stream.stop();
  });

  it("gets a new listenKey when it expires, and reconnects with it", async () => {
    const s = setup();
    await started(s);
    s.last().send({ e: "listenKeyExpired", E: "1", listenKey: KEY });
    await vi.advanceTimersByTimeAsync(10);
    expect(s.api.newListenKey).toHaveBeenCalledTimes(2);
    expect(s.last().url).toContain("R".repeat(64));
    s.stream.stop();
  });

  it("derives the WebSocket host from the REST one", () => {
    expect(wsBaseFor("https://api-testnet.based.trade/")).toBe("wss://api-testnet.based.trade");
    expect(wsBaseFor("http://127.0.0.1:8790")).toBe("ws://127.0.0.1:8790");
  });
});
