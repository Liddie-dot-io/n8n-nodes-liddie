import type { INodeProperties } from 'n8n-workflow';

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

const limitFields = (resource: string): INodeProperties[] => [
	{
		displayName: 'Return All',
		name: 'returnAll',
		type: 'boolean',
		default: true,
		displayOptions: { show: { resource: [resource], operation: ['getAll'] } },
		description: 'Whether to return all results or only up to a given limit',
	},
	{
		displayName: 'Limit',
		name: 'limit',
		type: 'number',
		typeOptions: { minValue: 1 },
		default: 50,
		displayOptions: { show: { resource: [resource], operation: ['getAll'], returnAll: [false] } },
		description: 'Max number of results to return',
	},
];

export const currencyFields: INodeProperties[] = limitFields('currency');
export const balanceFields: INodeProperties[] = limitFields('balance');
