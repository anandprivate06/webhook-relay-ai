import { describe, expect, it } from "vitest";
import {
  type AuthConfig,
  safeEqual,
  safeEqualString,
  signGeneric,
  signGithub,
  signStripe,
  verifyRequest,
} from "../src/auth/signature.js";

const body = Buffer.from('{"action":"opened","number":1}');

describe("GitHub X-Hub-Signature-256", () => {
  const auth: AuthConfig = { type: "hmac", preset: "github", secret: "It's a Secret to Everybody" };

  it("matches the published GitHub test vector", () => {
    // Vector from GitHub's "Validating webhook deliveries" documentation.
    const sig = "sha256=757107ea0eb2509fc211221cce984b8a37570b6d7586c22c46f4379c8b043e17";
    expect(signGithub("It's a Secret to Everybody", "Hello, World!")).toBe(sig);
    const r = verifyRequest(auth, Buffer.from("Hello, World!"), { "x-hub-signature-256": sig });
    expect(r.ok).toBe(true);
  });

  it("accepts a valid signature over the raw body", () => {
    const r = verifyRequest(auth, body, {
      "x-hub-signature-256": signGithub("It's a Secret to Everybody", body),
    });
    expect(r).toMatchObject({ ok: true });
    expect(r.ok && r.signatureDigest).toMatch(/^[0-9a-f]{64}$/);
  });

  it("rejects a tampered body", () => {
    const sig = signGithub("It's a Secret to Everybody", body);
    const tampered = Buffer.from('{"action":"closed","number":1}');
    expect(verifyRequest(auth, tampered, { "x-hub-signature-256": sig })).toEqual({
      ok: false,
      reason: "invalid_signature",
    });
  });

  it("rejects a signature made with another secret", () => {
    const sig = signGithub("a different secret entirely", body);
    expect(verifyRequest(auth, body, { "x-hub-signature-256": sig })).toEqual({
      ok: false,
      reason: "invalid_signature",
    });
  });

  it("rejects missing and malformed signatures", () => {
    expect(verifyRequest(auth, body, {})).toEqual({ ok: false, reason: "missing_signature" });
    expect(verifyRequest(auth, body, { "x-hub-signature-256": "md5=abc" })).toEqual({
      ok: false,
      reason: "malformed_signature",
    });
    expect(verifyRequest(auth, body, { "x-hub-signature-256": "sha256=zz" })).toEqual({
      ok: false,
      reason: "malformed_signature",
    });
    // Truncated signature: wrong length must fail, not partially match.
    const sig = signGithub("It's a Secret to Everybody", body).slice(0, 41);
    expect(verifyRequest(auth, body, { "x-hub-signature-256": sig })).toEqual({
      ok: false,
      reason: "invalid_signature",
    });
  });

  it("ignores the legacy sha1 header", () => {
    expect(verifyRequest(auth, body, { "x-hub-signature": "sha1=0000" })).toEqual({
      ok: false,
      reason: "missing_signature",
    });
  });

  it("supports secret rotation (any configured secret)", () => {
    const rotating: AuthConfig = {
      type: "hmac",
      preset: "github",
      secret: ["old-secret-value-1234", "new-secret-value-5678"],
    };
    expect(
      verifyRequest(rotating, body, {
        "x-hub-signature-256": signGithub("old-secret-value-1234", body),
      }).ok,
    ).toBe(true);
    expect(
      verifyRequest(rotating, body, {
        "x-hub-signature-256": signGithub("new-secret-value-5678", body),
      }).ok,
    ).toBe(true);
  });
});

