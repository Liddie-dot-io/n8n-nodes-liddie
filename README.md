<p align="center">
  <img src="https://raw.githubusercontent.com/Liddie-dot-io/n8n-nodes-liddie/main/assets/social-preview.png" alt="Liddie x n8n: crypto payments, refunds and signed webhooks in your workflows" width="640">
</p>

# @liddie/n8n-nodes-liddie

n8n community nodes for [Liddie](https://liddie.io), the crypto payment gateway. Accept Bitcoin, Ethereum, USDT, USDC and 20+ cryptocurrencies from your n8n workflows, and start workflows from signed payment webhooks.

The package has two nodes:

- **Liddie**: create and read payments, refunds, currencies and balances.
- **Liddie Trigger**: starts a workflow when Liddie sends a payment webhook. Every delivery is checked against its HMAC signature before anything runs.

It has no runtime dependencies.

[Installation](#installation) ·
[Credentials](#credentials) ·
[Operations](#operations) ·
[Trigger](#liddie-trigger) ·
[Example workflows](#example-workflows) ·
[Compatibility](#compatibility) ·
[Resources](#resources)

## Installation

In n8n, go to **Settings > Community Nodes**, select **Install**, enter `@liddie/n8n-nodes-liddie` and confirm. See the n8n [community nodes installation guide](https://docs.n8n.io/integrations/community-nodes/installation/).

For a self-hosted n8n where you install packages manually:

```bash
npm install @liddie/n8n-nodes-liddie
```

## Credentials

Create a **Liddie API** credential:

| Field | What to enter |
|-------|---------------|
| Environment | **Sandbox** (`https://sandbox.liddie.io`) for testing, **Production** (`https://api.liddie.io`) for real payments. |
| API Key | A secret key from the Liddie dashboard, **API Keys**. Sandbox keys start with `lid_test_`, production keys with `lid_live_`. A key of the other environment is refused before any request is sent. |
| Webhook Signing Secret | Only for the Liddie Trigger node. In the dashboard, **Webhooks**, rotate the secret and copy it here; it is shown once. |

Give the key only the scopes your workflows need:

| Operation | Key scope |
|-----------|-----------|
| Payment: Create, Simulate (Sandbox) | `payments:create` (plus `payments:read` when you set an Idempotency Key: the node reads the payment back to check it, see below) |
| Payment: Get, Get Many | `payments:read` |
| Payment: Cancel | `payments:cancel` |
| Refund: Create | `refunds:create` (moves money: grant it only to workflows that must refund) |
| Refund: Get, Get Many, Get Refundable Amount | `refunds:read` |
| Balance: Get Many | `ledger:read` |
| Currency: Get Many | any key |

The credential test calls `GET /api/v1/currencies` on the origin of the selected environment, and only when the key prefix matches it: a `lid_live_` key under Sandbox (or a `lid_test_` key under Production) is pointed at the reserved host name `api-key-does-not-match-environment.invalid`, which never resolves: the test fails with `ENOTFOUND` and the key is not sent anywhere. Check that the key prefix matches the environment when you see it.

The key is only ever sent to the Liddie origin of the selected environment: requests do not follow redirects, the key is removed from any server text before it is shown, and it never appears in error messages. The credential can only be used by the Liddie nodes: n8n refuses it to every other node, the HTTP Request node included, so a workflow cannot send the key to another host.

## Operations

### Payment

- **Create**: create a payment. `Amount` is a **fiat** price in your display currency (USD or EUR), entered as a decimal string such as `49.90`. Choose the coin the payer pays in, or leave it empty to let the payer choose on the checkout page. With **Simplify** on (the default) the output is `id`, `status`, `currency`, `amount` (the crypto amount to pay, as a decimal string; the fiat amount on an `AWAITING_CURRENCY` payment, which has no coin yet), `depositAddress`, `checkoutUrl` (the hosted checkout link to send the payer to), `merchantOrderId`, `expiresAt` and the `idempotencyKey` used. With Simplify off it is the full API answer (`paymentId`, `amount` as a JSON number, `feeAmount`, `netAmount`, `invoiceUrl` and more) plus `checkoutUrl` and `idempotencyKey`.
- **Get**: read one payment by its 24-character ID. This is the source of truth before you fulfil an order. With **Simplify** on the output is `id`, `status`, `currency`, `amount`, `amountPaid`, `netAmount` (exact decimal strings), `underpaidAmount`, `fiatAmount`, `fiatCurrency`, `checkoutUrl`, `merchantOrderId`, `createdAt` and `expiresAt`; turn it off for every field of the payment (`amountExact`, `txIds`, `confirmations`, `basis`, the fiat breakdown, `metadata` and more).
- **Get Many**: list payments with filters (status, coin, creation window, search, abandoned checkouts). Creation dates and times are read in the workflow time zone and sent as exact UTC instants: a date without a time means the whole day (from its first to its last millisecond), and a time that a daylight-saving change skips moves forward by the gap, as in the rest of n8n. Liddie lists at most 10,000 payments per query; with **Return All** on a larger result, the node stops with an error instead of silently returning a partial list, so narrow the date window. A payment repeated across two pages is returned once. **Limit** must be a whole number from 1 to 10,000.
- **Cancel**: cancel a payment that has received nothing yet.
- **Simulate (Sandbox)**: simulate a deposit (paid, partial, underpaid, overpaid, expire, cancel and more) on a sandbox payment. Refused with a production credential.

Amounts are validated before any request: up to 12 integer digits, 8 decimals and 15 significant digits, with no sign, exponent or separators, so the amount sent is exactly the amount entered. Order, customer and search references given as numbers by an expression are sent as their decimal text.

Each coin has a minimum payment amount: read it first with **Currency > Get Minimum Order Amounts**. When a create is refused, the node shows the API's message and code when the answer has them, with a hint for `AMOUNT_BELOW_MINIMUM` (the minimum, in your fiat) and `AMOUNT_BELOW_FEE` (the fee meets or exceeds the crypto amount, so the payment would net nothing: use a larger amount). When it has no code, the node adds a hint that the amount may be below the coin's minimum, among the other common causes.

### Errors and Continue On Fail

A refusal from Liddie becomes an n8n error with the API's message and code (`Minimum amount for USDT (TRC-20) is 10.00 USD [AMOUNT_BELOW_MINIMUM]`). With **Settings > On Error > Continue** the item is output instead, so a workflow can branch on it:

| Field | Content |
|---|---|
| `error` | The message. |
| `description` | What to do, including "Retry after N s." when Liddie sent a `Retry-After` header. |
| `code` | The API error code, such as `AMOUNT_BELOW_MINIMUM`, `AMOUNT_BELOW_FEE`, `PENDING_PAYMENTS_LIMIT` or `SWEEP_COST_UNPRICED`. Branch on it, never on the message. |
| `httpCode` | The HTTP status, as text (`"400"`). |
| `retryAfterSeconds` | On a `429` or `5xx` with a valid `Retry-After` header (seconds or an HTTP date, at most one day): the seconds to wait. |
| `errorDetails` | An object with the documented figures of the refusal, when it has any: `minimumAmount`, `minimumCurrency`, `minimumUsd` (`AMOUNT_BELOW_MINIMUM`); `currency`, `amount`, `feeAmount` (`AMOUNT_BELOW_FEE`); `limit`, `pending` (`PENDING_PAYMENTS_LIMIT`); `status`, `amountPaid` (cancel and refund refusals); `networkFee`, `required`, `available` (refund refusals); `field`, `host` (callback URL refusals). The fiat minimums (`minimumAmount`, `minimumUsd`) are two-decimal strings (`"23.00"`); crypto amounts are Liddie's exact decimal strings; counts are numbers. Absent when the refusal has no figures. |

The figures are nested under `errorDetails`, never placed beside `error`: a refused cancel carries the payment's `status` (`EXPIRED`), and at the top level an **If** on `{{ $json.status }}` could mistake the error item for a payment. Branch on `{{ $json.code }}` first, then read `{{ $json.errorDetails.status }}`.

Only these documented fields are passed on, each checked for its shape; any other key in Liddie's answer is dropped, and so is a figure that holds the credential's API key (with or without its `lid_test_`/`lid_live_` prefix). The same details are on the n8n error (`errorResponse`, figures under `errorDetails`) when the node stops.

### Idempotency keys and retries

Every payment and refund is created with an `Idempotency-Key`. Liddie answers a repeated key with the object it first created, so a retry cannot charge or pay twice.

- When **Idempotency Key** is empty, the node uses a key derived from the execution, the node, the run and the item. n8n's **Retry On Fail** and a loop that reaches the node again in the same execution behave correctly with it. **Re-running an execution from the Executions list starts a new execution, and so a new key**: Liddie cannot tell it is the same order, and creates a second payment or pays a second refund.
- To be safe across re-runs, set an explicit key that is stable for the business object: the order ID for **Payment > Create**, your refund request ID for **Refund > Create**. Use a key per refund, never per order: a second refund of the same order with the order ID as key would return the first refund instead of paying the second.
- A number from an expression (`{{ $json.refundRequestId }}` = `1042`) is sent as `1042`. A value that is neither text nor a number is refused, never replaced by the default key.
- A key reused by mistake is caught when the answer proves it. **Payment > Create** stops with an error when the returned payment is for another order: another fiat amount or fiat currency, or another `merchantOrderId`, `customerId` or `extraId`. With an explicit key the node reads the payment back for this check, which needs the `payments:read` scope. A different coin is not proof, because cross-chain processing changes a payment's coin: the node succeeds and adds a `warning` field.
- **Refund > Create** stops with an error only when the returned refund is for another payment (Liddie replayed that refund, and no new refund was made for this payment) or another destination address. A different amount is not proof: Liddie rounds a refund down to the coin's precision and returns the rounded amount. The node then succeeds with Liddie's `amount`, your `requestedAmount` and a `warning` saying that the amount was rounded down or that the key was already used for an earlier refund. The coin's precision is not checked before sending, because the API does not expose the coin's decimals to an API key: enter no more decimals than the coin has.

**When the outcome is unknown.** If **Payment > Create**, **Refund > Create** or **Payment > Cancel** ends with a timeout, a network error, a `5xx` or an answer of the wrong shape, Liddie may have completed it before the answer was lost. The error then says so and includes the Idempotency-Key that was used. Before you retry, check with **Payment > Get Many** (search by the merchant order ID) or **Refund > Get Many**, then retry with that same key in **Idempotency Key**: Liddie returns the existing object instead of creating another.

**When nothing was created.** Two `503` answers to **Payment > Create** are documented as creating nothing: `SWEEP_COST_UNPRICED` (the network fee cannot be priced right now) and `URL_HOST_LOOKUP_FAILED` (a callback host name could not be looked up right now). The error then starts with "No payment was created", gives the `Retry-After` delay, and says that a retry with the same Idempotency-Key is safe (n8n's **Retry On Fail** reuses it). Every other `5xx` on a create stays an unknown outcome, including a `500` or `502` that carries one of those two codes.

### Refund

- **Create**: send part or all of a settled payment back to the payer. The amount is a crypto decimal string in the payment's currency, at most the refundable amount; the network fee is deducted from it. A number is refused, because it may already have lost digits. Map `refundable` from **Refund > Get Refundable Amount**: it is Liddie's own cap, the net amount credited to you minus earlier refunds. `netAmountExact` from **Payment > Get** (Simplify off, or `netAmount` with Simplify on) is the net amount before refunds. Do not use the amount paid: the fee is not refunded, so it is above the cap. The output adds `requestedAmount` and, when Liddie's `amount` differs from it, a `warning`. The idempotency key works as described above; use one key per refund. If Liddie answers `REFUND_FAILED_RETRY_NEW_KEY`, the earlier refund with that key failed without moving funds: retry with a new key.
- **Get**: read one refund (`pending`, `refunded` with `txHash`, or `failed`).
- **Get Many**: the refunds of a payment.
- **Get Refundable Amount**: how much of a payment can still be refunded (`refundable`, a decimal string to use as the refund amount).

### Currency

- **Get Many**: the coins your account can charge in.
- **Get Minimum Order Amounts**: the smallest payment amount Liddie accepts per coin, in **Fiat Currency** (USD or EUR; use the one you charge in). Leave **Currency** empty for every coin, or pick one. One item per coin: `currency`, `minimumAmount` (the floor **Payment > Create** enforces, as a two-decimal string in `minimumCurrency`, such as `"23.00"`: that exact amount is accepted, one cent less is refused), `minimumCurrency`, `minimumUsd` (the same floor in USD, also two decimals) and `minAmountCryptoStr` (the floor in the coin at the current reference price; indicative, `null` when no price is known). It uses the public `GET /api/v1/min-orders` route of the credential's environment and sends no API key. Minimums move with network costs and prices, so read them right before creating a payment. A figure Liddie did not send, or sent in an unexpected shape (a fiat minimum with more than two decimals included: it is never rounded), is `null`, never derived from another field; when `minimumAmount` is missing (an older Liddie server) or malformed, or `minimumUsd` is malformed, the item has a `warning`. The operation still needs a Liddie credential, for its environment (Sandbox or Production origin). The **Currency** list is loaded through the credential's API key; leave **Currency** empty (all coins) and the operation works without that list. With EUR, a temporary exchange-rate outage answers `SWEEP_COST_UNPRICED` with a `Retry-After` delay; USD keeps working.

### Balance

- **Get Many**: your balance per coin (`balance`, `reserved`, `available`, `pending`), as decimal strings.

Withdrawals, payouts, API keys and webhook settings are not available with an API key; they live in the Liddie dashboard, behind two-factor authentication.

### Use with AI agents

The Liddie node can be used as a tool by n8n AI agents. **Refund > Create** sends funds to the address it is given and cannot be reversed, and **Payment > Cancel** ends a payment. Both are refused when the node runs as an agent tool, unless you turn on **Allow Use by AI Agents** on that node (shown only on the tool). Even then, do not give an agent a credential whose key has the `refunds:create` scope unless a person or a fixed rule checks every refund: a prompt can steer an agent to any address. A read-only key (`payments:read`, `refunds:read`, `ledger:read`) is the safe choice for agents.

## Liddie Trigger

1. Add the **Liddie Trigger** node and select your credential. It must include the webhook signing secret: activation fails without it.
2. Copy the node's **Production URL** (or the **Test URL** while you build) into the Liddie dashboard, **Webhooks**, and save. Liddie API keys cannot change the webhook URL, so this step is done in the dashboard. Sandbox and production each have their own webhook URL and secret.
3. Choose the **Events** that start the workflow. Other verified events are acknowledged with `200` and ignored.

Every delivery is verified the way the official Liddie SDKs do it: `HMAC-SHA256(secret, "<timestamp>.<raw body>")` from the `x-liddie-sig` and `x-liddie-timestamp` headers, compared in constant time over the raw bytes received, with a 300-second replay window. A delivery with a missing, malformed, wrong or stale signature is answered `401` and starts nothing. A sandbox delivery (`livemode: false`) never starts a workflow that uses a production credential.

The output `livemode` is `true` only with a Production credential and a body that does not say `livemode: false` (production bodies carry no `livemode` field). With a Sandbox credential it is always `false`.

The trigger outputs:

```json
{
  "event": "payment.finished",
  "paymentId": "6a0000000000000000000001",
  "dedupeKey": "6a0000000000000000000001:payment.finished:0.5",
  "deliveryId": "...",
  "livemode": true,
  "payload": { "...": "the signed webhook body" }
}
```

Events (as listed in the node, with the API value): Payment Confirming (`payment.confirming`), Payment Partially Paid (`payment.partially_paid`), Payment Finished (`payment.finished`), Payment Expired (`payment.expired`), Payment Cancelled (`payment.cancelled`), Payment Cross-Chain Processed (`payment.cross_chain_processed`), Payment Repeat Deposit Processed (`payment.repeat_deposit_processed`). The API also reserves `payment.confirmed` and `payment.failed`, which Liddie does not send in the current release; should it start to, they reach the workflow only with **All Events**.

**Respond** controls when Liddie gets its answer:

- **Immediately**: as soon as the signature is verified.
- **When Last Node Finishes**: only once the workflow succeeds. A failed workflow answers an error, so Liddie retries the delivery. Use this when the workflow stores the order state, and keep the workflow under 10 seconds: Liddie retries slower answers, which produces duplicate deliveries.

### Handle webhooks safely

- A webhook is a notification, not proof. Before you ship an order, read the payment with **Liddie > Payment > Get** and check its `status` (`SWEPT` or `FINISHED` means settled).
- Check `underpaid` before you fulfil: `payment.finished` can carry `underpaid: true` when a short payment was settled. The `underpaid` flag is part of the webhook body (`payload.underpaid` in the trigger output); **Payment > Get** has no such flag, only `underpaidAmount`.
- Webhook amounts are JSON numbers. For exact decimal strings, read the payment with **Payment > Get** (`amount`, `amountPaid` and `netAmount` with Simplify on; `amountExact`, `amountPaidExact` and `netAmountExact` with Simplify off).
- Liddie retries deliveries, and some events can arrive more than once. Deduplicate on `dedupeKey`, which is built from signed fields, for example with the **Remove Duplicates** node set to remove items seen in previous executions. `deliveryId` is an unsigned header.
- The per-payment IPN callback (`ipnCallbackUrl`) uses a different signature scheme and is not handled by this trigger. Leave it unset, or point it elsewhere.

## Example workflows

**Create a checkout link for a new order**

1. A trigger with the order (Webhook, form, shop node).
2. **Liddie** > Payment > Create: Amount `{{ $json.total }}`, Currency `LTC` (or empty), Additional Fields > Merchant Order ID and Idempotency Key `{{ $json.orderId }}` (the key needs the `payments:read` scope as well).
3. Send `{{ $json.checkoutUrl }}` to the customer.

**Mark orders as paid**

1. **Liddie Trigger**, Events `payment.finished`, Respond **When Last Node Finishes**.
2. **Remove Duplicates** on `{{ $json.dedupeKey }}` across executions.
3. **Liddie** > Payment > Get with `{{ $json.paymentId }}`.
4. **If** `{{ $json.status }}` (from Payment > Get) is `SWEPT` or `FINISHED` and `{{ $('Liddie Trigger').item.json.payload.underpaid }}` (from the signed webhook) is `false`: mark the order paid in your system, matching it by `{{ $json.merchantOrderId }}`.

**Test end to end in the sandbox**

Use a Sandbox credential, create a payment of 30 USD or more, then **Liddie** > Payment > Simulate (Sandbox) with scenario **Paid**: the sandbox settles it within seconds and sends the signed `payment.finished` webhook to your trigger.

## Compatibility

- Tested with n8n 3.6.5 (`n8nio/n8n` Docker image), the n8n-node CLI 1.6 and n8n-workflow 3.6. Older n8n versions are not tested. The credential restriction to the Liddie nodes and the **Allow Use by AI Agents** field need an n8n version that supports `restrictToSupportedNodes` and the `@tool` display option; 3.6.5 does.
- `n8n-workflow` is a peer dependency with the range `*`, as in n8n's own node template: n8n provides its own copy at runtime, so the range only matters to npm at install time, where a narrower range could make npm refuse to install the package beside an n8n that bundles another version.

## Development

```bash
npm ci
npm run lint          # n8n-node lint
npm run format:check  # prettier
npm run typecheck     # tsc over nodes, credentials and tests
npm test              # vitest
npm run build         # n8n-node build
npm run check         # all of the above
```

`scripts/sandbox-smoke.mjs` runs the built nodes against the live sandbox. It reads `LIDDIE_API_KEY` and `LIDDIE_WEBHOOK_SECRET` from the env file given as its first argument and never prints them. It is not part of the published package.

## Releasing

Releases are fully automatic: pushing a `vX.Y.Z` tag on `main` publishes that version to npm, with no manual approval step. Bump the version in `package.json`, add a `CHANGELOG.md` entry, commit on `main`, then tag the commit and push the tag.

What keeps a release in the right hands:

1. Only the Liddie-dot-io account can push to this repository and its tags; it has no collaborators.
2. The npm trusted publisher for `@liddie/n8n-nodes-liddie` is pinned to this repository, the `publish.yml` workflow and the `npm` environment, so no other repository, workflow or token can publish the package.
3. The workflow refuses a tag that does not match the `package.json` version or that points at a commit not on `main`. These checks catch mistakes; they are not an access control on their own.

## Resources

- [Liddie API documentation](https://docs.liddie.io)
- [n8n community nodes documentation](https://docs.n8n.io/integrations/#community-nodes)

## Security

Report vulnerabilities to security@liddie.io. Please do not open a public issue. See [SECURITY.md](SECURITY.md).

## License

[MIT](LICENSE)
