# `shared/sync`

Use `shared/sync` for delivery and recovery mechanics. Import from `index.ts`,
not from its internal files. The caller owns credentials, URLs, payload
semantics, and storage. This is an internal library, not the WebAgent API.

## Choose by purpose

| I need to… | Use | Supply |
|---|---|---|
| Send one command and interpret its outcome | [`sendSyncRequest`](#send-a-command) | A typed request transport and timeout |
| Deliver persisted writes in order, even after a failed attempt | [`SyncOutbox`](#deliver-queued-writes) | A queue port and a request transport |
| Observe an ordered feed and catch up after a gap | [`SyncFeedConsumer`](#follow-a-feed) | Read and watch adapters, plus a position and apply port |

Most callers choose one of those. If you are implementing an adapter or
forwarding a request unchanged, use the [transport primitives](#transport-primitives)
below. You do not need a command wrapper to forward raw HTTP or an outbox to
follow a feed.

### Send a command

`sendSyncRequest` uses one operation ID across attempts and bounds the wait.
It reports success, explicit `4xx`, or unknown (transport failure, timeout,
or server error). The caller decides what to do with that outcome.
`beforeSend(attempt)` is a synchronous fence: returning `false` skips attempt
zero or stops a retry, while a later thrown fence error preserves the preceding
unknown result. `backoffMs` is applied before retries only; attempt zero is
always immediate.

### Deliver queued writes

Use `SyncOutbox` when work is already persisted and the next entry must wait
for hand-off. Provide a `next()` / `finish()` port and the transport used by
`sendSyncRequest`. The outbox keeps one active entry, retries with the same
operation ID, and never advances the queue on a normal wake. `handedOff(entryId)`
or stop invalidates the current generation and clears its timer. A late
response cannot call `finish()` for an entry that has already been handed off.
For links, `src/host/link-sync.ts` and the `Store` implement hand-off as a
monotonic `pushed_pos` update.

### Follow a feed

Use one `SyncFeedConsumer` per feed. The caller provides `read(after)` and
`watch(after)` for the same feed and owns `applied()` and `apply()`. The
consumer orders and recovers entries; the apply port is responsible for
advancing the saved position when it applies an entry.

```text
applied = last applied position

receive entry:
  pos <= applied       -> ignore overlap
  prev == applied      -> apply and commit applied=pos atomically
  prev != applied      -> read(after=applied), page by page, apply chain

new watch generation:
  stale frames, reads, retries, and abort-delayed continuations are invalid

bounded catch-up:
  beforeCatchUp returns targetPos
  read(after, { upTo: targetPos }) page by page
  commit snapshot only after the chain reaches targetPos
```

Signal `connected()` when the watch is ready and `activity()` for data or
heartbeats. `catchUpOnConnect: true` runs catch-up on each successful connection.
Ephemeral events use `applyEphemeral()` and never advance `applied`. Protocol
errors stop the affected feed supervisor; temporary failures can be retried.
Call `resync()` when a higher-level signal says the feed's continuity was lost.
It differs from `catchUp()`: if a catch-up is already running, `resync()` queues
one follow-up whose target frontier is acquired after the signal. Multiple
signals coalesce onto that one follow-up. This covers the signal with a read
that starts after it without allowing overlapping catch-up work.

The browser's `public/js/sync-hub.ts` owns the connection in a SharedWorker
or an in-tab fallback. The active task's consumer in `public/js/connection.ts`
uses `liveness: "external"`: it still recovers gaps and rejects stale work,
but leaves handshake and stall timers to the hub.

## Transport primitives

- **Send one HTTP attempt: `sendSyncHttp`.** Supply a URL, method, optional
  headers and raw byte body, and an abort signal. It fixes `redirect: "error"`
  and returns the unread `Response` or propagates the transport error. It
  does not add credentials, start timers, classify responses, or retry.
- **Read an open SSE response: `readSseFrames`.** Supply the response body and
  abort signal. It yields the event, ID, data, and raw frame across UTF-8 and
  line boundaries, and releases the reader on abort or exit. It makes no
  request and does not own handshake, heartbeat policy, or reconnect. Use the
  request's signal for both opening and reading the stream.

## Dependency boundary

Adapters supply transport and persistence through narrow ports. ESLint keeps
this library platform-neutral: no Node-only APIs, SQLite, `Store`,
`TaskManager`, or Host implementation imports.
