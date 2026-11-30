/**
 * The bot around the engine: the checks before it starts, the start-up sequence, the timers (reconcile, dead-man
 * switch, status, mark), the safety stops and the graceful exit.
 *
 * Start-up: clock offset (GET /fapi/v1/time) → exchangeInfo filters → mark → plan → account, position, leverage
 * bracket and fee rates → checks (the leverage cap across the range, liquidation, max position, stops, fees) →
 * cancel this bot's leftover orders (by clientOrderId prefix) → cross margin → leverage → user data stream → arm the
 * dead-man switch → open a long or short grid's position at market → place the grid, nearest the mark first.
 *
 * Exit (Ctrl-C, SIGTERM, a stop): stop placing → cancel this bot's orders (and check they're gone) → settle orders
 * of unknown fate by client id → close the position if asked (reduce-only market) → disarm the dead-man switch (only
 * once nothing of the bot's is left open or unaccounted for; otherwise it stays armed and cancels the symbol's orders
 * when it runs out) → summary.
 */

import type { ApiOrder, GridApi, Side } from "./api.js";
import { isErrorBody } from "./api.js";
import { MAINNET_COUNTDOWN_S, type BotConfig } from "./config.js";
import { formatSteps, stepsOf, stepsOfText } from "./decimal.js";
import { GridEngine, updateFromEvent, updateFromOrder } from "./engine.js";
import { codeOf, describeError, FATAL } from "./errors.js";
import { analyseCap, buildPlan, GridError, profitProblem, type CapReport, type GridPlan } from "./grid.js";
import { isOwnOrder, newRunTag } from "./ids.js";
import type { Logger } from "./log.js";
import { formatPlan, formatStatus, formatSummary, type PlanContext } from "./report.js";
import type { Usage } from "./rest.js";
import { limitsFrom, rulesFrom, type ApiLimits, type SymbolRules } from "./rules.js";
import { UserStream, type StreamHandlers } from "./stream.js";

/** The REST client as the bot uses it (rest.ts' BasedRest). */
export interface BotApi extends GridApi {
  syncTime(): Promise<number>;
  readonly clockOffsetMs: number;
  readonly hasCredentials: boolean;
  usage(): Usage;
  setLimits(limits: ApiLimits): void;
}

export interface Stream {
  start(): Promise<void>;
  stop(): void;
  readonly isConnected: boolean;
}

export interface BotDeps {
  api: BotApi;
  log: Logger;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  createStream?: (handlers: StreamHandlers) => Stream;
  run?: string;
}

/** Atlas's base tier (https://docs.based.trade/differences, "Fees"), used when there's no key to read commissionRate. */
const BASE_MAKER = 0.00015;
const BASE_TAKER = 0.00045;

export interface Prepared {
  rules: SymbolRules;
  plan: GridPlan;
  cap: CapReport;
  context: PlanContext;
  makerRate: number;
  takerRate: number;
  maxPositionSteps: number;
  existingSteps: number;
  /** The position to close at market before starting (--existing-position close). */
  closeFirstSteps: number;
  marginType: string | undefined;
  problems: string[];
}

interface StopRequest {
  reason: string;
  close: boolean;
  code: number;
}

export class GridBot {
  private readonly api: BotApi;
  private readonly log: Logger;
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly createStream: ((handlers: StreamHandlers) => Stream) | undefined;
  readonly run: string;
  private engine: GridEngine | undefined;
  private stream: Stream | undefined;
  private prepared: Prepared | undefined;
  private timers: Array<ReturnType<typeof setInterval>> = [];
  private stopRequest: StopRequest | undefined;
  private resolveStop: ((r: StopRequest) => void) | undefined;
  private readonly stopped: Promise<StopRequest>;
  private mark: number | undefined;
  private markAt = 0;
  private equity: number | undefined;
  private deadmanArmed = false;
  private deadmanFailures = 0;
  private startedAt = 0;

