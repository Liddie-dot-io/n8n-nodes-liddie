import type { INodeProperties } from 'n8n-workflow';

const show = (operation: string[]) => ({ show: { resource: ['refund'], operation } });

export const refundOperations: INodeProperties[] = [
	{
		displayName: 'Operation',
		name: 'operation',
		type: 'options',
		noDataExpression: true,
		displayOptions: { show: { resource: ['refund'] } },
		options: [
			{
				name: 'Create',
				value: 'create',
				description: 'Send part or all of a settled payment back to the payer',
				action: 'Create a refund',
			},
			{
				name: 'Get',
				value: 'get',
				description: 'Get a refund by ID',
				action: 'Get a refund',
			},
			{
				name: 'Get Many',
				value: 'getAll',
				description: 'Get the refunds of a payment',
				action: 'Get many refunds',
			},
			{
				name: 'Get Refundable Amount',
				value: 'getRefundable',
				description: 'Get how much of a payment can still be refunded',
				action: 'Get the refundable amount of a payment',
			},
		],
		default: 'get',
	},
];

export const refundFields: INodeProperties[] = [
	{
		displayName: 'Payment ID',
		name: 'paymentId',
		type: 'string',
		required: true,
		default: '',
		displayOptions: show(['create', 'getAll', 'getRefundable']),
		description: 'The 24-character ID of the payment',
	},
	{
		displayName: 'Refund ID',
		name: 'refundId',
		type: 'string',
		required: true,
		default: '',
		displayOptions: show(['get']),
		description: 'The 24-character ID of the refund',
	},
	{
		displayName: 'Amount',
		name: 'amount',
		type: 'string',
		required: true,
		default: '',
		placeholder: '0.015',
		displayOptions: show(['create']),
		description:
			'Amount in the payment currency (crypto), as a decimal string. At most the refundable amount; the network fee is deducted from it.',
	},
	{
		displayName: 'Destination Address',
		name: 'destinationAddress',
		type: 'string',
		required: true,
		default: '',
		displayOptions: show(['create']),
		description:
			"The payer's address on the payment network. Crypto transfers cannot be reversed: never take this address from untrusted input or from an AI agent without a check.",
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
				displayName: 'Idempotency Key',
				name: 'idempotencyKey',
				type: 'string',
				default: '',
				description:
					'A retry with the same key returns the original refund instead of paying twice. When empty, a key unique to this execution and item is used.',
			},
		],
	},
	{
		displayName: 'Return All',
		name: 'returnAll',
		type: 'boolean',
		default: true,
		displayOptions: show(['getAll']),
		description: 'Whether to return all results or only up to a given limit',
	},
	{
		displayName: 'Limit',
		name: 'limit',
		type: 'number',
		typeOptions: { minValue: 1 },
		default: 50,
		displayOptions: { show: { resource: ['refund'], operation: ['getAll'], returnAll: [false] } },
		description: 'Max number of results to return',
	},
];
