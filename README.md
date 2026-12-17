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
| Payment: Create, Simulate (Sandbox) | `payments:create` |
| Payment: Get, Get Many | `payments:read` |
| Payment: Cancel | `payments:cancel` |
| Refund: Create | `refunds:create` (moves money: grant it only to workflows that must refund) |
| Refund: Get, Get Many, Get Refundable Amount | `refunds:read` |
| Balance: Get Many | `ledger:read` |
| Currency: Get Many | any key |

The credential test calls `GET /api/v1/currencies`. The key is only ever sent to the Liddie origin of the selected environment: requests do not follow redirects, and the key never appears in error messages.

## Operations

### Payment

- **Create**: create a payment. `Amount` is a **fiat** price in your display currency (USD or EUR), entered as a decimal string such as `49.90`. Choose the coin the payer pays in, or leave it empty to let the payer choose on the checkout page. The output contains `paymentId`, the crypto `amount` to pay, the `depositAddress` and `checkoutUrl`, the hosted checkout link to send the payer to.
- **Get**: read one payment by its 24-character ID. This is the source of truth before you fulfil an order.
- **Get Many**: list payments with filters (status, coin, creation window, search, abandoned checkouts). Creation dates and times are read in the workflow time zone and sent as exact UTC instants. Liddie lists at most 10,000 payments per query; with **Return All** on a larger result, the node stops with an error instead of silently returning a partial list, so narrow the date window.
- **Cancel**: cancel a payment that has received nothing yet.
- **Simulate (Sandbox)**: simulate a deposit (paid, partial, underpaid, overpaid, expire, cancel and more) on a sandbox payment. Refused with a production credential.

Amounts are validated before any request: up to 12 integer digits, 8 decimals and 15 significant digits, with no sign, exponent or separators, so the amount sent is exactly the amount entered. Every payment is created with an `Idempotency-Key`: set your order ID in **Idempotency Key**, or the node uses a key unique to the execution and item, so n8n's **Retry On Fail** never creates a second payment.

Each coin has a minimum payment amount. Below it, Liddie answers `400` with the code `AMOUNT_BELOW_MINIMUM` and the minimum (older deployments answer a bare `Payment creation failed`, which the node shows with a hint to use a larger amount or another coin).

### Refund

- **Create**: send part or all of a settled payment back to the payer. The amount is a crypto decimal string in the payment's currency, at most the refundable amount; the network fee is deducted from it. The idempotency key works as for payments. If Liddie answers `REFUND_FAILED_RETRY_NEW_KEY`, the earlier refund with that key failed without moving funds: retry with a new key.
- **Get**: read one refund (`pending`, `refunded` with `txHash`, or `failed`).
- **Get Many**: the refunds of a payment.
- **Get Refundable Amount**: how much of a payment can still be refunded.

### Currency

- **Get Many**: the coins your account can charge in.

### Balance

- **Get Many**: your balance per coin (`balance`, `reserved`, `available`, `pending`), as decimal strings.

Withdrawals, payouts, API keys and webhook settings are not available with an API key; they live in the Liddie dashboard, behind two-factor authentication.

### Use with AI agents

The Liddie node can be used as a tool by n8n AI agents. Refund > Create sends funds to the address it is given and cannot be reversed. Do not give an agent a credential whose key has the `refunds:create` scope unless a person or a fixed rule checks every refund: a prompt can steer an agent to any address. A read-only key (`payments:read`, `refunds:read`, `ledger:read`) is the safe choice for agents.

## Liddie Trigger

1. Add the **Liddie Trigger** node and select your credential. It must include the webhook signing secret: activation fails without it.
2. Copy the node's **Production URL** (or the **Test URL** while you build) into the Liddie dashboard, **Webhooks**, and save. Liddie API keys cannot change the webhook URL, so this step is done in the dashboard. Sandbox and production each have their own webhook URL and secret.
3. Choose the **Events** that start the workflow. Other verified events are acknowledged with `200` and ignored.

