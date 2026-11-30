import { describe, expect, it } from "vitest";
import { ConfigError, hostKind, MAINNET_URL, NETWORKS, networkOf, parseConfig, TESTNET_URL, usage } from "./config.js";
import { encodeClientOrderId, isOwnOrder, newRunTag, parseClientOrderId } from "./ids.js";
import { memoryLogger } from "./log.js";

const KEYS = { BASED_API_KEY: "k".repeat(64), BASED_API_SECRET: "s".repeat(64) };

describe("config", () => {
  it("defaults to the testnet, BTCUSDT, a neutral arithmetic grid with reduce-only closes", () => {
    const c = parseConfig(["--dry-run", "--range-pct", "5", "--qty", "0.001"], {});
    expect(c).toMatchObject({
      baseUrl: TESTNET_URL,
      network: "testnet",
      symbol: "BTCUSDT",
      grids: 20,
      spacing: "arithmetic",
      mode: "neutral",
      leverage: 3,
      reduceOnlyCloses: false,
      postOnly: false,
      deadmanSec: 60,
      reconcileSec: 30,
      existingPosition: "refuse",
      idPrefix: "zgrid",
      dryRun: true,
    });
  });

  it("reads every flag from GRID_* too; a flag wins", () => {
    const c = parseConfig(["--dry-run", "--grids", "12"], { GRID_RANGE_PCT: "4", GRID_ORDER_USDT: "20", GRID_POST_ONLY: "1", GRID_GRIDS: "30", GRID_MODE: "long" });
    expect(c).toMatchObject({ rangePct: 4, orderUsdt: 20, postOnly: true, grids: 12, mode: "long" });
  });

  it("takes credentials from the environment only", () => {
    const c = parseConfig(["--lower", "100", "--upper", "200", "--qty", "1"], KEYS);
    expect(c.apiKey).toBe(KEYS.BASED_API_KEY);
    expect(c.apiSecret).toBe(KEYS.BASED_API_SECRET);
    expect(() => parseConfig(["--api-key", "x", "--range-pct", "5", "--qty", "1"], KEYS)).toThrow(ConfigError);
  });

  it("needs a key to trade, not to dry-run", () => {
    expect(() => parseConfig(["--range-pct", "5", "--qty", "0.001"], {})).toThrow(/BASED_API_KEY/);
    expect(() => parseConfig(["--range-pct", "5", "--qty", "0.001"], { BASED_API_KEY: "k" })).toThrow(/BASED_API_SECRET/);
    expect(parseConfig(["--range-pct", "5", "--qty", "0.001", "--ed25519-key", "key.pem"], { BASED_API_KEY: "k" }).ed25519KeyPath).toBe("key.pem");
    expect(() => parseConfig(["--range-pct", "5", "--qty", "0.001", "--ed25519-key", "key.pem"], KEYS)).toThrow(/not both/);
  });

  it("refuses mainnet unless --allow-mainnet is given", () => {
    const args = ["--base-url", MAINNET_URL, "--range-pct", "5", "--qty", "0.001"];
    expect(() => parseConfig(args, KEYS)).toThrow(/real funds.*--allow-mainnet/);
    expect(parseConfig([...args, "--allow-mainnet"], KEYS).network).toBe("mainnet");
    expect(parseConfig([...args, "--dry-run"], {}).network).toBe("mainnet");
    expect(() => parseConfig(args, { ...KEYS, BASED_API_URL: TESTNET_URL })).toThrow(/real funds/);
    expect(parseConfig(["--range-pct", "5", "--qty", "0.001"], { ...KEYS, BASED_API_URL: MAINNET_URL, GRID_ALLOW_MAINNET: "1" }).baseUrl).toBe(MAINNET_URL);
    expect(networkOf("https://api-testnet.based.trade/")).toBe("testnet");
    expect(networkOf("http://127.0.0.1:8790")).toBe("local");
    expect(networkOf("https://some-other.host")).toBe("mainnet");
  });

  it("picks both hosts and the keys page from --network (or BASED_NETWORK); testnet by default", () => {
    const grid = ["--range-pct", "5", "--qty", "0.001"];
    expect(parseConfig(grid, KEYS)).toMatchObject({
      network: "testnet",
      baseUrl: "https://api-testnet.based.trade",
      wsUrl: "wss://api-testnet.based.trade",
      keysPage: "https://atlas-testnet.based.trade/api-keys",
    });
    // --network mainnet is the opt-in: no --allow-mainnet needed to trade there.
    expect(parseConfig(["--network", "mainnet", ...grid], KEYS)).toMatchObject({
      network: "mainnet",
      baseUrl: "https://api.based.trade",
      wsUrl: "wss://api.based.trade",
      keysPage: "https://atlas.based.one/api-keys",
    });
    expect(parseConfig(grid, { ...KEYS, BASED_NETWORK: "mainnet" }).baseUrl).toBe(MAINNET_URL);
    expect(parseConfig(["--network", "testnet", ...grid], { ...KEYS, BASED_NETWORK: "mainnet" }).baseUrl).toBe(TESTNET_URL);
    expect(parseConfig(["--network", "MAINNET", ...grid], KEYS).network).toBe("mainnet");
    expect(() => parseConfig(["--network", "devnet", ...grid], KEYS)).toThrow(/testnet, mainnet/);
    expect(parseConfig(["--network", "mainnet", "--ws-url", "wss://ws.example/", ...grid], KEYS).wsUrl).toBe("wss://ws.example");
    expect(parseConfig(["--network", "mainnet", "--yes", ...grid], KEYS).yes).toBe(true);
    expect(parseConfig(grid, KEYS).yes).toBe(false);
    for (const n of ["testnet", "mainnet"] as const) {
      expect(NETWORKS[n].ws).toBe(NETWORKS[n].rest.replace("https:", "wss:"));
      expect(hostKind(NETWORKS[n].rest)).toBe(n);
    }
  });

  it("refuses a --base-url that contradicts --network", () => {
    const grid = ["--range-pct", "5", "--qty", "0.001"];
    for (const dry of [[], ["--dry-run"]]) {
      expect(() => parseConfig(["--network", "testnet", "--base-url", MAINNET_URL, ...grid, ...dry], KEYS)).toThrow(/is the mainnet API but --network is testnet/);
      expect(() => parseConfig(["--network", "mainnet", "--base-url", TESTNET_URL, ...grid, ...dry], KEYS)).toThrow(/is the testnet API but --network is mainnet/);
      expect(() => parseConfig(["--network", "testnet", "--base-url", "https://proxy.example", ...grid, ...dry], KEYS)).toThrow(/isn't the testnet host/);
    }
    expect(() => parseConfig(grid, { ...KEYS, BASED_NETWORK: "testnet", BASED_API_URL: MAINNET_URL })).toThrow(/--network is testnet/);
    // Agreeing is fine, and a custom host with --network mainnet is that host, as mainnet.
    expect(parseConfig(["--network", "mainnet", "--base-url", MAINNET_URL, ...grid], KEYS).network).toBe("mainnet");
    expect(parseConfig(["--network", "mainnet", "--base-url", "https://proxy.example/", ...grid], KEYS)).toMatchObject({
      network: "mainnet",
      baseUrl: "https://proxy.example",
      wsUrl: "wss://proxy.example",
      keysPage: "https://atlas.based.one/api-keys",
    });
    expect(parseConfig(["--base-url", "http://127.0.0.1:8080", ...grid], KEYS)).toMatchObject({ network: "local", keysPage: undefined });
  });

  it("keeps --allow-mainnet as the opt-in for a mainnet --base-url, and only that", () => {
    const grid = ["--range-pct", "5", "--qty", "0.001"];
    expect(() => parseConfig(["--base-url", MAINNET_URL, ...grid], KEYS)).toThrow(/real funds.*--network mainnet \(or --allow-mainnet\)/);
    expect(() => parseConfig(["--base-url", "https://proxy.example", ...grid], KEYS)).toThrow(/not the testnet: trading there uses real funds/);
    expect(parseConfig(["--base-url", MAINNET_URL, "--allow-mainnet", ...grid], KEYS)).toMatchObject({ network: "mainnet", keysPage: "https://atlas.based.one/api-keys" });
    expect(parseConfig(["--base-url", "https://proxy.example", "--allow-mainnet", ...grid], KEYS).network).toBe("mainnet");
    // On its own it switches nothing: still the testnet.
    expect(parseConfig(["--allow-mainnet", ...grid], KEYS).baseUrl).toBe(TESTNET_URL);
  });

  it("checks the range, the size and the stops", () => {
    const dry = (...a: string[]) => parseConfig(["--dry-run", ...a], {});
    expect(() => dry("--qty", "1")).toThrow(/give the range/);
    expect(() => dry("--lower", "100", "--qty", "1")).toThrow(/give the range/);
    expect(() => dry("--lower", "100", "--upper", "200", "--range-pct", "5", "--qty", "1")).toThrow(/not both/);
    expect(() => dry("--lower", "200", "--upper", "100", "--qty", "1")).toThrow(/above --lower/);
    expect(() => dry("--range-pct", "5")).toThrow(/--qty/);
    expect(() => dry("--range-pct", "5", "--qty", "1", "--order-usdt", "10")).toThrow(/one of them/);
    expect(() => dry("--range-pct", "5", "--qty=-1")).toThrow(/positive/);
    expect(() => dry("--range-pct", "5", "--qty", "1", "--grids", "1")).toThrow(/at least 2/);
    expect(() => dry("--range-pct", "5", "--qty", "1", "--leverage", "2.5")).toThrow(/whole number/);
    expect(() => dry("--range-pct", "5", "--qty", "1", "--mode", "both")).toThrow(/neutral, long, short/);
    expect(() => dry("--lower", "100", "--upper", "200", "--qty", "1", "--stop-below", "100")).toThrow(/below the range/);
    expect(() => dry("--lower", "100", "--upper", "200", "--qty", "1", "--stop-above", "150")).toThrow(/above the range/);
    expect(() => dry("--range-pct", "5", "--qty", "1", "--id-prefix", "has-dash")).toThrow(/letters or digits/);
    expect(() => dry("--range-pct", "5", "--qty", "1", "--deadman-sec", "5")).toThrow(/at least 15/);
    expect(dry("--range-pct", "5", "--qty", "1", "--deadman-sec", "0").deadmanSec).toBe(0);
    expect(() => dry("--range-pct", "5", "--qty", "1", "--bogus")).toThrow(ConfigError);
  });

  it("documents every flag in --help", () => {
    const text = usage();
    for (const flag of ["--network", "--yes", "--base-url", "--allow-mainnet", "--ed25519-key", "--range-pct", "--grids", "--spacing", "--mode", "--qty", "--order-usdt", "--leverage", "--post-only", "--max-position", "--stop-below", "--stop-above", "--stop-out-of-range", "--close-on-exit", "--dry-run", "--deadman-sec"]) {
      expect(text).toContain(flag);
    }
    expect(text).toContain("https://atlas.based.one/api-keys");
    expect(text).toContain("https://atlas-testnet.based.trade/api-keys");
    expect(parseConfig(["--help"], {}).help).toBe(true);
  });
});

describe("client order ids", () => {
  it("encode the level and side, and read back", () => {
    const id = encodeClientOrderId("zgrid", "k3x9q", 12, "BUY", 31);
    expect(id).toBe("zgrid-k3x9q-12B-v");
    expect(parseClientOrderId(id)).toEqual({ prefix: "zgrid", run: "k3x9q", level: 12, side: "BUY", seq: 31 });
    expect(parseClientOrderId(encodeClientOrderId("zgrid", "k3x9q", "M", "SELL", 1))).toMatchObject({ level: "M", side: "SELL" });
  });

  it("stay within Binance's 36 characters and alphabet at the extremes", () => {
    const id = encodeClientOrderId("abcdefghijkl", "zzzzz", 200, "SELL", 36 ** 8 - 1);
    expect(id.length).toBeLessThanOrEqual(36);
    expect(id).toMatch(/^[.A-Z:/a-z0-9_-]{1,36}$/);
  });

  it("tell the bot's orders from others'", () => {
    expect(parseClientOrderId("0x3f2a9c1b00000000000000000000beef")).toBeUndefined();
    expect(parseClientOrderId("zgrid-k3x9q-12X-1")).toBeUndefined();
    expect(isOwnOrder("zgrid-k3x9q-12B-1", "zgrid")).toBe(true);
    expect(isOwnOrder("zgrid2-k3x9q-12B-1", "zgrid")).toBe(false);
    expect(newRunTag(() => 0.5)).toBe("iiiii");
    expect(newRunTag()).toMatch(/^[a-z0-9]{5}$/);
  });
});

describe("logging", () => {
  it("scrubs registered secrets from every line", () => {
    const log = memoryLogger();
    log.redact("s".repeat(64));
    log.redact("short");
    log.info(`signed with ${"s".repeat(64)}`);
    log.raw(`and ${"s".repeat(64)} again, short stays`);
    expect(log.lines.join("\n")).not.toContain("s".repeat(64));
    expect(log.lines[0]).toContain("signed with ***");
    expect(log.lines[1]).toContain("short stays");
  });
});
