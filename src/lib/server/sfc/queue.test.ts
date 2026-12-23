import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanDb } from '../test-utils';
import { collections, db, withTransaction } from '../database';
import { runtimeConfig } from '../runtime-config';
import { createOrder, onOrderPayment } from '../orders';
import { TEST_PHYSICAL_PRODUCT } from '../seed/product';
import { addTranslations } from '$lib/i18n';
import { formatDistanceLocale, languages, locales, type LanguageKey } from '$lib/translations';
import type { Order, OrderAddress } from '$lib/types/Order';
import type { Product } from '$lib/types/Product';
import type { CountryAlpha2 } from '$lib/types/Country';
import type { SfcMode, SfcShipment } from '$lib/types/SfcShipment';
import { SfcRefusedError, SfcUnclearError, type SfcClient, type SfcOrder } from './client';
import {
	enqueueSfcShipment,
	FOLLOW_SHIPPED_FOR_MS,
	MAX_ATTEMPTS,
	NOT_FOUND_DELAY_MS,
	processDueSfcShipments,
	SUBMITTING_STALE_MS,
	WAITING_DELAY_MS,
	type SfcWorkerDeps
} from './queue';
import { orderShipment } from './orderShipment';
import { backfill, retry, skip } from '../../../../scripts/sfc-queue.mjs';

const HOUR = 3600_000;
const DAY = 24 * HOUR;

const CARD: Product = {
	...TEST_PHYSICAL_PRODUCT,
	_id: 'zap',
	alias: ['zap'],
	name: 'Zap',
	price: { amount: 5, currency: 'CHF', precision: 8 },
	stock: undefined
};

/** An SFC with a memory: what it really holds is what matters */
function fakeSfc() {
	const orders: SfcOrder[] = [];
	const created: Array<{ referenceNo: string; live: boolean }> = [];
	/** What goes wrong next: before SFC has the order, or after */
	const trouble: { before?: Error; after?: Error; find?: Error; get?: Error } = {};
	const take = (key: keyof typeof trouble) => {
		const err = trouble[key];
		delete trouble[key];
		if (err) {
			throw err;
		}
	};
	const client = {
		createOrder: vi.fn<SfcClient['createOrder']>(async (order, { live }) => {
			take('before');
			if (orders.some((o) => o.referenceNo === order.referenceNo)) {
				throw new SfcRefusedError('createOrder', 'Reference No. already exists');
			}
			const ordersCode = `WW${orders.length + 1}`;
			orders.push({
				ordersCode,
				referenceNo: order.referenceNo,
				ordersStatus: live ? 3 : 1,
				products: []
			});
			created.push({ referenceNo: order.referenceNo, live });
			take('after');
			return { ordersCode };
		}),
		findOrders: vi.fn<SfcClient['findOrders']>(async (referenceNo) => {
			take('find');
			return orders.filter((o) => o.referenceNo === referenceNo);
		}),
		getOrder: vi.fn<SfcClient['getOrder']>(async (code) => {
			take('get');
			const order = orders.find((o) => o.ordersCode === code);
			if (!order) {
				throw new SfcRefusedError('getOrderByCode', 'Can not find this order');
			}
			return { ...order };
		}),
		deleteDraft: vi.fn<SfcClient['deleteDraft']>(async () => {
			throw new Error('never called by the worker');
		})
	};
	return { client, orders, created, trouble };
}

async function placePaidOrder(
	country: CountryAlpha2,
	opts: { quantity?: number; locale?: LanguageKey; address?: Partial<OrderAddress> } = {}
): Promise<Order> {
	const orderId = await createOrder(
		[{ product: CARD, quantity: opts.quantity ?? 1 }],
		'point-of-sale',
		{
			locale: opts.locale ?? 'en',
			user: { sessionId: 'test-session-id' },
			notifications: { paymentStatus: { email: 'ada@example.com' } },
			shippingAddress: {
				firstName: 'Ada',
				lastName: 'Lovelace',
				address: '12 Hauptstraße',
				city: 'Somewhere',
				zip: '10115',
				country,
				...opts.address
			},
			userVatCountry: country
		}
	);
	const order = await collections.orders.findOne({ _id: orderId });
	if (!order) {
		throw new Error('order not created');
	}
	await onOrderPayment(order, order.payments[0], order.payments[0].price);
	return (await collections.orders.findOne({ _id: orderId })) as Order;
}

