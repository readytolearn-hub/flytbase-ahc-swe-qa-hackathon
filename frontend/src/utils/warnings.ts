import type { FreshnessState } from './freshness';

const NOT_LIVE_STATES: ReadonlySet<FreshnessState> = new Set([
  'Delayed',
  'Stale',
  'Disconnected',
]);

export function getDroneWarnings(params: {
  batteryPercent: number | undefined;
  freshness: FreshnessState | null;
}): string[] {
  const warnings: string[] = [];
  const notLive = params.freshness !== null && NOT_LIVE_STATES.has(params.freshness);

  if (notLive) {
    warnings.push('Telemetry not live');
  }

  if (typeof params.batteryPercent === 'number' && Number.isFinite(params.batteryPercent)) {
    const suffix = notLive ? ' (last known)' : '';
    if (params.batteryPercent < 15) {
      warnings.push(`Battery critical${suffix}`);
    } else if (params.batteryPercent < 30) {
      warnings.push(`Low battery${suffix}`);
    }
  }

  return warnings;
}
