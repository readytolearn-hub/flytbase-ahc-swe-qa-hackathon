import { appendFileSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import { io as ioc, type Socket } from 'socket.io-client';
import { INCIDENT_SOCKET_EVENTS, type PublicIncidentEvent } from '@cockpit/protocol';
import { createApp } from '../src/app';

const cleanupDirs: string[] = [];
const cleanupApps: Array<ReturnType<typeof createApp>> = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'incidents-test-'));
  cleanupDirs.push(dir);
  return dir;
}

async function startTestApp(opts: {
  dataDir: string;
  bugDuplicateJoin?: boolean;
  bugNonownerEnd?: boolean;
  bugEndKeepsAccess?: boolean;
  bugPinDuplicate?: boolean;
  bugHistoryOrder?: boolean;
}) {
  const app = createApp({
    simSharedSecret: 'sim-secret',
    simUrl: 'http://127.0.0.1:1',
    corsOrigin: ['*'],
    orgId: 'flytbase',
    videoApiUrl: 'http://127.0.0.1:1',
    videoRtspInternal: 'rtsp://localhost:8554',
    videoWhepPublicUrl: 'http://localhost:8889',
    videoSampleFiles: ['/samples/sample-1.mp4'],
    incidentDataDir: opts.dataDir,
    bugDuplicateJoin: opts.bugDuplicateJoin ?? false,
    bugNonownerEnd: opts.bugNonownerEnd ?? false,
    bugEndKeepsAccess: opts.bugEndKeepsAccess ?? false,
    bugPinDuplicate: opts.bugPinDuplicate ?? false,
    bugHistoryOrder: opts.bugHistoryOrder ?? false,
  });
  cleanupApps.push(app);
  await new Promise<void>((r) => app.httpServer.listen(0, r));
  const addr = app.httpServer.address();
  const baseUrl = `http://127.0.0.1:${typeof addr === 'object' && addr ? addr.port : 0}`;
  return { app, baseUrl };
}

function connectSocket(baseUrl: string): Promise<Socket> {
  return new Promise((resolve, reject) => {
    const s = ioc(baseUrl, { transports: ['websocket'], reconnection: false });
    s.on('connect', () => resolve(s));
    s.on('connect_error', reject);
  });
}

afterEach(() => {
  while (cleanupApps.length > 0) {
    const a = cleanupApps.pop()!;
    a.io.close();
    a.httpServer.close();
  }
  while (cleanupDirs.length > 0) {
    rmSync(cleanupDirs.pop()!, { recursive: true, force: true });
  }
});

