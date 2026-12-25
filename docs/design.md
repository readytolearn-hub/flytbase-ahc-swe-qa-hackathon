# Incident Collaboration & QA Design

**Tools/models:** Antigravity coding agent, Playwright, Vitest, Docker Compose  
**Deadline:** 25 Dec 2026, 17:00 IST.

## 1. Approach

Work was split into small, verified slices: core room, shared SVG map and freshness, non-owner-end security, freshness browser test, drone detail panel and video freeze, coordinate verification, chat/pins/late-joiner (Phase E), read-only timeline (Phase F + dedicated `/timeline` route), 375px mobile layout, drone warnings, group chat, and safe link sharing. Each slice used a plan-first workflow followed by `npm run typecheck`, `npm test`, and live Playwright runs against Docker Compose.

I chose a lightweight SVG shared map over reusing the full Cesium 3D map for the incident page to keep the shared view fast and DOM-testable (`data-lat`/`data-lng` with `1e-4°` tolerance), while leaving the cockpit 3D map untouched. Incident events are stored in-memory plus append-only JSONL rather than a database to keep setup zero-dependency.

**Where the agent went wrong and how I caught it:**
- `BUG_DUPLICATE_JOIN` first passed with the flag ON: the double-click sent only one request.
- The agent worked in a stale OneDrive copy and reported that a file did not exist.
- Freshness badges added SVG circles and broke the participant marker count.
- Review showed any invitee could end an incident and an ended link still showed participants.

## 2. Product Architecture

`simulator` (`/sim` socket) → `backend` (Express + Socket.IO) → `frontend` (React + Vite: `/`, `/incident/new`, `/incident/:incidentId?token=...`).

- **Incident store (`backend/src/incidents/store.ts`):** Append-only `backend/data/incidents.jsonl` replayed on restart (skipping a corrupt last line with a warning). Monotonic `seq` covers `create`, `join`, `leave`, `location`, `end`, `chat_message`, and `pin`.
- **Auth & privacy:** 192-bit invite and owner tokens stored as SHA-256 hashes and verified via `timingSafeEqual`. Direct and group chat (`toParticipantIds`) emit only to per-participant rooms (`incident:<id>:p:<participantId>`) — never to `incident:<id>`. `GET /api/incidents/:id` filters messages and timeline by viewer `sessionId`. After end, non-owners get redacted `EndedIncidentSummary`; owners see the event history, but direct and group messages only if they were sender or recipient, via `x-owner-token` on both `GET /:id` and strict header-only `GET /:id/timeline` (`403` wrong/missing/invite, `409` active).
- **UI built (`frontend/src/pages/IncidentPage.tsx`):** Per-drone detail panel reading strictly from `data[selectedDeviceId]`, reused `VideoTile`, battery/freshness warnings (`warnings.ts`, `data-testid="drone-warnings"`), group/direct/all chat with multi-select recipients and safe React-element `http(s)://` link sharing (`links.ts`, never `dangerouslySetInnerHTML`), map pins with `eventId` dedup, ascending `seq` timeline panel (read-only after end), and single-column `375px` mobile layout.
- **Freshness & video:** 5-state per-drone freshness (`freshness.ts`, `useFreshness.ts`: `Unavailable`, `Disconnected`, `Live` < 2s, `Delayed` 2–5s, `Stale` ≥ 5s). `whep.ts` polls `pc.getStats()` every `500 ms` for `framesDecoded` and triggers `reconnecting` after `> 2500 ms` stall.

## 3. Testing System

- **Harness:** `testing/run-test.mjs` (via `testing/run.ps1`) runs Playwright across 3–4 browser contexts (`A` owner, `B` joiner, `C` joiner, `D` late joiner) plus Vitest unit/integration tests (`backend: 22`, `simulator: 13`, `frontend: 31`, `protocol: 2`).
- **Three layers:** deterministic UI-vs-API checks, requirements-derived invariants, and fault injection via `/api/control/fault`. Startup/video-readiness timeouts exit `2` (`ENV`); assertion mismatches exit `1` (`FAIL`) with `report.json`, screenshots, and traces in `testing/reports/<timestamp>/`.
- **Coverage:** map coordinates vs `/api/control/state` (`0.0001°`), video freeze (`totalVideoFrames` stop + label leaves `live` ≤ 6s + recovery), `socket-drop` freshness (`Live → Delayed/Stale → Live`), non-owner `POST /end` (`403`), chat privacy (direct + group), pin `eventId` dedup, late-joiner replay, timeline `seq` order and post-end read-only owner view, and `375×740` mobile overflow/visibility check.

## 4. Injected Bugs (6 Verified Flags)

All default `false`, wired via `docker-compose.yml` and `.env.example`, and never read by tests. Full report paths are in `testing/reports/regression.md`.

| Bug flag | Layer | User impact | Expected vs buggy | Failing step |
|---|---|---|---|---|
| `BUG_NONOWNER_END` | Backend | Unauthorized incident end | `403` vs `200` | `nonowner-end-rejected` |
| `BUG_STALE_AS_LIVE` | Frontend | Stale telemetry shown as live | `Delayed`/`Stale` vs `Live` | `freshness-leaves-live` |
| `BUG_FROZEN_VIDEO_LIVE` | Frontend | Frozen stream shown as live | Leaves `live` ≤ 6s vs stays `live` | `video-freeze-detected` |
| `BUG_DRONE_SWAP` | Frontend | Wrong drone at position | Matches state vs `drone-1`↔`drone-2` swap | `drone-marker-positions` |
| `BUG_PIN_DUPLICATE` | Backend | Duplicate map pins on retry | `1` pin per `eventId` vs `2` pins | `pin-dedup` |
| `BUG_HISTORY_ORDER` | Backend | Timeline out of order | Ascending `seq` vs reversed `seq` | `timeline-seq-order-active` |

## 5. Cost, Flakiness & Tools

- **Deterministic first:** Zero LLM judge calls; all checks are deterministic API, DOM, and WebRTC stat assertions.
- **Flakiness mitigations:** Real decoded-frame counters (`framesDecoded` / `totalVideoFrames`) instead of `video.currentTime`; `500 ms` stall poll with `2500 ms` threshold (safe for 3 fps stutter); `waitUntil: 'domcontentloaded'` for cold SPA loads; `ENV` (exit `2`) vs `FAIL` (exit `1`) separation; 600 ms join delay in the harness for `dblclick()` testing on localhost.
- **Tools:** Antigravity coding agent, Playwright, Vitest, Docker Compose, MediaMTX.

## 6. Status, Limitations & Next Two Weeks

- **Built:** Core room, token auth + owner-only end + post-end redaction, shared SVG map, drone detail panel + video freeze detection, Phase E (chat All/Direct privacy, pins dedup, late joiner), ended timeline (`GET /:id/timeline` + UI), `375px` layout, drone warnings, group chat, safe link share, 6-flag regression harness.
- **Partial:** Freshness (drones only; `Disconnected` checked manually via `Refuse + Kick`).
- **Planned:** Map zones, `chat_ack` delivery indicators, offline reconnect queue, participant status/photo, file/photo sharing, freshness for non-drone data.

**Limitations:** `Unavailable` freshness is unit-tested only; tests and bugs were authored by the same person (mitigated by deriving invariants from requirements and never reading `BUG_` flags in tests); no accounts/auth (display-name join with invite token).

**Next two weeks:** Build the planned items above, and have someone else plant unannounced bugs against the harness.

## Conclusion Architecture

![Final Architecture Diagram](architecture-final.svg)
