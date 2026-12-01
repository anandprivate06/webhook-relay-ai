/**
 * Destinations: Slack, Discord, generic HTTP POST, email (optional nodemailer) and JSONL file.
 *
 * Destination URLs and headers come only from configuration. Values that originate from the
 * webhook or the LLM are only ever placed inside message bodies, escaped for the target format.
 */
import type { DestinationConfig } from "../config.js";
import { appendJsonl } from "../jsonl.js";
import { renderString, renderValue } from "../template.js";
import { checkResponse, DeliveryError, postJson } from "./http-client.js";
import type { Resolver } from "./ssrf.js";

export interface EventEnvelope {
  id: string;
  route: string;
  receivedAt: string;
  llm: { category: string; priority: string; summary: string; fallback: boolean } | null;
  message: unknown;
}

export interface SendInput {
  envelope: EventEnvelope;
  /** Template context: payload, headers (credentials removed), route, event, message, llm, vars. */
  ctx: Record<string, unknown>;
}

export interface Destination {
  readonly name: string;
  readonly type: DestinationConfig["type"];
  send(input: SendInput): Promise<void>;
}

export interface MailTransport {
  sendMail(msg: { from: string; to: string; subject: string; text: string }): Promise<unknown>;
}

export interface DestinationDeps {
  /** Override DNS resolution for the SSRF guard (tests). */
  resolver?: Resolver;
  /** Build an SMTP transport. Defaults to nodemailer, loaded on demand. */
  createMailTransport?: (
    smtp: Extract<DestinationConfig, { type: "email" }>["smtp"],
  ) => Promise<MailTransport>;
}

const SLACK_MAX = 3000;
const DISCORD_MAX = 2000;

export function escapeSlack(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

export function escapeDiscord(s: string): string {
  // Neutralise mass mentions and markdown link syntax; allowed_mentions also blocks pings.
  return s.replace(/@(everyone|here)/g, "@\u200b$1").replace(/([[\]()])/g, "\\$1");
}

function defaultChatTemplate(ctx: Record<string, unknown>): string {
  return ctx.llm
    ? "*{{route.name}}* [{{llm.priority | upper}}] {{llm.category}}: {{llm.summary}}"
    : "*{{route.name}}*: webhook event {{event.id}} received";
}

function clip(s: string, max: number): string {
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}

async function defaultMailTransport(
  smtp: Extract<DestinationConfig, { type: "email" }>["smtp"],
): Promise<MailTransport> {
  let mod: {
    createTransport: (opts: unknown) => MailTransport;
    default?: { createTransport: (opts: unknown) => MailTransport };
  };
  try {
    // Optional peer dependency: only needed when an email destination is used.
    const specifier = "nodemailer";
    mod = await import(specifier);
  } catch {
    throw new DeliveryError(
      "email destination needs the optional 'nodemailer' package: npm install nodemailer",
      false,
    );
  }
  const createTransport = mod.createTransport ?? mod.default?.createTransport;
  if (!createTransport) throw new DeliveryError("could not load nodemailer.createTransport", false);
  return createTransport({
    host: smtp.host,
    port: smtp.port,
    secure: smtp.secure ?? false,
    ...(smtp.user ? { auth: { user: smtp.user, pass: smtp.pass ?? "" } } : {}),
  });
}

export function createDestination(
  name: string,
  cfg: DestinationConfig,
  deps: DestinationDeps = {},
): Destination {
  const timeoutMs = cfg.timeoutMs ?? 10_000;
  const net = (allowPrivateNetwork?: boolean) => ({
    timeoutMs,
    allowPrivateNetwork: allowPrivateNetwork ?? false,
    ...(deps.resolver ? { resolver: deps.resolver } : {}),
  });

  switch (cfg.type) {
    case "slack":
      return {
        name,
        type: cfg.type,
        async send({ ctx }) {
          const text = clip(
            renderString(cfg.template ?? defaultChatTemplate(ctx), ctx, { escape: escapeSlack }),
            SLACK_MAX,
          );
          const res = await postJson(cfg.url, { text }, net(cfg.allowPrivateNetwork));
          checkResponse(res, `slack destination '${name}'`);
        },
      };
    case "discord":
      return {
        name,
        type: cfg.type,
        async send({ ctx }) {
          const content = clip(
            renderString(cfg.template ?? defaultChatTemplate(ctx).replace(/\*/g, "**"), ctx, {
              escape: escapeDiscord,
            }),
            DISCORD_MAX,
          );
          const body = {
            content,
            allowed_mentions: { parse: [] as string[] },
            ...(cfg.username ? { username: cfg.username } : {}),
          };
          const res = await postJson(cfg.url, body, net(cfg.allowPrivateNetwork));
          checkResponse(res, `discord destination '${name}'`);
        },
      };
    case "http":
      return {
        name,
        type: cfg.type,
        async send({ envelope, ctx }) {
          const body =
            cfg.body !== undefined ? renderValue(cfg.body, { ...ctx, envelope }) : envelope;
          const res = await postJson(cfg.url, body, {
            ...net(cfg.allowPrivateNetwork),
            headers: cfg.headers ?? {},
          });
          checkResponse(res, `http destination '${name}'`);
        },
      };
    case "file":
      return {
        name,
        type: cfg.type,
        async send({ envelope, ctx }) {
          const record =
            cfg.template !== undefined ? renderValue(cfg.template, { ...ctx, envelope }) : envelope;
          try {
            await appendJsonl(cfg.path, record);
          } catch (e) {
            throw new DeliveryError(`file destination '${name}': ${(e as Error).message}`, true);
          }
        },
      };
    case "email": {
      let transport: Promise<MailTransport> | undefined;
      return {
        name,
        type: cfg.type,
        async send({ ctx }) {
          transport ??= (deps.createMailTransport ?? defaultMailTransport)(cfg.smtp);
          let t: MailTransport;
          try {
            t = await transport;
          } catch (e) {
            transport = undefined;
            throw e instanceof DeliveryError ? e : new DeliveryError((e as Error).message, false);
          }
          const subject = renderString(
            cfg.subject ??
              (ctx.llm
                ? "[{{llm.priority}}] {{route.name}}: {{llm.category}}"
                : "[{{route.name}}] webhook event"),
            ctx,
          )
            .replace(/[\r\n]+/g, " ")
            .slice(0, 250);
          const text = renderString(
            cfg.text ??
              (ctx.llm
                ? "{{llm.summary}}\n\nRoute: {{route.name}}\nEvent: {{event.id}}\n\n{{message | json}}"
                : "Route: {{route.name}}\nEvent: {{event.id}}\n\n{{message | json}}"),
            ctx,
          );
          const to = Array.isArray(cfg.to) ? cfg.to.join(", ") : cfg.to;
          try {
            await t.sendMail({ from: cfg.from, to, subject, text });
          } catch (e) {
            throw new DeliveryError(`email destination '${name}': ${(e as Error).message}`, true);
          }
        },
      };
    }
  }
}