  constructor(
    private readonly cfg: BotConfig,
    deps: BotDeps,
  ) {
    this.api = deps.api;
    this.log = deps.log;
    this.now = deps.now ?? Date.now;
    this.sleep = deps.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
    this.run = deps.run ?? newRunTag();
    this.createStream = deps.createStream;
    this.stopped = new Promise((r) => (this.resolveStop = r));
  }

  /** Everything up to the decision to start: no writes. */
  async prepare(title: string): Promise<Prepared> {
    const cfg = this.cfg;
    const api = this.api;
    await api.syncTime();
    const info = await api.exchangeInfo();
    api.setLimits(limitsFrom(info));
    const rules = rulesFrom(info, cfg.symbol);
    const problems: string[] = [];
    const warnings: string[] = [];
    if (rules.status !== "TRADING") problems.push(`${rules.symbol} is ${rules.status}, not TRADING`);
    if (rules.atlasMode && rules.atlasMode !== "NORMAL") problems.push(`${rules.symbol} is ${rules.atlasMode} on Atlas: a grid can't open positions`);
    const mark = Number((await api.premiumIndex(rules.symbol)).markPrice);
    if (!(mark > 0)) throw new Error(`no mark price for ${rules.symbol}`);
    this.mark = mark;
    this.markAt = this.now();

    let lower: number;
    let upper: number;
    let rangeNote: string;
    if (cfg.rangePct !== undefined) {
      lower = mark * (1 - cfg.rangePct / 100);
      upper = mark * (1 + cfg.rangePct / 100);
      rangeNote = `±${cfg.rangePct}% around the mark`;
    } else {
      lower = cfg.lower!;
      upper = cfg.upper!;
      rangeNote = "as given";
    }

    let maxLeverage = rules.maxLeverage;
    let makerRate = BASE_MAKER;
    let takerRate = BASE_TAKER;
    let feesAssumed = true;
    let account: PlanContext["account"];
    let positionSteps: number | undefined;
    let marginType: string | undefined;
    if (api.hasCredentials) {
      const [brackets, commission, acct, risk] = await Promise.all([
        api.leverageBracket(rules.symbol),
        api.commissionRate(rules.symbol),
        api.account(),
        api.positionRisk(rules.symbol),
      ]).catch((e: unknown) => {
        // The first signed calls: a key refused here is often a key made on the other network.
        const code = codeOf(e);
        if (code === -2014 || code === -2015) {
          throw new GridError(
            `${describeError(e)}. This key may belong to the other network: keys work only on the network they were made on ` +
              `(this is ${cfg.network}${cfg.keysPage ? `, whose keys are made at ${cfg.keysPage}` : ""})`,
          );
        }
        throw e;
      });
      maxLeverage = brackets.find((b) => b.symbol === rules.symbol)?.brackets[0]?.initialLeverage ?? brackets[0]?.brackets[0]?.initialLeverage ?? maxLeverage;
      const m = Number(commission.makerCommissionRate);
      const t = Number(commission.takerCommissionRate);
      if (Number.isFinite(m) && Number.isFinite(t)) {
        makerRate = m;
        takerRate = t;
        feesAssumed = false;
      }
      account = { equity: Number(acct.totalCrossWalletBalance) + Number(acct.totalCrossUnPnl), available: Number(acct.availableBalance) };
      this.equity = account.equity;
      const p = risk.find((r) => r.symbol === rules.symbol);
      positionSteps = p ? stepsOfText(p.positionAmt, rules.lot) : 0;
      marginType = p?.marginType;
    }
    if (cfg.leverage > maxLeverage) problems.push(`--leverage ${cfg.leverage} is above ${rules.symbol}'s maximum of ${maxLeverage}x`);
    const leverage = Math.min(cfg.leverage, maxLeverage);

    let existingSteps = 0;
    let closeFirstSteps = 0;
    if (positionSteps) {
      const held = `${formatSteps(positionSteps, rules.lot)} ${rules.baseAsset}`;
      if (cfg.existingPosition === "refuse") {
        problems.push(`${rules.symbol} already has a position of ${held}: close it, or pass --existing-position close (closed at market first) or keep (the grid runs on top of it)`);
      } else if (cfg.existingPosition === "keep") {
        existingSteps = positionSteps;
        warnings.push(`keeping the position of ${held}: the grid runs on top of it and its closing orders aren't reduce-only (they count against the cap)`);
      } else {
        closeFirstSteps = positionSteps;
        warnings.push(`the position of ${held} is closed at market (reduce-only) before the grid starts`);
      }
    }
    if (marginType && marginType !== "cross") warnings.push(`${rules.symbol} is ${marginType}: the bot sets it to cross (refused while the symbol has open orders or a position)`);

    const plan = buildPlan(
      { lower, upper, grids: cfg.grids, spacing: cfg.spacing, mode: cfg.mode, qty: cfg.qty, orderUsdt: cfg.orderUsdt, reduceOnlyCloses: cfg.reduceOnlyCloses && existingSteps === 0 },
      rules,
      mark,
    );
    const lowest = plan.levels[0]!.price;
    const highest = plan.levels[plan.levels.length - 1]!.price;
    if (cfg.stopBelow !== undefined && cfg.stopBelow >= lowest) problems.push(`--stop-below ${cfg.stopBelow} must be below the range (${lowest})`);
    if (cfg.stopAbove !== undefined && cfg.stopAbove <= highest) problems.push(`--stop-above ${cfg.stopAbove} must be above the range (${highest})`);
    const fees = profitProblem(plan, makerRate);
    if (fees) problems.push(fees);

    const cap = analyseCap(plan, rules, { leverage, takerRate, existingSteps, equity: account?.equity });
    const lot = rules.lot;
    const planMaxSteps = Math.round(Math.max(cap.maxLong, cap.maxShort) / lot.value);
    const maxPositionSteps = cfg.maxPosition !== undefined ? stepsOf(cfg.maxPosition, lot, "floor") : planMaxSteps + plan.qtySteps;
    if (cfg.maxPosition !== undefined && planMaxSteps > maxPositionSteps) {
      problems.push(`inside its range the grid holds up to ${formatSteps(planMaxSteps, lot)} ${rules.baseAsset}, more than --max-position ${formatSteps(maxPositionSteps, lot)}`);
    }
    const startNeed = Math.max(cap.start.buySide, cap.start.sellSide);
    if (account) {
      const capNow = account.equity * leverage;
      const soft = cfg.force ? warnings : problems;
      const force = cfg.force ? "" : " (--force runs it anyway)";
      if (startNeed > capNow) {
        problems.push(
          `the orders placed at the start would pass the leverage cap: ${startNeed.toFixed(2)} on one side > equity ${account.equity.toFixed(2)} × ${leverage} = ${capNow.toFixed(2)}; ` +
            "orders past it are refused -2027. Lower --qty / --order-usdt or --grids, or raise --leverage",
        );
      } else if (account.equity < cap.requiredEquity) {
        soft.push(
          `inside the range the grid would pass the leverage cap (it needs cross equity ≥ ${cap.requiredEquity.toFixed(2)}, the account has ${account.equity.toFixed(2)}): ` +
            `counter orders there would be refused -2027 and the grid would thin out${force}`,
        );
      } else if (cap.requiredEquity > 0.8 * account.equity) {
        warnings.push(`the grid uses ${((cap.requiredEquity / account.equity) * 100).toFixed(0)}% of what the leverage cap allows at its worst point in the range`);
      }
      if (account.equity <= cap.liquidationEquity) {
        soft.push(`the position could fall to maintenance margin (liquidation) inside the range: equity ${account.equity.toFixed(2)} ≤ ${cap.liquidationEquity.toFixed(2)}${force}`);
      }
    }
    const farthest = Math.max(highest / mark - 1, 1 - lowest / mark);
    if (farthest > 0.25) warnings.push(`levels up to ${(farthest * 100).toFixed(0)}% from the mark: Atlas's collar for resting orders may refuse the farthest (-4016/-4024) until the price comes closer`);
    if (plan.initialPositionSteps !== 0) {
      const q = Math.abs(plan.initialPositionSteps) * lot.value;
      warnings.push(`starts with a market ${plan.initialPositionSteps > 0 ? "buy" : "sell"} of ${formatSteps(Math.abs(plan.initialPositionSteps), lot)} ${rules.baseAsset} (taker fee ≈ ${(q * mark * takerRate).toFixed(4)} ${rules.quoteAsset})`);
    }
    if (plan.qtyNote && cfg.qty !== undefined) warnings.push(plan.qtyNote);
    if (cfg.deadmanSec === 0) warnings.push("--deadman-sec 0: no dead-man switch; if the bot dies its orders stay on the book");
    if (cfg.network === "mainnet") warnings.push(`${cfg.baseUrl} is MAINNET: real funds`);

    const stops = [
      cfg.stopBelow !== undefined ? `stop at ≤ ${cfg.stopBelow}` : "",
      cfg.stopAbove !== undefined ? `stop at ≥ ${cfg.stopAbove}` : "",
      cfg.stopOutOfRange ? "stop when the mark leaves the range" : "",
    ].filter(Boolean);
    const context: PlanContext = {
      title,
      baseUrl: cfg.baseUrl,
      network: cfg.network,
      keysPage: cfg.keysPage,
      clockOffsetMs: api.clockOffsetMs,
      rules,
      plan,
      cap,
      rangeNote,
      leverage,
      maxLeverage,
      makerRate,
      takerRate,
      feesAssumed,
      postOnly: cfg.postOnly,
      maxPositionSteps,
      account,
      positionSteps,
      existingSteps,
      stops:
        (stops.length ? stops.join(", ") : "no stop-loss") +
        `${stops.length ? (cfg.closeOnStop ? " (then close)" : " (position kept)") : ""}; on exit ${cfg.closeOnExit ? "close" : "keep"} the position` +
        (cfg.deadmanSec ? `; dead-man ${cfg.deadmanSec} s` : "; no dead-man"),
      problems,
      warnings,
    };
    this.prepared = { rules, plan, cap, context, makerRate, takerRate, maxPositionSteps, existingSteps, closeFirstSteps, marginType, problems };
    return this.prepared;
  }

