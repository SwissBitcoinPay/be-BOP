import type { ClientSession } from 'mongodb';
import { ObjectId } from 'mongodb';
import { collections, withTransaction } from '$lib/server/database';
import { isEmailConfigured, queueEmail } from '$lib/server/email';
import { ORIGIN, SMTP_USER } from '$lib/server/env-config';
import { runtimeConfig } from '$lib/server/runtime-config';
import { useI18n } from '$lib/i18n';
import type { Order } from '$lib/types/Order';
import type { SfcAlert, SfcShipment, SfcShipmentStatus } from '$lib/types/SfcShipment';
import { escapeHtml } from '$lib/utils/escapeHtml';
import { trackingUrl } from '$lib/utils/trackingUrl';
import { SfcRefusedError, SfcUnclearError, type SfcClient, type SfcOrder } from './client';
import { buildSfcOrder, type SfcShipmentContext } from './shipment';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/** Consecutive errors before giving up on sending, or before alerting while following an order */
export const MAX_ATTEMPTS = 10;
/** A creation interrupted for this long (crash, restart) is unclear */
export const SUBMITTING_STALE_MS = 10 * MINUTE;
/** Searches, this far apart, that must not find an unclear creation before it is sent again */
export const NOT_FOUND_SEARCHES = 2;
export const NOT_FOUND_DELAY_MS = 10 * MINUTE;
/** How often an EU order that cannot leave yet is looked at. It never expires. */
export const WAITING_DELAY_MS = 10 * MINUTE;
/** SFC has no webhook */
export const FOLLOW_LIVE_MS = 30 * MINUTE;
export const FOLLOW_SLOWLY_MS = 6 * HOUR;
/** A parcel that is not said to be delivered is no longer followed after this long */
export const FOLLOW_SHIPPED_FOR_MS = 45 * DAY;
/** The customer is told without a tracking number if there is still none by then */
export const TRACKING_NUMBER_WAIT_MS = DAY;

/** 1 min, 2 min, 4 min… capped at 6 h */
export function retryDelayMs(attempts: number): number {
	return Math.min(MINUTE * 2 ** Math.max(attempts - 1, 0), 6 * HOUR);
}

function log(shipment: Pick<SfcShipment, 'externalOrderId'>, message: string) {
	console.log(`[sfc] order #${shipment.externalOrderId}: ${message}`);
}

/**
 * Queues the shipment of a paid order, in the transaction that marks it paid, whether or not
 * sending is enabled. An order without anything to deliver is not queued.
 */
export async function enqueueSfcShipment(
	order: Pick<Order, '_id' | 'number' | 'shippingAddress' | 'items'>,
	session: ClientSession,
	source: SfcShipment['source'] = 'paid'
): Promise<void> {
	if (!order.shippingAddress || !order.items.some((item) => item.product.shipping)) {
		return;
	}
	const now = new Date();
	await collections.sfcShipments.updateOne(
		{ externalOrderId: String(order.number) },
		{
			$setOnInsert: {
				_id: new ObjectId(),
				externalOrderId: String(order.number),
				orderId: order._id,
				status: 'pending',
				source,
				attempts: 0,
				nextAttemptAt: now,
				createdAt: now,
				updatedAt: now
			}
		},
		{ upsert: true, session }
	);
}

export interface SfcWorkerDeps {
	client: SfcClient;
	/** Everything the decision depends on, except the EAS declaration */
	context: () => Omit<SfcShipmentContext, 'easDeclaration'>;
	now?: () => Date;
}

const ALERT_TEXT: Record<SfcAlert, { title: string; text: string }> = {
	needs_review: {
		title: 'needs review',
		text: 'It will not be sent, or sent again, automatically.'
	},
	failed: { title: 'failed', text: 'It will not be sent again automatically.' },
	abnormal: { title: 'abnormal order', text: 'SFC stopped this order: see it in the SFC portal.' },
	out_of_stock: {
		title: 'out of stock',
		text: 'SFC does not have enough cards to prepare this order.'
	},
	insufficient_funds: {
		title: 'insufficient funds',
		text: 'The balance of the SFC account is too low to ship this order.'
	},
	unreachable: {
		title: 'cannot be followed',
		text: 'SFC has not given this order’s status for several attempts. They go on.'
	}
};

