# Test Scenarios

Last updated: 2026-12-06

This file is a scenario-level map of the current automated test suite.
It is intentionally higher-level than raw test names so we can review coverage,
spot gaps, and decide what still needs to be added without reading every spec.

## Coverage Snapshot

- Unit / integration tests: `test/*.test.ts`
- Browser E2E tests: `test/e2e/*.spec.ts`
- External behavior regression goldens: `test/regression/scenarios/*.ts`
- Current focus of the suite:
  - browser migration onto `shared/sync` (`test/sync.test.ts`, `test/browser-sync.test.ts`, `test/e2e/shared-worker-sync.spec.ts`, `test/e2e/shared-worker-terminated.spec.ts`): `sendSyncRequest` 409 `op_aborted`/`unknown->4xx`/backoff/`beforeSend`, `SyncFeedConsumer` `ephemeral` + `catchUpOnConnect` + `external` liveness, server outer-commit `events` feed publication, `PreviewReconciler` streaming watermark, declarative `{ taskIds }` `/visibility` + `X-Visibility-Rev`, static same-origin `SharedWorker` single-SSE multiplexing under strict CSP, numbered resume probes that reload the page when the probe deadline expires, and a real-browser terminated SharedWorker (closed over CDP) that reloads on resume and reconnects through a new worker without closing a worker on another origin
  - task lifecycle and restore behavior
  - cross-client synchronization
  - permission and cancel lifecycles
  - config persistence / inheritance / sync
  - bash execution lifecycle
  - slash command and picker UX
  - ACP Agent Slash discovery, forwarding, snapshot hydration, and busy gating
  - REST API surface (tasks, prompt, bash, permissions, ops, SSE, push)
  - Share links (token issue, owner auth, sanitizer, viewer routes, attachment proxy, build prune)
  - Attachment upload pipeline (image + file, send-time upload, atomic disk writes)
  - Local file viewer (arbitrary paths, signed bytes, slash picker, responsive viewer)
  - cross-instance Task lifecycle over ordinary `api` credentials, explicit
    parent/cancel/delete classification, deferred ACP, durable links, and
    same-name credential rotation, plus owner-routed reload/archive/attachment/file
    parity

### Multi-host collaboration

- `test/regression/scenarios/multi-host-create.ts` (two real runtimes, distinct agent directories; owner-rejection path golden)
  - collection `POST /api/v1/tasks` on owner accepts an external `parentId` (failing with `503` when `owner-only` ACP cannot start), defaults omitted/`null` `parentId` to Root (`201`), and rejects blank/non-string `parentId` (`400`)
  - action `POST /api/v1/tasks/:id/create[?host=owner]` rejects an unrouted relay parent (`404 task_not_routed`) and malformed `agent@host` values (`400`) before dispatch
  - REST (`POST /api/v1/tasks/:id/create?host=owner`) and MCP (`task_create` with `host: "owner"`) both exercise the owner rejection path (`owner-only` ACP start failure → no task row, no binding, and no relation edge written on either instance across restarts); successful eager external-parent creation, real ACP binding, and relation persistence are covered in `test/remote-addressing-create.test.ts`
- `test/sync-http.test.ts` (single HTTP request primitive `shared/sync/http`, dead user-remote cancel unreachability proof, credential/deadline/signal ownership, non-2xx unread stream behavior, outbox body timeout, and exact wire bytes)
  - unreachability proof: hub REST `POST /api/v1/tasks/:id/cancel` for live remote children, soft-deleted-parent children, and missing tasks is handled by `taskRouter` without entering hub `TaskHost.cancel`, while local cancel and owner agent-actor audit remain intact
  - `sendSyncHttp` primitive contract: single raw attempt, fixed `redirect: "error"`, exact `AbortSignal`, unread `Response`, no WebAgent headers, no retry, GET/HEAD body omission
  - REST forwarding (`executeForwardHttpAttempt`): direct signal propagation for disconnect and 30s hop timer into `fetch` and response body read with/without `X-Client-Op-Id`, exact raw byte passthrough + default `Content-Type`; all five safe response headers survive, Bearer challenge 401 is classified separately from signed-resource 401, and `response_too_large` remains terminal after an earlier bad candidate
  - link outbox read & push: feed-signal-only credential resolution before independent 8s outbox read timer covering both fetch and body read (stalled 200 body fails as `invalid_response` at 8s), non-2xx (`401`/`403`) `unauthorized` without consuming response stream, push attempt-signal forwarding + non-JSON body → `null`, and exact wire bytes
  - `HostConnection` commands (`create`, `cancel`, `delete`, `status`, `events`, `listAgents`, `getAgent`, `probeAgent`): up-front single credential resolution and token reuse across retries, hardcoded `8s`/`40s` directory deadlines, `401` → `host_unauthorized`, and exact wire bytes / headers / `X-Client-Op-Id` reuse
- `test/eslint-boundaries.test.ts` (includes `no-restricted-globals` and `no-restricted-properties` fixtures for direct network primitives across Node, browser, and Worker: positive/negative checks, same-file line-level ratchet adjacency, and coexistence with existing `no-restricted-syntax` and `no-restricted-imports` rules)
- `test/remote-addressing.test.ts` and `test/remote-addressing-create.test.ts` (multi-instance HTTP + MCP acceptance suite for PR ②/④ addressing, eager external-parent create, in-flight occupation, and remote `DELETE`)
  - immediate id addressing after REST and MCP remote create, owner-created
    descendants, persistence across hub restart, and `404 task_not_routed` for
    unrelated active/archived owner tasks
  - multi-owner fan-out with scoped `X-WebAgent-Parents` misses, zero writes on
    missed branches, fault tolerance across branch `401`/`502`/unreachable when
    a sibling hits, and gateway error mapping (`502 host_error`,
    `504 host_error`, `502 upstream_unauthorized`) vs. passthrough business `503`
  - loop and chain termination: A/B mutual loop terminates in exact fixed hops
    with per-hop replaced `X-WebAgent-Parents`, three-machine ring
    (`A → B → C → A`), and chain (`hub → owner → owner2`) read/write addressing
  - full D3 single-task command parity suite run identically against local and
    remote tasks (detail, snapshot, status, events with query params, title,
    config, permissions list/respond, prompt with acceptance callback count = 1,
    cancel, bash, bash/cancel, compact with acceptance callback count = 1, clear)
  - miss vs. terminal classification across sub-resource `404`, business `503`,
    route-level `404`, and explicit `404 task_not_routed`, each paired with a
    failing sibling branch
  - `X-WebAgent-Parents` scope narrowing before local hit and direct-child fast
    path, strict `400 invalid_parents_scope` on empty/whitespace/comma/duplicate
    headers, and immediate `404` on missing or tombstoned scope root
  - task-bound command parity: remote reload, archive/unarchive (including an
    archived deep Task remaining addressable by its original parent fact),
    attachment-bearing prompt, and collaboration messages all route by the
    source Task and execute through the owner's local handler. Collaboration
    proves adjacent `202`, same-key replay, non-adjacent `403`, and absent target
    terminal `404`; stale cascade DELETE and explicit MCP `/status`/`/cancel`
    still avoid unrelated branches
  - external archive account boundary: an open parent account and an inbound
    queued agent delivery are cut in one transaction, produce one failed edge
    receipt plus one `child_left accountOpen=false`, close the in-memory
    account after commit, and leave unrelated processing untouched. The real
    TaskManager + link-feed variant also proves both account shapes: queued
    delivery gives one failed receipt plus `child_left accountOpen=false`; no
    queued delivery gives only `child_left accountOpen=true`, with explicit
    post-commit close and one parent notice in each shape.
  - bounded routed uploads: a raw HTTP chunked request sends 64 MiB+1 in
    multiple writes without a terminating chunk or EOF, observes
    `Transfer-Encoding: chunked`, and receives the complete
    `413 Connection: close`; the owner sees zero attachment/title requests.
    A direct request proves the local read cap, legal multipart passes, and
    abort happens only after the entry observes a body chunk. The 64 MiB test
    value is independent of the implementation constant; exactly 64 MiB reaches
    the owner handler and returns JSON validation `400`, not relay `413`.
  - three-instance signed file flow: the same encoded hub/r1/r2 path proves real
    metadata → signed content for `?at=&host=` and pure `?host=`, invalid and
    expired signatures generated with the corresponding owner's secret, a
    genuine wrong peer Bearer token, distinct per-instance secrets, outbound
    hop addresses, and all security headers. A bad candidate precedes the real 64 MiB+ terminal
    `502 response_too_large`; headers with an unfinished body become
    `504 host_error`.
  - browser file viewer captures the Task address for list/info/content,
    partitions cache by Task, rejects stale picker rows, and reads the owner
    copy of a same-name encoded file instead of the hub copy.
  - ops seam & idempotency: routing before `ops` claim, zero hub `ops` rows on
    forwarded writes, raw body Buffer and raw URL preservation (`409 op_conflict`
    on JSON whitespace or trailing-slash diffs), pre-routing replay of completed
    local ops (e.g. post-delete retry with an offline unrelated child branch)
    without turning non-local misses into `op_conflict`, real single-execution
    write counters, and wrong-scope same-key never replaying cached `ops`
  - client disconnects: headerless disconnect aborts in-flight branch 1 and
    skips branch 2; disconnect during credential resolution even with
    `X-Client-Op-Id` makes zero outbound requests and zero writes; disconnect
    after `X-Client-Op-Id` send completes execution on owner and replays
    identically
  - URL-addressed create (`POST /api/v1/tasks/:id/create[?host=H]`) and
    local-only collection create (`POST /api/v1/tasks`): action create routed to
    parent's owner (no hub edge, raw URL/query/bytes/opId forwarded on leg 1),
    `?host=owner` via REST and `host: "owner"` via MCP in unidirectional and
    mutual topologies, round-trip delegation (`B → A → B`) verifying exact
    outbound headers/bodies (no stale `X-WebAgent-Parents` and no `host` field
    on placement leg `POST /api/v1/tasks`) and only `N` recording the child
    edge, chain and three-machine ring create routing and placement, blank
    `?host=` returning `400 invalid_remote_host` and untrimmed non-empty host,
    real-entry contrast showing external parent allowed only on collection
    (ignoring `X-WebAgent-Parents`, preserving live/external/tombstone 400) and
    rejected on action (`404 task_not_routed`, zero writes), pre-body-read `503`
    on action create with `X-Client-Op-Id` without early buffering, same-agent
    local parent config inheritance vs. defaults for cross-agent/true-no-parent/external
    and inbox `consumeMessage` isolation under a non-default Root, rejection of
    retired `inheritFromTaskId`, and fact-based create idempotency across lost
    `201` with zero `ops` rows
  - cold deferred R1 config write while background warm-up is in flight reuses
    only the empty-slot materialization lease under its fence while still
    rejecting real execution replacement (`409`)
  - local-only REST `GET /tasks` and `?archived=true` (zero remote calls,
    `RemoteChildTaskSummary` DTO placeholders) alongside MCP `task_list` live
    `/status` and `unreachable` regression guard
- `test/one-stream-server.test.ts` and `test/one-stream-recovery.test.ts`
  (unified SSE acceptance)
  - pure HTTP bearer admission for `tasks`, `linked-tasks`, and `link`;
    missing/repeated/unknown `source`, invalid or displaced `after`, old route
    `404`, and live OpenAPI frame validation
  - delivery matrix counted server-side for persisted, `tool_call_raw_output`, and
    ephemeral frames across opposite edges (`A ↔ B`) and chain
    (`hub → owner → owner2`): exact-once delivery to every in-scope stream, zero
    to out-of-scope streams, out-of-subtree local tasks and instance frames
    (including `message_consumed` carrying an in-subtree `taskId`) excluded,
    forwarded payload and `root` remapping
  - one peer opens independent `linked-tasks` and `link` streams; `after`
    replay, handshake-before-watch backlog, bidirectional close/revocation,
    heartbeat liveness, and source isolation
  - round-trip and three-instance outages close the affected local `tasks`
    stream and recover through normal EOF/reconnect; unrelated branches do not
    receive a `linked-tasks` resync
  - `child_title` and `child_left` close local `tasks` streams so the task tree,
    switcher, and rendered `@` references refresh on reconnect; owner pages
    remain open
  - attachment signatures and `permission_request.rawInput` survive forwarding
    unchanged
  - detail relations (`GET /api/v1/tasks/:id`): identical local/remote shape,
    live local children only (`{ id, title, workflowStatus }`), remote child
    edges (`{ id, title, host }`, no `workflowStatus`, zero downstream
    requests), external `parentId` on detail only when no local parent, and
    `parentAgentId` omitted for external parents
- `test/remote-task-command.test.ts` (PR ③/④ browser `@` remote neighborhood, parent-relative `@host` status bar, hub-relative `/switch` `agent@host:cwd` row coordinates, placement-201 parent refresh, `/exit` parent fallback + 404/5xx-unknown recovery, and bare `+`/`/new` unit tests)
  - browsing `@..` from a remote Task loads the next parent only when needed; `..` completes `@../..` for navigation without expanding message scope, and an unreadable ancestor is shown as unavailable
  - a round-trip Task (local, archived top here, external parent on the owner) climbs to that parent and its parent with Enter (`@..`, `@../..`) and lists the parent's children with Tab (`@../`), even before the relation refresh for transcript marks answers. The bare picker shows expandable local children before and after the external parent responds
  - local and remote `@` completion preserve the input's anchor: relative stays relative, and explicitly absolute stays absolute
  - hub `@` and `/switch` include remote child placeholders (`R1`); `/switch`
    uses one hub-relative `agent@host:cwd` coordinate (remote placeholders
    always show `@host` with `agentId`/`cwd` from the creation record and empty
    time cell; local rows never show `@host`), and same-name local/remote
    siblings disambiguate by id in fill, intermediate path segments, Tab
    expansion, and Enter while keeping titles for display
  - remote task `@` builds candidates from fresh detail `children` via one
    shared loader (archived-list failure never blocks detail fallback), supports
    `@..` to detail `parentId`, `@../` siblings from parent detail `children`,
    Tab expansion and Enter parity, chain `R2` `@..` and children, and absolute
    `/` resolution from the hub's local Root even when the owner's Root is
    archived
  - `@` loads visible rows with unknown children by task ID for workflow status
    and expansion, including a hostless sibling summary seen from a remote
    task. A held peer does not block other rows, and opening another level
    does not prefetch grandchildren. Enter can resolve a typed path through
    multiple hosts without first switching views.
  - a list refresh preserves selection in an expanded remote menu; a failed
    child-list read does not hide navigation to an already-resolved task.
    Ambiguous browse paths do not fetch candidate directories.
  - omitted `parentAgentId` on external-parent detail triggers existing
    `GET /api/v1/tasks/:parentId` lookup so matching non-default agents show no
    status-bar mismatch prefix
  - bare `+` and bare `/new` on a remote task skip hub-side `api.getFileInfo`
    cwd pre-check while `+ <path>` still validates locally
