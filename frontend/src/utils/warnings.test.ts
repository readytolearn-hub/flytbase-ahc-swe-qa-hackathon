import { describe, expect, it } from 'vitest';
import { getDroneWarnings } from './warnings';

describe('getDroneWarnings', () => {
  it('returns Battery critical for percent < 15 when Live', () => {
    expect(getDroneWarnings({ batteryPercent: 14, freshness: 'Live' })).toEqual([
      'Battery critical',
    ]);
  });

  it('returns Low battery for 15 <= percent < 30 when Live', () => {
    expect(getDroneWarnings({ batteryPercent: 15, freshness: 'Live' })).toEqual([
      'Low battery',
    ]);
    expect(getDroneWarnings({ batteryPercent: 29, freshness: 'Live' })).toEqual([
      'Low battery',
    ]);
  });

  it('returns no battery warning for percent >= 30 when Live', () => {
    expect(getDroneWarnings({ batteryPercent: 30, freshness: 'Live' })).toEqual([]);
  });

  it('returns no battery warning when batteryPercent is undefined or NaN', () => {
    expect(getDroneWarnings({ batteryPercent: undefined, freshness: 'Live' })).toEqual([]);
    expect(getDroneWarnings({ batteryPercent: Number.NaN, freshness: 'Live' })).toEqual([]);
  });

  it('shows Telemetry not live and (last known) suffix for Stale, Delayed, and Disconnected', () => {
    expect(getDroneWarnings({ batteryPercent: 14, freshness: 'Stale' })).toEqual([
      'Telemetry not live',
      'Battery critical (last known)',
    ]);
    expect(getDroneWarnings({ batteryPercent: 29, freshness: 'Delayed' })).toEqual([
      'Telemetry not live',
      'Low battery (last known)',
    ]);
    expect(getDroneWarnings({ batteryPercent: undefined, freshness: 'Disconnected' })).toEqual([
      'Telemetry not live',
    ]);
  });

  it('does not add not-live warning or suffix for Unavailable', () => {
    expect(getDroneWarnings({ batteryPercent: undefined, freshness: 'Unavailable' })).toEqual([]);
    expect(getDroneWarnings({ batteryPercent: 20, freshness: 'Unavailable' })).toEqual([
      'Low battery',
    ]);
  });
});
