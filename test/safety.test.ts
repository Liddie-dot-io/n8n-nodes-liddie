import {
	NodeApiError,
	NodeOperationError,
	type IDataObject,
	type ILoadOptionsFunctions,
	type INode,
} from 'n8n-workflow';
import { describe, expect, it } from 'vitest';

import { Liddie } from '../nodes/Liddie/Liddie.node';
import { plainDecimal } from '../nodes/Liddie/shared/operations';
import { assertLimit, optionalIdempotencyKey } from '../nodes/Liddie/shared/requests';
import { describeApiError } from '../nodes/Liddie/shared/transport';
import {
	LIVE_KEY,
	NODE,
	SANDBOX_KEY,
	credentials,
	executeHarness,
	type FakeResponse,
} from './helpers';

const PAYMENT_ID = '6a0000000000000000000001';
const OTHER_ID = '6a0000000000000000000002';
const node = new Liddie();
const TOOL_NODE: INode = { ...NODE, type: '@liddie/n8n-nodes-liddie.liddieTool' };

const created = {
	paymentId: PAYMENT_ID,
	depositAddress: 'ltc1qexample',
	amount: 0.5,
	invoiceUrl: '/i/slug1',
	currency: 'LTC',
	status: 'WAITING',
};

const detail = (overrides: IDataObject = {}): IDataObject => ({
	_id: PAYMENT_ID,
	status: 'WAITING',
	currency: 'LTC',
	amount: 0.5,
	amountExact: '0.50000000',
	fiatAmount: 40,
	fiatCurrency: 'USD',
	merchantOrderId: 'SO-1042',
	invoiceUrl: '/i/slug1',
	createdAt: '2026-12-16T10:00:00.000Z',
	...overrides,
});

const createParams = (
	additionalFields: IDataObject = {},
	extra: IDataObject = {},
): IDataObject => ({
	resource: 'payment',
	operation: 'create',
	amount: '40',
	currency: 'LTC',
	additionalFields,
	...extra,
});

const refundParams = (extra: IDataObject = {}): IDataObject => ({
	resource: 'refund',
	operation: 'create',
	paymentId: PAYMENT_ID,
	amount: '0.015',
	destinationAddress: 'ltc1qpayer',
	additionalFields: {},
	...extra,
});

const refundAnswer = (data: IDataObject = {}): FakeResponse => ({
	statusCode: 200,
	body: {
		ok: true,
		data: {
			id: 'r1',
			paymentId: PAYMENT_ID,
			amount: '0.015',
			destination: 'ltc1qpayer',
			status: 'pending',
			...data,
		},
	},
});

type Extra = Partial<Parameters<typeof executeHarness>[0]>;

const run = async (
	params: IDataObject | IDataObject[],
	responses: FakeResponse[],
	extra: Extra = {},
) => {
	const harness = executeHarness({ params, responses, ...extra });
	const output = await node.execute.call(harness.ctx);
	return { output: output[0], requests: harness.requests };
};

const runError = async (params: IDataObject, responses: FakeResponse[], extra: Extra = {}) => {
	const harness = executeHarness({ params, responses, ...extra });
	const error: unknown = await node.execute.call(harness.ctx).then(
		() => undefined,
		(reason: unknown) => reason,
	);
	// The node must fail with an n8n error, never a raw one.
	if (!(error instanceof NodeApiError || error instanceof NodeOperationError)) {
		expect.fail(`expected an n8n node error, got ${String(error)}`);
	}
	return { error, requests: harness.requests };
};