- `test/mcp-task-host.test.ts` and `test/host-connection.test.ts`
  - Core emits one structured `{agentId, host?}` target through one injected `TaskCreateHost` call
  - MCP and REST carry bare `agent`/`agentId` plus separate `host`; combined
    `agent@host` is rejected below the UI boundary
  - MCP exposes `host` only when hosts are configured and lists their dynamic
    names separately from configured agents
  - Host selector alone chooses LocalHost or RemoteHost; an owner Host request cannot redispatch on `@host`
  - one dispatch/no automatic retry, exact short-agent/parent payload, generation re-check, unknown outcome, local partial-success, and pre-dispatch config rejection
  - explicit external parents are non-empty strings; owner relay and malformed
    coordinates are input errors, not transport outcomes
  - deferred owner creation has a same-transaction, non-broadcast creation anchor; aged tasks survive normal empty-task GC while ordinary empty tasks are still removed
  - coalesced/split watch SSE entry frames, stalled handshake timeout and retry,
    parallel remote status reads within a single short deadline (including
    blocked credential resolution), status-OK while watch-offline separation
    (E1), and `SyncRequestTransport` three-way classification for create/status/events
  - an owner-local unarchive does not misclassify an external account, and a
    duplicate queued report remains eligible for one drain
  - only the target's linked external parent opens an external account; a
    remote child's report into its hub parent opens none
  - links and task protocol routes use ordinary `api` credentials; peer meaning
    comes from relation facts plus the authenticated token name. Token
    revocation closes active `source=link` on heartbeat by hash, while a
    same-name replacement continues the same persisted link
  - local send and update records commit with their Host write; injected
    failure leaves no delivery/report or closed account
  - local create keeps the baseline post-persistence config/cleanup flow; the
    caller-side created row is recorded after the Host returns and broadcast
    before `config_option_update`
  - remote create facts control the effective row, and a failed second write
    rolls back the hub link while retaining the partial-success child id
  - remote create forwards `model` / `thinking` unchanged; the owner's REST
    create applies them like MCP and rejects an invalid value with `400`
    `invalid_config_value` and no task row
  - remote `task_created` facts persist bare `agentId` plus `host`; rendering
    shows separate `agent:` and `host:` lines
  - inbound remote labels come from the persisted envelope `source_label`
    snapshot; outbound target labels resolve from the creation `task_created`
    snapshot (falling back to short id)
  - replayed `task_created` transcript rows display the reference without
    teaching the client that the remote task currently exists
- `test/regression/scenarios/multi-host-loop.ts`
  - a remote child appears in `task_list` via parallel owner `status` reads;
    cold `task_query` / `task_read` project owner history without starting ACP
  - `task_send` queues locally in hub `outbox` + `deliveries`, hands off via
    `POST /api/v1/link/entries`, and updates hub delivery to `delivered` via
    owner receipt; `POST /api/v1/link/entries` replays `202` for identical UUID
    payloads, returns `409` on conflict, and rejects mismatched sources (`400`);
    offline `task_send` queues locally and delivers after owner reconnect
  - owner restart preserves external-parent report routing; hub restart guards
    on persisted `applied_pos` without duplicating reports
- `test/regression/scenarios/multi-host-link-transport.ts` (controllable `RegressionForwarder`)
  - POST disconnect queues locally and delivers exactly once after reconnect
    with bidirectional receipts (`delivered` on both sides)
  - dropped `202` with watch disconnected retries with the same op id and
    deduplicates on owner (`count = 1`)
  - watch disconnect buffers two children's `done` reports and delivers both in
    commit order on reconnect
  - receipt arriving over watch while the first POST response is held advances
    `pushed_pos` and unblocks the second entry before the held response releases
  - E3: waiting parent with a linked remote child while watch is disconnected
    suppresses the `No visible wake source` note
  - a same-name `api` credential rotation guard leaves a persisted, undelivered
    link entry at its original cursor; restart sends that entry exactly once
    and never replays ids before the saved `pushed_pos`
- `test/regression/scenarios/multi-host-delivery.ts` and `multi-host-delivery-failures.ts` (two real runtimes + forwarder)
  - deleted remote child notifies hub P once (`reason: target_removed`, delivery
    `target_deleted`)
  - real `/clear` of a queued inbound message in both directions (P → R1 and
    R1 → P ordinary `task_send`) emits the failed receipt, notifies and wakes
    the sender once, and emits zero notices on the receiver side
  - R1 → P ordinary `task_send` delivers to P and marks owner outbound delivery
    `delivered` via receipt while E9 still refuses `task_query` / `task_read` on P
  - deleted hub P2 fails R2's report with a sender-side notice on owner without
    recreating P2 or blocking a subsequent report to live P on the same link
  - owner `no_update` and hard-delete `target_removed` notices travel over the
    parent-to-hub feed with real R1 titles and wake P
- `test/delivery-parity.test.ts`
  - Scenario 9 local vs linked parity across Scenarios 1 & 4 (`delivered -> failed`
    ACP rejection with two-receipt sequence), 3 (ordinary child → P send), and 6
    (`no_update`, `no_activity` via injected obligation clock, hard-delete
    `target_removed`), comparing normalized projections and masking only E7
- `test/link-sync.test.ts`, `test/link-outbox.test.ts`, `test/collaboration-delivery.test.ts`, and `test/idempotency-conformance.test.ts`
  - `LinkSyncOwner`, `LinkSyncHubConsumer`, `LinkSyncHubPusher` (`202`, `401`/`403`
    credential failure, authenticated `400`/`409`, receipt link fault), post-commit
    `onOutboxCommitted`, creation title snapshot, deleted-source late receipt,
    target-deleted replayable `202`, and archive exclusion for outbound rows
  - single-source failure notices on first-failed CAS (receipt, reject, T) with
    rollback-and-retry fault injection between audit and system delivery; A2
    silent external-account closure on inbound failure; `notice` direction guard
    (rejected on owner push) and hub apply (live, missing, mismatch, replay);
    pre-delete external parent capture on hard delete and Root exit + A1/A3
    deduplication (6a); R1 → P `task_send` latest inbound `sourceLabel` and
    authorization guards; T deadline calculation, backoff skip, in-flight
    invalidation, receipt-head preservation, and late-receipt consumption;
    read-only preflight refusal of the old 3-category `outbox` CHECK
  - reusable `assertIdempotentRoute` conformance helper (`test/fixtures/idempotency.ts`)
    applied to owner `POST /api/v1/tasks` (peer deterministic UUIDv5 via `opIdentity`,
    caller scoping, `409` conflict, `404 target_deleted` on soft delete),
    `POST /api/v1/link/entries`, and `POST /api/v1/tasks/:sourceTaskId/messages`,
    plus hub `createTask` bounded retries on `unknown` with a single `X-Client-Op-Id`
- `test/collaboration-message-idempotency.test.ts`
  - constructive idempotency for `POST /api/v1/tasks/:sourceTaskId/messages`:
    concurrent identical requests return two `202`s with one persisted fact,
    replay returns current delivery status (`delivered`/`failed`) and survives
    target hard delete, Root exit (archived tree), and simulated restart,
    source/target/verbatim-body mismatch returns `409` before target checks,
    caller scoping by token name, `401`/`403` before replay, zero replay side
    effects (SSE/lastActive/drain), missing
    header creates distinct facts without echoing `clientOpId`, and empty/>128
    header returns `400`
- `test/ops-store.test.ts` and `test/ops-adapter.test.ts`
  - `OpsStore` `claim` / `complete` / `sweep` state machine: first claim `new`,
    `pending` / `replay` / fingerprint `conflict` priority, exact 24h TTL
    reset boundary, `204` empty `Buffer` preservation, `sweep` active-key
    protection, and real `src/server.ts` startup sweep, hourly timer sweep
    preserving live `inFlight` keys, and `clearInterval` before `store.close()`
  - HTTP `ops` adapter binary gzip `Buffer` + `Content-Encoding` fidelity,
    hop-by-hop header stripping, `URIError` `400` and uncaught `500`
    persistence, and `ops.complete` failure keeping `pending` (`409 op_aborted`)
    without ever returning success
- `test/http-ops-idempotency.test.ts` and `test/remote-lifecycle-idempotency.test.ts`
  - unified HTTP `ops` replay across opted-in routes (permission, prompt with
    raw `clientOpId` echo, cancel, ingress, `DELETE /tokens/:name` `204` empty
    body, `share` `Cache-Control: no-store`, `push/subscribe` buffered body
    reader, Root exit `replacedBy`, unmatched `404`, files `405`),
    fingerprint conflict (`409 op_conflict` on method/URL/raw bytes), caller
    isolation, non-owning host rejection, demoted admin `403` before replay,
    headerless fast path, strict physical header validation (`400 invalid_op_id`),
    concurrent `inFlight` coalescing & >24h TTL survival, restart replay &
    orphan `pending` (`409 op_aborted`), mid-body disconnect no-claim, claimed
    `prompt` disconnect survival + explicit cancel, reject list (`400 op_id_not_supported`),
    and bypass list (zero `ops` rows)
  - survivor-based local (archived parent) and host (external parent link)
    create replay across Root exit using `TASK_CREATE_NAMESPACE`
  - multi-hop `HostConnection` single-hop retries on remote cancel (REST + MCP)
    and cascade multi-child delete against real Owner `ops`, per-send
    `beforeSend` fence stopping retry on post-unknown rotation/archive, and
    owner `409 op_aborted` / post-unknown `4xx` classified as terminal `unknown`.
    Delete fixtures cover no edge/already gone, matching-edge loss after entry,
    and wrong/no edge normal deletion with typed response differences; a
    definite plain owner `404 {error}` decodes as already gone
- `test/hosts-routes.test.ts` and `test/events.test.ts`
  - an owner task list includes its external parent as an unknown remote entry
    without a host/title, without an added SQL read
## Unit / Integration Scenarios

### Multi-agent runtime

- `test/multi-agent-runtime.test.ts` (real ACP child processes, one per agent)
  - no agent exists before the first demand; unrelated agents stay unstarted
  - each task executes on its binding agent: B really receives the prompt, A receives nothing, and two agents sharing one session id stay two executions
  - a task bound to one agent cannot be projected onto another agent's identical session id (`setConfigOption` refuses)
  - concurrent demand starts one process; a failed `initialize` leaves no process and the next start succeeds
  - reads (task, list, events, session view, commands, permissions) work with the agent's transport gone, and no read rotates the binding
  - Root's three first-use states: unbound attaches, empty slot replaces, real binding loads; concurrent first use materializes once; each commit advances the generation
  - a reload of one agent leaves another agent's streaming, plan, usage, and busy state untouched
  - GC and Root exit retire through the agent recorded on the binding, never a default adapter (same session id on both agents)

- `test/multi-agent-mcp.test.ts` (production host + endpoint + real store/ledger; business calls go through real HTTP `tools/call`)
  - a caller that rotates while a `task_create` waits for the tree lock is refused before the task row is written
  - a caller that rotates while a `task_cancel` awaits the transport gets a refused tool result and no cancellation row
  - a caller that rotates during a child's config inheritance is refused
    before the source transcript row is written; the committed child stays
  - an `initializing` capability completes the MCP handshake but every business tool returns `initializing`; after promotion the same token works
  - a request authenticated before a real rotation cannot write after it (the task-persist boundary re-checks after `newSession`), while a fresh token against the current generation succeeds; the rotated-away token is revoked
  - a token whose task moved to another agent is refused; a Root exit revokes the old Root's token
  - unknown/revoked tokens are refused before any protocol work; the caller principal is frozen and carries `(task, agent, generation)`

- `test/multi-agent-mcp-create.test.ts` (production host + endpoint + real REST handler, one distinguishable transport per configured agent)
  - REST validates `agentId` and `host` at entry before constructing the
    typed create input, while MCP uses its own strict schema
  - one create result carries effective `task` fields and optional `session`
    fields without duplicating title/agent/cwd in both
  - `task_create(agent: …)` creates the child on the target: exactly one new session on B, none on the parent's A, the child's binding and session belong to B, a relative `cwd` still resolves against the parent's `cwd`, and exactly one five-field creation record (`Task ID`/`agent`/`cwd`/`model`/`thinking`) is written to the parent
  - the three argument forms resolve to three bindings: omitted (parent's A), explicit same agent (A), and a third configured agent (C, with B never started)
  - an explicit `model` the target accepts really applies: the row, the detail read, the target mock's session values, and the creation record all agree
  - a target session that reports no option while the agent-level cache still holds an older list fails as `unsupported_config`: the error names the missing option and never offers the cached values, and no task row, creation record, or valid capability survives
  - a small candidate set is listed with the target's current value; a wide `model` list is reduced to its count and current value (and is not enumerated); a same-agent failure keeps the same error shape
  - a model override that succeeds before `thinking` fails proves the cleanup: the model write reached the target, and the task row, creation record, and capability are all gone afterwards
  - an unconfigured `agent` is refused with the omission hint and no id list (the list stays in the tool description); a configured agent that cannot start reports the transport's real reason plus the same hint
  - a target that starts but refuses `session/new` fails as a tool error with that session's reason, and leaves no task row, creation record, or valid capability
  - the explicit-agent path keeps the authority boundary: a rotation landing inside the target's start yields `execution_replaced` with no task and no target session, a token from an older generation is refused, and unknown/revoked capabilities are still entry-level `401`
  - the per-request description lists only the configured agents (a configured-but-not-advertised agent is absent)
  - same-agent regression: inheritance still carries the parent's stored model, and same-agent validation reports its own schema's candidates

- `test/mcp-create-errors.test.ts` (pure builders and the shared composer)
  - a 900-character id is dropped whole (no pseudo-id fragment) while the failure category and the `agent` omission hint survive
  - a start reason with embedded newlines is flattened into one line, so the message stays at two lines instead of eight
  - an over-long start reason / requested value / current value is dropped whole; the guidance and the target id remain
  - a message of exactly the 400-character ceiling keeps the reason, and a composer of exactly six lines keeps all six
  - the line budget counts real line breaks, not parts: a three-line variant consumes three lines
  - a small candidate set is listed with the current value, a wide one becomes its count, and an unreported option offers no values at all

- `test/mcp-task-create-description.test.ts`
  - a single-agent deployment keeps the plain description (no cross-agent wording, no id list)
  - every configured id is listed whole when it fits; duplicates collapse; the whole description stays within 1024 characters
  - a large deployment lists whole ids only, ends with an omitted count that accounts for every unlisted id, and never truncates an id
  - ids that cannot fit are dropped entirely, leaving the omission note and, when not even one fits, a "too long to list here" explanation

- `test/multi-agent-mcp-collaboration.test.ts` (same harness: production host, endpoint, REST handler, one transport per agent)
  - a parent on A dispatches to a child on B: the contract reaches B's own transport and never A's, and the handed-over dispatch opens exactly one account for the edge
  - the child's typed `task_update(done)` on B settles the account, persists the typed update with `reason: settled`, source, and target, and wakes the parent through A's transport with readable prose (`Task status: done` + the account), not JSON; the observer count grows by exactly one
  - an unanswered dispatch sends one closing reminder to B's transport (never A's); the next unaccounted turn delivers a `no_update` notice to A's transport with a readable block naming the target id, while the machine payload stays in `task_outcome_notice`
  - `task_update(waiting)` records the status, keeps the account open, wakes nobody, and survives the turn end as `workflowStatus = waiting`; the turn that reported it gets no closing reminder
  - `waiting` is accepted without a visible wake source and its result carries the silence note; a queued message or a child that owes an update is a visible wake source and adds no note

- `test/multi-agent-pending.test.ts` (real ACP child process)
  - the agent connects to `/mcp` from inside `session/new`: the handshake succeeds, `task_list` answers `initializing`, nothing is created, and the same token works after the binding commits

- `test/agent-registry.test.ts` (real child processes with delayed / refused initialize)
  - a half-initialized bridge is not available and concurrent demand shares one process
  - a live process that refuses `initialize` is cleaned up (its pid is gone) and the same agent retries successfully
  - a live process that answers `initialize` with another protocol version is refused with the version it reported, reaped, left not-ready, and the same agent retries successfully once it speaks v1
  - a reload beside a start is refused, a resolve during a reload waits, and one process exists throughout
  - `shutdownAll` reaches a transport whose adapter was already unbound

