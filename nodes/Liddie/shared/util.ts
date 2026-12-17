import type { IDataObject } from 'n8n-workflow';

/** A JSON object: not null, not an array. */
export const isPlainObject = (value: unknown): value is IDataObject =>
	value !== null && typeof value === 'object' && !Array.isArray(value);

/** Own-property check that ignores the prototype chain ("__proto__", "toString"). */
export const hasOwn = (object: object, key: string): boolean =>
	Object.prototype.hasOwnProperty.call(object, key);

/** Message of an unknown thrown value, without assuming it is an Error. */
export const errorMessage = (error: unknown): string =>
	error instanceof Error ? error.message : 'Unknown error';

/**
 * True when the node runs as an AI agent tool. n8n derives a tool variant of every node
 * marked usableAsTool and names its type after the node with a "Tool" suffix
 * ("@liddie/n8n-nodes-liddie.liddieTool"); the "@tool" display option of n8n-workflow uses
 * the same rule.
 */
export const isAiToolNodeType = (nodeType: unknown): boolean => {
	if (typeof nodeType !== 'string') return false;
	const name = nodeType.split('.').pop() ?? '';
	return name.endsWith('Tool');
};
