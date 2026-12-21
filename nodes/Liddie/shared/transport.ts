import type {
	IExecuteFunctions,
	IHookFunctions,
	IHttpRequestOptions,
	ILoadOptionsFunctions,
	IWebhookFunctions,
	IDataObject,
	JsonObject,
} from 'n8n-workflow';
import { NodeApiError, NodeOperationError } from 'n8n-workflow';

import {
	attachApiError,
	retryAfterFromHeaders,
	retryAfterText,
	safeErrorFields,
	type ApiErrorFields,
} from './apiError';
import { resolveEnvironment, type LiddieEnvironment } from './environment';
import type { LiddieRequest } from './requests';
import { isPlainObject } from './util';

export const CREDENTIAL_NAME = 'liddieApi';
export const REQUEST_TIMEOUT_MS = 15_000;
/** No documented answer comes close; a larger one is refused rather than read in full. */
export const MAX_RESPONSE_BYTES = 10 * 1024 * 1024;

type LiddieContext = IExecuteFunctions | ILoadOptionsFunctions | IHookFunctions | IWebhookFunctions;

export interface LiddieApiErrorDetails {
	message: string;
	description?: string;
	code?: string;
	httpCode: string;
	/** The documented figures of the refusal (minimumAmount, feeAmount, limit, status...). */
	figures: IDataObject;
	retryAfterSeconds?: number;
}

/**
 * What to tell the user when a request that changes state (create a payment or a refund,
 * cancel a payment) ends without a definite answer: a timeout, a network error, a 5xx or
 * a 2xx of the wrong shape. The server may have committed it, so a blind retry with a new
 * idempotency key could pay or charge twice.
 */
export interface AmbiguousOutcome {
	/** Short sentence for the error message, e.g. "The payment may have been created". */
	summary: string;
	/** How to check and how to retry safely, including the Idempotency-Key that was used. */
	advice: string;
	/**
	 * 503 error codes the API documents as committing nothing (for a payment create:
	 * SWEEP_COST_UNPRICED, URL_HOST_LOOKUP_FAILED). Such an answer is a definite refusal and
	 * is reported as one, not as an unknown outcome.
	 */
	notCommitted?: {
		codes: readonly string[];
		/** Start of the error message, e.g. "No payment was created". */
		summary: string;
		/** How to retry, e.g. that the same Idempotency-Key is safe. */
		advice: string;
	};
}

const MAX_MESSAGE_LENGTH = 300;
const SAFE_CODE_RE = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;

/** Remove a secret from text that will be shown to the user, should a server ever echo it. */
/**
 * Any API-key-shaped token, in any letter case: a server may echo the key cut short, or
 * upper-cased as an error code, and neither matches the key exactly.
 */
const KEY_SHAPED_RE = /lid_(?:live|test)_[A-Za-z0-9_-]*/gi;

export const redact = (text: string | undefined, secret: string): string | undefined => {
	if (text === undefined) return text;
	const withoutKey = secret.length < 8 ? text : text.split(secret).join('[redacted]');
	return withoutKey.replace(KEY_SHAPED_RE, '[redacted]');
};

/**
 * Make server or transport text safe to show: the secret is removed FIRST (truncating first
 * could cut the key in half and leave a prefix that no longer matches), then control
 * characters, then the length is capped.
 */
export const clean = (text: string, secret: string): string =>
	(redact(text, secret) ?? text)
		// eslint-disable-next-line no-control-regex
		.replace(/[\u0000-\u001f\u007f]+/g, ' ')
		.slice(0, MAX_MESSAGE_LENGTH);

/** An identifier-like code (ECONNRESET, AbortError), or undefined for anything else. */
const safeCode = (value: unknown, secret: string): string | undefined => {
	if (typeof value !== 'string' || !SAFE_CODE_RE.test(value)) return undefined;
	return redact(value, secret) === value ? value : undefined;
};

const HINTS: Record<number, string> = {
	401: 'Check the API key in the Liddie credential and that it belongs to the selected environment (lid_test_ keys for Sandbox, lid_live_ keys for Production).',
	403: 'The API key lacks the scope this operation needs, or the request IP is not on the key IP allowlist. Edit the key in the Liddie dashboard.',
	404: 'The resource does not exist or belongs to another merchant account.',
	429: 'Liddie rate limit reached. Retry later or lower the request rate.',
};

const PAYMENT_REFUND_PATH_RE = /^\/api\/v1\/payments\/[0-9a-f]{24}\/refund$/i;

const amountIn = (amount: unknown, currency: unknown): string | undefined =>
	typeof amount === 'string'
		? `${amount}${typeof currency === 'string' ? ` ${currency}` : ''}`
		: undefined;

