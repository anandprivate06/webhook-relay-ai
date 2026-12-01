/**
 * YAML configuration: types, `${ENV}` interpolation, defaults and validation.
 */
import { readFile } from "node:fs/promises";
import { isIP } from "node:net";
import { parse as parseYaml } from "yaml";
import type { AuthConfig } from "./auth/signature.js";
import { ExprError, parseExpr } from "./expr.js";
import type { LogLevel } from "./logger.js";
import { validateTemplate } from "./template.js";

export interface RetryConfig {
  /** Total attempts including the first one. */
  attempts: number;
  baseDelayMs: number;
  maxDelayMs: number;
}

export interface ServerConfig {
  host: string;
  port: number;
  /** Must be true to bind anything other than a loopback address. */
  allowNonLoopbackBind: boolean;
  maxBodyBytes: number;
  /** `async`: reply 202 after auth and process in the background. `sync`: reply with the result. */
  respond: "async" | "sync";
  /** Reject with 503 when more events than this are being processed. */
  maxInFlight: number;
  requestTimeoutMs: number;
}

export type ProviderConfig =
  | {
      type: "openai";
      /** Any OpenAI-compatible base URL (OpenAI, Azure-compatible proxies, Ollama, vLLM, LM Studio...). */
      baseUrl: string;
      apiKey?: string;
      model: string;
      timeoutMs: number;
      /** Send `response_format: {type: "json_object"}`. Disable for servers that do not support it. */
      jsonMode: boolean;
      maxTokens: number;
      temperature: number;
      headers?: Record<string, string>;
    }
  | {
      type: "anthropic";
      baseUrl: string;
      apiKey: string;
      model: string;
      timeoutMs: number;
      maxTokens: number;
      temperature: number;
      anthropicVersion: string;
    }
  | {
      type: "mock";
      /** Fixed response object (or JSON string) returned by the mock. */
      response?: unknown;
      /** Simulate failure modes. */
      behavior: "ok" | "fail" | "timeout" | "invalid";
      delayMs: number;
      timeoutMs: number;
    };

interface DestinationBase {
  retry?: Partial<RetryConfig>;
  timeoutMs?: number;
}

export type DestinationConfig =
  | (DestinationBase & {
      type: "slack";
      url: string;
      template?: string;
      allowPrivateNetwork?: boolean;
    })
  | (DestinationBase & {
      type: "discord";
      url: string;
      template?: string;
      username?: string;
      allowPrivateNetwork?: boolean;
    })
  | (DestinationBase & {
      type: "http";
      url: string;
      headers?: Record<string, string>;
      /** JSON template for the request body. Defaults to the event envelope. */
      body?: unknown;
      allowPrivateNetwork?: boolean;
    })
  | (DestinationBase & {
      type: "email";
      smtp: { host: string; port: number; secure?: boolean; user?: string; pass?: string };
      from: string;
      to: string | string[];
      subject?: string;
      text?: string;
    })
  | (DestinationBase & { type: "file"; path: string; template?: unknown });

export interface LlmStepConfig {
  provider: string;
  system?: string;
  prompt?: string;
  categories: string[];
  maxInputChars: number;
  attempts: number;
  timeoutMs?: number;
  fallback: { category: string; priority: Priority; summary: string };
}

export type Priority = "low" | "medium" | "high" | "critical";
export const PRIORITIES: Priority[] = ["low", "medium", "high", "critical"];

export interface RouteStepConfig {
  rules: { when: string; to: string[] }[];
  default: string[];
  mode: "all" | "first";
  /** Destinations the LLM may pick from. Empty: the LLM cannot choose destinations. */
  allowLlmChoice: string[];
}

export type StepConfig =
  | { filter: string }
  | { transform: unknown }
  | { llm: LlmStepConfig }
  | { route: RouteStepConfig };

export interface ReplayConfig {
  ttlSeconds: number;
  /** Optional header carrying a delivery id (e.g. x-github-delivery). */
  idHeader?: string;
  /** Optional path inside the payload (covered by the signature), e.g. `payload.id`. */
  idPath?: string;
  maxEntries: number;
}

export interface RouteConfig {
  name: string;
  path: string;
  auth: AuthConfig;
  maxBodyBytes?: number;
  replay: ReplayConfig | false;
  steps: StepConfig[];
}

