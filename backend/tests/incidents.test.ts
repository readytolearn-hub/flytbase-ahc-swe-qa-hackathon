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

async function startTestApp(opts: { dataDir: string; bugDuplicateJoin?: boolean }) {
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
    const { incident, inviteToken, participantId, inviteLink } = created.body;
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

    // Location update: requires valid token & matching caller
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
        participantId: joined.body.participant.participantId,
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

    // Leave Bob
    const left = await request(app.app)
      .post(`/api/incidents/${incident.incidentId}/leave`)
      .send({ token: inviteToken, participantId: joined.body.participant.participantId });
    expect(left.status).toBe(200);
    expect(left.body.incident.participants).toHaveLength(1);
    expect(left.body.incident.seq).toBe(4);

    // Non-owner cannot end
    const badEnd = await request(app.app)
      .post(`/api/incidents/${incident.incidentId}/end`)
      .send({ token: inviteToken, sessionId: 'sess-bob' });
    expect(badEnd.status).toBe(403);

    // Owner ends incident -> broadcasts end and unsubscribes all sockets from incident:<id>
    const ended = await request(app.app)
      .post(`/api/incidents/${incident.incidentId}/end`)
      .send({ token: inviteToken, participantId });
    expect(ended.status).toBe(200);
    expect(ended.body.incident.status).toBe('ended');
    expect(ended.body.incident.seq).toBe(5);

    await new Promise((r) => setTimeout(r, 50));
    expect(events.map((e) => [e.type, e.seq])).toEqual([
      ['join', 2],
      ['location', 3],
      ['leave', 4],
      ['end', 5],
    ]);
    const roomSockets = await app.io.of('/').in(`incident:${incident.incidentId}`).fetchSockets();
    expect(roomSockets).toHaveLength(0);

    // Post-end joins and actions (including location) are rejected
    expect(
      (
        await request(app.app)
          .post(`/api/incidents/${incident.incidentId}/location`)
          .send({ token: inviteToken, participantId, location: { lat: 18.522, lng: 73.858 } })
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
          .send({ token: inviteToken, participantId })
      ).status,
    ).toBe(409);
    expect(
      (
        await request(app.app)
          .post(`/api/incidents/${incident.incidentId}/end`)
          .send({ token: inviteToken, participantId })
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
});
