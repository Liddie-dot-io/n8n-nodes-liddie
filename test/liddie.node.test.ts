import { NodeApiError, NodeOperationError, type IDataObject } from 'n8n-workflow';
import { describe, expect, it } from 'vitest';

import { Liddie } from '../nodes/Liddie/Liddie.node';
import { LIVE_KEY, SANDBOX_KEY, credentials, executeHarness, type FakeResponse } from './helpers';

const PAYMENT_ID = '6a0000000000000000000001';
const node = new Liddie();

const createdPayment = {
	paymentId: PAYMENT_ID,
	depositAddress: 'ltc1qexample',
	amount: 0.5,
	invoiceUrl: '/i/slug1',
	currency: 'LTC',
	status: 'WAITING',
};

const run = async (
	params: IDataObject | IDataObject[],
	responses: FakeResponse[],
	extra: Partial<Parameters<typeof executeHarness>[0]> = {},
) => {
	const harness = executeHarness({ params, responses, ...extra });
	const output = await node.execute.call(harness.ctx);
	return { output: output[0], requests: harness.requests };
};

const runError = async (
	params: IDataObject,
	responses: FakeResponse[],
	extra: Partial<Parameters<typeof executeHarness>[0]> = {},
) => {
	const harness = executeHarness({ params, responses, ...extra });
	try {
		await node.execute.call(harness.ctx);
	} catch (error) {
		return { error: error as Error, requests: harness.requests };
	}
	throw new Error('expected the node to fail');
};

const paymentDetail = (overrides: IDataObject = {}): IDataObject => ({
	_id: PAYMENT_ID,
	status: 'WAITING',
	currency: 'LTC',
	fiatAmount: 40,
	fiatCurrency: 'USD',
	invoiceUrl: '/i/slug1',
	...overrides,
});

const createParams = (additionalFields: IDataObject = {}): IDataObject => ({
	resource: 'payment',
	operation: 'create',
	amount: '40',
	currency: 'LTC',
	additionalFields,
});

