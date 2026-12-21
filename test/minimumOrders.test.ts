import { NodeApiError, type IDataObject } from 'n8n-workflow';
import { describe, expect, it } from 'vitest';

import { Liddie } from '../nodes/Liddie/Liddie.node';
import { buildGetMinimumOrders } from '../nodes/Liddie/shared/requests';
import { LIVE_KEY, SANDBOX_KEY, credentials, executeHarness, type FakeResponse } from './helpers';

const node = new Liddie();

const params = (extra: IDataObject = {}): IDataObject => ({
	resource: 'currency',
	operation: 'getMinimumOrderAmounts',
	fiatCurrency: 'EUR',
	currency: '',
	...extra,
});

const run = async (
	p: IDataObject,
	responses: FakeResponse[],
	extra: Partial<Parameters<typeof executeHarness>[0]> = {},
) => {
	const harness = executeHarness({ params: p, responses, ...extra });
	const output = await node.execute.call(harness.ctx);
	return {
		rows: output[0].map((item) => item.json),
		requests: harness.requests,
		authenticated: harness.authenticated,
	};
};

const runError = async (p: IDataObject, responses: FakeResponse[]) => {
	const harness = executeHarness({ params: p, responses });
	try {
		await node.execute.call(harness.ctx);
	} catch (error) {
		return error as Error & { description?: string };
	}
	throw new Error('expected the node to fail');
};

const NEW_ROWS = [
	{
		currency: 'BTC',
		minimumAmount: 22.98,
		minimumCurrency: 'EUR',
		minimumUsd: 25,
		minAmountUsd: 25,
		minAmountCrypto: 0.0005490724052998464,
		minAmountCryptoStr: '0.00054908',
		feeBps: 40,
	},
	{
		currency: 'DOGE',
		minimumAmount: 4.6,
		minimumCurrency: 'EUR',
		minimumUsd: 5,
		minAmountUsd: 5,
		minAmountCrypto: 104.01784069182443,
		minAmountCryptoStr: null,
		feeBps: 40,
	},
];

// The shape the deployed API still answers (before 2026-12-21): no enforced minimum, USD only.
const OLD_ROWS = [
	{ currency: 'BTC', minAmountCrypto: 0.0004166666666666667, minAmountUsd: 25, feeBps: 40 },
	{ currency: 'ETH', minAmountCrypto: 0.0033333333333333335, minAmountUsd: 10, feeBps: 40 },
];

