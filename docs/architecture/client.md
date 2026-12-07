# WebAgent Client Architecture

WebAgent is a terminal-style web UI for ACP-compatible agents. This document describes the client entry: how the browser client reaches the server through the HTTP API (REST + SSE) — module structure, data flow, how the client uses the [Server API](../api.md), and key design patterns. What the server does with those requests is in [Server Architecture](server.md); how the parts fit together is in [Architecture](README.md).

---

## Table of Contents

- [Overview](#overview)
- [Module Structure](#module-structure)
- [Boot Sequence](#boot-sequence)
- [Connection Lifecycle](#connection-lifecycle)
  - [SSE Stream](#sse-stream)
  - [REST Initialization (Parallel)](#rest-initialization-parallel)
  - [Reconnection](#reconnection)
- [Data Flow](#data-flow)
  - [Sending a Message](#sending-a-message)
  - [Receiving Events](#receiving-events)
  - [History Replay](#history-replay)
  - [Incremental Sync](#incremental-sync)
- [Task Management](#task-management)
  - [Task Switching](#task-switching)
  - [Hash Routing](#hash-routing)
  - [New Task Creation](#new-task-creation)
- [API Client (`api.ts`)](#api-client-apits)
- [Event Handling](#event-handling)
  - [Live Events vs Replay Events](#live-events-vs-replay-events)
  - [Event Deduplication](#event-deduplication)
  - [Replay Queue](#replay-queue)
  - [Self-Echo Suppression](#self-echo-suppression)
  - [Event Interpretation Layer](#event-interpretation-layer)
- [Permission Flow](#permission-flow)
- [Slash Commands](#slash-commands)
- [Bash Execution](#bash-execution)
- [State Management](#state-management)
- [UI Patterns](#ui-patterns)
  - [Streaming Text](#streaming-text)
  - [Tool Calls](#tool-calls)
  - [Status Bar](#status-bar)
  - [Busy State](#busy-state)
  - [Mode Indicator](#mode-indicator)
  - [Input Availability](#input-availability)
- [Build System](#build-system)
- [Key Design Decisions](#key-design-decisions)

---

## Overview

```
┌──────────────────────────────────────────────┐
│                  Browser                      │
│                                               │
│  app.ts (boot)                                │
│    ├── connection.ts  ←→ sync hub + REST      │
│    ├── events.ts      ←  event dispatch       │
│    ├── input.ts       →  user messages        │
│    ├── commands.ts    →  slash commands        │
│    ├── attachments.ts ←  attach/paste (img+file)│
│    ├── render.ts      →  DOM manipulation     │
│    ├── state.ts       ←→ shared state + refs  │
│    └── api.ts         →  REST client          │
│                                               │
│  ┌─────────────────────────────────────────┐  │
│  │  SharedWorker / in-tab SyncHub (SSE)    │  │
│  │     GET /api/v1/events/stream            │  │
│  └─────────────────────────────────────────┘  │
│  ┌─────────────────────────────────────────┐  │
│  │            fetch (REST)                 │  │
│  │  POST /api/v1/tasks/:id/prompt       │  │
│  │  GET /api/v1/tasks/:id/events       │  │
│  │  PUT /api/v1/tasks/:id/config/model │  │
│  │  ...                                    │  │
│  └─────────────────────────────────────────┘  │
└──────────────────────────────────────────────┘
```

The client uses **REST for all commands** and **SSE for receiving real-time events**. There is no WebSocket dependency.

---

## Module Structure

All frontend source lives in `public/js/*.ts`. esbuild bundles it into a content-hashed `app.[hash].js` plus shared `chunk.[hash].js` files (esbuild `splitting: true`). `highlight.js` is dynamically imported, so it lives in its own chunk and only loads when the first code block appears; `<link rel="modulepreload">` in `index.html` starts the chunk download in parallel with `app.js`.

| Module                     | Responsibility                                                                                      | Key exports                                                                                     |
| -------------------------- | --------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------- |
| **`app.ts`**               | Boot entry point. Imports all modules, calls `connect()`, registers service worker                  | —                                                                                               |
| **`state.ts`**             | Shared state singleton, DOM refs (`dom`), config helpers, routing, cancel logic                     | `state`, `dom`, `setBusy()`, `requestNewTask()`, `resetTaskUI()`, `setConnectionStatus()` |
| **`connection.ts`**        | SharedWorker/in-tab sync hub, per-feed catch-up consumer, parallel REST init, visibility sync        | `connect()`                                                                                     |
| **`events.ts`**            | Event dispatch (live + replay), history loading, permission responses                               | `handleEvent()`, `loadHistory()`, `loadNewEvents()`                                             |
| **`event-interpreter.ts`** | Pure data transformation for ACP events — zero DOM dependency                                       | `interpretToolCall()`, `classifyPermissionOption()`, `parseDiff()`, etc.                        |
| **`constants.ts`**         | Display constants (tool icons, plan status icons)                                                   | `TOOL_ICONS`, `PLAN_STATUS_ICONS`                                                               |
| **`input.ts`**             | User input: send messages, cancel, keyboard shortcuts, mode cycling                                 | —                                                                                               |
| **`commands.ts`**          | Slash menu UI: open, update, keyboard handling; the command tree itself lives in `slash-commands.ts` | `updateSlashMenu()`, `hideSlashMenu()`, `handleSlashMenuKey()`                                  |
| **`attachments.ts`**       | Attach (click/drag/paste) for images and files, preview, upload to server                          | `renderAttachPreview()`                                                                         |
| **`render.ts`**            | DOM helpers: add messages, streaming markdown render, theme, scroll, diff HTML generation           | `addMessage()`, `addSystem()`, `scrollToBottom()`, `updateMarkdownStream()`, `resetMarkdownStream()` |
| **`api.ts`**               | REST client — typed `fetch` wrappers for every server endpoint                                      | `createTask()`, `sendMessage()`, `cancelTask()`, etc.                                     |
| **`agent-directory.ts`**   | The configured agent directory from `GET /config` / bootstrap: ids in configuration order, default agent (no liveness) | `installAgentDirectory()`, `configuredAgentIds()`, `getDefaultAgentId()`                          |
| **`task-topology.ts`**     | The current task's parent reference, the list-arrival flag, and the pickers' display cache | `loadTaskList()`, `taskListSource`, `setCurrentTask()`, `noteTaskArchived()`, `parentOf()`, `isParentResolved()`, `entryAgentLabel()` |
| **`task-relations.ts`**    | The viewed task's self, parent, and direct children, derived from task detail | `currentTaskRelations()`, `setRelationsView()`, `invalidateTaskRelations()` |
| **`create-command.ts`**    | Coordinate grammar and path rules: `agent@host:cwd` parsing, cwd resolution and probe, cross-host path validation, preview, failure rescue | `parseCoordinate()`, `resolveCreateCwd()`, `validateCrossHostPath()`, `agentRescueCommand()` |
| **`coordinate-input.ts`**  | The one coordinate menu shared by `+` / `/new` / `/clear`: action row, host rows, recent-path then live-directory rows, hint and warnings, all read from the target machine | `buildCoordinateMenuCandidates()` |
| **`coordinate-submit.ts`** | The one submit pipeline behind that menu: captured submission context, generation fences, owner/target addressing, target agent check, path precheck | `captureSubmissionContext()`, `resolveCoordinateSubmission()`, `targetAddress()` |
| **`agent-hint.ts`**        | Non-selectable coordinate hint: configured agents and hosts on separate lines                       | `agentHintRow()`                                                                                 |

The remaining modules, by area:

| Area | Modules |
| --- | --- |
| Slash menu | `slash-tree.ts` (`CmdNode` type), `slash-commands.ts` (the command tree), `slash-render.ts` (item template), `slash-exec.ts` (Enter-key dispatch) — see [Slash Menu](../slash-menu.md) |
| Task commands | `input-command.ts` (`+` / `@` markers), `task-command.ts` (`+` create and `@` message parsing and execution), `cancel-command.ts`, `task-actions.ts` (exit, archive, unarchive, compact, replace), `task-navigation.ts` (switching, notification navigation), `task-ref-marks.ts` (marks on rows that reference other tasks) |
| Input area | `input-actions.ts` (attach / send button slots), `input-focus-recovery.ts` (iOS keyboard focus recovery) |
| Rendering | `render-event.ts` (shared content-event renderer, also used by the share viewer), `markdown-stream.ts` (streaming markdown pipeline), `highlight.ts` (lazy highlight.js), `math.ts` (Temml), `structured-diff.ts`, `plan-view.ts`, `plan-panel.ts`, `orphan-tool-updates.ts`, `stored-image.ts`, `markdown-image-references.ts`, `lightbox.ts`, `relative-time.ts`, `path-display.ts` |
| Files | `file-browser.ts` (`/view` path semantics), `view-command.ts` (`/view` menu), `file-viewer.ts` (read-only viewer) |
| Shell | `auth-fetch.ts` (`browserHttp`: Bearer injection, 401 handling), `login.ts` / `login-core.ts`, `theme.ts`, `log.ts` (in-page logger), `local-reset.ts`, `inbox-indicator.ts`, `live-source.ts` |
| Share viewer | `share/viewer.ts`, `share/commands.ts`, `share/attachment-rewriter.ts` — see [Share Links](../share.md) |
| Browser sync | `sync-hub.ts` (one physical SSE + tab ports), `sync-hub-client.ts` (SharedWorker/fallback transport), `sync-liveness.ts` (resume-time worker probe), `sync-worker.ts` (static same-origin SharedWorker), and the generic `src/shared/sync` consumer |

**Dependency graph** (arrows = imports):

```
app.ts
  ├── connection.ts        → state, render, events, api, sync-client, sync-hub
  ├── events.ts            → state, render, api, event-interpreter, types
  ├── event-interpreter.ts → constants, types  (ZERO DOM dependency)
  ├── input.ts             → state, render, commands, attachments, api
  ├── commands.ts          → state, render, events, api
  ├── attachments.ts       → state, render
  └── render.ts            → state, event-interpreter
```

**Cross-directory imports:** The frontend imports types (`AgentEvent`, `ConfigOption`, `StoredEvent`) from `src/types.ts`. Display constants (`TOOL_ICONS`, `PLAN_STATUS_ICONS`) live in `public/js/constants.ts` alongside other frontend modules. esbuild resolves cross-directory type imports at bundle time.

---

## Boot Sequence

`app.ts` is the entry point:

```typescript
import './render.ts';    // theme, click-to-collapse listeners
import './commands.ts';  // slash menu listeners
import './attachments.ts'; // attach/paste listeners
import './input.ts';     // keyboard/send listeners
import { connect } from './connection.ts';

connect();

// Register service worker for push notifications + offline shell
if ('serviceWorker' in navigator) {
  navigator.serviceWorker.register('/sw.js');
  // Handle push notification click → navigate to task
  navigator.serviceWorker.addEventListener('message', ...);
}
```

The module imports trigger side effects (event listeners, theme initialization). Then `connect()` starts the connection lifecycle.

---

## Connection Lifecycle

### Shared sync transport

`connect()` opens one `SyncHub` through a static same-origin SharedWorker, with
an in-tab fallback when SharedWorker is unavailable or does not become ready
within the startup deadline. Transport selection is based on detected
capability, not platform or User-Agent; an installed iOS PWA uses the same
decision path. The selected transport is logged at startup. The hub opens
`GET /api/v1/events/stream?source=tasks` with the bearer token through
`sendSyncHttp`, reads frames with `readSseFrames`, and fans `feed_entry`,
ephemeral, and control messages to tab ports. Each tab routes feed entries
through a `SyncFeedConsumer`; a current task's durable position is applied
serially, overlap is ignored, and gaps are filled by paged REST reads.

```
connect()
  └── connectToSyncHub()
        ├── sync-worker.ts -> SyncHub (or DirectPort fallback)
        │     └── bearer GET /events/stream?source=tasks
        └── initializeTaskAndIntent()
              ├── GET /config
              ├── GET /tasks
              └── initTask()
```

The hub isolates SSE auth generations and keeps a bounded grace window when the
last tab disconnects. The tab consumer, not the hub, decides how a committed
row changes a conversation. Ephemeral events bypass the durable feed position
and apply only to their real semantics (for example runtime warm-up or bash
termination).

When a page becomes visible after being suspended, it probes the selected hub
with a numbered `check_liveness` message and arms a two-second deadline before
sending. The hub replies directly on that port with `liveness_ack` for the same
id. The reply only proves that the worker is alive; it does not prove
authentication or SSE connectivity. A reply ends the probe only while it
belongs to the current tab-to-hub port session and probe id. Hiding the page
or disposing the connection cancels the deadline.

```
tab: arm 2s deadline first
tab -> active hub: check_liveness(id)
hub -> sending tab port: liveness_ack(id)
tab: matching id -> cancel deadline
tab: deadline -> reload page
```

The deadline always reloads the page. The in-tab hub follows the same probe
protocol and normally acknowledges synchronously. This is a resume-time worker
check, not a periodic heartbeat; SSE reconnection remains owned by the hub
supervisor.

For diagnosis, the hub reports `diag` messages that the tab writes to the
`sse` log scope (visible at `debug`): stream attempts, responses, handshakes,
EOF, and failures to every attached port, and a state snapshot (phase, time
since the last stream frame and the last timer tick) on the probing port with
each `liveness_ack`. The tab also logs page visibility, `pagehide`/`pageshow`,
and each probe's send and acknowledgement. Diagnostics never change sync
behavior.

**Stream recovery.** The hub's `StreamSupervisor` owns every reconnect of the
single SSE stream, on every platform:

- The server sends a heartbeat every 15 s. A watchdog checks every 5 s and
  treats 45 s without any frame as a stalled stream; `check_liveness` runs the
  same check at once instead of waiting for the next tick.
- Each dial must reach the `connected` frame within 5 s (handshake timeout),
  measured from the request. A normal dial through a tunnel takes 0.1–0.3 s; a
  fresh connection on a slow network needs several round trips, so a much
  shorter bound would abort dials that would have succeeded.
- A stalled stream is redialed immediately. A failed dial (network error,
  non-2xx other than 401, handshake timeout) or a stream that ends is redialed
  after 3 s.

```text
page becomes visible
├─ tab -> hub: check_liveness(id), 2 s deadline armed
│   ├─ liveness_ack(id) in time -> worker alive, nothing else
│   └─ no reply -> worker gone -> reload page
└─ hub (timers resume, or on check_liveness): silence check
    ├─ last frame < 45 s ago -> keep the stream
    └─ last frame >= 45 s ago -> stalled -> dial now
        └─ dial: handshake deadline 5 s
            ├─ connected frame -> connected
            ├─ error / non-2xx -> retry in 3 s (401: auth handling)
            └─ no connected frame by 5 s -> abort -> retry in 3 s
```

Resume can fail in three ways, each covered by a different bound. The last two
were observed on an iPhone PWA; the first is reproduced in a desktop browser
e2e (`test/e2e/shared-worker-terminated.spec.ts`):

| After resume                       | Seen as                   | Recovery                              |
| ---------------------------------- | ------------------------- | ------------------------------------- |
| The OS terminated the SharedWorker | Probe gets no reply       | Page reload after 2 s                 |
| Worker alive, old stream dead      | No frame for 45 s or more | Immediate redial on the watchdog tick |
| Worker alive, first redial hangs   | No headers and no error   | Handshake timeout 5 s, then retry 3 s |

**SSE message handling:**

- `connected` event → stores `state.clientId`, reports visibility via REST
- `liveness_ack` → cancels the matching current worker probe
- `feed_entry` → ordered per-task `SyncFeedConsumer` apply
- `ephemeral` / `control` → dispatched to `handleEvent()`
- `disconnected` → the hub and consumer recover; a new generation rejects stale
  frames, reads, and delayed continuations

### REST Initialization (Parallel)

`initTask()` determines which task to load:

```
initTask()
  ├── Hash has task ID? ──→ resumeAndLoad(id, incremental?)
  │     ├── Same as current task ──→ incremental=true  (reconnect)
  │     └── Different task ──→ incremental=false (full load)
  ├── No hash? ──→ agent-scoped task array → newest user-input task, then canonical Root
  └── No tasks? ──→ POST /tasks/bootstrap
```

Bootstrap is a backend-serialized get-or-create operation. This prevents
multiple browser tabs or installed PWAs from each creating an empty task
when they simultaneously discover that an agent switch has hidden the previous
agent's tasks. User-initiated `/new` and `/clear` continue to use ordinary
task creation and always create a distinct task.

**`resumeAndLoad(taskId, incremental)`:**

For **full loads** (new task or first visit):

```
Promise.all([
  api.getTask(taskId, { warm: true }), // establish execution metadata
  loadHistory(taskId),                 // committed feed catch-up
])
→ hydrateTaskRuntime(taskId)  // cold snapshot; warm detail already requested it
→ handleEvent({ type: 'task_created', ... })
```

For **incremental reconnects** (same task, SSE dropped):

```
api.getSnapshot(taskId, { warm: true }) // cold runtime read + explicit warm
→ capture snapshot.task.lastEventSeq as bounded target
→ paged read(after=applied, upTo=target)
→ commit snapshot + release queued live frames
```

`getSnapshot()` is cold by default. The snapshot reconciliation paths call it
without `warm=1`, while navigation/detail call sites that need execution
metadata request warm explicitly. Same-task reconnect uses the warm snapshot
and its event watermark as the catch-up fence, so live frames cannot advance
the applied position beyond an inconsistent snapshot.

### Reconnection

When SSE disconnects, `SyncHub`'s stream supervisor closes the stale attempt and
retries it under a fresh generation. The tab rebuilds the active task's
consumer, while recovery itself stays gated until both reconnection gates clear:
the new hub `connected` frame and the `focus_ack` for the same focus
generation. Once both gates are open, `beforeCatchUp` takes a warm snapshot,
reads forward pages bounded by that snapshot's `lastEventSeq`, and commits the
snapshot only after reaching the watermark; stale frames and continuations from
the old generation are ignored.

### Visibility Sync & Push Suppression

Push notifications are filtered by a **global, task-scoped visibility rule**: if any client is actively viewing task X, push for task X is suppressed on **all** endpoints (e.g. laptop looking at A → phone also doesn't buzz for A). But task B completing in the background still pushes to all devices. Controlled by `push.global_visibility_suppression` (default `true`).

**Server-side split (single-writer pattern):** `ClientRegistry`
(`src/client-registry.ts`) is the sole writer for client identity and its
declarative `visibleTaskIds` set plus `visibleSince` timestamp.
`PushService` (`src/push-service.ts`) owns push endpoints and delegates all
visibility reads to the registry (`isTaskVisibleToAnyClient`,
`hasVisibleClient`, `isEndpointVisible`).

Accurate visibility state is therefore critical — a stale "visible" record globally blackholes push. The fundamental limitation is that `visibilitychange` only tracks tab-switching, not actual user attention, and on iOS PWA the browser can silently kill the hidden-transition `fetch` mid-flight, leaving a permanent ghost record.

**Defense is layered:**

| Layer                                 | Mechanism                                                                                                                                              | File                                              |
| ------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------- |
| 1. Hub-level latest state | `SyncHub` collects the visible task id from every authenticated live tab and full-replaces the set when it changes | `sync-hub.ts` |
| 2. Revision fencing | Each POST carries a positive monotonic `X-Visibility-Rev`; stale/equal revisions are ignored | `client-registry.ts` → `setVisibility()` |
| 3. Server TTL | Each accepted `/visibility` update stamps `visibleSince`; readers ignore records older than **60s** | `client-registry.ts` → `isTaskVisibleToAnyClient` |

SSE liveness is the single authoritative "this client is reachable" signal: connection alive → heartbeat fires → TTL stays fresh; connection dies or process is suspended → heartbeats stop → record expires within 60s and push correctly re-enables globally.

**Edge vs level semantics on `/visibility`:**

- `ClientRegistry.setVisibility` accepts only a newer revision and full-replaces
  `visibleTaskIds`. It returns `newlyVisibleTaskIds`, not an in-flight boolean.
- Completion and permission banner cleanup fires only for ids that became
  visible. Heartbeat refreshes still POST the unchanged set to refresh TTL, but
  do not repeat that edge while the prior visibility remains fresh.
- The hub posts `{ taskIds }`; each update also requires
  `X-Visibility-Rev: <positive integer>`. An SSE client that disconnects during
  body parsing returns 404 and is never recreated.

**When the client reports:** each SSE client registers its push endpoint with
`POST /api/beta/push/register-client` on connect. The hub reports
`{ taskIds: [...] }` to `POST /api/v1/clients/:clientId/visibility`, with a
monotonic `X-Visibility-Rev`, whenever the union of visible tab task ids
changes. The empty set suppresses nothing.

**Emergency rollback:** set `push.global_visibility_suppression = false` in the service config and reload — disables cross-device suppression without code change.

#### What still can't be fixed

`visibilitychange` doesn't fire for several real attention-loss scenarios. With TTL + heartbeat, **stale-visible is bounded to ≤60s** rather than permanent, but it still exists. Captured here so we don't re-investigate:

| Scenario                                 | Old behavior          | With TTL+heartbeat                            |
| ---------------------------------------- | --------------------- | --------------------------------------------- |
| iOS swipe-to-home / app switch           | Ghost-visible forever | Self-heals in ≤60s when SSE dies              |
| iOS Notification Center / Control Center | No `visibilitychange` | Same — but 60s bound if SSE breaks            |
| iOS terminates PWA process               | No JS events at all   | Heartbeat stops → self-heals in ≤60s          |
| Desktop lock screen / cover window       | No `visibilitychange` | Unchanged (SSE still alive)                   |
| Desktop close lid / sleep                | SSE breaks            | Self-heals in ≤60s                            |
| Server restart                           | In-memory state lost  | Safe by default — no clients = no suppression |

---

## Data Flow

### Sending a Message

```
User types text + Enter
        │
        ▼
  input.ts: sendMessage()
        │
        ├── Show user message in DOM (optimistic)
        ├── Upload images if any: POST /api/v1/tasks/:id/attachments
        ├── api.sendMessage(): POST /api/v1/tasks/:id/prompt
        ├── setBusy(true)
        ├── showWaiting()
        └── state.sentMessageForTask = taskId  // for echo suppression
```

The `POST /api/v1/tasks/:id/prompt` returns `202` immediately. The agent's response arrives as SSE events.

### Receiving Events

```
SyncHub (bearer fetch + readSseFrames)
        │
        ▼
  handleEvent(msg)
        │
        ├── replayInProgress? → queue it
        ├── task_runtime_warmed → apply if it is the current task; hold it if
        │                        no task is installed yet; ignore otherwise
        ├── Wrong task? → ignore
        └── Switch on msg.type:
              ├── task_created → update state, UI, hash (and apply any held
              │                  warm-up for this task)
              ├── task_runtime_warmed → (handled above, before the task filter)
              ├── message_chunk  → append to streaming element
              ├── tool_call      → create tool call element
              ├── permission_request → show buttons
              ├── prompt_done    → setBusy(false)
              └── ... (see events.ts for full switch)
```

### History Replay

`loadHistory()` fetches all stored events and replays them through `replayEvent()`:

```
GET /api/v1/tasks/:id/events
        │
        ▼
  for each event:
    replayEvent(type, data, events, idx)
        │
        ├── user_message     → addMessage('user', text)
        ├── assistant_message → addMessage('assistant', text)
        ├── tool_call        → create collapsed tool element
        ├── permission_request → show resolved or with buttons
        ├── bash_command     → create bash block
        └── ... (see events.ts replayEvent())
```

**Key difference from live events:** Replay uses aggregated types (`assistant_message` instead of `message_chunk`, `bash_result` instead of `bash_output`). The render logic is different because the full content is available at once.

### Live / persisted reconciliation invariant

The conversation DOM is the projection of three disjoint layers:

1. persisted events through the monotonic `lastEventSeq` frontier;
2. at most one volatile assistant/thinking tail for the active stream;
3. an optimistic user message identified by `clientOpId`.

The same text must never belong to both the persisted projection and volatile
tail. In particular, live assistant rendering must not update `data-raw`:
`data-raw` is the immutable persisted baseline used when incremental replay
reverts a primed stream before applying newly flushed `assistant_message`
events.

When a terminal event for a superseded turn arrives before this client's
optimistic user echo, the client defers incremental reconciliation until that
echo confirms the user row is persisted. It then reuses `loadNewEvents()` to
replace post-boundary optimistic/live DOM with the authoritative event sequence.
Concurrent terminal triggers coalesce, with one dirty rerun if another trigger
arrives while reconciliation is in flight.

During replay, `state.replayInProgress = true` and live SSE events are queued in `state.replayQueue`.

### Incremental Sync

`loadNewEvents()` fetches only events after the last known sequence:

```
GET /api/v1/tasks/:id/events?after=42
        │
        ▼
  1. Remove DOM elements after sync boundary
  2. Reset streaming state (assistant/thinking/bash)
  3. Replay new events
  4. Update lastEventSeq and sync boundary
```

The **sync boundary** is a `data-sync-boundary` attribute on the last DOM element from replay. On incremental sync, all elements after this boundary are removed (they were live-rendered and may be stale/partial) and replaced with the authoritative DB content.

---

## Task Management

### Task Switching

All task switches go through `handleEvent({ type: 'task_created', ... })` to ensure consistent state:

```typescript
// Pattern used in commands.ts /switch, menu click, app.ts SW handler:
state.taskId = null; // clear to pass the guard in handleEvent
resetTaskUI();
Promise.all([api.getTask(targetId), loadHistory(targetId)]).then(
  ([task, loaded]) => {
    handleEvent({
      type: "task_created",
      taskId: task.id,
      cwd: task.cwd,
      title: task.title,
      configOptions: task.configOptions,
      busyKind: task.busyKind,
    });
  },
);
```

**Why through handleEvent?** The `task_created` handler updates `configOptions`, `statusBar`, `taskCwd`, `taskTitle`, hash, connection status, and busy state. Bypassing it (e.g., setting fields manually) leads to inconsistencies (status bar disappearing, mode not updating).

### Hash Routing

Every Task, Root included, is identified by URL hash: `/#task-id`, so a
reload returns to the Task that was open. A URL with no hash is not Root: it
means "resume the most recent Task" (below). The client keeps no Root identity
of its own: the one place it needs to know which Task is Root (the hashless
fallback) reads the task list's `isRoot` flag.

**Auto-resume:** with no hash, the client fetches `/api/v1/tasks` and opens the
first Task with user-originated input (`hasUserInput`); Root is the fallback
when no Task has any.

The client has one connection identity, the **connection epoch**
(`state.connectionEpoch`, bumped by `beginConnectionEpoch` on every connect and
every disconnect). Stream setup, handshake recovery, navigation, new-task
requests, and fallbacks capture it and abandon their result if it moved, so
work begun under one connection is never applied to the connection that
replaced it, or to the gap after a disconnect.

The `task_archive` structural fact is consumed before the per-view event
filter: it clears the viewed task's parent reference and notifies list-backed
views, whose menus read the list again when next opened. The transcript row
stays view-scoped. A read already in flight when the fact arrives may be
briefly stale; that is an accepted UI best-effort limit. The `/exit` fallback
resolves the server-named `parentId` against the full topology (so a parent
inside an archived tree is found); only its ordinary newest-task fallback stays
in the active tree.

`switchToTask` writes the requested hash before fetching detail, and
activation (`task_created`) writes it again for the Task it installs; the hash
is the same for Root as for any Task.
Hashless startup keeps the selection order: newest task with user input first,
canonical Root second, then the first task. A reconnect needs no special case:
activation writes every task's hash, so the reconnect resumes whatever the hash
names, incrementally when it is the task already shown.

This enables:

- Bookmarking tasks
- Push notification click → navigate to task
- Browser back/forward (hash change)

`state.ts` provides `getHashTaskId()` and `setHashTaskId()`. All task
switch callers use `task-navigation.ts`; unbound Inbox notifications first
consume their message ID, then use the same switch path. A cold notification
click carries the unresolved ID as `/?message=<id>` until startup consumes it.

### New Task Creation

```typescript
requestNewTask({ cwd, parentId, agentId })
  → state.awaitingNewTask = true
  → api.createTask({ cwd, parentId, agentId })
  → server broadcasts task_created
  → handleEvent checks awaitingNewTask === true → accepts the new task
```

The `awaitingNewTask` flag prevents the client from ignoring its own `task_created` broadcast (normally filtered out if `taskId` differs from current).

A create the server definitely refuses (400 unknown agent, 503 agent would not
start) never produces a broadcast, so it is reported immediately instead of
waiting out the confirmation window.

### Agent Coordinates

`+`, `/new`, and `/clear` accept one coordinate field: `<agent>:<cwd>`,
`<agent>@<host>:<cwd>`, or `@<host>:<cwd>`. All three are one component:
`coordinate-input.ts` builds the menu and `coordinate-submit.ts` resolves the
submission, both through the single parser `parseCoordinate`
(`create-command.ts`). The entries differ in what follows a successful submit
(`/new` creates and switches, `+` creates without switching, `/clear` rotates
the same task), in their fence and recent-row action (below), and in `/clear`
taking no `@host`.

```text
  /new        +        /clear          (slash-commands.ts, task-command.ts)
    |         |          |
    v         v          v
  coordinate-input.ts    menu rows; Tab and folder rows only fill
  coordinate-submit.ts   Enter / action row: context, fence, checks, probe
          |
          | parseCoordinate (both); resolveCreateCwd (submit only)
          v
  api.ts  N's directory:   GET agents | hosts          ?at=<current task>
          target reads:    GET agents | recent-paths | files/{info,list}
                           ?at=<current task>          (same machine, N)
                           ?at=<current task>&host=X   (named host, X)
          |
          v
  server two-stage addressing (multi-host.md): at -> N, host -> X one hop from N
```

- **Machine reads name their machine.** With an active task, `N` (the machine
  that owns it) supplies the agent and host directories, and the target
  supplies agents for the check and the filesystem: `N` itself without
  `@host`, `X` with `@X`. Without a current task, `at` is omitted and the hub
  is `N`: it answers itself, or forwards to `X` when `host=X` is given. See "Endpoint ownership and two-stage machine addressing" in
  [multi-host.md](./multi-host.md).
- **The colon marks a coordinate.** `<agent>:` is a coordinate when the agent
  is configured on `N`. `<agent>@<host>:` and `@<host>:` with
  well-formed IDs are host coordinates even if the host is not configured.
  An unknown host or an agent missing on that host is an error, never a path
  fallback. Other forms such as `@scope/pkg` are paths; prefix a directory
  that looks like a coordinate with `./` to treat it as a literal path.
  Host completion ignores case; a submitted alias must match exactly.
- **Agents are never inherited by name across hosts.** `@<host>:` sends `X`'s
  `defaultAgentId` explicitly (a remote create requires an explicit agent).
  Same-named agents on two machines are not assumed to be the same agent.
- **Path rules.** Preview, completion, probe, and wire apply the same rules,
  though not the same bytes: the preview shows the display cwd, completion
  treats the last segment as a filter, and submit folds paths the way the
  server does (for example `C:\work` to `C:/work`), so the probed directory is
  the written one.
  - Same machine: an empty suffix (`agent:`) is the captured cwd; a relative
    path resolves against it; absolute and `~`, `~/` paths are not prefixed.
  - Named host: an empty suffix omits `cwd` and skips the probe (`X` uses its
    default); absolute (including drive) and `~`, `~/` paths are probed on `X`;
    a bare relative path and `~user` are rejected, since the current cwd means
    nothing on `X`.
  - Bare `/new` and `/clear` (no argument) skip the browser probe: `/new` sends
    the captured cwd when known and omits it otherwise; `/clear` keeps the
    current cwd.
- **`/clear` has no host.** It shows no host hint or completion. On submit, a
  first token shaped `@<host-id>` is rejected before any probe ("use /new
  agent@host:"); `@scope/pkg` stays a path. A typed `agent@X:` is rejected the
  same way without a directory lookup. Changing a task's
  machine would be task migration.
- **The suffix has one fidelity boundary.** `parseCoordinate` returns the text
  after the colon byte for byte (spaces, TABs, backslashes); leading and
  trailing whitespace is dropped and the path is folded before the request. A
  `rawSlashArgument` helper keeps the raw remainder available.
- **One submission path; fills never write.** Enter and the action row call the
  entry's submit function. Tab, host rows, and live folder rows only fill.
  Recent-path rows submit for `/new` and `/clear` and only fill for `+`.
- **The submission context is captured before the first await.** Task id, cwd,
  and the navigation and connection generations are read once and used by every
  later read and write. `/new` and `/clear` drop a continuation when either
  generation changes; `/clear` also checks when its response arrives, passes
  the same check into hydration, and checks again before applying the result.
  `+` keeps its captured parent and drops only on a new connection.
- **Failure rescue.** When a configured agent cannot start (503), the client
  reports the server's reason and may append one copyable line,
  `/clear <default-agent>:<raw-cwd>`, when a configured default agent exists and
  is not the one that failed.

#### Coordinate completion

Agents are typed, paths and hosts are completed.

- **Paths.** With no path typed, the menu lists the target machine's recent
  paths; once a path is typed it lists that machine's directories. All three
  entries behave the same.
- **Hosts.** After `<agent>@` or `@` (`/new`, `+`), the menu lists `N`'s hosts.
  Each shown host is checked lazily (`agents?at=T&host=X`, once per menu) and
  labelled with whether it has the typed agent, e.g.
  `webagent2 (no copilot · has: pi)`, or `unreachable`.
- **The hint.** A non-selectable bottom row lists `N`'s agents (when at least
  two are configured) and, for `/new` and `+`, `N`'s hosts on a separate line
  with an `<agent>@host:` example. Like other menu rows, long lines scroll
  horizontally. The hint is not shown once the field is a settled coordinate
  or while paths are loading.
- **Warnings.** After `@<host>:` a warning row reports, even while paths load:
  `X` unreachable, `X` lacks the named agent, `X` has no default agent (only
  when no agent was named), or a non-empty path that is not absolute or
  `~`/`~/`. Submit refuses the same cases.
- **Caches and target changes.** `N`'s directories are cached per current task
  and `X`'s agents per (current task, host), both until the menu closes. Recent
  paths are cached per (current task, host) and repaint from cache while they
  refresh. Directory listings are one-shot reads tied to the typed input.
  Typing `@X:` inside an open menu releases the previous path watch and reads
  `X`'s; rows are never mixed across machines.

### Parent Reference and Agent Coordinates

Two references decide what an agent label says, and neither needs a task
collection:

- **Status bar.** Once the parent reference settles (until then only the cwd
  is shown): when the parent link carries a host relative to the parent, the
  task always states its agent as `agent@host:cwd` (`@host:cwd` if it has no
  binding), since agents are not compared by name across machines. Otherwise
  it states its agent only when it differs from the one it should have
  inherited: the parent's confirmed binding, or the configured default when
  there is no parent (or the parent has no binding).
- **Task rows.** A row states its agent when it differs from the current task's
  binding; the row's own agent comes from the row itself.

The status bar therefore keeps exactly one fact — the current task's parent
reference (`task-topology.ts`) — not a map of tasks. Every payload that
activates a task carries the answer with it:

1. **The activation payload names the parent and its binding.** `TaskDetail`
   (used by a task switch, a restore, and the fallback navigation) and the
   `task_created` event (the create broadcast and the create/bootstrap
   response) both carry `parentId` and `parentAgentId`. A client therefore
   settles the comparison with **no request at all**: a known parent compares
   against its binding, `parentId: null` compares against the configured
   default.
2. **Events keep it current.** `task_created` / `task_deleted` update the
   reference directly when the event names the parent; every other
   task's events are ignored. A rotation or deletion after activation is
   therefore reflected immediately, without navigation.
3. **The fallback reads exist for a payload that cannot answer** (an older
   server, or a hint-less synthetic event): `GET /tasks/<currentTaskId>` supplies
   the parent link and `GET /tasks/<parentId>` its binding. A 404 means there is
   nothing to inherit; any other failure leaves the reference unresolved and the
   status bar draws no coordinate rather than guessing. Both reads are owned by
   the connection generation and the task they were issued for.
4. **The shared task list is never consulted for this.** `loadTaskList` exists
   for the pickers, for the list-arrival flag, and for the pickers' display
   cache only, so switching or activating a task produces no list read.
   Points 1 and 4 concern the local binding comparison. Two exceptions serve
   the host label: a create with an explicit `host` refreshes the parent
   reference once the child opens, and the parent-relative host may come from
   the pickers' display cache when the activation payload lacks it.
5. **A task switch or a new connection** resets the reference (a new connection
   also clears the list-arrival flag). Until it is resolved, the status bar
   draws no coordinate: "not looked up yet" is not "no parent".

The list-arrival flag is separate and only answers "has this connection's list
arrived yet", which is what lets a row claim that "no label means the current
agent". `entryAgentLabel` combines it with the current task's binding; a row
with no binding, or a connection without a list, states nothing. `/switch` rows
recompute this at render time, so a menu opened after a switch (or after the
current binding changes while it is open) uses the new baseline.

### Task-List Display Cache

The `@` picker and `/switch` show the shared list through `taskListSource`, a
`LiveSource` (see [Slash Menu](../slash-menu.md#live-data)). Its value is the last
list a read resolved with; starting a watch refreshes it with `loadTaskList()`,
which issues a read or joins one already in flight. An already-visited menu
therefore paints at once and repaints when the fresh result lands, and the
watch stops with the menu's data scope. With nothing fetched yet the value is
`"loading"`, and a failure is shown only while there is no list at all.

The shown list is display only and does not determine transcript marks:

- It never stands in for `listLoaded`, which records whether this
  connection has loaded the list.
- It survives reconnects and task switches, because a reconnect is exactly when
  the round trip would otherwise be visible; every watch refreshes it.
- One rule decides its order: a read may replace it only if it was issued after
  the read that produced the current entry, so a late response cannot overwrite
  a newer list. A failed read leaves the previous one in place.
- Enter on a typed `@` target loads a task neighborhood rather than acting
  on a cached menu row. A clicked row painted from
  an earlier list acts at once; a target deleted in the meantime fails the switch,
  which returns to the previous Task (`switchToTask`).

### Task Relations

Transcript marks follow the viewed task's current relations, not its archive
classification or the pickers' display list. A failed detail read leaves the
marks unknown. The detail names the parent but not its title, so a parent
reference cannot show a rename.

```text
[Task detail (owner)] ---> [task-relations.ts] ---> [task-ref-marks.ts]
        |                          |
        | missing path / row detail | parent edge
        v                          v
     +-----------------------------------+
     |       task-neighborhood.ts        | ------> [@ Enter / Tab]
     +-----------------------------------+
                        ^
                        |
             [Task tree (active/archived)]
```

Activation reuses its detail unless an invalidation intervened. A create
without detail, a new stream registration, or a live structural event can
trigger a fresh read; only the latest read applies. A history load clears
another task's relation snapshot before rendering its first row.

Relative navigation can use the parent ID from activation while the relation
snapshot is loading. It uses the task tree when it covers the requested path
and fetches missing external ancestors without replacing the local subtree.

When browsing, `@` renders the available rows first. It reads visible rows
whose children are unknown by task ID to fill in workflow status and show
whether they have children. A child summary returned by the owner's detail
may lack a host label and still need that read. Each row updates as its detail
arrives; browsing a child loads the next level rather than prefetching the
subtree. Typed paths use the same detail lookup for missing intermediate nodes.
Path resolution only fills those missing steps; the menu separately decides
which visible rows to load and when to repaint.

---

## API Client (`api.ts`)

Typed REST calls with error handling. Requests run through `sendSyncRequest`
(`api-transport.ts`), whose transport sends each attempt with `browserHttp`
(`auth-fetch.ts`): `sendSyncHttp` plus Bearer injection on same-origin
`/api/*` URLs and the conditional 401 logout (skipped for signed-URL
capabilities and for a token that has since changed). Non-2xx responses become
`ApiError`; empty bodies (204) are accepted.

**Exported functions** (each maps to one REST endpoint):

| Function                                            | Method | Endpoint                                             |
| --------------------------------------------------- | ------ | ---------------------------------------------------- |
| `createTask(opts?)`                              | POST   | `/api/v1/tasks`                                   |
| `deleteTask(id)`                                 | DELETE | `/api/v1/tasks/:id`                               |
| `listTasks()`                                    | GET    | `/api/v1/tasks`                                   |
| `getTask(id)`                                    | GET    | `/api/v1/tasks/:id`                               |
| `sendMessage(taskId, text, images?)`             | POST   | `/api/v1/tasks/:id/prompt`                        |
| `cancelTask(taskId)`                          | POST   | `/api/v1/tasks/:id/cancel`                        |
| `resolvePermission(taskId, requestId, optionId)` | POST   | `/api/v1/tasks/:id/permissions/:reqId`            |
| `denyPermission(taskId, requestId)`              | POST   | `/api/v1/tasks/:id/permissions/:reqId`            |
| `setConfig(taskId, configId, value)`             | PUT    | `/api/v1/tasks/:id/config/:configId` |
| `setTitle(taskId, title)`                        | PUT    | `/api/v1/tasks/:id/title`                         |
| `execBash(taskId, command)`                      | POST   | `/api/v1/tasks/:id/bash`                          |
| `cancelBash(taskId)`                             | POST   | `/api/v1/tasks/:id/bash/cancel`                   |
| `postVisibility(clientId, taskIds, rev)`            | POST   | `/api/v1/clients/:clientId/visibility`               |
| `getStatus(taskId)`                              | GET    | `/api/v1/tasks/:id/status`                        |

---

## Event Handling

### Live Events vs Replay Events

| Concern     | Live (SSE)                    | Replay (History)                                              |
| ----------- | ----------------------------- | ------------------------------------------------------------- |
| Handler     | `handleEvent()`               | `replayEvent()`                                               |
| Text format | `message_chunk` (incremental) | `assistant_message` (complete)                                |
| Tool calls  | Rendered with pending state   | Rendered with final state (look-ahead for `tool_call_update`) |
| Permissions | Show buttons                  | Check if resolved later in history                            |
| Streaming   | Updates DOM incrementally     | Renders complete content at once                              |

### Event Deduplication

When SSE events arrive during history replay, they're queued. After replay completes, `drainReplayQueue()` checks each queued event:

- `tool_call`: Skip if `#tc-{id}` already exists in DOM
- `permission_request`: Skip if `.permission[data-request-id="{id}"]` exists

This prevents tool calls and permissions from appearing twice when SSE delivers an event that was also in the DB history.

### Replay Queue

```
[history loading]          [SSE events arriving]
  replayInProgress=true        │
  for events in history:       ├── message_chunk → queued
    replayEvent()              ├── tool_call → queued
                               └── tool_call_update → queued
  replayInProgress=false
  drainReplayQueue()
    ├── message_chunk → handleEvent() (new content)
    ├── tool_call → skip (already in DOM from history)
    └── tool_call_update → handleEvent() (update existing)
```

### Self-Echo Suppression

SSE broadcasts to **all** clients, including the sender. When sending a message:

```typescript
state.sentMessageForTask = state.taskId; // before send
```

When `user_message` arrives via SSE:

```typescript
if (state.sentMessageForTask === msg.taskId) {
  state.sentMessageForTask = null;
  break; // skip — already rendered optimistically
}
```

This prevents the user's own message from appearing twice.

### Event Interpretation Layer

`event-interpreter.ts` is a set of pure functions that transform raw ACP event data into display-ready view models. It has **zero DOM dependency** and is tested under plain Node.js (no happy-dom).

```
ACP event (JSON)
    ↓
event-interpreter.ts  — pure data transformation
    ↓
View models (typed objects)
    ↓
events.ts / render.ts — DOM creation
```

Both `replayEvent()` and `handleEvent()` call the same interpreter functions, eliminating data-preparation duplication between the two paths. DOM creation remains separate because the two paths have different context (e.g. replay renders resolved permissions as dimmed, live renders buttons).

| Function                                           | Input                         | Output                                                        |
| -------------------------------------------------- | ----------------------------- | ------------------------------------------------------------- |
| `interpretToolCall(kind, title, rawInput)`         | Tool call fields              | `{ icon, title, detail?, detailPrefix?, code?, showDiff }`           |
| `extractToolCallContent(content)`                  | ACP content array (3 formats) | Plain text string                                             |
| `getStatusIcon(status)`                            | Status string                 | `{ icon, className }`                                         |
| `classifyPermissionOption(kind)`                   | Option kind string            | `{ cssClass: 'allow'\|'deny', apiAction: 'resolve'\|'deny' }` |
| `resolvePermissionLabel(optionName?, denied?)`     | Response fields               | Display label string                                          |
| `formatPlanEntries(entries)`                       | Plan entries                  | `{ symbol, content }[]`                                       |
| `parseDiff(rawInput)`                              | RawInput                      | `DiffLine[]` (structured, unescaped)                          |
| `normalizeEventsResponse(body)`                    | API response                  | Normalized envelope                                           |
| `isPromptIdle(promptDone, toolCalls, permissions)` | Pending counts                | Boolean                                                       |

Note: `classifyPermissionOption` returns two independent classifications — `cssClass` and `apiAction` are not a simple binary. A kind like `"escalate"` would get `cssClass: 'deny'` (not allow) but `apiAction: 'resolve'` (not deny). This preserves the asymmetric semantics of the original inline code.

---

## Permission Flow

```
1. Agent requests permission → SSE: permission_request
2. handleEvent renders permission card with buttons
3. User clicks Allow/Deny
4. Client:
   a. api.resolvePermission(requestId, optionId)  // or denyPermission
   b. Update DOM optimistically (collapse card)
   c. Track in state.unconfirmedPermissions
5. Server: POST /api/v1/tasks/:id/permissions/:reqId
   a. bridge.resolvePermission() or bridge.denyPermission()
   b. Broadcast permission_response
6. Client receives permission_response
   a. Remove from unconfirmedPermissions
   b. Update DOM (idempotent — already collapsed)
```

**Reconnect retry:** If the connection drops between steps 4 and 5, the permission response is lost. On reconnect, `retryUnconfirmedPermissions()` checks `state.unconfirmedPermissions` against the DOM and resends any that still show buttons.

---

## Slash Commands

Triggered by `/` prefix in input. Handled in `commands.ts`.

| Command             | API Call                                                    | Description                          |
| ------------------- | ----------------------------------------------------------- | ------------------------------------ |
| `/switch [query]`   | `api.listTasks()` + `api.getTask()` + `loadHistory()` | Switch to another task            |
| `/archive [query]`  | `/archive` with no argument calls `api.archiveTask(taskId)`; with a query it reads `?archived=true` tops and switches. `/archive restore <query>` calls `api.unarchiveTask(taskId)` | Archive the current task, open an archived task, or restore a unique archived top |
| `/new [agent:path]` | `requestNewTask()` → `api.createTask()`                  | Create an unnamed child task         |
| `/exit`             | `api.deleteTask()` + task navigation                 | Exit task tree; announces the request and reports a Root replacement |
| `/rename <title>`   | `api.setTitle(taskId, title)`                            | Rename current task               |
| `/model [name]`     | `api.setConfig(taskId, 'model', value)`                 | Set model                           |
| `/mode [name]`      | `api.setConfig(taskId, 'mode', value)`                  | Set mode                            |
| `/think [level]`    | `api.setConfig(taskId, 'reasoning_effort', value)`      | Set thinking effort                 |
| `/compact`          | `api.compactTask(taskId)`                                | Compact context                    |
| `/notify [on\|off]` | Push API + `/api/beta/push/subscribe`                   | Manage push notifications           |
| `/clear [agent:path]` | `api.clearTask(taskId, { cwd, agentId })`             | Clear context; keep history         |
| `/view [path]`      | `api.listFiles()` + `api.getFileInfo()`                     | Browse and view a local file          |

The slash menu provides autocomplete with keyboard navigation (arrow keys, Tab to fill, Enter to send).

Query-dependent pickers may supply `fetch(query)` plus `fetchKey(query)`. The
controller fetches again only when the key changes and otherwise applies the
existing local filtering. `/view` uses the directory as its key, so typing a
filename never generates per-keystroke I/O; entering another directory does.
`SlashItemSpec.fill` separates the short displayed label from the full value
inserted by Tab (for `/view`, the HOME-abbreviated `pathDisplay`). Hierarchical
data rows can also set `continueOnFill`: `/view` folders and `..` use it so Tab
fills the directory and immediately keeps the next-level menu open; file rows
retain the normal fill-and-close behavior.

### File viewer

`/view` starts at `state.taskCwd`. Relative input is made absolute in the
client; `/` and `~` paths pass through to the taskless file API. The final
path segment filters the current directory. Clicking a directory (including the
synthetic `..` row) replaces the input with that directory and fetches exactly
one level. Clicking a file calls `getFileInfo`, then opens `file-viewer.ts`.
Pressing Enter on a complete path follows the same directory/file split through
`slash-exec.ts`.

The viewer dispatches by server-sniffed MIME plus filename extension:

- Markdown up to 1 MiB reuses `updateMarkdownStream` and the existing DOMPurify/marked/Temml pipeline;
- text/code up to 1 MiB is inserted with `textContent`, gets a separate
  batched line-number column, and always uses the lazy highlight.js loader;
- supported images within their image cap use the signed content URL directly;
- larger text/images and unknown binary content trigger that same URL as a
  browser download; the server selects attachment disposition and streams it.

The 1 MiB text limit is exported once from `src/shared/file-viewer-limits.ts` and consumed by
both server and browser. If a file changes between `info` and content fetch, the
viewer checks the final response disposition before reading its body and
switches to download rather than buffering an attachment as text.

On viewports below 1024px it is a fixed full-screen overlay. At 1024px and
above, the body reserves 55vw for the right pane, capped at 800px, leaving chat
usable on the left while fitting roughly 80 columns of 14px monospace code on
common wide displays. Closing or Escape removes the viewer and
restores the chat layout. Generation counters prevent stale file responses
from replacing a newer file or reopening a closed viewer, and prevent slash
fetch-key ABA sequences (`A → B → A`) from applying the first A response.

---

## Bash Execution

Triggered by `!` prefix in input:

```
User types: !ls -la
        │
        ▼
  input.ts: sendMessage()
        ├── addBashBlock(command, isUser=true)
        ├── api.execBash(taskId, command)
        └── setBusy(true)

  SSE events:
        ├── bash_command → (already rendered)
        ├── bash_output  → append to bash output element
        ├── bash_output  → append...
        └── bash_done    → finishBash(), setBusy(false)
```

---

## State Management

All state lives in `state.ts` as a single mutable object. No state management library.

**Key state fields:**

| Field                    | Type           | Purpose                                      |
| ------------------------ | -------------- | -------------------------------------------- |
| `clientId`               | string         | Assigned by server on SSE connect            |
| `taskId`              | string         | Current task                              |
| `taskCwd`             | string         | Working directory                            |
| `configOptions`          | ConfigOption[] | Model, mode, reasoning_effort options        |
| `busy`                   | boolean        | Agent or bash is running                     |
| `plan`                   | PlanEntry[]     | Current server-memory plan from runtime state |
| `currentAssistantEl`     | HTMLElement    | In-progress streaming message element        |
| `currentAssistantText`   | string         | Accumulated streamed text                    |
| `lastEventSeq`           | number         | Last event seq from history/incremental load |
| `replayInProgress`       | boolean        | True during history replay                   |
| `replayQueue`            | AgentEvent[]   | SSE events queued during replay              |
| `sentMessageForTask`  | string         | For self-echo suppression                    |
| `unconfirmedPermissions` | Map            | Permissions sent but not confirmed           |

---

## UI Patterns

### Streaming Text

`message_chunk` events feed a growing `<div class="msg assistant">`. Rendering is **incremental**, not a full re-render per chunk:

```typescript
state.currentAssistantText += msg.text;
updateMarkdownStream(state.currentAssistantEl, state.currentAssistantText);
```

`updateMarkdownStream()` (in `markdown-stream.ts`) reuses cached tokens for the unchanged prefix, hashes each block by its raw text to skip parse/sanitize/DOM mutation for unchanged blocks, and uses a single-token fast path for the trailing miss block. A `requestAnimationFrame` coalescer batches bursts of chunks into one render per frame.

See [Streaming Render Performance](../performance.md) for the full pipeline (rAF coalescing → incremental lex → per-block memo → `marked.parser` fast path), correctness invariants, observability hooks, and engine-specific notes (iOS Safari).

When a turn boundary occurs (`tool_call`, `plan`, `prompt_done`), the streaming element is finalized via `finishAssistant()`, which synchronously flushes any pending rAF.

### Tool Calls

Each tool call gets a `<div id="tc-{id}" class="tool-call">` with an icon derived from `interpretToolCall()`. Status updates use `getStatusIcon()` to change the class and icon:

- Pending: tool kind icon (e.g. `cat`, `edit`, `exec`)
- Completed: ✓
- Failed: ✗

Edit tool calls render a diff view via `parseDiff()` (structured data) → `renderPatchDiff()` (HTML). Command tool calls show the command string, taking precedence over a path detail.

A non-empty string in `rawInput.code` adds an independent, collapsed-by-default `<details class="tc-source">` labeled `code`, regardless of tool title or kind. Its `<pre>` receives the exact source via `textContent`, preserving multiline input without interpreting HTML. Source can arrive in the initial call or a later metadata update; updates reuse the disclosure and preserve its open state. Missing or invalid code does not remove existing source. When a tool call has a source disclosure, the block order is label/detail → diff → source → output → raw, and a late source or diff is re-homed to preserve it. Two cases stay outside this order: a `task_complete` summary (`.tc-summary`) is not treated as an output body, so it can precede the source, and a diff arriving after output is only re-ordered when a source node already exists. The app and share viewer use the same renderer.

### Status Bar

A `<div id="status-bar">` below the input area shows: `model · usage · cwd`.

Updated by `updateStatusBar()` in `state.ts`, called from:

- `updateConfigOptions()` (on any config change)
- `handleEvent(task_created)` (on task load/switch)
- any change to the parent reference (`subscribeTaskTopology`), because the
  cwd field's comparison is derived from it.

There is no separate agent segment. The agent is folded into the cwd field with
the same `<agent>:<cwd>` coordinate the list rows and the input preview use, and
only when the task runs on an agent other than the one it should have inherited:

```
pi-model · 12k/200k · copilot:~/mine/repo      ← runs on copilot, should be on pi
pi-model · 12k/200k · ~/mine/repo              ← no deviation; unchanged
```

The reference is the parent's confirmed binding, otherwise the configured
default; it is not guessed before the parent reference is resolved, and an
unbound task draws no prefix. The reference object is named in the `title` (for example
`This task runs on copilot; its parent runs on pi`). At narrow widths the split
keeps the agent, its colon, and the path root in `status-cwd-prefix` (never
truncated) — `<agent>:~/`, `<agent>:/`, `<agent>:C:/`, or `<agent>:~` — and
only the rest in `status-cwd-tail` (ellipsised).

The directory and default agent are connection metadata: a response from a
superseded stream (or a superseded bootstrap) is discarded rather than
installed, so coordinates are never parsed against a configuration the client
no longer has. A stale *navigation* within the same connection does not discard
them — the directory is not navigation state.

### Busy State

When `setBusy(true)`:

- Send button changes to `^C` (cancel)
- Prompt indicator shows busy animation
- Regular messages are blocked (slash/bash commands still allowed)

### Mode Indicator

The input area gets CSS classes based on mode:

- `plan-mode` → mode label shows "plan"
- `autopilot-mode` → mode label shows "autopilot"

Ctrl+M cycles through available modes. Click on the prompt indicator also cycles.

### Input Availability

`dom.input.disabled` has exactly one writer: `setInputEnabled()` in
`state.ts`, reached through `syncInputEnabled()` (which derives availability
from `state.previewToken`: preview is read-only, everything else is typeable).
A write happens only when the value actually changes.

Repaints never write it. `applyInputActions()` repaints buttons only, and
`updateModeUI()` reconciles availability through the guarded setter, so a
redraw triggered by a remote event (`task_runtime_warmed`,
`config_option_update`, `config_set`) cannot reach the element. Entering or
leaving preview is the only transition that changes the value, and
`resetTaskUI()` / `task_created` restore it to typeable.

Why this is a rule and not a style preference: writing `disabled` on the
*focused* `<textarea>` makes iOS drop focus and dismiss the software keyboard,
even when the new value equals the current one. Remote-triggered repaints land
precisely while a user is tapping or typing into the input after opening a
task, so an equal-value write turns into "the keyboard sometimes does not come
up". Keep every new redraw path free of input-property writes; change
availability through state only.

---

## Build System

```
public/js/*.ts  ──→  esbuild  ──→  dist/js/app.[hash].js
                                    + dist/js/chunk.[hash].js  (split shared deps; hljs)
public/styles.css ──→  copy   ──→  dist/styles.[hash].css
public/index.html ──→  inject ──→  dist/index.html  (+ <link rel=modulepreload> per chunk)
```

- `scripts/build.js` runs esbuild with `splitting: true` and `chunkNames: 'chunk.[hash]'`
- Production: minified, content-hashed filenames for cache busting; reachability-aware prune keeps chunks referenced by retained app/login bundles
- Development (`--dev`): no minification on entry, but chunks are still hashed (esbuild requires unique chunk names); output to `dist-dev/`
- `--watch`: live rebuild on file changes

Content-hashed filenames mean `npm run build` is sufficient for frontend-only changes — the server reads files on each request, and Cloudflare/browser caches are busted by the new hash.

---

## Key Design Decisions

### REST + SSE Instead of WebSocket

- **REST** for commands: simpler error handling, HTTP status codes, caching, load balancer compatibility
- **SSE** for events: a supervised fetch stream, with explicit reconnect,
  credential-generation fences, and heartbeat liveness through HTTP/2 proxies
- No bidirectional framing overhead for one-way event streams
- Matches industry standard (ChatGPT, Claude, Gemini all use REST + per-request SSE)

### Parallel Page Load

Task data and history are fetched in parallel, independent of the SSE connection:

```
Time →
SSE connect:  ████████████████████  (background, non-blocking)
getTask:   ████                  (parallel)
loadHistory:  ████████              (parallel)
              ↑                     ↑
              page starts rendering history is visible
```

This eliminates the serial dependency chain that existed with WebSocket-only architecture.

### Global SSE Stream

The client connects to `/api/v1/events/stream?source=tasks` only once. This
means:

- No reconnect needed on task switch
- Multi-client broadcast works naturally (see other clients' task changes)
- One physical connection per SharedWorker scope, normally shared by multiple
  tabs; each tab still owns its focus and visibility intent
- No per-task SSE URL, event-id replay branch, or `Last-Event-ID` framing
- Continuity recovery uses the normal physical stream close/reconnect path;
  `tasks` subscribers do not interpret an in-band `resync` frame

### Optimistic UI + Retry

Permission responses and user messages are rendered optimistically (before server confirms). This makes the UI feel instant. For permissions, `unconfirmedPermissions` tracks responses that haven't been confirmed, and `retryUnconfirmedPermissions()` resends them after reconnect.
