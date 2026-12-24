# Incident Collaboration & QA Design

**Tools/models:** [fill in: coding agent name and model]  
**Deadline:** [fill in]

## 1. Approach and how I directed the agents

I broke the work into two small slices instead of building everything at once. Before any code was written, I asked the agent to list the exact files, routes, and event schema and wait for approval. I also stopped between backend and frontend so I could verify backend tests first. When something brokeâ€”such as clustered drone markers or a double-click raceâ€”I required a diagnosis with real data before allowing any fix.

The codebase was built across these commits: `08bde21` (slice 1), `6621a59` (notes and script), and `22d69ea` / `e9ebc6e` / `7bdbc5c` (slice 2 and browser harness).

## 2. Architecture

The backend is the source of truth for incidents. Every action (`create`, `join`, `leave`, `location`, `end`) is validated, assigned a monotonic sequence number (`seq`), appended synchronously to `backend/data/incidents.jsonl`, and then broadcast to the socket.io room `incident:<id>`. On startup, the backend replays the log to rebuild in-memory state and skips a partial or corrupt last line with a warning instead of crashing.

Access uses a 192-bit random invite token returned at creation. The server stores only its SHA-256 hash and checks incoming tokens with `timingSafeEqual` on both HTTP routes and `incident:subscribe` socket joins. When the owner ends an incident, the server broadcasts `end`, removes all sockets from `incident:<id>`, and rejects further joins or actions with HTTP `409`.

The frontend reads `sessionId` from `sessionStorage` so refreshing or re-joining in the same session reuses the existing participant. Drone positions are read only from the existing telemetry store (`devices` and `global_position`) without modifying telemetry topics, the simulator, `/api/control/*`, `CesiumMap.tsx`, or `CockpitPage.tsx`.

## 3. Simplifications

- **No database or accounts:** State lives in an append-only JSONL file (`backend/data/incidents.jsonl`) mounted via Docker volume. Anyone with a valid invite link joins with a display name only.
- **SVG map instead of Cesium:** Reusing `CesiumMap.tsx` would have required modifying it, so I rendered a lightweight SVG map (`computeBounds` and `projectToSvg`) with a `lat, lng` legend list.
- **Minimal UI:** No chat, pins, or mobile-polished layout beyond a basic `375px` responsive container.

## 4. Freshness (built & verified)

Per-drone telemetry freshness is computed from the message payload timestamp (`global_position.timestamp` and `heartbeat.device_heartbeat_timestamp`) rather than render time, using `computeFreshness()` in `frontend/src/utils/freshness.ts` and a 500 ms tick hook (`useFreshness()` in `frontend/src/hooks/useFreshness.ts`) wired to `socketClient.onStatus`:

- `lastMessageTimestamp === null` → **Unavailable** (black)
- `!socketConnected` → **Disconnected** (gray)
- `age < 2000 ms` → **Live** (green)
- `2000 ms <= age < 5000 ms` → **Delayed** (yellow)
- `age >= 5000 ms` → **Stale** (orange)

Freshness badges are rendered on each SVG drone marker and `.incident-drone-list` row in `IncidentPage.tsx`, and in the `TelemetryPanel.tsx` header.

Verified manually with fault injection (`Simulator offline` → Live → Delayed/Stale; `Refuse + Kick` → Disconnected → reconnect → Live; `Clear all faults` → Live) and `20/20` frontend Vitest unit tests passing (including `freshness.test.ts`).

## 5. Testing system

Verification has two layers:
- **Unit and integration tests (Vitest):** 12 backend tests pass, covering token entropy, HTTP/socket auth, `sessionId` dedupe, `leave`, owner-only `end` + `409` post-end rejection, and log replay with partial last-line recovery. Typecheck passes for `protocol`, `backend`, and `frontend`.
- **Browser harness (Playwright):** `testing/run-test.mjs` (run via `testing/run.ps1`) drives three separate browser contexts (owner A, joiner B, joiner C) through create, join, live sync, refresh, and end. It checks that every participant appears once, all three lists match, SVG marker counts match participants and drones, and post-end joins are rejected. On failure it saves per-context screenshots, Playwright traces, and `report.json` under `testing/reports/<timestamp>/`.

To be honest about a test harness limitation: on localhost, the first `join` response returns in a few milliseconds and unmounts the Join form before a real `dblclick()` completes its second click. The Join route is delayed by 600 ms in the browser harness so a real double-click reaches the handler. This is an environment condition, not an assertion change.

## 6. Injected bug

`BUG_DUPLICATE_JOIN=true` skips the server's `sessionId` duplicate check and the UI's double-submit guard. The browser double-click cannot trigger it without the delay, so the harness delay is needed.

Evidence:
- **Browser harness:** ON = FAIL (Bob appears twice), OFF = PASS.
- **`scripts/bug-duplicate-join.ps1`:** ON = 2 join lines, OFF = 1 join line.

## 7. Status

| Built | Partial | Planned |
|---|---|---|
| Create, join by link, live sync across two windows, refresh no duplicate, leave (own `sessionId`), location (own `sessionId`), owner-only end (`ownerToken`), post-end redaction for invitees, token-checked access, durable event log, shared SVG map (participants + 4 drones + incident marker), per-drone 5-state freshness badges, browser harness, `20/20` frontend unit tests | Shared map (markers spread for legibility, not true geographic scale) | Chat and pins, late-joiner replay UI, mobile polish, automated browser tests for freshness/map/video |

## 8. Next steps with two more weeks

- Add browser tests for freshness under socket drops and frozen video.
- Add a map check against real simulator coordinates.
- Add more injected bugs a user could hit (duplicate markers after reconnect, access after end).
- Build chat, pins, late-joiner replay, and phone layout.
- Ask someone else to plant unannounced bugs.

