/**
 * n8n date-time parameters carry no offset ("2026-12-01T00:00:00") and mean the workflow time
 * zone, while the Liddie API reads such a value in the server's time zone. Convert them to an
 * exact UTC instant:
 *
 * - a date-time without an offset is read in the workflow time zone: a time skipped by a
 *   daylight-saving change (02:30 on a spring-forward night) moves forward by the gap, and a
 *   time repeated when the clocks go back takes its first occurrence, in every zone;
 * - a bare date ("2026-12-01") names that whole day in the workflow time zone: its first
 *   millisecond for a lower bound, its last for an upper bound (the API is inclusive at
 *   both ends);
 * - a value that already carries "Z" or an offset passes through unchanged;
 * - an impossible date or time (2026-02-30, 2026-13-01, 24:61) is refused.
 */

import { LiddieInputError } from './requests';

export type DateBound = 'from' | 'to';

const LOCAL_DATE_TIME_RE = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2})(\.\d{1,9})?)?$/;
const BARE_DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const DAY_MS = 86_400_000;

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

/** Whether the runtime knows the zone name; an unknown one is read as UTC. */
const isValidTimeZone = (timeZone: string): boolean => {
	try {
		new Intl.DateTimeFormat('en-US', { timeZone });
		return true;
	} catch {
		return false;
	}
};

/**
 * The UTC instant of a wall-clock time in a zone. The candidate offsets are those in force a
 * day before, at, and a day after the wall time; a candidate is valid when the zone really
 * shows that wall time at that instant.
 *
 * - One valid candidate: the ordinary case.
 * - Two (the clocks went back, the hour repeats): the earlier instant, so the first
 *   occurrence, whichever side of UTC the zone is on.
 * - None (the clocks went forward, the time does not exist): read it with the offset in
 *   force before the change, which lands the same distance after the gap.
 */
export const wallTimeToInstant = (wallMs: number, timeZone: string): number => {
	const before = zoneOffsetMs(wallMs - DAY_MS, timeZone);
	const offsets = new Set([
		before,
		zoneOffsetMs(wallMs, timeZone),
		zoneOffsetMs(wallMs + DAY_MS, timeZone),
	]);
	const valid = [...offsets]
		.map((offset) => wallMs - offset)
		.filter((instant) => zoneOffsetMs(instant, timeZone) === wallMs - instant);
	if (valid.length > 0) return Math.min(...valid);
	return wallMs - before;
};

const isRealDate = (year: number, month: number, day: number): boolean => {
	const date = new Date(Date.UTC(year, month - 1, day));
	return (
		date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day
	);
};

const impossible = (value: string, bound: DateBound): LiddieInputError =>
	new LiddieInputError(
		`${bound === 'from' ? 'Created After' : 'Created Before'} is not a real date and time: ${value}`,
	);

export const toInstant = (value: unknown, timeZone: string, bound: DateBound = 'from'): unknown => {
	if (typeof value !== 'string') return value;
	const text = value.trim();
	const zone = isValidTimeZone(timeZone) ? timeZone : 'UTC';

	const bare = BARE_DATE_RE.exec(text);
	if (bare) {
		const [year, month, day] = [Number(bare[1]), Number(bare[2]), Number(bare[3])];
		if (!isRealDate(year, month, day)) throw impossible(text, bound);
		const midnight = Date.UTC(year, month - 1, day);
		if (bound === 'from') return new Date(wallTimeToInstant(midnight, zone)).toISOString();
		return new Date(wallTimeToInstant(midnight + DAY_MS, zone) - 1).toISOString();
	}

	const match = LOCAL_DATE_TIME_RE.exec(text);
	if (!match) return value;
	const [, year, month, day, hour, minute, second = '0', fraction = ''] = match;
	if (
		!isRealDate(Number(year), Number(month), Number(day)) ||
		Number(hour) > 23 ||
		Number(minute) > 59 ||
		Number(second) > 59
	) {
		throw impossible(text, bound);
	}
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
	return new Date(wallTimeToInstant(wall, zone)).toISOString();
};
