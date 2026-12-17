import type {
	IDataObject,
	IExecuteFunctions,
	IHookFunctions,
	IHttpRequestOptions,
	ILoadOptionsFunctions,
	IWebhookFunctions,
	JsonObject,
} from 'n8n-workflow';
import { NodeApiError } from 'n8n-workflow';

import { resolveEnvironment, type LiddieEnvironment } from './environment';
import type { LiddieRequest } from './requests';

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
}

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
	value !== null && typeof value === 'object' && !Array.isArray(value);

const MAX_MESSAGE_LENGTH = 300;

const clean = (text: string): string =>
	// Control characters and over-long server text are not shown to the user.
	// eslint-disable-next-line no-control-regex
	text.replace(/[\u0000-\u001f\u007f]+/g, ' ').slice(0, MAX_MESSAGE_LENGTH);

const HINTS: Record<number, string> = {
	401: 'Check the API key in the Liddie credential and that it belongs to the selected environment (lid_test_ keys for Sandbox, lid_live_ keys for Production).',
	403: 'The API key lacks the scope this operation needs, or the request IP is not on the key IP allowlist. Edit the key in the Liddie dashboard.',
	404: 'The resource does not exist or belongs to another merchant account.',
	429: 'Liddie rate limit reached. Retry later or lower the request rate.',
};

/**
 * Map an API error answer to a safe message. The API uses two shapes:
 * {"error":"message"} and {"ok":false,"error":{"code","message"}}.
 */
export const describeApiError = (
	status: number,
	body: unknown,
	request?: Pick<LiddieRequest, 'method' | 'path'>,
): LiddieApiErrorDetails => {
	const httpCode = String(status);
	const error = isPlainObject(body) ? body.error : undefined;
	let message = `Liddie API answered HTTP ${status}`;
	let code: string | undefined;
	if (isPlainObject(error)) {
		if (typeof error.message === 'string' && error.message !== '') message = clean(error.message);
		if (typeof error.code === 'string' && /^[A-Z0-9_]{1,64}$/.test(error.code)) code = error.code;
	} else if (typeof error === 'string' && error !== '') {
		message = clean(error);
	}
	let description = HINTS[status];
	if (
		status === 400 &&
		request?.method === 'POST' &&
		request.path === '/api/v1/payments' &&
		code === undefined
	) {
		description =
			'Common causes: the amount is below the minimum for the selected currency (use a larger amount or another coin), the currency is not enabled for your account, or a callback URL is not allowed.';
	}
	if (status >= 500) description = 'Liddie could not complete the request. Retry later.';
	return { message, description, code, httpCode };
};

/** Remove a secret from text that will be shown to the user, should a server ever echo it. */
export const redact = (text: string | undefined, secret: string): string | undefined =>
	text === undefined || secret.length < 8 ? text : text.split(secret).join('[redacted]');

/** Read the credential, check it, and return the environment it points at. */
export const getEnvironment = async (
	ctx: LiddieContext,
): Promise<{ env: LiddieEnvironment; apiKey: string }> => {
	const credentials = await ctx.getCredentials(CREDENTIAL_NAME);
	const env = resolveEnvironment(credentials);
	return { env, apiKey: String(credentials.apiKey) };
};

/**
 * Send one request to the Liddie API with the stored credential.
 *
 * - The key is added by n8n's credential system and only sent to the fixed Liddie origin
 *   of the selected environment; redirects are refused so it cannot be forwarded.
 * - Every request has a timeout.
 * - Errors become NodeApiError with the API message and code, never the key or the
 *   request headers.
 */
export async function liddieApiRequest(
	this: LiddieContext,
	request: LiddieRequest,
	itemIndex?: number,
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
	if (request.qs !== undefined) options.qs = request.qs as IDataObject;
	if (request.body !== undefined) options.body = request.body as IDataObject;

	let response: unknown;
	try {
		response = await this.helpers.httpRequestWithAuthentication.call(
			this,
			CREDENTIAL_NAME,
			options,
		);
	} catch (error) {
		// Only the error name and code: transport messages can echo request details.
		const name = error instanceof Error ? error.name : 'NetworkError';
		const code =
			isPlainObject(error) && typeof error.code === 'string' ? ` (${clean(error.code)})` : '';
		throw new NodeApiError(this.getNode(), { message: 'Request to Liddie failed' } as JsonObject, {
			message: `Request to Liddie failed: ${clean(name)}${code}`,
			description: 'Liddie could not be reached. Check the network connection and retry.',
			itemIndex,
		});
	}

	const statusCode =
		isPlainObject(response) && typeof response.statusCode === 'number' ? response.statusCode : 0;
	const body = isPlainObject(response) ? response.body : undefined;
	if (statusCode >= 200 && statusCode < 300) return body;

	const details =
		statusCode === 0
			? {
					message: 'Unexpected response from Liddie',
					httpCode: '502',
					description: undefined,
					code: undefined,
				}
			: describeApiError(statusCode, body, request);
	const message = redact(details.message, apiKey) ?? details.message;
	const description = redact(details.description, apiKey);
	const errorResponse: JsonObject = { message, httpCode: details.httpCode };
	if (details.code !== undefined) errorResponse.code = details.code;
	throw new NodeApiError(this.getNode(), errorResponse, {
		message: details.code === undefined ? message : `${message} [${details.code}]`,
		description,
		httpCode: details.httpCode,
		itemIndex,
	});
}