- `test/multi-agent-directory.test.ts` (HTTP; two configured agents)
  - `GET /config` and every bootstrap branch carry `agents` + `defaultAgentId`; each entry is exactly `id` (no PATH or liveness field), and an agent whose command is missing is still listed because configuration is the fact
  - taking the directory creates no adapter and no ACP session; bootstrap starts only the agent it materializes

- `test/multi-agent-create.test.ts` (HTTP + direct runtime)
  - creating for a named agent binds it with exactly one session on that agent, none on the parent's agent, and leaves no rotation record; the parent's binding is untouched
  - a same-agent create still inherits the source task's model and reasoning effort; a cross-agent create sends the source's values nowhere and reports the target's own schema
  - an unconfigured or non-string `agentId` is refused with `400` before anything starts, and a configured agent that cannot start returns `503` with its real reason plus the agent it tried (`agentId`), for an explicit target and for an inherited one (no silent substitution)
  - the parent-binding guard still refuses a child built through another agent's transport unless that caller named the target

- `test/multi-agent-execution-config.test.ts` (HTTP + direct runtime; two agents with distinguishable schemas)
  - an explicit clear onto another agent sends none of the old values (one of them is legal on the target, so a rejection cannot hide an omission), and the clear response, the database row, and the detail read agree on the replacement's own defaults
  - the replacement's report survives a live resume (asserted directly, not through the detail read) and a cold reopen — the database reopened in a new store, fresh transports, and a row value the new session does not report — while another task's session values sit in the agent's cache
  - a replacement that reports no schema leaves the columns null (never the old values), and a follow-up same-agent rotation finds nothing to replay
  - going A → B → A starts from A's defaults again instead of restoring the abandoned choice; a same-agent clear still replays the stored mode/thinking/model in order
  - an implicit takeover (the owner left the configuration) drops the stored values, keeps the `agent_rotation` record, and adopts the replacement's report
  - named boundary: with the agent's cache warmed by another task, an unreporting replacement's task reads that other task's values (null cannot override the shared cache), while the warm task still reads its own

- `test/multi-agent-config-replay.test.ts` (real ACP agent process, real `AgentBridge`)
  - a config report written immediately after the `session/new` result is queued by the transport, replayed when the binding commits, and survives the rotation's tail: the initial response's older value never rolls it back

- `test/multi-agent-config-clear.test.ts` (real ACP agent process, real `AgentBridge`)
  - a cross-agent clear whose replacement reports `medium` *before* its `session/new` result (which says `high`) keeps `medium`, and the clear response agrees: the clear runs before the transport replays queued updates, so ordering — not value equality — decides ownership
  - the same holds when the new report re-selects the value the task already had (`rotate("before", "medium")`): "the row did not change" is not proof nobody wrote
  - control: an unreporting replacement still has the old value cleared and adopts its snapshot default, so the zeroing itself is not disabled

- `test/multi-agent-cwd-defaults.test.ts`
  - an omitted `cwd` on `/clear` keeps the task's own directory while an omitted
    `cwd` on create uses the server default, even for a child of a task that
    runs elsewhere (API contract; no client entry relies on it — see
    `agent-coordinate-entries.test.ts`)

- `test/multi-agent-config-race.test.ts` (HTTP)
  - a configuration request parked in `readBody` while the task is cleared onto another agent is refused with `409`, and no configuration request reaches the new execution

- `test/runtime-warm.test.ts` (background warm-up)
  - an explicitly requested materialization of an unmaterialized task projects its creation claim and then re-projects busy to idle when it finishes, so a client that read mid-flight is not left with a spinner no local event can end
  - a completed warm-up publishes the restored schema and commands once per task and generation
  - concurrent reads share one restore; a failed warm-up publishes nothing
  - a warm-up that outlived a rotation publishes nothing (the guard is exercised directly: a stale generation and a moved binding are both refused)
  - a deleted task publishes nothing

- `test/e2e/runtime-warm.spec.ts` (slow restore, 3s load delay)
  - the snapshot answers in well under the restore time, and the detail read returns no schema
  - while that restore is in flight the UI stays idle (`↵`, `runtime.busy` null): a background restore is never rendered as busy
  - without a refresh, the restored model and command appear from `task_runtime_warmed`

- `test/multi-agent-reads.test.ts` (HTTP + real processes)
  - three genuinely different unavailable shapes, each produced its own way: a real spawn of a missing binary, a configured agent whose transport was shut down, and a binding whose agent left the configuration
  - reads cover task detail, snapshot, events, the list, attachment bytes, the owner share list, and deletion, in every state, without moving the binding
  - the snapshot returns while a restore is still hanging (it does not wait at all)

- `test/snapshot-route.test.ts`
  - a snapshot reconciles a held prompt reservation into `busy`

- `test/api-module.test.ts`, `test/events.test.ts`, `test/task-topology.test.ts`,
  and `test/e2e/attachment-cache-switch.spec.ts` (browser action selectors)
  - task-opening call sites request `warm=1`, while metadata-only source and
    parent-link detail lookups do not
  - initial history and reconnect/catch-up request `flush=1`, while older-only
    pagination does not
  - `attachment-cache-switch.spec.ts` observes incremental `flush=1` over HTTP

- `test/multi-agent-clear.test.ts` (HTTP)
  - `/clear { agentId }` moves a task off a removed agent, records `explicit_clear`, preserves history, and creates exactly one session on the configured agent
  - an unconfigured `agentId`, a non-string `agentId`, and the default-to-binding path
  - a configured agent whose transport cannot be created answers `503` naming that agent (`agentId`), because a clear without `agentId` inherits its target

- `test/multi-agent-server.test.ts` (black-box: real server process + two mock agents)
  - boot starts zero agents; the first task starts only the default agent
  - global list, `?agent=` narrowing, and `agentId` on every payload
  - `/clear { agentId }` moves a task onto the second agent without starting the first
  - reads, snapshots, and deletion keep working with agents idle
  - a Root carried by another configured agent is returned by bootstrap as metadata without resolving or rebinding

### Agent coordinates and labels

- `test/agent-coordinate.test.ts` (pure parse and rescue, no server)
  - the colon is the only marker: a configured prefix is a coordinate and the
    suffix keeps consecutive spaces, TAB, full-width spaces, a trailing space,
    and a literal backslash; `~/repo`, `/tmp/a:b`, `:~/repo`, `./agent:x`, an
    unknown prefix, and a case variant are one path
  - `notes:2026` is a path until an agent named `notes` exists, then a
    coordinate; `./notes:2026` stays a path either way
  - an empty coordinate suffix previews the task directory (`copilot:~/work`),
    the same directory the bare preview shows, so the preview never hides the
    directory a submission chooses
  - the rescue names the configured default unless it is the failed target, and
    yields nothing when the default is absent or failed (PATH presence is never
    consulted)

- `test/task-topology.test.ts` (the current task's parent reference and the task-list display cache)
  - an activation hint (parent id + its binding, or a known absence) settles
    the reference with zero requests; the shared list is never read for this
  - without a hint the task's own link read supplies the parent and the parent
    read supplies its binding; a read issued for a task the client has left
    cannot fill the new task's reference
  - a settled parent is updated directly by its events
  - no parent, a parent without a binding, and "not looked up yet" are three
    distinct answers
  - the list-arrival flag still distinguishes not-loaded from loaded-and-empty
    for row labels; a list from an older connection generation is discarded
  - entry labels are baseline-relative to the current task (same agent → none,
    other agent → its id, no baseline → all); a null binding never prints one
  - concurrent list callers in one generation share one request
  - a connection takes a startup baseline read and a post-handshake read, each
    its own request: neither joins the other in either order, and both orders
    are pinned (a dedupe is exactly what made the count depend on which read
    started first). A task-switch generation change during the config await
    still skips the startup read, so that connection takes only the handshake
    one
  - a normal switch marks history from its single activation detail request
  - registration re-reads relations after an early activation, or invalidates
    an activation detail still in flight; if the read after registration
    fails, the pre-registration detail does not supply marks
  - a switch can render history before runtime hydration without applying the
    previous task's relation marks
  - the display cache records the list a read resolved with, keeps it across a
    reconnect while the row-label baseline is withdrawn, is never replaced by
    an older response, keeps a list whose connection generation was superseded
    in flight (the cache's order rule is its own, not the connection's), and
    keeps the previous list when a later read fails
  - `taskListSource`: a watch refreshes the list once (a second watch joins
    the read in flight) and reports when it lands; a stopped watch hears
    nothing; a failure is shown only while there is no list

- `test/live-source.test.ts`
  - a derived source derives a value, passes loading and errors through, and
    watches through to its origin; an error maps to no rows without hiding
    loading
  - `refreshingSource`: loading until the first load lands; a watch starts a
    load only when none is in flight, so a second watch joins it; listeners
    are notified; a stopped watch hears nothing; a failure is shown only while
    there is no value (a failed load after a success keeps the value)
  - `onceSource`: loading until its one-shot read settles, then the value or
    error; a watch is notified when it settles and hears nothing after it stops

- `test/task-list-display-cache.test.ts` (the pickers follow the shared list)
  - a second `@` / `/switch` open paints the last list before its own read
    returns; a first open with nothing fetched still shows `(loading...)`
  - the fresh read repaints the open menu
  - a row painted from the earlier list acts at once, without waiting for the
    read
  - a leading-whitespace ` @` paints from the last list too
  - a live `/switch` repaint keeps the row with the same producer key (the
    task id), wherever it moved: an added task leaves the selection alone, and
    two rows with identical text keep the selected one; a key that is gone
    falls back to the first selectable row, and typing a filter that still
    offers several rows selects the first
  - a watch lasts exactly as long as its menu scope: closing the menu or moving
    to another command stops it, typing within `/switch` keeps one, and each
    `@` keystroke replaces it instead of adding one
  - a static `/` menu is not rebuilt by a task-list read or a binding change
    (no watch was taken, and there are no global repaint hooks)
  - an `@` input the shown list has no rows for stays hidden, and appears when
    the fresh read has rows for it
  - Escape dismisses such a hidden `@` input too: its watch stops, and the read
    that would have had rows lands on a closed menu
  - Enter on an `@` target still reads the list instead of resolving against
    the cache, and a target the fresh read dropped is reported rather than
    messaged

- `test/recent-paths-display-cache.test.ts` (the path pickers follow one list)
  - a second `/clear`, `/new`, or `+title ` open paints the last recent paths
    before its own read returns, and the fresh read repaints it
  - a first `/clear` or `/new` open with nothing fetched still shows
    `(loading...)`
  - `/new` includes its current cwd row and a cached recent while the read is
    held (membership; the e2e covers their order)
  - a live refresh keeps the selected path row by its key when the fresh list
    is identical or only adds a path (ArrowDown to the second path, then Tab
    fills it); a selected row without a key falls back to the first row

- `test/task-ref-marks.test.ts` (one reference per Task, four states, judged by relation)
  - a reference is live only while the named Task is the viewed Task itself,
    its parent, or a direct child, read from the viewed Task's detail; active
    or archived plays no part: a child archived together with its parent stays
    live, a child detached by its own archive is struck and stays struck after
    the parent is archived too, cross-host edges (external parent, remote
    child) count like local ones, an unreadable parent stays related with an
    unknown name, and a sibling a user messaged is struck
  - a rename strikes the name the row recorded and appends the current one,
    with a `(renamed)` note; a rename back removes every part of the mark;
    several renames show only the latest name; leaving after a rename drops
    the appended name (exited wins over renamed)
  - nothing is marked before relations are read or when the read fails; a
    relative whose title is unknown is neither exited nor renamed
  - only the newest relation read applies, whatever order answers arrive in; a
    failed newest read clears the previous answer; a read from a superseded
    connection generation is dropped; a new generation keeps the viewed task
    so the handshake's re-read still knows what to read
  - live structural events (create, delete, rename, archive) re-read the
    relations; the activation announcement and a replayed created row do not
  - each reference of a collaboration row is judged on its own id on every
    copy, the row's own Task included; the live envelope marks the same
    references its replayed copy does
  - both sides of a cancellation row mark the other Task by id
  - a row whose raw labels are missing, or whose reference does not sit at its
    anchored edge, is left fully unmarked rather than guessed
  - two references that can only be placed on the same span (a title that is
    both names) are both refused; the row renders as plain text
  - an adversarial title matrix (equal labels, a label containing ` sent `,
    quotes, backslashes, newlines, tabs, a full-width space, a label that is
    `sent`/`cancelled`, ids that disagree with the title) is either placed
    exactly at its anchored edge or not placed at all
- `test/collaboration-message.test.ts` (one collaboration row, three consumers)
  - the title is built from the raw labels, shell-quoting when needed
  - the persisted payload and the wire envelope carry the same title, body, and
    both raw labels, spelled out field by field
  - the live envelope is the persisted row plus the live-only delivery hints,
    proven on a runtime message: whatever the row drops, the envelope cannot
    carry

- `test/collaboration-store.test.ts`
  - a runtime message's kind is recovered only from the runtime's own audit
    record: another actor's row, a row outside the candidate kinds, and a
    malformed row all yield none

- `test/collaboration-delivery.test.ts`
  - the receiver's collaboration row is written at drain, not at creation, and precedes the turn's own output event; a message never appears in a turn that did not see it
  - a batch is `delivered` at handover, broadcast while the recipient's turn is still running; a request-level rejection flips it to `failed`
  - an account opens at handover, not at enqueue: a queued dispatch has none, and a dispatch queued behind a turn whose `done` settled the account opens a new one when it is handed over
  - a rejected dispatch prompt, a resume failure, and `/clear` each fail the agent's message and send its sender one `target_removed` notice, closing the account when the message was its dispatch; a resume failure leaves no row stranded in `queued`, and `/clear` keeps an already handed-over row `delivered`
  - a closing reminder is queued behind a running turn and appears only at the boundary through the automatic drain; the recipient gets exactly one row, `kind: handoff_reminder` and titled `Task handoff required` in the runtime's own voice, with no pre-drain `handoff_reminder` row, no source handle, and no delivery mark
  - an unrelated REST/system delivery failing does not close the dispatch account; a stale resume leaves queued work for the current execution
  - same-time deliveries drain in insertion order, not id order
  - a request-level error emitted before a rejection runs no turn-end check, queues no reminder and writes no `handoff_reminder` audit row; only the rejection path (`target_removed`) applies
  - a failed update transaction marks nothing and keeps the account open

- `test/collaboration-route.test.ts`
  - a human send over REST reaches only the source's parent or a direct child: a cross-tree task or a sibling returns `403 target_not_allowed` and writes nothing, Root (the parent's parent here) is allowed, and a self target is refused
  - the sender's read attaches `queued` and then, after handover, `delivered` plus an ISO `deliveredAt` at egress, while the stored event never carries delivery state

- `test/api-module.test.ts` (request building)
  - `createTask`/`clearTask` send a named `agentId`, omit it for `null` or an
    omitted option, and refuse an empty string locally before any request
  - `sendCollaborationMessage` requires `clientOpId: string | null`, validates
    acceptance responses (`messageId`, `deliveryId`, valid delivery status,
    echoed `clientOpId`), skips retry on first-attempt `4xx`, retries `unknown`
    outcomes with the same op ID, and keeps `unknown` if a `4xx` follows an
    earlier `unknown` attempt
