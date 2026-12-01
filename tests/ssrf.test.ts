import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { postJson } from "../src/destinations/http-client.js";
import {
  assertSafeUrl,
  isBlockedAddress,
  type Resolver,
  SsrfError,
} from "../src/destinations/ssrf.js";
import { type MockServer, startMockServer } from "./helpers.js";

describe("isBlockedAddress", () => {
  it.each([
    "127.0.0.1",
    "127.1.2.3",
    "10.0.0.5",
    "172.16.0.1",
    "172.31.255.255",
    "192.168.1.1",
    "169.254.169.254", // cloud metadata
    "100.64.0.1",
    "0.0.0.0",
    "224.0.0.1",
    "255.255.255.255",
    "::1",
    "::",
    "fe80::1",
    "fc00::1",
    "fd00:ec2::254", // AWS IPv6 metadata
    "::ffff:127.0.0.1",
    "::ffff:7f00:1",
    "::ffff:169.254.169.254",
    "64:ff9b::10.0.0.1",
    "not-an-ip",
  ])("blocks %s", (ip) => {
    expect(isBlockedAddress(ip)).toBe(true);
  });

  it.each([
    "93.184.215.14",
    "1.1.1.1",
    "8.8.8.8",
    "2606:4700:4700::1111",
    "172.32.0.1",
    "11.0.0.1",
  ])("allows public %s", (ip) => {
    expect(isBlockedAddress(ip)).toBe(false);
  });
});

describe("assertSafeUrl", () => {
  it("allows only http(s) without credentials", () => {
    expect(() => assertSafeUrl("file:///etc/passwd")).toThrow(SsrfError);
    expect(() => assertSafeUrl("gopher://example.com")).toThrow(/protocol/);
    expect(() => assertSafeUrl("ftp://example.com")).toThrow(/protocol/);
    expect(() => assertSafeUrl("https://user:pass@example.com")).toThrow(/credentials/);
    expect(() => assertSafeUrl("not a url")).toThrow(/invalid URL/);
    expect(assertSafeUrl("https://example.com/x").hostname).toBe("example.com");
  });

  it("blocks literal private IPs and localhost unless allowed", () => {
    for (const u of [
      "http://127.0.0.1:8080",
      "http://[::1]/",
      "http://169.254.169.254/latest/meta-data/",
      "http://10.1.2.3",
      "http://localhost:3000",
      "http://foo.localhost",
      "http://[::ffff:127.0.0.1]/",
      "http://2130706433/", // decimal form of 127.0.0.1 (normalised by URL parser)
      "http://0x7f.0.0.1/",
    ]) {
      expect(() => assertSafeUrl(u), u).toThrow(SsrfError);
    }
    expect(() =>
      assertSafeUrl("http://127.0.0.1:8080", { allowPrivateNetwork: true }),
    ).not.toThrow();
    // Protocol check stays even when private networks are allowed.
    expect(() => assertSafeUrl("file:///x", { allowPrivateNetwork: true })).toThrow(/protocol/);
  });
});

describe("guarded requests (DNS checked at connect time)", () => {
  let mock: MockServer;
  beforeAll(async () => {
    mock = await startMockServer();
  });
  afterAll(async () => {
    await mock.close();
  });

  const port = () => new URL(mock.url).port;

  it("blocks a hostname that resolves to a private address", async () => {
    const resolver: Resolver = async () => [{ address: "127.0.0.1", family: 4 }];
    await expect(
      postJson(`http://internal.example.test:${port()}/x`, {}, { resolver }),
    ).rejects.toThrow(SsrfError);
    expect(mock.requests).toHaveLength(0);
  });

  it("blocks when any resolved address is private (mixed answers)", async () => {
    const resolver: Resolver = async () => [
      { address: "93.184.215.14", family: 4 },
      { address: "169.254.169.254", family: 4 },
    ];
    await expect(
      postJson(`http://mixed.example.test:${port()}/x`, {}, { resolver }),
    ).rejects.toThrow(/private, loopback, link-local or reserved/);
  });

  it("blocks literal loopback without allowPrivateNetwork", async () => {
    await expect(postJson(`${mock.url}/x`, {})).rejects.toThrow(SsrfError);
    expect(mock.requests).toHaveLength(0);
  });

  it("connects when allowPrivateNetwork is set (tests, internal services)", async () => {
    const resolver: Resolver = async () => [{ address: "127.0.0.1", family: 4 }];
    const res = await postJson(
      `http://internal.example.test:${port()}/ok`,
      { a: 1 },
      { resolver, allowPrivateNetwork: true },
    );
    expect(res.status).toBe(200);
    expect(mock.requests.at(-1)?.json).toEqual({ a: 1 });
  });

  it("does not follow redirects", async () => {
    mock.respond([{ status: 302, headers: { location: "http://169.254.169.254/" } }]);
    const res = await postJson(`${mock.url}/redir`, {}, { allowPrivateNetwork: true });
    expect(res.status).toBe(302);
    expect(mock.requests.at(-1)?.url).toBe("/redir");
    mock.respond([{ status: 200 }]);
  });
});