describe('Liddie node: requests', () => {
	it('should create a payment on the sandbox origin with the key added by n8n only', async () => {
		const { output, requests } = await run(createParams({ merchantOrderId: 'order-7' }), [
			{ statusCode: 201, body: createdPayment },
		]);
		expect(requests).toHaveLength(1);
		const [request] = requests;
		expect(request.url).toBe('https://sandbox.liddie.io/api/v1/payments');
		expect(request.method).toBe('POST');
		expect(request.body).toEqual({ amount: 40, currency: 'LTC', merchantOrderId: 'order-7' });
		expect(request.disableFollowRedirect).toBe(true);
		expect(request.timeout).toBeGreaterThan(0);
		expect(request.allowedDomains).toBe('sandbox.liddie.io');
		expect(JSON.stringify(request)).not.toContain(SANDBOX_KEY);
		expect(request.headers?.['Idempotency-Key']).toMatch(/^n8n-[0-9a-f]{64}$/);
		expect(output[0].json).toEqual({
			id: PAYMENT_ID,
			status: 'WAITING',
			currency: 'LTC',
			amount: '0.5',
			depositAddress: 'ltc1qexample',
			checkoutUrl: 'https://sandbox.liddie.io/i/slug1',
			merchantOrderId: 'order-7',
			expiresAt: null,
			idempotencyKey: request.headers?.['Idempotency-Key'],
		});
		expect(output[0].pairedItem).toEqual({ item: 0 });
	});

	it('should use the production origin and checkout host for a live credential', async () => {
		const { output, requests } = await run(
			createParams(),
			[{ statusCode: 201, body: createdPayment }],
			{
				creds: credentials({ environment: 'production', apiKey: LIVE_KEY }),
			},
		);
		expect(requests[0].url).toBe('https://api.liddie.io/api/v1/payments');
		expect(output[0].json.checkoutUrl).toBe('https://dash.liddie.io/i/slug1');
	});

	it('should reuse the same default idempotency key when the same execution retries', async () => {
		const first = await run(createParams(), [{ statusCode: 201, body: createdPayment }]);
		const retry = await run(createParams(), [{ statusCode: 201, body: createdPayment }]);
		const other = await run(createParams(), [{ statusCode: 201, body: createdPayment }], {
			executionId: 'exec-2',
		});
		const key = (r: typeof first) => r.requests[0].headers?.['Idempotency-Key'];
		expect(key(retry)).toBe(key(first));
		expect(key(other)).not.toBe(key(first));
	});

	it('should give each pass of a loop its own default idempotency key', async () => {
		const first = await run(createParams(), [{ statusCode: 201, body: createdPayment }], {
			runIndex: 0,
		});
		const second = await run(createParams(), [{ statusCode: 201, body: createdPayment }], {
			runIndex: 1,
		});
		expect(second.requests[0].headers?.['Idempotency-Key']).not.toBe(
			first.requests[0].headers?.['Idempotency-Key'],
		);
	});

	it('should send creation windows as UTC instants in the workflow time zone', async () => {
		const { requests } = await run(
			{
				resource: 'payment',
				operation: 'getAll',
				returnAll: false,
				limit: 10,
				filters: { from: '2026-07-01T00:00:00', to: '2026-12-01T09:30:00', status: 'FINISHED' },
			},
			[{ statusCode: 200, body: { items: [], total: 0 } }],
			{ timezone: 'Europe/Madrid' },
		);
		expect(requests[0].qs).toMatchObject({
			from: '2026-06-30T22:00:00.000Z',
			to: '2026-12-01T08:30:00.000Z',
		});
		const passthrough = await run(
			{
				resource: 'payment',
				operation: 'getAll',
				returnAll: false,
				limit: 10,
				filters: { from: '2026-07-01', to: '2026-12-01T09:30:00+02:00' },
			},
			[{ statusCode: 200, body: { items: [], total: 0 } }],
			{ timezone: 'Europe/Madrid' },
		);
		// A bare date is that whole day in the workflow time zone; an offset passes through.
		expect(passthrough.requests[0].qs).toMatchObject({
			from: '2026-06-30T22:00:00.000Z',
			to: '2026-12-01T09:30:00+02:00',
		});
	});

	it('should send the idempotency key the user gives', async () => {
		const { requests } = await run(createParams({ idempotencyKey: 'order-1042' }), [
			{ statusCode: 201, body: createdPayment },
			{ statusCode: 200, body: paymentDetail() },
		]);
		expect(requests[0].headers?.['Idempotency-Key']).toBe('order-1042');
		// An explicit key is checked by reading the payment back.
		expect(requests[1]).toMatchObject({
			method: 'GET',
			url: `https://sandbox.liddie.io/api/v1/payments/${PAYMENT_ID}`,
		});
	});

	it('should get, cancel and list currencies and balances with the documented paths', async () => {
		const get = await run({ resource: 'payment', operation: 'get', paymentId: PAYMENT_ID }, [
			{ statusCode: 200, body: { _id: PAYMENT_ID, status: 'WAITING', invoiceUrl: '/i/s' } },
		]);
		expect(get.requests[0]).toMatchObject({
			method: 'GET',
			url: `https://sandbox.liddie.io/api/v1/payments/${PAYMENT_ID}`,
		});

		const cancel = await run({ resource: 'payment', operation: 'cancel', paymentId: PAYMENT_ID }, [
			{ statusCode: 200, body: { success: true } },
		]);
		expect(cancel.requests[0]).toMatchObject({
			method: 'POST',
			url: `https://sandbox.liddie.io/api/v1/payments/${PAYMENT_ID}/cancel`,
		});
		expect(cancel.output[0].json).toEqual({ success: true, paymentId: PAYMENT_ID });

		const currencies = await run({ resource: 'currency', operation: 'getAll', returnAll: true }, [
			{ statusCode: 200, body: [{ currency: 'LTC', name: 'Litecoin', hasWallet: true }, 'BTC'] },
		]);
		expect(currencies.output.map((item) => item.json.currency)).toEqual(['LTC', 'BTC']);

		const balances = await run(
			{ resource: 'balance', operation: 'getAll', returnAll: false, limit: 1 },
			[
				{
					statusCode: 200,
					body: {
						balances: [
							{ currency: 'LTC', balance: '0.1', reserved: '0', available: '0.1', pending: '0' },
							{ currency: 'BTC' },
						],
					},
				},
			],
		);
		expect(balances.output).toHaveLength(1);
		expect(balances.output[0].json.balance).toBe('0.1');
	});

	it('should create a refund with a string amount and return the refund', async () => {
		const { output, requests } = await run(
			{
				resource: 'refund',
				operation: 'create',
				paymentId: PAYMENT_ID,
				amount: '0.015',
				destinationAddress: 'ltc1qpayer',
				additionalFields: {},
			},
			[
				{
					statusCode: 200,
					body: { ok: true, data: { id: 'r1', amount: '0.015', status: 'pending' } },
				},
			],
		);
		expect(requests[0].body).toEqual({ amount: '0.015', destinationAddress: 'ltc1qpayer' });
		expect(requests[0].url).toBe(`https://sandbox.liddie.io/api/v1/payments/${PAYMENT_ID}/refund`);
		expect(output[0].json).toMatchObject({ id: 'r1', status: 'pending' });
	});

	it('should split the refund list and summarize the refundable amount', async () => {
		const answer = {
			statusCode: 200,
			body: {
				ok: true,
				data: {
					refunds: [{ _id: 'a' }, { _id: 'b' }],
					refundable: '0.2',
					eligible: true,
					currency: 'LTC',
				},
			},
		};
		const list = await run(
			{ resource: 'refund', operation: 'getAll', paymentId: PAYMENT_ID, returnAll: true },
			[answer],
		);
		expect(list.output.map((item) => item.json._id)).toEqual(['a', 'b']);
		const summary = await run(
			{ resource: 'refund', operation: 'getRefundable', paymentId: PAYMENT_ID },
			[answer],
		);
		expect(summary.output[0].json).toEqual({
			refundable: '0.2',
			eligible: true,
			currency: 'LTC',
			paymentId: PAYMENT_ID,
			refundCount: 2,
		});
	});

	it('should simulate only in the sandbox', async () => {
		const ok = await run(
			{
				resource: 'payment',
				operation: 'simulate',
				paymentId: PAYMENT_ID,
				scenario: 'paid',
				simulationOptions: {},
			},
			[
				{
					statusCode: 200,
					body: { ok: true, data: { paymentId: PAYMENT_ID, status: 'SWEEP_QUEUED' } },
				},
			],
		);
		expect(ok.requests[0].url).toBe(
			`https://sandbox.liddie.io/api/v1/sandbox/payments/${PAYMENT_ID}/simulate`,
		);
		const refused = await runError(
			{
				resource: 'payment',
				operation: 'simulate',
				paymentId: PAYMENT_ID,
				scenario: 'paid',
				simulationOptions: {},
			},
			[],
			{ creds: credentials({ environment: 'production', apiKey: LIVE_KEY }) },
		);
		expect(refused.error).toBeInstanceOf(NodeOperationError);
		expect(refused.requests).toHaveLength(0);
	});
});

