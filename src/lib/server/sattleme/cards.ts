/**
 * The cards in each product of the sattle.me shop, by product id: the single source for the
 * weight declared to EAS and for what the warehouse (SFC) picks.
 *
 * SFC stocks the twelve designs, under these SKUs. A pack is not a product there: it is sent as
 * one card of each of its designs.
 */
const SKU = {
	'sound-money': 'SATTLEME01',
	unconfirmed: 'SATTLEME02',
	seed: 'SATTLEME03',
	'tick-tock': 'SATTLEME04',
	'fiat-sunset': 'SATTLEME05',
	'bitcoin-fixes-this': 'SATTLEME06',
	zap: 'SATTLEME07',
	'stealth-mode': 'SATTLEME08',
	'digital-gold': 'SATTLEME09',
	'stack-sats': 'SATTLEME10',
	'wish-upon-a-sat': 'SATTLEME11',
	'magic-internet-money': 'SATTLEME12'
} as const;

const CARDS: ReadonlyMap<string, readonly string[]> = new Map<string, readonly string[]>([
	...Object.entries(SKU).map(([id, sku]): [string, readonly string[]] => [id, [sku]]),
	['full-node', Object.values(SKU)],
	[
		'proof-of-work',
		[
			SKU['sound-money'],
			SKU.unconfirmed,
			SKU.seed,
			SKU['tick-tock'],
			SKU['fiat-sunset'],
			SKU['bitcoin-fixes-this'],
			SKU['stealth-mode'],
			SKU['digital-gold']
		]
	],
	[
		'satoshi-kids',
		[SKU.zap, SKU['stack-sats'], SKU['wish-upon-a-sat'], SKU['magic-internet-money']]
	]
]);

/** The SFC SKUs of the cards in one unit of a product, undefined for a product not listed above */
export function cardSkus(productId: string): readonly string[] | undefined {
	return CARDS.get(productId);
}
