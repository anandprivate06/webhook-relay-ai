/**
 * Small outbound HTTP POST client with the SSRF guard built in.
 * Redirects are never followed.
 */
import http from "node:http";
import https from "node:https";
import { assertSafeUrl, guardedLookup, type Resolver } from "./ssrf.js";

export interface PostOptions {
  headers?: Record<string, string>;
  timeoutMs?: number;
  allowPrivateNetwork?: boolean;
  /** Override DNS resolution (tests). */
  resolver?: Resolver;
  /** Max response bytes kept for error messages. */
  maxResponseBytes?: number;
}

export interface PostResult {
  status: number;
  headers: http.IncomingHttpHeaders;
  body: string;
}

/** Error carrying whether a retry might succeed. */
export class DeliveryError extends Error {
  override name = "DeliveryError";
  constructor(
    message: string,
    readonly retryable: boolean,
    readonly status?: number,
    /** Server-requested delay (from Retry-After), in ms. */
    readonly retryAfterMs?: number,
  ) {
    super(message);
  }
}

export function parseRetryAfter(
  value: string | string[] | undefined,
  now = Date.now(),
): number | undefined {
  const v = Array.isArray(value) ? value[0] : value;
  if (!v) return undefined;
  if (/^[0-9]+$/.test(v.trim())) return Number(v.trim()) * 1000;
  const date = Date.parse(v);
  if (!Number.isNaN(date)) return Math.max(0, date - now);
  return undefined;
}

export async function postJson(
  rawUrl: string,
  body: unknown,
  opts: PostOptions = {},
): Promise<PostResult> {
  const payload = Buffer.from(typeof body === "string" ? body : JSON.stringify(body), "utf8");
  return postRaw(rawUrl, payload, {
    ...opts,
    headers: { "content-type": "application/json", ...(opts.headers ?? {}) },
  });
}

export async function postRaw(
  rawUrl: string,
  payload: Buffer,
  opts: PostOptions = {},
): Promise<PostResult> {
  const url = assertSafeUrl(rawUrl, { allowPrivateNetwork: opts.allowPrivateNetwork });
  const mod = url.protocol === "https:" ? https : http;
  const timeoutMs = opts.timeoutMs ?? 10_000;
  const maxBytes = opts.maxResponseBytes ?? 8192;

  return new Promise<PostResult>((resolve, reject) => {
    const req = mod.request(
      url,
      {
        method: "POST",
        headers: {
          "user-agent": "webhook-relay-ai/0.1",
          ...(opts.headers ?? {}),
          "content-length": String(payload.length),
        },
        lookup: guardedLookup({
          allowPrivateNetwork: opts.allowPrivateNetwork,
          ...(opts.resolver ? { resolver: opts.resolver } : {}),
        }),
        timeout: timeoutMs,
      },
      (res) => {
        const chunks: Buffer[] = [];
        let size = 0;
        res.on("data", (c: Buffer) => {
          if (size < maxBytes) chunks.push(c.subarray(0, maxBytes - size));
          size += c.length;
        });
        res.on("end", () =>
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString("utf8"),
          }),
        );
        res.on("error", reject);
      },
    );
    req.on("timeout", () =>
      req.destroy(new DeliveryError(`request timed out after ${timeoutMs}ms`, true)),
    );
    req.on("error", reject);
    req.end(payload);
  });
}

/** Turn a non-2xx response into a DeliveryError with the right retry classification. */
export function checkResponse(res: PostResult, what: string): void {
  if (res.status >= 200 && res.status < 300) return;
  const retryable =
    res.status === 408 || res.status === 425 || res.status === 429 || res.status >= 500;
  const snippet = res.body.slice(0, 200).replace(/\s+/g, " ");
  throw new DeliveryError(
    `${what} responded ${res.status}${snippet ? `: ${snippet}` : ""}`,
    retryable,
    res.status,
    parseRetryAfter(res.headers["retry-after"]),
  );
}
