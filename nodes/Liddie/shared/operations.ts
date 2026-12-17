import { createHash, randomUUID } from 'node:crypto';

import {
	NodeApiError,
	NodeOperationError,
	type IDataObject,
	type IExecuteFunctions,
	type JsonObject,
} from 'n8n-workflow';

import { checkoutUrl } from './environment';
import {
	MAX_LISTABLE_PAYMENTS,
	MAX_PAGE_SIZE,
	buildCancelPayment,
	buildCreatePayment,
	buildCreateRefund,
	buildGetBalances,
	buildGetPayment,
	buildGetRefund,
	buildListCurrencies,
	buildListPayments,
	buildListRefunds,
	buildSimulatePayment,
	type LiddieRequest,
	type PaymentListFilters,
} from './requests';
import { toInstant } from './time';
import { getEnvironment, liddieApiRequest } from './transport';

const isPlainObject = (value: unknown): value is IDataObject =>
	value !== null && typeof value === 'object' && !Array.isArray(value);

/** A 2xx answer whose shape is not what the API documents is an error, never silent data. */
const unexpected = (ctx: IExecuteFunctions, what: string, itemIndex: number): NodeApiError =>
	new NodeApiError(ctx.getNode(), { message: `Unexpected ${what} from Liddie` } as JsonObject, {
		message: `Unexpected ${what} from Liddie`,
		description: 'The response did not have the documented shape, so it was not used.',
		httpCode: '502',
		itemIndex,
	});

const call = async (
	ctx: IExecuteFunctions,
	request: LiddieRequest,
	itemIndex: number,
): Promise<unknown> => liddieApiRequest.call(ctx, request, itemIndex);

/**
 * Idempotency key used when the user gives none: stable for one execution, node, run and
 * item, so n8n's "Retry On Fail" never creates a second payment or pays a refund twice,
 * while each pass of a loop (a new run of the node) gets its own key.
 */
export const defaultIdempotencyKey = (
	ctx: IExecuteFunctions,
	operation: string,
	itemIndex: number,
): string => {
	const executionId = ctx.getExecutionId();
	const runIndex = ctx.getWorkflowDataProxy(itemIndex).$runIndex;
	if (typeof executionId !== 'string' || executionId === '' || typeof runIndex !== 'number') {
		return `n8n-${randomUUID()}`;
	}
	const digest = createHash('sha256')
		.update(`${executionId}:${ctx.getNode().id}:${runIndex}:${operation}:${itemIndex}`)
		.digest('hex');
	return `n8n-${digest}`;
};

const unwrapData = (
	ctx: IExecuteFunctions,
	body: unknown,
	what: string,
	itemIndex: number,
): IDataObject => {
	if (isPlainObject(body) && body.ok === true && isPlainObject(body.data)) return body.data;
	throw unexpected(ctx, what, itemIndex);
};

const takeLimit = <T>(ctx: IExecuteFunctions, items: T[], itemIndex: number): T[] => {
	const returnAll = ctx.getNodeParameter('returnAll', itemIndex, false) as boolean;
	if (returnAll) return items;
	const limit = ctx.getNodeParameter('limit', itemIndex, 50) as number;
	return items.slice(0, limit);
};

async function createPayment(ctx: IExecuteFunctions, i: number): Promise<IDataObject[]> {
	const fields = ctx.getNodeParameter('additionalFields', i, {}) as IDataObject;
	const idempotencyKey =
		typeof fields.idempotencyKey === 'string' && fields.idempotencyKey !== ''
			? fields.idempotencyKey
			: defaultIdempotencyKey(ctx, 'payment.create', i);
	const request = buildCreatePayment({
		...fields,
		metadata: fields.metadata === '{}' ? undefined : fields.metadata,
		amount: ctx.getNodeParameter('amount', i),
		currency: ctx.getNodeParameter('currency', i, ''),
		idempotencyKey,
	});
	const body = await call(ctx, request, i);
	if (!isPlainObject(body) || typeof body.paymentId !== 'string')
		throw unexpected(ctx, 'payment', i);
	const { env } = await getEnvironment(ctx);
	return [{ ...body, checkoutUrl: checkoutUrl(env, body.invoiceUrl) ?? null, idempotencyKey }];
}

