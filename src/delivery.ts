/**
 * Delivery with retries (exponential backoff with jitter, honouring Retry-After) and a
 * dead-letter JSONL file for events that could not be delivered.
 */
import type { RetryConfig } from "./config.js";
import { DeliveryError } from "./destinations/http-client.js";
import type { Destination, SendInput } from "./destinations/index.js";
import { SsrfError } from "./destinations/ssrf.js";
import { appendJsonl } from "./jsonl.js";
import type { Logger, Redactor } from "./logger.js";

export interface DeliveryOutcome {
  destination: string;
  ok: boolean;
  attempts: number;
  error?: string;
  deadLettered?: boolean;
}

export interface DeliveryDeps {
  logger: Logger;
  redactor: Redactor;
  deadLetterPath: string;
  sleep?: (ms: number) => Promise<void>;
  random?: () => number;
}

export const defaultSleep = (ms: number) =>
  new Promise<void>((resolve) => {
    setTimeout(resolve, ms);
  });

/**
 * Delay before retry number `retry` (1-based): base * 2^(retry-1), capped at max, with "equal
 * jitter" (between 50% and 100% of the value). A server-provided Retry-After wins, capped at max.
 */
export function backoffDelay(
  retry: number,
  cfg: RetryConfig,
  random: () => number = Math.random,
  retryAfterMs?: number,
): number {
  if (retryAfterMs !== undefined) return Math.min(retryAfterMs, cfg.maxDelayMs);
  const exp = Math.min(cfg.maxDelayMs, cfg.baseDelayMs * 2 ** (retry - 1));
  return Math.round(exp / 2 + random() * (exp / 2));
}

export function isRetryable(err: unknown): boolean {
  if (err instanceof SsrfError) return false;
  if (err instanceof DeliveryError) return err.retryable;
  // Network-level failures (ECONNREFUSED, ECONNRESET, DNS errors...) are worth retrying.
  return true;
}

export async function deliver(
  dest: Destination,
  input: SendInput,
  retry: RetryConfig,
  deps: DeliveryDeps,
): Promise<DeliveryOutcome> {
  const sleep = deps.sleep ?? defaultSleep;
  const random = deps.random ?? Math.random;
  let attempts = 0;
  let lastError: unknown;
  while (attempts < retry.attempts) {
    attempts++;
    try {
      await dest.send(input);
      deps.logger.info("delivered", {
        eventId: input.envelope.id,
        route: input.envelope.route,
        destination: dest.name,
        attempts,
      });
      return { destination: dest.name, ok: true, attempts };
    } catch (err) {
      lastError = err;
      const retryable = isRetryable(err);
      const willRetry = retryable && attempts < retry.attempts;
      deps.logger.warn("delivery attempt failed", {
        eventId: input.envelope.id,
        route: input.envelope.route,
        destination: dest.name,
        attempt: attempts,
        retryable,
        willRetry,
        error: (err as Error).message,
      });
      if (!willRetry) break;
      const retryAfter = err instanceof DeliveryError ? err.retryAfterMs : undefined;
      await sleep(backoffDelay(attempts, retry, random, retryAfter));
    }
  }

  const error = deps.redactor.redactString((lastError as Error)?.message ?? String(lastError));
  let deadLettered = false;
  try {
    await appendJsonl(deps.deadLetterPath, {
      failedAt: new Date().toISOString(),
      eventId: input.envelope.id,
      route: input.envelope.route,
      destination: dest.name,
      destinationType: dest.type,
      attempts,
      error,
      envelope: input.envelope,
    });
    deadLettered = true;
  } catch (e) {
    deps.logger.error("could not write dead-letter record", {
      eventId: input.envelope.id,
      destination: dest.name,
      error: (e as Error).message,
    });
  }
  deps.logger.error("delivery failed", {
    eventId: input.envelope.id,
    route: input.envelope.route,
    destination: dest.name,
    attempts,
    error,
    deadLettered,
  });
  return { destination: dest.name, ok: false, attempts, error, deadLettered };
}
