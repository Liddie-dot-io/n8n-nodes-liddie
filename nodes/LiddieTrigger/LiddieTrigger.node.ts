import type {
	IDataObject,
	IHookFunctions,
	INodeType,
	INodeTypeDescription,
	IWebhookFunctions,
	IWebhookResponseData,
} from 'n8n-workflow';
import { NodeConnectionTypes, NodeOperationError } from 'n8n-workflow';

import { resolveEnvironment, type LiddieEnvironment } from '../Liddie/shared/environment';
import { CREDENTIAL_NAME } from '../Liddie/shared/transport';
import { errorMessage } from '../Liddie/shared/util';
import { WEBHOOK_EVENT_LABELS, verifyWebhook } from '../Liddie/shared/webhook';

const eventOptions = [
	{
		name: 'All Events',
		value: '*',
		description:
			'Every payment event, including payment.confirmed and payment.failed, which Liddie reserves but does not send yet',
	},
	...Object.entries(WEBHOOK_EVENT_LABELS).map(([event, label]) => ({
		name: label,
		value: event,
		description: `Liddie sends ${event}`,
	})),
];

// Canvas subtitle: the readable event names, not the raw event keys. n8n evaluates
// the expression in the editor, so the label table is embedded in it.
const eventLabels = JSON.stringify({ '*': 'All Events', ...WEBHOOK_EVENT_LABELS });
const eventSubtitle =
	'={{ ($parameter["events"] ?? []).length === 0 ? "" : (' +
	eventLabels +
	'[$parameter["events"][0]] ?? $parameter["events"][0]) + ($parameter["events"].length > 1 ? " +" + ($parameter["events"].length - 1) + " more" : "") }}';

const reject = (ctx: IWebhookFunctions): IWebhookResponseData => {
	const res = ctx.getResponseObject();
	res.status(401).json({
		ok: false,
		error: { code: 'INVALID_SIGNATURE', message: 'Invalid webhook signature' },
	});
	return { noWebhookResponse: true };
};

export class LiddieTrigger implements INodeType {
	description: INodeTypeDescription = {
		displayName: 'Liddie Trigger',
		name: 'liddieTrigger',
		icon: { light: 'file:../../icons/liddie.svg', dark: 'file:../../icons/liddie.dark.svg' },
		group: ['trigger'],
		version: 1,
		subtitle: eventSubtitle,
		description: 'Starts the workflow when Liddie sends a signed payment webhook',
		defaults: {
			name: 'Liddie Trigger',
		},
		inputs: [],
		outputs: [NodeConnectionTypes.Main],
		credentials: [
			{
				name: 'liddieApi',
				required: true,
			},
		],
		webhooks: [
			{
				name: 'default',
				httpMethod: 'POST',
				responseMode: '={{$parameter["responseMode"]}}',
				path: 'webhook',
			},
		],
		properties: [
			{
				displayName:
					'Copy the webhook URL above into the Liddie dashboard (Webhooks), rotate the signing secret there and paste it into the Webhook Signing Secret field of the Liddie credential. Liddie API keys cannot change the webhook URL, so this step is manual.',
				name: 'setupNotice',
				type: 'notice',
				default: '',
			},
			{
				displayName: 'Events',
				name: 'events',
				type: 'multiOptions',
				required: true,
				options: eventOptions,
				default: ['*'],
				description:
					'Events that start the workflow. Other verified events are acknowledged and ignored.',
			},
			{
				displayName: 'Respond',
				name: 'responseMode',
				type: 'options',
				required: true,
				options: [
					{
						name: 'Immediately',
						value: 'onReceived',
						description: 'Acknowledge the delivery as soon as the signature is verified',
					},
					{
						name: 'When Last Node Finishes',
						value: 'lastNode',
						description:
							'Acknowledge only when the workflow succeeds, so Liddie retries the delivery if it fails. Liddie expects an answer within 10 seconds; a slower workflow gets duplicate deliveries.',
					},
				],
				default: 'onReceived',
			},
		],
	};

	webhookMethods = {
		default: {
			// Liddie has no API to register a webhook URL: it is set in the dashboard. The
			// lifecycle therefore only checks, on activation, that signed deliveries can be
			// verified, so a missing secret fails loudly instead of rejecting every delivery.
			async checkExists(this: IHookFunctions): Promise<boolean> {
				return false;
			},
			async create(this: IHookFunctions): Promise<boolean> {
				const credentials = await this.getCredentials(CREDENTIAL_NAME);
				try {
					resolveEnvironment(credentials);
				} catch (error) {
					throw new NodeOperationError(this.getNode(), errorMessage(error));
				}
				if (
					typeof credentials.webhookSecret !== 'string' ||
					credentials.webhookSecret.trim() === ''
				) {
					throw new NodeOperationError(
						this.getNode(),
						'The Liddie credential has no webhook signing secret',
						{
							description:
								'Rotate the webhook secret in the Liddie dashboard (Webhooks) and paste it into the Webhook Signing Secret field of the credential. Without it every delivery is rejected.',
						},
					);
				}
				return true;
			},
			async delete(this: IHookFunctions): Promise<boolean> {
				// Nothing to remove remotely: the URL stays in the Liddie dashboard until you change it.
				return true;
			},
		},
	};

	async webhook(this: IWebhookFunctions): Promise<IWebhookResponseData> {
		const req = this.getRequestObject();
		if (!Buffer.isBuffer(req.rawBody) && typeof req.readRawBody === 'function') {
			await req.readRawBody();
		}

		const credentials = await this.getCredentials(CREDENTIAL_NAME);
		const secret =
			typeof credentials.webhookSecret === 'string' ? credentials.webhookSecret.trim() : '';
		const verified = verifyWebhook({
			rawBody: req.rawBody,
			headers: req.headers,
			secret,
			nowSeconds: Math.floor(Date.now() / 1000),
		});
		if (!verified.ok) {
			this.logger.warn(`Liddie webhook rejected: ${verified.reason}`);
			return reject(this);
		}

		let env: LiddieEnvironment;
		try {
			env = resolveEnvironment(credentials);
		} catch (error) {
			// Without a known environment the sandbox guard below cannot run: fail closed.
			this.logger.warn(`Liddie webhook rejected: invalid credential: ${errorMessage(error)}`);
			return reject(this);
		}
		// A sandbox delivery (livemode false) is test data: never start a production workflow on it.
		if (env.name === 'production' && verified.payload.livemode === false) {
			this.logger.warn(
				'Liddie webhook ignored: sandbox delivery received with a production credential',
			);
			return { webhookResponse: { ok: true, ignored: 'sandbox delivery' } };
		}

		const eventsParameter = this.getNodeParameter('events', []);
		const events = Array.isArray(eventsParameter) ? eventsParameter : [];
		if (!events.includes('*') && !events.includes(verified.event)) {
			return { webhookResponse: { ok: true, ignored: verified.event } };
		}

		const output: IDataObject = {
			event: verified.event,
			paymentId: verified.paymentId,
			dedupeKey: verified.dedupeKey,
			deliveryId: verified.deliveryId,
			// Production deliveries carry no livemode field; sandbox ones carry livemode: false.
			// The credential environment decides, so a sandbox credential never reports live.
			livemode: env.name === 'production' && verified.payload.livemode !== false,
			payload: verified.payload,
		};
		return { workflowData: [this.helpers.returnJsonArray([output])] };
	}
}