describe('idempotency key from an expression', () => {
	it('should send a numeric key as its decimal text instead of replacing it', async () => {
		const payment = await run(createParams({ idempotencyKey: 1042 }), [
			{ statusCode: 201, body: created },
			{ statusCode: 200, body: detail({ merchantOrderId: undefined }) },
		]);
		expect(payment.requests[0].headers?.['Idempotency-Key']).toBe('1042');

		const refund = await run(refundParams({ additionalFields: { idempotencyKey: 7 } }), [
			refundAnswer(),
		]);
		expect(refund.requests[0].headers?.['Idempotency-Key']).toBe('7');
		expect(refund.output[0].json.idempotencyKey).toBe('7');
	});

	it('should refuse a key that is not text or a number, never fall back to the default', async () => {
		for (const bad of [true, { id: 1 }, [1], Number.NaN, Infinity, 2 ** 60]) {
			const { error, requests } = await runError(
				refundParams({ additionalFields: { idempotencyKey: bad } }),
				[],
			);
			expect(error.message, String(bad)).toMatch(/Idempotency key/);
			expect(requests).toHaveLength(0);
		}
	});

	it('should convert bigint and keep an empty value as "use the default"', () => {
		expect(optionalIdempotencyKey(BigInt(12))).toBe('12');
		expect(optionalIdempotencyKey('')).toBeUndefined();
		expect(optionalIdempotencyKey(null)).toBeUndefined();
		expect(() => optionalIdempotencyKey('two words')).toThrow(/printable ASCII/);
	});
});

describe('unknown outcome of a state-changing request', () => {
	const timeout = Object.assign(new Error('timeout of 15000ms exceeded'), { code: 'ECONNABORTED' });

	it('should say a payment may exist and give the key to reuse on a timeout', async () => {
		const { error } = await runError(createParams({ merchantOrderId: 'SO-1042' }), [
			{ throws: timeout },
		]);
		expect(error).toBeInstanceOf(NodeOperationError);
		expect(error.message).toMatch(
			/^The payment may have been created \(Idempotency-Key n8n-[0-9a-f]{64}\)$/,
		);
		expect(error.description).toMatch(/Payment > Get Many \(Search: SO-1042\)/);
		expect(error.description).toMatch(/set Additional Fields > Idempotency Key to n8n-/);
		expect(error.description).toMatch(/ECONNABORTED/);
	});

	it('should treat a 5xx and a 2xx of the wrong shape on a refund as maybe paid', async () => {
		for (const answer of [
			{ statusCode: 502, body: '<html>bad gateway</html>' },
			{ statusCode: 200, body: { ok: true, data: { status: 'pending' } } },
			{ statusCode: 200, body: 'not json' },
		]) {
			const { error } = await runError(
				refundParams({ additionalFields: { idempotencyKey: 'refund-req-9' } }),
				[answer],
			);
			expect(error.message).toBe('The refund may have been created (Idempotency-Key refund-req-9)');
			expect(error.description).toMatch(/Refund > Get Many for payment 6a0000000000000000000001/);
			expect(error.description).toMatch(/Do not retry with a new key/);
		}
	});

	it('should say a cancel may have happened on a network error', async () => {
		const { error } = await runError(
			{ resource: 'payment', operation: 'cancel', paymentId: PAYMENT_ID },
			[{ throws: new Error('socket hang up') }],
		);
		expect(error.message).toBe(`The payment may have been cancelled (${PAYMENT_ID})`);
		expect(error.description).toMatch(/Payment > Get/);
	});

	it('should keep a definite 4xx as a plain API error', async () => {
		const { error } = await runError(refundParams(), [
			{
				statusCode: 409,
				body: {
					ok: false,
					error: { code: 'REFUND_FAILED_RETRY_NEW_KEY', message: 'Retry with a new key' },
				},
			},
		]);
		expect(error).toBeInstanceOf(NodeApiError);
		expect(error.message).toBe('Retry with a new key [REFUND_FAILED_RETRY_NEW_KEY]');
	});

	it('should put the key in the Continue On Fail output', async () => {
		const { output } = await run(
			createParams({ idempotencyKey: 'order-77' }),
			[{ throws: timeout }],
			{
				continueOnFail: true,
			},
		);
		expect(output[0].json.error).toMatch(/order-77/);
		expect(output[0].json.description).toMatch(/order-77/);
	});
});

