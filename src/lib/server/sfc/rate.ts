import type { Currency } from '$lib/types/Currency';
import { runtimeConfig } from '$lib/server/runtime-config';

/** Units of `to` for one `from`, undefined when be-BOP has no rate for one of them */
export function exchangeRateBetween(from: Currency, to: Currency): number | undefined {
	if (from === to) {
		return 1;
	}
	// Units of each currency for one bitcoin
	const perBtc = (currency: Currency) =>
		currency === 'BTC' ? 1 : runtimeConfig.exchangeRate[currency];
	const fromRate = perBtc(from);
	const toRate = perBtc(to);
	return fromRate && toRate ? toRate / fromRate : undefined;
}
