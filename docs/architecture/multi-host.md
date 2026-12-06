# Multi-host task collaboration

A Task id is an address, not an authorization grant. Each WebAgent instance owns
its SQLite database and any ACP process that executes its local Tasks. A host
connection carries requests between those owners without sharing storage or
copying execution state.

## Addresses and relation facts

`agent@host` is browser UI syntax, parsed at the UI boundary. Protocol requests
carry separate `agentId` and `host` fields. The hub resolves `host` from its
`[hosts.<name>]` configuration, sends the short agent id to that owner, and then
continues to address the created Task by its stable Task id.

`remote_tasks` records the cross-instance relation on both sides:

| Fact | Hub row | Owner row |
| --- | --- | --- |
| Local Task | parent id | remote-created Task id |
| Remote Task | child id | external parent id |
| Role | `child` | `parent` |
| Link name | configured host name | authenticated peer token name |

The owner Task remains a parentless archived top in its local tree. Local
`parent_id` structure is authoritative; the external relation is used when no
local parent exists. Links are durable decisions. Reachability is in memory
and never becomes a Task fact; there is no remote-child mirror.

Every host call authenticates with an owner-issued `api` token. There is no
separate host scope. The token has the owner's normal `api` capability; peer
semantics come from explicit request facts, durable relation rows, and the
authenticated token name. Per-Task protocol operations still verify the
relevant external-parent/child fact rather than treating the Task id alone as
authority.

There is no multi-host protocol version. The host-scope removal uses the
explicit cutover below; mixing old and new binaries or credentials is
unsupported.

## Addressing

REST task commands address any task solely by its Task id. Addressing follows
six principles:

1. **The path id finds the owning service.** Like any Task id, `:id` in
   `POST /api/v1/tasks/:id/create` means "find the service `N` that holds this
   task locally"; the new task becomes its child.
2. **`?host=` on create is interpreted by `N`.** Omitted creates locally on
   `N`; `?host=X` makes `N` place on its configured neighbor `X` by sending
   `POST /api/v1/tasks {parentId, …}` with no `X-WebAgent-Parents` header.
   `POST /api/v1/tasks` never routes: it creates on the receiving service
   (local parent if live locally, otherwise external parent on the caller's
   side).
3. **Routing knows only direct children.** Each service inspects only its own
   live local `tasks` and its own direct `remote_tasks` `child` edges — never
   global topology.
