# Incident Collaboration — Regression Matrix

Automated end-to-end verification is driven by `testing/run-test.mjs` (invoked via `testing/run.ps1`). The Playwright harness launches separate browser contexts (`A` owner, `B` joiner, `C` joiner, and `D` late joiner), validates API/UI invariants against the live Docker Compose stack, injects faults through the existing `/api/control/fault` API, and writes `report.json`, screenshots, and Playwright traces under `testing/reports/<timestamp>/`. Startup/readiness timeouts are classified as `ENV` (exit code `2`) rather than product failures (`FAIL`, exit code `1`). No test reads any `BUG_` environment flag.

## Results Matrix (5 Verified Flags)

| # | Bug flag | Layer | Default all-off | Flag on alone | Failing step | Report evidence (`testing/reports/<timestamp>/`) |
|---|---|---|---|---|---|---|
| 1 | `BUG_NONOWNER_END` | Backend | `PASS` | `FAIL` (HTTP `200` instead of `403`) | `nonowner-end-rejected` | OFF: `2026-12-24T10-52-31-259Z` · ON: `2026-12-24T10-55-11-754Z` · OFF: `2026-12-24T10-57-05-095Z` |
| 2 | `BUG_STALE_AS_LIVE` | Frontend | `PASS` | `FAIL` (received `"Live"` instead of `Delayed`/`Stale`) | `freshness-leaves-live` | OFF: `2026-12-24T11-06-51-833Z` · ON: `2026-12-24T11-08-20-790Z` · OFF: `2026-12-24T11-09-30-937Z` |
| 3 | `BUG_FROZEN_VIDEO_LIVE` | Frontend | `PASS` | `FAIL` (label stayed `"live"` after 6s) | `video-freeze-detected` | OFF: `2026-12-24T11-56-45-035Z` · ON: `2026-12-24T12-01-32-045Z` · OFF: `2026-12-24T12-03-06-836Z` |
| 4 | `BUG_DRONE_SWAP` | Frontend | `PASS` | `FAIL` (`drone-1` ↔ `drone-2` swapped, Δlng `0.001423°`) | `drone-marker-positions` | OFF: `2026-12-24T12-16-25-268Z` · ON: `2026-12-24T12-21-50-370Z` · OFF: `2026-12-24T12-24-44-931Z` |
| 5 | `BUG_PIN_DUPLICATE` | Backend | `PASS` | `FAIL` (expected `1` pin, received `2`) | `pin-dedup` | OFF: `2026-12-24T12-35-31-040Z` · ON: `2026-12-24T12-40-19-302Z` · OFF: `2026-12-24T13-01-51-779Z` |

*(Earlier run `2026-12-24T12-59-01-072Z` timed out in `late-joiner-replay` waiting for `page.goto` `"load"` before the `domcontentloaded` adjustment.)*

## What Each Bug Represents

- **`BUG_NONOWNER_END`** *(backend, `backend/src/incidents/store.ts`)* — Authorization bypass: a joined non-owner could terminate someone else's incident. Expected: `POST /api/incidents/:id/end` without `ownerToken` returns HTTP `403` and leaves the incident active; buggy: invite token plus owner `participantId`/`sessionId` returns HTTP `200` and ends the incident.
- **`BUG_STALE_AS_LIVE`** *(frontend, `frontend/src/utils/freshness.ts`, `useFreshness.ts`)* — Misleading telemetry freshness: operators see stale drone data as live during a telemetry outage. Expected: under `socket-drop` (`value: 100`), badge leaves `Live` → `Delayed`/`Stale`; buggy: `Delayed`/`Stale` ages still render as `Live`.
- **`BUG_FROZEN_VIDEO_LIVE`** *(frontend, `frontend/src/components/VideoTile.tsx`)* — Misleading video status: operators assume a frozen feed is live. Expected: under `video-freeze` (`15 s`), `whep.ts` detects stopped `framesDecoded` via `pc.getStats()` and label leaves `live` within `6 s`; buggy: label stays `live` even while reconnecting.
- **`BUG_DRONE_SWAP`** *(frontend, `frontend/src/pages/IncidentPage.tsx`)* — Misleading map location: `drone-1` is drawn at `drone-2`'s coordinates and vice versa in the SVG map rendering path only (store/telemetry unaffected). Expected: rendered `data-lat`/`data-lng` match `/api/control/state` within `0.0001°`; buggy: `drone-1` and `drone-2` differ by `0.001423°` lng.
- **`BUG_PIN_DUPLICATE`** *(backend, `backend/src/incidents/store.ts`)* — Missing idempotency: retrying a pin `POST` with the same `eventId` creates duplicate pins on the shared map. Expected: second request returns the existing pin (count `1`); buggy: skips `seenPinEventIds` check and appends a second pin (count `2`).

## Known Limitations

- `Disconnected` freshness state was verified manually (`Refuse + Kick`), not in the automated browser test, due to reconnect-timing flakiness.
- `Unavailable` freshness state is covered by unit tests only (`frontend/src/utils/freshness.test.ts`).
- Freshness applies to drone telemetry only (not participant location or incident metadata).
- Tests and bugs were authored by the same person — bias risk is mitigated by writing invariants from the requirements doc and never reading `BUG_` flags in tests.
- Phase E scope intentionally defers map zones, `chat_ack` delivery indicators, and offline reconnect queueing; Phase E changes are currently uncommitted in the working tree.

## How to Reproduce

Baseline (all flags OFF):

```powershell
cd C:\dev\flytbase-ahc-swe-qa-hackathon
Remove-Item Env:BUG_NONOWNER_END, Env:BUG_STALE_AS_LIVE, Env:BUG_FROZEN_VIDEO_LIVE, Env:BUG_DRONE_SWAP, Env:BUG_PIN_DUPLICATE -ErrorAction SilentlyContinue
docker compose up -d --build --force-recreate backend frontend
Start-Sleep -Seconds 30
.\testing\run.ps1
```

Single flag ON (example: `BUG_DRONE_SWAP`):

```powershell
$env:BUG_DRONE_SWAP = "true"
docker compose up -d --build --force-recreate backend frontend
Start-Sleep -Seconds 30
.\testing\run.ps1
Remove-Item Env:BUG_DRONE_SWAP
```