async function getPayment(ctx: IExecuteFunctions, i: number): Promise<IDataObject[]> {
	const body = await call(ctx, buildGetPayment(ctx.getNodeParameter('paymentId', i)), i);
	if (!isPlainObject(body) || typeof body._id !== 'string') throw unexpected(ctx, 'payment', i);
	const { env } = await getEnvironment(ctx);
	return [{ ...body, checkoutUrl: checkoutUrl(env, body.invoiceUrl) ?? null }];
}

/**
 * Page through GET /api/v1/payments. The API serves at most 100 rows per page and counts and
 * offsets at most 10,000 rows, so a "return all" beyond that is refused instead of being
 * silently truncated.
 */
export async function listPayments(ctx: IExecuteFunctions, i: number): Promise<IDataObject[]> {
	const returnAll = ctx.getNodeParameter('returnAll', i, false) as boolean;
	const limit = returnAll ? Infinity : (ctx.getNodeParameter('limit', i, 50) as number);
	const rawFilters = ctx.getNodeParameter('filters', i, {}) as PaymentListFilters;
	const timeZone = ctx.getTimezone();
	const filters: PaymentListFilters = {
		...rawFilters,
		from: toInstant(rawFilters.from, timeZone),
		to: toInstant(rawFilters.to, timeZone),
	};
	const pageSize = returnAll ? MAX_PAGE_SIZE : Math.min(Math.max(1, limit), MAX_PAGE_SIZE);
	const maxPages = Math.ceil(MAX_LISTABLE_PAYMENTS / pageSize);
	const results: IDataObject[] = [];
	for (let page = 1; page <= maxPages; page += 1) {
		const body = await call(ctx, buildListPayments(filters, page, pageSize), i);
		if (
			!isPlainObject(body) ||
			!Array.isArray(body.items) ||
			typeof body.total !== 'number' ||
			!body.items.every(isPlainObject)
		) {
			throw unexpected(ctx, 'payment list', i);
		}
		if (returnAll && page === 1 && body.total >= MAX_LISTABLE_PAYMENTS) {
			throw new NodeOperationError(ctx.getNode(), 'Too many matching payments to return them all', {
				description:
					'Liddie lists at most 10,000 payments per query. Narrow the Created After / Created Before window and run the query per window.',
				itemIndex: i,
			});
		}
		results.push(...(body.items as IDataObject[]));
		if (results.length >= limit) break;
		if (body.items.length < pageSize || page * pageSize >= body.total) break;
	}
	return Number.isFinite(limit) ? results.slice(0, limit) : results;
}

async function cancelPayment(ctx: IExecuteFunctions, i: number): Promise<IDataObject[]> {
	const paymentId = ctx.getNodeParameter('paymentId', i);
	const body = await call(ctx, buildCancelPayment(paymentId), i);
	if (!isPlainObject(body) || body.success !== true) throw unexpected(ctx, 'cancel answer', i);
	return [{ success: true, paymentId: String(paymentId).trim() }];
}

async function simulatePayment(ctx: IExecuteFunctions, i: number): Promise<IDataObject[]> {
	const { env } = await getEnvironment(ctx);
	if (env.name !== 'sandbox') {
		throw new NodeOperationError(ctx.getNode(), 'Simulation is only available in the sandbox', {
			description: 'Use a Liddie credential with the Sandbox environment.',
			itemIndex: i,
		});
	}
	const options = ctx.getNodeParameter('simulationOptions', i, {}) as IDataObject;
	const request = buildSimulatePayment({
		paymentId: ctx.getNodeParameter('paymentId', i),
		scenario: ctx.getNodeParameter('scenario', i),
		amount: options.amount,
		confirmations: options.confirmations,
	});
	return [unwrapData(ctx, await call(ctx, request, i), 'simulation answer', i)];
}

