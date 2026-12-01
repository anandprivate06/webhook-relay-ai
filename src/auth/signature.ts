/**
 * Webhook authentication: shared secrets and HMAC signatures (GitHub, Stripe, generic).
 *
 * All comparisons are constant-time (`crypto.timingSafeEqual`). Signatures are computed over the
 * raw request bytes, before any parsing.
 */
import { createHash, createHmac, timingSafeEqual } from "node:crypto";

export type HmacAlgorithm = "sha256" | "sha1" | "sha512";

export type AuthConfig =
  | { type: "none" }
  | {
      type: "shared-secret";
      /** Header carrying the secret, e.g. `x-webhook-token` or `authorization`. */
      header: string;
      /** One secret, or several to allow rotation. */
      secret: string | string[];
      /** Optional prefix stripped from the header value, e.g. `Bearer `. */
      prefix?: string;
    }
  | {
      type: "hmac";
      preset: "github" | "stripe" | "generic";
      secret: string | string[];
      /** Generic only: header name (default `x-signature`). */
      header?: string;
      /** Generic only (default sha256). */
      algorithm?: HmacAlgorithm;
      /** Generic only (default hex). */
      encoding?: "hex" | "base64";
      /** Generic only: header carrying a unix timestamp. When set, the signed payload is `${ts}.${body}`. */
      timestampHeader?: string;
      /** Max age (and max clock skew into the future) in seconds. Stripe and generic+timestamp. Default 300. */
      toleranceSeconds?: number;
    };

export type VerifyFailure =
  | "missing_signature"
  | "malformed_signature"
  | "invalid_signature"
  | "stale_timestamp";

export type VerifyResult =
  | {
      ok: true;
      /** Signed timestamp (unix seconds) when the scheme has one. */
      timestamp?: number;
      /** Canonical replay-cache key: sha256 of the recomputed HMAC (+ timestamp). Never the raw header. */
      signatureDigest?: string;
    }
  | { ok: false; reason: VerifyFailure };

export type Headers = Record<string, string | string[] | undefined>;

export const DEFAULT_TOLERANCE_SECONDS = 300;

function header(headers: Headers, name: string): string | undefined {
  const v = headers[name.toLowerCase()];
  if (Array.isArray(v)) return v[0];
  return v;
}

function secrets(s: string | string[]): string[] {
  return (Array.isArray(s) ? s : [s]).filter((x) => typeof x === "string" && x.length > 0);
}

/**
 * Replay-cache key derived from the *verified, recomputed* HMAC (and signed timestamp), never from
 * the header text. Every encoding of a valid signature (upper/lower-case hex, whitespace, reordered
 * or duplicated Stripe entries, extra schemes) maps to the same key, so none can bypass the cache.
 */
function replayKey(scheme: string, expected: Buffer, ts?: number): string {
  return createHash("sha256")
    .update(`${scheme}:${ts ?? ""}:${expected.toString("hex")}`)
    .digest("hex");
}

/** Constant-time equality for two byte buffers of possibly different length. */
export function safeEqual(a: Buffer, b: Buffer): boolean {
  if (a.length !== b.length) {
    // Still do a comparison so timing does not depend on where the mismatch is.
    timingSafeEqual(a, a);
    return false;
  }
  return timingSafeEqual(a, b);
}

/** Constant-time string comparison that does not leak length (both sides hashed first). */
export function safeEqualString(a: string, b: string): boolean {
  const ha = createHash("sha256").update(a).digest();
  const hb = createHash("sha256").update(b).digest();
  return timingSafeEqual(ha, hb) && a.length === b.length;
}

export function hmac(algorithm: HmacAlgorithm, secret: string, data: Buffer | string): Buffer {
  return createHmac(algorithm, secret).update(data).digest();
}

function decodeSig(value: string, encoding: "hex" | "base64"): Buffer | null {
  const v = value.trim();
  if (encoding === "hex") {
    if (!/^[0-9a-fA-F]+$/.test(v) || v.length % 2 !== 0) return null;
    return Buffer.from(v, "hex");
  }
  if (!/^[A-Za-z0-9+/_-]+={0,2}$/.test(v)) return null;
  return Buffer.from(v, "base64");
}

function parseTimestamp(raw: string | undefined): number | null {
  if (!raw || !/^[0-9]{1,16}$/.test(raw.trim())) return null;
  let n = Number(raw.trim());
  if (n > 1e12) n = Math.floor(n / 1000); // milliseconds -> seconds
  return n;
}

function withinTolerance(ts: number, nowSeconds: number, tolerance: number): boolean {
  return Math.abs(nowSeconds - ts) <= tolerance;
}

function concat(ts: string, body: Buffer): Buffer {
  return Buffer.concat([Buffer.from(`${ts}.`, "utf8"), body]);
}

export interface VerifyOptions {
  /** Current time in ms (injectable for tests). */
  now?: number;
}

