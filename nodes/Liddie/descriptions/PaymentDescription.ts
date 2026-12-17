import type { INodeProperties } from 'n8n-workflow';

const show = (operation: string[]) => ({ show: { resource: ['payment'], operation } });

export const paymentOperations: INodeProperties[] = [
	{
		displayName: 'Operation',
		name: 'operation',
		type: 'options',
		noDataExpression: true,
		displayOptions: { show: { resource: ['payment'] } },
		options: [
			{
				name: 'Cancel',
				value: 'cancel',
				description: 'Cancel a payment that has received nothing yet',
				action: 'Cancel a payment',
			},
			{
				name: 'Create',
				value: 'create',
				description: 'Create a payment and get its hosted checkout link',
				action: 'Create a payment',
			},
			{
				name: 'Get',
				value: 'get',
				description: 'Get a payment by ID',
				action: 'Get a payment',
			},
			{
				name: 'Get Many',
				value: 'getAll',
				description: 'Get many payments',
				action: 'Get many payments',
			},
			{
				name: 'Simulate (Sandbox)',
				value: 'simulate',
				description: 'Simulate a deposit on a sandbox payment',
				action: 'Simulate a sandbox payment',
			},
		],
		default: 'create',
	},
];

const statusOptions = [
	'AWAITING_CURRENCY',
	'WAITING',
	'CONFIRMING',
	'CONFIRMED',
	'PARTIALLY_PAID',
	'SENDING',
	'SWEEP_QUEUED',
	'SWEEPING',
	'SWEPT',
	'FINISHED',
	'FAILED',
	'EXPIRED',
	'CANCELLED',
].map((status) => ({ name: status, value: status }));

