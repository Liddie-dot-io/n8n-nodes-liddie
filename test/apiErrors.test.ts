import { NodeApiError, NodeOperationError, type IDataObject } from 'n8n-workflow';
import { describe, expect, it } from 'vitest';

import { Liddie } from '../nodes/Liddie/Liddie.node';
import {
	ERROR_FIELD_NAMES,
	MAX_RETRY_AFTER_SECONDS,
	parseRetryAfter,
	retryAfterFromHeaders,
	safeErrorFields,
} from '../nodes/Liddie/shared/apiError';
import { PAYMENT_CREATE_NOT_COMMITTED_CODES } from '../nodes/Liddie/shared/operations';
import { SANDBOX_KEY, executeHarness, type FakeResponse } from './helpers';

const PAYMENT_ID = '6a0000000000000000000001';
const node = new Liddie();

const createParams = (additionalFields: IDataObject = {}): IDataObject => ({
	resource: 'payment',
	operation: 'create',
	amount: '4',
	currency: 'USDT_TRC20',
	additionalFields,
});

const refundParams = (): IDataObject => ({
	resource: 'refund',
	operation: 'create',
	paymentId: PAYMENT_ID,
	amount: '0.001',
	destinationAddress: 'ltc1qdestination',
	additionalFields: { idempotencyKey: 'refund-1' },
});

const run = async (params: IDataObject, responses: FakeResponse[]) => {
	const harness = executeHarness({ params, responses, continueOnFail: true });
	const output = await node.execute.call(harness.ctx);
	return output[0].map((item) => item.json);
};

const runError = async (params: IDataObject, responses: FakeResponse[]) => {
	const harness = executeHarness({ params, responses });
	try {
		await node.execute.call(harness.ctx);
	} catch (error) {
		return error as NodeApiError | NodeOperationError;
	}
	throw new Error('expected the node to fail');
};

const refusal = (
	statusCode: number,
	error: IDataObject,
	headers?: Record<string, unknown>,
): FakeResponse => ({ statusCode, body: { ok: false, error }, headers });

const BELOW_MINIMUM = {
	code: 'AMOUNT_BELOW_MINIMUM',
	message: 'Minimum amount for USDT (TRC-20) is 10.00 USD',
	currency: 'USDT_TRC20',
	minimumAmount: 10,
	minimumCurrency: 'USD',
	minimumUsd: 10,
};

const BELOW_FEE = {
	code: 'AMOUNT_BELOW_FEE',
	message:
		'Amount too low: the fee (~1.2 USDT_TRC20) meets or exceeds the payment amount (1.05 USDT_TRC20). Raise the amount',
	currency: 'USDT_TRC20',
	amount: '1.05',
	feeAmount: '1.2',
};

