import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createAddressingNode } from "./remote-addressing-helpers.ts";
import {
  countFrames,
  createControllableClock,
  hasScopedClient,
  httpJson,
  openSseStream,
  seedLocalTask,
  seedRemoteChildEdge,
  waitForEnded,
  waitUntil,
  type SseStreamHandle,
} from "./remote-sse-helpers.ts";

describe("PR ③: SSE relay recovery and detail relations", () => {
  describe("recovery", () => {
    it("breaks one of two opposite edges -> disconnects ancestor browser only, leaves unrelated reverse stream intact, bounded reconnects, preserves post-snapshot ephemeral ordering", async () => {
      const nodeA = await createAddressingNode({
        name: "A",
        enableSseRelay: true,
        sseRetryDelay: () => 40,
      });
      const nodeB = await createAddressingNode({
        name: "B",
        enableSseRelay: true,
        sseRetryDelay: () => 40,
      });
      let browserA: SseStreamHandle | null = null;
      let browserA2: SseStreamHandle | null = null;
      let browserB: SseStreamHandle | null = null;
      try {
        await nodeA.wirePeers([{ alias: "B", target: nodeB }]);
        await nodeB.wirePeers([{ alias: "A", target: nodeA }]);

        const pA = seedLocalTask(
          nodeA,
          "pA-rec",
          nodeA.store.rootTaskId,
          "P_A",
        );
        const pB = seedLocalTask(
          nodeB,
          "pB-rec",
          nodeB.store.rootTaskId,
          "P_B",
        );

        const rB = seedRemoteChildEdge({
          hub: nodeA,
          owner: nodeB,
          hostAlias: "B",
          hubAliasOnOwner: "A",
          localParentId: pA.id,
          remoteTaskId: "rB-rec",
          title: "R_B",
        });
        const rA = seedRemoteChildEdge({
          hub: nodeB,
          owner: nodeA,
          hostAlias: "A",
          hubAliasOnOwner: "B",
          localParentId: pB.id,
          remoteTaskId: "rA-rec",
          title: "R_A",
        });

        // Wait for BOTH relays to finish digesting their first connect (including any first-connect kick)
        await waitUntil(
          () =>
            hasScopedClient(nodeB, rB.id) &&
            hasScopedClient(nodeA, rA.id) &&
            nodeA.relayConnects.some((e) => e.remoteTaskId === rB.id) &&
            nodeB.relayConnects.some((e) => e.remoteTaskId === rA.id),
          3_000,
          "expected both opposite edges to digest first connect",
        );

        // Capture the clientId of B's reverse scoped stream (scope=R_A) on A
        const reverseClientOnA = [...nodeA.sseManager.clients.values()].find(
          (c) => c.scopeTaskId === rA.id,
        );
        assert.ok(reverseClientOnA, "reverse scoped stream exists on A");
        const reverseClientIdBefore = reverseClientOnA.id;
        const connectsBefore = nodeA.relayConnects.length;

        browserA = await openSseStream(nodeA);
        browserB = await openSseStream(nodeB);

        const streamOpensBefore = nodeA.outbound.filter((r) =>
          r.path.startsWith("/api/v1/events/stream"),
        ).length;

        // Break ONLY edge P_A@A -> R_B@B by closing A's scoped client on B
        const edgeClientOnB = [...nodeB.sseManager.clients.values()].find(
          (c) => c.scopeTaskId === rB.id,
        );
        assert.ok(edgeClientOnB);
        edgeClientOnB.res.end();

        // Publish a missed persisted event on R_B while disconnected (or during reconnect)
        nodeB.store.saveEvent(
          rB.id,
          "assistant_message",
          { text: "during-outage" },
          { from_ref: "agent" },
        );

        // Wait for A's upstream to reconnect -> A disconnects browserA
        await waitForEnded(
          browserA,
          2_000,
          "expected ancestor browserA to disconnect on upstream reconnect",
        );
        assert.equal(
          browserA.isEnded(),
          true,
          "ancestor browserA disconnected on upstream reconnect",
        );
        await waitUntil(
          () => nodeA.relayConnects.length === connectsBefore + 1,
          2_000,
          "expected exactly one reconnect on broken edge",
        );

        // Reconnect browserA and emit post-snapshot ephemeral frame right at the real GET /snapshot cut point
        browserA2 = await openSseStream(nodeA);
        let snapshotIntercepted = false;
        nodeB.setRequestInterceptor(async (req, _res, next) => {
          await next();
          if (
            !snapshotIntercepted &&
            req.method === "GET" &&
            (req.url ?? "").startsWith(
              `/api/v1/tasks/${encodeURIComponent(rB.id)}/snapshot`,
            )
          ) {
            snapshotIntercepted = true;
            nodeB.sseManager.broadcast({
              type: "message_chunk",
              taskId: rB.id,
              text: "after-snapshot-ephemeral",
            });
          }
        });
        const snapResp = await httpJson(
          nodeA.origin,
          `/api/v1/tasks/${encodeURIComponent(rB.id)}/snapshot`,
          { token: nodeA.userToken },
        );
        assert.equal(snapResp.status, 200);
        assert.equal(snapshotIntercepted, true, "snapshot barrier fired");
        nodeB.setRequestInterceptor(undefined);

        const catchup = await httpJson(
          nodeA.origin,
          `/api/v1/tasks/${encodeURIComponent(rB.id)}/events`,
          { token: nodeA.userToken },
        );
        assert.equal(catchup.status, 200);
        const events = (catchup.json as { events: unknown[] }).events;
        assert.ok(
          events.some((e) => JSON.stringify(e).includes("during-outage")),
          "browserA catches up persisted event via routed events endpoint",
        );

        await waitUntil(
          () =>
            countFrames(
              browserA2!,
              (f) =>
                f.json?.type === "message_chunk" &&
                f.json.taskId === rB.id &&
                f.json.text === "after-snapshot-ephemeral",
            ) === 1,
          3_000,
          "expected post-snapshot ephemeral update on reconnected browserA2",
        );

        // Flush sentinel on the unrelated reverse edge to confirm browserB stays live and open
        nodeA.sseManager.broadcast({
          type: "message_chunk",
          taskId: rA.id,
          text: "reverse-still-alive",
        });
        await waitUntil(
          () =>
            countFrames(
              browserB!,
              (f) =>
                f.json?.type === "message_chunk" &&
                f.json.taskId === rA.id &&
                f.json.text === "reverse-still-alive",
            ) === 1,
          3_000,
          "expected unrelated reverse stream to keep delivering to browserB",
        );

        // Unrelated reverse stream (scope=R_A on A) and browserB were NOT disconnected!
        assert.equal(
          browserB.isEnded(),
          false,
          "unrelated browserB was not disconnected",
        );
        const reverseClientAfter = [...nodeA.sseManager.clients.values()].find(
          (c) => c.scopeTaskId === rA.id,
        );
        assert.equal(
          reverseClientAfter?.id,
          reverseClientIdBefore,
          "unrelated reverse scoped stream on A was not disconnected",
        );

        // Reconnects are bounded (exactly 1 reconnect on the broken edge)
        const streamOpensAfter = nodeA.outbound.filter((r) =>
          r.path.startsWith("/api/v1/events/stream"),
        ).length;
        assert.equal(
          streamOpensAfter - streamOpensBefore,
          1,
          "reconnect count is bounded to 1",
        );
        assert.equal(nodeA.relayConnects.length, connectsBefore + 1);
      } finally {
        browserA?.close();
        browserA2?.close();
        browserB?.close();
        await nodeA.close();
        await nodeB.close();
      }
    });

    it("delivers live output when a new edge is created and its task is opened and prompted immediately", async () => {
      const hub = await createAddressingNode({
        name: "hub",
        enableSseRelay: true,
        sseRetryDelay: () => 40,
      });
      const owner = await createAddressingNode({
        name: "owner",
        enableSseRelay: true,
      });
      let browserBefore: SseStreamHandle | null = null;
      let browserAfter: SseStreamHandle | null = null;
      try {
        await hub.wirePeers([{ alias: "owner", target: owner }]);
        browserBefore = await openSseStream(hub);

        // Hold the new edge's upstream connect so we open and prompt BEFORE the upstream is ready
        let releaseUpstream!: () => void;
        let upstreamBlocked = false;
        hub.setFetchInterceptor(async (input, init, next) => {
          const url =
            typeof input === "string"
              ? input
              : input instanceof URL
                ? input.toString()
                : input.url;
          if (url.includes("/api/v1/events/stream")) {
            upstreamBlocked = true;
            await new Promise<void>((resolve) => {
              releaseUpstream = resolve;
            });
          }
          return next(input, init);
        });

        const rNew = seedRemoteChildEdge({
          hub,
          owner,
          hostAlias: "owner",
          hubAliasOnOwner: "hub",
          localParentId: hub.store.rootTaskId,
          remoteTaskId: "r-new-immediate",
          title: "NewImmediate",
        });

        await waitUntil(
          () => upstreamBlocked,
          2_000,
          "expected new edge upstream connect to reach barrier",
        );
        assert.equal(
          hasScopedClient(owner, rNew.id),
          false,
          "upstream is NOT connected yet when task is opened and prompted",
        );

        // Open detail and prompt IMMEDIATELY while upstream is still connecting
        const detailResp = await httpJson(
          hub.origin,
          `/api/v1/tasks/${encodeURIComponent(rNew.id)}`,
          { token: hub.userToken },
        );
        assert.equal(detailResp.status, 200);
        const promptResp = await httpJson(
          hub.origin,
          `/api/v1/tasks/${encodeURIComponent(rNew.id)}/prompt`,
          {
            method: "POST",
            token: hub.userToken,
            body: { text: "go" },
          },
        );
        assert.equal(promptResp.status, 202);

        // Owner produces output BEFORE upstream connects (browserBefore cannot receive it live)
        owner.store.saveEvent(
          rNew.id,
          "assistant_message",
          { text: "output-before-upstream-ready" },
          { from_ref: "agent" },
        );

        // Release upstream connect -> first connect kicks browserBefore so it reconnects & catches up
        hub.setFetchInterceptor(undefined);
        releaseUpstream();

        await waitForEnded(
          browserBefore,
          2_000,
          "expected hub browser to disconnect on new edge first connect",
        );
        assert.equal(browserBefore.isEnded(), true);
        assert.equal(hasScopedClient(owner, rNew.id), true);

        // Browser reconnects, catches up output emitted before upstream was ready, and receives live frames
        browserAfter = await openSseStream(hub);
        const catchup = await httpJson(
          hub.origin,
          `/api/v1/tasks/${encodeURIComponent(rNew.id)}/events`,
          { token: hub.userToken },
        );
        assert.equal(catchup.status, 200);
        assert.ok(
          JSON.stringify(catchup.json).includes("output-before-upstream-ready"),
          "reconnected browser catches up output from immediate prompt",
        );

        owner.sseManager.broadcast({
          type: "message_chunk",
          taskId: rNew.id,
          text: "live-after-immediate-prompt",
        });
        await waitUntil(
          () =>
            countFrames(
              browserAfter!,
              (f) =>
                f.json?.type === "message_chunk" &&
                f.json.taskId === rNew.id &&
                f.json.text === "live-after-immediate-prompt",
            ) === 1,
          3_000,
          "expected live output after immediate open and prompt",
        );
      } finally {
        browserBefore?.close();
        browserAfter?.close();
        await hub.close();
        await owner.close();
      }
    });

    it("cancels in-flight connect and retry on edge removal (delete cascade and child_left) so stale callbacks never reattach", async () => {
      const clock = createControllableClock();
      const hub = await createAddressingNode({
        name: "hub",
        enableSseRelay: true,
        sseRetryDelay: () => 50,
        sseClock: clock,
      });
      const owner = await createAddressingNode({
        name: "owner",
        enableSseRelay: true,
      });
      try {
        await hub.wirePeers([{ alias: "owner", target: owner }]);

        // Hold stream opens so we can remove the edge while an attempt is in-flight
        let releaseFirstAttempt!: () => void;
        let firstSignal: AbortSignal | undefined;
        let streamFetches = 0;
        hub.setFetchInterceptor(async (input, init, next) => {
          const url =
            typeof input === "string"
              ? input
              : input instanceof URL
                ? input.toString()
                : input.url;
          if (url.includes("/api/v1/events/stream")) {
            streamFetches += 1;
            firstSignal = init?.signal ?? undefined;
            await new Promise<void>((resolve) => {
              releaseFirstAttempt = resolve;
              init?.signal?.addEventListener(
                "abort",
                () => {
                  resolve();
                },
                { once: true },
              );
            });
            if (init?.signal?.aborted) {
              throw new DOMException("Aborted", "AbortError");
            }
          }
          return next(input, init);
        });

        // Case 1: edge removal via local delete cascade while stream fetch is in flight
        const localParent = seedLocalTask(
          hub,
          "p-del-race",
          hub.store.rootTaskId,
          "DelRace",
        );
        const rDel = seedRemoteChildEdge({
          hub,
          owner,
          hostAlias: "owner",
          hubAliasOnOwner: "hub",
          localParentId: localParent.id,
          remoteTaskId: "r-del-race",
          title: "RDel",
        });
        await waitUntil(
          () => streamFetches === 1,
          2_000,
          "expected in-flight stream fetch",
        );
        const relay = hub.remoteSseRelay;
        assert.ok(relay);
        assert.equal(relay.activeEdgeCount(), 1);
        assert.ok(firstSignal, "expected AbortSignal on stream fetch");
        assert.equal(firstSignal.aborted, false);

        // Delete parent locally while attempt is in flight -> signal aborts, zero retry timer armed
        hub.store.deleteTask(localParent.id);
        assert.equal(
          firstSignal.aborted,
          true,
          "delete cascade aborts in-flight stream fetch signal",
        );
        releaseFirstAttempt();
        assert.equal(relay.activeEdgeCount(), 0);
        clock.advance(60_000);
        assert.equal(clock.pendingTimeoutCount(), 0);
        assert.equal(
          streamFetches,
          1,
          "zero retry fetches fire after delete cascade removal",
        );
        assert.equal(hasScopedClient(owner, rDel.id), false);

        // Case 2: edge removal via child_left while retry timer is armed after a real 503 stream fetch
        let childLeftFetches = 0;
        hub.setFetchInterceptor(async (input, init, next) => {
          const url =
            typeof input === "string"
              ? input
              : input instanceof URL
                ? input.toString()
                : input.url;
          if (url.includes("/api/v1/events/stream")) {
            childLeftFetches += 1;
            return new Response("upstream down", { status: 503 });
          }
          return next(input, init);
        });
        const rLeft = seedRemoteChildEdge({
          hub,
          owner,
          hostAlias: "owner",
          hubAliasOnOwner: "hub",
          localParentId: hub.store.rootTaskId,
          remoteTaskId: "r-child-left",
          title: "RLeft",
        });
        await waitUntil(
          () => childLeftFetches === 1 && clock.pendingTimeoutCount() >= 1,
          2_000,
          "expected real 503 fetch and armed retry timer",
        );
        assert.equal(relay.activeEdgeCount(), 1);

        // Apply child_left link feed operation to remove the edge while retry timer is armed
        hub.store.applyLinkFeedOperation({
          remoteRole: "child",
          remoteHost: "owner",
          expectedApplied: 0,
          nextApplied: 1,
          envelope: {
            id: "child-left-1",
            category: "relation",
            data: {
              kind: "child_left",
              parentTaskId: hub.store.rootTaskId,
              childTaskId: rLeft.id,
              accountOpen: false,
            },
          },
        });
        assert.equal(relay.activeEdgeCount(), 0);
        assert.equal(
          clock.pendingTimeoutCount(),
          0,
          "retry timer cancelled on child_left",
        );
        clock.advance(60_000);
        assert.equal(
          childLeftFetches,
          1,
          "zero retry fetches fire after child_left removal",
        );
      } finally {
        await hub.close();
        await owner.close();
      }
    });

    it("recovers an open hub page after owner restarts with SQLite kept", async () => {
      const hub = await createAddressingNode({
        name: "hub",
        enableSseRelay: true,
        sseRetryDelay: () => 50,
      });
      const owner = await createAddressingNode({
        name: "owner",
        enableSseRelay: true,
      });
      let browser1: SseStreamHandle | null = null;
      let browser2: SseStreamHandle | null = null;
      try {
        await hub.wirePeers([{ alias: "owner", target: owner }]);
        const r1 = seedRemoteChildEdge({
          hub,
          owner,
          hostAlias: "owner",
          hubAliasOnOwner: "hub",
          localParentId: hub.store.rootTaskId,
          remoteTaskId: "r-restart",
          title: "RRestart",
        });
        await waitUntil(
          () =>
            hasScopedClient(owner, r1.id) &&
            hub.relayConnects.some((e) => e.remoteTaskId === r1.id),
          3_000,
          "expected initial upstream connect to digest before opening browser1",
        );

        browser1 = await openSseStream(hub);

        // Restart owner on the same port keeping its SQLite dir
        await owner.restart(undefined, { keepPort: true });

        // Hub upstream reconnects to restarted owner and disconnects browser1 to trigger recovery
        await waitForEnded(
          browser1,
          2_000,
          "expected hub browser to disconnect on owner restart reconnect",
        );
        await waitUntil(() => hasScopedClient(owner, r1.id), 3_000);

        browser2 = await openSseStream(hub);
        owner.sseManager.broadcast({
          type: "message_chunk",
          taskId: r1.id,
          text: "after-owner-restart",
        });
        await waitUntil(
          () =>
            countFrames(
              browser2!,
              (f) =>
                f.json?.type === "message_chunk" &&
                f.json.taskId === r1.id &&
                f.json.text === "after-owner-restart",
            ) === 1,
          3_000,
          "expected live output after owner restart",
        );
      } finally {
        browser1?.close();
        browser2?.close();
        await hub.close();
        await owner.close();
      }
    });
  });

  describe("detail children and external parentId", () => {
    it("returns live direct children (no tombstones, no archive filter, zero downstream requests) and external parentId on GET /tasks/:id only", async () => {
      const hub = await createAddressingNode({ name: "hub" });
      const owner = await createAddressingNode({ name: "owner" });
      try {
        await hub.wirePeers([{ alias: "owner", target: owner }]);

        const pHub = seedLocalTask(
          hub,
          "p-hub",
          hub.store.rootTaskId,
          "HubParent",
        );
        const localLiveChild = seedLocalTask(
          hub,
          "c-local-live",
          pHub.id,
          "LocalLive",
        );
        const tombChild = seedLocalTask(
          hub,
          "c-local-tomb",
          pHub.id,
          "LocalTombstone",
        );
        hub.store.insertSharePreview({
          token: "share-tomb-0123456789abc",
          taskId: tombChild.id,
          snapshotSeq: 0,
        });
        hub.store.activateShare("share-tomb-0123456789abc", {});
        hub.store.deleteTask(tombChild.id);

        const r1 = seedRemoteChildEdge({
          hub,
          owner,
          hostAlias: "owner",
          hubAliasOnOwner: "hub",
          localParentId: pHub.id,
          remoteTaskId: "r1-detail",
          title: "RemoteChildTitle",
        });

        // Owner-side live direct child of R1 (note R1 is archived locally on owner!)
        const ownerSub = seedLocalTask(owner, "r1-sub", r1.id, "OwnerSub");
        // Owner-side tombstoned direct child of R1 (must be excluded!)
        const ownerTomb = seedLocalTask(owner, "r1-tomb", r1.id, "OwnerTomb");
        owner.store.insertSharePreview({
          token: "share-otmb-0123456789abc",
          taskId: ownerTomb.id,
          snapshotSeq: 0,
        });
        owner.store.activateShare("share-otmb-0123456789abc", {});
        owner.store.deleteTask(ownerTomb.id);

        // 1) Local detail on hub makes ZERO downstream requests
        hub.outbound.length = 0;
        const hubDetailResp = await httpJson(
          hub.origin,
          `/api/v1/tasks/${encodeURIComponent(pHub.id)}`,
          { token: hub.userToken },
        );
        assert.equal(hubDetailResp.status, 200);
        assert.equal(
          hub.outbound.length,
          0,
          "building local detail children makes zero downstream requests",
        );
        const hubDetail = hubDetailResp.json as {
          parentId: string | null;
          children: Array<Record<string, unknown>>;
        };
        assert.equal(hubDetail.parentId, hub.store.rootTaskId);
        assert.deepEqual(hubDetail.children, [
          {
            id: localLiveChild.id,
            title: "LocalLive",
            workflowStatus: "idle",
          },
          {
            id: r1.id,
            title: "RemoteChildTitle",
            host: "owner",
          },
        ]);
        // Remote child has NO workflowStatus field
        const remoteChildEntry = hubDetail.children.find((c) => c.id === r1.id);
        assert.ok(remoteChildEntry);
        assert.equal("workflowStatus" in remoteChildEntry, false);

        // 2) Remote detail for R1 answered by owner has same shape, includes archived children,
        //    excludes tombstones, returns external parentId (pHub.id), and omits parentAgentId
        const r1DetailResp = await httpJson(
          hub.origin,
          `/api/v1/tasks/${encodeURIComponent(r1.id)}`,
          { token: hub.userToken },
        );
        assert.equal(r1DetailResp.status, 200);
        const r1Detail = r1DetailResp.json as {
          id: string;
          parentId: string | null;
          archived: boolean;
          children: Array<Record<string, unknown>>;
        };
        assert.equal(r1Detail.id, r1.id);
        assert.equal(
          r1Detail.parentId,
          pHub.id,
          "detail returns external parentId",
        );
        assert.equal(
          "parentAgentId" in r1Detail,
          false,
          "detail omits parentAgentId when parent is external",
        );
        assert.equal(
          "parentAgentId" in hubDetail,
          true,
          "detail includes parentAgentId when parent is local",
        );
        assert.equal(
          r1Detail.archived,
          true,
          "archived definition unchanged on owner",
        );
        assert.deepEqual(r1Detail.children, [
          {
            id: ownerSub.id,
            title: "OwnerSub",
            workflowStatus: "idle",
          },
        ]);

        // 3) Owner list & archive keep local parentId = null (detail projection only!)
        const ownerArchivedList = await httpJson(
          owner.origin,
          "/api/v1/tasks?archived=true",
          { token: owner.userToken },
        );
        assert.equal(ownerArchivedList.status, 200);
        const r1ListRow = (
          ownerArchivedList.json as Array<{
            id: string;
            parentId: string | null;
          }>
        ).find((t) => t.id === r1.id);
        assert.ok(r1ListRow);
        assert.equal(
          r1ListRow.parentId,
          null,
          "list keeps local parentId = null",
        );
      } finally {
        await hub.close();
        await owner.close();
      }
    });
  });
});
