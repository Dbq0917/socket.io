# Collaborative Board Example

A dependency-light collaborative board reference built on Socket.IO v4. It addresses the reliability and performance contracts in the ticket: canonical meeting seats across chat and board surfaces, idempotent acknowledgement retries, per-user notification deduplication, late-join history, separate eraser and cursor channels, aligned replay, margin-safe export, fast 500-user rounds, and compact board-name storage.

## Run

```sh
npm --prefix examples/collaborative-board install
npm --prefix examples/collaborative-board start
```

Open:

```text
http://localhost:4180/?meeting=meeting-night&board=board-night-2131&userId=person-1
```

To reproduce the two-surface seat case, open two tabs/windows with the same `userId` but different `tabId` and choose `chat` in one and `board` in the other. The seat pill always shows one canonical person and endpoint/surface details in the side panel.

To reproduce duplicate notifications, use the same `userId` in two windows and click **给当前用户发一条通知** in either window. Both transports receive the frame; the shared cross-tab flash gate and server `unreadCount` prevent the red badge from doubling.

Click **主持席移除我** to call `/api/kick-seat`. Every Socket.IO endpoint for that `userId` receives the kick and is disconnected; the browser shows a black removed screen.

## Verification

From the repository root:

```sh
npm run board:check
```

Or run the pieces separately:

```sh
node --expose-gc task-verify/acceptance.mjs
node --expose-gc task-verify/bench.mjs --strict
node --expose-gc task-verify/memory-bench.mjs --strict
node examples/collaborative-board/e2e.mjs
node examples/collaborative-board/e2e-http.mjs
```

## Module map

- `lib/seat-registry.mjs`: canonical `meetingId + userId` seats, endpoint leases, snapshots, removal and grace timer support.
- `lib/ack-ledger.mjs`: request/delivery/ack ledger, stable delivery IDs, duplicate ack handling and pending-user selection.
- `lib/notification-center.mjs`: server notification sequence/unread state and client-facing cross-window flash gate.
- `lib/board-document.mjs`: stroke/erase operation normalization, deterministic reduction, cursor presence, replay plan/session, SVG and Markdown export.
- `lib/compact-name-index.mjs`: compact open-addressing UTF-8 name table and board-name directory.
- `lib/client-board-state.mjs`: isomorphic reducer used by the browser and Node E2E tests.
- `lib/board-hub.mjs`: orchestrates boards, connections, joins, broadcasts, notifications, acknowledgements, rounds, seat removal and export.
- `lib/socketio-binding.mjs`: adapts Socket.IO sockets to the hub connection interface.
- `server.mjs`: HTTP static/API server and Socket.IO server.
- `public/`: canvas UI, styles and browser controller.

The hot round path does not wait for all acknowledgements. Fanout commits one ordered round to board connections while the acknowledgement ledger collects user-level answers asynchronously; retries are targeted by stable per-user delivery IDs instead of rebroadcasting the whole request.

The board-name table uses typed arrays, a shared UTF-8 byte region and open addressing instead of retaining 200,000 JavaScript string-keyed objects. The benchmark in `task-verify/memory-bench.mjs` measures the resulting table and GC heap growth.
