import { describe, expect, it } from "vitest";
import { ApiError, NetworkError } from "./errors.js";
import { memoryLogger } from "./log.js";
import { BasedRest, ed25519Signer, encodeParams, hmacSigner, parseRetryAfter } from "./rest.js";

/** The docs' worked example (https://docs.based.trade/authentication): published keys that belong to no account. */
const EXAMPLE = {
  apiKey: "wLf0dv3OFCLLFyWuc4bTYNChHZfrN991ctHODYLt9G4vRW7aAP1u3CvmlPAgyEpj",
  secretKey: "7znXSMC5I1S6JEpy0DNkrfWp5iBCUeJCs5OOAuttBKnVAja0IIoJBDqIjVfHHwzb",
  ed25519PrivateKey: "-----BEGIN PRIVATE KEY-----\nMC4CAQAwBQYDK2VwBCIEIJHskeYRkvmtZX2oKofW/GEhMV0tiTZKMyuQS/SIe/J+\n-----END PRIVATE KEY-----\n",
  query: "symbol=BTCUSDT&side=BUY&type=LIMIT&timeInForce=GTC&quantity=0.002&price=67250.0&recvWindow=5000&timestamp=1793585071728",
  hmacSignature: "1e33e89bd4ff68df905e4b2c87b57e7f1bc334f8970d64ff7c85b4b96d13d1d7",
  ed25519Signature: "K6ltASdXiM8BgefjcXUaxNfIgfrRFkAr+B5x7MJW6B6V6Pgg1qMxHmKX4AJSCFUS0HRBj1y0nzeQyaTzAQkiBg==",
};

interface Call {
  method: string;
  url: URL;
  headers: Record<string, string>;
}

type Reply = { status?: number; body?: unknown; headers?: Record<string, string> } | Error;

/** A fetch that answers from a script, per path, and records every call. */
function fakeFetch(script: Record<string, Reply[]>) {
  const calls: Call[] = [];
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    calls.push({ method: init?.method ?? "GET", url, headers: (init?.headers ?? {}) as Record<string, string> });
    const queue = script[url.pathname] ?? [];
    const reply = queue.length > 1 ? queue.shift()! : queue[0];
    if (!reply) throw new Error(`unscripted ${url.pathname}`);
    if (reply instanceof Error) throw reply;
    return new Response(reply.body === undefined ? "" : JSON.stringify(reply.body), { status: reply.status ?? 200, headers: reply.headers ?? {} });
  }) as typeof fetch;
  return { fetchImpl, calls };
}

function client(script: Record<string, Reply[]>, opts: { now?: number; signer?: "hmac" | "none" } = {}) {
  const { fetchImpl, calls } = fakeFetch(script);
  let t = opts.now ?? 1_793_585_071_728;
  const slept: number[] = [];
  const log = memoryLogger();
  const rest = new BasedRest({
    baseUrl: "https://api.example/",
    apiKey: opts.signer === "none" ? undefined : EXAMPLE.apiKey,
    signer: opts.signer === "none" ? undefined : hmacSigner(EXAMPLE.secretKey),
    log,
    fetchImpl,
    now: () => t,
    sleep: async (ms) => {
      slept.push(ms);
      t += ms;
    },
  });
  return { rest, calls, slept, log, advance: (ms: number) => (t += ms) };
}

const order = { orderId: 1, symbol: "BTCUSDT", status: "NEW", clientOrderId: "g-abcde-1B-1", price: "67250", avgPrice: "0", origQty: "0.002", executedQty: "0", type: "LIMIT", side: "BUY" };

