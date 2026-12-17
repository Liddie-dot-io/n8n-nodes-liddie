import { createHmac } from 'node:crypto';

import { NodeOperationError } from 'n8n-workflow';
import { describe, expect, it } from 'vitest';

import { LiddieTrigger } from '../nodes/LiddieTrigger/LiddieTrigger.node';
import { LIVE_KEY, WEBHOOK_SECRET, credentials, hookHarness, webhookHarness } from './helpers';

const trigger = new LiddieTrigger();

const delivery = (
	payload: Record<string, unknown>,
	secret = WEBHOOK_SECRET,
	timestamp = Math.floor(Date.now() / 1000),
) => {
	const body = JSON.stringify(payload);
	return {
		rawBody: Buffer.from(body),
		headers: {
			'x-liddie-sig': createHmac('sha256', secret).update(`${timestamp}.${body}`).digest('hex'),
			'x-liddie-timestamp': String(timestamp),
			'x-liddie-event': String(payload.event),
			'x-liddie-delivery-id': 'dlv_9',
		},
	};
};

const finished = {
	event: 'payment.finished',
	paymentId: '6a0000000000000000000001',
	amountPaid: 0.5,
	livemode: false,
};

describe('Liddie Trigger: webhook', () => {
	it('should emit one item for a verified delivery', async () => {
		const { ctx, response } = webhookHarness(delivery(finished));
		const result = await trigger.webhook.call(ctx);
		expect(response.statusCode).toBeUndefined();
		expect(result.workflowData).toEqual([
			[
				{
					json: {
						event: 'payment.finished',
						paymentId: finished.paymentId,
						dedupeKey: `${finished.paymentId}:payment.finished:0.5`,
						deliveryId: 'dlv_9',
						livemode: false,
						payload: finished,
					},
				},
			],
		]);
	});

	it('should answer 401 and emit nothing for a forged signature', async () => {
		const { ctx, response, warnings } = webhookHarness(delivery(finished, 'f'.repeat(64)));
		const result = await trigger.webhook.call(ctx);
		expect(response.statusCode).toBe(401);
		expect(result).toEqual({ noWebhookResponse: true });
		expect(result.workflowData).toBeUndefined();
		expect(warnings.join(' ')).toMatch(/signature mismatch/);
		expect(warnings.join(' ')).not.toContain(WEBHOOK_SECRET);
	});

	it('should answer 401 when the signature header is missing', async () => {
		const request = delivery(finished);
		const headers: Record<string, string> = { ...request.headers };
		delete headers['x-liddie-sig'];
		const { ctx, response } = webhookHarness({ rawBody: request.rawBody, headers });
		const result = await trigger.webhook.call(ctx);
		expect(response.statusCode).toBe(401);
		expect(result.workflowData).toBeUndefined();
	});

	it('should answer 401 for a replayed old delivery', async () => {
		const old = delivery(finished, WEBHOOK_SECRET, Math.floor(Date.now() / 1000) - 3600);
		const { ctx, response } = webhookHarness(old);
		await trigger.webhook.call(ctx);
		expect(response.statusCode).toBe(401);
	});

	it('should fail closed with 401 when the credential has no secret', async () => {
		const { ctx, response } = webhookHarness({
			...delivery(finished),
			creds: credentials({ webhookSecret: '' }),
		});
		const result = await trigger.webhook.call(ctx);
		expect(response.statusCode).toBe(401);
		expect(result.workflowData).toBeUndefined();
	});

	it('should answer 401 when n8n hands over a parsed body instead of raw bytes', async () => {
		const request = delivery(finished);
		const { ctx, response } = webhookHarness({ rawBody: finished, headers: request.headers });
		await trigger.webhook.call(ctx);
		expect(response.statusCode).toBe(401);
	});

	it('should read the raw body when it was not read yet', async () => {
		const request = delivery(finished);
		const { ctx } = webhookHarness({
			headers: request.headers,
			readRawBody: async function (this: { rawBody?: Buffer }) {
				this.rawBody = request.rawBody;
			},
		});
		const result = await trigger.webhook.call(ctx);
		expect(result.workflowData).toHaveLength(1);
	});

	it('should acknowledge and ignore events that are not selected', async () => {
		const { ctx, response } = webhookHarness({
			...delivery(finished),
			events: ['payment.expired'],
		});
		const result = await trigger.webhook.call(ctx);
		expect(response.statusCode).toBeUndefined();
		expect(result.workflowData).toBeUndefined();
		expect(result.webhookResponse).toEqual({ ok: true, ignored: 'payment.finished' });
	});

	it('should emit a selected event', async () => {
		const { ctx } = webhookHarness({ ...delivery(finished), events: ['payment.finished'] });
		const result = await trigger.webhook.call(ctx);
		expect(result.workflowData).toHaveLength(1);
	});

	it('should never start a production workflow on a sandbox delivery', async () => {
		const { ctx } = webhookHarness({
			...delivery(finished),
			creds: credentials({ environment: 'production', apiKey: LIVE_KEY }),
		});
		const result = await trigger.webhook.call(ctx);
		expect(result.workflowData).toBeUndefined();
		const live = { ...finished };
		delete (live as { livemode?: boolean }).livemode;
		const liveDelivery = webhookHarness({
			...delivery(live),
			creds: credentials({ environment: 'production', apiKey: LIVE_KEY }),
		});
		const liveResult = await trigger.webhook.call(liveDelivery.ctx);
		expect(liveResult.workflowData?.[0][0].json.livemode).toBe(true);
	});

	it('should never report livemode true for a sandbox credential', async () => {
		// A body without livemode (the production shape) or with a non-boolean value.
		for (const livemode of [undefined, 'false', 1]) {
			const payload: Record<string, unknown> = { ...finished, livemode };
			if (livemode === undefined) delete payload.livemode;
			const { ctx } = webhookHarness(delivery(payload));
			const result = await trigger.webhook.call(ctx);
			expect(result.workflowData?.[0][0].json.livemode, String(livemode)).toBe(false);
		}
	});

	it('should list the emitted events with readable names and keep their values', () => {
		const events = trigger.description.properties.find((p) => p.name === 'events');
		const options = (events?.options ?? []).map((o) => ('value' in o ? [o.name, o.value] : []));
		expect(options).toContainEqual(['Payment Finished', 'payment.finished']);
		expect(options).toContainEqual(['Payment Partially Paid', 'payment.partially_paid']);
		expect(options).toHaveLength(8);
	});
});

