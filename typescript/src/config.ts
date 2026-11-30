/**
 * The bot's configuration: command-line flags, each also readable from the environment as GRID_<FLAG> (`--range-pct`
 * is GRID_RANGE_PCT); a flag wins over its variable. Credentials come only from the environment (BASED_API_KEY,
 * BASED_API_SECRET) or a key file (--ed25519-key), never from flags, so they don't show in `ps`.
 *
 * Networks. `--network testnet` (the default) or `--network mainnet` picks the API's REST and WebSocket hosts.
 * `--base-url` names a host of your own instead; on a known host it must agree with `--network`. Trading on mainnet,
 * or on any host that isn't the testnet or this machine, needs `--network mainnet` (or the older `--allow-mainnet`).
 */

import { parseArgs } from "node:util";
import type { Mode, Spacing } from "./grid.js";
import { MAX_GRIDS } from "./grid.js";
import { PREFIX_PATTERN } from "./ids.js";
import { wsBaseFor } from "./stream.js";

export type Network = "testnet" | "mainnet";

/** The Based API's two networks: REST and WebSocket hosts, and the page where that network's API keys are made. */
export const NETWORKS: Record<Network, { rest: string; ws: string; keysPage: string }> = {
  testnet: { rest: "https://api-testnet.based.trade", ws: "wss://api-testnet.based.trade", keysPage: "https://atlas-testnet.based.trade/api-keys" },
  mainnet: { rest: "https://api.based.trade", ws: "wss://api.based.trade", keysPage: "https://atlas.based.one/api-keys" },
};

export const TESTNET_URL = NETWORKS.testnet.rest;
export const MAINNET_URL = NETWORKS.mainnet.rest;

/** Seconds to change one's mind before a live mainnet run sends anything (--yes skips it). */
export const MAINNET_COUNTDOWN_S = 10;

export class ConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ConfigError";
  }
}

export type ExistingPosition = "refuse" | "keep" | "close";

export interface BotConfig {
  help: boolean;
  baseUrl: string;
  wsUrl: string;
  /** "local": a host on this machine. A custom host counts as mainnet: it may be. */
  network: Network | "local";
  /** Where this network's API keys are made (undefined for a custom or local host). */
  keysPage: string | undefined;
  allowMainnet: boolean;
  /** Skip the mainnet countdown. */
  yes: boolean;
  apiKey: string | undefined;
  apiSecret: string | undefined;
  ed25519KeyPath: string | undefined;
  recvWindow: number;
  symbol: string;
  lower: number | undefined;
  upper: number | undefined;
  rangePct: number | undefined;
  grids: number;
  spacing: Spacing;
  mode: Mode;
  qty: number | undefined;
  orderUsdt: number | undefined;
  leverage: number;
  postOnly: boolean;
  reduceOnlyCloses: boolean;
  maxPosition: number | undefined;
  stopBelow: number | undefined;
  stopAbove: number | undefined;
  stopOutOfRange: boolean;
  closeOnStop: boolean;
  closeOnExit: boolean;
  existingPosition: ExistingPosition;
  force: boolean;
  dryRun: boolean;
  idPrefix: string;
  statusSec: number;
  reconcileSec: number;
  deadmanSec: number;
  verbose: boolean;
}

type Kind = "string" | "boolean";

