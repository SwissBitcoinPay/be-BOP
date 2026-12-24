/**
 * Client of the SFC (SendFromChina) warehouse service, documented in
 * https://fulfill.sendfromchina.com/file/Cff-API-3.0.pdf
 *
 * Only relative imports, so that scripts/sfc-draft-trial.mjs runs this very code.
 */
import { child, childText, parseXml, toXml, type XmlNode, type XmlObject } from './xml.ts';

/**
 * SFC's own service description gives an http:// address on another domain. The same service
 * answers here over HTTPS, which is the only way it is ever called: the request carries the
 * account's keys and the customer's address.
 */
export const SFC_URL = 'https://fulfill.sfcservice.com/default/svc/web-service';
const NAMESPACE = 'http://www.chinafulfill.com/CffSvc/';

/** Huizhou, shown as HZ02 by SFC. SFC uses another warehouse when it is not given. */
export const SFC_WAREHOUSE_ID = 18;

/** SFC's `orderStatu` for an order it must prepare and ship */
const PROCESSING = 3;
const DRAFT = 1;
const DELETED = 0;

/** SFC answered, and refused. Its message may quote what was sent. */
export class SfcRefusedError extends Error {
	readonly sfcMessage: string;
	constructor(what: string, sfcMessage: string) {
		super(`SFC ${what}: refused`);
		this.sfcMessage = sfcMessage;
	}
}

/**
 * No usable answer. `maybeReceived` is false only when the connection was never established, so
 * the request certainly did not reach SFC; otherwise SFC may have processed it.
 */
export class SfcUnclearError extends Error {
	readonly maybeReceived: boolean;
	constructor(what: string, code: string, maybeReceived = true) {
		super(`SFC ${what}: no clear answer (${code})`);
		this.maybeReceived = maybeReceived;
	}
}

/** Errors raised before a single byte reached the server */
const NOT_CONNECTED_CODES = new Set([
	'ECONNREFUSED',
	'ENOTFOUND',
	'EAI_AGAIN',
	'ENETUNREACH',
	'EHOSTUNREACH',
	'UND_ERR_CONNECT_TIMEOUT'
]);

export interface SfcOrderInput {
	referenceNo: string;
	consigneeFirstName: string;
	consigneeLastName: string;
	consigneeCompany?: string;
	consigneeCountry: string;
	shippingMethodCode: string;
	consigneeZip: string;
	consigneeCity: string;
	consigneeState?: string;
	consigneeAddress1: string;
	consigneeAddress2?: string;
	consigneePhone?: string;
	consigneeEmail?: string;
	returnable: boolean;
	taxesNumber?: string;
	iossNo?: string;
	/**
	 * refWorth: declared value of ONE piece, in US dollars. SFC's documentation does not say so:
	 * a draft of two cards at 1.23 was read back with a parcel value of 2.46 (2026-12-24).
	 */
	lines: Array<{ sku: string; quantity: number; refWorth: number }>;
}

/** An order as SFC describes it, without the recipient */
export interface SfcOrder {
	ordersCode: string;
	referenceNo?: string;
	warehouseId?: number;
	ordersStatus?: number;
	problemStatus?: number;
	underReviewStatus?: number;
	shippingMethod?: string;
	parcelDeclaredValue?: number;
	shippingFeeEstimate?: number;
	shippingFee?: number;
	currencyCode?: string;
	trackingNumber?: string;
	shipDate?: Date;
	sendDate?: Date;
	deliveredDate?: Date;
	products: Array<{ sku?: string; quantity?: number; declaredValue?: number }>;
}

export interface SfcClient {
	/** `live` false only ever creates a draft. `warning` when SFC created it with a remark. */
	createOrder(
		order: SfcOrderInput,
		opts: { live: boolean }
	): Promise<{ ordersCode: string; warning?: string }>;
	/** The orders with exactly this reference. Changes nothing at SFC. */
	findOrders(referenceNo: string): Promise<SfcOrder[]>;
	getOrder(ordersCode: string): Promise<SfcOrder>;
	/** Refuses anything but a draft */
	deleteDraft(ordersCode: string): Promise<void>;
}