describe('reused idempotency key', () => {
	it('should succeed with a warning when the coin changed (cross-chain processing)', async () => {
		const { output } = await run(createParams(), [
			{ statusCode: 201, body: { ...created, currency: 'BTC' } },
		]);
		expect(output[0].json).toMatchObject({ id: PAYMENT_ID, currency: 'BTC' });
		expect(output[0].json.warning).toMatch(/coin "BTC", not the requested "LTC"/);
		const plain = await run(createParams(), [{ statusCode: 201, body: created }]);
		expect(plain.output[0].json.warning).toBeUndefined();
	});

	it('should succeed with a warning when an explicit key reads back a cross-chain payment', async () => {
		const { output } = await run(
			createParams({ idempotencyKey: 'SO-1042', merchantOrderId: 'SO-1042', fiatCurrency: 'USD' }),
			[
				{ statusCode: 201, body: { ...created, currency: 'BTC' } },
				{ statusCode: 200, body: detail({ currency: 'BTC' }) },
			],
		);
		expect(output[0].json.warning).toMatch(/processed on another chain/);
		expect(String(output[0].json.warning).match(/coin "BTC"/g)).toHaveLength(1);
	});

	it('should refuse a no-coin replay with another fiat amount whatever its status', async () => {
		for (const status of ['EXPIRED', 'CANCELLED']) {
			const { error } = await runError(createParams({}, { currency: '' }), [
				{
					statusCode: 201,
					body: { paymentId: PAYMENT_ID, amount: 99, invoiceUrl: '/i/s', status },
				},
			]);
			expect(error.message).toMatch(/already belongs to another payment/);
			expect(error.description).toMatch(/fiat amount is 99, requested 40/);
		}
	});

	it('should refuse a create answer of a waiting-for-coin payment with another fiat amount', async () => {
		const { error } = await runError(createParams({}, { currency: '' }), [
			{
				statusCode: 201,
				body: {
					paymentId: PAYMENT_ID,
					amount: 99,
					invoiceUrl: '/i/s',
					status: 'AWAITING_CURRENCY',
				},
			},
		]);
		expect(error.description).toMatch(/fiat amount is 99, requested 40/);
	});

	it('should read the payment back for an explicit key and refuse another order', async () => {
		const { error, requests } = await runError(
			createParams({ idempotencyKey: 'SO-1043', merchantOrderId: 'SO-1043' }),
			[
				{ statusCode: 201, body: created },
				{ statusCode: 200, body: detail({ merchantOrderId: 'SO-1042', fiatAmount: 25 }) },
			],
		);
		expect(requests).toHaveLength(2);
		expect(error.message).toMatch(/Idempotency key SO-1043 already belongs to another payment/);
		expect(error.description).toMatch(/fiat amount is 25, requested 40/);
		expect(error.description).toMatch(/merchantOrderId is "SO-1042", requested "SO-1043"/);
	});

	it('should accept an explicit key whose payment matches the request', async () => {
		const { output } = await run(
			createParams({ idempotencyKey: 'SO-1042', merchantOrderId: 'SO-1042', fiatCurrency: 'USD' }),
			[
				{ statusCode: 201, body: created },
				{ statusCode: 200, body: detail() },
			],
		);
		expect(output[0].json).toMatchObject({ id: PAYMENT_ID, idempotencyKey: 'SO-1042' });
	});

	it('should explain when the read-back is not allowed instead of reporting success', async () => {
		const { error } = await runError(createParams({ idempotencyKey: 'SO-1042' }), [
			{ statusCode: 201, body: created },
			{ statusCode: 403, body: { error: 'Insufficient scope' } },
		]);
		expect(error.message).toMatch(/Could not check payment 6a0000000000000000000001/);
		expect(error.description).toMatch(/payments:read/);
	});

	it('should refuse a refund answer for another payment and say no refund was made', async () => {
		const { error } = await runError(refundParams(), [refundAnswer({ paymentId: OTHER_ID })]);
		expect(error.message).toMatch(/already belongs to another refund \(r1\)/);
		expect(error.description).toMatch(/payment is 6a0000000000000000000002/);
		expect(error.description).toMatch(
			/no new refund was made for payment 6a0000000000000000000001/,
		);
	});

	it('should refuse a refund answer for another destination without claiming no refund was made', async () => {
		const { error } = await runError(refundParams(), [refundAnswer({ destination: 'ltc1qother' })]);
		expect(error.description).toMatch(/destination is ltc1qother, requested ltc1qpayer/);
		expect(error.description).not.toMatch(/no new refund/i);
	});

	it('should succeed with a warning when Liddie rounds the refund amount down', async () => {
		// USDT_TRC20 has 6 decimals: Liddie refunds 1 for a request of 1.0000001.
		const { output } = await run(refundParams({ amount: '1.0000001' }), [
			refundAnswer({ amount: '1', currency: 'USDT_TRC20' }),
		]);
		expect(output[0].json).toMatchObject({ id: 'r1', amount: '1', requestedAmount: '1.0000001' });
		expect(output[0].json.warning).toBe(
			"Liddie refunded 1, not the requested 1.0000001 (the amount is rounded down to the coin's precision, or this Idempotency-Key was already used for an earlier refund).",
		);
	});

	it('should succeed with a warning, never an error, for any other amount', async () => {
		const { output } = await run(refundParams(), [refundAnswer({ amount: '0.5' })]);
		expect(output[0].json.warning).toMatch(/refunded 0.5, not the requested 0.015/);
		const same = await run(refundParams(), [refundAnswer({ amount: '0.0150' })]);
		expect(same.output[0].json).toMatchObject({ id: 'r1', requestedAmount: '0.015' });
		expect(same.output[0].json.warning).toBeUndefined();
	});
});

