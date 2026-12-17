# Changelog

All notable changes to this package are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the package uses
[semantic versioning](https://semver.org/).

## [0.1.0] - 2026-12-17

### Added

- Liddie API credential: sandbox or production environment, secret API key checked
  against the environment, optional webhook signing secret. Usable only by the Liddie
  nodes. Tested with `GET /api/v1/currencies`, sent only when the key matches the
  environment.
- Liddie node:
  - Payment: Create (with hosted checkout link and idempotency key), Get, Get Many
    (paged, with filters), Cancel, Simulate (Sandbox). Create and Get have a Simplify
    option.
  - Idempotency keys: a per-execution default, numbers from expressions accepted, a
    reused key that returns a different payment or refund is reported as an error, and
    an unknown outcome (timeout, network error, 5xx) names the key to retry with.
  - Refund Create and Payment Cancel are refused when the node runs as an AI agent tool,
    unless "Allow Use by AI Agents" is turned on.
  - Refund: Create, Get, Get Many, Get Refundable Amount.
  - Currency: Get Many.
  - Balance: Get Many.
- Liddie Trigger node: verifies the `x-liddie-sig` HMAC-SHA256 signature over the raw
  body with a 300-second replay window, answers 401 to invalid deliveries, filters by
  event and never starts a production workflow on a sandbox delivery.
- Tested against n8n 3.6.5 (`n8nio/n8n` Docker image) and the Liddie sandbox.
