import { isPlainObject } from './util';

/**
 * Pure request builders for the Liddie merchant API. They validate input before anything is
 * sent and never perform arithmetic on money: amounts stay decimal strings, except the fiat
 * amount of a new payment, which the API takes as a JSON number and which is converted only
 * after the same exactness checks as the official SDK.
 */

export type HttpMethod = 'GET' | 'POST';

export interface LiddieRequest {
	method: HttpMethod;
	path: string;
	qs?: Record<string, string | number>;
	body?: Record<string, unknown>;
	headers?: Record<string, string>;
	/** A public route: sent without the API key, to the credential environment's origin. */
	public?: boolean;
}

export class LiddieInputError extends Error {
	constructor(message: string) {
		super(message);
		this.name = 'LiddieInputError';
	}
}

/** The payment statuses, in lifecycle order, with the label shown in n8n. */
export const PAYMENT_STATUS_LABELS = {
	AWAITING_CURRENCY: 'Awaiting Currency',
	WAITING: 'Waiting',
	CONFIRMING: 'Confirming',
	CONFIRMED: 'Confirmed',
	PARTIALLY_PAID: 'Partially Paid',
	SENDING: 'Sending',
	SWEEP_QUEUED: 'Sweep Queued',
	SWEEPING: 'Sweeping',
	SWEPT: 'Swept',
	FINISHED: 'Finished',
	FAILED: 'Failed',
	EXPIRED: 'Expired',
	CANCELLED: 'Cancelled',
} as const;

export const PAYMENT_STATUSES: readonly string[] = Object.keys(PAYMENT_STATUS_LABELS);

export const SIMULATION_SCENARIOS = [
	'paid',
	'partial',
	'underpaid',
	'overpaid',
	'expire',
	'cancel',
	'wrong_currency',
	'repeat_deposit',
	'aml_flag',
] as const;

/** Largest page the payments list serves. */
export const MAX_PAGE_SIZE = 100;
/** The API counts and offsets payments up to this many rows; deeper pages repeat the last one. */
export const MAX_LISTABLE_PAYMENTS = 10_000;

/**
 * Check a "Limit" value, which an expression can make anything. A fraction, NaN, zero or a
 * value above the maximum is an error rather than a silently rounded or capped limit.
 */
export const assertLimit = (value: unknown, max: number): number => {
	if (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > max) {
		throw new LiddieInputError(
			`Limit must be a whole number from 1 to ${max.toLocaleString('en-US')}, or turn on Return All`,
		);
	}
	return value;
};

/** Canonical form of a plain decimal string ("10.50" and "10.5" compare equal). */
export const canonicalDecimal = (value: string): string => {
	const [integer = '', fraction = ''] = value.trim().split('.');
	const int = integer.replace(/^0+(?=\d)/, '');
	const frac = fraction.replace(/0+$/, '');
	return frac === '' ? int : `${int}.${frac}`;
};

const OBJECT_ID_RE = /^[0-9a-f]{24}$/i;
const FIAT_AMOUNT_RE = /^\d{1,12}(\.\d{1,8})?$/;
const CRYPTO_AMOUNT_RE = /^\d{1,30}(\.\d{1,30})?$/;
const SIMULATION_AMOUNT_RE = /^(0|[1-9][0-9]{0,15})(\.[0-9]{1,18})?$/;
const IDEMPOTENCY_KEY_RE = /^[\x21-\x7e]{1,255}$/;
const TICKER_RE = /^[A-Za-z0-9_]{2,20}$/;
const MAX_FIAT_AMOUNT = 999_999_999_999;
// A JSON number is a double: beyond 15 significant digits it no longer holds the exact decimal.
const MAX_SIGNIFICANT_DIGITS = 15;
const MAX_REFERENCE_LENGTH = 256;
const MAX_URL_LENGTH = 2048;
const MAX_METADATA_BYTES = 8192;
const MIN_EXPIRES_IN = 60;
const MAX_EXPIRES_IN = 172_800;