  async dryRun(): Promise<number> {
    const p = await this.prepare(`Based grid bot · ${networkLabel(this.cfg.network)} · DRY RUN: nothing is placed`);
    this.log.raw(formatPlan(p.context));
    this.log.raw(p.problems.length ? "\nDry run: the bot would refuse to start (above)." : "\nDry run: the bot would place the orders above. Nothing was sent.");
    return p.problems.length ? 1 : 0;
  }

  /**
   * Live on mainnet: a warning, then MAINNET_COUNTDOWN_S seconds to abort with Ctrl-C before anything is sent (none
   * with --yes). False if a stop was asked for meanwhile.
   */
  private async mainnetCountdown(): Promise<boolean> {
    const bar = "!".repeat(78);
    this.log.raw(`\n${bar}\n  MAINNET: this bot trades REAL MONEY on ${this.cfg.baseUrl}.\n  Orders, fills and losses are real.\n${bar}\n`);
    if (this.cfg.yes) {
      this.log.warn("--yes: starting on mainnet without the countdown");
      return !this.stopRequest;
    }
    for (let s = MAINNET_COUNTDOWN_S; s > 0; s--) {
      if (this.stopRequest) return false;
      this.log.warn(`starting on MAINNET in ${s} s: Ctrl-C to abort`);
      await this.sleep(1000);
    }
    return !this.stopRequest;
  }

