import { createHmac } from 'node:crypto';

import { describe, expect, it } from 'vitest';

import { WEBHOOK_TOLERANCE_SECONDS, verifyWebhook } from '../nodes/Liddie/shared/webhook';

const SECRET = '3f'.repeat(32);
const NOW = 1_800_000_000;

const payload = {
	event: 'payment.finished',
	paymentId: '6a0000000000000000000001',
	amount: 0.5,
	amountPaid: 0.5,
	underpaid: false,
	livemode: false,
};

const sign = (body: string, timestamp: number | string, secret = SECRET): string =>
	createHmac('sha256', secret).update(`${timestamp}.${body}`).digest('hex');

const signedRequest = (body = JSON.stringify(payload), timestamp: number = NOW) => ({
	rawBody: Buffer.from(body, 'utf8'),
	headers: {
		'x-liddie-sig': sign(body, timestamp),
		'x-liddie-timestamp': String(timestamp),
		'x-liddie-event': 'payment.finished',
		'x-liddie-delivery-id': 'dlv_1',
	} as Record<string, string | string[] | undefined>,
});

const verify = (
	input: { rawBody: unknown; headers: unknown },
	secret: unknown = SECRET,
	nowSeconds = NOW,
) => verifyWebhook({ ...input, secret, nowSeconds });