describe('Liddie node: pagination', () => {
	const page = (count: number, start: number, total: number): FakeResponse => ({
		statusCode: 200,
		body: { items: Array.from({ length: count }, (_, k) => ({ _id: `p${start + k}` })), total },
	});

	it('should page through every payment when returning all', async () => {
		const { output, requests } = await run(
			{
				resource: 'payment',
				operation: 'getAll',
				returnAll: true,
				filters: { status: 'FINISHED' },
			},
			[page(100, 0, 250), page(100, 100, 250), page(50, 200, 250)],
		);
		expect(output).toHaveLength(250);
		expect(requests.map((r) => r.qs)).toEqual([
			{ page: 1, limit: 100, status: 'FINISHED' },
			{ page: 2, limit: 100, status: 'FINISHED' },
			{ page: 3, limit: 100, status: 'FINISHED' },
		]);
	});

	it('should stop at the limit', async () => {
		const { output, requests } = await run(
			{ resource: 'payment', operation: 'getAll', returnAll: false, limit: 120, filters: {} },
			[page(100, 0, 500), page(100, 100, 500)],
		);
		expect(output).toHaveLength(120);
		expect(requests).toHaveLength(2);
	});

	it('should stop when the server returns a short or empty page even if total lies', async () => {
		const { output, requests } = await run(
			{ resource: 'payment', operation: 'getAll', returnAll: true, filters: {} },
			[page(100, 0, 900), page(0, 100, 900)],
		);
		expect(output).toHaveLength(100);
		expect(requests).toHaveLength(2);
	});

	it('should refuse to silently truncate more than 10,000 payments', async () => {
		const { error } = await runError(
			{ resource: 'payment', operation: 'getAll', returnAll: true, filters: {} },
			[page(100, 0, 10000)],
		);
		expect(error).toBeInstanceOf(NodeOperationError);
		expect(error.message).toMatch(/Too many/);
	});
});

