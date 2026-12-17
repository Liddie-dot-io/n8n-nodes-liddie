/**
 * n8n date-time parameters carry no offset ("2026-12-01T00:00:00") and mean the workflow time
 * zone, while the Liddie API reads such a value in the server's time zone. Convert them to an
 * exact UTC instant. Bare dates (a whole UTC day for the API) and values that already carry
 * "Z" or an offset pass through unchanged.
 */

const LOCAL_DATE_TIME_RE = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2})(\.\d{1,9})?)?$/;

/** Offset of a time zone from UTC at a given instant, in milliseconds. */
const zoneOffsetMs = (instantMs: number, timeZone: string): number => {
	const parts = new Intl.DateTimeFormat('en-US', {
		timeZone,
		hourCycle: 'h23',
		year: 'numeric',
		month: '2-digit',
		day: '2-digit',
		hour: '2-digit',
		minute: '2-digit',
		second: '2-digit',
	}).formatToParts(new Date(instantMs));
	const get = (type: string): number => Number(parts.find((part) => part.type === type)?.value);
	const asUtc = Date.UTC(
		get('year'),
		get('month') - 1,
		get('day'),
		get('hour'),
		get('minute'),
		get('second'),
	);
	return asUtc - Math.floor(instantMs / 1000) * 1000;
};

export const toInstant = (value: unknown, timeZone: string): unknown => {
	if (typeof value !== 'string') return value;
	const match = LOCAL_DATE_TIME_RE.exec(value.trim());
	if (!match) return value;
	const [, year, month, day, hour, minute, second = '0', fraction = ''] = match;
	const ms = fraction === '' ? 0 : Math.floor(Number(`0${fraction}`) * 1000);
	const wall = Date.UTC(
		Number(year),
		Number(month) - 1,
		Number(day),
		Number(hour),
		Number(minute),
		Number(second),
		ms,
	);
	let zone = timeZone;
	try {
		new Intl.DateTimeFormat('en-US', { timeZone: zone });
	} catch {
		zone = 'UTC';
	}
	// Two passes settle the offset around daylight-saving changes.
	let instant = wall - zoneOffsetMs(wall, zone);
	instant = wall - zoneOffsetMs(instant, zone);
	return new Date(instant).toISOString();
};