async function createRefund(ctx: IExecuteFunctions, i: number): Promise<IDataObject[]> {
	const fields = ctx.getNodeParameter('additionalFields', i, {}) as IDataObject;
	const idempotencyKey =
		typeof fields.idempotencyKey === 'string' && fields.idempotencyKey !== ''
			? fields.idempotencyKey
			: defaultIdempotencyKey(ctx, 'refund.create', i);
	const request = buildCreateRefund({
		paymentId: ctx.getNodeParameter('paymentId', i),
		amount: ctx.getNodeParameter('amount', i),
		destinationAddress: ctx.getNodeParameter('destinationAddress', i),
		idempotencyKey,
	});
	const refund = unwrapData(ctx, await call(ctx, request, i), 'refund', i);
	if (typeof refund.id !== 'string' || typeof refund.status !== 'string')
		throw unexpected(ctx, 'refund', i);
	return [{ ...refund, idempotencyKey }];
}

async function getRefund(ctx: IExecuteFunctions, i: number): Promise<IDataObject[]> {
	return [
		unwrapData(
			ctx,
			await call(ctx, buildGetRefund(ctx.getNodeParameter('refundId', i)), i),
			'refund',
			i,
		),
	];
}

async function refundSummary(ctx: IExecuteFunctions, i: number): Promise<IDataObject> {
	const data = unwrapData(
		ctx,
		await call(ctx, buildListRefunds(ctx.getNodeParameter('paymentId', i)), i),
		'refund list',
		i,
	);
	if (
		!Array.isArray(data.refunds) ||
		!data.refunds.every(isPlainObject) ||
		typeof data.refundable !== 'string'
	) {
		throw unexpected(ctx, 'refund list', i);
	}
	return data;
}

async function listRefunds(ctx: IExecuteFunctions, i: number): Promise<IDataObject[]> {
	const data = await refundSummary(ctx, i);
	return takeLimit(ctx, data.refunds as IDataObject[], i);
}

async function getRefundable(ctx: IExecuteFunctions, i: number): Promise<IDataObject[]> {
	const { refunds, ...summary } = await refundSummary(ctx, i);
	return [
		{
			...summary,
			paymentId: String(ctx.getNodeParameter('paymentId', i)).trim(),
			refundCount: (refunds as unknown[]).length,
		},
	];
}

/** Both documented shapes: objects with a merchant context, bare tickers without one. */
export const normalizeCurrencies = (body: unknown): IDataObject[] | undefined => {
	if (!Array.isArray(body)) return undefined;
	const out: IDataObject[] = [];
	for (const entry of body) {
		if (typeof entry === 'string') out.push({ currency: entry });
		else if (isPlainObject(entry) && typeof entry.currency === 'string') out.push(entry);
		else return undefined;
	}
	return out;
};

async function listCurrencies(ctx: IExecuteFunctions, i: number): Promise<IDataObject[]> {
	const currencies = normalizeCurrencies(await call(ctx, buildListCurrencies(), i));
	if (currencies === undefined) throw unexpected(ctx, 'currency list', i);
	return takeLimit(ctx, currencies, i);
}

async function listBalances(ctx: IExecuteFunctions, i: number): Promise<IDataObject[]> {
	const body = await call(ctx, buildGetBalances(), i);
	if (
		!isPlainObject(body) ||
		!Array.isArray(body.balances) ||
		!body.balances.every(isPlainObject)
	) {
		throw unexpected(ctx, 'balance list', i);
	}
	return takeLimit(ctx, body.balances as IDataObject[], i);
}

type Handler = (ctx: IExecuteFunctions, itemIndex: number) => Promise<IDataObject[]>;

const HANDLERS: Record<string, Record<string, Handler>> = {
	payment: {
		create: createPayment,
		get: getPayment,
		getAll: listPayments,
		cancel: cancelPayment,
		simulate: simulatePayment,
	},
	refund: {
		create: createRefund,
		get: getRefund,
		getAll: listRefunds,
		getRefundable,
	},
	currency: { getAll: listCurrencies },
	balance: { getAll: listBalances },
};

export const getHandler = (resource: string, operation: string): Handler | undefined =>
	Object.prototype.hasOwnProperty.call(HANDLERS, resource) &&
	Object.prototype.hasOwnProperty.call(HANDLERS[resource], operation)
		? HANDLERS[resource][operation]
		: undefined;
