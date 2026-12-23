import { orderIndividualItemPrice, type Order } from '$lib/types/Order';
import type { Currency } from '$lib/types/Currency';
import type { EasDeclaration } from '$lib/types/EasDeclaration';
import type { SfcMode, SfcShipment } from '$lib/types/SfcShipment';
import { cardSkus } from '$lib/server/sattleme/cards';
import { hasB2bMark, IOSS_THRESHOLD_EUR, isEuCountry } from '$lib/server/eas/declaration';
import type { SfcOrderInput } from './client';
import { FIELD_LIMITS, isOutsideEuVat, REF_WORTH_BASIS, shippingLine } from './rules';

export type SfcDecision =
	| { kind: 'send'; order: SfcOrderInput; sent: NonNullable<SfcShipment['sent']> }
	/** Nothing is wrong, but it cannot leave yet */
	| { kind: 'waiting'; reason: string }
	/** Cannot be sent as is: a person must look at it */
	| { kind: 'needs_review'; reason: string };

export interface SfcShipmentContext {
	mode: SfcMode;
	/** The shop's IOSS number, if it has one */
	iossNumber: string | undefined;
	/** The order's EAS declaration in EAS's production environment */
	easDeclaration: Pick<EasDeclaration, 'status' | 'vatIncludedRate'> | null;
	/** Units of `to` for one `from` at be-BOP's rate, undefined if there is no rate */
	rate: (from: Currency, to: Currency) => number | undefined;
	/** An undeliverable parcel comes back from this value of goods without VAT, in CHF */
	returnFromChf: number;
	refWorthBasis?: 'unit' | 'line' | null;
}

const roundCents = (amount: number) => Math.round(Number((amount * 100).toPrecision(12))) / 100;

/** Without the characters people format phone numbers with, which count in SFC's 16 */
function compactPhone(phone: string | undefined): string {
	const trimmed = (phone ?? '').trim();
	return (trimmed.startsWith('+') ? trimmed.replace('(0)', '') : trimmed).replace(/[\s.()/-]/g, '');
}

/**
 * Decides whether a paid order can be sent to SFC now and, if so, builds SFC's order. Reasons
 * never quote the customer's data.
 */