export interface RelayConfig {
  server: ServerConfig;
  logging: { level: LogLevel };
  llm: { providers: Record<string, ProviderConfig> };
  destinations: Record<string, DestinationConfig>;
  delivery: { retry: RetryConfig; deadLetterPath: string };
  routes: RouteConfig[];
}

export class ConfigError extends Error {
  override name = "ConfigError";
  constructor(readonly problems: string[]) {
    super(`invalid configuration:\n  - ${problems.join("\n  - ")}`);
  }
}

export const DEFAULT_CATEGORIES = [
  "incident",
  "bug",
  "security",
  "deploy",
  "billing",
  "feature",
  "question",
  "info",
  "other",
];

// ---------------------------------------------------------------------------------------------
// Interpolation

/**
 * Replace `${VAR}` and `${VAR:-default}` in every string. `$${` produces a literal `${`.
 * Returns the interpolated tree and the list of substituted values (for log redaction).
 */
export function interpolateEnv(
  value: unknown,
  env: Record<string, string | undefined>,
  problems: string[],
  substituted: { name: string; value: string }[] = [],
  path = "",
): unknown {
  if (typeof value === "string") {
    return value.replace(
      /\$?\$\{([A-Za-z_][A-Za-z0-9_]*)(?::-([^}]*))?\}/g,
      (m, name: string, def?: string) => {
        if (m.startsWith("$$")) return m.slice(1);
        const v = env[name];
        if (v === undefined || v === "") {
          if (def !== undefined) return def;
          problems.push(`${path || "<root>"}: environment variable ${name} is not set`);
          return "";
        }
        substituted.push({ name, value: v });
        return v;
      },
    );
  }
  if (Array.isArray(value)) {
    return value.map((v, i) => interpolateEnv(v, env, problems, substituted, `${path}[${i}]`));
  }
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = interpolateEnv(v, env, problems, substituted, path ? `${path}.${k}` : k);
    }
    return out;
  }
  return value;
}

// ---------------------------------------------------------------------------------------------
// Validation helpers

type Obj = Record<string, unknown>;

