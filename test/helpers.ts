import type {
	ICredentialDataDecryptedObject,
	IDataObject,
	IExecuteFunctions,
	IHookFunctions,
	IHttpRequestOptions,
	INode,
	IWebhookFunctions,
} from 'n8n-workflow';

// Fake keys for tests, assembled so they are not mistaken for real secrets.
export const SANDBOX_KEY = ['lid', 'test', 'AbCdEfGh1234567890'].join('_');
export const LIVE_KEY = ['lid', 'live', 'ZyXwVuTs0987654321'].join('_');
export const WEBHOOK_SECRET = 'a'.repeat(64);

export const NODE: INode = {
	id: 'node-1',
	name: 'Liddie',
	type: '@liddie/n8n-nodes-liddie.liddie',
	typeVersion: 1,
	position: [0, 0],
	parameters: {},
};

export type FakeResponse =
	| { statusCode: number; body: unknown; headers?: Record<string, unknown> }
	| { throws: unknown };

export interface Harness {
	ctx: IExecuteFunctions;
	requests: IHttpRequestOptions[];
	/** For each request, whether it went through the credential (the API key) or not. */
	authenticated: boolean[];
}

export const credentials = (overrides: IDataObject = {}): ICredentialDataDecryptedObject => ({
	environment: 'sandbox',
	apiKey: SANDBOX_KEY,
	webhookSecret: WEBHOOK_SECRET,
	...overrides,
});

/**
 * A minimal IExecuteFunctions. The HTTP helper records every request and answers from a
 * queue, so a test can model honest and lying API answers alike.
 */
export const executeHarness = (options: {
	params: IDataObject | IDataObject[];
	responses?: FakeResponse[];
	creds?: ICredentialDataDecryptedObject;
	continueOnFail?: boolean;
	executionId?: string;
	runIndex?: number;
	timezone?: string;
	node?: INode;
}): Harness => {
	const paramList = Array.isArray(options.params) ? options.params : [options.params];
	const queue = [...(options.responses ?? [])];
	const requests: IHttpRequestOptions[] = [];
	const authenticated: boolean[] = [];
	const answer = async (request: IHttpRequestOptions, withKey: boolean) => {
		requests.push(request);
		authenticated.push(withKey);
		const next = queue.shift();
		if (next === undefined) throw new Error('No fake response queued');
		if ('throws' in next) throw next.throws;
		return { statusCode: next.statusCode, body: next.body, headers: next.headers ?? {} };
	};
	const ctx = {
		getInputData: () => paramList.map(() => ({ json: {} })),
		getNodeParameter: (name: string, index: number, fallback?: unknown) => {
			const params = paramList[index] ?? {};
			return Object.prototype.hasOwnProperty.call(params, name) ? params[name] : fallback;
		},
		getCredentials: async () => options.creds ?? credentials(),
		getNode: () => options.node ?? NODE,
		getExecutionId: () => options.executionId ?? 'exec-1',
		getWorkflowDataProxy: () => ({ $runIndex: options.runIndex ?? 0 }),
		getTimezone: () => options.timezone ?? 'UTC',
		continueOnFail: () => options.continueOnFail ?? false,
		helpers: {
			httpRequestWithAuthentication: async (_name: string, request: IHttpRequestOptions) =>
				answer(request, true),
			httpRequest: async (request: IHttpRequestOptions) => answer(request, false),
		},
	};
	return { ctx: ctx as unknown as IExecuteFunctions, requests, authenticated };
};

export interface FakeHttpResponse {
	statusCode?: number;
	sent?: unknown;
}

export const webhookHarness = (options: {
	rawBody?: unknown;
	readRawBody?: () => Promise<void>;
	headers: Record<string, string | string[] | undefined>;
	events?: string[];
	creds?: ICredentialDataDecryptedObject;
}): { ctx: IWebhookFunctions; response: FakeHttpResponse; warnings: string[] } => {
	const response: FakeHttpResponse = {};
	const warnings: string[] = [];
	const req: Record<string, unknown> = { headers: options.headers, rawBody: options.rawBody };
	if (options.readRawBody) req.readRawBody = options.readRawBody.bind(req);
	const res = {
		status(code: number) {
			response.statusCode = code;
			return res;
		},
		json(body: unknown) {
			response.sent = body;
			return res;
		},
	};
	const ctx = {
		getRequestObject: () => req,
		getResponseObject: () => res,
		getCredentials: async () => options.creds ?? credentials(),
		getNodeParameter: (name: string, fallback?: unknown) =>
			name === 'events' ? (options.events ?? ['*']) : fallback,
		getNode: () => NODE,
		logger: {
			warn: (message: string) => warnings.push(message),
			info: () => undefined,
			debug: () => undefined,
			error: () => undefined,
		},
		helpers: { returnJsonArray: (items: IDataObject[]) => items.map((json) => ({ json })) },
	};
	return { ctx: ctx as unknown as IWebhookFunctions, response, warnings };
};

export const hookHarness = (creds: ICredentialDataDecryptedObject): IHookFunctions =>
	({
		getCredentials: async () => creds,
		getNode: () => NODE,
	}) as unknown as IHookFunctions;