  /** Ask the bot to stop (a signal, a stop-loss, a fatal error). The first request wins. */
  requestStop(reason: string, close: boolean, code = 0): void {
    if (this.stopRequest) return;
    this.stopRequest = { reason, close, code };
    this.log.warn(`stopping: ${reason}${close ? " (closing the position)" : ""}`);
    this.resolveStop?.(this.stopRequest);
  }

  async start(): Promise<number> {
    this.startedAt = this.now();
    const p = await this.prepare(`Based grid bot · ${networkLabel(this.cfg.network)} · LIVE (run ${this.run})`);
    this.log.raw(formatPlan(p.context));
    if (p.problems.length) {
      this.log.error("refusing to start (above)");
      return 1;
    }
    if (this.cfg.network === "mainnet" && !(await this.mainnetCountdown())) {
      this.log.warn("aborted: nothing was sent");
      return this.stopRequest?.code ?? 0;
    }
    const engine = new GridEngine({
      plan: p.plan,
      rules: p.rules,
      api: this.api,
      log: this.log,
      prefix: this.cfg.idPrefix,
      run: this.run,
      postOnly: this.cfg.postOnly,
      makerRate: p.makerRate,
      takerRate: p.takerRate,
      maxPositionSteps: p.maxPositionSteps,
      existingSteps: p.existingSteps,
      now: this.now,
      sleep: this.sleep,
      onFatal: (why) => this.requestStop(`the API refused the key or request: ${why}`, false, 1),
    });
    this.engine = engine;
    if (p.context.positionSteps !== undefined) engine.onPosition(p.context.positionSteps);
    try {
      await this.startUp(p, engine);
    } catch (e) {
      this.log.error(`start-up failed: ${describeError(e)}`);
      this.requestStop("start-up failed", false, 1);
    }
    const req = await this.stopped;
    await this.shutdown(req);
    return req.code;
  }