describe('verifyWebhook', () => {
	it('should accept a correctly signed delivery and return the signed payload', () => {
		const result = verify(signedRequest());
		expect(result).toEqual({
			ok: true,
			event: 'payment.finished',
			paymentId: payload.paymentId,
			deliveryId: 'dlv_1',
			dedupeKey: `${payload.paymentId}:payment.finished:0.5`,
			payload,
		});
	});

	it('should accept the raw body as a string', () => {
		const request = signedRequest();
		expect(verify({ ...request, rawBody: request.rawBody.toString('utf8') }).ok).toBe(true);
	});

	it('should reject a tampered body', () => {
		const request = signedRequest();
		const tampered = Buffer.from(
			request.rawBody.toString('utf8').replace('0.5,"underpaid"', '5,"underpaid"'),
		);
		expect(verify({ ...request, rawBody: tampered })).toEqual({
			ok: false,
			reason: 'signature mismatch',
		});
	});

	it('should reject a re-serialized body even when it is equivalent JSON', () => {
		const request = signedRequest(JSON.stringify(payload, null, 2));
		expect(verify({ ...request, rawBody: Buffer.from(JSON.stringify(payload)) }).ok).toBe(false);
	});

	it('should reject a signature made with another secret', () => {
		expect(verify(signedRequest(), 'b'.repeat(64))).toEqual({
			ok: false,
			reason: 'signature mismatch',
		});
	});

	it('should fail closed when the secret is missing or not a string', () => {
		expect(verify(signedRequest(), '')).toEqual({ ok: false, reason: 'missing secret' });
		for (const secret of [undefined, null, 12345, Buffer.from(SECRET)]) {
			expect(verifyWebhook({ ...signedRequest(), secret, nowSeconds: NOW }).ok).toBe(false);
		}
	});

	it('should reject a delivery without a signature header', () => {
		const { headers, rawBody } = signedRequest();
		delete headers['x-liddie-sig'];
		expect(verify({ rawBody, headers })).toEqual({
			ok: false,
			reason: 'missing or malformed signature',
		});
	});

	it('should reject a delivery without a timestamp header', () => {
		const { headers, rawBody } = signedRequest();
		delete headers['x-liddie-timestamp'];
		expect(verify({ rawBody, headers })).toEqual({
			ok: false,
			reason: 'missing or invalid timestamp',
		});
	});

	it('should reject a replay outside the tolerance window, old or future', () => {
		const old = signedRequest(undefined, NOW - WEBHOOK_TOLERANCE_SECONDS - 1);
		expect(verify(old)).toEqual({ ok: false, reason: 'timestamp outside tolerance' });
		const future = signedRequest(undefined, NOW + WEBHOOK_TOLERANCE_SECONDS + 1);
		expect(verify(future)).toEqual({ ok: false, reason: 'timestamp outside tolerance' });
		const edge = signedRequest(undefined, NOW - WEBHOOK_TOLERANCE_SECONDS);
		expect(verify(edge).ok).toBe(true);
	});

	it('should reject non-numeric, fractional, negative or exponent timestamps', () => {
		for (const timestamp of ['abc', '1.8e9', '-1800000000', `${NOW}.5`, ` ${NOW}`, '']) {
			const { headers, rawBody } = signedRequest();
			headers['x-liddie-timestamp'] = timestamp;
			headers['x-liddie-sig'] = sign(rawBody.toString(), timestamp);
			expect(verify({ rawBody, headers }).ok).toBe(false);
		}
	});

	it('should reject malformed signatures without throwing', () => {
		for (const signature of ['zz'.repeat(32), 'ab', `${'a'.repeat(64)}00`, 'A'.repeat(63), '']) {
			const { headers, rawBody } = signedRequest();
			headers['x-liddie-sig'] = signature;
			expect(verify({ rawBody, headers }).ok).toBe(false);
		}
	});

	it('should accept an upper-case hex signature and mixed-case header names', () => {
		const { headers, rawBody } = signedRequest();
		const upper = {
			'X-Liddie-Sig': String(headers['x-liddie-sig']).toUpperCase(),
			'X-Liddie-Timestamp': headers['x-liddie-timestamp'],
		};
		expect(verify({ rawBody, headers: upper }).ok).toBe(true);
	});

	it('should use the first value of a repeated header', () => {
		const { headers, rawBody } = signedRequest();
		headers['x-liddie-sig'] = [String(headers['x-liddie-sig']), 'f'.repeat(64)];
		expect(verify({ rawBody, headers }).ok).toBe(true);
		headers['x-liddie-sig'] = ['f'.repeat(64), sign(rawBody.toString(), NOW)];
		expect(verify({ rawBody, headers }).ok).toBe(false);
	});

	it('should reject a validly signed body that is not JSON', () => {
		const request = signedRequest('not json{');
		expect(verify(request)).toEqual({ ok: false, reason: 'body is not JSON' });
	});

	it('should reject validly signed JSON that is not an object', () => {
		for (const body of ['[1,2]', 'null', '"text"', '42']) {
			expect(verify(signedRequest(body))).toEqual({
				ok: false,
				reason: 'body is not a JSON object',
			});
		}
	});

	it('should reject a signed body whose event or paymentId has the wrong type', () => {
		const shapes = [
			{ ...payload, event: 42 },
			{ ...payload, event: '' },
			{ ...payload, paymentId: { $ne: null } },
			{ event: 'payment.finished' },
		];
		for (const shape of shapes) {
			expect(verify(signedRequest(JSON.stringify(shape)))).toEqual({
				ok: false,
				reason: 'body lacks event or paymentId',
			});
		}
	});

	it('should reject an event header that disagrees with the signed body', () => {
		const { headers, rawBody } = signedRequest();
		headers['x-liddie-event'] = 'payment.cancelled';
		expect(verify({ rawBody, headers })).toEqual({
			ok: false,
			reason: 'event header does not match the signed body',
		});
	});

	it('should reject a raw body of the wrong type instead of re-serializing it', () => {
		const { headers } = signedRequest();
		expect(verify({ rawBody: payload, headers })).toEqual({
			ok: false,
			reason: 'raw body required',
		});
		expect(verify({ rawBody: undefined, headers }).ok).toBe(false);
	});

	it('should tolerate missing or junk header containers', () => {
		const { rawBody } = signedRequest();
		expect(verify({ rawBody, headers: undefined }).ok).toBe(false);
		expect(verify({ rawBody, headers: 'x-liddie-sig: 00' }).ok).toBe(false);
		expect(verify({ rawBody, headers: { 'x-liddie-sig': 7, 'x-liddie-timestamp': NOW } }).ok).toBe(
			false,
		);
	});

	it('should give a dedupe key built only from signed fields', () => {
		const first = verify(signedRequest());
		const { headers, rawBody } = signedRequest();
		headers['x-liddie-delivery-id'] = 'attacker-chosen';
		const second = verify({ rawBody, headers });
		expect(first.ok && second.ok).toBe(true);
		if (first.ok && second.ok) expect(second.dedupeKey).toBe(first.dedupeKey);
	});
});
