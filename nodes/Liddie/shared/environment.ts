/**
 * Liddie deployments. The values match the official Node SDK (@liddie/sdk): the API key
 * prefix must match the environment, and the key is only ever sent to that origin.
 */
export type LiddieEnvironmentName = 'sandbox' | 'production';

export interface LiddieEnvironment {
	readonly name: LiddieEnvironmentName;
	readonly apiBase: string;
	readonly checkoutBase: string;
	readonly keyPrefix: string;
}

export const ENVIRONMENTS: Readonly<Record<LiddieEnvironmentName, LiddieEnvironment>> = {
	sandbox: {
		name: 'sandbox',
		apiBase: 'https://sandbox.liddie.io',
		checkoutBase: 'https://sandbox.liddie.io',
		keyPrefix: 'lid_test_',
	},
	production: {
		name: 'production',
		apiBase: 'https://api.liddie.io',
		checkoutBase: 'https://dash.liddie.io',
		keyPrefix: 'lid_live_',
	},
};

// Secret keys are lid_test_ / lid_live_ followed by base64url characters. The strict check
// keeps control characters (which could surface the key in a transport error) out.
const API_KEY_BODY_RE = /^[A-Za-z0-9_-]{8,256}$/;

export class LiddieConfigError extends Error {
	constructor(message: string) {
		super(message);
		this.name = 'LiddieConfigError';
	}
}

const isEnvironmentName = (value: unknown): value is LiddieEnvironmentName =>
	value === 'sandbox' || value === 'production';

/**
 * Resolve the environment from stored credentials and check the API key belongs to it.
 * Error messages never contain the key.
 */
export const resolveEnvironment = (credentials: {
	environment?: unknown;
	apiKey?: unknown;
}): LiddieEnvironment => {
	const { environment, apiKey } = credentials;
	if (!isEnvironmentName(environment)) {
		throw new LiddieConfigError(
			'Unknown Liddie environment: choose Sandbox or Production in the credential',
		);
	}
	const env = ENVIRONMENTS[environment];
	if (typeof apiKey !== 'string' || !apiKey.startsWith(env.keyPrefix)) {
		throw new LiddieConfigError(
			`The ${environment} environment needs a secret API key starting with ${env.keyPrefix}`,
		);
	}
	if (!API_KEY_BODY_RE.test(apiKey.slice(env.keyPrefix.length))) {
		throw new LiddieConfigError('The API key is malformed (check for spaces or hidden characters)');
	}
	return env;
};

/**
 * Turn the relative invoiceUrl returned by the API into the full hosted checkout link.
 * Only a same-origin path is accepted: "//host" and backslashes would resolve elsewhere.
 */
export const checkoutUrl = (env: LiddieEnvironment, invoiceUrl: unknown): string | undefined => {
	if (typeof invoiceUrl !== 'string' || !/^\/(?![/\\])[^\\\s\p{Cc}]*$/u.test(invoiceUrl)) {
		return undefined;
	}
	const url = new URL(invoiceUrl, env.checkoutBase);
	return url.origin === new URL(env.checkoutBase).origin ? url.toString() : undefined;
};