Every delivery is verified the way the official Liddie SDKs do it: `HMAC-SHA256(secret, "<timestamp>.<raw body>")` from the `x-liddie-sig` and `x-liddie-timestamp` headers, compared in constant time over the raw bytes received, with a 300-second replay window. A delivery with a missing, malformed, wrong or stale signature is answered `401` and starts nothing. A sandbox delivery (`livemode: false`) never starts a workflow that uses a production credential.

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

Events: `payment.confirming`, `payment.partially_paid`, `payment.finished`, `payment.expired`, `payment.cancelled`, `payment.cross_chain_processed`, `payment.repeat_deposit_processed`.

**Respond** controls when Liddie gets its answer:

- **Immediately**: as soon as the signature is verified.
- **When Last Node Finishes**: only once the workflow succeeds. A failed workflow answers an error, so Liddie retries the delivery. Use this when the workflow stores the order state, and keep the workflow under 10 seconds: Liddie retries slower answers, which produces duplicate deliveries.

### Handle webhooks safely

- A webhook is a notification, not proof. Before you ship an order, read the payment with **Liddie > Payment > Get** and check its `status` (`SWEPT` or `FINISHED` means settled).
- Check `underpaid` before you fulfil: `payment.finished` can carry `underpaid: true` when a short payment was settled.
- Webhook amounts are JSON numbers. For exact decimal strings (`amountExact`, `amountPaidExact`, `netAmountExact`), read the payment with **Payment > Get**.
- Liddie retries deliveries, and some events can arrive more than once. Deduplicate on `dedupeKey`, which is built from signed fields, for example with the **Remove Duplicates** node set to remove items seen in previous executions. `deliveryId` is an unsigned header.
- The per-payment IPN callback (`ipnCallbackUrl`) uses a different signature scheme and is not handled by this trigger. Leave it unset, or point it elsewhere.

## Example workflows

**Create a checkout link for a new order**

1. A trigger with the order (Webhook, form, shop node).
2. **Liddie** > Payment > Create: Amount `{{ $json.total }}`, Currency `LTC` (or empty), Additional Fields > Merchant Order ID and Idempotency Key `{{ $json.orderId }}`.
3. Send `{{ $json.checkoutUrl }}` to the customer.

**Mark orders as paid**

1. **Liddie Trigger**, Events `payment.finished`, Respond **When Last Node Finishes**.
2. **Remove Duplicates** on `{{ $json.dedupeKey }}` across executions.
3. **Liddie** > Payment > Get with `{{ $json.paymentId }}`.
4. **If** `status` is `SWEPT` or `FINISHED` and `underpaid` is false: mark the order paid in your system.

**Test end to end in the sandbox**

Use a Sandbox credential, create a payment of 30 USD or more, then **Liddie** > Payment > Simulate (Sandbox) with scenario **Paid**: the sandbox settles it within seconds and sends the signed `payment.finished` webhook to your trigger.

## Compatibility

- Requires n8n 1.x or later (community node API version 1).
- Tested with n8n 3.6.5 (`n8nio/n8n` Docker image), the n8n-node CLI 1.6 and n8n-workflow 3.6.

## Development

```bash
npm ci
npm run lint        # n8n-node lint
npm run typecheck   # tsc over nodes, credentials and tests
npm test            # vitest
npm run build       # n8n-node build
```

`scripts/sandbox-smoke.mjs` runs the built nodes against the live sandbox. It reads `LIDDIE_API_KEY` and `LIDDIE_WEBHOOK_SECRET` from the env file given as its first argument and never prints them. It is not part of the published package.

## Resources

- [Liddie API documentation](https://docs.liddie.io)
- [n8n community nodes documentation](https://docs.n8n.io/integrations/#community-nodes)

## Security

Report vulnerabilities to security@liddie.io. Please do not open a public issue. See [SECURITY.md](SECURITY.md).

## License

[MIT](LICENSE)