describe('Liddie node: errors', () => {
	it('should refuse a key of the other environment before sending anything', async () => {
		const { error, requests } = await runError(createParams(), [], {
			creds: credentials({ environment: 'production', apiKey: SANDBOX_KEY }),
		});
		expect(error).toBeInstanceOf(NodeOperationError);
		expect(error.message).toMatch(/lid_live_/);
		expect(error.message).not.toContain(SANDBOX_KEY);
		expect(requests).toHaveLength(0);
	});

	it('should refuse an invalid amount before sending anything', async () => {
		const { error, requests } = await runError({ ...createParams(), amount: '1e3' }, []);
		expect(error).toBeInstanceOf(NodeOperationError);
		expect(requests).toHaveLength(0);
	});

	it('should surface a bare 400 with the minimum-amount hint', async () => {
		const { error } = await runError(createParams(), [
			{ statusCode: 400, body: { error: 'Payment creation failed' } },
		]);
		expect(error).toBeInstanceOf(NodeApiError);
		expect(error.message).toBe('Payment creation failed');
		expect((error as NodeApiError).description).toMatch(/minimum/);
		expect((error as NodeApiError).httpCode).toBe('400');
	});

	it('should surface the code of an enveloped error', async () => {
		const { error } = await runError(createParams(), [
			{
				statusCode: 409,
				body: {
					ok: false,
					error: { code: 'DISPLAY_CURRENCY_CHANGED', message: 'Display currency changed' },
				},
			},
		]);
		expect(error.message).toBe('Display currency changed [DISPLAY_CURRENCY_CHANGED]');
	});

	it('should explain a 401 without the key', async () => {
		const { error } = await runError(createParams(), [
			{
				statusCode: 401,
				body: {
					ok: false,
					error: { code: 'API_KEY_WRONG_ENVIRONMENT', message: 'Wrong environment' },
				},
			},
		]);
		expect((error as NodeApiError).description).toMatch(/API key/);
		expect(JSON.stringify(error)).not.toContain(SANDBOX_KEY);
	});

	it('should redact the key if a server ever echoes it', async () => {
		const { error } = await runError(createParams(), [
			{ statusCode: 400, body: { error: `bad key ${SANDBOX_KEY}` } },
		]);
		expect(error.message).toBe('bad key [redacted]');
		expect(JSON.stringify(error)).not.toContain(SANDBOX_KEY);
	});

	it('should not leak transport error details', async () => {
		const transportError = Object.assign(
			new Error(`connect failed with Authorization: Bearer ${SANDBOX_KEY}`),
			{
				code: 'ECONNREFUSED',
			},
		);
		const balances = { resource: 'balance', operation: 'getAll', returnAll: true };
		const { error } = await runError(balances, [{ throws: transportError }]);
		expect(error).toBeInstanceOf(NodeApiError);
		expect(error.message).toBe('Could not reach Liddie');
		expect((error as NodeApiError).description).toMatch(/ECONNREFUSED/);
		expect(error.message).not.toContain('Bearer');
		expect(JSON.stringify(error)).not.toContain(SANDBOX_KEY);
		expect(String((error as NodeApiError).description)).not.toContain(SANDBOX_KEY);

		const timeout = await runError(balances, [{ throws: new Error(`timeout ${SANDBOX_KEY}`) }]);
		expect(timeout.error.message).toBe('Could not reach Liddie');
		expect(JSON.stringify(timeout.error)).not.toContain(SANDBOX_KEY);

		// A code or name carrying the key is dropped, not shown.
		const codeLeak = await runError(balances, [
			{ throws: Object.assign(new Error('x'), { code: `E_${SANDBOX_KEY}`, name: SANDBOX_KEY }) },
		]);
		expect(JSON.stringify(codeLeak.error)).not.toContain(SANDBOX_KEY);
		expect(String((codeLeak.error as NodeApiError).description)).not.toContain('lid_');
	});

	it('should treat non-JSON and wrong-shape 2xx answers as errors, not data', async () => {
		const lies: unknown[] = [
			'<html>gateway</html>',
			null,
			[],
			{ items: 'x', total: 1 },
			{ items: [1, 2], total: 2 },
			{ items: [], total: '0' },
		];
		for (const body of lies) {
			const { error } = await runError(
				{ resource: 'payment', operation: 'getAll', returnAll: true, filters: {} },
				[{ statusCode: 200, body }],
			);
			expect(error.message, JSON.stringify(body)).toMatch(/Unexpected/);
		}
		// A state-changing request answered with a wrong shape may still have committed.
		const created = await runError(createParams(), [{ statusCode: 201, body: { paymentId: 42 } }]);
		expect(created.error.message).toMatch(/may have been created/);
		const currencies = await runError(
			{ resource: 'currency', operation: 'getAll', returnAll: true },
			[{ statusCode: 200, body: [{ name: 'no ticker' }] }],
		);
		expect(currencies.error.message).toMatch(/Unexpected/);
		const refund = await runError({ resource: 'refund', operation: 'get', refundId: PAYMENT_ID }, [
			{ statusCode: 200, body: { ok: false, data: {} } },
		]);
		expect(refund.error.message).toMatch(/Unexpected/);
		const refundCreate = await runError(
			{
				resource: 'refund',
				operation: 'create',
				paymentId: PAYMENT_ID,
				amount: '0.1',
				destinationAddress: 'ltc1qpayer',
				additionalFields: {},
			},
			[{ statusCode: 200, body: { ok: true, data: {} } }],
		);
		expect(refundCreate.error.message).toMatch(/may have been created/);
		const cancel = await runError(
			{ resource: 'payment', operation: 'cancel', paymentId: PAYMENT_ID },
			[{ statusCode: 200, body: { success: 'yes' } }],
		);
		expect(cancel.error.message).toMatch(/may have been cancelled/);
	});

	it('should report each failing item and continue when Continue On Fail is set', async () => {
		const { output } = await run(
			[createParams(), { ...createParams(), amount: 'abc' }],
			[{ statusCode: 201, body: createdPayment }],
			{ continueOnFail: true },
		);
		expect(output).toHaveLength(2);
		expect(output[0].json.id).toBe(PAYMENT_ID);
		expect(output[1].json.error).toMatch(/Amount/);
		expect(output[1].pairedItem).toEqual({ item: 1 });
	});

	it('should refuse an unknown resource or operation', async () => {
		const { error } = await runError({ resource: 'withdrawal', operation: 'create' }, []);
		expect(error.message).toMatch(/Unsupported operation/);
		const proto = await runError({ resource: 'payment', operation: '__proto__' }, []);
		expect(proto.error.message).toMatch(/Unsupported operation/);
	});
});
