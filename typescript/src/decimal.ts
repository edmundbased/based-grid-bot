/**
 * Exact decimals for exchange filters. Prices are kept as whole numbers of ticks and quantities as whole numbers of
 * lot steps, so every price and quantity the bot sends is an exact multiple of its filter, written without float noise.
 */

export interface Step {
  /** As the exchange wrote it, e.g. "0.00001". */
  text: string;
  /** The step as a float, for estimates (notionals, PnL). */
  value: number;
  /** Digits after the point once trailing zeros are dropped: 0 for "1", 5 for "0.00001". */
  scale: number;
  /** The step in units of 10^-scale: "0.5" is 5n at scale 1. */
  units: bigint;
}

const DECIMAL = /^\d+(\.\d+)?$/;

export function parseStep(text: string): Step {
  const t = text.trim();
  if (!DECIMAL.test(t)) throw new Error(`not a decimal: "${text}"`);
  const [int = "0", frac = ""] = t.split(".");
  const digits = frac.replace(/0+$/, "");
  const units = BigInt(int + digits);
  if (units <= 0n) throw new Error(`a step must be positive: "${text}"`);
  return { text: t, value: Number(t), scale: digits.length, units };
}

/** `count` steps as an exact decimal string without trailing zeros: 170 steps of 0.00001 is "0.0017". */
export function formatSteps(count: number | bigint, step: Step): string {
  const n = BigInt(count) * step.units;
  const negative = n < 0n;
  const abs = negative ? -n : n;
  const sign = negative ? "-" : "";
  if (step.scale === 0) return sign + abs.toString();
  const s = abs.toString().padStart(step.scale + 1, "0");
  const int = s.slice(0, -step.scale);
  const frac = s.slice(-step.scale).replace(/0+$/, "");
  return sign + int + (frac ? `.${frac}` : "");
}

export type Rounding = "round" | "floor" | "ceil";

/**
 * How many steps `value` is. A value within float noise of a whole number of steps is that number whatever the
 * rounding (0.0017 / 0.00001 is 170.00000000000003, which is 170, not 171 when rounding up).
 */
export function stepsOf(value: number, step: Step, rounding: Rounding = "round"): number {
  const raw = value / step.value;
  const nearest = Math.round(raw);
  if (Math.abs(raw - nearest) <= 1e-9 * Math.max(1, Math.abs(raw))) return nearest;
  if (rounding === "floor") return Math.floor(raw);
  if (rounding === "ceil") return Math.ceil(raw);
  return nearest;
}

/** Steps in a decimal string the API sent ("0.00170"); "" and garbage read as 0. */
export function stepsOfText(text: string | undefined, step: Step): number {
  const v = Number(text ?? "0");
  return Number.isFinite(v) ? stepsOf(v, step, "round") : 0;
}

/** A USDT amount for display: fixed decimals, thousands separated. */
export function usd(value: number, decimals = 2): string {
  return value.toLocaleString("en-US", { minimumFractionDigits: decimals, maximumFractionDigits: decimals });
}

/** A signed USDT amount for display: "+1.23" / "-0.40". */
export function signedUsd(value: number, decimals = 2): string {
  const rounded = Number(value.toFixed(decimals));
  return `${rounded > 0 ? "+" : rounded < 0 ? "-" : ""}${usd(Math.abs(rounded), decimals)}`;
}

/** A percentage for display, from a fraction: 0.0048 is "0.48%". */
export function pct(fraction: number, decimals = 2): string {
  return `${(fraction * 100).toFixed(decimals)}%`;
}