/** E-mails the shop owner, once per kind until it is over, without any customer data */
async function alertShopOwner(shipment: SfcShipment, kind: SfcAlert, reason?: string) {
	const claimed = await collections.sfcShipments.updateOne(
		{ _id: shipment._id, alerts: { $ne: kind } },
		{ $push: { alerts: kind } }
	);
	if (!claimed.modifiedCount) {
		return;
	}
	const { title, text } = ALERT_TEXT[kind];
	log(shipment, `alert: ${title}`);
	const dest = runtimeConfig.sellerIdentity?.contact.email || SMTP_USER;
	if (!dest) {
		log(shipment, 'no shop e-mail address to alert');
		return;
	}
	await collections.emailNotifications.insertOne({
		_id: new ObjectId(),
		createdAt: new Date(),
		updatedAt: new Date(),
		subject: `SFC: order #${shipment.externalOrderId} ${title}`,
		htmlContent:
			`Shipment of <a href="${ORIGIN}/order/${encodeURIComponent(shipment.orderId)}">order #` +
			`${escapeHtml(shipment.externalOrderId)}</a> by SFC` +
			`${
				shipment.ordersCode ? ` (${escapeHtml(shipment.ordersCode)})` : ''
			}: <b>${title}</b>.<br>` +
			(reason ? `Reason: ${escapeHtml(reason)}<br>` : '') +
			`<br>${text} Details are in the sfcShipments collection.`,
		dest
	});
}

async function clearAlerts(shipment: SfcShipment, kinds: SfcAlert[]) {
	if (shipment.alerts?.some((kind) => kinds.includes(kind))) {
		await collections.sfcShipments.updateOne(
			{ _id: shipment._id },
			{ $pullAll: { alerts: kinds } }
		);
	}
}

/** Changes a shipment only if it is still in the status it was read in. False if it is not. */
async function change(
	shipment: SfcShipment,
	now: Date,
	set: Partial<SfcShipment>,
	unset: Array<keyof SfcShipment> = []
): Promise<boolean> {
	const res = await collections.sfcShipments.updateOne(
		{ _id: shipment._id, status: shipment.status },
		{
			$set: { ...set, updatedAt: now },
			...(unset.length && { $unset: Object.fromEntries(unset.map((key) => [key, 1])) })
		}
	);
	return res.matchedCount > 0;
}

async function stop(
	shipment: SfcShipment,
	now: Date,
	status: 'needs_review' | 'failed',
	reason: string
) {
	if (await change(shipment, now, { status, reason }, ['nextAttemptAt'])) {
		log(shipment, `${status} (${reason})`);
		await alertShopOwner(shipment, status, reason);
	}
}

async function retryLater(
	shipment: SfcShipment,
	now: Date,
	status: SfcShipmentStatus,
	reason: string
) {
	const attempts = shipment.attempts + 1;
	if (attempts >= MAX_ATTEMPTS) {
		await stop(shipment, now, 'failed', `gave up after ${attempts} attempts: ${reason}`);
		return;
	}
	await change(shipment, now, {
		status,
		attempts,
		reason,
		nextAttemptAt: new Date(now.getTime() + retryDelayMs(attempts))
	});
	log(shipment, `will retry (attempt ${attempts}): ${reason}`);
}

/** SFC's message, unless it quotes something of the recipient */
function safeMessage(err: SfcRefusedError, order: Order): string {
	const address = order.shippingAddress;
	const message = err.sfcMessage.toLowerCase();
	const personal = [
		...Object.entries(address ?? {})
			.filter(([key]) => key !== 'country')
			.flatMap(([, value]) => (typeof value === 'string' ? value.split(/[\s,]+/) : [])),
		order.notifications?.paymentStatus?.email,
		order.user?.email
	];
	return personal.some(
		(value) => value && value.length > 2 && message.includes(value.toLowerCase())
	)
		? 'its message quotes the recipient, see the SFC portal'
		: err.sfcMessage.slice(0, 300) || 'no message';
}

