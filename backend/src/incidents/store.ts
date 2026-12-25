import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type {
  ChatMessage,
  EndedIncidentSummary,
  Incident,
  IncidentEvent,
  IncidentParticipant,
  LatLng,
  MapPin,
  PublicIncidentEvent,
} from '@cockpit/protocol';

const DEFAULT_INCIDENT_LOCATION: LatLng = { lat: 18.5613, lng: 73.6970 };

function mockLocationNear(center: LatLng): LatLng {
  const r1 = randomBytes(2).readUInt16BE(0) / 65535 - 0.5;
  const r2 = randomBytes(2).readUInt16BE(0) / 65535 - 0.5;
  return {
    lat: Number((center.lat + r1 * 0.004).toFixed(6)),
    lng: Number((center.lng + r2 * 0.004).toFixed(6)),
  };
}

function parseLatLng(raw: unknown): LatLng {
  if (!raw || typeof raw !== 'object') throw new IncidentError(400, 'invalid location');
  const { lat, lng } = raw as { lat?: unknown; lng?: unknown };
  if (
    typeof lat !== 'number' ||
    typeof lng !== 'number' ||
    !Number.isFinite(lat) ||
    !Number.isFinite(lng) ||
    lat < -90 ||
    lat > 90 ||
    lng < -180 ||
    lng > 180
  ) {
    throw new IncidentError(400, 'invalid location coordinates');
  }
  return { lat, lng };
}

interface StoredParticipant extends IncidentParticipant {
  sessionId: string;
}

interface StoredIncident {
  incidentId: string;
  name: string;
  status: 'active' | 'ended';
  location: LatLng;
  inviteTokenHash: string;
  ownerTokenHash: string | null;
  ownerParticipantId: string;
  ownerSessionId: string;
  participants: StoredParticipant[];
  messages: ChatMessage[];
  pins: MapPin[];
  timeline: PublicIncidentEvent[];
  seenChatEventIds: Set<string>;
  seenPinEventIds: Set<string>;
  seq: number;
  createdAt: number;
  endedAt: number | null;
}

export class IncidentError extends Error {
  constructor(
    public readonly statusCode: number,
    message: string,
  ) {
    super(message);
  }
}

export interface IncidentStoreOptions {
  dataDir: string;
  bugDuplicateJoin?: boolean;
  bugEndKeepsAccess?: boolean;
  bugNonownerEnd?: boolean;
  bugPinDuplicate?: boolean;
  bugHistoryOrder?: boolean;
}

function hashToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

function normalizeRecipientIds(msg: {
  toParticipantId: string | null;
  toParticipantIds?: string[];
}): string[] {
  if (Array.isArray(msg.toParticipantIds)) {
    return msg.toParticipantIds;
  }
  return msg.toParticipantId ? [msg.toParticipantId] : [];
}

function isMessageVisibleTo(
  msg: {
    fromParticipantId: string;
    toParticipantId: string | null;
    toParticipantIds?: string[];
  },
  viewerParticipantId: string | null | undefined,
): boolean {
  const recipients = normalizeRecipientIds(msg);
  if (recipients.length === 0) return true;
  if (!viewerParticipantId) return false;
  return msg.fromParticipantId === viewerParticipantId || recipients.includes(viewerParticipantId);
}

