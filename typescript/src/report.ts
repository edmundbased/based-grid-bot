/** What the bot prints: the plan before it starts (or instead of starting), the status line, the summary. */

import { formatSteps, pct, signedUsd, usd } from "./decimal.js";
import type { EngineSnapshot } from "./engine.js";
import type { CapReport, GridPlan } from "./grid.js";
import type { SymbolRules } from "./rules.js";

export interface PlanContext {
  title: string;
  baseUrl: string;
  network: string;
  /** Where this network's API keys are made. */
  keysPage?: string | undefined;
  clockOffsetMs: number;
  rules: SymbolRules;
  plan: GridPlan;
  cap: CapReport;
  rangeNote: string;
  leverage: number;
  maxLeverage: number;
  makerRate: number;
  takerRate: number;
  feesAssumed: boolean;
  postOnly: boolean;
  maxPositionSteps: number;
  account: { equity: number; available: number } | undefined;
  positionSteps: number | undefined;
  existingSteps: number;
  stops: string;
  problems: string[];
  warnings: string[];
}

const price = (rules: SymbolRules, v: number) => v.toLocaleString("en-US", { minimumFractionDigits: rules.tick.scale, maximumFractionDigits: rules.tick.scale });

export function formatPlan(c: PlanContext): string {
  const { rules, plan, cap } = c;
  const q = plan.qtySteps * rules.lot.value;
  const base = rules.baseAsset;
  const quote = rules.quoteAsset;
  const lines: string[] = [];
  const row = (k: string, v: string) => lines.push(`  ${k.padEnd(13)}${v}`);
  lines.push(c.title);
  row("API", `${c.baseUrl} (${c.network}), clock offset ${c.clockOffsetMs >= 0 ? "+" : ""}${c.clockOffsetMs} ms`);
  if (c.keysPage) row("API keys", `${c.keysPage} (a key works only on the network it was made on)`);
  row(
    "Market",
    `${rules.symbol}, tick ${rules.tick.text}, lot ${rules.lot.text}, min qty ${formatSteps(rules.minQtySteps, rules.lot)}, ` +
      `min notional ${rules.minNotional} ${quote}, max leverage ${rules.maxLeverage}x`,
  );
  row("Mark", price(rules, plan.mark));
  const lo = plan.levels[0]!;
  const hi = plan.levels[plan.levels.length - 1]!;
  row(
    "Range",
    `${price(rules, lo.price)} – ${price(rules, hi.price)} (${c.rangeNote}), ${plan.grids} grids, ${plan.spacing}: ` +
      `${pct(plan.minStepPct)}${plan.maxStepPct - plan.minStepPct > 0.00005 ? `–${pct(plan.maxStepPct)}` : ""} a grid`,
  );
  const initial = plan.initialPositionSteps;
  const modeText =
    plan.mode === "neutral"
      ? "neutral: buys below the start, sells above; no position opened at the start"
      : `${plan.mode}: opens ${formatSteps(Math.abs(initial), rules.lot)} ${base} ${initial > 0 ? "long (market buy)" : "short (market sell)"} at the start, ` +
        `so every ${plan.mode === "long" ? "sell" : "buy"} closes`;
  row("Mode", modeText);
  if (c.existingSteps !== 0) row("Kept", `${formatSteps(c.existingSteps, rules.lot)} ${base} already held (reduce-only closes off)`);
  row("Each order", `${plan.qtyText} ${base} (≈ ${usd(q * plan.mark)} ${quote} at the mark)${plan.qtyNote ? `; ${plan.qtyNote}` : ""}`);
  row("Orders", `${c.postOnly ? "GTX (post-only)" : "GTC"} limits; ${plan.reduceOnlyCloses ? "closing orders reduce-only" : "no reduce-only orders"}`);
  row("Leverage", `${c.leverage}x cross (market maximum ${c.maxLeverage}x)`);
  row("Fees", `maker ${pct(c.makerRate, 4)}, taker ${pct(c.takerRate, 4)}${c.feesAssumed ? " (Atlas's base tier, assumed: no key to read commissionRate)" : " (commissionRate)"}`);
  const net = (s: number) => s - 2 * c.makerRate;
  row(
    "Per grid",
    `${pct(plan.minStepPct)}${plan.maxStepPct - plan.minStepPct > 0.00005 ? `–${pct(plan.maxStepPct)}` : ""} gross, ` +
      `${pct(net(plan.minStepPct))}${plan.maxStepPct - plan.minStepPct > 0.00005 ? `–${pct(net(plan.maxStepPct))}` : ""} after two maker fees ` +
      `(≈ ${usd(net(plan.minStepPct) * q * plan.mark, 4)} ${quote} a round trip)`,
  );
  row("Safety", `${c.stops}; max position ${formatSteps(c.maxPositionSteps, rules.lot)} ${base}`);
  lines.push("");
  lines.push(`  ${"Level".padStart(5)}  ${"Side".padEnd(5)} ${"Price".padStart(14)} ${"Qty".padStart(12)} ${("Notional " + quote).padStart(15)}`);
  const byLevel = new Map(plan.orders.map((o) => [o.level, o]));
  for (const l of [...plan.levels].reverse()) {
    const o = byLevel.get(l.index);
    if (!o) {
      lines.push(`  ${String(l.index).padStart(5)}  ${"·".padEnd(5)} ${price(rules, l.price).padStart(14)}   (start: no order)`);
      continue;
    }
    lines.push(
      `  ${String(l.index).padStart(5)}  ${o.side.padEnd(5)} ${price(rules, o.price).padStart(14)} ${formatSteps(o.qtySteps, rules.lot).padStart(12)} ${usd(o.notional).padStart(15)}${o.reduceOnly ? "  reduce-only" : ""}`,
    );
  }
  lines.push("");
  const buys = plan.orders.filter((o) => o.side === "BUY");
  const sells = plan.orders.filter((o) => o.side === "SELL");
  const sum = (os: typeof buys) => usd(os.reduce((s, o) => s + o.notional, 0));
  row("Resting", `${buys.length} buys (${sum(buys)} ${quote}), ${sells.length} sells (${sum(sells)} ${quote})`);
  const fmtBase = (v: number) => formatSteps(Math.round(v / rules.lot.value), rules.lot);
  row("Position", `up to ${fmtBase(cap.maxLong)} ${base} long, ${fmtBase(cap.maxShort)} ${base} short, inside the range`);
  row(
    "Cap at start",
    `buy side ${usd(cap.start.buySide)}, sell side ${usd(cap.start.sellSide)} ${quote} (position at the mark + opening orders × ${cap.reserve.toFixed(3)}) ≤ equity × ${cap.leverage}`,
  );
  const at = plan.levels[cap.requiredAt.level]!;
  row(
    "Needs",
    `cross equity ≥ ${usd(cap.requiredEquity)} ${quote} for every order inside the range to fit the cap (start alone: ${usd(cap.requiredEquityAtStart)}; ` +
      `tightest: ${cap.requiredAt.side === "BUY" ? "buy" : "sell"} side near ${price(rules, at.price)})`,
  );
  row(
    "Liquidation",
    `equity must be > ${usd(cap.liquidationEquity)} ${quote} to stay above maintenance margin across the range ` +
      `(worst near ${price(rules, plan.levels[cap.liquidationAt]!.price)}; fees and funding not counted)`,
  );
  if (c.account) {
    const fits = c.account.equity >= cap.requiredEquity;
    row(
      "Account",
      `cross equity ${usd(c.account.equity)} ${quote}, available ${usd(c.account.available)}; ` +
        (fits ? `fits (equity × ${c.leverage} = ${usd(c.account.equity * c.leverage)})` : `SHORT of the ${usd(cap.requiredEquity)} needed`) +
        (c.positionSteps ? `; position ${formatSteps(c.positionSteps, rules.lot)} ${base}` : ""),
    );
  } else {
    row("Account", "not read (no key): the equity checks above say what it needs");
  }
  for (const w of c.warnings) lines.push(`  WARNING      ${w}`);
  for (const p of c.problems) lines.push(`  REFUSED      ${p}`);
  return lines.join("\n");
}

