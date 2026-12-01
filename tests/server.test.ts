import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { signGeneric, signGithub, signStripe } from "../src/auth/signature.js";
import { loadConfigFromString } from "../src/config.js";
import { createLogger, Redactor } from "../src/logger.js";
import type { PipelineResult } from "../src/pipeline.js";
import { createRelay, parsePayload, type Relay } from "../src/server.js";
import {
  captureLogs,
  type MockServer,
  noSleep,
  post,
  readJsonl,
  startMockServer,
  tempDir,
} from "./helpers.js";

const GH_SECRET = "github-secret-value-123";
const STRIPE_SECRET = "whsec_stripe_secret_value_456";
const GENERIC_SECRET = "generic-secret-value-789";
const TOKEN = "shared-token-value-abcdef";
const SLACK_PATH = "/services/T000/B000/SLACKSECRETPATH";

function yaml(dir: string, mockUrl: string, respond: "sync" | "async" = "sync") {
  return `
server:
  port: 0
  respond: ${respond}
  maxBodyBytes: 2048
logging:
  level: debug
llm:
  providers:
    default:
      type: mock
      response: { category: security, priority: critical, summary: "Possible credential leak", destinations: [oncall] }
    broken:
      type: mock
      behavior: fail
destinations:
  audit:
    type: file
    path: ${join(dir, "audit.jsonl")}
  oncall:
    type: http
    url: ${mockUrl}/oncall
    allowPrivateNetwork: true
    headers: { authorization: "Bearer \${DEST_TOKEN}" }
  slack:
    type: slack
    url: ${mockUrl}${SLACK_PATH}
    allowPrivateNetwork: true
delivery:
  retry: { attempts: 2, baseDelayMs: 1, maxDelayMs: 2 }
  deadLetterPath: ${join(dir, "dlq.jsonl")}
routes:
  - name: github
    path: /hooks/github
    auth: { type: hmac, preset: github, secret: "\${GH_SECRET}" }
    replay: { idHeader: x-github-delivery }
    steps:
      - filter: 'headers.x-github-event in ["issues", "push"]'
      - transform:
          kind: "{{event.type}}"
          title: "{{payload.issue.title}}"
          repo: "{{payload.repository.full_name}}"
      - llm: { provider: default, categories: [bug, security, other] }
      - route:
          rules:
            - when: 'llm.priority == "critical"'
              to: [slack]
          default: [audit]
          allowLlmChoice: [oncall]
  - name: stripe
    path: /hooks/stripe
    auth: { type: hmac, preset: stripe, secret: ${STRIPE_SECRET} }
    replay: { idPath: payload.id }
    steps:
      - llm: { provider: broken, fallback: { priority: high, summary: "Stripe {{payload.type}}" } }
      - route:
          rules:
            - when: "llm.fallback == true"
              to: [audit]
  - name: generic
    path: /hooks/generic
    auth: { type: hmac, preset: generic, secret: ${GENERIC_SECRET} }
    destinations: [audit]
  - name: token
    path: /hooks/token
    auth: { type: shared-secret, header: x-webhook-token, secret: ${TOKEN} }
    replay: false
    maxBodyBytes: 64
    destinations: [audit]
`;
}

const issueBody = JSON.stringify({
  action: "opened",
  issue: { title: "Leaked AWS key in README" },
  repository: { full_name: "acme/app" },
});