describe('refusal figures', () => {
	it('should put the code, HTTP status and minimum in the Continue On Fail output', async () => {
		const [json] = await run(createParams(), [refusal(400, BELOW_MINIMUM)]);
		expect(json).toEqual({
			error: 'Minimum amount for USDT (TRC-20) is 10.00 USD [AMOUNT_BELOW_MINIMUM]',
			description:
				'The minimum for this coin is 10.00 USD: use at least that amount, or another coin. Currency > Get Minimum Order Amounts lists the minimum of every coin.',
			code: 'AMOUNT_BELOW_MINIMUM',
			httpCode: '400',
			errorDetails: {
				currency: 'USDT_TRC20',
				minimumAmount: '10.00',
				minimumCurrency: 'USD',
				minimumUsd: '10.00',
			},
		});
	});

	it('should keep the figures on the NodeApiError too', async () => {
		const error = await runError(createParams(), [refusal(400, BELOW_MINIMUM)]);
		expect(error).toBeInstanceOf(NodeApiError);
		expect(error.errorResponse).toMatchObject({
			code: 'AMOUNT_BELOW_MINIMUM',
			errorDetails: { minimumAmount: '10.00', minimumCurrency: 'USD' },
		});
		expect(error.errorResponse).not.toHaveProperty('minimumAmount');
		expect(error.context.liddieApiError).toMatchObject({ code: 'AMOUNT_BELOW_MINIMUM' });
	});

	it('should give a tailored hint with the figures for AMOUNT_BELOW_FEE', async () => {
		const [json] = await run(createParams(), [refusal(400, BELOW_FEE)]);
		expect(json.code).toBe('AMOUNT_BELOW_FEE');
		expect(json.errorDetails).toEqual({ currency: 'USDT_TRC20', amount: '1.05', feeAmount: '1.2' });
		expect(json.description).toMatch(
			/^The fee \(1\.2 USDT_TRC20, commission and network cost\) meets or exceeds the payment amount \(1\.05 USDT_TRC20\), so the payment would net nothing\. Use a larger amount/,
		);
	});

	it('should still hint AMOUNT_BELOW_FEE when the figures are missing or malformed', async () => {
		const [json] = await run(createParams(), [
			refusal(400, { code: 'AMOUNT_BELOW_FEE', message: 'Amount too low', amount: '1e3' }),
		]);
		expect(json).not.toHaveProperty('errorDetails');
		expect(json.description).toMatch(
			/^The fee \(commission and network cost\) meets or exceeds the payment amount, so/,
		);
	});

	it('should hint a refund AMOUNT_BELOW_FEE with its network fee', async () => {
		const [json] = await run(refundParams(), [
			refusal(400, {
				code: 'AMOUNT_BELOW_FEE',
				message: 'Amount below fee',
				currency: 'LTC',
				networkFee: '0.002',
			}),
		]);
		expect(json.errorDetails).toEqual({ currency: 'LTC', networkFee: '0.002' });
		expect(json.description).toMatch(/^The network fee \(0\.002 LTC\) meets or exceeds the refund/);
	});

	it('should never echo undocumented or internal keys from the error object', async () => {
		const [json] = await run(createParams(), [
			refusal(400, {
				...BELOW_MINIMUM,
				provider: 'SomeProvider',
				currentSweepCostUsd: 3.21,
				stack: 'Error: at internal.ts:1',
				treasuryHeadroom: '1000',
				__proto__: { polluted: true },
			}),
		]);
		for (const key of [
			'provider',
			'currentSweepCostUsd',
			'stack',
			'treasuryHeadroom',
			'polluted',
		]) {
			expect(json).not.toHaveProperty(key);
			expect(json.errorDetails).not.toHaveProperty(key);
		}
		expect(JSON.stringify(json)).not.toMatch(/SomeProvider|internal\.ts/);
	});

	it('should drop figures of the wrong shape, including a key-shaped value', () => {
		expect(
			safeErrorFields({
				minimumAmount: -5,
				minimumCurrency: 'GBP',
				minimumUsd: 'ten',
				currency: `${SANDBOX_KEY.slice(0, 12)}`,
				amount: { nested: 1 },
				feeAmount: '1.2.3',
				limit: 1.5,
				pending: -1,
				status: 'waiting; drop table',
				field: 'password',
				host: 'evil host/../',
				amountPaid: Number.POSITIVE_INFINITY,
			}),
		).toEqual({});
	});

	it('should keep the documented figures of each refusal shape', () => {
		expect(safeErrorFields({ limit: 500, pending: 500 })).toEqual({ limit: 500, pending: 500 });
		expect(safeErrorFields({ status: 'EXPIRED' })).toEqual({ status: 'EXPIRED' });
		expect(safeErrorFields({ field: 'ipnCallbackUrl', host: 'hooks.example.com' })).toEqual({
			field: 'ipnCallbackUrl',
			host: 'hooks.example.com',
		});
		expect(safeErrorFields({ minimumAmount: 23, minimumUsd: 9.2 })).toEqual({
			minimumAmount: '23.00',
			minimumUsd: '9.20',
		});
		expect(safeErrorFields({ amount: 1e-7 })).toEqual({ amount: '0.0000001' });
		expect(ERROR_FIELD_NAMES).not.toContain('code');
		expect(ERROR_FIELD_NAMES).not.toContain('message');
		expect(ERROR_FIELD_NAMES).not.toContain('error');
		expect(ERROR_FIELD_NAMES).not.toContain('description');
	});

	it('should surface the PENDING_PAYMENTS_LIMIT counts as numbers', async () => {
		const [json] = await run(createParams(), [
			refusal(409, {
				code: 'PENDING_PAYMENTS_LIMIT',
				message: 'Maximum pending payments limit reached',
				limit: 500,
				pending: 500,
			}),
		]);
		expect(json).toMatchObject({
			code: 'PENDING_PAYMENTS_LIMIT',
			errorDetails: { limit: 500, pending: 500 },
		});
	});

	it('should nest a cancel refusal figures so the error item never reads as a payment', async () => {
		const [json] = await run({ resource: 'payment', operation: 'cancel', paymentId: PAYMENT_ID }, [
			refusal(409, {
				code: 'PAYMENT_ALREADY_FUNDED',
				message: 'Funds have already been received for this payment',
				status: 'CONFIRMING',
				amountPaid: '2.5',
				currency: 'LTC',
			}),
		]);
		expect(Object.keys(json).sort()).toEqual(
			['code', 'description', 'error', 'errorDetails', 'httpCode'].sort(),
		);
		expect(json).not.toHaveProperty('status');
		expect(json).not.toHaveProperty('currency');
		expect(json).not.toHaveProperty('amountPaid');
		expect(json.errorDetails).toEqual({ status: 'CONFIRMING', amountPaid: '2.5', currency: 'LTC' });
	});

	it('should format fiat minimums as two-decimal strings and drop a malformed one', () => {
		expect(safeErrorFields({ minimumAmount: 4.6, minimumUsd: '23' })).toEqual({
			minimumAmount: '4.60',
			minimumUsd: '23.00',
		});
		for (const bad of [10.005, '10.123', 1e-7, -1, Number.NaN, Number.POSITIVE_INFINITY, '1e3']) {
			expect(safeErrorFields({ minimumAmount: bad, minimumUsd: bad })).toEqual({});
		}
	});

	it('should drop any figure holding the credential key material, prefixed or not', () => {
		const material = SANDBOX_KEY.replace(/^lid_test_/, '');
		for (const host of [
			material,
			material.toLowerCase(),
			`${material}.example.com`,
			`x${SANDBOX_KEY.toUpperCase()}`,
		]) {
			expect(safeErrorFields({ host }, SANDBOX_KEY)).toEqual({});
		}
		expect(safeErrorFields({ status: material.toUpperCase() }, SANDBOX_KEY)).toEqual({});
		expect(safeErrorFields({ host: 'hooks.example.com' }, SANDBOX_KEY)).toEqual({
			host: 'hooks.example.com',
		});
	});

	it('should never output an echoed key material figure from a refusal', async () => {
		const material = SANDBOX_KEY.replace(/^lid_test_/, '');
		const [json] = await run(createParams(), [
			refusal(400, {
				code: 'CALLBACK_HOST_NOT_ALLOWED',
				message: 'Host not allowed',
				field: 'ipnCallbackUrl',
				host: material,
			}),
		]);
		expect(json.errorDetails).toEqual({ field: 'ipnCallbackUrl' });
		expect(JSON.stringify(json)).not.toContain(material);
	});

	it('should keep the old {"error":"message"} shape working without figures', async () => {
		const [json] = await run(createParams(), [
			{ statusCode: 400, body: { error: 'Payment creation failed' } },
		]);
		expect(json.error).toBe('Payment creation failed');
		expect(json.httpCode).toBe('400');
		expect(json).not.toHaveProperty('code');
	});
});

