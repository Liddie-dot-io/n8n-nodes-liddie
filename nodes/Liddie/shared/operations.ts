import { createHash, randomUUID } from 'node:crypto';

import {
	NodeApiError,
	NodeOperationError,
	type IDataObject,
	type IExecuteFunctions,
} from 'n8n-workflow';

import { checkoutUrl } from './environment';
import {
	MAX_LISTABLE_PAYMENTS,
	MAX_PAGE_SIZE,
	assertLimit,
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
	canonicalDecimal,
	optionalIdempotencyKey,
	type LiddieRequest,
	type PaymentListFilters,
} from './requests';
import { toInstant } from './time';
import {
	ambiguousOutcomeError,
	getEnvironment,
	liddieApiRequest,
	type AmbiguousOutcome,
} from './transport';
import { errorMessage, hasOwn, isAiToolNodeType, isPlainObject } from './util';

/** Largest "Limit" any list accepts: the payments API cannot page past this many rows. */
export const MAX_LIMIT = MAX_LISTABLE_PAYMENTS;

/**
 * A 2xx answer whose shape is not what the API documents is an error, never silent data.
 * For a request that changes state it is also an unknown outcome: the server may have
 * committed the change before answering badly.
 */
const unexpected = (
	ctx: IExecuteFunctions,
	what: string,
	itemIndex: number,
	outcome?: AmbiguousOutcome,
): NodeApiError | NodeOperationError => {
	if (outcome !== undefined) {
		return ambiguousOutcomeError(ctx, outcome, `unexpected ${what} from Liddie`, itemIndex);
	}
	return new NodeApiError(
		ctx.getNode(),
		{ message: `Unexpected ${what} from Liddie` },
		{
			message: `Unexpected ${what} from Liddie`,
			description: 'The response did not have the documented shape, so it was not used.',
			httpCode: '502',
			itemIndex,
		},
	);
};

const call = async (
	ctx: IExecuteFunctions,
	request: LiddieRequest,
	itemIndex: number,
	outcome?: AmbiguousOutcome,
): Promise<unknown> => liddieApiRequest.call(ctx, request, itemIndex, outcome);

/**
 * Idempotency key used when the user gives none: stable for one execution, node, run and
 * item, so n8n's "Retry On Fail" never creates a second payment or pays a refund twice,
 * while each pass of a loop (a new run of the node) gets its own key. Re-running an
 * execution from the Executions list is a new execution, so it gets a new key: only an
 * explicit key (an order ID, a refund request ID) is stable across re-runs.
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

const idempotencyKeyFor = (
	ctx: IExecuteFunctions,
	fields: IDataObject,
	operation: string,
	itemIndex: number,
): { key: string; explicit: boolean } => {
	const explicit = optionalIdempotencyKey(fields.idempotencyKey);
	return explicit === undefined
		? { key: defaultIdempotencyKey(ctx, operation, itemIndex), explicit: false }
		: { key: explicit, explicit: true };
};

const unwrapData = (
	ctx: IExecuteFunctions,
	body: unknown,
	what: string,
	itemIndex: number,
	outcome?: AmbiguousOutcome,
): IDataObject => {
	if (isPlainObject(body) && body.ok === true && isPlainObject(body.data)) return body.data;
	throw unexpected(ctx, what, itemIndex, outcome);
};

/** A collection parameter (Additional Fields, Filters); anything else reads as empty. */
const collection = (ctx: IExecuteFunctions, name: string, itemIndex: number): IDataObject => {
	const value = ctx.getNodeParameter(name, itemIndex, {});
	return isPlainObject(value) ? value : {};
};

/** The "Limit" of a Get Many, or Infinity with Return All. */
const readLimit = (ctx: IExecuteFunctions, itemIndex: number): number => {
	if (ctx.getNodeParameter('returnAll', itemIndex, false) === true) return Infinity;
	return assertLimit(ctx.getNodeParameter('limit', itemIndex, 50), MAX_LIMIT);
};

