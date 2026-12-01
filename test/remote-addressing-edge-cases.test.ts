import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { request as httpRequest } from "node:http";
import { describe, it } from "node:test";
import {
  apiRequest,
  createAddressingNode,
  mcpToolCall,
} from "./remote-addressing-helpers.ts";
import { waitFor } from "./fixtures.ts";

function asObj(value: unknown): Record<string, unknown> {
  assert.equal(typeof value, "object");
  assert.ok(value !== null && !Array.isArray(value));
  return value as Record<string, unknown>;
}

describe("PR ② review edge cases: pre-send disconnect, completed-op replay, two-endpoint dedup, and warm-up setConfig", () => {
  it("aborts a request with X-Client-Op-Id that disconnects during credential resolution with zero outbound sends or writes [behavior proof][regression guard]", async () => {
    const owner = await createAddressingNode({ name: "cred-owner" });
    const hub = await createAddressingNode({ name: "cred-hub" });
    try {
      const realToken = await owner.mintPeerToken("cred-hub");
      // First wire with direct token so we can create R1 cleanly.
      await hub.wirePeers([
        { alias: "owner", target: owner, token: realToken },
      ]);
      const r1 = await apiRequest(hub.origin, "POST", "/api/v1/tasks", {
        token: hub.userToken,
        body: {
          parentId: hub.store.rootTaskId,
          host: "owner",
          agentId: "mock",
          title: "Cred R1",
        },
      });
      assert.equal(r1.status, 201);
      const r1Id = String(asObj(r1.body).id);

      // Re-wire hub with a slow command-backed credential so resolution is in flight
      // when the client disconnects, and wait past the command's duration afterward
      // so an unaborted credential resolution would actually finish and dispatch fetch.
      const slowTokenCmd = `!sh -c 'sleep 0.25; printf %s "${realToken}"'`;
      await hub.wirePeers([
        { alias: "owner", target: owner, token: slowTokenCmd },
      ]);
      hub.outbound.length = 0;
      const titleWritesBefore = owner.counters.titleWrites;

      const controller = new AbortController();
      const pending = apiRequest(
        hub.origin,
        "PUT",
        `/api/v1/tasks/${r1Id}/title`,
        {
          token: hub.userToken,
          opId: `op-disc-cred-${randomUUID()}`,
          body: { value: "Must Never Send" },
          signal: controller.signal,
        },
      );

      // Give the request time to enter credential resolution, then disconnect client.
      await new Promise((r) => setTimeout(r, 80));
      controller.abort();
      await assert.rejects(pending);

      // Wait past the 250ms command duration so an unaborted resolution would have
      // completed and sent the outbound HTTP request.
      await new Promise((r) => setTimeout(r, 400));
      assert.equal(
        hub.outbound.length,
        0,
        "disconnecting before first send must produce zero outbound HTTP requests",
      );
      assert.equal(hub.opsCount(), 0);
      assert.equal(owner.opsCount(), 0);
      assert.equal(owner.counters.titleWrites, titleWritesBefore);
      assert.equal(owner.store.getTask(r1Id)?.title, "Cred R1");
    } finally {
      await hub.close();
      await owner.close();
    }
  });

  it("replays a completed local delete op before routing even with an offline unrelated child branch, while non-local misses never turn into op_conflict [behavior proof][regression guard]", async () => {
    const offlineC = await createAddressingNode({ name: "offline-c" });
    const owner = await createAddressingNode({ name: "del-replay-owner" });
    const hub = await createAddressingNode({
      name: "del-replay-hub",
      peers: [{ alias: "owner", target: owner }],
    });
    try {
      await owner.wirePeers([{ alias: "c", target: offlineC }]);

      // Create an unrelated child edge on owner pointing at offlineC.
      const cChild = await apiRequest(owner.origin, "POST", "/api/v1/tasks", {
        token: owner.userToken,
        body: {
          parentId: owner.store.rootTaskId,
          host: "c",
          agentId: "mock",
          title: "Unrelated Child On C",
        },
      });
      assert.equal(cChild.status, 201);

      // Create local parent + remote child R1 on owner.
      const hubParent = await apiRequest(hub.origin, "POST", "/api/v1/tasks", {
        token: hub.userToken,
        body: { agentId: "mock", title: "Hub Parent" },
      });
      const hubParentId = String(asObj(hubParent.body).id);
      const r1 = await apiRequest(hub.origin, "POST", "/api/v1/tasks", {
        token: hub.userToken,
        body: {
          parentId: hubParentId,
          host: "owner",
          agentId: "mock",
          title: "Child To Delete",
        },
      });
      assert.equal(r1.status, 201);
      const r1Id = String(asObj(r1.body).id);

      // Take C offline and track any outbound calls from owner to C.
      let callsToC = 0;
      owner.setFetchInterceptor(async () => {
        callsToC += 1;
        throw new TypeError("C is offline");
      });

      // Drop the first DELETE 200 response from owner to hub AFTER owner commits,
      // then let HostConnection's retry with the same opId hit owner again.
      let droppedDelete = false;
      hub.setFetchInterceptor(async (input, init, next) => {
        const res = await next(input, init);
        if (
          !droppedDelete &&
          (init?.method ?? "GET").toUpperCase() === "DELETE" &&
          res.status === 200
        ) {
          droppedDelete = true;
          throw new TypeError("simulated lost delete 200 after owner commit");
        }
        return res;
      });

      owner.outbound.length = 0;
      const cascadeRes = await apiRequest(
        hub.origin,
        "DELETE",
        `/api/v1/tasks/${hubParentId}`,
        { token: hub.userToken },
      );
      assert.equal(cascadeRes.status, 200);
      assert.equal(droppedDelete, true);
      assert.equal(owner.store.getTask(r1Id), undefined);
      assert.equal(
        callsToC,
        0,
        "retry of a completed local delete must replay before routing and never call offline C",
      );

      // Now verify: reusing a completed local opId against a DIFFERENT nonexistent task id
      // must NOT trigger 409 op_conflict; because fingerprint does not match a completed local
      // op and the target is not local, routing misses cleanly (or fails only on offline C -> 502).
      // Use a fresh node without offline C to assert clean 404 task_not_routed!
      const cleanNode = await createAddressingNode({ name: "clean-op-node" });
      try {
        const localTask = await apiRequest(
          cleanNode.origin,
          "POST",
          "/api/v1/tasks",
          {
            token: cleanNode.userToken,
            body: { agentId: "mock", title: "Local Owned" },
          },
        );
        const localId = String(asObj(localTask.body).id);
        const reusedOpId = `op-reuse-miss-${randomUUID()}`;
        const okWrite = await apiRequest(
          cleanNode.origin,
          "PUT",
          `/api/v1/tasks/${localId}/title`,
          {
            token: cleanNode.userToken,
            opId: reusedOpId,
            body: { value: "Owned Update" },
          },
        );
        assert.equal(okWrite.status, 200);

        const missWithSameKey = await apiRequest(
          cleanNode.origin,
          "PUT",
          "/api/v1/tasks/nonexistent-remote-id/title",
          {
            token: cleanNode.userToken,
            opId: reusedOpId,
            body: { value: "Different Target" },
          },
        );
        assert.equal(
          missWithSameKey.status,
          404,
          "miss on an unowned id must return 404 task_not_routed, not 409 op_conflict",
        );
        assert.equal(asObj(missWithSameKey.body).code, "task_not_routed");
      } finally {
        await cleanNode.close();
      }
    } finally {
      await hub.close();
      await owner.close();
      await offlineC.close();
    }
  });

  it("deduplicates candidate edges on two-endpoint collaboration messages and prefers direct edges [behavior proof][regression guard]", async () => {
    const owner1 = await createAddressingNode({ name: "dedup-owner1" });
    const owner2 = await createAddressingNode({ name: "dedup-owner2" });
    const hub = await createAddressingNode({
      name: "dedup-hub",
      peers: [
        { alias: "owner1", target: owner1 },
        { alias: "owner2", target: owner2 },
      ],
    });
    try {
      const r1 = await apiRequest(hub.origin, "POST", "/api/v1/tasks", {
        token: hub.userToken,
        body: {
          parentId: hub.store.rootTaskId,
          host: "owner1",
          agentId: "mock",
          title: "Dedup R1",
        },
      });
      const r2 = await apiRequest(hub.origin, "POST", "/api/v1/tasks", {
        token: hub.userToken,
        body: {
          parentId: hub.store.rootTaskId,
          host: "owner2",
          agentId: "mock",
          title: "Dedup R2",
        },
      });
      const r1Id = String(asObj(r1.body).id);
      const r2Id = String(asObj(r2.body).id);

      // 1. Both source and target miss locally -> each edge must be visited ONCE (2 total, not 4).
      hub.outbound.length = 0;
      const bothMissing = await apiRequest(
        hub.origin,
        "POST",
        "/api/v1/tasks/missing-src/messages",
        {
          token: hub.userToken,
          body: { targetTaskId: "missing-dst", body: "hello" },
        },
      );
      assert.equal(bothMissing.status, 404);
      assert.equal(
        hub.outbound.length,
        2,
        "two-endpoint fan-out must deduplicate edges and visit each edge once",
      );
      assert.deepEqual(
        new Set(hub.outbound.map((r) => r.parentsScope)),
        new Set([r1Id, r2Id]),
      );

      // 2. When targetTaskId is a direct child on the second-ordered edge while sourceTaskId misses,
      //    the direct edge must be tried FIRST (hitting 409 remote_unsupported in 1 hop, 0 calls to sibling).
      const ordered = hub.store.listRemoteChildren();
      const secondEdge = ordered[1];
      assert.ok(secondEdge);
      hub.outbound.length = 0;
      const directSecond = await apiRequest(
        hub.origin,
        "POST",
        "/api/v1/tasks/missing-src/messages",
        {
          token: hub.userToken,
          body: { targetTaskId: secondEdge.remote_task_id, body: "hi direct" },
        },
      );
      assert.equal(directSecond.status, 409);
      assert.equal(asObj(directSecond.body).code, "remote_unsupported");
      assert.equal(
        hub.outbound.length,
        1,
        "direct edge must be preferred ahead of fan-out sibling edges",
      );
      assert.equal(hub.outbound[0]?.parentsScope, secondEdge.remote_task_id);
    } finally {
      await hub.close();
      await owner1.close();
      await owner2.close();
    }
  });

  it("allows setConfig on a cold deferred R1 while warm-up is in flight, while still refusing real execution replacement with 409 [behavior proof][regression guard]", async () => {
    const owner = await createAddressingNode({
      name: "warm-owner",
      agentIds: ["owner-agent"],
    });
    const hub = await createAddressingNode({
      name: "warm-hub",
      agentIds: ["hub-agent"],
      peers: [{ alias: "owner", target: owner }],
    });
    try {
      // Create deferred R1 on owner (empty execution slot, no ACP session yet).
      const r1 = await apiRequest(hub.origin, "POST", "/api/v1/tasks", {
        token: hub.userToken,
        body: {
          parentId: hub.store.rootTaskId,
          host: "owner",
          agentId: "owner-agent",
          title: "Cold Deferred R1",
        },
      });
      assert.equal(r1.status, 201);
      const r1Id = String(asObj(r1.body).id);
      assert.equal(owner.counters.sessionsCreated, 0);

      // Pause owner's newSession behind a controlled gate so warm-up stays in flight.
      let newSessionStarted!: () => void;
      const newSessionStartedPromise = new Promise<void>((r) => {
        newSessionStarted = r;
      });
      let releaseNewSession!: () => void;
      const newSessionGate = new Promise<void>((r) => {
        releaseNewSession = r;
      });
      owner.setNewSessionHook(async () => {
        newSessionStarted();
        await newSessionGate;
      });

      // Trigger background warm-up via deep-link GET /tasks/:id?warm=1 through hub.
      const warmDetail = await apiRequest(
        hub.origin,
        "GET",
        `/api/v1/tasks/${r1Id}?warm=1`,
        { token: hub.userToken },
      );
      assert.equal(warmDetail.status, 200);
      await newSessionStartedPromise;

      // While warm-up is in flight, send the first PUT /config/model through hub!
      const configPromise = apiRequest(
        hub.origin,
        "PUT",
        `/api/v1/tasks/${r1Id}/config/model`,
        { token: hub.userToken, body: { value: "owner-agent-alt-model" } },
      );

      // Let PUT /config reach ensureResumed, then release the warm-up newSession gate.
      await new Promise((r) => setTimeout(r, 30));
      owner.setNewSessionHook(undefined);
      releaseNewSession();

      const configRes = await configPromise;
      assert.equal(
        configRes.status,
        200,
        "setConfig joining in-flight empty-slot materialization must succeed with 200",
      );
      assert.equal(owner.store.getTask(r1Id)?.model, "owner-agent-alt-model");
      assert.equal(owner.counters.sessionsCreated, 1);

      // Contrast guard: a REAL replacement (/clear) while setConfig awaits readInput
      // MUST still return HTTP 409 execution_replaced (not accept the new lease)!
      const leaseBefore = owner.tasks.authority.leaseFor(r1Id);
      assert.ok(leaseBefore);
      const url = new URL(`/api/v1/tasks/${r1Id}/config/model`, owner.origin);
      const http409Promise = new Promise<number>((resolve, reject) => {
        const req = httpRequest(
          url,
          {
            method: "PUT",
            headers: {
              Authorization: `Bearer ${owner.userToken}`,
              "Content-Type": "application/json",
            },
          },
          (res) => {
            res.resume();
            res.on("end", () => {
              resolve(res.statusCode ?? 0);
            });
          },
        );
        req.on("error", reject);
        // Send opening brace so owner captures activeLease and pauses in readInput().
        req.write("{");
        void (async () => {
          await new Promise((r) => setTimeout(r, 30));
          const clearRes = await apiRequest(
            hub.origin,
            "POST",
            `/api/v1/tasks/${r1Id}/clear`,
            { token: hub.userToken, body: {} },
          );
          assert.equal(clearRes.status, 200);
          await waitFor(() => !owner.tasks.authority.accepts(leaseBefore), {
            message: "clear did not advance generation",
          });
          req.end('"value":"owner-agent-default-model"}');
        })();
      });
      assert.equal(
        await http409Promise,
        409,
        "real /clear replacement while setConfig is in flight must return 409",
      );
      assert.equal(
        owner.tasks.resolveEmptySlotMaterialization(leaseBefore),
        null,
        "real /clear replacement must never be accepted as empty-slot materialization",
      );
    } finally {
      await hub.close();
      await owner.close();
    }
  });

  it("makes zero remote calls on REST GET /tasks and ?archived=true with DTO placeholders while keeping MCP task_list live /status intact [behavior proof][regression guard]", async () => {
    const owner = await createAddressingNode({ name: "list-owner" });
    const hub = await createAddressingNode({
      name: "list-hub",
      peers: [{ alias: "owner", target: owner }],
    });
    try {
      const r1 = await apiRequest(hub.origin, "POST", "/api/v1/tasks", {
        token: hub.userToken,
        body: {
          parentId: hub.store.rootTaskId,
          host: "owner",
          agentId: "mock",
          title: "Listed Remote Child",
        },
      });
      const r1Id = String(asObj(r1.body).id);

      hub.outbound.length = 0;

      // Active and archived REST lists must make ZERO outbound remote requests.
      const activeList = await apiRequest(hub.origin, "GET", "/api/v1/tasks", {
        token: hub.userToken,
      });
      assert.equal(activeList.status, 200);
      const archivedList = await apiRequest(
        hub.origin,
        "GET",
        "/api/v1/tasks?archived=true",
        { token: hub.userToken },
      );
      assert.equal(archivedList.status, 200);
      assert.equal(
        hub.outbound.length,
        0,
        "REST list endpoints must make zero remote calls",
      );

      // Placeholder row matches RemoteChildTaskSummary DTO: { id, host, parentId, title } only.
      assert.ok(Array.isArray(activeList.body));
      const activeItems = activeList.body as Array<Record<string, unknown>>;
      const remoteItem = activeItems.find((item) => item.id === r1Id);
      assert.deepEqual(remoteItem, {
        id: r1Id,
        host: "owner",
        parentId: hub.store.rootTaskId,
        title: "Listed Remote Child",
      });

      // Regression guard: MCP task_list still fetches live /status from owner (including unreachable).
      const mcpOnline = await mcpToolCall(
        hub,
        hub.store.rootTaskId,
        "task_list",
        {},
      );
      assert.equal(mcpOnline.isError, false, mcpOnline.text);
      const onlineTasks = asObj(mcpOnline.json).tasks as Array<
        Record<string, unknown>
      >;
      const onlineR1 = onlineTasks.find((c) => c.id === r1Id);
      assert.ok(onlineR1);
      assert.equal(onlineR1.host, "owner");
      assert.equal(onlineR1.executionState, "idle");
      assert.ok(
        hub.outbound.some((r) => r.path === `/api/v1/tasks/${r1Id}/status`),
        "MCP task_list must still query owner /status",
      );

      hub.setFetchInterceptor(async () => {
        throw new TypeError("owner offline");
      });
      const mcpOffline = await mcpToolCall(
        hub,
        hub.store.rootTaskId,
        "task_list",
        {},
      );
      assert.equal(mcpOffline.isError, false, mcpOffline.text);
      const offlineTasks = asObj(mcpOffline.json).tasks as Array<
        Record<string, unknown>
      >;
      const offlineR1 = offlineTasks.find((c) => c.id === r1Id);
      assert.ok(offlineR1);
      assert.equal(offlineR1.unreachable, true);
    } finally {
      await hub.close();
      await owner.close();
    }
  });
});
