import { describe, expect, it } from 'vitest';
import type { Order } from '$lib/types/Order';
import type { CountryAlpha2 } from '$lib/types/Country';
import { EU_COUNTRIES } from '$lib/server/eas/declaration';
import { shippingLine } from './rules';
import { sfcSettings } from './settings';
import { buildSfcOrder, type SfcShipmentContext } from './shipment';

const chf = (amount: number) => ({ amount, currency: 'CHF' as const });

function makeOrder(
	country: CountryAlpha2,
	lines: Array<[id: string, quantity: number, price: number]> = [['zap', 1, 5]],
	patch: { address?: Record<string, unknown>; order?: Record<string, unknown> } = {}
): Order {
	return {
		_id: 'order-id',
		number: 1042,
		status: 'paid',
		locale: 'en',
		items: lines.map(([id, quantity, price]) => ({
			product: { _id: id, name: id, shipping: true },
			quantity,
			vatRate: 0,
			currencySnapshot: { main: { price: chf(price) }, priceReference: { price: chf(price) } }
		})),
		shippingAddress: {
			firstName: 'Ada',
			lastName: 'Lovelace',
			address: '12 Hauptstraße\nApt 3',
			city: 'Somewhere',
			zip: '10115',
			country,
			...patch.address
		},
		currencySnapshot: { main: { totalPrice: chf(13), shippingPrice: chf(8) } },
		payments: [],
		notifications: { paymentStatus: { email: 'ada@example.com' } },
		user: {},
		...patch.order
	} as unknown as Order;
}

const CONTEXT: SfcShipmentContext = {
	mode: 'draft',
	iossNumber: 'IM0000000000',
	easDeclaration: { status: 'successful' },
	rate: (_, to) => ({ USD: 1.15, EUR: 1.09, CHF: 1 })[to as string],
	returnFromChf: 40,
	refWorthBasis: 'unit'
};

function sent(order: Order, context: Partial<SfcShipmentContext> = {}) {
	const decision = buildSfcOrder(order, { ...CONTEXT, ...context });
	if (decision.kind !== 'send') {
		throw new Error(`${decision.kind}: ${decision.reason}`);
	}
	return decision;
}
function reasonOf(order: Order, context: Partial<SfcShipmentContext> = {}) {
	const decision = buildSfcOrder(order, { ...CONTEXT, ...context });
	return decision.kind === 'send' ? 'send' : `${decision.kind}: ${decision.reason}`;
}

describe('shipping lines', () => {
	it('has one for every country of the EU and the others that are open', () => {
		expect([...EU_COUNTRIES].map((c) => shippingLine(c as CountryAlpha2))).toEqual(
			Array(27).fill('STEXPTHPH')
		);
		expect(
			(['CH', 'CA', 'NO', 'JP', 'AU', 'KR'] as const).map((c) => `${c} ${shippingLine(c)}`)
		).toEqual(['CH STEXPTHPH', 'CA STEXPTHPH', 'NO EUBDG', 'JP STEC', 'AU EUB2', 'KR EUB2']);
	});

	it.each(['US', 'LI', 'GB'] as const)('has none for %s, which needs review', (country) => {
		expect(reasonOf(makeOrder(country))).toBe(`needs_review: no shipping line for ${country}`);
	});
});

