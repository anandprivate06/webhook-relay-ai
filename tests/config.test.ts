import { describe, expect, it } from "vitest";
import { ConfigError, isLoopbackHost, loadConfigFromString } from "../src/config.js";
import { createRelay } from "../src/server.js";

const base = `
destinations:
  log:
    type: file
    path: ./data/events.jsonl
routes:
  - name: gh
    path: /hooks/github
    auth:
      type: hmac
      preset: github
      secret: \${GH_SECRET}
    destinations: [log]
`;

describe("config", () => {
  it("loads, interpolates env and applies safe defaults", () => {
    const { config, secrets } = loadConfigFromString(base, {
      GH_SECRET: "github-secret-value-123",
    });
    expect(config.server.host).toBe("127.0.0.1");
    expect(config.server.respond).toBe("async");
    expect(config.server.maxBodyBytes).toBe(1_048_576);
    expect(config.routes[0]?.auth).toMatchObject({
      type: "hmac",
      preset: "github",
      secret: ["github-secret-value-123"],
    });
    expect(config.routes[0]?.replay).toMatchObject({ ttlSeconds: 86_400 });
    expect(secrets).toContain("github-secret-value-123");
  });

  it("reports missing env vars", () => {
    expect(() => loadConfigFromString(base, {})).toThrow(/GH_SECRET is not set/);
  });

  it("supports defaults and escaping in interpolation", () => {
    const yaml = base
      .replace("path: ./data/events.jsonl", "path: ${LOG_PATH:-./x.jsonl}")
      .replace("name: gh", () => 'name: "$${literal}"');
    const { config } = loadConfigFromString(yaml, { GH_SECRET: "github-secret-value-123" });
    expect((config.destinations.log as { path: string }).path).toBe("./x.jsonl");
    expect(config.routes[0]?.name).toBe("${literal}");
  });

  it("refuses non-loopback binds unless explicitly allowed", () => {
    const env = { GH_SECRET: "github-secret-value-123" };
    expect(() => loadConfigFromString(`server:\n  host: 0.0.0.0\n${base}`, env)).toThrow(
      /allowNonLoopbackBind/,
    );
    const { config } = loadConfigFromString(
      `server:\n  host: 0.0.0.0\n  allowNonLoopbackBind: true\n${base}`,
      env,
    );
    expect(config.server.host).toBe("0.0.0.0");
    // createRelay enforces it too for programmatic configs.
    expect(() =>
      createRelay({ ...config, server: { ...config.server, allowNonLoopbackBind: false } }),
    ).toThrow(/refusing to bind/);
    expect(isLoopbackHost("127.0.0.1")).toBe(true);
    expect(isLoopbackHost("::1")).toBe(true);
    expect(isLoopbackHost("localhost")).toBe(true);
    expect(isLoopbackHost("::")).toBe(false);
    expect(isLoopbackHost("10.0.0.1")).toBe(false);
  });

  it("collects every problem at once", () => {
    const yaml = `
destinations:
  hook: { type: http, url: "ftp://example.com" }
llm:
  providers:
    default: { type: mock }
routes:
  - name: a
    path: no-slash
    steps:
      - filter: "payload.x =="
      - llm: { provider: missing, categories: [a], fallback: { category: b } }
      - route: { rules: [{ when: "true", to: [nope] }] }
  - name: a
    path: /healthz
    auth: { type: hmac, preset: github, secret: short }
    steps: []
`;
    try {
      loadConfigFromString(yaml, {});
      expect.unreachable();
    } catch (e) {
      expect(e).toBeInstanceOf(ConfigError);
      const msg = (e as ConfigError).problems.join("\n");
      expect(msg).toMatch(/url: must be an http\(s\) URL/);
      expect(msg).toMatch(/path: must start with \//);
      expect(msg).toMatch(/auth: required/);
      expect(msg).toMatch(/filter/);
      expect(msg).toMatch(/unknown provider 'missing'/);
      expect(msg).toMatch(/fallback.category: 'b' is not in categories/);
      expect(msg).toMatch(/unknown destination 'nope'/);
      expect(msg).toMatch(/duplicate route name/);
      expect(msg).toMatch(/\/healthz is reserved/);
      expect(msg).toMatch(/at least 16 characters/);
      expect(msg).toMatch(/needs a route step/);
    }
  });

  it("rejects invalid YAML", () => {
    expect(() => loadConfigFromString("routes: [", {})).toThrow(/YAML parse error/);
  });
});
