# Contributing to webhook-relay-ai

Thanks for helping! Small, focused pull requests are easiest to review.

## Setup

```bash
npm ci
npm run check      # lint + typecheck + tests + build
```

Requires Node.js 20 or newer. Individual commands:

| Command | What it does |
|---|---|
| `npm run lint` / `npm run lint:fix` | Biome lint and format check / auto-fix |
| `npm run typecheck` | `tsc --noEmit` in strict mode |
| `npm test` | Vitest, fully offline |
| `npm run build` | Compile `src/` to `dist/` |

## Ground rules

- **Tests run offline.** No API keys, no internet. LLM providers are tested with the `mock` provider, fixture providers, or a local HTTP server on `127.0.0.1` (see `tests/helpers.ts`). Destinations are tested against local mock servers with `allowPrivateNetwork: true`.
- **Security-sensitive code needs tests for the failure path.** Anything in `src/auth/`, `src/destinations/ssrf.ts`, `src/destinations/http-client.ts`, `src/llm/classify.ts` or the logger must come with tests showing what is rejected, not only what is accepted.
- **LLM output stays untrusted.** New features must not let model output choose URLs, headers, file paths or templates.
- **Never log secrets.** Use the logger (`src/logger.ts`); register new secret config fields in `collectSecrets` in `src/config.ts`.
- **Keep runtime dependencies minimal.** Adding a dependency needs a reason in the PR description. Optional integrations should be optional peer dependencies loaded on demand (see email/nodemailer).
- **Config changes** go through `normalizeConfig` in `src/config.ts` with a clear error message, a default, a README entry and a test.

## Project layout

```
src/
  server.ts            HTTP server, body cap, auth, replay, hand-off to pipeline
  config.ts            YAML loading, ${ENV} interpolation, validation, defaults
  pipeline.ts          filter -> transform -> llm -> route, then delivery
  expr.ts              safe expression language (filters, rules)
  template.ts          {{ path | filter }} templates
  auth/signature.ts    GitHub / Stripe / generic HMAC, shared secret
  auth/replay.ts       seen-id cache
  llm/providers.ts     OpenAI-compatible, Anthropic, mock
  llm/classify.ts      prompt building, JSON Schema validation, fallback
  destinations/        Slack, Discord, HTTP, email, file; SSRF guard; HTTP client
  delivery.ts          retries, backoff, dead-letter file
  logger.ts            JSON logs with redaction
  cli.ts               serve / check / sign
tests/                 vitest suites
examples/              example configs, docker-compose
```

## Commits and pull requests

- Use [Conventional Commits](https://www.conventionalcommits.org/) (`feat:`, `fix:`, `docs:`, `test:`, `chore:`).
- Update `CHANGELOG.md` under "Unreleased" for user-visible changes.
- CI must pass (lint, typecheck, tests on Node 20 and 22, build, Docker build).

Looking for a first task? See [docs/good-first-issues.md](docs/good-first-issues.md).

By contributing you agree that your contributions are licensed under the Apache-2.0 license, and you agree to follow the [Code of Conduct](CODE_OF_CONDUCT.md).
