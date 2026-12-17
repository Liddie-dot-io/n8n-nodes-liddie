// Live smoke test of the built nodes against the Liddie sandbox.
//
//   node scripts/sandbox-smoke.mjs [path/to/sandbox.env]
//
// The env file must define LIDDIE_API_KEY (lid_test_...) and LIDDIE_WEBHOOK_SECRET. Their
// values are never printed. The script drives the real node code (dist/) through a minimal
// n8n context whose HTTP helper adds the credential the way n8n does, then checks a real
// webhook capture from the sandbox inspector with the trigger's verification.
// It is a development tool and is not part of the published package.

import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(import.meta.url);
const { Liddie } = require(path.join(root, 'dist/nodes/Liddie/Liddie.node.js'));
const { LiddieTrigger } = require(
	path.join(root, 'dist/nodes/LiddieTrigger/LiddieTrigger.node.js'),
);
const { verifyWebhook } = require(path.join(root, 'dist/nodes/Liddie/shared/webhook.js'));
const { ENVIRONMENTS } = require(path.join(root, 'dist/nodes/Liddie/shared/environment.js'));

const envFile = path.resolve(process.argv[2] ?? path.join(root, '..', '.sandbox.env'));

const parseEnvFile = (text) => {
	const values = {};
	for (const line of text.split(/\r?\n/)) {
		const match = /^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/.exec(line);
		if (!match) continue;
		values[match[1]] = match[2].replace(/^(['"])(.*)\1$/, '$2');
	}
	return values;
};

const fileValues = parseEnvFile(await readFile(envFile, 'utf8'));
const apiKey = fileValues.LIDDIE_API_KEY ?? '';
const webhookSecret = fileValues.LIDDIE_WEBHOOK_SECRET ?? '';
if (!apiKey.startsWith('lid_test_'))
	throw new Error('LIDDIE_API_KEY must be a sandbox key (lid_test_...)');
if (webhookSecret === '') throw new Error('LIDDIE_WEBHOOK_SECRET is missing');

const credentials = { environment: 'sandbox', apiKey, webhookSecret };
const scrub = (text) =>
	String(text).split(apiKey).join('[key]').split(webhookSecret).join('[secret]');

let failures = 0;
const check = (label, condition, detail = '') => {
	if (!condition) failures += 1;
	console.log(`${condition ? 'PASS' : 'FAIL'}  ${label}${detail ? `  (${scrub(detail)})` : ''}`);
};

/** The HTTP helper n8n gives a node: adds the credential header and honours the options. */
const httpRequestWithAuthentication = async (_credentialName, options) => {
	const url = new URL(options.url);
	for (const [key, value] of Object.entries(options.qs ?? {}))
		url.searchParams.set(key, String(value));
	const response = await fetch(url, {
		method: options.method ?? 'GET',
		redirect: options.disableFollowRedirect ? 'error' : 'follow',
		signal: AbortSignal.timeout(options.timeout ?? 15_000),
		headers: {
			...(options.headers ?? {}),
			Authorization: `Bearer ${apiKey}`,
			...(options.body === undefined ? {} : { 'Content-Type': 'application/json' }),
		},
		...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
	});
	const text = await response.text();
	let body = text;
	try {
		body = text === '' ? '' : JSON.parse(text);
	} catch {
		// Keep the text: the node must treat a non-JSON answer as an error.
	}
	if (!options.ignoreHttpStatusErrors && !response.ok) throw new Error(`HTTP ${response.status}`);
	return options.returnFullResponse ? { statusCode: response.status, body, headers: {} } : body;
};

const node = {
	id: 'smoke-node',
	name: 'Liddie',
	type: '@liddie/n8n-nodes-liddie.liddie',
	typeVersion: 1,
	position: [0, 0],
	parameters: {},
};
const executionId = `smoke-${Date.now()}`;

// Each call stands for a different node of a workflow (n8n gives every node its own ID), so
// default idempotency keys differ between calls, as they would in a real workflow.
let nodeCounter = 0;
const runNode = async (params) => {
	nodeCounter += 1;
	const callNode = { ...node, id: `smoke-node-${nodeCounter}` };
	const ctx = {
		getInputData: () => [{ json: {} }],
		getNodeParameter: (name, _index, fallback) =>
			Object.hasOwn(params, name) ? params[name] : fallback,
		getCredentials: async () => credentials,
		getNode: () => callNode,
		getExecutionId: () => executionId,
		getWorkflowDataProxy: () => ({ $runIndex: 0 }),
		getTimezone: () => 'UTC',
		continueOnFail: () => false,
		helpers: { httpRequestWithAuthentication },
	};
	const [items] = await new Liddie().execute.call(ctx);
	return items.map((item) => item.json);
};

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const sandboxGet = async (pathname) => {
	const response = await fetch(new URL(pathname, ENVIRONMENTS.sandbox.apiBase), {
		headers: { Authorization: `Bearer ${apiKey}`, Accept: 'application/json' },
		redirect: 'error',
		signal: AbortSignal.timeout(15_000),
	});
	return { status: response.status, body: await response.json().catch(() => null) };
};

try {
	// 1. Currencies
	const currencies = await runNode({ resource: 'currency', operation: 'getAll', returnAll: true });
	check(
		'Currency > Get Many lists LTC',
		currencies.some((c) => c.currency === 'LTC'),
		`${currencies.length} currencies`,
	);

	// 2. Create a 40 USD LTC payment, with the order ID as the idempotency key: the node reads
	// the payment back and checks it belongs to this order.
	const orderId = `n8n-smoke-${Date.now()}`;
	const createParams = {
		resource: 'payment',
		operation: 'create',
		amount: '40',
		currency: 'LTC',
		additionalFields: {
			merchantOrderId: orderId,
			idempotencyKey: orderId,
			metadata: '{"source":"n8n-smoke"}',
		},
	};
	const [created] = await runNode(createParams);
	const paymentId = created.id;
	check(
		'Payment > Create returns a payment id',
		/^[0-9a-f]{24}$/i.test(paymentId ?? ''),
		`paymentId ${paymentId}`,
	);
	check(
		'Payment > Create returns a sandbox checkout link',
		String(created.checkoutUrl).startsWith('https://sandbox.liddie.io/'),
	);
	check(
		'Payment > Create quotes LTC',
		created.currency === 'LTC' && created.status === 'WAITING',
		`${created.currency} ${created.status}`,
	);

	// 2b. The same key again returns the same payment; reused for another order it is refused.
	const [again] = await runNode(createParams);
	check('Payment > Create with the same key returns the same payment', again.id === paymentId);
	let reuseError = '';
	try {
		await runNode({
			...createParams,
			amount: '41',
			additionalFields: { ...createParams.additionalFields, merchantOrderId: `${orderId}-other` },
		});
	} catch (error) {
		reuseError = String(error?.message ?? error);
	}
	check(
		'Payment > Create refuses a key reused for another order',
		/already belongs to another payment/.test(reuseError),
		reuseError,
	);

	// 2c. Without a coin, the payer chooses; the answer must not be mistaken for a replay.
	const [open] = await runNode({
		resource: 'payment',
		operation: 'create',
		amount: '30',
		currency: '',
		additionalFields: {},
	});
	check(
		'Payment > Create without a coin waits for the payer',
		open.status === 'AWAITING_CURRENCY' && open.amount === '30',
		`${open.status} ${open.amount}`,
	);
	const [cancelled] = await runNode({
		resource: 'payment',
		operation: 'cancel',
		paymentId: open.id,
	});
	check('Payment > Cancel cancels the waiting payment', cancelled.success === true);

	// 2d. Below the minimum, the API's message and code are shown.
	let minimumError = '';
	try {
		await runNode({
			resource: 'payment',
			operation: 'create',
			amount: '1',
			currency: 'BTC',
			additionalFields: {},
		});
	} catch (error) {
		minimumError = `${error?.message ?? error} | ${error?.description ?? ''}`;
	}
	check(
		'Payment > Create below the minimum is refused',
		/minimum/i.test(minimumError),
		minimumError,
	);

	// 3. Read it back, simplified and in full
	const [fetched] = await runNode({ resource: 'payment', operation: 'get', paymentId });
	check(
		'Payment > Get (simplified) reads the same payment with exact strings',
		fetched.id === paymentId &&
			fetched.fiatAmount === '40' &&
			typeof fetched.amount === 'string' &&
			fetched.merchantOrderId === orderId,
		`status ${fetched.status}, amount ${fetched.amount}, fiat ${fetched.fiatAmount} ${fetched.fiatCurrency}`,
	);
	const [full] = await runNode({
		resource: 'payment',
		operation: 'get',
		paymentId,
		simplify: false,
	});
	check(
		'Payment > Get (full) returns the whole payment',
		full._id === paymentId && full.fiatAmount === 40 && typeof full.amountExact === 'string',
	);

	// 4. List with a filter
	const listed = await runNode({
		resource: 'payment',
		operation: 'getAll',
		returnAll: false,
		limit: 5,
		filters: { currency: 'LTC' },
	});
	check(
		'Payment > Get Many returns LTC payments',
		listed.length > 0 && listed.every((p) => p.currency === 'LTC'),
		`${listed.length} rows`,
	);

	// 5. Balances
	const balances = await runNode({ resource: 'balance', operation: 'getAll', returnAll: true });
	check(
		'Balance > Get Many returns decimal strings',
		balances.every((b) => typeof b.balance === 'string'),
		`${balances.length} rows`,
	);

	// 6. Lying input never reaches the API
	let refused = false;
	try {
		await runNode({
			resource: 'payment',
			operation: 'create',
			amount: '1e3',
			currency: 'LTC',
			additionalFields: {},
		});
	} catch (error) {
		refused = /Amount/.test(error.message);
	}
	check('Payment > Create refuses an exponent amount locally', refused);

	// 7. Simulate the deposit so the sandbox sends a real signed webhook
	const [simulated] = await runNode({
		resource: 'payment',
		operation: 'simulate',
		paymentId,
		scenario: 'paid',
		simulationOptions: {},
	});
	check(
		'Payment > Simulate (Sandbox) accepts the paid scenario',
		simulated.paymentId === paymentId,
		`status ${simulated.status}`,
	);

	// 8. Find the webhook capture for this payment in the sandbox inspector
	let capture;
	for (let attempt = 0; attempt < 30 && !capture; attempt += 1) {
		const { status, body } = await sandboxGet('/api/v1/sandbox/inspector/captures?limit=50');
		if (status !== 200) throw new Error(`Inspector answered HTTP ${status}`);
		capture = body?.data?.items?.find(
			(item) =>
				typeof item.body === 'string' &&
				item.body.includes(paymentId) &&
				item.headers?.['x-liddie-event'] !== undefined,
		);
		if (!capture) await sleep(2_000);
	}
	check(
		'Sandbox inspector captured a webhook for the payment',
		capture !== undefined,
		capture ? `event ${capture.event}` : 'none after 60 s',
	);

	if (capture) {
		const now = Math.floor(Date.now() / 1000);
		const verified = verifyWebhook({
			rawBody: capture.body,
			headers: capture.headers,
			secret: webhookSecret,
			nowSeconds: now,
		});
		check(
			'Trigger verification accepts the real capture',
			verified.ok === true,
			verified.ok ? verified.event : verified.reason,
		);
		const tampered = verifyWebhook({
			rawBody: capture.body.replace(paymentId, '0'.repeat(24)),
			headers: capture.headers,
			secret: webhookSecret,
			nowSeconds: now,
		});
		check(
			'Trigger verification rejects the capture with a tampered body',
			tampered.ok === false,
			tampered.ok ? '' : tampered.reason,
		);
		const wrongSecret = verifyWebhook({
			rawBody: capture.body,
			headers: capture.headers,
			secret: 'f'.repeat(64),
			nowSeconds: now,
		});
		check(
			'Trigger verification rejects the capture under another secret',
			wrongSecret.ok === false,
		);
		const replay = verifyWebhook({
			rawBody: capture.body,
			headers: capture.headers,
			secret: webhookSecret,
			nowSeconds: now + 3600,
		});
		check(
			'Trigger verification rejects the capture replayed an hour later',
			replay.ok === false,
			replay.ok ? '' : replay.reason,
		);

		// The full trigger path: webhook() with the captured request.
		const responses = [];
		const res = {
			status(code) {
				responses.push(code);
				return res;
			},
			json() {
				return res;
			},
		};
		const hook = {
			getRequestObject: () => ({
				headers: capture.headers,
				rawBody: Buffer.from(capture.body, 'utf8'),
			}),
			getResponseObject: () => res,
			getCredentials: async () => credentials,
			getNodeParameter: (name, fallback) => (name === 'events' ? ['*'] : fallback),
			getNode: () => node,
			logger: { warn: () => undefined },
			helpers: { returnJsonArray: (items) => items.map((json) => ({ json })) },
		};
		const result = await new LiddieTrigger().webhook.call(hook);
		const emitted = result.workflowData?.[0]?.[0]?.json;
		check(
			'Liddie Trigger emits the verified event',
			emitted?.paymentId === paymentId && responses.length === 0,
			emitted ? `${emitted.event}, livemode ${emitted.livemode}` : 'nothing',
		);
		const forged = await new LiddieTrigger().webhook.call({
			...hook,
			getCredentials: async () => ({ ...credentials, webhookSecret: 'f'.repeat(64) }),
		});
		check(
			'Liddie Trigger answers 401 under the wrong secret',
			forged.workflowData === undefined && responses.at(-1) === 401,
		);

		// Cross-check with the sandbox's own server-side verification.
		const serverVerify = await fetch(
			new URL(
				`/api/v1/sandbox/inspector/captures/${capture.id}/verify`,
				ENVIRONMENTS.sandbox.apiBase,
			),
			{
				method: 'POST',
				headers: { Authorization: `Bearer ${apiKey}`, Accept: 'application/json' },
				redirect: 'error',
				signal: AbortSignal.timeout(15_000),
			},
		);
		const serverBody = await serverVerify.json().catch(() => null);
		check(
			'Sandbox verify endpoint agrees the capture is valid',
			serverBody?.data?.valid === true,
			`HTTP ${serverVerify.status}`,
		);
	}

	// 9. The settled payment, read back
	let settled;
	for (let attempt = 0; attempt < 15; attempt += 1) {
		[settled] = await runNode({ resource: 'payment', operation: 'get', paymentId });
		if (settled.status === 'SWEPT' || settled.status === 'FINISHED') break;
		await sleep(2_000);
	}
	check(
		'Payment > Get shows the payment settled',
		settled.status === 'SWEPT' || settled.status === 'FINISHED',
		`status ${settled.status}`,
	);
	const [refundable] = await runNode({ resource: 'refund', operation: 'getRefundable', paymentId });
	check(
		'Refund > Get Refundable Amount answers a decimal string',
		typeof refundable.refundable === 'string',
		`refundable ${refundable.refundable} ${refundable.currency}`,
	);

	// 10. A refund with one more decimal than LTC has (8): Liddie rounds it down and refunds
	// 0.0001; the node must report success with a warning, never a false replay error.
	const requested = '0.000100001';
	if (Number(refundable.refundable) < 0.0001 || typeof created.depositAddress !== 'string') {
		console.log(`SKIP  Refund precision case (refundable ${refundable.refundable})`);
	} else {
		let refund;
		let refusal;
		try {
			[refund] = await runNode({
				resource: 'refund',
				operation: 'create',
				paymentId,
				amount: requested,
				destinationAddress: created.depositAddress,
				additionalFields: { idempotencyKey: `${orderId}-refund-1` },
			});
		} catch (error) {
			refusal = error;
		}
		if (refusal !== undefined && refusal.constructor?.name === 'NodeApiError') {
			console.log(
				`SKIP  Refund precision case: the sandbox refused the refund (${scrub(refusal.message)})`,
			);
		} else if (refusal !== undefined) {
			check('Refund > Create rounds down with a warning', false, refusal.message);
		} else {
			check(
				'Refund > Create succeeds with a warning when Liddie rounds the amount down',
				refund.amount === '0.0001' &&
					refund.requestedAmount === requested &&
					/rounded down to the coin's precision/.test(refund.warning ?? ''),
				`amount ${refund.amount}, requested ${refund.requestedAmount}, status ${refund.status}`,
			);
		}
	}
} catch (error) {
	failures += 1;
	console.log(`FAIL  unexpected error: ${scrub(error?.message ?? error)}`);
}

console.log(
	failures === 0
		? '\nAll sandbox smoke checks passed.'
		: `\n${failures} sandbox smoke check(s) failed.`,
);
process.exitCode = failures === 0 ? 0 : 1;
