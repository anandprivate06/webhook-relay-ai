import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { RetryConfig } from "../src/config.js";
import { backoffDelay, deliver, isRetryable } from "../src/delivery.js";
import { DeliveryError } from "../src/destinations/http-client.js";
import {
  createDestination,
  type Destination,
  type EventEnvelope,
  escapeDiscord,
  escapeSlack,
  type MailTransport,
  type SendInput,
} from "../src/destinations/index.js";
import { SsrfError } from "../src/destinations/ssrf.js";
import { Redactor, silentLogger } from "../src/logger.js";
import { type MockServer, readJsonl, startMockServer, tempDir } from "./helpers.js";

const envelope: EventEnvelope = {
  id: "evt-1",
  route: "github",
  receivedAt: "2026-01-01T00:00:00.000Z",
  llm: { category: "bug", priority: "high", summary: "Login <fails> & @everyone", fallback: false },
  message: { title: "x" },
};
const input: SendInput = {
  envelope,
  ctx: {
    payload: { title: "x" },
    message: { title: "x" },
    route: { name: "github", path: "/gh" },
    event: { id: "evt-1", type: "issues" },
    llm: envelope.llm,
    headers: {},
    vars: {},
  },
};

let mock: MockServer;
let dir: string;
let cleanup: () => Promise<void>;
beforeEach(async () => {
  mock = await startMockServer();
  ({ dir, cleanup } = await tempDir());
});
afterEach(async () => {
  await mock.close();
  await cleanup();
});