4. **Scope narrows first via `X-WebAgent-Parents`.** Incoming requests carry
   either no header (unscoped = all live local tasks) or a single task id
   `X-WebAgent-Parents: <rootId>` (scoped = `<rootId>`'s live local subtree).
   The service narrows to that scope before checking local hits or direct child
   edges:
   - target is live locally within scope → execute locally (terminal);
   - target matches a direct child edge within scope → forward directly to that
     edge;
   - otherwise → forward the exact request sequentially to each candidate child
     edge within scope, replacing `X-WebAgent-Parents` with that edge's child
     task id and authenticating with the per-hop peer bearer token.
   Browsers and external clients do not send `X-WebAgent-Parents`; services add
   and replace it automatically. Invalid, empty, whitespace-containing,
   comma-joined, or duplicate headers return `400 invalid_parents_scope` and
   never degrade to unscoped.
5. **Machine loops cannot form task loops.** Even when instances are mutually
   configured (`A ↔ B`) or form a ring (`A → B → C → A`), every hop moves
   strictly downward along the task parent-child DAG. Because `X-WebAgent-Parents`
   restricts each receiving hop to the subtree rooted at the child task on that
   edge, ancestor edges outside that subtree are excluded and any miss
   terminates in bounded hops with `404 task_not_routed`.
6. **No caching, no learning, no TTL, no probing, no hop header.** Every lookup
   reads local `tasks` and `remote_tasks` directly.

Forwarding down a ring. B holds `T` with child edge `T → X @ A`; A holds `X`
with child edge `X → Y @ B`. A request for an id `Z` that exists nowhere
terminates because each hop narrows the scope to a deeper subtree; the edge
that would lead back (`T → X`) starts at an ancestor outside the current scope.

```text
 Browser ──GET /tasks/Z/status──▶ B   no scope = all; Z not local; edge T→X@A
                                  B ──same request, Parents: X──▶ A   Z not in X's subtree; edge X→Y@B
                                  A ──same request, Parents: Y──▶ B   Z not in Y's subtree; no edges
 Browser ◀──404── B ◀──404── A ◀──404 task_not_routed── B
```

A hit ends the search: the executing service answers through its normal local
path, and every hop returns that response unchanged, including the relayed
response headers listed under the two-stage rules below.

```text
 Browser ──POST /tasks/T/prompt (op K)──▶ hub   T not local; edge P→R1 in scope; no ops claim
 hub ──same path + body bytes, op K, Parents: R1, hub bearer──▶ owner
                                         owner: T in R1's subtree → ops claim K → submitPrompt
 Browser ◀──202── hub ◀──202── owner     (hub wrote no ops row)
```

### Endpoint ownership and two-stage machine addressing

REST routes follow one ownership rule:

- **Task-targeted operations** live under `/api/v1/tasks/:id/...`; `:id` is
  both the operation target and the routing address.
- **Machine-level reads** (`GET /api/v1/agents`, `/api/v1/hosts`,
  `/api/v1/recent-paths`, `/api/v1/files/info`, `/api/v1/files/list`,
  `/api/v1/files/content`) stay at
  the top level and accept optional routing-layer query parameters
  `at=<taskId>` (locate the owning instance `N`) and `host=<neighbor>` (forward
  one hop from `N` to a neighbor configured under `N`'s `[hosts.*]`). `at` is
  only a location marker, not an operation target; the router strips `at` and
  `host` before local dispatch or stage-2 forwarding so business handlers stay
  unchanged.
- **Task creation** is a task action, `POST /api/v1/tasks/:id/create`: `:id`
  plays the role of `at` (locate `N`, the parent's owner) and `?host=` has the
  same meaning as above, except that the second stage is a placement `N`
  originates (it records the relation edge), not a byte forward. That second
  hop uses the instance-level `POST /api/v1/tasks`, which never routes and
  takes `parentId` only as data.

Two-stage addressing for a machine-level read, here the success path of a
directory listing on `X`, a neighbor of the instance `N` that owns task `T`
(one hop below the hub):

```text
Browser          Hub                  N (owns T)            X (in N's [hosts.*])
   |               |                      |                      |
   |-- GET ------->|                      |                      |
   |  files/list?path=/x&at=T&host=X      |                      |
   |               | T not local          |                      |
   |               |-- same URL --------->|                      |
   |               |  + X-WebAgent-Parents|                      |
   |               |                      | T local: this is N   |
   |               |                      | strip at, host       |
   |               |                      |-- GET -------------->|
   |               |                      |  files/list?path=/x  |
   |               |                      |  (no Parents header) |
   |               |                      |                      | local handler
   |               |                      |<-- status, body -----|
   |               |                      |  relayed headers     |
   |               |                      |                      |
   |               |<-- unchanged --------|                      |
   |<-- unchanged -|                      |                      |
```

Rules at each receiving instance (`handleMachineRouting` in
`src/http/task-routing.ts`):

- A malformed `X-WebAgent-Parents` scope is `400 invalid_parents_scope`.
- `at` names a task that is not live here within scope: forward the unchanged
  URL along candidate child edges (stage 1, same as task-addressed requests).
  No hit returns `404 task_not_routed`, unless a candidate gateway error was
  retained, which is returned instead (see the stage-2 gateway limit in
  [known-issues](../known-issues.md)).
- `at` names a live local task in scope, or `at` is absent: this instance is
  `N`. Strip `at` and `host`, keep every other parameter.
- No `host`: rewrite `req.url` and run the local handler unchanged.
- `host=X` not in `N`'s `[hosts.*]`: `400 host_not_configured`.
- `host=X` configured: one direct hop to `X` without `X-WebAgent-Parents`, so
  `X` sees an ordinary local request and cannot forward again. A terminal
  reply passes its status and body through, including `Content-Type`,
  `Cache-Control`, `Content-Disposition`, `X-Content-Type-Options`, and
  `Content-Security-Policy` when present. Failures map through the same mapper
  as stage-1 forwarding: network `502 host_error`, timeout `504 host_error`,
  a Bearer challenge `401` to `502 upstream_unauthorized`; a signed-resource
  `401` remains terminal.

**Miss vs. terminal and the `ops` seam.** Routing runs after authentication (or,
for the two signed-URL GETs, after the public-route whitelist) and
before `opsAdapter.handle` (`src/http/task-routing.ts` + `src/host/addressing.ts`).
Only the executing service claims and writes `ops` rows; forwarding hops reuse
the raw request body `Buffer` and raw URL unchanged so `ops` fingerprinting and
conflict detection (`409 op_conflict`) remain exact. A routing miss returns
`404 { code: "task_not_routed" }` before any business handler or `ops` write.
Once a task hits locally, its execution result (including sub-resource `404` or
business `503`) is terminal and passed back unchanged. Unreachable or errored
hops become `502 host_error`, hop timeouts `504 host_error`, and upstream `401`
Bearer credential rejections `502 upstream_unauthorized`. Without `X-Client-Op-Id`,
client disconnect aborts the in-flight hop and skips remaining edges; with
`X-Client-Op-Id`, an already-forwarded write completes on the owner and replays
identically.

**Task-bound operations use one owner path.** Reload, archive, unarchive,
attachment upload/download, attachment-bearing prompts, and collaboration
messages execute through the owner's ordinary local handler. Collaboration
still permits only the source Task's local parent and direct children; if the
target is not on that owner, the owner's terminal `404` is returned without
searching another branch. `DELETE` retains the same raw forwarding and durable
relation behavior.

**Signed content through the relay.** Images, attachments, and file content
are loaded by `<img>`, media, and download links that cannot carry a bearer
token, so they are public routes authenticated by an HMAC `sig`/`exp` that only
the signing instance can produce. The URL is minted by the owner at egress and
travels back unchanged; the entry instance routes it by the Task ID in the
path (attachments) or by `at`/`host` (file content) and never verifies or
re-signs it. Every hop buffers at most 64 MiB in each direction.

```text
Browser            Hub (entry)                    Owner of R1
   |-- read R1 events (bearer) ---------------------->| egress signs:
   |<------ /tasks/R1/attachments/a.png?exp&sig ------|   HMAC(owner secret,
   |                 |                                |        path:exp)
   |-- GET that URL ->| public route, no bearer:      |
   |   (no bearer)    | do not verify; R1 not local   |
   |                  |-- same URL, peer bearer ----->| verify sig with
   |                  |                               |   owner secret
   |                  |<-- 200 bytes + headers -------|   (peer bearer
   |<-- 200 ----------|   Content-Type, Cache-Control, |    never skips it)
   |                  |   Content-Disposition,        |
   |                  |   X-Content-Type-Options, CSP |
```

Failure shapes at the entry:

```text
owner reply                         entry returns
401 from the resource handler       401 unchanged (bad, expired, or
  (no WWW-Authenticate)               non-canonical signed URL; no bytes)
401 with WWW-Authenticate: Bearer   502 upstream_unauthorized (peer credential)
body over 64 MiB                    502 response_too_large (terminal)
request body over 64 MiB            413 at the hop that hits the cap; the
                                      next hop is never contacted
```

## Credential cutover

This is an operator cutover, not an online rolling upgrade. Run it once for
every configured edge, including any reverse edge.

1. **While both old services still run**, stop initiating new cross-instance
   writes and settle unknown synchronous writes. On the **owner (issuer)**,
   revoke the old token and issue an `api` token with the same name:

   ```bash
   curl --fail-with-body -X DELETE \
     -H "Authorization: Bearer $ISSUER_ADMIN_TOKEN" \
     "$ISSUER_URL/api/v1/tokens/$PEER_NAME"
   curl --fail-with-body -X POST \
     -H "Authorization: Bearer $ISSUER_ADMIN_TOKEN" \
     -H "Content-Type: application/json" \
     -d "{\"name\":\"$PEER_NAME\",\"scope\":\"api\"}" \
     "$ISSUER_URL/api/v1/tokens"
   ```

   On the **hub (caller)**, update the credential source that this host's
   `[hosts.*].token` points to with the returned token. It may be a file,
   keychain entry, or literal config value; use the form already configured.
   Confirm no abandoned old host token remains on the owner. Repeat for every
   live edge, including the reverse edge.

2. On **both machines**, stop the service and install the complete new package
   or full checkout build, not an individual file:

   ```bash
   systemctl --user stop webagent
   npm install --global --force "$WEBAGENT_PACKAGE_TGZ"
   ```

3. If the release requires a database reset, follow the
   [storage reset policy](../schema.md#pre-10-reset-policy) on both machines
   before starting them. Keep the updated `auth.json` and credential sources.

4. On the **hub (caller)**, confirm each real credential source is updated. On
   **both machines**, start the service, owner first. Then verify every edge
   from the caller and confirm the issuer exposes no `host`-scoped rows:

   ```bash
   systemctl --user start webagent
   curl --fail-with-body -H "Authorization: Bearer $CALLER_ADMIN_TOKEN" \
     "$CALLER_URL/api/v1/hosts"
   curl --fail-with-body -H "Authorization: Bearer $ISSUER_ADMIN_TOKEN" \
     "$ISSUER_URL/api/v1/tokens"
   ```

The `systemctl` examples are for systemd; use the platform's equivalent service
commands. Credential rotation alone does not require draining the link queue:
persisted entries continue from their original cursors if the databases are
retained. A database reset discards the queue and cursors.

## Three paths for every remote call

A hub talks to an owner in three transport roles, all opened by the side that
holds the edge's parent. Anything that changes collaboration state and must
not be lost travels on the **link**; commands are **requests**; live task frames
use one `linked-tasks` reader per configured peer. That peer also keeps an
independent `link` reader, so it uses two streams without per-edge fan-out.

```text
 hub (holds the parent)                                   owner
  |== link ---- GET /events/stream?source=link&after=N ====>|  durable entries, replayed from N
  |-- link ---- POST /link/entries ------------------------->|  outbox push, op id, receipt
  |== live ---- GET /events/stream?source=linked-tasks =====>|  task frames under delegated roots
  |-- request - REST + X-Client-Op-Id (shared/sync/http) -->|  commands and reads

 one handler serves every source: bearer auth, one heartbeat, hash revocation
 browser ------ GET /events/stream?source=tasks ----------> its own instance
```

| Path | Guarantees | Result on failure |
| --- | --- | --- |
| link | committed locally first; delivered once, in order; outcome comes back as a receipt | stays queued; resumes after reconnect |
| request | one call, three results: success, rejected (owner `4xx`), unknown (network, timeout, `5xx`, unreadable body) | rejected is returned; unknown is retried only when the operation has an op id, otherwise returned |
| live tasks | lossy task frames plus durable `feed`/`pos`; upstream continuity loss requests recovery | linked peers receive root resync; the server closes `tasks` streams and browsers reconnect through normal EOF recovery |

## Single HTTP request primitive

All server-side outbound HTTP requests compose over one platform-neutral
primitive, `sendSyncHttp` (`src/shared/sync/http.ts`). It takes a full URL,
method, headers, optional raw byte body (`Uint8Array`), and a single
`AbortSignal`, enforces `redirect: "error"`, and returns the unread standard
`Response` (or throws the transport error). It does not resolve credentials,
classify statuses, retry, read bodies, start timers, or know WebAgent headers.
Direct network primitive usage outside `src/shared/sync/` is forbidden by the
built-in `no-restricted-globals` and `no-restricted-properties` ESLint rules
(`eslint.config.js`). The rules cover the Web network globals, not Node
`http`/`https` or `undici` imports, and catch the natural ways of writing a
request, not deliberate evasion. Browser visibility and pagehide transports
retain only their explicitly documented 14b ratchet disables.

```text
 REST request, target    MCP tool / hub-internal      link push            link outbox read
 not on this instance    command (create placement,   (link-sync)          (SyncFeedConsumer)
        |                cancel, delete, status,          |                      |
        |                read, agents)                    v                      |
        v                       |                     SyncOutbox                 |
 routing layer                  v                       one entry, same          |
 (host/addressing.ts)      writes: caller creates       op id until handoff      |
   planRoute, candidate      op id; reads: none           |                      |
   edges, multi-hop        credentials (lifecycle:        |                      |
   gateway translation       once, before fence)          |                      |
   (401->502, ...)              +------------+------------+                      |
 forward.ts                                  v                                   |
   one attempt per edge,            sendSyncRequest                    credentials under
   one hop timer, no retry            reuses op id on retry,           feed signal, then
        |                             beforeSend, attempt signal       own 8s timer
        |                                    |                                   |
        +------------------+-----------------+-----------------------------------+
                           v
          shared/sync/http: sendSyncHttp(url, method, headers, body, signal)
            one fetch, redirect: error, returns unread Response
            no credentials, no timers, no classification, no retry
                           |
                           v
                         owner
```

Three layers compose over `shared/sync/http`, each keeping its own rules:

- **Routing-layer forwarding**: `src/host/addressing.ts` handles
  candidate-edge fan-out, multi-hop `X-WebAgent-Parents` replacement, and
  gateway error translation (Bearer `401 → 502`, timeout `→ 504`, network
  `→ 502`);
  `src/host/remote/forward.ts` makes one raw-byte passthrough attempt per edge.
  One per-hop timer (`REMOTE_TIMEOUTS.forwardHop`, 30s)
  starts before credential resolution and covers credential fetch, HTTP send,
  and response body read; disconnect is honored before/during credential
  resolution for all requests, and in-flight only when `X-Client-Op-Id` is
  absent.
- **Bounded relay bodies**: routing-owned request bodies and every forwarded
  response body share the fixed 64 MiB `MAX_RELAY_BODY_BYTES`. The reader
  counts delivered bytes, stops before buffering over the cap, cancels or drains
  the remaining stream, and returns `413 request_too_large` for an incoming
  request or a terminal `502 response_too_large` JSON for an oversized owner
  response. Local handlers that do not give their body to the router retain
  their resource-specific streaming and upload policies.
- **`HostConnection` commands (`src/host/remote/connection.ts`)**: compose over
  `sendSyncRequest` (`shared/sync/request`) and `shared/sync/http` directly —
  never through the routing layer's gateway translation (which would rewrite
  owner `401`/`404` responses or shift generation fences). Lifecycle mutations
  (`create`, `cancel`, `delete`) resolve credentials once up front before
  `beforeSend` and retries (`REMOTE_TIMEOUTS.lifecycleCommand`, 8s per attempt,
  excluding credential resolution). Reads and directory lookups resolve
  credentials inside `transport.send` under the attempt signal
  (`taskStatus` 2s, `commandRead` 8s, `agentProbe` 40s).
- **Link push and outbox read (`src/host/remote/connection.ts`)**: push runs
  through `SyncOutbox` / `sendSyncRequest` (`linkPush`, 8s including credential
  resolution); outbox catch-up read resolves credentials under the feed signal
  and then starts an independent 8s timer (`linkOutboxRead`), rejecting
  `401`/`403` as `unauthorized` before reading the response body and mapping
  2xx body read failures to `invalid_response`. Link live replay uses
  `source=link` on the unified bearer SSE endpoint.

Per-operation timeouts are centrally registered in
`src/host/remote/timeouts.ts` (`REMOTE_TIMEOUTS`) with each operation's value,
credential-budget inclusion, and rationale; values are intentionally per-policy
rather than unified.

### Routing-layer body-opacity invariant

The routing layer (`src/http/task-routing.ts`) routes strictly by URL and
request headers and does not parse request body fields (it buffers raw bytes
only to resend them unchanged across candidate edges).

Unscoped write requests carrying `X-Client-Op-Id` may hit a completed local
result in `src/http/ops-adapter.ts` before `planRoute` and replay locally; that
check hashes raw request bytes for idempotent replay and is byte passthrough,
not body-field addressing.

No body field is parsed by the router: writes are buffered only for exact-byte
replay or forwarding.

## Idempotent operations

All `/api/**` state-changing HTTP requests (`POST`, `PUT`, `PATCH`, `DELETE`)
share one honest wire contract for `X-Client-Op-Id` (single physical header,
1..128 chars; omitted runs without buffering; empty, overlong, or duplicated
headers return `400 invalid_op_id`):

- **Rejected (`400 op_id_not_supported`)**: `POST /api/v1/tokens`,
  `POST /api/v1/tasks/:id/attachments`, and
  `POST /api/v1/agents/:agentId/probe`
  (one-time credentials, streaming multipart upload, and live in-memory capability probes).
- **Bypassed (fact-based primary keys)**: `POST /api/v1/tasks` and
  `POST /api/v1/tasks/:id/create` (`TASK_CREATE_NAMESPACE`), `POST /api/v1/tasks/:id/messages`
  (`COLLABORATION_MESSAGE_NAMESPACE`), and `POST /api/v1/link/entries`
  (envelope `entry_id`).
- **Default (`ops` table, 24h TTL)**: every other `/api/**` write route enters
  the HTTP `ops` adapter (`src/http/ops-adapter.ts` + `src/store/ops.ts`),
  keyed by `opIdentity(OPS_NAMESPACE, caller, opId)` with SHA-256 request
  fingerprint `method + "\0" + url + "\0" + rawBodyBytes`. Concurrent
  duplicates coalesce in memory (`inFlight` takes precedence over DB TTL);
  mismatched fingerprints return `409 op_conflict`; crash-orphaned `pending`
  rows return `409 op_aborted`; finalized responses persist synchronously via
  `ops.complete` before writing to any socket.

Outside the existing fact-based create and collaboration paths, `opId` stays at
the HTTP wire boundary — `TaskOps`, `TaskManager`, `Store`, and MCP tools take
no new `opId` parameters. A forwarded write is scoped on the owner by the
authenticated peer token name plus `opId`, not by the original browser caller:
two different callers behind one hub therefore share that forwarded idempotency
scope. On hub → owner hops, `HostConnection.cancelTask` and
`HostConnection.deleteTask` each generate a single-hop `randomUUID()`, re-run
their `beforeSend` fence before every HTTP send (stopping as `unknown` if a
retry fence fails after an initial unknown attempt), retry up to 2 times on
unknown outcomes, and classify owner `409 op_aborted` or any post-unknown `4xx`
as terminal `unknown`.

```text
 client / hub                                      server / owner (ops adapter)
  |-- write /api/...  X-Client-Op-Id: U ---------->|  auth + /tokens admin gate (401/403)
  |                                                 |  read full body -> key, fingerprint
  |                                                 |  ops.claim(key, fp) -> new (status=NULL)
  |      x  client timeout -> retry same U          |  register inFlight; run handler
  |-- write /api/...  X-Client-Op-Id: U ---------->|  inFlight hit (same fp) -> await promise
  |                                                 |  handler finishes -> ops.complete(key, res)
  |<------------------------ stored response ------|  write finalized response to both sockets
  |                                                 |
  |-- later retry within 24h (same U, same fp) --->|  ops.claim -> replay (handler not run)
  |<------------------------ stored response ------|  (different fp -> 409 op_conflict;
                                                    |   crash before complete -> 409 op_aborted)
```

For fact-based task creation, a created Task's id is derived from the op id:

```text
 taskId = opIdentity(TASK_CREATE_NAMESPACE, caller scope, opId)   UUIDv5, computed by the owner
 caller scope = token:<token name> | agent:<parent Task id>
```

```text
 hub                                              owner
  |-- POST /tasks  X-Client-Op-Id: K ------------>|  id = opIdentity(TASK_CREATE_NAMESPACE, token:hubA, K)
  |      x  response lost (unknown)               |  writes Task id + parent row (one tx)
  |-- POST /tasks  X-Client-Op-Id: K (retry) ----->|  Task id exists, same parent edge + agent
  |<----------------------- 201, same Task id ----|  nothing written; current Task returned
  | record child edge (already there: no-op)      |
```

A replay compares the Task's current parent edge or link and its current
agent binding with the request; it returns the Task as it is now, so a later
rename does not turn a retry into a conflict, but a later move does, and so
does a rebind when the request named its agent (peer create always does). A different parent or agent under the same op id is
`409 create_op_conflict`; a soft-deleted Task is `404 target_deleted`. A Task
hard-deleted inside the retry window is recreated by a replay (see Known
issues). Link pushes follow the same rule: the inbound delivery id is the
outbox entry id.

A REST collaboration message (`POST /api/v1/tasks/:sourceTaskId/messages`)
derives its Message id the same way, but from a fixed namespace instead of the
Root id, because Root exit rotates the Root id while archived Tasks can still
message each other:

```text
 with X-Client-Op-Id:  messageId = opIdentity(COLLABORATION_MESSAGE_NAMESPACE, token:<authenticated token name>, opId)
 without the header:   messageId is random (no replay)
```

```text
 browser (@ send)                                  server
  |-- POST /api/v1/tasks/S/messages --------------->|  auth (401/403), X-Client-Op-Id (400),
  |     X-Client-Op-Id: K                           |  body shape (400)
  |                                                 |  one tx: source S live (404); no row for
  |                                                 |    messageId; target live (404), not
  |                                                 |    self (400); insert Message + Delivery
  |                                                 |  source activity, source SSE
  |      x  202 {ids, queued, clientOpId: K} lost <-|  then start drain
  | attempt unknown: retry with the same K          |
  |-- POST /api/v1/tasks/S/messages --------------->|  auth, X-Client-Op-Id, body shape again
  |     X-Client-Op-Id: K                           |  one tx: source S live (404); row exists,
  |                                                 |    same source/target/body (else 409)
  |<-- 202 {same ids, current status, clientOpId} --|  nothing written; no activity, SSE, drain
  | post() resolved: accepted                       |
```

The stored source, target, and verbatim body are compared before any target
check, so a known op id with different content is `409` even if the target is
now gone. A present but empty or over-long op id is `400`; no header keeps the
non-idempotent path. Every attempt, retries included, passes authentication and
the header and body checks first.

The browser sends through the shared `post()` helper. A resolved `post()` (a
`2xx` whose body parsed) is acceptance; a `4xx` on the first attempt is a
definite rejection. Any other failure (network error, the request deadline,
`5xx`, an unreadable success body) is unknown; with an op id it is retried up
to twice with the same id, without one it is returned. Once an attempt was
unknown, a later `4xx` leaves the whole send unknown, because it cannot prove
the earlier attempt did not commit.

Replay recovers the acceptance only. If the process stops after the commit but
before the source activity update, source SSE, or drain, replay does not redo
them; the queued delivery waits for an ordinary drain. All other `/api/**`
write routes (outside the three rejected endpoints and three fact-based routes)
are protected at the HTTP entry by the 24h `ops` table (see
[Known issues](../known-issues.md)).

## Link transport

### Principles

- **One transport per link, symmetric on both sides.** Every instance has the
  same three parts for each link: an outbox, one inbound apply, and one receipt
  primitive. Only *who dials* differs: the dialer pushes its outbox and pulls
  the peer's; the dialed side serves both requests.
- **Business state lives only in `deliveries`.** Messages and reports are
  written as `message` + `delivery` exactly like local collaboration; the
  outbox only carries them.
- **Outbox rows are immutable.** Progress in either direction is a per-link
  cursor, never a row update.
- **No acknowledgements, no skip markers.** The puller remembers its own
  position; business outcomes travel back as receipts.
- **Deduplicate by persisted facts.** A replayed entry is recognized by the
  delivery it already produced, not by a separate operation log.

### Link identity

A link is identified inside an instance by `(remote_role, remote_host)`. Each
side names the other in its own namespace; the two names are never exchanged
or compared.

```text
 hub instance                                    owner instance
 config  [hosts.webagent2] token=<T>             token table  name="hubA", hash(T)

 remote_tasks                                    remote_tasks
 local  remote  role    remote_host              local  remote  role    remote_host
 P      R1      child   webagent2                R1     P       parent  hubA

 link = (child, "webagent2")                     link = (parent, "hubA")
        "I dial it"                                     "it dials me"
```

The hub writes its configured host name; the owner writes the name of the host
token that authenticated the create request, in the same transaction as the
external-parent row. Every host route selects the link from the authenticated
token name and never from a client-supplied name.

Because the two namespaces are independent, one instance can hold a dial-out
link and a dial-in link with the same text. They are still two links with
separate outbox partitions and cursor rows:

```text
 instance X
   (child,  "Y")   X dials Y; "Y" is X's config name      -> partition A, cursor row A
   (parent, "Y")   Y dials X; "Y" is a token X issued     -> partition B, cursor row B
```

An edge always uses the link on which its remote Task was created. URL,
connection state, and the external Task id never reselect a link.

### Per-link structure

```text
          hub (dialer)                                     owner (dialed)
 +-------------------------------------+         +-------------------------------------+
 | outbox (child,"webagent2")          |  PUSH   | inbound apply                       |
 |   immutable rows, pos / prev        |-------->|   dedup: (link, entry id)           |
 |                                     |   202   |   -> inbound delivery + receipts    |
 | cursor.pushed_pos  <----------------|---------|                                     |
 |                                     |         |                                     |
 | inbound apply                       |  PULL   | outbox (parent,"hubA")              |
 |   -> inbound delivery + receipts    |<--------|   immutable rows, pos / prev        |
 | cursor.applied_pos (same tx)        | watch / |                                     |
 |                                     |  read   |                                     |
 | receipt loop (local, same tx):      |         | receipt loop (local, same tx):      |
 |   inbound delivery state change     |         |   inbound delivery state change     |
 |   -> append receipt to own outbox   |         |   -> append receipt to own outbox   |
 +-------------------------------------+         +-------------------------------------+
```

| Part | Stored in | Meaning |
| --- | --- | --- |
| outbox | `outbox` | Ordered, immutable entries this instance sends on one link. `pos` is the SQLite rowid; `prev` is the previous `pos` of the same link, `0` for the first entry; both are fixed in the insert transaction. |
| `applied_pos` | `outbox_cursors` | How far this instance has applied the peer's outbox (pull). Advanced in the same transaction as the business write. |
| `pushed_pos` | `outbox_cursors` | Processed push prefix in this instance's outbox (`202`, receipt, authenticated rejection, or local skip after offline handoff timeout). Unused on a link this instance does not push. |
| business state | `deliveries` | `queued` / `delivered` / `failed` plus reason, for local, outbound, and inbound collaboration alike. |

A wire entry is `{id, category, data}` plus its `pos` / `prev` on a feed.
`category` is `message`, `report`, `receipt`, or `notice`; the envelope is a
schema-derived discriminated union (`src/shared/link-envelope.ts`).

### Push: hub to owner

The hub's outbox pump sends the entries after `pushed_pos`, one at a time, in
order. The operation id is the entry id. The owner handles a push in this
order:

1. The HTTP layer authenticates the peer's `api` token; its name selects the link.
2. Parse and canonicalize the envelope. Invalid input is an explicit `400`.
3. Look for the persisted fact. For a message or report, that is the inbound
   delivery with the same `(link, entry id)`: identical canonical content
   rebuilds the original `202`; different content is `409`. For a receipt, it
   is the original outbound row named by the receipt; the delivery CAS is
   idempotent.
4. Only when no fact exists, inspect the current Task and apply.

`202` means *durably applied*, including a definite failure. It does not mean
the agent has seen the message.

```text
 hub                                              owner
  |  pushed_pos = 4                                 |
  |-- POST entry U (pos 5), op = U ---------------->|  no fact for U: apply
  |<-------------------------------------- 202 -----|  inbound delivery U (queued)
  |  pushed_pos = 5, send pos 6                      |
  |                                                  |
  |-- POST entry V (pos 6) ------------------------->|  apply V
  |      x  response lost                            |
  |-- POST entry V again (same op) ----------------->|  fact for V exists, same content
  |<-------------------------------------- 202 -----|  rebuilt, nothing written
  |  pushed_pos = 6                                  |
  |                                                  |
  |-- POST entry W (pos 7) ------------------------->|  apply W, claim W at a turn boundary
  |      ... response held                           |  receipt(W: delivered) in owner outbox
  |<========= PULL: receipt(W) =====================|
  |  receipt for the head: pushed_pos = 7            |
  |  late 202 / 4xx for W: ignored                   |
```

| Push outcome | `pushed_pos` | Entry |
| --- | --- | --- |
| exact `202` | advances to this entry | handed off |
| receipt for the head arrives first | advances to this entry | handed off |
| owner rejection with a link `code` (`link_op_conflict`, `link_protocol_error`) of a message or report | advances | referenced delivery becomes `failed` |
| owner rejection of a receipt | does not advance | kept; logged as a link fault |
| any other `4xx` (no link `code`, e.g. a proxy `404`) | does not advance | kept; logged as a link fault |
| credential failure (`401`, `403`) | does not advance | kept; retried with the same op id once authorization recovers |
| network error, timeout, `5xx` | does not advance | kept; bounded backoff, same op id |

Push failures are logged; they never change the host's reachability state, which only the watch owns. After a restart the pump resumes after `pushed_pos`. Re-pushing an entry the
owner already accepted is safe: step 3 replays its `202`.

### Pull: owner to hub

The hub opens one `watch(after = applied_pos)` per configured owner. The owner
registers the subscription first, then pages committed entries after `after`
from its outbox and keeps one serial pump for later commits, so catch-up and
live delivery have no gap between them. Heartbeats keep the stream alive.

```text
 hub  applied_pos = 5                              owner
  |-- watch(after = 5) ----------------------------->|  register, then page
  |<-------------------------- entry pos 7, prev 5 --|
  |  prev == applied: apply 7, applied = 7 (one tx)  |
  |<-------------------------- entry pos 9, prev 8 --|  (pos 8 was lost, e.g. a frame
  |  prev 8 != applied 7: gap                        |   on a stream that was replaced)
  |-- read(after = 7) ------------------------------>|
  |<--------------------------------- [8, 9] --------|
  |  apply 8, applied = 8; apply 9, applied = 9      |
  |<-------------------------- entry pos 9, prev 8 --|  overlap
  |  pos <= applied: ignore                          |
  |      x  stream drops; owner commits 10, 11       |
  |-- watch(after = 9) ----------------------------->|
  |<-------------------- 10 (prev 9), 11 (prev 10) --|
```

Consumer rule (one implementation in `src/shared/sync/feed.ts`):

```text
 receive entry e                  (applied = durable local position)
   e.pos <= applied            -> ignore overlap
   e.prev == applied           -> apply; commit applied = e.pos with the business write
   otherwise                   -> read(after = applied) page by page until e is
                                  applicable or covered
 new watch generation          -> frames, reads, and retries of the old one are void
 temporary apply failure       -> stop on that entry, back off, re-read; never skip
 protocol error                -> stop this link's reconnect; applied unchanged
```

### Inbound apply

Push and pull call the same apply with the authenticated link and envelope:

| Category | Apply |
| --- | --- |
| message, report | Write `message` + inbound `delivery` (`queued`) carrying the source link, entry id, category, and the sender's label snapshot; then local drain delivers it like any collaboration message. |
| receipt | CAS the sender delivery referenced by the original entry; never becomes agent work and never produces another receipt. |
| notice | Owner parent outbox → hub child feed only (rejected on owner push as `link_protocol_error`). If `sourceTaskId` is live and linked to `targetTaskId` on this link, writes the 5-field `task_outcome_notice` audit event and a system delivery (without inbound source, so no receipt) in the same transaction as `applied_pos`; otherwise skips while advancing `applied_pos`. |

| Outcome | Durable effect | Transfer progress |
| --- | --- | --- |
| persistent receive | business write | advances (`applied_pos`, or the push replay fact) |
| definite failure: target Task missing (`target_deleted`) or the referenced relation does not exist here (`link_mismatch`, e.g. the owner created R1 but the hub never recorded the child edge) | `message` + inbound delivery written directly as `failed`, plus its receipt | advances; does not block later entries |
| temporary failure | rolled back | does not advance; retried serially |
| protocol error: invalid envelope or unknown category | nothing | does not advance; push returns `400` with `code: "link_protocol_error"`, pull stops the link |

Apply returns post-commit effects (drain a Task, publish a delivery status,
wake the outbox, move `pushed_pos`). They run only after the transaction
commits; replays return no effects. ACP never starts inside the transaction.

### Deliveries and receipts

```text
                     claim at a turn boundary
        queued  ----------------------------------->  delivered
          |                                               |
          | resume failure, clear, Task deleted,          | ACP rejects the prompt
          | archive edge cut, target missing              |
          v                                               v
        failed  <------------------------------------------
        (terminal)
```

- On the **receiving** instance, every real transition of an inbound delivery
  appends exactly one receipt `{originalEntryId, status, failureReason?}` to
  the source link's outbox in the same transaction. All write points use one
  primitive: claim, ACP rejection, resume failure, clear or rebind, delete,
  share reaper, empty-Task GC, and archive.
- On the **sending** instance, a receipt CASes the delivery that the original
  outbox row points to, along the same edges. `failed` is terminal; repeated,
  late, or non-advancing receipts are consumed without change. The winning
  first-failed CAS (from receipt, authenticated push rejection, or offline
  handoff timeout T) atomically writes the sender's `task_outcome_notice` audit
  event and system delivery in the same transaction; the receiver never emits a
  delivery-failure notice for inbound deliveries and only silently closes a
  matching external obligation account.
- **Outbox-owned deliveries** (the sender side of a message or report) belong
  to the transport: local claim, drain, archive cut, clear, resume, delete,
  reaper, and GC skip them. Only receipts, authenticated rejection, and the
  hub's offline handoff timeout T (`limits.remote_delivery_timeout`, default 10
  minutes; applies only to unhanded-off `message` entries while no watch is
  online, never to receipts or notices) change their state. Timed-out messages
  are locally skipped in `pushed_pos` only when they form the contiguous head
  prefix (never skipping past an unhanded-off receipt).

Round trip of a message:

```text
 hub                                   owner                                R1
  | tx: message U + delivery U(queued)   |                                   |
  |     + outbox entry U                 |                                   |
  |-- PUSH U --------------------------->| tx: inbound delivery U(queued)    |
  |<---------------------------- 202 ----|                                   |
  | pushed_pos -> U                      |-- drain at turn boundary -------->|
  |                                      | tx: U queued -> delivered          |
  |                                      |     + receipt(U, delivered)       |
  |<== PULL receipt(U) ==================|                                   |
  | tx: delivery U queued -> delivered   |                                   |
  |     + applied_pos                    |                                   |
```

Round trip of a report, the mirror image:

```text
 hub                                   owner                                R1
  |                                      |<-------- task_update(done) -------|
  |                                      | tx: message R + delivery R(queued)|
  |                                      |     + outbox entry R              |
  |<== PULL R ===========================|                                   |
  | tx: inbound delivery R(queued)       |                                   |
  |     + applied_pos                    |                                   |
  | drain to P; R queued -> delivered    |                                   |
  |   + receipt(R, delivered)            |                                   |
  |-- PUSH receipt(R) ------------------>| tx: delivery R queued -> delivered|
  |<---------------------------- 202 ----|                                   |
```

### Failure notices: one source

A failed agent message is reported by the instance that **sent** it, in the
same transaction as the first `failed` transition of its sender delivery. The
receiving instance only closes a matching account, silently.

```text
 P → R1 message rejected on the owner (the mirror R1 → P works the same way)

 hub (P)                                owner (R1)                         R1 agent
  |                                       | inbound U queued                  |
  |                                       |-- drain at turn boundary -------->|
  |                                       | tx: U queued -> delivered          |
  |                                       |     + receipt(U, delivered)        |
  |                                       |<---- ACP rejects the prompt -------|
  |                                       | tx: U delivered -> failed          |
  |                                       |     + receipt(U, failed)           |
  |                                       |   account for edge P→R1 open?      |
  |                                       |   yes: close it, no notice         |
  |<== PULL receipt(U, delivered) ========|                                   |
  | tx: U queued -> delivered             |                                   |
  |<== PULL receipt(U, failed) ===========|                                   |
  | tx: U delivered -> failed  (first)    |                                   |
  |     + audit task_outcome_notice on P  |                                   |
  |     + system delivery to P            |                                   |
  |     + applied_pos                     |                                   |
  | after commit: drain P (wakes P)       |                                   |
  |                                       |                                   |
  | a later or repeated receipt for U:    |                                   |
  |   consumed, no transition, no notice  |                                   |
```

The four sender-side entries that can produce the first `failed` share one
Store helper, called only from the winning CAS:

```text
 receipt(failed) on push apply  ─┐
 receipt(failed) on pull apply  ─┼─► CAS sender delivery -> failed ─► same tx: audit + system delivery
 authenticated push rejection   ─┤        (only the winner)              (agent messages and reports only;
 offline handoff timeout T      ─┘                                        sender Task deleted: status only)
                                           after commit: drain, broadcast
```

### Obligation notices over the feed

`no_update`, `no_activity`, and `target_removed` are produced where the account
lives. When R1's account source is its external parent P, the owner writes a
`notice` entry into the parent link's outbox; it travels only owner → hub and
never produces a receipt.

```text
 hub (P)                                owner (R1)
  |                                       | account P→R1 open
  |                                       | R1 ends two turns without task_update
  |                                       | emitObligationNotice(no_update)
  |                                       |   source is R1's external parent:
  |                                       | tx: outbox notice N {source P, target R1,
  |                                       |       reason, message, targetLabel}
  |<== PULL notice N =====================|
  | P live and linked to R1 on this link? |
  |   yes: tx: audit task_outcome_notice  |
  |            + system delivery to P     |
  |            + applied_pos              |
  |        after commit: drain P          |
  |   no:  tx: applied_pos only           |
```

When R1 leaves P through delete or unarchive, `child_left` carries the
relationship change and replaces a separate owner `notice(target_removed)`
for that account. See [When a remote child leaves](#when-a-remote-child-leaves).

### Offline handoff timeout T

Only the hub pusher times out, and only agent messages it has not yet handed
off. Handed-off messages wait for their receipt; receipts and notices never
time out.

```text
 a hub outbox message, as the pusher sees it

            push -> 202, or its receipt arrives first
   unhanded ─────────────────────────────────────────►  handed off ──► delivered / failed
   (queued)                                               (by receipt only, no timer)
      │
      │ no usable watch, and now >= max(queued_at, offlineSince) + T
      ▼
   failed  (remote_handoff_timeout; P notified: "handoff not confirmed")
      │
      │ pushed_pos reaches it (T's own tx if it is the head, otherwise the
      │ tx that hands off the entry before it)
      ▼
   absorbed: the same transaction that moves pushed_pos onto or past the
            entry before it also moves past this one (never past an unhanded
            receipt); after commit any in-flight attempt is voided
```

```text
 offlineSince (in memory)
   set    when the watch is unusable (never connected, EOF, network failure,
          protocol stop, watchdog) and unhanded work exists
   kept   across redials
   clear  on a watch handshake of the current generation
   reset  on process restart (counts from start)

 timer: one per pusher, at the earliest deadline; re-checks now >= deadline,
        offline, cursor, and queued before failing; a failed T transaction
        commits nothing and is retried no sooner than 1s
```

## The loop at a glance

P is a Task on the hub; R1 is its child created on the owner. Each instance
keeps one `remote_tasks` row for the edge and its own outbox and cursors per
link.

```text
 P (hub agent)          hub server                         owner server              R1 (owner Task)
   |                        |                                   |                         |
 0 link up (once per owner, not per Task)                       |                         |
   |                        |== watch(after = applied_pos) ====>|  catch-up, then live     |
   |                        |   connected = handshake ok        |                         |
 1 create                   |                                   |                         |
   |-- task_create -------->|-- request: POST /tasks, op K ---->| tx: R1 (id from K)      |
   |                        |<------------------- 201 R1 -------|     + parent row        |
   |                        | tx: child row + Created task row  |  no ACP until first turn|
   |<------------ R1 id ----|                                   |                         |
 2 list / read              |                                   |                         |
   |-- task_list ---------->|-- request: GET status (parallel, ~2 s) -->|                 |
   |<-- family + remote ----|   unreachable if the read fails or the watch is down        |
   |-- task_query/read ---->|-- request: GET /tasks/R1/events ->|  pure read            |
 3 dispatch                 |                                   |                         |
   |-- task_send R1 ------->| tx: message U + delivery U(queued)|                         |
   |<- {accepted: true} ----|     + outbox entry U              |                         |
   |                        |== PUSH U ========================>| tx: inbound delivery U  |
   |                        |<=========================== 202 ==|-- drain at boundary --->| account opens
   |                        |<== WATCH receipt(U, delivered) ===|                         |
 4 report                   |                                   |<--- task_update(done) --|
   |                        |                                   | tx: message R + delivery|
   |                        |<== WATCH R =======================|     R + outbox entry R  |
   |                        | tx: inbound delivery R + applied  |                         |
   |<--- drain wakes P -----|== PUSH receipt(R, delivered) ====>|                         |
```

## Create

MCP `task_create`, REST `POST /api/v1/tasks/:id/create`, and REST
`POST /api/v1/tasks` share the same Core command with fact-based idempotency
(`opId` from `X-Client-Op-Id` or MCP). The two REST entries differ only in
addressing and in whether an external parent is allowed.

- **`POST /api/v1/tasks/:id/create`** (clients): `:id` is addressed via D2 to
  the service `N` that holds the parent locally, with the ordinary single-task
  routing statuses (a parent found nowhere, or a tombstone, returns
  `404 task_not_routed` with zero writes). The body has no `parentId` or
  `host`.
  - **No `?host=`:** `N` creates the child locally with a local `parent_id`;
    intermediate forwarding hops record no edge.
  - **`?host=X`:** `N` places the child on its configured neighbor `X` via
    `HostConnection.createTask` (8-second timeout, up to 2 bounded retries on
    unknown with the same op id), sending `POST /api/v1/tasks {parentId, …}`
    with `N`'s bearer credential for `X` and **no** `X-WebAgent-Parents` header
    (the parent id is not local on `X`). **Only `N`** records the symmetric
    `child` edge after receiving a `201` with `parentId: null`; intermediate
    hops return the response unchanged and record no edge. A blank `?host=`
    returns `400 invalid_remote_host`.
- **`POST /api/v1/tasks`** (instance-level): never routes and ignores
  `X-WebAgent-Parents`; the body has no `host`. A live local `parentId` becomes
  a local parent, an omitted one means Root, a local tombstone is refused
  (`400`), and any other `parentId` becomes an external parent owned by the
  authenticated caller token name (eager ACP `session/new` through the same
  execution path as a local create, atomic Task + real execution binding +
  creation anchor + `parent` relation).

Only the instance-level entry allows an external parent, so an ordinary client
create whose parent is missing returns `404 task_not_routed` instead of
creating an orphaned external task. MCP `task_create` always creates under the
calling Task; omitting `host` or passing `null` creates on the caller's
instance.

```text
 no ?host=: create next to the parent (T on owner)
   Browser ──POST /tasks/T/create──▶ hub ──same request, Parents: R1──▶ owner
                                     owner: T local → create here, local parent T
   Browser ◀──201── hub ◀──201 {parentId: T}── owner      (hub records no edge)

 ?host=owner: N places on its neighbor (P on hub)
   Browser ──POST /tasks/P/create?host=owner──▶ hub   P local → N = hub
   hub ──POST /tasks {parentId: P}, no Parents──▶ owner
                                     owner: P not local → external parent of caller
   hub ◀──201 {parentId: null}── owner;  hub records child edge P → new @ owner
   Browser ◀──201── hub
```

In a round trip (B's `T` created `X` on A; `X` asks for `?host=b`), A is N and
sends the instance-level create to B, so B creates locally with external parent
`X` even though B's own edge `T → X @ A` would route `X` back to A.

**Execution config inheritance:** a newly created local child inherits `model`
and `thinking` from its live local parent when the target agent matches;
cross-agent, root, and external-parent creates start from defaults. (Inbox
`consumeMessage` takes its own `inheritFromTaskId` source.)

Classification and commit share the corresponding write critical section, and
all creates (local-parent and external-parent) share one in-memory in-flight
occupation map keyed by deterministic task id before any `session/new`: a
concurrent duplicate with matching relation and agent waits and shares the
result, while a mismatched relation or agent fails immediately with `409`. A
live local parent is rechecked after ACP/session work and under the tree
mutation lock: if it died meanwhile, creation is rejected and is never
reclassified as external. The external-parent branch starts ACP eagerly
and rechecks that the parent id is still absent from local facts inside the same
transaction that inserts the Task, real execution binding, creation anchor, and
`parent` relation. It requires a bare explicit agent and does not inherit config
from an external parent. Create uses the general
timeouts (placement `8s` per attempt with bounded retries, routing hop `30s`
including credential preparation, browser `30s`): measured cold create
(initialize + `session/new` + write) is under 4s for every configured agent
(claude 0.4s, agy 0.7s, pi 0.9s, copilot 3.6s). A slower start is covered by
the shared in-flight occupation: a retried placement joins the create already
running on the owner instead of starting another session; past the retries the
outcome is unknown and a same-op-id replay completes the edge. Replays check the surviving
Task, external parent id, authenticated name, and agent. Both REST create
entries remain fact-idempotent and bypass the generic `ops` table.

After a `201` from placement, `N` records its symmetric `child` row through a
caller-generation fence and writes the same `Created task` row as a local
create; recording an edge that already exists is a no-op, a different edge is a
conflict. A concurrent duplicate that loses the primary-key race simply fails,
cleaning up only what it created.

## Read

`TaskOps.list/query/read` and the REST read methods are asynchronous.

- **REST `GET /api/v1/tasks` and `?archived=true` read local storage only**
  (zero outbound remote calls). For listed local parents, the hub constructs
  `RemoteChildTaskSummary` placeholders (`{ id, host, parentId, title, agentId, cwd }`)
  directly from local `remote_tasks` `child` edges, local known titles
  (`null` if unknown), and the hub's existing `"Created task"` creation record
  (`agentId` and `cwd`, nullable). Owner-side renames of a task with an external parent
  atomically enqueue an ordered `relation(child_title)` fact over link; the hub
  updates `remote_tasks.title` in the same `applyLinkFeedOperation` transaction
  as the cursor, and all hub consumers read through `getRemoteChildTitle`
  (falling back to the creation record when the column is null).

  ```text
   owner: rename R1 (R1 has external parent P @ hub)
     one tx: tasks.title = new  +  outbox relation(child_title, P, R1, new)
   hub ◀──link SSE / outbox read── owner       (link down: waits, resumes in order)
   hub: one tx with the cursor: edge P → R1 from this peer?  yes → remote_tasks.title = new
        (wrong peer or removed edge → ignored; never treated as child_left)
   hub readers (send label, list placeholder, detail children, …) → getRemoteChildTitle
  ```

  The owner is the single writer; the hub's column only changes through link
  facts, so it converges like the edge itself.
  For remote tasks viewed in the browser, `@` navigation reads
  `GET /api/v1/tasks/:id` `children` and `parentId` directly while `/switch`
  lists hub-local tasks plus remote child placeholders using hub-relative
  `agent@host:cwd` row coordinates (see [SSE relay](#sse-relay)).
- **MCP `task_list` is unchanged:** it includes the hub's local family plus its
  direct remote children marked by `host`, reading live `GET /api/v1/tasks/:id/status`
  in parallel under one shared ~2-second deadline and reporting
  `unreachable: true` when the read fails or the owner's watch is down.

The owner applies the reverse relation to its local list read: for each listed
local Task with a `parent` row, it appends that external parent as
`{host: null, id, parent_id: null, title: null}`. This is a reference
existence fact, not a browsable local topology.

`task_query` and `task_read` call `GET /api/v1/tasks/:id/events` on the owner
and use the shared history projector, bounds, and MCP response shapes. These
reads never start ACP. The hub restricts MCP targets to its own `child` rows;
search cold-reads the complete owner history because the owner has no
server-side search endpoint.

## Agent directory

`agent_list`, `agent_get`, and `host_list` let an agent discover what it can
dispatch to: configured agents, their select options (model, thinking level),
and configured hosts. The capability cache belongs to the agent's execution
environment, not to any Task; it lives in memory and dies with the process.

```text
                     this instance                              |   owner instance (named host)
                                                                |
 REST /api/v1/agents[/:id[/probe]]   MCP agent_list / agent_get |
   (local directory only)              / host_list              |
          |                                 |                   |
          |                                 v                   |
          |        +------------------------------------------+ |
          |        | commands/directory.ts createDirectoryOps | |
          |        |   one routed call per command            | |
          |        +--------------------+---------------------+ |
          |                             | DirectoryHost port    |
          |                             v                       |
          |        +------------------------------------------+ |
          |        | host/directory.ts  (createDirectoryHost) | |
          |        |   caller generation gate (same           | |
          |        |     ExecutionAuthority as TaskHost)      | |
          |        |   agents: host omitted -> local,         | |
          |        |           named -> remote                | |
          |        |   host_list: this instance's in-memory   | |
          |        |     HostRegistry status; no backend call | |
          |        +------------------------------------------+ |
          |                 | local               | remote      |
          v                 v                     v             |
 +----------------------------------+   +-----------------------+   +-------------------------+
 | host/local/directory.ts          |   | HostConnection        |   | owner REST              |
 |   list / get: pure reads         |   |   bearer, no redirect |-->|   GET /agents[/:id]     |
 |   probe: single-flight, deadline |   |   one attempt         |   |   POST /agents/:id/probe|
 +----------------------------------+   |   checks envelope,    |   |   -> the owner's own    |
          |                   |         |   status, agent id    |   |      host/local/        |
          |                   |         +-----------------------+   |      directory.ts       |
          v                   v                                 |   +-------------------------+
  AgentRegistry.resolve   bridge probe session                  |
  (start the process)     (session/new, drop notifications,     |
                           retire in finally; not a Task)       |
```

Cache states per agent process:

```text
             process start / reload / disconnect
                          |
                          v
                   +-------------+   probe or real session report
                   | unobserved  |-------------------------------+
                   |   (null)    |                               |
                   +-------------+                               v
                                                     +-----------------------+
                                                     | observed: [] or opts  |
                                                     +-----------------------+
                                                       real session reports
                                                       may update it; a probe
                                                       never overwrites it
```

`GET` reads never start a process. The detail read `GET /agents/:id` reports a
cold agent as `configOptions: null`; the list read carries no options at all.
Agent-level options carry no `currentValue`. `POST .../probe` is the only
operation that starts one; it refuses `X-Client-Op-Id`, so no response is
persisted or replayed. MCP composes the two: `agent_get` reads, and probes only
when the cache is unobserved.

Remote `agent_get` on a cold owner agent:

```text
 hub agent      hub MCP / DirectoryHost     HostConnection          owner REST / directory
    |                  |                          |                          |
    | agent_get(x,h)   |                          |                          |
    |----------------->| authorize, route remote  |                          |
    |                  |------------------------->| GET /agents/x            |
    |                  |                          |------------------------->|
    |                  |                          |<-- configOptions: null --|
    |                  | probe(x, h)              |                          |
    |                  |------------------------->| POST /agents/x/probe     |
    |                  |                          |  no opId, one attempt,   |
    |                  |                          |  budget > owner deadline |
    |                  |                          |------------------------->|
    |                  |                          |        resolve -> probe session
    |                  |                          |        session/new -> options
    |                  |                          |        retire (delete|close|skip)
    |                  |                          |        seed cache if still null
    |                  |                          |        (timeout: no seed, error)
    |                  |                          |<-- 200 entry ------------|
    |                  |                          | validate status/schema/id|
    |<-- options ------|<-------------------------|                          |
```

Remote errors match local errors. The hub keeps the owner's code only when the
owner's response is a well-formed directory error: an `{ error, code }` body
whose code is one of `agent_not_found` (`404`), `agent_unavailable` (`503`),
`agent_probe_failed` (`502`), or `agent_probe_timeout` (`504`) with that status.
`401`/`403` stay `host_unauthorized`. Everything else — unreachable, hub-side
timeout, unreadable or malformed body, unknown code, mismatched status, or a
bare `404` from a missing route or proxy — is `host_error`. The hub never
returns an empty directory in place of an error. MCP tool errors are text, as
for the other tools; a directory error's text starts with its code.

`host_list` lists only this instance's configured hosts, without URLs; a host
token cannot read a peer's host list, so discovery stays one hop.

## Dispatch

MCP `task_send` to a linked child writes, in one hub transaction, the message
(id U), a sender delivery addressed to the remote Task id, and outbox entry U.
It returns `{accepted: true}`, meaning *queued on this instance*; the owner
need not be reachable. The pump pushes U (see Push), the owner's inbound apply
writes a `queued` inbound delivery with the sender's label snapshot, and the
owner's normal drain hands it to R1 at a turn boundary, opening the
collaboration account exactly as a local dispatch. The hub's delivery moves to
`delivered` or `failed` only through receipts.

The reverse direction is symmetric. R1's `task_send` to its own external parent
P writes the message, its sender delivery, and an outbox entry on the parent
link, then returns `queued` without opening an account, as a local child
messaging its parent. The hub pulls the entry, applies it as an inbound delivery
to P, and P's drain delivers it; the hub's receipt moves R1's delivery. The
displayed target label is the `sourceLabel` of the newest inbound row from P on
that link, or P's short id. R1 still cannot list, query, or read P.

```text
 hub                                   owner                                R1
  |                                      |<-------- task_send(P, V) ---------|
  |                                      | tx: message V + delivery V(queued)|
  |                                      |     + outbox entry V              |
  |<== PULL V ===========================|                                   |
  | tx: inbound delivery V(queued)       |                                   |
  |     + applied_pos                    |                                   |
  | drain to P; V queued -> delivered    |                                   |
  |   + receipt(V, delivered)            |                                   |
  |-- PUSH receipt(V) ------------------>| tx: delivery V queued -> delivered|
  |<---------------------------- 202 ----|                                   |
```

## Report

An owner `task_update(done|blocked)` follows the existing report route: the
open account's actual source, else a local parent, else the external parent.
When the route ends at the external parent, the owner writes the report message,
its delivery, and outbox entry R in the same transaction as the update; a write
failure rolls back and the update is not reported as successful. The hub's
watch pulls R, applies it as an inbound delivery to P with `applied_pos` in the
same transaction, and P's drain wakes P. `task_update(waiting)` is not
delivered; it does make a Task with a remote-child row count as having a
visible possible wake source.

Restarts need no catch-up pass: the outbox, cursors, and deliveries are durable.

```text
 hub restart                          owner restart
   watch(after = applied_pos)           un-pushed entries stay in the outbox
   -> only entries after the cursor     account lost: report falls back to the
   pump resumes after pushed_pos           external parent row, enqueued as entry R
```

## Cancel

Cancellation is a synchronous `request` (`POST /api/v1/tasks/:id/cancel`), not
an outbox entry. User REST cancels for non-local tasks are forwarded by the
routing layer (`taskRouter`) before reaching `TaskHost.cancel`, so
`TaskHost.cancel`'s user branch handles only local tasks (including peer-forwarded
cancels arriving on the owner, where an `agent` actor body records the target
audit row). An agent caller (`task_cancel`) resolves through
`resolveCancelTarget` and may cancel only its own direct child, local or remote.

```text
 caller (P agent or user)   hub                                     owner                      R1
   │ cancel(R1)              │                                         │                          │
   ├────────────────────────►│ resolveCancelTarget                     │                          │
   │                         │ resolve credential; U = randomUUID()    │                          │
   │                         │ each send (≤3 tries, same U):           │                          │
   │                         │   agent: generation fence (beforeSend)  │                          │
   │                         ├── POST /tasks/R1/cancel (opId: U) ─────►│ ops (token:hub, U):      │
   │                         │   user: {}                              │  replay if already done  │
   │                         │   agent: {kind:"agent",reason,sourceLabel} │ else read + parse body │
   │                         │                                         │  R1 live & parent link   │
   │                         │                                         │  = token name? no → 404  │
   │                         │                                         │  yes → local cancel ────►│ turn stops
   │                         │                                         │  agent: R1 target row    │
   │                         │◄─────────── 200 idle | cancelled ───────┤  ops.complete            │
   │                         │             202 cancelling | superseded │                          │
   │                         │ HTTP code must match the body status    │                          │
   │                         │ agent: generation fence, P source row   │                          │
   │◄── status ──────────────┤                                         │                          │
   │                         │                                         │                          │
   │  1st-attempt 404 → not found · other 1st-attempt 4xx → rejected                              │
   │  timeout · 5xx · bad body → retry same U (recheck fence; fence fail stops as unknown)        │
   │  budget exhausted · 409 op_aborted · post-unknown 4xx → unknown, no P source row             │
```

On the owner, every cancel runs the same path whoever sends it; the body never
changes what is cancelled or which errors are possible. A body with `kind`
(`{kind:"user"}` or `{kind:"agent", reason, sourceLabel}`) only describes who
asked, for audit. `ops` protects the HTTP entry when `X-Client-Op-Id` is sent.

Recording matches local rules: user cancels write no rows on either host. For an
agent cancel, the hub checks the caller's execution generation before every
HTTP send and after the remote call; the owner writes the `target`
`task_cancel` row deriving `sourceTaskId` from the Task's external-parent edge and taking the
target title locally, and the hub writes the `source` row after the response
returns. A first-attempt `404` or other business `4xx` is returned as a
definitive rejection; timeouts, `5xx`, and network errors trigger bounded
single-hop retries (up to 2 retries) with a per-call `X-Client-Op-Id` UUID
(stopping as `unknown` without sending another packet if the generation fence
fails before a retry). Once the retry budget is exhausted — or if the owner
returns `409 op_aborted` or any `4xx` after a prior unknown attempt — the call
stops as an unknown result with no fabricated hub `source` row (an owner-side
cancel that already committed still keeps its `target` row).

## Remote delete

Deleting P (including Root exit) deletes remote children of its current
subtree before committing locally. Each owner applies the same rule to its
own remote children. No tree lock or SQLite transaction spans a remote
request.

```text
Hub: DELETE P                               Owner: R1
  preflight local subtree; pin target
  Root exit: resolve rebuild agent, recheck busy
  for each remote child R_i:
    resolve credential; U_i = randomUUID()
    each send (≤3 tries, same U_i):
      recheck current subtree membership &
      child edge (skip on 1st try if gone;
      stop as unknown if retry fence fails)
      DELETE /api/v1/tasks/R1 (opId: U_i) --> ops (token:hub, U_i):
                                                replay 200 if already done
                                                else authenticate parent link
                                                delete descendants first
                                                lock, recheck, commit R1
                                                ops.complete
      <------------------------------------- 200 with matching taskId
    remember R1; leave its hub link alone
  after all confirmations:
    lock, recheck target, authority, busy
    state and unhandled remote children
    commit P (replace it on Root exit)
```

```text
DELETE /api/v1/tasks/T                      (owner, at route entry)
  T has a remote_tasks parent edge with
  remote_host == authenticated token name ---> peer delete, fixed for the whole
                                               operation: pre-check, before each
                                               send/retry, final check under lock;
                                               edge gone -> the same error a local
                                               delete returns when its subtree
                                               changed; T kept
  otherwise --------------------------------> normal delete (owner user deleting
                                               its own R1 included)
```

At route entry, a peer delete is fixed when R1 has an external-parent edge
whose `remote_host` equals the authenticated token name. From that point the
operation never downgrades: if the edge disappears before a send, retry, or
final commit, R1 is kept. With no matching edge at entry, the request is a
normal owner delete, including an owner user's ordinary deletion of R1. Both
kinds return the same responses and errors as any local delete; only the stored
edge decides which fences apply.

A matching `200`, or a definite owner `404` whose body is exactly
`{"error":"Task not found"}`, confirms that the child is gone, including when it
arrives on a retry after an unknown attempt: the goal of delete is that the
child no longer exists, as it is locally. Any other plain JSON `404` stays
unknown. Each
remote child hop generates its own single-hop `X-Client-Op-Id` UUID and performs bounded retries (up to 2
retries) on unknown outcomes, re-checking the subtree membership and parent
link fence before every HTTP send (stopping as `unknown` without sending again
if a post-unknown fence fails). A first-attempt typed `4xx` rejection
(including `404`) stops the command immediately as `rejected`, whereas `409
op_aborted`, any other `4xx` after a prior unknown attempt, or an exhausted retry
budget stops the command as `unknown` without further retries, compensation, or
re-running the whole tree. The error reports any children already confirmed
deleted; an unknown result means the last child may also have changed. A
concurrent removal of P does not retarget the command or discard confirmed
partial effects.

## When a remote child leaves

Deleting R1 (hard or soft), archiving it, or unarchiving it under the owner's
Root detaches it from P. All three run on the owner, whichever instance the
request entered through; the hub only forwards. The owner writes
`relation(child_left)` to its outbox in the same transaction as the local
change. `accountOpen` is true if P had an open account on R1 and no newly
failed inbound delivery on that edge already reports the failure by receipt.

```text
Owner: R1 leaves P                          Hub: P
  transaction:
    delete R1, record task_archive,
      or reattach it under Root
    detach the external parent edge first:
      fail queued inbound on that edge
      remove the external-parent relation
      enqueue child_left(P, R1, accountOpen)
    then fail other cross-boundary queued
      deliveries (archive only)
    enqueue any new failure receipts
  after commit: close the external account
    without a separate notice
  earlier queued entries -----------------> apply before child_left
  child_left ------------------------------> transaction:
                                              match link, P and R1
                                              remove child row on match
                                              if accountOpen: record target_removed
                                              advance feed cursor; no receipt
```

Detaching the external edge before the general cleanup matters: if the general
cleanup failed the queued P→R1 delivery first, the detach would no longer see
it and would report `accountOpen: true`, so P would get a failure notice twice
(once by receipt, once by `child_left`).

Archiving R1 from the hub's browser shows the ordering the user sees: the
command reply can arrive before the hub applies `child_left`, so R1 stays
under P on the hub until the feed catches up (E2).

```text
Browser          Hub (P)                         Owner (R1)
   |-- POST /tasks/R1/archive -->|                    |
   |               | R1 not local: forward ---------->|
   |               |                                  | archive transaction
   |               |<------------- 200 archived ------| (see above)
   |<-- 200 -------|                                  |
   |               |<-- link feed: child_left --------|
   |               | remove R1 under P                |
   |<-- resync ----|                                  |
```

A later unarchive on the owner finds the recorded remote original parent and
falls back to the owner's Root (E19); the hub edge is not recreated.

An absent or mismatched child row is a no-op apart from cursor progress.
The DELETE or archive response alone never removes the hub's child row:
earlier feed entries must still be able to use it while P survives. Unarchive
only fails queued inbound deliveries on the edge it cuts; re-archiving does
not reconnect it. Archiving P on the hub keeps its remote child links and any
accepted inbound deliveries queued on those links; genuine local
cross-boundary deliveries still fail.

## Cross-host conventions

Every cross-host capability added on top of this foundation follows four
cross-cutting rules so individual features do not diverge:

1. **Task id is the sole address for existing Tasks.** Operations on an existing
   Task take `taskId` alone; callers never supply a target `host` alongside an
   existing id, and the server routes from its local `tasks` and `remote_tasks`
   tables. Only capabilities without a Task id yet (such as Task creation) take
   an optional `host` parameter (omitted or `null` means local). `agent@host`
   is strictly UI input syntax; wire payloads and storage keep `agentId` and
   `host` separate.
2. **Three-way error classification.** Synchronous cross-host `request`
   operations distinguish three outcomes end to end: `success`, `rejected` (a
   first-attempt business `4xx` from the peer, preserving its structured error
   `code`), and `unknown` (network or timeout failures, peer `5xx`, `409
   op_aborted`, or any `4xx` received after an earlier unknown attempt). HTTP
   handlers on the hub surface `unknown` remote outcomes as `502 Bad Gateway`
   with `outcome: "unknown"`, never disguised as a local `404` or `409`.
3. **Link-scoped peer meaning.** Peers use ordinary `api` credentials. Each
   protocol operation derives its peer meaning from request facts plus the
   authenticated token name; Task reads and lifecycle mutations still verify
   the relevant `remote_tasks` row
   (`remote_host === principal.name`), never authorizing by bare `taskId`
   alone.
4. **Fan-out and merging stay above `HostConnection`.** Each `HostConnection`
   speaks to one configured peer. Multi-host aggregation (such as merging local
   Tasks with remote children on list reads) and multi-child orchestration (such
   as subtree deletion) belong in the service and routing layers, not inside a
   host adapter.

## SSE relay

Live events travel up the exact same remote child edges that REST task-id
addressing traverses downward. Each configured peer pair keeps two persistent
bearer streams: `source=linked-tasks` for task frames and
`source=link&after=<applied>` for durable link entries.

```text
 C: task W  <- delegated by B:X          B: task X  <- delegated by A:P

 C --frame {feed: W, ...}, root: W---> B   (C, W) -> direct child row -> local parent X
                                           strip root; X's top-level ancestor is X,
                                           external parent owned by "A" -> root = X
 B --frame {feed: W, ...}, root: X---> A   (B, X) -> direct child row -> local parent P
                                           strip root; forward through SseManager
 A --frame {feed: W, ...}------------> browser (source=tasks, no root)

 not sent on linked-tasks: tasks outside a delegated root, instance frames,
 message_consumed
```

The owner filters a frame by relation facts. For a local or forwarded task, it
finds the live top-level local ancestor. If that root has an external parent
owned by the authenticated token name, it emits the task frame with an outer
`root` field. Instance frames and `message_consumed` are excluded.

The hub resolves `(peer, root)` through its direct remote child row to the local
parent task, strips the incoming `root`, and forwards the unchanged payload
through `SseManager.forwardRemoteFrame()`. The next hop computes a new root from
that local parent. Attachment signatures, display labels, and
`permission_request.rawInput` remain unchanged.

The relation lookup is live for every frame, so a new child edge joins its
existing peer stream and a removed edge immediately stops matching. Each hop
crosses a creation-time parent/child relation upward; there is no global
topology or hop cache. Round-trip delegation can revisit one machine and
duplicate ephemeral frames, while durable feed entries still deduplicate by
`feed`/`pos`.

Every successful linked-task connection, including the first, emits `resync`
for the local parents of that peer's child edges. A resync signal closes every
local `tasks` subscriber (not filtered by task), so browsers take their normal
EOF reconnect path. A `linked-tasks` subscriber receives `{type:"resync",
root}` only for roots delegated by its token name; its hub maps the root to a
local parent and repeats the same step one hop up.

```text
 A:P delegated B:X; B:X delegated C:W; B's linked-tasks stream to C reconnects

 browser(B)       B                        C          A                 browser(A)
    |             |---- linked-tasks ----->|          |                     |
    |             |<--- connected ---------|          |                     |
    |             | edges to C -> local parents {X}   |                     |
    |<-- close ---| close all tasks streams on B      |                     |
    |             |-- resync {root: X} -------------->| (B, X) -> parent P  |
    |             |                        |          |------- close ------>|
    |             |                        |          | resync to A's own linked-tasks
    |             |                        |          | subscribers if P is delegated
    | each closed browser reconnects:
    |   GET /snapshot -> lastEventSeq; GET /tasks/:id/events?after=pos&upTo=lastEventSeq

 link fact child_title / child_left applied -> close local tasks streams only;
 nothing is sent on linked-tasks
```

The replacement browser stream is the ordinary reconnect: a new clientId and
connection epoch, a snapshot for `lastEventSeq`, then bounded events. Work the
old epoch had in flight (`/new`, `/clear`) is abandoned as on any disconnect;
see [`known-issues.md`](../known-issues.md).

- **Detail relations and browser `@` navigation:** `GET /api/v1/tasks/:id`
  projects `children` (live local children `{ id, title, workflowStatus }` plus
  local remote child edges `{ id, title, host }` with zero downstream requests)
  and falls back `parentId` to the external parent id when there is no local
  parent. Host display follows the agent display rule (no badge, no new
  header): the status bar stays parent-relative and shows `@host` on the cwd
  coordinate only when the viewed task's host differs from its parent's (taken
  from the parent's detail `children[]` or hub list placeholder); `/switch`
  lists hub-local tasks plus hub remote child placeholders (empty last-activity
  cell) with one hub-relative `agent@host:cwd` row coordinate (remote
  placeholders always show `@host`, local rows never do; `agent` uses the
  current-task baseline and `cwd` comes from the hub's creation record); `@`
  candidates show no host and placeholder rows leave the status column empty. In
  `@` navigation, a task in the hub list uses the local list plus remote child
  placeholders; any other
  (remote) task uses its detail `children`, `@..` navigates to detail
  `parentId` by id (no upward routing), siblings come from the parent's detail
  `children`, and absolute `/` paths resolve from the hub's local Root. Bare
  `+` and bare `/new` skip the hub-side `cwd` pre-check so creation on a remote
  task uses the owner's default `cwd`.

## Differences from local

A cross-host operation behaves like the same operation on one host; the
network only adds failure reasons (see "Remote equals local" in `CLAUDE.md`).
Every observable difference is listed here, and collaboration scenarios run
against both a local and a linked child to keep the list honest. A design that
needs a new difference adds a row here first.

Two rules follow from it:

- **Commands are synchronous requests.** Create, cancel, and delete call the
  owner through `shared/sync/request`. When the remote part cannot complete
  (busy, offline, unknown result), the command fails and reports that to the
  caller, like a local refusal. A bounded retry with the same op id inside that
  one call is fine (see [Idempotent operations](#idempotent-operations));
  turning a command into a queued or eventually applied effect is not.
- **The link outbox carries facts, not commands.** It is only for facts that
  must reach a peer which may be offline or only polls: messages, reports,
  receipts, notices, and relation changes (see [Link transport](#link-transport)).

| # | Difference | Status |
| --- | --- | --- |
| E1 | A hub message not handed off within timeout T while no watch is online fails ("handoff not confirmed"); a persistently failing but online link does not time out. A remote child whose status read fails or whose watch is down shows as unreachable, distinct from finished. | Approved |
| E2 | Results and relation facts arrive with transport delay: receipts, reports, notices, `child_left`, and `child_title` entries travel through the peer's queue. | Approved |
| E3 | A waiting P with any remote child counts as having a possible wake source. | Approved |
| E5 | Remote reads return egress-rewritten data; text search reads the full history. | Approved |
| E6 | Without `cwd` on remote create, the owner's default applies; an explicit `cwd` is resolved by the owner. | Approved |
| E7 | An external child's title on the hub follows owner-side renames eventually via `relation(child_title)` stored on `remote_tasks.title` (falling back to the creation record when null); a rename before the hub records the child edge is not synced. | Approved |
| E8 | Deleting P is a synchronous children-first command: if a remote child cannot be deleted, the delete fails and preserves P; it is not all-or-nothing, and remote children already confirmed deleted are not restored. | Approved |
| E9 | R1's `task_list` has no entry for its external parent P, and reading P is refused; R1 may still `task_send` to P. | Approved |
| E10 | Remote create requires an explicit agent. | Approved |
| E11 | Task-id addressing reaches only tasks in this instance's downward direct-child subtrees; unrelated tasks on an owner return `404 task_not_routed`. | Approved |
| E12 | Removed. | Removed |
| E13 | Opening Inbox while viewing a remote task consumes on the hub with hub-local defaults; inheriting configuration from the remote source is deferred. | Approved |
| E14 | Remote tasks do not emit Web Push notifications yet. | Approved |
| E15 | R1 may share a title with a hub sibling task; callers disambiguate by task id. | Approved |
| E16 | Resetting or replacing an owner's SQLite database is not covered by history recovery. | Approved |
| E17 | Unknown task ids fan out sequentially across all in-scope direct child edges before returning `404 task_not_routed` (no routing cache or learning). | Approved |
| E18 | Removed. | Removed |
| E19 | A task archived across an external parent edge is restored to its owner's Root; the original remote parent is not reattached. Archive and unarchive use the same external-parent detachment logic. | Approved |
| E20 | A child-to-parent message already in the owner's outbox at archive or unarchive time can arrive before the hub applies `child_left`. | Approved |
| E21 | Routed request and response bodies are buffered only up to 64 MiB. A larger relay upload returns `413 request_too_large`; a larger file download succeeds only directly on its owner and returns `502 response_too_large` through a hub. | Approved |
| E22 | Cross-instance user `@` delivery is deferred. The request is still routed by the source Task, and the owner returns its local adjacency or missing-target result. | Deferred |
| E23 | Cross-instance share behavior is deferred. | Deferred |
| E24 | A forwarded write's idempotency scope on the owner is the authenticated peer plus `opId`, so distinct callers behind one hub can collide on the same `opId`; direct local calls retain their direct caller scope. | Approved |

## Current status

| Flow | Implemented |
| --- | --- |
| UI `agent@host` create address | Yes |
| Task-id addressing (`X-WebAgent-Parents`) & cross-host D3 REST commands (including remote rename) | Yes |
| URL-addressed create (`/tasks/:id/create`, `?host=` neighbor placement, instance-level `POST /tasks`) | Yes |
| Remote create | Yes, eager ACP start, shared in-flight occupation, fact-idempotent by op id, general timeouts |
| REST local-only `GET /tasks` placeholders & MCP live `task_list` `/status` | Yes |
| Remote `task_query` / `task_read` | Yes, cold owner history |
| Remote `task_send` | Yes, bidirectional link outbox (P → R1 and R1 → P ordinary messages); queued locally, receipts update state |
| Remote `done` / `blocked` report | Yes, owner outbox pulled by the hub watch |
| Single-source failure & obligation notices | Yes, sender-side atomic failure notices, owner `notice` feed entries (`no_update`, `no_activity`, `target_removed`) |
| Offline handoff timeout T | Yes, hub pusher (`limits.remote_delivery_timeout`, default 10 min) |
| Restart and reconnect | Yes, from durable cursors; no full catch-up |
| Remote cancel | Yes, REST via D2 addressing (verbatim `X-Client-Op-Id`), MCP `task_cancel` via single-hop fenced request |
| Remote delete, title sync, and archive boundary | Yes, direct remote `DELETE`, `archive`, and `unarchive` run on the Task owner; external archive detaches the parent edge and enqueues `child_left`, while unarchive falls back to the owner's Root and records the remote original |
| Task-bound reload, attachments, and file viewer | Yes, reload uses `/tasks/{id}/reload`; attachment task routes and signed file content forward by Task/machine address without re-signing |
| Host display (`@host`) | Yes, status bar `@host` relative to parent, `/switch` hub-relative `agent@host:cwd` for remote placeholders and local rows, `@` candidates omit host |
| Remote agent directory (`agent_list` / `agent_get` with on-demand probe) | Yes, one-attempt requests; cold owner agents probed via `POST /agents/:id/probe` |
| SSE relay, detail `children`, & browser `@` remote navigation | Yes, one `linked-tasks` stream per peer with live relation filtering and `root` remapping, `resync` recovery, detail `children` + external `parentId`, `@` remote neighborhood, bare `+`/`/new` |
| Server-side search | No |

See [Known issues](../known-issues.md) for limits and closing conditions.
