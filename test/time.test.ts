import { describe, expect, it } from 'vitest';

import { toInstant } from '../nodes/Liddie/shared/time';

describe('toInstant', () => {
	it('should move a time skipped by daylight saving forward by the gap', () => {
		// 02:30 does not exist in New York on 2026-03-08 (clocks jump from 02:00 to 03:00).
		expect(toInstant('2026-03-08T02:30:00', 'America/New_York')).toBe('2026-03-08T07:30:00.000Z');
		expect(toInstant('2026-03-29T02:30:00', 'Europe/Madrid')).toBe('2026-03-29T01:30:00.000Z');
	});

	it('should take the first occurrence of a repeated time in every zone', () => {
		// 01:30 happens twice in New York on 2026-11-01: first EDT (UTC-4), then EST.
		expect(toInstant('2026-11-01T01:30:00', 'America/New_York')).toBe('2026-11-01T05:30:00.000Z');
		// 02:30 happens twice in Berlin on 2026-10-25: first CEST (UTC+2), then CET.
		expect(toInstant('2026-10-25T02:30:00', 'Europe/Berlin')).toBe('2026-10-25T00:30:00.000Z');
		// 02:30 happens twice in Sydney on 2026-04-05: first AEDT (UTC+11), then AEST.
		expect(toInstant('2026-04-05T02:30:00', 'Australia/Sydney')).toBe('2026-04-04T15:30:00.000Z');
		// The hour after the repeat is unambiguous again.
		expect(toInstant('2026-10-25T03:30:00', 'Europe/Berlin')).toBe('2026-10-25T02:30:00.000Z');
	});

	it('should read ordinary local times in the workflow time zone', () => {
		expect(toInstant('2026-07-01T00:00:00', 'Europe/Madrid')).toBe('2026-06-30T22:00:00.000Z');
		expect(toInstant('2026-12-01T00:00:00', 'Asia/Kolkata')).toBe('2026-11-30T18:30:00.000Z');
		expect(toInstant('2026-12-01T00:00:00', 'Pacific/Chatham')).toBe('2026-11-30T10:15:00.000Z');
		expect(toInstant('2026-12-01T00:00:00.5', 'UTC')).toBe('2026-12-01T00:00:00.500Z');
	});

	it('should read a bare date as the whole day in the workflow time zone', () => {
		expect(toInstant('2026-12-01', 'Europe/Madrid', 'from')).toBe('2026-11-30T23:00:00.000Z');
		expect(toInstant('2026-12-01', 'Europe/Madrid', 'to')).toBe('2026-12-01T22:59:59.999Z');
		// A 23-hour day: the spring-forward date in New York.
		expect(toInstant('2026-03-08', 'America/New_York', 'from')).toBe('2026-03-08T05:00:00.000Z');
		expect(toInstant('2026-03-08', 'America/New_York', 'to')).toBe('2026-03-09T03:59:59.999Z');
		expect(toInstant('2026-12-01', 'UTC', 'to')).toBe('2026-12-01T23:59:59.999Z');
	});

	it('should pass values with an offset and other types through', () => {
		expect(toInstant('2026-12-01T00:00:00+02:00', 'Europe/Madrid')).toBe(
			'2026-12-01T00:00:00+02:00',
		);
		expect(toInstant('2026-12-01T00:00:00Z', 'Europe/Madrid')).toBe('2026-12-01T00:00:00Z');
		expect(toInstant(undefined, 'UTC')).toBeUndefined();
	});

	it('should refuse impossible dates and times', () => {
		expect(() => toInstant('2026-02-30', 'UTC')).toThrow(/not a real date and time: 2026-02-30/);
		expect(() => toInstant('2026-13-01', 'UTC', 'to')).toThrow(/Created Before/);
		expect(() => toInstant('2026-12-01T24:61:00', 'UTC')).toThrow(/Created After/);
		expect(() => toInstant('2026-12-01T23:59:60', 'UTC')).toThrow(/not a real date/);
	});

	it('should fall back to UTC for an unknown zone', () => {
		expect(toInstant('2026-12-01T00:00:00', 'Not/AZone')).toBe('2026-12-01T00:00:00.000Z');
	});
});
