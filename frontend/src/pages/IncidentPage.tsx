import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import { Link, useParams, useSearchParams } from 'react-router-dom';
import { io } from 'socket.io-client';
import {
  DEVICES_TOPIC,
  INCIDENT_SOCKET_EVENTS,
  type CreateIncidentResponse,
  type DeviceInfo,
  type EndedIncidentSummary,
  type Incident,
  type LatLng,
  type PublicIncidentEvent,
} from '@cockpit/protocol';
import { apiFetch } from '../api/client';
import {
  addIncidentPin,
  createIncident,
  endIncident,
  getIncident,
  getOrCreateSessionId,
  getStoredOwnerToken,
  getStoredParticipantId,
  joinIncident,
  leaveIncident,
  sendIncidentMessage,
  setStoredOwnerToken,
  setStoredParticipantId,
  updateIncidentLocation,
} from '../api/incidents';
import { VideoTile } from '../components/VideoTile';
import { config } from '../config';
import { useDeviceSubscriptions } from '../hooks/useDeviceSubscriptions';
import { useFreshness } from '../hooks/useFreshness';
import { socketClient } from '../socket/socket-client';
import { useTelemetryStore } from '../store/telemetry.store';
import {
  FRESHNESS_COLORS,
  getLastTelemetryTimestamp,
  type FreshnessState,
} from '../utils/freshness';
import { parseMessageLinks } from '../utils/links';
import { getDroneWarnings } from '../utils/warnings';

function isFullIncident(inc: Incident | EndedIncidentSummary): inc is Incident {
  return 'participants' in inc && Array.isArray(inc.participants);
}

function applyIncidentEvent(
  prev: Incident | EndedIncidentSummary,
  event: PublicIncidentEvent,
  isOwnerSession: boolean,
): Incident | EndedIncidentSummary {
  if (!isFullIncident(prev)) return prev;
  if (event.incidentId !== prev.incidentId || event.seq <= prev.seq) return prev;
  const existingTimeline = prev.timeline ?? [];
  const nextTimeline = existingTimeline.some((e) => e.seq === event.seq)
    ? existingTimeline
    : [...existingTimeline, event];
  switch (event.type) {
    case 'join': {
      const exists = prev.participants.some((p) => p.participantId === event.payload.participantId);
      const participants = exists
        ? prev.participants
        : [
            ...prev.participants,
            {
              participantId: event.payload.participantId,
              displayName: event.payload.displayName,
              isOwner: false,
              joinedAt: event.timestamp,
              location: event.payload.location,
            },
          ];
      return { ...prev, seq: event.seq, participants, timeline: nextTimeline };
    }
    case 'location':
      return {
        ...prev,
        seq: event.seq,
        participants: prev.participants.map((p) =>
          p.participantId === event.payload.participantId
            ? { ...p, location: event.payload.location }
            : p,
        ),
        timeline: nextTimeline,
      };
    case 'leave':
      return {
        ...prev,
        seq: event.seq,
        participants: prev.participants.filter((p) => p.participantId !== event.payload.participantId),
        timeline: nextTimeline,
      };
    case 'end':
      if (!isOwnerSession) {
        return {
          incidentId: prev.incidentId,
          status: 'ended',
          endedAt: event.timestamp,
        };
      }
      return {
        ...prev,
        seq: event.seq,
        status: 'ended',
        endedAt: event.timestamp,
        timeline: nextTimeline,
      };
    case 'chat_message': {
      const existing = prev.messages ?? [];
      if (existing.some((m) => m.eventId === event.payload.eventId)) {
        return { ...prev, seq: event.seq, timeline: nextTimeline };
      }
      return {
        ...prev,
        seq: event.seq,
        messages: [
          ...existing,
          {
            id: event.payload.id,
            eventId: event.payload.eventId,
            fromParticipantId: event.payload.fromParticipantId,
            toParticipantId: event.payload.toParticipantId,
            toParticipantIds: event.payload.toParticipantIds,
            text: event.payload.text,
            timestamp: event.timestamp,
            seq: event.seq,
          },
        ],
        timeline: nextTimeline,
      };
    }
    case 'pin': {
      const existing = prev.pins ?? [];
      if (existing.some((p) => p.id === event.payload.id)) {
        return { ...prev, seq: event.seq, timeline: nextTimeline };
      }
      return {
        ...prev,
        seq: event.seq,
        pins: [
          ...existing,
          {
            id: event.payload.id,
            eventId: event.payload.eventId,
            createdByParticipantId: event.payload.createdByParticipantId,
            label: event.payload.label,
            location: event.payload.location,
            timestamp: event.timestamp,
            seq: event.seq,
          },
        ],
        timeline: nextTimeline,
      };
    }
    default:
      return { ...prev, seq: event.seq, timeline: nextTimeline };
  }
}

export interface SvgBounds {
  effMinLat: number;
  effMinLng: number;
  totalLatSpan: number;
  totalLngSpan: number;
}

export interface SvgSize {
  width: number;
  height: number;
  pad: number;
}

interface MapMarker {
  id: string;
  label: string;
  shortLabel?: string;
  kind: 'incident' | 'participant' | 'drone';
  location: LatLng;
  freshness?: FreshnessState;
}

interface ProjectedMarker extends MapMarker {
  x: number;
  y: number;
  labelDy: number;
}

const SVG_W = 360;
const SVG_H = 200;
const SVG_EDGE_PAD = 16;
const MIN_DEG_SPAN = 0.005;
const BOUNDS_PADDING_RATIO = 0.15;

function clamp(v: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, v));
}

