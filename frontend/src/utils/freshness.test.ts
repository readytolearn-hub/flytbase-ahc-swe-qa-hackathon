import { describe, expect, it } from 'vitest';
import { computeFreshness } from './freshness';

describe('computeFreshness', () => {
  const now = 1_700_000_010_000;

  it('returns Unavailable when lastMessageTimestamp is null', () => {
    expect(
      computeFreshness({ lastMessageTimestamp: null, socketConnected: true, now }),
    ).toBe('Unavailable');
    expect(
      computeFreshness({ lastMessageTimestamp: null, socketConnected: false, now }),
    ).toBe('Unavailable');
  });

  it('returns Disconnected when socketConnected is false (overrides age)', () => {
    expect(
      computeFreshness({ lastMessageTimestamp: now - 100, socketConnected: false, now }),
    ).toBe('Disconnected');
    expect(
      computeFreshness({ lastMessageTimestamp: now - 10_000, socketConnected: false, now }),
    ).toBe('Disconnected');
  });

  it('returns Live for age < 2000ms including 1999ms boundary', () => {
    expect(
      computeFreshness({ lastMessageTimestamp: now, socketConnected: true, now }),
    ).toBe('Live');
    expect(
      computeFreshness({ lastMessageTimestamp: now - 1999, socketConnected: true, now }),
    ).toBe('Live');
  });

  it('returns Delayed for 2000ms <= age < 5000ms including boundaries', () => {
    expect(
      computeFreshness({ lastMessageTimestamp: now - 2000, socketConnected: true, now }),
    ).toBe('Delayed');
    expect(
      computeFreshness({ lastMessageTimestamp: now - 4999, socketConnected: true, now }),
    ).toBe('Delayed');
  });

  it('returns Stale for age >= 5000ms including 5000ms boundary', () => {
    expect(
      computeFreshness({ lastMessageTimestamp: now - 5000, socketConnected: true, now }),
    ).toBe('Stale');
    expect(
      computeFreshness({ lastMessageTimestamp: now - 15_000, socketConnected: true, now }),
    ).toBe('Stale');
  });

  it('returns Live for Delayed and Stale ages when bugStaleAsLive is true', () => {
    expect(
      computeFreshness({ lastMessageTimestamp: now - 3000, socketConnected: true, now, bugStaleAsLive: true }),
    ).toBe('Live');
    expect(
      computeFreshness({ lastMessageTimestamp: now - 10_000, socketConnected: true, now, bugStaleAsLive: true }),
    ).toBe('Live');
    expect(
      computeFreshness({ lastMessageTimestamp: null, socketConnected: true, now, bugStaleAsLive: true }),
    ).toBe('Unavailable');
    expect(
      computeFreshness({ lastMessageTimestamp: now - 10_000, socketConnected: false, now, bugStaleAsLive: true }),
    ).toBe('Disconnected');
  });
});
