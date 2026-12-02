# webhook-relay-ai

**Receive any webhook, let an LLM classify, summarise and route it, and forward it anywhere. Self-hosted, one small Node process.**

```
GitHub / Stripe / anything ──► verify signature ──► filter ──► transform ──► LLM triage ──► route ──► Slack · Discord · HTTP · email · JSONL
                                (HMAC, replay)                              (category,             (retries, backoff,
                                                                             priority, summary)      dead-letter file)
```

> Not yet published to npm; install from GitHub as shown below. The npm package name will be confirmed at the first release.

## Why

Most teams end up with a pile of webhooks (CI, billing, alerts, issue trackers) shoved into one noisy channel. Getting the important ones to the right place usually means a hosted automation service, or glue code that skips signature checks. webhook-relay-ai is a single self-hosted process that:

- **verifies** every request properly: constant-time HMAC checks over the raw body, GitHub/Stripe/generic presets, timestamp tolerance and a replay cache;
- **triages** with any LLM you choose (OpenAI-compatible, Anthropic, or an offline mock), with output validated against a JSON Schema and a safe fallback when the model fails or times out;
- **routes** on plain rules (`llm.priority == "critical"`), not on whatever the model says: the LLM can only pick from destination *names* you allow, never URLs;
- **delivers** with retries, exponential backoff and a dead-letter file, behind an SSRF guard.

It has two runtime dependencies (`yaml`, `ajv`). No telemetry, no database.

## Install

Requires Node.js 20 or newer.

```bash
npm install -g github:anandprivate06/webhook-relay-ai   # builds on install
# optional, only for email destinations:
npm install -g nodemailer
```

From source:

```bash
git clone https://github.com/anandprivate06/webhook-relay-ai.git && cd webhook-relay-ai
npm ci && npm run build
node dist/cli.js --help
```