describe("Stripe-Signature", () => {
  const secret = "whsec_test_secret_0123456789";
  const auth: AuthConfig = { type: "hmac", preset: "stripe", secret };
  const now = 1_760_000_000_000; // fixed clock (ms)
  const ts = now / 1000;

  it("accepts a fresh, valid signature", () => {
    const r = verifyRequest(
      auth,
      body,
      { "stripe-signature": signStripe(secret, body, ts) },
      { now },
    );
    expect(r).toMatchObject({ ok: true, timestamp: ts });
  });

  it("matches a vector computed independently with openssl", () => {
    // printf '%s' '1700000000.{"id":"evt_1"}' | openssl dgst -sha256 -hmac 'whsec_vector_secret_value'
    const expected =
      "t=1700000000,v1=5aacfba44719e38b1b25cce095540c1b566ae2ee783be6603c4fc20fb281162f";
    expect(signStripe("whsec_vector_secret_value", '{"id":"evt_1"}', 1_700_000_000)).toBe(expected);
    const r = verifyRequest(
      { type: "hmac", preset: "stripe", secret: "whsec_vector_secret_value" },
      Buffer.from('{"id":"evt_1"}'),
      { "stripe-signature": expected },
      { now: 1_700_000_100_000 },
    );
    expect(r).toMatchObject({ ok: true, timestamp: 1_700_000_000 });
  });

  it("accepts when any of several v1 signatures matches (secret roll)", () => {
    const good = signStripe(secret, body, ts).split(",")[1] as string;
    const header = `t=${ts},v1=${"0".repeat(64)},${good},v0=ignored`;
    expect(verifyRequest(auth, body, { "stripe-signature": header }, { now }).ok).toBe(true);
  });

  it("rejects a stale timestamp even with a valid signature", () => {
    const old = ts - 301;
    expect(
      verifyRequest(auth, body, { "stripe-signature": signStripe(secret, body, old) }, { now }),
    ).toEqual({
      ok: false,
      reason: "stale_timestamp",
    });
  });

  it("rejects timestamps too far in the future", () => {
    const future = ts + 301;
    expect(
      verifyRequest(auth, body, { "stripe-signature": signStripe(secret, body, future) }, { now }),
    ).toEqual({
      ok: false,
      reason: "stale_timestamp",
    });
  });

  it("honours a custom tolerance", () => {
    const strict: AuthConfig = { ...auth, toleranceSeconds: 10 } as AuthConfig;
    expect(
      verifyRequest(
        strict,
        body,
        { "stripe-signature": signStripe(secret, body, ts - 11) },
        { now },
      ).ok,
    ).toBe(false);
    expect(
      verifyRequest(strict, body, { "stripe-signature": signStripe(secret, body, ts - 9) }, { now })
        .ok,
    ).toBe(true);
  });

  it("rejects a tampered body and a tampered timestamp", () => {
    const header = signStripe(secret, body, ts);
    expect(verifyRequest(auth, Buffer.from("{}"), { "stripe-signature": header }, { now })).toEqual(
      {
        ok: false,
        reason: "invalid_signature",
      },
    );
    const shifted = header.replace(`t=${ts}`, `t=${ts + 1}`);
    expect(verifyRequest(auth, body, { "stripe-signature": shifted }, { now })).toEqual({
      ok: false,
      reason: "invalid_signature",
    });
  });

  it("rejects missing or malformed headers", () => {
    expect(verifyRequest(auth, body, {}, { now })).toEqual({
      ok: false,
      reason: "missing_signature",
    });
    expect(verifyRequest(auth, body, { "stripe-signature": "garbage" }, { now })).toEqual({
      ok: false,
      reason: "malformed_signature",
    });
    expect(verifyRequest(auth, body, { "stripe-signature": `t=${ts}` }, { now })).toEqual({
      ok: false,
      reason: "malformed_signature",
    });
  });
});

describe("generic X-Signature", () => {
  const secret = "generic-shared-secret-123";

  it("accepts hex with and without the sha256= prefix", () => {
    const auth: AuthConfig = { type: "hmac", preset: "generic", secret };
    const hex = signGeneric(secret, body);
    expect(verifyRequest(auth, body, { "x-signature": hex }).ok).toBe(true);
    expect(verifyRequest(auth, body, { "x-signature": `sha256=${hex}` }).ok).toBe(true);
    expect(verifyRequest(auth, Buffer.from("x"), { "x-signature": hex })).toEqual({
      ok: false,
      reason: "invalid_signature",
    });
  });

  it("matches a base64 vector computed independently with openssl", () => {
    // printf '%s' '1700000000.{"id":"evt_1"}' | openssl dgst -sha256 -hmac '<secret>' -binary | base64
    const auth: AuthConfig = {
      type: "hmac",
      preset: "generic",
      secret,
      encoding: "base64",
      timestampHeader: "x-timestamp",
    };
    const r = verifyRequest(
      auth,
      Buffer.from('{"id":"evt_1"}'),
      {
        "x-signature": "DjU4gZl28SSyFSQfNip+YYlXCjfFn6dISAJe/im2IH0=",
        "x-timestamp": "1700000000",
      },
      { now: 1_700_000_000_000 },
    );
    expect(r.ok).toBe(true);
  });

  it("supports base64, sha512 and a custom header", () => {
    const auth: AuthConfig = {
      type: "hmac",
      preset: "generic",
      secret,
      header: "x-custom-sig",
      algorithm: "sha512",
      encoding: "base64",
    };
    const sig = signGeneric(secret, body, { algorithm: "sha512", encoding: "base64" });
    expect(verifyRequest(auth, body, { "x-custom-sig": sig }).ok).toBe(true);
    expect(verifyRequest(auth, body, { "x-signature": sig })).toEqual({
      ok: false,
      reason: "missing_signature",
    });
  });

  it("binds the timestamp into the signature and enforces tolerance", () => {
    const auth: AuthConfig = {
      type: "hmac",
      preset: "generic",
      secret,
      timestampHeader: "x-timestamp",
    };
    const now = 1_760_000_000_000;
    const ts = now / 1000;
    const sig = signGeneric(secret, body, { timestamp: ts });
    expect(
      verifyRequest(auth, body, { "x-signature": sig, "x-timestamp": String(ts) }, { now }).ok,
    ).toBe(true);
    // Changing the timestamp breaks the signature.
    expect(
      verifyRequest(auth, body, { "x-signature": sig, "x-timestamp": String(ts + 1) }, { now }),
    ).toEqual({
      ok: false,
      reason: "invalid_signature",
    });
    // Old but correctly signed: stale.
    const oldSig = signGeneric(secret, body, { timestamp: ts - 1000 });
    expect(
      verifyRequest(
        auth,
        body,
        { "x-signature": oldSig, "x-timestamp": String(ts - 1000) },
        { now },
      ),
    ).toEqual({
      ok: false,
      reason: "stale_timestamp",
    });
    // Missing timestamp header.
    expect(verifyRequest(auth, body, { "x-signature": sig }, { now })).toEqual({
      ok: false,
      reason: "missing_signature",
    });
  });
});

