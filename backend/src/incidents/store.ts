import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type {
  Incident,
  IncidentEvent,
  IncidentParticipant,
  LatLng,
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
  ownerParticipantId: string;
  ownerSessionId: string;
  participants: StoredParticipant[];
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
}

function hashToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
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
      return event;
  }
}

export class IncidentStore {
  private readonly logPath: string;
  private readonly bugDuplicateJoin: boolean;
  private readonly bugEndKeepsAccess: boolean;
  private readonly incidents = new Map<string, StoredIncident>();

  constructor(opts: IncidentStoreOptions) {
    mkdirSync(opts.dataDir, { recursive: true });
    this.logPath = join(opts.dataDir, 'incidents.jsonl');
    this.bugDuplicateJoin = Boolean(opts.bugDuplicateJoin);
    this.bugEndKeepsAccess = Boolean(opts.bugEndKeepsAccess);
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
          ownerParticipantId: owner.participantId,
          ownerSessionId: owner.sessionId,
          participants: [owner],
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
        break;
      }
      case 'leave': {
        const inc = this.incidents.get(event.incidentId);
        if (!inc) return;
        inc.seq = event.seq;
        inc.participants = inc.participants.filter(
          (p) => p.participantId !== event.payload.participantId,
        );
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
        break;
      }
      case 'end': {
        const inc = this.incidents.get(event.incidentId);
        if (!inc) return;
        inc.seq = event.seq;
        inc.status = 'ended';
        inc.endedAt = event.timestamp;
        break;
      }
    }
  }

  private toPublicIncident(inc: StoredIncident): Incident {
    return {
      incidentId: inc.incidentId,
      name: inc.name,
      status: inc.status,
      location: inc.location,
      ownerParticipantId: inc.ownerParticipantId,
      participants: inc.participants.map(({ sessionId: _s, ...p }) => p),
      seq: inc.seq,
      createdAt: inc.createdAt,
      endedAt: inc.endedAt,
    };
  }

  private requireAuthorized(incidentId: string, token: unknown): StoredIncident {
    const inc = this.incidents.get(incidentId);
    if (!inc) throw new IncidentError(404, 'incident not found');
    if (typeof token !== 'string' || token.length === 0) {
      throw new IncidentError(403, 'invalid or missing invite token');
    }
    if (!safeEqualHex(hashToken(token), inc.inviteTokenHash)) {
      throw new IncidentError(403, 'invalid or missing invite token');
    }
    return inc;
  }

  verifyAccess(incidentId: string, token: unknown): boolean {
    const inc = this.incidents.get(incidentId);
    if (!inc || typeof token !== 'string' || token.length === 0) return false;
    return safeEqualHex(hashToken(token), inc.inviteTokenHash);
  }

  get(incidentId: string, token: unknown): Incident {
    const inc = this.requireAuthorized(incidentId, token);
    return this.toPublicIncident(inc);
  }

  create(params: {
    name: unknown;
    displayName?: unknown;
    sessionId: unknown;
  }): {
    incident: Incident;
    inviteToken: string;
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
    const participantId =
      typeof params.participantId === 'string' ? params.participantId.trim() : '';
    const sessionId = typeof params.sessionId === 'string' ? params.sessionId.trim() : '';
    const target = inc.participants.find(
      (p) =>
        (participantId && p.participantId === participantId) ||
        (sessionId && p.sessionId === sessionId),
    );
    if (!target) {
      throw new IncidentError(404, 'participant not found');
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
    if (!participantId && !sessionId) {
      throw new IncidentError(403, 'participantId or sessionId is required');
    }

    const target = inc.participants.find((p) => {
      if (participantId && sessionId) {
        return p.participantId === participantId && p.sessionId === sessionId;
      }
      if (participantId) return p.participantId === participantId;
      return p.sessionId === sessionId;
    });
    if (!target) {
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
    token: unknown;
    participantId?: unknown;
    sessionId?: unknown;
  }): {
    incident: Incident;
    event: PublicIncidentEvent;
  } {
    const inc = this.requireAuthorized(params.incidentId, params.token);
    if (inc.status === 'ended') {
      throw new IncidentError(409, 'incident has already ended');
    }
    const participantId =
      typeof params.participantId === 'string' ? params.participantId.trim() : '';
    const sessionId = typeof params.sessionId === 'string' ? params.sessionId.trim() : '';

    const isOwner =
      (participantId && participantId === inc.ownerParticipantId) ||
      (sessionId && sessionId === inc.ownerSessionId);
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
}
