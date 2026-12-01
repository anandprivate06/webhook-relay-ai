#!/usr/bin/env node
/**
 * CLI: `webhook-relay-ai serve|check|sign`.
 */
import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { signGeneric, signGithub, signStripe } from "./auth/signature.js";
import { ConfigError, loadConfigFile } from "./config.js";
import { createLogger, Redactor } from "./logger.js";
import { createRelay, VERSION } from "./server.js";

const HELP = `webhook-relay-ai ${VERSION}
Receive webhooks, let an LLM classify/summarise/route them, and forward them anywhere.

Usage:
  webhook-relay-ai serve [-c relay.yaml]     Start the relay
  webhook-relay-ai check [-c relay.yaml]     Validate the config and exit
  webhook-relay-ai sign --preset <github|stripe|generic> [--secret-env NAME] [--file body.json]
                                             Print a signature header for a body (for testing)

Options:
  -c, --config <path>    Config file (default: relay.yaml, or $WEBHOOK_RELAY_CONFIG)
  -h, --help             Show help
  -v, --version          Show version

Secrets for 'sign' are read from the environment variable given by --secret-env
(default WEBHOOK_SECRET) so they do not end up in shell history.
`;

async function main(argv: string[]): Promise<number> {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      config: { type: "string", short: "c" },
      help: { type: "boolean", short: "h" },
      version: { type: "boolean", short: "v" },
      preset: { type: "string" },
      "secret-env": { type: "string" },
      file: { type: "string" },
      timestamp: { type: "string" },
    },
  });
  const cmd = positionals[0];
  if (values.version) {
    process.stdout.write(`${VERSION}\n`);
    return 0;
  }
  if (values.help || !cmd) {
    process.stdout.write(HELP);
    return cmd || values.help ? 0 : 1;
  }
  const configPath = values.config ?? process.env.WEBHOOK_RELAY_CONFIG ?? "relay.yaml";

  if (cmd === "check") {
    const { config } = await loadConfigFile(configPath);
    process.stdout.write(
      `ok: ${config.routes.length} route(s), ${Object.keys(config.destinations).length} destination(s), ${Object.keys(config.llm.providers).length} LLM provider(s)\n`,
    );
    return 0;
  }

  if (cmd === "serve") {
    const { config, secrets } = await loadConfigFile(configPath);
    const redactor = new Redactor();
    for (const s of secrets) redactor.add(s);
    const logger = createLogger({ level: config.logging.level, redactor });
    const relay = createRelay(config, { logger, secrets });
    await relay.listen();
    let stopping = false;
    const stop = async (signal: string) => {
      if (stopping) return;
      stopping = true;
      logger.info("shutting down", { signal });
      const closed = relay.close();
      await relay.drain(25_000);
      await closed;
      process.exit(0);
    };
    process.on("SIGINT", () => void stop("SIGINT"));
    process.on("SIGTERM", () => void stop("SIGTERM"));
    return -1; // keep running
  }

  if (cmd === "sign") {
    const secretEnv = values["secret-env"] ?? "WEBHOOK_SECRET";
    const secret = process.env[secretEnv];
    if (!secret) {
      process.stderr.write(`set ${secretEnv} to the signing secret\n`);
      return 2;
    }
    const body = values.file ? readFileSync(values.file) : readFileSync(0);
    const preset = values.preset ?? "github";
    if (preset === "github")
      process.stdout.write(`X-Hub-Signature-256: ${signGithub(secret, body)}\n`);
    else if (preset === "stripe") {
      const ts = values.timestamp ? Number(values.timestamp) : Math.floor(Date.now() / 1000);
      process.stdout.write(`Stripe-Signature: ${signStripe(secret, body, ts)}\n`);
    } else if (preset === "generic") {
      process.stdout.write(`X-Signature: sha256=${signGeneric(secret, body)}\n`);
    } else {
      process.stderr.write(`unknown preset ${preset}\n`);
      return 2;
    }
    return 0;
  }

  process.stderr.write(`unknown command: ${cmd}\n\n${HELP}`);
  return 1;
}

main(process.argv.slice(2)).then(
  (code) => {
    if (code >= 0) process.exitCode = code;
  },
  (err: unknown) => {
    if (err instanceof ConfigError) process.stderr.write(`${err.message}\n`);
    else process.stderr.write(`error: ${(err as Error).message}\n`);
    process.exitCode = 1;
  },
);
