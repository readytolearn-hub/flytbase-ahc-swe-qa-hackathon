import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium, expect } from '@playwright/test';

const BASE_URL = process.env.COCKPIT_URL ?? 'http://localhost:4010';
const API_URL = process.env.API_URL ?? 'http://localhost:4000';
const TIMEOUT = 10000;
const STARTUP_TIMEOUT = 30000;

class EnvError extends Error {
  constructor(message) {
    super(message);
    this.name = 'EnvError';
  }
}

async function waitForStack(page) {
  const deadline = Date.now() + STARTUP_TIMEOUT;
  let lastReason = 'unknown';

  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${API_URL}/api/health`);
      if (res.ok) {
        const body = await res.json();
        if (body.status === 'ok' && body.simulator === 'connected') {
          lastReason = 'backend ok';
          break;
        }
        lastReason = `health=${JSON.stringify(body)}`;
      } else {
        lastReason = `health HTTP ${res.status}`;
      }
    } catch (err) {
      lastReason = err instanceof Error ? err.message : String(err);
    }
    await new Promise((r) => setTimeout(r, 1000));
  }

  if (lastReason !== 'backend ok') {
    throw new EnvError(`Timed out waiting for stack health at ${API_URL}/api/health (${lastReason})`);
  }

  let frontendReady = false;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${BASE_URL}/incident/new`);
      if (res.ok) {
        frontendReady = true;
        break;
      }
      lastReason = `frontend HTTP ${res.status}`;
    } catch (err) {
      lastReason = err instanceof Error ? err.message : String(err);
    }
    await new Promise((r) => setTimeout(r, 1000));
  }

  if (!frontendReady) {
    throw new EnvError(`Timed out waiting for frontend at ${BASE_URL}/incident/new (${lastReason})`);
  }

  const remaining = Math.max(1000, deadline - Date.now());
  try {
    await page.goto(`${BASE_URL}/incident/new`, { timeout: remaining });
    await page.getByLabel('Incident name').waitFor({ state: 'visible', timeout: remaining });
  } catch (err) {
    throw new EnvError(
      `Timed out warming up ${BASE_URL}/incident/new: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

const rootDir = dirname(fileURLToPath(import.meta.url));
const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
const reportDir = join(rootDir, 'reports', timestamp);
mkdirSync(reportDir, { recursive: true });

async function getParticipants(page) {
  const names = await page.locator('.incident-participants ul.device-list li .device-name').allInnerTexts();
  return names.map((n) => n.replace(/\s*\(You\)$/, '').trim());
}

async function assertInvariants(pages, expectedNames, step, record) {
  for (const [label, page] of pages) {
    record(step, `Context ${label} has participants ${JSON.stringify(expectedNames)} with no duplicates`, 'pending');
    await expect
      .poll(async () => getParticipants(page), {
        timeout: TIMEOUT,
        message: `Context ${label} participant list mismatch`,
      })
      .toEqual(expectedNames);

    const actual = await getParticipants(page);
    if (new Set(actual).size !== actual.length) {
      record(step, `unique participants in Context ${label}`, actual);
      throw new Error(`Duplicate participant in Context ${label}: ${JSON.stringify(actual)}`);
    }

    record(step, `Context ${label} SVG participant markers === ${expectedNames.length}`, 'pending');
    await expect
      .poll(async () => page.locator('[data-testid="participant-marker"]').count(), {
        timeout: TIMEOUT,
        message: `Context ${label} SVG participant marker count mismatch`,
      })
      .toBe(expectedNames.length);

    record(step, `Context ${label} SVG drone markers === legend drone count`, 'pending');
    await expect
      .poll(
        async () => {
          const legendCount = await page.locator('.incident-drone-list li').count();
          const polygonCount = await page.locator('.incident-svg polygon').count();
          const svgDroneCount = Math.max(0, polygonCount - 1);
          return svgDroneCount === legendCount;
        },
        {
          timeout: TIMEOUT,
          message: `Context ${label} drone marker count does not match legend`,
        },
      )
      .toBe(true);
  }
}

async function main() {
  const browser = await chromium.launch();
  const contextA = await browser.newContext();
  const contextB = await browser.newContext();
  const contextC = await browser.newContext();

  await contextA.tracing.start({ screenshots: true, snapshots: true });
  await contextB.tracing.start({ screenshots: true, snapshots: true });
  await contextC.tracing.start({ screenshots: true, snapshots: true });

  const pageA = await contextA.newPage();
  const pageB = await contextB.newPage();
  const pageC = await contextC.newPage();

  const last = { step: 'init', expected: '', seen: '' };
  const record = (step, expected, seen) => {
    last.step = step;
    last.expected = String(expected);
    last.seen = typeof seen === 'string' ? seen : JSON.stringify(seen);
  };

  try {
    const incidentName = `QA Incident ${timestamp}`;

    // 0. Wait for stack health and warm up frontend
    record('stack-warmup', 'backend healthy with simulator connected and /incident/new ready', 'polling /api/health');
    await waitForStack(pageA);

    // 1. Context A (owner) creates an incident and opens the invite link
    record('create-incident', 'invite link rendered', 'navigating to /incident/new');
    await pageA.goto(`${BASE_URL}/incident/new`);
    await pageA.getByLabel('Incident name').fill(incidentName);
    await pageA.getByLabel(/Your display name/i).fill('Alice');
    await pageA.getByRole('button', { name: 'Create Incident' }).click();

    const inviteCode = pageA.locator('.incident-invite-code');
    await expect(inviteCode).toBeVisible({ timeout: TIMEOUT });
    const invitePath = (await inviteCode.innerText()).trim();
    const inviteUrl = `${BASE_URL}${invitePath}`;

    await pageA.getByRole('link', { name: /Open incident/i }).click();
    await expect(pageA.getByRole('heading', { name: incidentName })).toBeVisible({ timeout: TIMEOUT });

    // 2. Context B opens link, enters name, double-clicks Join quickly (with slow-network route), then refreshes
    record('double-click-join-B', 'Bob joins once and survives refresh', 'opening invite in Context B');
    await pageB.route('**/api/incidents/*/join', async (route) => {
      await new Promise((r) => setTimeout(r, 600));
      await route.continue();
    });
    await pageB.goto(inviteUrl);
    await pageB.getByLabel('Display name').fill('Bob');
    await pageB.getByRole('button', { name: 'Join Incident' }).dblclick();
    await expect(pageB.getByRole('button', { name: 'Leave' })).toBeVisible({ timeout: TIMEOUT });
    await pageB.unroute('**/api/incidents/*/join');

    await pageB.reload();
    await expect(pageB.getByRole('heading', { name: incidentName })).toBeVisible({ timeout: TIMEOUT });
    await assertInvariants(
      [
        ['A', pageA],
        ['B', pageB],
      ],
      ['Alice', 'Bob'],
      'after-B-join-refresh',
      record,
    );

    // 3. Context C joins via the same link with another name
    record('join-C', 'Charlie joins and all 3 contexts match', 'opening invite in Context C');
    await pageC.goto(inviteUrl);
    await pageC.getByLabel('Display name').fill('Charlie');
    await pageC.getByRole('button', { name: 'Join Incident' }).click();
    await expect(pageC.getByRole('button', { name: 'Leave' })).toBeVisible({ timeout: TIMEOUT });

    await assertInvariants(
      [
        ['A', pageA],
        ['B', pageB],
        ['C', pageC],
      ],
      ['Alice', 'Bob', 'Charlie'],
      'after-C-join',
      record,
    );

    // 3a. Verify rendered SVG drone marker positions match real simulator coordinates
    // (drones are stationary on dock before any flight commands/faults).
    record('drone-marker-positions', 'each drone marker data-lat/lng matches /api/control/state within 0.0001°', 'fetching /api/control/state');
    const stateRes = await fetch(`${API_URL}/api/control/state`);
    if (!stateRes.ok) {
      throw new EnvError(`Failed to fetch /api/control/state: HTTP ${stateRes.status}`);
    }
    const simState = await stateRes.json();
    const droneEntries = Object.entries(simState?.drones ?? {});
    if (droneEntries.length === 0) {
      throw new EnvError('No drones returned from /api/control/state');
    }

    const expectedPositions = droneEntries.map(([id, d]) => ({
      id,
      lat: Number(d.latitude),
      lng: Number(d.longitude),
    }));
    const lats = expectedPositions.map((p) => p.lat);
    const lngs = expectedPositions.map((p) => p.lng);
    const spreadOk =
      Math.max(...lats) - Math.min(...lats) > 0.0001 ||
      Math.max(...lngs) - Math.min(...lngs) > 0.0001;
    if (!spreadOk) {
      record('drone-marker-positions', 'distinct expected drone positions (>0.0001° spread)', expectedPositions);
      throw new Error(`Expected drone positions are not distinct: ${JSON.stringify(expectedPositions)}`);
    }

    const TOLERANCE_DEG = 0.0001;
    const positionResults = [];
    const mismatches = [];
    for (const exp of expectedPositions) {
      const marker = pageA.locator(`[data-testid="drone-marker"][data-device-id="${exp.id}"]`);
      await expect(marker).toBeVisible({ timeout: TIMEOUT });
      const actualLat = Number(await marker.getAttribute('data-lat'));
      const actualLng = Number(await marker.getAttribute('data-lng'));
      const dLat = Math.abs(actualLat - exp.lat);
      const dLng = Math.abs(actualLng - exp.lng);
      const entry = {
        id: exp.id,
        expected: { lat: exp.lat, lng: exp.lng },
        actual: { lat: actualLat, lng: actualLng },
        delta: { lat: Number(dLat.toFixed(6)), lng: Number(dLng.toFixed(6)) },
      };
      positionResults.push(entry);
      if (
        !Number.isFinite(actualLat) ||
        !Number.isFinite(actualLng) ||
        dLat > TOLERANCE_DEG ||
        dLng > TOLERANCE_DEG
      ) {
        mismatches.push(entry);
      }
    }

    if (mismatches.length > 0) {
      record('drone-marker-positions', `all drone markers within ${TOLERANCE_DEG}° of /api/control/state`, positionResults);
      throw new Error(
        `Drone marker position mismatch: ${JSON.stringify(mismatches)}`,
      );
    }

    const urlObj = new URL(inviteUrl);
    const incidentId = urlObj.pathname.split('/').pop();
    const token = urlObj.searchParams.get('token');

    // 3b. Joined non-owner (Context C) attempts to end incident using invite token + owner participantId
    record('nonowner-end-rejected', 'HTTP 403 and incident remains active for owner', 'sending non-owner POST /end from Context C');
    const nonOwnerEndRes = await pageC.evaluate(
      async ({ apiUrl, incidentId, token }) => {
        const getRes = await fetch(
          `${apiUrl}/api/incidents/${encodeURIComponent(incidentId)}?token=${encodeURIComponent(token)}`,
        );
        if (!getRes.ok) {
          return { stage: 'get', status: getRes.status, ownerParticipantId: null };
        }
        const getBody = await getRes.json();
        const ownerParticipantId = getBody?.incident?.ownerParticipantId ?? null;
        if (!ownerParticipantId) {
          return { stage: 'missing-owner-id', status: getRes.status, ownerParticipantId: null };
        }
        const endRes = await fetch(`${apiUrl}/api/incidents/${encodeURIComponent(incidentId)}/end`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            token,
            participantId: ownerParticipantId,
          }),
        });
        return { stage: 'end', status: endRes.status, ownerParticipantId };
      },
      { apiUrl: API_URL, incidentId, token },
    );

    if (nonOwnerEndRes.stage !== 'end' || nonOwnerEndRes.status !== 403) {
      record('nonowner-end-rejected', 'HTTP 403', nonOwnerEndRes);
      throw new Error(
        `Expected non-owner end to be rejected with HTTP 403, got ${JSON.stringify(nonOwnerEndRes)}`,
      );
    }

    await expect(pageA.locator('.incident-header .pill-open', { hasText: 'Active' })).toBeVisible({
      timeout: TIMEOUT,
    });
    await expect(pageA.getByRole('button', { name: 'End Incident' })).toBeVisible({ timeout: TIMEOUT });
    await expect(pageA.getByText('This incident has ended. Joins and actions are disabled.')).toBeHidden({
      timeout: TIMEOUT,
    });

    // 3c. Freshness badge leaves Live under 100% telemetry drop (socket stays connected) and returns after clear
    const firstDroneBadge = pageA.locator('.incident-drone-list li .freshness-badge').first();
    record('freshness-initial-live', 'first drone badge visible and Live', 'waiting for drone list');
    await expect(firstDroneBadge).toBeVisible({ timeout: TIMEOUT });
    await expect
      .poll(async () => (await firstDroneBadge.innerText()).trim(), {
        timeout: TIMEOUT,
        message: 'Expected first drone freshness badge to start as Live',
      })
      .toBe('Live');

    let faultActive = false;
    try {
      record('freshness-fault-injected', 'HTTP 200 from POST /api/control/fault { kind: "socket-drop", value: 100 }', 'injecting fault');
      const injectRes = await fetch(`${API_URL}/api/control/fault`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ kind: 'socket-drop', value: 100 }),
      });
      if (!injectRes.ok) {
        record('freshness-fault-injected', 'HTTP 200', `HTTP ${injectRes.status}`);
        throw new Error(`Failed to inject socket-drop fault: HTTP ${injectRes.status}`);
      }
      faultActive = true;

      record('freshness-leaves-live', 'first drone badge becomes Delayed or Stale (not Live/Disconnected)', 'polling badge');
      await expect
        .poll(
          async () => {
            const text = (await firstDroneBadge.innerText()).trim();
            record('freshness-leaves-live', 'Delayed or Stale', text);
            return text;
          },
          {
            timeout: TIMEOUT,
            message: 'Expected drone freshness badge to transition to Delayed or Stale after 100% telemetry drop',
          },
        )
        .toMatch(/^(Delayed|Stale)$/);

      record('freshness-fault-cleared', 'HTTP 200 from DELETE /api/control/fault', 'clearing faults');
      const clearRes = await fetch(`${API_URL}/api/control/fault`, { method: 'DELETE' });
      if (!clearRes.ok) {
        record('freshness-fault-cleared', 'HTTP 200', `HTTP ${clearRes.status}`);
        throw new Error(`Failed to clear faults: HTTP ${clearRes.status}`);
      }
      faultActive = false;

      record('freshness-returns-live', 'first drone badge returns to Live', 'polling badge');
      await expect
        .poll(async () => (await firstDroneBadge.innerText()).trim(), {
          timeout: TIMEOUT,
          message: 'Expected drone freshness badge to return to Live after clearing fault',
        })
        .toBe('Live');
    } finally {
      if (faultActive) {
        await fetch(`${API_URL}/api/control/fault`, { method: 'DELETE' }).catch(() => undefined);
      }
    }

    // 3d. Video freeze scenario on selected drone detail panel
    const firstDroneRow = pageA.locator('.incident-drone-list li').first();
    const selectedDroneId = await firstDroneRow.getAttribute('data-device-id');
    record('video-select-drone', 'drone detail panel opens for selected drone', 'clicking first drone row');
    await firstDroneRow.click();
    const detailPanel = pageA.locator('[data-testid="drone-detail-panel"]');
    await expect(detailPanel).toBeVisible({ timeout: TIMEOUT });
    await expect(detailPanel).toHaveAttribute('data-device-id', selectedDroneId ?? '');

    const videoState = detailPanel.locator('[data-testid="video-state"]');
    const videoEl = detailPanel.locator('video[data-testid="video-player"]');

    const getDecodedFrames = async () =>
      videoEl
        .evaluate((el) => {
          const q = typeof el.getVideoPlaybackQuality === 'function' ? el.getVideoPlaybackQuality() : null;
          return q ? q.totalVideoFrames : null;
        })
        .catch(() => null);

    const waitForFramesAdvancing = async (timeoutMs) => {
      const deadline = Date.now() + timeoutMs;
      let prevFrames = null;
      while (Date.now() < deadline) {
        const label = ((await videoState.innerText().catch(() => '')) ?? '').trim();
        const frames = await getDecodedFrames();
        if (label === 'live' && typeof frames === 'number') {
          if (prevFrames !== null && frames > prevFrames) {
            return true;
          }
          prevFrames = frames;
        } else {
          prevFrames = null;
        }
        await new Promise((r) => setTimeout(r, 500));
      }
      return false;
    };

    record('video-pre-freeze-playing', 'video label is live and frames advance before freeze', 'waiting for initial playback');
    const initiallyPlaying = await waitForFramesAdvancing(15000);
    if (!initiallyPlaying) {
      throw new EnvError(`Video never played (advancing frames + live label) for ${selectedDroneId} before freeze`);
    }

    let videoFaultActive = false;
    try {
      record('video-freeze-injected', `HTTP 200 from POST /api/control/fault { kind: "video-freeze", deviceId: "${selectedDroneId}", seconds: 15 }`, 'injecting video freeze');
      const freezeRes = await fetch(`${API_URL}/api/control/fault`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ kind: 'video-freeze', deviceId: selectedDroneId, seconds: 15 }),
      });
      if (!freezeRes.ok) {
        record('video-freeze-injected', 'HTTP 200', `HTTP ${freezeRes.status}`);
        throw new Error(`Failed to inject video-freeze fault: HTTP ${freezeRes.status}`);
      }
      videoFaultActive = true;

      record('video-freeze-detected', 'frames stop AND label leaves "live" within 6s', 'polling video totalVideoFrames and label');
      const freezeDeadline = Date.now() + 6000;
      let leftLive = false;
      let framesStopped = false;
      let lastLabel = '';
      let sampleA = null;
      let sampleAAt = 0;

      while (Date.now() < freezeDeadline) {
        lastLabel = ((await videoState.innerText().catch(() => '')) ?? '').trim();
        if (lastLabel && lastLabel !== 'live') {
          leftLive = true;
        }
        const frames = await getDecodedFrames();
        if (frames === null) {
          framesStopped = true;
        } else if (sampleA === null) {
          sampleA = frames;
          sampleAAt = Date.now();
        } else if (Date.now() - sampleAAt >= 1200) {
          if (frames <= sampleA) {
            framesStopped = true;
          } else {
            sampleA = frames;
            sampleAAt = Date.now();
          }
        }
        if (leftLive && framesStopped) break;
        await new Promise((r) => setTimeout(r, 300));
      }

      if (!leftLive) {
        record('video-freeze-detected', 'label !== "live" within 6s', lastLabel);
        throw new Error(`Video label stayed "${lastLabel}" instead of leaving "live" within 6s of freeze`);
      }
      if (!framesStopped) {
        record('video-freeze-detected', 'frames stopped during freeze', 'totalVideoFrames kept advancing');
        throw new Error('Video frames did not stop advancing during video-freeze fault');
      }

      // Allow up to 15s freeze window + 30s recovery window for WHEP reconnect + live playback
      record('video-recovery', 'video recovers to live with advancing frames within 30s after freeze', 'waiting for recovery');
      const recovered = await waitForFramesAdvancing(45000);
      if (!recovered) {
        throw new EnvError(`Video failed to recover to live/advancing frames within 30s after 15s freeze for ${selectedDroneId}`);
      }
      videoFaultActive = false;
    } finally {
      if (videoFaultActive) {
        await fetch(`${API_URL}/api/control/fault`, { method: 'DELETE' }).catch(() => undefined);
      }
    }

    // 3e. Chat privacy (direct B->A hidden from C, All visible in all), pin dedup, late joiner (Context D)
    record('chat-privacy', 'direct B->A visible in A & B, hidden from C; All visible in A, B, C', 'sending chat messages from Context B');
    const dmText = `DM-${timestamp}`;
    const allText = `ALL-${timestamp}`;
    await pageB.locator('[data-testid="chat-recipients"]').getByLabel('Alice').check();
    await pageB.getByLabel('Chat message').fill(dmText);
    await pageB.locator('[data-testid="incident-chat"] button[type="submit"]').click();
    await expect(pageA.locator('[data-testid="chat-message"]', { hasText: dmText })).toBeVisible({ timeout: TIMEOUT });
    await expect(pageB.locator('[data-testid="chat-message"]', { hasText: dmText })).toBeVisible({ timeout: TIMEOUT });
    await expect(pageC.locator('[data-testid="chat-message"]', { hasText: dmText })).toHaveCount(0);

    await pageB.locator('[data-testid="chat-recipients"]').getByLabel('All').check();
    await pageB.getByLabel('Chat message').fill(allText);
    await pageB.locator('[data-testid="incident-chat"] button[type="submit"]').click();
    await expect(pageA.locator('[data-testid="chat-message"]', { hasText: allText })).toBeVisible({ timeout: TIMEOUT });
    await expect(pageB.locator('[data-testid="chat-message"]', { hasText: allText })).toBeVisible({ timeout: TIMEOUT });
    await expect(pageC.locator('[data-testid="chat-message"]', { hasText: allText })).toBeVisible({ timeout: TIMEOUT });

    // Group-of-one check: A sends to [Bob] via toParticipantIds -> A & B see it, C does not
    record('group-chat-privacy', 'A->[B] group message visible in A & B, hidden from C', 'posting group message from Context A');
    const groupText = `GRP-${timestamp}`;
    const groupRes = await pageA.evaluate(
      async ({ apiUrl, incidentId, token, groupText, eventId }) => {
        const sessionId = sessionStorage.getItem('incident_session_id');
        const incRes = await fetch(
          `${apiUrl}/api/incidents/${encodeURIComponent(incidentId)}?token=${encodeURIComponent(token)}`,
        );
        const incBody = await incRes.json();
        const bob = (incBody?.incident?.participants ?? []).find((p) => p.displayName === 'Bob');
        if (!bob) return { status: 0, error: 'Bob not found' };
        const res = await fetch(`${apiUrl}/api/incidents/${encodeURIComponent(incidentId)}/messages`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            token,
            sessionId,
            eventId,
            toParticipantIds: [bob.participantId],
            text: groupText,
          }),
        });
        return { status: res.status };
      },
      { apiUrl: API_URL, incidentId, token, groupText, eventId: `grp-${timestamp}` },
    );
    if (groupRes.status !== 200) {
      throw new Error(`Expected 200 for group chat post, got ${JSON.stringify(groupRes)}`);
    }
    await expect(pageA.locator('[data-testid="chat-message"]', { hasText: groupText })).toBeVisible({ timeout: TIMEOUT });
    await expect(pageB.locator('[data-testid="chat-message"]', { hasText: groupText })).toBeVisible({ timeout: TIMEOUT });
    await expect(pageC.locator('[data-testid="chat-message"]', { hasText: groupText })).toHaveCount(0);

    record('pin-dedup', 'sending same pin eventId twice yields exactly 1 map pin', 'posting duplicate pin eventId');
    const pinEventId = `pin-dedup-${timestamp}`;
    const pinLabel = `LZ-${timestamp.slice(-6)}`;
    const pinPostResult = await pageB.evaluate(
      async ({ apiUrl, incidentId, token, pinEventId, pinLabel }) => {
        const sessionId = sessionStorage.getItem('incident_session_id');
        const body = JSON.stringify({
          token,
          sessionId,
          eventId: pinEventId,
          label: pinLabel,
          location: { lat: 18.5613, lng: 73.697 },
        });
        const r1 = await fetch(`${apiUrl}/api/incidents/${encodeURIComponent(incidentId)}/pins`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body,
        });
        const r2 = await fetch(`${apiUrl}/api/incidents/${encodeURIComponent(incidentId)}/pins`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body,
        });
        return { s1: r1.status, s2: r2.status };
      },
      { apiUrl: API_URL, incidentId, token, pinEventId, pinLabel },
    );
    if (pinPostResult.s1 !== 200 || pinPostResult.s2 !== 200) {
      throw new Error(`Expected 200 for pin posts, got ${JSON.stringify(pinPostResult)}`);
    }
    const matchingPins = pageA.locator(`[data-testid="map-pin"][data-event-id="${pinEventId}"]`);
    await expect(matchingPins).toHaveCount(1, { timeout: TIMEOUT });

    record('late-joiner-replay', 'late joiner sees All message and pin in order, never direct message', 'opening Context D');
    const contextD = await browser.newContext();
    try {
      const pageD = await contextD.newPage();
      await pageD.goto(inviteUrl, { waitUntil: 'domcontentloaded', timeout: 60000 });
      await pageD.getByLabel('Display name').fill('Dana');
      await pageD.getByRole('button', { name: 'Join Incident' }).click();
      await expect(pageD.getByRole('button', { name: 'Leave' })).toBeVisible({ timeout: TIMEOUT });
      await expect(pageD.locator('[data-testid="chat-message"]', { hasText: allText })).toBeVisible({ timeout: TIMEOUT });
      await expect(pageD.locator('[data-testid="chat-message"]', { hasText: dmText })).toHaveCount(0);
      await expect(pageD.locator(`[data-testid="map-pin"][data-event-id="${pinEventId}"]`)).toHaveCount(1, {
        timeout: TIMEOUT,
      });
    } finally {
      await contextD.close();
    }

    // 3f. Timeline panel shows events in strictly increasing seq order while active
    record('timeline-seq-order-active', 'timeline entries strictly increasing by seq', 'reloading Context A to verify backend timeline order');
    await pageA.reload({ waitUntil: 'domcontentloaded', timeout: 60000 });
    await expect(pageA.locator('[data-testid="incident-timeline"]')).toBeVisible({ timeout: TIMEOUT });
    const activeSeqs = await pageA
      .locator('[data-testid="timeline-entry"]')
      .evaluateAll((els) => els.map((el) => Number(el.getAttribute('data-seq'))));
    if (activeSeqs.length < 2) {
      record('timeline-seq-order-active', '>= 2 timeline entries', activeSeqs);
      throw new Error(`Expected >= 2 timeline entries, got ${JSON.stringify(activeSeqs)}`);
    }
    for (let i = 1; i < activeSeqs.length; i++) {
      if (!(activeSeqs[i] > activeSeqs[i - 1])) {
        record('timeline-seq-order-active', 'strictly increasing seq order', activeSeqs);
        throw new Error(`Timeline out of seq order while active: ${JSON.stringify(activeSeqs)}`);
      }
    }

    // 3g. Mobile layout check at 375x740 (no horizontal overflow, chat controls visible, SVG map not collapsed)
    record('mobile-layout', 'at 375x740: scrollWidth <= clientWidth + 1, chat input & send visible, SVG width > 100', 'setting viewport to 375x740');
    const prevViewport = pageA.viewportSize() ?? { width: 1280, height: 720 };
    try {
      await pageA.setViewportSize({ width: 375, height: 740 });
      const overflowMetrics = await pageA.evaluate(() => ({
        scrollWidth: document.documentElement.scrollWidth,
        clientWidth: document.documentElement.clientWidth,
      }));
      if (overflowMetrics.scrollWidth > overflowMetrics.clientWidth + 1) {
        record('mobile-layout', 'scrollWidth <= clientWidth + 1', overflowMetrics);
        throw new Error(
          `Horizontal overflow at 375px: scrollWidth=${overflowMetrics.scrollWidth} > clientWidth=${overflowMetrics.clientWidth}`,
        );
      }
      await expect(pageA.getByLabel('Chat message')).toBeVisible({ timeout: TIMEOUT });
      await expect(pageA.locator('[data-testid="incident-chat"] button[type="submit"]')).toBeVisible({
        timeout: TIMEOUT,
      });
      const svgBox = await pageA.locator('.incident-svg').boundingBox();
      if (!svgBox || svgBox.width <= 100) {
        record('mobile-layout', '.incident-svg width > 100 at 375px', svgBox);
        throw new Error(`Incident SVG map collapsed at 375px: ${JSON.stringify(svgBox)}`);
      }
      const timelineHeights = await pageA
        .locator('[data-testid="timeline-entry"]')
        .evaluateAll((els) => els.map((el) => Math.round(el.getBoundingClientRect().height)));
      const tallEntries = timelineHeights.filter((h) => h >= 150);
      if (tallEntries.length > 0) {
        record('mobile-layout', 'each timeline-entry height < 150px at 375px', timelineHeights);
        throw new Error(`Timeline entry too tall at 375px (expected < 150px): ${JSON.stringify(timelineHeights)}`);
      }
    } finally {
      await pageA.setViewportSize(prevViewport);
    }

    // 4. Owner ends incident; Context C reloads and tries to join with a new name
    record('end-incident', 'incident shows ended state', 'clicking End Incident in Context A');
    await pageA.getByRole('button', { name: 'End Incident' }).click();
    await expect(pageA.getByText('This incident has ended. Joins and actions are disabled.')).toBeVisible({
      timeout: TIMEOUT,
    });

    // 4a. Owner reloads after end -> full read-only Timeline still visible in seq order, inputs hidden
    record('timeline-owner-ended-readonly', 'owner sees read-only seq-ordered timeline after end with actions hidden', 'reloading Context A after end');
    await pageA.reload({ waitUntil: 'domcontentloaded', timeout: 60000 });
    await expect(pageA.locator('[data-testid="incident-timeline"]')).toBeVisible({ timeout: TIMEOUT });
    await expect(pageA.locator('[data-testid="drone-detail-panel"]')).toHaveCount(0);
    await expect(pageA.locator('video')).toHaveCount(0);
    await expect(pageA.locator('[data-testid="drone-marker"]')).toHaveCount(0);
    await expect(pageA.locator('.incident-drone-list')).toHaveCount(0);
    await expect(pageA.getByRole('button', { name: 'Send' })).toHaveCount(0);
    await expect(pageA.getByRole('button', { name: 'Place pin' })).toHaveCount(0);
    await expect(pageA.getByRole('button', { name: 'Leave' })).toHaveCount(0);
    await expect(pageA.getByRole('button', { name: 'End Incident' })).toHaveCount(0);
    const endedOwnerSeqs = await pageA
      .locator('[data-testid="timeline-entry"]')
      .evaluateAll((els) => els.map((el) => Number(el.getAttribute('data-seq'))));
    for (let i = 1; i < endedOwnerSeqs.length; i++) {
      if (!(endedOwnerSeqs[i] > endedOwnerSeqs[i - 1])) {
        record('timeline-owner-ended-readonly', 'strictly increasing seq order after end', endedOwnerSeqs);
        throw new Error(`Owner post-end timeline out of seq order: ${JSON.stringify(endedOwnerSeqs)}`);
      }
    }

    record('reload-C-after-end', 'Context C shows ended state, hides Join, and redacts timeline', 'reloading Context C');
    await pageC.reload({ waitUntil: 'domcontentloaded', timeout: 60000 });
    await expect(pageC.getByText('This incident has ended. Joins and actions are disabled.')).toBeVisible({
      timeout: TIMEOUT,
    });
    await expect(pageC.getByRole('button', { name: 'Join Incident' })).toBeHidden({ timeout: TIMEOUT });
    await expect(pageC.locator('[data-testid="incident-timeline"]')).toHaveCount(0);

    record('post-end-join-rejected', 'join rejected (HTTP 4xx) after incident end', 'sending join request');
    const joinRes = await pageC.evaluate(
      async ({ apiUrl, incidentId, token }) => {
        const res = await fetch(`${apiUrl}/api/incidents/${encodeURIComponent(incidentId)}/join`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            token,
            displayName: 'Dave',
            sessionId: `post-end-${Date.now()}`,
          }),
        });
        return { ok: res.ok, status: res.status };
      },
      { apiUrl: API_URL, incidentId, token },
    );

    if (joinRes.ok) {
      record('post-end-join-rejected', 'HTTP 409 / !ok', `${joinRes.status} (allowed)`);
      throw new Error(`Expected post-end join to be rejected, but got status ${joinRes.status}`);
    }

    const finalNamesC = await getParticipants(pageC);
    if (finalNamesC.includes('Dave')) {
      record('post-end-join-rejected', 'Dave absent from participant list', finalNamesC);
      throw new Error(`Dave appeared in participant list after end: ${JSON.stringify(finalNamesC)}`);
    }

    await contextA.tracing.stop();
    await contextB.tracing.stop();
    await contextC.tracing.stop();

    writeFileSync(
      join(reportDir, 'report.json'),
      JSON.stringify({ status: 'PASS', timestamp }, null, 2),
      'utf8',
    );
    console.log('PASS');
  } catch (err) {
    await Promise.allSettled([
      pageA.screenshot({ path: join(reportDir, 'context-a.png'), fullPage: true }),
      pageB.screenshot({ path: join(reportDir, 'context-b.png'), fullPage: true }),
      pageC.screenshot({ path: join(reportDir, 'context-c.png'), fullPage: true }),
      contextA.tracing.stop({ path: join(reportDir, 'trace-a.zip') }),
      contextB.tracing.stop({ path: join(reportDir, 'trace-b.zip') }),
      contextC.tracing.stop({ path: join(reportDir, 'trace-c.zip') }),
    ]);

    const isEnv = err instanceof EnvError;
    const status = isEnv ? 'ENV' : 'FAIL';
    const report = {
      status,
      timestamp,
      step: last.step,
      expected: last.expected,
      seen: last.seen,
      error: (err instanceof Error ? err.message : String(err)),
    };
    writeFileSync(join(reportDir, 'report.json'), JSON.stringify(report, null, 2), 'utf8');
    console.error(`${status} [${report.step}]: ${report.error}`);
    console.error(`Report saved to: ${reportDir}`);
    process.exitCode = isEnv ? 2 : 1;
  } finally {
    await browser.close();
  }
}

main();
