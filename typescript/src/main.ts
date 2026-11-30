/**
 * Entry point: `npm start -- [options]` (README.md). Exit codes: 0 stopped as asked,
 * 1 refused or failed, 2 stopped by a safety stop (stop-loss, range, max position), 130 forced (second Ctrl-C).
 */

import { readFileSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";
import { GridBot } from "./bot.js";
import { ConfigError, parseConfig, usage } from "./config.js";
import { describeError } from "./errors.js";
import { GridError } from "./grid.js";
import { createLogger } from "./log.js";
import { BasedRest, ed25519Signer, hmacSigner, type Signer } from "./rest.js";

async function main(): Promise<number> {
  // Some package runners pass on the `--` that separates their own options from the script's.
  const argv = process.argv.slice(2);
  if (argv[0] === "--") argv.shift();
  let cfg;
  try {
    cfg = parseConfig(argv, process.env);
  } catch (e) {
    if (e instanceof ConfigError) {
      process.stderr.write(`grid-bot: ${e.message}\nRun with --help for every option.\n`);
      return 1;
    }
    throw e;
  }
  if (cfg.help) {
    process.stdout.write(`${usage()}\n`);
    return 0;
  }
  const log = createLogger({ verbose: cfg.verbose });
  log.redact(cfg.apiSecret);
  log.redact(cfg.apiKey);

  let signer: Signer | undefined;
  if (cfg.apiKey && cfg.ed25519KeyPath) {
    // Relative to where the command was typed, not the package (npm runs scripts from the package's directory).
    const path = isAbsolute(cfg.ed25519KeyPath) ? cfg.ed25519KeyPath : resolve(process.env.INIT_CWD ?? process.cwd(), cfg.ed25519KeyPath);
    try {
      signer = ed25519Signer(readFileSync(path, "utf8"));
    } catch (e) {
      process.stderr.write(`grid-bot: can't use the Ed25519 key at ${path}: ${e instanceof Error ? e.message : String(e)}\n`);
      return 1;
    }
  } else if (cfg.apiKey && cfg.apiSecret) {
    signer = hmacSigner(cfg.apiSecret);
  }
  const api = new BasedRest({ baseUrl: cfg.baseUrl, apiKey: cfg.apiKey, signer, recvWindow: cfg.recvWindow, log });
  if (cfg.apiKey) log.info(`API key ${cfg.apiKey.slice(0, 4)}… (${signer?.kind ?? "no signer"}) on ${cfg.baseUrl} (${cfg.network})`);
  const bot = new GridBot(cfg, { api, log });

  if (cfg.dryRun) return bot.dryRun();

  let signals = 0;
  const onSignal = (name: string) => {
    signals++;
    if (signals === 1) {
      bot.requestStop(name, cfg.closeOnExit, 0);
      return;
    }
    log.error(
      `${name} again: exiting now without cleaning up.` + (cfg.deadmanSec ? ` The dead-man switch cancels ${cfg.symbol}'s open orders within ${cfg.deadmanSec} s.` : " Orders stay on the book."),
    );
    process.exit(130);
  };
  process.on("SIGINT", () => onSignal("SIGINT"));
  process.on("SIGTERM", () => onSignal("SIGTERM"));
  return bot.start();
}

main().then(
  (code) => {
    process.exitCode = code;
    // Open sockets or timers must not keep a finished bot alive.
    setTimeout(() => process.exit(code), 500).unref();
  },
  (e: unknown) => {
    const message = e instanceof GridError ? e.message : describeError(e);
    process.stderr.write(`grid-bot: ${message}\n`);
    process.exitCode = 1;
    setTimeout(() => process.exit(1), 500).unref();
  },
);
