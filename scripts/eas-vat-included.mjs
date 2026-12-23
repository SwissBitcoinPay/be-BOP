/**
 * One-off: declares to EAS a paid EU order that was charged no VAT and whose VAT the shop pays
 * itself. The price paid is declared as including the VAT of the delivery country.
 *
 * It only queues the declaration (or puts back one that needs review), with that rate written on
 * it; the be-BOP worker sends it like any other, if EAS_ENABLED=true and EAS_ENVIRONMENT is that
 * environment. The order itself is never modified. A declaration already sent is refused.
 *
 * Dry run by default: prints the amounts that would be declared and writes nothing.
 *
 *   MONGODB_URL=… MONGODB_DB=… node scripts/eas-vat-included.mjs --order 1
 *       [--environment production|test] [--write]
 */
import mongodb from 'mongodb';
import { pathToFileURL } from 'node:url';
import { splitVatIncluded } from '../src/lib/server/eas/vat-included.ts';
import { EU_STANDARD_VAT_RATES } from './sattleme-vat-delivery.mjs';

/** Never sent, or stopped before anything was sent: the only ones that can be queued again */
const NOT_SENT = ['pending', 'needs_review'];

/**
 * @param {import('mongodb').Db} db
 * @param {{ order: number, environment: 'test' | 'production', write: boolean }} opts
 */
export async function declareVatIncluded(db, opts) {
	const order = await db.collection('orders').findOne({ number: opts.order });
	if (!order) {
		throw new Error(`no order #${opts.order}`);
	}
	if (order.status !== 'paid') {
		throw new Error(`order #${opts.order} is not paid`);
	}
	const country = order.shippingAddress?.country;
	const rate = EU_STANDARD_VAT_RATES[country];
	if (!rate) {
		throw new Error(`order #${opts.order} is not delivered to the EU`);
	}
	const main = order.currencySnapshot.main;
	if (
		(order.vat ?? []).some((vat) => vat.rate > 0) ||
		(main.vat ?? []).some((vat) => vat.amount > 0)
	) {
		throw new Error(`order #${opts.order} was charged VAT: it is declared as any other`);
	}

	const units = order.items.flatMap((item) => {
		const snapshot = item.currencySnapshot.main;
		// As orderIndividualItemPrice in src/lib/types/Order.ts
		const price =
			(snapshot.customPrice?.amount ?? snapshot.price.amount) *
			(item.discountPercentage ? (100 - item.discountPercentage) / 100 : 1);
		return Array.from({ length: item.quantity }, () => ({ product: item.product._id, price }));
	});
	const delivery = main.shippingPrice?.amount ?? 0;
	const split = splitVatIncluded(
		[...units.map((unit) => unit.price), delivery],
		main.totalPrice.amount,
		rate,
		100
	);
	if ('problem' in split) {
		throw new Error(split.problem);
	}
	const lines = split.parts.map((part, i) => ({
		what: units[i]?.product ?? 'delivery',
		paid: units[i]?.price ?? delivery,
		withoutVat: part.htMinor / 100,
		vat: part.vatMinor / 100
	}));

	const declarations = db.collection('easDeclarations');
	const key = { environment: opts.environment, externalOrderId: String(order.number) };
	const current = await declarations.findOne(key);
	if (current && (!NOT_SENT.includes(current.status) || current.jobId || current.request)) {
		throw new Error(
			`the ${opts.environment} declaration of order #${opts.order} is "${current.status}" and may ` +
				`have been sent: nothing changed`
		);
	}

	if (opts.write) {
		const now = new Date();
		const set = {
			status: 'pending',
			vatIncludedRate: rate,
			attempts: 0,
			nextAttemptAt: now,
			updatedAt: now
		};
		if (current) {
			const res = await declarations.updateOne(
				{ _id: current._id, status: current.status, request: { $exists: false } },
				{ $set: set, $unset: { reason: 1, completedAt: 1, alertedAt: 1 } }
			);
			if (!res.modifiedCount) {
				throw new Error('the declaration changed meanwhile: nothing changed, run it again');
			}
		} else {
			await declarations.insertOne({
				_id: new mongodb.ObjectId(),
				...key,
				orderId: order._id,
				source: 'backfill',
				createdAt: now,
				...set
			});
		}
	}

	return {
		country,
		rate,
		currency: main.totalPrice.currency,
		total: main.totalPrice.amount,
		lines,
		vat: split.parts.reduce((sum, part) => sum + part.vatMinor, 0) / 100,
		before: current?.status ?? 'not queued'
	};
}

function parseArgs(argv) {
	const args = { order: NaN, environment: 'production', write: false };
	for (let i = 0; i < argv.length; i++) {
		if (argv[i] === '--write') {
			args.write = true;
		} else if (argv[i] === '--order') {
			args.order = Number(argv[++i]);
		} else if (argv[i] === '--environment') {
			args.environment = argv[++i];
		} else {
			throw new Error(`Unknown argument: ${argv[i]}`);
		}
	}
	if (!Number.isInteger(args.order)) {
		throw new Error('--order must be an order number');
	}
	if (args.environment !== 'production' && args.environment !== 'test') {
		throw new Error('--environment must be production or test');
	}
	return args;
}

async function main() {
	const args = parseArgs(process.argv.slice(2));
	const { MONGODB_URL, MONGODB_DB } = process.env;
	if (!MONGODB_URL || !MONGODB_DB) {
		throw new Error('MONGODB_URL and MONGODB_DB must be set');
	}
	const client = new mongodb.MongoClient(MONGODB_URL);
	await client.connect();
	try {
		const result = await declareVatIncluded(client.db(MONGODB_DB), args);
		console.log(
			`Order #${args.order}, EAS ${args.environment} (now: ${result.before}): ` +
				`${result.total} ${result.currency} paid, VAT ${result.rate} % included = ${result.vat}`
		);
		for (const line of result.lines) {
			console.log(`  ${line.what}: ${line.paid} = ${line.withoutVat} + VAT ${line.vat.toFixed(2)}`);
		}
		console.log(
			args.write
				? 'Queued.'
				: 'Nothing written (dry run). Run again with --write to queue the declaration.'
		);
	} finally {
		await client.close();
	}
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
	main().catch((err) => {
		console.error(err.message);
		process.exit(1);
	});
}
