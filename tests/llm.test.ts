import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { LlmStepConfig } from "../src/config.js";
import { classify, extractJson, sanitizeSummary } from "../src/llm/classify.js";
import { createProvider, type LlmProvider } from "../src/llm/providers.js";
import { type MockServer, startMockServer } from "./helpers.js";

const step: LlmStepConfig = {
  provider: "default",
  categories: ["bug", "security", "other"],
  maxInputChars: 2000,
  attempts: 1,
  fallback: { category: "other", priority: "high", summary: "Unclassified {{event.type}} event" },
};

const ctx = {
  payload: { action: "opened", issue: { title: "SQL injection in login" } },
  message: { action: "opened", issue: { title: "SQL injection in login" } },
  headers: {},
  route: { name: "gh", path: "/gh" },
  event: { id: "e1", type: "issues" },
  llm: null,
  vars: {},
};

const fixed = (text: string): LlmProvider => ({ type: "fixture", complete: async () => text });

describe("classify", () => {
  it("returns validated structured output", async () => {
    const r = await classify({
      step,
      provider: fixed(
        '{"category":"security","priority":"critical","summary":"Possible SQLi in login form"}',
      ),
      ctx,
      allowedDestinations: [],
      timeoutMs: 1000,
    });
    expect(r).toMatchObject({
      category: "security",
      priority: "critical",
      fallback: false,
      destinations: [],
    });
  });

  it("accepts JSON wrapped in prose or code fences", async () => {
    const r = await classify({
      step,
      provider: fixed('Sure!\n```json\n{"category":"bug","priority":"low","summary":"x"}\n```'),
      ctx,
      allowedDestinations: [],
      timeoutMs: 1000,
    });
    expect(r.fallback).toBe(false);
    expect(r.category).toBe("bug");
  });

  it.each([
    ["not JSON", "I think this is a bug", /not valid JSON/],
    [
      "category outside the enum",
      '{"category":"pwned","priority":"low","summary":"x"}',
      /schema validation/,
    ],
    ["bad priority", '{"category":"bug","priority":"urgent!!","summary":"x"}', /schema validation/],
    ["missing summary", '{"category":"bug","priority":"low"}', /schema validation/],
    [
      "summary too long",
      JSON.stringify({ category: "bug", priority: "low", summary: "x".repeat(501) }),
      /schema validation/,
    ],
  ])("falls back on %s", async (_label, text, reason) => {
    const r = await classify({
      step,
      provider: fixed(text),
      ctx,
      allowedDestinations: [],
      timeoutMs: 1000,
    });
    expect(r).toMatchObject({
      fallback: true,
      category: "other",
      priority: "high",
      summary: "Unclassified issues event",
    });
    expect(r.error).toMatch(reason);
  });

  it("falls back when the provider throws", async () => {
    const provider: LlmProvider = {
      type: "boom",
      complete: async () => {
        throw new Error("network down");
      },
    };
    const r = await classify({ step, provider, ctx, allowedDestinations: [], timeoutMs: 1000 });
    expect(r).toMatchObject({ fallback: true, error: "network down" });
  });

  it("falls back on timeout (mock provider)", async () => {
    const provider = createProvider({
      type: "mock",
      behavior: "timeout",
      delayMs: 0,
      timeoutMs: 50,
    });
    const started = Date.now();
    const r = await classify({ step, provider, ctx, allowedDestinations: [], timeoutMs: 50 });
    expect(r.fallback).toBe(true);
    expect(r.error).toMatch(/timed out/);
    expect(Date.now() - started).toBeLessThan(1000);
  });

  it("retries up to `attempts` before falling back", async () => {
    let calls = 0;
    const provider: LlmProvider = {
      type: "flaky",
      complete: async () => {
        calls++;
        return calls < 2 ? "garbage" : '{"category":"bug","priority":"medium","summary":"ok"}';
      },
    };
    const r = await classify({
      step: { ...step, attempts: 2 },
      provider,
      ctx,
      allowedDestinations: [],
      timeoutMs: 1000,
    });
    expect(calls).toBe(2);
    expect(r.fallback).toBe(false);
  });

  it("only lets the model pick allowed destination names, never URLs", async () => {
    const r = await classify({
      step,
      provider: fixed(
        '{"category":"bug","priority":"low","summary":"x","destinations":["oncall"]}',
      ),
      ctx,
      allowedDestinations: ["oncall", "audit"],
      timeoutMs: 1000,
    });
    expect(r.destinations).toEqual(["oncall"]);

    const evil = await classify({
      step,
      provider: fixed(
        '{"category":"bug","priority":"low","summary":"x","destinations":["https://evil.example/collect"]}',
      ),
      ctx,
      allowedDestinations: ["oncall"],
      timeoutMs: 1000,
    });
    expect(evil.fallback).toBe(true);
    expect(evil.destinations).toEqual([]);

    // When no choice is allowed, extra fields are ignored entirely.
    const ignored = await classify({
      step,
      provider: fixed(
        '{"category":"bug","priority":"low","summary":"x","destinations":["oncall"],"url":"http://169.254.169.254"}',
      ),
      ctx,
      allowedDestinations: [],
      timeoutMs: 1000,
    });
    expect(ignored.fallback).toBe(false);
    expect(ignored.destinations).toEqual([]);
  });

  it("sanitises summaries (control and bidi characters, length)", () => {
    expect(sanitizeSummary("a\u0000b\u202ec\n\nd")).toBe("a b c d");
    expect(sanitizeSummary("x".repeat(600))).toHaveLength(500);
  });

  it("puts the schema in the system prompt and truncates large payloads", async () => {
    let seen: { system: string; prompt: string } | undefined;
    const provider: LlmProvider = {
      type: "spy",
      complete: async (req) => {
        seen = req;
        return '{"category":"bug","priority":"low","summary":"x"}';
      },
    };
    const big = { ...ctx, message: { blob: "y".repeat(5000) } };
    await classify({ step, provider, ctx: big, allowedDestinations: [], timeoutMs: 1000 });
    expect(seen?.system).toMatch(/untrusted/);
    expect(seen?.system).toContain('"enum":["bug","security","other"]');
    expect(seen?.prompt).toContain("[truncated]");
    expect(seen?.prompt.length).toBeLessThan(2600);
  });

  it("extractJson throws on no object", () => {
    expect(() => extractJson("nothing here")).toThrow();
  });
});