  private async startUp(p: Prepared, engine: GridEngine): Promise<void> {
    const { rules } = p;
    const symbol = rules.symbol;
    const step = async (what: string, fn: () => Promise<void>) => {
      if (this.stopRequest) throw new Error(`stopped before: ${what}`);
      await fn();
    };
    await step("cancelling leftovers", async () => {
      const { cancelled, left } = await this.cancelOwnOrders();
      if (left < 0) throw new Error("couldn't read the open orders to check for leftovers");
      this.log.info(cancelled || left ? `cancelled ${cancelled} leftover order(s) of an earlier run${left ? `; ${left} still open` : ""}` : "no leftover orders of this bot");
      if (left > 0) throw new Error(`${left} of this bot's earlier orders are still open`);
    });
    if (p.closeFirstSteps) {
      await step("closing the existing position", async () => {
        const result = await this.closePosition(true);
        if (!result.startsWith("closed") && result !== "flat") throw new Error(`couldn't close the existing position: ${result}`);
      });
    }
    await step("setting cross margin", async () => {
      if (p.marginType === undefined || p.marginType === "cross") return;
      try {
        await this.api.setMarginType(symbol, "CROSSED");
        this.log.info(`${symbol} margin type set to cross`);
      } catch (e) {
        if (codeOf(e) !== -4046) throw e;
      }
    });
    await step("setting leverage", async () => {
      const r = await this.api.setLeverage(symbol, p.context.leverage);
      this.log.info(`${symbol} leverage ${r.leverage}x`);
    });
    await step("opening the user data stream", async () => {
      const handlers: StreamHandlers = {
        onUserEvent: (e) => this.onUserEvent(e),
        onMark: (price) => this.onMark(price),
        onResync: (why) => {
          this.log.warn(`reconciling: ${why}`);
          void this.reconcileTick();
        },
      };
      this.stream = this.createStream
        ? this.createStream(handlers)
        : new UserStream({ api: this.api, wsBase: this.cfg.wsUrl, symbol, log: this.log, handlers });
      await this.stream.start();
    });
    await step("arming the dead-man switch", async () => {
      if (!this.cfg.deadmanSec) return;
      await this.api.countdownCancelAll(symbol, this.cfg.deadmanSec * 1000);
      this.deadmanArmed = true;
      this.log.info(`dead-man switch armed: ${symbol}'s open orders are cancelled if the bot is silent for ${this.cfg.deadmanSec} s`);
      this.every(Math.max(5, Math.floor(this.cfg.deadmanSec / 3)) * 1000, () => this.renewDeadman());
    });
    await step("opening the position", async () => {
      const opened = await engine.openInitialPosition();
      if (opened) engine.onPosition(p.existingSteps + opened.steps);
    });
    await step("placing the grid", async () => {
      engine.start();
      this.log.info(`placing ${p.plan.orders.length} orders, nearest the mark first`);
    });
    this.every(this.cfg.reconcileSec * 1000, () => this.reconcileTick());
    this.every(this.cfg.statusSec * 1000, async () => this.printStatus());
    this.every(5_000, () => this.markWatchdog());
    this.every(30 * 60_000, async () => {
      await this.api.syncTime().catch((e: unknown) => this.log.warn(`clock resync: ${describeError(e)}`));
    });
  }

