# Changelog

All notable changes to this package are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the package uses
[semantic versioning](https://semver.org/).

## [0.2.0] - Unreleased

### Added

- Currency > Get Minimum Order Amounts: the enforced minimum payment amount per coin, or
  for one coin, in USD or EUR (`GET /api/v1/min-orders`, public, sent without the API key
  to the credential's environment). Output: `currency`, `minimumAmount`, `minimumCurrency`,
  `minimumUsd`, `minAmountCryptoStr`. The fiat minimums are two-decimal strings
  (`"23.00"`, `"4.60"`), formatted without float arithmetic; one with more than two
  decimals is malformed, never rounded. The fee preview (`feeBps`) is neither sent nor
  returned. A figure missing from the answer (an older server) or malformed is `null`
  with a `warning`, never derived from another field. The operation needs a Liddie
  credential for its environment; the Currency list loads through the API key, and an
  empty Currency (all coins) works without it.
- Errors carry the API error `code`, the `httpCode` and the refusal's documented figures
  (`minimumAmount`, `minimumCurrency`, `minimumUsd`, `currency`, `amount`, `feeAmount`,
  `networkFee`, `required`, `available`, `limit`, `pending`, `status`, `amountPaid`,
  `field`, `host`), both on the n8n error and in the Continue On Fail output. The figures
  are nested under `errorDetails`, so a refused cancel's `status` never reads as a
  payment's. Only these fields, each checked for its shape, are passed on; any other key,
  and any figure holding the credential's key material, is dropped. Fiat minimums in
  figures are two-decimal strings too.
- `Retry-After` on a `429` or `5xx` (seconds or an HTTP date, at most one day) is shown as
  "Retry after N s." in the description and output as `retryAfterSeconds`.
- Payment > Create: a hint for `AMOUNT_BELOW_FEE` with the fee and amount, and the
  `AMOUNT_BELOW_MINIMUM` hint now names the minimum. Refund > Create: a hint for
  `AMOUNT_BELOW_FEE` with the network fee.

### Changed

- Payment > Create: a `503 SWEEP_COST_UNPRICED` or `503 URL_HOST_LOOKUP_FAILED` now says
  "No payment was created" with the retry delay, instead of "The payment may have been
  created": the API documents both as creating nothing. Every other `5xx`, including a
  `500` or `502` carrying one of those codes, keeps the unknown-outcome advice.

## [0.1.2] - 2026-12-17

### Changed

- README: the official Liddie x n8n banner in the header, replacing the logo; the same
  image is the repository's social preview.

## [0.1.1] - 2026-12-17

### Changed

- Liddie Trigger: the canvas subtitle shows the readable event name (for example
  "Payment Finished +2 more") instead of the raw event key.
- README: Liddie logo in the header.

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
  - Idempotency keys: a per-execution default, numbers from expressions accepted, and
    an unknown outcome (timeout, network error, 5xx) names the key to retry with. A
    reused key is an error only when the answer is another order (fiat amount or
    currency, order, customer or extra ID) or another refund (payment or destination); a
    refund amount rounded down to the coin's precision or a payment moved to another
    coin succeeds with a `warning` field.
  - Payment > Get Many refuses impossible filter dates and reads a repeated local hour
    as its first occurrence in every time zone.
  - Refund Create and Payment Cancel are refused when the node runs as an AI agent tool,
    unless "Allow Use by AI Agents" is turned on.
  - Refund: Create, Get, Get Many, Get Refundable Amount.
  - Currency: Get Many.
  - Balance: Get Many.
- Liddie Trigger node: verifies the `x-liddie-sig` HMAC-SHA256 signature over the raw
  body with a 300-second replay window, answers 401 to invalid deliveries, filters by
  event and never starts a production workflow on a sandbox delivery.
- Tested against n8n 3.6.5 (`n8nio/n8n` Docker image) and the Liddie sandbox.