export function isValidLatLng(p: LatLng | null | undefined): p is LatLng {
  if (!p) return false;
  if (!Number.isFinite(p.lat) || !Number.isFinite(p.lng)) return false;
  if (p.lat === 0 && p.lng === 0) return false;
  return p.lat >= -90 && p.lat <= 90 && p.lng >= -180 && p.lng <= 180;
}

export function computeBounds(points: LatLng[]): SvgBounds {
  const valid = points.filter(isValidLatLng);
  if (valid.length === 0) {
    return {
      effMinLat: -MIN_DEG_SPAN / 2,
      effMinLng: -MIN_DEG_SPAN / 2,
      totalLatSpan: MIN_DEG_SPAN * (1 + BOUNDS_PADDING_RATIO * 2),
      totalLngSpan: MIN_DEG_SPAN * (1 + BOUNDS_PADDING_RATIO * 2),
    };
  }
  let minLat = Infinity;
  let maxLat = -Infinity;
  let minLng = Infinity;
  let maxLng = -Infinity;
  for (const p of valid) {
    if (p.lat < minLat) minLat = p.lat;
    if (p.lat > maxLat) maxLat = p.lat;
    if (p.lng < minLng) minLng = p.lng;
    if (p.lng > maxLng) maxLng = p.lng;
  }

  const baseLatSpan = Math.max(maxLat - minLat, MIN_DEG_SPAN);
  const baseLngSpan = Math.max(maxLng - minLng, MIN_DEG_SPAN);
  const centerLat = (minLat + maxLat) / 2;
  const centerLng = (minLng + maxLng) / 2;
  const totalLatSpan = baseLatSpan * (1 + BOUNDS_PADDING_RATIO * 2);
  const totalLngSpan = baseLngSpan * (1 + BOUNDS_PADDING_RATIO * 2);

  return {
    effMinLat: centerLat - totalLatSpan / 2,
    effMinLng: centerLng - totalLngSpan / 2,
    totalLatSpan,
    totalLngSpan,
  };
}

export function projectToSvg(
  point: LatLng,
  bounds: SvgBounds,
  size: SvgSize = { width: SVG_W, height: SVG_H, pad: SVG_EDGE_PAD },
): { x: number; y: number } {
  const innerW = size.width - size.pad * 2;
  const innerH = size.height - size.pad * 2;
  const rawX = size.pad + ((point.lng - bounds.effMinLng) / bounds.totalLngSpan) * innerW;
  const rawY = size.pad + (1 - (point.lat - bounds.effMinLat) / bounds.totalLatSpan) * innerH;
  return {
    x: clamp(rawX, size.pad, size.width - size.pad),
    y: clamp(rawY, size.pad, size.height - size.pad),
  };
}

function projectMarkers(markers: MapMarker[]): ProjectedMarker[] {
  const validMarkers = markers.filter((m) => isValidLatLng(m.location));
  if (validMarkers.length === 0) return [];
  const bounds = computeBounds(validMarkers.map((m) => m.location));
  const size: SvgSize = { width: SVG_W, height: SVG_H, pad: SVG_EDGE_PAD };

  const projected: ProjectedMarker[] = [];
  for (const m of validMarkers) {
    const { x, y } = projectToSvg(m.location, bounds, size);

    let labelDy = 3;
    if (m.shortLabel) {
      let overlaps = 0;
      for (const prev of projected) {
        if (prev.shortLabel && Math.hypot(x - prev.x, y - prev.y) <= 8) {
          overlaps++;
        }
      }
      if (overlaps > 0) {
        const dir = overlaps % 2 === 1 ? -1 : 1;
        const step = Math.ceil(overlaps / 2) * 12;
        labelDy = clamp(y + 3 + dir * step, 10, SVG_H - 6) - y;
      }
    }

    projected.push({ ...m, x, y, labelDy });
  }
  return projected;
}

