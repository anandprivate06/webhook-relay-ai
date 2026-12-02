# Security policy

webhook-relay-ai sits on the boundary between the internet and your internal tools, so security reports are very welcome.

## Supported versions

| Version | Supported |
|---|---|
| 0.1.x | Yes |

## Reporting a vulnerability

Please **do not open a public issue**. Use GitHub's private vulnerability reporting ("Report a vulnerability" under the repository's Security tab). Contact email: hello@vexlari.tech.

Include the version, a minimal config (with secrets replaced by `${ENV}` references), the request that triggers the problem, and the impact you expect. We aim to acknowledge reports within 7 days. There is no bug bounty.

## Scope

Especially interesting:

- Signature verification bypasses, timing leaks, replay-cache bypasses
- SSRF guard bypasses (DNS rebinding, address encodings, redirects)
- Ways for webhook payloads or LLM output to choose delivery targets, headers or URLs
- Secrets appearing in logs, dead-letter files or outbound messages
- Template or expression injection, prototype pollution, ReDoS
- Denial of service with small inputs

Out of scope: issues that need a malicious config file or control of environment variables, `auth: { type: none }` routes, destinations with `allowPrivateNetwork: true` reaching private addresses, and prompt injection that only changes the category, priority or summary within the allowed values (this is expected; route on rules you control).

## Hardening checklist for operators

- Keep the default loopback bind and put a TLS reverse proxy in front.
- Use long random secrets (`openssl rand -hex 32`) and rotate them with the list form of `secret`.
- Leave `allowPrivateNetwork` off unless a destination is an internal service you trust.
- Restrict file permissions on the config, `file` destination outputs and the dead-letter file (created `0600`).
- Use `transform` to drop sensitive fields before an `llm` step.
