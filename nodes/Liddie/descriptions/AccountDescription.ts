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
			{
				name: 'Get Minimum Order Amounts',
				value: 'getMinimumOrderAmounts',
				description:
					'Get the smallest payment amount Liddie accepts for each currency, in USD or EUR',
				action: 'Get minimum order amounts',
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

const showMinimums = {
	show: { resource: ['currency'], operation: ['getMinimumOrderAmounts'] },
};

export const currencyFields: INodeProperties[] = [
	...limitFields('currency'),
	{
		displayName: 'Fiat Currency',
		name: 'fiatCurrency',
		type: 'options',
		options: [
			{ name: 'USD', value: 'USD' },
			{ name: 'EUR', value: 'EUR' },
		],
		default: 'USD',
		displayOptions: showMinimums,
		description:
			'The fiat the minimums are given in. Use the one you charge in: Payment > Create refuses an amount below the minimum in that fiat.',
	},
	{
		displayName: 'Currency Name or ID',
		name: 'currency',
		type: 'options',
		typeOptions: { loadOptionsMethod: 'getMinimumOrderCurrencies' },
		default: '',
		displayOptions: showMinimums,
		description:
			'Coin to get the minimum for. Leave empty to get every coin. Choose from the list, or specify an ID using an <a href="https://docs.n8n.io/code/expressions/">expression</a>.',
	},
	{
		displayName:
			'Minimums move with network costs and prices: read them right before you create a payment instead of storing them.',
		name: 'minimumOrderNotice',
		type: 'notice',
		default: '',
		displayOptions: showMinimums,
	},
];
export const balanceFields: INodeProperties[] = limitFields('balance');
