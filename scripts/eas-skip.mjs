/**
 * Marks as "skipped" the EAS declaration of an order that must never be declared, such as the
 * shop owner's own test order. Only a declaration that was never sent can be skipped.
 *
 * Dry run by default: prints what it would change and writes nothing.
 *
 *   MONGODB_URL=… MONGODB_DB=… node scripts/eas-skip.mjs --order 2 --environment production
 *       --reason "test order of the shop owner" [--write]
 */
import mongodb from 'mongodb';
import { pathToFileURL } from 'node:url';

/**
 * @param {import('mongodb').Db} db
 * @param {{ order: number, environment: 'test' | 'production', reason: string, write: boolean }} opts
 * @returns {Promise<{ before: string }>}
 */
export async function skipDeclaration(db, opts) {
	const declarations = db.collection('easDeclarations');
	const current = await declarations.findOne({
		environment: opts.environment,
		externalOrderId: String(opts.order)
	});
	if (!current) {
		throw new Error(`no ${opts.environment} declaration for order #${opts.order}`);
	}
	if (!['pending', 'needs_review'].includes(current.status) || current.jobId || current.request) {
		throw new Error(
			`the ${opts.environment} declaration of order #${opts.order} is "${current.status}" and may ` +
				`have been sent: nothing changed`
		);
	}
	if (opts.write) {
		const now = new Date();
		const res = await declarations.updateOne(
			{ _id: current._id, status: current.status, request: { $exists: false } },
			{ $set: { status: 'skipped', reason: opts.reason, completedAt: now, updatedAt: now } }
		);
		if (!res.modifiedCount) {
			throw new Error('the declaration changed meanwhile: nothing changed, run it again');
		}
	}
	return { before: current.status };
}

function parseArgs(argv) {
	const args = { order: NaN, environment: undefined, reason: '', write: false };
	for (let i = 0; i < argv.length; i++) {
		if (argv[i] === '--write') {
			args.write = true;
		} else if (argv[i] === '--order') {
			args.order = Number(argv[++i]);
		} else if (argv[i] === '--environment') {
			args.environment = argv[++i];
		} else if (argv[i] === '--reason') {
			args.reason = (argv[++i] ?? '').trim();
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
	if (!args.reason) {
		throw new Error('--reason is required');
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
		const { before } = await skipDeclaration(client.db(MONGODB_DB), args);
		console.log(
			`${args.write ? 'Changed' : 'Would change (dry run)'}: order #${args.order}, EAS ` +
				`${args.environment}: ${before} -> skipped (${args.reason})`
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