/** Every flag: its type, default, and help line. */
const FLAGS: Record<string, { type: Kind; help: string; group: string; arg?: string; default?: string }> = {
  network: { type: "string", arg: "NET", group: "Connection", help: "testnet or mainnet (env BASED_NETWORK too; mainnet trades real funds). Default testnet" },
  "base-url": { type: "string", arg: "URL", group: "Connection", help: "A custom REST host instead of the network's (env BASED_API_URL too)" },
  "ws-url": { type: "string", arg: "URL", group: "Connection", help: "WebSocket base. Default: the network's, or the --base-url host as wss://" },
  "allow-mainnet": { type: "boolean", group: "Connection", help: "Older opt-in, kept as an alias of --network mainnet for a --base-url on the mainnet (or a custom) host" },
  "ed25519-key": { type: "string", arg: "PATH", group: "Connection", help: "Sign with this Ed25519 private key (PEM) instead of BASED_API_SECRET (env BASED_API_ED25519_KEY too)" },
  "recv-window": { type: "string", arg: "MS", group: "Connection", default: "5000", help: "recvWindow for signed requests" },
  symbol: { type: "string", arg: "SYMBOL", group: "Grid", default: "BTCUSDT", help: "The perpetual to trade" },
  lower: { type: "string", arg: "PRICE", group: "Grid", help: "Lowest grid price (with --upper)" },
  upper: { type: "string", arg: "PRICE", group: "Grid", help: "Highest grid price (with --lower)" },
  "range-pct": { type: "string", arg: "PCT", group: "Grid", help: "Or: a range of ± PCT % around the mark at start, e.g. 5" },
  grids: { type: "string", arg: "N", group: "Grid", default: "20", help: `Number of grids (intervals), 2–${MAX_GRIDS}; there are N + 1 price levels` },
  spacing: { type: "string", arg: "KIND", group: "Grid", default: "arithmetic", help: "arithmetic (equal price steps) or geometric (equal % steps)" },
  mode: { type: "string", arg: "MODE", group: "Grid", default: "neutral", help: "neutral, long or short (see README)" },
  qty: { type: "string", arg: "QTY", group: "Grid", help: "Quantity per order, in the base asset (BTC); rounded down to the lot step" },
  "order-usdt": { type: "string", arg: "USDT", group: "Grid", help: "Or: quote per order; the quantity is the least worth this at the lowest level" },
  leverage: { type: "string", arg: "L", group: "Grid", default: "3", help: "Leverage set with POST /fapi/v1/leverage (whole number, up to the market's maximum)" },
  "post-only": { type: "boolean", group: "Grid", help: "Send grid orders as GTX (post-only): refused instead of taking liquidity" },
  "reduce-only": { type: "boolean", group: "Grid", help: "Send closing orders reduce-only (the cap doesn't count them, but on Atlas each one trims your older same-side orders)" },
  "id-prefix": { type: "string", arg: "TEXT", group: "Grid", default: "zgrid", help: "clientOrderId prefix that marks this bot's orders (1–12 letters/digits)" },
  "max-position": { type: "string", arg: "QTY", group: "Safety", help: "Largest |position| allowed, base asset. Default: the grid's own maximum plus one order" },
  "stop-below": { type: "string", arg: "PRICE", group: "Safety", help: "Stop-loss: stop when the mark falls to PRICE (must be below the range)" },
  "stop-above": { type: "string", arg: "PRICE", group: "Safety", help: "Stop-loss: stop when the mark rises to PRICE (must be above the range)" },
  "stop-out-of-range": { type: "boolean", group: "Safety", help: "Stop when the mark leaves the range" },
  "close-on-stop": { type: "boolean", group: "Safety", help: "On a stop, also close the position (reduce-only market)" },
  "close-on-exit": { type: "boolean", group: "Safety", help: "On Ctrl-C / SIGTERM, also close the position (reduce-only market)" },
  "existing-position": { type: "string", arg: "WHAT", group: "Safety", default: "refuse", help: "If the symbol has a position at start: refuse, keep (grid on top, reduce-only off) or close it first" },
  force: { type: "boolean", group: "Safety", help: "Run even if the grid could pass the leverage cap or near liquidation inside its range" },
  "dry-run": { type: "boolean", group: "Run", help: "Print the plan and checks; place nothing (needs no key)" },
  yes: { type: "boolean", group: "Run", help: `Mainnet: start without the ${MAINNET_COUNTDOWN_S} s countdown (Ctrl-C to abort) before anything is sent` },
  "status-sec": { type: "string", arg: "S", group: "Run", default: "15", help: "Status line every S seconds" },
  "reconcile-sec": { type: "string", arg: "S", group: "Run", default: "30", help: "Reconcile with REST every S seconds" },
  "deadman-sec": { type: "string", arg: "S", group: "Run", default: "60", help: "countdownCancelAll window, renewed every S/3 seconds; 0 turns it off" },
  verbose: { type: "boolean", group: "Run", help: "Debug logging" },
  help: { type: "boolean", group: "Run", help: "This help" },
};

