/**
 * HTTP server: route matching, raw-body reading with a size cap, authentication, replay protection,
 * payload parsing and hand-off to the route pipeline.
 */
import { randomUUID } from "node:crypto";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { SeenIdCache } from "./auth/replay.js";
import { credentialHeaders, verifyRequest } from "./auth/signature.js";
import { collectSecrets, isLoopbackHost, type RelayConfig } from "./config.js";
import { createDestination, type Destination, type DestinationDeps } from "./destinations/index.js";
import { getPath, parsePath } from "./expr.js";
import { createProvider, type LlmProvider } from "./llm/providers.js";
import { createLogger, type Logger, Redactor } from "./logger.js";
import { type PipelineResult, RoutePipeline } from "./pipeline.js";

export const VERSION = "0.1.0";

export interface RelayOptions {
  logger?: Logger;
  /** Extra secret values to redact from logs. */
  secrets?: string[];
  /** Override or add LLM providers by name (tests, custom providers). */
  providers?: Record<string, LlmProvider>;
  /** Override destinations by name. */
  destinations?: Record<string, Destination>;
  destinationDeps?: DestinationDeps;
  /** Retry timing hooks (tests). */
  sleep?: (ms: number) => Promise<void>;
  random?: () => number;
  /** Clock in ms (tests). */
  now?: () => number;
  /** Called after every processed event (tests, metrics). */
  onResult?: (result: PipelineResult) => void;
}

export interface Relay {
  readonly server: http.Server;
  listen(): Promise<AddressInfo>;
  /** Wait for in-flight background processing to finish. */
  drain(timeoutMs?: number): Promise<void>;
  close(): Promise<void>;
}

class HttpError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
  ) {
    super(code);
  }
}

interface PreparedRoute {
  pipeline: RoutePipeline;
  seen: SeenIdCache | null;
  idPath: (string | number)[] | null;
  stripHeaders: Set<string>;
  maxBodyBytes: number;
}

function readRawBody(req: http.IncomingMessage, limit: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const declared = req.headers["content-length"];
    if (declared !== undefined && Number(declared) > limit) {
      reject(new HttpError(413, "payload_too_large"));
      return;
    }
    const chunks: Buffer[] = [];
    let size = 0;
    let done = false;
    req.on("data", (chunk: Buffer) => {
      if (done) return;
      size += chunk.length;
      if (size > limit) {
        done = true;
        chunks.length = 0;
        reject(new HttpError(413, "payload_too_large"));
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (!done) {
        done = true;
        resolve(Buffer.concat(chunks));
      }
    });
    req.on("error", (e) => {
      if (!done) {
        done = true;
        reject(e);
      }
    });
  });
}