describe("destinations against local mock servers", () => {
  it("slack: posts escaped text", async () => {
    const d = createDestination("s", {
      type: "slack",
      url: `${mock.url}/slack`,
      allowPrivateNetwork: true,
    });
    await d.send(input);
    expect(mock.requests[0]?.json).toEqual({
      text: "*github* [HIGH] bug: Login &lt;fails&gt; &amp; @everyone",
    });
  });

  it("slack: custom template", async () => {
    const d = createDestination("s", {
      type: "slack",
      url: `${mock.url}/slack`,
      allowPrivateNetwork: true,
      template: ":rotating_light: {{llm.summary | truncate:10}} ({{event.id}})",
    });
    await d.send(input);
    expect((mock.requests[0]?.json as { text?: string } | undefined)?.text).toBe(
      ":rotating_light: Login &lt;fa… (evt-1)",
    );
  });

  it("discord: posts content with mentions disabled", async () => {
    const d = createDestination("d", {
      type: "discord",
      url: `${mock.url}/discord`,
      allowPrivateNetwork: true,
      username: "relay",
    });
    await d.send(input);
    const body = mock.requests[0]?.json as {
      content: string;
      allowed_mentions: unknown;
      username: string;
    };
    expect(body.allowed_mentions).toEqual({ parse: [] });
    expect(body.username).toBe("relay");
    expect(body.content).toContain("**github**");
    expect(body.content).not.toContain("@everyone");
  });

  it("http: posts the envelope with configured headers, or a rendered body", async () => {
    const d = createDestination("h", {
      type: "http",
      url: `${mock.url}/in`,
      allowPrivateNetwork: true,
      headers: { "x-api-key": "k-123456" },
    });
    await d.send(input);
    expect(mock.requests[0]?.headers["x-api-key"]).toBe("k-123456");
    expect(mock.requests[0]?.headers["content-type"]).toBe("application/json");
    expect(mock.requests[0]?.json).toEqual(envelope);

    const custom = createDestination("h2", {
      type: "http",
      url: `${mock.url}/in2`,
      allowPrivateNetwork: true,
      body: { severity: "{{llm.priority}}", text: "{{llm.summary}}", id: "{{envelope.id}}" },
    });
    await custom.send(input);
    expect(mock.requests[1]?.json).toEqual({
      severity: "high",
      text: "Login <fails> & @everyone",
      id: "evt-1",
    });
  });

  it("http: non-2xx becomes a classified DeliveryError", async () => {
    const d = createDestination("h", {
      type: "http",
      url: `${mock.url}/in`,
      allowPrivateNetwork: true,
    });
    mock.respond([{ status: 503, body: "down", headers: { "retry-after": "7" } }]);
    const err = await d.send(input).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(DeliveryError);
    expect(err).toMatchObject({ retryable: true, status: 503, retryAfterMs: 7000 });
    mock.respond([{ status: 404 }]);
    expect(await d.send(input).catch((e: unknown) => e)).toMatchObject({
      retryable: false,
      status: 404,
    });
  });

  it("file: appends JSON lines", async () => {
    const path = join(dir, "nested", "out.jsonl");
    const d = createDestination("f", { type: "file", path });
    await Promise.all([d.send(input), d.send(input), d.send(input)]);
    const lines = await readJsonl(path);
    expect(lines).toHaveLength(3);
    expect(lines[0]).toEqual(envelope);
    const t = createDestination("f2", {
      type: "file",
      path,
      template: { id: "{{event.id}}", p: "{{llm.priority}}" },
    });
    await t.send(input);
    expect((await readJsonl(path))[3]).toEqual({ id: "evt-1", p: "high" });
  });

  it("email: renders subject and text via an injected transport", async () => {
    const sent: unknown[] = [];
    const transport: MailTransport = {
      sendMail: async (m) => {
        sent.push(m);
        return {};
      },
    };
    const d = createDestination(
      "e",
      {
        type: "email",
        smtp: { host: "smtp.invalid", port: 587 },
        from: "relay@example.com",
        to: ["a@example.com", "b@example.com"],
        subject: "[{{llm.priority}}] {{llm.category}}\r\nBcc: evil@example.com",
      },
      { createMailTransport: async () => transport },
    );
    await d.send(input);
    expect(sent[0]).toMatchObject({
      from: "relay@example.com",
      to: "a@example.com, b@example.com",
      subject: "[high] bug Bcc: evil@example.com",
    });
    expect((sent[0] as { text: string }).text).toContain("Login <fails>");
  });

  it("email: without nodemailer installed fails with a clear, non-retryable error", async () => {
    const d = createDestination("e", {
      type: "email",
      smtp: { host: "smtp.invalid", port: 587 },
      from: "a@example.com",
      to: "b@example.com",
    });
    const err = await d.send(input).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(DeliveryError);
    expect(err).toMatchObject({ retryable: false });
    expect((err as Error).message).toMatch(/nodemailer/);
  });

  it("escapers", () => {
    expect(escapeSlack("<!channel> & <http://x|y>")).toBe(
      "&lt;!channel&gt; &amp; &lt;http://x|y&gt;",
    );
    expect(escapeDiscord("@here [click](http://evil)")).toBe(
      "@\u200bhere \\[click\\]\\(http://evil\\)",
    );
  });
});