describe('SFC shipments', () => {
	const KEYS = [
		'mainCurrency',
		'priceReferenceCurrency',
		'secondaryCurrency',
		'vatExempted',
		'vatCountry',
		'deliveryFees',
		'sellerIdentity',
		'smtp'
	] as const;
	const saved = Object.fromEntries(KEYS.map((key) => [key, runtimeConfig[key]]));

	let sfc: ReturnType<typeof fakeSfc>;
	let now: Date;
	let mode: SfcMode;
	let iossNumber: string | undefined;

	const deps = (): SfcWorkerDeps => ({
		client: sfc.client,
		context: () => ({
			mode,
			iossNumber,
			returnFromChf: 40,
			refWorthBasis: 'unit',
			rate: () => 1
		}),
		now: () => now
	});
	/** Runs the worker `ms` later */
	const run = async (ms = 0) => {
		now = new Date(now.getTime() + ms);
		await processDueSfcShipments(deps());
	};
	const shipment = async (order: Order) => {
		const found = await collections.sfcShipments.findOne({ externalOrderId: String(order.number) });
		if (!found) {
			throw new Error('not queued');
		}
		return found;
	};
	const mails = async (to = 'shop@example.com') =>
		collections.emailNotifications
			.find({ dest: to, subject: /^SFC|shipped|expédiée|verzonden/ })
			.sort({ createdAt: 1 })
			.toArray();
	const declared = (order: Order, status: string) =>
		collections.easDeclarations.updateOne(
			{ environment: 'production', externalOrderId: String(order.number) },
			{ $set: { status: status as 'successful' } }
		);

	beforeEach(async () => {
		await cleanDb();
		for (const locale of locales) {
			addTranslations(locale, languages[locale], {
				formatDistance: formatDistanceLocale[locale]
			});
		}
		await collections.products.insertOne(CARD);
		Object.assign(runtimeConfig, {
			mainCurrency: 'CHF',
			priceReferenceCurrency: 'CHF',
			secondaryCurrency: null,
			vatExempted: true,
			vatCountry: 'CH',
			smtp: { ...runtimeConfig.smtp, fake: true },
			deliveryFees: {
				...runtimeConfig.deliveryFees,
				mode: 'flatFee',
				applyFlatFeeToEachItem: false,
				deliveryFees: { default: { amount: 8, currency: 'CHF' } }
			},
			sellerIdentity: {
				businessName: 'Shop',
				address: { street: 'x', zip: '1', city: 'y', country: 'CH' },
				contact: { email: 'shop@example.com' }
			}
		});
		sfc = fakeSfc();
		now = new Date(Date.now() + 1000);
		mode = 'draft';
		iossNumber = undefined;
	});

	afterEach(async () => {
		Object.assign(runtimeConfig, saved);
		await cleanDb();
	});

	describe('queue', () => {
		it('queues a paid order once, in the transaction of its payment', async () => {
			const order = await placePaidOrder('CH');
			expect(await shipment(order)).toMatchObject({ status: 'pending', source: 'paid' });
			await withTransaction((session) => enqueueSfcShipment(order, session));
			expect(await collections.sfcShipments.countDocuments()).toBe(1);

			await withTransaction(async (session) => {
				await enqueueSfcShipment({ ...order, number: 999 }, session);
				throw new Error('payment rolled back');
			}).catch(() => {});
			expect(await collections.sfcShipments.countDocuments()).toBe(1);
		});

		it('does not queue what is not delivered', async () => {
			const order = await placePaidOrder('CH');
			await collections.sfcShipments.deleteMany({});
			await withTransaction(async (session) => {
				await enqueueSfcShipment({ ...order, shippingAddress: undefined }, session);
				await enqueueSfcShipment(
					{
						...order,
						items: order.items.map((i) => ({ ...i, product: { ...i.product, shipping: false } }))
					},
					session
				);
			});
			expect(await collections.sfcShipments.countDocuments()).toBe(0);
		});
	});

	describe('sending', () => {
		it.each([
			['draft', false],
			['live', true]
		] as const)('creates the order once in %s mode', async (m, live) => {
			mode = m;
			const order = await placePaidOrder('CH');
			const before = await collections.orders.findOne({ _id: order._id });
			await run();
			await run(HOUR);
			await run(DAY);
			expect(sfc.created).toEqual([{ referenceNo: String(order.number), live }]);
			const queued = await shipment(order);
			expect(queued).toMatchObject({
				status: 'created',
				ordersCode: 'WW1',
				sent: { mode: m, country: 'CH', shippingMethodCode: 'STEXPTHPH' }
			});
			// Nothing of the customer in this collection, and the order is as it was
			expect(JSON.stringify(queued)).not.toMatch(/Ada|Lovelace|Hauptstra|10115|example\.com/);
			expect(await collections.orders.findOne({ _id: order._id })).toEqual(before);
		});

		it('sends an order again when SFC was never reached', async () => {
			const order = await placePaidOrder('CH');
			sfc.trouble.before = new SfcUnclearError('createOrder', 'ECONNREFUSED', false);
			await run();
			expect(await shipment(order)).toMatchObject({ status: 'pending', attempts: 1 });
			await run(HOUR);
			expect(sfc.created).toHaveLength(1);
			expect(await shipment(order)).toMatchObject({ status: 'created', attempts: 0 });
		});

		it('never creates a second order when the answer to the first was lost', async () => {
			const order = await placePaidOrder('CH');
			sfc.trouble.after = new SfcUnclearError('createOrder', 'TimeoutError');
			await run();
			expect((await shipment(order)).status).toBe('unclear');
			await run(HOUR);
			expect(await shipment(order)).toMatchObject({ status: 'created', ordersCode: 'WW1' });
			expect(sfc.client.createOrder).toHaveBeenCalledTimes(1);
			expect(sfc.orders).toHaveLength(1);
		});

		it('waits for two searches without it before sending it again', async () => {
			const order = await placePaidOrder('CH');
			sfc.trouble.before = new SfcUnclearError('createOrder', 'TimeoutError');
			await run();
			await run(HOUR);
			expect(await shipment(order)).toMatchObject({ status: 'unclear', notFound: 1 });
			await run(NOT_FOUND_DELAY_MS - 1000);
			expect(sfc.client.createOrder).toHaveBeenCalledTimes(1);
			await run(2000);
			expect(sfc.client.createOrder).toHaveBeenCalledTimes(2);
			expect(sfc.orders).toHaveLength(1);
		});

		it('does not count a failed search as "not found"', async () => {
			const order = await placePaidOrder('CH');
			sfc.trouble.before = new SfcUnclearError('createOrder', 'TimeoutError');
			await run();
			sfc.trouble.find = new SfcUnclearError('getOrders', 'TimeoutError');
			await run(HOUR);
			const queued = await shipment(order);
			expect(queued.status).toBe('unclear');
			expect(queued.notFound).toBeUndefined();
			expect(sfc.client.createOrder).toHaveBeenCalledTimes(1);
		});

		it('looks for the order after a crash in the middle of its creation', async () => {
			const order = await placePaidOrder('CH');
			sfc.orders.push({
				ordersCode: 'WW77',
				referenceNo: String(order.number),
				ordersStatus: 1,
				products: []
			});
			await collections.sfcShipments.updateOne(
				{ externalOrderId: String(order.number) },
				{ $set: { status: 'submitting', updatedAt: now } }
			);
			await run();
			expect((await shipment(order)).status).toBe('submitting');
			await run(SUBMITTING_STALE_MS + 1000);
			expect(await shipment(order)).toMatchObject({ status: 'created', ordersCode: 'WW77' });
			expect(sfc.client.createOrder).not.toHaveBeenCalled();
		});

		it('follows the order that SFC already has, whoever created it', async () => {
			const order = await placePaidOrder('CH');
			sfc.orders.push({
				ordersCode: 'WW5',
				referenceNo: String(order.number),
				ordersStatus: 3,
				products: []
			});
			await run();
			expect(await shipment(order)).toMatchObject({ status: 'created', ordersCode: 'WW5' });
			expect(sfc.client.createOrder).not.toHaveBeenCalled();
		});

		it('does not send again an order that was deleted at SFC', async () => {
			const order = await placePaidOrder('CH');
			await run();
			sfc.orders[0].ordersStatus = 0;
			await run(HOUR);
			expect(await shipment(order)).toMatchObject({ status: 'needs_review' });
			await retry(db, { order: order.number, write: true }).catch(() => {});
			await run(DAY);
			expect(sfc.created).toHaveLength(1);
		});

		it('puts a refused order in review with the reason, without the customer’s data', async () => {
			const order = await placePaidOrder('CH');
			sfc.trouble.before = new SfcRefusedError('createOrder', 'SKU SATTLEME07 is not active');
			await run();
			expect(await shipment(order)).toMatchObject({
				status: 'needs_review',
				reason: 'refused by SFC: SKU SATTLEME07 is not active'
			});

			const other = await placePaidOrder('CH');
			sfc.trouble.before = new SfcRefusedError('createOrder', 'Bad address: 12 Hauptstraße');
			await run(1000);
			expect((await shipment(other)).reason).toBe(
				'refused by SFC: its message quotes the recipient, see the SFC portal'
			);
			const alerts = await mails();
			expect(alerts).toHaveLength(2);
			expect(JSON.stringify(alerts)).not.toMatch(/Ada|Lovelace|Hauptstra|10115|ada@/);
		});

		it('gives up after repeated failures, and alerts once', async () => {
			const order = await placePaidOrder('CH');
			for (let i = 0; i < MAX_ATTEMPTS + 3; i++) {
				sfc.trouble.before = new SfcUnclearError('createOrder', 'ECONNREFUSED', false);
				await run(DAY);
			}
			expect(sfc.client.createOrder).toHaveBeenCalledTimes(MAX_ATTEMPTS);
			expect((await shipment(order)).status).toBe('failed');
			expect((await mails()).map((m) => m.subject)).toEqual([`SFC: order #${order.number} failed`]);

			delete sfc.trouble.before;
			await retry(db, { order: order.number, write: true });
			// Something was sent: it is looked for twice first
			await run();
			await run(HOUR);
			expect((await shipment(order)).status).toBe('created');
		});
	});

	describe('EU orders', () => {
		it('waits as long as it takes, visibly, without using up its attempts', async () => {
			const order = await placePaidOrder('DE');
			for (let i = 0; i < MAX_ATTEMPTS * 3; i++) {
				await run(WAITING_DELAY_MS + 1);
			}
			expect(await shipment(order)).toMatchObject({
				status: 'waiting',
				attempts: 0,
				reason: 'the IOSS number is not configured (SFC_IOSS_NUMBER)'
			});
			expect(sfc.client.findOrders).not.toHaveBeenCalled();
			expect(await mails()).toEqual([]);

			iossNumber = 'IM0000000000';
			await run(WAITING_DELAY_MS + 1);
			expect((await shipment(order)).reason).toMatch(/production declaration is "pending"/);

			// Declared in EAS's test environment only: still not enough
			await collections.easDeclarations.updateOne(
				{ environment: 'test', externalOrderId: String(order.number) },
				{ $set: { status: 'successful' } }
			);
			await run(WAITING_DELAY_MS + 1);
			expect(sfc.created).toEqual([]);

			await declared(order, 'successful');
			await run(WAITING_DELAY_MS + 1);
			expect(sfc.created).toHaveLength(1);
			expect(sfc.client.createOrder.mock.calls[0][0].iossNo).toBe('IM0000000000');
		});

		it('puts a business order in review', async () => {
			const order = await placePaidOrder('DE', {
				address: { isCompany: true, companyName: 'Acme' }
			});
			await run();
			expect((await shipment(order)).status).toBe('needs_review');
			expect(await mails()).toHaveLength(1);
		});
	});

	describe('tracking', () => {
		async function atSfc(locale: LanguageKey = 'en') {
			mode = 'live';
			const order = await placePaidOrder('CH', { locale });
			await run();
			await run(HOUR);
			return { order, remote: sfc.orders[0] };
		}

		it('tells the customer once, in the language of the order, when it has shipped', async () => {
			const { order, remote } = await atSfc('fr');
			expect(orderShipment(await shipment(order))).toEqual({});
			expect(await mails('ada@example.com')).toEqual([]);

			// Packed, with a number already: not gone yet
			Object.assign(remote, { ordersStatus: 5, trackingNumber: 'LX<1>' });
			await run(HOUR);
			expect((await shipment(order)).status).toBe('created');
			expect(orderShipment(await shipment(order))).toEqual({});
			expect(await mails('ada@example.com')).toEqual([]);

			const sendDate = new Date(now.getTime() + 1000);
			Object.assign(remote, {
				ordersStatus: 6,
				sendDate,
				shippingFee: 44.4,
				currencyCode: 'RMB'
			});
			await run(HOUR);
			await run(DAY);
			await run(DAY);
			expect(await shipment(order)).toMatchObject({
				status: 'shipped',
				trackingNumber: 'LX<1>',
				shippedAt: sendDate,
				shippingFee: { amount: 44.4, currency: 'RMB' }
			});
			expect(orderShipment(await shipment(order))).toMatchObject({ trackingNumber: 'LX<1>' });
			const [mail, ...others] = await mails('ada@example.com');
			expect(others).toEqual([]);
			expect(mail.subject).toBe(`Votre commande #${order.number} est expédiée`);
			expect(mail.htmlContent).toContain('est en route');
			expect(mail.htmlContent).toContain('LX&lt;1&gt;');
			expect(mail.htmlContent).toContain(`/order/${order._id}`);
			expect(mail.htmlContent).not.toMatch(/{{|}}/);

			Object.assign(remote, { deliveredDate: new Date(now.getTime()) });
			await run(DAY);
			const done = await shipment(order);
			expect(done.status).toBe('delivered');
			expect(done.nextAttemptAt).toBeUndefined();
			expect(await mails('ada@example.com')).toHaveLength(1);
		});

		it.each(locales)('has its texts in %s', async (locale) => {
			const { order, remote } = await atSfc(locale);
			Object.assign(remote, { ordersStatus: 6, trackingNumber: 'LX1' });
			await run(HOUR);
			const [mail] = await collections.emailNotifications
				.find({ dest: 'ada@example.com', htmlContent: /LX1/ })
				.toArray();
			expect(mail.subject).toContain(`#${order.number}`);
			expect(`${mail.subject}${mail.htmlContent}`).not.toMatch(/order\.shipment|{/);
		});

		it('waits a day for the tracking number, then tells the customer without it', async () => {
			const { remote } = await atSfc();
			Object.assign(remote, { ordersStatus: 6, sendDate: now });
			await run(HOUR);
			expect(await mails('ada@example.com')).toEqual([]);
			await run(DAY);
			expect((await mails('ada@example.com'))[0].htmlContent).toContain(
				'will appear on your order page'
			);
		});

		it.each([
			['out of stock', { underReviewStatus: 1, ordersStatus: 4, problemStatus: 1 }],
			['insufficient funds', { underReviewStatus: 2 }],
			['abnormal order', { ordersStatus: 4 }],
			['abnormal order', { problemStatus: 1 }],
			['abnormal order', { underReviewStatus: 3 }]
		])('alerts the shop once for: %s (%j)', async (title, state) => {
			const { order, remote } = await atSfc();
			Object.assign(remote, state);
			await run(HOUR);
			await run(DAY);
			const alerts = await mails();
			expect(alerts.map((m) => m.subject)).toEqual([`SFC: order #${order.number} ${title}`]);
			expect(JSON.stringify(alerts)).not.toMatch(/Ada|Lovelace|Hauptstra|10115|ada@/);
			expect((await shipment(order)).status).toBe('created');

			// Over, then again: a new alert
			Object.assign(remote, { underReviewStatus: 0, ordersStatus: 3, problemStatus: 0 });
			await run(DAY);
			expect((await shipment(order)).alerts).toEqual([]);
			Object.assign(remote, state);
			await run(DAY);
			expect(await mails()).toHaveLength(2);
		});

		it('goes on when SFC does not answer, however long, and alerts once', async () => {
			const { order, remote } = await atSfc();
			for (let i = 0; i < MAX_ATTEMPTS + 5; i++) {
				sfc.trouble.get = new SfcUnclearError('getOrderByCode', 'TimeoutError');
				await run(DAY);
			}
			expect((await mails()).map((m) => m.subject)).toEqual([
				`SFC: order #${order.number} cannot be followed`
			]);
			delete sfc.trouble.get;
			Object.assign(remote, { ordersStatus: 6, trackingNumber: 'LX1' });
			await run(DAY);
			expect((await shipment(order)).status).toBe('shipped');
			expect(sfc.created).toHaveLength(1);
		});

		it('stops following a parcel after a while', async () => {
			const { order, remote } = await atSfc();
			Object.assign(remote, { ordersStatus: 6, trackingNumber: 'LX1' });
			await run(HOUR);
			await run(FOLLOW_SHIPPED_FOR_MS + DAY);
			const calls = sfc.client.getOrder.mock.calls.length;
			await run(DAY);
			expect(sfc.client.getOrder).toHaveBeenCalledTimes(calls);
			expect((await shipment(order)).status).toBe('shipped');
		});

		it('shows the customer nothing of a draft', async () => {
			const order = await placePaidOrder('CH');
			await run();
			await run(HOUR);
			expect((await shipment(order)).sfc?.ordersStatus).toBe(1);
			expect(orderShipment(await shipment(order))).toBeUndefined();
			expect(orderShipment(null)).toBeUndefined();
			expect(orderShipment({ status: 'needs_review' } as SfcShipment)).toBeUndefined();
		});
	});

	describe('sfc-queue script', () => {
		it('queues the orders already paid, once, and only with --write', async () => {
			const order = await placePaidOrder('CH');
			await collections.sfcShipments.deleteMany({});
			const expected = [{ number: order.number, country: 'CH' }];
			expect(await backfill(db, { write: false })).toEqual({ toQueue: expected, alreadyQueued: 0 });
			expect(await collections.sfcShipments.countDocuments()).toBe(0);
			expect((await backfill(db, { write: true })).toQueue).toEqual(expected);
			expect(await backfill(db, { write: true })).toEqual({ toQueue: [], alreadyQueued: 1 });
			await run();
			expect(sfc.created).toHaveLength(1);
		});

		it('keeps a skipped order from ever being queued or sent', async () => {
			const order = await placePaidOrder('CH');
			await collections.sfcShipments.deleteMany({});
			const opts = { order: order.number, reason: 'test order' };
			await skip(db, { ...opts, write: false });
			expect(await collections.sfcShipments.countDocuments()).toBe(0);
			await skip(db, { ...opts, write: true });
			expect((await backfill(db, { write: true })).toQueue).toEqual([]);
			await run(DAY);
			expect(sfc.created).toEqual([]);
			expect((await shipment(order)).status).toBe('skipped');
		});

		it('neither skips nor sends again what SFC has', async () => {
			const order = await placePaidOrder('CH');
			await run();
			await expect(skip(db, { order: order.number, reason: 'x', write: true })).rejects.toThrow(
				'nothing changed'
			);
			await expect(retry(db, { order: order.number, write: true })).rejects.toThrow(
				'nothing changed'
			);
		});
	});
});
