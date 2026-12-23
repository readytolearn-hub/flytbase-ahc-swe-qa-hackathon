import type {
  CreateIncidentResponse,
  Incident,
  JoinIncidentResponse,
  LatLng,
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

export function getIncident(incidentId: string, token: string): Promise<{ incident: Incident }> {
  return apiFetch<{ incident: Incident }>(
    `/api/incidents/${encodeURIComponent(incidentId)}?token=${encodeURIComponent(token)}`,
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
  participantId?: string;
  sessionId?: string;
}): Promise<{ incident: Incident }> {
  return apiFetch<{ incident: Incident }>(
    `/api/incidents/${encodeURIComponent(params.incidentId)}/leave`,
    {
      method: 'POST',
      body: {
        token: params.token,
        participantId: params.participantId,
        sessionId: params.sessionId,
      },
    },
  );
}

export function updateIncidentLocation(params: {
  incidentId: string;
  token: string;
  participantId?: string;
  sessionId?: string;
  location: LatLng;
}): Promise<{ incident: Incident }> {
  return apiFetch<{ incident: Incident }>(
    `/api/incidents/${encodeURIComponent(params.incidentId)}/location`,
    {
      method: 'POST',
      body: {
        token: params.token,
        participantId: params.participantId,
        sessionId: params.sessionId,
        location: params.location,
      },
    },
  );
}

export function endIncident(params: {
  incidentId: string;
  token: string;
  participantId?: string;
  sessionId?: string;
}): Promise<{ incident: Incident }> {
  return apiFetch<{ incident: Incident }>(
    `/api/incidents/${encodeURIComponent(params.incidentId)}/end`,
    {
      method: 'POST',
      body: {
        token: params.token,
        participantId: params.participantId,
        sessionId: params.sessionId,
      },
    },
  );
}