  private every(ms: number, fn: () => Promise<void> | void): void {
    let busy = false;
    const t = setInterval(() => {
      if (busy || this.stopRequest) return;
      busy = true;
      Promise.resolve()
        .then(fn)
        .catch((e: unknown) => this.log.warn(describeError(e)))
        .finally(() => (busy = false));
    }, ms);
    this.timers.push(t);
  }

  private onUserEvent(e: Record<string, unknown>): void {
    const engine = this.engine;
    const rules = this.prepared?.rules;
    if (!engine || !rules) return;
    if (e.e === "ORDER_TRADE_UPDATE" && typeof e.o === "object" && e.o !== null) {
      const o = e.o as Record<string, unknown>;
      if (o.s !== rules.symbol) return;
      const u = updateFromEvent(o);
      if (u) engine.onOrderUpdate(u);
      return;
    }
    if (e.e === "ACCOUNT_UPDATE" && typeof e.a === "object" && e.a !== null) {
      const positions = (e.a as { P?: Array<{ s?: string; pa?: string }> }).P ?? [];
      for (const p of positions) {
        if (p.s === rules.symbol && typeof p.pa === "string") {
          engine.onPosition(stepsOfText(p.pa, rules.lot));
          this.checkSafety();
        }
      }
    }
  }

  private onMark(price: number): void {
    this.mark = price;
    this.markAt = this.now();
    this.engine?.onMark(price);
    this.checkSafety();
  }

  private async markWatchdog(): Promise<void> {
    if (this.now() - this.markAt < 10_000 || !this.prepared) return;
    const r = await this.api.premiumIndex(this.prepared.rules.symbol);
    const p = Number(r.markPrice);
    if (p > 0) this.onMark(p);
  }

  private checkSafety(): void {
    const p = this.prepared;
    if (!p || this.stopRequest) return;
    const cfg = this.cfg;
    const m = this.mark;
    if (m !== undefined) {
      if (cfg.stopBelow !== undefined && m <= cfg.stopBelow) return this.requestStop(`stop-loss: the mark ${m} reached ${cfg.stopBelow}`, cfg.closeOnStop, 2);
      if (cfg.stopAbove !== undefined && m >= cfg.stopAbove) return this.requestStop(`stop-loss: the mark ${m} reached ${cfg.stopAbove}`, cfg.closeOnStop, 2);
      const lo = p.plan.levels[0]!.price;
      const hi = p.plan.levels[p.plan.levels.length - 1]!.price;
      if (cfg.stopOutOfRange && (m < lo || m > hi)) return this.requestStop(`the mark ${m} left the range ${lo} – ${hi}`, cfg.closeOnStop, 2);
    }
    const pos = this.engine?.snapshot().positionSteps;
    if (pos !== undefined && Math.abs(pos) > p.maxPositionSteps) {
      this.requestStop(`the position ${formatSteps(pos, p.rules.lot)} passed the maximum of ${formatSteps(p.maxPositionSteps, p.rules.lot)}`, cfg.closeOnStop, 2);
    }
  }

