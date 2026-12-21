import type {
	IDataObject,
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
import { readApiError } from './shared/apiError';
import { liddieApiRequest } from './shared/transport';

/** The coins of the account, for a currency dropdown. */
const currencyOptions = async (ctx: ILoadOptionsFunctions): Promise<INodePropertyOptions[]> => {
	const currencies = normalizeCurrencies(await liddieApiRequest.call(ctx, buildListCurrencies()));
	if (currencies === undefined) {
		// An empty list would read as "no coins enabled": show the problem instead.
		throw new NodeOperationError(ctx.getNode(), 'Unexpected currency list from Liddie', {
			description: 'The response did not have the documented shape, so it was not used.',
		});
	}
	return currencies.map((entry) => ({
		name:
			typeof entry.name === 'string'
				? `${entry.name} (${String(entry.currency)})`
				: String(entry.currency),
		value: String(entry.currency),
	}));
};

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
				return [{ name: 'Let the Payer Choose', value: '' }, ...(await currencyOptions(this))];
			},
			async getMinimumOrderCurrencies(
				this: ILoadOptionsFunctions,
			): Promise<INodePropertyOptions[]> {
				return [{ name: 'All Currencies', value: '' }, ...(await currencyOptions(this))];
			},
		},
	};

	async execute(this: IExecuteFunctions): Promise<INodeExecutionData[][]> {
		const items = this.getInputData();
		const returnData: INodeExecutionData[] = [];

		for (let i = 0; i < items.length; i++) {
			try {
				const resource = String(this.getNodeParameter('resource', i));
				const operation = String(this.getNodeParameter('operation', i));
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
					wrapped = new NodeOperationError(this.getNode(), 'Liddie operation did not complete', {
						description: error instanceof Error ? error.name : undefined,
						itemIndex: i,
					});
				}
				if (this.continueOnFail()) {
					// The description carries what to check and the Idempotency-Key to reuse when
					// the outcome of a payment or refund is unknown. The API error details (code,
					// HTTP status, Retry-After) let a workflow branch without parsing the message;
					// the refusal's documented figures are nested under errorDetails, so a figure
					// such as `status` or `currency` never reads as a field of a payment.
					const json: IDataObject = { error: wrapped.message, ...readApiError(wrapped) };
					if (typeof wrapped.description === 'string') json.description = wrapped.description;
					returnData.push({ json, pairedItem: { item: i } });
					continue;
				}
				throw wrapped;
			}
		}

		return [returnData];
	}
}