export interface StatusContext {
  rules: SymbolRules;
  mark: number | undefined;
  snapshot: EngineSnapshot;
  equity: number | undefined;
  weightUsed: number;
  weightLimit: number;
  streamUp: boolean;
}

export function formatStatus(c: StatusContext): string {
  const { rules, snapshot: s } = c;
  const st = s.stats;
  const pos = s.positionSteps;
  const drift = pos !== undefined && pos !== s.expectedSteps ? ` (grid's own ${formatSteps(s.expectedSteps, rules.lot)})` : "";
  const net = st.gridProfit - st.feesEstimated;
  return [
    `mark ${c.mark === undefined ? "?" : c.mark.toFixed(rules.tick.scale)}`,
    `pos ${pos === undefined ? "?" : formatSteps(pos, rules.lot)} ${rules.baseAsset}${drift}`,
    `orders ${s.buys}B/${s.sells}S${s.waiting ? ` +${s.waiting} waiting` : ""}${s.unknown ? ` ${s.unknown} unknown` : ""}`,
    `fills ${st.fills}`,
    `round trips ${st.roundTrips}`,
    `grid profit ${signedUsd(st.gridProfit, 4)}`,
    `fees≈${usd(st.feesEstimated, 4)}`,
    `net≈${signedUsd(net, 4)} ${rules.quoteAsset}`,
    c.equity === undefined ? "" : `equity ${usd(c.equity)}`,
    `weight ${c.weightUsed}/${c.weightLimit}`,
    c.streamUp ? "" : "STREAM DOWN",
  ]
    .filter(Boolean)
    .join(" | ");
}