describe('buildSfcOrder: goods', () => {
	it('sends one line per card, whatever the products it comes from', () => {
		const { order, sent: record } = sent(
			makeOrder('CH', [
				['satoshi-kids', 1, 18],
				['zap', 2, 5],
				['sound-money', 1, 5]
			])
		);
		// Zap: 4.50 in the pack and 2 × 5, so 14.50 for 3 cards = 4.8333 CHF each, × 1.15
		expect(order.lines).toEqual([
			{ sku: 'SATTLEME01', quantity: 1, refWorth: 5.75 },
			{ sku: 'SATTLEME07', quantity: 3, refWorth: 5.56 },
			{ sku: 'SATTLEME10', quantity: 1, refWorth: 5.18 },
			{ sku: 'SATTLEME11', quantity: 1, refWorth: 5.18 },
			{ sku: 'SATTLEME12', quantity: 1, refWorth: 5.18 }
		]);
		expect(record).toMatchObject({
			mode: 'draft',
			country: 'CH',
			goodsValue: { amount: 33, currency: 'CHF' },
			usdRate: 1.15
		});
	});

	it('declares the value of the line if that is what SFC wants', () => {
		const order = makeOrder('CH', [['zap', 2, 5]]);
		expect(sent(order, { refWorthBasis: 'line' }).order.lines[0].refWorth).toBe(11.5);
		expect(sent(order, { refWorthBasis: 'unit' }).order.lines[0].refWorth).toBe(5.75);
	});

	it('does not ship for real several of a card while that is not known', () => {
		const live = { mode: 'live', refWorthBasis: null } as const;
		expect(reasonOf(makeOrder('CH', [['zap', 2, 5]]), live)).toMatch(/^needs_review: several/);
		expect(reasonOf(makeOrder('CH', [['full-node', 1, 47.4]]), live)).toBe('send');
	});

	it('takes out the VAT that the shop pays itself, as declared to EAS', () => {
		const order = makeOrder('NL', [['satoshi-kids', 1, 18]]);
		const decision = sent(order, {
			easDeclaration: { status: 'successful', vatIncludedRate: 21 }
		});
		expect(decision.sent.goodsValue.amount).toBe(14.88);
		// 14.88 / 4 × 1.15
		expect(decision.order.lines[0].refWorth).toBe(4.28);
	});

	it.each([
		[39.99, false],
		[40, true],
		[47.4, true]
	])('has %s CHF of goods returned: %s', (price, returnable) => {
		expect(sent(makeOrder('CH', [['full-node', 1, price]])).order.returnable).toBe(returnable);
	});

	it.each([
		['a product without SKU', makeOrder('CH', [['mug', 1, 5]]), 'product "mug" has no SFC SKU'],
		['a free card', makeOrder('CH', [['zap', 1, 0]]), 'a card without a price'],
		[
			'an order-level discount',
			makeOrder('CH', undefined, { order: { discount: { amount: 1 } } }),
			'order-level discount'
		],
		[
			'an unpaid order',
			makeOrder('CH', undefined, { order: { status: 'pending' } }),
			'order is not paid'
		]
	])('needs review for %s', (_, order, reason) => {
		expect(reasonOf(order)).toContain(`needs_review: ${reason}`);
	});

	it('needs review without an exchange rate', () => {
		expect(reasonOf(makeOrder('CH'), { rate: () => undefined })).toMatch(/no exchange rate/);
	});
});

describe('buildSfcOrder: recipient', () => {
	it('sends the address, the phone without its formatting, and no IOSS outside the EU', () => {
		const order = makeOrder('CH', undefined, { address: { phone: '+41 (0)79 123-45.67' } });
		expect(sent(order).order).toMatchObject({
			referenceNo: '1042',
			consigneeFirstName: 'Ada',
			consigneeAddress1: '12 Hauptstraße',
			consigneeAddress2: 'Apt 3',
			consigneePhone: '+41791234567',
			consigneeEmail: 'ada@example.com',
			iossNo: undefined
		});
	});

	it.each([
		['firstName', 'x'.repeat(33), 'consigneeFirstName (max 32)'],
		['address', 'x'.repeat(129), 'consigneeAddress1 (max 128)'],
		['address', `a\n${'x'.repeat(129)}`, 'consigneeAddress2 (max 128)'],
		['city', 'x'.repeat(65), 'consigneeCity (max 64)'],
		['zip', '1'.repeat(17), 'consigneeZip (max 16)'],
		['phone', '+123456789012345678', 'consigneePhone (max 16)']
	])('never cuts a %s that is too long', (field, value, reason) => {
		expect(reasonOf(makeOrder('CH', undefined, { address: { [field]: value } }))).toBe(
			`needs_review: too long for SFC: ${reason}`
		);
	});

	it('needs review when something is missing, without quoting the rest', () => {
		const order = makeOrder('CH', undefined, { address: { zip: ' ', city: undefined } });
		expect(reasonOf(order)).toBe('needs_review: missing: consigneeZip, consigneeCity');
	});
});