/** What to do about a refusal the caller can act on, using its own figures when present. */
const tailoredHint = (
	status: number,
	code: string | undefined,
	figures: IDataObject,
	request?: Pick<LiddieRequest, 'method' | 'path'>,
): string | undefined => {
	const isPaymentCreate = request?.method === 'POST' && request.path === '/api/v1/payments';
	const isRefundCreate = request?.method === 'POST' && PAYMENT_REFUND_PATH_RE.test(request.path);
	if (status !== 400) return undefined;
	if (isPaymentCreate && code === 'AMOUNT_BELOW_MINIMUM') {
		const minimum = amountIn(figures.minimumAmount, figures.minimumCurrency);
		const lead =
			minimum === undefined
				? 'Use a larger amount or another coin. The message above gives the minimum.'
				: `The minimum for this coin is ${minimum}: use at least that amount, or another coin.`;
		return `${lead} Currency > Get Minimum Order Amounts lists the minimum of every coin.`;
	}
	if (isPaymentCreate && code === 'AMOUNT_BELOW_FEE') {
		const fee = amountIn(figures.feeAmount, figures.currency);
		const amount = amountIn(figures.amount, figures.currency);
		const facts =
			fee !== undefined && amount !== undefined
				? `The fee (${fee}, commission and network cost) meets or exceeds the payment amount (${amount})`
				: 'The fee (commission and network cost) meets or exceeds the payment amount';
		return `${facts}, so the payment would net nothing. Use a larger amount or a coin with a lower network cost. A fee above the default, a network-fee spike or a merchant-pays-fee order can trip this even at the published minimum.`;
	}
	if (isPaymentCreate && code === undefined) {
		return 'Common causes: the amount is below the minimum for the selected currency (use a larger amount or another coin), the currency is not enabled for your account, or a callback URL is not allowed.';
	}
	if (
		request?.path.startsWith('/api/v1/min-orders/') === true &&
		(code === 'INVALID_CURRENCY' || code === 'CURRENCY_NOT_AVAILABLE')
	) {
		return 'Liddie does not offer this coin. Leave Currency empty to get the minimum of every coin.';
	}
	if (isRefundCreate && code === 'AMOUNT_BELOW_FEE') {
		const fee = amountIn(figures.networkFee, figures.currency);
		return `The network fee${fee === undefined ? '' : ` (${fee})`} meets or exceeds the refund amount, so nothing would arrive. Refund a larger amount. No refund was made.`;
	}
	return undefined;
};

/**
 * Map an API error answer to a safe message. The API uses two shapes:
 * {"error":"message"} and {"ok":false,"error":{"code","message"}}.
 */
export const describeApiError = (
	status: number,
	body: unknown,
	request?: Pick<LiddieRequest, 'method' | 'path'>,
	secret = '',
	retryAfterSeconds?: number,
): LiddieApiErrorDetails => {
	const httpCode = String(status);
	const error = isPlainObject(body) ? body.error : undefined;
	let message = `Liddie API answered HTTP ${status}`;
	let code: string | undefined;
	let figures: IDataObject = {};
	if (isPlainObject(error)) {
		if (typeof error.message === 'string' && error.message !== '') {
			message = clean(error.message, secret);
		}
		if (typeof error.code === 'string' && /^[A-Z0-9_]{1,64}$/.test(error.code)) {
			code = redact(error.code, secret) === error.code ? error.code : undefined;
		}
		figures = safeErrorFields(error, secret);
	} else if (typeof error === 'string' && error !== '') {
		message = clean(error, secret);
	}
	let description = tailoredHint(status, code, figures, request) ?? HINTS[status];
	const wait = retryAfterText(retryAfterSeconds);
	if (status >= 500) {
		const isMinimums = request?.path.startsWith('/api/v1/min-orders') === true;
		const lead =
			isMinimums && code === 'SWEEP_COST_UNPRICED'
				? 'The EUR exchange rate is unavailable right now; USD minimums are still served.'
				: 'Liddie could not complete the request right now.';
		description = `${lead} ${wait === '' ? 'Retry later.' : wait}`;
	} else if (wait !== '') {
		description = description === undefined ? wait : `${description} ${wait}`;
	}
	return { message, description, code, httpCode, figures, retryAfterSeconds };
};

/** Read the credential, check it, and return the environment it points at. */
export const getEnvironment = async (
	ctx: LiddieContext,
): Promise<{ env: LiddieEnvironment; apiKey: string }> => {
	const credentials = await ctx.getCredentials(CREDENTIAL_NAME);
	const env = resolveEnvironment(credentials);
	return { env, apiKey: String(credentials.apiKey) };
};

/** The error for a state-changing request whose outcome is unknown. */
export const ambiguousOutcomeError = (
	ctx: LiddieContext,
	outcome: AmbiguousOutcome,
	reason: string,
	itemIndex?: number,
): NodeOperationError =>
	// The cause goes in the description: n8n replaces a message that mentions a network
	// error code (ECONNRESET, ETIMEDOUT) with generic text, which would drop the key.
	new NodeOperationError(ctx.getNode(), outcome.summary, {
		description: `${outcome.advice} Cause: ${reason}.`,
		itemIndex,
	});

/**
 * Send one request to the Liddie API with the stored credential.
 *
 * - The key is added by n8n's credential system and only sent to the fixed Liddie origin
 *   of the selected environment; redirects are refused so it cannot be forwarded.
 * - Every request has a timeout.
 * - Errors become NodeApiError with the API message and code, never the key or the
 *   request headers.
 * - With `outcome` (a request that changes state), a timeout, network error or 5xx says
 *   the change may have happened and how to check before retrying.
 */