const takeLimit = <T>(ctx: IExecuteFunctions, items: T[], itemIndex: number): T[] => {
	const limit = readLimit(ctx, itemIndex);
	return Number.isFinite(limit) ? items.slice(0, limit) : items;
};

/**
 * Operations that move money or end a payment are refused when the node runs as an AI
 * agent tool, unless the user turned on "Allow Use by AI Agents" for that node: a prompt
 * can steer an agent to any payment ID or any address.
 */
const assertAllowedForAgent = (ctx: IExecuteFunctions, itemIndex: number, what: string): void => {
	if (!isAiToolNodeType(ctx.getNode().type)) return;
	if (ctx.getNodeParameter('allowAsAiTool', itemIndex, false) === true) return;
	throw new NodeOperationError(ctx.getNode(), `${what} is turned off for AI agents`, {
		description:
			'This operation cannot be undone, and an agent can be steered by the text it reads. To let an agent run it, turn on "Allow Use by AI Agents" in this node, with a credential whose key has only the scopes it needs.',
		itemIndex,
	});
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

const exactOr = (exact: unknown, number: unknown): string | null =>
	typeof exact === 'string' ? exact : plainDecimal(number);

const textOrNull = (value: unknown): string | null => (typeof value === 'string' ? value : null);

/** The fields most workflows need from a payment, with amounts as exact decimal strings. */
const simplifyPayment = (payment: IDataObject, link: string | null): IDataObject => ({
	id: textOrNull(payment._id),
	status: textOrNull(payment.status),
	currency: textOrNull(payment.currency),
	amount: exactOr(payment.amountExact, payment.amount),
	amountPaid: exactOr(payment.amountPaidExact, payment.amountPaid),
	netAmount: exactOr(payment.netAmountExact, payment.netAmount),
	underpaidAmount: plainDecimal(payment.underpaidAmount),
	fiatAmount: plainDecimal(payment.fiatAmount),
	fiatCurrency: textOrNull(payment.fiatCurrency),
	checkoutUrl: link,
	merchantOrderId: textOrNull(payment.merchantOrderId),
	createdAt: textOrNull(payment.createdAt),
	expiresAt: textOrNull(payment.expiresAt),
});

const sameText = (a: unknown, b: unknown): boolean =>
	(typeof a === 'string' ? a : '') === (typeof b === 'string' ? b : '');

/**
 * Liddie answers a create with a reused Idempotency-Key with the payment first created with
 * it, whatever the new request says. Compare what the answer shows: the create answer (no
 * `_id`) has the coin, and for a payment still waiting for the payer to pick a coin its
 * `amount` is the fiat amount; the detail view (`_id`) has the fiat amount and currency and
 * the references. An empty list means the answer matches the request.
 */
export const paymentMismatches = (
	requested: Record<string, unknown>,
	payment: IDataObject,
): string[] => {
	const differences: string[] = [];
	const add = (label: string, got: unknown, wanted: unknown): void => {
		differences.push(
			`${label} is ${JSON.stringify(got ?? null)}, requested ${JSON.stringify(wanted ?? null)}`,
		);
	};
	if (requested.currency !== undefined && payment.currency !== requested.currency) {
		add('currency', payment.currency, requested.currency);
	}
	const isDetail = typeof payment._id === 'string';
	if (!isDetail) {
		if (
			payment.status === 'AWAITING_CURRENCY' &&
			payment.currency === undefined &&
			payment.amount !== requested.amount
		) {
			add('fiat amount', payment.amount, requested.amount);
		}
		return differences;
	}
	if (payment.fiatAmount !== requested.amount) {
		add('fiat amount', payment.fiatAmount, requested.amount);
	}
	if (requested.fiatCurrency !== undefined && payment.fiatCurrency !== requested.fiatCurrency) {
		add('fiat currency', payment.fiatCurrency, requested.fiatCurrency);
	}
	for (const field of ['merchantOrderId', 'customerId', 'extraId']) {
		if (!sameText(payment[field], requested[field])) add(field, payment[field], requested[field]);
	}
	return differences;
};

const replayError = (
	ctx: IExecuteFunctions,
	key: string,
	paymentId: string,
	differences: string[],
	itemIndex: number,
): NodeOperationError =>
	new NodeOperationError(
		ctx.getNode(),
		`Idempotency key ${key} already belongs to another payment (${paymentId})`,
		{
			description: `Liddie returned the payment first created with this key, and it does not match this request: ${differences.join('; ')}. No new payment was created. Use a key unique to this order (for example its order ID), or read the existing payment with Payment > Get.`,
			itemIndex,
		},
	);

async function createPayment(ctx: IExecuteFunctions, i: number): Promise<IDataObject[]> {
	const fields = collection(ctx, 'additionalFields', i);
	const { key, explicit } = idempotencyKeyFor(ctx, fields, 'payment.create', i);
	const request = buildCreatePayment({
		...fields,
		metadata: fields.metadata === '{}' ? undefined : fields.metadata,
		amount: ctx.getNodeParameter('amount', i),
		currency: ctx.getNodeParameter('currency', i, ''),
		idempotencyKey: key,
	});
	const requested = request.body ?? {};
	const orderRef = typeof requested.merchantOrderId === 'string' ? requested.merchantOrderId : '';
	const lookup = orderRef === '' ? ' (filter by creation time)' : ` (Search: ${orderRef})`;
	const outcome: AmbiguousOutcome = {
		summary: `The payment may have been created (Idempotency-Key ${key})`,
		advice: `Liddie may have created the payment before the answer was lost. Before you retry, look for it with Payment > Get Many${lookup}. To retry safely, set Additional Fields > Idempotency Key to ${key}: Liddie then returns the existing payment instead of creating a second one. Re-running the execution without that key uses a new key.`,
	};
	const body = await call(ctx, request, i, outcome);
	if (!isPlainObject(body) || typeof body.paymentId !== 'string') {
		throw unexpected(ctx, 'payment', i, outcome);
	}
	const paymentId = body.paymentId;
	const answerDifferences = paymentMismatches(requested, body);
	if (answerDifferences.length > 0) throw replayError(ctx, key, paymentId, answerDifferences, i);

	if (explicit) {
		// A key the user chose can be reused by mistake (the same order ID for two orders, a
		// constant). The create answer cannot show that, so read the payment back and compare.
		let detail: unknown;
		try {
			detail = await call(ctx, buildGetPayment(paymentId), i);
		} catch (error) {
			throw new NodeOperationError(
				ctx.getNode(),
				`Could not check payment ${paymentId} against this request (${errorMessage(error)})`,
				{
					description: `With an Idempotency Key set, the node reads the payment back to make sure the key did not return an older, different payment. That needs the payments:read scope on the API key. The payment exists: running again with Idempotency-Key ${key} returns it without creating another.`,
					itemIndex: i,
				},
			);
		}
		if (!isPlainObject(detail) || detail._id !== paymentId) throw unexpected(ctx, 'payment', i);
		const differences = paymentMismatches(requested, detail);
		if (differences.length > 0) throw replayError(ctx, key, paymentId, differences, i);
	}

	const { env } = await getEnvironment(ctx);
	const link = checkoutUrl(env, body.invoiceUrl) ?? null;
	if (ctx.getNodeParameter('simplify', i, true) === true) {
		return [
			{
				id: paymentId,
				status: textOrNull(body.status),
				currency: textOrNull(body.currency),
				amount: plainDecimal(body.amount),
				depositAddress: textOrNull(body.depositAddress),
				checkoutUrl: link,
				merchantOrderId: orderRef === '' ? null : orderRef,
				expiresAt: textOrNull(body.expiresAt),
				idempotencyKey: key,
			},
		];
	}
	return [{ ...body, checkoutUrl: link, idempotencyKey: key }];
}

async function getPayment(ctx: IExecuteFunctions, i: number): Promise<IDataObject[]> {
	const body = await call(ctx, buildGetPayment(ctx.getNodeParameter('paymentId', i)), i);
	if (!isPlainObject(body) || typeof body._id !== 'string') throw unexpected(ctx, 'payment', i);
	const { env } = await getEnvironment(ctx);
	const link = checkoutUrl(env, body.invoiceUrl) ?? null;
	if (ctx.getNodeParameter('simplify', i, true) === true) return [simplifyPayment(body, link)];
	return [{ ...body, checkoutUrl: link }];
}

/**
 * Page through GET /api/v1/payments. The API serves at most 100 rows per page and counts and
 * offsets at most 10,000 rows, so a "return all" beyond that is refused instead of being
 * silently truncated. Offset paging can repeat a row at a page boundary when a payment is
 * created meanwhile: rows are deduplicated by ID.
 */
export async function listPayments(ctx: IExecuteFunctions, i: number): Promise<IDataObject[]> {
	const limit = readLimit(ctx, i);
	const returnAll = !Number.isFinite(limit);
	const rawFilters: PaymentListFilters = collection(ctx, 'filters', i);
	const timeZone = ctx.getTimezone();
	const filters: PaymentListFilters = {
		...rawFilters,
		from: toInstant(rawFilters.from, timeZone, 'from'),
		to: toInstant(rawFilters.to, timeZone, 'to'),
	};
	const pageSize = returnAll ? MAX_PAGE_SIZE : Math.min(limit, MAX_PAGE_SIZE);
	const maxPages = Math.ceil(MAX_LISTABLE_PAYMENTS / pageSize);
	const results: IDataObject[] = [];
	const seen = new Set<string>();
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
		const items = body.items.filter(isPlainObject);
		for (const item of items) {
			const id = typeof item._id === 'string' ? item._id : undefined;
			if (id !== undefined) {
				if (seen.has(id)) continue;
				seen.add(id);
			}
			results.push(item);
		}
		if (results.length >= limit) break;
		if (items.length < pageSize || page * pageSize >= body.total) break;
	}
	return returnAll ? results : results.slice(0, limit);
}

