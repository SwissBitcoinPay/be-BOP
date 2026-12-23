import { describe, expect, it, vi } from 'vitest';
import { createSfcClient, SFC_URL, sfcDate, SfcRefusedError, SfcUnclearError } from './client';
import type { SfcOrderInput } from './client';
import { child, childText, parseXml } from './xml';

const ORDER: SfcOrderInput = {
	referenceNo: '1042',
	consigneeFirstName: 'Ada & <Co>',
	consigneeLastName: 'Müller',
	consigneeCountry: 'DE',
	shippingMethodCode: 'STEXPTHPH',
	consigneeZip: '10115',
	consigneeCity: 'Berlin',
	consigneeAddress1: '12 Hauptstraße',
	returnable: false,
	iossNo: 'IM0000000000',
	lines: [
		{ sku: 'SATTLEME01', quantity: 2, refWorth: 5.8 },
		{ sku: 'SATTLEME07', quantity: 1, refWorth: 5.77 }
	]
};

function envelope(operation: string, content: string) {
	return (
		'<?xml version="1.0" encoding="UTF-8"?>\n<SOAP-ENV:Envelope xmlns:SOAP-ENV="http://schemas.xmlsoap.org/soap/envelope/" ' +
		`xmlns:ns1="http://www.chinafulfill.com/CffSvc/"><SOAP-ENV:Body><ns1:${operation}Response>${content}` +
		`<time>2026-12-24 05:22:29</time></ns1:${operation}Response></SOAP-ENV:Body></SOAP-ENV:Envelope>\n`
	);
}

function setup(...answers: Array<string | Error | { status: number; text: string }>) {
	const doFetch = vi.fn(async (_url: string, _init: RequestInit) => {
		const answer = answers.shift();
		if (answer instanceof Error) {
			throw answer;
		}
		return typeof answer === 'object'
			? new Response(answer.text, { status: answer.status })
			: new Response(answer);
	});
	const client = createSfcClient({
		customerId: 'Y1',
		appToken: 'token&',
		appKey: 'key',
		fetch: doFetch as unknown as typeof fetch
	});
	/** The content of the operation of a request */
	const sent = (i = 0) => {
		const operation = child(parseXml(String(doFetch.mock.calls[i][1].body)), 'Body')?.children[0];
		if (!operation) {
			throw new Error('nothing sent');
		}
		return operation;
	};
	return { client, doFetch, sent };
}

const CREATED = envelope(
	'createOrder',
	'<ask>Success</ask><message>ok</message><orderCode>WW123</orderCode>'
);
const orderXml = (patch: Record<string, string> = {}) =>
	Object.entries({
		ordersCode: 'WW123',
		referenceNo: '1042',
		warehouseId: '18',
		ordersStatus: '1',
		parcelDeclaredValue: '11.60',
		shipDate: '0000-00-00 00:00:00',
		trackingNumber: '',
		...patch
	})
		.map(([k, v]) => `<${k}>${v}</${k}>`)
		.join('');

