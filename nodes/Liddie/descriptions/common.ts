import type { INodeProperties } from 'n8n-workflow';

import { MAX_LISTABLE_PAYMENTS } from '../shared/requests';

/** Return All and Limit for the Get Many operation of a resource. */
export const limitFields = (resource: string): INodeProperties[] => [
	{
		displayName: 'Return All',
		name: 'returnAll',
		type: 'boolean',
		default: false,
		displayOptions: { show: { resource: [resource], operation: ['getAll'] } },
		description: 'Whether to return all results or only up to a given limit',
	},
	{
		displayName: 'Limit',
		name: 'limit',
		type: 'number',
		typeOptions: { minValue: 1, maxValue: MAX_LISTABLE_PAYMENTS },
		default: 50,
		displayOptions: { show: { resource: [resource], operation: ['getAll'], returnAll: [false] } },
		description: 'Max number of results to return',
	},
];

/** Simplify toggle for operations that return a whole payment. */
export const simplifyField = (resource: string, operations: string[]): INodeProperties => ({
	displayName: 'Simplify',
	name: 'simplify',
	type: 'boolean',
	default: true,
	displayOptions: { show: { resource: [resource], operation: operations } },
	description: 'Whether to return a simplified version of the response instead of the raw data',
});

/**
 * Opt-in for an operation that cannot be undone when the node runs as an AI agent tool.
 * It is only shown on the tool variant of the node.
 */
export const allowAsAiToolField = (resource: string, operation: string): INodeProperties => ({
	displayName: 'Allow Use by AI Agents',
	name: 'allowAsAiTool',
	type: 'boolean',
	default: false,
	// Only a person may turn this on: never an expression, and so never $fromAI().
	noDataExpression: true,
	displayOptions: { show: { resource: [resource], operation: [operation], '@tool': [true] } },
	description:
		'Whether an AI agent may run this operation. It cannot be undone, and an agent can be steered by the text it reads. Off by default.',
});