async function cancelPayment(ctx: IExecuteFunctions, i: number): Promise<IDataObject[]> {
	assertAllowedForAgent(ctx, i, 'Payment cancellation');
	const paymentId = ctx.getNodeParameter('paymentId', i);
	const request = buildCancelPayment(paymentId);
	const id = String(paymentId).trim();
	const outcome: AmbiguousOutcome = {
		summary: `The payment may have been cancelled (${id})`,
		advice:
			'Liddie may have cancelled the payment before the answer was lost. Check its status with Payment > Get before you retry. A retry cannot change a payment that is no longer waiting: Liddie refuses it.',
	};
	const body = await call(ctx, request, i, outcome);
	if (!isPlainObject(body) || body.success !== true) {
		throw unexpected(ctx, 'cancel answer', i, outcome);
	}
	return [{ success: true, paymentId: id }];
}

async function simulatePayment(ctx: IExecuteFunctions, i: number): Promise<IDataObject[]> {
	const { env } = await getEnvironment(ctx);
	if (env.name !== 'sandbox') {
		throw new NodeOperationError(ctx.getNode(), 'Simulation is only available in the sandbox', {
			description: 'Use a Liddie credential with the Sandbox environment.',
			itemIndex: i,
		});
	}
	const options = collection(ctx, 'simulationOptions', i);
	const request = buildSimulatePayment({
		paymentId: ctx.getNodeParameter('paymentId', i),
		scenario: ctx.getNodeParameter('scenario', i),
		amount: options.amount,
		confirmations: options.confirmations,
	});
	return [unwrapData(ctx, await call(ctx, request, i), 'simulation answer', i)];
}

