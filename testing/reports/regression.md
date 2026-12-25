# Incident Collaboration — Regression Matrix

Automated end-to-end verification is driven by `testing/run-test.mjs` (invoked via `testing/run.ps1`). The Playwright harness launches separate browser contexts (`A` owner, `B` joiner, `C` joiner, and `D` late joiner), validates API/UI invariants against the live Docker Compose stack, injects faults through `/api/control/fault`, and writes `report.json`, screenshots, and Playwright traces under `testing/reports/<timestamp>/`. Startup/readiness timeouts are classified as `ENV` (exit code `2`) rather than product failures (`FAIL`, exit code `1`). No test reads any `BUG_` environment flag.

## Results Matrix (6 Verified Flags)

Baseline all-off before matrix: `PASS` (exit `0`) — `2026-12-25T05-32-27-435Z` *(after one cold-start `ENV` retry at `2026-12-25T05-31-13-031Z`)*  
Final all-off after matrix: `PASS` (exit `0`) — `2026-12-25T05-51-19-243Z`

| # | Bug flag | Layer | Default all-off | Flag on alone | Failing step | Report evidence (`testing/reports/<timestamp>/`) |
|---|---|---|---|---|---|---|
| 1 | `BUG_NONOWNER_END` | Backend | `PASS` | `FAIL` (HTTP `200` instead of `403`) | `nonowner-end-rejected` | `2026-12-25T05-35-34-747Z` |
| 2 | `BUG_STALE_AS_LIVE` | Frontend | `PASS` | `FAIL` (received `"Live"` instead of `Delayed`/`Stale`) | `freshness-leaves-live` | `2026-12-25T05-37-15-609Z` |
| 3 | `BUG_FROZEN_VIDEO_LIVE` | Frontend | `PASS` | `FAIL` (label stayed `"live"` after 6s) | `video-freeze-detected` | `2026-12-25T05-39-29-084Z` |
| 4 | `BUG_DRONE_SWAP` | Frontend | `PASS` | `FAIL` (`drone-1` ↔ `drone-2` swapped, Δlng `0.001423°`) | `drone-marker-positions` | `2026-12-25T05-41-35-940Z` |
| 5 | `BUG_PIN_DUPLICATE` | Backend | `PASS` | `FAIL` (expected `1` pin, received `2`) | `pin-dedup` | `2026-12-25T05-43-16-763Z` |
| 6 | `BUG_HISTORY_ORDER` | Backend | `PASS` | `FAIL` (`[8,7,6,5,4,3,2,1]`, reversed seq) | `timeline-seq-order-active` | `2026-12-25T05-46-42-023Z` |

## What Each Bug Represents

- **`BUG_NONOWNER_END`** *(backend, `backend/src/incidents/store.ts`)* — Authorization bypass: a joined non-owner could terminate someone else's incident. Expected: `POST /api/incidents/:id/end` without `ownerToken` returns HTTP `403` and leaves the incident active; buggy: invite token plus owner `participantId`/`sessionId` returns HTTP `200` and ends the incident.
- **`BUG_STALE_AS_LIVE`** *(frontend, `frontend/src/utils/freshness.ts`, `useFreshness.ts`)* — Misleading telemetry freshness: operators see stale drone data as live during a telemetry outage. Expected: under `socket-drop` (`value: 100`), badge leaves `Live` → `Delayed`/`Stale`; buggy: `Delayed`/`Stale` ages still render as `Live`.
- **`BUG_FROZEN_VIDEO_LIVE`** *(frontend, `frontend/src/components/VideoTile.tsx`)* — Misleading video status: operators assume a frozen feed is live. Expected: under `video-freeze` (`15 s`), `whep.ts` detects stopped `framesDecoded` via `pc.getStats()` and label leaves `live` within `6 s`; buggy: label stays `live` even while reconnecting.
- **`BUG_DRONE_SWAP`** *(frontend, `frontend/src/pages/IncidentPage.tsx`)* — Misleading map location: `drone-1` is drawn at `drone-2`'s coordinates and vice versa in the SVG map rendering path only (store/telemetry unaffected). Expected: rendered `data-lat`/`data-lng` match `/api/control/state` within `0.0001°`; buggy: `drone-1` and `drone-2` differ by `0.001423°` lng.
- **`BUG_PIN_DUPLICATE`** *(backend, `backend/src/incidents/store.ts`)* — Missing idempotency: retrying a pin `POST` with the same `eventId` creates duplicate pins on the shared map. Expected: second request returns the existing pin (count `1`); buggy: skips `seenPinEventIds` check and appends a second pin (count `2`).
- **`BUG_HISTORY_ORDER`** *(backend, `backend/src/incidents/store.ts`)* — Wrong timeline ordering: events in the incident timeline are returned newest-first instead of ascending `seq` order (chat/pins unaffected). Expected: strictly increasing `seq`; buggy: reversed `seq` (`[8,7,6,5,4,3,2,1]`).

## Known Limitations

- `Disconnected` freshness state was verified manually (`Refuse + Kick`), not in the automated browser test, due to reconnect-timing flakiness.
- `Unavailable` freshness state is covered by unit tests only (`frontend/src/utils/freshness.test.ts`).
- Freshness applies to drone telemetry only (not participant location or incident metadata).
- Tests and bugs were authored by the same person — bias risk is mitigated by writing invariants from the requirements doc and never reading `BUG_` flags in tests.
- Not built: map zones, `chat_ack` delivery indicators, offline reconnect queue, participant status/photo, file/photo sharing.

## How to Reproduce

Baseline (all flags OFF):

```powershell
cd C:\dev\flytbase-ahc-swe-qa-hackathon
Remove-Item Env:BUG_NONOWNER_END, Env:BUG_STALE_AS_LIVE, Env:BUG_FROZEN_VIDEO_LIVE, Env:BUG_DRONE_SWAP, Env:BUG_PIN_DUPLICATE, Env:BUG_HISTORY_ORDER -ErrorAction SilentlyContinue
docker compose up -d --build --force-recreate backend frontend
Start-Sleep -Seconds 30
.\testing\run.ps1
```

Single flag ON (example: `BUG_HISTORY_ORDER`):

```powershell
$env:BUG_HISTORY_ORDER = "true"
docker compose up -d --build --force-recreate backend frontend
Start-Sleep -Seconds 30
.\testing\run.ps1
Remove-Item Env:BUG_HISTORY_ORDER
```