/**
 * The order found at SFC is the one to follow. A deleted one is not, and must not be created
 * again on its own: someone deleted it.
 */
async function adopt(shipment: SfcShipment, found: SfcOrder[], now: Date) {
	const alive = found.filter((order) => order.ordersStatus !== 0);
	if (alive.length > 1) {
		await stop(shipment, now, 'needs_review', `SFC has ${alive.length} orders with this number`);
		return;
	}
	if (!alive.length) {
		await stop(shipment, now, 'needs_review', 'SFC has an order with this number, but deleted');
		return;
	}
	const { ordersCode } = alive[0];
	const adopted = await change(
		shipment,
		now,
		{ status: 'created', ordersCode, createdAtSfcAt: now, attempts: 0, nextAttemptAt: now },
		['reason', 'notFound']
	);
	if (adopted) {
		log(shipment, `already at SFC as ${ordersCode}`);
	}
}

/** False only if SFC says it has no such order. Otherwise the shipment is dealt with. */
async function foundAtSfc(shipment: SfcShipment, deps: SfcWorkerDeps, now: Date): Promise<boolean> {
	let found: SfcOrder[];
	try {
		found = await deps.client.findOrders(shipment.externalOrderId);
	} catch (err) {
		await retryLater(shipment, now, shipment.status, (err as Error).message);
		return true;
	}
	if (found.length) {
		await adopt(shipment, found, now);
		return true;
	}
	return false;
}

async function send(shipment: SfcShipment, deps: SfcWorkerDeps, now: Date): Promise<void> {
	const order = await collections.orders.findOne({ _id: shipment.orderId });
	if (!order) {
		await stop(shipment, now, 'needs_review', 'order not found');
		return;
	}

	// Without a clear answer last time, what matters first is whether SFC has the order.
	if (shipment.status === 'unclear') {
		if (await foundAtSfc(shipment, deps, now)) {
			return;
		}
		const notFound = (shipment.notFound ?? 0) + 1;
		if (notFound < NOT_FOUND_SEARCHES) {
			await change(shipment, now, {
				notFound,
				nextAttemptAt: new Date(now.getTime() + NOT_FOUND_DELAY_MS)
			});
			return;
		}
	}

	const easDeclaration = await collections.easDeclarations.findOne({
		environment: 'production',
		externalOrderId: shipment.externalOrderId
	});
	const context = { ...deps.context(), easDeclaration };
	const decision = buildSfcOrder(order, context);
	if (decision.kind === 'needs_review') {
		await stop(shipment, now, 'needs_review', decision.reason);
		return;
	}
	if (decision.kind === 'waiting') {
		await change(shipment, now, {
			status: 'waiting',
			reason: decision.reason,
			attempts: 0,
			nextAttemptAt: new Date(now.getTime() + WAITING_DELAY_MS)
		});
		if (shipment.reason !== decision.reason) {
			log(shipment, `waiting: ${decision.reason}`);
		}
		return;
	}

	// Always look before creating, even the first time: this is what prevents a second parcel.
	if (shipment.status !== 'unclear' && (await foundAtSfc(shipment, deps, now))) {
		return;
	}

	// Claim the creation: from here on, an interruption leaves it to be looked for at SFC.
	const claimed = await change(
		shipment,
		now,
		{ status: 'submitting', sent: decision.sent, nextAttemptAt: now },
		['notFound']
	);
	if (!claimed) {
		return;
	}
	const submitting: SfcShipment = { ...shipment, status: 'submitting' };

	try {
		const { ordersCode, warning } = await deps.client.createOrder(decision.order, {
			live: context.mode === 'live'
		});
		await change(
			submitting,
			now,
			{
				status: 'created',
				ordersCode,
				createdAtSfcAt: now,
				attempts: 0,
				nextAttemptAt: new Date(now.getTime() + MINUTE)
			},
			['reason']
		);
		log(shipment, `created at SFC as ${ordersCode} (${context.mode})`);
		if (warning !== undefined) {
			await alertShopOwner(
				{ ...submitting, ordersCode },
				'abnormal',
				`created with a warning: ${safeMessage(new SfcRefusedError('createOrder', warning), order)}`
			);
		}
	} catch (err) {
		if (err instanceof SfcUnclearError && !err.maybeReceived) {
			await retryLater(submitting, now, 'pending', err.message);
		} else if (err instanceof SfcRefusedError) {
			// Also SFC's answer to a number it already has: look before deciding it was refused
			const existing = await deps.client.findOrders(shipment.externalOrderId).catch(() => null);
			if (existing?.length) {
				await adopt(submitting, existing, now);
			} else if (existing) {
				await stop(submitting, now, 'needs_review', `refused by SFC: ${safeMessage(err, order)}`);
			} else {
				await retryLater(submitting, now, 'unclear', err.message);
			}
		} else {
			await retryLater(submitting, now, 'unclear', (err as Error).message);
		}
	}
}