describe("signing", () => {
  it("matches the docs' HMAC-SHA256 example", () => {
    expect(hmacSigner(EXAMPLE.secretKey).sign(EXAMPLE.query)).toBe(EXAMPLE.hmacSignature);
  });

  it("matches the docs' Ed25519 example, percent-encoded", () => {
    expect(ed25519Signer(EXAMPLE.ed25519PrivateKey).sign(EXAMPLE.query)).toBe(encodeURIComponent(EXAMPLE.ed25519Signature));
  });

  it("refuses a key that isn't Ed25519", () => {
    expect(() => ed25519Signer("not a pem")).toThrow();
  });

  it("signs exactly the query string it sends, the key in X-MBX-APIKEY", async () => {
    const { rest, calls } = client({ "/fapi/v1/order": [{ body: order }] });
    await rest.placeOrder({ symbol: "BTCUSDT", side: "BUY", type: "LIMIT", timeInForce: "GTC", quantity: "0.002", price: "67250", newClientOrderId: "g-abcde-1B-1" });
    const c = calls[0]!;
    expect(c.method).toBe("POST");
    expect(c.headers["X-MBX-APIKEY"]).toBe(EXAMPLE.apiKey);
    const raw = c.url.search.slice(1);
    const [signed, signature] = raw.split("&signature=");
    expect(signed).toBe(
      "symbol=BTCUSDT&side=BUY&type=LIMIT&timeInForce=GTC&quantity=0.002&price=67250&newClientOrderId=g-abcde-1B-1&newOrderRespType=RESULT&recvWindow=5000&timestamp=1793585071728",
    );
    expect(signature).toBe(hmacSigner(EXAMPLE.secretKey).sign(signed!));
  });

  it("sends reduce-only, leaves price and time in force off a market order", async () => {
    const { rest, calls } = client({ "/fapi/v1/order": [{ body: order }] });
    await rest.placeOrder({ symbol: "BTCUSDT", side: "SELL", type: "MARKET", quantity: "0.002", reduceOnly: true, newClientOrderId: "g-abcde-MS-2" });
    const p = calls[0]!.url.searchParams;
    expect(p.get("reduceOnly")).toBe("true");
    expect(p.has("price")).toBe(false);
    expect(p.has("timeInForce")).toBe(false);
  });

  it("encodes list parameters as URL-encoded JSON", async () => {
    expect(encodeParams({ symbol: "BTCUSDT", origClientOrderIdList: JSON.stringify(["a-1", "b-2"]), skip: undefined })).toBe(
      "symbol=BTCUSDT&origClientOrderIdList=%5B%22a-1%22%2C%22b-2%22%5D",
    );
  });

  it("public requests carry no key and no signature", async () => {
    const { rest, calls } = client({ "/fapi/v1/premiumIndex": [{ body: { symbol: "BTCUSDT", markPrice: "59655" } }] }, { signer: "none" });
    expect((await rest.premiumIndex("BTCUSDT")).markPrice).toBe("59655");
    expect(calls[0]!.headers["X-MBX-APIKEY"]).toBeUndefined();
    expect(calls[0]!.url.search).toBe("?symbol=BTCUSDT");
  });
});

