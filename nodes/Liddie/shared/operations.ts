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
	buildGetMinimumOrders,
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
import {
	errorMessage,
	fiatDecimal,
	hasOwn,
	isAiToolNodeType,
	isPlainObject,
	plainDecimal,
} from './util';

export { plainDecimal } from './util';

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
	return assertLimit(ctx.getNodeParameter('limit', itemIndex, 50), MAX_LISTABLE_PAYMENTS);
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
 * What a replayed answer says about the request. `differences` prove the answer is another
 * object (the key was reused for something else): the operation fails. `warnings` are
 * differences an honest answer can have too: the operation succeeds and reports them.
 */
export interface ReplayCheck {
	differences: string[];
	warnings: string[];
}

const difference = (label: string, got: unknown, wanted: unknown): string =>
	`${label} is ${JSON.stringify(got ?? null)}, requested ${JSON.stringify(wanted ?? null)}`;

/**
 * Liddie answers a create with a reused Idempotency-Key with the payment first created with
 * it, whatever the new request says. Only the identity of the order is proof of another
 * payment: the fiat amount and currency and the merchantOrderId, customerId and extraId
 * references. The coin is not: cross-chain processing rewrites a payment's `currency`, so a
 * different coin is a warning. The create answer (no `_id`) carries no references; when it
 * has no coin yet (whatever its status) its `amount` is the fiat amount. The detail view
 * (`_id`) has the fiat amount and currency and the references.
 */
export const paymentMismatches = (
	requested: Record<string, unknown>,
	payment: IDataObject,
): ReplayCheck => {
	const differences: string[] = [];
	const warnings: string[] = [];
	if (
		requested.currency !== undefined &&
		payment.currency !== undefined &&
		payment.currency !== requested.currency
	) {
		warnings.push(
			`Liddie answered with coin ${JSON.stringify(payment.currency)}, not the requested ${JSON.stringify(requested.currency)}: the payment was processed on another chain, or this Idempotency-Key was already used for an earlier payment. Check the payment before you fulfil the order.`,
		);
	}
	const isDetail = typeof payment._id === 'string';
	if (!isDetail) {
		if (payment.currency === undefined && payment.amount !== requested.amount) {
			differences.push(difference('fiat amount', payment.amount, requested.amount));
		}
		return { differences, warnings };
	}
	if (payment.fiatAmount !== requested.amount) {
		differences.push(difference('fiat amount', payment.fiatAmount, requested.amount));
	}
	if (requested.fiatCurrency !== undefined && payment.fiatCurrency !== requested.fiatCurrency) {
		differences.push(difference('fiat currency', payment.fiatCurrency, requested.fiatCurrency));
	}
	for (const field of ['merchantOrderId', 'customerId', 'extraId']) {
		if (!sameText(payment[field], requested[field])) {
			differences.push(difference(field, payment[field], requested[field]));
		}
	}
	return { differences, warnings };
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
			description: `Liddie returned the payment first created with this key, and it is for another order: ${differences.join('; ')}. No new payment was created. Use a key unique to this order (for example its order ID), or read the existing payment with Payment > Get.`,
			itemIndex,
		},
	);

/**
 * 5xx refusals of POST /api/v1/payments that the API documents as creating nothing: the
 * network fee cannot be priced right now, or a callback host lookup failed. Both send
 * Retry-After. Any other 5xx stays an unknown outcome.
 */
export const PAYMENT_CREATE_NOT_COMMITTED_CODES: readonly string[] = [
	'SWEEP_COST_UNPRICED',
	'URL_HOST_LOOKUP_FAILED',
];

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
		notCommitted: {
			codes: PAYMENT_CREATE_NOT_COMMITTED_CODES,
			summary: 'No payment was created',
			advice: `A retry with the same Idempotency-Key (${key}) is safe; n8n Retry On Fail reuses it.`,
		},
	};
	const body = await call(ctx, request, i, outcome);
	if (!isPlainObject(body) || typeof body.paymentId !== 'string') {
		throw unexpected(ctx, 'payment', i, outcome);
	}
	const paymentId = body.paymentId;
	const answer = paymentMismatches(requested, body);
	if (answer.differences.length > 0) {
		throw replayError(ctx, key, paymentId, answer.differences, i);
	}
	const warnings = [...answer.warnings];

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
		const readBack = paymentMismatches(requested, detail);
		if (readBack.differences.length > 0) {
			throw replayError(ctx, key, paymentId, readBack.differences, i);
		}
		for (const warning of readBack.warnings)
			if (!warnings.includes(warning)) warnings.push(warning);
	}
	const warning = warnings.length > 0 ? { warning: warnings.join(' ') } : {};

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
				...warning,
			},
		];
	}
	return [{ ...body, checkoutUrl: link, idempotencyKey: key, ...warning }];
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
 * Only the identity of the refund is proof of another one: its payment and its destination.
 * The amount is not: Liddie rounds a refund down to the coin's precision and answers with
 * the rounded amount, so a different amount is a warning, never an error. The coin's
 * precision is not checked before sending: neither the refund summary nor the currency list
 * exposes the coin's decimals to an API key.
 */
