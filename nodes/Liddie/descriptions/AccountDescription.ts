import type { INodeProperties } from 'n8n-workflow';

import { limitFields } from './common';

export const currencyOperations: INodeProperties[] = [
	{
		displayName: 'Operation',
		name: 'operation',
		type: 'options',
		noDataExpression: true,
		displayOptions: { show: { resource: ['currency'] } },
		options: [
			{
				name: 'Get Many',
				value: 'getAll',
				description: 'Get the currencies your account can charge in',
				action: 'Get many currencies',
			},
		],
		default: 'getAll',
	},
];

export const balanceOperations: INodeProperties[] = [
	{
		displayName: 'Operation',
		name: 'operation',
		type: 'options',
		noDataExpression: true,
		displayOptions: { show: { resource: ['balance'] } },
		options: [
			{
				name: 'Get Many',
				value: 'getAll',
				description: 'Get your balance in every currency',
				action: 'Get many balances',
			},
		],
		default: 'getAll',
	},
];

export const currencyFields: INodeProperties[] = limitFields('currency');
export const balanceFields: INodeProperties[] = limitFields('balance');
