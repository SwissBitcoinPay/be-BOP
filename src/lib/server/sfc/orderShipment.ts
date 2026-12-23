import type { SfcShipment } from '$lib/types/SfcShipment';

/**
 * What the customer sees of a shipment: nothing until the warehouse really has the order (a
 * draft is not one), then that it is being prepared, then the tracking once it has left.
 */
export function orderShipment(shipment: SfcShipment | null):
	| {
			shippedAt?: Date;
			deliveredAt?: Date;
			trackingNumber?: string;
	  }
	| undefined {
	if (shipment?.shippedAt) {
		const { shippedAt, deliveredAt, trackingNumber } = shipment;
		return { shippedAt, deliveredAt, trackingNumber };
	}
	// 3 = processing, 5 = packed
	return shipment?.status === 'created' && [3, 5].includes(shipment.sfc?.ordersStatus ?? 0)
		? {}
		: undefined;
}