export const assertObjectId = (value: unknown, label: string): string => {
	const id = typeof value === 'string' ? value.trim() : value;
	if (typeof id !== 'string' || !OBJECT_ID_RE.test(id)) {
		throw new LiddieInputError(`${label} must be a 24-character hexadecimal ID`);
	}
	return id;
};

const significantDigits = (decimal: string): number => {
	const [integer, fraction = ''] = decimal.split('.');
	return `${integer}${fraction.replace(/0+$/, '')}`.replace(/^0+/, '').length;
};

/**
 * Validate a fiat amount and return it as a JSON number. Strings must be plain decimals (no
 * sign, exponent, separators or whitespace) with at most 8 decimals and 15 significant
 * digits, so the number sent is exactly the decimal entered.
 */
export const parseFiatAmount = (amount: unknown): number => {
	const message =
		'Amount must be a positive fiat amount with at most 8 decimals and 15 significant digits, for example 49.90';
	let decimal: string;
	if (typeof amount === 'string') decimal = amount.trim();
	else if (typeof amount === 'number' && Number.isFinite(amount)) decimal = String(amount);
	else throw new LiddieInputError(message);
	if (!FIAT_AMOUNT_RE.test(decimal) || significantDigits(decimal) > MAX_SIGNIFICANT_DIGITS) {
		throw new LiddieInputError(message);
	}
	const value = Number(decimal);
	if (!(value > 0) || value > MAX_FIAT_AMOUNT) throw new LiddieInputError(message);
	return value;
};

/** Validate a crypto amount (refunds) and keep it as a decimal string. */
export const parseCryptoAmount = (amount: unknown): string => {
	if (typeof amount === 'number' || typeof amount === 'bigint') {
		// A JSON number may already have lost digits (0.1 + 0.2, or 18-decimal tokens), and a
		// refund must send exactly the amount meant: only a decimal string is accepted.
		throw new LiddieInputError(
			'Amount must be a decimal string, not a number. Map refundable from Refund > Get Refundable Amount (or netAmountExact from Payment > Get) or use a quoted value such as "0.015".',
		);
	}
	const decimal = typeof amount === 'string' ? amount.trim() : amount;
	if (typeof decimal !== 'string' || !CRYPTO_AMOUNT_RE.test(decimal) || !/[1-9]/.test(decimal)) {
		throw new LiddieInputError(
			'Amount must be a positive decimal string in the payment currency, for example 0.015',
		);
	}
	return decimal;
};

export const assertIdempotencyKey = (value: unknown): string => {
	if (typeof value !== 'string' || !IDEMPOTENCY_KEY_RE.test(value)) {
		throw new LiddieInputError(
			'Idempotency key must be 1-255 printable ASCII characters without spaces',
		);
	}
	return value;
};

/**
 * Read an optional idempotency key given by the user. Empty means "use the default key".
 * A number from an expression (a refund request ID such as 1042) is converted to its
 * decimal text; anything else that is not text is refused, never silently replaced.
 */
export const optionalIdempotencyKey = (value: unknown): string | undefined => {
	if (value === undefined || value === null || value === '') return undefined;
	if (typeof value === 'string') return assertIdempotencyKey(value);
	if (typeof value === 'bigint') return assertIdempotencyKey(value.toString());
	if (typeof value === 'number' && Number.isFinite(value)) {
		if (Number.isInteger(value) && !Number.isSafeInteger(value)) {
			// Above 2^53 distinct IDs collapse into the same number, and so into the same key.
			throw new LiddieInputError(
				'Idempotency key is a number too large to be exact. Pass it as text (for example {{ String($json.id) }}).',
			);
		}
		return assertIdempotencyKey(String(value));
	}
	throw new LiddieInputError(
		`Idempotency key must be text or a number, not ${Array.isArray(value) ? 'an array' : typeof value}`,
	);
};