describe('incidents core', () => {
  it('creates an incident with >=128-bit token, enforces token on HTTP & socket, and tracks participants', async () => {
    const dataDir = makeTempDir();
    const { app, baseUrl } = await startTestApp({ dataDir });

    const created = await request(app.app)
      .post('/api/incidents')
      .send({ name: 'Sector 7 Search', displayName: 'Alice', sessionId: 'sess-owner' });
    expect(created.status).toBe(201);
    const { incident, inviteToken, ownerToken, participantId, inviteLink } = created.body;
    expect(incident.name).toBe('Sector 7 Search');
    expect(incident.participants).toHaveLength(1);
    expect(incident.participants[0]).toMatchObject({
      participantId,
      displayName: 'Alice',
      isOwner: true,
    });
    expect(inviteLink).toBe(`/incident/${incident.incidentId}?token=${encodeURIComponent(inviteToken)}`);
    // 24 bytes base64url = 32 chars (192 bits >= 128 bits)
    expect(Buffer.from(inviteToken, 'base64url').length).toBeGreaterThanOrEqual(16);
    expect(Buffer.from(ownerToken, 'base64url').length).toBeGreaterThanOrEqual(16);
    expect(ownerToken).not.toBe(inviteToken);
    expect(JSON.stringify(created.body)).not.toContain('TokenHash');

    // Token required on GET /api/incidents/:id and join/leave/end
    expect((await request(app.app).get(`/api/incidents/${incident.incidentId}`)).status).toBe(403);
    expect(
      (await request(app.app).get(`/api/incidents/${incident.incidentId}`).query({ token: 'wrong' })).status,
    ).toBe(403);
    expect(
      (
        await request(app.app)
          .post(`/api/incidents/${incident.incidentId}/join`)
          .send({ token: 'wrong', displayName: 'Bob', sessionId: 'sess-bob' })
      ).status,
    ).toBe(403);
    expect(
      (
        await request(app.app)
          .post(`/api/incidents/${incident.incidentId}/leave`)
          .send({ token: 'wrong', sessionId: 'sess-owner' })
      ).status,
    ).toBe(403);
    expect(
      (
        await request(app.app)
          .post(`/api/incidents/${incident.incidentId}/end`)
          .send({ token: 'wrong', sessionId: 'sess-owner' })
      ).status,
    ).toBe(403);

    // Valid GET
    const fetched = await request(app.app)
      .get(`/api/incidents/${incident.incidentId}`)
      .query({ token: inviteToken });
    expect(fetched.status).toBe(200);
    expect(fetched.body.incident.incidentId).toBe(incident.incidentId);

    // Socket subscribe rejects wrong token and accepts valid token
    const socket = await connectSocket(baseUrl);
    const badSub = await new Promise<{ ok: boolean }>((r) =>
      socket.emit(INCIDENT_SOCKET_EVENTS.SUBSCRIBE, { incidentId: incident.incidentId, token: 'bad' }, r),
    );
    expect(badSub.ok).toBe(false);

    const goodSub = await new Promise<{ ok: boolean }>((r) =>
      socket.emit(INCIDENT_SOCKET_EVENTS.SUBSCRIBE, { incidentId: incident.incidentId, token: inviteToken }, r),
    );
    expect(goodSub.ok).toBe(true);

    const events: PublicIncidentEvent[] = [];
    socket.on(INCIDENT_SOCKET_EVENTS.EVENT, (ev: PublicIncidentEvent) => events.push(ev));

    // Join Bob
    const joined = await request(app.app)
      .post(`/api/incidents/${incident.incidentId}/join`)
      .send({ token: inviteToken, displayName: 'Bob', sessionId: 'sess-bob' });
    expect(joined.status).toBe(200);
    expect(joined.body.incident.participants).toHaveLength(2);
    expect(joined.body.participant.isOwner).toBe(false);
    expect(joined.body.incident.location).toMatchObject({
      lat: expect.any(Number),
      lng: expect.any(Number),
    });
    expect(joined.body.participant.location).toMatchObject({
      lat: expect.any(Number),
      lng: expect.any(Number),
    });

    // Duplicate join with same sessionId reuses participant and does not append/broadcast
    const dup = await request(app.app)
      .post(`/api/incidents/${incident.incidentId}/join`)
      .send({ token: inviteToken, displayName: 'Bob', sessionId: 'sess-bob' });
    expect(dup.status).toBe(200);
    expect(dup.body.participant.participantId).toBe(joined.body.participant.participantId);
    expect(dup.body.incident.participants).toHaveLength(2);
    expect(dup.body.incident.seq).toBe(2);

    // Location update: requires valid token & own sessionId
    expect(
      (
        await request(app.app)
          .post(`/api/incidents/${incident.incidentId}/location`)
          .send({ token: 'wrong', sessionId: 'sess-bob', location: { lat: 18.521, lng: 73.857 } })
      ).status,
    ).toBe(403);
    expect(
      (
        await request(app.app)
          .post(`/api/incidents/${incident.incidentId}/location`)
          .send({
            token: inviteToken,
            participantId: joined.body.participant.participantId,
            location: { lat: 18.521, lng: 73.857 },
          })
      ).status,
    ).toBe(403);
    expect(
      (
        await request(app.app)
          .post(`/api/incidents/${incident.incidentId}/location`)
          .send({
            token: inviteToken,
            participantId,
            sessionId: 'sess-bob',
            location: { lat: 18.521, lng: 73.857 },
          })
      ).status,
    ).toBe(403);

    const moved = await request(app.app)
      .post(`/api/incidents/${incident.incidentId}/location`)
      .send({
        token: inviteToken,
        sessionId: 'sess-bob',
        location: { lat: 18.5215, lng: 73.8575 },
      });
    expect(moved.status).toBe(200);
    expect(moved.body.incident.seq).toBe(3);
    expect(
      moved.body.incident.participants.find(
        (p: { participantId: string }) => p.participantId === joined.body.participant.participantId,
      ).location,
    ).toEqual({ lat: 18.5215, lng: 73.8575 });

    // Leave Bob: requires own sessionId
    expect(
      (
        await request(app.app)
          .post(`/api/incidents/${incident.incidentId}/leave`)
          .send({ token: inviteToken, participantId: joined.body.participant.participantId })
      ).status,
    ).toBe(400);
    expect(
      (
        await request(app.app)
          .post(`/api/incidents/${incident.incidentId}/leave`)
          .send({
            token: inviteToken,
            sessionId: 'sess-owner',
            participantId: joined.body.participant.participantId,
          })
      ).status,
    ).toBe(403);

    const left = await request(app.app)
      .post(`/api/incidents/${incident.incidentId}/leave`)
      .send({ token: inviteToken, sessionId: 'sess-bob' });
    expect(left.status).toBe(200);
    expect(left.body.incident.participants).toHaveLength(1);
    expect(left.body.incident.seq).toBe(4);

    // Non-owner cannot end even with owner's participantId or sessionId; query/token alias rejected
    expect(
      (
        await request(app.app)
          .post(`/api/incidents/${incident.incidentId}/end`)
          .send({ token: inviteToken, sessionId: 'sess-bob' })
      ).status,
    ).toBe(403);
    expect(
      (
        await request(app.app)
          .post(`/api/incidents/${incident.incidentId}/end`)
          .send({ token: inviteToken, participantId })
      ).status,
    ).toBe(403);
    expect(
      (
        await request(app.app)
          .post(`/api/incidents/${incident.incidentId}/end`)
          .send({ token: inviteToken, sessionId: 'sess-owner' })
      ).status,
    ).toBe(403);
    expect(
      (
        await request(app.app)
          .post(`/api/incidents/${incident.incidentId}/end`)
          .query({ ownerToken })
          .send({ token: inviteToken })
      ).status,
    ).toBe(403);
    expect(
      (
        await request(app.app)
          .post(`/api/incidents/${incident.incidentId}/end`)
          .send({ token: ownerToken })
      ).status,
    ).toBe(403);

    // Owner ends incident with ownerToken -> broadcasts end and unsubscribes all sockets from incident:<id>
    const ended = await request(app.app)
      .post(`/api/incidents/${incident.incidentId}/end`)
      .send({ ownerToken });
    expect(ended.status).toBe(200);
    expect(ended.body.incident.status).toBe('ended');
    expect(ended.body.incident.seq).toBe(5);
    expect(JSON.stringify(ended.body)).not.toContain('TokenHash');

    await new Promise((r) => setTimeout(r, 50));
    expect(events.map((e) => [e.type, e.seq])).toEqual([
      ['join', 2],
      ['location', 3],
      ['leave', 4],
      ['end', 5],
    ]);
    expect(JSON.stringify(events)).not.toContain('TokenHash');
    const roomSockets = await app.io.of('/').in(`incident:${incident.incidentId}`).fetchSockets();
    expect(roomSockets).toHaveLength(0);

    // Post-end: invite token gets ended summary with NO participant list and NO event data
    const postEndInviteGet = await request(app.app)
      .get(`/api/incidents/${incident.incidentId}`)
      .query({ token: inviteToken });
    expect(postEndInviteGet.status).toBe(200);
    expect(postEndInviteGet.body.incident).toEqual({
      incidentId: incident.incidentId,
      status: 'ended',
      endedAt: ended.body.incident.endedAt,
    });
    expect(postEndInviteGet.body.incident.participants).toBeUndefined();
    expect(postEndInviteGet.body.incident.seq).toBeUndefined();

    // Post-end: invite token cannot subscribe via socket
    const postEndSub = await new Promise<{ ok: boolean }>((r) =>
      socket.emit(INCIDENT_SOCKET_EVENTS.SUBSCRIBE, { incidentId: incident.incidentId, token: inviteToken }, r),
    );
    expect(postEndSub.ok).toBe(false);

    // Post-end: owner can still read the full closed record (read-only) via x-owner-token
    const postEndOwnerGet = await request(app.app)
      .get(`/api/incidents/${incident.incidentId}`)
      .set('x-owner-token', ownerToken);
    expect(postEndOwnerGet.status).toBe(200);
    expect(postEndOwnerGet.body.incident.status).toBe('ended');
    expect(postEndOwnerGet.body.incident.participants).toHaveLength(1);
    expect(postEndOwnerGet.body.incident.seq).toBe(5);
    expect(JSON.stringify(postEndOwnerGet.body)).not.toContain('TokenHash');

    // Post-end joins and actions (including location) are rejected
    expect(
      (
        await request(app.app)
          .post(`/api/incidents/${incident.incidentId}/location`)
          .send({ token: inviteToken, sessionId: 'sess-owner', location: { lat: 18.522, lng: 73.858 } })
      ).status,
    ).toBe(409);
    expect(
      (
        await request(app.app)
          .post(`/api/incidents/${incident.incidentId}/join`)
          .send({ token: inviteToken, displayName: 'Charlie', sessionId: 'sess-charlie' })
      ).status,
    ).toBe(409);
    expect(
      (
        await request(app.app)
          .post(`/api/incidents/${incident.incidentId}/leave`)
          .send({ token: inviteToken, sessionId: 'sess-owner' })
      ).status,
    ).toBe(409);
    expect(
      (
        await request(app.app)
          .post(`/api/incidents/${incident.incidentId}/end`)
          .send({ ownerToken })
      ).status,
    ).toBe(409);

    socket.disconnect();
  });

  it('creates duplicate participant when BUG_DUPLICATE_JOIN is enabled', async () => {
    const dataDir = makeTempDir();
    const { app } = await startTestApp({ dataDir, bugDuplicateJoin: true });

    const created = await request(app.app)
      .post('/api/incidents')
      .send({ name: 'Bug Repro', displayName: 'Owner', sessionId: 'sess-1' });
    const { incident, inviteToken } = created.body;

    const first = await request(app.app)
      .post(`/api/incidents/${incident.incidentId}/join`)
      .send({ token: inviteToken, displayName: 'Bob', sessionId: 'sess-bob' });
    const second = await request(app.app)
      .post(`/api/incidents/${incident.incidentId}/join`)
      .send({ token: inviteToken, displayName: 'Bob', sessionId: 'sess-bob' });

    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    expect(second.body.participant.participantId).not.toBe(first.body.participant.participantId);
    expect(second.body.incident.participants).toHaveLength(3);
  });

  it('allows non-owner end with owner participantId when BUG_NONOWNER_END is enabled', async () => {
    const dataDir = makeTempDir();
    const { app } = await startTestApp({ dataDir, bugNonownerEnd: true });

    const created = await request(app.app)
      .post('/api/incidents')
      .send({ name: 'Bug Nonowner End', displayName: 'Owner', sessionId: 'sess-1' });
    const { incident, inviteToken, participantId } = created.body;

    const ended = await request(app.app)
      .post(`/api/incidents/${incident.incidentId}/end`)
      .send({ token: inviteToken, participantId });
    expect(ended.status).toBe(200);
    expect(ended.body.incident.status).toBe('ended');
  });

  it('keeps participant data for invite token after end when BUG_END_KEEPS_ACCESS is enabled', async () => {
    const dataDir = makeTempDir();
    const { app } = await startTestApp({ dataDir, bugEndKeepsAccess: true });

    const created = await request(app.app)
      .post('/api/incidents')
      .send({ name: 'Bug End Keeps Access', displayName: 'Owner', sessionId: 'sess-1' });
    const { incident, inviteToken, ownerToken } = created.body;

    await request(app.app)
      .post(`/api/incidents/${incident.incidentId}/end`)
      .send({ ownerToken });

    const fetched = await request(app.app)
      .get(`/api/incidents/${incident.incidentId}`)
      .query({ token: inviteToken });
    expect(fetched.status).toBe(200);
    expect(fetched.body.incident.status).toBe('ended');
    expect(fetched.body.incident.participants).toHaveLength(1);
  });

  it('tolerates legacy create events without ownerTokenHash during log replay', async () => {
    const dataDir = makeTempDir();
    const legacyEvent = {
      incidentId: 'inc_legacy01',
      seq: 1,
      type: 'create',
      timestamp: Date.now(),
      payload: {
        name: 'Legacy Incident',
        location: { lat: 18.5613, lng: 73.697 },
        inviteTokenHash: '0'.repeat(64),
        owner: {
          participantId: 'part_legacy01',
          sessionId: 'sess-legacy',
          displayName: 'LegacyOwner',
          location: { lat: 18.5613, lng: 73.697 },
        },
      },
    };
    appendFileSync(join(dataDir, 'incidents.jsonl'), `${JSON.stringify(legacyEvent)}\n`, 'utf8');

    const { app } = await startTestApp({ dataDir });
    const res = await request(app.app)
      .post('/api/incidents/inc_legacy01/end')
      .send({ ownerToken: 'anything' });
    expect(res.status).toBe(403);
  });

  it('replays log across restart and skips a partial/corrupt last line with a warning', async () => {
    const dataDir = makeTempDir();
    const firstRun = await startTestApp({ dataDir });

    const created = await request(firstRun.app.app)
      .post('/api/incidents')
      .send({ name: 'Persisted Incident', displayName: 'Alice', sessionId: 'sess-a' });
    const { incident, inviteToken } = created.body;

    await request(firstRun.app.app)
      .post(`/api/incidents/${incident.incidentId}/join`)
      .send({ token: inviteToken, displayName: 'Bob', sessionId: 'sess-b' });

    // Close first app and append a partial/corrupt last line
    firstRun.app.io.close();
    firstRun.app.httpServer.close();
    const logFile = join(dataDir, 'incidents.jsonl');
    expect(readFileSync(logFile, 'utf8').trim().split('\n')).toHaveLength(2);
    appendFileSync(logFile, '{"incidentId":"corrupt-partial', 'utf8');

    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const secondRun = await startTestApp({ dataDir });
    expect(warnSpy).toHaveBeenCalledTimes(1);
    warnSpy.mockRestore();

    const fetched = await request(secondRun.app.app)
      .get(`/api/incidents/${incident.incidentId}`)
      .query({ token: inviteToken });
    expect(fetched.status).toBe(200);
    expect(fetched.body.incident.participants).toHaveLength(2);
    expect(fetched.body.incident.seq).toBe(2);
  });

  it('accepts ownerToken on incident:subscribe while active, rejects random token and post-end invite/owner tokens', async () => {
    const dataDir = makeTempDir();
    const { app, baseUrl } = await startTestApp({ dataDir });

    const created = await request(app.app)
      .post('/api/incidents')
      .send({ name: 'Owner Socket Auth', displayName: 'Alice', sessionId: 'sess-owner' });
    expect(created.status).toBe(201);
    const { incident, inviteToken, ownerToken } = created.body;

    const socket = await connectSocket(baseUrl);

    const randomSub = await new Promise<{ ok: boolean; error?: string }>((r) =>
      socket.emit(INCIDENT_SOCKET_EVENTS.SUBSCRIBE, { incidentId: incident.incidentId, token: 'random-bad-token' }, r),
    );
    expect(randomSub).toEqual({ ok: false, error: 'unauthorized' });

    const ownerSubActive = await new Promise<{ ok: boolean }>((r) =>
      socket.emit(INCIDENT_SOCKET_EVENTS.SUBSCRIBE, { incidentId: incident.incidentId, token: ownerToken }, r),
    );
    expect(ownerSubActive.ok).toBe(true);

    const ended = await request(app.app)
      .post(`/api/incidents/${incident.incidentId}/end`)
      .send({ ownerToken });
    expect(ended.status).toBe(200);

    const inviteSubEnded = await new Promise<{ ok: boolean; error?: string }>((r) =>
      socket.emit(INCIDENT_SOCKET_EVENTS.SUBSCRIBE, { incidentId: incident.incidentId, token: inviteToken }, r),
    );
    expect(inviteSubEnded).toEqual({ ok: false, error: 'unauthorized' });

    const ownerSubEnded = await new Promise<{ ok: boolean; error?: string }>((r) =>
      socket.emit(INCIDENT_SOCKET_EVENTS.SUBSCRIBE, { incidentId: incident.incidentId, token: ownerToken }, r),
    );
    expect(ownerSubEnded).toEqual({ ok: false, error: 'unauthorized' });

    socket.disconnect();
  });

  it('enforces direct message privacy, deduplicates chat & pins by eventId, and replays to late joiners', async () => {
    const dataDir = makeTempDir();
    const { app, baseUrl } = await startTestApp({ dataDir });

    const created = await request(app.app)
      .post('/api/incidents')
      .send({ name: 'Collab Test', displayName: 'Alice', sessionId: 'sess-a' });
    const { incident, inviteToken, participantId: aliceId } = created.body;

    const bobJoin = await request(app.app)
      .post(`/api/incidents/${incident.incidentId}/join`)
      .send({ token: inviteToken, displayName: 'Bob', sessionId: 'sess-b' });
    const bobId = bobJoin.body.participant.participantId;

    await request(app.app)
      .post(`/api/incidents/${incident.incidentId}/join`)
      .send({ token: inviteToken, displayName: 'Charlie', sessionId: 'sess-c' });

    const sockA = await connectSocket(baseUrl);
    const sockB = await connectSocket(baseUrl);
    const sockC = await connectSocket(baseUrl);
    const evA: PublicIncidentEvent[] = [];
    const evB: PublicIncidentEvent[] = [];
    const evC: PublicIncidentEvent[] = [];
    sockA.on(INCIDENT_SOCKET_EVENTS.EVENT, (e: PublicIncidentEvent) => evA.push(e));
    sockB.on(INCIDENT_SOCKET_EVENTS.EVENT, (e: PublicIncidentEvent) => evB.push(e));
    sockC.on(INCIDENT_SOCKET_EVENTS.EVENT, (e: PublicIncidentEvent) => evC.push(e));

    await new Promise((r) => sockA.emit(INCIDENT_SOCKET_EVENTS.SUBSCRIBE, { incidentId: incident.incidentId, token: inviteToken, sessionId: 'sess-a' }, r));
    await new Promise((r) => sockB.emit(INCIDENT_SOCKET_EVENTS.SUBSCRIBE, { incidentId: incident.incidentId, token: inviteToken, sessionId: 'sess-b' }, r));
    await new Promise((r) => sockC.emit(INCIDENT_SOCKET_EVENTS.SUBSCRIBE, { incidentId: incident.incidentId, token: inviteToken, sessionId: 'sess-c' }, r));

    // Direct message Bob -> Alice (sent twice with same eventId)
    const dm1 = await request(app.app)
      .post(`/api/incidents/${incident.incidentId}/messages`)
      .send({ token: inviteToken, sessionId: 'sess-b', eventId: 'evt-dm-1', toParticipantId: aliceId, text: 'secret-dm' });
    const dmDup = await request(app.app)
      .post(`/api/incidents/${incident.incidentId}/messages`)
      .send({ token: inviteToken, sessionId: 'sess-b', eventId: 'evt-dm-1', toParticipantId: aliceId, text: 'secret-dm' });
    expect(dm1.status).toBe(200);
    expect(dmDup.status).toBe(200);
    expect(dmDup.body.message.id).toBe(dm1.body.message.id);

    // All-to-all message from Bob
    const allMsg = await request(app.app)
      .post(`/api/incidents/${incident.incidentId}/messages`)
      .send({ token: inviteToken, sessionId: 'sess-b', eventId: 'evt-all-1', text: 'hello-all' });
    expect(allMsg.status).toBe(200);

    // Duplicate pin with same eventId
    const p1 = await request(app.app)
      .post(`/api/incidents/${incident.incidentId}/pins`)
      .send({ token: inviteToken, sessionId: 'sess-b', eventId: 'evt-pin-1', label: 'LZ Alpha', location: { lat: 18.561, lng: 73.697 } });
    const p2 = await request(app.app)
      .post(`/api/incidents/${incident.incidentId}/pins`)
      .send({ token: inviteToken, sessionId: 'sess-b', eventId: 'evt-pin-1', label: 'LZ Alpha', location: { lat: 18.561, lng: 73.697 } });
    expect(p1.status).toBe(200);
    expect(p2.body.pin.id).toBe(p1.body.pin.id);

    await new Promise((r) => setTimeout(r, 50));

    // Socket privacy: A and B received direct msg; C did NOT
    expect(evA.filter((e) => e.type === 'chat_message' && e.payload.text === 'secret-dm')).toHaveLength(1);
    expect(evB.filter((e) => e.type === 'chat_message' && e.payload.text === 'secret-dm')).toHaveLength(1);
    expect(evC.filter((e) => e.type === 'chat_message' && e.payload.text === 'secret-dm')).toHaveLength(0);
    expect(evC.filter((e) => e.type === 'chat_message' && e.payload.text === 'hello-all')).toHaveLength(1);

    // HTTP GET without sessionId returns only All messages and pins (never directs)
    const getNoSession = await request(app.app)
      .get(`/api/incidents/${incident.incidentId}`)
      .query({ token: inviteToken });
    expect(getNoSession.body.incident.messages.map((m: { text: string }) => m.text)).toEqual(['hello-all']);
    expect(getNoSession.body.incident.pins).toHaveLength(1);

    // Late joiner (Dave) sees All + pin in order, never the direct message
    await request(app.app)
      .post(`/api/incidents/${incident.incidentId}/join`)
      .send({ token: inviteToken, displayName: 'Dave', sessionId: 'sess-d' });
    const getDave = await request(app.app)
      .get(`/api/incidents/${incident.incidentId}`)
      .set('x-session-id', 'sess-d')
      .query({ token: inviteToken });
    expect(getDave.body.incident.messages.map((m: { text: string }) => m.text)).toEqual(['hello-all']);
    expect(getDave.body.incident.pins).toHaveLength(1);

    // Alice sees direct + All
    const getAlice = await request(app.app)
      .get(`/api/incidents/${incident.incidentId}`)
      .set('x-session-id', 'sess-a')
      .query({ token: inviteToken });
    expect(getAlice.body.incident.messages.map((m: { text: string }) => m.text)).toEqual(['secret-dm', 'hello-all']);
    expect(bobId).toBeTruthy();

    sockA.disconnect();
    sockB.disconnect();
    sockC.disconnect();
  });

  it('allows duplicate pin with same eventId when BUG_PIN_DUPLICATE is enabled', async () => {
    const dataDir = makeTempDir();
    const { app } = await startTestApp({ dataDir, bugPinDuplicate: true });

    const created = await request(app.app)
      .post('/api/incidents')
      .send({ name: 'Bug Pin Dup', displayName: 'Alice', sessionId: 'sess-a' });
    const { incident, inviteToken } = created.body;

    await request(app.app)
      .post(`/api/incidents/${incident.incidentId}/pins`)
      .send({ token: inviteToken, sessionId: 'sess-a', eventId: 'pin-evt-x', label: 'Marker X', location: { lat: 18.561, lng: 73.697 } });
    await request(app.app)
      .post(`/api/incidents/${incident.incidentId}/pins`)
      .send({ token: inviteToken, sessionId: 'sess-a', eventId: 'pin-evt-x', label: 'Marker X', location: { lat: 18.561, lng: 73.697 } });

    const fetched = await request(app.app)
      .get(`/api/incidents/${incident.incidentId}`)
      .query({ token: inviteToken });
    expect(fetched.body.incident.pins).toHaveLength(2);
  });

  it('returns timeline in seq order, filters directs by viewer, and redacts non-owner after end', async () => {
    const dataDir = makeTempDir();
    const { app } = await startTestApp({ dataDir });

    const created = await request(app.app)
      .post('/api/incidents')
      .send({ name: 'Timeline Test', displayName: 'Alice', sessionId: 'sess-a' });
    const { incident, inviteToken, ownerToken, participantId: aliceId } = created.body;

    await request(app.app)
      .post(`/api/incidents/${incident.incidentId}/join`)
      .send({ token: inviteToken, displayName: 'Bob', sessionId: 'sess-b' });
    await request(app.app)
      .post(`/api/incidents/${incident.incidentId}/join`)
      .send({ token: inviteToken, displayName: 'Charlie', sessionId: 'sess-c' });
    await request(app.app)
      .post(`/api/incidents/${incident.incidentId}/messages`)
      .send({ token: inviteToken, sessionId: 'sess-b', eventId: 't-dm-1', toParticipantId: aliceId, text: 'owner-only-dm' });
    await request(app.app)
      .post(`/api/incidents/${incident.incidentId}/messages`)
      .send({ token: inviteToken, sessionId: 'sess-b', eventId: 't-all-1', text: 'public-msg' });
    await request(app.app)
      .post(`/api/incidents/${incident.incidentId}/pins`)
      .send({ token: inviteToken, sessionId: 'sess-b', eventId: 't-pin-1', label: 'Base', location: { lat: 18.561, lng: 73.697 } });

    const charlieGet = await request(app.app)
      .get(`/api/incidents/${incident.incidentId}`)
      .set('x-session-id', 'sess-c')
      .query({ token: inviteToken });
    const charlieSeqs = charlieGet.body.incident.timeline.map((e: { seq: number }) => e.seq);
    expect(charlieSeqs).toEqual([...charlieSeqs].sort((a, b) => a - b));
    expect(JSON.stringify(charlieGet.body.incident.timeline)).not.toContain('owner-only-dm');
    expect(JSON.stringify(charlieGet.body.incident.timeline)).toContain('public-msg');

    await request(app.app)
      .post(`/api/incidents/${incident.incidentId}/end`)
      .send({ ownerToken });

    // Owner gets full ended timeline including direct message
    const ownerEnded = await request(app.app)
      .get(`/api/incidents/${incident.incidentId}`)
      .set('x-owner-token', ownerToken)
      .set('x-session-id', 'sess-a');
    expect(ownerEnded.body.incident.status).toBe('ended');
    const ownerSeqs = ownerEnded.body.incident.timeline.map((e: { seq: number }) => e.seq);
    expect(ownerSeqs).toEqual([1, 2, 3, 4, 5, 6, 7]);
    expect(JSON.stringify(ownerEnded.body.incident.timeline)).toContain('owner-only-dm');

    // Non-owner gets redacted summary (no timeline)
    const nonOwnerEnded = await request(app.app)
      .get(`/api/incidents/${incident.incidentId}`)
      .set('x-session-id', 'sess-c')
      .query({ token: inviteToken });
    expect(nonOwnerEnded.body.incident.status).toBe('ended');
    expect(nonOwnerEnded.body.incident.timeline).toBeUndefined();
  });

  it('returns timeline out of seq order when BUG_HISTORY_ORDER is enabled (chat/pins unaffected)', async () => {
    const dataDir = makeTempDir();
    const { app } = await startTestApp({ dataDir, bugHistoryOrder: true });

    const created = await request(app.app)
      .post('/api/incidents')
      .send({ name: 'Bug History Order', displayName: 'Alice', sessionId: 'sess-a' });
    const { incident, inviteToken } = created.body;

    await request(app.app)
      .post(`/api/incidents/${incident.incidentId}/messages`)
      .send({ token: inviteToken, sessionId: 'sess-a', eventId: 'ho-m1', text: 'first' });
    await request(app.app)
      .post(`/api/incidents/${incident.incidentId}/messages`)
      .send({ token: inviteToken, sessionId: 'sess-a', eventId: 'ho-m2', text: 'second' });

    const fetched = await request(app.app)
      .get(`/api/incidents/${incident.incidentId}`)
      .set('x-session-id', 'sess-a')
      .query({ token: inviteToken });
    const seqs = fetched.body.incident.timeline.map((e: { seq: number }) => e.seq);
    expect(seqs).toEqual([3, 2, 1]);
    expect(fetched.body.incident.messages.map((m: { text: string }) => m.text)).toEqual(['first', 'second']);
  });

  it('serves GET /api/incidents/:id/timeline strictly to owner after end, filters directs, and survives replay', async () => {
    const dataDir = makeTempDir();
    const { app } = await startTestApp({ dataDir });

    const created = await request(app.app)
      .post('/api/incidents')
      .send({ name: 'Timeline Route Test', displayName: 'Alice', sessionId: 'sess-a' });
    const { incident, inviteToken, ownerToken } = created.body;

    const bobJoin = await request(app.app)
      .post(`/api/incidents/${incident.incidentId}/join`)
      .send({ token: inviteToken, displayName: 'Bob', sessionId: 'sess-b' });
    const bobId = bobJoin.body.participant.participantId;

    const charlieJoin = await request(app.app)
      .post(`/api/incidents/${incident.incidentId}/join`)
      .send({ token: inviteToken, displayName: 'Charlie', sessionId: 'sess-c' });
    const charlieId = charlieJoin.body.participant.participantId;

    // Active incident -> 409 even with valid x-owner-token
    expect(
      (
        await request(app.app)
          .get(`/api/incidents/${incident.incidentId}/timeline`)
          .set('x-owner-token', ownerToken)
      ).status,
    ).toBe(409);

    // A -> B direct (owner is sender: MUST appear)
    await request(app.app)
      .post(`/api/incidents/${incident.incidentId}/messages`)
      .send({ token: inviteToken, sessionId: 'sess-a', eventId: 'tr-dm-ab', toParticipantId: bobId, text: 'alice-to-bob' });

    // B -> C direct (owner not involved: MUST NOT appear)
    await request(app.app)
      .post(`/api/incidents/${incident.incidentId}/messages`)
      .send({ token: inviteToken, sessionId: 'sess-b', eventId: 'tr-dm-bc', toParticipantId: charlieId, text: 'bob-to-charlie-secret' });

    // All message + pin
    await request(app.app)
      .post(`/api/incidents/${incident.incidentId}/messages`)
      .send({ token: inviteToken, sessionId: 'sess-b', eventId: 'tr-all-1', text: 'all-broadcast' });
    await request(app.app)
      .post(`/api/incidents/${incident.incidentId}/pins`)
      .send({ token: inviteToken, sessionId: 'sess-a', eventId: 'tr-pin-1', label: 'Staging', location: { lat: 18.561, lng: 73.697 } });

    const ended = await request(app.app)
      .post(`/api/incidents/${incident.incidentId}/end`)
      .send({ ownerToken });
    expect(ended.status).toBe(200);

    // Missing / wrong / invite token (query or body) -> all 403
    expect(
      (await request(app.app).get(`/api/incidents/${incident.incidentId}/timeline`)).status,
    ).toBe(403);
    expect(
      (
        await request(app.app)
          .get(`/api/incidents/${incident.incidentId}/timeline`)
          .set('x-owner-token', 'wrong-token')
      ).status,
    ).toBe(403);
    expect(
      (
        await request(app.app)
          .get(`/api/incidents/${incident.incidentId}/timeline`)
          .query({ token: inviteToken })
      ).status,
    ).toBe(403);
    expect(
      (
        await request(app.app)
          .get(`/api/incidents/${incident.incidentId}/timeline`)
          .send({ token: inviteToken })
      ).status,
    ).toBe(403);

    // Valid x-owner-token -> 200, ascending seq, no secrets, proper direct filtering
    const res = await request(app.app)
      .get(`/api/incidents/${incident.incidentId}/timeline`)
      .set('x-owner-token', ownerToken);
    expect(res.status).toBe(200);
    expect(res.body.incidentId).toBe(incident.incidentId);
    expect(res.body.endedAt).toBe(ended.body.incident.endedAt);

    const seqs = res.body.events.map((e: { seq: number }) => e.seq);
    expect(seqs).toEqual([...seqs].sort((a, b) => a - b));
    expect(seqs.length).toBeGreaterThanOrEqual(6);

    const serialized = JSON.stringify(res.body);
    expect(serialized).toContain('alice-to-bob');
    expect(serialized).toContain('all-broadcast');
    expect(serialized).toContain('Staging');
    expect(serialized).not.toContain('bob-to-charlie-secret');
    expect(serialized).not.toContain('TokenHash');
    expect(serialized).not.toContain('sessionId');
    expect(serialized).not.toContain(ownerToken);
    expect(serialized).not.toContain(inviteToken);

    // Replay into a fresh store/app instance preserves the exact timeline
    const replayed = await startTestApp({ dataDir });
    const replayedRes = await request(replayed.app.app)
      .get(`/api/incidents/${incident.incidentId}/timeline`)
      .set('x-owner-token', ownerToken);
    expect(replayedRes.status).toBe(200);
    expect(replayedRes.body.events).toEqual(res.body.events);
  });

  it('supports group chat (toParticipantIds) with strict validation, room privacy, dedup, and legacy JSONL replay', async () => {
    const dataDir = makeTempDir();
    const { app, baseUrl } = await startTestApp({ dataDir });

    const created = await request(app.app)
      .post('/api/incidents')
      .send({ name: 'Group Chat Test', displayName: 'Alice', sessionId: 'sess-a' });
    const { incident, inviteToken } = created.body;

    const bobJoin = await request(app.app)
      .post(`/api/incidents/${incident.incidentId}/join`)
      .send({ token: inviteToken, displayName: 'Bob', sessionId: 'sess-b' });
    const bobId = bobJoin.body.participant.participantId;

    const charlieJoin = await request(app.app)
      .post(`/api/incidents/${incident.incidentId}/join`)
      .send({ token: inviteToken, displayName: 'Charlie', sessionId: 'sess-c' });
    const charlieId = charlieJoin.body.participant.participantId;

    await request(app.app)
      .post(`/api/incidents/${incident.incidentId}/join`)
      .send({ token: inviteToken, displayName: 'Dana', sessionId: 'sess-d' });

    // Validation errors -> 400
    expect(
      (
        await request(app.app)
          .post(`/api/incidents/${incident.incidentId}/messages`)
          .send({ token: inviteToken, sessionId: 'sess-a', eventId: 'g-empty', toParticipantIds: [], text: 'bad' })
      ).status,
    ).toBe(400);
    expect(
      (
        await request(app.app)
          .post(`/api/incidents/${incident.incidentId}/messages`)
          .send({ token: inviteToken, sessionId: 'sess-a', eventId: 'g-unknown', toParticipantIds: [bobId, 'part_missing'], text: 'bad' })
      ).status,
    ).toBe(400);
    expect(
      (
        await request(app.app)
          .post(`/api/incidents/${incident.incidentId}/messages`)
          .send({ token: inviteToken, sessionId: 'sess-a', eventId: 'g-both', toParticipantId: bobId, toParticipantIds: [charlieId], text: 'bad' })
      ).status,
    ).toBe(400);

    const sockA = await connectSocket(baseUrl);
    const sockB = await connectSocket(baseUrl);
    const sockC = await connectSocket(baseUrl);
    const sockD = await connectSocket(baseUrl);
    const evA: PublicIncidentEvent[] = [];
    const evB: PublicIncidentEvent[] = [];
    const evC: PublicIncidentEvent[] = [];
    const evD: PublicIncidentEvent[] = [];
    sockA.on(INCIDENT_SOCKET_EVENTS.EVENT, (e: PublicIncidentEvent) => evA.push(e));
    sockB.on(INCIDENT_SOCKET_EVENTS.EVENT, (e: PublicIncidentEvent) => evB.push(e));
    sockC.on(INCIDENT_SOCKET_EVENTS.EVENT, (e: PublicIncidentEvent) => evC.push(e));
    sockD.on(INCIDENT_SOCKET_EVENTS.EVENT, (e: PublicIncidentEvent) => evD.push(e));

    await new Promise((r) => sockA.emit(INCIDENT_SOCKET_EVENTS.SUBSCRIBE, { incidentId: incident.incidentId, token: inviteToken, sessionId: 'sess-a' }, r));
    await new Promise((r) => sockB.emit(INCIDENT_SOCKET_EVENTS.SUBSCRIBE, { incidentId: incident.incidentId, token: inviteToken, sessionId: 'sess-b' }, r));
    await new Promise((r) => sockC.emit(INCIDENT_SOCKET_EVENTS.SUBSCRIBE, { incidentId: incident.incidentId, token: inviteToken, sessionId: 'sess-c' }, r));
    await new Promise((r) => sockD.emit(INCIDENT_SOCKET_EVENTS.SUBSCRIBE, { incidentId: incident.incidentId, token: inviteToken, sessionId: 'sess-d' }, r));

    // A -> [B, C]
    const g1 = await request(app.app)
      .post(`/api/incidents/${incident.incidentId}/messages`)
      .send({ token: inviteToken, sessionId: 'sess-a', eventId: 'g-bc', toParticipantIds: [bobId, charlieId], text: 'group-bc' });
    expect(g1.status).toBe(200);
    expect(g1.body.message.toParticipantIds).toEqual([bobId, charlieId]);
    expect(g1.body.message.toParticipantId).toBeNull();

    // A -> [B, B] (duplicates deduped, delivered once)
    const gDup = await request(app.app)
      .post(`/api/incidents/${incident.incidentId}/messages`)
      .send({ token: inviteToken, sessionId: 'sess-a', eventId: 'g-b-dup', toParticipantIds: [bobId, bobId], text: 'only-bob' });
    expect(gDup.status).toBe(200);
    expect(gDup.body.message.toParticipantIds).toEqual([bobId]);
    expect(gDup.body.message.toParticipantId).toBe(bobId);

    await new Promise((r) => setTimeout(r, 50));

    // Socket privacy
    expect(evA.filter((e) => e.type === 'chat_message' && e.payload.text === 'group-bc')).toHaveLength(1);
    expect(evB.filter((e) => e.type === 'chat_message' && e.payload.text === 'group-bc')).toHaveLength(1);
    expect(evC.filter((e) => e.type === 'chat_message' && e.payload.text === 'group-bc')).toHaveLength(1);
    expect(evD.filter((e) => e.type === 'chat_message' && e.payload.text === 'group-bc')).toHaveLength(0);

    expect(evA.filter((e) => e.type === 'chat_message' && e.payload.text === 'only-bob')).toHaveLength(1);
    expect(evB.filter((e) => e.type === 'chat_message' && e.payload.text === 'only-bob')).toHaveLength(1);
    expect(evC.filter((e) => e.type === 'chat_message' && e.payload.text === 'only-bob')).toHaveLength(0);

    // GET filtering
    const getD = await request(app.app)
      .get(`/api/incidents/${incident.incidentId}`)
      .set('x-session-id', 'sess-d')
      .query({ token: inviteToken });
    expect(getD.body.incident.messages).toHaveLength(0);
    expect(JSON.stringify(getD.body.incident.timeline)).not.toContain('group-bc');

    const getB = await request(app.app)
      .get(`/api/incidents/${incident.incidentId}`)
      .set('x-session-id', 'sess-b')
      .query({ token: inviteToken });
    expect(getB.body.incident.messages.map((m: { text: string }) => m.text)).toEqual(['group-bc', 'only-bob']);

    // Backward compat: append a legacy chat_message line with only toParticipantId (no toParticipantIds)
    const logFile = join(dataDir, 'incidents.jsonl');
    const legacyChat = {
      incidentId: incident.incidentId,
      seq: getB.body.incident.seq + 1,
      type: 'chat_message',
      timestamp: Date.now(),
      payload: {
        id: 'msg_legacy_dm',
        eventId: 'evt-legacy-dm',
        fromParticipantId: bobId,
        toParticipantId: charlieId,
        text: 'legacy-bc-dm',
      },
    };
    appendFileSync(logFile, `${JSON.stringify(legacyChat)}\n`, 'utf8');

    const replayed = await startTestApp({ dataDir });
    const getCharlieReplayed = await request(replayed.app.app)
      .get(`/api/incidents/${incident.incidentId}`)
      .set('x-session-id', 'sess-c')
      .query({ token: inviteToken });
    expect(getCharlieReplayed.body.incident.messages.map((m: { text: string }) => m.text)).toEqual([
      'group-bc',
      'legacy-bc-dm',
    ]);
    const getDanaReplayed = await request(replayed.app.app)
      .get(`/api/incidents/${incident.incidentId}`)
      .set('x-session-id', 'sess-d')
      .query({ token: inviteToken });
    expect(JSON.stringify(getDanaReplayed.body.incident.messages)).not.toContain('legacy-bc-dm');

    sockA.disconnect();
    sockB.disconnect();
    sockC.disconnect();
    sockD.disconnect();
  });
});
