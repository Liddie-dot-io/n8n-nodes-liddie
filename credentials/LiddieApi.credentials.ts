import type {
	IAuthenticateGeneric,
	Icon,
	ICredentialTestRequest,
	ICredentialType,
	INodeProperties,
} from 'n8n-workflow';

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
			placeholder: 'lid_test_...',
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

	test: ICredentialTestRequest = {
		request: {
			baseURL:
				'={{$credentials.environment === "production" ? "https://api.liddie.io" : "https://sandbox.liddie.io"}}',
			url: '/api/v1/currencies',
			method: 'GET',
		},
	};
}