function isObj(v: unknown): v is Obj {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

class V {
  constructor(readonly problems: string[]) {}

  obj(v: unknown, path: string): Obj {
    if (v === undefined) return {};
    if (!isObj(v)) {
      this.problems.push(`${path}: expected an object`);
      return {};
    }
    return v;
  }

  str(o: Obj, key: string, path: string, required: true): string;
  str(o: Obj, key: string, path: string, required?: false): string | undefined;
  str(o: Obj, key: string, path: string, required = false): string | undefined {
    const v = o[key];
    if (v === undefined || v === null) {
      if (required) this.problems.push(`${path}.${key}: required`);
      return required ? "" : undefined;
    }
    if (typeof v !== "string") {
      this.problems.push(`${path}.${key}: expected a string`);
      return required ? "" : undefined;
    }
    if (required && v.length === 0) this.problems.push(`${path}.${key}: must not be empty`);
    return v;
  }

  num(
    o: Obj,
    key: string,
    path: string,
    def: number,
    min = 0,
    max = Number.MAX_SAFE_INTEGER,
  ): number {
    const v = o[key];
    if (v === undefined || v === null) return def;
    if (typeof v !== "number" || !Number.isFinite(v) || v < min || v > max) {
      this.problems.push(`${path}.${key}: expected a number between ${min} and ${max}`);
      return def;
    }
    return v;
  }

  bool(o: Obj, key: string, path: string, def: boolean): boolean {
    const v = o[key];
    if (v === undefined || v === null) return def;
    if (typeof v !== "boolean") {
      this.problems.push(`${path}.${key}: expected true or false`);
      return def;
    }
    return v;
  }

  oneOf<T extends string>(o: Obj, key: string, path: string, allowed: readonly T[], def?: T): T {
    const v = o[key];
    if (v === undefined && def !== undefined) return def;
    if (typeof v !== "string" || !allowed.includes(v as T)) {
      this.problems.push(`${path}.${key}: expected one of ${allowed.join(", ")}`);
      return (def ?? allowed[0]) as T;
    }
    return v as T;
  }

  strList(o: Obj, key: string, path: string): string[] {
    const v = o[key];
    if (v === undefined || v === null) return [];
    const arr = typeof v === "string" ? [v] : v;
    if (!Array.isArray(arr) || !arr.every((x) => typeof x === "string")) {
      this.problems.push(`${path}.${key}: expected a string or list of strings`);
      return [];
    }
    return arr as string[];
  }

  strMap(o: Obj, key: string, path: string): Record<string, string> | undefined {
    const v = o[key];
    if (v === undefined) return undefined;
    if (!isObj(v) || !Object.values(v).every((x) => typeof x === "string")) {
      this.problems.push(`${path}.${key}: expected a map of strings`);
      return undefined;
    }
    return v as Record<string, string>;
  }

  expr(src: string, path: string): void {
    try {
      parseExpr(src);
    } catch (e) {
      this.problems.push(`${path}: ${(e as Error).message}`);
    }
  }

  template(t: unknown, path: string): void {
    try {
      validateTemplate(t);
    } catch (e) {
      if (e instanceof ExprError) this.problems.push(`${path}: ${e.message}`);
      else throw e;
    }
  }
}

export function isLoopbackHost(host: string): boolean {
  if (host === "localhost") return true;
  const bare = host.startsWith("[") ? host.slice(1, -1) : host;
  if (isIP(bare) === 4) return bare.startsWith("127.");
  if (isIP(bare) === 6) return bare === "::1";
  return false;
}

// ---------------------------------------------------------------------------------------------
// Normalisation

function parseRetry(v: V, raw: unknown, path: string, base?: RetryConfig): RetryConfig {
  const o = v.obj(raw, path);
  return {
    attempts: v.num(o, "attempts", path, base?.attempts ?? 5, 1, 50),
    baseDelayMs: v.num(o, "baseDelayMs", path, base?.baseDelayMs ?? 500, 0, 3_600_000),
    maxDelayMs: v.num(o, "maxDelayMs", path, base?.maxDelayMs ?? 30_000, 0, 3_600_000),
  };
}

function parseAuth(v: V, raw: unknown, path: string): AuthConfig {
  if (raw === undefined) {
    v.problems.push(
      `${path}: required (use \`type: none\` to accept unauthenticated requests explicitly)`,
    );
    return { type: "none" };
  }
  const o = v.obj(raw, path);
  const type = v.oneOf(o, "type", path, ["none", "shared-secret", "hmac"] as const);
  const secretList = (): string[] => {
    const s = v.strList(o, "secret", path);
    if (s.length === 0 || s.some((x) => x.length === 0))
      v.problems.push(`${path}.secret: required and non-empty`);
    else if (s.some((x) => x.length < 16))
      v.problems.push(`${path}.secret: use at least 16 characters`);
    return s;
  };
  if (type === "none") return { type };
  if (type === "shared-secret") {
    const prefix = v.str(o, "prefix", path);
    return {
      type,
      header: v.str(o, "header", path, true).toLowerCase(),
      secret: secretList(),
      ...(prefix !== undefined ? { prefix } : {}),
    };
  }
  const preset = v.oneOf(o, "preset", path, ["github", "stripe", "generic"] as const);
  const out: AuthConfig = { type: "hmac", preset, secret: secretList() };
  if (o.toleranceSeconds !== undefined)
    out.toleranceSeconds = v.num(o, "toleranceSeconds", path, 300, 1, 86_400);
  if (preset === "generic") {
    out.header = (v.str(o, "header", path) ?? "x-signature").toLowerCase();
    out.algorithm = v.oneOf(o, "algorithm", path, ["sha256", "sha1", "sha512"] as const, "sha256");
    out.encoding = v.oneOf(o, "encoding", path, ["hex", "base64"] as const, "hex");
    const th = v.str(o, "timestampHeader", path);
    if (th) out.timestampHeader = th.toLowerCase();
  }
  return out;
}

function parseProvider(v: V, raw: unknown, path: string): ProviderConfig {
  const o = v.obj(raw, path);
  const type = v.oneOf(o, "type", path, ["openai", "anthropic", "mock"] as const);
  const timeoutMs = v.num(o, "timeoutMs", path, 20_000, 1, 600_000);
  if (type === "mock") {
    return {
      type,
      response: o.response,
      behavior: v.oneOf(o, "behavior", path, ["ok", "fail", "timeout", "invalid"] as const, "ok"),
      delayMs: v.num(o, "delayMs", path, 0, 0, 600_000),
      timeoutMs,
    };
  }
  const maxTokens = v.num(o, "maxTokens", path, 400, 1, 100_000);
  const temperature = v.num(o, "temperature", path, 0, 0, 2);
  if (type === "openai") {
    const apiKey = v.str(o, "apiKey", path);
    const headers = v.strMap(o, "headers", path);
    return {
      type,
      baseUrl: (v.str(o, "baseUrl", path) ?? "https://api.openai.com/v1").replace(/\/+$/, ""),
      ...(apiKey ? { apiKey } : {}),
      model: v.str(o, "model", path, true),
      timeoutMs,
      jsonMode: v.bool(o, "jsonMode", path, true),
      maxTokens,
      temperature,
      ...(headers ? { headers } : {}),
    };
  }
  return {
    type,
    baseUrl: (v.str(o, "baseUrl", path) ?? "https://api.anthropic.com").replace(/\/+$/, ""),
    apiKey: v.str(o, "apiKey", path, true),
    model: v.str(o, "model", path, true),
    timeoutMs,
    maxTokens,
    temperature,
    anthropicVersion: v.str(o, "anthropicVersion", path) ?? "2023-06-01",
  };
}

function parseDestination(v: V, raw: unknown, path: string): DestinationConfig {
  const o = v.obj(raw, path);
  const type = v.oneOf(o, "type", path, ["slack", "discord", "http", "email", "file"] as const);
  const base: DestinationBase = {};
  if (o.retry !== undefined) base.retry = v.obj(o.retry, `${path}.retry`) as Partial<RetryConfig>;
  if (o.timeoutMs !== undefined) base.timeoutMs = v.num(o, "timeoutMs", path, 10_000, 1, 600_000);
  const allowPrivateNetwork = v.bool(o, "allowPrivateNetwork", path, false);
  const template = v.str(o, "template", path);
  if (template !== undefined) v.template(template, `${path}.template`);
  switch (type) {
    case "slack":
    case "discord": {
      const url = v.str(o, "url", path, true);
      if (url && !/^https?:\/\//.test(url)) v.problems.push(`${path}.url: must be an http(s) URL`);
      const username = type === "discord" ? v.str(o, "username", path) : undefined;
      return {
        ...base,
        type,
        url,
        allowPrivateNetwork,
        ...(template !== undefined ? { template } : {}),
        ...(username !== undefined ? { username } : {}),
      } as DestinationConfig;
    }
    case "http": {
      const url = v.str(o, "url", path, true);
      if (url && !/^https?:\/\//.test(url)) v.problems.push(`${path}.url: must be an http(s) URL`);
      const headers = v.strMap(o, "headers", path);
      if (o.body !== undefined) v.template(o.body, `${path}.body`);
      return {
        ...base,
        type,
        url,
        allowPrivateNetwork,
        ...(headers ? { headers } : {}),
        ...(o.body !== undefined ? { body: o.body } : {}),
      };
    }
    case "email": {
      const smtpO = v.obj(o.smtp, `${path}.smtp`);
      const user = v.str(smtpO, "user", `${path}.smtp`);
      const pass = v.str(smtpO, "pass", `${path}.smtp`);
      const subject = v.str(o, "subject", path);
      const text = v.str(o, "text", path);
      if (subject) v.template(subject, `${path}.subject`);
      if (text) v.template(text, `${path}.text`);
      const to = v.strList(o, "to", path);
      if (to.length === 0) v.problems.push(`${path}.to: required`);
      return {
        ...base,
        type,
        smtp: {
          host: v.str(smtpO, "host", `${path}.smtp`, true),
          port: v.num(smtpO, "port", `${path}.smtp`, 587, 1, 65_535),
          secure: v.bool(smtpO, "secure", `${path}.smtp`, false),
          ...(user !== undefined ? { user } : {}),
          ...(pass !== undefined ? { pass } : {}),
        },
        from: v.str(o, "from", path, true),
        to,
        ...(subject !== undefined ? { subject } : {}),
        ...(text !== undefined ? { text } : {}),
      };
    }
    case "file": {
      if (o.template !== undefined && typeof o.template !== "string")
        v.template(o.template, `${path}.template`);
      return {
        ...base,
        type,
        path: v.str(o, "path", path, true),
        ...(o.template !== undefined ? { template: o.template } : {}),
      };
    }
  }
}

function parseStep(
  v: V,
  raw: unknown,
  path: string,
  cfg: {
    providers: Record<string, ProviderConfig>;
    destinations: Record<string, DestinationConfig>;
  },
): StepConfig | null {
  const o = v.obj(raw, path);
  const keys = Object.keys(o);
  if (keys.length !== 1) {
    v.problems.push(`${path}: each step must have exactly one of filter, transform, llm, route`);
    return null;
  }
  const kind = keys[0] as string;
  const checkDest = (names: string[], p: string) => {
    for (const n of names)
      if (!cfg.destinations[n]) v.problems.push(`${p}: unknown destination '${n}'`);
  };
  switch (kind) {
    case "filter": {
      const src = v.str(o, "filter", path, true);
      v.expr(src, `${path}.filter`);
      return { filter: src };
    }
    case "transform":
      v.template(o.transform, `${path}.transform`);
      return { transform: o.transform };
    case "llm": {
      const p = `${path}.llm`;
      const l = v.obj(o.llm, p);
      const provider = v.str(l, "provider", p) ?? "default";
      if (!cfg.providers[provider])
        v.problems.push(`${p}.provider: unknown provider '${provider}'`);
      const categories =
        l.categories === undefined ? DEFAULT_CATEGORIES : v.strList(l, "categories", p);
      if (categories.length === 0) v.problems.push(`${p}.categories: must not be empty`);
      const fb = v.obj(l.fallback, `${p}.fallback`);
      const fallbackCategory =
        v.str(fb, "category", `${p}.fallback`) ??
        (categories.includes("other") ? "other" : (categories[0] ?? "other"));
      if (!categories.includes(fallbackCategory)) {
        v.problems.push(`${p}.fallback.category: '${fallbackCategory}' is not in categories`);
      }
      const summary =
        v.str(fb, "summary", `${p}.fallback`) ?? "Automatic classification unavailable";
      v.template(summary, `${p}.fallback.summary`);
      const prompt = v.str(l, "prompt", p);
      const system = v.str(l, "system", p);
      if (prompt) v.template(prompt, `${p}.prompt`);
      if (system) v.template(system, `${p}.system`);
      const timeoutMs =
        l.timeoutMs !== undefined ? v.num(l, "timeoutMs", p, 20_000, 1, 600_000) : undefined;
      return {
        llm: {
          provider,
          ...(prompt !== undefined ? { prompt } : {}),
          ...(system !== undefined ? { system } : {}),
          categories,
          maxInputChars: v.num(l, "maxInputChars", p, 12_000, 100, 1_000_000),
          attempts: v.num(l, "attempts", p, 1, 1, 5),
          ...(timeoutMs !== undefined ? { timeoutMs } : {}),
          fallback: {
            category: fallbackCategory,
            priority: v.oneOf(fb, "priority", `${p}.fallback`, PRIORITIES, "medium"),
            summary,
          },
        },
      };
    }
    case "route": {
      const p = `${path}.route`;
      const r = v.obj(o.route, p);
      const rules: { when: string; to: string[] }[] = [];
      const rawRules = r.rules ?? [];
      if (!Array.isArray(rawRules)) v.problems.push(`${p}.rules: expected a list`);
      else
        rawRules.forEach((rr, i) => {
          const rp = `${p}.rules[${i}]`;
          const ro = v.obj(rr, rp);
          const when = v.str(ro, "when", rp, true);
          v.expr(when, `${rp}.when`);
          const to = v.strList(ro, "to", rp);
          checkDest(to, `${rp}.to`);
          rules.push({ when, to });
        });
      const def = v.strList(r, "default", p);
      checkDest(def, `${p}.default`);
      const allow = v.strList(r, "allowLlmChoice", p);
      checkDest(allow, `${p}.allowLlmChoice`);
      return {
        route: {
          rules,
          default: def,
          mode: v.oneOf(r, "mode", p, ["all", "first"] as const, "all"),
          allowLlmChoice: allow,
        },
      };
    }
    default:
      v.problems.push(`${path}: unknown step type '${kind}'`);
      return null;
  }
}

/**
 * Validate an already-interpolated config object and fill in defaults.
 * Throws ConfigError listing every problem found.
 */
export function normalizeConfig(raw: unknown): RelayConfig {
  const problems: string[] = [];
  const v = new V(problems);
  const root = v.obj(raw, "<root>");

  const s = v.obj(root.server, "server");
  const server: ServerConfig = {
    host: v.str(s, "host", "server") ?? "127.0.0.1",
    port: v.num(s, "port", "server", 8787, 0, 65_535),
    allowNonLoopbackBind: v.bool(s, "allowNonLoopbackBind", "server", false),
    maxBodyBytes: v.num(s, "maxBodyBytes", "server", 1_048_576, 1, 50 * 1_048_576),
    respond: v.oneOf(s, "respond", "server", ["async", "sync"] as const, "async"),
    maxInFlight: v.num(s, "maxInFlight", "server", 100, 1, 100_000),
    requestTimeoutMs: v.num(s, "requestTimeoutMs", "server", 30_000, 1_000, 600_000),
  };
  if (!isLoopbackHost(server.host) && !server.allowNonLoopbackBind) {
    problems.push(
      `server.host: '${server.host}' is not a loopback address; set server.allowNonLoopbackBind: true to expose the relay on the network`,
    );
  }

  const logO = v.obj(root.logging, "logging");
  const logging = {
    level: v.oneOf(logO, "level", "logging", ["debug", "info", "warn", "error"] as const, "info"),
  };

  const llmO = v.obj(root.llm, "llm");
  const provO = v.obj(llmO.providers, "llm.providers");
  const providers: Record<string, ProviderConfig> = {};
  for (const [name, p] of Object.entries(provO))
    providers[name] = parseProvider(v, p, `llm.providers.${name}`);

  const destO = v.obj(root.destinations, "destinations");
  const destinations: Record<string, DestinationConfig> = {};
  for (const [name, d] of Object.entries(destO)) {
    if (!/^[A-Za-z0-9_.-]+$/.test(name))
      problems.push(`destinations.${name}: names may only use letters, digits, _ . -`);
    destinations[name] = parseDestination(v, d, `destinations.${name}`);
  }

  const delO = v.obj(root.delivery, "delivery");
  const retry = parseRetry(v, delO.retry, "delivery.retry");
  const delivery = {
    retry,
    deadLetterPath: v.str(delO, "deadLetterPath", "delivery") ?? "./data/dead-letter.jsonl",
  };
  for (const [name, d] of Object.entries(destinations)) {
    if (d.retry) d.retry = parseRetry(v, d.retry, `destinations.${name}.retry`, retry);
  }

  const routes: RouteConfig[] = [];
  if (!Array.isArray(root.routes) || root.routes.length === 0) {
    problems.push("routes: at least one route is required");
  } else {
    const names = new Set<string>();
    const paths = new Set<string>();
    root.routes.forEach((rr, i) => {
      const p = `routes[${i}]`;
      const r = v.obj(rr, p);
      const name = v.str(r, "name", p, true);
      const routePath = v.str(r, "path", p, true);
      if (routePath && !/^\/[A-Za-z0-9._~\-/]*$/.test(routePath)) {
        problems.push(`${p}.path: must start with / and contain only URL-safe characters`);
      }
      if (routePath === "/healthz") problems.push(`${p}.path: /healthz is reserved`);
      if (names.has(name)) problems.push(`${p}.name: duplicate route name '${name}'`);
      if (paths.has(routePath)) problems.push(`${p}.path: duplicate path '${routePath}'`);
      names.add(name);
      paths.add(routePath);

      let replay: ReplayConfig | false = {
        ttlSeconds: 86_400,
        maxEntries: 100_000,
      };
      if (r.replay === false) replay = false;
      else if (r.replay !== undefined) {
        const ro = v.obj(r.replay, `${p}.replay`);
        const idHeader = v.str(ro, "idHeader", `${p}.replay`);
        const idPath = v.str(ro, "idPath", `${p}.replay`);
        if (idPath) v.expr(idPath, `${p}.replay.idPath`);
        replay = {
          ttlSeconds: v.num(ro, "ttlSeconds", `${p}.replay`, 86_400, 1, 30 * 86_400),
          maxEntries: v.num(ro, "maxEntries", `${p}.replay`, 100_000, 1, 10_000_000),
          ...(idHeader ? { idHeader: idHeader.toLowerCase() } : {}),
          ...(idPath ? { idPath } : {}),
        };
      }

      const steps: StepConfig[] = [];
      const rawSteps = r.steps ?? [];
      if (!Array.isArray(rawSteps)) problems.push(`${p}.steps: expected a list`);
      else
        rawSteps.forEach((st, j) => {
          const parsed = parseStep(v, st, `${p}.steps[${j}]`, { providers, destinations });
          if (parsed) steps.push(parsed);
        });
      // Shorthand: `destinations: [a, b]` appends a route step with those defaults.
      if (r.destinations !== undefined) {
        const d = v.strList(r, "destinations", p);
        for (const n of d)
          if (!destinations[n]) problems.push(`${p}.destinations: unknown destination '${n}'`);
        steps.push({ route: { rules: [], default: d, mode: "all", allowLlmChoice: [] } });
      }
      if (!steps.some((st) => "route" in st)) {
        problems.push(
          `${p}: needs a route step or a destinations list, otherwise events go nowhere`,
        );
      }
      const maxBodyBytes =
        r.maxBodyBytes !== undefined
          ? v.num(r, "maxBodyBytes", p, server.maxBodyBytes, 1, 50 * 1_048_576)
          : undefined;
      routes.push({
        name,
        path: routePath,
        auth: parseAuth(v, r.auth, `${p}.auth`),
        ...(maxBodyBytes !== undefined ? { maxBodyBytes } : {}),
        replay,
        steps,
      });
    });
  }

  if (problems.length > 0) throw new ConfigError(problems);
  return { server, logging, llm: { providers }, destinations, delivery, routes };
}

export interface LoadedConfig {
  config: RelayConfig;
  /** Values that must never appear in logs. */
  secrets: string[];
}

const SECRET_ENV_NAME = /(SECRET|TOKEN|KEY|PASS|WEBHOOK|URL|DSN|CREDENTIAL)/i;

/** Collect every value in the config that should be treated as a secret. */
export function collectSecrets(config: RelayConfig): string[] {
  const out: string[] = [];
  for (const r of config.routes) {
    if (r.auth.type !== "none")
      out.push(...(Array.isArray(r.auth.secret) ? r.auth.secret : [r.auth.secret]));
  }
  for (const p of Object.values(config.llm.providers)) {
    if (p.type !== "mock" && p.apiKey) out.push(p.apiKey);
    if (p.type === "openai" && p.headers) out.push(...Object.values(p.headers));
  }
  for (const d of Object.values(config.destinations)) {
    if (d.type === "slack" || d.type === "discord") {
      out.push(d.url);
      // The path of a chat webhook URL is the credential; redact it on its own too.
      try {
        out.push(new URL(d.url).pathname);
      } catch {
        /* validated elsewhere */
      }
    }
    if (d.type === "http" && d.headers) out.push(...Object.values(d.headers));
    if (d.type === "email" && d.smtp.pass) out.push(d.smtp.pass);
  }
  return out.filter((s) => typeof s === "string" && s.length >= 6);
}

export function loadConfigFromString(
  yamlText: string,
  env: Record<string, string | undefined> = process.env,
): LoadedConfig {
  let parsed: unknown;
  try {
    parsed = parseYaml(yamlText, { maxAliasCount: 50 });
  } catch (e) {
    throw new ConfigError([`YAML parse error: ${(e as Error).message}`]);
  }
  const problems: string[] = [];
  const substituted: { name: string; value: string }[] = [];
  const interpolated = interpolateEnv(parsed, env, problems, substituted);
  if (problems.length > 0) throw new ConfigError(problems);
  const config = normalizeConfig(interpolated);
  const secrets = collectSecrets(config);
  for (const s of substituted)
    if (SECRET_ENV_NAME.test(s.name) && s.value.length >= 6) secrets.push(s.value);
  return { config, secrets };
}

export async function loadConfigFile(
  path: string,
  env: Record<string, string | undefined> = process.env,
): Promise<LoadedConfig> {
  const text = await readFile(path, "utf8");
  return loadConfigFromString(text, env);
}
