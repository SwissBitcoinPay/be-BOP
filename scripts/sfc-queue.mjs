/**
 * The queue of shipments to the SFC warehouse. Dry run by default: every command shows what it
 * would do and writes nothing, until run again with --write.
 *
 *   MONGODB_URL=… MONGODB_DB=… node scripts/sfc-queue.mjs <command> [--write]
 *
 *   list                              the shipments and why they wait or stopped
 *   backfill [--since 2026-01-01]     queues the paid orders that are not queued yet
 *   skip --order 2 --reason "…"       an order that must never ship (queued as such if need be)
 *   retry --order 3                   puts back a shipment that needs review or failed
 *
 * The queued orders are sent by the be-BOP worker, only if SFC_ENABLED=true.
 */
import mongodb from 'mongodb';
import { pathToFileURL } from 'node:url';

const COLLECTION = 'sfcShipments';

/**
 * @param {any} order
 * @param {Date} now
 * @param {Record<string, unknown>} patch
 */
function newShipment(order, now, patch) {
	return {
		_id: new mongodb.ObjectId(),
		externalOrderId: String(order.number),
		orderId: order._id,
		source: 'backfill',
		attempts: 0,
		createdAt: now,
		updatedAt: now,
		...patch
	};
}

/**
 * @param {import('mongodb').Db} db
 * @param {{ write: boolean, since?: Date }} opts
 * @returns {Promise<{ toQueue: Array<{ number: number, country: string }>, alreadyQueued: number }>}
 */
export async function backfill(db, opts) {
	const orders = await db
		.collection('orders')
		.find(
			{
				status: 'paid',
				'shippingAddress.country': { $exists: true },
				'items.product.shipping': true,
				...(opts.since && { createdAt: { $gte: opts.since } })
			},
			{ projection: { _id: 1, number: 1, 'shippingAddress.country': 1 } }
		)
		.sort({ number: 1 })
		.toArray();
	const shipments = db.collection(COLLECTION);
	const queued = new Set(
		(await shipments.find({}, { projection: { externalOrderId: 1 } }).toArray()).map(
			(s) => s.externalOrderId
		)
	);
	const toQueue = orders.filter((order) => !queued.has(String(order.number)));
	if (opts.write) {
		const now = new Date();
		for (const order of toQueue) {
			const shipment = newShipment(order, now, { status: 'pending', nextAttemptAt: now });
			await shipments.updateOne(
				{ externalOrderId: shipment.externalOrderId },
				{ $setOnInsert: shipment },
				{ upsert: true }
			);
		}
	}
	return {
		toQueue: toQueue.map((o) => ({ number: o.number, country: o.shippingAddress.country })),
		alreadyQueued: orders.length - toQueue.length
	};
}

/** SFC does not have the order, or not yet: nothing to undo there */
const NOT_SENT = ['pending', 'waiting', 'needs_review', 'failed'];

/**
 * @param {import('mongodb').Db} db
 * @param {{ order: number, reason: string, write: boolean }} opts
 */
export async function skip(db, opts) {
	const order = await db
		.collection('orders')
		.findOne({ number: opts.order }, { projection: { _id: 1, number: 1 } });
	if (!order) {
		throw new Error(`no order #${opts.order}`);
	}
	const shipments = db.collection(COLLECTION);
	const current = await shipments.findOne({ externalOrderId: String(opts.order) });
	if (current && (!NOT_SENT.includes(current.status) || current.ordersCode || current.sent)) {
		throw new Error(
			`order #${opts.order} is "${current.status}" and SFC may have it: nothing changed`
		);
	}
	if (opts.write) {
		const now = new Date();
		if (current) {
			const res = await shipments.updateOne(
				{ _id: current._id, status: current.status, sent: { $exists: false } },
				{
					$set: { status: 'skipped', reason: opts.reason, updatedAt: now },
					$unset: { nextAttemptAt: 1 }
				}
			);
			if (!res.modifiedCount) {
				throw new Error('the shipment changed meanwhile: nothing changed, run it again');
			}
		} else {
			await shipments.insertOne(
				newShipment(order, now, { status: 'skipped', reason: opts.reason })
			);
		}
	}
	return { before: current?.status ?? 'not queued' };
}