export const refundMismatches = (
	requested: Record<string, unknown>,
	paymentId: string,
	refund: IDataObject,
): ReplayCheck & { otherPayment: boolean } => {
	const differences: string[] = [];
	const warnings: string[] = [];
	const otherPayment = typeof refund.paymentId === 'string' && refund.paymentId !== paymentId;
	if (otherPayment) {
		differences.push(`payment is ${String(refund.paymentId)}, requested ${paymentId}`);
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
	if (
		typeof refund.amount === 'string' &&
		typeof requested.amount === 'string' &&
		canonicalDecimal(refund.amount) !== canonicalDecimal(requested.amount)
	) {
		warnings.push(
			`Liddie refunded ${refund.amount}, not the requested ${requested.amount} (the amount is rounded down to the coin's precision, or this Idempotency-Key was already used for an earlier refund).`,
		);
	}
	return { differences, warnings, otherPayment };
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
	const requested = request.body ?? {};
	const check = refundMismatches(requested, paymentId, refund);
	if (check.differences.length > 0) {
		// Another payment proves a replay: this request's payment was never refunded. A
		// different destination alone is reported as found, without claiming more.
		const consequence = check.otherPayment
			? `It belongs to another payment, so Liddie replayed that refund and no new refund was made for payment ${paymentId}.`
			: `Check Refund > Get Many for payment ${paymentId} before you retry with a new key.`;
		throw new NodeOperationError(
			ctx.getNode(),
			`Idempotency key ${key} already belongs to another refund (${refund.id})`,
			{
				description: `Liddie answered with refund ${refund.id}, which does not match this request: ${check.differences.join('; ')}. ${consequence} Use a key unique to each refund (for example your refund request ID), not one per order.`,
				itemIndex: i,
			},
		);
	}
	return [
		{
			...refund,
			idempotencyKey: key,
			requestedAmount: textOrNull(requested.amount),
			...(check.warnings.length > 0 ? { warning: check.warnings.join(' ') } : {}),
		},
	];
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

const MINIMUM_DECIMAL_RE = /^\d{1,30}(\.\d{1,30})?$/;

/**
 * A fiat minimum from the API (a JSON number, or a decimal string) as a fixed two-decimal
 * string ("23.00"). Null when it is absent, not positive, or not a cent amount.
 */
const minimumFiat = (value: unknown): string | null => {
	const text = fiatDecimal(value);
	return text !== null && /[1-9]/.test(text) ? text : null;
};

/**
 * One minimum-order row, with only the figures the API sent in a checked shape. A figure
 * that is missing or malformed is null, never derived from another field: an older server
 * sends only an indicative USD figure (minAmountUsd), which is not the enforced minimum in
 * the requested fiat. The fiat figures are fixed two-decimal strings; one with more
 * decimals is malformed (null with a warning), never rounded. The fee basis (feeBps) and
 * the float crypto figure are left out.
 */
export const simplifyMinimumOrder = (row: IDataObject, fiat: string): IDataObject => {
	const minimumAmount = minimumFiat(row.minimumAmount);
	const minimumCurrency =
		row.minimumCurrency === 'USD' || row.minimumCurrency === 'EUR' ? row.minimumCurrency : null;
	const minimumUsd = minimumFiat(row.minimumUsd);
	const cryptoText = row.minAmountCryptoStr;
	const out: IDataObject = {
		currency: row.currency,
		minimumAmount: minimumCurrency === null ? null : minimumAmount,
		minimumCurrency: minimumAmount === null ? null : minimumCurrency,
		minimumUsd,
		minAmountCryptoStr:
			typeof cryptoText === 'string' && MINIMUM_DECIMAL_RE.test(cryptoText) ? cryptoText : null,
	};
	const warnings: string[] = [];
	if (out.minimumAmount === null) {
		warnings.push(
			'Liddie did not return the enforced minimum for this coin (minimumAmount and minimumCurrency) in a valid shape, so none is given. The server may not support it yet: check the minimum in the Liddie dashboard, or read it from the AMOUNT_BELOW_MINIMUM error of Payment > Create.',
		);
	} else if (out.minimumCurrency !== fiat) {
		warnings.push(
			`Liddie gave this minimum in ${String(out.minimumCurrency)}, not the requested ${fiat}.`,
		);
	}
	if (minimumUsd === null && row.minimumUsd !== undefined && row.minimumUsd !== null) {
		warnings.push('Liddie sent minimumUsd in an unexpected shape, so it is null.');
	}
	if (warnings.length > 0) out.warning = warnings.join(' ');
	return out;
};

async function getMinimumOrderAmounts(ctx: IExecuteFunctions, i: number): Promise<IDataObject[]> {
	const request = buildGetMinimumOrders(
		ctx.getNodeParameter('fiatCurrency', i, 'USD'),
		ctx.getNodeParameter('currency', i, ''),
	);
	const fiat = String(request.qs?.fiat);
	const body = await call(ctx, request, i);
	if (!isPlainObject(body) || body.ok !== true) throw unexpected(ctx, 'minimum order list', i);
	const single = request.path !== '/api/v1/min-orders';
	const rows: unknown[] = single ? [body.data] : Array.isArray(body.data) ? body.data : [];
	if (!single && !Array.isArray(body.data)) throw unexpected(ctx, 'minimum order list', i);
	const requested = single ? request.path.split('/').pop() : undefined;
	const out: IDataObject[] = [];
	for (const row of rows) {
		if (
			!isPlainObject(row) ||
			typeof row.currency !== 'string' ||
			!/^[A-Za-z0-9_]{2,20}$/.test(row.currency) ||
			(requested !== undefined && row.currency.toUpperCase() !== requested)
		) {
			throw unexpected(ctx, 'minimum order list', i);
		}
		out.push(simplifyMinimumOrder(row, fiat));
	}
	return out;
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
	currency: { getAll: listCurrencies, getMinimumOrderAmounts },
	balance: { getAll: listBalances },
};

export const getHandler = (resource: string, operation: string): Handler | undefined => {
	if (!hasOwn(HANDLERS, resource)) return undefined;
	const operations = HANDLERS[resource];
	return hasOwn(operations, operation) ? operations[operation] : undefined;
};