describe('buildSfcOrder: EU orders', () => {
	it('leaves with the IOSS number once declared to EAS', () => {
		expect(sent(makeOrder('DE'), { mode: 'live' }).order.iossNo).toBe('IM0000000000');
	});

	it.each([
		[{ iossNumber: undefined }, /IOSS number is not configured/],
		[{ iossNumber: 'IM123' }, /is not an IOSS number/],
		[{ easDeclaration: null }, /no EAS production declaration/],
		[{ easDeclaration: { status: 'pending' } }, /is "pending"/],
		[{ easDeclaration: { status: 'submitted' } }, /is "submitted"/],
		[{ easDeclaration: { status: 'rejected' } }, /is "rejected"/],
		[{ easDeclaration: { status: 'needs_review' } }, /is "needs_review"/]
	] as Array<[Partial<SfcShipmentContext>, RegExp]>)('waits with %j', (context, reason) => {
		for (const mode of ['draft', 'live'] as const) {
			const result = reasonOf(makeOrder('DE'), { ...context, mode });
			expect(result).toMatch(/^waiting: /);
			expect(result).toMatch(reason);
		}
	});

	it('does not make the others wait', () => {
		expect(reasonOf(makeOrder('CH'), { iossNumber: undefined, easDeclaration: null })).toBe('send');
	});

	it.each([
		['a company', { isCompany: true }],
		['a VAT number', { vatNumber: 'DE123' }]
	])('needs review for %s, in the EU only', (_, address) => {
		expect(reasonOf(makeOrder('DE', undefined, { address }))).toMatch(/^needs_review: .*business/);
		expect(reasonOf(makeOrder('CH', undefined, { address }))).toBe('send');
	});

	it('needs review above 150 EUR, delivery excluded', () => {
		// 137.61 CHF × 1.09 = 149.99 EUR, 137.62 → 150.01
		expect(reasonOf(makeOrder('DE', [['zap', 1, 137.61]]))).toBe('send');
		expect(reasonOf(makeOrder('DE', [['zap', 1, 137.62]]))).toMatch(/above 150 EUR/);
	});

	it.each([
		['ES', '35001'],
		['ES', '51001'],
		['FR', '97100'],
		['IT', '23041'],
		['FI', 'AX-22100']
	] as const)('needs review for %s %s, outside the EU VAT territory', (country, zip) => {
		expect(reasonOf(makeOrder(country, undefined, { address: { zip } }))).toMatch(
			/outside the EU VAT territory/
		);
	});

	it.each([
		['ES', '28001'],
		['FR', '75001'],
		['FI', '00100']
	] as const)('sends to %s %s', (country, zip) => {
		expect(reasonOf(makeOrder(country, undefined, { address: { zip } }))).toBe('send');
	});

	it('needs review when EAS was told to skip it', () => {
		expect(reasonOf(makeOrder('FR'), { easDeclaration: { status: 'skipped' } })).toMatch(
			/^needs_review: .*skipped/
		);
	});
});

describe('sfcSettings', () => {
	const env = { SFC_CUSTOMER_ID: 'Y1', SFC_APP_TOKEN: 't', SFC_APP_KEY: 'k' };

	it('is a draft with a 40 CHF threshold unless told otherwise', () => {
		expect(sfcSettings(env)).toMatchObject({ mode: 'draft', returnFromChf: 40 });
		expect(
			sfcSettings({ ...env, SFC_MODE: 'live', SFC_RETURN_FROM_CHF: '0', SFC_WAREHOUSE_ID: '18' })
		).toMatchObject({ mode: 'live', returnFromChf: 0 });
	});

	it.each([
		{ SFC_MODE: 'Live' },
		{ SFC_MODE: '3' },
		{ SFC_WAREHOUSE_ID: '1' },
		{ SFC_RETURN_FROM_CHF: 'forty' },
		{ SFC_RETURN_FROM_CHF: '-1' },
		{ SFC_APP_KEY: '' }
	])('refuses %j', (patch) => {
		expect(sfcSettings({ ...env, ...patch })).toHaveProperty('problem');
	});
});
