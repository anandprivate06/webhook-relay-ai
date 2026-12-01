/**
 * Per-route pipeline: filter -> transform -> llm -> route, then delivery to every chosen destination.
 */
import type {
  LlmStepConfig,
  RelayConfig,
  RetryConfig,
  RouteConfig,
  RouteStepConfig,
} from "./config.js";
import { type DeliveryDeps, type DeliveryOutcome, deliver } from "./delivery.js";
import type { Destination, EventEnvelope } from "./destinations/index.js";
import { compilePredicate } from "./expr.js";
import { classify, type LlmResult } from "./llm/classify.js";
import type { LlmProvider } from "./llm/providers.js";
import type { Logger } from "./logger.js";
import { renderValue } from "./template.js";

export type PipelineStatus = "filtered" | "delivered" | "partial" | "failed" | "no_destinations";

export interface PipelineResult {
  id: string;
  route: string;
  status: PipelineStatus;
  llm: LlmResult | null;
  destinations: DeliveryOutcome[];
}

export interface PipelineEvent {
  id: string;
  receivedAt: Date;
  payload: unknown;
  /** Lower-cased request headers with credential headers already removed. */
  headers: Record<string, string>;
}

type CompiledStep =
  | { kind: "filter"; test: (ctx: unknown) => boolean }
  | { kind: "transform"; template: unknown }
  | { kind: "llm"; cfg: LlmStepConfig }
  | {
      kind: "route";
      cfg: RouteStepConfig;
      rules: { test: (ctx: unknown) => boolean; to: string[] }[];
    };

export interface PipelineDeps {
  config: RelayConfig;
  providers: Record<string, LlmProvider>;
  destinations: Record<string, Destination>;
  logger: Logger;
  delivery: Omit<DeliveryDeps, "logger">;
}

function eventTypeHint(headers: Record<string, string>, payload: unknown): string {
  const h =
    headers["x-github-event"] ??
    headers["x-gitlab-event"] ??
    headers["x-event-type"] ??
    headers["x-event-key"];
  if (h) return h;
  if (payload && typeof payload === "object" && !Array.isArray(payload)) {
    const t =
      (payload as Record<string, unknown>).type ?? (payload as Record<string, unknown>).event;
    if (typeof t === "string") return t;
  }
  return "unknown";
}

export class RoutePipeline {
  private readonly steps: CompiledStep[];
  /** Destinations the LLM may pick for this route (union of every route step's allowLlmChoice). */
  readonly llmChoices: string[];

  constructor(
    readonly route: RouteConfig,
    private readonly deps: PipelineDeps,
  ) {
    this.steps = route.steps.map((s): CompiledStep => {
      if ("filter" in s) return { kind: "filter", test: compilePredicate(s.filter) };
      if ("transform" in s) return { kind: "transform", template: s.transform };
      if ("llm" in s) return { kind: "llm", cfg: s.llm };
      return {
        kind: "route",
        cfg: s.route,
        rules: s.route.rules.map((r) => ({ test: compilePredicate(r.when), to: r.to })),
      };
    });
    this.llmChoices = [
      ...new Set(route.steps.flatMap((s) => ("route" in s ? s.route.allowLlmChoice : []))),
    ];
  }

  async run(event: PipelineEvent): Promise<PipelineResult> {
    const { logger } = this.deps;
    const ctx: Record<string, unknown> = {
      payload: event.payload,
      headers: event.headers,
      route: { name: this.route.name, path: this.route.path },
      event: {
        id: event.id,
        receivedAt: event.receivedAt.toISOString(),
        type: eventTypeHint(event.headers, event.payload),
      },
      message: event.payload,
      llm: null,
      vars: {},
    };
    let llm: LlmResult | null = null;
    const chosen = new Set<string>();

    for (const step of this.steps) {
      switch (step.kind) {
        case "filter":
          if (!step.test(ctx)) {
            logger.info("event filtered", { eventId: event.id, route: this.route.name });
            return {
              id: event.id,
              route: this.route.name,
              status: "filtered",
              llm,
              destinations: [],
            };
          }
          break;
        case "transform":
          ctx.message = renderValue(step.template, ctx);
          break;
        case "llm": {
          const provider = this.deps.providers[step.cfg.provider];
          const providerCfg = this.deps.config.llm.providers[step.cfg.provider];
          const timeoutMs = step.cfg.timeoutMs ?? providerCfg?.timeoutMs ?? 20_000;
          if (!provider) throw new Error(`unknown provider ${step.cfg.provider}`);
          llm = await classify({
            step: step.cfg,
            provider,
            ctx,
            allowedDestinations: this.llmChoices,
            timeoutMs,
          });
          ctx.llm = {
            category: llm.category,
            priority: llm.priority,
            summary: llm.summary,
            destinations: llm.destinations,
            fallback: llm.fallback,
          };
          if (llm.fallback) {
            logger.warn("llm fallback used", {
              eventId: event.id,
              route: this.route.name,
              provider: step.cfg.provider,
              reason: llm.error,
            });
          } else {
            logger.info("llm classified", {
              eventId: event.id,
              route: this.route.name,
              category: llm.category,
              priority: llm.priority,
              durationMs: llm.durationMs,
            });
          }
          break;
        }
        case "route": {
          const matched: string[] = [];
          let any = false;
          for (const rule of step.rules) {
            if (rule.test(ctx)) {
              any = true;
              matched.push(...rule.to);
              if (step.cfg.mode === "first") break;
            }
          }
          for (const d of any ? matched : step.cfg.default) chosen.add(d);
          // LLM picks are names only and must be in this step's allow-list and configured.
          if (llm && !llm.fallback) {
            for (const d of llm.destinations) {
              if (step.cfg.allowLlmChoice.includes(d) && this.deps.destinations[d]) chosen.add(d);
            }
          }
          break;
        }
      }
    }

    const envelope: EventEnvelope = {
      id: event.id,
      route: this.route.name,
      receivedAt: event.receivedAt.toISOString(),
      llm: llm
        ? {
            category: llm.category,
            priority: llm.priority,
            summary: llm.summary,
            fallback: llm.fallback,
          }
        : null,
      message: ctx.message,
    };

    const targets = [...chosen]
      .map((n) => this.deps.destinations[n])
      .filter((d): d is Destination => !!d);
    if (targets.length === 0) {
      logger.info("no destinations matched", { eventId: event.id, route: this.route.name });
      return {
        id: event.id,
        route: this.route.name,
        status: "no_destinations",
        llm,
        destinations: [],
      };
    }

    const outcomes = await Promise.all(
      targets.map((d) =>
        deliver(d, { envelope, ctx }, this.retryFor(d.name), { ...this.deps.delivery, logger }),
      ),
    );
    const okCount = outcomes.filter((o) => o.ok).length;
    const status: PipelineStatus =
      okCount === outcomes.length ? "delivered" : okCount === 0 ? "failed" : "partial";
    return { id: event.id, route: this.route.name, status, llm, destinations: outcomes };
  }

  private retryFor(name: string): RetryConfig {
    const d = this.deps.config.destinations[name];
    return { ...this.deps.config.delivery.retry, ...(d?.retry ?? {}) } as RetryConfig;
  }
}