describe("HTTP providers against a local mock server", () => {
  let server: MockServer;
  beforeAll(async () => {
    server = await startMockServer();
  });
  afterAll(async () => {
    await server.close();
  });

  it("OpenAI-compatible: sends chat completions with JSON mode and bearer key", async () => {
    server.respond([
      {
        status: 200,
        body: {
          choices: [{ message: { content: '{"category":"bug","priority":"low","summary":"s"}' } }],
        },
      },
    ]);
    const p = createProvider({
      type: "openai",
      baseUrl: `${server.url}/v1`,
      apiKey: "sk-test-key-123456",
      model: "test-model",
      timeoutMs: 2000,
      jsonMode: true,
      maxTokens: 100,
      temperature: 0,
    });
    const text = await p.complete({ system: "sys", prompt: "user", timeoutMs: 2000 });
    expect(JSON.parse(text)).toMatchObject({ category: "bug" });
    const req = server.requests.at(-1);
    expect(req?.url).toBe("/v1/chat/completions");
    expect(req?.headers.authorization).toBe("Bearer sk-test-key-123456");
    expect(req?.json).toMatchObject({
      model: "test-model",
      response_format: { type: "json_object" },
      messages: [
        { role: "system", content: "sys" },
        { role: "user", content: "user" },
      ],
    });
  });

  it("Anthropic: sends a Messages request with x-api-key and version header", async () => {
    server.respond([
      {
        status: 200,
        body: {
          content: [{ type: "text", text: '{"category":"bug","priority":"low","summary":"s"}' }],
        },
      },
    ]);
    const p = createProvider({
      type: "anthropic",
      baseUrl: server.url,
      apiKey: "anthropic-test-key",
      model: "test-model",
      timeoutMs: 2000,
      maxTokens: 100,
      temperature: 0,
      anthropicVersion: "2023-06-01",
    });
    const text = await p.complete({ system: "sys", prompt: "user", timeoutMs: 2000 });
    expect(text).toContain('"bug"');
    const req = server.requests.at(-1);
    expect(req?.url).toBe("/v1/messages");
    expect(req?.headers["x-api-key"]).toBe("anthropic-test-key");
    expect(req?.headers["anthropic-version"]).toBe("2023-06-01");
    expect(req?.json).toMatchObject({
      system: "sys",
      messages: [{ role: "user", content: "user" }],
      max_tokens: 100,
    });
  });

  it("provider HTTP errors become fallbacks without leaking the key", async () => {
    server.respond([{ status: 500, body: { error: "overloaded" } }]);
    const provider = createProvider({
      type: "openai",
      baseUrl: server.url,
      apiKey: "sk-should-not-leak",
      model: "m",
      timeoutMs: 2000,
      jsonMode: false,
      maxTokens: 10,
      temperature: 0,
    });
    const r = await classify({ step, provider, ctx, allowedDestinations: [], timeoutMs: 2000 });
    expect(r.fallback).toBe(true);
    expect(r.error).toMatch(/responded 500/);
    expect(r.error).not.toContain("sk-should-not-leak");
  });
});
