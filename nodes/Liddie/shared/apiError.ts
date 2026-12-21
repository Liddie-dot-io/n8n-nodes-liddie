import type { IDataObject } from 'n8n-workflow';

import { fiatDecimal, hasOwn, isPlainObject, plainDecimal } from './util';

/**
 * Safe, structured details of a Liddie API refusal: the error code, the HTTP status, the
 * documented figures the refusal carries inside `error` (the minimum, the fee, the limit, the
 * status) and the Retry-After delay. Only documented fields of a checked shape are kept, so
 * a server that adds or echoes other keys never leaks them into a workflow.
 */

/** The longest Retry-After delay accepted, in seconds. A larger value is treated as garbage. */
export const MAX_RETRY_AFTER_SECONDS = 86_400;

const DIGITS_RE = /^\d{1,10}$/;
const DECIMAL_RE = /^\d{1,30}(\.\d{1,30})?$/;
const TICKER_RE = /^[A-Za-z0-9_]{2,20}$/;
const STATUS_RE = /^[A-Z][A-Z_]{0,31}$/;
const HOST_RE = /^[A-Za-z0-9.-]{0,253}$/;
const KEY_SHAPED_RE = /lid_(?:live|test)_/i;

/**
 * Read a Retry-After header: delay-seconds or an HTTP date. Returns whole seconds from now,
 * or undefined when the header is absent, malformed or above MAX_RETRY_AFTER_SECONDS. A
 * date in the past reads as 0.
 */
export const parseRetryAfter = (header: unknown, now: number = Date.now()): number | undefined => {
	const raw = Array.isArray(header) ? header[0] : header;
	if (typeof raw !== 'string') return undefined;
	const text = raw.trim();
	if (text === '' || text.length > 64) return undefined;
	let seconds: number;
	if (DIGITS_RE.test(text)) {
		seconds = Number(text);
	} else {
		// An HTTP date always names a weekday or a month: this keeps bare numbers with a sign,
		// a fraction or an exponent ("-1", "1.5", "1e3") out of Date.parse.
		if (!/[A-Za-z]{3}/.test(text)) return undefined;
		const at = Date.parse(text);
		if (Number.isNaN(at)) return undefined;
		seconds = Math.max(0, Math.ceil((at - now) / 1000));
	}
	return seconds <= MAX_RETRY_AFTER_SECONDS ? seconds : undefined;
};

/** The Retry-After header of a full n8n response, whatever the letter case of its name. */
export const retryAfterFromHeaders = (
	headers: unknown,
	now: number = Date.now(),
): number | undefined => {
	if (!isPlainObject(headers)) return undefined;
	for (const [name, value] of Object.entries(headers)) {
		if (name.toLowerCase() === 'retry-after') return parseRetryAfter(value, now);
	}
	return undefined;
};

type FieldReader = (value: unknown) => string | number | undefined;

/** A money figure: a JSON number becomes a plain decimal string, a string must be one. */
const decimal: FieldReader = (value) => {
	if (typeof value === 'number') {
		const text = value >= 0 ? plainDecimal(value) : null;
		return text !== null && DECIMAL_RE.test(text) ? text : undefined;
	}
	return typeof value === 'string' && DECIMAL_RE.test(value) ? value : undefined;
};

/** A fiat money figure, as a fixed two-decimal string ("23.00"); more decimals are malformed. */
const fiat: FieldReader = (value) => fiatDecimal(value) ?? undefined;

const count: FieldReader = (value) =>
	typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined;

const matching =
	(re: RegExp): FieldReader =>
	(value) =>
		typeof value === 'string' && re.test(value) && !KEY_SHAPED_RE.test(value) ? value : undefined;

const oneOf =
	(...allowed: string[]): FieldReader =>
	(value) =>
		typeof value === 'string' && allowed.includes(value) ? value : undefined;

/**
 * The documented figures of the merchant API refusals this node can receive (payments,
 * refunds, cancel, currencies, minimum orders), each with the shape it must have.
 */
