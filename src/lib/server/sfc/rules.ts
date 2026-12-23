import type { CountryAlpha2 } from '$lib/types/Country';
import { isEuCountry } from '$lib/server/eas/declaration';

/**
 * SFC's shipping line (`shippingMethodCode`) for each destination: the only place to change one.
 * A country that is not listed, or without a line, needs review.
 */
const SHIPPING_LINES: { EU: string } & Partial<Record<CountryAlpha2, string | null>> = {
	/** The 27 member states */
	EU: 'STEXPTHPH',
	CH: 'STEXPTHPH',
	CA: 'STEXPTHPH',
	/** STEXPTHPH requires a VOEC number there, which the shop does not have */
	NO: 'EUBDG',
	JP: 'STEC',
	AU: 'EUB2',
	KR: 'EUB2',
	/** To be confirmed by SFC */
	US: null
};

/**
 * Places with an EU member state's country code that are outside the EU's VAT territory: IOSS does
 * not apply there, and SFC gives no price for the EU line. By start of the postal code.
 */
const OUTSIDE_EU_VAT: Partial<Record<CountryAlpha2, string[]>> = {
	/** Canary Islands, Ceuta, Melilla */
	ES: ['35', '38', '51', '52'],
	/** Overseas departments */
	FR: ['97'],
	/** Büsingen, Heligoland */
	DE: ['78266', '27498'],
	/** Livigno, Campione d'Italia */
	IT: ['23041', '22061'],
	/** Åland */
	FI: ['22'],
	/** Mount Athos */
	GR: ['63086']
};

export function isOutsideEuVat(country: CountryAlpha2, zip: string): boolean {
	const digits = zip.replace(/^[A-Z]{1,2}-/i, '').replace(/\s/g, '');
	return !!OUTSIDE_EU_VAT[country]?.some((start) => digits.startsWith(start));
}

export function shippingLine(country: CountryAlpha2): string | undefined {
	return (isEuCountry(country) ? SHIPPING_LINES.EU : SHIPPING_LINES[country]) ?? undefined;
}

/**
 * SFC's documentation does not say whether `refWorth` is the value of one piece or of the whole
 * line. To be set once read back from a draft of two cards ("unit" or "line"). Until then, a
 * live order with several of the same card needs review: its customs value could be wrong.
 */
export const REF_WORTH_BASIS: 'unit' | 'line' | null = null;

/** SFC's limits. A longer value needs review, it is never cut. */
export const FIELD_LIMITS = {
	referenceNo: 32,
	consigneeFirstName: 32,
	consigneeLastName: 32,
	consigneeCompany: 128,
	consigneeCountry: 128,
	shippingMethodCode: 16,
	consigneeZip: 16,
	consigneeCity: 64,
	consigneeState: 64,
	consigneeAddress1: 128,
	consigneeAddress2: 128,
	consigneePhone: 16,
	consigneeEmail: 64,
	taxesNumber: 50,
	iossNo: 100
} as const;
