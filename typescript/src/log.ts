/**
 * A plain line logger with timestamps. Secrets never reach it on purpose; as a safety net, every line is scrubbed of
 * the values registered with `redact` (the API secret, the API key, the listenKey).
 */

export interface Logger {
  info(message: string): void;
  warn(message: string): void;
  error(message: string): void;
  debug(message: string): void;
  /** Print as is (the plan, the summary): no timestamp. */
  raw(message: string): void;
  /** Never print `value` (scrubbed as ***). */
  redact(value: string | undefined): void;
}

export function createLogger(opts: { verbose?: boolean; out?: (line: string) => void; err?: (line: string) => void; now?: () => Date } = {}): Logger {
  const out = opts.out ?? ((l: string) => process.stdout.write(`${l}\n`));
  const err = opts.err ?? ((l: string) => process.stderr.write(`${l}\n`));
  const now = opts.now ?? (() => new Date());
  const secrets = new Set<string>();
  const scrub = (s: string) => {
    let r = s;
    for (const v of secrets) r = r.split(v).join("***");
    return r;
  };
  const line = (level: string, m: string) => `${now().toISOString()} ${level} ${scrub(m)}`;
  return {
    info: (m) => out(line("INFO ", m)),
    warn: (m) => err(line("WARN ", m)),
    error: (m) => err(line("ERROR", m)),
    debug: (m) => {
      if (opts.verbose) out(line("DEBUG", m));
    },
    raw: (m) => out(scrub(m)),
    redact: (v) => {
      // Short values would scrub ordinary text; real keys and secrets are long.
      if (v && v.length >= 16) secrets.add(v);
    },
  };
}

/** A logger that keeps its lines, for tests. */
export function memoryLogger(): Logger & { lines: string[] } {
  const lines: string[] = [];
  const base = createLogger({ out: (l) => lines.push(l), err: (l) => lines.push(l), verbose: true, now: () => new Date(0) });
  return Object.assign(base, { lines });
}