function number(node: XmlNode, name: string): number | undefined {
	const text = childText(node, name);
	const value = Number(text);
	return text === undefined || !Number.isFinite(value) ? undefined : value;
}

/** SFC writes China's time, and zeros for "not yet" */
export function sfcDate(text: string | undefined): Date | undefined {
	const match = text?.match(/^(\d{4}-\d\d-\d\d)(?:[ T](\d\d:\d\d:\d\d))?/);
	if (!match || match[1].startsWith('0000')) {
		return undefined;
	}
	const date = new Date(`${match[1]}T${match[2] ?? '00:00:00'}+08:00`);
	return isNaN(date.getTime()) ? undefined : date;
}

function readOrder(node: XmlNode): SfcOrder | undefined {
	const ordersCode = childText(node, 'ordersCode');
	if (!ordersCode) {
		return undefined;
	}
	return {
		ordersCode,
		referenceNo: childText(node, 'referenceNo'),
		warehouseId: number(node, 'warehouseId'),
		ordersStatus: number(node, 'ordersStatus'),
		problemStatus: number(node, 'problemStatus'),
		underReviewStatus: number(node, 'underReviewStatus'),
		shippingMethod: childText(node, 'shippingMethod'),
		parcelDeclaredValue: number(node, 'parcelDeclaredValue'),
		shippingFeeEstimate: number(node, 'shippingFeeEstimate'),
		shippingFee: number(node, 'shippingFee'),
		currencyCode: childText(node, 'currencyCode'),
		trackingNumber: childText(node, 'trackingNumber'),
		shipDate: sfcDate(childText(node, 'shipDate')),
		sendDate: sfcDate(childText(node, 'sendDate')),
		deliveredDate: sfcDate(childText(node, 'deliveredDate')),
		products: node.children
			.filter((c) => c.name === 'orderProduct')
			.map((product) => ({
				sku: childText(product, 'productSku'),
				quantity: number(product, 'quantity'),
				declaredValue: number(product, 'declaredValue')
			}))
	};
}

