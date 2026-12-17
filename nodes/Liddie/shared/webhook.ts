import { createHmac, timingSafeEqual } from 'node:crypto';

/** Signatures older or newer than this many seconds are rejected (replay window). */
export const WEBHOOK_TOLERANCE_SECONDS = 300;

/** Events Liddie emits on the merchant webhook today. */
export const WEBHOOK_EVENTS = [
	'payment.confirming',
	'payment.partially_paid',
	'payment.finished',
	'payment.expired',
	'payment.cancelled',
	'payment.cross_chain_processed',
	'payment.repeat_deposit_processed',
] as const;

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
			payload: Record<string, unknown>;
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
	if (headers !== null && typeof headers === 'object') {
		for (const [key, value] of Object.entries(headers as Record<string, unknown>)) {
			const first: unknown = Array.isArray(value) ? value[0] : value;
			const lower = key.toLowerCase();
			if (typeof first === 'string' && !map.has(lower)) map.set(lower, first);
		}
	}
	return (name) => map.get(name);
};

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
	value !== null && typeof value === 'object' && !Array.isArray(value);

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