- `test/task-command-message.test.ts`
  - real browser `@` send path attaches a fresh `X-Client-Op-Id` per logical
    send, does not retry first-attempt `4xx` (`message failed`), retries
    `unknown` outcomes with the same op ID, and reports `message outcome unknown`
    (never `message failed`) when retries are exhausted or a `4xx` follows an
    unknown attempt

- `test/slash-tree.test.ts` (`resolvePath` raw remainder)
  - `rawRemainder` keeps the argument byte for byte (trailing space, TAB,
    interior double spaces, full-width space, a degraded token) while
    `tailQuery` stays token-joined: the two answer different questions and a
    node's field reads only the raw one

- `test/agent-status-bar.test.ts` (DOM cwd field)
  - no prefix while the parent reference is unresolved, and none for a
    single-agent deployment (byte-identical text and tooltip, no agent node)
  - the agent is folded into the cwd field (`copilot:/work/child`) only when it
    differs from the parent's binding; the title names both, and the coordinate
    prefix stays outside the truncating tail
  - a task without a parent (or with an unbound one) is compared against the
    configured default and says so in the title; when the activation carried no
    parent hint the task's own link read supplies it; a task matching a
    non-default parent still draws nothing
  - an unbound current task draws nothing; a parent rotation repaints without
    navigation and removes the coordinate once the parent matches

- `test/agent-hint.test.ts` (real menu pipeline for `+`, `/new`, `/clear`)
  - no input produces an agent row (a bare `<id>:` label) on any of the three
    entries; path rows keep their order and the submit row its default selection
  - all three end with one non-selectable hint line naming the configured
    agents and the syntax once; the example is an agent the task is not running
    on (first configured when the binding is unknown)
  - the hint disappears once a coordinate is typed, with a single configured
    agent (menu byte-identical to before), and under a `(none)` placeholder
  - `buildCandidates` appends a field's trailing row last, except under a
    loading/error/`(none)`/`(no match)` placeholder
  - the hint's example, typed verbatim, previews as that coordinate and the
    request binds that agent; `/clear` and `/new` filter recent paths by the
    coordinate's suffix and send the agent with the directory; a suffix with a
    TAB or double space keeps its bytes

- `test/task-create-command.test.ts` (`+` menu pipeline)
  - a late directory listing cannot repaint a newer prefix (its source lost its
    watch when the input moved on)

- `test/agent-coordinate-entries.test.ts` (`+`, `/new`, `/clear` payloads)
  - `/clear` sends the coordinate's agent and raw cwd; `/new` and `+` send the
    task directory for an empty suffix (the same directory a bare create uses)
    and the raw cwd otherwise
  - all three project the same `(agent, cwd)` for the same coordinate, including
    an empty suffix: the directory the task runs in, stated on the wire by every
    entry
  - an unconfigured prefix carries no `agentId` and resolves as a path; a
    configured `notes` prefix reads as a coordinate; a missing directory reports
    the raw value and never claims "not configured"
  - a 503 start failure appends `/clear <default>:<raw-cwd>` — the configured
    default unless it is the failed target (then nothing, and never a PATH-based
    next-best), keeping spaces in the cwd; a 400 unconfigured agent appends
    nothing
  - the exclusion uses the agent the server says it tried (`agentId` in the 503
    body), not the caller's guess: an unbound task, a task whose binding left the
    configuration, and an explicit coordinate all pointed at the default failing
    (`agentId: pi`) produce no rescue onto `pi`; a failing non-default target
    (`agentId: copilot`) still produces `/clear pi:<cwd>`
  - `ApiError` lifts that `agentId` out of the body (and leaves it `null` when
    the body names none)
  - the picker's action row and Enter submit the same `(agent, cwd)` projection
    for `/new` and `/clear`; `/clear <agent>:` states the task directory
  - the fidelity boundary: `copilot:~/a ` equals `copilot:~/a`, `copilot: `
    equals `copilot:`, and interior double spaces survive
  - a late 503 reports the agent and directory captured at submission, not the
    task the view moved to while the request was pending
  - a superseded bootstrap response installs no agent directory

### ACP bridge and backend orchestration

- `test/bridge-agent-image.test.ts`
  - an agent image chunk leaves the transport as an `agent_image` event carrying the agent's block; one image per chunk
  - an image inside a thought chunk is still dropped, and a text chunk is unchanged

- `test/agent-image-store.test.ts`
  - an inline image is written to the shared attachment layout with a row and an unsigned base path; the wire's mime claim is ignored in favour of the content
  - dimensions come from the bytes (PNG, GIF, JPEG and WebP alike), the row goes
    with the task, and a second image is named in sequence
  - a WebP is stored with its dimensions, so the thumbnail reserves its layout
    box before the bytes load
  - an image above `limits.image_upload`, a payload that is not a storable image container, an empty/malformed payload, and a file-write failure each become visible `[image omitted: …]` text with no file and no row

- `test/image-info.test.ts`
  - one byte reading yields both facts: PNG, GIF, JPEG (baseline and progressive
    SOF2) and all three WebP chunk layouts (`VP8 `, `VP8L`, `VP8X`) return their
    MIME and pixel size; a zero-sized header keeps the MIME and drops the size
  - formats the library measures but this app does not serve (BMP, AVIF, SVG
    text) return null, as do bytes no container claims
  - a matching signature is not enough: a PNG without IHDR, a lossless JPEG
    (SOF3, which no browser renders) and a bare two-byte JPEG SOI prefix all
    return null, so nothing is stored for a picture the client cannot decode

- `test/tool-result-images.test.ts` (the normal ACP path)
  - an image content block in a `tool_call_update` (bare or wrapped in
    `content`) is written to the shared attachment layout with a row, its
    server-measured dimensions, and an unsigned descriptor; the persisted event
    and the live broadcast carry no base64 and keep the surrounding text; the
    wire's mime claim is ignored
  - an image that exists only in `_meta` is not stored: no row, no payload in
    the row, and `_meta` itself is dropped from the stored item
  - a `_meta` nested 2000 and 5000 levels deep does not cost the event: it is
    stored and broadcast, and the slot (with the payload inside it) is not
    persisted
  - an item whose rewrite fails becomes a visible placeholder (its payload is
    dropped, never passed through) while its siblings are still stored
  - an item no reader can render (an `audio` block, a text array) is dropped,
    and its renderable siblings are kept
  - an inbound image descriptor is dropped (it is our stored form, not a wire
    shape), so a forged cross-task reference is never persisted; a descriptor
    ingest produced still classifies as the image shape
  - a persisted item carries exactly the fields the renderer reads: text, diff
    (including `oldText: null`), terminal and image keep their canonical shape,
    and an extension field on a text block (`vendorExtra`) is not persisted
  - a failed attachment count only affects naming: the pictures are still stored
  - refusals: above `limits.image_upload` and not a storable image container
    each become visible `[image omitted: …]` text with no file and no row;
    successive images are named in order and a text-only update is untouched
  - a stored tool image invalidates the task's cached label map, so a later
    event naming its path renders `agent-image-N` instead of the UUID path

- `test/tool-result-images-legacy-row.test.ts` (a row written before the rule)
  - a `tool_call_update` written straight to the store with a bare inline image
    projects as `unknown` (`content_shape`) with no text or field, contributes
    no text to the frontend extractor, and renders no thumbnail and no payload
    when the stored rows are replayed — the shape is not a compatibility target,
    so nothing turns it back into a picture or echoes its bytes

- `test/tool-result-images-sse.test.ts` (real `SseManager` frame)
  - an update carrying the same image in `content` and `rawOutput` writes a
    frame without its base64: `content` gets the descriptor, while `rawOutput`
    keeps its shape and every other field with `data` emptied
  - an image nested in an image block's `_meta` (any depth) is emptied too, not
    only the outer block's `data`
  - a `content` wrapper's own `_meta` is dropped, so the image inside it is
    neither stored nor carried by SQLite or the frame
  - an item whose shape hides an image (a text array under `content`) is dropped
    whole: the event is still stored and broadcast, `content` is empty, and
    neither SQLite nor the frame carries the payload
  - a payload inside `annotations._meta` reaches neither SQLite nor the frame:
    the item is rebuilt from its rendered fields, so the slot is not persisted
  - with the attachments table unavailable (the count or one insert throws), the
    event and the frame still go out, every block degrades to visible
    `[image omitted: …]` text, and neither SQLite nor the frame carries a
    payload; a failed insert degrades only its own block and its sibling is
    still stored
  - cloning keeps a JSON `__proto__` key as an own property (`JSON.stringify`
    still sees it) while leaving unrelated fields untouched

- `test/tool-result-images-path.test.ts` (temporary shim)
  - all three markers (`image_id: sha256:…`, `saved_to:` absolute path,
    `image_generation` title) copy the file, verify its sha256, record a row and
    persist a hidden verified source-to-attachment reference; the tool's text
    and its own file survive, and no recovered image is appended to visible
    content or broadcast
  - refusals: sha256 mismatch, non-image magic bytes, above the limit,
    unreadable path, and any missing marker each do nothing; identical bytes
    are stored once and a later update reuses that row
  - the recovered image invalidates the task's cached label map when it inserts
    a row; a content-hash duplicate reuses the existing row and does not
    invalidate again
  - delete with `src/agent-compatibility/copilot-image-path.ts`

- `test/markdown-image-reference-projection.test.ts`
  - explicit references are task-local, validated against real attachment
    rows, and first-binding stable
  - share projection replaces local paths and owner attachment URLs with
    snapshot-local routes; rows without new-format hidden metadata are ignored
  - a Markdown image URI split across consecutive assistant events is projected
    across the same merge boundary the public viewer uses, so the share leaks
    neither fragment nor original path and the merged text still renders

- `test/markdown-image-references.test.ts`
  - partial Markdown image tokens create no premature image/request; a late
    association repaints exactly once with alt, dimensions and lazy loading
  - late invalidation replaces affected list/table subcache nodes, while
    code-fenced image text and ordinary links remain non-images
  - a header-only table retains its image dependency when a raw newline changes
    the table token; a later same-identity signed URL refresh repaints the
    image while a conflicting attachment remains rejected
  - registered ordinary/reference/autolink tokens become attachment hrefs while
    remaining `<a>` elements; unregistered/code/raw/HTML cases stay inert, and
    late registration repaints link-only paragraph/list/table caches

- `test/stored-image.test.ts`
  - the shared stored-image props drive rewritten src, safe alt, class,
    lazy loading, and validated natural dimensions for DOM and controlled
    Markdown serialization; unresolved images retain no attachment URL

- `test/e2e/tool-result-images-path.spec.ts`
  - Copilot image-generation text stays on the tool card with no recovered
    `.tc-image`; assistant Markdown renders in position from a signed attachment
    URL with no `file:` request, dimensions/lightbox behavior and replay parity
  - the persisted tool update keeps the reference unsigned and out of content

- `test/e2e/generated-image-layout.spec.ts`
  - a real 1536×1024 attachment is held before bytes load; standalone and
    registered Markdown images keep their source ratio, identical pre/post
    geometry, and bottom pin even when a wide viewport hits the height cap
  - the same delayed load does not move a deliberately scrolled-up viewer, and
    a genuinely post-idle late Markdown association remains bottom-following

- `test/e2e/tool-result-images.spec.ts`
  - stored tool thumbnails keep their source ratio on phone and wide viewports,
    respect the height cap, and do not upscale small images

- `test/e2e/attachment-cache-switch.spec.ts`
  - a real `document.hidden` + `document.visibilityState` transition dispatches
    the visibility listener, observes a successful `/events?after=` catch-up,
    and preserves all four attachment image node identities/URLs with no
    additional attachment request or byte response; a changed but still valid
    signed query reloads once
  - user, standalone agent, ACP tool, and generated Markdown attachments keep
    stable signed URLs across task re-entry and browser-tab visibility; new DOM consumes browser cache
    without another server byte response, while a fresh browser loads once

- `test/render-scroll-follow.test.ts`
  - a wheel/touch/pointer user-intent event invalidates an already queued
    bottom-scroll RAF so a later callback cannot undo scroll-up

- `test/tool-result-images-render.test.ts`
  - a tool card renders `.tc-images img.tc-image` from the stored path, before
    the output disclosure, from the same helper live streaming and replay use
    (identical DOM), and the thumbnail opens the shared lightbox
  - an explicit `content: []` removes the thumbnails on both live and replay
    paths, while an update that omits `content` keeps them

- `test/bridge.test.ts`
  - prompt success / failure / cancellation
  - a dead-agent fast-path prompt error carries its prompt id and
    `requestLevel` before rejecting, so the turn-end check is skipped
  - silent prompt buffering for compact summarization
  - mapping a session to a real Task lifts any internal silence, so later updates stream; `promptForText` restores pre-existing persistent silence instead of unmuting it
  - permission request resolution ordering
  - targeted cancellation of pending permission requests
  - config-option update return path
  - ACP task update event translation, including live-only rawOutput forwarding
  - available_commands_update translation
  - ACP text file read/write callbacks

- `test/bridge-session-restore.test.ts`
  - execution-lifetime restore (resume-only, load-only, both), config reapplication, cache warming
  - a session update from an execution whose generation was replaced emits nothing; a session that never became current in this process emits nothing either
  - a warm-cache or stored-config response that arrives after its execution was replaced is discarded and never cached; a restore refuses to publish its result under a replaced lease
  - a death notice is attributed to the task whose prompt captured the lease, never re-resolved to the current generation, and a `/compact` silent prompt (keyed by ACP session id) writes no task event at all
  - real ACP initialization and restore matrix: resume-only, load-only, both (resume wins), neither (actionable failure with no unadvertised call or fresh session)
  - both restore methods preserve opaque ACP IDs, cwd/MCP injection, task_created payloads, stored config, and cache warming
  - advertised close/delete retirement gates read initialize.agentCapabilities, with delete preferred when both exist
  - resume resource-not-found retains the actionable error without retrying load/new

- `test/bridge-message-limit.test.ts`
  - an ACP tool-result update just over the SDK default 32 MiB line limit reaches the bridge under WebAgent's explicit finite 128 MiB cap

- `test/bridge-grouped-config.test.ts`
  - grouped choices and per-session canonical-to-wire translation across creation, buffered notifications, restore, setters, retirement, and process replacement
  - restore responses without configOptions preserve notification-established codecs; silent sessions update codecs without emitting config events
  - removed model-category ids fail closed while ids never classified as models remain passthrough

- `test/bridge-model-identity.test.ts`
  - pathological pair identities send each selected choice's exact wire value

- `test/bridge-model-category.test.ts`
  - current model classification controls advertised ids; historical classification keeps only removed ids fail-closed, isolated per session

- `test/bridge-flat-config.test.ts`
  - flat canonical payloads are byte-identical at creation, restore, both setters, mapped notifications, and buffered replay

- `test/bridge-config-codec-lifecycle.test.ts`
  - late setter responses cannot repopulate codecs after retirement or process replacement; unexpected process death clears session codecs

- `test/config-options.test.ts`
  - generic grouped-select flattening preserves wire values, leaf order, and metadata independently of model policy

- `test/model-identity.test.ts`
  - value-only, idempotent model identity, regrouping stability, opaque values, and collision rejection

- `test/config-model-persistence.test.ts`
  - a previously encoded model value is not rewritten on read, stale-snapshot normalization, and stable repeated writes/reopen

- `test/field-block.test.ts`
  - `formatFieldBlock` keeps the caller's field order, emits values verbatim
    (no escaping or trimming), applies a fallback only for a falsy value, and
    keeps an empty value when a field has no fallback
  - the task-created body renders `model` / `thinking` as `inherited` for an
    empty or null value while its machine payload keeps `?? null` semantics

