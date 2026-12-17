import { createHmac, timingSafeEqual } from 'node:crypto';

import type { IDataObject } from 'n8n-workflow';

import { isPlainObject } from './util';

/** Signatures older or newer than this many seconds are rejected (replay window). */
export const WEBHOOK_TOLERANCE_SECONDS = 300;

/**
 * Events Liddie emits on the merchant webhook today, with the label shown in n8n. The API
 * also reserves payment.confirmed and payment.failed, which are not emitted yet; "All
 * Events" lets them through should they ever be.
 */
export const WEBHOOK_EVENT_LABELS = {
	'payment.confirming': 'Payment Confirming',
	'payment.partially_paid': 'Payment Partially Paid',
	'payment.finished': 'Payment Finished',
	'payment.expired': 'Payment Expired',
	'payment.cancelled': 'Payment Cancelled',
	'payment.cross_chain_processed': 'Payment Cross-Chain Processed',
	'payment.repeat_deposit_processed': 'Payment Repeat Deposit Processed',
} as const;

export const WEBHOOK_EVENTS: readonly string[] = Object.keys(WEBHOOK_EVENT_LABELS);

const SIGNATURE_RE = /^[0-9a-f]{64}$/i;
const TIMESTAMP_RE = /^\d{1,12}$/;

export type HeaderBag = Record<string, string | string[] | undefined>;

export type WebhookVerification =
	| {
			ok: true;
			event: string;
			paymentId: string;
			deliveryId: string;
			dedupeKey: string;
			payload: IDataObject;
	  }
	| { ok: false; reason: string };

export interface VerifyWebhookInput {
	/** The exact bytes received. Never a re-serialized JSON. */
	rawBody: unknown;
	headers: unknown;
	secret: unknown;
	nowSeconds: number;
}

/** Case-insensitive header reader over a plain object; the first value of a repeated header wins. */
const headerReader = (headers: unknown): ((name: string) => string | undefined) => {
	const map = new Map<string, string>();
	if (isPlainObject(headers)) {
		for (const [key, value] of Object.entries(headers)) {
			const first: unknown = Array.isArray(value) ? value[0] : value;
			const lower = key.toLowerCase();
			if (typeof first === 'string' && !map.has(lower)) map.set(lower, first);
		}
	}
	return (name) => map.get(name);
};

/**
 * Verify a Liddie merchant webhook, exactly as the official SDK does.
 *
 * Liddie signs `HMAC-SHA256(secret, "<timestamp>.<rawBody>")` (hex) and sends it in
 * `x-liddie-sig`, with the Unix-seconds timestamp in `x-liddie-timestamp`.
 */
export const verifyWebhook = ({
	rawBody,
	headers,
	secret,
	nowSeconds,
}: VerifyWebhookInput): WebhookVerification => {
	if (typeof secret !== 'string' || secret.length === 0)
		return { ok: false, reason: 'missing secret' };
	let body: Buffer;
	if (Buffer.isBuffer(rawBody)) body = rawBody;
	else if (typeof rawBody === 'string') body = Buffer.from(rawBody, 'utf8');
	else return { ok: false, reason: 'raw body required' };

	const header = headerReader(headers);
	const timestamp = header('x-liddie-timestamp');
	const signature = header('x-liddie-sig');
	if (!timestamp || !TIMESTAMP_RE.test(timestamp)) {
		return { ok: false, reason: 'missing or invalid timestamp' };
	}
	if (
		!Number.isFinite(nowSeconds) ||
		Math.abs(nowSeconds - Number(timestamp)) > WEBHOOK_TOLERANCE_SECONDS
	) {
		return { ok: false, reason: 'timestamp outside tolerance' };
	}
	if (!signature || !SIGNATURE_RE.test(signature)) {
		return { ok: false, reason: 'missing or malformed signature' };
	}

	const expected = createHmac('sha256', secret).update(`${timestamp}.`).update(body).digest();
	if (!timingSafeEqual(expected, Buffer.from(signature, 'hex'))) {
		return { ok: false, reason: 'signature mismatch' };
	}

	let payload: unknown;
	try {
		payload = JSON.parse(body.toString('utf8'));
	} catch {
		return { ok: false, reason: 'body is not JSON' };
	}
	if (!isPlainObject(payload)) return { ok: false, reason: 'body is not a JSON object' };

	// Only the body is signed: the event and the identifiers come from it. An event header
	// that disagrees with the signed body means the request was tampered with.
	const { event, paymentId } = payload;
	if (
		typeof event !== 'string' ||
		event === '' ||
		typeof paymentId !== 'string' ||
		paymentId === ''
	) {
		return { ok: false, reason: 'body lacks event or paymentId' };
	}
	const eventHeader = header('x-liddie-event');
	if (eventHeader !== undefined && eventHeader !== event) {
		return { ok: false, reason: 'event header does not match the signed body' };
	}

	return {
		ok: true,
		event,
		paymentId,
		// The delivery-id header is NOT covered by the signature; dedupe on dedupeKey.
		deliveryId: header('x-liddie-delivery-id') ?? '',
		dedupeKey: `${paymentId}:${event}:${JSON.stringify(payload.amountPaid ?? null)}`,
		payload,
	};
};
