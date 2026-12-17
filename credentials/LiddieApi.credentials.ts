import type {
	IAuthenticateGeneric,
	Icon,
	ICredentialTestRequest,
	ICredentialType,
	INodeProperties,
} from 'n8n-workflow';

/** Must match ENVIRONMENTS and API_KEY_BODY_RE in nodes/Liddie/shared/environment.ts. */
export const TEST_BASE_URL_EXPRESSION =
	'$credentials.environment === "production" && /^lid_live_[A-Za-z0-9_-]{8,256}$/.test($credentials.apiKey) ? "https://api.liddie.io" : $credentials.environment === "sandbox" && /^lid_test_[A-Za-z0-9_-]{8,256}$/.test($credentials.apiKey) ? "https://sandbox.liddie.io" : "https://api-key-does-not-match-environment.invalid"';

export class LiddieApi implements ICredentialType {
	name = 'liddieApi';

	displayName = 'Liddie API';

	icon: Icon = { light: 'file:../icons/liddie.svg', dark: 'file:../icons/liddie.dark.svg' };

	documentationUrl =
		'https://github.com/Liddie-dot-io/n8n-nodes-liddie?tab=readme-ov-file#credentials';

	properties: INodeProperties[] = [
		{
			displayName: 'Environment',
			name: 'environment',
			type: 'options',
			options: [
				{
					name: 'Sandbox',
					value: 'sandbox',
					description: 'Test environment at sandbox.liddie.io, keys start with lid_test_',
				},
				{
					name: 'Production',
					value: 'production',
					description: 'Live environment at api.liddie.io, keys start with lid_live_',
				},
			],
			default: 'sandbox',
		},
		{
			displayName: 'API Key',
			name: 'apiKey',
			type: 'string',
			typeOptions: { password: true },
			required: true,
			default: '',
			placeholder: 'e.g. lid_test_...',
			description:
				'Secret API key from the Liddie dashboard (API Keys). It must belong to the selected environment.',
		},
		{
			displayName: 'Webhook Signing Secret',
			name: 'webhookSecret',
			type: 'string',
			typeOptions: { password: true },
			default: '',
			description:
				'Only needed by the Liddie Trigger node. Shown once in the Liddie dashboard (Webhooks) when you rotate the secret.',
		},
	];

	authenticate: IAuthenticateGeneric = {
		type: 'generic',
		properties: {
			headers: {
				Authorization: '=Bearer {{$credentials.apiKey}}',
			},
		},
	};

	// Only the Liddie nodes may read this credential. n8n rebuilds this list when it loads the
	// package (from the nodes that declare the credential) and adds the AI tool variant of the
	// Liddie node; restrictToSupportedNodes makes it refuse every other node, so the HTTP
	// Request node cannot use the credential to send the key elsewhere.
	supportedNodes = ['@liddie/n8n-nodes-liddie.liddie', '@liddie/n8n-nodes-liddie.liddieTrigger'];

	restrictToSupportedNodes = true as const;

	// The test applies the same check as the nodes (resolveEnvironment): a key whose prefix
	// or shape does not match the environment is never sent to a Liddie host. Such a key is
	// pointed at a reserved ".invalid" name (RFC 6761), which never resolves, so the test
	// stops at name resolution with that name in the error, and nothing is transmitted.
	test: ICredentialTestRequest = {
		request: {
			baseURL: `={{ ${TEST_BASE_URL_EXPRESSION} }}`,
			url: '/api/v1/currencies',
			method: 'GET',
		},
	};
}