export function createSfcClient(opts: {
	customerId: string;
	appToken: string;
	appKey: string;
	fetch?: typeof fetch;
	timeoutMs?: number;
}): SfcClient {
	const doFetch = opts.fetch ?? fetch;
	const timeoutMs = opts.timeoutMs ?? 60_000;

	/** The content of `<operationResponse>` */
	async function call(operation: string, content: XmlObject): Promise<XmlNode> {
		const body = toXml({
			HeaderRequest: {
				customerId: opts.customerId,
				appToken: opts.appToken,
				appKey: opts.appKey,
				langId: 2
			},
			...content
		});
		let res: Response;
		let text: string;
		try {
			res = await doFetch(SFC_URL, {
				method: 'POST',
				// Following a redirect could send the keys elsewhere, or in clear
				redirect: 'error',
				headers: {
					'Content-Type': 'text/xml; charset=utf-8',
					SOAPAction: `"${NAMESPACE}${operation}"`
				},
				body:
					'<?xml version="1.0" encoding="UTF-8"?>' +
					`<soapenv:Envelope xmlns:soapenv="http://schemas.xmlsoap.org/soap/envelope/" xmlns:ns1="${NAMESPACE}">` +
					`<soapenv:Body><ns1:${operation}>${body}</ns1:${operation}></soapenv:Body></soapenv:Envelope>`,
				signal: AbortSignal.timeout(timeoutMs)
			});
			text = await res.text();
		} catch (err) {
			const code =
				(err as { cause?: { code?: string } })?.cause?.code ??
				(err as { name?: string })?.name ??
				'unknown';
			throw new SfcUnclearError(operation, code, !NOT_CONNECTED_CODES.has(code));
		}
		let answer: XmlNode | undefined;
		try {
			answer = child(child(parseXml(text), 'Body'), `${operation}Response`);
		} catch {
			// Not XML: an error page, handled below
		}
		if (!res.ok || !answer) {
			throw new SfcUnclearError(operation, `HTTP ${res.status}`);
		}
		return answer;
	}

	async function getOrder(ordersCode: string): Promise<SfcOrder> {
		const answer = await call('getOrderByCode', { ordersCode, detailLevel: 1 });
		if (childText(answer, 'ask') !== 'Success') {
			throw new SfcRefusedError('getOrderByCode', childText(answer, 'message') ?? '');
		}
		const data = child(answer, 'data');
		const order = data && readOrder(data);
		if (order?.ordersCode !== ordersCode) {
			throw new SfcUnclearError('getOrderByCode', 'another order, or none');
		}
		return order;
	}

	return {
		getOrder,

		async createOrder(order, { live }) {
			// In the order of the service description
			const answer = await call('createOrder', {
				orderInfo: {
					referenceNo: order.referenceNo,
					warehouseId: SFC_WAREHOUSE_ID,
					consigneeFirstName: order.consigneeFirstName,
					consigneeLastName: order.consigneeLastName,
					consigneeCompany: order.consigneeCompany,
					consigneeCountry: order.consigneeCountry,
					shippingMethodCode: order.shippingMethodCode,
					consigneeZip: order.consigneeZip,
					consigneeCity: order.consigneeCity,
					consigneeState: order.consigneeState,
					consigneeAddress1: order.consigneeAddress1,
					consigneeAddress2: order.consigneeAddress2,
					consigneePhone: order.consigneePhone,
					consigneeEmail: order.consigneeEmail,
					orderDetail: order.lines.map((line) => ({
						sku: line.sku,
						quantity: line.quantity,
						refWorth: line.refWorth.toFixed(2)
					})),
					// Always explicit: SFC's default is not documented
					orderStatu: live === true ? PROCESSING : DRAFT,
					returnable: order.returnable ? 1 : 0,
					taxesNumber: order.taxesNumber,
					iossNo: order.iossNo
				}
			});
			const ask = childText(answer, 'ask');
			const message = childText(answer, 'message');
			const ordersCode = childText(answer, 'orderCode');
			if (ask === 'Error') {
				throw new SfcRefusedError('createOrder', message ?? '');
			}
			if (!ordersCode || (ask !== 'Success' && ask !== 'SuccessWithWarning')) {
				throw new SfcUnclearError('createOrder', 'no order code in the answer');
			}
			return { ordersCode, ...(ask === 'SuccessWithWarning' && { warning: message ?? '' }) };
		},

		async findOrders(referenceNo) {
			const answer = await call('getOrders', {
				referenceNo,
				warehouseId: SFC_WAREHOUSE_ID,
				steps: { pageSize: 50, page: 1 },
				detailLevel: 1
			});
			const message = childText(answer, 'message') ?? '';
			if (childText(answer, 'ask') !== 'Success') {
				// How SFC says that there is none
				if (/^no data\b/i.test(message)) {
					return [];
				}
				throw new SfcRefusedError('getOrders', message);
			}
			const found = answer.children
				.filter((c) => c.name === 'data')
				.map(readOrder)
				.filter((order) => !!order);
			const exact = found.filter((order) => order.referenceNo === referenceNo);
			if (!exact.length) {
				// "Success" without this order: the search did not do what was asked, so it proves nothing
				throw new SfcUnclearError('getOrders', 'the search did not filter by reference');
			}
			return exact;
		},

		async deleteDraft(ordersCode) {
			const order = await getOrder(ordersCode);
			if (order.ordersStatus !== DRAFT) {
				throw new Error(`SFC order ${ordersCode} is not a draft: not deleted`);
			}
			const answer = await call('updateOrderStatu', { ordersCode, statu: DELETED });
			if (childText(answer, 'ask') !== 'Success') {
				throw new SfcRefusedError('updateOrderStatu', childText(answer, 'message') ?? '');
			}
		}
	};
}
