import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createAddressingNode } from "./remote-addressing-helpers.ts";
import {
  countFrames,
  hasLinkedTasksClient,
  httpJson,
  openSseStream,
  seedLocalTask,
  seedRemoteChildEdge,
  waitUntil,
  type SseStreamHandle,
} from "./remote-sse-helpers.ts";

describe("PR ③: SSE relay recovery and detail relations", () => {
  describe("recovery", () => {
    it("breaks one of two opposite linked-tasks streams -> emits resync to ancestor browser without disconnecting it, leaves unrelated reverse stream intact, bounded reconnects, preserves post-snapshot ephemeral ordering", async () => {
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
      let browserB: SseStreamHandle | null = null;
      try {
        await nodeA.wirePeers([{ alias: "B", target: nodeB }], {
          deferStart: true,
        });
        await nodeB.wirePeers([{ alias: "A", target: nodeA }], {
          deferStart: true,
        });
        nodeA.startPeers();
        nodeB.startPeers();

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

        await waitUntil(
          () =>
            hasLinkedTasksClient(nodeB, "A") &&
            hasLinkedTasksClient(nodeA, "B") &&
            nodeA.relayConnects.some((e) => e.host === "B") &&
            nodeB.relayConnects.some((e) => e.host === "A"),
          3_000,
          "expected both linked-tasks streams to complete initial connect",
        );

        const reverseClientOnA = [...nodeA.sseManager.clients.values()].find(
          (c) => c.source === "linked-tasks" && c.tokenName === "B",
        );
        assert.ok(reverseClientOnA, "reverse linked-tasks stream exists on A");
        const reverseClientIdBefore = reverseClientOnA.id;
        const connectsBefore = nodeA.relayConnects.length;

        browserA = await openSseStream(nodeA);
        browserB = await openSseStream(nodeB);

        const streamOpensBefore = nodeA.outbound.filter((r) =>
          r.path.startsWith("/api/v1/events/stream"),
        ).length;

        // Break ONLY A->B linked-tasks stream by closing A's linked-tasks client on B
        const edgeClientOnB = [...nodeB.sseManager.clients.values()].find(
          (c) => c.source === "linked-tasks" && c.tokenName === "A",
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

        // Wait for A's upstream to reconnect -> A emits resync to browserA WITHOUT disconnecting it
        await waitUntil(
          () =>
            countFrames(
              browserA!,
              (f) => f.json?.type === "resync" && f.json.taskId === pA.id,
            ) === 1,
          3_000,
          "expected ancestor browserA to receive resync on upstream reconnect",
        );
        assert.equal(
          browserA.isEnded(),
          false,
          "ancestor browserA must NOT be disconnected on upstream reconnect",
        );
        assert.equal(browserA.connectedFrames.length, 1);
        await waitUntil(
          () => nodeA.relayConnects.length === connectsBefore + 1,
          2_000,
          "expected exactly one reconnect on broken linked-tasks stream",
        );

        // On the SAME uninterrupted browserA stream, emit post-snapshot ephemeral right at GET /snapshot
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
              browserA!,
              (f) =>
                f.json?.type === "message_chunk" &&
                f.json.taskId === rB.id &&
                f.json.text === "after-snapshot-ephemeral",
            ) === 1,
          3_000,
          "expected post-snapshot ephemeral update on uninterrupted browserA",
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

        // Unrelated reverse stream and browserB were NOT disconnected and got zero resyncs
        assert.equal(
          browserB.isEnded(),
          false,
          "unrelated browserB was not disconnected",
        );
        assert.equal(
          countFrames(browserB, (f) => f.json?.type === "resync"),
          0,
          "unrelated browserB must not receive resync",
        );
        const reverseClientAfter = [...nodeA.sseManager.clients.values()].find(
          (c) => c.source === "linked-tasks" && c.tokenName === "B",
        );
        assert.equal(
          reverseClientAfter?.id,
          reverseClientIdBefore,
          "unrelated reverse linked-tasks stream on A was not disconnected",
        );

        // Reconnects are bounded (exactly 1 reconnect on the broken stream)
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
        browserB?.close();
        await nodeA.close();
        await nodeB.close();
      }
    });

    it("creating a remote child never disconnects any browser and flows on the existing linked-tasks connection", async () => {
      const hub = await createAddressingNode({
        name: "hub",
        enableSseRelay: true,
        sseRetryDelay: () => 40,
      });
      const owner = await createAddressingNode({
        name: "owner",
        enableSseRelay: true,
      });
      let browser: SseStreamHandle | null = null;
      try {
        await hub.wirePeers([{ alias: "owner", target: owner }]);
        await waitUntil(
          () =>
            hasLinkedTasksClient(owner, "hub") &&
            hub.relayConnects.some((e) => e.host === "owner"),
          3_000,
          "expected linked-tasks connection before creating child edge",
        );
        browser = await openSseStream(hub);
        const connectsBefore = hub.relayConnects.length;

        const rNew = seedRemoteChildEdge({
          hub,
          owner,
          hostAlias: "owner",
          hubAliasOnOwner: "hub",
          localParentId: hub.store.rootTaskId,
          remoteTaskId: "r-new-no-kick",
          title: "NewNoKick",
        });

        owner.sseManager.broadcast({
          type: "message_chunk",
          taskId: rNew.id,
          text: "live-on-existing-browser",
        });
        await waitUntil(
          () =>
            countFrames(
              browser!,
              (f) =>
                f.json?.type === "message_chunk" &&
                f.json.taskId === rNew.id &&
                f.json.text === "live-on-existing-browser",
            ) === 1,
          3_000,
          "expected live output on uninterrupted browser",
        );
        assert.equal(
          browser.isEnded(),
          false,
          "creating a remote child never disconnects an open browser",
        );
        assert.equal(browser.connectedFrames.length, 1);
        assert.equal(
          hub.relayConnects.length,
          connectsBefore,
          "new edge reuses existing linked-tasks connection without reconnecting",
        );
      } finally {
        browser?.close();
        await hub.close();
        await owner.close();
      }
    });

    it("stops delivering frames immediately on the same connection after edge removal (delete or child_left)", async () => {
      const hub = await createAddressingNode({
        name: "hub",
        enableSseRelay: true,
        sseRetryDelay: () => 50,
      });
      const owner = await createAddressingNode({
        name: "owner",
        enableSseRelay: true,
      });
      let browser: SseStreamHandle | null = null;
      try {
        await hub.wirePeers([{ alias: "owner", target: owner }]);
        await waitUntil(
          () => hasLinkedTasksClient(owner, "hub"),
          3_000,
          "expected linked-tasks stream",
        );
        browser = await openSseStream(hub);

        const rDel = seedRemoteChildEdge({
          hub,
          owner,
          hostAlias: "owner",
          hubAliasOnOwner: "hub",
          localParentId: hub.store.rootTaskId,
          remoteTaskId: "r-del-stop",
          title: "RDelStop",
        });

        owner.sseManager.broadcast({
          type: "message_chunk",
          taskId: rDel.id,
          text: "before-remove",
        });
        await waitUntil(
          () =>
            countFrames(browser!, (f) => f.json?.text === "before-remove") ===
            1,
          3_000,
        );

        // Remove the external parent relation on owner and child edge on hub via child_left
        owner.store.deleteTask(rDel.id);
        hub.store.applyLinkFeedOperation({
          remoteRole: "child",
          remoteHost: "owner",
          expectedApplied: 0,
          nextApplied: 1,
          envelope: {
            id: "11111111-1111-4111-8111-111111111111",
            category: "relation",
            data: {
              kind: "child_left",
              parentTaskId: hub.store.rootTaskId,
              childTaskId: rDel.id,
              accountOpen: false,
            },
          },
        });

        owner.sseManager.broadcast({
          type: "message_chunk",
          taskId: rDel.id,
          text: "after-remove-dropped",
        });
        const rKeep = seedRemoteChildEdge({
          hub,
          owner,
          hostAlias: "owner",
          hubAliasOnOwner: "hub",
          localParentId: hub.store.rootTaskId,
          remoteTaskId: "r-keep-sentinel",
          title: "RKeep",
        });
        owner.sseManager.broadcast({
          type: "message_chunk",
          taskId: rKeep.id,
          text: "sentinel-after-remove",
        });
        await waitUntil(
          () =>
            countFrames(
              browser!,
              (f) => f.json?.text === "sentinel-after-remove",
            ) === 1,
          3_000,
        );
        assert.equal(
          countFrames(browser, (f) => f.json?.text === "after-remove-dropped"),
          0,
          "frames for removed edge must stop immediately on the same connection",
        );
      } finally {
        browser?.close();
        await hub.close();
        await owner.close();
      }
    });

    it("recovers an open hub page after owner restarts with SQLite kept (via resync without disconnecting browser)", async () => {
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
            hasLinkedTasksClient(owner, "hub") &&
            hub.relayConnects.some((e) => e.host === "owner"),
          3_000,
          "expected initial upstream connect to digest before opening browser1",
        );

        browser1 = await openSseStream(hub);

        // Restart owner on the same port keeping its SQLite dir
        await owner.restart(undefined, { keepPort: true });

        // Hub upstream reconnects to restarted owner and emits resync to browser1 (no disconnect)
        await waitUntil(
          () =>
            countFrames(
              browser1!,
              (f) =>
                f.json?.type === "resync" &&
                f.json.taskId === hub.store.rootTaskId,
            ) >= 1,
          3_000,
          "expected hub browser to receive resync on owner restart reconnect",
        );
        assert.equal(browser1.isEnded(), false);
        await waitUntil(() => hasLinkedTasksClient(owner, "hub"), 3_000);

        owner.sseManager.broadcast({
          type: "message_chunk",
          taskId: r1.id,
          text: "after-owner-restart",
        });
        await waitUntil(
          () =>
            countFrames(
              browser1!,
              (f) =>
                f.json?.type === "message_chunk" &&
                f.json.taskId === r1.id &&
                f.json.text === "after-owner-restart",
            ) === 1,
          3_000,
          "expected live output after owner restart on same uninterrupted browser",
        );
      } finally {
        browser1?.close();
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
