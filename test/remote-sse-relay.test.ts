import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  HostRegistry,
  LinkedTasksStream,
  type HostUnreachableReason,
} from "../src/host/index.ts";
import { readSseFrames } from "../src/shared/sync/index.ts";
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

        // Wait for both opposite linked-tasks upstreams to connect BEFORE opening browsers
        await waitUntil(
          () =>
            hasLinkedTasksClient(nodeB, "A") &&
            hasLinkedTasksClient(nodeA, "B") &&
            nodeA.relayConnects.some((e) => e.host === "B") &&
            nodeB.relayConnects.some((e) => e.host === "A"),
          3_000,
          "expected both opposite linked-tasks upstreams to connect",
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
            hasLinkedTasksClient(owner, "hub") &&
            hasLinkedTasksClient(owner2, "owner") &&
            hub.relayConnects.some((e) => e.host === "owner") &&
            owner.relayConnects.some((e) => e.host === "owner2"),
          3_000,
          "expected chain upstreams hub->owner and owner->owner2 to connect",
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
    it("enforces bearer auth, strict source/after validation before handshake, and hub linked-tasks flow", async () => {
      const hub = await createAddressingNode({
        name: "hub",
        enableSseRelay: true,
      });
      const owner = await createAddressingNode({
        name: "owner",
        enableSseRelay: true,
      });
      try {
        // 1) Missing bearer -> 401
        const unauth = await httpJson(
          owner.origin,
          "/api/v1/events/stream?source=tasks",
        );
        assert.equal(unauth.status, 401);

        // 2) Missing, unknown, repeated source or invalid/disallowed after -> 400 without writing handshake
        for (const badPath of [
          "/api/v1/events/stream",
          "/api/v1/events/stream?source=",
          "/api/v1/events/stream?source=unknown",
          "/api/v1/events/stream?source=tasks&source=tasks",
          "/api/v1/events/stream?source=tasks&source=link",
          "/api/v1/events/stream?source=tasks&after=0",
          "/api/v1/events/stream?source=tasks&after=",
          "/api/v1/events/stream?source=linked-tasks&after=0",
          "/api/v1/events/stream?source=link&after=-1",
          "/api/v1/events/stream?source=link&after=1.5",
          "/api/v1/events/stream?source=link&after=abc",
          "/api/v1/events/stream?source=link&after=",
          "/api/v1/events/stream?source=link&after=0&after=1",
        ]) {
          const resp = await fetch(`${owner.origin}${badPath}`, {
            headers: { Authorization: `Bearer ${owner.userToken}` },
          });
          assert.equal(resp.status, 400, `expected 400 for ${badPath}`);
          const text = await resp.text();
          assert.equal(
            text.includes("connected"),
            false,
            `400 for ${badPath} must not write handshake bytes`,
          );
        }

        // 3) Old /api/v1/sse-ticket and /api/v1/link/watch are deleted (404)
        assert.equal(
          (
            await httpJson(owner.origin, "/api/v1/sse-ticket", {
              method: "POST",
              token: owner.userToken,
            })
          ).status,
          404,
        );
        assert.equal(
          (
            await httpJson(owner.origin, "/api/v1/link/watch?after=0", {
              token: owner.userToken,
            })
          ).status,
          404,
        );

        // 4) Hub connects via GET /api/v1/events/stream?source=linked-tasks with bearer
        await hub.wirePeers([{ alias: "owner", target: owner }]);
        await waitUntil(
          () => hasLinkedTasksClient(owner, "hub"),
          3_000,
          "expected hub to connect with source=linked-tasks",
        );
        const streamReq = hub.outbound.find((r) =>
          r.path.startsWith("/api/v1/events/stream?source=linked-tasks"),
        );
        assert.ok(
          streamReq,
          "hub dialed /api/v1/events/stream?source=linked-tasks",
        );
        assert.ok(streamReq.authorization?.startsWith("Bearer "));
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
        const failures: HostUnreachableReason[] = [];
        const registry = new HostRegistry(
          {
            owner: {
              url: owner.origin,
              token: "wat_invalid_relay_token",
            },
          },
          {
            listLinks: () => [],
            createLinkWorker: ({ host, connection, onState }) => {
              const stream = new LinkedTasksStream({
                host,
                openStream: (signal) =>
                  connection.openLinkedTasksStream(signal),
                onConnected: () => {},
                onResync: () => {},
                onFrame: () => {},
                onFailure: (reason) => {
                  failures.push(reason);
                },
                retryDelay: () => 5_000,
              });
              return {
                start: () => {
                  onState("connected");
                  stream.start();
                },
                stop: () => {
                  stream.stop();
                },
                wakeOutbox: () => {},
              };
            },
          },
        );
        registry.start();
        assert.equal(registry.listHostStatus()[0].state, "connected");
        try {
          await waitUntil(
            () => failures.length >= 1,
            3_000,
            "expected 401 linked-tasks failure",
          );
          assert.equal(failures[0], "unauthorized");
          // Operator host-state model stays untouched by linked-tasks failure
          assert.equal(registry.listHostStatus()[0].state, "connected");
          assert.equal(registry.listHostStatus()[0].reason, undefined);
        } finally {
          registry.stopAll();
        }
      } finally {
        await hub.close();
        await owner.close();
      }
    });

    it("parses SSE frames split across arbitrary chunks, strips root, and skips connected/heartbeat", async () => {
      const encoder = new TextEncoder();
      const connectedRaw = `data: {"type":"connected","clientId":"cl-1","pendingCount":5}\n\n`;
      const heartbeatRaw = `event: heartbeat\ndata: {}\n\n`;
      const msg1Raw = `data: {"type":"message_chunk","taskId":"t1","text":"héllo 🌍","root":"r1"}\n\n`;
      const msg2Raw = `data: {"feed":"t1","pos":1,"prev":0,"data":{"type":"assistant_message"},"root":"r1"}\n\n`;
      const resyncRaw = `data: {"type":"resync","root":"r1"}\n\n`;
      const fullBytes = encoder.encode(
        connectedRaw + heartbeatRaw + msg1Raw + msg2Raw + resyncRaw,
      );

      let connectedCount = 0;
      const frames: Array<{ root: string; frame: Record<string, unknown> }> =
        [];
      const resyncs: string[] = [];
      let opens = 0;

      const stream = new LinkedTasksStream({
        host: "peer",
        openStream: async () => {
          opens += 1;
          if (opens > 1) {
            return new ReadableStream<Uint8Array>({ start() {} });
          }
          return new ReadableStream<Uint8Array>({
            start(controller) {
              for (let i = 0; i < fullBytes.length; i += 3) {
                controller.enqueue(
                  fullBytes.subarray(i, Math.min(i + 3, fullBytes.length)),
                );
              }
              controller.close();
            },
          });
        },
        onConnected: () => {
          connectedCount += 1;
        },
        onFrame: (root, frame) => {
          frames.push({ root, frame });
        },
        onResync: (root) => {
          resyncs.push(root);
        },
        retryDelay: () => 5_000,
      });
      stream.start();
      try {
        await waitUntil(
          () => frames.length === 2 && resyncs.length === 1,
          2_000,
        );
        assert.equal(connectedCount, 1);
        assert.deepEqual(frames, [
          {
            root: "r1",
            frame: { type: "message_chunk", taskId: "t1", text: "héllo 🌍" },
          },
          {
            root: "r1",
            frame: {
              feed: "t1",
              pos: 1,
              prev: 0,
              data: { type: "assistant_message" },
            },
          },
        ]);
        assert.deepEqual(resyncs, ["r1"]);
      } finally {
        stream.stop();
      }
    });

    it(
      "releases a pending stream read when aborted",
      { timeout: 1_000 },
      async () => {
        const controller = new AbortController();
        let canceled = false;
        const body = new ReadableStream<Uint8Array>({
          cancel() {
            canceled = true;
          },
        });

        const consuming = (async () => {
          for await (const frame of readSseFrames(body, controller.signal)) {
            assert.fail(`unexpected frame: ${JSON.stringify(frame)}`);
          }
        })();
        assert.equal(body.locked, true);
        controller.abort();
        await consuming;
        assert.equal(canceled, true);
        assert.equal(body.locked, false);
      },
    );
  });
});