export function IncidentPage() {
  const { incidentId } = useParams<{ incidentId?: string }>();
  const [searchParams] = useSearchParams();
  const token = searchParams.get('token') ?? '';
  const sessionId = useMemo(() => getOrCreateSessionId(), []);
  const isCreateMode = !incidentId;

  // Create mode state
  const [incidentName, setIncidentName] = useState('');
  const [ownerName, setOwnerName] = useState('');
  const [creating, setCreating] = useState(false);
  const [createdResult, setCreatedResult] = useState<CreateIncidentResponse | null>(null);
  const [copied, setCopied] = useState(false);

  // Room mode state
  const [incident, setIncident] = useState<Incident | EndedIncidentSummary | null>(null);
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [displayName, setDisplayName] = useState('');
  const [joining, setJoining] = useState(false);
  const joiningRef = useRef(false);
  const [acting, setActing] = useState(false);
  const [activeMarkerId, setActiveMarkerId] = useState<string | null>(null);
  const [chatText, setChatText] = useState('');
  const [selectedRecipients, setSelectedRecipients] = useState<string[]>([]);
  const [pinLabel, setPinLabel] = useState('');
  const [participantId, setParticipantId] = useState<string | null>(() =>
    incidentId ? getStoredParticipantId(incidentId) : null,
  );
  const [ownerToken, setOwnerToken] = useState<string | null>(() =>
    incidentId ? getStoredOwnerToken(incidentId) : null,
  );

  const loadIncident = useCallback(async () => {
    if (!incidentId) return;
    const storedOwnerToken = getStoredOwnerToken(incidentId);
    if (!token && !storedOwnerToken) {
      setIncident(null);
      setLoadError('Missing invite token.');
      return;
    }
    setLoading(true);
    setLoadError(null);
    try {
      const res = await getIncident(incidentId, token, storedOwnerToken, sessionId);
      setIncident(res.incident);
    } catch (err) {
      setIncident(null);
      setLoadError((err as Error).message);
    } finally {
      setLoading(false);
    }
  }, [incidentId, token, sessionId]);

  useEffect(() => {
    if (!incidentId) return;
    setParticipantId(getStoredParticipantId(incidentId));
    setOwnerToken(getStoredOwnerToken(incidentId));
    void loadIncident();
  }, [incidentId, loadIncident]);

  useEffect(() => {
    const socketToken = token || ownerToken;
    if (!incidentId || !socketToken) return;
    const socket = io(config.apiUrl, { transports: ['websocket', 'polling'] });
    const subscribe = () => {
      socket.emit(INCIDENT_SOCKET_EVENTS.SUBSCRIBE, { incidentId, token: socketToken, sessionId });
    };
    socket.on('connect', subscribe);
    socket.on(INCIDENT_SOCKET_EVENTS.EVENT, (event: PublicIncidentEvent) => {
      setIncident((prev) => (prev ? applyIncidentEvent(prev, event, Boolean(ownerToken)) : prev));
    });
    return () => {
      socket.emit(INCIDENT_SOCKET_EVENTS.UNSUBSCRIBE, { incidentId });
      socket.disconnect();
    };
  }, [incidentId, token, ownerToken, sessionId, participantId]);

  async function handleCreate(e: FormEvent) {
    e.preventDefault();
    if (creating) return;
    setActionError(null);
    setCreating(true);
    try {
      const res = await createIncident({
        name: incidentName,
        displayName: ownerName || undefined,
        sessionId,
      });
      setStoredParticipantId(res.incident.incidentId, res.participantId);
      setStoredOwnerToken(res.incident.incidentId, res.ownerToken);
      setCreatedResult(res);
    } catch (err) {
      setActionError((err as Error).message);
    } finally {
      setCreating(false);
    }
  }

  async function handleCopy() {
    if (!createdResult) return;
    const fullUrl = `${window.location.origin}${createdResult.inviteLink}`;
    await navigator.clipboard.writeText(fullUrl);
    setCopied(true);
    setTimeout(() => setCopied(false), 2000);
  }

  async function handleJoin(e: FormEvent) {
    e.preventDefault();
    if (!incidentId || (!config.bugDuplicateJoin && (joining || joiningRef.current))) return;
    if (!config.bugDuplicateJoin) joiningRef.current = true;
    setActionError(null);
    setJoining(true);
    try {
      const res = await joinIncident({
        incidentId,
        token,
        displayName,
        sessionId,
      });
      setStoredParticipantId(incidentId, res.participant.participantId);
      setParticipantId(res.participant.participantId);
      setIncident(res.incident);
    } catch (err) {
      setActionError((err as Error).message);
    } finally {
      joiningRef.current = false;
      setJoining(false);
    }
  }

  async function handleLeave() {
    if (!incidentId || acting) return;
    setActionError(null);
    setActing(true);
    try {
      const res = await leaveIncident({
        incidentId,
        token,
        sessionId,
      });
      setStoredParticipantId(incidentId, null);
      setParticipantId(null);
      setIncident(res.incident);
    } catch (err) {
      setActionError((err as Error).message);
    } finally {
      setActing(false);
    }
  }

  async function handleEnd() {
    if (!incidentId || !ownerToken || acting) return;
    setActionError(null);
    setActing(true);
    try {
      const res = await endIncident({
        incidentId,
        ownerToken,
        token,
      });
      setIncident(res.incident);
    } catch (err) {
      setActionError((err as Error).message);
    } finally {
      setActing(false);
    }
  }

  const fullIncident = incident && isFullIncident(incident) ? incident : null;
  const currentParticipant = fullIncident?.participants.find((p) => p.participantId === participantId) ?? null;
  const isOwner = Boolean(ownerToken);
  const isEnded = incident?.status === 'ended';

  // Read-only drone telemetry from existing store (never stored in incident state).
  const devices = useTelemetryStore((s) => s.devices);
  const setDevices = useTelemetryStore((s) => s.setDevices);
  const telemetryData = useTelemetryStore((s) => s.data);
  const selectedDeviceId = useTelemetryStore((s) => s.selectedDeviceId);
  const selectDevice = useTelemetryStore((s) => s.select);
  const { now, socketConnected, getFreshness } = useFreshness();

  useEffect(() => {
    if (!incidentId || !incident || isEnded) return;
    socketClient.connect(config.apiUrl, config.orgId);
    const unsubscribe = socketClient.subscribe(DEVICES_TOPIC, (payload) => {
      if (Array.isArray(payload)) setDevices(payload as DeviceInfo[]);
    });
    apiFetch<{ devices: DeviceInfo[] }>('/api/devices')
      .then((res) => {
        if (useTelemetryStore.getState().devices.length === 0) setDevices(res.devices);
      })
      .catch(() => undefined);
    return () => {
      unsubscribe();
      socketClient.disconnect();
    };
  }, [incidentId, Boolean(incident), isEnded, setDevices]);

  useDeviceSubscriptions(incident && !isEnded ? devices : [], config.orgId);

  const droneMarkers = useMemo<MapMarker[]>(() => {
    if (isEnded) return [];
    return devices
      .filter((d) => d.type === 'drone')
      .flatMap((d, idx) => {
        const dd = telemetryData[d.id];
        const pos = dd?.global_position?.position;
        if (!pos || !Number.isFinite(pos.latitude) || !Number.isFinite(pos.longitude)) return [];
        return [
          {
            id: d.id,
            label: d.name,
            shortLabel: `D${idx + 1}`,
            kind: 'drone' as const,
            location: { lat: pos.latitude, lng: pos.longitude },
            freshness: getFreshness(getLastTelemetryTimestamp(dd)),
          },
        ];
      });
  }, [isEnded, devices, telemetryData, now, socketConnected]);

  const mapMarkers = useMemo(() => {
    if (!fullIncident) return [];
    let renderedDrones = droneMarkers;
    if (config.bugDroneSwap) {
      const d1 = droneMarkers.find((d) => d.id === 'drone-1');
      const d2 = droneMarkers.find((d) => d.id === 'drone-2');
      if (d1 && d2) {
        renderedDrones = droneMarkers.map((d) => {
          if (d.id === 'drone-1') return { ...d, location: d2.location };
          if (d.id === 'drone-2') return { ...d, location: d1.location };
          return d;
        });
      }
    }
    const list: MapMarker[] = [
      { id: 'incident-point', label: fullIncident.name, kind: 'incident', location: fullIncident.location },
      ...fullIncident.participants.map((p) => ({
        id: p.participantId,
        label: p.displayName,
        kind: 'participant' as const,
        location: p.location,
      })),
      ...renderedDrones,
    ];
    return projectMarkers(list);
  }, [fullIncident, droneMarkers]);

  const selectedDrone = useMemo(() => {
    if (!selectedDeviceId) return null;
    return devices.find((d) => d.id === selectedDeviceId && d.type === 'drone') ?? null;
  }, [devices, selectedDeviceId]);

  const selectedDroneData = selectedDrone ? telemetryData[selectedDrone.id] : undefined;
  const selectedDroneFreshness = selectedDrone
    ? getFreshness(getLastTelemetryTimestamp(selectedDroneData))
    : null;
  const selectedDroneWarnings = selectedDrone
    ? getDroneWarnings({
        batteryPercent: selectedDroneData?.battery?.percent,
        freshness: selectedDroneFreshness,
      })
    : [];

  const fmtNum = (v: number | undefined, unit: string, digits = 1): string =>
    typeof v === 'number' && Number.isFinite(v) ? `${v.toFixed(digits)}${unit}` : '—';
  const fmtBool = (v: boolean | undefined): string =>
    typeof v === 'boolean' ? (v ? 'Yes' : 'No') : 'Unavailable';
  const fmtTime = (v: number | undefined): string =>
    typeof v === 'number' && Number.isFinite(v) ? new Date(v).toLocaleTimeString() : 'Unavailable';

  const projectedPins = useMemo(() => {
    if (!fullIncident || !fullIncident.pins || fullIncident.pins.length === 0) return [];
    const boundsPoints = mapMarkers.map((m) => m.location);
    const bounds = computeBounds([...boundsPoints, ...fullIncident.pins.map((p) => p.location)]);
    return fullIncident.pins.map((p) => {
      const pt = projectToSvg(p.location, bounds, { width: SVG_W, height: SVG_H, pad: SVG_EDGE_PAD });
      return { ...p, x: pt.x, y: pt.y };
    });
  }, [fullIncident, mapMarkers]);

  async function handleSendMessage(e: FormEvent) {
    e.preventDefault();
    if (!incidentId || !currentParticipant || !chatText.trim() || acting) return;
    setActionError(null);
    setActing(true);
    try {
      const eventId = `chat_${crypto.randomUUID()}`;
      const res = await sendIncidentMessage({
        incidentId,
        token,
        sessionId,
        eventId,
        toParticipantIds: selectedRecipients.length > 0 ? selectedRecipients : undefined,
        text: chatText.trim(),
      });
      setChatText('');
      setIncident((prev) => {
        if (!prev || !isFullIncident(prev)) return prev;
        const existing = prev.messages ?? [];
        if (existing.some((m) => m.eventId === res.message.eventId)) return prev;
        return { ...prev, messages: [...existing, res.message] };
      });
    } catch (err) {
      setActionError((err as Error).message);
    } finally {
      setActing(false);
    }
  }

  async function handleAddPin(e: FormEvent) {
    e.preventDefault();
    if (!incidentId || !currentParticipant || !pinLabel.trim() || acting) return;
    setActionError(null);
    setActing(true);
    try {
      const eventId = `pin_${crypto.randomUUID()}`;
      const res = await addIncidentPin({
        incidentId,
        token,
        sessionId,
        eventId,
        label: pinLabel.trim(),
        location: currentParticipant.location,
      });
      setPinLabel('');
      setIncident((prev) => {
        if (!prev || !isFullIncident(prev)) return prev;
        const existing = prev.pins ?? [];
        if (existing.some((p) => p.id === res.pin.id)) return prev;
        return { ...prev, pins: [...existing, res.pin] };
      });
    } catch (err) {
      setActionError((err as Error).message);
    } finally {
      setActing(false);
    }
  }

  async function handleMoveMarker() {
    if (!incidentId || !currentParticipant || acting) return;
    setActionError(null);
    setActing(true);
    try {
      const nextLocation: LatLng = {
        lat: Number((currentParticipant.location.lat + (Math.random() - 0.5) * 0.001).toFixed(6)),
        lng: Number((currentParticipant.location.lng + (Math.random() - 0.5) * 0.001).toFixed(6)),
      };
      const res = await updateIncidentLocation({
        incidentId,
        token,
        sessionId,
        location: nextLocation,
      });
      setIncident(res.incident);
    } catch (err) {
      setActionError((err as Error).message);
    } finally {
      setActing(false);
    }
  }

  return (
    <div className="incident-shell">
      <header className="cockpit-top">
        <div className="brand">FlytBase Incident</div>
        <div className="top-right">
          <Link className="dashboard-link" to="/">
            ← Cockpit
          </Link>
        </div>
      </header>

      <main className="incident-main">
        {isCreateMode ? (
          <section className="panel incident-card">
            <h1>Create Incident</h1>
            <form className="incident-form" onSubmit={handleCreate}>
              <label className="incident-label">
                Incident name
                <input
                  className="incident-input"
                  type="text"
                  value={incidentName}
                  onChange={(e) => setIncidentName(e.target.value)}
                  placeholder="e.g. Sector 7 Search"
                  required
                />
              </label>
              <label className="incident-label">
                Your display name (optional)
                <input
                  className="incident-input"
                  type="text"
                  value={ownerName}
                  onChange={(e) => setOwnerName(e.target.value)}
                  placeholder="Owner"
                />
              </label>
              {actionError && <p className="incident-error">{actionError}</p>}
              <button className="btn btn-primary" type="submit" disabled={creating || !incidentName.trim()}>
                {creating ? 'Creating…' : 'Create Incident'}
              </button>
            </form>

            {createdResult && (
              <div className="incident-invite-box">
                <h2>Invite Link</h2>
                <code className="incident-invite-code">{createdResult.inviteLink}</code>
                <div className="incident-actions">
                  <button className="btn btn-small" type="button" onClick={handleCopy}>
                    {copied ? 'Copied' : 'Copy link'}
                  </button>
                  <Link className="btn btn-primary btn-small" to={createdResult.inviteLink}>
                    Open incident →
                  </Link>
                </div>
              </div>
            )}
          </section>
        ) : loading && !incident ? (
          <section className="panel incident-card">
            <p className="muted">Loading incident…</p>
          </section>
        ) : loadError || !incident ? (
          <section className="panel incident-card">
            <h1>Unable to open incident</h1>
            <p className="incident-error">{loadError ?? 'Incident not found.'}</p>
            <Link className="btn btn-small" to="/incident/new">
              Create new incident
            </Link>
          </section>
        ) : (
          <section className="panel incident-card">
            <div className="incident-header">
              <div>
                <h1>{fullIncident ? fullIncident.name : 'Incident Ended'}</h1>
                <div className="muted">ID: {incident.incidentId}</div>
              </div>
              <span className={`pill ${isEnded ? 'pill-unknown' : 'pill-open'}`}>
                {isEnded ? 'Ended' : 'Active'}
              </span>
            </div>

            {isEnded && (
              <div className="incident-ended-banner">
                This incident has ended. Joins and actions are disabled.
              </div>
            )}

            {actionError && <p className="incident-error">{actionError}</p>}

            {!isEnded && !currentParticipant && (
              <form className="incident-form" onSubmit={handleJoin}>
                <label className="incident-label">
                  Display name
                  <input
                    className="incident-input"
                    type="text"
                    value={displayName}
                    onChange={(e) => setDisplayName(e.target.value)}
                    placeholder="Enter your name"
                    required
                  />
                </label>
                <button
                  className="btn btn-primary"
                  type="submit"
                  disabled={(!config.bugDuplicateJoin && joining) || !displayName.trim()}
                >
                  {joining ? 'Joining…' : 'Join Incident'}
                </button>
              </form>
            )}

            {fullIncident && (
              <>
                <div className="incident-participants">
                  <h2>Participants ({fullIncident.participants.length})</h2>
                  <ul className="device-list">
                    {fullIncident.participants.map((p) => (
                      <li key={p.participantId} className="device-row">
                        <div className="device-main">
                          <span className="device-name">
                            {p.displayName}
                            {p.participantId === participantId ? ' (You)' : ''}
                          </span>
                          <span className="device-sub">
                            {p.location.lat.toFixed(5)}, {p.location.lng.toFixed(5)}
                          </span>
                        </div>
                        {p.isOwner && <span className="pill pill-open">Owner</span>}
                      </li>
                    ))}
                  </ul>
                </div>

                <div className="incident-map-box">
                  <div className="panel-title">
                    <h2>Shared Map</h2>
                    {!isEnded && currentParticipant && (
                      <button className="btn btn-small" type="button" onClick={handleMoveMarker} disabled={acting}>
                        Move my marker
                      </button>
                    )}
                  </div>
                  <svg
                    className="incident-svg"
                    viewBox={`0 0 ${SVG_W} ${SVG_H}`}
                    preserveAspectRatio="xMidYMid meet"
                    role="img"
                    aria-label="Shared incident map"
                  >
                    {mapMarkers.map((m) => (
                      <g
                        key={m.id}
                        data-testid={m.kind === 'drone' ? 'drone-marker' : undefined}
                        data-device-id={m.kind === 'drone' ? m.id : undefined}
                        data-lat={m.kind === 'drone' ? String(m.location.lat) : undefined}
                        data-lng={m.kind === 'drone' ? String(m.location.lng) : undefined}
                        transform={`translate(${m.x}, ${m.y})`}
                        onClick={() => {
                          setActiveMarkerId((prev) => (prev === m.id ? null : m.id));
                          if (m.kind === 'drone') selectDevice(m.id);
                        }}
                        style={{ cursor: 'pointer' }}
                      >
                        <title>
                          {m.label} ({m.location.lat.toFixed(5)}, {m.location.lng.toFixed(5)})
                          {m.freshness ? ` · ${m.freshness}` : ''}
                        </title>
                        {m.kind === 'incident' ? (
                          <polygon points="0,-7 7,0 0,7 -7,0" fill="#f8473a" />
                        ) : m.kind === 'drone' ? (
                          <>
                            {selectedDeviceId === m.id && (
                              <circle r="10" fill="none" stroke="#6d8ad3" strokeWidth="2" />
                            )}
                            <polygon points="0,-6 6,5 -6,5" fill="#fdb022" />
                            {m.freshness && (
                              <circle
                                cx="-8"
                                cy="-4"
                                r="4"
                                fill={FRESHNESS_COLORS[m.freshness]}
                                stroke="#111113"
                                strokeWidth="1"
                              />
                            )}
                          </>
                        ) : (
                          <circle data-testid="participant-marker" r="5" fill="#6d8ad3" />
                        )}
                        {m.shortLabel && (
                          <text x="9" y={m.labelDy} fontSize="9" fill="#ffffffd6">
                            {m.shortLabel}
                          </text>
                        )}
                      </g>
                    ))}
                    {projectedPins.map((pin) => (
                      <g key={pin.id} transform={`translate(${pin.x}, ${pin.y})`}>
                        <title>
                          Pin: {pin.label} ({pin.location.lat.toFixed(5)}, {pin.location.lng.toFixed(5)})
                        </title>
                        <rect
                          data-testid="map-pin"
                          data-event-id={pin.eventId}
                          x="-4"
                          y="-4"
                          width="8"
                          height="8"
                          fill="#a855f7"
                          stroke="#111113"
                          strokeWidth="1"
                        />
                      </g>
                    ))}
                  </svg>
                  {activeMarkerId && (() => {
                    const active = mapMarkers.find((m) => m.id === activeMarkerId);
                    return active ? (
                      <div className="muted" style={{ fontSize: 12 }}>
                        {active.label}: {active.location.lat.toFixed(5)}, {active.location.lng.toFixed(5)}
                      </div>
                    ) : null;
                  })()}
                  <div className="incident-legend">
                    <span>◆ Incident ({fullIncident.location.lat.toFixed(5)}, {fullIncident.location.lng.toFixed(5)})</span>
                    <span>● Participant</span>
                    {!isEnded && <span>▲ Drone ({droneMarkers.length})</span>}
                  </div>
                  {!isEnded && droneMarkers.length > 0 && (
                    <ul className="incident-drone-list">
                      {droneMarkers.map((d) => (
                        <li
                          key={d.id}
                          className={`incident-drone-row${selectedDeviceId === d.id ? ' selected' : ''}`}
                          data-device-id={d.id}
                          onClick={() => selectDevice(d.id)}
                        >
                          <span>
                            {d.shortLabel} {d.label}: {d.location.lat.toFixed(5)}, {d.location.lng.toFixed(5)}
                          </span>
                          {d.freshness && (
                            <span className={`freshness-badge freshness-${d.freshness.toLowerCase()}`}>
                              {d.freshness}
                            </span>
                          )}
                        </li>
                      ))}
                    </ul>
                  )}
                  {!isEnded && selectedDrone && (
                    <section
                      className="incident-drone-detail"
                      data-testid="drone-detail-panel"
                      data-device-id={selectedDrone.id}
                    >
                      <div className="panel-title">
                        <h3>
                          {selectedDrone.name} <span className="muted">({selectedDrone.id})</span>
                        </h3>
                        {selectedDroneFreshness && (
                          <span className={`freshness-badge freshness-${selectedDroneFreshness.toLowerCase()}`}>
                            {selectedDroneFreshness}
                          </span>
                        )}
                      </div>
                      {selectedDroneWarnings.length > 0 && (
                        <div className="incident-drone-warnings" data-testid="drone-warnings">
                          {selectedDroneWarnings.map((w) => (
                            <span key={w} className="incident-warning-pill">
                              {w}
                            </span>
                          ))}
                        </div>
                      )}
                      <dl className="incident-detail-grid">
                        <div className="incident-detail-row">
                          <dt>Flight Status</dt>
                          <dd>{selectedDroneData?.flight_status?.flight_status ?? 'Unavailable'}</dd>
                        </div>
                        <div className="incident-detail-row">
                          <dt>Mode</dt>
                          <dd>{selectedDroneData?.flight_status?.mode ?? 'Unavailable'}</dd>
                        </div>
                        <div className="incident-detail-row">
                          <dt>In Air</dt>
                          <dd>{fmtBool(selectedDroneData?.flight_status?.in_air)}</dd>
                        </div>
                        <div className="incident-detail-row">
                          <dt>Armed</dt>
                          <dd>{fmtBool(selectedDroneData?.flight_status?.armed)}</dd>
                        </div>
                        <div className="incident-detail-row">
                          <dt>Battery</dt>
                          <dd>{fmtNum(selectedDroneData?.battery?.percent, '%', 0)}</dd>
                        </div>
                        <div className="incident-detail-row">
                          <dt>Voltage</dt>
                          <dd>{fmtNum(selectedDroneData?.battery?.voltage, ' V', 2)}</dd>
                        </div>
                        <div className="incident-detail-row">
                          <dt>Battery Temp</dt>
                          <dd>{fmtNum(selectedDroneData?.battery?.temperature, ' °C', 1)}</dd>
                        </div>
                        <div className="incident-detail-row">
                          <dt>Remaining Time</dt>
                          <dd>{fmtNum(selectedDroneData?.battery?.remaining_flight_time, ' s', 0)}</dd>
                        </div>
                        <div className="incident-detail-row">
                          <dt>Latitude</dt>
                          <dd>{fmtNum(selectedDroneData?.global_position?.position.latitude, '', 5)}</dd>
                        </div>
                        <div className="incident-detail-row">
                          <dt>Longitude</dt>
                          <dd>{fmtNum(selectedDroneData?.global_position?.position.longitude, '', 5)}</dd>
                        </div>
                        <div className="incident-detail-row">
                          <dt>Alt RLT/AGL</dt>
                          <dd>{fmtNum(selectedDroneData?.global_position?.position.height, ' m', 1)}</dd>
                        </div>
                        <div className="incident-detail-row">
                          <dt>Alt ASL</dt>
                          <dd>{fmtNum(selectedDroneData?.global_position?.position.elevation, ' m', 1)}</dd>
                        </div>
                        <div className="incident-detail-row">
                          <dt>GPS Sats</dt>
                          <dd>{fmtNum(selectedDroneData?.global_position?.position.gps_satellites, '', 0)}</dd>
                        </div>
                        <div className="incident-detail-row">
                          <dt>H-Speed</dt>
                          <dd>{fmtNum(selectedDroneData?.global_position?.speed.horizontal, ' m/s', 1)}</dd>
                        </div>
                        <div className="incident-detail-row">
                          <dt>V-Speed</dt>
                          <dd>{fmtNum(selectedDroneData?.global_position?.speed.vertical, ' m/s', 1)}</dd>
                        </div>
                        <div className="incident-detail-row">
                          <dt>Home Dist</dt>
                          <dd>{fmtNum(selectedDroneData?.global_position?.home_position.distance, ' m', 0)}</dd>
                        </div>
                        <div className="incident-detail-row">
                          <dt>Roll</dt>
                          <dd>{fmtNum(selectedDroneData?.attitude?.roll, '°', 1)}</dd>
                        </div>
                        <div className="incident-detail-row">
                          <dt>Pitch</dt>
                          <dd>{fmtNum(selectedDroneData?.attitude?.pitch, '°', 1)}</dd>
                        </div>
                        <div className="incident-detail-row">
                          <dt>Heading (Yaw)</dt>
                          <dd>{fmtNum(selectedDroneData?.attitude?.yaw, '°', 0)}</dd>
                        </div>
                        <div className="incident-detail-row">
                          <dt>Heartbeat</dt>
                          <dd>
                            {selectedDroneData?.heartbeat
                              ? selectedDroneData.heartbeat.connected
                                ? 'Connected'
                                : 'Disconnected'
                              : 'Unavailable'}
                          </dd>
                        </div>
                        <div className="incident-detail-row">
                          <dt>Last Heartbeat</dt>
                          <dd>{fmtTime(selectedDroneData?.heartbeat?.device_heartbeat_timestamp)}</dd>
                        </div>
                        <div className="incident-detail-row">
                          <dt>Last Position</dt>
                          <dd>{fmtTime(selectedDroneData?.global_position?.timestamp)}</dd>
                        </div>
                        <div className="incident-detail-row">
                          <dt>Video Enabled</dt>
                          <dd>
                            {selectedDroneData?.video
                              ? selectedDroneData.video.enabled
                                ? 'On'
                                : 'Off'
                              : 'Unavailable'}
                          </dd>
                        </div>
                      </dl>
                      <VideoTile />
                    </section>
                  )}
                </div>
              </>
            )}

            {fullIncident && (
              <div className="incident-collab-grid">
                <section className="incident-chat-box" data-testid="incident-chat">
                  <h3>Chat</h3>
                  <ul className="incident-chat-list" data-testid="chat-messages">
                    {(fullIncident.messages ?? []).map((msg) => {
                      const fromName =
                        fullIncident.participants.find((p) => p.participantId === msg.fromParticipantId)
                          ?.displayName ?? msg.fromParticipantId;
                      const recipientIds =
                        Array.isArray(msg.toParticipantIds) && msg.toParticipantIds.length > 0
                          ? msg.toParticipantIds
                          : msg.toParticipantId
                            ? [msg.toParticipantId]
                            : [];
                      const isRestricted = recipientIds.length > 0;
                      const toLabel = isRestricted
                        ? `to ${recipientIds
                            .map(
                              (rid) =>
                                fullIncident.participants.find((p) => p.participantId === rid)
                                  ?.displayName ?? rid,
                            )
                            .join(', ')}`
                        : 'All';
                      return (
                        <li
                          key={msg.id}
                          className={`incident-chat-row${isRestricted ? ' direct' : ''}`}
                          data-testid="chat-message"
                          data-event-id={msg.eventId}
                          data-direct={isRestricted ? 'true' : 'false'}
                        >
                          <div className="muted" style={{ fontSize: 10 }}>
                            {fromName} → {toLabel}
                          </div>
                          <div className="incident-chat-text">
                            {parseMessageLinks(msg.text).map((part, idx) =>
                              part.kind === 'link' ? (
                                <a
                                  key={`${msg.id}-${idx}`}
                                  className="incident-chat-link"
                                  href={part.href}
                                  target="_blank"
                                  rel="noopener noreferrer"
                                >
                                  {part.value}
                                </a>
                              ) : (
                                <span key={`${msg.id}-${idx}`}>{part.value}</span>
                              ),
                            )}
                          </div>
                        </li>
                      );
                    })}
                  </ul>
                  {!isEnded && currentParticipant && (
                    <form className="incident-inline-form" onSubmit={handleSendMessage}>
                      <div className="incident-recipients" data-testid="chat-recipients">
                        <label className="incident-recipient-chip">
                          <input
                            type="checkbox"
                            checked={selectedRecipients.length === 0}
                            onChange={() => setSelectedRecipients([])}
                          />
                          All
                        </label>
                        {fullIncident.participants
                          .filter((p) => p.participantId !== currentParticipant.participantId)
                          .map((p) => {
                            const checked = selectedRecipients.includes(p.participantId);
                            return (
                              <label key={p.participantId} className="incident-recipient-chip">
                                <input
                                  type="checkbox"
                                  data-recipient-id={p.participantId}
                                  checked={checked}
                                  onChange={() =>
                                    setSelectedRecipients((prev) =>
                                      prev.includes(p.participantId)
                                        ? prev.filter((id) => id !== p.participantId)
                                        : [...prev, p.participantId],
                                    )
                                  }
                                />
                                {p.displayName}
                              </label>
                            );
                          })}
                      </div>
                      <input
                        className="incident-input"
                        type="text"
                        aria-label="Chat message"
                        value={chatText}
                        onChange={(e) => setChatText(e.target.value)}
                        placeholder="Message..."
                      />
                      <button className="btn btn-small" type="submit" disabled={acting || !chatText.trim()}>
                        Send
                      </button>
                    </form>
                  )}
                </section>

                <section className="incident-pin-box" data-testid="incident-pins">
                  <h3>Map Pins ({(fullIncident.pins ?? []).length})</h3>
                  <ul className="incident-chat-list" data-testid="pin-list">
                    {(fullIncident.pins ?? []).map((pin) => (
                      <li
                        key={pin.id}
                        className="incident-chat-row"
                        data-testid="pin-list-item"
                        data-event-id={pin.eventId}
                      >
                        <strong>{pin.label}</strong>{' '}
                        <span className="muted" style={{ fontSize: 10 }}>
                          {pin.location.lat.toFixed(5)}, {pin.location.lng.toFixed(5)}
                        </span>
                      </li>
                    ))}
                  </ul>
                  {!isEnded && currentParticipant && (
                    <form className="incident-inline-form" onSubmit={handleAddPin}>
                      <input
                        className="incident-input"
                        type="text"
                        aria-label="Pin label"
                        value={pinLabel}
                        onChange={(e) => setPinLabel(e.target.value)}
                        placeholder="Pin label..."
                      />
                      <button className="btn btn-small" type="submit" disabled={acting || !pinLabel.trim()}>
                        Place pin
                      </button>
                    </form>
                  )}
                </section>
              </div>
            )}

            {fullIncident && fullIncident.timeline && (
              <section className="incident-timeline-box" data-testid="incident-timeline">
                <h3>Timeline ({fullIncident.timeline.length})</h3>
                <ul className="incident-timeline-list" data-testid="timeline-list">
                  {fullIncident.timeline.map((ev) => {
                    const nameOf = (pid: string | undefined) =>
                      pid
                        ? fullIncident.participants.find((p) => p.participantId === pid)?.displayName ?? pid
                        : '—';
                    let actor = '—';
                    let summary = '';
                    switch (ev.type) {
                      case 'create':
                        actor = ev.payload.owner.displayName;
                        summary = `created "${ev.payload.name}"`;
                        break;
                      case 'join':
                        actor = ev.payload.displayName;
                        summary = 'joined incident';
                        break;
                      case 'leave':
                        actor = nameOf(ev.payload.participantId);
                        summary = 'left incident';
                        break;
                      case 'location':
                        actor = nameOf(ev.payload.participantId);
                        summary = `${ev.payload.location.lat.toFixed(5)}, ${ev.payload.location.lng.toFixed(5)}`;
                        break;
                      case 'chat_message': {
                        actor = nameOf(ev.payload.fromParticipantId);
                        const rids =
                          Array.isArray(ev.payload.toParticipantIds) && ev.payload.toParticipantIds.length > 0
                            ? ev.payload.toParticipantIds
                            : ev.payload.toParticipantId
                              ? [ev.payload.toParticipantId]
                              : [];
                        const prefix =
                          rids.length === 0 ? '[All] ' : `[DM→${rids.map((id) => nameOf(id)).join(', ')}] `;
                        summary = `${prefix}${ev.payload.text}`;
                        break;
                      }
                      case 'pin':
                        actor = nameOf(ev.payload.createdByParticipantId);
                        summary = `pin "${ev.payload.label}" (${ev.payload.location.lat.toFixed(5)}, ${ev.payload.location.lng.toFixed(5)})`;
                        break;
                      case 'end':
                        actor = nameOf(ev.payload.endedByParticipantId);
                        summary = 'ended incident';
                        break;
                    }
                    const hhmmss = new Date(ev.timestamp).toLocaleTimeString('en-GB', { hour12: false });
                    return (
                      <li
                        key={`${ev.seq}-${ev.type}`}
                        className="incident-timeline-row"
                        data-testid="timeline-entry"
                        data-seq={ev.seq}
                        data-type={ev.type}
                      >
                        <span className="muted">#{ev.seq}</span>
                        <span className="muted">{hhmmss}</span>
                        <span className="incident-timeline-type">{ev.type}</span>
                        <span>{actor}</span>
                        <span className="muted">{summary}</span>
                      </li>
                    );
                  })}
                </ul>
              </section>
            )}

            {!isEnded && (currentParticipant || isOwner) && (
              <div className="incident-actions">
                {currentParticipant && (
                  <button className="btn btn-ghost" type="button" onClick={handleLeave} disabled={acting}>
                    Leave
                  </button>
                )}
                {isOwner && (
                  <button className="btn btn-danger" type="button" onClick={handleEnd} disabled={acting}>
                    End Incident
                  </button>
                )}
              </div>
            )}
          </section>
        )}
      </main>
    </div>
  );
}
