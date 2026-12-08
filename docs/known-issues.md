# Known issues and deferred work

What this file is: the single place that records defects we deliberately did not
fix in the change that found them, plus the limits we know about and the
trip-wires that will remove them.

What it is not: a roadmap, and not a wishlist. Nothing here is planned work
unless it says so. If you fix one, move it out — this file only grows by
deferral, and every entry has to say what would close it.

How to add an entry: open it when you knowingly leave a defect or a soft edge
behind, with the symptom, where it lives, and why deferring was right at the
time. An entry without a "closing condition" is a wish, not an issue.

## Cross-instance collaboration

- **The `@` picker on a remote Task can browse up to an ancestor without
  loading other branches under it.** A sibling branch can appear in the menu
  even though its descendants cannot be browsed until that branch is opened.
  *Closing:* load each branch's detail when a path enters it, without
  widening message delivery scope.
- **An `@` row whose children are still loading looks like a leaf.** A
  remote row's children arrive with its detail read; until then the row shows
  no `›`, and clicking it navigates instead of browsing. The row repaints as
  expandable once the read returns. *Closing:* fix if dogfood shows clicks
  landing inside that window.
- **A committed remote create can outlive a failed post-commit read/broadcast.**
  The durable owner task and hub link are already complete; only follow-up
  display refresh may fail. *Closing:* require presentation to be retriable
  without weakening the durable write.
- **Hub and owner must be upgraded together.** Pre-1.0 has no cross-version
  multi-host wire compatibility; mixing a new hub with an older owner is
  unsupported. *Closing:* introduce protocol versioning at 1.0 if needed.
- **A hard-deleted remote child can be recreated if a create retry lands after
  deletion.** Remote `POST /api/v1/tasks` derives its task id from
  `opIdentity(TASK_CREATE_NAMESPACE, token:<authenticated token name>, opId)`. A soft-deleted
  (shared) task still exists in `tasks` and returns `404 target_deleted` on
  replay, but a hard-deleted task removes the row so a late retry inside the
  hub's retry window would insert it again (requires create response loss,
  immediate hard delete, and retry within the same window). *Closing:* accepted
  edge case; do not add a tombstone table for it.
- **Crash or shutdown between `ops.claim` and `ops.complete` leaves an orphan
  `pending` row for 24 hours.** Replaying the same `(caller, opId)` after
  restart returns `409` (`op_aborted`): the outcome is unknown, and the server
  guarantees it will not run the handler a second time. *Closing:* accepted
  safety trade-off; callers inspect live state or retry with a fresh `opId`
  once safe.
- **HTTP `ops` replays return the original response snapshot.** Signed URLs
  inside a replayed body may have expired and a preview share token may since
  have been revoked; callers re-read live state when needed. *Closing:*
  accepted trade-off of generic response snapshots.
- **Persisted `5xx` responses replay unchanged for 24 hours.** `ops` has no
  status-based `abandon` path because routes such as `/api/v1/tasks/:id/reload`
  can produce partial side effects before returning `5xx`. After fixing the
  underlying fault, retry with a new `X-Client-Op-Id`. *Closing:* accepted
  at-most-once invariant.
- **Revoking and re-issuing an `api` token with the same name continues
  the same `token:<name>` op scope, and fact-based routes do not cross-check
  keys against `ops`.** Static `401`/`403` checks (including `/api/v1/tokens`
  `admin` checks) always run before replay, so a demoted token cannot replay
  an admin op. *Closing:* accepted naming scope; reuse token names only for
  the same logical caller.
- **Retention windows differ between `ops` and fact-based routes.** `ops`
  retains records for a fixed 24 hours (`OPS_TTL_MS`), while fact-based routes
  (`POST /api/v1/tasks`, `POST /api/v1/tasks/:id/create`,
  `POST /api/v1/tasks/:id/messages`, `POST /api/v1/link/entries`) deduplicate
  while the underlying fact exists.
  *Closing:* documented contract boundary.
- **`POST /api/v1/tokens` and `POST /api/v1/tasks/:id/attachments` reject
  `X-Client-Op-Id` with `400` (`op_id_not_supported`).** One-time plaintext
  secrets and streaming multipart uploads do not buffer or replay responses.
  *Closing:* explicit contract exclusion.
- **A dangling external parent can combine a stale create request with durable
  link state.** A caller can present a parent id that is neither a live local
  fact nor a local tombstone at the owner but has ceased to be usable on the
  caller; the owner then persists an external-parent edge to the caller's
  authenticated name. The same state occurs when a peer permanently
  disconnects and leaves R1 owner-side, and owner entries for that link stay
  queued indefinitely because the pull-side outbox does not expire. On the
  owner, ordinary delete or unarchive detaches such an R1. *Closing:* add an
  explicit host/link removal and stale-parent decision primitive.
- **A peer delete whose edge is removed before the request arrives can run as
  a normal delete.** Peer classification happens at the owner route boundary.
  If the hub's authenticated name no longer has a matching external-parent
  edge when the DELETE first arrives, the request cannot be distinguished from
  an ordinary owner delete. This needs a concurrent unarchive/delete window on
  both instances. *Closing:* accepted boundary of the unchanged wire format; no
  in-band delete marker is allowed.
- **Client operation ids must be globally unique across instances for a given
  protocol caller.** Two instances using the same token name and the same
  `X-Client-Op-Id` for `POST /api/v1/tasks` derive the same id in each local
  database and can create different tasks with the same global address.
  WebAgent-generated clients use random UUIDs. *Closing:* require a caller-wide
  unique op-id source if cross-instance clients ever become shared.
