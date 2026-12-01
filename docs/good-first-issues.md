# Good first issues

Each item below is scoped to be doable in a few hours by someone new to the codebase. Every change must keep `npm run check` green and add offline tests. Comment on the matching GitHub issue before starting so work is not duplicated.

---

### 1. `replay-dlq` CLI command

**Context:** Failed deliveries are appended to the dead-letter JSONL file (`src/delivery.ts`), but there is no way to re-send them.

**Acceptance criteria**
- `webhook-relay-ai replay-dlq -c relay.yaml [--destination name] [--dry-run]` reads `delivery.deadLetterPath` and re-delivers each entry's `envelope` to its `destination` using `deliver()`.
- Successful entries are removed; failures stay (write to a temp file and rename atomically).
- `--dry-run` prints what would be sent.
- Tests against a local mock server.

**Pointers:** `src/cli.ts`, `src/delivery.ts`, `src/jsonl.ts`, `tests/destinations.test.ts`.

---

### 2. Slack request-signing preset

**Context:** Slack signs requests with `X-Slack-Signature: v0=<hex>` over `v0:<timestamp>:<body>` and `X-Slack-Request-Timestamp`.

**Acceptance criteria**
- `auth: { type: hmac, preset: slack, secret }` verifies Slack signatures with timestamp tolerance.
- Replay key derived from the recomputed HMAC (see `replayKey` in `signature.ts`).
- Tests: valid, tampered, stale, missing header, upper-case hex replay.

**Pointers:** `src/auth/signature.ts`, `src/config.ts` (`parseAuth`), `tests/signature.test.ts`.

---

### 3. Standard Webhooks / Svix preset

**Context:** [Standard Webhooks](https://www.standardwebhooks.com/) uses `webhook-id`, `webhook-timestamp`, `webhook-signature: v1,<base64>` over `id.timestamp.body` with a base64 `whsec_` secret.

**Acceptance criteria**
- `preset: standard-webhooks` implemented per the spec, including multiple space-separated signatures.
- `webhook-id` is used as a replay key automatically.
- Tests with vectors computed independently (e.g. with `openssl`), noted in a comment.

**Pointers:** `src/auth/signature.ts`, `src/server.ts` (replay keys).

---

### 4. Prometheus `/metrics` endpoint

**Context:** Operators need counters for accepted/rejected requests, LLM fallbacks and delivery failures.

**Acceptance criteria**
- Optional `server.metrics: true` exposes `GET /metrics` in Prometheus text format, no new dependency.
- Counters: `requests_total{route,status}`, `llm_fallback_total{route}`, `deliveries_total{destination,ok}`, gauge `in_flight`.
- Labels never include secrets or payload data.

**Pointers:** `src/server.ts`, `src/pipeline.ts`, `RelayOptions.onResult`.

---

### 5. Microsoft Teams destination

**Context:** Teams incoming webhooks / Workflows accept a JSON message card.

**Acceptance criteria**
- `type: teams` destination with `url`, `template?`; posts a minimal valid payload.
- Values are escaped for Teams markdown; SSRF guard applies (`postJson`).
- Tests against the local mock server.

**Pointers:** `src/destinations/index.ts`, `src/config.ts` (`parseDestination`), `tests/destinations.test.ts`.

---

### 6. `matchesGlob` operator for expressions

**Context:** Users want `payload.ref matchesGlob "refs/heads/release/*"` without regexes (which we avoid for ReDoS reasons).

**Acceptance criteria**
- New `matchesGlob` word operator supporting `*` and `?` only, implemented without building a `RegExp` from user input (linear-time matcher).
- Tests including pathological patterns (`a*a*a*a*b` on long input) finishing quickly.
- README expression section updated.

**Pointers:** `src/expr.ts` (`WORD_OPS`, `evaluate`), `tests/expr-template.test.ts`.

---

### 7. `--log-format pretty` for local development

**Context:** JSON logs are great in production but hard to read locally.

**Acceptance criteria**
- `serve --log-format pretty` prints `time level msg key=value ...`, still redacted.
- Default stays JSON.

**Pointers:** `src/logger.ts` (`createLogger`), `src/cli.ts`.

---

### 8. Config hot reload on SIGHUP

**Context:** Restarting drops the in-memory replay cache.

**Acceptance criteria**
- On `SIGHUP`, reload and validate the config; on error keep the old one and log the problems.
- Replay caches are kept for routes whose path is unchanged.
- Test via a programmatic `reload(config)` method on the relay.

**Pointers:** `src/server.ts` (`createRelay`, `routes` map), `src/cli.ts`.

---

### 9. Per-route rate limit

**Context:** A noisy sender can flood the LLM provider and run up costs.

**Acceptance criteria**
- `routes[].rateLimit: { perMinute: 60 }` token bucket; over-limit requests get `429` with `Retry-After` **after** authentication (so unauthenticated floods do not consume a sender's budget).
- Tests with an injected clock (`RelayOptions.now`).

**Pointers:** `src/server.ts`, `src/config.ts`.

---

### 10. JSON Schema for the config file

**Context:** Editor autocompletion for `relay.yaml` would help new users.

**Acceptance criteria**
- `schema/relay.schema.json` describing the config, referenced in `examples/relay.yaml` via `# yaml-language-server: $schema=...`.
- A test validates both example configs against it with Ajv (already a dependency).

**Pointers:** `src/config.ts` (types and defaults), `examples/`.

---

### 11. `default` template filter that falls back to another path

**Context:** `{{ a | default:"x" }}` only supports literals. Users want `{{ payload.issue.title | or:payload.pull_request.title }}`.

**Acceptance criteria**
- New `or:<path>` filter that looks up another path when the value is empty.
- Path validated at config load (forbidden segments rejected).
- Tests and README update.

**Pointers:** `src/template.ts` (`parseTag`, `applyFilters`).

---

### 12. Example configs for common senders

**Context:** Copy-pasteable recipes lower the barrier to entry.

**Acceptance criteria**
- `examples/recipes/` with configs for GitHub issues triage, Stripe disputes, and a generic alerting webhook (e.g. Grafana with shared secret).
- A test loads every file in `examples/` with `loadConfigFromString` and placeholder env values.

**Pointers:** `examples/relay.yaml`, `tests/config.test.ts`.

---

### 13. Discord embeds option

**Context:** Discord embeds look better than plain content for triaged events.

**Acceptance criteria**
- `embed: true` on Discord destinations sends one embed with title (category), description (summary) and a colour per priority.
- `allowed_mentions` stays `{ parse: [] }`; text is escaped.
- Tests against the local mock server.

**Pointers:** `src/destinations/index.ts`.
