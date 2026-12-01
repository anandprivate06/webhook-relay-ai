# Changelog

All notable changes to this project are documented here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the project uses [Semantic Versioning](https://semver.org/).

## [Unreleased]

## [0.1.0] - 2026-12-01

### Added

- HTTP server (`node:http`) with routes defined in YAML, `${ENV}` interpolation and full config validation (`webhook-relay-ai check`).
- Authentication: GitHub `X-Hub-Signature-256`, Stripe `Stripe-Signature` with timestamp tolerance, generic HMAC `X-Signature` (sha1/sha256/sha512, hex/base64, optional signed timestamp), shared secret; constant-time comparisons; secret rotation.
- Replay protection: timestamp tolerance plus an in-memory seen-id cache keyed on the canonical recomputed HMAC, optional id header and payload path.
- Raw-body size cap (`413`) enforced before authentication and parsing.
- Pipeline steps: `filter` (safe expression language, no eval), `transform` (templates), `llm` (OpenAI-compatible, Anthropic, mock; JSON Schema validated output; fallback on error/timeout/invalid output), `route` (rules, defaults, LLM choice restricted to allowed destination names).
- Destinations: Slack, Discord, generic HTTP POST, email (optional `nodemailer`), JSONL file.
- Retries with exponential backoff, jitter and `Retry-After`; dead-letter JSONL file.
- SSRF guard for outbound HTTP (protocol allow-list, DNS-time private address blocking, no redirects).
- Loopback-only bind unless `allowNonLoopbackBind: true`.
- JSON logs with secret redaction, `/healthz`, CLI (`serve`, `check`, `sign`), Dockerfile and docker-compose example.

### Security

- The replay-cache key is derived from the recomputed HMAC rather than the raw signature header, so re-encoded signatures (case, whitespace, reordered or duplicated Stripe entries) cannot bypass replay protection.