export async function liddieApiRequest(
	this: LiddieContext,
	request: LiddieRequest,
	itemIndex?: number,
	outcome?: AmbiguousOutcome,
): Promise<unknown> {
	const { env, apiKey } = await getEnvironment(this);
	const url = new URL(request.path, env.apiBase).toString();
	const options: IHttpRequestOptions = {
		method: request.method,
		url,
		json: true,
		returnFullResponse: true,
		ignoreHttpStatusErrors: true,
		disableFollowRedirect: true,
		timeout: REQUEST_TIMEOUT_MS,
		maxResponseBodyBytes: MAX_RESPONSE_BYTES,
		allowedDomains: new URL(env.apiBase).hostname,
		headers: { Accept: 'application/json', ...(request.headers ?? {}) },
	};
	if (request.qs !== undefined) options.qs = request.qs;
	if (request.body !== undefined) options.body = request.body;

	let response: unknown;
	try {
		// A public route (minimum order amounts) gets no API key: only the environment's origin
		// is taken from the credential.
		response =
			request.public === true
				? await this.helpers.httpRequest(options)
				: await this.helpers.httpRequestWithAuthentication.call(this, CREDENTIAL_NAME, options);
	} catch (error) {
		// Only the error name and code, each checked against an identifier pattern and the
		// key: transport messages can echo request details, headers included.
		const name = (error instanceof Error ? safeCode(error.name, apiKey) : undefined) ?? 'Error';
		const code = isPlainObject(error) ? safeCode(error.code, apiKey) : undefined;
		const reason = `could not reach Liddie: ${name}${code === undefined ? '' : `, ${code}`}`;
		if (outcome !== undefined) throw ambiguousOutcomeError(this, outcome, reason, itemIndex);
		throw new NodeApiError(
			this.getNode(),
			{ message: 'Could not reach Liddie' },
			{
				message: 'Could not reach Liddie',
				description: `Cause: ${name}${code === undefined ? '' : `, ${code}`}. Check the network connection and retry.`,
				itemIndex,
			},
		);
	}

	const statusCode =
		isPlainObject(response) && typeof response.statusCode === 'number' ? response.statusCode : 0;
	const body = isPlainObject(response) ? response.body : undefined;
	if (statusCode >= 200 && statusCode < 300) return body;

	const retryAfterSeconds =
		statusCode === 429 || statusCode >= 500
			? retryAfterFromHeaders(isPlainObject(response) ? response.headers : undefined)
			: undefined;
	const details: LiddieApiErrorDetails =
		statusCode === 0
			? { message: 'Unexpected response from Liddie', httpCode: '502', figures: {} }
			: describeApiError(statusCode, body, request, apiKey, retryAfterSeconds);
	let message =
		details.code === undefined ? details.message : `${details.message} [${details.code}]`;
	const fields: ApiErrorFields = {
		code: details.code,
		httpCode: details.httpCode,
		retryAfterSeconds: details.retryAfterSeconds,
		figures: details.figures,
	};
	if (outcome !== undefined && (statusCode === 0 || statusCode === 408 || statusCode >= 500)) {
		const refusal = outcome.notCommitted;
		// Only a 503 is documented as committing nothing; a 500 or 502 carrying the same code
		// is not, so it keeps the unknown-outcome advice.
		const definite =
			statusCode === 503 &&
			details.code !== undefined &&
			refusal !== undefined &&
			refusal.codes.includes(details.code);
		if (!definite || refusal === undefined) {
			const wait = retryAfterText(details.retryAfterSeconds);
			const error = ambiguousOutcomeError(this, outcome, `Liddie answered: ${message}`, itemIndex);
			if (wait !== '') error.description = `${error.description ?? ''} ${wait}`.trim();
			throw attachApiError(error, fields);
		}
		message = `${refusal.summary}: ${message}`;
		details.description = [
			'Liddie refused the request before creating anything, for a temporary reason.',
			retryAfterText(details.retryAfterSeconds) || 'Retry later.',
			refusal.advice,
		].join(' ');
	}
	const errorResponse: JsonObject = { message: details.message, httpCode: details.httpCode };
	if (details.code !== undefined) errorResponse.code = details.code;
	if (details.retryAfterSeconds !== undefined) {
		errorResponse.retryAfterSeconds = details.retryAfterSeconds;
	}
	// The figures are nested as in the Continue On Fail output, never spread beside the code.
	const errorDetails: JsonObject = {};
	for (const [name, value] of Object.entries(details.figures)) {
		if (typeof value === 'string' || typeof value === 'number') errorDetails[name] = value;
	}
	if (Object.keys(errorDetails).length > 0) errorResponse.errorDetails = errorDetails;
	throw attachApiError(
		new NodeApiError(this.getNode(), errorResponse, {
			message,
			description: details.description,
			httpCode: details.httpCode,
			itemIndex,
		}),
		fields,
	);
}
