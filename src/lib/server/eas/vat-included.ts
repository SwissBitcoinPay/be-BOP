/**
 * Takes the VAT out of prices that include it, to the cent. No import, so that
 * scripts/eas-vat-included.mjs shows exactly what the worker will declare.
 *
 * Each part's VAT is the rest of its price, so that the parts add up to the total paid. It must
 * also be the VAT of the price without it, rounded to the cent: otherwise it is a problem, never
 * a silent correction.
 */
export function splitVatIncluded(
	paidParts: number[],
	totalPaid: number,
	rate: number,
	scale: number
): { parts: Array<{ htMinor: number; vatMinor: number }> } | { problem: string } {
	const epsilon = 1e-6;
	const parts: Array<{ htMinor: number; vatMinor: number }> = [];
	let sumMinor = 0;
	for (const paid of paidParts) {
		const paidMinor = Math.round(paid * scale);
		if (Math.abs(paid * scale - paidMinor) > epsilon) {
			return { problem: 'a price paid is not a whole number of cents' };
		}
		const htMinor = Math.round(paidMinor / (1 + rate / 100));
		const vatMinor = paidMinor - htMinor;
		if (Math.abs((htMinor * rate) / 100 - vatMinor) > 0.5 + epsilon) {
			return { problem: 'the VAT included in a price does not round to the cent' };
		}
		parts.push({ htMinor, vatMinor });
		sumMinor += paidMinor;
	}
	if (sumMinor !== Math.round(totalPaid * scale)) {
		return { problem: 'items and delivery do not add up exactly to the total paid' };
	}
	return { parts };
}