export const paymentFields: INodeProperties[] = [
	// create
	{
		displayName: 'Amount',
		name: 'amount',
		type: 'string',
		required: true,
		default: '',
		placeholder: '49.90',
		displayOptions: show(['create']),
		description:
			'Price in your display currency (USD or EUR), as a plain decimal with up to 8 decimals. This is a fiat amount, not a crypto amount.',
	},
	{
		displayName: 'Currency Name or ID',
		name: 'currency',
		type: 'options',
		typeOptions: { loadOptionsMethod: 'getCurrencies' },
		default: '',
		displayOptions: show(['create']),
		description:
			'Coin the payer pays in. Leave empty to let the payer choose on the checkout page. Choose from the list, or specify an ID using an <a href="https://docs.n8n.io/code/expressions/">expression</a>.',
	},
	{
		displayName: 'Additional Fields',
		name: 'additionalFields',
		type: 'collection',
		placeholder: 'Add Field',
		default: {},
		displayOptions: show(['create']),
		options: [
			{
				displayName: 'Customer ID',
				name: 'customerId',
				type: 'string',
				default: '',
				description: 'Your own customer reference (up to 256 characters)',
			},
			{
				displayName: 'Expires In (Seconds)',
				name: 'expiresIn',
				type: 'number',
				typeOptions: { minValue: 60, maxValue: 172800 },
				default: 3600,
				description: 'Invoice lifetime, from 60 seconds to 48 hours',
			},
			{
				displayName: 'Extra ID',
				name: 'extraId',
				type: 'string',
				default: '',
				description: 'Free tag (up to 256 characters)',
			},
			{
				displayName: 'Fiat Currency Check',
				name: 'fiatCurrency',
				type: 'options',
				options: [
					{ name: 'USD', value: 'USD' },
					{ name: 'EUR', value: 'EUR' },
				],
				default: 'USD',
				description:
					'The fiat currency the amount is in. Liddie refuses the payment if it differs from your display currency, instead of charging the wrong amount.',
			},
			{
				displayName: 'Idempotency Key',
				name: 'idempotencyKey',
				type: 'string',
				default: '',
				description:
					'Retries with the same key return the same payment instead of creating a second one. Use your order ID. When empty, a key unique to this execution and item is used.',
			},
			{
				displayName: 'Invoice Callback URL',
				name: 'invoiceCallbackUrl',
				type: 'string',
				default: '',
				placeholder: 'https://shop.example.com/thank-you',
				description:
					'Where the hosted checkout sends the payer after a final status (HTTPS in production)',
			},
			{
				displayName: 'Invoice Cancel URL',
				name: 'invoiceCancelUrl',
				type: 'string',
				default: '',
				placeholder: 'https://shop.example.com/cart',
				description: 'Where the payer goes after an expired, failed or cancelled payment',
			},
			{
				displayName: 'IPN Callback URL',
				name: 'ipnCallbackUrl',
				type: 'string',
				default: '',
				description:
					'Per-payment server callback. It uses a different signature scheme than the merchant webhook received by the Liddie Trigger node.',
			},
			{
				displayName: 'Merchant Order ID',
				name: 'merchantOrderId',
				type: 'string',
				default: '',
				description: 'Your own order reference (up to 256 characters)',
			},
			{
				displayName: 'Metadata (JSON)',
				name: 'metadata',
				type: 'json',
				default: '{}',
				description: 'JSON object echoed back in webhooks, up to 8 KB',
			},
		],
	},
	// get, cancel, simulate
	{
		displayName: 'Payment ID',
		name: 'paymentId',
		type: 'string',
		required: true,
		default: '',
		placeholder: '6a0000000000000000000001',
		displayOptions: show(['get', 'cancel', 'simulate']),
		description: 'The 24-character payment ID returned when the payment was created',
	},
	// simulate
	{
		displayName: 'Scenario',
		name: 'scenario',
		type: 'options',
		required: true,
		displayOptions: show(['simulate']),
		options: [
			{
				name: 'AML Flag',
				value: 'aml_flag',
				description: 'Pay in full from a flagged test sender',
			},
			{ name: 'Cancel', value: 'cancel', description: 'Cancel the waiting payment' },
			{ name: 'Expire', value: 'expire', description: 'Expire the payment with nothing received' },
			{ name: 'Overpaid', value: 'overpaid', description: 'Pay more than the amount owed' },
			{ name: 'Paid', value: 'paid', description: 'Pay the amount still owed' },
			{ name: 'Partial', value: 'partial', description: 'Pay part of the amount owed' },
			{
				name: 'Repeat Deposit',
				value: 'repeat_deposit',
				description: 'Pay a settled payment again',
			},
			{ name: 'Underpaid', value: 'underpaid', description: 'Pay less than the amount owed' },
			{ name: 'Wrong Currency', value: 'wrong_currency', description: 'Pay in a sibling currency' },
		],
		default: 'paid',
		description: 'Only available with a Sandbox credential',
	},
	{
		displayName: 'Simulation Options',
		name: 'simulationOptions',
		type: 'collection',
		placeholder: 'Add Option',
		default: {},
		displayOptions: show(['simulate']),
		options: [
			{
				displayName: 'Amount',
				name: 'amount',
				type: 'string',
				default: '',
				placeholder: '0.015',
				description:
					'Crypto amount to deposit, as a decimal string. Only for the Partial, Underpaid and Overpaid scenarios.',
			},
			{
				displayName: 'Confirmations',
				name: 'confirmations',
				type: 'options',
				options: [
					{ name: 'Instant', value: 'instant', description: 'Write the deposit fully confirmed' },
					{
						name: 'Stepped',
						value: 'stepped',
						description: 'Write the deposit with zero confirmations',
					},
				],
				default: 'instant',
			},
		],
	},
	// getAll
	{
		displayName: 'Return All',
		name: 'returnAll',
		type: 'boolean',
		default: false,
		displayOptions: show(['getAll']),
		description: 'Whether to return all results or only up to a given limit',
	},
	{
		displayName: 'Limit',
		name: 'limit',
		type: 'number',
		typeOptions: { minValue: 1, maxValue: 10000 },
		default: 50,
		displayOptions: { show: { resource: ['payment'], operation: ['getAll'], returnAll: [false] } },
		description: 'Max number of results to return',
	},
	{
		displayName: 'Filters',
		name: 'filters',
		type: 'collection',
		placeholder: 'Add Filter',
		default: {},
		displayOptions: show(['getAll']),
		options: [
			{
				displayName: 'Created After',
				name: 'from',
				type: 'dateTime',
				default: '',
				description: 'Only payments created at or after this time, in the workflow time zone',
			},
			{
				displayName: 'Created Before',
				name: 'to',
				type: 'dateTime',
				default: '',
				description: 'Only payments created at or before this time, in the workflow time zone',
			},
			{
				displayName: 'Currency',
				name: 'currency',
				type: 'string',
				default: '',
				placeholder: 'LTC',
				description: 'Only payments in this coin',
			},
			{
				displayName: 'Exclude Abandoned Checkouts',
				name: 'excludeAbandoned',
				type: 'boolean',
				default: true,
				description:
					'Whether to drop checkouts that were opened and left without ever choosing a coin or receiving funds',
			},
			{
				displayName: 'Metadata Order ID',
				name: 'orderId',
				type: 'string',
				default: '',
				description:
					'Matches metadata.custom.orderId, not the Merchant Order ID field. Use Search to find a Merchant Order ID.',
			},
			{
				displayName: 'Search',
				name: 'q',
				type: 'string',
				default: '',
				description:
					'Exact payment ID or transaction hash, or the start of an order ID, customer ID, extra ID or deposit address',
			},
			{
				displayName: 'Status',
				name: 'status',
				type: 'options',
				options: statusOptions,
				default: 'WAITING',
			},
		],
	},
];
