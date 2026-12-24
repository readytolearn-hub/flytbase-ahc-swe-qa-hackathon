# Incident Collaboration & QA Design

**Tools/models:** Antigravity coding agent, Playwright, Vitest, Docker Compose  
**Deadline:** Submission deadline: 25 Dec 2026, 17:00 IST.

## 1. Approach

The feature was broken into small, verifiable slices (`slice 1` core room → `slice 2` map & freshness → `Phase A` non-owner end & health wait → `Phase B` freshness browser test → `Phase C` drone detail panel & video freeze → `Phase D` coordinate check → `Phase E` chat privacy, pins & late joiner). Before code changes, the agent proposed the exact files, routes, and diff plan and waited for approval; each slice was verified with `npm run typecheck`, `npm test`, and live Playwright runs against Docker Compose before committing.

For Phase E, scope was intentionally reduced to fit safely: all/direct chat with server-side privacy, map pins with `eventId` dedup, and late-joiner replay were implemented, while zones, `chat_ack` delivery indicators, and offline reconnect queueing were deferred as planned.

I chose a lightweight SVG shared map over reusing the full Cesium 3D map for the incident page to keep the shared view fast and DOM-testable (data-lat/lng positions with 1e-4° tolerance), while leaving the cockpit 3D map untouched. Incident events are stored in-memory + JSONL rather than a database to keep setup zero-dependency for the two-day window.

## 2. Product Architecture

```text
simulator ──(socket.io /sim)──▶ backend (Express + socket.io) ──(socket.io + HTTP)──▶ frontend (React + Vite)
                                   │                                                      ├─ / (CockpitPage)
                                   ├─ /api/incidents/* + incidents.jsonl (replay)         ├─ /incident/new
                                   └─ /api/control/* (unchanged)                          └─ /incident/:incidentId?token=...
```

- **Incident store (`backend/src/incidents/store.ts`):** In-memory state backed by append-only `backend/data/incidents.jsonl`. Each event (`create`, `join`, `leave`, `location`, `end`, `chat_message`, `pin`) gets a monotonic `seq` and replays on restart (skipping a corrupt last line with a warning).
- **Access & privacy:** 192-bit invite and owner tokens stored as SHA-256 hashes and verified with `timingSafeEqual`. Ending an incident closes rooms and returns redacted `EndedIncidentSummary` to invitees. Direct chat messages are emitted only to per-participant rooms `incident:<id>:p:<senderId>` and `incident:<id>:p:<recipientId>` — never to `incident:<id>` — and `GET /api/incidents/:id` without `sessionId` returns only `All` messages and pins.
- **Incident UI (`frontend/src/pages/IncidentPage.tsx`):** Reuses existing telemetry store (`devices`, `data[deviceId]`) and `VideoTile` (no changes to telemetry topics, simulator, or `/api/control/*`). Selecting a drone highlights it and shows a strictly isolated detail panel reading only `data[selectedDeviceId]`.
- **Freshness (`frontend/src/utils/freshness.ts`, `hooks/useFreshness.ts`):** 5 states computed per drone from payload timestamps (`global_position.timestamp`, `heartbeat.device_heartbeat_timestamp`) with a 500 ms tick wired to `socketClient.onStatus`: `Unavailable` (null timestamp), `Disconnected` (socket down), `Live` (`< 2000 ms`), `Delayed` (`2000–4999 ms`), `Stale` (`>= 5000 ms`).
- **Video stall detection (`frontend/src/components/whep.ts`):** Polls `RTCPeerConnection.getStats()` every `500 ms` for `inbound-rtp` video `framesDecoded` and triggers `reconnecting` when frames stall for `> 2500 ms`, recovering automatically when the MediaMTX path returns.

## 3. Testing System

