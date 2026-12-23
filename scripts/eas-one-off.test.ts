import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { ObjectId } from 'mongodb';
import { cleanDb } from '../src/lib/server/test-utils';
import { collections, db } from '../src/lib/server/database';
import { processDueEasDeclarations } from '../src/lib/server/eas/queue';
import type { EasOrderEntry } from '../src/lib/server/eas/declaration';
import type { EasDeclaration } from '../src/lib/types/EasDeclaration';
import type { Order } from '../src/lib/types/Order';
// @ts-expect-error plain JavaScript script
import { declareVatIncluded } from './eas-vat-included.mjs';
// @ts-expect-error plain JavaScript script
import { skipDeclaration } from './eas-skip.mjs';

const chf = (amount: number) => ({ amount, currency: 'CHF' as const });

/** Three cards and a pack to the Netherlands, 41 CHF paid without VAT */
function noVatOrder(patch: Partial<Order> = {}): Order {
	const item = (id: string, price: number, quantity: number) => ({
		product: { _id: id, name: id, shipping: true },
		quantity,
		vatRate: 0,
		currencySnapshot: { main: { price: chf(price) }, priceReference: { price: chf(price) } }
	});
	return {
		_id: 'order-7',
		number: 7,
		status: 'paid',
		locale: 'en',
		items: [item('zap', 5, 3), item('satoshi-kids', 18, 1)],
		shippingAddress: {
			firstName: 'Ada',
			lastName: 'Lovelace',
			address: 'x',
			city: 'y',
			zip: 'z',
			country: 'NL'
		},
		vat: [],
		vatFree: { reason: 'VAT exempted' },
		currencySnapshot: {
			main: { totalPrice: chf(41), shippingPrice: chf(8), vat: [] },
			priceReference: { totalPrice: chf(41) }
		},
		payments: [{ status: 'paid', paidAt: new Date('2026-11-27T10:00:00Z') }],
		notifications: { paymentStatus: { email: 'ada@example.com' } },
		user: {},
		createdAt: new Date(),
		updatedAt: new Date(),
		...patch
	} as unknown as Order;
}

function declaration(patch: Partial<EasDeclaration> = {}): EasDeclaration {
	const now = new Date();
	return {
		_id: new ObjectId(),
		environment: 'production',
		externalOrderId: '7',
		orderId: 'order-7',
		status: 'pending',
		source: 'paid',
		attempts: 0,
		nextAttemptAt: now,
		createdAt: now,
		updatedAt: now,
		...patch
	};
}

const OPTS = { order: 7, environment: 'production', write: true } as const;

describe('one-off EAS scripts', () => {
	beforeEach(async () => {
		await cleanDb();
		await collections.orders.insertOne(noVatOrder());
	});
	afterAll(async () => {
		await cleanDb();
	});

	describe('eas-vat-included', () => {
		it('shows the amounts and writes nothing by default', async () => {
			const result = await declareVatIncluded(db, { ...OPTS, write: false });
			expect(result).toMatchObject({ rate: 21, total: 41, vat: 7.12, before: 'not queued' });
			expect(result.lines[0]).toEqual({ what: 'zap', paid: 5, withoutVat: 4.13, vat: 0.87 });
			expect(await collections.easDeclarations.countDocuments()).toBe(0);
		});

		it('queues it so that the worker declares exactly those amounts, once, without touching the order', async () => {
			const before = await collections.orders.findOne({ _id: 'order-7' });
			const shown = await declareVatIncluded(db, OPTS);

			const submitOrder = vi.fn(async (_: EasOrderEntry) => '9001');
			const deps = {
				environment: 'production' as const,
				client: {
					authenticate: async () => {},
					submitOrder,
					getJobStatus: async () => 'pending',
					getOrderResults: async () => null
				},
				context: () => ({ sellerCountry: 'CH' as const, toEur: (amount: number) => amount })
			};
			await processDueEasDeclarations(deps);
			await processDueEasDeclarations(deps);

			expect(submitOrder).toHaveBeenCalledTimes(1);
			const sent = submitOrder.mock.calls[0][0].order;
			expect(sent.total_order_amount).toBe(shown.total);
			const vat = sent.order_breakdown.reduce(
				(sum, l) => sum + l.item_vat + l.item_delivery_charge_vat,
				0
			);
			expect(Math.round(vat * 100)).toBe(Math.round(shown.vat * 100));
			expect(await collections.orders.findOne({ _id: 'order-7' })).toEqual(before);

			// Sent: a second run changes nothing
			await expect(declareVatIncluded(db, OPTS)).rejects.toThrow('may have been sent');
		});

		it('puts back a declaration that needs review', async () => {
			await collections.easDeclarations.insertOne(
				declaration({ status: 'needs_review', reason: 'no VAT' })
			);
			await declareVatIncluded(db, OPTS);
			const decl = await collections.easDeclarations.findOne({ externalOrderId: '7' });
			expect(decl).toMatchObject({ status: 'pending', vatIncludedRate: 21 });
			expect(decl?.reason).toBeUndefined();
			expect(await collections.easDeclarations.countDocuments()).toBe(1);
		});

		it.each([
			['charged VAT', { vat: [{ rate: 21, country: 'NL' }] }, 'was charged VAT'],
			['unpaid', { status: 'pending' }, 'is not paid'],
			[
				'outside the EU',
				{ shippingAddress: { ...noVatOrder().shippingAddress, country: 'CH' } },
				'not delivered to the EU'
			]
		])('refuses an order %s', async (_, patch, message) => {
			await collections.orders.updateOne({ _id: 'order-7' }, { $set: patch as Partial<Order> });
			await expect(declareVatIncluded(db, OPTS)).rejects.toThrow(message);
			expect(await collections.easDeclarations.countDocuments()).toBe(0);
		});
	});

	describe('eas-skip', () => {
		const skip = { ...OPTS, reason: 'test order' };

		it('skips only that environment, and only with --write', async () => {
			await collections.easDeclarations.insertMany([
				declaration(),
				declaration({ environment: 'test', status: 'successful' })
			]);
			await skipDeclaration(db, { ...skip, write: false });
			expect(await collections.easDeclarations.countDocuments({ status: 'pending' })).toBe(1);
			await skipDeclaration(db, skip);
			expect(
				await collections.easDeclarations.findOne({ environment: 'production' })
			).toMatchObject({ status: 'skipped', reason: 'test order' });
			expect(await collections.easDeclarations.findOne({ environment: 'test' })).toMatchObject({
				status: 'successful'
			});
		});

		it.each(['submitting', 'submitted', 'successful'] as const)(
			'refuses a declaration that is %s',
			async (status) => {
				await collections.easDeclarations.insertOne(declaration({ status }));
				await expect(skipDeclaration(db, skip)).rejects.toThrow('may have been sent');
			}
		);
	});
});