describe("shared secret", () => {
  const auth: AuthConfig = {
    type: "shared-secret",
    header: "authorization",
    secret: "shared-token-abcdef-123",
    prefix: "Bearer ",
  };

  it("accepts the right token and rejects others", () => {
    expect(verifyRequest(auth, body, { authorization: "Bearer shared-token-abcdef-123" }).ok).toBe(
      true,
    );
    expect(verifyRequest(auth, body, { authorization: "Bearer shared-token-abcdef-124" })).toEqual({
      ok: false,
      reason: "invalid_signature",
    });
    expect(verifyRequest(auth, body, { authorization: "shared-token-abcdef-123" })).toEqual({
      ok: false,
      reason: "malformed_signature",
    });
    expect(verifyRequest(auth, body, {})).toEqual({ ok: false, reason: "missing_signature" });
  });

  it("does not produce a replay key (the token is the same on every request)", () => {
    const r = verifyRequest(auth, body, { authorization: "Bearer shared-token-abcdef-123" });
    expect(r.ok && r.signatureDigest).toBeFalsy();
  });
});

describe("constant-time helpers", () => {
  it("safeEqual handles different lengths without throwing", () => {
    expect(safeEqual(Buffer.from("abc"), Buffer.from("abcd"))).toBe(false);
    expect(safeEqual(Buffer.from("abc"), Buffer.from("abc"))).toBe(true);
    expect(safeEqualString("a", "a")).toBe(true);
    expect(safeEqualString("a", "ab")).toBe(false);
  });
});

describe("canonical replay keys", () => {
  const now = 1_760_000_000_000;
  const ts = now / 1000;

  it("GitHub: case and whitespace variants of a valid signature share one key", () => {
    const auth: AuthConfig = { type: "hmac", preset: "github", secret: "github-secret-value-123" };
    const sig = signGithub("github-secret-value-123", body);
    const keys = [
      sig,
      sig.toUpperCase().replace("SHA256=", "sha256="),
      ` ${sig} `,
      sig.toUpperCase(),
    ].map((h) => {
      const r = verifyRequest(auth, body, { "x-hub-signature-256": h });
      expect(r.ok).toBe(true);
      return r.ok ? r.signatureDigest : undefined;
    });
    expect(new Set(keys).size).toBe(1);
  });

  it("Stripe: reordered, duplicated and extra-scheme headers share one key", () => {
    const secret = "whsec_test_secret_0123456789";
    const auth: AuthConfig = { type: "hmac", preset: "stripe", secret };
    const header = signStripe(secret, body, ts);
    const v1 = header.split(",")[1] as string;
    const variants = [
      header,
      `${v1},t=${ts}`,
      `${header},${v1}`,
      `${header},v0=deadbeef,x9=1`,
      `t=${ts}, ${v1.toUpperCase().replace("V1=", "v1=")}`,
    ];
    const keys = variants.map((h) => {
      const r = verifyRequest(auth, body, { "stripe-signature": h }, { now });
      expect(r.ok).toBe(true);
      return r.ok ? r.signatureDigest : undefined;
    });
    expect(new Set(keys).size).toBe(1);
  });

  it("generic: prefix, case and whitespace variants share one key", () => {
    const auth: AuthConfig = {
      type: "hmac",
      preset: "generic",
      secret: "generic-shared-secret-123",
    };
    const hex = signGeneric("generic-shared-secret-123", body);
    const keys = [hex, hex.toUpperCase(), `sha256=${hex}`, `  ${hex}  `].map((h) => {
      const r = verifyRequest(auth, body, { "x-signature": h });
      expect(r.ok).toBe(true);
      return r.ok ? r.signatureDigest : undefined;
    });
    expect(new Set(keys).size).toBe(1);
  });
});
