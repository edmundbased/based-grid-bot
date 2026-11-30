/**
 * The API's errors, as the bot sorts them (https://docs.based.trade/errors, /rate-limits and /differences). Branch on
 * `code`, never on `msg`; `msg` carries Atlas's own reason, and is what gets logged.
 */

export class ApiError extends Error {
  constructor(
    readonly status: number,
    /** Binance's code; undefined when the answer had no Binance body (a proxy's 502, say). */
    readonly code: number | undefined,
    readonly msg: string,
    /** From Retry-After, when the answer carried one. */
    readonly retryAfterMs?: number,
  ) {
    super(code === undefined ? `HTTP ${status}: ${msg}` : `${code} ${msg}`);
    this.name = "ApiError";
  }
}

/** The request may or may not have reached the API (a dropped connection, a timeout). */
export class NetworkError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "NetworkError";
  }
}

/** Refused before anything was sent to Atlas: safe to send again after Retry-After. */
export const NOT_SENT = new Set([-1003, -1008, -1015]);

/** Atlas didn't confirm: the order may exist. Never resend blind; look it up by client id first. */
export const UNKNOWN_OUTCOME = new Set([-1000, -1001, -1006, -1007]);

/** The key, signature or symbol is wrong: nothing will work until a person fixes it. */
export const FATAL = new Set([-2014, -2015, -1022, -1121]);

const HINTS: Record<number, string> = {
  [-1000]: "unknown error; the order's outcome is unknown",
  [-1001]: "the API couldn't reach Atlas",
  [-1003]: "rate limited (request weight or history reads); waiting for Retry-After",
  [-1006]: "unexpected answer from Atlas; outcome unknown",
  [-1007]: "Atlas timed out; outcome unknown",
  [-1008]: "the platform is busy; nothing was sent, waiting for Retry-After",
  [-1015]: "too many orders or writes for this account; nothing was sent, waiting for Retry-After",
  [-1021]: "timestamp outside recvWindow; resyncing the clock",
  [-1022]: "signature rejected: check BASED_API_SECRET or the Ed25519 key",
  [-1111]: "too many decimals for the filter",
  [-1121]: "unknown symbol",
  [-2010]: "Atlas refused the order",
  [-2011]: "cancel refused: the order is unknown or already ended",
  [-2013]: "no such order",
  [-2014]: "API key format invalid",
  [-2015]: "API key refused: not a TRADE key, IP not on its allowlist, expired, made on the other network, or trading not enabled for the wallet",
  [-2019]: "not enough margin",
  [-2022]: "reduce-only refused: no position on that side to reduce",
  [-2025]: "too many open orders on the account or market",
  [-2027]: "leverage cap: what this side holds and has resting would pass cross equity × leverage (reduce-only orders are exempt)",
  [-4014]: "price is not a multiple of the tick",
  [-4016]: "price above Atlas's collar around the mark",
  [-4023]: "quantity is not a multiple of the lot step",
  [-4024]: "price below Atlas's collar around the mark",
  [-4028]: "leverage out of range for the symbol",
  [-4047]: "margin type can't change while the symbol has open orders",
  [-4048]: "margin type can't change while the symbol has a position (or leftover isolated margin)",
  [-4087]: "the account may only reduce positions",
  [-4088]: "trading is paused",
  [-4164]: "below the minimum notional",
  [-5022]: "post-only order would have taken liquidity",
};

export function codeOf(e: unknown): number | undefined {
  return e instanceof ApiError ? e.code : undefined;
}

/** One line for the log: the code, our hint, and the API's own message. */
export function describeError(e: unknown): string {
  if (e instanceof ApiError) {
    const hint = e.code !== undefined ? HINTS[e.code] : undefined;
    const head = e.code === undefined ? `HTTP ${e.status}` : `${e.code}`;
    return hint ? `${head} (${hint}): ${e.msg}` : `${head}: ${e.msg}`;
  }
  if (e instanceof Error) return `${e.name}: ${e.message}`;
  return String(e);
}

/** Whether a write that failed this way may have happened anyway. */
export function isUnknownOutcome(e: unknown): boolean {
  if (e instanceof NetworkError) return true;
  if (!(e instanceof ApiError)) return true;
  if (e.code !== undefined) return UNKNOWN_OUTCOME.has(e.code);
  return e.status >= 500;
}
