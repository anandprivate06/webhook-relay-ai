/**
 * Provider-agnostic LLM completion: OpenAI-compatible chat completions, Anthropic Messages, and a
 * mock provider for tests, demos and offline use. Keys come from config, which reads them from env.
 */
import type { ProviderConfig } from "../config.js";

export interface LlmRequest {
  system: string;
  prompt: string;
  timeoutMs: number;
}

export interface LlmProvider {
  readonly type: string;
  /** Return the model's raw text output. Throw on any failure. */
  complete(req: LlmRequest): Promise<string>;
}

export class LlmError extends Error {
  override name = "LlmError";
}

const MAX_RESPONSE_BYTES = 1_000_000;

async function postJson(
  url: string,
  headers: Record<string, string>,
  body: unknown,
  timeoutMs: number,
  fetchImpl: typeof fetch,
): Promise<unknown> {
  let res: Response;
  try {
    res = await fetchImpl(url, {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
      redirect: "error",
    });
  } catch (e) {
    const err = e as Error;
    if (err.name === "TimeoutError" || err.name === "AbortError") {
      throw new LlmError(`LLM request timed out after ${timeoutMs}ms`);
    }
    throw new LlmError(`LLM request failed: ${err.message}`);
  }
  const text = await res.text();
  if (text.length > MAX_RESPONSE_BYTES) throw new LlmError("LLM response too large");
  if (!res.ok) throw new LlmError(`LLM provider responded ${res.status}`);
  try {
    return JSON.parse(text);
  } catch {
    throw new LlmError("LLM provider returned non-JSON response");
  }
}

export function createProvider(cfg: ProviderConfig, fetchImpl: typeof fetch = fetch): LlmProvider {
  switch (cfg.type) {
    case "openai":
      return {
        type: "openai",
        async complete(req) {
          const headers: Record<string, string> = { ...(cfg.headers ?? {}) };
          if (cfg.apiKey) headers.authorization = `Bearer ${cfg.apiKey}`;
          const data = (await postJson(
            `${cfg.baseUrl}/chat/completions`,
            headers,
            {
              model: cfg.model,
              messages: [
                { role: "system", content: req.system },
                { role: "user", content: req.prompt },
              ],
              temperature: cfg.temperature,
              max_tokens: cfg.maxTokens,
              ...(cfg.jsonMode ? { response_format: { type: "json_object" } } : {}),
            },
            req.timeoutMs,
            fetchImpl,
          )) as { choices?: { message?: { content?: unknown } }[] };
          const content = data?.choices?.[0]?.message?.content;
          if (typeof content !== "string")
            throw new LlmError("OpenAI-compatible response had no message content");
          return content;
        },
      };
    case "anthropic":
      return {
        type: "anthropic",
        async complete(req) {
          const data = (await postJson(
            `${cfg.baseUrl}/v1/messages`,
            { "x-api-key": cfg.apiKey, "anthropic-version": cfg.anthropicVersion },
            {
              model: cfg.model,
              max_tokens: cfg.maxTokens,
              temperature: cfg.temperature,
              system: req.system,
              messages: [{ role: "user", content: req.prompt }],
            },
            req.timeoutMs,
            fetchImpl,
          )) as { content?: { type?: string; text?: unknown }[] };
          const text = (data?.content ?? [])
            .filter((b) => b?.type === "text" && typeof b.text === "string")
            .map((b) => b.text as string)
            .join("");
          if (!text) throw new LlmError("Anthropic response had no text content");
          return text;
        },
      };
    case "mock":
      return {
        type: "mock",
        async complete(req) {
          const wait = cfg.behavior === "timeout" ? req.timeoutMs + 50 : cfg.delayMs;
          if (wait > 0) {
            const timedOut = await new Promise<boolean>((resolve) => {
              const t = setTimeout(() => resolve(false), wait);
              const guard = setTimeout(() => {
                clearTimeout(t);
                resolve(true);
              }, req.timeoutMs);
              t.unref?.();
              guard.unref?.();
            });
            if (timedOut) throw new LlmError(`LLM request timed out after ${req.timeoutMs}ms`);
          }
          if (cfg.behavior === "fail") throw new LlmError("mock provider configured to fail");
          if (cfg.behavior === "invalid") return "this is not JSON";
          const r = cfg.response ?? {
            category: "other",
            priority: "low",
            summary: "Mock classification",
          };
          return typeof r === "string" ? r : JSON.stringify(r);
        },
      };
  }
}
