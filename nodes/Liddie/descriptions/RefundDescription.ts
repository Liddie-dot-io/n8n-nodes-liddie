import type { INodeProperties } from 'n8n-workflow';

import { allowAsAiToolField, limitFields } from './common';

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
				action: 'Create refund',
			},
			{
				name: 'Get',
				value: 'get',
				description: 'Get a refund by ID',
				action: 'Get refund',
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
				action: 'Get refundable amount of payment',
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
		placeholder: 'e.g. 0.015',
		displayOptions: show(['create']),
		description:
			'Amount in the payment currency (crypto), as a decimal string with no more decimals than the coin has. At most the refundable amount (refundable from Refund > Get Refundable Amount); the network fee is deducted from it. A number from an expression is refused: map the refundable string.',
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
	allowAsAiToolField('refund', 'create'),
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
					'A retry with the same key returns the original refund instead of paying twice. Use a value unique to this refund, such as your refund request ID, never one per order: a second refund of the same order with the same key would return the first refund instead. When empty, a key unique to this execution and item is used, and a re-run of the execution gets a new one.',
			},
		],
	},
	...limitFields('refund'),
];
