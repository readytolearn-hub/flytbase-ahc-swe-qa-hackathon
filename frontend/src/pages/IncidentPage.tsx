import { useCallback, useEffect, useMemo, useState, type FormEvent } from 'react';
import { Link, useParams, useSearchParams } from 'react-router-dom';
import { io } from 'socket.io-client';
import {
  INCIDENT_SOCKET_EVENTS,
  type CreateIncidentResponse,
  type Incident,
  type PublicIncidentEvent,
} from '@cockpit/protocol';
import {
  createIncident,
  endIncident,
  getIncident,
  getOrCreateSessionId,
  getStoredParticipantId,
  joinIncident,
  leaveIncident,
  setStoredParticipantId,
} from '../api/incidents';
import { config } from '../config';

function applyIncidentEvent(prev: Incident, event: PublicIncidentEvent): Incident {
  if (event.incidentId !== prev.incidentId || event.seq <= prev.seq) return prev;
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
            },
          ];
      return { ...prev, seq: event.seq, participants };
    }
    case 'leave':
      return {
        ...prev,
        seq: event.seq,
        participants: prev.participants.filter((p) => p.participantId !== event.payload.participantId),
      };
    case 'end':
      return {
        ...prev,
        seq: event.seq,
        status: 'ended',
        endedAt: event.timestamp,
      };
    default:
      return { ...prev, seq: event.seq };
  }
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
  const [incident, setIncident] = useState<Incident | null>(null);
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [displayName, setDisplayName] = useState('');
  const [joining, setJoining] = useState(false);
  const [acting, setActing] = useState(false);
  const [participantId, setParticipantId] = useState<string | null>(() =>
    incidentId ? getStoredParticipantId(incidentId) : null,
  );

  const loadIncident = useCallback(async () => {
    if (!incidentId) return;
    if (!token) {
      setIncident(null);
      setLoadError('Missing invite token.');
      return;
    }
    setLoading(true);
    setLoadError(null);
    try {
      const res = await getIncident(incidentId, token);
      setIncident(res.incident);
    } catch (err) {
      setIncident(null);
      setLoadError((err as Error).message);
    } finally {
      setLoading(false);
    }
  }, [incidentId, token]);

  useEffect(() => {
    if (!incidentId) return;
    setParticipantId(getStoredParticipantId(incidentId));
    void loadIncident();
  }, [incidentId, loadIncident]);

  useEffect(() => {
    if (!incidentId || !token) return;
    const socket = io(config.apiUrl, { transports: ['websocket', 'polling'] });
    const subscribe = () => {
      socket.emit(INCIDENT_SOCKET_EVENTS.SUBSCRIBE, { incidentId, token });
    };
    socket.on('connect', subscribe);
    socket.on(INCIDENT_SOCKET_EVENTS.EVENT, (event: PublicIncidentEvent) => {
      setIncident((prev) => (prev ? applyIncidentEvent(prev, event) : prev));
    });
    return () => {
      socket.emit(INCIDENT_SOCKET_EVENTS.UNSUBSCRIBE, { incidentId });
      socket.disconnect();
    };
  }, [incidentId, token]);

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
    if (!incidentId || joining) return;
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
        participantId: participantId ?? undefined,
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
    if (!incidentId || acting) return;
    setActionError(null);
    setActing(true);
    try {
      const res = await endIncident({
        incidentId,
        token,
        participantId: participantId ?? undefined,
        sessionId,
      });
      setIncident(res.incident);
    } catch (err) {
      setActionError((err as Error).message);
    } finally {
      setActing(false);
    }
  }

  const currentParticipant = incident?.participants.find((p) => p.participantId === participantId) ?? null;
  const isOwner = Boolean(incident && participantId && participantId === incident.ownerParticipantId);
  const isEnded = incident?.status === 'ended';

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
                <h1>{incident.name}</h1>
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
                <button className="btn btn-primary" type="submit" disabled={joining || !displayName.trim()}>
                  {joining ? 'Joining…' : 'Join Incident'}
                </button>
              </form>
            )}

            <div className="incident-participants">
              <h2>Participants ({incident.participants.length})</h2>
              <ul className="device-list">
                {incident.participants.map((p) => (
                  <li key={p.participantId} className="device-row">
                    <div className="device-main">
                      <span className="device-name">
                        {p.displayName}
                        {p.participantId === participantId ? ' (You)' : ''}
                      </span>
                    </div>
                    {p.isOwner && <span className="pill pill-open">Owner</span>}
                  </li>
                ))}
              </ul>
            </div>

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
