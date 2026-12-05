import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  consumeBrowserSseStream,
  HostRegistry,
  RemoteSseRelay,
  type HostUnreachableReason,
} from "../src/host/index.ts";
import { createAddressingNode } from "./remote-addressing-helpers.ts";
import {
  countFrames,
  hasScopedClient,
  httpJson,
  mintTicket,
  openSseStream,
  seedLocalTask,
  seedRemoteChildEdge,
  waitUntil,
  type SseStreamHandle,
} from "./remote-sse-helpers.ts";

describe("PR ③: SSE relay by child edge, admission, and framing", () => {
  describe("delivery matrix", () => {
    it("delivers persisted and ephemeral frames exactly once per entitled stream across two opposite edges (A <-> B) and excludes out-of-subtree and instance frames", async () => {
      const nodeA = await createAddressingNode({
        name: "A",
        enableSseRelay: true,
      });
      const nodeB = await createAddressingNode({
        name: "B",
        enableSseRelay: true,
      });
      let browserA: SseStreamHandle | null = null;
      let browserB: SseStreamHandle | null = null;
      try {
        await nodeA.wirePeers([{ alias: "B", target: nodeB }]);
        await nodeB.wirePeers([{ alias: "A", target: nodeA }]);

        // Local parent tasks on A and B, plus unrelated local sibling tasks
        const pA = seedLocalTask(nodeA, "pA", nodeA.store.rootTaskId, "P_A");
        const outA = seedLocalTask(
          nodeA,
          "outA",
          nodeA.store.rootTaskId,
          "Out_A",
        );
        const pB = seedLocalTask(nodeB, "pB", nodeB.store.rootTaskId, "P_B");
        const outB = seedLocalTask(
          nodeB,
          "outB",
          nodeB.store.rootTaskId,
          "Out_B",
        );

        // Two opposite edges: P_A@A -> R_B@B, and P_B@B -> R_A@A
        const rB = seedRemoteChildEdge({
          hub: nodeA,
          owner: nodeB,
          hostAlias: "B",
          hubAliasOnOwner: "A",
          localParentId: pA.id,
          remoteTaskId: "rB",
          title: "R_B",
        });
        const rA = seedRemoteChildEdge({
          hub: nodeB,
          owner: nodeA,
          hostAlias: "A",
          hubAliasOnOwner: "B",
          localParentId: pB.id,
          remoteTaskId: "rA",
          title: "R_A",
        });

        // Descendant under R_B on B
        const dB = seedLocalTask(nodeB, "dB", rB.id, "D_B");

        // Wait for both opposite upstreams to finish digesting first connect BEFORE opening browsers
        await waitUntil(
          () =>
            hasScopedClient(nodeB, rB.id) &&
            hasScopedClient(nodeA, rA.id) &&
            nodeA.relayConnects.some((e) => e.remoteTaskId === rB.id) &&
            nodeB.relayConnects.some((e) => e.remoteTaskId === rA.id),
          3_000,
          "expected both opposite edge upstreams to connect",
        );

        browserA = await openSseStream(nodeA);
        browserB = await openSseStream(nodeB);

        // 1) Persisted + ephemeral frames on R_B@B and its child D_B@B
        nodeB.store.saveEvent(
          rB.id,
          "assistant_message",
          { text: "persisted-rB" },
          { from_ref: "agent" },
        );
        nodeB.sseManager.stageToolCallRawOutput(rB.id, "tc-rB", {
          raw: "secret-rB",
        });
        nodeB.store.saveEvent(
          rB.id,
          "tool_call_update",
          { id: "tc-rB", status: "completed" },
          { from_ref: "agent" },
        );
        nodeB.sseManager.broadcast({
          type: "message_chunk",
          taskId: rB.id,
          text: "ephemeral-rB",
        });
        nodeB.sseManager.broadcast({
          type: "message_chunk",
          taskId: dB.id,
          text: "ephemeral-dB",
        });

        // 2) Persisted + ephemeral frames on R_A@A
        nodeA.store.saveEvent(
          rA.id,
          "assistant_message",
          { text: "persisted-rA" },
          { from_ref: "agent" },
        );
        nodeA.sseManager.broadcast({
          type: "message_chunk",
          taskId: rA.id,
          text: "ephemeral-rA",
        });

        // 3) Out-of-subtree local frames + staged tool_call_raw_output + instance frames on both A and B
        nodeB.sseManager.stageToolCallRawOutput(outB.id, "tc-outB", {
          raw: "out-B",
        });
        nodeB.store.saveEvent(
          outB.id,
          "tool_call_update",
          { id: "tc-outB", status: "completed" },
          { from_ref: "agent" },
        );
        nodeB.sseManager.broadcast({
          type: "message_chunk",
          taskId: outB.id,
          text: "ephemeral-outB",
        });
        nodeB.sseManager.broadcast({
          type: "inbox_count_changed",
          pendingCount: 99,
        });
        nodeB.sseManager.broadcast({
          type: "agent_reloading",
          agentId: "mock",
        });
        // Instance-level message_consumed carries an in-subtree taskId, yet must NOT cross scoped streams
        nodeB.sseManager.broadcast({
          type: "message_consumed",
          messageId: "msg-consumed-b",
          taskId: rB.id,
        });

        nodeA.store.saveEvent(
          outA.id,
          "assistant_message",
          { text: "persisted-outA" },
          { from_ref: "agent" },
        );
        nodeA.sseManager.broadcast({
          type: "message_chunk",
          taskId: outA.id,
          text: "ephemeral-outA",
        });
        nodeA.sseManager.broadcast({
          type: "inbox_count_changed",
          pendingCount: 77,
        });
        nodeA.sseManager.broadcast({
          type: "message_consumed",
          messageId: "msg-consumed-a",
          taskId: rA.id,
        });

        // FIFO flush sentinels emitted after all test frames so every earlier frame has flushed
        nodeB.sseManager.broadcast({
          type: "message_chunk",
          taskId: dB.id,
          text: "flush-sentinel-B",
        });
        nodeA.sseManager.broadcast({
          type: "message_chunk",
          taskId: rA.id,
          text: "flush-sentinel-A",
        });

        // Wait for both relayed FIFO sentinels to arrive on both browsers (no fixed sleep)
        await waitUntil(
          () =>
            countFrames(
              browserA!,
              (f) =>
                f.json?.type === "message_chunk" &&
                f.json.taskId === dB.id &&
                f.json.text === "flush-sentinel-B",
            ) === 1 &&
            countFrames(
              browserB!,
              (f) =>
                f.json?.type === "message_chunk" &&
                f.json.taskId === rA.id &&
                f.json.text === "flush-sentinel-A",
            ) === 1,
          3_000,
          "expected relayed sentinel frames on both opposite browsers",
        );

        // Expected delivery matrix for browserA:
        assert.equal(
          countFrames(
            browserA,
            (f) =>
              f.json?.feed === rB.id &&
              (f.json.data as { type?: string }).type === "assistant_message",
          ),
          1,
          "browserA gets persisted R_B once",
        );
        assert.equal(
          countFrames(
            browserA,
            (f) =>
              f.json?.type === "tool_call_raw_output" &&
              f.json.taskId === rB.id,
          ),
          1,
          "browserA gets tool_call_raw_output companion for R_B once",
        );
        assert.equal(
          countFrames(
            browserA,
            (f) => f.json?.type === "message_chunk" && f.json.taskId === rB.id,
          ),
          1,
          "browserA gets ephemeral R_B once",
        );
        assert.equal(
          countFrames(
            browserA,
            (f) =>
              f.json?.type === "message_chunk" &&
              f.json.taskId === dB.id &&
              f.json.text === "ephemeral-dB",
          ),
          1,
          "browserA gets ephemeral D_B (child of R_B) once",
        );
        assert.equal(
          countFrames(browserA, (f) => f.json?.feed === rA.id),
          1,
          "browserA gets local persisted R_A once",
        );
        assert.equal(
          countFrames(
            browserA,
            (f) =>
              f.json?.type === "message_chunk" &&
              f.json.taskId === rA.id &&
              f.json.text === "ephemeral-rA",
          ),
          1,
          "browserA gets local ephemeral R_A once",
        );
        assert.equal(
          countFrames(
            browserA,
            (f) => f.json?.feed === outB.id || f.json?.taskId === outB.id,
          ),
          0,
          "browserA gets ZERO frames from out-of-subtree outB (including tool_call_raw_output)",
        );
        assert.equal(
          countFrames(
            browserA,
            (f) =>
              f.json?.type === "inbox_count_changed" &&
              f.json.pendingCount === 99,
          ),
          0,
          "browserA gets ZERO instance frames from B",
        );
        assert.equal(
          countFrames(browserA, (f) => f.json?.type === "agent_reloading"),
          0,
          "browserA gets ZERO agent_reloading instance frames from B",
        );
        assert.equal(
          countFrames(
            browserA,
            (f) =>
              f.json?.type === "inbox_count_changed" &&
              f.json.pendingCount === 77,
          ),
          1,
          "browserA still receives A's own local instance frame once",
        );

        // Expected delivery matrix for browserB:
        assert.equal(
          countFrames(browserB, (f) => f.json?.feed === rA.id),
          1,
          "browserB gets relayed persisted R_A once",
        );
        assert.equal(
          countFrames(
            browserB,
            (f) =>
              f.json?.type === "message_chunk" &&
              f.json.taskId === rA.id &&
              f.json.text === "ephemeral-rA",
          ),
          1,
          "browserB gets relayed ephemeral R_A once",
        );
        assert.equal(
          countFrames(
            browserB,
            (f) => f.json?.type === "message_chunk" && f.json.taskId === rB.id,
          ),
          1,
          "browserB gets local ephemeral R_B once (no echo loop from A)",
        );
        assert.equal(
          countFrames(
            browserB,
            (f) => f.json?.feed === outA.id || f.json?.taskId === outA.id,
          ),
          0,
          "browserB gets ZERO frames from out-of-subtree outA",
        );
        assert.equal(
          countFrames(
            browserB,
            (f) =>
              f.json?.type === "inbox_count_changed" &&
              f.json.pendingCount === 77,
          ),
          0,
          "browserB gets ZERO instance frames from A",
        );
        // message_consumed with an in-subtree taskId is instance-level: unscoped gets it, scoped never relays it
        assert.equal(
          countFrames(
            browserB,
            (f) =>
              f.json?.type === "message_consumed" &&
              f.json.messageId === "msg-consumed-b",
          ),
          1,
          "browserB (unscoped) gets its own message_consumed",
        );
        assert.equal(
          countFrames(
            browserA,
            (f) =>
              f.json?.type === "message_consumed" &&
              f.json.messageId === "msg-consumed-b",
          ),
          0,
          "browserA gets ZERO message_consumed from B even though taskId is in R_B's subtree",
        );
        assert.equal(
          countFrames(
            browserA,
            (f) =>
              f.json?.type === "message_consumed" &&
              f.json.messageId === "msg-consumed-a",
          ),
          1,
          "browserA (unscoped) gets its own message_consumed",
        );
        assert.equal(
          countFrames(
            browserB,
            (f) =>
              f.json?.type === "message_consumed" &&
              f.json.messageId === "msg-consumed-a",
          ),
          0,
          "browserB gets ZERO message_consumed from A even though taskId is in R_A's subtree",
        );

        // Neither browser ever receives upstream handshake or upstream heartbeats
        assert.equal(browserA.connectedFrames.length, 1);
        assert.equal(browserB.connectedFrames.length, 1);
      } finally {
        browserA?.close();
        browserB?.close();
        await nodeA.close();
        await nodeB.close();
      }
    });

    it("relays chain hub -> owner -> owner2 byte-identically and scopes out unrelated owner2 tasks", async () => {
      const hub = await createAddressingNode({
        name: "hub",
        enableSseRelay: true,
      });
      const owner = await createAddressingNode({
        name: "owner",
        enableSseRelay: true,
      });
      const owner2 = await createAddressingNode({
        name: "owner2",
        enableSseRelay: true,
      });
      let hubBrowser: SseStreamHandle | null = null;
      let ownerBrowser: SseStreamHandle | null = null;
      let owner2Browser: SseStreamHandle | null = null;
      try {
        await hub.wirePeers([{ alias: "owner", target: owner }]);
        await owner.wirePeers([{ alias: "owner2", target: owner2 }]);

        const r1 = seedRemoteChildEdge({
          hub,
          owner,
          hostAlias: "owner",
          hubAliasOnOwner: "hub",
          localParentId: hub.store.rootTaskId,
          remoteTaskId: "r1",
          title: "R1",
        });
        const r2 = seedRemoteChildEdge({
          hub: owner,
          owner: owner2,
          hostAlias: "owner2",
          hubAliasOnOwner: "owner",
          localParentId: r1.id,
          remoteTaskId: "r2",
          title: "R2",
        });
        const d2 = seedLocalTask(owner2, "d2", r2.id, "D2");
        const other2 = seedLocalTask(
          owner2,
          "other2",
          owner2.store.rootTaskId,
          "Other2",
        );

        await waitUntil(
          () =>
            hasScopedClient(owner, r1.id) &&
            hasScopedClient(owner2, r2.id) &&
            hub.relayConnects.some((e) => e.remoteTaskId === r1.id) &&
            owner.relayConnects.some((e) => e.remoteTaskId === r2.id),
          3_000,
          "expected chain upstreams hub->owner and owner->owner2 to digest first connect",
        );

        hubBrowser = await openSseStream(hub);
        ownerBrowser = await openSseStream(owner);
        owner2Browser = await openSseStream(owner2);

        owner2.store.saveEvent(
          r2.id,
          "assistant_message",
          { text: "chain-persisted" },
          { from_ref: "agent" },
        );
        owner2.sseManager.broadcast({
          type: "message_chunk",
          taskId: d2.id,
          text: "chain-ephemeral",
        });
        owner2.store.saveEvent(
          other2.id,
          "assistant_message",
          { text: "out-of-scope-owner2" },
          { from_ref: "agent" },
        );
        owner2.sseManager.broadcast({
          type: "message_chunk",
          taskId: other2.id,
          text: "out-of-scope-chunk",
        });
        owner2.sseManager.broadcast({
          type: "message_chunk",
          taskId: d2.id,
          text: "flush-sentinel-chain",
        });

        await waitUntil(
          () =>
            countFrames(
              hubBrowser!,
              (f) =>
                f.json?.type === "message_chunk" &&
                f.json.taskId === d2.id &&
                f.json.text === "flush-sentinel-chain",
            ) === 1,
          3_000,
          "expected hub browser to receive chain sentinel frame from owner2",
        );

        // Exact delivery counts across all three nodes
        assert.equal(
          countFrames(hubBrowser, (f) => f.json?.feed === r2.id),
          1,
        );
        assert.equal(
          countFrames(
            hubBrowser,
            (f) =>
              f.json?.type === "message_chunk" &&
              f.json.taskId === d2.id &&
              f.json.text === "chain-ephemeral",
          ),
          1,
        );
        assert.equal(
          countFrames(ownerBrowser, (f) => f.json?.feed === r2.id),
          1,
        );
        assert.equal(
          countFrames(owner2Browser, (f) => f.json?.feed === r2.id),
          1,
        );

        // Byte-identical raw relay across two hops!
        const owner2Raw = owner2Browser.frames.find(
          (f) => f.json?.feed === r2.id,
        )?.raw;
        const ownerRaw = ownerBrowser.frames.find(
          (f) => f.json?.feed === r2.id,
        )?.raw;
        const hubRaw = hubBrowser.frames.find(
          (f) => f.json?.feed === r2.id,
        )?.raw;
        assert.ok(owner2Raw);
        assert.equal(ownerRaw, owner2Raw, "owner relays frame byte-identical");
        assert.equal(
          hubRaw,
          owner2Raw,
          "hub relays chain frame byte-identical",
        );

        // Out-of-subtree owner2 task reaches owner2 only, zero on owner and hub
        assert.equal(
          countFrames(owner2Browser, (f) => f.json?.feed === other2.id),
          1,
        );
        assert.equal(
          countFrames(
            ownerBrowser,
            (f) => f.json?.feed === other2.id || f.json?.taskId === other2.id,
          ),
          0,
        );
        assert.equal(
          countFrames(
            hubBrowser,
            (f) => f.json?.feed === other2.id || f.json?.taskId === other2.id,
          ),
          0,
        );
      } finally {
        hubBrowser?.close();
        ownerBrowser?.close();
        owner2Browser?.close();
        await hub.close();
        await owner.close();
        await owner2.close();
      }
    });
  });

  describe("admission and framing", () => {
    it("enforces ticket-only auth, 400 malformed scope, 404 unknown/tombstoned scope, and verifies hub uses ticket flow", async () => {
      const hub = await createAddressingNode({
        name: "hub",
        enableSseRelay: true,
      });
      const owner = await createAddressingNode({
        name: "owner",
        enableSseRelay: true,
      });
      try {
        // 1) Bearer-only on /api/v1/events/stream without ticket is rejected with 401
        const bearerOnly = await httpJson(
          owner.origin,
          "/api/v1/events/stream",
          {
            method: "GET",
            token: owner.userToken,
          },
        );
        assert.equal(bearerOnly.status, 401);

        // 2) Malformed X-WebAgent-Parents -> 400 invalid_parents_scope (whitespace, comma, empty)
        for (const badHeader of ["", "a b", "a,b"]) {
          const ticket = await mintTicket(owner);
          const resp = await fetch(
            `${owner.origin}/api/v1/events/stream?ticket=${encodeURIComponent(ticket)}`,
            { headers: { "X-WebAgent-Parents": badHeader } },
          );
          assert.equal(
            resp.status,
            400,
            `expected 400 for malformed scope ${JSON.stringify(badHeader)}`,
          );
          const body = (await resp.json()) as { code?: string };
          assert.equal(
            body.code,
            "invalid_parents_scope",
            `expected code invalid_parents_scope for ${JSON.stringify(badHeader)}`,
          );
        }

        // 3) Unknown scope -> 404 task_not_routed (never falls back to unscoped)
        {
          const ticket = await mintTicket(owner);
          const resp = await fetch(
            `${owner.origin}/api/v1/events/stream?ticket=${encodeURIComponent(ticket)}`,
            { headers: { "X-WebAgent-Parents": "nonexistent-task" } },
          );
          assert.equal(resp.status, 404);
          const body = (await resp.json()) as { code?: string };
          assert.equal(body.code, "task_not_routed");
        }

        // 4) Soft-deleted (tombstoned) task -> 404 task_not_routed
        const doomed = seedLocalTask(
          owner,
          "tombstone-target",
          owner.store.rootTaskId,
          "Doomed",
        );
        owner.store.insertSharePreview({
          token: "share-token-0123456789ab",
          taskId: doomed.id,
          snapshotSeq: 0,
        });
        owner.store.activateShare("share-token-0123456789ab", {});
        owner.store.deleteTask(doomed.id);
        {
          const ticket = await mintTicket(owner);
          const resp = await fetch(
            `${owner.origin}/api/v1/events/stream?ticket=${encodeURIComponent(ticket)}`,
            { headers: { "X-WebAgent-Parents": doomed.id } },
          );
          assert.equal(resp.status, 404);
          const body = (await resp.json()) as { code?: string };
          assert.equal(body.code, "task_not_routed");
        }

        // 5) Hub subscribes via POST /api/v1/sse-ticket (with bearer), then
        //    GET /api/v1/events/stream?ticket=... (with X-WebAgent-Parents, NO Authorization)
        await hub.wirePeers([{ alias: "owner", target: owner }]);
        const r1 = seedRemoteChildEdge({
          hub,
          owner,
          hostAlias: "owner",
          hubAliasOnOwner: "hub",
          localParentId: hub.store.rootTaskId,
          remoteTaskId: "r1-ticket",
          title: "R1",
        });
        await waitUntil(
          () => hasScopedClient(owner, r1.id),
          3_000,
          "expected hub upstream to connect using ticket flow",
        );

        const ticketReq = hub.outbound.find(
          (r) => r.path === "/api/v1/sse-ticket",
        );
        assert.ok(ticketReq, "hub called POST /api/v1/sse-ticket");
        assert.equal(ticketReq.method, "POST");
        assert.ok(ticketReq.authorization?.startsWith("Bearer "));

        const streamReq = hub.outbound.find((r) =>
          r.path.startsWith("/api/v1/events/stream?ticket="),
        );
        assert.ok(streamReq, "hub called GET /api/v1/events/stream?ticket=...");
        assert.equal(streamReq.method, "GET");
        assert.equal(streamReq.parentsScope, r1.id);
        assert.equal(
          streamReq.authorization,
          null,
          "stream request carries no bearer",
        );
      } finally {
        await hub.close();
        await owner.close();
      }
    });

    it("logs upstream 401 with existing host failure reason without altering healthy link state", async () => {
      const owner = await createAddressingNode({
        name: "owner",
        enableSseRelay: true,
      });
      const hub = await createAddressingNode({
        name: "hub",
        enableSseRelay: true,
      });
      try {
        // Standalone HostRegistry with a simulated healthy link worker state
        let pushLinkState!: (
          state: "connecting" | "connected" | "unreachable",
        ) => void;
        const registry = new HostRegistry(
          {
            owner: {
              url: owner.origin,
              token: "wat_invalid_relay_token",
            },
          },
          {
            listLinks: () => [],
            createLinkWorker: ({ onState }) => {
              pushLinkState = onState;
              return {
                start: () => {
                  onState("connected");
                },
                stop: () => {},
                wakeOutbox: () => {},
              };
            },
          },
        );
        registry.start();
        assert.equal(registry.listHostStatus()[0].state, "connected");

        const failures: HostUnreachableReason[] = [];
        const relay = new RemoteSseRelay({
          openStream: (host, remoteTaskId, signal) =>
            registry.openTaskEventStream(host, remoteTaskId, signal),
          listEdges: () => [
            {
              host: "owner",
              remoteTaskId: "r-401",
              localParentTaskId: hub.store.rootTaskId,
            },
          ],
          onEdgesChanged: () => () => {},
          onReconnected: () => {},
          onFrame: () => {},
          onFailure: (_edge, reason) => {
            failures.push(reason);
          },
          retryDelay: () => 5_000,
        });
        relay.start();
        try {
          await waitUntil(
            () => failures.length >= 1,
            3_000,
            "expected 401 relay failure",
          );
          assert.equal(failures[0], "unauthorized");
          // Operator host-state model stays untouched by relay failure
          assert.equal(registry.listHostStatus()[0].state, "connected");
          assert.equal(registry.listHostStatus()[0].reason, undefined);
          void pushLinkState;
        } finally {
          relay.stop();
          registry.stopAll();
        }
      } finally {
        await hub.close();
        await owner.close();
      }
    });

    it("parses and relays SSE frames split across arbitrary chunks byte-identically without relaying connected or heartbeat", async () => {
      const encoder = new TextEncoder();
      const connectedRaw = `data: {"type":"connected","clientId":"cl-1","pendingCount":5}\n\n`;
      const heartbeatRaw = `event: heartbeat\ndata: {}\n\n`;
      const msg1Raw = `data: {"type":"message_chunk","taskId":"t1","text":"héllo 🌍"}\n\n`;
      const msg2Raw = `data: {"feed":"t1","pos":1,"prev":0,"data":{"type":"assistant_message"}}\n\n`;
      const fullBytes = encoder.encode(
        connectedRaw + heartbeatRaw + msg1Raw + msg2Raw,
      );

      // Split into tiny 3-byte chunks so UTF-8 codepoints, JSON, and \n\n all cross chunk boundaries
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          for (let i = 0; i < fullBytes.length; i += 3) {
            controller.enqueue(
              fullBytes.subarray(i, Math.min(i + 3, fullBytes.length)),
            );
          }
          controller.close();
        },
      });

      const controller = new AbortController();
      let connectedCount = 0;
      let activityCount = 0;
      const relayed: string[] = [];

      await assert.rejects(
        () =>
          consumeBrowserSseStream(stream, {
            signal: controller.signal,
            isLive: () => true,
            onConnected: () => {
              connectedCount += 1;
            },
            onActivity: () => {
              activityCount += 1;
            },
            onFrame: (rawFrame) => {
              relayed.push(rawFrame);
            },
          }),
        /network/,
      );

      assert.equal(connectedCount, 1);
      assert.equal(
        activityCount,
        1,
        "heartbeat triggers activity without relaying",
      );
      assert.deepEqual(relayed, [msg1Raw, msg2Raw]);
    });

    it(
      "releases a pending stream read when the relay is aborted",
      { timeout: 1_000 },
      async () => {
        const controller = new AbortController();
        let canceled = false;
        const body = new ReadableStream<Uint8Array>({
          cancel() {
            canceled = true;
          },
        });

        const consuming = consumeBrowserSseStream(body, {
          signal: controller.signal,
          isLive: () => !controller.signal.aborted,
          onConnected: () => assert.fail("unexpected handshake"),
          onActivity: () => assert.fail("unexpected activity"),
          onFrame: () => assert.fail("unexpected frame"),
        });
        assert.equal(body.locked, true);
        controller.abort();
        await consuming;
        assert.equal(canceled, true);
        assert.equal(body.locked, false);
      },
    );
  });
});
