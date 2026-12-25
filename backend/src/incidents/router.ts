import { Router, type Request, type Response } from 'express';
import type { PublicIncidentEvent } from '@cockpit/protocol';
import { IncidentError, type IncidentStore } from './store.js';

export interface IncidentRouterDeps {
  store: IncidentStore;
  broadcastEvent: (incidentId: string, event: PublicIncidentEvent) => void;
  emitToParticipants: (
    incidentId: string,
    participantIds: string[],
    event: PublicIncidentEvent,
  ) => void;
  closeRoom: (incidentId: string) => void;
  bugEndKeepsAccess?: boolean;
}

function extractToken(req: Request): unknown {
  const bodyToken = req.body && typeof req.body === 'object' ? (req.body as { token?: unknown }).token : undefined;
  return bodyToken ?? req.get('x-incident-token') ?? req.query.token;
}

function extractOwnerToken(req: Request): unknown {
  const bodyOwnerToken =
    req.body && typeof req.body === 'object'
      ? (req.body as { ownerToken?: unknown }).ownerToken
      : undefined;
  return bodyOwnerToken ?? req.get('x-owner-token');
}

function extractSessionId(req: Request): unknown {
  const bodySession =
    req.body && typeof req.body === 'object'
      ? (req.body as { sessionId?: unknown }).sessionId
      : undefined;
  return bodySession ?? req.get('x-session-id') ?? req.query.sessionId;
}

function handleError(res: Response, err: unknown): void {
  if (err instanceof IncidentError) {
    res.status(err.statusCode).json({ error: err.message });
    return;
  }
  res.status(500).json({ error: (err as Error).message });
}

export function incidentRouter(deps: IncidentRouterDeps): Router {
  const router = Router();

  router.post('/', (req, res) => {
    try {
      const { name, displayName, sessionId } = (req.body ?? {}) as {
        name?: unknown;
        displayName?: unknown;
        sessionId?: unknown;
      };
      const result = deps.store.create({ name, displayName, sessionId });
      const inviteLink = `/incident/${result.incident.incidentId}?token=${encodeURIComponent(result.inviteToken)}`;
      res.status(201).json({
        incident: result.incident,
        inviteToken: result.inviteToken,
        ownerToken: result.ownerToken,
        participantId: result.participantId,
        inviteLink,
      });
    } catch (err) {
      handleError(res, err);
    }
  });

  router.get('/:incidentId', (req, res) => {
    try {
      const token = extractToken(req);
      const ownerToken = extractOwnerToken(req);
      const sessionId = extractSessionId(req);
      const incident = deps.store.get(req.params.incidentId, token, ownerToken, sessionId);
      res.json({ incident });
    } catch (err) {
      handleError(res, err);
    }
  });

  // Strict header-only owner auth for closed incident timeline (no query/body token accepted).
  router.get('/:incidentId/timeline', (req, res) => {
    try {
      const ownerToken = req.get('x-owner-token');
      const result = deps.store.getTimeline(req.params.incidentId, ownerToken);
      res.json(result);
    } catch (err) {
      handleError(res, err);
    }
  });

  router.post('/:incidentId/join', (req, res) => {
    try {
      const token = extractToken(req);
      const { displayName, sessionId } = (req.body ?? {}) as {
        displayName?: unknown;
        sessionId?: unknown;
      };
      const result = deps.store.join({
        incidentId: req.params.incidentId,
        token,
        displayName,
        sessionId,
      });
      if (result.event) {
        deps.broadcastEvent(req.params.incidentId, result.event);
      }
      res.json({ incident: result.incident, participant: result.participant });
    } catch (err) {
      handleError(res, err);
    }
  });

  router.post('/:incidentId/leave', (req, res) => {
    try {
      const token = extractToken(req);
      const { participantId, sessionId } = (req.body ?? {}) as {
        participantId?: unknown;
        sessionId?: unknown;
      };
      const result = deps.store.leave({
        incidentId: req.params.incidentId,
        token,
        participantId,
        sessionId,
      });
      deps.broadcastEvent(req.params.incidentId, result.event);
      res.json({ incident: result.incident });
    } catch (err) {
      handleError(res, err);
    }
  });

  router.post('/:incidentId/location', (req, res) => {
    try {
      const token = extractToken(req);
      const { participantId, sessionId, location } = (req.body ?? {}) as {
        participantId?: unknown;
        sessionId?: unknown;
        location?: unknown;
      };
      const result = deps.store.updateLocation({
        incidentId: req.params.incidentId,
        token,
        participantId,
        sessionId,
        location,
      });
      deps.broadcastEvent(req.params.incidentId, result.event);
      res.json({ incident: result.incident });
    } catch (err) {
      handleError(res, err);
    }
  });

  router.post('/:incidentId/end', (req, res) => {
    try {
      const token = extractToken(req);
      const ownerToken = extractOwnerToken(req);
      const { participantId, sessionId } = (req.body ?? {}) as {
        participantId?: unknown;
        sessionId?: unknown;
      };
      const result = deps.store.end({
        incidentId: req.params.incidentId,
        token,
        ownerToken,
        participantId,
        sessionId,
      });
      deps.broadcastEvent(req.params.incidentId, result.event);
      if (!deps.bugEndKeepsAccess) {
        deps.closeRoom(req.params.incidentId);
      }
      res.json({ incident: result.incident });
    } catch (err) {
      handleError(res, err);
    }
  });

  router.post('/:incidentId/messages', (req, res) => {
    try {
      const token = extractToken(req);
      const sessionId = extractSessionId(req);
      const { eventId, toParticipantId, toParticipantIds, text } = (req.body ?? {}) as {
        eventId?: unknown;
        toParticipantId?: unknown;
        toParticipantIds?: unknown;
        text?: unknown;
      };
      const result = deps.store.addMessage({
        incidentId: req.params.incidentId,
        token,
        sessionId,
        eventId,
        toParticipantId,
        toParticipantIds,
        text,
      });
      if (result.event) {
        if (result.recipientIds) {
          deps.emitToParticipants(req.params.incidentId, result.recipientIds, result.event);
        } else {
          deps.broadcastEvent(req.params.incidentId, result.event);
        }
      }
      res.json({ message: result.message });
    } catch (err) {
      handleError(res, err);
    }
  });

  router.post('/:incidentId/pins', (req, res) => {
    try {
      const token = extractToken(req);
      const sessionId = extractSessionId(req);
      const { eventId, label, location } = (req.body ?? {}) as {
        eventId?: unknown;
        label?: unknown;
        location?: unknown;
      };
      const result = deps.store.addPin({
        incidentId: req.params.incidentId,
        token,
        sessionId,
        eventId,
        label,
        location,
      });
      if (result.event) {
        deps.broadcastEvent(req.params.incidentId, result.event);
      }
      res.json({ pin: result.pin });
    } catch (err) {
      handleError(res, err);
    }
  });

  return router;
}
