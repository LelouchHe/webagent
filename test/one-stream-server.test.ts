import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { AuthStore } from "../src/auth-store.ts";
import {
  EventFeedEntrySchema,
  LinkOutboxEntrySchema,
  SseConnectedFrameSchema,
  SseMessageChunkFrameSchema,
  SseResyncFrameSchema,
} from "../src/contracts/index.ts";
import {
  createLocalSseFacts,
  HostConnection,
  LinkSyncHubConsumer,
  LinkSyncOwner,
} from "../src/host/index.ts";
import { SseManager } from "../src/sse-manager.ts";
import { readSseFrames } from "../src/shared/sync/index.ts";
import { Store } from "../src/store/index.ts";
import {
  createDirectPortPair,
  SyncHub,
  type HubToTabMessage,
} from "../public/js/sync-hub.ts";
import { createTestRequestHandler } from "./fixtures.ts";
import { RegressionForwarder } from "./regression/forwarder.ts";
import { createAddressingNode } from "./remote-addressing-helpers.ts";
import {
  countFrames,
  hasLinkedTasksClient,
  openSseStream,
  seedLocalTask,
  seedRemoteChildEdge,
  waitUntil,
  type SseStreamHandle,
} from "./remote-sse-helpers.ts";

async function startBareStreamServer(opts?: {
  heartbeatMs?: number;
  attachmentSecret?: Buffer;
}) {
  const dir = mkdtempSync(join(tmpdir(), "webagent-14a-srv-"));
  const publicDir = join(dir, "public");
  mkdirSync(publicDir);
  writeFileSync(join(publicDir, "index.html"), "");
  const store = new Store(join(dir, "test.db"));
  const authStore = new AuthStore(join(dir, "auth.json"));
  await authStore.load();
  const sseManager = new SseManager(opts?.heartbeatMs ?? 60_000);
  const localSseFacts = createLocalSseFacts({ store });
  sseManager.setRelationFacts(localSseFacts);
  sseManager.setRevocationCheck((hash) => !authStore.hasTokenHash(hash));
  if (opts?.attachmentSecret) {
    sseManager.setAttachmentSecret(opts.attachmentSecret);
  }
  const linkSyncOwner = new LinkSyncOwner(store);
  const handler = createTestRequestHandler({
    store,
    sseManager,
    authStore,
    linkSyncOwner,
    publicDir,
    dataDir: dir,
    limits: { bash_output: 1024, image_upload: 1024 },
    attachmentSecret: opts?.attachmentSecret ?? Buffer.alloc(32, 3),
  });
  const server = http.createServer((req, res) => {
    void handler(req, res);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  const origin = `http://127.0.0.1:${port}`;
  sseManager.startHeartbeat();
  const close = async () => {
    sseManager.stopHeartbeat();
    for (const c of [...sseManager.clients.values()]) {
      try {
        c.res.end();
      } catch {
        /* ignore */
      }
      sseManager.remove(c.id, "shutdown");
    }
    await new Promise<void>((resolve) => {
      server.close(() => {
        resolve();
      });
      server.closeAllConnections();
    });
    await authStore.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  };
  return {
    dir,
    store,
    authStore,
    sseManager,
    linkSyncOwner,
    origin,
    port,
    close,
  };
}

describe("14a one-stream server acceptance (1, 2, 3, 4, 9)", () => {
  it("resync contract only accepts the linked-tasks root address", () => {
    assert.equal(
      SseResyncFrameSchema.safeParse({ type: "resync", taskId: "task" })
        .success,
      false,
    );
    assert.equal(
      SseResyncFrameSchema.safeParse({ type: "resync", root: "root" }).success,
      true,
    );
    assert.equal(
      SseResyncFrameSchema.safeParse({ type: "resync" }).success,
      false,
    );
    assert.equal(
      SseResyncFrameSchema.safeParse({ type: "resync", taskId: "task" })
        .success,
      false,
    );
  });

  it("Acceptance 1: pure HTTP access, source/after validation, link replay, and live contract validation", async () => {
    const srv = await startBareStreamServer({ heartbeatMs: 40 });
    const peerAController = new AbortController();
    const linkController = new AbortController();
    const linkAfterController = new AbortController();
    const tasksController = new AbortController();
    try {
      const admin = await srv.authStore.addToken("admin", "admin");
      const peer = await srv.authStore.addToken("hub-a", "api");

      // Unauthenticated -> 401
      const noAuth = await fetch(
        `${srv.origin}/api/v1/events/stream?source=tasks`,
      );
      assert.equal(noAuth.status, 401);

      // Invalid query parameters -> 400 with zero SSE handshake bytes
      for (const query of [
        "",
        "?source=",
        "?source=bogus",
        "?source=tasks&source=tasks",
        "?source=tasks&after=0",
        "?source=tasks&after=",
        "?source=linked-tasks&after=1",
        "?source=link&after=",
        "?source=link&after=-1",
        "?source=link&after=1.5",
        "?source=link&after=abc",
        "?source=link&after=0&after=0",
      ]) {
        const res = await fetch(`${srv.origin}/api/v1/events/stream${query}`, {
          headers: { Authorization: `Bearer ${admin.token}` },
        });
        assert.equal(res.status, 400, `expected 400 for query ${query}`);
        const text = await res.text();
        assert.equal(text.includes("connected"), false);
      }

      // Seed 2 link outbox entries for peer "hub-a"
      const e1 = srv.store.enqueueOutbox({
        remoteRole: "parent",
        remoteHost: "hub-a",
        category: "receipt",
        data: { originalEntryId: randomUUID(), status: "delivered" },
      });
      const e2 = srv.store.enqueueOutbox({
        remoteRole: "parent",
        remoteHost: "hub-a",
        category: "receipt",
        data: { originalEntryId: randomUUID(), status: "delivered" },
      });

      // source=link omitting after replays from 0 (both e1 and e2) and matches LinkOutboxEntrySchema
      const linkRes = await fetch(
        `${srv.origin}/api/v1/events/stream?source=link`,
        {
          headers: { Authorization: `Bearer ${peer.token}` },
          signal: linkController.signal,
        },
      );
      assert.equal(linkRes.status, 200);
      const linkEvents: Array<{ event?: string; id?: string; data?: string }> =
        [];
      const readLink = (async () => {
        for await (const frame of readSseFrames(
          linkRes.body!,
          linkController.signal,
        )) {
          linkEvents.push(frame);
          if (linkEvents.filter((f) => f.event === "entry").length >= 2) {
            linkController.abort();
          }
        }
      })();
      await readLink;
      assert.equal(linkEvents[0]?.event, "connected");
      const replayedEntries = linkEvents
        .filter((f) => f.event === "entry")
        .map((f) => LinkOutboxEntrySchema.parse(JSON.parse(f.data!)));
      assert.deepEqual(
        replayedEntries.map((e) => e.pos),
        [e1.pos, e2.pos],
      );

      // source=link&after=e1.pos replays ONLY e2
      const linkAfterRes = await fetch(
        `${srv.origin}/api/v1/events/stream?source=link&after=${e1.pos}`,
        {
          headers: { Authorization: `Bearer ${peer.token}` },
          signal: linkAfterController.signal,
        },
      );
      assert.equal(linkAfterRes.status, 200);
      const afterEntries: number[] = [];
      for await (const frame of readSseFrames(
        linkAfterRes.body!,
        linkAfterController.signal,
      )) {
        if (frame.event === "entry" && frame.data) {
          const parsed = LinkOutboxEntrySchema.parse(JSON.parse(frame.data));
          afterEntries.push(parsed.pos);
          linkAfterController.abort();
        }
      }
      assert.deepEqual(afterEntries, [e2.pos]);

      // Live contract validation on source=tasks and source=linked-tasks
      const extTask = srv.store.createExternalParentTask({
        id: "ext-contract-1",
        cwd: srv.dir,
        source: "host",
        agentId: "mock",
        agentSessionId: "s-ext-1",
        externalParentId: "parent-on-hub",
        remoteHost: "hub-a",
        title: "ExtContract",
        creationAnchor: {},
      });
      const tasksRes = await fetch(
        `${srv.origin}/api/v1/events/stream?source=tasks`,
        {
          headers: { Authorization: `Bearer ${admin.token}` },
          signal: tasksController.signal,
        },
      );
      const linkedRes = await fetch(
        `${srv.origin}/api/v1/events/stream?source=linked-tasks`,
        {
          headers: { Authorization: `Bearer ${peer.token}` },
          signal: peerAController.signal,
        },
      );
      assert.equal(tasksRes.status, 200);
      assert.equal(linkedRes.status, 200);

      const tasksFrames: Array<{ event?: string; data?: string }> = [];
      const linkedFrames: Array<{ event?: string; data?: string }> = [];
      const tasksReader = (async () => {
        try {
          for await (const f of readSseFrames(
            tasksRes.body!,
            tasksController.signal,
          )) {
            tasksFrames.push(f);
          }
        } catch (err) {
          if (!tasksController.signal.aborted) throw err;
        }
      })();
      const linkedReader = (async () => {
        try {
          for await (const f of readSseFrames(
            linkedRes.body!,
            peerAController.signal,
          )) {
            linkedFrames.push(f);
          }
        } catch (err) {
          if (!peerAController.signal.aborted) throw err;
        }
      })();

      await waitUntil(
        () => tasksFrames.length >= 2 && linkedFrames.length >= 2,
        2_000,
      );
      // Validate handshake + heartbeat + feed entry + message_chunk + resync against strict schemas
      SseConnectedFrameSchema.parse(JSON.parse(tasksFrames[0].data!));
      SseConnectedFrameSchema.parse(JSON.parse(linkedFrames[0].data!));
      const tasksFramesClientId = (
        JSON.parse(tasksFrames[0].data!) as { clientId: string }
      ).clientId;
      assert.equal(tasksFrames[1].event, "heartbeat");

      const row = srv.store.saveEvent(
        extTask.id,
        "assistant_message",
        { text: "hello" },
        { from_ref: "agent" },
      );
      srv.sseManager.broadcastFeedEntry({
        feed: extTask.id,
        pos: row.seq,
        prev: row.seq - 1,
        data: {
          id: row.id,
          taskId: row.task_id,
          seq: row.seq,
          type: row.type,
          data: row.data,
          fromRef: row.from_ref,
          createdAt: new Date(row.created_at).toISOString(),
        },
      });
      srv.sseManager.broadcast({
        type: "message_chunk",
        taskId: extTask.id,
        text: "chunk-1",
      });
      srv.sseManager.emitResync([extTask.id]);

      await waitUntil(
        () => linkedFrames.some((f) => f.data?.includes('"type":"resync"')),
        2_000,
      );
      await waitUntil(
        () => !srv.sseManager.clients.has(tasksFramesClientId),
        2_000,
      );
      tasksController.abort();
      peerAController.abort();
      await Promise.all([tasksReader, linkedReader]);

      // Validate tasks frames directly against strict schemas
      const taskData = tasksFrames
        .filter((f) => !f.event && f.data)
        .map((f) => JSON.parse(f.data!) as Record<string, unknown>);
      EventFeedEntrySchema.parse(taskData.find((d) => d.feed === extTask.id));
      SseMessageChunkFrameSchema.parse(
        taskData.find((d) => d.type === "message_chunk"),
      );
      assert.equal(
        taskData.some((d) => d.type === "resync"),
        false,
      );

      // Validate linked-tasks frames: strip sibling `root`, then validate against strict schemas
      const linkedData = linkedFrames
        .filter((f) => !f.event && f.data)
        .map((f) => JSON.parse(f.data!) as Record<string, unknown>);
      const linkedFeed = linkedData.find((d) => d.feed === extTask.id)!;
      assert.equal(linkedFeed.root, extTask.id);
      const { root: _r1, ...strippedFeed } = linkedFeed;
      EventFeedEntrySchema.parse(strippedFeed);

      const linkedChunk = linkedData.find((d) => d.type === "message_chunk")!;
      assert.equal(linkedChunk.root, extTask.id);
      const { root: _r2, ...strippedChunk } = linkedChunk;
      SseMessageChunkFrameSchema.parse(strippedChunk);

      const linkedResync = linkedData.find((d) => d.type === "resync")!;
      SseResyncFrameSchema.parse(linkedResync);
      assert.equal(linkedResync.root, extTask.id);
    } finally {
      tasksController.abort();
      peerAController.abort();
      linkController.abort();
      linkAfterController.abort();
      await srv.close();
    }
  });

  it("Acceptance 2: linked-tasks filtering, forwarded frames, idle peer, dynamic add/unarchive stop on same connection", async () => {
    const nodeA = await createAddressingNode({
      name: "A",
      enableSseRelay: true,
    });
    const nodeB = await createAddressingNode({
      name: "B",
      enableSseRelay: true,
    });
    const nodeC = await createAddressingNode({
      name: "C",
      enableSseRelay: true,
    });
    let idlePeerStream: SseStreamHandle | null = null;
    let aLinkedStream: SseStreamHandle | null = null;
    try {
      await nodeB.wirePeers([{ alias: "C", target: nodeC }]);
      await nodeA.wirePeers([{ alias: "B", target: nodeB }]);
      await waitUntil(
        () =>
          hasLinkedTasksClient(nodeB, "A") && hasLinkedTasksClient(nodeC, "B"),
        3_000,
      );

      // Idle peer D with zero delegations receives only handshake + heartbeat
      const idleToken = await nodeB.mintPeerToken("idle-peer-D");
      idlePeerStream = await openSseStream(nodeB, {
        token: idleToken,
        source: "linked-tasks",
      });
      // Also open a direct linked-tasks stream as peer A to inspect exact wire `root`
      const aTokenOnB = await nodeB.mintPeerToken("A");
      aLinkedStream = await openSseStream(nodeB, {
        token: aTokenOnB,
        source: "linked-tasks",
      });

      // B has local Y (unrelated) and A-delegated X (which delegates to C:W)
      const localY = seedLocalTask(
        nodeB,
        "y-local",
        nodeB.store.rootTaskId,
        "Y",
      );
      const taskX = seedRemoteChildEdge({
        hub: nodeA,
        owner: nodeB,
        hostAlias: "B",
        hubAliasOnOwner: "A",
        localParentId: nodeA.store.rootTaskId,
        remoteTaskId: "x-delegated",
        title: "X",
      });
      const taskW = seedRemoteChildEdge({
        hub: nodeB,
        owner: nodeC,
        hostAlias: "C",
        hubAliasOnOwner: "B",
        localParentId: taskX.id,
        remoteTaskId: "w-grandchild",
        title: "W",
      });

      // Emit on Y, instance frames, message_consumed, X, and C:W
      nodeB.sseManager.broadcast({
        type: "message_chunk",
        taskId: localY.id,
        text: "secret-local-y",
      });
      nodeB.sseManager.broadcast({
        type: "inbox_count_changed",
        pendingCount: 99,
      });
      nodeB.sseManager.broadcast({
        type: "connected",
        agentId: "mock",
        agent: { name: "mock", version: "1.0" },
        cancelTimeout: 1000,
      } as never);
      nodeB.sseManager.broadcast({
        type: "message_consumed",
        taskId: taskX.id,
        messageId: "m-1",
      } as never);
      nodeB.sseManager.broadcast({
        type: "message_chunk",
        taskId: taskX.id,
        text: "from-x",
      });
      nodeC.sseManager.broadcast({
        type: "message_chunk",
        taskId: taskW.id,
        text: "from-c-w",
      });

      await waitUntil(
        () =>
          countFrames(
            aLinkedStream!,
            (f) => f.json?.text === "from-x" && f.json.root === taskX.id,
          ) === 1 &&
          countFrames(
            aLinkedStream!,
            (f) => f.json?.text === "from-c-w" && f.json.root === taskX.id,
          ) === 1,
        3_000,
      );

      // Verify exclusions on A's stream and idle peer D's stream
      assert.equal(
        countFrames(aLinkedStream, (f) => f.json?.text === "secret-local-y"),
        0,
      );
      assert.equal(
        countFrames(
          aLinkedStream,
          (f) =>
            f.json?.type === "inbox_count_changed" ||
            f.json?.type === "message_consumed" ||
            (f.json?.type === "connected" && "agent" in f.json),
        ),
        0,
      );
      assert.equal(idlePeerStream.frames.length, 0);
      assert.equal(idlePeerStream.connectedFrames.length, 1);
      assert.ok(idlePeerStream.heartbeats.length >= 1);

      // New delegation Z starts delivering on the SAME linked-tasks connection (no reconnect)
      const connectsBefore = aLinkedStream.connectedFrames.length;
      const taskZ = seedRemoteChildEdge({
        hub: nodeA,
        owner: nodeB,
        hostAlias: "B",
        hubAliasOnOwner: "A",
        localParentId: nodeA.store.rootTaskId,
        remoteTaskId: "z-dynamic",
        title: "Z",
      });
      nodeB.sseManager.broadcast({
        type: "message_chunk",
        taskId: taskZ.id,
        text: "from-z-before-unarchive",
      });
      await waitUntil(
        () =>
          countFrames(
            aLinkedStream!,
            (f) =>
              f.json?.text === "from-z-before-unarchive" &&
              f.json.root === taskZ.id,
          ) === 1,
        3_000,
      );
      assert.equal(aLinkedStream.connectedFrames.length, connectsBefore);

      // Archive then unarchive Z on B -> external parent relation removed atomically;
      // Z stops delivering IMMEDIATELY on the same connection
      nodeB.store.archiveTask(taskZ.id);
      nodeB.store.unarchiveTask(taskZ.id);
      nodeB.sseManager.broadcast({
        type: "message_chunk",
        taskId: taskZ.id,
        text: "from-z-after-unarchive",
      });
      nodeB.sseManager.broadcast({
        type: "message_chunk",
        taskId: taskX.id,
        text: "sentinel-after-z-unarchive",
      });
      await waitUntil(
        () =>
          countFrames(
            aLinkedStream!,
            (f) => f.json?.text === "sentinel-after-z-unarchive",
          ) === 1,
        3_000,
      );
      assert.equal(
        countFrames(
          aLinkedStream,
          (f) => f.json?.text === "from-z-after-unarchive",
        ),
        0,
        "unarchived task must immediately stop delivering on the same linked-tasks connection",
      );
    } finally {
      idlePeerStream?.close();
      aLinkedStream?.close();
      await nodeA.close();
      await nodeB.close();
      await nodeC.close();
    }
  });

  it("Acceptance 3: link handshake-before-watch single backlog, bidirectional cleanup, stall vs heartbeat without EOF, and forwarder channel isolation", async () => {
    const srv = await startBareStreamServer({ heartbeatMs: 40 });
    const hubDir = mkdtempSync(join(tmpdir(), "webagent-14a-hub-"));
    const hubStore = new Store(join(hubDir, "hub.db"));
    let forwarder: RegressionForwarder | null = null;
    try {
      const peer = await srv.authStore.addToken("hub-link", "api");

      const enqueueRelation = (title: string) =>
        srv.store.enqueueOutbox({
          remoteRole: "parent",
          remoteHost: "hub-link",
          category: "relation",
          data: {
            kind: "child_title",
            parentTaskId: hubStore.rootTaskId,
            childTaskId: "remote-child-1",
            title,
          },
        });

      // 3a) Single backlog entry followed by total silence must be applied (proves handshake precedes watch)
      const solo = enqueueRelation("SoloTitle");
      const conn = new HostConnection({
        url: srv.origin,
        token: peer.token,
      });
      let connectedCount = 0;
      const consumer = new LinkSyncHubConsumer({
        host: "owner",
        store: hubStore,
        transport: conn.feedTransport(),
        retryDelay: () => 50,
        onConnected: () => {
          connectedCount += 1;
        },
      });
      consumer.start();
      try {
        await waitUntil(
          () => hubStore.getOutboxCursor("child", "owner") === solo.pos,
          2_000,
          "single backlog entry followed by silence must be applied",
        );
        assert.equal(connectedCount, 1);
      } finally {
        consumer.stop();
      }

      // 3b) Bidirectional cleanup: on client close, watch stops receiving newly committed rows
      const deliveredAfterClose: number[] = [];
      let activeUnsubCount = 0;
      const origWatch = srv.linkSyncOwner.watch.bind(srv.linkSyncOwner);
      srv.linkSyncOwner.watch = (host, after, observer) => {
        const unsub = origWatch(host, after, {
          entry: (frame) => {
            deliveredAfterClose.push(frame.pos);
            return observer.entry(frame);
          },
          closed: (error) => {
            observer.closed?.(error);
          },
        });
        return () => {
          activeUnsubCount += 1;
          unsub();
        };
      };
      const abortWatch = new AbortController();
      const watchRes = await fetch(
        `${srv.origin}/api/v1/events/stream?source=link&after=${solo.pos}`,
        {
          headers: { Authorization: `Bearer ${peer.token}` },
          signal: abortWatch.signal,
        },
      );
      assert.equal(watchRes.status, 200);
      const readFirst = (async () => {
        try {
          for await (const f of readSseFrames(
            watchRes.body!,
            abortWatch.signal,
          )) {
            if (f.event === "connected") abortWatch.abort();
          }
        } catch (err) {
          if (!abortWatch.signal.aborted) throw err;
        }
      })();
      await readFirst;
      await waitUntil(() => activeUnsubCount === 1, 2_000);
      const afterCloseRow = enqueueRelation("AfterClose");
      srv.linkSyncOwner.publish(afterCloseRow.entry_id);
      await new Promise((r) => setTimeout(r, 40));
      assert.equal(
        deliveredAfterClose.includes(afterCloseRow.pos),
        false,
        "closed watch must not receive newly committed outbox rows",
      );
      srv.linkSyncOwner.watch = origWatch;

      // 3c) Real handler + LinkSyncHubConsumer: heartbeats keep silent stream alive past stall threshold;
      // blocking heartbeats while socket stays OPEN triggers stall redial from durable cursor
      let blockHeartbeats = false;
      let linkConnects = 0;
      let stallFailures = 0;
      let blockedHeartbeatFrames = 0;
      const linkAfterValues: string[] = [];
      const stallFetch: typeof fetch = async (input, init) => {
        const res = await fetch(input, init);
        const urlStr =
          typeof input === "string"
            ? input
            : input instanceof URL
              ? input.href
              : input.url;
        if (!urlStr.includes("source=link") || !res.body) return res;
        linkAfterValues.push(
          new URL(urlStr, srv.origin).searchParams.get("after")!,
        );
        const decoder = new TextDecoder();
        const encoder = new TextEncoder();
        const upstream = res.body.getReader();
        const filtered = new ReadableStream<Uint8Array>({
          async pull(controller) {
            for (;;) {
              const { done, value } = await upstream.read();
              if (done) {
                controller.close();
                return;
              }
              const text = decoder.decode(value, { stream: true });
              if (blockHeartbeats && text.includes("event: heartbeat")) {
                blockedHeartbeatFrames += 1;
                continue;
              }
              controller.enqueue(encoder.encode(text));
              return;
            }
          },
          cancel() {
            void upstream.cancel().catch(() => undefined);
          },
        });
        return new Response(filtered, {
          status: res.status,
          headers: res.headers,
        });
      };
      const stallHubDir = mkdtempSync(join(tmpdir(), "webagent-14a-stall-"));
      const stallHubStore = new Store(join(stallHubDir, "hub.db"));
      let fakeNow = 1_000;
      let watchdogCb: (() => void) | null = null;
      const stallConn = new HostConnection(
        { url: srv.origin, token: peer.token },
        { fetch: stallFetch },
      );
      const stallConsumer = new LinkSyncHubConsumer({
        host: "owner",
        store: stallHubStore,
        transport: stallConn.feedTransport(),
        retryDelay: () => 20,
        clock: {
          now: () => fakeNow,
          setInterval: (cb) => {
            watchdogCb = cb;
            return 1;
          },
          clearInterval: () => {
            watchdogCb = null;
          },
        },
        onConnected: () => {
          linkConnects += 1;
        },
        onFailure: ({ kind }) => {
          if (kind === "stalled") stallFailures += 1;
        },
      });
      stallConsumer.start();
      try {
        await waitUntil(
          () =>
            linkConnects === 1 &&
            stallHubStore.getOutboxCursor("child", "owner") ===
              afterCloseRow.pos,
          2_000,
        );
        // Advance clock by 20s per step while heartbeats keep arriving (total > 60s > 45s stall timeout)
        for (let i = 0; i < 3; i++) {
          await new Promise((r) => setTimeout(r, 60));
          fakeNow += 20_000;
          (watchdogCb as (() => void) | null)?.();
        }
        assert.equal(
          stallFailures,
          0,
          "heartbeats must prevent stall redial while silent",
        );
        assert.equal(linkConnects, 1);

        // Now block real heartbeats while keeping the socket OPEN, then prove
        // the watchdog alone triggers redial from the durable cursor.
        blockHeartbeats = true;
        await waitUntil(() => blockedHeartbeatFrames > 0, 1_000);
        fakeNow += 60_000;
        (watchdogCb as (() => void) | null)?.();
        await waitUntil(() => stallFailures === 1, 2_000);
        blockHeartbeats = false;
        const postStallRow = enqueueRelation("PostStall");
        srv.linkSyncOwner.publish(postStallRow.entry_id);
        await waitUntil(
          () =>
            linkConnects === 2 &&
            stallHubStore.getOutboxCursor("child", "owner") ===
              postStallRow.pos,
          2_000,
          "after stall redial, consumer resumes from durable cursor",
        );
        assert.equal(
          linkAfterValues.at(-1),
          String(afterCloseRow.pos),
          "stall redial requests replay from the durable applied cursor",
        );
      } finally {
        stallConsumer.stop();
        stallHubStore.close();
        rmSync(stallHubDir, { recursive: true, force: true });
      }

      // 3d) RegressionForwarder isolates watch (source=link) from linked-tasks to the same peer
      forwarder = await RegressionForwarder.start(srv.origin, {
        post: "/api/v1/link/entries",
        watch: "/api/v1/events/stream?source=link",
      });
      forwarder.disconnect("watch");
      const linkBlocked = await fetch(
        `${forwarder.origin}/api/v1/events/stream?source=link&after=0`,
        { headers: { Authorization: `Bearer ${peer.token}` } },
      );
      assert.equal(
        linkBlocked.status,
        503,
        "disconnected watch blocks source=link",
      );
      const ltAbort = new AbortController();
      const ltOpen = await fetch(
        `${forwarder.origin}/api/v1/events/stream?source=linked-tasks`,
        {
          headers: { Authorization: `Bearer ${peer.token}` },
          signal: ltAbort.signal,
        },
      );
      assert.equal(
        ltOpen.status,
        200,
        "disconnecting watch must not affect source=linked-tasks",
      );
      ltAbort.abort();
      await ltOpen.body?.cancel().catch(() => undefined);

      forwarder.connect("watch");
      forwarder.disconnect("linked-tasks");
      const ltBlocked = await fetch(
        `${forwarder.origin}/api/v1/events/stream?source=linked-tasks`,
        { headers: { Authorization: `Bearer ${peer.token}` } },
      );
      assert.equal(
        ltBlocked.status,
        503,
        "disconnected linked-tasks blocks source=linked-tasks",
      );
      const linkAbort2 = new AbortController();
      const linkOpen = await fetch(
        `${forwarder.origin}/api/v1/events/stream?source=link&after=0`,
        {
          headers: { Authorization: `Bearer ${peer.token}` },
          signal: linkAbort2.signal,
        },
      );
      assert.equal(
        linkOpen.status,
        200,
        "disconnecting linked-tasks must not affect source=link",
      );
      linkAbort2.abort();
      await linkOpen.body?.cancel().catch(() => undefined);
    } finally {
      await forwarder?.close();
      hubStore.close();
      rmSync(hubDir, { recursive: true, force: true });
      await srv.close();
    }
  });

  it("Acceptance 4: token revocation closes all 3 sources within one heartbeat, and SyncHub handles replacement + same-name rotation cleanly", async () => {
    const srv = await startBareStreamServer({ heartbeatMs: 30 });
    try {
      const peer = await srv.authStore.addToken("peer-revoke", "api");

      // Open all 3 stream types with the same token
      const openSource = async (source: string) => {
        const res = await fetch(
          `${srv.origin}/api/v1/events/stream?source=${source}`,
          { headers: { Authorization: `Bearer ${peer.token}` } },
        );
        assert.equal(res.status, 200);
        const reader = res.body!.getReader();
        const first = await reader.read();
        assert.equal(first.done, false);
        const ended = (async () => {
          for (;;) {
            const chunk = await reader.read();
            if (chunk.done) return;
          }
        })();
        return { ended };
      };
      const sTasks = await openSource("tasks");
      const sLinked = await openSource("linked-tasks");
      const sLink = await openSource("link");
      assert.equal(srv.sseManager.size, 3);

      // Revoke peer token -> all 3 close within one heartbeat interval
      await srv.authStore.revokeToken("peer-revoke");
      await Promise.all([sTasks.ended, sLinked.ended, sLink.ended]);
      await waitUntil(() => srv.sseManager.size === 0, 1_000);

      // Browser SyncHub with 2 tabs against real HTTP server:
      // Case A: credential replacement (tok1 -> tok2): old clientId cleaned up, 2 tabs redial ONCE
      const tok1 = await srv.authStore.addToken("browser-1", "api");
      const tok2 = await srv.authStore.addToken("browser-2", "api");
      let streamDials = 0;
      let holdOldToken401 = false;
      let releaseOldToken401: (() => void) | null = null;
      let oldToken401Held = false;
      const hub = new SyncHub({
        fetchImpl: async (input: RequestInfo | URL, init?: RequestInit) => {
          const url =
            typeof input === "string"
              ? input
              : input instanceof URL
                ? input.href
                : input.url;
          if (url.startsWith("/api/v1/events/stream")) {
            streamDials += 1;
            const headers = new Headers(init?.headers);
            if (
              holdOldToken401 &&
              headers.get("Authorization") === `Bearer ${tok2.token}`
            ) {
              holdOldToken401 = false;
              oldToken401Held = true;
              await new Promise<void>((resolve) => {
                releaseOldToken401 = resolve;
              });
              return new Response(null, { status: 401 });
            }
          }
          return fetch(`${srv.origin}${url}`, init);
        },
      });
      const tab1 = createDirectPortPair();
      const tab2 = createDirectPortPair();
      const msgs1: HubToTabMessage[] = [];
      const msgs2: HubToTabMessage[] = [];
      tab1.tabPort.onMessage((m) => msgs1.push(m));
      tab2.tabPort.onMessage((m) => msgs2.push(m));
      try {
        hub.attach(tab1.hubPort);
        hub.attach(tab2.hubPort);
        tab1.tabPort.postMessage({
          type: "hello",
          token: tok1.token,
          visible: true,
          taskId: "t1",
          admissionId: "adm-1",
        });
        tab2.tabPort.postMessage({
          type: "hello",
          token: tok1.token,
          visible: true,
          taskId: "t2",
          admissionId: "adm-2",
        });
        await waitUntil(() => msgs1.some((m) => m.type === "connected"), 2_000);
        const firstClientId = hub.getClientId()!;
        assert.ok(firstClientId);
        assert.equal(streamDials, 1);

        // Replace credential with tok2 -> both tabs redial only once, old clientId removed on server
        tab1.tabPort.postMessage({
          type: "auth_update",
          token: tok2.token,
          expectedAuthGen: 1,
          admissionId: "adm-1b",
        });
        tab2.tabPort.postMessage({
          type: "auth_update",
          token: tok2.token,
          expectedAuthGen: 2,
          admissionId: "adm-2b",
        });
        await waitUntil(
          () =>
            hub.getClientId() !== null && hub.getClientId() !== firstClientId,
          2_000,
        );
        await waitUntil(
          () => !srv.sseManager.clients.has(firstClientId),
          2_000,
          "old clientId must be cleaned up on server",
        );
        assert.equal(streamDials, 2, "two tabs must redial only once");

        // Case B: Same-name token rotation (revoke "browser-2" and recreate "browser-2" with new hash)
        const secondClientId = hub.getClientId()!;
        const dialsBeforeRotation = streamDials;
        holdOldToken401 = true;
        await srv.authStore.revokeToken("browser-2");
        const tok2Rotated = await srv.authStore.addToken("browser-2", "api");
        // Old stream has old hash -> closed on next heartbeat even though token name "browser-2" exists!
        await waitUntil(
          () => !srv.sseManager.clients.has(secondClientId),
          2_000,
          "old hash connection must be closed even when same-name token exists",
        );
        await waitUntil(() => oldToken401Held, 4_500);
        // Updating to rotated token connects cleanly without old 401 polluting new gen
        const curGen = msgs1
          .filter((m) => m.type === "auth_gen")
          .reduce((max, m) => Math.max(max, m.authGen), 2);
        tab1.tabPort.postMessage({
          type: "auth_update",
          token: tok2Rotated.token,
          expectedAuthGen: curGen,
          admissionId: "adm-1c",
        });
        tab2.tabPort.postMessage({
          type: "auth_update",
          token: tok2Rotated.token,
          expectedAuthGen: curGen + 1,
          admissionId: "adm-2c",
        });
        await waitUntil(
          () =>
            hub.getClientId() !== null &&
            hub.getClientId() !== secondClientId &&
            srv.sseManager.clients.has(hub.getClientId()!),
          2_000,
        );
        (releaseOldToken401 as (() => void) | null)?.();
        await new Promise((resolve) => setTimeout(resolve, 50));
        assert.equal(
          streamDials,
          (dialsBeforeRotation as number) + 2,
          "one stale old-token dial plus one shared rotated-token dial",
        );
        assert.equal(
          msgs1.some(
            (m) => m.type === "auth_invalid" && m.admissionId === "adm-1c",
          ),
          false,
          "late 401 from old generation must not pollute new generation",
        );
        assert.equal(
          msgs2.some(
            (m) => m.type === "auth_invalid" && m.admissionId === "adm-2c",
          ),
          false,
        );
      } finally {
        hub.dispose();
      }
    } finally {
      await srv.close();
    }
  });

  it("Acceptance 9: forwarded attachment URL signatures and permission_request.rawInput remain identical to owner output", async () => {
    const nodeA = await createAddressingNode({
      name: "A",
      enableSseRelay: true,
    });
    const nodeB = await createAddressingNode({
      name: "B",
      enableSseRelay: true,
    });
    const nodeC = await createAddressingNode({
      name: "C",
      enableSseRelay: true,
    });
    let browserA: SseStreamHandle | null = null;
    let browserC: SseStreamHandle | null = null;
    try {
      // Give A, B, C distinct attachment secrets so any accidental re-sign by B or A would change `sig`!
      nodeA.sseManager.setAttachmentSecret(Buffer.alloc(32, 0x11));
      nodeB.sseManager.setAttachmentSecret(Buffer.alloc(32, 0x22));
      nodeC.sseManager.setAttachmentSecret(Buffer.alloc(32, 0x33));

      await nodeB.wirePeers([{ alias: "C", target: nodeC }]);
      await nodeA.wirePeers([{ alias: "B", target: nodeB }]);
      await waitUntil(
        () =>
          hasLinkedTasksClient(nodeB, "A") && hasLinkedTasksClient(nodeC, "B"),
        3_000,
      );

      const rB = seedRemoteChildEdge({
        hub: nodeA,
        owner: nodeB,
        hostAlias: "B",
        hubAliasOnOwner: "A",
        localParentId: nodeA.store.rootTaskId,
        remoteTaskId: "rB-sig",
        title: "RB",
      });
      const rC = seedRemoteChildEdge({
        hub: nodeB,
        owner: nodeC,
        hostAlias: "C",
        hubAliasOnOwner: "B",
        localParentId: rB.id,
        remoteTaskId: "rC-sig",
        title: "RC",
      });

      browserA = await openSseStream(nodeA);
      browserC = await openSseStream(nodeC);

      const attUrl = `/api/v1/tasks/${rC.id}/attachments/photo.png?exp=1&sig=old`;
      nodeC.sseManager.broadcast({
        type: "agent_image",
        taskId: rC.id,
        url: attUrl,
        mimeType: "image/png",
      } as never);
      const rawInput = {
        command: "rm -rf /tmp/demo",
        attachment: `/api/v1/tasks/${rC.id}/attachments/photo.png`,
      };
      nodeC.sseManager.broadcast({
        type: "permission_request",
        taskId: rC.id,
        requestId: "perm-9",
        toolName: "bash",
        title: "Run bash",
        rawInput,
        options: [],
      } as never);

      await waitUntil(
        () =>
          countFrames(browserA!, (f) => f.json?.type === "agent_image") === 1 &&
          countFrames(
            browserA!,
            (f) => f.json?.type === "permission_request",
          ) === 1 &&
          countFrames(browserC!, (f) => f.json?.type === "agent_image") === 1 &&
          countFrames(
            browserC!,
            (f) => f.json?.type === "permission_request",
          ) === 1,
        3_000,
      );

      const imgOwner = browserC.frames.find(
        (f) => f.json?.type === "agent_image",
      )!.json!;
      const imgForwarded = browserA.frames.find(
        (f) => f.json?.type === "agent_image",
      )!.json!;
      assert.equal(
        imgForwarded.url,
        imgOwner.url,
        "forwarded attachment URL signature must match owner verbatim",
      );
      assert.notEqual(
        imgOwner.url,
        attUrl,
        "owner must have freshly signed the attachment URL",
      );

      const permOwner = browserC.frames.find(
        (f) => f.json?.type === "permission_request",
      )!.json!;
      const permForwarded = browserA.frames.find(
        (f) => f.json?.type === "permission_request",
      )!.json!;
      assert.deepEqual(permForwarded.rawInput, rawInput);
      assert.deepEqual(permForwarded.rawInput, permOwner.rawInput);
    } finally {
      browserA?.close();
      browserC?.close();
      await nodeA.close();
      await nodeB.close();
      await nodeC.close();
    }
  });
});