describe('Currency > Get Minimum Order Amounts', () => {
	it('should call the public route on the sandbox origin without the API key', async () => {
		const { rows, requests, authenticated } = await run(params(), [
			{ statusCode: 200, body: { ok: true, data: NEW_ROWS } },
		]);
		expect(requests).toHaveLength(1);
		expect(requests[0].url).toBe('https://sandbox.liddie.io/api/v1/min-orders');
		expect(requests[0].method).toBe('GET');
		expect(requests[0].qs).toEqual({ fiat: 'EUR' });
		expect(requests[0].disableFollowRedirect).toBe(true);
		expect(requests[0].allowedDomains).toBe('sandbox.liddie.io');
		expect(authenticated).toEqual([false]);
		expect(JSON.stringify(requests[0])).not.toContain(SANDBOX_KEY);
		expect(rows).toEqual([
			{
				currency: 'BTC',
				minimumAmount: '22.98',
				minimumCurrency: 'EUR',
				minimumUsd: '25.00',
				minAmountCryptoStr: '0.00054908',
			},
			{
				currency: 'DOGE',
				minimumAmount: '4.60',
				minimumCurrency: 'EUR',
				minimumUsd: '5.00',
				minAmountCryptoStr: null,
			},
		]);
		for (const row of rows) {
			expect(row).not.toHaveProperty('feeBps');
			expect(row).not.toHaveProperty('minAmountCrypto');
		}
	});

	it('should use the production origin for a production credential', async () => {
		const { requests } = await run(
			params({ fiatCurrency: 'USD' }),
			[{ statusCode: 200, body: { ok: true, data: [] } }],
			{ creds: credentials({ environment: 'production', apiKey: LIVE_KEY }) },
		);
		expect(requests[0].url).toBe('https://api.liddie.io/api/v1/min-orders');
		expect(requests[0].qs).toEqual({ fiat: 'USD' });
	});

	it('should get one coin from the single-currency route', async () => {
		const { rows, requests } = await run(params({ currency: 'btc' }), [
			{ statusCode: 200, body: { ok: true, data: NEW_ROWS[0] } },
		]);
		expect(requests[0].url).toBe('https://sandbox.liddie.io/api/v1/min-orders/BTC');
		expect(rows).toHaveLength(1);
		expect(rows[0].minimumAmount).toBe('22.98');
	});

	it('should never send feeBps', () => {
		const request = buildGetMinimumOrders('usd', 'LTC');
		expect(request.qs).toEqual({ fiat: 'USD' });
		expect(JSON.stringify(request)).not.toMatch(/feeBps/);
	});

	it('should refuse a fiat other than USD or EUR and a malformed ticker before any request', async () => {
		expect(() => buildGetMinimumOrders('GBP')).toThrow(/USD or EUR/);
		expect(() => buildGetMinimumOrders(undefined)).toThrow(/USD or EUR/);
		expect(() => buildGetMinimumOrders('USD', '../ledger')).toThrow(/currency ticker/);
		const error = await runError(params({ fiatCurrency: 'GBP' }), []);
		expect(error.message).toMatch(/USD or EUR/);
	});

	it('should output nulls and a warning on the old shape, never a derived minimum', async () => {
		const { rows } = await run(params(), [{ statusCode: 200, body: { ok: true, data: OLD_ROWS } }]);
		expect(rows).toHaveLength(2);
		for (const row of rows) {
			expect(row.minimumAmount).toBeNull();
			expect(row.minimumCurrency).toBeNull();
			expect(row.minimumUsd).toBeNull();
			expect(row.minAmountCryptoStr).toBeNull();
			expect(row.warning).toMatch(/did not return the enforced minimum/);
			expect(JSON.stringify(row)).not.toMatch(/"25"|"10"|0\.00041/);
		}
		expect(rows.map((row) => row.currency)).toEqual(['BTC', 'ETH']);
	});

	it('should null a malformed or unlabelled figure instead of passing it on', async () => {
		const { rows } = await run(params({ fiatCurrency: 'USD' }), [
			{
				statusCode: 200,
				body: {
					ok: true,
					data: [
						{ currency: 'LTC', minimumAmount: 5, minimumUsd: 5 },
						{ currency: 'XRP', minimumAmount: -1, minimumCurrency: 'USD', minimumUsd: 'NaN' },
						{
							currency: 'TRX',
							minimumAmount: '1e2',
							minimumCurrency: 'USD',
							minAmountCryptoStr: 7,
						},
						{ currency: 'SOL', minimumAmount: 0, minimumCurrency: 'USD' },
					],
				},
			},
		]);
		for (const row of rows) {
			expect(row.minimumAmount).toBeNull();
			expect(row.minimumCurrency).toBeNull();
			expect(row.warning).toMatch(/did not return the enforced minimum/);
		}
		expect(rows[0].minimumUsd).toBe('5.00');
		expect(rows[1].minimumUsd).toBeNull();
		expect(rows[1].warning).toMatch(/minimumUsd in an unexpected shape/);
		expect(rows[2].minAmountCryptoStr).toBeNull();
	});

	it('should format fiat minimums as fixed two-decimal strings without float arithmetic', async () => {
		const { rows } = await run(params({ fiatCurrency: 'EUR' }), [
			{
				statusCode: 200,
				body: {
					ok: true,
					data: [
						{ currency: 'BTC', minimumAmount: 23, minimumCurrency: 'EUR', minimumUsd: 9.2 },
						{ currency: 'ETH', minimumAmount: '0.1', minimumCurrency: 'EUR', minimumUsd: '4.60' },
					],
				},
			},
		]);
		expect(rows[0]).toMatchObject({ minimumAmount: '23.00', minimumUsd: '9.20' });
		expect(rows[1]).toMatchObject({ minimumAmount: '0.10', minimumUsd: '4.60' });
		for (const row of rows) expect(row).not.toHaveProperty('warning');
	});

	it('should null a fiat minimum with more than two decimals and warn, never round it', async () => {
		const { rows } = await run(params({ fiatCurrency: 'USD' }), [
			{
				statusCode: 200,
				body: {
					ok: true,
					data: [
						{ currency: 'BTC', minimumAmount: 22.985, minimumCurrency: 'USD', minimumUsd: 25 },
						{ currency: 'ETH', minimumAmount: 10, minimumCurrency: 'USD', minimumUsd: '9.999' },
					],
				},
			},
		]);
		expect(rows[0].minimumAmount).toBeNull();
		expect(rows[0].minimumCurrency).toBeNull();
		expect(rows[0].warning).toMatch(/did not return the enforced minimum/);
		expect(rows[1].minimumAmount).toBe('10.00');
		expect(rows[1].minimumUsd).toBeNull();
		expect(rows[1].warning).toBe('Liddie sent minimumUsd in an unexpected shape, so it is null.');
	});

	it('should warn when the minimum is in another fiat than requested', async () => {
		const { rows } = await run(params({ fiatCurrency: 'EUR' }), [
			{
				statusCode: 200,
				body: { ok: true, data: [{ currency: 'LTC', minimumAmount: 5, minimumCurrency: 'USD' }] },
			},
		]);
		expect(rows[0]).toMatchObject({ minimumAmount: '5.00', minimumCurrency: 'USD' });
		expect(rows[0].warning).toBe('Liddie gave this minimum in USD, not the requested EUR.');
	});

	it('should refuse a response of the wrong shape instead of returning silent data', async () => {
		for (const body of [
			{ ok: true, data: { currency: 'BTC' } },
			{ ok: true, data: [{ minimumAmount: 5 }] },
			{ ok: true, data: ['BTC'] },
			{ ok: false, data: [] },
			[{ currency: 'BTC' }],
			'not json',
		]) {
			const error = await runError(params(), [{ statusCode: 200, body }]);
			expect(error).toBeInstanceOf(NodeApiError);
			expect(error.message).toBe('Unexpected minimum order list from Liddie');
		}
	});

	it('should refuse a single-currency answer for another coin', async () => {
		const error = await runError(params({ currency: 'LTC' }), [
			{ statusCode: 200, body: { ok: true, data: NEW_ROWS[0] } },
		]);
		expect(error.message).toBe('Unexpected minimum order list from Liddie');
	});

	it('should report 400 INVALID_FIAT_CURRENCY with its code', async () => {
		const harness = executeHarness({
			params: params(),
			responses: [
				{
					statusCode: 400,
					body: {
						ok: false,
						error: { code: 'INVALID_FIAT_CURRENCY', message: 'fiat must be one of USD, EUR' },
					},
				},
			],
			continueOnFail: true,
		});
		const [json] = (await node.execute.call(harness.ctx))[0].map((item) => item.json);
		expect(json).toMatchObject({
			error: 'fiat must be one of USD, EUR [INVALID_FIAT_CURRENCY]',
			code: 'INVALID_FIAT_CURRENCY',
			httpCode: '400',
		});
	});

	it('should hint an unknown coin on the single-currency route', async () => {
		const error = await runError(params({ currency: 'ABC' }), [
			{
				statusCode: 400,
				body: { ok: false, error: { code: 'CURRENCY_NOT_AVAILABLE', message: 'Not available' } },
			},
		]);
		expect(error.description).toMatch(/Leave Currency empty/);
	});

	it('should report a 503 SWEEP_COST_UNPRICED with Retry-After for EUR', async () => {
		const error = await runError(params(), [
			{
				statusCode: 503,
				body: {
					ok: false,
					error: {
						code: 'SWEEP_COST_UNPRICED',
						message: 'The network fee cannot be priced right now',
					},
				},
				headers: { 'Retry-After': '30' },
			},
		]);
		expect(error).toBeInstanceOf(NodeApiError);
		expect(error.message).toBe('The network fee cannot be priced right now [SWEEP_COST_UNPRICED]');
		expect(error.description).toBe(
			'The EUR exchange rate is unavailable right now; USD minimums are still served. Retry after 30 s.',
		);
	});

	it('should list the operation with a Title Case name and its parameters', () => {
		const operation = node.description.properties.find(
			(p) => p.name === 'operation' && p.displayOptions?.show?.resource?.includes('currency'),
		);
		const option = operation?.options?.find(
			(o) => 'value' in o && o.value === 'getMinimumOrderAmounts',
		);
		expect(option).toMatchObject({
			name: 'Get Minimum Order Amounts',
			action: 'Get minimum order amounts',
		});
		const shown = node.description.properties.filter((p) =>
			p.displayOptions?.show?.operation?.includes('getMinimumOrderAmounts'),
		);
		expect(shown.map((p) => p.displayName)).toEqual([
			'Fiat Currency',
			'Currency Name or ID',
			expect.stringMatching(/^Minimums move with network costs/),
		]);
	});
});