export function formatSummary(c: {
  rules: SymbolRules;
  reason: string;
  ranForMs: number;
  snapshot: EngineSnapshot;
  closed: string;
  cancelled: number;
  /** Bot orders still open after the cancels; −1 when that couldn't be read. */
  left: number;
  deadman: string;
}): string {
  const { rules, snapshot: s } = c;
  const st = s.stats;
  const q = rules.quoteAsset;
  const mins = Math.floor(c.ranForMs / 60_000);
  const ran = mins >= 60 ? `${Math.floor(mins / 60)} h ${mins % 60} min` : `${mins} min ${Math.floor((c.ranForMs % 60_000) / 1000)} s`;
  const lines = [
    `Summary (ran ${ran}; stopped: ${c.reason})`,
    `  fills ${st.fills} (levels done ${st.completed}), round trips ${st.roundTrips}, volume ${usd(st.volume)} ${q}`,
    `  grid profit ${signedUsd(st.gridProfit, 4)} ${q}, fees ≈ ${usd(st.feesEstimated, 4)} ${q} (stream reported ${usd(st.feesReported, 4)}), net ≈ ${signedUsd(st.gridProfit - st.feesEstimated, 4)} ${q}`,
    `  realized PnL reported by the stream ${signedUsd(st.realizedReported, 4)} ${q}`,
    `  position ${s.positionSteps === undefined ? "?" : formatSteps(s.positionSteps, rules.lot)} ${rules.baseAsset} (${c.closed})` +
      (st.orphanSteps ? `; ${formatSteps(st.orphanSteps, rules.lot)} executed outside the grid's pairs` : ""),
    `  orders cancelled ${c.cancelled}${c.left > 0 ? `, ${c.left} STILL OPEN` : c.left < 0 ? ", open orders COULDN'T BE CHECKED" : ""}; dead-man switch ${c.deadman}`,
  ];
  return lines.join("\n");
}