describe('redaction', () => {
	it('should redact a key echoed cut short or upper-cased as the code', () => {
		const details = describeApiError(
			400,
			{ error: { code: LIVE_KEY.toUpperCase(), message: `${LIVE_KEY.slice(0, -1)}...` } },
			undefined,
			LIVE_KEY,
		);
		expect(details.code).toBeUndefined();
		expect(details.message).toBe('[redacted]...');
		expect(details.message.toLowerCase()).not.toContain('lid_live');
	});

	it('should redact the key before cutting a long message', () => {
		for (const pad of [260, 280, 295, 299]) {
			const details = describeApiError(
				401,
				{ error: `${'x'.repeat(pad)}${LIVE_KEY}` },
				undefined,
				LIVE_KEY,
			);
			expect(details.message).not.toContain('lid_live');
			expect(details.message).not.toContain(LIVE_KEY.slice(0, 12));
		}
	});

	it('should drop an error code that carries the key', () => {
		const details = describeApiError(
			400,
			{ error: { code: LIVE_KEY.toUpperCase(), message: 'm' } },
			undefined,
			LIVE_KEY.toUpperCase(),
		);
		expect(details.code).toBeUndefined();
	});
});

describe('AI agent tool', () => {
	it('should not let an expression or $fromAI set the opt-in', () => {
		const fields = node.description.properties.filter((p) => p.name === 'allowAsAiTool');
		expect(fields.length).toBeGreaterThan(0);
		for (const field of fields) expect(field.noDataExpression).toBe(true);
	});

	it('should refuse an impossible filter date before any request', async () => {
		const { error, requests } = await runError(
			{ resource: 'payment', operation: 'getAll', limit: 5, filters: { from: '2026-02-30' } },
			[],
		);
		expect(error.message).toMatch(/Created After is not a real date and time: 2026-02-30/);
		expect(requests).toHaveLength(0);
	});

	it('should refuse a refund and a cancel when run as a tool without the opt-in', async () => {
		const refund = await runError(refundParams(), [], { node: TOOL_NODE });
		expect(refund.error.message).toBe('Refund creation is turned off for AI agents');
		expect(refund.requests).toHaveLength(0);
		const cancel = await runError(
			{ resource: 'payment', operation: 'cancel', paymentId: PAYMENT_ID },
			[],
			{ node: TOOL_NODE },
		);
		expect(cancel.error.message).toBe('Payment cancellation is turned off for AI agents');
		expect(cancel.requests).toHaveLength(0);
	});

	it('should run them as a tool only with the opt-in, and always outside an agent', async () => {
		const allowed = await run(refundParams({ allowAsAiTool: true }), [refundAnswer()], {
			node: TOOL_NODE,
		});
		expect(allowed.requests).toHaveLength(1);
		const plain = await run(refundParams(), [refundAnswer()]);
		expect(plain.requests).toHaveLength(1);
		// "true" from an expression is not the boolean opt-in.
		const stringly = await runError(refundParams({ allowAsAiTool: 'true' }), [], {
			node: TOOL_NODE,
		});
		expect(stringly.error.message).toMatch(/turned off for AI agents/);
	});

	it('should still allow reads as a tool', async () => {
		const { requests } = await run(
			{ resource: 'payment', operation: 'get', paymentId: PAYMENT_ID },
			[{ statusCode: 200, body: detail() }],
			{ node: TOOL_NODE },
		);
		expect(requests).toHaveLength(1);
	});
});

