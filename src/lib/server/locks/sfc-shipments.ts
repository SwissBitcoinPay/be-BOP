import { setTimeout } from 'node:timers/promises';
import { building } from '$app/environment';
import { Lock } from '../lock';
import { processClosed } from '../process';
import {
	SFC_APP_KEY,
	SFC_APP_TOKEN,
	SFC_CUSTOMER_ID,
	SFC_ENABLED,
	SFC_IOSS_NUMBER,
	SFC_MODE,
	SFC_RETURN_FROM_CHF,
	SFC_WAREHOUSE_ID
} from '$lib/server/env-config';
import { createSfcClient, type SfcClient } from '../sfc/client';
import { sfcSettings } from '../sfc/settings';
import { processDueSfcShipments } from '../sfc/queue';
import { exchangeRateBetween } from '../sfc/rate';

const lock = new Lock('sfc-shipments');

async function sfcShipmentsLoop() {
	let client: SfcClient | null = null;
	let warned = false;

	while (!processClosed) {
		await setTimeout(30_000);

		if (SFC_ENABLED !== 'true' || !lock.ownsLock) {
			continue;
		}

		const settings = sfcSettings({
			SFC_APP_KEY,
			SFC_APP_TOKEN,
			SFC_CUSTOMER_ID,
			SFC_MODE,
			SFC_RETURN_FROM_CHF,
			SFC_WAREHOUSE_ID
		});
		if ('problem' in settings) {
			if (!warned) {
				console.error(`[sfc] SFC_ENABLED is true but ${settings.problem}: nothing is sent`);
				warned = true;
			}
			continue;
		}

		client ??= createSfcClient(settings.credentials);

		try {
			await processDueSfcShipments({
				client,
				context: () => ({
					mode: settings.mode,
					returnFromChf: settings.returnFromChf,
					iossNumber: SFC_IOSS_NUMBER?.trim() || undefined,
					rate: exchangeRateBetween
				})
			});
		} catch (err) {
			console.error('[sfc] worker error:', (err as Error).message);
		}
	}
}

if (!building) {
	sfcShipmentsLoop().catch((err) => console.error('[sfc] worker stopped:', err));
}