describe('Liddie Trigger: credential problems', () => {
	it('should answer 401 when the credential environment cannot be resolved', async () => {
		const { ctx, response } = webhookHarness({
			...delivery(finished),
			creds: credentials({ environment: 'production' }),
		});
		const result = await trigger.webhook.call(ctx);
		expect(response.statusCode).toBe(401);
		expect(result.workflowData).toBeUndefined();
	});
});

describe('Liddie Trigger: activation', () => {
	it('should refuse activation without a webhook secret', async () => {
		await expect(
			trigger.webhookMethods.default.create.call(hookHarness(credentials({ webhookSecret: '  ' }))),
		).rejects.toBeInstanceOf(NodeOperationError);
	});

	it('should refuse activation with a key of the wrong environment', async () => {
		await expect(
			trigger.webhookMethods.default.create.call(
				hookHarness(credentials({ environment: 'production' })),
			),
		).rejects.toBeInstanceOf(NodeOperationError);
	});

	it('should activate with a complete credential', async () => {
		const ctx = hookHarness(credentials());
		await expect(trigger.webhookMethods.default.checkExists.call(ctx)).resolves.toBe(false);
		await expect(trigger.webhookMethods.default.create.call(ctx)).resolves.toBe(true);
		await expect(trigger.webhookMethods.default.delete.call(ctx)).resolves.toBe(true);
	});
});