/**
 * SFC's documentation says 5 = packed and 6 = shipped, its service description 5 = shipped and
 * 6 = delivered. Both agree that 6 has left; 5 has only if SFC gives the day it was sent.
 */
function hasShipped(order: SfcOrder): boolean {
	return order.ordersStatus === 6 || (order.ordersStatus === 5 && !!order.sendDate);
}

async function follow(shipment: SfcShipment, deps: SfcWorkerDeps, now: Date): Promise<void> {
	if (!shipment.ordersCode) {
		await stop(shipment, now, 'needs_review', 'created at SFC without an order code');
		return;
	}
	let order: SfcOrder;
	try {
		order = await deps.client.getOrder(shipment.ordersCode);
		if (order.referenceNo && order.referenceNo !== shipment.externalOrderId) {
			throw new Error('SFC gave another order');
		}
	} catch (err) {
		// Reading changes nothing at SFC: it goes on, however long it takes
		const attempts = shipment.attempts + 1;
		await change(shipment, now, {
			attempts,
			reason: (err as Error).message,
			nextAttemptAt: new Date(now.getTime() + Math.max(retryDelayMs(attempts), 5 * MINUTE))
		});
		if (attempts >= MAX_ATTEMPTS) {
			await alertShopOwner(shipment, 'unreachable', (err as Error).message);
		}
		return;
	}
	await clearAlerts(shipment, ['unreachable']);

	const shipped = hasShipped(order);
	const shippedAt =
		shipment.shippedAt ?? (shipped ? order.sendDate ?? order.shipDate ?? now : undefined);
	const deliveredAt = shipped ? order.deliveredDate : undefined;
	const status: SfcShipmentStatus = deliveredAt
		? 'delivered'
		: shippedAt
		? 'shipped'
		: shipment.status;
	const over =
		status === 'delivered' ||
		(shippedAt && now.getTime() - shippedAt.getTime() > FOLLOW_SHIPPED_FOR_MS);
	const slowly = status === 'shipped' || order.ordersStatus === 1;
	const trackingNumber = order.trackingNumber ?? shipment.trackingNumber;

	const updated: Partial<SfcShipment> = {
		status,
		attempts: 0,
		sfc: {
			readAt: now,
			ordersStatus: order.ordersStatus,
			problemStatus: order.problemStatus,
			underReviewStatus: order.underReviewStatus,
			parcelDeclaredValue: order.parcelDeclaredValue,
			shippingFeeEstimate: order.shippingFeeEstimate
		},
		...(trackingNumber && { trackingNumber }),
		...(order.shippingFee && {
			shippingFee: { amount: order.shippingFee, currency: order.currencyCode ?? '?' }
		}),
		...(shippedAt && { shippedAt }),
		...(deliveredAt && { deliveredAt }),
		...(!over && {
			nextAttemptAt: new Date(
				now.getTime() +
					// Soon again while the customer's e-mail waits for the tracking number
					(shipped && !trackingNumber ? HOUR : slowly ? FOLLOW_SLOWLY_MS : FOLLOW_LIVE_MS)
			)
		})
	};

	if (order.ordersStatus === 0 && !shippedAt) {
		await stop(shipment, now, 'needs_review', 'its order was deleted at SFC');
		return;
	}
	if (!(await change(shipment, now, updated, over ? ['reason', 'nextAttemptAt'] : ['reason']))) {
		return;
	}
	if (status !== shipment.status) {
		log(shipment, status);
	}

	const problems: Record<'abnormal' | 'out_of_stock' | 'insufficient_funds', boolean> = {
		out_of_stock: order.underReviewStatus === 1,
		insufficient_funds: order.underReviewStatus === 2,
		abnormal:
			(order.ordersStatus === 4 || order.problemStatus === 1 || order.underReviewStatus === 3) &&
			order.underReviewStatus !== 1 &&
			order.underReviewStatus !== 2
	};
	for (const kind of ['abnormal', 'out_of_stock', 'insufficient_funds'] as const) {
		if (problems[kind] && !shippedAt) {
			await alertShopOwner(shipment, kind);
		} else {
			await clearAlerts(shipment, [kind]);
		}
	}

	if (
		shippedAt &&
		(trackingNumber || now.getTime() - shippedAt.getTime() > TRACKING_NUMBER_WAIT_MS)
	) {
		await notifyCustomer(shipment, trackingNumber);
	}
}