- **Owner-to-hub messages have no offline handoff timeout.** Timeout T runs
  only on the hub pusher. While the hub is offline, an R1 → P `task_send` stays
  queued on the owner with no failure notice to R1, unlike P → R1 (exception E1 in
  [multi-host](./architecture/multi-host.md#differences-from-local)). The owner cannot time out honestly: the pull side has no
  handoff signal (the hub does not acknowledge its `applied` position), and a
  missing receipt only means P has not drained the message yet, so timing out
  on receipts would report failure for messages P later receives. *Closing:*
  when a real workflow needs R1 to learn that the hub is gone, have the hub
  report `applied` to the owner and apply the same `max(queued_at,
  offlineSince) + T` rule and failed-run absorption on the owner's pull-side
  cursor.
- **A temporary apply failure on one link blocks later entries on that link.**
  Feed application is strictly serial per link; a transient error retries in
  place rather than skipping ahead. *Closing:* accepted trade-off until
  per-task partitioning is ever required.
- **A pull-side protocol error stops that link until operator intervention.**
  Relationship mismatches or unknown envelopes stop automatic reconnect for
  that link without advancing `applied_pos`; other links continue normally.
  *Closing:* operator fixes the configuration/data and restarts the process.
- **Re-issuing a revoked peer token name to a different hub inherits the old
  link's outbox and cursor.** Links are identified by `(remote_role,
  remote_host)` using the token name; reuse a token name only when rotating
  credentials for the same hub. *Closing:* operational convention.
- **`outbox.pos` relies on monotonic SQLite `rowid` without online deletion.**
  No online outbox purge or `VACUUM` path exists yet. *Closing:* before adding
  outbox compaction, switch to `INTEGER PRIMARY KEY AUTOINCREMENT` and define
  `prev` truncation rules.
- **Multi-hop REST forwarding starts an independent 30s timeout per hop.**
  Each intermediate hop runs its own `REMOTE_TIMEOUTS.forwardHop` timer
  (`src/host/remote/timeouts.ts`), so if the initiator times out or gives up,
  inner hops can still wait up to their own 30s budget before unwinding.
  *Closing:* propagate a request deadline across hops when a real multi-hop
  workflow requires bounded end-to-end cancellation.
- **Remote text search fetches the full owner history.** The owner exposes no
  server-side search endpoint, so the hub applies the shared projector after a
  full task-events read. *Closing:* add a bounded history-search route and
  preserve the MCP shapes and limits.
- **A timed-out hub push whose earlier attempt had an unknown result may still
  have been accepted by the owner.** Offline handoff timeout T reports that
  handoff was not confirmed before the deadline, without revoking work the
  owner already committed; a late receipt is consumed without flipping status.
  *Closing:* accepted residual of at-least-once handoff; do not add a rollback
  or cancel protocol for it.
- **Open obligation accounts are in-memory on both local and remote tasks.**
  An owner restart drops open accounts, so subsequent `no_update` /
  `no_activity` notices for pre-restart dispatches are not emitted; `done` and
  `blocked` reports still reach the external parent via the persisted
  `remote_tasks` fallback. *Closing:* accepted parity with local tasks; no
  obligation persistence planned.
- **Soft-deleting a shared remote child with both an open external account and
  a queued inbound message can emit two notices to the hub parent.** Soft delete
  leaves the inbound row untouched while keeping the tombstone, and purges the
  in-memory account (emitting an A3 `target_removed` notice); the second notice
  happens only if the last share is later revoked and its failed receipt reaches
  the hub (emitting an A1 notice).
  *Closing:* fail outstanding inbound rows in the soft-delete transaction so
  the existing status-before-purge ordering deduplicates them.
- **`SyncOutbox.wake()` during an empty `pump()` is dropped.** While
  `SyncOutbox.pump()` is awaiting `port.next()` on an empty snapshot, an
  intervening `wake()` returns early because `pumping` is still `true`; under
  offline timeout `T`, a message fails without any POST only if no later wake
  revives the pump first. *Closing:* latch a pending wake during `pumping` and
  recheck once when `pump()` completes empty.
- **A transient SQLite `SELECT` error in the pusher's `next()` escapes the
  fire-and-forget pump.** `SyncOutbox.pump()` invokes `port.next()` without a
  catch handler (`src/shared/sync/outbox.ts`), so a transient head-read error
  becomes an unhandled promise rejection: under Node's default handling it
  terminates the process, and otherwise it leaves the pump idle until a
  subsequent wake. *Closing:* the adapter catches
  head-read errors and schedules a pump retry.
- **Round-trip delegation duplicates ephemeral SSE frames on revisiting machines.**
  If a machine appears `N` times on a task's ancestor path (round-trip
  delegation), it receives that task's ephemeral SSE frames `N` times; durable
  persisted feed entries are deduplicated by `SyncFeedConsumer` via
  `feed`/`pos`. *Closing:* accepted trade-off of stateless per-edge raw relay.
- **A viewed remote page whose route disappears without a terminal frame behaves
  like the local case.** If a remote task's route disappears without its
  terminal frame reaching the viewer (delete, archive, or `child_left`
  ordering), the page falls into the same state as an equivalent local task
  today. *Closing:* follow local lifecycle UX improvements if needed.
- **Web Push suppression is local to the receiving instance.** A remote event
  is relayed independently of the user's other visible clients, so push
  suppression is not coordinated cross-host. *Closing:* define one
  cross-instance visibility contract if remote Web Push is enabled.
- **A frame emitted before the hub records a new child edge has no live route.**
  The owner can commit and emit the frame before the create response lets the
  hub persist its direct-child relation. A reopened task uses the normal
  snapshot to cover durable state. Once the hub's `linked-tasks` stream to
  that owner connects, the hub closes its local `tasks` streams and sends a
  root `resync` to its own matching upstream delegates. *Closing:* accepted fourth-version window; if a real workflow needs edge
  reservation before owner output, revisit create ordering.
- **A local `resync` closes every browser `tasks` stream.** It fires when a
  hub's `linked-tasks` stream reconnects to a peer that holds its remote
  children, when an upstream `resync` arrives for a root it delegated, and when
  `child_title` or `child_left` is applied. Every tab on that instance then
  reconnects and catches up, even one viewing an unrelated local task; tabs on
  instances outside the affected delegation chain are untouched. *Closing:* add per-task
  filtering only if measured reconnect load becomes material.
- **A reconnect can invalidate an in-flight browser write.** A real disconnect
  caused by upstream reconnect, explicit rename, or a remote child departure
  advances the connection epoch, so an in-flight `/new`, `+`, or `/clear`
  command may be treated as abandoned. *Closing:* separate command lifetime
  from physical connection lifetime only if real workflows show this legacy
  behavior loses committed work.
- **Physical reconnect can leave presentation or tail state stale.** The
  pre-14a reconnect path may retain a prior active-task title/cwd after their
  last live update, or append a duplicate tail when a navigation's history read
  was interrupted after rendering but before detail activation. A disconnect
  during cold task selection can also cancel that selection and leave the tab
  without an active task. Local `resync` reaches these ordinary EOF behaviors
  more often because it closes every browser `tasks` stream. *Closing:* improve
  ordinary disconnect recovery if real usage shows these stale, empty, or
  duplicate UI states are material.
- **Multiple delegated roots can emit several `resync` frames on one upstream
  handshake.** Each received frame closes every local `tasks` stream again, so
  browsers can reconnect several times in a row; no coalescing is implemented.
  *Closing:* measure load in a workload with many delegated roots before
  choosing a coalescing primitive.
- **The SSE handshake and agent state both use the name `connected`.** The
  handshake has `clientId`; agent `connected` frames have `agent`. The
  `linked-tasks` stream never carries instance frames, so peer classification
  remains stable. *Closing:* rename only if a future caller needs a distinct
  event name.
- **A failed task-list GET after a reconnect leaves the view on its prior
  baseline.** The stream may reconnect while the local list read still fails;
  the client does not retain a separate at-least-on-success obligation beyond
  its normal reconnect/list behavior. *Closing:* add explicit retry only if
  real traces show healthy SSE with transient local list GET failures.
- **Reference marks while viewing a remote task can lag a structural change.**
  Marks follow the viewed task's relations, re-read from its detail on a view
  switch, on each stream handshake, and on live structural events. Some
  changes reach the viewer without such an event: on the owner, archiving or
  deleting a same-owner child of the viewed remote task (once detached, the
  linked stream can no longer resolve it to the external edge), and on the hub,
  a read issued before the peer applied `child_left` / `child_title`. Changes
  that broadcast nothing (the empty-task sweep, consume cleanup) are in the
  same class. The mark stays as last read — at worst a stale strike or a
  missing one — until the next switch or reconnect. A parent reference is never
  shown as renamed: the detail names the parent but not its title. *Closing:*
  a post-commit relation notification over the existing relay, if real use
  shows stale marks matter.
- **Cold-opening a remote task while its owner is offline falls into the
  existing fallback.** Reopen the task after its owner returns. *Closing:*
  accepted offline boundary; no hub-side task snapshot cache planned.
- **Opening Inbox while viewing a remote task uses hub-local defaults.**
  Consumption still happens on the Inbox owner's instance, but inherited
  configuration is not read from the remote viewed Task. *Closing:* define how
  a remote source contributes inherited config without moving Inbox ownership.
- **Self-pointing `[hosts.<name>]` aliases are a configuration error.** Because
  a service has no global instance identity, configuring a host alias that
  points back to the same service causes `host: "<self>"` create placement to
  treat the parent as local on the receiving side rather than forming a remote
  edge. *Closing:* operational configuration limit; do not configure a host
  pointing to itself.
- **Unlink race before an addressed request arrives.** If a remote child edge is
  detached (`child_left` / unarchive / delete) while an addressed request is in
  flight, the request may still reach the owner before the edge removal commits
  or return `404 task_not_routed` immediately after. *Closing:* accepted
  distributed consistency boundary; no global distributed lock.
- **R1 can share a title with a hub sibling task.** Sibling title uniqueness is
  enforced only within each instance's SQLite table, never across hosts;
  callers disambiguate by task id. *Closing:* accepted design boundary.
- **Nonexistent task id lookups fan out sequentially across all in-scope direct
  children.** Because addressing performs no caching, learning, or probing, a
  `404 task_not_routed` visits every in-scope direct child branch before
  returning `404`. *Closing:* add optional next-hop caching or SSE route
  learning in contract-12 if fan-out latency becomes observable.
- **Owner database reset / history replacement is not covered by recovery.** If
  an owner replaces its SQLite database while keeping the same host URL, hub
  cursors and client snapshots do not reconcile the reset history. *Closing:*
  explicit DB-reset recovery flow in contract-12.
- **Per-hop full-response timeouts can exhaust an outer request's budget in
  nested searches.** When a deep branch hangs for the per-hop timeout, the
  outer hop's own timeout can fire before a healthy sibling branch is tried.
  Under Keep it simple, nested fan-out search is best effort within the
  request's total deadline and does not propagate remaining-deadline headers.
  *Closing:* add optional route caching or deadline propagation only if deep
  multi-hop fan-out stalls become observable in practice.
- **Unregistered methods or paths under `/api/v1/tasks/{id}/…` are forwarded by
  the default prefix matcher.** Requests such as `GET /api/v1/tasks/R1/status?x=1`,
  unregistered subpaths, or wrong HTTP methods under a routed task id are
  forwarded rather than rejected by a duplicated route table, returning either
  the owner's route-level `404` (terminal, passed back verbatim) or a gateway
  error when the owner is offline. *Closing:* accepted boundary under Keep it
  simple (clients do not send unregistered paths; no route table is maintained
  in `task-routing.ts`).
- **Generation reuse ABA boundary after hard delete + task-id rebuild.** Even
  after removing the long-lived empty-slot transition Map, generation numbers
  can still be reused if a task id is hard-deleted and later recreated with the
  exact same id, so an in-flight lease captured before the hard delete would
  share `(taskId, generation)`. *Closing:* accepted boundary (task ids are
  UUIDs or deterministic op ids never reused after delete); no extra counter
  added.
- **`setConfig` returns `409` if a separate warm-up starts and finishes while
  the `PUT` body is still being read.** On a cold deferred R1, if `setConfig`
  captures generation `G1` before `readInput()` when no resume is in flight yet,
  and another connection starts and completes empty-slot materialization to `G2`
  before the small JSON body finishes arriving, `setConfig` has no pre-captured
  resume promise and returns `409 execution_replaced`. *Closing:* accepted rare
  race boundary (client retries once against the now-warm task); no extra
  tracking mechanism added.
- **An offline owner blocks deleting its hub parent.** Deleting a hub task (or
  exiting Root) synchronously deletes each remote child first; while an owner is
  offline or unreachable, the delete fails and preserves the parent (analogous
  to a busy local descendant blocking parent delete). *Closing:* future host
  removal flow.
- **A timed-out synchronous remote command may complete after the caller reports
  an unknown result.** When a synchronous remote cancel or delete times out or
  loses its response, the owner may still commit after the caller reports an
  unknown outcome; no background retry or compensation runs. *Closing:* accepted
  limit of synchronous network calls.
- **Create-vs-delete/unarchive link-registration window.** If an owner deletes
  or unarchives a newly created remote child after owner commit but before the
  hub records the child link, the owner's `child_left` is a no-op on the hub and
  the hub then records a stale child link; similarly, deleting a hub parent
  while a remote create is in flight can miss the new child. *Closing:*
  lifecycle-safe link creation.
- **Agent create/cancel tail and local send drain timing.** An agent
  create/cancel tail (generation recheck + caller-side record) now runs in the
  continuation right after the downstream effect, and local `task_send` kicks
  the drain synchronously after commit (rather than in a later awaited
  continuation); a concurrent binding replacement queued in that window
  linearizes after them (baseline linearized it before). *Closing:* an observed
  wrong caller-side record or delivery attempt traced to this window.
- **Cross-host user `@` delivery is deferred.** User messages are still routed
  by their source Task, but `link` entries carry no user actor, and forwarding
  after the owner commits would not preserve the original REST caller's
  idempotency scope. *Closing:* add actor plus persisted-outbox migration, an
  explicit forwarded idempotency contract, and deterministic account-exit
  semantics.
- **Relay bodies are buffered instead of streamed.** Routed requests and
  responses stop at 64 MiB. Uploading or downloading a larger file through a
  hub returns `413 request_too_large` or `502 response_too_large`; the owner
  can still serve the file directly. *Closing:* real use needs a larger remote
  transfer, then implement byte streaming with the full connection, cancel,
  timeout, auth, accounting, and header lifecycle.
- **A hub retry cannot replay an archive already committed on the owner.**
  The `child_left` fact removes the hub's only addressed edge, so a same-`opId`
  retry can return `404 task_not_routed` rather than the stored owner result.
  *Closing:* add a tombstone route only if real retries require replay after
  the address is gone.
- **Three-hop `child_left` reaches only the direct parent instance.** A
  grandparent learns through later task-list topology or reconnect behavior,
  not through immediate intermediate fan-out. *Closing:* if direct-parent-only
  delivery leaves a real UI gap, define one post-commit relation propagation
  over the existing relay.
- **Rename-before-edge window on remote children.** An owner-side rename of a
  newly created remote child that happens before the hub has recorded its
  `remote_tasks` child edge produces a `child_title` fact that the hub ignores
  as an unknown edge, so that early rename is not synced. *Closing:*
  lifecycle-safe link creation or edge-registration reconciliation.
- **Lost remote `DELETE` response is not replayed as `200`.** If the owner
  commits a forwarded `DELETE /api/v1/tasks/:id` and the `200` response is lost
  in transit, a routed retry becomes a lookup miss (`404`) rather than replaying
  the original `200`; the browser confirms the task is gone via `GET /tasks/:id`
  (`404`) and leaves the page to its recorded logical parent. *Closing:*
  accepted boundary (no scoped-ops widening or hub tombstone).
- **A hub cannot restore an archived descendant after its local original-parent
  fact is gone.** If a mounted subtree's grandchild is archived and then its
  local original parent is deleted, a request through the hub cannot prove the
  detached edge belonged to a still-routable branch. Direct owner restore keeps
  the ordinary local missing-parent fallback. *Closing:* add a durable,
  caller-visible archive origin fact only if real use needs hub recovery across
  that deletion window.
- **Stage-2 gateway failure classified as a stage-1 candidate failure.** On
  two-stage machine-addressed reads (`?at=T&host=X`), `src/host/addressing.ts`
  treats `502`/`504` responses carrying `host_error` or `upstream_unauthorized`
  as candidate-edge failures, continues probing remaining branches, and returns
  the first recorded failure. When reverse links are configured alongside a
  branched remote task tree, a stage-2 gateway error after locating `T` can
  keep probing sibling branches or surface an earlier unrelated branch's
  gateway error. *Closing:* a real topology combining reverse links with a
  branched task tree; distinguish a located-target result internally without
  changing public status codes or error codes.
- **Cross-host `/new` does not re-check source liveness after the directory
  probe.** Same-machine explicit-agent `/new` never re-checked source liveness
  after its probe either. If another client deletes the launching task while the
  probe is pending, the view resets and the create request is then rejected.
  Kept intentionally for "Remote equals local" parity and the request budget
  pinned by `test/e2e/agent-labels.spec.ts`. *Closing:* observed in real use;
  defer the destructive reset until create succeeds, for both local and remote
  `/new`.

## Permission and turn lifecycle

- **A pending permission has no turn-boundary cleanup.** `bridge.cancel` /
  `denyPermission` / `resolvePermission` drop the resolver, but
  `TaskManager.pendingPermissions` is not synchronized with it, so a request
  from a turn that was cancelled mid-flight can still be answered later. The
  attachment-read interceptor now fails closed when no live turn can be
  identified (`src/event-handler.ts`), which covers its own path only; a manual
  click on a dead request still writes a `permission_response` no turn can
  consume. *Closing:* expire or drop pending entries with their turn, and write
  a response only after a real resolve.
- **A permission request that arrives during a restore is swallowed.**
  `handleAgentEvent` returns early for `restoringTasks`; the request neither
  reaches `pendingPermissions` nor the UI, while the bridge has already
  registered its resolver, so the agent's promise is never settled.
  *Closing:* buffer restore-time requests like pending session updates, then
  route them once the restore binds.
- **A late request is attributed to the turn it arrives in — accepted.**
  ACP carries no correlation from a permission request to the prompt that caused
  it, so the host uses the live turn at arrival. An old request answered by a
  new turn is a distortion we accept and document rather than paper over; see
  the turn-authorization invariant in
  [`implementation-invariants.md`](./implementation-invariants.md).

## Task lifecycle and storage

- **Starting against an unsupported older database can change it before startup
  fails.** Schema initialization can create a new table before a later
  statement fails on an old table. Follow the [pre-1.0 reset policy](schema.md#pre-10-reset-policy)
  before upgrading. *Closing:* define and enforce the supported storage
  upgrade policy at 1.0.
- **Task creation repeats input-shape validation.** `src/commands/lifecycle.ts`
  and `src/host/local/adapter.ts` both check basic fields such as `agentId` and
  the external `parentId`. *Closing:* revisit after the create path is
  refactored. If the duplication remains, validate input shape once with Zod
  at the Core API boundary and pass typed input downstream. Keep authorization
  and state-dependent checks in their owning layers, and preserve the existing
  REST and MCP error behavior.
- **Concurrent bash starts can race past the single-process check across
  `readInput()`.** `src/host/local/task-bash.ts` (`startBash`, moved verbatim
  from `src/task/bash.ts`) checks `tasks.runningBashProcs.has(taskId)` before
  awaiting `readInput()` and does not reserve a slot or re-check after
  `readInput()` resolves before spawning and inserting into `runningBashProcs`.
  Two concurrent `POST /api/v1/tasks/:id/bash` requests on an idle task can both
  pass the pre-body check and spawn overlapping bash processes, with the second
  overwriting the first's handle in `runningBashProcs`. Deferred during the
  core-neutrality pure refactor to preserve existing behavior unchanged.
  *Closing:* reserve a per-task bash start slot synchronously before
  `readInput()` (or re-check under an atomic claim right before spawn) and
  reject the racing start with `409`, backed by a concurrent-start test.

- **A Root replacement is announced only when the fallback lands normally.**
  `/exit` prints its request row and the landing prints a `notify: Root replaced`
  row, both from client memory. If the fallback's own reads fail
  (`fallbackToNextTaskImpl`'s `loadTaskList` / `getTask` / `loadHistory` /
  hydration) the client falls through to the create-new tail and bootstraps
  instead, and the row is dropped: the user lands on the replacement Root with
  nothing but the generic task-created line. That path needs a failed request
  or a stale task list, which is why it was deferred rather than carried through
  the bootstrap flow. *Closing:* key the notice on the replacement task id
  (recorded from the delete response) at the activation path instead of passing
  a flag through the fallback.

- **The empty-task GC can fail a foreign key.** `Store.deleteEmptyTasks` throws
  `FOREIGN KEY constraint failed` for a zero-event task that still has a share
  row, and `TaskManager` does not catch it, so an unrelated task creation can
  fail. `shares.task_id` is the one task FK with no `ON DELETE`, which is also
  what keeps the tombstone reap explicit. *Closing:* give the share row a
  cascade or reap the share before the task.
- **A claimed delivery batch is not repaired if the drain throws after the
  claim.** `claimQueuedDeliveries` marks the batch delivered before the rows are
  projected and before the ACP prompt, so an exception in between (a database
  error writing a projected row, say) leaves the batch marked delivered while
  the agent never receives it; the catch logs and returns without requeueing or
  failing. The runtime message lookup no longer throws on unreadable data — it
  parses per row and skips what it cannot read — but a failed `sqlite3_step`, a
  projection write, or any other throw in that window still reaches this catch,
  and the claim-before-prompt window is by design. *Closing:* repair or
  requeue the batch in the drain's catch, or claim after the prompt is
  accepted.
- **A soft-deleted task's share cannot be revoked.** The tombstone path keeps
  history but leaves the published snapshot addressable. *Closing:* revoke on
  tombstone and record the revocation in the share row.
- **A user-initiated cancel writes no transcript row — deliberate.** Only the
  MCP `task_cancel` path records who cancelled what, because the agent's cancel
  is news to both sides while yours is an action you took in the UI.
  *Closing:* only if a human-initiated cancel should also appear on the child's
  transcript; today that is a product decision, not a bug.
- **`/new`'s create-failure recovery clears the view first.** It drops the
  active task before the create request, so a failed create (for example the
  source task is deleted during the cwd probe) leaves no active task until a
  reload. The probe's liveness guard fails open on purpose. *Closing:* clear
  only after a successful create, or restore the previous task on failure.

## Browser sync and SharedWorker

- **A `pagehide` `bye` is not covered if the page later returns without a
  persisted `pageshow`.** The hub removes the port, while that page has no path
  that re-sends `hello`. The resume liveness check can detect a terminated
  worker, but it does not repair this reachable lifecycle ordering. *Closing:*
  observe a real device sequence with `bye` followed by no persisted `pageshow`;
  then re-register the port through the existing `hello` path rather than
  selecting a different transport.
- **The first SSE dial after an iOS resume can hang.** On an installed iOS PWA
  reached through a Cloudflare tunnel, the first `events/stream` request after
  a 12-minute suspension got neither headers nor an error for 45 s, while the
  next dial connected in about 0.2 s. The hub's 5-second handshake timeout and
  3-second retry bound the yellow light to about 8 s. Why the first request
  hangs is inferred, not confirmed (likely a pooled connection that died during
  suspension). *Closing:* a network trace of the hung request; if it shows a
  reused dead connection that only aborting clears, accept the bound, otherwise
  fix the cause.
- **A resume-time reload can discard content sent within its two-second probe
  window.** Content submitted during that window but not yet delivered may be
  lost when the page reloads; a slow SharedWorker that answers just after the
  deadline also causes one extra reload. *Closing:* observe an actual content
  loss in real use.
- **The 5-second SSE grace period on last-tab close is a best-effort upper
  bound.** Browsers decide when to terminate a `SharedWorker` once it has zero
  active documents (HTML Standard §10.2.3); WebAgent does not add leader
  election or a persistent worker protocol to extend it. *Closing:* accepted
  platform behavior.
- **Single-SSE sharing is scoped to one shared worker instance.** Tabs share one
  physical SSE stream per origin, storage partition, and build version (during a
  deploy, old-version and new-version tabs each connect to their own version's
  worker; environments without `SharedWorker` fall back to one connection per
  tab). *Closing:* accepted browser isolation boundary.
- **Pre-1.0 browser sync wire switch requires a page refresh.** Migrating to the
  unified `{ feed, pos, prev, data: StoredEvent }` envelope and declarative
  `{ taskIds }` `/visibility` payload intentionally omits dual-stack legacy
  compatibility; open tabs refresh after deploy to adopt the new wire format.
  *Closing:* protocol versioning at 1.0 if needed.
- **Browser `POST /api/v1/tasks/:id/create` (`create`) remains single-shot (`retries: 0`).**
  Hard-deleting an unshared child task removes its row without retaining replay
  identity, so retrying a create whose response was lost could recreate a
  deleted child. *Closing:* enable browser create retries once hard-deleted
  tasks retain replay identity.
- **Archive UI and late delivery are best effort.** An already-open task menu
  on another client may keep a pre-archive row until the menu is reopened; work
  already handed to ACP may still be delivered after archive; and a late
  failure on a cut edge may leave a harmless retry-map entry with a
  `prompt_failed` label. No dedicated race fence covers these windows.

- **A crash between handover and the ACP request leaves a delivered row the
  agent never saw.** The drain marks rows `delivered` and calls the agent in
  the same synchronous step, so only a process exit or a failed database write
  inside that step can strand one. It is not redelivered. *Closing:* a startup
  sweep, if this is ever observed.

- **Task-created broadcast guards lack multi-client coverage.** The live
  `task_created` / `system_message` guards are asserted in the frontend tests,
  not against two real clients. *Closing:* a two-client integration test that
  asserts exactly one row per client.

- **Browser SSE revocation is name-bound while link watch is hash-bound.**
  `src/server.ts:293–297` and `src/http/events.ts:40–69` check a browser
  stream's token by name, whereas the link watch checks the token hash
  (`src/http/admin.ts:97`). Reissuing a token under the same name without
  tearing down connections can leave an old browser-style stream open on the
  previous credential. Same-name cutovers therefore restart the service.
  *Closing:* bind browser SSE clients to the token hash, or tear down a token's
  streams on reissue.

## Protocol and agent compatibility

- **A credential-resolution shell command can ignore cancellation or leave descendants holding
  its stdout pipe.** The command receives SIGTERM on stop/timeout, and the
  connection waits for the child `close` event, so a replacement command is not
  started early. A shell that ignores SIGTERM or a descendant that retains the
  pipe can therefore delay that host's next retry beyond the five-second
  command timeout; other configured hosts do not share the wait. *Closing:*
  handle this after a real command demonstrates the behavior, then choose an
  explicit process-tree termination mechanism. While the command is still
  pending, the attempt watchdog continues from its original start, so the
  diagnostic host state may alternate between `connecting` and
  `unreachable(network)` every 45–50 seconds; no second command starts.
- **`MAX_ACP_MESSAGE_BYTES` is a hardcoded 128 MiB cap.** It is not derived from
  configured limits, so raising `file_upload` above roughly 120 MiB still hits
  it. *Closing:* derive the cap from the configured upload limit (with a
  documented floor).
- **`restoreTaskConfig` swallows a same-agent rejection.** A rejected config
  restore on the same agent is dropped instead of surfaced. *Closing:* report it
  once, the way a cross-agent restore failure is reported.
- **Restore rejections other than `-32002` surface raw.** `-32601` or a cwd
  mismatch arrives as a bare error with no `/new` hint and no `load` fallback.
  *Closing:* map the rejections we can act on to their remedy.
- **`bootstrap` cannot name an agent.** Startup materialization always uses the
  default agent. *Closing:* accept an agent id and validate it like any other
  coordinate.
- **`GET /config` reports `configOptions` from the default agent only.**
  *Closing:* report per configured agent, or name the agent the snapshot came
  from.
- **`POST /api/v1/tasks` will need `TaskConfigOverrideError` mapping** once it
  accepts `model` / `thinking`; today only the MCP path renders the candidates.
  *Closing:* the same budgeted error rendering at the REST boundary.
- **A probe session remains in the agent's own history when the agent lacks
  `session/delete` / `session/close` or retirement fails.** Probe retirement is
  best-effort (`delete` → `close` → skip). *Closing:* all integrated agents
  support `session/delete`.
- **A probe retirement RPC that never replies leaves the probe session id
  tracked in `probeSessions` until reload or shutdown.** *Closing:* an agent
  observed that answers `session/new` but never replies to
  `session/delete` / `session/close`.
- **A reload during an in-flight probe may write the old process's options into
  the new process's cache.** No process-incarnation fence guards the probe
  write-back (both processes normally expose the same options). *Closing:*
  observed mismatched options in practice.
- **Agents that report config options only via `config_option_update`
  notifications probe as `[]`.** Internal probe sessions read only `session/new`
  responses and drop notifications. *Closing:* integrating an agent with that
  behavior.
- **Within one agent process, a server-side change to the agent's model list is
  not picked up.** The in-memory capability cache is reset only on process
  start, reload, or disconnect, or replaced by real-session config updates.
  *Closing:* a stale list is actually observed; then add a `refresh` option to
  probe that opens a new probe session and overwrites the cache without
  restarting the process.
- **Trip-wire: Copilot's image tool.** Once it emits a real ACP image block,
  delete `src/agent-compatibility/copilot-image-path.ts`, its import in
  `src/event-handler.ts`, and the one call in that file's `tool_call_update`
  branch; the normal path in `src/tool-result-image.ts` covers tool-result
  pictures. See [`acp.md`](./acp.md).
- **Trip-wire: `loadSession` capability.** If a future SDK moves `loadSession`
  under `sessionCapabilities`, the capability read in `src/bridge.ts` must be
  revisited.
- **Trip-wire: no handshake deadline, and a batched `initialize` no longer
  fails fast.** `bridge.start()` awaits `initialize` with no timeout, and ACP SDK
  2.4.0 answers a JSON-RPC batch (which ACP v1 forbids) with `-32600` *without*
  closing the connection, where 1.7.0 closed it. *Symptom:* an agent that wraps
  its `initialize` response in an array no longer fails the start — the start
  flight never settles, so `resolve()` for that agent waits forever and `reload`
  is refused as already in progress while the child stays attached. *Trigger:*
  any peer that sends batches, i.e. non-conforming v1 traffic; conforming agents
  are unaffected, and every other start failure still reaps the process.
  *Closing:* give the handshake a bounded deadline in `bridge.start()`; that
  removes this entry. Restoring the old close-on-batch behaviour is not the fix.

- **Trip-wire: `stopWaitingOnCancel` is not our turn cancel.** ACP SDK 2.x
  offers `SendRequestOptions.cancellationSignal` / `stopWaitingOnCancel`, and
  neither replaces the bridge's `Promise.race([prompt, abortPromise])`.
  *Symptom:* a cancelled turn reports the wrong `stopReason`, or loses the
  agent's terminal `session/prompt` response, because `stopWaitingOnCancel`
  governs `$/cancel_request` — a JSON-RPC request cancellation that abandons the
  response — while ACP turn cancellation is the `session/cancel`
  **notification**, whose `stopReason: "cancelled"` arrives on that response.
  *Trigger:* passing a `cancellationSignal` to
  `request("session/prompt", …)`, or "simplifying" the bridge race into a signal
  because the SDK now documents one. *Closing:* delete this entry if a future
  protocol makes `$/cancel_request` authoritative for turn cancellation and the
  bridge moves to it; it does not apply while we stay on v1.

## Test and platform

- **Terminal notifications have no browser e2e.** A task finishing while the tab
  is hidden is covered by unit tests on the push service, not by a browser.
  *Closing:* an e2e that asserts the notification call and the visibility
  suppression together.
- **`share-publish` is flaky.** The publish path has failed intermittently in
  e2e and the cause is not established; it is unresolved until it reproduces in
  isolation. *Closing:* a captured failure with a mechanism.
- **The iOS input method does not open on focus.** Tapping the composer on iOS
  does not always raise the keyboard after a programmatic focus. *Closing:* a
  real-device reproduction and a focus strategy that respects the platform
  gesture requirement.

- **Trip-wire: happy-dom's `Node.prototype.nodeName` needs a shim.**
  happy-dom keeps the real accessor on `Element.prototype` and leaves a stub on
  `Node.prototype` that cannot name a node when invoked generically, which is
  where the DOM spec puts it. DOMPurify >= 3.4.8 reads tag names through a
  captured `Node.prototype.nodeName` getter while guarding against DOM
  clobbering, so under the stub every element looks like a disallowed tag and is
  unwrapped — the frontend unit suite then renders stripped markdown. Browsers
  are correct, so this is a test-environment deviation, not a sanitizer or
  product defect. `test/frontend-setup.ts` patches the accessor to the spec's
  per-node-type values, and only while the deviation is present (it checks for
  the second accessor on `Element`). *Closing:* delete the shim when
  https://github.com/capricorn86/happy-dom/issues/2182 ships a fix.

- **Trip-wire: `typescript` stops at 6.0.3 while 7.x is published.** TS 7 is
  the native (Go) rewrite: the package root exports only
  `{ version, versionMajorMinor }`, `tsc` becomes a launcher for a bundled
  binary, and the compiler API moved to `typescript/unstable/ast` plus
  `unstable/ast/is` — entrypoints that are themselves marked unstable.
  typescript-eslint refuses to load on any compiler with major version >= 7
  (it throws from its entrypoint; support for >= 7.1 is tracked in
  typescript-eslint#10940), and `test/http-status.test.ts` consumes the old
  surface (`ts.Expression`, `ts.isIdentifier`, `ts.isPropertyAccessExpression`),
  which on 7.0.2 fails to typecheck against `lib/version`. 6.0.x is the bridge
  release both consume. *Closing:* raise to 7.x once typescript-eslint supports
  it, then either move the http-status test to `typescript/unstable/ast` /
  `unstable/ast/is` or drop its AST dependency. Running TS 7 side-by-side behind
  a `typescript-native` alias is the only interim route and is not worth the
  ~1s it saves on a 2.2s typecheck.

## Performance

- **Plain HTTP/1.1 exhausts a browser origin's connection pool at about six
  WebAgent tabs.** Browsers allow roughly six concurrent connections per
  origin for plain HTTP/1.1, shared across all tabs. Every WebAgent tab holds
  one long-lived SSE connection (for example when opened directly at
  `http://127.0.0.1:6800`), so around six open tabs consume the pool: further
  tabs' SSE connections and all tabs' REST requests queue, and the UI appears
  frozen. HTTPS through a reverse proxy or CDN serving HTTP/2 or HTTP/3 avoids
  this limit. *Closing:* move each browser profile's long-lived connection into
  a SharedWorker that owns one `watch` and fans out to tabs over MessagePort
  (planned with the browser migration to the feed model), or document HTTP/2
  as a deployment requirement.
- **A cold page load waits five serial round trips before it settles.** With a
  task hash: HTML → assets → `GET /config` (the bearer stream opens in parallel)
  → history + detail → snapshot. Server time is 1–7 ms per call, so this is
  round trips: through Cloudflare from the host (~50 ms RTT) the transcript
  appears at ~530 ms; a far client pays five times its RTT. Task switches take
  two rounds (history + detail, then snapshot) and are not affected.

  One of those rounds is historical: task loading has waited for `/config`
  since Root identity needed it (`413aab6`, no longer true after `203b921`).
  They stay because removing them is not free:

  - history read before the stream registers can miss events persisted in
    between, and the reconnect catch-up (`loadNewEvents` after the last seq)
    cannot recover them once a live event (e.g. a compaction summary) has
    advanced `lastEventSeq`;
  - an early `GET /tasks/:id` can start an agent warm-up whose config-option
    broadcast is sent once and missed; the snapshot does not restore the
    option schema, and `applySnapshot()` does not apply a rename made in that
    window;
  - continuations must be fenced by connection epoch *and* navigation
    generation (a task id misses A→B→A);
  - `/new`, `/clear` and `+` parse `agent:path` with the directory from
    `/config` at submission time, so a late directory turns a coordinate into
    a plain path.

  The reviewed shape, if this is ever worth it: on a cold hashed load only,
  start `/config` and a *provisional* history render beside the stream open;
  after `connected`, run the existing full load (history and detail, then
  snapshot) and replace the provisional render. The transcript appears two
  rounds earlier; settlement stays at six. *Closing:* cold-load latency on a
  real client matters enough to pay for the second history read and the
  replace step.

## Architecture debt

Layering that still mixes responsibilities after the single `TaskOps` command
surface landed. These are not defects; they are recorded so the next change in
these areas starts from the right split instead of adding to the mix.

- **Store carries domain rules, not only persistence.**
  `src/store/task-lifecycle.ts` (archive cuts cross-edge deliveries, writes the
  transcript, removes external links, queues `child_left`),
  `src/store/link-apply.ts` (apply rules, receipt CAS),
  `src/store/collaboration-messages.ts` (replay / conflict decisions) and
  `src/store/deliveries.ts` hold collaboration semantics that merely borrow the
  database transaction. Changing those semantics means changing Store, which
  Core and `host/local/` both treat as a trusted atomic unit; cross-instance
  structural operations (remote archive / restore, user delivery to a reachable
  non-edge target) are hard for this reason. *Closing:* when collaboration rules
  or cross-edge structural operations need to change, design the split first:
  rules move up to `host/local/` or Core, Store keeps transaction primitives
  and queries.
- **TaskManager mixes execution with collaboration policy.** `src/task/` runs
  ACP execution (bindings, turns, bash, rotation) and also owns collaboration
  rules (delivery drain, account / obligation settlement, reminders,
  `settleAgentUpdate`); `obligation-controller` is interleaved with execution
  state. `host/local/` now wraps it, but the two concerns still share one
  object. *Closing:* when collaboration rules need to evolve independently
  (for example `task_notify` or `task_decide`), design the split before adding
  to it.

## Deferred features (design decided, not scheduled)

- **An agent's output file has no automatic channel to a person — postponed,
  and the design changed.** The file-serving API already exists
  (`GET /api/v1/files/{info,list,content}` with a signed URL and an MIME-aware
  `Content-Disposition`: small images inline, everything else as a download),
  and `/view` is just its UI. So copying bytes into the attachment pipeline
  would add storage and quota pressure for a file that is already on disk.

  The chosen direction is a **reference**, not a copy: make a path in the
  transcript render as a link that opens `/view` for a preview or
  `files/content` for a download. Two candidate entry points — (a) egress-time
  recognition of paths in rendered text, verified with `files/info`, which needs
  no protocol change and works for agents that ignore `mcpServers`; (b) an
  explicit "this is my deliverable" declaration, which needs either the ACP
  `resource_link` content block (deferred) or a **session-scoped** tool.

  Recorded as a decision, not a defect: **do not** put an attach tool in the
  `task_*` control plane — those seven tools are coordination verbs (create,
  send, update, cancel, list, query, read), and handing a file to the person
  watching is a session action, not a task one. Copying into attachments stays
  as a later "save a durable snapshot" action, never the default.

  *Closing:* a transcript row whose file reference previews and downloads
  through the existing signed-URL path.

## Collaboration accounting limits

- **One account per parent→child edge, with no correlation id.** If a parent
  dispatches several requests before the child reports, they share one account.
  One `done` or `blocked` settles all of them, so the requester must infer which
  request the report answers from the child's prose and its own follow-ups.
  *Closing:* per-request correlation, deliberately deferred; reopen only with
  evidence that shared accounting causes wrong decisions.
- **Live delivery marks can be missed across a reconnect.** A
  `collaboration_delivery` SSE event is not persisted, and reconnect replay
  carries raw event rows without the egress-derived delivery state. A sender
  that disconnects between the send and the drain can keep `⋯` until a full
  reload, which reads the delivery row. *Closing:* persist or replay delivery
  status alongside the event, or accept the reload as the only truth.
- **A soft-deleted recipient with an active share keeps deliveries queued.**
  Soft deletion preserves the row for the share viewer, so the queued
  deliveries are not failed with `target_deleted` until the tombstone is
  reaped. They stay queued and are never claimed while the task is not live.
  *Closing:* fail queued deliveries when a task is tombstoned, or drop them
  when the share ends.
- **The replay deduper can duplicate a system-message row.** A system row
  loaded through REST history while the same live event is still queued on the
  SSE path can render twice, because the deduper keys only the live queue and
  not the replayed row. *Closing:* key both paths on message id, or drain the
  queue before applying a history page.
- **A configured agent that cannot start leaves its dispatch queued.** The
  delivery stays `queued` until the agent can be started; nothing fails or
  retries on a timer. No account opens and the source gets no notice, so only
  the sender's `⋯` mark shows it. *Closing:* start-failure handling that marks
  the delivery failed, if this proves common.
- **A turn the agent starts on its own is not a WebAgent turn.** When a harness
  wakes the agent without a prompt (a finished background command, a scheduled
  wakeup, idle compaction), its events are recorded and count as activity for
  the silence watch, but the Task is not marked busy, its turn end is not
  checked, a queued delivery can be handed over while it runs, and its final
  text is persisted only when the next turn starts. ACP has no portable signal
  for when such work ends. *Closing:* a standard ACP signal for agent-initiated
  turns.

## Accepted as designed

These are decisions, not debts. Reopen one only with new evidence.

- **Delegated turns are answered by the host, unattended.** The rule is an
  availability rule, not a security boundary: a dispatched Task must not stop on
  a button nobody will see. What actually constrains it is the agent's own mode
  and approval configuration, the dispatch wording, `task_cancel`, and the
  stored permission events. An agent can make any Task's turn unattended by
  messaging it, including one a person is watching.
- **`allow_always` may be answered, and its memory belongs to the agent.** The
  host stores no authorization state; a later human turn may therefore not be
  asked. Recorded in the audit, not revoked by the host.
- **`mode` classifies human turns only.** It decides whether *your own* turn is
  answered for you, never whether a dispatched child runs unattended.