const ERROR_FIELDS: Readonly<Record<string, FieldReader>> = {
	// AMOUNT_BELOW_MINIMUM
	minimumAmount: fiat,
	minimumCurrency: oneOf('USD', 'EUR'),
	minimumUsd: fiat,
	// AMOUNT_BELOW_FEE (payment: amount, feeAmount; refund: networkFee), CURRENCY_NOT_ENABLED,
	// DISPLAY_CURRENCY_CHANGED, INSUFFICIENT_FUNDS (required, available)
	currency: matching(TICKER_RE),
	amount: decimal,
	feeAmount: decimal,
	networkFee: decimal,
	required: decimal,
	available: decimal,
	// PENDING_PAYMENTS_LIMIT
	limit: count,
	pending: count,
	// PAYMENT_NOT_CANCELLABLE, PAYMENT_ALREADY_FUNDED, PAYMENT_NOT_SETTLED, NOT_REFUNDABLE
	status: matching(STATUS_RE),
	amountPaid: decimal,
	// URL_HOST_UNRESOLVABLE, URL_HOST_LOOKUP_FAILED, CALLBACK_HOST_NOT_ALLOWED
	field: oneOf('ipnCallbackUrl', 'invoiceCallbackUrl', 'invoiceCancelUrl'),
	host: matching(HOST_RE),
};

/** Names of the figures a refusal may carry, for documentation and tests. */
export const ERROR_FIELD_NAMES: readonly string[] = Object.keys(ERROR_FIELDS);

const MIN_KEY_MATERIAL_LENGTH = 8;

/**
 * True when text holds the credential's key, with or without its lid_test_/lid_live_
 * prefix, in any letter case (a host name is case-insensitive and may be lower-cased).
 */
export const containsKeyMaterial = (text: string, secret: string): boolean => {
	const lower = text.toLowerCase();
	const material = secret.replace(/^lid_(?:live|test)_/i, '');
	return [secret, material].some(
		(part) => part.length >= MIN_KEY_MATERIAL_LENGTH && lower.includes(part.toLowerCase()),
	);
};

/**
 * The documented figures of an `error` object; anything else is dropped, and so is any
 * figure that holds the credential's key material.
 */
export const safeErrorFields = (error: unknown, secret = ''): IDataObject => {
	const out: IDataObject = {};
	if (!isPlainObject(error)) return out;
	for (const [name, read] of Object.entries(ERROR_FIELDS)) {
		if (!hasOwn(error, name)) continue;
		const value = read(error[name]);
		if (value === undefined) continue;
		if (typeof value === 'string' && containsKeyMaterial(value, secret)) continue;
		out[name] = value;
	}
	return out;
};

/** What a failed Liddie request adds to an n8n error and to the Continue On Fail output. */
export interface ApiErrorFields {
	code?: string;
	httpCode?: string;
	retryAfterSeconds?: number;
	figures?: IDataObject;
}

const CONTEXT_KEY = 'liddieApiError';

/**
 * The details as one JSON object: code, httpCode and retryAfterSeconds at the top, the
 * refusal's figures nested under errorDetails. Nesting keeps figures such as `status` or
 * `currency` from reading as the fields of a payment in a Continue On Fail item.
 */
export const apiErrorJson = (fields: ApiErrorFields): IDataObject => {
	const json: IDataObject = {};
	if (fields.code !== undefined) json.code = fields.code;
	if (fields.httpCode !== undefined) json.httpCode = fields.httpCode;
	if (fields.retryAfterSeconds !== undefined) json.retryAfterSeconds = fields.retryAfterSeconds;
	if (fields.figures !== undefined && Object.keys(fields.figures).length > 0) {
		json.errorDetails = { ...fields.figures };
	}
	return json;
};

/** Keep the details on an n8n error, where the node reads them back for Continue On Fail. */
export const attachApiError = <T extends { context: IDataObject }>(
	error: T,
	fields: ApiErrorFields,
): T => {
	error.context[CONTEXT_KEY] = apiErrorJson(fields);
	return error;
};

/** The details attached by attachApiError, or an empty object. */
export const readApiError = (error: { context?: unknown }): IDataObject => {
	const context = isPlainObject(error.context) ? error.context : undefined;
	const value = context?.[CONTEXT_KEY];
	return isPlainObject(value) ? { ...value } : {};
};

/** "Retry after 30 s." or an empty string. */
export const retryAfterText = (seconds: number | undefined): string =>
	seconds === undefined ? '' : `Retry after ${seconds} s.`;