/** Queues the customer's shipping e-mail, in the language of the order, once and for all */
async function notifyCustomer(shipment: SfcShipment, trackingNumber: string | undefined) {
	if (shipment.customerNotifiedAt || !isEmailConfigured()) {
		return;
	}
	const order = await collections.orders.findOne({ _id: shipment.orderId });
	const email = order?.notifications?.paymentStatus?.email || order?.user?.email;
	if (!order || !email) {
		return;
	}
	const { t } = useI18n(order.locale || 'en');
	const number = String(order.number);
	const subject = t('order.shipment.email.subject', { number });
	const tracking = trackingNumber
		? `${escapeHtml(t('order.shipment.tracking'))} <a href="${escapeHtml(
				trackingUrl(trackingNumber)
		  )}">${escapeHtml(trackingNumber)}</a>`
		: escapeHtml(t('order.shipment.email.noTracking'));
	const message = `${escapeHtml(t('order.shipment.email.text', { number }))}<br>${tracking}`;

	await withTransaction(async (session) => {
		const claimed = await collections.sfcShipments.updateOne(
			{ _id: shipment._id, customerNotifiedAt: { $exists: false } },
			{ $set: { customerNotifiedAt: new Date() } },
			{ session }
		);
		if (claimed.modifiedCount) {
			await queueEmail(
				email,
				'order.shipped',
				{
					shipmentSubject: subject,
					shipmentMessage: message,
					orderNumber: number,
					orderLink: `${ORIGIN}/order/${order._id}`
				},
				{ session }
			);
		}
	});
}

/** Processes the shipments that are due. Returns how many it handled. */
export async function processDueSfcShipments(deps: SfcWorkerDeps, limit = 20): Promise<number> {
	const now = deps.now?.() ?? new Date();

	// Creations interrupted mid-way: SFC may have the order
	await collections.sfcShipments.updateMany(
		{ status: 'submitting', updatedAt: { $lt: new Date(now.getTime() - SUBMITTING_STALE_MS) } },
		{
			$set: {
				status: 'unclear',
				reason: 'creation interrupted',
				nextAttemptAt: now,
				updatedAt: now
			}
		}
	);

	const due = await collections.sfcShipments
		.find({
			status: { $in: ['pending', 'waiting', 'unclear', 'created', 'shipped'] },
			nextAttemptAt: { $lte: now }
		})
		.sort({ nextAttemptAt: 1 })
		.limit(limit)
		.toArray();

	for (const shipment of due) {
		try {
			if (shipment.status === 'created' || shipment.status === 'shipped') {
				await follow(shipment, deps, now);
			} else {
				await send(shipment, deps, now);
			}
		} catch (err) {
			log(shipment, `error: ${(err as Error).message}`);
		}
	}
	return due.length;
}