describe("errors and retries", () => {
  it("waits for Retry-After on 429 and sends again", async () => {
    const { rest, calls, slept } = client({
      "/fapi/v1/openOrders": [{ status: 429, body: { code: -1003, msg: "Too many requests" }, headers: { "Retry-After": "3" } }, { body: [] }],
    });
    expect(await rest.openOrders("BTCUSDT")).toEqual([]);
    expect(calls).toHaveLength(2);
    expect(slept.reduce((a, b) => a + b, 0)).toBeGreaterThanOrEqual(3_000);
  });

  it("retries an order refused before it was sent (-1008), after Retry-After", async () => {
    const { rest, calls, slept } = client({
      "/fapi/v1/order": [{ status: 503, body: { code: -1008, msg: "Server is currently overloaded" }, headers: { "Retry-After": "1" } }, { body: order }],
    });
    await rest.placeOrder({ symbol: "BTCUSDT", side: "BUY", type: "LIMIT", quantity: "0.002", price: "67250", newClientOrderId: "g-abcde-1B-1" });
    expect(calls).toHaveLength(2);
    expect(slept.reduce((a, b) => a + b, 0)).toBeGreaterThanOrEqual(1_000);
  });

  it("never sends a new order again after a dropped connection: its outcome is the caller's to look up", async () => {
    const { rest, calls } = client({ "/fapi/v1/order": [new TypeError("fetch failed")] });
    await expect(rest.placeOrder({ symbol: "BTCUSDT", side: "BUY", type: "LIMIT", quantity: "0.002", price: "67250", newClientOrderId: "g-abcde-1B-1" })).rejects.toBeInstanceOf(NetworkError);
    expect(calls).toHaveLength(1);
  });

  it("does send a read again after a dropped connection", async () => {
    const { rest, calls } = client({ "/fapi/v1/openOrders": [new TypeError("fetch failed"), { body: [] }] });
    expect(await rest.openOrders("BTCUSDT")).toEqual([]);
    expect(calls).toHaveLength(2);
  });

  it("doesn't retry a refusal: -2027 comes back with the API's message", async () => {
    const { rest, calls } = client({ "/fapi/v1/order": [{ status: 400, body: { code: -2027, msg: "Exceeded the maximum allowable position at current leverage. at most 0.003 BTC more" } }] });
    const e = await rest.placeOrder({ symbol: "BTCUSDT", side: "BUY", type: "LIMIT", quantity: "0.01", price: "67250", newClientOrderId: "g-abcde-1B-1" }).catch((x: unknown) => x);
    expect(e).toBeInstanceOf(ApiError);
    expect(e).toMatchObject({ status: 400, code: -2027 });
    expect((e as ApiError).msg).toMatch(/at most 0.003 BTC more/);
    expect(calls).toHaveLength(1);
  });

  it("resyncs the clock on -1021 and sends once more", async () => {
    const { rest, calls } = client({
      "/fapi/v1/order": [{ status: 400, body: { code: -1021, msg: "Timestamp for this request is outside of the recvWindow." } }, { body: order }],
      "/fapi/v1/time": [{ body: { serverTime: 1_793_585_081_728 } }],
    });
    await rest.placeOrder({ symbol: "BTCUSDT", side: "BUY", type: "LIMIT", quantity: "0.002", price: "67250", newClientOrderId: "g-abcde-1B-1" });
    expect(rest.clockOffsetMs).toBe(10_000);
    const orders = calls.filter((c) => c.url.pathname === "/fapi/v1/order");
    expect(orders).toHaveLength(2);
    expect(orders[1]!.url.searchParams.get("timestamp")).toBe("1793585081728");
  });

  it("an answer without Binance's body is an HTTP error with no code", async () => {
    const { rest } = client({ "/fapi/v1/order": [{ status: 502, body: undefined }] });
    const e = await rest.placeOrder({ symbol: "BTCUSDT", side: "BUY", type: "LIMIT", quantity: "0.002", price: "67250", newClientOrderId: "x" }).catch((x: unknown) => x);
    expect(e).toMatchObject({ status: 502, code: undefined });
  });

  it("reads Retry-After in seconds", () => {
    expect(parseRetryAfter("2")).toBe(2_000);
    expect(parseRetryAfter(null)).toBeUndefined();
  });
});

