import type { SfcMode } from '$lib/types/SfcShipment';
import { SFC_WAREHOUSE_ID } from './client';

/** An undeliverable parcel is sent back from this value of goods without VAT, in CHF */
const DEFAULT_RETURN_FROM_CHF = 40;

/** Reads the SFC_* settings. Anything unexpected is a problem: nothing is then sent. */
export function sfcSettings(env: {
	SFC_APP_KEY?: string;
	SFC_APP_TOKEN?: string;
	SFC_CUSTOMER_ID?: string;
	SFC_MODE?: string;
	SFC_RETURN_FROM_CHF?: string;
	SFC_WAREHOUSE_ID?: string;
}):
	| {
			mode: SfcMode;
			returnFromChf: number;
			credentials: { customerId: string; appToken: string; appKey: string };
	  }
	| { problem: string } {
	const customerId = env.SFC_CUSTOMER_ID?.trim();
	const appToken = env.SFC_APP_TOKEN?.trim();
	const appKey = env.SFC_APP_KEY?.trim();
	if (!customerId || !appToken || !appKey) {
		return { problem: 'SFC_CUSTOMER_ID, SFC_APP_TOKEN or SFC_APP_KEY is missing' };
	}
	const mode = env.SFC_MODE?.trim() || 'draft';
	if (mode !== 'draft' && mode !== 'live') {
		return { problem: 'SFC_MODE is neither "draft" nor "live"' };
	}
	const warehouse = env.SFC_WAREHOUSE_ID?.trim();
	if (warehouse && warehouse !== String(SFC_WAREHOUSE_ID)) {
		return { problem: `SFC_WAREHOUSE_ID is not ${SFC_WAREHOUSE_ID}` };
	}
	const returnFrom = env.SFC_RETURN_FROM_CHF?.trim();
	const returnFromChf = returnFrom ? Number(returnFrom) : DEFAULT_RETURN_FROM_CHF;
	if (!(returnFromChf >= 0)) {
		return { problem: 'SFC_RETURN_FROM_CHF is not an amount' };
	}
	return { mode, returnFromChf, credentials: { customerId, appToken, appKey } };
}