describe("retry, backoff and dead-letter queue", () => {
  const retry: RetryConfig = { attempts: 4, baseDelayMs: 100, maxDelayMs: 1000 };

  function deps(sleeps: number[]) {
    return {
      logger: silentLogger,
      redactor: new Redactor(),
      deadLetterPath: join(dir, "dlq.jsonl"),
      sleep: async (ms: number) => {
        sleeps.push(ms);
      },
      random: () => 1, // upper bound of jitter: exact exponential values
    };
  }

  it("computes exponential backoff with jitter and cap", () => {
    expect([1, 2, 3, 4, 5].map((n) => backoffDelay(n, retry, () => 1))).toEqual([
      100, 200, 400, 800, 1000,
    ]);
    expect(backoffDelay(3, retry, () => 0)).toBe(200); // lower bound: half
    expect(backoffDelay(1, retry, () => 1, 5000)).toBe(1000); // Retry-After capped
    expect(backoffDelay(1, retry, () => 1, 250)).toBe(250);
  });

  it("retries 5xx then succeeds", async () => {
    mock.respond([{ status: 500 }, { status: 502 }, { status: 200 }]);
    const d = createDestination("h", {
      type: "http",
      url: `${mock.url}/x`,
      allowPrivateNetwork: true,
    });
    const sleeps: number[] = [];
    const out = await deliver(d, input, retry, deps(sleeps));
    expect(out).toMatchObject({ ok: true, attempts: 3 });
    expect(sleeps).toEqual([100, 200]);
    expect(mock.requests).toHaveLength(3);
    expect(await readJsonl(join(dir, "dlq.jsonl"))).toHaveLength(0);
  });

  it("honours Retry-After on 429", async () => {
    mock.respond([{ status: 429, headers: { "retry-after": "0" } }, { status: 200 }]);
    const d = createDestination("h", {
      type: "http",
      url: `${mock.url}/x`,
      allowPrivateNetwork: true,
    });
    const sleeps: number[] = [];
    await deliver(d, input, retry, deps(sleeps));
    expect(sleeps).toEqual([0]);
  });

  it("dead-letters after exhausting attempts", async () => {
    mock.respond([{ status: 500, body: "boom" }]);
    const d = createDestination("h", {
      type: "http",
      url: `${mock.url}/x`,
      allowPrivateNetwork: true,
    });
    const sleeps: number[] = [];
    const out = await deliver(d, input, retry, deps(sleeps));
    expect(out).toMatchObject({ ok: false, attempts: 4, deadLettered: true });
    expect(sleeps).toEqual([100, 200, 400]);
    const dlq = (await readJsonl(join(dir, "dlq.jsonl"))) as Record<string, unknown>[];
    expect(dlq).toHaveLength(1);
    expect(dlq[0]).toMatchObject({
      eventId: "evt-1",
      route: "github",
      destination: "h",
      destinationType: "http",
      attempts: 4,
      envelope,
    });
    expect(dlq[0]?.error).toMatch(/responded 500/);
  });

  it("does not retry non-retryable errors (4xx, SSRF)", async () => {
    mock.respond([{ status: 400 }]);
    const d = createDestination("h", {
      type: "http",
      url: `${mock.url}/x`,
      allowPrivateNetwork: true,
    });
    const sleeps: number[] = [];
    const out = await deliver(d, input, retry, deps(sleeps));
    expect(out).toMatchObject({ ok: false, attempts: 1, deadLettered: true });
    expect(sleeps).toEqual([]);

    const blocked = createDestination("b", { type: "http", url: `${mock.url}/x` }); // no allowPrivateNetwork
    const out2 = await deliver(blocked, input, retry, deps(sleeps));
    expect(out2).toMatchObject({ ok: false, attempts: 1 });
    expect(out2.error).toMatch(/private|loopback/);
    expect(isRetryable(new SsrfError("x"))).toBe(false);
    expect(isRetryable(new Error("ECONNRESET"))).toBe(true);
  });

  it("retries network errors (connection refused)", async () => {
    const url = mock.url;
    await mock.close();
    const d = createDestination("h", { type: "http", url: `${url}/x`, allowPrivateNetwork: true });
    const sleeps: number[] = [];
    const out = await deliver(d, input, { ...retry, attempts: 3 }, deps(sleeps));
    expect(out).toMatchObject({ ok: false, attempts: 3 });
    expect(sleeps).toHaveLength(2);
    mock = await startMockServer(); // for afterEach
  });

  it("redacts secrets in dead-letter error messages", async () => {
    const leaky: Destination = {
      name: "leaky",
      type: "http",
      send: async () => {
        throw new DeliveryError("failed calling https://hooks.example/secret-path-abcdef", false);
      },
    };
    const redactor = new Redactor();
    redactor.add("/secret-path-abcdef");
    const out = await deliver(leaky, input, retry, { ...deps([]), redactor });
    expect(out.error).not.toContain("secret-path-abcdef");
    const dlq = (await readJsonl(join(dir, "dlq.jsonl"))) as { error: string }[];
    expect(dlq[0]?.error).toContain("[REDACTED]");
  });
});
