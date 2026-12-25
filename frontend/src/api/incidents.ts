import type {
  ChatMessage,
  CreateIncidentResponse,
  EndedIncidentSummary,
  Incident,
  JoinIncidentResponse,
  LatLng,
  MapPin,
} from '@cockpit/protocol';
import { apiFetch } from './client';

const SESSION_KEY = 'incident_session_id';

export function getOrCreateSessionId(): string {
  let id = sessionStorage.getItem(SESSION_KEY);
  if (!id) {
    id = typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
      ? crypto.randomUUID()
      : `sess_${Math.random().toString(36).slice(2)}${Date.now().toString(36)}`;
    sessionStorage.setItem(SESSION_KEY, id);
  }
  return id;
}

export function getStoredParticipantId(incidentId: string): string | null {
  return sessionStorage.getItem(`incident_participant_${incidentId}`);
}

export function setStoredParticipantId(incidentId: string, participantId: string | null): void {
  const key = `incident_participant_${incidentId}`;
  if (participantId) sessionStorage.setItem(key, participantId);
  else sessionStorage.removeItem(key);
}

export function getStoredOwnerToken(incidentId: string): string | null {
  return localStorage.getItem(`incident_owner_token_${incidentId}`);
}

export function setStoredOwnerToken(incidentId: string, ownerToken: string | null): void {
  const key = `incident_owner_token_${incidentId}`;
  if (ownerToken) localStorage.setItem(key, ownerToken);
  else localStorage.removeItem(key);
}

export function createIncident(params: {
  name: string;
  displayName?: string;
  sessionId: string;
}): Promise<CreateIncidentResponse> {
  return apiFetch<CreateIncidentResponse>('/api/incidents', {
    method: 'POST',
    body: params,
  });
}

export function getIncident(
  incidentId: string,
  token: string,
  ownerToken?: string | null,
  sessionId?: string | null,
): Promise<{ incident: Incident | EndedIncidentSummary }> {
  const headers: Record<string, string> = {};
  if (ownerToken) headers['x-owner-token'] = ownerToken;
  if (sessionId) headers['x-session-id'] = sessionId;
  return apiFetch<{ incident: Incident | EndedIncidentSummary }>(
    `/api/incidents/${encodeURIComponent(incidentId)}?token=${encodeURIComponent(token)}`,
    { headers },
  );
}

export function joinIncident(params: {
  incidentId: string;
  token: string;
  displayName: string;
  sessionId: string;
}): Promise<JoinIncidentResponse> {
  return apiFetch<JoinIncidentResponse>(
    `/api/incidents/${encodeURIComponent(params.incidentId)}/join`,
    {
      method: 'POST',
      body: {
        token: params.token,
        displayName: params.displayName,
        sessionId: params.sessionId,
      },
    },
  );
}

export function leaveIncident(params: {
  incidentId: string;
  token: string;
  sessionId: string;
}): Promise<{ incident: Incident }> {
  return apiFetch<{ incident: Incident }>(
    `/api/incidents/${encodeURIComponent(params.incidentId)}/leave`,
    {
      method: 'POST',
      body: {
        token: params.token,
        sessionId: params.sessionId,
      },
    },
  );
}

export function updateIncidentLocation(params: {
  incidentId: string;
  token: string;
  sessionId: string;
  location: LatLng;
}): Promise<{ incident: Incident }> {
  return apiFetch<{ incident: Incident }>(
    `/api/incidents/${encodeURIComponent(params.incidentId)}/location`,
    {
      method: 'POST',
      body: {
        token: params.token,
        sessionId: params.sessionId,
        location: params.location,
      },
    },
  );
}

export function endIncident(params: {
  incidentId: string;
  ownerToken: string;
  token?: string;
}): Promise<{ incident: Incident }> {
  return apiFetch<{ incident: Incident }>(
    `/api/incidents/${encodeURIComponent(params.incidentId)}/end`,
    {
      method: 'POST',
      body: {
        ownerToken: params.ownerToken,
        token: params.token,
      },
    },
  );
}

export function sendIncidentMessage(params: {
  incidentId: string;
  token: string;
  sessionId: string;
  eventId: string;
  toParticipantId?: string | null;
  toParticipantIds?: string[];
  text: string;
}): Promise<{ message: ChatMessage }> {
  return apiFetch<{ message: ChatMessage }>(
    `/api/incidents/${encodeURIComponent(params.incidentId)}/messages`,
    {
      method: 'POST',
      body: {
        token: params.token,
        sessionId: params.sessionId,
        eventId: params.eventId,
        toParticipantId: params.toParticipantId ?? undefined,
        toParticipantIds: params.toParticipantIds ?? undefined,
        text: params.text,
      },
    },
  );
}

export function addIncidentPin(params: {
  incidentId: string;
  token: string;
  sessionId: string;
  eventId: string;
  label: string;
  location: LatLng;
}): Promise<{ pin: MapPin }> {
  return apiFetch<{ pin: MapPin }>(
    `/api/incidents/${encodeURIComponent(params.incidentId)}/pins`,
    {
      method: 'POST',
      body: {
        token: params.token,
        sessionId: params.sessionId,
        eventId: params.eventId,
        label: params.label,
        location: params.location,
      },
    },
  );
}
