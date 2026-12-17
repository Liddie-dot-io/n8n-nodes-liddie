import { describe, expect, it } from 'vitest';

import { ENVIRONMENTS, checkoutUrl, resolveEnvironment } from '../nodes/Liddie/shared/environment';
import {
	buildCancelPayment,
	buildCreatePayment,
	buildCreateRefund,
	buildGetBalances,
	buildGetPayment,
	buildGetRefund,
	buildListCurrencies,
	buildListPayments,
	buildListRefunds,
	buildSimulatePayment,
	parseFiatAmount,
} from '../nodes/Liddie/shared/requests';
import { LIVE_KEY, SANDBOX_KEY } from './helpers';

const PAYMENT_ID = '6a0000000000000000000001';

describe('resolveEnvironment', () => {
	it('should map each environment to the SDK origins', () => {
		expect(resolveEnvironment({ environment: 'sandbox', apiKey: SANDBOX_KEY }).apiBase).toBe(
			'https://sandbox.liddie.io',
		);
		expect(resolveEnvironment({ environment: 'production', apiKey: LIVE_KEY }).apiBase).toBe(
			'https://api.liddie.io',
		);
	});

	it('should refuse a key of the other environment without echoing it', () => {
		const attempt = () => resolveEnvironment({ environment: 'production', apiKey: SANDBOX_KEY });
		expect(attempt).toThrow(/lid_live_/);
		try {
			attempt();
		} catch (error) {
			expect((error as Error).message).not.toContain(SANDBOX_KEY);
		}
		expect(() => resolveEnvironment({ environment: 'sandbox', apiKey: LIVE_KEY })).toThrow(
			/lid_test_/,
		);
	});

	it('should refuse unknown environments and malformed or non-string keys', () => {
		expect(() => resolveEnvironment({ environment: 'staging', apiKey: SANDBOX_KEY })).toThrow();
		expect(() => resolveEnvironment({ environment: '__proto__', apiKey: SANDBOX_KEY })).toThrow();
		expect(() =>
			resolveEnvironment({ environment: 'sandbox', apiKey: `${SANDBOX_KEY}\n` }),
		).toThrow(/malformed/);
		expect(() =>
			resolveEnvironment({ environment: 'sandbox', apiKey: 'lid_test_ab cd efgh' }),
		).toThrow();
		expect(() => resolveEnvironment({ environment: 'sandbox', apiKey: 'lid_test_' })).toThrow();
		expect(() => resolveEnvironment({ environment: 'sandbox', apiKey: 42 })).toThrow();
	});
});

describe('checkoutUrl', () => {
	it('should build the hosted checkout link on the environment origin', () => {
		expect(checkoutUrl(ENVIRONMENTS.production, '/i/abc123')).toBe(
			'https://dash.liddie.io/i/abc123',
		);
		expect(checkoutUrl(ENVIRONMENTS.sandbox, '/i/abc123')).toBe(
			'https://sandbox.liddie.io/i/abc123',
		);
	});

	it('should refuse paths that would leave the origin', () => {
		for (const bad of [
			'//evil.example/i/x',
			'/\\evil.example',
			'https://evil.example/i',
			'/i/a b',
			42,
			undefined,
		]) {
			expect(checkoutUrl(ENVIRONMENTS.sandbox, bad)).toBeUndefined();
		}
	});
});

describe('parseFiatAmount', () => {
	it('should accept plain decimal strings and keep their exact value', () => {
		expect(parseFiatAmount('40')).toBe(40);
		expect(parseFiatAmount('49.90')).toBe(49.9);
		expect(parseFiatAmount(' 0.01 ')).toBe(0.01);
		expect(parseFiatAmount('123456789012.12')).toBe(123456789012.12);
	});

	it('should refuse amounts that are not exact positive decimals', () => {
		const bad: unknown[] = [
			'0',
			'0.00',
			'-5',
			'+5',
			'1e3',
			'0x10',
			'1,000.00',
			'1 000',
			'49.123456789',
			'1234567890123',
			'1234567890.1234567',
			'',
			'abc',
			0.1 + 0.2,
			Number.NaN,
			Infinity,
			null,
			undefined,
			{ amount: 5 },
			[5],
			true,
		];
		for (const value of bad) expect(() => parseFiatAmount(value), String(value)).toThrow(/Amount/);
	});
});