describe('Get Many limits and paging', () => {
	const page = (ids: string[], total: number): FakeResponse => ({
		statusCode: 200,
		body: { items: ids.map((_id) => ({ _id })), total },
	});

	it('should drop a payment repeated across a page boundary', async () => {
		const first = Array.from({ length: 100 }, (_, k) => `p${k}`);
		const second = ['p99', ...Array.from({ length: 49 }, (_, k) => `p${k + 100}`)];
		const { output } = await run(
			{ resource: 'payment', operation: 'getAll', returnAll: true, filters: {} },
			[page(first, 150), page(second, 150)],
		);
		const ids = output.map((item) => item.json._id);
		expect(ids).toHaveLength(149);
		expect(new Set(ids).size).toBe(149);
	});

	it('should refuse a fractional, NaN, zero or too large limit with a clear message', async () => {
		for (const limit of [2.5, Number.NaN, 0, 10001, '20']) {
			for (const params of [
				{ resource: 'payment', operation: 'getAll', returnAll: false, limit, filters: {} },
				{ resource: 'balance', operation: 'getAll', returnAll: false, limit },
				{ resource: 'refund', operation: 'getAll', paymentId: PAYMENT_ID, returnAll: false, limit },
			]) {
				const answer: FakeResponse = {
					statusCode: 200,
					body: { ok: true, data: { refunds: [], refundable: '0' }, balances: [] },
				};
				const { error } = await runError(params, [answer]);
				expect(error.message, `${params.resource} ${String(limit)}`).toBe(
					'Limit must be a whole number from 1 to 10,000, or turn on Return All',
				);
			}
		}
		expect(assertLimit(10000, 10000)).toBe(10000);
	});
});

describe('numbers from expressions in text fields', () => {
	it('should send numeric order, customer and search references as text', async () => {
		const createRun = await run(
			createParams({ merchantOrderId: 1042, customerId: 77, extraId: 5 }),
			[{ statusCode: 201, body: created }],
		);
		expect(createRun.requests[0].body).toMatchObject({
			merchantOrderId: '1042',
			customerId: '77',
			extraId: '5',
		});
		const list = await run(
			{
				resource: 'payment',
				operation: 'getAll',
				returnAll: false,
				limit: 5,
				filters: { q: 1042, orderId: 9 },
			},
			[{ statusCode: 200, body: { items: [], total: 0 } }],
		);
		expect(list.requests[0].qs).toMatchObject({ q: '1042', orderId: '9' });
	});

	it('should refuse a numeric refund amount and point to the exact string field', async () => {
		const { error, requests } = await runError(refundParams({ amount: 0.015 }), []);
		expect(error.message).toMatch(/decimal string, not a number/);
		expect(error.message).toMatch(/Refund > Get Refundable Amount/);
		expect(requests).toHaveLength(0);
	});
});

