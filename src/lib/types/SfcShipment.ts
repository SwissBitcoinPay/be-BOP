import type { ObjectId } from 'mongodb';
import type { Order } from './Order';
import type { Timestamps } from './Timestamps';

/** In "draft" mode orders are only drafts at SFC, for a person to check and submit there. */
export const SFC_MODES = ['draft', 'live'] as const;
export type SfcMode = (typeof SFC_MODES)[number];

/**
 * - pending: to send (again, after `nextAttemptAt`)
 * - waiting: an EU order that cannot leave yet (IOSS number, EAS declaration), checked regularly
 * - submitting: being sent
 * - unclear: sent without a clear answer, to look for at SFC before anything else
 * - created: exists at SFC (as a draft or for real), followed until it ships
 * - shipped / delivered: SFC says so
 * - skipped: never to ship, final
 * - needs_review: a person must look at it, final until reset by hand
 * - failed: gave up after too many errors, final until reset by hand
 */
export const SFC_SHIPMENT_STATUSES = [
	'pending',
	'waiting',
	'submitting',
	'unclear',
	'created',
	'shipped',
	'delivered',
	'skipped',
	'needs_review',
	'failed'
] as const;
export type SfcShipmentStatus = (typeof SFC_SHIPMENT_STATUSES)[number];

/** What the shop owner is e-mailed about, once each until it is over */
export type SfcAlert =
	| 'needs_review'
	| 'failed'
	| 'abnormal'
	| 'out_of_stock'
	| 'insufficient_funds'
	| 'unreachable';

/**
 * The shipment of one paid order by the SFC (SendFromChina) warehouse.
 *
 * Unique on externalOrderId: an order ships at most once. Orders are never modified; everything
 * about the shipment lives here, without any customer data.
 */
export interface SfcShipment extends Timestamps {
	_id: ObjectId;
	/** be-BOP order number, SFC's `referenceNo` */
	externalOrderId: string;
	orderId: Order['_id'];
	status: SfcShipmentStatus;
	/** How it was queued: when the order was paid, or by the catch-up script */
	source: 'paid' | 'backfill';
	/** Consecutive errors */
	attempts: number;
	/** Absent once there is nothing left to do */
	nextAttemptAt?: Date;
	/** Why it waits, is skipped, needs review or failed, or the last error. Never customer data. */
	reason?: string;
	/** Consecutive searches at SFC that did not find an order whose creation was unclear */
	notFound?: number;

	/** What was sent, without the recipient */
	sent?: {
		mode: SfcMode;
		country: string;
		shippingMethodCode: string;
		lines: Array<{ sku: string; quantity: number; refWorth: number }>;
		/** Price of the goods without VAT, as paid, in the order's currency */
		goodsValue: { amount: number; currency: string };
		/** US dollars for one unit of the order's currency, when it was sent */
		usdRate: number;
		returnable: boolean;
	};

	/** SFC's order code */
	ordersCode?: string;
	createdAtSfcAt?: Date;
	/** SFC's own fields, as last read */
	sfc?: {
		ordersStatus?: number;
		problemStatus?: number;
		underReviewStatus?: number;
		parcelDeclaredValue?: number;
		shippingFeeEstimate?: number;
		readAt: Date;
	};
	trackingNumber?: string;
	/** What SFC really charged */
	shippingFee?: { amount: number; currency: string };
	shippedAt?: Date;
	deliveredAt?: Date;
	/** When the customer's shipping e-mail was queued: at most one is */
	customerNotifiedAt?: Date;
	/** Alerts already e-mailed to the shop owner */
	alerts?: SfcAlert[];
}