/**
 * Liddie answers a refund with a reused Idempotency-Key with the refund first made with it.
 * When the answer names the payment, amount or destination, they must be this request's.
 */
export const refundMismatches = (
	requested: Record<string, unknown>,
	paymentId: string,
	refund: IDataObject,
): string[] => {
	const differences: string[] = [];
	if (typeof refund.paymentId === 'string' && refund.paymentId !== paymentId) {
		differences.push(`payment is ${refund.paymentId}, requested ${paymentId}`);
	}
	if (
		typeof refund.amount === 'string' &&
		typeof requested.amount === 'string' &&
		canonicalDecimal(refund.amount) !== canonicalDecimal(requested.amount)
	) {
		differences.push(`amount is ${refund.amount}, requested ${requested.amount}`);
	}
	if (
		typeof refund.destination === 'string' &&
		typeof requested.destinationAddress === 'string' &&
		refund.destination !== requested.destinationAddress
	) {
		differences.push(
			`destination is ${refund.destination}, requested ${requested.destinationAddress}`,
		);
	}
	return differences;
};

async function createRefund(ctx: IExecuteFunctions, i: number): Promise<IDataObject[]> {
	assertAllowedForAgent(ctx, i, 'Refund creation');
	const fields = collection(ctx, 'additionalFields', i);
	const { key } = idempotencyKeyFor(ctx, fields, 'refund.create', i);
	const paymentId = String(ctx.getNodeParameter('paymentId', i)).trim();
	const request = buildCreateRefund({
		paymentId,
		amount: ctx.getNodeParameter('amount', i),
		destinationAddress: ctx.getNodeParameter('destinationAddress', i),
		idempotencyKey: key,
	});
	const outcome: AmbiguousOutcome = {
		summary: `The refund may have been created (Idempotency-Key ${key})`,
		advice: `Liddie may have accepted the refund before the answer was lost. Do not retry with a new key: first check Refund > Get Many for payment ${paymentId}. To retry safely, set Additional Fields > Idempotency Key to ${key}: Liddie then returns the existing refund instead of paying twice. Re-running the execution without that key uses a new key.`,
	};
	const refund = unwrapData(ctx, await call(ctx, request, i, outcome), 'refund', i, outcome);
	if (typeof refund.id !== 'string' || typeof refund.status !== 'string') {
		throw unexpected(ctx, 'refund', i, outcome);
	}
	const differences = refundMismatches(request.body ?? {}, paymentId, refund);
	if (differences.length > 0) {
		throw new NodeOperationError(
			ctx.getNode(),
			`Idempotency key ${key} already belongs to another refund (${refund.id})`,
			{
				description: `Liddie returned the refund first made with this key, and it does not match this request: ${differences.join('; ')}. No new refund was made. Use a key unique to each refund (for example your refund request ID), not one per order.`,
				itemIndex: i,
			},
		);
	}
	return [{ ...refund, idempotencyKey: key }];
}