/** Run a parser and return undefined when it throws (the caller reports the error). */
const tryParse = <T>(parse: () => T): T | undefined => {
	try {
		return parse();
	} catch {
		return undefined;
	}
};

const optionalString = (value: unknown, label: string, maxLength: number): string | undefined => {
	if (value === undefined || value === null || value === '') return undefined;
	let text: string;
	if (typeof value === 'string') text = value;
	// Expressions such as {{ $json.orderId }} often yield a number: use its decimal text.
	else if (typeof value === 'number' && Number.isFinite(value)) text = String(value);
	else if (typeof value === 'bigint') text = value.toString();
	else throw new LiddieInputError(`${label} must be text`);
	if (text.length > maxLength) {
		throw new LiddieInputError(`${label} must be at most ${maxLength} characters`);
	}
	return text;
};

const optionalHttpUrl = (value: unknown, label: string): string | undefined => {
	const url = optionalString(value, label, MAX_URL_LENGTH);
	if (url === undefined) return undefined;
	const parsed = tryParse(() => new URL(url));
	if (parsed === undefined) throw new LiddieInputError(`${label} must be an absolute URL`);
	if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
		throw new LiddieInputError(`${label} must be an http or https URL`);
	}
	return url;
};

const optionalTicker = (value: unknown, label: string): string | undefined => {
	if (value === undefined || value === null || value === '') return undefined;
	if (typeof value !== 'string' || !TICKER_RE.test(value.trim())) {
		throw new LiddieInputError(`${label} must be a currency ticker such as LTC or USDT_TRC20`);
	}
	return value.trim().toUpperCase();
};

const parseMetadata = (value: unknown): Record<string, unknown> | undefined => {
	if (value === undefined || value === null || value === '') return undefined;
	let parsed: unknown = value;
	if (typeof value === 'string') {
		parsed = tryParse((): unknown => JSON.parse(value));
		if (parsed === undefined) throw new LiddieInputError('Metadata must be valid JSON');
	}
	if (!isPlainObject(parsed)) throw new LiddieInputError('Metadata must be a JSON object');
	if (Buffer.byteLength(JSON.stringify(parsed), 'utf8') > MAX_METADATA_BYTES) {
		throw new LiddieInputError(`Metadata must be at most ${MAX_METADATA_BYTES} bytes`);
	}
	return parsed;
};

export interface CreatePaymentInput {
	amount: unknown;
	idempotencyKey: unknown;
	currency?: unknown;
	fiatCurrency?: unknown;
	merchantOrderId?: unknown;
	customerId?: unknown;
	extraId?: unknown;
	metadata?: unknown;
	invoiceCallbackUrl?: unknown;
	invoiceCancelUrl?: unknown;
	ipnCallbackUrl?: unknown;
	expiresIn?: unknown;
}

