/** Public page that follows a parcel whatever its carrier */
export function trackingUrl(trackingNumber: string): string {
	return `https://t.17track.net/en#nums=${encodeURIComponent(trackingNumber)}`;
}