/**
 * The worker looks for the order at SFC before sending it again, so this cannot ship it twice.
 *
 * @param {import('mongodb').Db} db
 * @param {{ order: number, write: boolean }} opts
 */
export async function retry(db, opts) {
	const shipments = db.collection(COLLECTION);
	const current = await shipments.findOne({ externalOrderId: String(opts.order) });
	if (!current) {
		throw new Error(`order #${opts.order} is not queued`);
	}
	if (!['needs_review', 'failed'].includes(current.status) || current.ordersCode) {
		throw new Error(
			`order #${opts.order} is "${current.status}"` +
				`${current.ordersCode ? ` as ${current.ordersCode} at SFC` : ''}: nothing changed`
		);
	}
	if (opts.write) {
		const now = new Date();
		const res = await shipments.updateOne(
			{ _id: current._id, status: current.status },
			{
				// Something was sent: its outcome must be cleared up first
				$set: {
					status: current.sent ? 'unclear' : 'pending',
					attempts: 0,
					nextAttemptAt: now,
					updatedAt: now
				},
				$unset: { reason: 1, alerts: 1, notFound: 1 }
			}
		);
		if (!res.modifiedCount) {
			throw new Error('the shipment changed meanwhile: nothing changed, run it again');
		}
	}
	return { before: current.status, reason: current.reason };
}

/** @param {import('mongodb').Db} db */
export async function list(db) {
	return db
		.collection(COLLECTION)
		.find({}, { projection: { _id: 0, orderId: 0 } })
		.sort({ createdAt: 1 })
		.toArray();
}

/** @param {string[]} argv */
function parseArgs([command, ...argv]) {
	/** @type {{ command: string, write: boolean, order: number, reason: string, since?: Date }} */
	const args = { command, write: false, order: NaN, reason: '' };
	for (let i = 0; i < argv.length; i++) {
		if (argv[i] === '--write') {
			args.write = true;
		} else if (argv[i] === '--order') {
			args.order = Number(argv[++i]);
		} else if (argv[i] === '--reason') {
			args.reason = (argv[++i] ?? '').trim();
		} else if (argv[i] === '--since') {
			args.since = new Date(argv[++i]);
		} else {
			throw new Error(`Unknown argument: ${argv[i]}`);
		}
	}
	if (!['list', 'backfill', 'skip', 'retry'].includes(command)) {
		throw new Error('The command must be list, backfill, skip or retry');
	}
	if (['skip', 'retry'].includes(command) && !Number.isInteger(args.order)) {
		throw new Error('--order must be an order number');
	}
	if (command === 'skip' && !args.reason) {
		throw new Error('--reason is required');
	}
	if (args.since && isNaN(args.since.getTime())) {
		throw new Error('--since must be a date, e.g. 2026-01-01');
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
		const db = client.db(MONGODB_DB);
		const done = args.write ? 'Done' : 'Dry run, nothing written';
		if (args.command === 'list') {
			for (const s of await list(db)) {
				console.log(
					[`#${s.externalOrderId}`, s.status, s.ordersCode, s.trackingNumber, s.reason]
						.filter(Boolean)
						.join('  ')
				);
			}
		} else if (args.command === 'backfill') {
			const { toQueue, alreadyQueued } = await backfill(db, args);
			console.log(`${done}: ${toQueue.length} order(s) to queue, ${alreadyQueued} already queued.`);
			for (const order of toQueue) {
				console.log(`  #${order.number}  ${order.country}`);
			}
		} else if (args.command === 'skip') {
			const { before } = await skip(db, args);
			console.log(`${done}: #${args.order} ${before} -> skipped (${args.reason})`);
		} else {
			const { before, reason } = await retry(db, args);
			console.log(`${done}: #${args.order} ${before} (${reason}) -> sent again`);
		}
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
