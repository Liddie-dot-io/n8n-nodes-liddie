import type {
	IExecuteFunctions,
	ILoadOptionsFunctions,
	INodeExecutionData,
	INodePropertyOptions,
	INodeType,
	INodeTypeDescription,
} from 'n8n-workflow';
import { NodeApiError, NodeConnectionTypes, NodeOperationError } from 'n8n-workflow';

import {
	balanceFields,
	balanceOperations,
	currencyFields,
	currencyOperations,
} from './descriptions/AccountDescription';
import { paymentFields, paymentOperations } from './descriptions/PaymentDescription';
import { refundFields, refundOperations } from './descriptions/RefundDescription';
import { LiddieConfigError } from './shared/environment';
import { getHandler, normalizeCurrencies } from './shared/operations';
import { LiddieInputError, buildListCurrencies } from './shared/requests';
import { liddieApiRequest } from './shared/transport';

export class Liddie implements INodeType {
	description: INodeTypeDescription = {
		displayName: 'Liddie',
		name: 'liddie',
		icon: { light: 'file:../../icons/liddie.svg', dark: 'file:../../icons/liddie.dark.svg' },
		group: ['transform'],
		version: 1,
		subtitle: '={{$parameter["operation"] + ": " + $parameter["resource"]}}',
		description: 'Create and read crypto payments, refunds and balances with Liddie',
		defaults: {
			name: 'Liddie',
		},
		usableAsTool: true,
		inputs: [NodeConnectionTypes.Main],
		outputs: [NodeConnectionTypes.Main],
		credentials: [
			{
				name: 'liddieApi',
				required: true,
			},
		],
		properties: [
			{
				displayName: 'Resource',
				name: 'resource',
				type: 'options',
				noDataExpression: true,
				options: [
					{ name: 'Balance', value: 'balance' },
					{ name: 'Currency', value: 'currency' },
					{ name: 'Payment', value: 'payment' },
					{ name: 'Refund', value: 'refund' },
				],
				default: 'payment',
			},
			...paymentOperations,
			...paymentFields,
			...refundOperations,
			...refundFields,
			...currencyOperations,
			...currencyFields,
			...balanceOperations,
			...balanceFields,
		],
	};

	methods = {
		loadOptions: {
			async getCurrencies(this: ILoadOptionsFunctions): Promise<INodePropertyOptions[]> {
				const currencies =
					normalizeCurrencies(await liddieApiRequest.call(this, buildListCurrencies())) ?? [];
				const options = currencies.map((entry) => ({
					name:
						typeof entry.name === 'string'
							? `${entry.name} (${String(entry.currency)})`
							: String(entry.currency),
					value: String(entry.currency),
				}));
				return [{ name: 'Let the Payer Choose', value: '' }, ...options];
			},
		},
	};

	async execute(this: IExecuteFunctions): Promise<INodeExecutionData[][]> {
		const items = this.getInputData();
		const returnData: INodeExecutionData[] = [];

		for (let i = 0; i < items.length; i++) {
			try {
				const resource = this.getNodeParameter('resource', i) as string;
				const operation = this.getNodeParameter('operation', i) as string;
				const handler = getHandler(resource, operation);
				if (handler === undefined) {
					throw new NodeOperationError(
						this.getNode(),
						`Unsupported operation: ${resource} ${operation}`,
						{
							itemIndex: i,
						},
					);
				}
				const results = await handler(this, i);
				for (const json of results) returnData.push({ json, pairedItem: { item: i } });
			} catch (error) {
				let wrapped: NodeApiError | NodeOperationError;
				if (error instanceof NodeApiError || error instanceof NodeOperationError) {
					wrapped = error;
				} else if (error instanceof LiddieInputError || error instanceof LiddieConfigError) {
					wrapped = new NodeOperationError(this.getNode(), error.message, { itemIndex: i });
				} else {
					wrapped = new NodeOperationError(this.getNode(), 'Liddie operation failed', {
						description: error instanceof Error ? error.name : undefined,
						itemIndex: i,
					});
				}
				if (this.continueOnFail()) {
					returnData.push({ json: { error: wrapped.message }, pairedItem: { item: i } });
					continue;
				}
				throw wrapped;
			}
		}

		return [returnData];
	}
}