- `test/server-event-handler.test.ts`
  - event routing: message_chunk, thought_chunk, tool_call, prompt_done, task_created, error
  - thinking↔assistant buffer flush transitions
  - restoring-task event suppression
  - per-task Agent command snapshot replacement and revision broadcast
  - autopilot auto-approval with allow_once
  - autopilot fallback when no allow_once option exists
  - normal permission_request broadcast in non-autopilot mode
  - turn-origin authorization: a delegated turn answers with `allow_once`, else `allow_always`, and cancels (`cancelled`, no `reject_*` selected, reason `no_allow_option` / `no_options`) when the request offers no allow option; the stored `permission_response` is `from_ref: system`
  - the delegated condition requires a live turn, not just a recorded origin: after the turn ends, the same request prompts
  - a human turn is unchanged: default mode prompts, and our own injected MCP tools have no privilege there
  - the attachment-read interceptor approves only inside the turn the request arrived in; a turn that ended or was superseded before the realpath work finishes produces no `permission_response`
  - execution write lease, fail closed: an event stamped with a replaced generation, an unknown generation, another task's lease, no lease at all, or no lease for a task with no ledger entry writes nothing — no buffer, no stored event, no broadcast, no activity timestamp

- `test/obligation-controller.test.ts`
  - arm/open/coalesce: one account per target, a follow-up dispatch keeps it, one close removes it
  - turn-end check: update resets the whole cycle (miss count and stopped flag); a full cycle runs reminder → `no_update`, updates, then a second full cycle runs again; a cancelled turn triggers nothing
  - `waiting` is an update for the check but never settles
  - an update made while idle resets the cycle immediately and marks no turn; a running turn's update marks only that turn
  - silence: the threshold without activity reports `no_activity` once per window; activity before the deadline postpones it, and no account means no notice; the threshold is configurable
  - a `waiting` with no visible wake source keeps a watch after its turn: activity outside a prompt resets it, it notifies once, a new waiting re-arms it, any later update clears it, and a silent turn that reported it notifies once for the turn and once after it
  - target removal: deleting or archiving the target reports `target_removed`; losing the source drops the account silently; dispose stops timers

- `test/turn-slot.test.ts`
  - one turn slot per task, and every real submission assigns its own origin: the interactive route and `/compact` are `interactive`; a collaboration drain is `delegated` for an all-agent/system batch and `interactive` for a batch containing one user message. Nothing inherits the previous turn's value
  - every per-path release point of the end-of-turn table closes the slot — `prompt_done`, agent error, drain rejection, interactive `finally`, `/compact` `finally`, `resetTaskRuntime` even under `preserveRuntimeState`, and an agent-scoped `clearAgentRuntime` — and the next turn on that task is interactive again; a cancel request alone ends nothing, because only the turn's own terminal does. The task-vanishing row is covered only through its production entries (next bullet), never by calling a private release method
  - a superseded turn's late terminal (including a late `prompt_done`) never releases or re-origins the turn that replaced it
  - the submission protocol is shared and survives awaits: a runtime reservation blocks an interactive submit and vice versa, the slot is held across `ensureResumed`, a submitter that wins during the transport resolution is the only one that reaches `bridge.prompt` (and the loser's delivery stays queued), and a reservation invalidated by a cancel during that await gives up without claiming or submitting
  - admission is one check over every busy source, for both the interactive and the runtime route; `allowBash` opens bash and nothing else, and only an explicit `allowRestoring` waives a restore
  - deletion through its real entries: the REST delete refuses a task mid-turn and leaves the slot alone, a successful delete releases that task's runtime only, a cascading delete releases every removed task, the Root exit route releases the removed subtree plus Root's own runtime, and the empty-task sweep (the only deletion path with no busy gate) releases the row, the slot and the task's runtime
  - bash is not an ACP turn: a delegated turn opens beside a running bash command, and closing it leaves only bash busy

- `test/task-collaboration.test.ts`
  - pure `shouldArm` policy: agent parent→child only; user, system, and non-parent relations never arm

- `test/task-manager.test.ts`
  - busy has two faces: a restoring task is agent-busy for the gate (`getGateBusyKind`) and idle for rendering (`getBusyKind`); a Root exit under a restoring descendant and a rotation during the restore window are both refused
  - a bash run that ignores `SIGINT` is escalated to `SIGKILL` and the stop waits for close; the handle stays tracked until then; a replaced run's late close is ignored; an agent teardown stops bash-only tasks
  - task title hydration
  - task deletion cleanup
  - inherited config application for new tasks
  - non-inherited mode reset behavior
  - returned config options for inherited tasks
  - assistant / thinking buffer flush behavior
  - busy-kind reporting
  - cwd lookup fallback
  - deduplicated resume (ensureResumed)
  - revisioned Agent command snapshot lifecycle and cleanup
  - authoritative snapshot waits for command discovery during warm-cache restore
  - rotation busy gate: a restoring task is agent-busy, a `/clear` or Root exit that arrives during the restore window is refused, and a store replacement restores nothing under a lease that moved; the compaction turn keeps its controlled internal rotation path
  - rotation transport truncation: unfinished delivery rows fail, the target is reported as `target_removed`, the account closes, and the old dispatch body is never re-sent to the replacement execution
  - the silence watchdog starts only when a prompt is submitted (not on the busy projection) and is cleared on turn end; it is also cleared on runtime rotation
  - a config replay re-authorizes before every request and discards a response that outlived its execution

- `test/execution-rotation.test.ts`
  - implicit owner rotation: Root is taken over only when its owner left configuration, never from an owner that is still configured, and the takeover leaves a transcript line naming both agents
  - a taken-over empty slot materializes through an ordinary resume
  - an implicit rotation truncates the transport, fails the queued delivery (`cleared_before_delivery`), reports `target_removed`, and closes the account
  - a rotation refused because the target owns a live turn leaves the record, its state, the queued delivery, and the binding untouched
  - each rotated task gets its own empty execution slot: two ordinary tasks rotated under the same agent both succeed alongside the Root's empty slot, and each materializes later
  - the empty slot is recognised by exact equality with the value generated for that task, never by the reserved prefix: a real session id that merely shares the prefix is restored (not materialized) and stays bound
  - a reserved-shape session id that is not this task's own slot is refused at the binding write (create/attach/replace), so no task or binding is stored under a shape the reader would have to guess about

- `test/tree-deletion.test.ts`
  - deleting a parent takes a foreign child with it, and each execution is retired through its own agent's adapter even when both report the same session id
  - a delete or Root exit is refused while a foreign descendant is busy, retiring nothing
  - a Root exit spans every agent, retiring each execution once; the new Root keeps the agent as one empty owner slot
  - exiting Root makes the replacement Root live before the request returns, so the caller lands on a live, idle task; a Root whose agent cannot start is refused before anything is destroyed, leaving the Root, the tree, the events, and the retired executions untouched
  - a child create that was waiting for the tree lock behind an exit fails with `TaskNotFoundError`, because the parent it named (the old Root) is gone
  - two concurrent exits of a shared Root: exactly one replaces it, the other fails with `TaskNotFoundError`, and the replacement it named still exists and was made live once

- `test/runtime-authority.test.ts`
  - one `seq` source across a real A→B rotation (two Stores): the binding's agent and session both move, two client cursors accept every patch, and the post-rotation snapshot is never superseded
  - public reads stay filtered by the caller's agent while the internal read stays global

- `test/cwd-path.test.ts`
  - the stored cwd form: pure string folding — `.` and repeated/trailing separators removed, `..` folded logically like `cd` (`a/link/..` is `a`), HOME expanded first, a relative `~/…` directory never turned into HOME shorthand, and idempotency over every case

- `test/store.test.ts`
  - task creation / deletion / updates
  - a stored cwd has no `.` and no `..`: `a/b/..` and `a/link/..` both become `a` (shell folding) and a reopen leaves them unchanged
  - config persistence, including clearing one column with `null` without touching the others
  - an agent image is stored as an attachment (file + row) and referenced by its own `agent_image` record between the surrounding text blocks; the persisted row carries no base64, the live broadcast is the same reference, and an oversized image becomes visible text with no row
  - title persistence
  - unix-millisecond `last_active_at` for stable ordering
  - each database gets its own UUID Root, stable across reopen and agent keys; it keeps `parent_id = NULL`, preserves a renamed title, and is never adopted into a parent
  - reopening a current database preserves tasks with ordinary `root-`-prefixed IDs and tasks bound to agent IDs no longer configured
  - `createTask` creates the Root on the first direct write when absent; omitted/null `parentId` attaches to the Root, and creation only ever produces the Root parentless (a delete may detach a collision survivor to `NULL`)
  - a second agent cannot attach another binding to the shared Root; ownership moves only through the replace path, and `ensureRootTask` is idempotent
  - ensure and rotate leave the Root anchor and cwd stable without ownership assertions
  - ordinary creation of the Root id is rejected; prefix-shaped ids are ordinary tasks
  - delete, tombstone reap, and empty-task GC refuse the Root even when its tombstone flag is corrupted
  - `getParentTask` accepts the global Root for another agent's task
  - reset sentinels cover events, attachments, compact summaries, previews, and descendants; Root keeps an ownership binding holding its own `no-execution:<id>` slot and reports the retired execution
  - `replaceRoot` inserts a new Root (new id; same directory, title, model, and agent as an empty slot; no history), moves the `workspace` pointer durably, and deletes the old tree in one transaction; a failure while deleting the old tree (after the in-memory pointer moved) leaves the old Root, its tree, its binding, and both the in-memory and stored pointer as they were; a caller naming a Root that is no longer the Root is refused
  - a shared Root is tombstoned and still replaced, and is reapable once no longer the Root
  - binding write authority: a foreign attach is refused with no fact emitted, detach removes the binding, the same session id from two agents is two different executions, one outermost commit emits one fact per task, and a rolled-back batch is discarded rather than leaked into the next commit
  - deletion follows the task tree: a foreign survivor is deleted with its parent's subtree, a share-backed survivor is tombstoned and re-parented under Root with its history/share/attachment intact, and a Root exit keeps a shared tombstone alive, re-parented under the new Root
  - the empty-task GC still re-parents a surviving child under Root instead of deleting it
  - deleteEmptyTasks age gating
  - hasInterruptedTurn detection
  - startup performs no data migration

- `test/daemon.test.ts`
  - subcommand recognition
  - `resolveArgs` config-path resolution
  - PID file round-trip / stale cleanup / corrupt handling
  - supervisor lifecycle: PID file write, SIGTERM exit, SIGHUP restart

### REST API layer

- `test/tasks.test.ts`
  - task CRUD (create / get / delete / list), with server-only id assignment; the Root resolves by its id, and unknown/legacy ids (including the old literal `root`) return 404
  - an in-flight restore is rendered idle (snapshot `runtime.busy` and `/status` `busyKind` are null) while `/clear` and delete still refuse with 409
  - task list is global (`?agent=` narrows); every list entry, task detail, snapshot, bootstrap/create/clear payload, and `task_created` broadcast carries `agentId`; only `/api/v1/config` reports `rootTaskId`, and responses and the SSE `connected` event do not repeat it
  - creating a child of a task carried by another configured agent targets that agent without rotating the parent; when the parent's agent is gone the child is created for `default_agent`
  - `POST /clear { agentId }` rescues a task onto another configured agent, leaves the `agent_rotation` record, and refuses an unconfigured / non-string `agentId`
  - a cwd must be absolute once HOME is expanded: relative create/rotation and a stored relative cwd are refused, while absolute stored cwd spellings are canonicalized through `resolveTaskCwd()`
  - REST and MCP callers cannot choose reserved task ids; bootstrap, clear, compact, and actual/synthetic task_created envelopes preserve Root identity
  - bootstrap materializes the Root as the workspace's first task (attach on a never-bound Root, materialize an exit's empty slot) instead of creating an unrelated task
  - config update (model, mode) and broadcast
  - source filter on task list
  - parent validation: an unknown parent is 400; a parent carried by another agent keeps its own binding
  - gzip compression for events endpoint
  - streaming buffer flush on events endpoint
  - auto-resume of non-live tasks
  - a created task is announced exactly once, by the creation itself: exactly one `task_created` for its id, carrying the request's `clientOpId` plus the title, agent, cwd, parent, and final config the response echoes
  - a `/clear` whose request body window saw a restore start is rejected by the final gate with 409, not by the early check; the test waits for the handler's body-read signal rather than a fixed sleep
  - `/compact` leaves its own rotation line (`kind: agent_rotation`, reason `compact`) before publishing the replacement execution
  - restoring an interrupted turn does not auto-continue it (recovery is user-driven)
  - input validation and bridge-not-ready errors

- `test/routes-config-option.test.ts`
  - config_set broadcasts the value resolved from the response options, not the request encoding

- `test/file-viewer-routes.test.ts`
  - Bearer-gated `info` / `list` and independently HMAC-signed `content`
  - absolute / `~` / `..` / symlink canonicalization, portable HOME display paths, relative/invalid rejection
  - bounded `opendir` scanning, directory order, `hidden=1` dot entries (omitted by default), special omission, and truncation
  - one-descriptor regular-file validation/sniff/stream flow for directories, FIFOs, and mutable paths
  - 1 MiB inline text preview; complete streamed attachment fallback for larger/unknown content
  - signed URL tamper/retarget rejection, no-store responses, and URL-safe Unicode/space paths

- `test/prompt.test.ts`
  - prompt acceptance and bridge forwarding
  - user-started turns do not arm a directed obligation
  - unsolicited Main-agent buffer flush before the next user turn
  - user_message storage and broadcast
  - last_active_at update and active-prompt tracking
  - busy-state conflict (409) for agent and bash
  - a prompt and a config write that arrive while a restore is parked wait for it (one shared restore) instead of answering 409 "Task is busy"
  - events endpoint: listing, thinking filter, after pagination
  - title generation trigger for untitled tasks
  - image support in prompts
  - input validation and bridge-not-ready errors
  - 400 boundary tightening across body-parsed routes (`prompt` with
    `attachments: false`/`0`/`""`/`null`, and `"null"`/`[]` JSON bodies across
    `prompt`/`title`/`bash`/`config`/`clear`/`compact`/`permissions`), with and
    without `X-Client-Op-Id`; instance reload has no body parser, while Task
    reload retains its real 400/409/413/503 routing and business precedence
  - raw `//` storage/broadcast with canonical `/command` Agent forwarding
  - undeclared Agent command rejection before prompt side effects

- `test/bash.test.ts`
  - bash command execution and event storage / broadcast
  - bash output streaming and completion
  - bash cancel (kill) and idempotent cancel
  - busy-state reporting during bash
  - conflict (409) for concurrent bash
  - non-zero exit code handling
  - input validation and unknown-task errors

- `test/permissions.test.ts`
  - pending permission listing and task scoping
  - permission approval / denial with event storage and broadcast
  - idempotent resolution for already-resolved permissions
  - input validation and bridge-not-ready errors

- `test/ops.test.ts`
  - cancel: active prompt, running bash, idempotent idle task
  - repeated bash cancel escalation (`SIGINT` → `SIGKILL`)
  - local bash cancellation still runs when the agent bridge is unavailable
  - status: idle / busy-agent / busy-bash
  - `GET /api/v1/config` includes the backend's canonical `rootTaskId` (narrowed to `{ rootTaskId, defaultAgentId, cancelTimeout, recentPathsLimit }`); `GET /api/v1/agents` serves the cold-safe agent directory (`api`/`admin`/`host` scopes); retired routes (`/api/v1/bridge/reload`, `/api/beta/clients/:id/visibility`, `/api/v1/messages/:id/ack`) return 404 for ordinary requests with a valid Bearer (no replayable prior op)
  - `test/permission-raw-input-egress.test.ts`: verifies `permission_request.rawInput` (including attachment-shaped URLs and snake_case keys) is preserved verbatim across DB, `GET /api/v1/tasks/:id/events`, and live SSE while display attachment URLs are still re-signed
  - bridge-not-ready error handling

