import { describe, expect, it } from 'vitest';
import { cardSkus } from './cards';

describe('cards in each product', () => {
	it('has one SKU per design, SATTLEME01 to SATTLEME12, all in the full pack', () => {
		const all = Array.from({ length: 12 }, (_, i) => `SATTLEME${String(i + 1).padStart(2, '0')}`);
		expect(cardSkus('full-node')).toEqual(all);
		expect(cardSkus('sound-money')).toEqual(['SATTLEME01']);
		expect(cardSkus('magic-internet-money')).toEqual(['SATTLEME12']);
	});

	it('splits the other packs into their cards, without a card twice', () => {
		expect(cardSkus('proof-of-work')).toEqual(
			['01', '02', '03', '04', '05', '06', '08', '09'].map((n) => `SATTLEME${n}`)
		);
		expect(cardSkus('satoshi-kids')).toEqual(['07', '10', '11', '12'].map((n) => `SATTLEME${n}`));
	});

	it('knows nothing of another product', () => {
		expect(cardSkus('new-product')).toBeUndefined();
		expect(cardSkus('constructor')).toBeUndefined();
	});
});
