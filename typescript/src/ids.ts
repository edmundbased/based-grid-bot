/**
 * Client order ids: `<prefix>-<run>-<level><B|S>-<seq>`, e.g. `zgrid-k3x9q-12B-1f`. The level and side say where the
 * order belongs in the grid, so the bot can rebuild its view from GET openOrders after a missed event; the run tag
 * (random per process) and the sequence number make every id new, so an id is never reused (the API maps a client id
 * to Atlas's own, and Atlas refuses an id it has seen). Level `M` marks the bot's market orders (opening a long or
 * short grid's position, closing on exit). Binance's rule: at most 36 of `[.A-Z:/a-z0-9_-]`.
 */

import type { Side } from "./api.js";

export const PREFIX_PATTERN = /^[A-Za-z0-9]{1,12}$/;

export interface ParsedId {
  prefix: string;
  run: string;
  level: number | "M";
  side: Side;
  seq: number;
}

const ID = /^([A-Za-z0-9]{1,12})-([a-z0-9]{5})-(\d{1,4}|M)([BS])-([a-z0-9]{1,8})$/;

/** Five base-36 characters, random per process. */
export function newRunTag(random: () => number = Math.random): string {
  let out = "";
  for (let i = 0; i < 5; i++) out += Math.floor(random() * 36).toString(36);
  return out;
}

export function encodeClientOrderId(prefix: string, run: string, level: number | "M", side: Side, seq: number): string {
  const id = `${prefix}-${run}-${level}${side === "BUY" ? "B" : "S"}-${seq.toString(36)}`;
  if (id.length > 36) throw new Error(`client order id too long: ${id}`);
  return id;
}

export function parseClientOrderId(id: string): ParsedId | undefined {
  const m = ID.exec(id);
  if (!m) return undefined;
  return {
    prefix: m[1]!,
    run: m[2]!,
    level: m[3] === "M" ? "M" : Number(m[3]),
    side: m[4] === "B" ? "BUY" : "SELL",
    seq: parseInt(m[5]!, 36),
  };
}

/** An order of this bot (any run): its client id starts with the prefix and a dash. */
export function isOwnOrder(clientOrderId: string, prefix: string): boolean {
  return clientOrderId.startsWith(`${prefix}-`);
}