describe('Retry-After', () => {
	const NOW = Date.parse('2026-12-20T12:00:00Z');

	it('should read delay-seconds and an HTTP date', () => {
		expect(parseRetryAfter('30', NOW)).toBe(30);
		expect(parseRetryAfter(' 0 ', NOW)).toBe(0);
		expect(parseRetryAfter('Sun, 20 Dec 2026 12:01:30 GMT', NOW)).toBe(90);
		expect(parseRetryAfter(['45', '10'], NOW)).toBe(45);
	});

	it('should read a past date as 0', () => {
		expect(parseRetryAfter('Sat, 19 Dec 2026 12:00:00 GMT', NOW)).toBe(0);
	});

	it('should ignore garbage, negative, fractional and huge values', () => {
		for (const value of [
			'soon',
			'-5',
			'1.5',
			'1e3',
			'',
			'99999999999',
			String(MAX_RETRY_AFTER_SECONDS + 1),
			'Fri, 31 Dec 9999 23:59:59 GMT',
			'x'.repeat(100),
			30,
			null,
			undefined,
			{},
		]) {
			expect(parseRetryAfter(value, NOW)).toBeUndefined();
		}
		expect(parseRetryAfter(String(MAX_RETRY_AFTER_SECONDS), NOW)).toBe(MAX_RETRY_AFTER_SECONDS);
	});

	it('should find the header whatever its letter case', () => {
		expect(retryAfterFromHeaders({ 'Retry-After': '12' })).toBe(12);
		expect(retryAfterFromHeaders({ 'retry-after': '7' })).toBe(7);
		expect(retryAfterFromHeaders(undefined)).toBeUndefined();
	});

	it('should report the delay of a 429 in the description and the output', async () => {
		const [json] = await run({ resource: 'balance', operation: 'getAll' }, [
			{
				statusCode: 429,
				body: { ok: false, error: { code: 'RATE_LIMIT_EXCEEDED', message: 'Rate limit exceeded' } },
				headers: { 'retry-after': '42' },
			},
		]);
		expect(json.retryAfterSeconds).toBe(42);
		expect(json.description).toMatch(/Retry after 42 s\.$/);
	});

	it('should leave retryAfterSeconds out when the header is garbage or huge', async () => {
		for (const header of ['later', '999999999']) {
			const [json] = await run({ resource: 'balance', operation: 'getAll' }, [
				{ statusCode: 503, body: { error: 'Unavailable' }, headers: { 'retry-after': header } },
			]);
			expect(json).not.toHaveProperty('retryAfterSeconds');
			expect(json.description).toBe(
				'Liddie could not complete the request right now. Retry later.',
			);
		}
	});

	it('should ignore Retry-After on a 4xx other than 429', async () => {
		const [json] = await run(createParams(), [
			refusal(400, BELOW_MINIMUM, { 'retry-after': '30' }),
		]);
		expect(json).not.toHaveProperty('retryAfterSeconds');
	});
});