  private async renewDeadman(): Promise<void> {
    try {
      await this.api.countdownCancelAll(this.prepared!.rules.symbol, this.cfg.deadmanSec * 1000);
      this.deadmanFailures = 0;
    } catch (e) {
      this.deadmanFailures++;
      this.log.warn(`dead-man renewal failed (${this.deadmanFailures} in a row): ${describeError(e)}; if it isn't renewed the symbol's orders are cancelled`);
      const code = codeOf(e);
      if (code !== undefined && FATAL.has(code)) this.requestStop(`the dead-man switch can't be renewed: ${describeError(e)}`, false, 1);
    }
  }

  private async reconcileTick(): Promise<void> {
    const engine = this.engine;
    if (!engine || engine.isStopping) return;
    try {
      const r = await engine.reconcile();
      this.log.debug(`reconciled: ${r.open} open, ${r.lookedUp} looked up, ${r.adopted} adopted, ${r.stray} stray`);
      const acct = await this.api.account();
      this.equity = Number(acct.totalCrossWalletBalance) + Number(acct.totalCrossUnPnl);
    } catch (e) {
      this.log.warn(`reconcile: ${describeError(e)}`);
    }
    this.checkSafety();
  }

  private printStatus(): void {
    const p = this.prepared;
    if (!p || !this.engine) return;
    const usage = this.api.usage();
    this.log.info(
      formatStatus({
        rules: p.rules,
        mark: this.mark,
        snapshot: this.engine.snapshot(),
        equity: this.equity,
        weightUsed: usage.weightUsed,
        weightLimit: usage.weightLimit,
        streamUp: this.stream?.isConnected ?? false,
      }),
    );
  }

  /** Cancel every open order with this bot's prefix (any run); how many were cancelled and how many are left. */
  private async cancelOwnOrders(): Promise<{ cancelled: number; left: number }> {
    const p = this.prepared!;
    const symbol = p.rules.symbol;
    const own = (os: ApiOrder[]) => os.filter((o) => isOwnOrder(o.clientOrderId, this.cfg.idPrefix));
    let cancelled = 0;
    for (let round = 0; round < 3; round++) {
      let open: ApiOrder[];
      try {
        open = own(await this.api.openOrders(symbol));
      } catch (e) {
        this.log.warn(`reading open orders: ${describeError(e)}`);
        await this.sleep(1_000);
        continue;
      }
      if (open.length === 0) return { cancelled, left: 0 };
      const ids = open.map((o) => o.clientOrderId);
      for (let i = 0; i < ids.length; i += 10) {
        try {
          const results = await this.api.cancelOrders(symbol, ids.slice(i, i + 10));
          for (const r of results) {
            if (isErrorBody(r)) {
              if (r.code !== -2011 && r.code !== -2013) this.log.warn(`cancel refused: ${r.code} ${r.msg}`);
            } else {
              cancelled++;
              this.engine?.onOrderUpdate(updateFromOrder(r));
            }
          }
        } catch (e) {
          this.log.warn(`cancelling orders: ${describeError(e)}`);
        }
      }
      await this.sleep(500);
    }
    try {
      return { cancelled, left: own(await this.api.openOrders(symbol)).length };
    } catch {
      return { cancelled, left: -1 };
    }
  }