- `test/sse.test.ts`
  - SSE client ID generation and tracking
  - the global SSE stream's `connected` event carries connection state without a task Root id
  - global SSE stream (broadcast from all tasks)
  - `POST /api/v1/clients/:clientId/visibility` (update, taskId, validation)
  - heartbeat delivery

- `test/messages-route-actions.test.ts`, `test/messages-schema.test.ts`
  - Inbox consume creates a live ACP-backed task and never reloads it
  - the consume carrier is an internal creation: it broadcasts no `task_created`
    (an announcement would install it before the answer that names it, making
    the follow-up switch skip its history)
  - creation never requests session-wide silence; the consumed Task is a normal
    execution from the first prompt
  - Inbox-created tasks reuse `/new` model/reasoning inheritance while resetting mode
  - message cwd inheritance and configured-default fallback
  - sequential idempotency and concurrent consume deduplication
  - ACP creation and local transaction failure preserve the pending message
  - existing-task message move is atomic at the SQLite boundary
  - ack / delete aliases and corresponding SSE broadcasts
  - authoritative pending-count broadcasts after create, dedup supersede, consume, and dismiss

- `test/inbox-consume-streaming.test.ts` (real ACP child, real bridge, real
  event handler)
  - after consuming an inbox message, the first prompt persists `thinking`,
    `tool_call`, `tool_call_update`, `assistant_message`, and the terminal
    `prompt_done`; consume still broadcasts no `task_created`

- `test/message-cleanup.test.ts`, `test/sse.test.ts`
  - TTL cleanup broadcasts the post-sweep pending count only when rows change
  - SSE handshakes initialize the count without fetching message bodies
  - global inbox-count events reach task-scoped SSE clients

- `test/task-navigation.test.ts`, `test/service-worker-click.test.ts`
  - Inbox notification consume reuses the current task as inheritance source
  - direct task targets take priority over unresolved message targets
  - task switches require successful busy snapshot hydration; provisional hash is written before detail fetch, then Root canonicalization waits for detail authority
  - hashless startup preserves user-input-first selection and canonical Root fallback
  - Root is addressed by its own `#<id>` deep link like every task, and stays active across a reconnect, including one whose config request fails
  - an SSE `task_deleted` for the current (old) Root follows its `replacedBy` to the new Root even when another task is more recently active (`test/events.test.ts`)
  - a server-named archived parent is resolved in the full topology, while the ordinary fallback still skips archived rows
  - foreign `root-*` ids are ordinary 404s and never aliases; fallback selection uses the current connection's scoped task array
  - explicit switches, `/new`, and competing notification consumes use ordered navigation ownership
  - a switch whose target cannot be opened (deleted, failed read) returns to the previous task instead of leaving an empty view
  - existing-window and cold-start service-worker routing
  - terminal startup intents are cleared; retryable intents survive refresh without in-page duplication

- `test/archive.test.ts`
  - archiving detaches a task and its whole subtree; the store default range is
    every live task, `archived=exclude` is the active tree, and
    `archived=only` returns archived trees
  - exactly one `system_message` is written on the detached task and it names
    the original parent path and id; children get no rows
  - a deeper task can be archived out of an archived tree; an archived top is a
    no-op; Root is refused
  - a Root exit leaves archived trees, their structure, and their history intact
  - empty-task GC detaches children inside an archived tree and still re-parents
    them under Root outside one
  - detach, transcript, and delivery marks roll back together when a delivery
    write fails; a retry then commits all of them
  - queued work between the archived subtree and anything outside it is marked
    interrupted, and tree-internal work is untouched

- `test/archive-routes.test.ts`
  - `POST /api/v1/tasks/:id/archive` archives, broadcasts one system message,
    reports and cuts a pending account edge, reports an archived top as a no-op,
    refuses Root, and 404s an unknown task
  - queued deliveries across the cut edge fail with `archived_edge_cut`; a
    tree-internal delivery stays queued
  - the task list filter returns the active tree by default or with
    `archived=false`, archived trees only with `archived=true`, rejects every
    other value, and marks archived rows
  - `POST /api/v1/tasks/:id/unarchive` restores an archived top to its recorded
    parent with a `task_unarchive` message and the whole subtree; Root/deeper
    tasks are 400, unknown 404, and the three conflicts are 409
    (`no_original_parent`, `original_parent_unavailable`, `title_conflict`)
  - a rename collision inside an archived tree returns 400, a concurrent
    out-of-scope send returns 400, a lineage invariant failure stays 500, and a
    store failure returns a diagnosable 500

- `test/task-manager.test.ts` (archive edge)
  - cutting the former-parent edge keeps the task own child edge; a later
    `task_update` records against the current (null) parent and does not
    deliver an account to the parent the task left
  - a queued delivery across the cut edge is not drained
  - a handed-over delivery stays `delivered` across archive

- `test/tasks.test.ts`
  - default task detail and snapshot do not warm or write config; `warm=1` retains the
    existing background restore and canonicalization behavior
  - default `/events` leaves buffers and event `seq` untouched; `flush=1`
    retains the existing persistence and streaming response

### Frontend state and UI event flow

- `test/inbox-indicator.test.ts`, `test/state.test.ts`, `test/events.test.ts`
  - header renders `>_ (N)`, caps at `9+`, and hides zero
  - the full accessible logo button opens the `/inbox` picker
  - count events update the indicator without adding inbox lifecycle rows to the conversation

- `test/agent-slash-frontend.test.ts`
  - `//` command discovery, filtering, Tab, Click, and input-hint rendering
  - busy-state gating and unavailable-command feedback
  - snapshot/SSE revision ordering, server-restart epoch recovery, and stale-command optimistic rollback
  - `/` root and `/help` discoverability for Agent commands

- `test/state.test.ts`
  - DOM wiring
  - config helpers
  - busy-state button / prompt UI
  - mode-class updates
  - new-task request payloads (with custom cwd)
  - reset-task cleanup (messages, input, title, metadata)
  - global task cancel payloads, including forced cancel when frontend busy state is stale
  - exact canonical Root hash removal; `#root` and stale ordinary `root-*` hashes resolve through the task list; Root identity survives per-task resets and is cleared/re-authorized across connections

- `test/input.test.ts`
  - normal prompt send flow
  - optimistic sends seal prior assistant/thinking streams before the user bubble
  - own-echo guard is released when the prompt request fails
  - `!` bash routing
  - image upload send flow
  - global `Ctrl+C` cancel (smart: skips when text selected)
  - `Ctrl+U` upload
  - `Ctrl+M` mode cycle
  - slash command bypass while busy
  - send-button label switching (↵ vs ^C) while busy
  - not-connected and not-ready warnings; pressing Enter while disconnected
    keeps the draft intact and sends nothing

- `test/input-disabled-writes.test.ts` (counts every write to `dom.input.disabled`)
  - busy flapping, `updateModeUI()`, `config_option_update`, and
    `task_runtime_warmed` repaints never write the input
  - entering preview disables exactly once, leaving it enables exactly once,
    and a repaint inside preview writes nothing
  - `resetTaskUI()` and `task_created` restore a preview-disabled input to
    typeable

- `test/input-focus-recovery.test.ts`
  - fully closed stale iOS keyboard focus unlocks after a short textarea tap
  - half-open keyplane unlocks after a same-position status-bar double tap
  - status-bar child content participates in the recovery gesture
  - healthy textarea double-tap selection, long press, movement, cancellation,
    slow taps, and distant taps do not trigger recovery
  - a keyboard that reopens between pointerdown and pointerup is not blurred

- `test/events.test.ts`
  - task creation / busy-state restoration
  - an agent-issued `task_cancel` is produced as one `system_message` row per
    side of the edge, both `kind: "task_cancel"` with `role` and the machine
    fields in `data`, worded from that side (`@source cancelled @target` /
    `Cancelled by @source`). Both rows are broadcast, so the cancel page and the
    cancelled page each render exactly one line, live and from replay
  - a replayed collaboration row anchors **both** of its references from the
    stored ids, on every projection: the source reference at the front and the
    target reference at the end of `@source sent @target`, on the source and
    target copies alike
  - live events queued during a replay are dropped when the connection
    generation changes before the drain, and a disconnect discards the armed
    replay gate, its queue, and any history read still in flight
  - an older-page load caught by that disconnect is released (its flag and the
    loading indicator cleared) and the sentinel observer is re-armed, so an
    intersecting sentinel issues a fresh page read without a task switch
  - user / assistant / thinking rendering
  - unsolicited Main-agent text and tool calls render while the foreground turn
    stays idle without reopening busy state
  - unsolicited live assistant → thought → assistant ordering after prompt
    completion matches database replay
  - tool-call render and completion state
  - sequence-aware bounded orphan tool-update recovery when live rendering or
    newest-first history pagination sees an update before its DOM host
  - generic bounded/escaped rawOutput inspector with replacement semantics,
    stable output-before-raw ordering across patches, and no persistence
  - task_complete summary rendering (visible, not collapsed) with ✔ icon
  - plan transcript render (collapsed by default), pinned input panel updates,
    status colors/icons, panel show/hide, snapshot/state-patch restoration, and
    cross-turn retention
  - permission request / response / resolution handling
  - bash command / output / completion handling
  - prompt completion rules
  - historical prompt replay cannot override authoritative runtime busy state
  - cancelled-turn cleanup for tool calls and permissions
  - late permission suppression after prompt_done; late tool calls render without
    taking foreground pending/busy ownership
  - cancel acknowledgement timeout transitions to unconfirmed while busy
  - config update application
  - task deletion and title update handling
  - cross-task event filtering
  - Agent command update revision ordering
  - history replay for all major stored event types (incl. task_complete with
    visible summary)
  - active reconnect restores pending tool ownership for terminal cleanup;
    older-history pagination never takes foreground ownership
  - paginated loadHistory (limit param, hasMoreHistory)
  - loadOlderEvents prepend and sentinel removal
  - loadNewEvents incremental sync and orphan cleanup
  - replay queue: dedup on reconnect for user_message (by client operation), tool_call, permission_request, thought_chunk, message_chunk
  - terminal reconciliation waits for an optimistic user echo, restores
    DB-only assistant output, and does not duplicate either the user row or a
    volatile assistant tail already represented by persisted fragments
  - retryUnconfirmedPermissions after reconnect

- `test/mcp-task-host.test.ts`, `test/mcp.test.ts`, `test/mcp-doc-coverage.test.ts`
  - flat task_query index includes thinking rows, range normalization, and bounded Unicode projections
  - an `agent_image` row and a stored tool-image descriptor both project as
    `[image]` instead of an empty or status-only row; a row that still holds an
    inline block is `unknown` and echoes no payload
  - fixed-string search returns a visible matching window and real JSON field path
  - task_read returns batched decoded event data, including large single rows
  - self/parent/child authorization with sibling rejection, tombstone/nonexistent target convergence, unknown sequence rejection
  - omitting the target reads the current Task's own history
  - explicit response_too_large errors report required_bytes without partial rows
  - a successful `task_cancel` writes one `system_message` row per side (each
    with its own `taskId`, `role`, and wording; machine fields in `data`) and
    broadcasts both frames
  - `task_create` announces its child through the same creation broadcast as
    every other initiator, and the envelope carries the id and the title a
    client judges a `Created task @x` reference from
  - MCP registration and documentation expose task_read as the sole raw-history tool

- `test/commands.test.ts`, `test/slash-menu.test.ts`
  - `/archive restore <query>` restores a unique archived title and reports the
    restored parent; multiple matches restore nothing and report the ambiguity
  - `/new`, `/switch`, `/exit`, `/cancel`, `/rename`
  - `/new` (typed and picker-selected) posts a child create whose parent and
    inheritance source are the launching task, keeping the id as its title
  - `/new <cwd>` checks the launching task by id: a task outside the active list
    is not mistaken for deleted, while a 404 still reports it gone
  - typed and menu-clicked `/cancel` remain authoritative escape hatches when frontend busy state is stale
  - `/model`, `/mode`, `/think` query / fuzzy match / ambiguity handling
  - help output and shortcut listing
  - version display in `?` / help command

- `test/connection.test.ts` and `test/connection-liveness.test.ts`
  - hash-based task resume
  - last-task auto-resume with the Root fallback, identified by the task list's `isRoot` flag rather than by the id's value
  - new-task creation when no previous task exists
  - reconnect behavior without duplicate history replay
  - one connection epoch, bumped on connect and on disconnect: a config response that arrives after the stream dropped (before any reconnect) installs nothing
  - incremental sync on reconnect when task matches
  - visibility-change sync (hidden→visible)
  - SharedWorker resume liveness with current-id acknowledgements, stale
    reply rejection, deadline cancellation, unconditional timeout reload, and
    transparent in-tab fallback
  - task-switch abort on generation change
  - no-op sync when no new events

### Supporting frontend / backend modules

- `test/root-identity-structure.test.ts`
  - no runtime code under `src/` or `public/js/` compares a task id with the literal `root`
  - no SQL under `src/` matches a task row by the literal `root`

- `test/routes-images-signed.test.ts`
  - signed upload and image retrieval
  - owner Root event history refreshes an expired attachment URL against the current derived task path

- `test/routes.test.ts`
  - static file / API route basics
  - task list flags exactly the store's Root with `isRoot`
  - events endpoint: limit/before pagination, backward-compat without limit
  - attachment upload (`POST /api/v1/tasks/:sid/attachments`): valid PNG, file (non-image) accepted, size limit enforcement, invalid task, JPEG normalization, UTF-8 filename round-trip (busboy `defParamCharset: utf8`), Content-Disposition emitted on download
  - push API routes (`/api/beta/push/*`): VAPID key, subscribe, unsubscribe, validation, no-push-service fallback

- `test/render.test.ts`
  - HTML escaping
  - local time formatting
  - patch diff rendering (patch string, old_str/new_str, new file full content)
  - message and system message rendering
  - assistant / thinking finish helpers
  - waiting indicator lifecycle
  - detail panel click-through (no collapse on content click)
  - scroll-to-bottom follow / manual / forced modes
  - bash block creation and running state

- `test/attachments.test.ts`
  - attach preview: image thumbnail vs file chip rendering, × overlay removal
  - undecodable image preview — HEIC on desktop Chrome/Firefox, which has no
    decoder — degrades to the same file chip on the browser's `error` event or
    a zero-size `load`; a decodable image keeps its `<img>` thumbnail
  - file picker and paste handling for both image and non-image files
  - send-time upload + AbortController cancel; file chip swap to anchor on success

- `test/event-interpreter.test.ts`
  - zero-DOM tool-call extraction: exact multiline `rawInput.code`, independent
    of title/kind and command/path detail, safe rejection of non-string or empty
    code, and unchanged command-before-path precedence
  - a text array under `content` contributes no text: it is not a protocol shape
    (ingest drops it too), so extraction and persistence agree

- `test/render-event.test.ts`
  - shared app/share tool-call source disclosure: initially collapsed, exact
    multiline text on initial and update-only paths, one reused node with open
    state preserved, source retained across content/status/omitted-code updates,
    stable diff → source → output → raw ordering even with late inputs, and
    hostile source rendered literally without injected elements
  - native `<details>` keyboard toggling is unverified (no browser E2E coverage)
  - chat bubble attachment DOM shape: `<img class=user-image>` for a decodable
    image, `<a class=user-file download>` link, `[kind: name]` marker only when
    `path` is missing, thumbnail max-size variables, no upscaling
  - undecodable image (HEIC on desktop Chrome/Firefox, but not on iOS/macOS
    Safari) is replaced **in place** by the same file link on `error` or a
    zero-size `load`; a decodable image gets no link