Docker: see [Docker](#docker).

## 60-second quickstart

1. Copy the example config. It uses the offline `mock` LLM provider, so no API key is needed:

   ```bash
   cp examples/relay.yaml relay.yaml
   export GITHUB_WEBHOOK_SECRET="$(openssl rand -hex 32)"
   webhook-relay-ai check -c relay.yaml      # validates and exits
   webhook-relay-ai serve -c relay.yaml      # listens on 127.0.0.1:8787
   ```

2. Send it a signed GitHub-style event (the `sign` command reads the secret from `WEBHOOK_SECRET`):

   ```bash
   BODY='{"action":"opened","issue":{"title":"App crashes on save"},"repository":{"full_name":"acme/app"}}'
   SIG=$(printf '%s' "$BODY" | WEBHOOK_SECRET="$GITHUB_WEBHOOK_SECRET" webhook-relay-ai sign --preset github | cut -d' ' -f2)
   curl -s -X POST localhost:8787/hooks/github \
     -H 'content-type: application/json' -H 'x-github-event: issues' \
     -H "x-hub-signature-256: $SIG" -d "$BODY"
   # {"id":"...","status":"accepted"}
   cat data/events.jsonl
   ```

   Send the same request again and you get `409 {"error":"replayed"}`. Change one byte of the body and you get `401`.

3. Switch to a real model: uncomment the `openai` or `anthropic` provider in `relay.yaml`, set the API key env var, and point the `llm` step at it (`provider: openai`). Add a Slack destination and a rule, and you are done.

To receive real webhooks, put the relay behind a TLS-terminating reverse proxy or a tunnel; it binds to loopback by default.

## How it works

Each request goes through these stages, in order:

| Stage | What happens | Failure |
|---|---|---|
| Route match | Exact path match from `routes[].path` | `404` |
| Method | Only `POST` | `405` |
| Load shedding | More than `server.maxInFlight` events in progress | `503` |
| Body | Raw bytes read up to `maxBodyBytes` (checked against `Content-Length` first, then while streaming) | `413` |
| Auth | Signature/secret verified over the **raw** bytes, constant-time | `401` |
| Parse | JSON, form-encoded (incl. GitHub's `payload=` form) or `{ text }` | `400` on invalid JSON |
| Replay | Seen-id cache keyed on the canonical signature, plus optional id header / payload path | `409` |
| Accept | `202 {id}` (async, default) or `200 {result}` (`respond: sync`) | |
| Pipeline | `filter` → `transform` → `llm` → `route`, in the order you list them | |
| Delivery | All chosen destinations in parallel, each with retries; failures go to the dead-letter file | |

## Configuration reference

The config is YAML. Any string may reference environment variables with `${VAR}` or `${VAR:-default}`; a missing variable without a default is a config error. Write `$${` for a literal `${`. Inside flow maps (`{ ... }`) quote the value: `secret: "${MY_SECRET}"`.

### `server`

| Key | Default | Notes |
|---|---|---|
| `host` | `127.0.0.1` | Non-loopback addresses are refused unless `allowNonLoopbackBind: true`. |
| `allowNonLoopbackBind` | `false` | Explicit opt-in to listen on the network (needed in containers). |
| `port` | `8787` | |
| `maxBodyBytes` | `1048576` | Per-route override: `routes[].maxBodyBytes`. |
| `respond` | `async` | `async`: `202` right after auth. `sync`: wait and return the pipeline result. |
| `maxInFlight` | `100` | Above this, new requests get `503`. |
| `requestTimeoutMs` | `30000` | Node's request timeout (slow-client protection). |

`GET /healthz` returns `{"status":"ok","version":"0.1.0","inFlight":0}`.

### `routes[]`

```yaml
routes:
  - name: github                # unique, used in logs and envelopes
    path: /hooks/github         # unique; /healthz is reserved
    auth: { ... }               # required; use { type: none } to opt out explicitly
    maxBodyBytes: 262144        # optional
    replay: { ... } | false     # default: enabled, 24h TTL
    steps: [ ... ]
    destinations: [a, b]        # optional shorthand for a final route step with these defaults
```

#### `auth`

| Type | Config | Verifies |
|---|---|---|
| GitHub | `{ type: hmac, preset: github, secret }` | `X-Hub-Signature-256: sha256=<hex>` = HMAC-SHA256(secret, raw body) |
| Stripe | `{ type: hmac, preset: stripe, secret, toleranceSeconds: 300 }` | `Stripe-Signature: t=<ts>,v1=<hex>[,v1=...]` = HMAC-SHA256(secret, `ts.body`); rejects timestamps older or further in the future than the tolerance |
| Generic | `{ type: hmac, preset: generic, secret, header: x-signature, algorithm: sha256, encoding: hex, timestampHeader?, toleranceSeconds? }` | `<header>: [sha256=]<hex or base64>` = HMAC(secret, body), or HMAC(secret, `ts.body`) when `timestampHeader` is set |
| Shared secret | `{ type: shared-secret, header: authorization, prefix: "Bearer ", secret }` | Header value equals the secret |
| None | `{ type: none }` | Nothing. Only for trusted networks. |

`secret` may be a list to rotate secrets without downtime. HMAC secrets must be at least 16 characters. All comparisons use `crypto.timingSafeEqual`; a missing, malformed, wrong or stale signature is a `401`.

#### `replay`

```yaml
replay:
  ttlSeconds: 86400        # how long ids are remembered
  maxEntries: 100000       # memory bound; oldest evicted first
  idHeader: x-github-delivery   # optional
  idPath: payload.id            # optional, inside the signed body (e.g. Stripe event id)
```

For HMAC routes the relay always remembers a key derived from the **recomputed** HMAC (plus timestamp), so re-encoding a captured signature (upper-case hex, whitespace, reordered or duplicated Stripe entries) does not get past the cache. `idHeader` is not covered by GitHub's signature, so it only adds deduplication; `idPath` is covered. The cache is in memory and per process (see [Limitations](#limitations)). Set `replay: false` to disable.

### Steps

Steps run in the order listed. The template/expression context is:

| Name | Contents |
|---|---|
| `payload` (or `$`) | Parsed request body |
| `headers` | Lower-cased request headers, **with credential headers removed** (signature, authorization, cookie, the shared-secret header) |
| `route` | `{ name, path }` |
| `event` | `{ id, receivedAt, type }` (`type` from `x-github-event`, `x-event-type`, or `payload.type`) |
| `message` | What gets delivered; starts as `payload`, replaced by `transform` |
| `llm` | `{ category, priority, summary, destinations, fallback }` after an `llm` step, else `null` |

#### `filter`

```yaml
- filter: 'headers.x-github-event in ["issues", "pull_request"] && payload.action != "deleted"'
```

A small expression language, parsed once at startup, no `eval`:

- paths: `payload.issue.title`, `$.items[0].id`, `headers["x-github-event"]`, `headers.x-github-event`
- literals: `"str"`, `'str'`, numbers, `true`, `false`, `null`, `[list]`
- operators: `==` `!=` `<` `<=` `>` `>=` `&&` `||` `!` `in` `contains` `startsWith` `endsWith`, parentheses
- functions: `exists(x)`, `lower(x)`, `upper(x)`, `len(x)`, `string(x)`, `number(x)`

No regular expressions (avoids ReDoS); `__proto__`, `constructor` and `prototype` are rejected. If the filter is false, processing stops (status `filtered`).

#### `transform`

Replaces `message` with a rendered template (any JSON shape):

```yaml
- transform:
    repo: "{{payload.repository.full_name}}"
    title: "{{payload.issue.title | truncate:120}}"
    labels: "{{payload.issue.labels}}"      # a single tag keeps the original type (array here)
```

Template syntax: `{{ path | filter | filter:arg }}`. Filters: `json`, `upper`, `lower`, `trim`, `truncate:N`, `default:"text"`, `raw` (skip destination escaping).

#### `llm`

```yaml
- llm:
    provider: openai              # a key under llm.providers
    categories: [bug, incident, security, billing, other]   # default: a general list
    system: "You triage alerts for the payments team."     # optional, prepended to built-in rules
    prompt: "..."                 # optional template; {{input}} is the truncated JSON message
    maxInputChars: 12000
    attempts: 1                   # LLM calls before falling back
    timeoutMs: 15000              # default: provider timeout
    fallback:
      category: other             # must be in categories
      priority: medium            # low | medium | high | critical
      summary: "{{route.name}} event {{event.type}}"
```

The model must return one JSON object, validated with JSON Schema (Ajv):

```json
{ "category": "<one of categories>", "priority": "low|medium|high|critical", "summary": "<= 500 chars", "destinations": ["<allowed names>"] }
```

`destinations` is only part of the schema when a route step has `allowLlmChoice`. If the call errors, times out, returns non-JSON or fails the schema, the step uses `fallback` and sets `llm.fallback = true`, so you can route on it (`when: "llm.fallback"`). Summaries are stripped of control and bidi characters and capped at 500 characters.

#### `route`

```yaml
- route:
    mode: all                     # all: union of every matching rule; first: first match only
    rules:
      - when: 'llm.priority == "critical" || llm.category == "security"'
        to: [slack-oncall, pager]
      - when: 'payload.type startsWith "invoice."'
        to: [billing]
    default: [archive]            # used when no rule matched
    allowLlmChoice: [slack-dev, slack-product]   # names the model may add; never URLs
```

### `llm.providers`

| Type | Keys |
|---|---|
| `openai` | `baseUrl` (default `https://api.openai.com/v1`; any OpenAI-compatible server), `apiKey`, `model` (required), `timeoutMs` (20000), `jsonMode` (true: sends `response_format: json_object`; turn off for servers that do not support it), `maxTokens` (400), `temperature` (0), `headers` |
| `anthropic` | `apiKey`, `model` (required), `baseUrl` (default `https://api.anthropic.com`), `anthropicVersion` (`2023-06-01`), `timeoutMs`, `maxTokens`, `temperature` |
| `mock` | `response` (object returned as the model output), `behavior` (`ok`, `fail`, `timeout`, `invalid`), `delayMs` |

Model names are yours to choose; the relay does not pick or price models. LLM calls cost money per token on paid providers. Check your provider's current pricing, and use `filter` to keep noise away from the model.

### `destinations`

| Type | Keys | Sends |
|---|---|---|
| `slack` | `url`, `template?` | `{"text": ...}` to an incoming webhook. Interpolated values are escaped (`&`, `<`, `>`), so payloads cannot inject `<!channel>` or links. |
| `discord` | `url`, `template?`, `username?` | `{"content": ..., "allowed_mentions": {"parse": []}}` (no pings), markdown links and `@everyone` neutralised, 2000-char cap. |
| `http` | `url`, `headers?`, `body?` (template) | `POST` JSON. Default body is the envelope `{id, route, receivedAt, llm, message}`. |
| `email` | `smtp: {host, port, secure?, user?, pass?}`, `from`, `to`, `subject?`, `text?` | Via `nodemailer` (optional peer dependency). Newlines stripped from subjects. |
| `file` | `path`, `template?` | Appends one JSON line (file mode `0600`). |

Every destination accepts `timeoutMs` (10000) and `retry: {attempts, baseDelayMs, maxDelayMs}` to override `delivery.retry`. Slack, Discord and HTTP destinations accept `allowPrivateNetwork: true` (see [Security](#security-model)).

### `delivery`

```yaml
delivery:
  retry: { attempts: 5, baseDelayMs: 500, maxDelayMs: 30000 }
  deadLetterPath: ./data/dead-letter.jsonl
```

Retry delay for retry *n* is `min(maxDelayMs, baseDelayMs * 2^(n-1))` with jitter between 50% and 100%. A `Retry-After` header wins (capped at `maxDelayMs`). Retried: network errors, timeouts, `408`, `425`, `429`, `5xx`. Not retried: other `4xx`, SSRF blocks, missing `nodemailer`. When all attempts fail, one line is appended to the dead-letter file: `{failedAt, eventId, route, destination, destinationType, attempts, error, envelope}`.

## CLI

```
webhook-relay-ai serve [-c relay.yaml]    Start the relay (SIGINT/SIGTERM drain in-flight work, up to 25s)
webhook-relay-ai check [-c relay.yaml]    Validate config (all problems listed at once) and exit
webhook-relay-ai sign --preset github|stripe|generic [--secret-env NAME] [--file body] [--timestamp ts]
                                          Print a signature header for a body on stdin or --file
```

The config path defaults to `$WEBHOOK_RELAY_CONFIG` or `relay.yaml`.

## Library API

```ts
import { createRelay, loadConfigFile } from "webhook-relay-ai";

const { config, secrets } = await loadConfigFile("relay.yaml");
const relay = createRelay(config, {
  secrets,                       // extra values to redact from logs
  // providers: { default: myProvider },   // custom LlmProvider: { type, complete({system, prompt, timeoutMs}) }
  // destinations: { audit: myDestination }, // custom Destination: { name, type, send({envelope, ctx}) }
  onResult: (r) => console.log(r.status),
});
await relay.listen();
// later: await relay.close(); await relay.drain();
```

Also exported: `verifyRequest`, `signGithub`, `signStripe`, `signGeneric`, `classify`, `compilePredicate`, `renderValue`, `assertSafeUrl`, `isBlockedAddress`, `deliver`, `backoffDelay` and the config types.

## Docker

```bash
cd examples
export GITHUB_WEBHOOK_SECRET="$(openssl rand -hex 32)"
docker compose up --build
```

The image runs as the non-root `node` user. In a container the relay must listen on `0.0.0.0`, so `examples/relay.docker.yaml` sets `allowNonLoopbackBind: true`; the compose file publishes the port on `127.0.0.1` only, with a read-only root filesystem and all capabilities dropped. Put a TLS reverse proxy in front for public traffic.

## Security model

- **Authentication before parsing.** The raw body is read (with a size cap) and verified before it is parsed or logged. Constant-time comparisons everywhere.
- **Replay protection.** Timestamp tolerance (Stripe, generic with `timestampHeader`) plus a seen-id cache keyed on the canonical signature.
- **Loopback by default.** Binding to anything else requires `allowNonLoopbackBind: true`.
- **SSRF guard** on Slack, Discord and HTTP destinations: `http`/`https` only, no credentials in URLs, and every DNS answer must be a public address. Loopback, RFC 1918, CGNAT, link-local (including `169.254.169.254` metadata), ULA, multicast, reserved and IPv4-mapped/NAT64 forms are blocked. The check runs inside the socket's DNS lookup, so the address checked is the address connected to. Redirects are never followed. `allowPrivateNetwork: true` on a destination turns off the address check for that destination only (for internal services and the test suite).
- **LLM output is untrusted.** The model chooses from enums and writes a plain-text summary. It can add destinations only by *name*, only from `allowLlmChoice`, and the result is filtered again in code. It never supplies URLs, headers or templates. The system prompt tells it to treat the payload as data, but routing does not depend on it obeying.
- **Secrets stay out of logs.** Logs are JSON lines on stderr. Keys that look sensitive are replaced with `[REDACTED]`, and every configured secret (HMAC secrets, API keys, Slack/Discord webhook URLs and their paths, header values, SMTP password, and `${VAR}` values whose names look secret) is scrubbed from every logged string, including error messages and the dead-letter `error` field. Signature headers are never logged and are removed from the template context.

## Data handling

- Payloads are held in memory while processing. They are written to disk only by `file` destinations and the dead-letter file, which you configure; both are created with mode `0600`.
- When an `llm` step runs, the (truncated) message is sent to the provider you configured. Use `transform` before `llm` to drop fields you do not want to share, or use a local OpenAI-compatible server.
- Nothing is sent anywhere else. No telemetry, no analytics, no update checks.

## Limitations

- The replay cache is in memory: it resets on restart and is not shared between replicas. Within a single process it is bounded by `maxEntries`.
- Delivery retries happen in-process. If the process stops mid-retry, that delivery is lost (an `async` `202` has already been returned). There is no persistent queue yet.
- No tool to re-send dead-letter entries yet; the file is plain JSONL.
- Routes match exact paths only (no path parameters).
- Only HMAC and shared-secret schemes; no asymmetric signatures (e.g. Ed25519 used by some providers) yet.
- The expression language has no arithmetic or regex by design.
- The mock provider returns a fixed response; it is for wiring and tests, not a classifier.
- The Docker image and compose file are checked in CI (image build plus config check); they have not been load-tested.

## Roadmap

- `replay-dlq` command to re-deliver dead-letter entries
- Optional persistent queue (SQLite) for at-least-once delivery across restarts
- More presets: Slack request signing, Shopify, Twilio, Svix/Standard Webhooks, Linear
- Ed25519 signature verification
- Prometheus metrics endpoint
- Per-route rate limiting
- Hot reload of config on `SIGHUP`

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md) and [docs/good-first-issues.md](docs/good-first-issues.md). Security issues: [SECURITY.md](SECURITY.md).

## License

Apache-2.0. Copyright 2026 Anand Mishra.