export function usage(): string {
  const lines = [
    "Usage: npm start -- [options]",
    "",
    "A grid trading bot for Based API perpetuals (Binance USDⓈ-M compatible). Testnet by default.",
    "Credentials: BASED_API_KEY plus BASED_API_SECRET (HMAC) or --ed25519-key PATH. Every flag can also be set as GRID_<FLAG>.",
  ];
  let group = "";
  for (const [name, f] of Object.entries(FLAGS)) {
    if (f.group !== group) {
      group = f.group;
      lines.push("", `${group}:`);
    }
    const left = `  --${name}${f.arg ? ` ${f.arg}` : ""}`;
    lines.push(`${left.padEnd(30)} ${f.help}${f.default !== undefined ? ` (default ${f.default})` : ""}`);
  }
  lines.push(
    "",
    "Examples:",
    "  npm start -- --dry-run --range-pct 5 --grids 20 --order-usdt 50 --leverage 5",
    "  npm start -- --lower 57000 --upper 63000 --grids 24 --qty 0.001 --leverage 5 --stop-out-of-range --close-on-stop   (BASED_API_KEY, BASED_API_SECRET exported)",
    "  npm start -- --network mainnet --dry-run --range-pct 5 --grids 20 --order-usdt 50 --leverage 5",
    "",
    `API keys: testnet ${NETWORKS.testnet.keysPage}, mainnet ${NETWORKS.mainnet.keysPage}. A key works only on the network it was made on.`,
  );
  return lines.join("\n");
}

const envName = (flag: string) => `GRID_${flag.toUpperCase().replace(/-/g, "_")}`;

function number(name: string, v: string | undefined, opts: { integer?: boolean; min?: number; max?: number; positive?: boolean } = {}): number | undefined {
  if (v === undefined || v.trim() === "") return undefined;
  const n = Number(v);
  if (!Number.isFinite(n)) throw new ConfigError(`--${name} must be a number (got "${v}")`);
  if (opts.integer && !Number.isInteger(n)) throw new ConfigError(`--${name} must be a whole number (got ${v})`);
  if (opts.positive && !(n > 0)) throw new ConfigError(`--${name} must be positive (got ${v})`);
  if (opts.min !== undefined && n < opts.min) throw new ConfigError(`--${name} must be at least ${opts.min} (got ${v})`);
  if (opts.max !== undefined && n > opts.max) throw new ConfigError(`--${name} must be at most ${opts.max} (got ${v})`);
  return n;
}

function oneOf<T extends string>(name: string, v: string, allowed: readonly T[]): T {
  if (!(allowed as readonly string[]).includes(v)) throw new ConfigError(`--${name} must be one of ${allowed.join(", ")} (got "${v}")`);
  return v as T;
}

/** What a REST base is: one of the two networks' hosts, a host on this machine, or someone else's. */
export function hostKind(baseUrl: string): Network | "local" | "custom" {
  let host: string;
  try {
    host = new URL(baseUrl).hostname;
  } catch {
    throw new ConfigError(`--base-url isn't a URL: ${baseUrl}`);
  }
  if (host === new URL(TESTNET_URL).hostname) return "testnet";
  if (host === new URL(MAINNET_URL).hostname) return "mainnet";
  if (host === "localhost" || host === "127.0.0.1" || host === "::1" || host === "[::1]") return "local";
  return "custom";
}

/** Which network a REST base trades on. A custom host counts as mainnet (real funds): it may be one. */
export function networkOf(baseUrl: string): BotConfig["network"] {
  const kind = hostKind(baseUrl);
  return kind === "custom" ? "mainnet" : kind;
}

/**
 * The network, hosts and keys page from --network / BASED_NETWORK and --base-url / BASED_API_URL. A --base-url on a
 * known host must agree with an explicit --network; trading on mainnet needs --network mainnet or --allow-mainnet.
 */
