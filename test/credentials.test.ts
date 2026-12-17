import { describe, expect, it } from 'vitest';

import { LiddieApi, TEST_BASE_URL_EXPRESSION } from '../credentials/LiddieApi.credentials';
import { ENVIRONMENTS } from '../nodes/Liddie/shared/environment';

const credential = new LiddieApi();

describe('Liddie API credential', () => {
	it('should be usable only by the Liddie nodes', () => {
		expect(credential.restrictToSupportedNodes).toBe(true);
		expect(credential.supportedNodes).toEqual([
			'@liddie/n8n-nodes-liddie.liddie',
			'@liddie/n8n-nodes-liddie.liddieTrigger',
		]);
	});

	it('should test a key only against the origin of its own environment', () => {
		const baseURL = credential.test.request.baseURL;
		expect(baseURL).toBe(`={{ ${TEST_BASE_URL_EXPRESSION} }}`);
		// Each Liddie origin is reached only when the key prefix of that environment matches;
		// anything else goes to a reserved name that never resolves.
		for (const env of Object.values(ENVIRONMENTS)) {
			const guard = `$credentials.environment === "${env.name}" && /^${env.keyPrefix}[A-Za-z0-9_-]{8,256}$/.test($credentials.apiKey) ? "${env.apiBase}"`;
			expect(TEST_BASE_URL_EXPRESSION).toContain(guard);
		}
		expect(
			TEST_BASE_URL_EXPRESSION.endsWith(': "https://api-key-does-not-match-environment.invalid"'),
		).toBe(true);
		expect(credential.test.request.url).toBe('/api/v1/currencies');
	});
});