  /**
   * Close the symbol's whole position with reduce-only market orders; what happened, in words. `external`: a position
   * held before the grid started, so its close stays out of the grid's figures.
   */
  private async closePosition(external = false): Promise<string> {
    const p = this.prepared!;
    const { rules } = p;
    const engine = this.engine!;
    let closedAny = false;
    for (let attempt = 0; attempt < 4; attempt++) {
      let steps: number;
      try {
        const risk = await this.api.positionRisk(rules.symbol);
        steps = stepsOfText(risk.find((r) => r.symbol === rules.symbol)?.positionAmt, rules.lot);
      } catch (e) {
        this.log.warn(`reading the position: ${describeError(e)}`);
        await this.sleep(1_000);
        continue;
      }
      engine.onPosition(steps);
      if (steps === 0) return closedAny ? "closed" : "flat";
      const side: Side = steps > 0 ? "SELL" : "BUY";
      const qty = Math.min(Math.abs(steps), rules.marketMaxQtySteps);
      this.log.info(`closing ${formatSteps(steps, rules.lot)} ${rules.baseAsset}: reduce-only market ${side} ${formatSteps(qty, rules.lot)}`);
      try {
        const r = await engine.marketOrder(side, qty, true, { external });
        if (r.executedSteps > 0) closedAny = true;
      } catch (e) {
        this.log.error(`closing the position: ${describeError(e)}`);
        await this.sleep(1_000);
      }
    }
    const left = await this.api.positionRisk(rules.symbol).then(
      (r) => stepsOfText(r.find((x) => x.symbol === rules.symbol)?.positionAmt, rules.lot),
      () => undefined,
    );
    if (left !== undefined) engine.onPosition(left);
    return left === 0 ? "closed" : `NOT closed: ${left === undefined ? "unknown" : formatSteps(left, rules.lot)} ${rules.baseAsset} left`;
  }

  private async shutdown(req: StopRequest): Promise<void> {
    for (const t of this.timers) clearInterval(t);
    this.timers = [];
    const p = this.prepared;
    if (!p) return;
    await this.engine?.stop();
    const first = await this.cancelOwnOrders();
    // Orders whose fate isn't known (sent, answer lost; still being sent) may yet land: settle each before the
    // dead-man switch may go, then sweep the book once more.
    const unknown = this.engine ? await this.engine.settleUnresolved() : 0;
    const sweep = await this.cancelOwnOrders();
    const cancelled = first.cancelled + sweep.cancelled;
    const left = sweep.left;
    let closed = "kept";
    if (req.close) closed = await this.closePosition();
    let deadman = "not armed";
    if (this.deadmanArmed) {
      if (unknown > 0) {
        deadman = `LEFT ARMED: ${unknown} order(s) of unknown fate; it cancels ${p.rules.symbol}'s open orders within ${this.cfg.deadmanSec} s`;
      } else if (left === 0) {
        try {
          await this.api.countdownCancelAll(p.rules.symbol, 0);
          deadman = "disarmed";
        } catch (e) {
          deadman = `disarm failed (${describeError(e)}): it cancels ${p.rules.symbol}'s open orders when it runs out`;
        }
      } else {
        deadman = `LEFT ARMED: it cancels ${p.rules.symbol}'s open orders within ${this.cfg.deadmanSec} s`;
      }
    }
    this.stream?.stop();
    if (!req.close) {
      const pos = await this.api.positionRisk(p.rules.symbol).catch(() => undefined);
      const amt = pos?.find((r) => r.symbol === p.rules.symbol)?.positionAmt;
      if (amt !== undefined) this.engine?.onPosition(stepsOfText(amt, p.rules.lot));
    }
    if (!this.engine) return;
    this.log.raw(
      "\n" +
        formatSummary({
          rules: p.rules,
          reason: req.reason,
          ranForMs: this.now() - this.startedAt,
          snapshot: this.engine.snapshot(),
          closed,
          cancelled,
          left,
          deadman,
        }),
    );
  }
}

/** The network as the plan's title shows it. */
function networkLabel(network: BotConfig["network"]): string {
  return network === "mainnet" ? "MAINNET (real funds)" : network;
}