export function buildSfcOrder(order: Order, ctx: SfcShipmentContext): SfcDecision {
	const review = (reason: string): SfcDecision => ({ kind: 'needs_review', reason });
	const address = order.shippingAddress;

	if (order.status !== 'paid') {
		return review('order is not paid');
	}
	if (!address?.country) {
		return review('no delivery address');
	}
	const { country } = address;
	const isEu = isEuCountry(country);

	const shippingMethodCode = shippingLine(country);
	if (!shippingMethodCode) {
		return review(`no shipping line for ${country}`);
	}
	if (isEu && (hasB2bMark(address) || hasB2bMark(order.billingAddress))) {
		return review('EU order from a business: IOSS does not apply');
	}
	if (isEu && isOutsideEuVat(country, address.zip ?? '')) {
		return review('delivery outside the EU VAT territory: IOSS does not apply');
	}

	//#region goods and their declared value
	const { currency } = order.currencySnapshot.main.totalPrice;
	if (currency === 'BTC' || currency === 'SAT') {
		return review(`order amounts are in ${currency}, not in a fiat currency`);
	}
	if (order.discount) {
		return review('order-level discount');
	}
	const items = order.items.filter((item) => item.product.shipping);
	if (!items.length) {
		return review('order has nothing to ship');
	}
	// When the shop pays the VAT itself, the price paid includes it: see EasDeclaration
	const vatDivisor = 1 + (ctx.easDeclaration?.vatIncludedRate ?? 0) / 100;
	const bySku = new Map<string, { quantity: number; value: number }>();
	let goodsValue = 0;
	for (const item of items) {
		const skus = cardSkus(item.product._id);
		if (!skus) {
			return review(`product "${item.product._id}" has no SFC SKU`);
		}
		if (item.booking || item.freeQuantity || (item.depositPercentage ?? 100) < 100) {
			return review('order contains a booking, free units or a deposit');
		}
		if (!Number.isInteger(item.quantity) || item.quantity < 1) {
			return review('order contains an item without a whole quantity');
		}
		const price = item.currencySnapshot.main.customPrice ?? item.currencySnapshot.main.price;
		if (price.currency !== currency) {
			return review('item prices are not in the order currency');
		}
		const paid = orderIndividualItemPrice(item, 'main');
		const unit = vatDivisor === 1 ? paid : roundCents(paid / vatDivisor);
		goodsValue += unit * item.quantity;
		for (const sku of skus) {
			const line = bySku.get(sku) ?? { quantity: 0, value: 0 };
			line.quantity += item.quantity;
			line.value += (unit / skus.length) * item.quantity;
			bySku.set(sku, line);
		}
	}
	const usdRate = ctx.rate(currency, 'USD');
	const eurRate = ctx.rate(currency, 'EUR');
	const chfRate = ctx.rate(currency, 'CHF');
	if (!usdRate || !eurRate || !chfRate) {
		return review(`no exchange rate from ${currency} to USD, EUR or CHF`);
	}
	if (isEu && goodsValue * eurRate > IOSS_THRESHOLD_EUR) {
		return review(`goods above ${IOSS_THRESHOLD_EUR} EUR: IOSS does not apply`);
	}
	const basis = ctx.refWorthBasis === undefined ? REF_WORTH_BASIS : ctx.refWorthBasis;
	if (!basis && ctx.mode === 'live' && [...bySku.values()].some((line) => line.quantity > 1)) {
		return review(
			'several of the same card, and whether SFC wants the value of one or of all is not known yet'
		);
	}
	const lines = [...bySku]
		.sort(([a], [b]) => a.localeCompare(b))
		.map(([sku, { quantity, value }]) => ({
			sku,
			quantity,
			refWorth: roundCents((basis === 'line' ? value : value / quantity) * usdRate)
		}));
	if (lines.some((line) => !(line.refWorth > 0))) {
		return review('a card without a price: it cannot be declared at customs');
	}
	//#endregion

	//#region recipient
	const [address1 = '', ...otherLines] = (address.address ?? '')
		.split(/\r?\n/)
		.map((line) => line.trim())
		.filter(Boolean);
	const fields = {
		referenceNo: String(order.number),
		consigneeFirstName: (address.firstName ?? '').trim(),
		consigneeLastName: (address.lastName ?? '').trim(),
		consigneeCompany: (address.companyName ?? '').trim(),
		consigneeCountry: country,
		shippingMethodCode,
		consigneeZip: (address.zip ?? '').trim(),
		consigneeCity: (address.city ?? '').trim(),
		consigneeState: (address.state ?? '').trim(),
		consigneeAddress1: address1,
		consigneeAddress2: otherLines.join(', '),
		consigneePhone: compactPhone(address.phone),
		consigneeEmail: (order.notifications?.paymentStatus?.email || order.user?.email || '').trim(),
		taxesNumber: (address.vatNumber ?? '').trim(),
		iossNo: isEu ? (ctx.iossNumber ?? '').trim() : ''
	} satisfies Record<keyof typeof FIELD_LIMITS, string>;

	const required = [
		'consigneeFirstName',
		'consigneeLastName',
		'consigneeZip',
		'consigneeCity',
		'consigneeAddress1'
	] as const;
	const missing = required.filter((field) => !fields[field]);
	if (missing.length) {
		return review(`missing: ${missing.join(', ')}`);
	}
	const tooLong = (Object.keys(FIELD_LIMITS) as Array<keyof typeof FIELD_LIMITS>).filter(
		(field) => [...fields[field]].length > FIELD_LIMITS[field]
	);
	if (tooLong.length) {
		return review(
			`too long for SFC: ${tooLong.map((f) => `${f} (max ${FIELD_LIMITS[f]})`).join(', ')}`
		);
	}
	//#endregion

	if (isEu) {
		if (ctx.easDeclaration?.status === 'skipped') {
			return review('its EAS production declaration was skipped: not an IOSS sale');
		}
		if (!fields.iossNo) {
			return { kind: 'waiting', reason: 'the IOSS number is not configured (SFC_IOSS_NUMBER)' };
		}
		if (!/^IM\d{10}$/.test(fields.iossNo)) {
			return {
				kind: 'waiting',
				reason: 'SFC_IOSS_NUMBER is not an IOSS number (IM and 10 digits)'
			};
		}
		if (ctx.easDeclaration?.status !== 'successful') {
			return {
				kind: 'waiting',
				reason: ctx.easDeclaration
					? `its EAS production declaration is "${ctx.easDeclaration.status}", not "successful"`
					: 'it has no EAS production declaration'
			};
		}
	}

	const returnable = goodsValue * chfRate >= ctx.returnFromChf;
	return {
		kind: 'send',
		order: {
			...fields,
			consigneeCompany: fields.consigneeCompany || undefined,
			consigneeState: fields.consigneeState || undefined,
			consigneeAddress2: fields.consigneeAddress2 || undefined,
			consigneePhone: fields.consigneePhone || undefined,
			consigneeEmail: fields.consigneeEmail || undefined,
			taxesNumber: fields.taxesNumber || undefined,
			iossNo: fields.iossNo || undefined,
			returnable,
			lines
		},
		sent: {
			mode: ctx.mode,
			country,
			shippingMethodCode,
			lines,
			goodsValue: { amount: roundCents(goodsValue), currency },
			usdRate,
			returnable
		}
	};
}