describe('payment create 5xx: definite refusal versus unknown outcome', () => {
	it('should cover every 503 the docs list for POST /payments as creating nothing', () => {
		expect([...PAYMENT_CREATE_NOT_COMMITTED_CODES].sort()).toEqual([
			'SWEEP_COST_UNPRICED',
			'URL_HOST_LOOKUP_FAILED',
		]);
	});

	for (const code of ['SWEEP_COST_UNPRICED', 'URL_HOST_LOOKUP_FAILED']) {
		it(`should say no payment was created on 503 ${code}, with the delay`, async () => {
			const error = await runError(createParams({ idempotencyKey: 'order-5' }), [
				refusal(
					503,
					{ code, message: 'Temporarily unavailable; retry shortly', field: 'ipnCallbackUrl' },
					{ 'Retry-After': '30' },
				),
			]);
			expect(error).toBeInstanceOf(NodeApiError);
			expect(error.message).toBe(
				`No payment was created: Temporarily unavailable; retry shortly [${code}]`,
			);
			expect(error.message).not.toMatch(/may have been created/);
			expect(error.description).toMatch(/Retry after 30 s\./);
			expect(error.description).toMatch(/same Idempotency-Key \(order-5\) is safe/);
		});
	}

	it('should put the definite refusal details in the Continue On Fail output', async () => {
		const [json] = await run(createParams(), [
			refusal(
				503,
				{ code: 'SWEEP_COST_UNPRICED', message: 'The network fee cannot be priced right now' },
				{ 'retry-after': '30' },
			),
		]);
		expect(json).toMatchObject({
			code: 'SWEEP_COST_UNPRICED',
			httpCode: '503',
			retryAfterSeconds: 30,
		});
		expect(json.error).toMatch(/^No payment was created:/);
	});

	it('should keep the unknown-outcome advice for any other 5xx, with the delay and code', async () => {
		const [json] = await run(createParams({ idempotencyKey: 'order-6' }), [
			refusal(503, { code: 'SOMETHING_ELSE', message: 'Internal error' }, { 'retry-after': '15' }),
		]);
		expect(json.error).toBe('The payment may have been created (Idempotency-Key order-6)');
		expect(json.description).toMatch(/Retry after 15 s\.$/);
		expect(json).toMatchObject({ code: 'SOMETHING_ELSE', httpCode: '503', retryAfterSeconds: 15 });
	});

	it('should not trust a definite code on a 4xx-looking or codeless 5xx', async () => {
		const [json] = await run(createParams({ idempotencyKey: 'order-7' }), [
			{ statusCode: 502, body: '<html>SWEEP_COST_UNPRICED</html>' },
		]);
		expect(json.error).toBe('The payment may have been created (Idempotency-Key order-7)');
	});

	for (const statusCode of [500, 502]) {
		it(`should keep a ${statusCode} carrying a documented code an unknown outcome`, async () => {
			const [json] = await run(createParams({ idempotencyKey: 'order-8' }), [
				refusal(statusCode, { code: 'SWEEP_COST_UNPRICED', message: 'Unpriced' }),
			]);
			expect(json.error).toBe('The payment may have been created (Idempotency-Key order-8)');
			expect(json.error).not.toMatch(/No payment was created/);
			expect(json).toMatchObject({ code: 'SWEEP_COST_UNPRICED', httpCode: String(statusCode) });
		});
	}

	it('should keep a refund 503 an unknown outcome whatever its code', async () => {
		const error = await runError(refundParams(), [
			refusal(503, { code: 'SWEEP_COST_UNPRICED', message: 'Unpriced' }),
		]);
		expect(error).toBeInstanceOf(NodeOperationError);
		expect(error.message).toBe('The refund may have been created (Idempotency-Key refund-1)');
	});
});