- `test/attachments-mime.test.ts`, `test/attachment-dispatch.test.ts`
  - sniffed MIME detection (PDF/PNG/ZIP/HEIC magic bytes, UTF-8 text vs binary) and mime → disk extension mapping, including heic/heif/avif/bmp/tiff
  - the display (`INLINE_MIMES`) and upstream (`UPSTREAM_IMAGE_MIMES`) image mime sets hold the same members; a deliberate divergence must update that assertion
  - dispatcher wire format driven by the server-side row, not the client ref: upstream-accepted image mimes inline as base64 image blocks; heic and other unsupported image containers degrade to a hint plus `resource_link`; non-images emit `resource_link` alone
  - fallback text block on row miss, cross-task ref, anchor breach, and disk failure; client-supplied uri/data/path rejection

- `test/api-module.test.ts`
  - frontend API client: all REST endpoints (tasks, prompt, cancel, permissions, bash, files, config, visibility, status)
  - error handling (ApiError, non-JSON responses)

- `test/file-browser.test.ts`, `test/view-command.test.ts`, `test/file-viewer-frontend.test.ts`
  - cwd-relative, absolute, portable Windows/HOME, root, trailing-slash, and local-filter path semantics
  - the picker's cwd fold (same rule as the server): `/view`/`+` list, check, and fill the folded directory, so a `..` before a symlink cannot show one directory and create in another
  - dot-filter reveal: `hidden=1` is requested and cache-partitioned only while the typed segment starts with `.`, hidden rows match by prefix, and visible names containing a dot never answer a `.` filter
  - Enter dispatch: directory drill-down vs direct file open/download
  - existing Markdown pipeline reuse, safe highlighted code/text + batched line numbers, image, attachment fallback, and close lifecycle

- `test/slash-menu.test.ts`
  - Tab fills input without executing (top-level, notify submenu, config submenu)
  - the `@` picker offers a message only to the parent or a direct child: a sibling row is navigation only, and the hint after `@<target> ` says `navigation only` for a sibling and `type message to send` for the parent
  - query-dependent `fetchKey` partitioning, monotonic stale/ABA suppression, and separate display/fill values
  - `/view` cwd listing, local filtering, `~`-preserving Tab completion, folder Tab continuation, and one-level drill-down
  - click on submenu item executes the command

- `test/push-frontend.test.ts`
  - `/notify` command: current state, on/off toggling, permission handling
  - visibility reporting on document visibility change

- `test/push-service.test.ts`
  - push_subscriptions store: save, upsert, remove, migration
  - VAPID key generation, loading, and permissions
  - notification formatting (permission_request, prompt_done, bash_done, fallback title)
  - visibility tracking: client registration, per-subscription, global task suppression
  - maybeNotify event-type filtering
  - sendToAll: consecutive failure cleanup, 410 Gone removal, task-based suppression

- `test/doc-coverage.test.ts`
  - staleness guard: asserts all endpoints in `src/http/` and `src/share/routes.ts` are documented in `docs/api.md`

- `test/openapi-coverage.test.ts`
  - bidirectional route coverage between `contracts/openapi.json` and all HTTP route modules (`src/http/*`, `src/share/routes.ts`), fail-closed diff proof for missing/stale routes, and `$ref` resolution across `contracts/openapi.json` and `contracts/schemas/*.json`

- `test/contracts-codegen.test.ts`
  - deterministic codegen drift, missing-file, and orphan-file detection (`checkGeneratedContracts`), fail-closed rejection of unsupported JSON Schema constructs, and JSON Schema ↔ generated Zod acceptance/rejection parity

- `test/eslint-boundaries.test.ts`
  - architecture dependency boundary matrix including `contracts/` single-entrypoint (`src/contracts/index.ts`), platform neutrality, and `shared/sync` isolation

- `test/config.test.ts`
  - multi-agent TOML parsing, `default_agent` membership, lenient root/nested tables, strict agent-entry keys
  - rejects empty `agents`, empty `cmd`, invalid ids, and unknown `default_agent` (before any startup side effect)
- `test/server-bootstrap.test.ts`
  - a missing default-agent binary still starts the service: nothing probes PATH at boot, so the failure is the first use's 503 rather than a startup warning

- `test/e2e-watchdog.test.ts` (injected clock, schedule, and stat)
  - without `E2E_RUN_DIR` (unset or empty) no timer is scheduled and no file is
    read
  - a moving heartbeat never triggers shutdown
  - a stale heartbeat triggers shutdown exactly once, cancels the timer, and
    never calls the hook twice
  - a heartbeat that never appears counts as stale after the threshold

- `test/types.test.ts`
  - errorMessage helper (Error, string, object, null)

- `test/atomic-write.test.ts`
  - sync + async API: file appears with full content after write
  - polling-reader race regression: 200 sequential atomic writes never expose an empty / partial file to a concurrent `setImmediate` polling reader
  - mode preservation; tmp file cleanup on rename failure

### Share links

- `test/tokens.test.ts`
  - share token: 24-char base64url shape (144 bits), url-safe alphabet, uniqueness over 1000 draws
  - API token shape, alphabet, and uniqueness

- `test/share-store.test.ts`
  - DDL + state machine: preview (`shared_at IS NULL`) → activated (`shared_at` set)
  - `revoked_at` column migration (drop on existing DBs)
  - revoke is hard delete; preview-GC sweep deletes only stale unactivated rows
  - `reapTombstoneIfOrphaned`: no-op while an active share remains, no-op on a
    live task, cascades attachment rows, and repeating it after a successful
    reap is a no-op
  - reaping the last share of a soft-deleted recipient fails its queued
    deliveries and publishes the sender mark after the writes land

- `test/share-sanitize.test.ts` / `test/share-sanitize-secrets.test.ts`
  - secret detection → hard-reject with `event_id` + `rule`
  - path / hostname soft-redact placeholders
  - markdown raw-HTML disabled; URL allowlist applied

- `test/share-routes-preview.test.ts` / `test/share-routes-publish-viewer.test.ts`
  - preview create / read / staleness flag
  - publish freezes snapshot; viewer JSON strips `task_id`
  - publish works for a live task with no execution binding (the gate is the
    task row, not `hasBinding`)
  - 410 when share row is missing or `enabled=false`
  - viewer attachment proxy: serves correct `Content-Type` from `attachments.mime` and emits RFC 5987 `Content-Disposition` with original filename for non-image attachments (regression: iOS Safari `.bin` suffix)

- `test/share-routes-revoke-list-patch.test.ts`
  - DELETE is idempotent; PATCH updates `owner_label` / `display_name`
  - owner share writes authorize on the share row + task existence, never the
    execution binding: revoking the last share of a tombstoned (soft-deleted)
    task reaps the tombstone (row, events, attachment rows, `tasks/<id>` on
    disk), and a tombstoned task's share can still be relabeled
  - a hard-deleted or unknown task still 404s (the wider gate resurrects
    nothing); another task's token still 404s against a tombstone
  - GET `/api/v1/shares` returns owner's live shares

- `test/share-routes-skeleton.test.ts`
  - 410-by-default when `[share] enabled=false`

- `test/share-cleanup.test.ts`
  - 24h preview-GC sweep removes rows with `shared_at IS NULL AND created_at < now-24h`
  - activated rows are never swept

- `test/share-smoke.test.ts`
  - end-to-end: create preview → publish → public fetch → revoke → 410

- `test/share-xss-grep.test.ts`
  - CI gate: viewer source must not contain `innerHTML` / `eval` / inline event handlers

- `test/share-viewer-attachment-rewriter.test.ts`
  - viewer rewrites `/api/v1/tasks/<id>/attachments/<file>` → `/s/<token>/attachments/<file>`
  - rewriter accepts a query-string tail (signed attachment URLs from owner side)

- `test/build-split.test.ts`
  - chunk prune is reachability-aware AND transitive — chunks reachable
    only via chunk → chunk dynamic imports (e.g. hljs lazy load) survive
    a rebuild that retains the previous app bundle

## Playwright E2E Scenarios

### Basic task and messaging flow

- `task-bootstrap.spec.ts`
  - app boots into the canonical Root task and is ready for input

- `bootstrap-concurrency.spec.ts`
  - concurrent clients on the root path converge on this backend's derived
    Root id without posting a new task

- `task-send-message.spec.ts`
  - normal prompt / assistant reply round-trip

- `final-answer-fold.spec.ts`
  - sub-agent results fold while their assistant echo is still streaming for
    both chunk-before-wrapper and wrapper-before-chunk ordering
  - animation-frame observation catches any normal-flow text leak before folding
  - parent narration after the verified result boundary remains in the normal flow
  - an exact echo after nested tool calls still folds with no continuation
  - share viewer coalesces consecutive persisted assistant fragments into one fold

- `task-reload-history.spec.ts`
  - reload restores the same task and replays chat history

### Bash lifecycle

- `bash-command.spec.ts`
  - `!<command>` runs and streams output

- `bash-cancel.spec.ts`
  - running bash command can be cancelled from the UI

- `bash-truncation-reload.spec.ts`
  - oversized bash output is truncated in storage and reloaded correctly

### Permission lifecycle

- `permission-flow.spec.ts`
  - manual approval completes a permission-gated turn

- `permission-deny.spec.ts`
  - deny path is rendered and completes correctly

- `permission-cancel.spec.ts`
  - cancel interrupts a pending permission turn

- `permission-reload-pending.spec.ts`
  - unresolved permission remains actionable after reload

- `permission-resolved-reload.spec.ts`
  - resolved permission reloads as collapsed history without buttons

### Cancel / busy-state regressions

- `cancel-flow.spec.ts`
  - normal in-flight prompt cancellation
  - retrying cancel until the agent acknowledges it

- `cancel-after-tool-call.spec.ts`
  - cancellation after a tool call has already started

### Task isolation and cleanup

- `new-task-isolation.spec.ts`
  - creating a new task in one tab does not switch the other tab

- `cross-task-isolation.spec.ts`
  - events from one task do not leak into another

- `task-switch-isolation.spec.ts`
  - switching tasks reloads the right history without message mixing

- `message-notification-cold-start.spec.ts`
  - cold Inbox notification consumes after startup, switches to the new task, cleans the URL, and inherits model configuration

- `inbox-indicator.spec.ts`
  - pending messages update the header count through SSE without adding conversation rows
  - the logo button opens the live Inbox picker and dismissing the message hides the count

- `inbox-consume-streaming.spec.ts`
  - consuming an inbox message and then prompting shows the tool call and
    assistant reply live, and the same activity plus `prompt_done` is in the
    stored history a later read sees

- `task-delete-broadcast.spec.ts`
  - deleting the current task disables peer clients correctly
  - other tabs auto-switch away from the deleted task to a remaining one

- `task-delete-command.spec.ts`
  - `/exit` deletes current task and switches to previous
  - a `Created task @x` reference is unmarked while `x` exists, struck after
    `/exit` deletes it, and still struck after a reload (the mark is re-derived,
    not stored); the row itself is never marked
  - a renamed reference strikes the old name and appends the current one, then
    drops the appended name when the renamed task exits; both states survive a
    reload
  - a collaboration row exposes both references; exiting the target strikes only
    its reference and leaves the source reference unmarked, before and after a
    reload

- REST delete (`test/tasks.test.ts`, `test/store.test.ts`)
  - deleting a task cascades to every descendant regardless of owner, retires each affected
    ACP execution through that agent's adapter, and broadcasts one `task_deleted` per removed task
  - a share-backed survivor is tombstoned and re-parented under Root; the empty-task GC keeps a surviving child under Root
  - `getTaskPath` strips the Root anchor; other ids render as path segments
  - creating a task under an unknown parent is rejected with `400`
  - generic deletion rejects the Root; deleting it through the task endpoint exits Root: the whole tree is deleted, the answer and the old Root's `task_deleted` name the new Root as `replacedBy`, the new Root is broadcast as `task_created` and is live before the answer, and no `task_reset` exists
  - `/exit` on Root lands on the Root named by `replacedBy`, even when another task is more recently active (`test/commands.test.ts`)

- `task-clear-command.spec.ts`
  - `/clear` keeps the stable WebAgent task id, history, and cwd; only the
    ACP execution rotates and the task stays available through the API

- `/compact`
  - compact summary is visible as an assistant message, but is deferred until
    the next real user prompt; the new ACP execution stays idle meanwhile
  - the real prompt stores only the user's original text and consumes the
    one-shot handoff

### Resume / reconnect / restart recovery

- `auto-resume-last-task.spec.ts`
  - hashless startup opens the newest task with user input first, then falls back to the Root; existing tasks stay reachable through their stable hash

- `sse-reconnect-recovery.spec.ts`
  - SSE reconnect restores the active task without duplicate replay

- `server-restart-recovery.spec.ts`
  - full server restart restores task context and history through a load-only agent
  - a resume-only agent (advertises `session.resume`, not `loadSession`) is
    restored through `session/resume` with no `session/load`; the transcript is
    rebuilt from local history and the task stays usable afterwards

- `expired-task-recovery.spec.ts`
  - expired hash task falls back to a new task with a warning

### Attachment handling

- `image-upload-reload.spec.ts`
  - uploaded images are sent and restored after reload
  - undecodable images fall back to a file link instead of a broken image

- `image-lightbox.spec.ts`
  - clicking an image after its signed attachment URL arrives opens the
    lightbox overlay with that URL
  - backdrop click and Escape close the lightbox
  - mouse wheel zooms the lightbox image

- `agent-image.spec.ts`
  - an image the agent returns renders as `img.agent-image` with a **signed attachment URL** (never base64), between the text blocks around it, and opens the same lightbox
  - a reload replays it from the stored `agent_image` record: same three-element order, same URL form, and the row carries no bytes; following the signed URL returns the exact PNG

- `tool-result-images.spec.ts`
  - an image block in a tool result renders as a `.tc-images img.tc-image` thumbnail with a **signed attachment URL** (never base64) next to the tool output, and opens the same lightbox; the stored row carries the descriptor
  - a reload replays the thumbnail from the stored row
  - at 390px, a 1600×900 source stays inside the card and the **real scroll container** (`#messages.scrollWidth <= #messages.clientWidth`, not the document element) does not overflow; the box keeps its aspect ratio
  - at a desktop viewport, the same source renders **wider than 600px** (the old fixed 360px ceiling fails this) while staying inside the card's content box and keeping 16:9
  - a 200×100 source is not upscaled past its own pixels

- `tool-result-images-path.spec.ts`
  - a tool result that only names a generated image file (the temporary path adapter) renders the same thumbnail, keeps its text result, and stores the appended descriptor

- `file-attachment-download.spec.ts`
  - non-image attachment renders as a clickable file chip in the user message
  - download from owner side preserves original filename (no `.bin` suffix)

### Slash menu and picker UX

- `slash-menu-escape.spec.ts`
  - Escape dismisses the slash menu

- `slash-menu-switch.spec.ts`
  - slash-menu task switch works from keyboard navigation
  - a second `/switch` open paints the previously fetched list while its task
    read is held, and the row that read carries but the cache did not appears
    once it is released
  - a cache-painted `/switch` row switches while the list read is still held
  - clicking a cached `/switch` row whose task was deleted since the cached read
    returns to the current task, restores its transcript, and shows
    `err: Failed to switch task` there