describe("relay server (end to end)", () => {
  let mock: MockServer;
  let dir: string;
  let cleanup: () => Promise<void>;
  let relay: Relay;
  let base: string;
  let logs: ReturnType<typeof captureLogs>;
  let results: PipelineResult[];

  async function start(respond: "sync" | "async" = "sync") {
    const { config, secrets } = loadConfigFromString(yaml(dir, mock.url, respond), {
      GH_SECRET,
      DEST_TOKEN: "dest-token-should-not-leak",
    });
    const redactor = new Redactor();
    for (const s of secrets) redactor.add(s);
    logs = captureLogs();
    results = [];
    relay = createRelay(config, {
      logger: createLogger({ level: "debug", redactor, write: logs.write }),
      secrets,
      sleep: noSleep,
      onResult: (r) => results.push(r),
    });
    const addr = await relay.listen();
    expect(addr.address).toBe("127.0.0.1");
    base = `http://127.0.0.1:${addr.port}`;
  }

  beforeEach(async () => {
    mock = await startMockServer();
    ({ dir, cleanup } = await tempDir());
  });

  afterEach(async () => {
    await relay?.close();
    await mock.close();
    await cleanup();
  });

  const ghHeaders = (body: string, delivery: string = crypto.randomUUID()) => ({
    "x-github-event": "issues",
    "x-github-delivery": delivery,
    "x-hub-signature-256": signGithub(GH_SECRET, body),
  });

  it("runs filter -> transform -> llm -> route and delivers to the chosen destinations", async () => {
    await start();
    const res = await post(base, "/hooks/github", issueBody, ghHeaders(issueBody));
    expect(res.status).toBe(200);
    const result = res.json as PipelineResult;
    expect(result.status).toBe("delivered");
    expect(result.llm).toMatchObject({
      category: "security",
      priority: "critical",
      fallback: false,
    });
    // Rule matched (critical -> slack), and the LLM picked an allowed destination (oncall).
    expect(result.destinations.map((d) => d.destination).sort()).toEqual(["oncall", "slack"]);

    const slackReq = mock.requests.find((r) => r.url === SLACK_PATH);
    expect((slackReq?.json as { text?: string } | undefined)?.text).toBe(
      "*github* [CRITICAL] security: Possible credential leak",
    );
    const oncall = mock.requests.find((r) => r.url === "/oncall");
    expect(oncall?.headers.authorization).toBe("Bearer dest-token-should-not-leak");
    expect(oncall?.json).toMatchObject({
      route: "github",
      llm: { category: "security" },
      message: { kind: "issues", title: "Leaked AWS key in README", repo: "acme/app" },
    });
  });

  it("filters out events that do not match", async () => {
    await start();
    const res = await post(base, "/hooks/github", issueBody, {
      ...ghHeaders(issueBody),
      "x-github-event": "star",
    });
    expect(res.status).toBe(200);
    expect((res.json as PipelineResult).status).toBe("filtered");
    expect(mock.requests).toHaveLength(0);
  });

  it("rejects missing, invalid and tampered signatures with 401", async () => {
    await start();
    const h = ghHeaders(issueBody);
    expect(
      (await post(base, "/hooks/github", issueBody, { "x-github-event": "issues" })).status,
    ).toBe(401);
    expect(
      (
        await post(base, "/hooks/github", issueBody, {
          ...h,
          "x-hub-signature-256": `sha256=${"0".repeat(64)}`,
        })
      ).status,
    ).toBe(401);
    const tampered = issueBody.replace("opened", "closed");
    expect((await post(base, "/hooks/github", tampered, h)).status).toBe(401);
    expect(mock.requests).toHaveLength(0);
  });

  it("rejects replays of the same delivery id and of the same signature", async () => {
    await start();
    const h = ghHeaders(issueBody, "delivery-1");
    expect((await post(base, "/hooks/github", issueBody, h)).status).toBe(200);
    expect((await post(base, "/hooks/github", issueBody, h)).status).toBe(409);
    // Same signed body with a fresh delivery id is still a replay (signature key).
    expect(
      (await post(base, "/hooks/github", issueBody, { ...h, "x-github-delivery": "delivery-2" }))
        .status,
    ).toBe(409);
  });

  it("rejects replays that re-encode a valid GitHub signature (case, whitespace)", async () => {
    await start();
    const h = ghHeaders(issueBody, "d-1");
    expect((await post(base, "/hooks/github", issueBody, h)).status).toBe(200);
    const sig = h["x-hub-signature-256"];
    const upper = `sha256=${sig.slice(7).toUpperCase()}`;
    for (const variant of [upper, sig.toUpperCase(), `${sig}  `, `  ${upper}`]) {
      const res = await post(base, "/hooks/github", issueBody, {
        ...h,
        "x-github-delivery": crypto.randomUUID(),
        "x-hub-signature-256": variant,
      });
      expect(res.status, variant).toBe(409);
    }
  });

  it("Stripe: valid -> accepted; stale -> 401; replay by event id or re-encoded header -> 409", async () => {
    await start();
    const body = JSON.stringify({ id: "evt_123", type: "invoice.payment_failed" });
    const now = Math.floor(Date.now() / 1000);
    const header = signStripe(STRIPE_SECRET, body, now);
    const res = await post(base, "/hooks/stripe", body, { "stripe-signature": header });
    expect(res.status).toBe(200);
    // Mock provider fails -> fallback used -> routed to audit via rule on llm.fallback
    expect(res.json).toMatchObject({
      status: "delivered",
      llm: { fallback: true, priority: "high", summary: "Stripe invoice.payment_failed" },
    });
    const audit = await readJsonl(join(dir, "audit.jsonl"));
    expect(audit).toHaveLength(1);

    const v1 = header.split(",")[1] as string;
    const reencoded = [
      `${v1},t=${now}`, // reordered
      `${header},${v1}`, // duplicated v1
      `${header},v0=abc,scheme9=zzz`, // extra unknown schemes
      `t=${now},v1=${v1.slice(3).toUpperCase()}`, // upper-case hex
      `t=${now}, ${v1} `, // whitespace
    ];
    for (const variant of reencoded) {
      expect(
        (await post(base, "/hooks/stripe", body, { "stripe-signature": variant })).status,
        variant,
      ).toBe(409);
    }

    // Same event id re-signed with a new timestamp is a replay too (idPath).
    const resigned = signStripe(STRIPE_SECRET, body, now + 1);
    expect((await post(base, "/hooks/stripe", body, { "stripe-signature": resigned })).status).toBe(
      409,
    );

    const stale = signStripe(STRIPE_SECRET, JSON.stringify({ id: "evt_old" }), now - 3600);
    expect(
      (
        await post(base, "/hooks/stripe", JSON.stringify({ id: "evt_old" }), {
          "stripe-signature": stale,
        })
      ).status,
    ).toBe(401);
  });

  it("generic: re-encoded signatures are replays", async () => {
    await start();
    const body = '{"n":1}';
    const hex = signGeneric(GENERIC_SECRET, body);
    expect((await post(base, "/hooks/generic", body, { "x-signature": hex })).status).toBe(200);
    for (const variant of [hex.toUpperCase(), `sha256=${hex}`, ` ${hex} `]) {
      expect(
        (await post(base, "/hooks/generic", body, { "x-signature": variant })).status,
        variant,
      ).toBe(409);
    }
  });

  it("enforces the body size cap with 413 before authenticating", async () => {
    await start();
    const big = JSON.stringify({ x: "a".repeat(100) });
    const res = await post(base, "/hooks/token", big, { "x-webhook-token": TOKEN });
    expect(res.status).toBe(413);
    const huge = "a".repeat(5000);
    expect((await post(base, "/hooks/github", huge, ghHeaders(huge))).status).toBe(413);
  });

  it("returns 404, 405 and serves /healthz", async () => {
    await start();
    expect((await post(base, "/nope", "{}")).status).toBe(404);
    expect((await fetch(`${base}/hooks/github`)).status).toBe(405);
    const health = await fetch(`${base}/healthz`);
    expect(health.status).toBe(200);
    expect(await health.json()).toMatchObject({ status: "ok" });
  });

  it("shared-secret auth and invalid JSON", async () => {
    await start();
    expect((await post(base, "/hooks/token", "{}", { "x-webhook-token": "wrong" })).status).toBe(
      401,
    );
    expect((await post(base, "/hooks/token", "{", { "x-webhook-token": TOKEN })).status).toBe(400);
    expect(
      (await post(base, "/hooks/token", '{"ok":1}', { "x-webhook-token": TOKEN })).status,
    ).toBe(200);
  });

  it("async mode replies 202 and processes in the background", async () => {
    await start("async");
    const res = await post(base, "/hooks/github", issueBody, ghHeaders(issueBody));
    expect(res.status).toBe(202);
    expect(res.json).toMatchObject({ status: "accepted" });
    await relay.drain(5000);
    expect(results).toHaveLength(1);
    expect(results[0]?.status).toBe("delivered");
  });

  it("never logs secrets, tokens, webhook URLs or signature headers", async () => {
    await start();
    const h = ghHeaders(issueBody);
    await post(base, "/hooks/github", issueBody, h);
    await post(base, "/hooks/github", issueBody, { ...h, "x-hub-signature-256": "sha256=bad" });
    await post(base, "/hooks/token", "{}", { "x-webhook-token": TOKEN });
    // Force a failing delivery so error paths are logged too.
    mock.respond([{ status: 500, body: `echo ${SLACK_PATH}` }]);
    await post(base, "/hooks/github", issueBody, ghHeaders(issueBody));
    const text = logs.text();
    expect(text.length).toBeGreaterThan(0);
    for (const secret of [
      GH_SECRET,
      TOKEN,
      "dest-token-should-not-leak",
      SLACK_PATH,
      h["x-hub-signature-256"],
    ]) {
      expect(text).not.toContain(secret);
    }
    expect(text).not.toContain(h["x-hub-signature-256"].slice(7));
  });

  it("strips credential headers from the template context", async () => {
    await start();
    const result = await post(base, "/hooks/token", '{"a":1}', {
      "x-webhook-token": TOKEN,
      authorization: "Basic abc",
    });
    expect(result.status).toBe(200);
    const audit = (await readJsonl(join(dir, "audit.jsonl"))) as { message: unknown }[];
    expect(JSON.stringify(audit)).not.toContain(TOKEN);
  });
});

describe("parsePayload", () => {
  it("handles JSON, form-encoded (incl. GitHub payload field) and text", () => {
    expect(parsePayload(Buffer.from('{"a":1}'), "application/json")).toEqual({ a: 1 });
    expect(parsePayload(Buffer.from("a=1&b=2"), "application/x-www-form-urlencoded")).toEqual({
      a: "1",
      b: "2",
    });
    expect(
      parsePayload(
        Buffer.from(`payload=${encodeURIComponent('{"x":true}')}`),
        "application/x-www-form-urlencoded",
      ),
    ).toEqual({ x: true });
    expect(parsePayload(Buffer.from("hello"), "text/plain")).toEqual({ text: "hello" });
    expect(parsePayload(Buffer.alloc(0), "application/json")).toBeNull();
  });
});