export function verifyRequest(
  auth: AuthConfig,
  rawBody: Buffer,
  headers: Headers,
  opts: VerifyOptions = {},
): VerifyResult {
  const nowSeconds = Math.floor((opts.now ?? Date.now()) / 1000);

  if (auth.type === "none") return { ok: true };

  if (auth.type === "shared-secret") {
    let presented = header(headers, auth.header);
    if (presented === undefined || presented === "")
      return { ok: false, reason: "missing_signature" };
    if (auth.prefix) {
      if (!presented.startsWith(auth.prefix)) return { ok: false, reason: "malformed_signature" };
      presented = presented.slice(auth.prefix.length);
    }
    let match = false;
    for (const s of secrets(auth.secret)) {
      // Do not short-circuit: compare against every configured secret.
      if (safeEqualString(presented, s)) match = true;
    }
    // No signatureDigest: a shared secret is identical on every request, so it cannot be a replay key.
    return match ? { ok: true } : { ok: false, reason: "invalid_signature" };
  }

  const keys = secrets(auth.secret);
  if (keys.length === 0) return { ok: false, reason: "invalid_signature" };
  const tolerance = auth.toleranceSeconds ?? DEFAULT_TOLERANCE_SECONDS;

  if (auth.preset === "github") {
    const raw = header(headers, "x-hub-signature-256")?.trim();
    if (!raw) return { ok: false, reason: "missing_signature" };
    if (!raw.toLowerCase().startsWith("sha256="))
      return { ok: false, reason: "malformed_signature" };
    const sig = decodeSig(raw.slice("sha256=".length), "hex");
    if (!sig) return { ok: false, reason: "malformed_signature" };
    let matched: Buffer | null = null;
    for (const k of keys) {
      const expected = hmac("sha256", k, rawBody);
      if (safeEqual(expected, sig)) matched = expected;
    }
    return matched
      ? { ok: true, signatureDigest: replayKey("github", matched) }
      : { ok: false, reason: "invalid_signature" };
  }

  if (auth.preset === "stripe") {
    const raw = header(headers, "stripe-signature");
    if (!raw) return { ok: false, reason: "missing_signature" };
    let t: string | undefined;
    const v1: string[] = [];
    for (const part of raw.split(",")) {
      const idx = part.indexOf("=");
      if (idx === -1) continue;
      const k = part.slice(0, idx).trim();
      const v = part.slice(idx + 1).trim();
      if (k === "t") t = v;
      else if (k === "v1") v1.push(v);
    }
    const ts = parseTimestamp(t);
    if (ts === null || t === undefined || v1.length === 0)
      return { ok: false, reason: "malformed_signature" };
    const payload = concat(t, rawBody);
    let matched: Buffer | null = null;
    for (const k of keys) {
      const expected = hmac("sha256", k, payload);
      for (const candidate of v1) {
        const sig = decodeSig(candidate, "hex");
        if (sig && safeEqual(expected, sig)) matched = expected;
      }
    }
    if (!matched) return { ok: false, reason: "invalid_signature" };
    // Check freshness only after the signature is proven, so the timestamp is authentic.
    if (!withinTolerance(ts, nowSeconds, tolerance))
      return { ok: false, reason: "stale_timestamp" };
    return { ok: true, timestamp: ts, signatureDigest: replayKey("stripe", matched, ts) };
  }

  // generic
  const algorithm = auth.algorithm ?? "sha256";
  const encoding = auth.encoding ?? "hex";
  const raw = header(headers, auth.header ?? "x-signature");
  if (!raw) return { ok: false, reason: "missing_signature" };
  let value = raw.trim();
  if (value.startsWith(`${algorithm}=`)) value = value.slice(algorithm.length + 1);
  const sig = decodeSig(value, encoding);
  if (!sig) return { ok: false, reason: "malformed_signature" };

  let payload: Buffer = rawBody;
  let ts: number | undefined;
  if (auth.timestampHeader) {
    const tsRaw = header(headers, auth.timestampHeader);
    const parsed = parseTimestamp(tsRaw);
    if (parsed === null || tsRaw === undefined) return { ok: false, reason: "missing_signature" };
    ts = parsed;
    payload = concat(tsRaw.trim(), rawBody);
  }
  let matched: Buffer | null = null;
  for (const k of keys) {
    const expected = hmac(algorithm, k, payload);
    if (safeEqual(expected, sig)) matched = expected;
  }
  if (!matched) return { ok: false, reason: "invalid_signature" };
  if (ts !== undefined && !withinTolerance(ts, nowSeconds, tolerance)) {
    return { ok: false, reason: "stale_timestamp" };
  }
  const key = replayKey(`generic-${algorithm}`, matched, ts);
  return ts === undefined
    ? { ok: true, signatureDigest: key }
    : { ok: true, timestamp: ts, signatureDigest: key };
}

/** Header names that carry credentials for a given auth config (stripped from logs and templates). */
export function credentialHeaders(auth: AuthConfig): string[] {
  const base = [
    "authorization",
    "cookie",
    "proxy-authorization",
    "x-hub-signature",
    "x-hub-signature-256",
    "stripe-signature",
  ];
  if (auth.type === "shared-secret") base.push(auth.header.toLowerCase());
  if (auth.type === "hmac" && auth.preset === "generic")
    base.push((auth.header ?? "x-signature").toLowerCase());
  return base;
}

/** Helpers for producing signatures (used by the `sign` CLI command and tests). */
export function signGithub(secret: string, body: Buffer | string): string {
  return `sha256=${hmac("sha256", secret, body).toString("hex")}`;
}

export function signStripe(
  secret: string,
  body: Buffer | string,
  timestampSeconds: number,
): string {
  const b = typeof body === "string" ? Buffer.from(body) : body;
  const sig = hmac("sha256", secret, concat(String(timestampSeconds), b)).toString("hex");
  return `t=${timestampSeconds},v1=${sig}`;
}

export function signGeneric(
  secret: string,
  body: Buffer | string,
  opts: { algorithm?: HmacAlgorithm; encoding?: "hex" | "base64"; timestamp?: number } = {},
): string {
  const b = typeof body === "string" ? Buffer.from(body) : body;
  const payload = opts.timestamp !== undefined ? concat(String(opts.timestamp), b) : b;
  return hmac(opts.algorithm ?? "sha256", secret, payload).toString(opts.encoding ?? "hex");
}