- `slash-menu-at-picker.spec.ts`
  - a second `@` open paints the previously fetched list while its task read is
    held, and the sibling the held read carries but the cache did not appears
    once it is released (the test awaits the intercepted request before
    asserting how many reads this open issued)

- `slash-menu-archive.spec.ts`
  - `/archive` with no argument detaches the current task, announces the
    persisted system message, and keeps the task current
  - archived tasks leave `/switch`; Root refuses `/archive`; the `/archive`
    menu lists archived tops and its Enter path reopens one, which stays
    runnable
  - `@child` still resolves inside the archived tree, and `+` can create a
    child there (existence is checked by id, not by the active list)
  - a second client **viewing Root** no longer offers the archived row when
    its `/switch` menu is opened after the archive event
  - `/archive restore <title>` re-attaches the top under Root and it reappears
    in `/switch`

- `slash-menu-new-picker.spec.ts`
  - `/new` creates an unnamed child in the current cwd or an explicit cwd, and
    attaches it under the launching task (`/exit` returns there)
  - the `/new` picker leads with the `create task` action row, then the current
    cwd — marked `*` on that row itself — and only then other recent
    directories (a second recent directory makes the order real, not vacuous)
  - a second `/new` open paints the last recent paths (the cwd row and a
    cached recent included) while its recent-paths read is held, and the path
    that read carries appears once it is released
  - `/new <relative>` resolves against the current task cwd on both Enter and
    the picker action row, and the preview names the resolved directory
  - `+<title>` creates a titled child without switching; `@<title> <body>` then
    delivers the first instruction from the same task
  - `+` takes the cwd verbatim after the title (spaces, relative path, `~`) and
    refuses a missing directory or a `/`, `.`, or `..` title
  - bare `+` (and a whitespace-only title) shows the `create task · type a
    title` hint and Enter reports the missing title
  - the `+` picker leads with the action preview (`create '<title>'`, with an
    `at '<cwd>'` clause only when a cwd is given) and lists cwd candidates only
    after the separating space

- `model-picker.spec.ts`
  - `/model` picker changes a flat model choice without changing its label or canonical status-bar tooltip

- `grouped-model-picker.spec.ts`
  - grouped choices flatten in order with group-qualified labels and preserve leaf metadata
  - a grouped model write sends its encoded wire value but returns, persists, and broadcasts the canonical identity
  - the status bar shows only the model-id portion and keeps the full identity in its tooltip

- `slash-menu-think-picker.spec.ts`
  - `/think` picker changes reasoning effort

- `file-viewer.spec.ts`
  - mobile `/view` taps through one folder level and opens Markdown full-screen
  - text over 1 MiB downloads directly and completely without opening the viewer
  - desktop `/view` opens a 55%-up-to-800px right split and close restores chat width

### Mode / config persistence / inheritance / sync

- `mode-cycle-shortcut.spec.ts`
  - `Ctrl+M` cycles Agent → Plan → Autopilot

- `new-task-mode-reset.spec.ts`
  - new tasks do not inherit autopilot mode

- `plan-reload-persistence.spec.ts`
  - plan mode survives reload

- `plan-panel.spec.ts`
  - live ACP plans stay pinned above the input while transcript plans remain
    collapsed
  - active pinned plan recovery after page reload
  - panel collapse state and `/plan hide` / `/plan show`
  - pinned plan survives prompt cancellation until explicitly hidden

- `autopilot-permission.spec.ts`
  - autopilot auto-approves permissions

- `autopilot-multi-permission.spec.ts`
  - autopilot auto-approves multiple permissions in one turn

- `autopilot-reload-persistence.spec.ts`
  - autopilot behavior still works after reload

- `model-reload-persistence.spec.ts`
  - selected model survives reload

- `new-task-model-inherit.spec.ts`
  - new tasks inherit selected model

- `think-reload-persistence.spec.ts`
  - selected reasoning effort survives reload

- `new-task-think-inherit.spec.ts`
  - new tasks inherit selected reasoning effort

- `config-write-failure.spec.ts` (the `PUT` is refused at the network boundary)
  - the `/model` picker reports `err: …` and never prints `Model → …`; the
    status bar returns to the stored model
  - the typed `/model <option>` path has the same contract
  - a `Ctrl+M` mode switch reports the failure and leaves the mode indicator
    rolled back

### E2E harness determinism

- `test/e2e/run-suite.ts` — `npm run test:e2e` wrapper
  - preflight refuses to start on an occupied port
  - frontend build is serialized across runs sharing this worktree
  - signals are forwarded to the Playwright process group (SIGTERM, then
    SIGKILL after 3s)
  - teardown asserts no listener on the run's port, no process carrying the run
    directory, and no orphaned agent; a leftover fails the run

- `test/e2e/determinism-check.ts heartbeat` — SIGKILL the runner mid-turn
  - the server and its agent exit through the stale-heartbeat watchdog and the
    port becomes free (measured against the 5s stale + 2s check bound)

- `test/e2e/determinism-check.ts concurrent` — two suites at once in one
  worktree
  - both finish green with distinct run directories and ports, and each one's
    teardown is clean

- `test/e2e/global-setup.ts`
  - one actionable error when the suite server is not serving this run's data
    directory

- `test/e2e/spawn-server.ts`
  - `writeSpecConfig` builds a one-agent config by default; a spec may pass
    `template` to read a checked-in template instead (port and `data_dir` still
    substituted), which is how `config.single-agent.toml` gives the
    zero-visual-change assertions a genuinely single-agent deployment

### Agent coordinates and labels

- `agent-coordinate.spec.ts` (suite server, real submissions)
  - `+`, `/new`, and `/clear` each deliver a cwd containing consecutive spaces,
    TAB, a full-width space, or a literal backslash byte for byte (request body
    and stored task both checked)
  - an unconfigured `notes:2026` / `copliot:repo` is a path, with no `agentId`
    on the wire, when the directory exists; a missing one fails as a directory
    error and never as an unconfigured agent
  - `mock2:` on `/new` stays in the task directory (and the request states it),
    on `/clear` it keeps the same directory and states it too, and an explicit
    cwd on create lands there; all three entries agree on the semantic
    `(agent, cwd)` projection
  - a child created for `mock2` is bound to it at creation and carries no
    rotation record, while the parent keeps its own binding

- `agent-labels.spec.ts`
  - single-agent template (`test/e2e/config.single-agent.toml`): the cwd field
    has no `<agent>:` prefix and the whole status bar equals a golden built from
    the fixture model and the API's cwd display (not from the renderer); a
    same-agent child changes nothing
  - a task that inherits its agent shows no coordinate; a static deviation
    (mock3 under mock) states `mock3:` with both ids in the title
  - another client rotating the parent onto another agent makes the child state
    its coordinate without this client navigating; a task without a confirmed
    parent binding compares against the default and says so in the title
  - a task that does not deviate keeps its plain path while another task on a
    second agent exists; only the deviating task shows a prefix; deleting it
    returns to a prefix-free field
  - the same database restarted without that agent still states the task's
    confirmed binding, proving the field follows task facts rather than the
    configuration
  - activating a task whose parent runs on another agent costs no request:
    no `GET /tasks/<parentId>` and no list read beyond the connection's own,
    whether the activation came from the task detail or from the create
    broadcast, and the coordinate is already correct (the payload carries
    `parentId` + `parentAgentId`). A fresh connection takes two list reads in
    this flow — the startup read and the post-handshake read — and the test
    pins that count so an activation cannot silently add a third
  - `/switch` rows state an agent only for rows whose agent differs from the
    current task's; a menu reopened after a switch uses the new baseline, and
    an already-open menu re-renders when the current binding changes
  - a cross-agent `/clear` repaints the new agent's own model and coordinate,
    and the detail read agrees; clearing back removes the coordinate

- `agent-hint.spec.ts` (private servers; real menus, real submissions)
  - no menu shows an agent row for any input (`+` empty/prefix/`./`/closed
    token/settled coordinate, `/new`, `/clear`); the submit row leads, the
    current cwd is the only `*`, and the hint is the last row
  - the hint's example, typed exactly as shown, submits through the real chain
    and the request + stored task bind that agent
  - a typed coordinate keeps its prefix through suffix completion: picking the
    current-cwd path row on `/new mock2:` creates for mock2, and a decorated
    `/clear mock:~/` row sends `agentId` with the directory
  - single-agent template (`config.single-agent.toml`): the three menus carry
    no hint, and `+` is exactly its action row plus the current cwd (API golden)
  - the directory on `/config` is `[{ id }]` only; an agent whose launch command
    is missing from PATH is listed like any other, the menu makes no availability
    claim, and naming it produces the real failure with its own `agentId`
  - menus are asserted only after their settled (non-loading) rows, so a
    negative assertion cannot pass on a placeholder or an older generation
  - at 390px the agent and host hints fit on separate lines, including the
    `<agent>@host:` example; if they outgrow the menu, it scrolls horizontally
    without wrapping either line or shortening the selected row's highlight

- `agent-rescue.spec.ts` (private server, an agent whose command exists in PATH
  but whose process exits immediately)
  - `/clear dead:` and `+nope dead:<dir>` report the real 503 reason and append
    one copyable `/clear mock:<raw cwd>` line (spaces preserved), never a button
  - the failure is a real start failure (the command exists on PATH, the process
    exits), not a faked flag
  - an unconfigured agent through the API is a 400 "not configured"

### Multi-agent runtime

- `agent-scope-reload.spec.ts` (private server, two configured agents)
  - two tasks carried by two different agents; reloading the agent of the task
    a client is *not* watching leaves it connected and idle, adds no reload
    transcript line, keeps the watched task's id and history, and its next
    prompt still round-trips
  - reverse control: reloading the watched task's own agent *does* show the
    busy phase (a `^C` flash caught by a DOM observer, not a poll), while
    `connected` emits no success message. A real browser slash-command
    initiator emits exactly one HTTP-driven success. Unit coverage proves a
    resolved/rejected HTTP request still emits once when the UI resets or a
    disconnect happens before completion, and proves `connected` only clears
    busy.
  - the reloaded task is usable afterwards, with its history intact

- `multi-agent-task.spec.ts` (suite server, two configured agents)
  - `GET /config` and bootstrap name both agents as ids only, with the default
    agent
  - a task created with `agentId: mock2` reports mock2's own defaults (never the
    first option of its lists) and carries no rotation record
  - clearing onto the other agent starts from that agent's environment, and
    clearing back starts from the first agent's defaults rather than restoring
    the abandoned choice
  - creating for an unconfigured agent is a `400` client error

- `multi-agent-collaboration.spec.ts` (suite server, two configured agents)
  - the mock agent creates a child on mock2 and dispatches the contract; mock2 really runs the turn and hands back a typed account, which appears in the parent's transcript live as readable collaboration text titled with the same `@reference sent @reference` form the store persisted
  - the live row and the persisted twin share one title and one body, and a reload replays exactly the same row (the terminal-notice variant of this equality needs operator thresholds of minutes or a request-level transport failure, so it is proven at the integration layer)

- `multi-agent-create.spec.ts` (suite server, two configured agents)
  - the mock agent's real `task_create({ agent: "mock2" })` lands the child on
    mock2: the detail read names mock2, `mock2-model`, the parent link, and a
    `cwd: "."` that resolved against the parent's directory while the parent
    kept its own binding
  - the parent transcript holds exactly one five-field creation record naming
    mock2 and mock2's own `model`/`thinking` (not `inherited`, not mock's
    defaults), and the live UI shows the same row without a reload

### Multi-client synchronization

- `multi-client-sync.spec.ts`
  - user / assistant messages sync across two clients

- `multi-client-permission-sync.spec.ts`
  - permission resolution syncs across two clients

- `multi-client-mode-sync.spec.ts`
  - mode changes sync across two clients

- `multi-client-model-sync.spec.ts`
  - model changes sync across two clients

- `multi-client-think-sync.spec.ts`
  - reasoning-effort changes sync across two clients

- `multi-client-autopilot-sync.spec.ts`
  - autopilot behavior syncs across two clients after one client changes mode

### API pagination

- `events-pagination.spec.ts`
  - events API supports limit/before pagination
  - backward-compat: no limit returns all events

### Task status bar

- `switch-status-bar.spec.ts`
  - status bar shows model and cwd after switching tasks

### Share links

- `share-publish.spec.ts`
  - `/share` creates a preview; input enters preview mode (textarea disabled, ^P/^C buttons)
  - `^P` button publishes; viewer page (`/s/<token>`) loads under strict CSP with no violations and renders the sanitized event stream
  - public JSON (`/api/v1/shared/<token>/events`) does not leak `task_id`
  - unknown token → HTTP 410

### Multi-host remote SSE & navigation

- `remote-sse.spec.ts` (real hub, owner, and owner2 servers with mock agents)
  - remote task live streaming output and interactive permission approval render
    once in a hub browser (live + catch-up)
  - `@` navigation reaches a remote child placeholder (`R1`), its direct child
    by relative name, a sibling via `@../`, `@..` back to hub parent, and bare
    `+` / bare `/new` on a remote task create children on the owner
  - URL hash `#<id>` opens a remote task directly, and owner restart (SQLite
    kept) triggers a fresh task snapshot on the open hub page before it sends
    the next prompt and receives live output
  - chain `hub → owner → owner2` live output renders in a hub browser and `@..`
    from `R2` navigates to `R1`

- `remote-create-ui.spec.ts`
  - `/new pi@<peer>:`, `/new @<peer>:` (peer default agent), and `+ title pi@<peer>:` (creates without switching)
  - missing-agent warning when typing `copilot@<peer>` and submit rejection on `copilot@<peer>:`
  - remote task `/new` live directory completion from owner, `/clear` with owner-only agent and pure owner-only path preserving task id, `/clear @host` rejection
  - true two-stage neighbor addressing (`?at=R1&host=leaf`) from a remote parent to a neighbor unknown on the hub, and remote status bar agent display

- Unit/integration coverage for contract-15 (`test/remote-addressing-machine.test.ts`, `test/remote-create-coordinate.test.ts`)
  - two-stage `?at=&host=` routing across local, 1-hop `R1`, 2-hop `R2`, host-only, and `R1 -> hub` round-trip; query param passthrough; `Cache-Control` forwarding; auth-before-routing; file `404`/`403` vs `task_not_routed`, `host_not_configured`, `invalid_parents_scope`, and injected 1-hop timeout/401 gateway errors
  - unified coordinate-input component generation fences (`/new`, `/clear`, `+`), fill-gestures-never-write, bare/relative/absolute `/clear` with `..` folding and `~user` rejection, cross-host bare relative path rejection, `@X:` missing-default rejection, and live target-host switching without leaking hub recents
  - an unknown host appears as a configuration error in the menu and on submit without local path probes or writes; `./` escapes a coordinate-shaped directory and `@scope/pkg` still completes as a local path

### Screenshots (separate script, not in E2E suite)

- `scripts/screenshots.spec.ts` — run via `npm run screenshots`
  - capture desktop chat, slash menu, permission, and mobile screenshots
  - signs a fresh temporary token for every run, then revokes it and removes the temporary auth data at teardown

## Known Boundary

- WebAgent requests cancellation of ACP prompt work and keeps it visibly
  pending until the agent acknowledges the terminal prompt state. It hard-stops
  pending permission work, local `!` bash work, and title-generation work that
  it owns inside the server runtime.
- Host-level tasks started outside WebAgent's own runtime are not covered by
  this cancel path. That limitation is part ACP integration boundary and part
  current host integration boundary, not just a missing UI hook in this repo.
