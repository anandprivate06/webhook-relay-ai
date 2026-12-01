/**
 * Structured JSON logger with secret redaction.
 *
 * Two layers of redaction run on every log record:
 * 1. Keys whose name looks sensitive (secret, token, signature, authorization, ...) have their
 *    value replaced with "[REDACTED]".
 * 2. Every registered secret value (HMAC secrets, API keys, Slack/Discord webhook URLs, header
 *    values from config) is replaced wherever it appears inside any string.
 */

export type LogLevel = "debug" | "info" | "warn" | "error";

const LEVELS: Record<LogLevel, number> = { debug: 10, info: 20, warn: 30, error: 40 };

export const REDACTED = "[REDACTED]";

const SENSITIVE_KEY =
  /(secret|token|password|passwd|api[-_]?key|authorization|signature|cookie|x-hub-signature|stripe-signature|webhook[-_]?url|^pass$|^key$)/i;

export interface Logger {
  debug(msg: string, fields?: Record<string, unknown>): void;
  info(msg: string, fields?: Record<string, unknown>): void;
  warn(msg: string, fields?: Record<string, unknown>): void;
  error(msg: string, fields?: Record<string, unknown>): void;
}

export class Redactor {
  private readonly secrets = new Set<string>();

  /** Register a secret value. Very short values are ignored to avoid shredding normal text. */
  add(value: string | undefined | null): void {
    if (typeof value !== "string") return;
    const v = value.trim();
    if (v.length >= 6) this.secrets.add(v);
  }

  redactString(input: string): string {
    let out = input;
    for (const s of this.secrets) {
      if (out.includes(s)) out = out.split(s).join(REDACTED);
    }
    return out;
  }

  redact(value: unknown, depth = 0): unknown {
    if (depth > 12) return "[Truncated]";
    if (typeof value === "string") return this.redactString(value);
    if (value instanceof Error) {
      return { name: value.name, message: this.redactString(value.message) };
    }
    if (Array.isArray(value)) return value.map((v) => this.redact(v, depth + 1));
    if (value && typeof value === "object") {
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(value)) {
        out[k] = SENSITIVE_KEY.test(k) ? REDACTED : this.redact(v, depth + 1);
      }
      return out;
    }
    return value;
  }
}

export interface JsonLoggerOptions {
  level?: LogLevel;
  redactor?: Redactor;
  /** Where each JSON line goes. Defaults to process.stderr. */
  write?: (line: string) => void;
}

export function createLogger(opts: JsonLoggerOptions = {}): Logger {
  const min = LEVELS[opts.level ?? "info"];
  const redactor = opts.redactor ?? new Redactor();
  const write = opts.write ?? ((line: string) => process.stderr.write(`${line}\n`));
  const log = (level: LogLevel, msg: string, fields?: Record<string, unknown>) => {
    if (LEVELS[level] < min) return;
    const record = {
      time: new Date().toISOString(),
      level,
      msg: redactor.redactString(msg),
      ...(fields ? (redactor.redact(fields) as Record<string, unknown>) : {}),
    };
    write(JSON.stringify(record));
  };
  return {
    debug: (m, f) => log("debug", m, f),
    info: (m, f) => log("info", m, f),
    warn: (m, f) => log("warn", m, f),
    error: (m, f) => log("error", m, f),
  };
}

export const silentLogger: Logger = {
  debug() {},
  info() {},
  warn() {},
  error() {},
};