/** Parse the (already authenticated) body according to its content type. */
export function parsePayload(raw: Buffer, contentType: string | undefined): unknown {
  const ct = (contentType ?? "").split(";")[0]?.trim().toLowerCase() ?? "";
  const text = raw.toString("utf8");
  if (raw.length === 0) return null;
  if (ct === "application/json" || ct.endsWith("+json") || (ct === "" && /^\s*[[{]/.test(text))) {
    try {
      return JSON.parse(text);
    } catch {
      throw new HttpError(400, "invalid_json");
    }
  }
  if (ct === "application/x-www-form-urlencoded") {
    const params = new URLSearchParams(text);
    const out: Record<string, string> = Object.create(null);
    for (const [k, v] of params) out[k] = v;
    // GitHub can send JSON inside a `payload` form field.
    if (typeof out.payload === "string" && /^\s*[[{]/.test(out.payload)) {
      try {
        return JSON.parse(out.payload);
      } catch {
        /* keep form fields */
      }
    }
    return { ...out };
  }
  return { text };
}

function sanitizeHeaders(
  headers: http.IncomingHttpHeaders,
  strip: Set<string>,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(headers)) {
    const key = k.toLowerCase();
    if (strip.has(key) || v === undefined) continue;
    out[key] = Array.isArray(v) ? v.join(", ") : v;
  }
  return out;
}

function send(
  res: http.ServerResponse,
  status: number,
  body: unknown,
  extra: Record<string, string> = {},
): void {
  if (res.headersSent) return;
  const json = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(json),
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
    ...extra,
  });
  res.end(json);
}

export function createRelay(config: RelayConfig, opts: RelayOptions = {}): Relay {
  if (!isLoopbackHost(config.server.host) && !config.server.allowNonLoopbackBind) {
    throw new Error(
      `refusing to bind ${config.server.host}: set server.allowNonLoopbackBind: true to listen on a non-loopback address`,
    );
  }
  const redactor = new Redactor();
  for (const s of [...collectSecrets(config), ...(opts.secrets ?? [])]) redactor.add(s);
  const logger = opts.logger ?? createLogger({ level: config.logging.level, redactor });
  const now = opts.now ?? Date.now;

  const providers: Record<string, LlmProvider> = {};
  for (const [name, p] of Object.entries(config.llm.providers)) providers[name] = createProvider(p);
  Object.assign(providers, opts.providers ?? {});

  const destinations: Record<string, Destination> = {};
  for (const [name, d] of Object.entries(config.destinations)) {
    destinations[name] = createDestination(name, d, opts.destinationDeps ?? {});
  }
  Object.assign(destinations, opts.destinations ?? {});

  const routes = new Map<string, PreparedRoute>();
  for (const route of config.routes) {
    const pipeline = new RoutePipeline(route, {
      config,
      providers,
      destinations,
      logger,
      delivery: {
        redactor,
        deadLetterPath: config.delivery.deadLetterPath,
        ...(opts.sleep ? { sleep: opts.sleep } : {}),
        ...(opts.random ? { random: opts.random } : {}),
      },
    });
    const strip = new Set(credentialHeaders(route.auth));
    if (route.auth.type === "hmac" && route.auth.timestampHeader)
      strip.delete(route.auth.timestampHeader);
    routes.set(route.path, {
      pipeline,
      seen: route.replay
        ? new SeenIdCache(route.replay.ttlSeconds * 1000, route.replay.maxEntries)
        : null,
      idPath: route.replay !== false && route.replay.idPath ? parsePath(route.replay.idPath) : null,
      stripHeaders: strip,
      maxBodyBytes: route.maxBodyBytes ?? config.server.maxBodyBytes,
    });
  }

  const inFlight = new Set<Promise<unknown>>();

  async function handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const url = new URL(req.url ?? "/", "http://relay.invalid");
    const path = url.pathname.length > 1 ? url.pathname.replace(/\/+$/, "") : url.pathname;

    if (path === "/healthz") {
      if (req.method !== "GET" && req.method !== "HEAD")
        throw new HttpError(405, "method_not_allowed");
      send(res, 200, { status: "ok", version: VERSION, inFlight: inFlight.size });
      return;
    }
    const prepared = routes.get(path);
    if (!prepared) throw new HttpError(404, "not_found");
    const route = prepared.pipeline.route;
    if (req.method !== "POST") throw new HttpError(405, "method_not_allowed");
    if (inFlight.size >= config.server.maxInFlight) throw new HttpError(503, "busy");

    // 1. Raw bytes first, capped. 2. Authenticate the raw bytes. 3. Only then parse.
    const raw = await readRawBody(req, prepared.maxBodyBytes);
    const verdict = verifyRequest(route.auth, raw, req.headers, { now: now() });
    if (!verdict.ok) {
      logger.warn("request rejected", { route: route.name, reason: verdict.reason, status: 401 });
      throw new HttpError(401, verdict.reason);
    }
    const payload = parsePayload(raw, req.headers["content-type"]);

    if (prepared.seen && route.replay) {
      const keys: string[] = [];
      if (verdict.signatureDigest) keys.push(`sig:${verdict.signatureDigest}`);
      if (route.replay.idHeader) {
        const h = req.headers[route.replay.idHeader];
        const v = Array.isArray(h) ? h[0] : h;
        if (v) keys.push(`hdr:${v}`);
      }
      if (prepared.idPath) {
        const v = getPath({ payload }, prepared.idPath);
        if (typeof v === "string" || typeof v === "number") keys.push(`path:${v}`);
      }
      const t = now();
      if (keys.some((k) => prepared.seen?.has(k, t))) {
        logger.warn("request rejected", { route: route.name, reason: "replayed", status: 409 });
        throw new HttpError(409, "replayed");
      }
      for (const k of keys) prepared.seen.checkAndAdd(k, t);
    }

    const id = randomUUID();
    const event = {
      id,
      receivedAt: new Date(now()),
      payload,
      headers: sanitizeHeaders(req.headers, prepared.stripHeaders),
    };
    logger.info("event accepted", { eventId: id, route: route.name, bytes: raw.length });

    const job = prepared.pipeline.run(event).then(
      (result) => {
        logger.info("event processed", {
          eventId: id,
          route: route.name,
          status: result.status,
          destinations: result.destinations.map((d) => ({
            name: d.destination,
            ok: d.ok,
            attempts: d.attempts,
          })),
        });
        opts.onResult?.(result);
        return result;
      },
      (err: unknown) => {
        logger.error("pipeline error", {
          eventId: id,
          route: route.name,
          error: (err as Error).message,
        });
        throw err;
      },
    );
    inFlight.add(job);
    void job.finally(() => inFlight.delete(job)).catch(() => {});

    if (config.server.respond === "sync") {
      try {
        const result = await job;
        send(res, 200, result);
      } catch {
        throw new HttpError(500, "pipeline_error");
      }
    } else {
      job.catch(() => {});
      send(res, 202, { id, status: "accepted" });
    }
  }

  const server = http.createServer((req, res) => {
    handle(req, res).catch((err: unknown) => {
      if (err instanceof HttpError) {
        const close: Record<string, string> = err.status === 413 ? { connection: "close" } : {};
        send(res, err.status, { error: err.code }, close);
        if (err.status === 413) res.on("finish", () => req.destroy());
        return;
      }
      logger.error("unhandled request error", { error: (err as Error).message });
      send(res, 500, { error: "internal_error" });
    });
  });
  server.requestTimeout = config.server.requestTimeoutMs;
  server.headersTimeout = Math.min(config.server.requestTimeoutMs, 60_000);

  return {
    server,
    listen() {
      return new Promise((resolve, reject) => {
        server.once("error", reject);
        server.listen(config.server.port, config.server.host, () => {
          server.off("error", reject);
          const addr = server.address() as AddressInfo;
          logger.info("listening", {
            host: addr.address,
            port: addr.port,
            routes: config.routes.length,
          });
          resolve(addr);
        });
      });
    },
    async drain(timeoutMs = 30_000) {
      const deadline = Date.now() + timeoutMs;
      while (inFlight.size > 0 && Date.now() < deadline) {
        await Promise.race([
          Promise.allSettled([...inFlight]),
          new Promise((r) => setTimeout(r, Math.max(0, deadline - Date.now())).unref()),
        ]);
      }
    },
    async close() {
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeIdleConnections?.();
      });
    },
  };
}