describe('Simplify', () => {
	it('should return the key payment fields with exact strings by default', async () => {
		const { output } = await run({ resource: 'payment', operation: 'get', paymentId: PAYMENT_ID }, [
			{ statusCode: 200, body: detail({ amountPaid: 1e-7, netAmount: 0.4 }) },
		]);
		expect(output[0].json).toEqual({
			id: PAYMENT_ID,
			status: 'WAITING',
			currency: 'LTC',
			amount: '0.50000000',
			amountPaid: '0.0000001',
			netAmount: '0.4',
			underpaidAmount: null,
			fiatAmount: '40',
			fiatCurrency: 'USD',
			checkoutUrl: 'https://sandbox.liddie.io/i/slug1',
			merchantOrderId: 'SO-1042',
			createdAt: '2026-12-16T10:00:00.000Z',
			expiresAt: null,
		});
	});

	it('should return the whole object when Simplify is off', async () => {
		const { output } = await run(
			{ resource: 'payment', operation: 'get', paymentId: PAYMENT_ID, simplify: false },
			[{ statusCode: 200, body: detail({ txIds: ['abc'] }) }],
		);
		expect(output[0].json).toMatchObject({ _id: PAYMENT_ID, txIds: ['abc'], amount: 0.5 });
	});

	it('should write numbers in plain decimal notation', () => {
		expect(plainDecimal(1e-7)).toBe('0.0000001');
		expect(plainDecimal(1.5e-7)).toBe('0.00000015');
		expect(plainDecimal(1e21)).toBe('1000000000000000000000');
		expect(plainDecimal(49.9)).toBe('49.9');
		expect(plainDecimal(Number.NaN)).toBeNull();
		expect(plainDecimal('1')).toBeNull();
	});
});

describe('currency list for the dropdown', () => {
	const loadCtx = (body: unknown) =>
		({
			getCredentials: async () => credentials(),
			getNode: () => NODE,
			helpers: { httpRequestWithAuthentication: async () => ({ statusCode: 200, body }) },
		}) as unknown as ILoadOptionsFunctions;

	it('should show an error for a wrong-shape answer instead of an empty list', async () => {
		await expect(
			node.methods.loadOptions.getCurrencies.call(loadCtx({ items: [] })),
		).rejects.toThrow(/Unexpected currency list/);
		await expect(
			node.methods.loadOptions.getCurrencies.call(loadCtx([{ name: 'x' }])),
		).rejects.toThrow(/Unexpected currency list/);
	});

	it('should list the coins with the payer-choice option first', async () => {
		const options = await node.methods.loadOptions.getCurrencies.call(
			loadCtx([{ currency: 'LTC', name: 'Litecoin' }, 'BTC']),
		);
		expect(options.map((o) => o.value)).toEqual(['', 'LTC', 'BTC']);
	});
});

describe('environment check before any request', () => {
	it('should never send a live key configured under Sandbox', async () => {
		const { error, requests } = await runError(createParams(), [], {
			creds: credentials({ environment: 'sandbox', apiKey: LIVE_KEY }),
		});
		expect(error.message).toMatch(/lid_test_/);
		expect(requests).toHaveLength(0);
		expect(JSON.stringify(error)).not.toContain(LIVE_KEY);
		expect(JSON.stringify(error)).not.toContain(SANDBOX_KEY);
	});
});
