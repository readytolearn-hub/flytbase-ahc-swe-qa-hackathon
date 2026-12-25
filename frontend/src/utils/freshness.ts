export type FreshnessState =
  | 'Live'
  | 'Delayed'
  | 'Stale'
  | 'Disconnected'
  | 'Unavailable';

export const FRESHNESS_COLORS: Record<FreshnessState, string> = {
  Live: '#22c55e',
  Delayed: '#eab308',
  Stale: '#f97316',
  Disconnected: '#6b7280',
  Unavailable: '#000000',
};

export function computeFreshness(params: {
  lastMessageTimestamp: number | null;
  socketConnected: boolean;
  now?: number;
  bugStaleAsLive?: boolean;
}): FreshnessState {
  if (params.lastMessageTimestamp === null) return 'Unavailable';
  if (!params.socketConnected) return 'Disconnected';
  const now = params.now ?? Date.now();
  const age = now - params.lastMessageTimestamp;
  if (age < 2000 || params.bugStaleAsLive) return 'Live';
  if (age < 5000) return 'Delayed';
  return 'Stale';
}

export function getLastTelemetryTimestamp(dd: {
  global_position?: { timestamp?: number };
  heartbeat?: { device_heartbeat_timestamp?: number };
} | undefined): number | null {
  const gpTs = dd?.global_position?.timestamp;
  const hbTs = dd?.heartbeat?.device_heartbeat_timestamp;
  const validGp = typeof gpTs === 'number' && Number.isFinite(gpTs) ? gpTs : null;
  const validHb = typeof hbTs === 'number' && Number.isFinite(hbTs) ? hbTs : null;
  if (validGp !== null && validHb !== null) return Math.max(validGp, validHb);
  return validGp ?? validHb;
}
