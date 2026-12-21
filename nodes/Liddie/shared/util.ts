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

/**
 * Write a JSON number from the API as a plain decimal string ("1e-7" becomes "0.0000001").
 * The digits are those of the number's shortest round-trip form; nothing is computed.
 */
export const plainDecimal = (value: unknown): string | null => {
	if (typeof value !== 'number' || !Number.isFinite(value)) return null;
	const text = String(value);
	const match = /^(-?)(\d+)(?:\.(\d+))?e([+-]\d+)$/.exec(text);
	if (!match) return text;
	const [, sign, intPart, fracPart = '', exp] = match;
	const digits = `${intPart}${fracPart}`;
	const point = intPart.length + Number(exp);
	if (point <= 0) return `${sign}0.${'0'.repeat(-point)}${digits}`;
	if (point >= digits.length) return `${sign}${digits}${'0'.repeat(point - digits.length)}`;
	return `${sign}${digits.slice(0, point)}.${digits.slice(point)}`;
};