export function resolveNetwork(opts: { network: string | undefined; baseUrl: string | undefined; allowMainnet: boolean; live: boolean }): {
  network: BotConfig["network"];
  baseUrl: string;
  wsUrl: string;
  keysPage: string | undefined;
} {
  const asked = opts.network === undefined ? undefined : oneOf("network", opts.network.trim().toLowerCase(), ["testnet", "mainnet"] as const);
  if (opts.baseUrl === undefined) {
    const n = NETWORKS[asked ?? "testnet"];
    return { network: asked ?? "testnet", baseUrl: n.rest, wsUrl: n.ws, keysPage: n.keysPage };
  }
  const baseUrl = opts.baseUrl.replace(/\/+$/, "");
  const kind = hostKind(baseUrl);
  if (asked !== undefined && (kind === "testnet" || kind === "mainnet") && kind !== asked) {
    throw new ConfigError(`--base-url ${baseUrl} is the ${kind} API but --network is ${asked}: drop --base-url (--network picks the host) or make them agree`);
  }
  if (asked === "testnet" && kind === "custom") {
    throw new ConfigError(`--base-url ${baseUrl} isn't the testnet host, so it may trade real funds: use --network mainnet with it, or --network testnet without --base-url`);
  }
  const network = kind === "custom" ? "mainnet" : kind;
  if (network === "mainnet" && opts.live && asked !== "mainnet" && !opts.allowMainnet) {
    throw new ConfigError(`${baseUrl} is ${kind === "mainnet" ? "the mainnet API" : "not the testnet"}: trading there uses real funds. Pass --network mainnet (or --allow-mainnet) to mean it.`);
  }
  const keysNetwork = kind === "testnet" || kind === "mainnet" ? kind : asked;
  return { network, baseUrl, wsUrl: wsBaseFor(baseUrl), keysPage: keysNetwork ? NETWORKS[keysNetwork].keysPage : undefined };
}