async function getRefund(ctx: IExecuteFunctions, i: number): Promise<IDataObject[]> {
	const request = buildGetRefund(ctx.getNodeParameter('refundId', i));
	return [unwrapData(ctx, await call(ctx, request, i), 'refund', i)];
}

async function refundSummary(
	ctx: IExecuteFunctions,
	i: number,
): Promise<{ refunds: IDataObject[]; summary: IDataObject }> {
	const request = buildListRefunds(ctx.getNodeParameter('paymentId', i));
	const { refunds, ...summary } = unwrapData(ctx, await call(ctx, request, i), 'refund list', i);
	if (
		!Array.isArray(refunds) ||
		!refunds.every(isPlainObject) ||
		typeof summary.refundable !== 'string'
	) {
		throw unexpected(ctx, 'refund list', i);
	}
	return { refunds: refunds.filter(isPlainObject), summary };
}

async function listRefunds(ctx: IExecuteFunctions, i: number): Promise<IDataObject[]> {
	const { refunds } = await refundSummary(ctx, i);
	return takeLimit(ctx, refunds, i);
}

async function getRefundable(ctx: IExecuteFunctions, i: number): Promise<IDataObject[]> {
	const { refunds, summary } = await refundSummary(ctx, i);
	return [
		{
			...summary,
			paymentId: String(ctx.getNodeParameter('paymentId', i)).trim(),
			refundCount: refunds.length,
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
	return takeLimit(ctx, body.balances.filter(isPlainObject), i);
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

export const getHandler = (resource: string, operation: string): Handler | undefined => {
	if (!hasOwn(HANDLERS, resource)) return undefined;
	const operations = HANDLERS[resource];
	return hasOwn(operations, operation) ? operations[operation] : undefined;
};