describe("what a Retry-After holds", () => {
  const history = { code: -1003, msg: "Too many requests; current limit of this account's history reads is 120 Atlas weight per minute." };

  it("an account's history budget holds reads only, and isn't sat out inside the call: the dead-man switch and cancels go on", async () => {
    const { rest, calls, slept } = client({
      "/fapi/v1/order": [{ status: 429, body: history, headers: { "Retry-After": "40" } }, { body: order }],
      "/fapi/v1/countdownCancelAll": [{ body: { symbol: "BTCUSDT", countdownTime: "60000" } }],
      "/fapi/v1/openOrders": [{ body: [] }],
    });
    await expect(rest.getOrder("BTCUSDT", "g-abcde-1B-1")).rejects.toMatchObject({ code: -1003, retryAfterMs: 40_000 });
    expect(calls).toHaveLength(1);
    await rest.countdownCancelAll("BTCUSDT", 60_000);
    await rest.cancelOrder("BTCUSDT", "g-abcde-1B-1");
    expect(slept).toEqual([]);
    await rest.openOrders("BTCUSDT");
    expect(slept.reduce((a, b) => a + b, 0)).toBeGreaterThanOrEqual(40_000);
  });

  it("the IP's request weight, or a ban, holds everything", async () => {
    const { rest, slept } = client({
      "/fapi/v1/openOrders": [{ status: 429, body: { code: -1003, msg: "Too many requests; current limit of IP(1.2.3.4) is 2400 requests per minute." }, headers: { "Retry-After": "30" } }],
      "/fapi/v1/countdownCancelAll": [{ body: {} }],
    });
    await expect(rest.openOrders("BTCUSDT")).rejects.toMatchObject({ code: -1003 });
    await rest.countdownCancelAll("BTCUSDT", 60_000);
    expect(slept.reduce((a, b) => a + b, 0)).toBeGreaterThanOrEqual(30_000);
  });

  it("an account's order share (-1015) holds new orders only", async () => {
    const { rest, slept } = client({
      "/fapi/v1/order": [{ status: 429, body: { code: -1015, msg: "Too many new orders" }, headers: { "Retry-After": "20" } }],
      "/fapi/v1/countdownCancelAll": [{ body: {} }],
    });
    const o = { symbol: "BTCUSDT", side: "BUY" as const, type: "LIMIT" as const, quantity: "0.002", price: "67250", newClientOrderId: "x" };
    await expect(rest.placeOrder(o)).rejects.toMatchObject({ code: -1015 });
    await rest.countdownCancelAll("BTCUSDT", 60_000);
    expect(slept).toEqual([]);
  });
});

describe("pacing", () => {
  it("waits for the next minute once the request weight passes 80%", async () => {
    // 30 s into a minute; the answer says 2000 of 2400 used.
    const minute = Math.floor(1_793_585_071_728 / 60_000) * 60_000;
    const { rest, slept } = client({ "/fapi/v1/openOrders": [{ body: [], headers: { "X-MBX-USED-WEIGHT-1M": "2000" } }] }, { now: minute + 30_000 });
    await rest.openOrders("BTCUSDT");
    expect(slept).toEqual([]);
    await rest.openOrders("BTCUSDT");
    expect(slept).toEqual([30_050]);
    expect(rest.usage().weightUsed).toBe(2000);
  });

  it("holds new orders at 40 of the 50 a 10-second window allows", async () => {
    const tenS = Math.floor(1_793_585_071_728 / 10_000) * 10_000;
    const { rest, slept } = client({ "/fapi/v1/order": [{ body: order, headers: { "X-MBX-ORDER-COUNT-10S": "40", "X-MBX-ORDER-COUNT-1M": "40" } }] }, { now: tenS + 4_000 });
    const o = { symbol: "BTCUSDT", side: "BUY" as const, type: "LIMIT" as const, quantity: "0.002", price: "67250", newClientOrderId: "x" };
    await rest.placeOrder(o);
    await rest.placeOrder(o);
    expect(slept).toEqual([6_050]);
  });

  it("slows down while the account's write budget is nearly spent", async () => {
    const { rest, slept } = client({ "/fapi/v1/order": [{ body: order, headers: { "X-Based-Writes-Left": "2" } }] });
    const o = { symbol: "BTCUSDT", side: "BUY" as const, type: "LIMIT" as const, quantity: "0.002", price: "67250", newClientOrderId: "x" };
    await rest.placeOrder(o);
    await rest.placeOrder(o);
    expect(slept.length).toBeGreaterThan(0);
    expect(slept.every((ms) => ms === 300)).toBe(true);
  });
});