export function parseConfig(argv: string[], env: Record<string, string | undefined>): BotConfig {
  const options: Record<string, { type: Kind }> = {};
  for (const [name, f] of Object.entries(FLAGS)) options[name] = { type: f.type };
  let values: Record<string, string | boolean | undefined>;
  try {
    ({ values } = parseArgs({ args: argv, options, strict: true, allowPositionals: false }) as { values: Record<string, string | boolean | undefined> });
  } catch (e) {
    throw new ConfigError(e instanceof Error ? e.message : String(e));
  }
  const str = (name: string): string | undefined => {
    const v = values[name];
    if (typeof v === "string") return v;
    const e = env[envName(name)];
    if (e !== undefined && e !== "") return e;
    return FLAGS[name]?.default;
  };
  const bool = (name: string): boolean => {
    if (values[name] === true) return true;
    const e = env[envName(name)]?.toLowerCase();
    return e === "1" || e === "true" || e === "yes";
  };

  const allowMainnet = bool("allow-mainnet");
  const dryRun = bool("dry-run");
  const help = bool("help");
  const { network, baseUrl, wsUrl, keysPage } = resolveNetwork({
    network: (typeof values.network === "string" ? values.network : env.BASED_NETWORK || env[envName("network")]) || undefined,
    baseUrl: (typeof values["base-url"] === "string" ? values["base-url"] : env.BASED_API_URL || env[envName("base-url")]) || undefined,
    allowMainnet,
    live: !dryRun && !help,
  });

  const lower = number("lower", str("lower"), { positive: true });
  const upper = number("upper", str("upper"), { positive: true });
  const rangePct = number("range-pct", str("range-pct"), { positive: true, max: 90 });
  const qty = number("qty", str("qty"), { positive: true });
  const orderUsdt = number("order-usdt", str("order-usdt"), { positive: true });
  const cfg: BotConfig = {
    help,
    baseUrl,
    wsUrl: str("ws-url")?.replace(/\/+$/, "") ?? wsUrl,
    network,
    keysPage,
    allowMainnet,
    yes: bool("yes"),
    apiKey: env.BASED_API_KEY?.trim() || undefined,
    apiSecret: env.BASED_API_SECRET?.trim() || undefined,
    ed25519KeyPath: (typeof values["ed25519-key"] === "string" ? values["ed25519-key"] : env.BASED_API_ED25519_KEY) || undefined,
    recvWindow: number("recv-window", str("recv-window"), { integer: true, min: 1, max: 60_000 })!,
    symbol: str("symbol")!.toUpperCase(),
    lower,
    upper,
    rangePct,
    grids: number("grids", str("grids"), { integer: true, min: 2, max: MAX_GRIDS })!,
    spacing: oneOf("spacing", str("spacing")!, ["arithmetic", "geometric"] as const),
    mode: oneOf("mode", str("mode")!, ["neutral", "long", "short"] as const),
    qty,
    orderUsdt,
    leverage: number("leverage", str("leverage"), { integer: true, min: 1, max: 1000 })!,
    postOnly: bool("post-only"),
    reduceOnlyCloses: bool("reduce-only"),
    maxPosition: number("max-position", str("max-position"), { positive: true }),
    stopBelow: number("stop-below", str("stop-below"), { positive: true }),
    stopAbove: number("stop-above", str("stop-above"), { positive: true }),
    stopOutOfRange: bool("stop-out-of-range"),
    closeOnStop: bool("close-on-stop"),
    closeOnExit: bool("close-on-exit"),
    existingPosition: oneOf("existing-position", str("existing-position")!, ["refuse", "keep", "close"] as const),
    force: bool("force"),
    dryRun,
    idPrefix: str("id-prefix")!,
    statusSec: number("status-sec", str("status-sec"), { min: 1 })!,
    reconcileSec: number("reconcile-sec", str("reconcile-sec"), { min: 5 })!,
    deadmanSec: number("deadman-sec", str("deadman-sec"), { min: 0, max: 3600 })!,
    verbose: bool("verbose"),
  };
  if (help) return cfg;

  if (rangePct !== undefined && (lower !== undefined || upper !== undefined)) throw new ConfigError("give the range as --lower and --upper, or as --range-pct, not both");
  if (rangePct === undefined && (lower === undefined || upper === undefined)) throw new ConfigError("give the range: --lower and --upper, or --range-pct");
  if (lower !== undefined && upper !== undefined && upper <= lower) throw new ConfigError(`--upper (${upper}) must be above --lower (${lower})`);
  if ((qty === undefined) === (orderUsdt === undefined)) throw new ConfigError("give the size of each order: --qty (base asset) or --order-usdt (quote), one of them");
  if (!PREFIX_PATTERN.test(cfg.idPrefix)) throw new ConfigError(`--id-prefix must be 1–12 letters or digits (got "${cfg.idPrefix}")`);
  if (cfg.deadmanSec !== 0 && cfg.deadmanSec < 15) throw new ConfigError("--deadman-sec must be 0 (off) or at least 15");
  if (cfg.stopBelow !== undefined && lower !== undefined && cfg.stopBelow >= lower) throw new ConfigError(`--stop-below (${cfg.stopBelow}) must be below the range (--lower ${lower})`);
  if (cfg.stopAbove !== undefined && upper !== undefined && cfg.stopAbove <= upper) throw new ConfigError(`--stop-above (${cfg.stopAbove}) must be above the range (--upper ${upper})`);
  if (cfg.apiSecret && cfg.ed25519KeyPath) throw new ConfigError("set BASED_API_SECRET or --ed25519-key, not both");
  if (!dryRun) {
    if (!cfg.apiKey) throw new ConfigError("BASED_API_KEY isn't set (a TRADE key from the API keys page; --dry-run needs none)");
    if (!cfg.apiSecret && !cfg.ed25519KeyPath) throw new ConfigError("set BASED_API_SECRET (HMAC key) or --ed25519-key PATH (Ed25519 key)");
  }
  return cfg;
}
