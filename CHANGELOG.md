# Changelog

All notable changes to this package are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the package uses
[semantic versioning](https://semver.org/).

## [0.1.0] - 2026-12-17

### Added

- Liddie API credential: sandbox or production environment, secret API key checked
  against the environment, optional webhook signing secret. Tested with
  `GET /api/v1/currencies`.
- Liddie node:
  - Payment: Create (with hosted checkout link and idempotency key), Get, Get Many
    (paged, with filters), Cancel, Simulate (Sandbox).
  - Refund: Create, Get, Get Many, Get Refundable Amount.
  - Currency: Get Many.
  - Balance: Get Many.
- Liddie Trigger node: verifies the `x-liddie-sig` HMAC-SHA256 signature over the raw
  body with a 300-second replay window, answers 401 to invalid deliveries, filters by
  event and never starts a production workflow on a sandbox delivery.
- Tested against n8n 3.6.5 (`n8nio/n8n` Docker image) and the Liddie sandbox.