describe('buildCreatePayment', () => {
	it('should build the create request with only the fields given', () => {
		const request = buildCreatePayment({
			amount: '40',
			currency: 'ltc',
			idempotencyKey: 'order-1042',
			merchantOrderId: 'order-1042',
			customerId: '',
			metadata: '{"cart":[1,2]}',
			expiresIn: 3600,
			fiatCurrency: 'USD',
			invoiceCallbackUrl: 'https://shop.example.com/done',
		});
		expect(request).toEqual({
			method: 'POST',
			path: '/api/v1/payments',
			body: {
				amount: 40,
				currency: 'LTC',
				fiatCurrency: 'USD',
				merchantOrderId: 'order-1042',
				invoiceCallbackUrl: 'https://shop.example.com/done',
				metadata: { cart: [1, 2] },
				expiresIn: 3600,
			},
			headers: { 'Idempotency-Key': 'order-1042' },
		});
	});

	it('should let the payer choose when no currency is given', () => {
		const request = buildCreatePayment({ amount: '30', idempotencyKey: 'k1', currency: '' });
		expect(request.body).toEqual({ amount: 30 });
	});

	it('should accept metadata given as an object', () => {
		const request = buildCreatePayment({ amount: '30', idempotencyKey: 'k1', metadata: { a: 1 } });
		expect(request.body?.metadata).toEqual({ a: 1 });
	});

	it('should refuse lying inputs before any request is built', () => {
		const base = { amount: '30', idempotencyKey: 'k1' };
		const bad = [
			{ ...base, idempotencyKey: 'has space' },
			{ ...base, idempotencyKey: '' },
			{ ...base, idempotencyKey: 'x'.repeat(256) },
			{ ...base, currency: 'BTC/../../admin' },
			{ ...base, currency: 7 },
			{ ...base, fiatCurrency: 'GBP' },
			{ ...base, metadata: '{not json' },
			{ ...base, metadata: '[1,2]' },
			{ ...base, metadata: 'null' },
			{ ...base, metadata: JSON.stringify({ blob: 'x'.repeat(9000) }) },
			{ ...base, expiresIn: 59 },
			{ ...base, expiresIn: 172801 },
			{ ...base, expiresIn: 600.5 },
			{ ...base, expiresIn: '3600' },
			{ ...base, merchantOrderId: 'x'.repeat(257) },
			{ ...base, merchantOrderId: { $gt: '' } },
			{ ...base, invoiceCallbackUrl: 'javascript:alert(1)' },
			{ ...base, invoiceCallbackUrl: 'not a url' },
			{ ...base, amount: '-30' },
		];
		for (const input of bad)
			expect(() => buildCreatePayment(input), JSON.stringify(input)).toThrow();
	});
});

describe('payment and refund paths', () => {
	it('should build fixed paths from validated ids', () => {
		expect(buildGetPayment(PAYMENT_ID)).toEqual({
			method: 'GET',
			path: `/api/v1/payments/${PAYMENT_ID}`,
		});
		expect(buildGetPayment(` ${PAYMENT_ID} `).path).toBe(`/api/v1/payments/${PAYMENT_ID}`);
		expect(buildCancelPayment(PAYMENT_ID)).toEqual({
			method: 'POST',
			path: `/api/v1/payments/${PAYMENT_ID}/cancel`,
			body: {},
		});
		expect(buildGetRefund(PAYMENT_ID).path).toBe(`/api/v1/payments/refunds/${PAYMENT_ID}`);
		expect(buildListRefunds(PAYMENT_ID).path).toBe(`/api/v1/payments/${PAYMENT_ID}/refunds`);
		expect(buildListCurrencies()).toEqual({ method: 'GET', path: '/api/v1/currencies' });
		expect(buildGetBalances()).toEqual({ method: 'GET', path: '/api/v1/ledger/balances' });
	});

	it('should refuse ids that could change the path', () => {
		for (const id of [
			'../../admin',
			`${PAYMENT_ID}/cancel`,
			`${PAYMENT_ID}?x=1`,
			'refunds',
			'',
			42,
			null,
		]) {
			expect(() => buildGetPayment(id), String(id)).toThrow(/24-character/);
			expect(() => buildGetRefund(id)).toThrow();
		}
	});
});