export const buildCreatePayment = (input: CreatePaymentInput): LiddieRequest => {
	const body: Record<string, unknown> = { amount: parseFiatAmount(input.amount) };
	const currency = optionalTicker(input.currency, 'Currency');
	if (currency !== undefined) body.currency = currency;
	if (
		input.fiatCurrency !== undefined &&
		input.fiatCurrency !== null &&
		input.fiatCurrency !== ''
	) {
		if (input.fiatCurrency !== 'USD' && input.fiatCurrency !== 'EUR') {
			throw new LiddieInputError('Fiat currency must be USD or EUR');
		}
		body.fiatCurrency = input.fiatCurrency;
	}
	const references: Array<[keyof CreatePaymentInput, string]> = [
		['merchantOrderId', 'Merchant order ID'],
		['customerId', 'Customer ID'],
		['extraId', 'Extra ID'],
	];
	for (const [field, label] of references) {
		const value = optionalString(input[field], label, MAX_REFERENCE_LENGTH);
		if (value !== undefined) body[field] = value;
	}
	const urls: Array<[keyof CreatePaymentInput, string]> = [
		['invoiceCallbackUrl', 'Invoice callback URL'],
		['invoiceCancelUrl', 'Invoice cancel URL'],
		['ipnCallbackUrl', 'IPN callback URL'],
	];
	for (const [field, label] of urls) {
		const value = optionalHttpUrl(input[field], label);
		if (value !== undefined) body[field] = value;
	}
	const metadata = parseMetadata(input.metadata);
	if (metadata !== undefined) body.metadata = metadata;
	if (
		input.expiresIn !== undefined &&
		input.expiresIn !== null &&
		input.expiresIn !== '' &&
		input.expiresIn !== 0
	) {
		const expiresIn = input.expiresIn;
		if (
			typeof expiresIn !== 'number' ||
			!Number.isInteger(expiresIn) ||
			expiresIn < MIN_EXPIRES_IN ||
			expiresIn > MAX_EXPIRES_IN
		) {
			throw new LiddieInputError(
				`Expires in must be a whole number of seconds from ${MIN_EXPIRES_IN} to ${MAX_EXPIRES_IN}`,
			);
		}
		body.expiresIn = expiresIn;
	}
	return {
		method: 'POST',
		path: '/api/v1/payments',
		body,
		headers: { 'Idempotency-Key': assertIdempotencyKey(input.idempotencyKey) },
	};
};

export const buildGetPayment = (paymentId: unknown): LiddieRequest => ({
	method: 'GET',
	path: `/api/v1/payments/${assertObjectId(paymentId, 'Payment ID')}`,
});

export const buildCancelPayment = (paymentId: unknown): LiddieRequest => ({
	method: 'POST',
	path: `/api/v1/payments/${assertObjectId(paymentId, 'Payment ID')}/cancel`,
	body: {},
});

export interface PaymentListFilters {
	status?: unknown;
	currency?: unknown;
	from?: unknown;
	to?: unknown;
	q?: unknown;
	orderId?: unknown;
	excludeAbandoned?: unknown;
}

const optionalDate = (value: unknown, label: string): string | undefined => {
	if (value === undefined || value === null || value === '') return undefined;
	if (typeof value !== 'string' || Number.isNaN(Date.parse(value))) {
		throw new LiddieInputError(`${label} must be a date or an ISO 8601 date-time`);
	}
	return value;
};

export const buildListPayments = (
	filters: PaymentListFilters,
	page: number,
	limit: number,
): LiddieRequest => {
	if (!Number.isInteger(page) || page < 1)
		throw new LiddieInputError('Page must be a positive integer');
	if (!Number.isInteger(limit) || limit < 1 || limit > MAX_PAGE_SIZE) {
		throw new LiddieInputError(`Page size must be from 1 to ${MAX_PAGE_SIZE}`);
	}
	const qs: Record<string, string | number> = { page, limit };
	if (filters.status !== undefined && filters.status !== '') {
		if (typeof filters.status !== 'string' || !PAYMENT_STATUSES.includes(filters.status)) {
			throw new LiddieInputError('Status is not a Liddie payment status');
		}
		qs.status = filters.status;
	}
	const currency = optionalTicker(filters.currency, 'Currency');
	if (currency !== undefined) qs.currency = currency;
	const from = optionalDate(filters.from, 'From');
	if (from !== undefined) qs.from = from;
	const to = optionalDate(filters.to, 'To');
	if (to !== undefined) qs.to = to;
	const q = optionalString(filters.q, 'Search', 128);
	if (q !== undefined) qs.q = q;
	const orderId = optionalString(filters.orderId, 'Metadata order ID', MAX_REFERENCE_LENGTH);
	if (orderId !== undefined) qs.orderId = orderId;
	if (filters.excludeAbandoned === true) qs.excludeAbandoned = 'true';
	return { method: 'GET', path: '/api/v1/payments', qs };
};