describe('SFC client', () => {
	it('only talks to the HTTPS address and never follows a redirect', async () => {
		const { client, doFetch, sent } = setup(CREATED);
		await client.createOrder(ORDER, { live: false });
		expect(SFC_URL).toMatch(/^https:\/\//);
		expect(doFetch.mock.calls[0][0]).toBe(SFC_URL);
		expect(doFetch.mock.calls[0][1].redirect).toBe('error');
		expect(childText(child(sent(), 'HeaderRequest'), 'appToken')).toBe('token&');
	});

	it.each([
		[false, '1'],
		[true, '3'],
		// Whatever is not exactly true is a draft
		['live' as unknown as boolean, '1'],
		[undefined as unknown as boolean, '1']
	])('creates an order with live = %s in status %s', async (live, status) => {
		const { client, sent } = setup(CREATED);
		expect(await client.createOrder(ORDER, { live })).toEqual({ ordersCode: 'WW123' });
		expect(sent().name).toBe('createOrder');
		const info = child(sent(), 'orderInfo');
		expect(childText(info, 'orderStatu')).toBe(status);
	});

	it('sends every field, escaped, and leaves out the empty ones', async () => {
		const { client, sent } = setup(CREATED);
		await client.createOrder(ORDER, { live: false });
		const info = child(sent(), 'orderInfo');
		expect(Object.fromEntries((info?.children ?? []).map((c) => [c.name, c.text]))).toEqual({
			referenceNo: '1042',
			warehouseId: '18',
			consigneeFirstName: 'Ada & <Co>',
			consigneeLastName: 'Müller',
			consigneeCountry: 'DE',
			shippingMethodCode: 'STEXPTHPH',
			consigneeZip: '10115',
			consigneeCity: 'Berlin',
			consigneeAddress1: '12 Hauptstraße',
			orderDetail: '',
			orderStatu: '1',
			returnable: '0',
			iossNo: 'IM0000000000'
		});
		expect(
			info?.children
				.filter((c) => c.name === 'orderDetail')
				.map((line) => line.children.map((c) => c.text))
		).toEqual([
			['SATTLEME01', '2', '5.80'],
			['SATTLEME07', '1', '5.77']
		]);
	});

	it('tells a refusal from an answer that proves nothing', async () => {
		const refused = setup(
			envelope('createOrder', '<ask>Error</ask><message>SKU not found</message>')
		);
		await expect(refused.client.createOrder(ORDER, { live: false })).rejects.toMatchObject({
			constructor: SfcRefusedError,
			sfcMessage: 'SKU not found'
		});
		for (const answer of [
			{ status: 502, text: '<html><body>Bad gateway</body></html>' },
			{ status: 200, text: 'oops' },
			{ status: 200, text: CREATED.slice(0, 250) },
			envelope('createOrder', '<ask>Success</ask>'),
			Object.assign(new Error('timeout'), { name: 'TimeoutError' })
		]) {
			await expect(setup(answer).client.createOrder(ORDER, { live: false })).rejects.toMatchObject({
				constructor: SfcUnclearError,
				maybeReceived: true
			});
		}
		await expect(
			setup(
				Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } })
			).client.createOrder(ORDER, { live: false })
		).rejects.toMatchObject({ constructor: SfcUnclearError, maybeReceived: false });
	});

	it('keeps the warning of an order created all the same', async () => {
		const { client } = setup(
			envelope(
				'createOrder',
				'<ask>SuccessWithWarning</ask><message>status not changed</message><orderCode>WW9</orderCode>'
			)
		);
		expect(await client.createOrder(ORDER, { live: true })).toEqual({
			ordersCode: 'WW9',
			warning: 'status not changed'
		});
	});

	it('finds orders by exact reference only', async () => {
		const { client, sent } = setup(
			envelope(
				'getOrders',
				`<ask>Success</ask><message/><data>${orderXml()}</data><data>${orderXml({
					ordersCode: 'WW2',
					referenceNo: '10421'
				})}</data>`
			)
		);
		expect((await client.findOrders('1042')).map((o) => o.ordersCode)).toEqual(['WW123']);
		expect(childText(sent(), 'referenceNo')).toBe('1042');
		expect(childText(sent(), 'warehouseId')).toBe('18');
	});

	it('takes only "no data" for the absence of an order', async () => {
		const none = envelope('getOrders', '<ask>Error</ask><message>no data. </message><data/>');
		expect(await setup(none).client.findOrders('1042')).toEqual([]);
		await expect(
			setup(
				envelope('getOrders', '<ask>Error</ask><message>system busy</message>')
			).client.findOrders('1042')
		).rejects.toThrow();
		// Other orders: SFC ignored the reference, so the one looked for may exist
		await expect(
			setup(
				envelope('getOrders', `<ask>Success</ask><data>${orderXml({ referenceNo: '7' })}</data>`)
			).client.findOrders('1042')
		).rejects.toThrow('did not filter');
	});

	it('reads an order', async () => {
		const { client } = setup(
			envelope(
				'getOrderByCode',
				`<ask>Success</ask><data>${orderXml({
					ordersStatus: '6',
					trackingNumber: 'LX1',
					shippingFee: '44.4',
					currencyCode: 'RMB',
					sendDate: '2026-12-24 05:00:00'
				})}<orderProduct><productSku>SATTLEME01</productSku><quantity>2</quantity></orderProduct></data>`
			)
		);
		expect(await client.getOrder('WW123')).toMatchObject({
			ordersStatus: 6,
			trackingNumber: 'LX1',
			shippingFee: 44.4,
			currencyCode: 'RMB',
			parcelDeclaredValue: 11.6,
			sendDate: new Date('2026-12-23T21:00:00Z'),
			shipDate: undefined,
			products: [{ sku: 'SATTLEME01', quantity: 2 }]
		});
	});

	it('deletes a draft, and nothing else', async () => {
		const read = (status: string) =>
			envelope(
				'getOrderByCode',
				`<ask>Success</ask><data>${orderXml({ ordersStatus: status })}</data>`
			);
		const processing = setup(read('3'));
		await expect(processing.client.deleteDraft('WW123')).rejects.toThrow('not a draft');
		expect(processing.doFetch).toHaveBeenCalledTimes(1);

		const draft = setup(read('1'), envelope('updateOrderStatu', '<ask>Success</ask>'));
		await draft.client.deleteDraft('WW123');
		expect(childText(draft.sent(1), 'statu')).toBe('0');
	});

	it('has no date for zeros', () => {
		expect(sfcDate('0000-00-00 00:00:00')).toBeUndefined();
		expect(sfcDate(undefined)).toBeUndefined();
		expect(sfcDate('2026-12-24')).toEqual(new Date('2026-12-23T16:00:00Z'));
	});
});

describe('XML', () => {
	it('reads entities, CDATA, comments and empty elements', () => {
		const node = parseXml(
			'<a:x b="1"><y>&lt;&#233;&#xe9;&amp;amp;</y><!-- no --><y/><z><![CDATA[<raw>]]></z></a:x>'
		);
		expect(node.name).toBe('x');
		expect(node.children.map((c) => c.text)).toEqual(['<éé&amp;', '', '<raw>']);
	});

	it.each(['', 'text', '<a>', '<a></b>', '<a/><b/>', '<a><b></a></b>', '<a>1 < 2</a>'])(
		'refuses %j',
		(xml) => {
			expect(() => parseXml(xml)).toThrow('malformed');
		}
	);
});
