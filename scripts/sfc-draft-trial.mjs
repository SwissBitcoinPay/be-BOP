/**
 * Proves on the real SFC account, which has no sandbox, what its documentation leaves open:
 *   - whether `refWorth` is the value of one piece or of the line;
 *   - that an order is found by its reference while it is a draft;
 *   - that each field comes back as it was sent.
 *
 * Creates ONE draft of two cards to a made-up Swiss address, under a TEST- reference, reads it
 * back, then deletes it, whatever happened in between. It never creates anything but a draft.
 *
 * Without --create it only prints what it would send.
 *
 *   SFC_CUSTOMER_ID=… SFC_APP_TOKEN=… SFC_APP_KEY=… node scripts/sfc-draft-trial.mjs [--create]
 */
import { createSfcClient, SFC_WAREHOUSE_ID } from '../src/lib/server/sfc/client.ts';

const order = {
	referenceNo: `TEST-${new Date().toISOString().replace(/\D/g, '').slice(0, 14)}`,
	consigneeFirstName: 'Test',
	consigneeLastName: 'Do Not Ship',
	consigneeCountry: 'CH',
	shippingMethodCode: 'STEXPTHPH',
	consigneeZip: '8000',
	consigneeCity: 'Zürich',
	consigneeAddress1: 'Teststrasse 1',
	consigneeAddress2: 'Do not ship',
	returnable: false,
	lines: [{ sku: 'SATTLEME01', quantity: 2, refWorth: 1.23 }]
};

async function main() {
	const args = process.argv.slice(2);
	if (args.some((arg) => arg !== '--create')) {
		throw new Error('Usage: node scripts/sfc-draft-trial.mjs [--create]');
	}
	console.log('Draft (orderStatu 1), warehouse', SFC_WAREHOUSE_ID, JSON.stringify(order, null, 2));
	if (!args.includes('--create')) {
		console.log('Nothing sent. Run again with --create to create this draft, then delete it.');
		return;
	}
	const { SFC_CUSTOMER_ID, SFC_APP_TOKEN, SFC_APP_KEY } = process.env;
	if (!SFC_CUSTOMER_ID || !SFC_APP_TOKEN || !SFC_APP_KEY) {
		throw new Error('SFC_CUSTOMER_ID, SFC_APP_TOKEN and SFC_APP_KEY must be set');
	}
	const client = createSfcClient({
		customerId: SFC_CUSTOMER_ID,
		appToken: SFC_APP_TOKEN,
		appKey: SFC_APP_KEY
	});

	let ordersCode;
	try {
		const created = await client.createOrder(order, { live: false });
		ordersCode = created.ordersCode;
		console.log(`Created: ${ordersCode}`, created.warning ?? '');

		const read = await client.getOrder(ordersCode);
		console.log('Read back:', JSON.stringify(read, null, 2));
		const checks = {
			'is a draft': read.ordersStatus === 1,
			reference: read.referenceNo === order.referenceNo,
			warehouse: read.warehouseId === SFC_WAREHOUSE_ID,
			'shipping line': read.shippingMethod === order.shippingMethodCode,
			'one line of 2 cards': read.products.length === 1 && read.products[0].quantity === 2
		};
		for (const [what, ok] of Object.entries(checks)) {
			console.log(`  ${ok ? 'OK ' : 'NOT'} ${what}`);
		}
		const value = read.parcelDeclaredValue;
		console.log(
			value === 2.46
				? 'refWorth is the value of ONE PIECE'
				: value === 1.23
				? 'refWorth is the value of the WHOLE LINE'
				: `refWorth: not settled, parcelDeclaredValue is ${value}`
		);
		const found = await client.findOrders(order.referenceNo).catch((err) => err);
		console.log(
			Array.isArray(found)
				? `Search by reference: ${found.map((o) => o.ordersCode).join(', ') || 'NOT FOUND'}`
				: `Search by reference: ${found.message}`
		);
	} finally {
		if (!ordersCode) {
			// Without a clear answer, the draft may exist all the same
			const found = await client.findOrders(order.referenceNo).catch(() => null);
			ordersCode = found?.[0]?.ordersCode;
			if (!ordersCode) {
				console.log(`Check in the SFC portal that there is no ${order.referenceNo}.`);
			}
		}
		if (ordersCode) {
			await client.deleteDraft(ordersCode);
			const after = await client.getOrder(ordersCode).catch((err) => err);
			console.log(
				`Deleted: ${ordersCode}, now`,
				after instanceof Error ? after.message : `status ${after.ordersStatus}`
			);
		}
	}
}

main().catch((err) => {
	console.error(err.message, err.sfcMessage ?? '');
	process.exit(1);
});