function safeEqualHex(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'hex');
  const bufB = Buffer.from(b, 'hex');
  if (bufA.length === 0 || bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

export function toPublicIncidentEvent(event: IncidentEvent): PublicIncidentEvent {
  switch (event.type) {
    case 'create':
      return {
        incidentId: event.incidentId,
        seq: event.seq,
        type: 'create',
        timestamp: event.timestamp,
        payload: {
          name: event.payload.name,
          location: event.payload.location,
          owner: {
            participantId: event.payload.owner.participantId,
            displayName: event.payload.owner.displayName,
            location: event.payload.owner.location,
          },
        },
      };
    case 'join':
      return {
        incidentId: event.incidentId,
        seq: event.seq,
        type: 'join',
        timestamp: event.timestamp,
        payload: {
          participantId: event.payload.participantId,
          displayName: event.payload.displayName,
          location: event.payload.location,
        },
      };
    case 'leave':
    case 'location':
    case 'end':
    case 'chat_message':
    case 'pin':
      return event;
  }
}

export class IncidentStore {
  private readonly logPath: string;
  private readonly bugDuplicateJoin: boolean;
  private readonly bugEndKeepsAccess: boolean;
  private readonly bugNonownerEnd: boolean;
  private readonly bugPinDuplicate: boolean;
  private readonly bugHistoryOrder: boolean;
  private readonly incidents = new Map<string, StoredIncident>();

  constructor(opts: IncidentStoreOptions) {
    mkdirSync(opts.dataDir, { recursive: true });
    this.logPath = join(opts.dataDir, 'incidents.jsonl');
    this.bugDuplicateJoin = Boolean(opts.bugDuplicateJoin);
    this.bugEndKeepsAccess = Boolean(opts.bugEndKeepsAccess);
    this.bugNonownerEnd = Boolean(opts.bugNonownerEnd);
    this.bugPinDuplicate = Boolean(opts.bugPinDuplicate);
    this.bugHistoryOrder = Boolean(opts.bugHistoryOrder);
    this.replayLog();
  }

  private replayLog(): void {
    if (!existsSync(this.logPath)) return;
    const raw = readFileSync(this.logPath, 'utf8');
    const lines = raw.split(/\r?\n/).filter((l) => l.trim().length > 0);
    for (let i = 0; i < lines.length; i++) {
      let event: IncidentEvent;
      try {
        event = JSON.parse(lines[i]) as IncidentEvent;
      } catch (err) {
        if (i === lines.length - 1) {
          console.warn(
            `[incidents] skipping partial/corrupt last log line ${i + 1}: ${(err as Error).message}`,
          );
          continue;
        }
        throw err;
      }
      this.applyEvent(event);
    }
  }

  private appendAndApply(event: IncidentEvent): void {
    appendFileSync(this.logPath, `${JSON.stringify(event)}\n`, 'utf8');
    this.applyEvent(event);
  }

  private applyEvent(event: IncidentEvent): void {
    switch (event.type) {
      case 'create': {
        const incidentLocation = event.payload.location ?? DEFAULT_INCIDENT_LOCATION;
        const owner: StoredParticipant = {
          participantId: event.payload.owner.participantId,
          sessionId: event.payload.owner.sessionId,
          displayName: event.payload.owner.displayName,
          isOwner: true,
          joinedAt: event.timestamp,
          location: event.payload.owner.location ?? incidentLocation,
        };
        this.incidents.set(event.incidentId, {
          incidentId: event.incidentId,
          name: event.payload.name,
          status: 'active',
          location: incidentLocation,
          inviteTokenHash: event.payload.inviteTokenHash,
          ownerTokenHash: event.payload.ownerTokenHash ?? null,
          ownerParticipantId: owner.participantId,
          ownerSessionId: owner.sessionId,
          participants: [owner],
          messages: [],
          pins: [],
          timeline: [toPublicIncidentEvent(event)],
          seenChatEventIds: new Set<string>(),
          seenPinEventIds: new Set<string>(),
          seq: event.seq,
          createdAt: event.timestamp,
          endedAt: null,
        });
        break;
      }
      case 'join': {
        const inc = this.incidents.get(event.incidentId);
        if (!inc) return;
        inc.seq = event.seq;
        inc.participants.push({
          participantId: event.payload.participantId,
          sessionId: event.payload.sessionId,
          displayName: event.payload.displayName,
          isOwner: false,
          joinedAt: event.timestamp,
          location: event.payload.location ?? inc.location,
        });
        inc.timeline.push(toPublicIncidentEvent(event));
        break;
      }
      case 'leave': {
        const inc = this.incidents.get(event.incidentId);
        if (!inc) return;
        inc.seq = event.seq;
        inc.participants = inc.participants.filter(
          (p) => p.participantId !== event.payload.participantId,
        );
        inc.timeline.push(toPublicIncidentEvent(event));
        break;
      }
      case 'location': {
        const inc = this.incidents.get(event.incidentId);
        if (!inc) return;
        inc.seq = event.seq;
        const target = inc.participants.find(
          (p) => p.participantId === event.payload.participantId,
        );
        if (target) target.location = event.payload.location;
        inc.timeline.push(toPublicIncidentEvent(event));
        break;
      }
      case 'end': {
        const inc = this.incidents.get(event.incidentId);
        if (!inc) return;
        inc.seq = event.seq;
        inc.status = 'ended';
        inc.endedAt = event.timestamp;
        inc.timeline.push(toPublicIncidentEvent(event));
        break;
      }
      case 'chat_message': {
        const inc = this.incidents.get(event.incidentId);
        if (!inc) return;
        inc.seq = event.seq;
        inc.seenChatEventIds.add(event.payload.eventId);
        const normalizedIds = normalizeRecipientIds(event.payload);
        inc.messages.push({
          id: event.payload.id,
          eventId: event.payload.eventId,
          fromParticipantId: event.payload.fromParticipantId,
          toParticipantId: event.payload.toParticipantId ?? (normalizedIds.length === 1 ? normalizedIds[0] : null),
          toParticipantIds: normalizedIds,
          text: event.payload.text,
          timestamp: event.timestamp,
          seq: event.seq,
        });
        inc.timeline.push(toPublicIncidentEvent(event));
        break;
      }
      case 'pin': {
        const inc = this.incidents.get(event.incidentId);
        if (!inc) return;
        inc.seq = event.seq;
        inc.seenPinEventIds.add(event.payload.eventId);
        inc.pins.push({
          id: event.payload.id,
          eventId: event.payload.eventId,
          createdByParticipantId: event.payload.createdByParticipantId,
          label: event.payload.label,
          location: event.payload.location,
          timestamp: event.timestamp,
          seq: event.seq,
        });
        inc.timeline.push(toPublicIncidentEvent(event));
        break;
      }
    }
  }

  private toPublicIncident(inc: StoredIncident, viewerParticipantId?: string | null): Incident {
    // Only return "All" messages when viewerParticipantId is absent — never leak directs/groups.
    const visibleMessages = inc.messages.filter((m) => isMessageVisibleTo(m, viewerParticipantId));
    const visibleTimeline = inc.timeline.filter((ev) => {
      if (ev.type !== 'chat_message') return true;
      return isMessageVisibleTo(ev.payload, viewerParticipantId);
    });
    const orderedTimeline = this.bugHistoryOrder
      ? [...visibleTimeline].reverse()
      : visibleTimeline;
    return {
      incidentId: inc.incidentId,
      name: inc.name,
      status: inc.status,
      location: inc.location,
      ownerParticipantId: inc.ownerParticipantId,
      participants: inc.participants.map(({ sessionId: _s, ...p }) => p),
      messages: visibleMessages,
      pins: [...inc.pins],
      timeline: orderedTimeline,
      seq: inc.seq,
      createdAt: inc.createdAt,
      endedAt: inc.endedAt,
    };
  }

  participantIdForSession(incidentId: string, sessionId: unknown): string | null {
    if (typeof sessionId !== 'string' || !sessionId.trim()) return null;
    const inc = this.incidents.get(incidentId);
    if (!inc) return null;
    const trimmed = sessionId.trim();
    return inc.participants.find((p) => p.sessionId === trimmed)?.participantId ?? null;
  }

  private isInviteToken(inc: StoredIncident, token: unknown): boolean {
    return (
      typeof token === 'string' &&
      token.length > 0 &&
      safeEqualHex(hashToken(token), inc.inviteTokenHash)
    );
  }

  private isOwnerToken(inc: StoredIncident, ownerToken: unknown): boolean {
    return (
      typeof ownerToken === 'string' &&
      ownerToken.length > 0 &&
      inc.ownerTokenHash !== null &&
      safeEqualHex(hashToken(ownerToken), inc.ownerTokenHash)
    );
  }

  private requireAuthorized(incidentId: string, token: unknown): StoredIncident {
    const inc = this.incidents.get(incidentId);
    if (!inc) throw new IncidentError(404, 'incident not found');
    if (!this.isInviteToken(inc, token)) {
      throw new IncidentError(403, 'invalid or missing invite token');
    }
    return inc;
  }

  verifyAccess(incidentId: string, token: unknown): boolean {
    const inc = this.incidents.get(incidentId);
    if (!inc) return false;
    if (inc.status === 'ended' && !this.bugEndKeepsAccess) return false;
    if (this.isOwnerToken(inc, token)) return true;
    return this.isInviteToken(inc, token);
  }

  get(
    incidentId: string,
    token: unknown,
    ownerToken?: unknown,
    sessionId?: unknown,
  ): Incident | EndedIncidentSummary {
    const inc = this.incidents.get(incidentId);
    if (!inc) throw new IncidentError(404, 'incident not found');
    const hasOwnerToken = this.isOwnerToken(inc, ownerToken);
    const hasInviteToken = this.isInviteToken(inc, token);
    if (!hasOwnerToken && !hasInviteToken) {
      throw new IncidentError(403, 'invalid or missing invite token');
    }
    if (inc.status === 'ended' && !hasOwnerToken && !this.bugEndKeepsAccess) {
      return {
        incidentId: inc.incidentId,
        status: 'ended',
        endedAt: inc.endedAt,
      };
    }
    const viewerParticipantId = this.participantIdForSession(incidentId, sessionId);
    return this.toPublicIncident(inc, viewerParticipantId);
  }

  getTimeline(
    incidentId: string,
    ownerToken: unknown,
  ): {
    incidentId: string;
    endedAt: number | null;
    events: PublicIncidentEvent[];
  } {
    const inc = this.incidents.get(incidentId);
    if (!inc) throw new IncidentError(404, 'incident not found');
    if (!this.isOwnerToken(inc, ownerToken)) {
      throw new IncidentError(403, 'invalid or missing owner token');
    }
    if (inc.status !== 'ended') {
      throw new IncidentError(409, 'incident has not ended');
    }
    const ownerId = inc.ownerParticipantId;
    const visibleEvents = inc.timeline.filter((ev) => {
      if (ev.type !== 'chat_message') return true;
      return isMessageVisibleTo(ev.payload, ownerId);
    });
    const events = this.bugHistoryOrder ? [...visibleEvents].reverse() : visibleEvents;
    return {
      incidentId: inc.incidentId,
      endedAt: inc.endedAt,
      events,
    };
  }

  create(params: {
    name: unknown;
    displayName?: unknown;
    sessionId: unknown;
  }): {
    incident: Incident;
    inviteToken: string;
    ownerToken: string;
    participantId: string;
    event: PublicIncidentEvent;
  } {
    const name = typeof params.name === 'string' ? params.name.trim() : '';
    if (!name) throw new IncidentError(400, 'incident name is required');
    const sessionId = typeof params.sessionId === 'string' ? params.sessionId.trim() : '';
    if (!sessionId) throw new IncidentError(400, 'sessionId is required');
    const displayName =
      typeof params.displayName === 'string' && params.displayName.trim().length > 0
        ? params.displayName.trim()
        : 'Owner';

    const incidentId = `inc_${randomBytes(6).toString('hex')}`;
    const inviteToken = randomBytes(24).toString('base64url'); // 192 bits
    const ownerToken = randomBytes(24).toString('base64url'); // 192 bits
    const participantId = `part_${randomBytes(6).toString('hex')}`;
    const incidentLocation = DEFAULT_INCIDENT_LOCATION;
    const ownerLocation = mockLocationNear(incidentLocation);

    const event: IncidentEvent = {
      incidentId,
      seq: 1,
      type: 'create',
      timestamp: Date.now(),
      payload: {
        name,
        location: incidentLocation,
        inviteTokenHash: hashToken(inviteToken),
        ownerTokenHash: hashToken(ownerToken),
        owner: {
          participantId,
          sessionId,
          displayName,
          location: ownerLocation,
        },
      },
    };

    this.appendAndApply(event);
    const inc = this.incidents.get(incidentId)!;
    return {
      incident: this.toPublicIncident(inc),
      inviteToken,
      ownerToken,
      participantId,
      event: toPublicIncidentEvent(event),
    };
  }

  join(params: {
    incidentId: string;
    token: unknown;
    displayName: unknown;
    sessionId: unknown;
  }): {
    incident: Incident;
    participant: IncidentParticipant;
    event: PublicIncidentEvent | null;
  } {
    const inc = this.requireAuthorized(params.incidentId, params.token);
    if (inc.status === 'ended' && !this.bugEndKeepsAccess) {
      throw new IncidentError(409, 'incident has ended');
    }
    const displayName =
      typeof params.displayName === 'string' ? params.displayName.trim() : '';
    if (!displayName) throw new IncidentError(400, 'displayName is required');
    const sessionId = typeof params.sessionId === 'string' ? params.sessionId.trim() : '';
    if (!sessionId) throw new IncidentError(400, 'sessionId is required');

    // Synchronous duplicate check + append (no await between check and log write).
    if (!this.bugDuplicateJoin) {
      const existing = inc.participants.find((p) => p.sessionId === sessionId);
      if (existing) {
        const { sessionId: _s, ...pub } = existing;
        return {
          incident: this.toPublicIncident(inc),
          participant: pub,
          event: null,
        };
      }
    }

    const participantId = `part_${randomBytes(6).toString('hex')}`;
    const event: IncidentEvent = {
      incidentId: inc.incidentId,
      seq: inc.seq + 1,
      type: 'join',
      timestamp: Date.now(),
      payload: {
        participantId,
        sessionId,
        displayName,
        location: mockLocationNear(inc.location),
      },
    };

    this.appendAndApply(event);
    const joined = inc.participants.find((p) => p.participantId === participantId)!;
    const { sessionId: _s, ...pub } = joined;
    return {
      incident: this.toPublicIncident(inc),
      participant: pub,
      event: toPublicIncidentEvent(event),
    };
  }

  leave(params: {
    incidentId: string;
    token: unknown;
    participantId?: unknown;
    sessionId?: unknown;
  }): {
    incident: Incident;
    event: PublicIncidentEvent;
  } {
    const inc = this.requireAuthorized(params.incidentId, params.token);
    if (inc.status === 'ended' && !this.bugEndKeepsAccess) {
      throw new IncidentError(409, 'incident has ended');
    }
    const sessionId = typeof params.sessionId === 'string' ? params.sessionId.trim() : '';
    if (!sessionId) {
      throw new IncidentError(400, 'sessionId is required');
    }
    const target = inc.participants.find((p) => p.sessionId === sessionId);
    if (!target) {
      throw new IncidentError(404, 'participant not found');
    }
    const participantId =
      typeof params.participantId === 'string' ? params.participantId.trim() : '';
    if (participantId && participantId !== target.participantId) {
      throw new IncidentError(403, 'cannot act as another participant');
    }

    const event: IncidentEvent = {
      incidentId: inc.incidentId,
      seq: inc.seq + 1,
      type: 'leave',
      timestamp: Date.now(),
      payload: {
        participantId: target.participantId,
      },
    };

    this.appendAndApply(event);
    return {
      incident: this.toPublicIncident(inc),
      event: toPublicIncidentEvent(event),
    };
  }

  updateLocation(params: {
    incidentId: string;
    token: unknown;
    participantId?: unknown;
    sessionId?: unknown;
    location: unknown;
  }): {
    incident: Incident;
    event: PublicIncidentEvent;
  } {
    const inc = this.requireAuthorized(params.incidentId, params.token);
    if (inc.status === 'ended' && !this.bugEndKeepsAccess) {
      throw new IncidentError(409, 'incident has ended');
    }
    const location = parseLatLng(params.location);
    const participantId =
      typeof params.participantId === 'string' ? params.participantId.trim() : '';
    const sessionId = typeof params.sessionId === 'string' ? params.sessionId.trim() : '';
    if (!sessionId) {
      throw new IncidentError(403, 'sessionId is required');
    }

    const target = inc.participants.find((p) => p.sessionId === sessionId);
    if (!target || (participantId && target.participantId !== participantId)) {
      throw new IncidentError(403, 'participant does not match caller');
    }

    const event: IncidentEvent = {
      incidentId: inc.incidentId,
      seq: inc.seq + 1,
      type: 'location',
      timestamp: Date.now(),
      payload: {
        participantId: target.participantId,
        location,
      },
    };

    this.appendAndApply(event);
    return {
      incident: this.toPublicIncident(inc),
      event: toPublicIncidentEvent(event),
    };
  }

  end(params: {
    incidentId: string;
    token?: unknown;
    ownerToken?: unknown;
    participantId?: unknown;
    sessionId?: unknown;
  }): {
    incident: Incident;
    event: PublicIncidentEvent;
  } {
    const inc = this.incidents.get(params.incidentId);
    if (!inc) throw new IncidentError(404, 'incident not found');

    const hasOwnerToken = this.isOwnerToken(inc, params.ownerToken);
    const hasInviteToken = this.isInviteToken(inc, params.token);
    if (!hasOwnerToken && !hasInviteToken) {
      throw new IncidentError(403, 'invalid or missing invite token');
    }
    if (inc.status === 'ended') {
      throw new IncidentError(409, 'incident has already ended');
    }

    const participantId =
      typeof params.participantId === 'string' ? params.participantId.trim() : '';
    const sessionId = typeof params.sessionId === 'string' ? params.sessionId.trim() : '';

    const isOwner = this.bugNonownerEnd
      ? hasOwnerToken ||
        (hasInviteToken &&
          ((participantId.length > 0 && participantId === inc.ownerParticipantId) ||
            (sessionId.length > 0 && sessionId === inc.ownerSessionId)))
      : hasOwnerToken;
    if (!isOwner) {
      throw new IncidentError(403, 'only the owner can end the incident');
    }

    const event: IncidentEvent = {
      incidentId: inc.incidentId,
      seq: inc.seq + 1,
      type: 'end',
      timestamp: Date.now(),
      payload: {
        endedByParticipantId: inc.ownerParticipantId,
      },
    };

    this.appendAndApply(event);
    return {
      incident: this.toPublicIncident(inc),
      event: toPublicIncidentEvent(event),
    };
  }

  addMessage(params: {
    incidentId: string;
    token: unknown;
    sessionId: unknown;
    eventId: unknown;
    toParticipantId?: unknown;
    toParticipantIds?: unknown;
    text: unknown;
  }): {
    message: ChatMessage;
    event: PublicIncidentEvent | null;
    recipientIds: string[] | null;
  } {
    const inc = this.requireAuthorized(params.incidentId, params.token);
    if (inc.status === 'ended' && !this.bugEndKeepsAccess) {
      throw new IncidentError(409, 'incident has ended');
    }
    const sessionId = typeof params.sessionId === 'string' ? params.sessionId.trim() : '';
    if (!sessionId) throw new IncidentError(403, 'sessionId is required');
    const sender = inc.participants.find((p) => p.sessionId === sessionId);
    if (!sender) throw new IncidentError(403, 'caller is not a participant');

    const eventId = typeof params.eventId === 'string' ? params.eventId.trim() : '';
    if (!eventId) throw new IncidentError(400, 'eventId is required');
    const text = typeof params.text === 'string' ? params.text.trim() : '';
    if (!text) throw new IncidentError(400, 'message text is required');

    const existing = inc.messages.find((m) => m.eventId === eventId);
    if (existing) {
      return { message: existing, event: null, recipientIds: null };
    }

    const hasSingle =
      typeof params.toParticipantId === 'string' && params.toParticipantId.trim().length > 0;
    const hasGroup = params.toParticipantIds !== undefined && params.toParticipantIds !== null;
    if (hasSingle && hasGroup) {
      throw new IncidentError(400, 'cannot specify both toParticipantId and toParticipantIds');
    }

    let normalizedRecipients: string[] = [];
    if (hasGroup) {
      if (!Array.isArray(params.toParticipantIds) || params.toParticipantIds.length === 0) {
        throw new IncidentError(400, 'toParticipantIds must be a non-empty array');
      }
      const cleaned: string[] = [];
      for (const rawId of params.toParticipantIds) {
        if (typeof rawId !== 'string' || rawId.trim().length === 0) {
          throw new IncidentError(400, 'invalid participant id in toParticipantIds');
        }
        const trimmed = rawId.trim();
        if (!inc.participants.some((p) => p.participantId === trimmed)) {
          throw new IncidentError(400, `unknown recipient participant: ${trimmed}`);
        }
        if (!cleaned.includes(trimmed)) cleaned.push(trimmed);
      }
      normalizedRecipients = cleaned;
    } else if (hasSingle) {
      const targetId = (params.toParticipantId as string).trim();
      if (!inc.participants.some((p) => p.participantId === targetId)) {
        throw new IncidentError(404, 'recipient participant not found');
      }
      normalizedRecipients = [targetId];
    }

    const canonicalSingle = normalizedRecipients.length === 1 ? normalizedRecipients[0] : null;
    const id = `msg_${randomBytes(6).toString('hex')}`;
    const event: IncidentEvent = {
      incidentId: inc.incidentId,
      seq: inc.seq + 1,
      type: 'chat_message',
      timestamp: Date.now(),
      payload: {
        id,
        eventId,
        fromParticipantId: sender.participantId,
        toParticipantId: canonicalSingle,
        toParticipantIds: normalizedRecipients,
        text,
      },
    };
    this.appendAndApply(event);
    const message = inc.messages[inc.messages.length - 1]!;
    return {
      message,
      event: toPublicIncidentEvent(event),
      recipientIds:
        normalizedRecipients.length > 0
          ? [...new Set([sender.participantId, ...normalizedRecipients])]
          : null,
    };
  }

  addPin(params: {
    incidentId: string;
    token: unknown;
    sessionId: unknown;
    eventId: unknown;
    label: unknown;
    location: unknown;
  }): {
    pin: MapPin;
    event: PublicIncidentEvent | null;
  } {
    const inc = this.requireAuthorized(params.incidentId, params.token);
    if (inc.status === 'ended' && !this.bugEndKeepsAccess) {
      throw new IncidentError(409, 'incident has ended');
    }
    const sessionId = typeof params.sessionId === 'string' ? params.sessionId.trim() : '';
    if (!sessionId) throw new IncidentError(403, 'sessionId is required');
    const sender = inc.participants.find((p) => p.sessionId === sessionId);
    if (!sender) throw new IncidentError(403, 'caller is not a participant');

    const eventId = typeof params.eventId === 'string' ? params.eventId.trim() : '';
    if (!eventId) throw new IncidentError(400, 'eventId is required');
    const label = typeof params.label === 'string' ? params.label.trim() : '';
    if (!label) throw new IncidentError(400, 'pin label is required');
    const location = parseLatLng(params.location);

    if (!this.bugPinDuplicate && inc.seenPinEventIds.has(eventId)) {
      const existing = inc.pins.find((p) => p.eventId === eventId)!;
      return { pin: existing, event: null };
    }

    const id = `pin_${randomBytes(6).toString('hex')}`;
    const event: IncidentEvent = {
      incidentId: inc.incidentId,
      seq: inc.seq + 1,
      type: 'pin',
      timestamp: Date.now(),
      payload: {
        id,
        eventId,
        createdByParticipantId: sender.participantId,
        label,
        location,
      },
    };
    this.appendAndApply(event);
    const pin = inc.pins[inc.pins.length - 1]!;
    return { pin, event: toPublicIncidentEvent(event) };
  }
}