describe('buildListPayments', () => {
	it('should send paging and only the filters given', () => {
		expect(
			buildListPayments(
				{
					status: 'FINISHED',
					currency: 'usdt_bsc',
					from: '2026-12-01',
					q: 'order-1',
					excludeAbandoned: true,
				},
				2,
				100,
			),
		).toEqual({
			method: 'GET',
			path: '/api/v1/payments',
			qs: {
				page: 2,
				limit: 100,
				status: 'FINISHED',
				currency: 'USDT_BSC',
				from: '2026-12-01',
				q: 'order-1',
				excludeAbandoned: 'true',
			},
		});
		expect(buildListPayments({ excludeAbandoned: false }, 1, 50).qs).toEqual({
			page: 1,
			limit: 50,
		});
	});

	it('should refuse invalid filters and page sizes', () => {
		expect(() => buildListPayments({ status: 'finished' }, 1, 50)).toThrow(/status/);
		expect(() => buildListPayments({ from: 'yesterday' }, 1, 50)).toThrow(/From/);
		expect(() => buildListPayments({ q: 'x'.repeat(129) }, 1, 50)).toThrow();
		expect(() => buildListPayments({}, 0, 50)).toThrow();
		expect(() => buildListPayments({}, 1, 101)).toThrow();
		expect(() => buildListPayments({}, 1, 1.5)).toThrow();
	});
});

describe('buildCreateRefund', () => {
	it('should keep the crypto amount as the exact decimal string', () => {
		expect(
			buildCreateRefund({
				paymentId: PAYMENT_ID,
				amount: '0.123456789012345678',
				destinationAddress: ' ltc1qexampleaddress ',
				idempotencyKey: 'refund-1',
			}),
		).toEqual({
			method: 'POST',
			path: `/api/v1/payments/${PAYMENT_ID}/refund`,
			body: { amount: '0.123456789012345678', destinationAddress: 'ltc1qexampleaddress' },
			headers: { 'Idempotency-Key': 'refund-1' },
		});
	});

	it('should refuse zero, negative, numeric and malformed amounts and bad addresses', () => {
		const base = {
			paymentId: PAYMENT_ID,
			amount: '1',
			destinationAddress: 'ltc1qexample',
			idempotencyKey: 'r',
		};
		for (const amount of ['0', '0.000', '-1', '1e-3', 0.5, '', ' ', '1.']) {
			expect(() => buildCreateRefund({ ...base, amount }), String(amount)).toThrow(/Amount/);
		}
		for (const destinationAddress of ['abc', 'a b c d e', 'x'.repeat(257), 42]) {
			expect(() => buildCreateRefund({ ...base, destinationAddress })).toThrow(/Destination/);
		}
		expect(() => buildCreateRefund({ ...base, idempotencyKey: undefined })).toThrow(/Idempotency/);
	});
});

describe('buildSimulatePayment', () => {
	it('should build the sandbox simulate request', () => {
		expect(
			buildSimulatePayment({
				paymentId: PAYMENT_ID,
				scenario: 'partial',
				amount: '0.01',
				confirmations: 'stepped',
			}),
		).toEqual({
			method: 'POST',
			path: `/api/v1/sandbox/payments/${PAYMENT_ID}/simulate`,
			body: { scenario: 'partial', amount: '0.01', confirmations: 'stepped' },
		});
	});

	it('should refuse unknown scenarios and malformed amounts', () => {
		expect(() => buildSimulatePayment({ paymentId: PAYMENT_ID, scenario: 'steal' })).toThrow();
		expect(() =>
			buildSimulatePayment({ paymentId: PAYMENT_ID, scenario: 'partial', amount: '01.5' }),
		).toThrow();
		expect(() =>
			buildSimulatePayment({ paymentId: PAYMENT_ID, scenario: 'paid', confirmations: 'fast' }),
		).toThrow();
		expect(() =>
			buildSimulatePayment({ paymentId: PAYMENT_ID, scenario: 'partial', amount: '0.000' }),
		).toThrow();
	});
});
