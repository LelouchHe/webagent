import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { describe, it } from "node:test";
import { isEmptyExecutionSlot } from "../src/store/index.ts";
import { waitFor } from "./fixtures.ts";
import {
  apiRequest,
  createAddressingNode,
  mcpToolCall,
} from "./remote-addressing-helpers.ts";

function asObj(value: unknown): Record<string, unknown> {
  assert.equal(typeof value, "object");
  assert.ok(value !== null && !Array.isArray(value));
  return value as Record<string, unknown>;
}

describe("PR ② create tri-state host, round-trip delegation, rings/chains, inheritance, and fact-based idempotency", () => {
  it("routes omitted-host create to the parent's owner without recording a hub edge [behavior proof]", async () => {
    const owner = await createAddressingNode({
      name: "cr-owner",
      agentIds: ["owner-agent"],
    });
    const hub = await createAddressingNode({
      name: "cr-hub",
      agentIds: ["hub-agent"],
      peers: [{ alias: "owner", target: owner }],
    });
    try {
      const r1 = await apiRequest(hub.origin, "POST", "/api/v1/tasks", {
        token: hub.userToken,
        body: {
          parentId: hub.store.rootTaskId,
          host: "owner",
          agentId: "owner-agent",
          title: "R1",
        },
      });
      assert.equal(r1.status, 201);
      const r1Id = String(asObj(r1.body).id);
      const hubEdgesBefore = hub.store.listRemoteChildren().length;

      hub.outbound.length = 0;
      const grandChild = await apiRequest(hub.origin, "POST", "/api/v1/tasks", {
        token: hub.userToken,
        body: {
          parentId: r1Id,
          agentId: "owner-agent",
          title: "Owner Local Child via Hub",
        },
      });
      assert.equal(grandChild.status, 201);
      const gcId = String(asObj(grandChild.body).id);

      // Created on owner with local parent R1; no external parent; hub records NO new edge.
      assert.equal(owner.store.getTask(gcId)?.parent_id, r1Id);
      assert.equal(owner.store.getExternalParentLink(gcId), undefined);
      assert.equal(hub.store.listRemoteChildren().length, hubEdgesBefore);
      assert.equal(hub.store.getTask(gcId), undefined);

      // Outbound leg forwarded unchanged with X-WebAgent-Parents: r1Id.
      assert.equal(hub.outbound.length, 1);
      assert.equal(hub.outbound[0]?.parentsScope, r1Id);
    } finally {
      await hub.close();
      await owner.close();
    }
  });

  it("places host: 'owner' via REST and MCP in both unidirectional and mutual topologies [behavior proof]", async () => {
    // 1. Unidirectional (hub -> owner)
    const owner = await createAddressingNode({
      name: "uni-owner",
      agentIds: ["owner-agent"],
    });
    const hub = await createAddressingNode({
      name: "uni-hub",
      agentIds: ["hub-agent"],
      peers: [{ alias: "owner", target: owner }],
    });
    try {
      hub.outbound.length = 0;
      const restPlaced = await apiRequest(hub.origin, "POST", "/api/v1/tasks", {
        token: hub.userToken,
        body: {
          parentId: hub.store.rootTaskId,
          host: "owner",
          agentId: "owner-agent",
          title: "Uni REST Child",
        },
      });
      assert.equal(restPlaced.status, 201);
      const restId = String(asObj(restPlaced.body).id);
      assert.equal(owner.store.getTask(restId)?.parent_id, null);
      assert.deepEqual(owner.store.getExternalParentLink(restId), {
        remote_task_id: hub.store.rootTaskId,
        remote_host: "uni-hub",
      });
      assert.ok(
        hub.store
          .listRemoteChildren()
          .some(
            (e) =>
              e.local_task_id === hub.store.rootTaskId &&
              e.remote_task_id === restId &&
              e.remote_host === "owner",
          ),
      );
      // Placement leg sends host: null and NO X-WebAgent-Parents.
      assert.equal(hub.outbound.length, 1);
      assert.equal(hub.outbound[0]?.parentsScope, null);
      assert.equal(
        asObj(JSON.parse(hub.outbound[0]?.bodyText ?? "{}")).host,
        null,
      );

      // MCP task_create with host: "owner"
      const mcpPlaced = await mcpToolCall(
        hub,
        hub.store.rootTaskId,
        "task_create",
        {
          title: "Uni MCP Child",
          agent: "owner-agent",
          host: "owner",
        },
      );
      assert.equal(mcpPlaced.isError, false, mcpPlaced.text);
      const mcpId = String(asObj(mcpPlaced.json).taskId);
      assert.equal(owner.store.getTask(mcpId)?.parent_id, null);
      assert.equal(
        owner.store.getExternalParentLink(mcpId)?.remote_task_id,
        hub.store.rootTaskId,
      );
      assert.ok(
        hub.store
          .listRemoteChildren()
          .some((e) => e.remote_task_id === mcpId && e.remote_host === "owner"),
      );
    } finally {
      await hub.close();
      await owner.close();
    }

    // 2. Mutual (A <-> B)
    const nodeA = await createAddressingNode({ name: "mut-a" });
    const nodeB = await createAddressingNode({ name: "mut-b" });
    await nodeA.wirePeers([{ alias: "b", target: nodeB }]);
    await nodeB.wirePeers([{ alias: "a", target: nodeA }]);
    try {
      const aToB = await apiRequest(nodeA.origin, "POST", "/api/v1/tasks", {
        token: nodeA.userToken,
        body: {
          parentId: nodeA.store.rootTaskId,
          host: "b",
          agentId: "mock",
          title: "Mutual A->B",
        },
      });
      assert.equal(aToB.status, 201);
      const bChildId = String(asObj(aToB.body).id);
      assert.equal(nodeB.store.getTask(bChildId)?.parent_id, null);
      assert.equal(
        nodeB.store.getExternalParentLink(bChildId)?.remote_task_id,
        nodeA.store.rootTaskId,
      );
      assert.equal(nodeA.store.listRemoteChildren().length, 1);
      assert.equal(nodeB.store.listRemoteChildren().length, 0);
    } finally {
      await nodeA.close();
      await nodeB.close();
    }
  });

  it("handles round-trip delegation (B creates X @ A, then X delegates host: 'b' via B) with exact outbound headers/bodies and only N recording the edge [behavior proof]", async () => {
    const nodeA = await createAddressingNode({ name: "rt-a" });
    const nodeB = await createAddressingNode({ name: "rt-b" });
    await nodeA.wirePeers([{ alias: "b", target: nodeB }]);
    await nodeB.wirePeers([{ alias: "a", target: nodeA }]);
    try {
      // Step 1: B creates X on A.
      const xRes = await apiRequest(nodeB.origin, "POST", "/api/v1/tasks", {
        token: nodeB.userToken,
        body: {
          parentId: nodeB.store.rootTaskId,
          host: "a",
          agentId: "mock",
          title: "X on A",
        },
      });
      assert.equal(xRes.status, 201);
      const xId = String(asObj(xRes.body).id);
      const bEdgesBefore = nodeB.store.listRemoteChildren().slice();

      nodeA.outbound.length = 0;
      nodeB.outbound.length = 0;

      // Step 2: Sent to B (the original entry!), parentId=X (which lives on A), host="b".
      const yRes = await apiRequest(nodeB.origin, "POST", "/api/v1/tasks", {
        token: nodeB.userToken,
        body: {
          parentId: xId,
          host: "b",
          agentId: "mock",
          title: "Roundtrip Y on B",
        },
      });
      assert.equal(yRes.status, 201);
      const yId = String(asObj(yRes.body).id);

      // Verify exact outbound sequence:
      // Leg 1 (B -> A): forwarded addressing leg with X-WebAgent-Parents: xId and original host: "b".
      assert.equal(nodeB.outbound.length, 1);
      assert.equal(nodeB.outbound[0]?.toHost, "a");
      assert.equal(nodeB.outbound[0]?.parentsScope, xId);
      assert.deepEqual(JSON.parse(nodeB.outbound[0]?.bodyText ?? "{}"), {
        parentId: xId,
        host: "b",
        agentId: "mock",
        title: "Roundtrip Y on B",
      });

      // Leg 2 (A -> B): placement leg with NO X-WebAgent-Parents and host: null!
      assert.equal(nodeA.outbound.length, 1);
      assert.equal(nodeA.outbound[0]?.toHost, "b");
      assert.equal(
        nodeA.outbound[0]?.parentsScope,
        null,
        "placement leg must NOT carry stale X-WebAgent-Parents from addressing leg",
      );
      const leg2Body = asObj(JSON.parse(nodeA.outbound[0]?.bodyText ?? "{}"));
      assert.equal(leg2Body.host, null);
      assert.equal(leg2Body.parentId, xId);

      // Verify persisted facts on BOTH sides:
      // Y lives on B with external parent X on rt-a.
      assert.equal(nodeB.store.getTask(yId)?.parent_id, null);
      assert.deepEqual(nodeB.store.getExternalParentLink(yId), {
        remote_task_id: xId,
        remote_host: "rt-a",
      });

      // ONLY A (N, the parent owner) wrote child edge X -> Y @ b.
      assert.deepEqual(nodeA.store.listRemoteChildren(), [
        {
          local_task_id: xId,
          remote_task_id: yId,
          remote_host: "b",
        },
      ]);

      // B (original entry & final executor) wrote NO new child edge!
      assert.deepEqual(nodeB.store.listRemoteChildren(), bEdgesBefore);
    } finally {
      await nodeA.close();
      await nodeB.close();
    }
  });

  it("handles parent-routed create and neighbor placement across a chain and a three-machine ring [behavior proof]", async () => {
    // 1. Chain: hub -> owner -> owner2
    const owner2 = await createAddressingNode({ name: "c-owner2" });
    const owner = await createAddressingNode({
      name: "c-owner",
      peers: [{ alias: "owner2", target: owner2 }],
    });
    const hub = await createAddressingNode({
      name: "c-hub",
      peers: [{ alias: "owner", target: owner }],
    });
    try {
      const r1 = await apiRequest(hub.origin, "POST", "/api/v1/tasks", {
        token: hub.userToken,
        body: {
          parentId: hub.store.rootTaskId,
          host: "owner",
          agentId: "mock",
          title: "R1",
        },
      });
      const r1Id = String(asObj(r1.body).id);

      // Placement create sent to hub targeting parent R1 on owner with host: "owner2".
      hub.outbound.length = 0;
      owner.outbound.length = 0;
      const r2 = await apiRequest(hub.origin, "POST", "/api/v1/tasks", {
        token: hub.userToken,
        body: {
          parentId: r1Id,
          host: "owner2",
          agentId: "mock",
          title: "R2 via hub",
        },
      });
      assert.equal(r2.status, 201);
      const r2Id = String(asObj(r2.body).id);

      // Hub only forwarded (wrote no edge for r2); owner (N) wrote edge r1 -> r2 @ owner2.
      assert.equal(
        hub.store.listRemoteChildren().some((e) => e.remote_task_id === r2Id),
        false,
      );
      assert.deepEqual(owner.store.listRemoteChildren(), [
        { local_task_id: r1Id, remote_task_id: r2Id, remote_host: "owner2" },
      ]);
      assert.equal(owner2.store.getTask(r2Id)?.parent_id, null);
      assert.equal(owner.outbound[0]?.parentsScope, null);

      // Parent-routed create (omitted host) sent to hub targeting parent R2 on owner2.
      const d3 = await apiRequest(hub.origin, "POST", "/api/v1/tasks", {
        token: hub.userToken,
        body: {
          parentId: r2Id,
          agentId: "mock",
          title: "D3 local on owner2",
        },
      });
      assert.equal(d3.status, 201);
      const d3Id = String(asObj(d3.body).id);
      assert.equal(owner2.store.getTask(d3Id)?.parent_id, r2Id);
      assert.equal(owner.store.listRemoteChildren().length, 1);
      assert.equal(hub.store.listRemoteChildren().length, 1);
    } finally {
      await hub.close();
      await owner.close();
      await owner2.close();
    }

    // 2. Three-machine ring: A -> B -> C -> A
    const a = await createAddressingNode({ name: "ring-cr-a" });
    const b = await createAddressingNode({ name: "ring-cr-b" });
    const c = await createAddressingNode({ name: "ring-cr-c" });
    await a.wirePeers([{ alias: "b", target: b }]);
    await b.wirePeers([{ alias: "c", target: c }]);
    await c.wirePeers([{ alias: "a", target: a }]);
    try {
      const rb = await apiRequest(a.origin, "POST", "/api/v1/tasks", {
        token: a.userToken,
        body: {
          parentId: a.store.rootTaskId,
          host: "b",
          agentId: "mock",
          title: "RB",
        },
      });
      const rbId = String(asObj(rb.body).id);
      const rc = await apiRequest(b.origin, "POST", "/api/v1/tasks", {
        token: b.userToken,
        body: { parentId: rbId, host: "c", agentId: "mock", title: "RC" },
      });
      const rcId = String(asObj(rc.body).id);

      // Parent-routed create from A targeting RC on C -> lands locally on C; A and B write no new edge.
      const cLocal = await apiRequest(a.origin, "POST", "/api/v1/tasks", {
        token: a.userToken,
        body: { parentId: rcId, agentId: "mock", title: "C Local Child" },
      });
      assert.equal(cLocal.status, 201);
      const cLocalId = String(asObj(cLocal.body).id);
      assert.equal(c.store.getTask(cLocalId)?.parent_id, rcId);
      assert.equal(a.store.listRemoteChildren().length, 1);
      assert.equal(b.store.listRemoteChildren().length, 1);
      assert.equal(c.store.listRemoteChildren().length, 0);

      // Placement create from A targeting RC on C with host: "a" -> routes A->B->C, C places on A with host: null!
      c.outbound.length = 0;
      const placedBackOnA = await apiRequest(
        a.origin,
        "POST",
        "/api/v1/tasks",
        {
          token: a.userToken,
          body: {
            parentId: rcId,
            host: "a",
            agentId: "mock",
            title: "Ring Back on A",
          },
        },
      );
      assert.equal(placedBackOnA.status, 201);
      const raId = String(asObj(placedBackOnA.body).id);
      assert.equal(a.store.getTask(raId)?.parent_id, null);
      assert.deepEqual(a.store.getExternalParentLink(raId), {
        remote_task_id: rcId,
        remote_host: "ring-cr-c",
      });
      assert.deepEqual(c.store.listRemoteChildren(), [
        { local_task_id: rcId, remote_task_id: raId, remote_host: "a" },
      ]);
      assert.equal(c.outbound[0]?.parentsScope, null);
      assert.equal(a.store.listRemoteChildren().length, 1);
      assert.equal(b.store.listRemoteChildren().length, 1);
    } finally {
      await a.close();
      await b.close();
      await c.close();
    }
  });

  it("handles host: null with live local parent, external parent, and local tombstone, and rejects ordinary create with missing parent as 404 task_not_routed [behavior proof][regression guard]", async () => {
    const owner = await createAddressingNode({ name: "null-owner" });
    const hub = await createAddressingNode({
      name: "null-hub",
      peers: [{ alias: "owner", target: owner }],
    });
    try {
      // (a) host: null + live local parent -> local parent, 0 outbound calls.
      hub.outbound.length = 0;
      const localParentRes = await apiRequest(
        hub.origin,
        "POST",
        "/api/v1/tasks",
        {
          token: hub.userToken,
          body: {
            parentId: hub.store.rootTaskId,
            host: null,
            agentId: "mock",
            title: "Null Host Local Parent",
          },
        },
      );
      assert.equal(localParentRes.status, 201);
      const localChildId = String(asObj(localParentRes.body).id);
      assert.equal(
        hub.store.getTask(localChildId)?.parent_id,
        hub.store.rootTaskId,
      );
      assert.equal(hub.store.getExternalParentLink(localChildId), undefined);
      assert.equal(hub.outbound.length, 0);

      // (b) host: null + non-local parent -> external parent of direct caller, 0 outbound calls.
      const extRes = await apiRequest(hub.origin, "POST", "/api/v1/tasks", {
        token: hub.userToken,
        body: {
          parentId: "some-external-parent",
          host: null,
          agentId: "mock",
          title: "Null Host External Parent",
        },
      });
      assert.equal(extRes.status, 201);
      const extId = String(asObj(extRes.body).id);
      assert.equal(hub.store.getTask(extId)?.parent_id, null);
      assert.deepEqual(hub.store.getExternalParentLink(extId), {
        remote_task_id: "some-external-parent",
        remote_host: "browser",
      });
      assert.equal(hub.outbound.length, 0);

      // (c) host: null + local tombstone -> 400 Parent task not found, zero writes.
      hub.store.insertSharePreview({
        token: "tomb-share",
        taskId: localChildId,
        snapshotSeq: 0,
      });
      hub.store.activateShare("tomb-share", {});
      hub.store.deleteTask(localChildId);
      const tasksBeforeTomb = hub.store.listTasks().length;
      const tombRes = await apiRequest(hub.origin, "POST", "/api/v1/tasks", {
        token: hub.userToken,
        body: {
          parentId: localChildId,
          host: null,
          agentId: "mock",
          title: "Must Reject Tombstone",
        },
      });
      assert.equal(tombRes.status, 400);
      assert.equal(hub.store.listTasks().length, tasksBeforeTomb);
      assert.equal(hub.outbound.length, 0);

      // Ordinary create (host omitted or host: "owner") whose parent is nowhere -> 404 task_not_routed, zero writes!
      const hubTasksBefore = hub.store.listTasks().length;
      const ownerTasksBefore = owner.store.listTasks().length;
      for (const extra of [{}, { host: "owner" }]) {
        const missing = await apiRequest(hub.origin, "POST", "/api/v1/tasks", {
          token: hub.userToken,
          body: {
            parentId: "nowhere-parent-id",
            agentId: "mock",
            title: "Should Not Create",
            ...extra,
          },
        });
        assert.equal(missing.status, 404);
        assert.equal(asObj(missing.body).code, "task_not_routed");
      }
      assert.equal(hub.store.listTasks().length, hubTasksBefore);
      assert.equal(owner.store.listTasks().length, ownerTasksBefore);
      assert.equal(hub.opsCount(), 0);
      assert.equal(owner.opsCount(), 0);
    } finally {
      await hub.close();
      await owner.close();
    }
  });

  it("inherits non-default model/thinking from same-agent local parent, uses defaults for different agent/no parent/external parent, and rejects retired inheritFromTaskId [behavior proof][regression guard]", async () => {
    const node = await createAddressingNode({
      name: "inherit-node",
      agentIds: ["agent-a", "agent-b"],
      defaultAgentId: "agent-a",
    });
    try {
      const parentRes = await apiRequest(node.origin, "POST", "/api/v1/tasks", {
        token: node.userToken,
        body: { agentId: "agent-a", title: "Configured Parent" },
      });
      assert.equal(parentRes.status, 201);
      const parentId = String(asObj(parentRes.body).id);

      // Set non-default model and reasoning_effort on parent.
      assert.equal(
        (
          await apiRequest(
            node.origin,
            "PUT",
            `/api/v1/tasks/${parentId}/config/model`,
            { token: node.userToken, body: { value: "agent-a-alt-model" } },
          )
        ).status,
        200,
      );
      assert.equal(
        (
          await apiRequest(
            node.origin,
            "PUT",
            `/api/v1/tasks/${parentId}/config/reasoning-effort`,
            { token: node.userToken, body: { value: "high" } },
          )
        ).status,
        200,
      );

      // 1. Same-agent local child -> inherits parent's non-default model & thinking!
      const sameAgentChild = await apiRequest(
        node.origin,
        "POST",
        "/api/v1/tasks",
        {
          token: node.userToken,
          body: {
            parentId,
            agentId: "agent-a",
            title: "Same Agent Child",
          },
        },
      );
      assert.equal(sameAgentChild.status, 201);
      const sameId = String(asObj(sameAgentChild.body).id);
      assert.equal(node.store.getTask(sameId)?.model, "agent-a-alt-model");
      assert.equal(node.store.getTask(sameId)?.reasoning_effort, "high");

      // 2. Different-agent local child -> uses target agent defaults (NOT parent's).
      const diffAgentChild = await apiRequest(
        node.origin,
        "POST",
        "/api/v1/tasks",
        {
          token: node.userToken,
          body: {
            parentId,
            agentId: "agent-b",
            title: "Diff Agent Child",
          },
        },
      );
      assert.equal(diffAgentChild.status, 201);
      const diffId = String(asObj(diffAgentChild.body).id);
      assert.equal(node.store.getTask(diffId)?.model, "agent-b-default-model");
      assert.equal(node.store.getTask(diffId)?.reasoning_effort, "medium");

      // 3. Configure Root itself with non-default model & thinking:
      //    (a) Normal create with omitted parentId (effective parent = Root) inherits from Root.
      //    (b) Inbox consumeMessage (without inheritFromTaskId) must NOT inherit from non-default Root!
      await node.tasks.ensureRootLive();
      assert.equal(
        (
          await apiRequest(
            node.origin,
            "PUT",
            `/api/v1/tasks/${node.store.rootTaskId}/config/model`,
            { token: node.userToken, body: { value: "agent-a-alt-model" } },
          )
        ).status,
        200,
      );
      assert.equal(
        (
          await apiRequest(
            node.origin,
            "PUT",
            `/api/v1/tasks/${node.store.rootTaskId}/config/reasoning-effort`,
            { token: node.userToken, body: { value: "high" } },
          )
        ).status,
        200,
      );

      const underNonDefaultRoot = await apiRequest(
        node.origin,
        "POST",
        "/api/v1/tasks",
        {
          token: node.userToken,
          body: { agentId: "agent-a", title: "Child Under Non-Default Root" },
        },
      );
      assert.equal(underNonDefaultRoot.status, 201);
      const underRootId = String(asObj(underNonDefaultRoot.body).id);
      assert.equal(node.store.getTask(underRootId)?.model, "agent-a-alt-model");
      assert.equal(node.store.getTask(underRootId)?.reasoning_effort, "high");

      const inboxMsgId = "inbox-isolation-msg";
      node.store.createMessage({
        id: inboxMsgId,
        from_ref: "cron:ci",
        from_label: null,
        to_ref: "user",
        deliver: "push",
        dedup_key: null,
        title: "Inbox isolation check",
        body: "check inbox isolation",
        cwd: node.dir,
        created_at: Date.now(),
      });
      const consumed = await apiRequest(
        node.origin,
        "POST",
        `/api/v1/messages/${inboxMsgId}/consume`,
        { token: node.userToken, body: {} },
      );
      assert.equal(consumed.status, 200);
      const consumedTaskId = String(asObj(consumed.body).taskId);
      assert.equal(
        node.store.getTask(consumedTaskId)?.model,
        "agent-a-default-model",
        "inbox consume without inheritFromTaskId must not inherit from non-default Root",
      );
      assert.equal(
        node.store.getTask(consumedTaskId)?.reasoning_effort,
        "medium",
      );

      // 3c. True no-parent create (fresh store where no Root row exists yet) ->
      //     adapter passes no inheritFromTaskId and the new task uses agent defaults.
      const noRootNode = await createAddressingNode({
        name: "inherit-no-root",
        agentIds: ["agent-a"],
        defaultAgentId: "agent-a",
        skipEnsureRoot: true,
      });
      try {
        assert.equal(
          noRootNode.store.getTaskIncludingDeleted(noRootNode.store.rootTaskId),
          undefined,
          "precondition: no Root row exists before create",
        );
        const orphanCreate = await apiRequest(
          noRootNode.origin,
          "POST",
          "/api/v1/tasks",
          {
            token: noRootNode.userToken,
            body: { agentId: "agent-a", title: "True No-Parent Task" },
          },
        );
        assert.equal(orphanCreate.status, 201);
        const orphanId = String(asObj(orphanCreate.body).id);
        assert.equal(
          noRootNode.store.getTask(orphanId)?.model,
          "agent-a-default-model",
        );
        assert.equal(
          noRootNode.store.getTask(orphanId)?.reasoning_effort,
          "medium",
        );
      } finally {
        await noRootNode.close();
      }

      // 4. External parent (host: null) -> defaults (null stored before activation, no parent inheritance).
      const extChild = await apiRequest(node.origin, "POST", "/api/v1/tasks", {
        token: node.userToken,
        body: {
          parentId: "ext-parent-xyz",
          host: null,
          agentId: "agent-a",
          title: "External Parent Child",
        },
      });
      assert.equal(extChild.status, 201);
      const extId = String(asObj(extChild.body).id);
      assert.equal(node.store.getTask(extId)?.model, "agent-a-default-model");
      assert.equal(node.store.getTask(extId)?.reasoning_effort, "medium");

      // 5. Retired inheritFromTaskId field -> rejected with 400 and zero writes!
      const countBefore = node.store.listTasks().length;
      const retired = await apiRequest(node.origin, "POST", "/api/v1/tasks", {
        token: node.userToken,
        body: {
          parentId,
          inheritFromTaskId: parentId,
          agentId: "agent-a",
          title: "Retired Field",
        },
      });
      assert.equal(retired.status, 400);
      assert.equal(node.store.listTasks().length, countBefore);
    } finally {
      await node.close();
    }
  });

  it("enforces fact-based create idempotency when a 201 is lost in transit (both parent-routed and host-placed) [behavior proof]", async () => {
    const owner = await createAddressingNode({ name: "idem-owner" });
    const hub = await createAddressingNode({
      name: "idem-hub",
      peers: [{ alias: "owner", target: owner }],
    });
    try {
      // 1. Host-placed create: drop all 201 responses on the first client call after owner commits ->
      //    first client call gets 502, then client retry with same opId yields exact same task ID and 1 task + 1 edge.
      let dropPlaced = true;
      hub.setFetchInterceptor(async (input, init, next) => {
        const res = await next(input, init);
        if (dropPlaced && res.status === 201) {
          throw new TypeError("simulated lost 201 after commit");
        }
        return res;
      });

      const placedOpId = `op-create-placed-${randomUUID()}`;
      const placedFirst = await apiRequest(
        hub.origin,
        "POST",
        "/api/v1/tasks",
        {
          token: hub.userToken,
          opId: placedOpId,
          body: {
            parentId: hub.store.rootTaskId,
            host: "owner",
            agentId: "mock",
            title: "Idempotent R1",
          },
        },
      );
      assert.equal(placedFirst.status, 502);
      dropPlaced = false;

      const placedRetry = await apiRequest(
        hub.origin,
        "POST",
        "/api/v1/tasks",
        {
          token: hub.userToken,
          opId: placedOpId,
          body: {
            parentId: hub.store.rootTaskId,
            host: "owner",
            agentId: "mock",
            title: "Idempotent R1",
          },
        },
      );
      assert.equal(placedRetry.status, 201);
      const r1Id = String(asObj(placedRetry.body).id);
      assert.equal(
        owner.store
          .listTasks({ archived: true })
          .filter((t) => t.title === "Idempotent R1").length,
        1,
      );
      assert.equal(hub.store.listRemoteChildren().length, 1);
      assert.equal(hub.opsCount(), 0);
      assert.equal(owner.opsCount(), 0);

      // 2. Parent-routed create (omitted host): drop first 201 -> retry with same opId yields exact same task ID and 1 task, 0 hub edges.
      let droppedRouted = false;
      hub.setFetchInterceptor(async (input, init, next) => {
        const res = await next(input, init);
        if (!droppedRouted && res.status === 201) {
          droppedRouted = true;
          throw new TypeError("simulated lost 201 after commit");
        }
        return res;
      });

      const routedOpId = `op-create-routed-${randomUUID()}`;
      const routedFirst = await apiRequest(
        hub.origin,
        "POST",
        "/api/v1/tasks",
        {
          token: hub.userToken,
          opId: routedOpId,
          body: {
            parentId: r1Id,
            agentId: "mock",
            title: "Idempotent Routed Child",
          },
        },
      );
      assert.equal(routedFirst.status, 502);

      const routedRetry = await apiRequest(
        hub.origin,
        "POST",
        "/api/v1/tasks",
        {
          token: hub.userToken,
          opId: routedOpId,
          body: {
            parentId: r1Id,
            agentId: "mock",
            title: "Idempotent Routed Child",
          },
        },
      );
      assert.equal(routedRetry.status, 201);
      const routedId = String(asObj(routedRetry.body).id);
      assert.equal(owner.store.getTask(routedId)?.parent_id, r1Id);
      assert.equal(
        owner.store
          .listTasks({ archived: true })
          .filter((t) => t.title === "Idempotent Routed Child").length,
        1,
      );
      assert.equal(hub.store.listRemoteChildren().length, 1);
      assert.equal(hub.opsCount(), 0);
      assert.equal(owner.opsCount(), 0);
    } finally {
      await hub.close();
      await owner.close();
    }
  });

  it("eager external-parent create starts ACP, returns configOptions, writes real binding, and accepts immediate prompt without 409 [behavior proof]", async () => {
    const owner = await createAddressingNode({
      name: "pr4-eager-owner",
      agentIds: ["owner-agent"],
    });
    const hub = await createAddressingNode({
      name: "pr4-eager-hub",
      agentIds: ["hub-agent"],
      peers: [{ alias: "owner", target: owner }],
    });
    try {
      const r1 = await apiRequest(hub.origin, "POST", "/api/v1/tasks", {
        token: hub.userToken,
        body: {
          parentId: hub.store.rootTaskId,
          host: "owner",
          agentId: "owner-agent",
          title: "Eager R1",
        },
      });
      assert.equal(r1.status, 201);
      const body = asObj(r1.body);
      const r1Id = String(body.id);
      assert.equal(
        owner.counters.sessionsCreated,
        1,
        "eager external-parent create must start ACP immediately",
      );
      assert.ok(
        Array.isArray(body.configOptions) && body.configOptions.length > 0,
        "remote create must return non-empty configOptions from agent that reports them",
      );
      const binding = owner.store.getCurrentExecutionBinding(r1Id);
      assert.ok(binding, "owner must have a binding row");
      assert.equal(
        isEmptyExecutionSlot(r1Id, binding.agent_session_id),
        false,
        "owner binding must be a real session, not an empty slot",
      );

      // Immediate prompt succeeds (no 409 busy from cold deferred materialization) and runs first turn.
      const promptRes = await apiRequest(
        hub.origin,
        "POST",
        `/api/v1/tasks/${r1Id}/prompt`,
        {
          token: hub.userToken,
          body: { text: "hello eager" },
        },
      );
      assert.equal(promptRes.status, 202);
      await waitFor(
        () =>
          owner.store
            .getEvents(r1Id)
            .some((e) => e.type === "prompt_done" || e.type === "user_message"),
        { message: "first turn must run on owner" },
      );
    } finally {
      await hub.close();
      await owner.close();
    }
  });

  it("same-id concurrent external-parent creates share one session/new and reject mismatched parent/agent with 409 [behavior proof][regression guard]", async () => {
    const owner = await createAddressingNode({
      name: "pr4-conc-owner",
      agentIds: ["a1", "a2"],
    });
    const hub = await createAddressingNode({
      name: "pr4-conc-hub",
      agentIds: ["hub-agent"],
      peers: [{ alias: "owner", target: owner }],
    });
    try {
      let releaseSession!: () => void;
      const sessionGate = new Promise<void>((r) => {
        releaseSession = r;
      });
      let entered!: () => void;
      const enteredPromise = new Promise<void>((r) => {
        entered = r;
      });
      owner.setNewSessionHook(async () => {
        entered();
        await sessionGate;
      });

      const peerToken = owner.userToken;
      const sharedOp = `op-conc-ext-${randomUUID()}`;
      const p1 = apiRequest(owner.origin, "POST", "/api/v1/tasks", {
        token: peerToken,
        opId: sharedOp,
        body: {
          parentId: hub.store.rootTaskId,
          host: null,
          agentId: "a1",
          title: "Concurrent R1",
        },
      });
      await enteredPromise;

      // Second identical create joins in-flight occupation.
      const p2 = apiRequest(owner.origin, "POST", "/api/v1/tasks", {
        token: peerToken,
        opId: sharedOp,
        body: {
          parentId: hub.store.rootTaskId,
          host: null,
          agentId: "a1",
          title: "Concurrent R1",
        },
      });
      // Mismatched agent on same op id -> 409 conflict immediately.
      const diffAgent = await apiRequest(
        owner.origin,
        "POST",
        "/api/v1/tasks",
        {
          token: peerToken,
          opId: sharedOp,
          body: {
            parentId: hub.store.rootTaskId,
            host: null,
            agentId: "a2",
            title: "Concurrent R1",
          },
        },
      );
      assert.equal(diffAgent.status, 409);

      // Mismatched parent on same op id -> 409 conflict immediately.
      const diffParent = await apiRequest(
        owner.origin,
        "POST",
        "/api/v1/tasks",
        {
          token: peerToken,
          opId: sharedOp,
          body: {
            parentId: "other-ext-parent",
            host: null,
            agentId: "a1",
            title: "Concurrent R1",
          },
        },
      );
      assert.equal(diffParent.status, 409);

      // Mismatched local-parent create racing on same deterministic id -> 409 conflict.
      const localRace = await apiRequest(
        owner.origin,
        "POST",
        "/api/v1/tasks",
        {
          token: peerToken,
          opId: sharedOp,
          body: {
            parentId: owner.store.rootTaskId,
            host: null,
            agentId: "a1",
            title: "Local Race",
          },
        },
      );
      assert.equal(localRace.status, 409);

      owner.setNewSessionHook(undefined);
      releaseSession();

      const [r1, r2] = await Promise.all([p1, p2]);
      assert.equal(r1.status, 201);
      assert.equal(r2.status, 201);
      assert.equal(asObj(r1.body).id, asObj(r2.body).id);
      assert.equal(
        owner.counters.sessionsCreated,
        1,
        "concurrent same-id creates must run exactly one session/new",
      );
    } finally {
      await hub.close();
      await owner.close();
    }
  });

  it("failed session/new matches local error shape, writes no task or edge, and can be retried with the same op id [behavior proof]", async () => {
    const owner = await createAddressingNode({
      name: "pr4-fail-owner",
      agentIds: ["a1"],
    });
    const hub = await createAddressingNode({
      name: "pr4-fail-hub",
      agentIds: ["hub-agent"],
      peers: [{ alias: "owner", target: owner }],
    });
    try {
      const peerToken = owner.userToken;
      const failOp = `op-fail-retry-${randomUUID()}`;
      owner.setNewSessionHook(async () => {
        throw new Error("simulated session/new failure");
      });
      const failedExt = await apiRequest(
        owner.origin,
        "POST",
        "/api/v1/tasks",
        {
          token: peerToken,
          opId: failOp,
          body: {
            parentId: hub.store.rootTaskId,
            host: null,
            agentId: "a1",
            title: "Fail Then Retry",
          },
        },
      );
      const failedLocal = await apiRequest(
        owner.origin,
        "POST",
        "/api/v1/tasks",
        {
          token: owner.userToken,
          body: {
            parentId: owner.store.rootTaskId,
            agentId: "a1",
            title: "Local Fail",
          },
        },
      );
      assert.equal(failedExt.status, failedLocal.status);
      assert.equal(
        owner.store.listTasks().length,
        1,
        "failed external create must write no task row (only Root exists)",
      );
      assert.equal(
        owner.store.listTasks({ archived: true }).length,
        0,
        "failed external create must write no external-parent task",
      );

      // Same op id can be retried cleanly once session/new recovers.
      owner.setNewSessionHook(undefined);
      const retried = await apiRequest(owner.origin, "POST", "/api/v1/tasks", {
        token: peerToken,
        opId: failOp,
        body: {
          parentId: hub.store.rootTaskId,
          host: null,
          agentId: "a1",
          title: "Fail Then Retry",
        },
      });
      assert.equal(retried.status, 201);
      const retriedId = String(asObj(retried.body).id);
      assert.ok(owner.store.getExternalParentLink(retriedId));
    } finally {
      await hub.close();
      await owner.close();
    }
  });

  it("same-op-id local retry during config inheritance joins in-flight instead of replaying an early committed row [behavior proof]", async () => {
    const node = await createAddressingNode({
      name: "pr4-inflight-config",
      agentIds: ["a1"],
    });
    try {
      // Create parent P on a1 and configure a non-default model so child creation awaits setConfigOption.
      const parentRes = await apiRequest(node.origin, "POST", "/api/v1/tasks", {
        token: node.userToken,
        body: {
          parentId: node.store.rootTaskId,
          agentId: "a1",
          title: "Parent P",
        },
      });
      assert.equal(parentRes.status, 201);
      const parentId = String(asObj(parentRes.body).id);
      const setModel = await apiRequest(
        node.origin,
        "PUT",
        `/api/v1/tasks/${parentId}/config/model`,
        {
          token: node.userToken,
          body: { value: "a1-pro" },
        },
      );
      assert.equal(setModel.status, 200);

      let releaseConfig!: () => void;
      const configGate = new Promise<void>((r) => {
        releaseConfig = r;
      });
      let enteredConfig!: () => void;
      const enteredConfigPromise = new Promise<void>((r) => {
        enteredConfig = r;
      });
      node.setSetConfigOptionHook(async (id) => {
        if (id === "model") {
          enteredConfig();
          await configGate;
        }
      });

      const sharedOp = `op-local-config-race-${randomUUID()}`;
      const p1 = apiRequest(node.origin, "POST", "/api/v1/tasks", {
        token: node.userToken,
        opId: sharedOp,
        body: {
          parentId,
          agentId: "a1",
          title: "Child With Inherited Model",
        },
      });
      // Wait until the local child row is already persisted and config inheritance is paused.
      await enteredConfigPromise;
      const persistedChildren = node.store
        .listTasks()
        .filter((t) => t.parent_id === parentId);
      assert.equal(
        persistedChildren.length,
        1,
        "child row must already be persisted before config inheritance finishes",
      );

      let p2SettledEarly = false;
      const p2 = apiRequest(node.origin, "POST", "/api/v1/tasks", {
        token: node.userToken,
        opId: sharedOp,
        body: {
          parentId,
          agentId: "a1",
          title: "Child With Inherited Model",
        },
      }).then((res) => {
        p2SettledEarly = true;
        return res;
      });

      // Give the server a tick to process p2 while the barrier is still held.
      await new Promise((r) => setTimeout(r, 30));
      assert.equal(
        p2SettledEarly,
        false,
        "same-op-id retry must join in-flight instead of returning an early committed replay",
      );

      releaseConfig();
      const [r1, r2] = await Promise.all([p1, p2]);
      assert.equal(r1.status, 201);
      assert.equal(r2.status, 201);
      assert.equal(asObj(r1.body).model, "a1-pro");
      assert.deepEqual(
        r2.body,
        r1.body,
        "joined retry must return the exact same full response with finished config",
      );
    } finally {
      await node.close();
    }
  });
});