export interface SimulatePaymentInput {
	paymentId: unknown;
	scenario: unknown;
	amount?: unknown;
	confirmations?: unknown;
}

export const buildSimulatePayment = (input: SimulatePaymentInput): LiddieRequest => {
	const paymentId = assertObjectId(input.paymentId, 'Payment ID');
	if (
		typeof input.scenario !== 'string' ||
		!(SIMULATION_SCENARIOS as readonly string[]).includes(input.scenario)
	) {
		throw new LiddieInputError('Scenario is not a sandbox simulation scenario');
	}
	const body: Record<string, unknown> = { scenario: input.scenario };
	if (input.amount !== undefined && input.amount !== null && input.amount !== '') {
		const amount = typeof input.amount === 'string' ? input.amount.trim() : input.amount;
		if (typeof amount !== 'string' || !SIMULATION_AMOUNT_RE.test(amount) || !/[1-9]/.test(amount)) {
			throw new LiddieInputError(
				'Simulated amount must be a plain decimal string in the payment currency',
			);
		}
		body.amount = amount;
	}
	if (input.confirmations !== undefined && input.confirmations !== '') {
		if (input.confirmations !== 'instant' && input.confirmations !== 'stepped') {
			throw new LiddieInputError('Confirmations must be instant or stepped');
		}
		body.confirmations = input.confirmations;
	}
	return { method: 'POST', path: `/api/v1/sandbox/payments/${paymentId}/simulate`, body };
};

export interface CreateRefundInput {
	paymentId: unknown;
	amount: unknown;
	destinationAddress: unknown;
	idempotencyKey: unknown;
}

export const buildCreateRefund = (input: CreateRefundInput): LiddieRequest => {
	const paymentId = assertObjectId(input.paymentId, 'Payment ID');
	const amount = parseCryptoAmount(input.amount);
	const destination =
		typeof input.destinationAddress === 'string' ? input.destinationAddress.trim() : '';
	if (destination.length < 4 || destination.length > 256 || /\s/.test(destination)) {
		throw new LiddieInputError('Destination address must be 4-256 characters without spaces');
	}
	return {
		method: 'POST',
		path: `/api/v1/payments/${paymentId}/refund`,
		body: { amount, destinationAddress: destination },
		headers: { 'Idempotency-Key': assertIdempotencyKey(input.idempotencyKey) },
	};
};

export const buildGetRefund = (refundId: unknown): LiddieRequest => ({
	method: 'GET',
	path: `/api/v1/payments/refunds/${assertObjectId(refundId, 'Refund ID')}`,
});

export const buildListRefunds = (paymentId: unknown): LiddieRequest => ({
	method: 'GET',
	path: `/api/v1/payments/${assertObjectId(paymentId, 'Payment ID')}/refunds`,
});

export const buildListCurrencies = (): LiddieRequest => ({
	method: 'GET',
	path: '/api/v1/currencies',
});

export const buildGetBalances = (): LiddieRequest => ({
	method: 'GET',
	path: '/api/v1/ledger/balances',
});

export type MinimumOrderFiat = 'USD' | 'EUR';

/**
 * GET /api/v1/min-orders (every coin) or /api/v1/min-orders/:currency (one coin). The route
 * is public. The fee preview parameter (feeBps) is never sent: it changes only indicative
 * figures, never the enforced minimum.
 */
export const buildGetMinimumOrders = (fiat: unknown, currency?: unknown): LiddieRequest => {
	const fiatText = typeof fiat === 'string' ? fiat.trim().toUpperCase() : '';
	if (fiatText !== 'USD' && fiatText !== 'EUR') {
		throw new LiddieInputError('Fiat currency must be USD or EUR');
	}
	const ticker = optionalTicker(currency, 'Currency');
	return {
		method: 'GET',
		path: ticker === undefined ? '/api/v1/min-orders' : `/api/v1/min-orders/${ticker}`,
		qs: { fiat: fiatText },
		public: true,
	};
};