- **Harness:** `testing/run-test.mjs` (run via `testing/run.ps1`) uses Playwright with 3–4 isolated browser contexts (`A` owner, `B` joiner, `C` joiner, `D` late joiner) plus Vitest unit/integration tests (`backend`, `simulator`, `frontend`, `protocol`).
- **Three layers:** (1) deterministic UI-vs-API checks, (2) requirements-derived invariants (unique participants, marker counts, privacy), and (3) fault injection via `/api/control/fault`.
- **Classification:** Startup/health/warm-up and video pre-play/recovery timeouts report `ENV` (exit code `2`); assertion mismatches report `FAIL` (exit code `1`). On failure, `report.json`, screenshots, and Playwright traces are saved under `testing/reports/<timestamp>/`.
- **Hard areas tested:**
  - **Map coordinates:** DOM `data-lat`/`data-lng` compared against `GET /api/control/state` within `0.0001°` (plus spread check so identical/zero positions cannot pass).
  - **Video freeze:** `video.getVideoPlaybackQuality().totalVideoFrames` confirms frames stop under `video-freeze` (`15 s`) and `[data-testid="video-state"]` leaves `live` within `6 s`, then recovers within `30 s` after the freeze window.
  - **Freshness:** `socket-drop` (`value: 100`) keeps the socket connected and verifies `Live` → `Delayed`/`Stale` → `Live` after `DELETE /api/control/fault`.
  - **Multi-user & privacy:** 3 contexts verify double-click join dedup, non-owner `POST /end` → `403`, direct `B→A` chat absent in `C`, `All` message visible in `A/B/C`, pin `eventId` dedup, and late joiner (`D`) replay.

## 4. Injected Bugs

All flags default `false`, are wired through `docker-compose.yml` and `.env.example`, and are never read by tests. Full report paths live in [testing/reports/regression.md](../testing/reports/regression.md).

| Bug flag | Layer | User impact | Expected vs buggy | Failing step |
|---|---|---|---|---|
| `BUG_NONOWNER_END` | Backend | Unauthorized incident termination | `403` vs `200` (ends incident) | `nonowner-end-rejected` |
| `BUG_STALE_AS_LIVE` | Frontend | Stale telemetry shown as live | `Delayed`/`Stale` vs `Live` | `freshness-leaves-live` |
| `BUG_FROZEN_VIDEO_LIVE` | Frontend | Frozen stream shown as live | Leaves `live` ≤ 6s vs stays `live` | `video-freeze-detected` |
| `BUG_DRONE_SWAP` | Frontend | Wrong drone shown at position | Matches `/api/control/state` vs `drone-1`↔`drone-2` swap | `drone-marker-positions` |
| `BUG_PIN_DUPLICATE` | Backend | Duplicate map pins on retry | `1` pin per `eventId` vs `2` pins | `pin-dedup` |

*(Earlier slice-1 flag `BUG_DUPLICATE_JOIN` and `BUG_END_KEEPS_ACCESS` also remain in the repo and covered by `backend/tests/incidents.test.ts`.)*

## 5. Cost, Flakiness & Tools

- **Deterministic first:** No LLM judge is used; all assertions are deterministic API/DOM/stat checks.
- **Flakiness mitigations:** Real decoded-frame counter (`framesDecoded` / `totalVideoFrames`) instead of `video.currentTime` (which keeps advancing on WebRTC `MediaStream` in headless Chromium); `500 ms` stall poll with `2500 ms` threshold (won't false-trigger on 3 fps stutter); `waitUntil: 'domcontentloaded'` for cold SPA loads; separate `ENV` (exit `2`) vs `FAIL` (exit `1`) reporting; 600 ms join delay in the harness so `dblclick()` hits the in-flight handler on localhost.
- **Tools:** Antigravity coding agent, Playwright, Vitest, Docker Compose, MediaMTX.

## 6. Limitations & Next Two Weeks

**Limitations:**
- `Disconnected` freshness verified manually (`Refuse + Kick`), not automated due to reconnect-timing flakiness.
- `Unavailable` freshness covered by unit test only (`freshness.test.ts`).
- Freshness applies to drone telemetry only (not participant location or incident metadata).
- Tests and bugs were authored by the same person (mitigated by deriving invariants from requirements and never reading `BUG_` flags in tests).
- No auth/accounts (display-name join with invite token). Phase E `late-joiner-replay` previously timed out on `page.goto` `"load"` (fixed locally via `domcontentloaded`, uncommitted).
- Deferred / not built: map zones, `chat_ack` delivery indicators, offline reconnect queue, and Phases F/G/H (history screen, participant status/photo, mobile/offline polish).

**Next two weeks:**
- Verify & commit Phase E (`late-joiner-replay` with `domcontentloaded`), then add zones, `chat_ack`, and offline reconnect queueing.
- Add an LLM judge for semantic video checks (e.g., visual freeze/corruption detection).
- Add mobile viewport tests (`375px`) and participant-location freshness badges.
- Have someone else plant unannounced bugs against the harness.
