import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync, writeFileSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { join } from "node:path";
import { describe, it } from "node:test";
import { emptyExecutionSlot } from "../src/store/index.ts";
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
      const r1 = await apiRequest(
        hub.origin,
        "POST",
        `/api/v1/tasks/${hub.store.rootTaskId}/create?host=owner`,
        {
          token: hub.userToken,
          body: {
            agentId: "mock",
            title: "Cred R1",
          },
        },
      );
      assert.equal(r1.status, 201);
      const r1Id = String(asObj(r1.body).id);

      // Re-wire hub with a gated command-backed credential that signals explicitly
      // once started, then waits on a release file before printing the token.
      const startedFile = join(hub.dir, "cred-started");
      const releaseFile = join(hub.dir, "cred-release");
      const slowTokenCmd = `!sh -c ': > "${startedFile}"; while [ ! -f "${releaseFile}" ]; do sleep 0.02; done; printf %s "${realToken}"'`;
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

      // Disconnect only after the credential command has explicitly started.
      await waitFor(() => existsSync(startedFile), {
        message: "credential command did not start",
      });
      controller.abort();
      await assert.rejects(pending);

      // Release the gate so an unaborted credential command would finish immediately
      // and dispatch the outbound HTTP request.
      writeFileSync(releaseFile, "go");
      await new Promise((r) => setTimeout(r, 250));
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
      const cChild = await apiRequest(
        owner.origin,
        "POST",
        `/api/v1/tasks/${owner.store.rootTaskId}/create?host=c`,
        {
          token: owner.userToken,
          body: {
            agentId: "mock",
            title: "Unrelated Child On C",
          },
        },
      );
      assert.equal(cChild.status, 201);

      // Create local parent + remote child R1 on owner.
      const hubParent = await apiRequest(hub.origin, "POST", "/api/v1/tasks", {
        token: hub.userToken,
        body: { agentId: "mock", title: "Hub Parent" },
      });
      const hubParentId = String(asObj(hubParent.body).id);
      const r1 = await apiRequest(
        hub.origin,
        "POST",
        `/api/v1/tasks/${hubParentId}/create?host=owner`,
        {
          token: hub.userToken,
          body: {
            agentId: "mock",
            title: "Child To Delete",
          },
        },
      );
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

  it("routes collaboration by the source Task and preserves owner-local terminal results [behavior proof][regression guard]", async () => {
    const owner1 = await createAddressingNode({ name: "collab-owner1" });
    const owner2 = await createAddressingNode({ name: "collab-owner2" });
    const hub = await createAddressingNode({
      name: "collab-hub",
      peers: [
        { alias: "owner1", target: owner1 },
        { alias: "owner2", target: owner2 },
      ],
    });
    try {
      const localPeer = await apiRequest(hub.origin, "POST", "/api/v1/tasks", {
        token: hub.userToken,
        body: { agentId: "mock", title: "Local Peer" },
      });
      const localPeerId = String(asObj(localPeer.body).id);
      const r1 = await apiRequest(
        hub.origin,
        "POST",
        `/api/v1/tasks/${hub.store.rootTaskId}/create?host=owner1`,
        {
          token: hub.userToken,
          body: {
            agentId: "mock",
            title: "Collab R1",
          },
        },
      );
      const r2 = await apiRequest(
        hub.origin,
        "POST",
        `/api/v1/tasks/${hub.store.rootTaskId}/create?host=owner2`,
        {
          token: hub.userToken,
          body: {
            agentId: "mock",
            title: "Collab R2",
          },
        },
      );
      const r1Id = String(asObj(r1.body).id);
      const r2Id = String(asObj(r2.body).id);

      hub.outbound.length = 0;

      // 1. Both ends local -> executes locally (202) with zero outbound calls.
      const bothLocal = await apiRequest(
        hub.origin,
        "POST",
        `/api/v1/tasks/${hub.store.rootTaskId}/messages`,
        {
          token: hub.userToken,
          body: { targetTaskId: localPeerId, body: "local hello" },
        },
      );
      assert.equal(bothLocal.status, 202);
      assert.equal(hub.outbound.length, 0);

      // 2. A missing source id uses normal direct-child fan-out and ends as a
      // routing miss; target fields never select a second route.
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
      assert.equal(asObj(bothMissing.body).code, "task_not_routed");
      assert.equal(
        hub.outbound.length,
        2,
        "the missing source checks each direct candidate once",
      );

      // 2b. Local message accepted -> 202 lost -> target deleted -> unrelated remote child exists ->
      //     same-key retry still replays 202 from local handler with ZERO outbound calls!
      const replayTarget = await apiRequest(
        hub.origin,
        "POST",
        "/api/v1/tasks",
        {
          token: hub.userToken,
          body: { agentId: "mock", title: "Deleted After Accept" },
        },
      );
      const replayTargetId = String(asObj(replayTarget.body).id);
      const replayOpId = `op-msg-replay-${randomUUID()}`;
      const firstAccepted = await apiRequest(
        hub.origin,
        "POST",
        `/api/v1/tasks/${hub.store.rootTaskId}/messages`,
        {
          token: hub.userToken,
          opId: replayOpId,
          body: {
            targetTaskId: replayTargetId,
            body: "accepted before delete",
          },
        },
      );
      assert.equal(firstAccepted.status, 202);
      const origMessageId = String(asObj(firstAccepted.body).messageId);
      const origDeliveryId = String(asObj(firstAccepted.body).deliveryId);

      // Soft-delete the local target while hub still has unrelated remote children r1/r2.
      hub.store.deleteTask(replayTargetId);
      assert.equal(hub.store.getTask(replayTargetId), undefined);
      hub.outbound.length = 0;
      const retried = await apiRequest(
        hub.origin,
        "POST",
        `/api/v1/tasks/${hub.store.rootTaskId}/messages`,
        {
          token: hub.userToken,
          opId: replayOpId,
          body: {
            targetTaskId: replayTargetId,
            body: "accepted before delete",
          },
        },
      );
      assert.equal(
        retried.status,
        202,
        "same-key retry after target deletion must replay 202 through local handler",
      );
      assert.equal(asObj(retried.body).messageId, origMessageId);
      assert.equal(asObj(retried.body).deliveryId, origDeliveryId);
      assert.equal(
        hub.outbound.length,
        0,
        "local replay after target deletion must make zero outbound calls",
      );

      const owner1Child = await apiRequest(
        owner1.origin,
        "POST",
        "/api/v1/tasks",
        {
          token: owner1.userToken,
          body: {
            parentId: r1Id,
            agentId: "mock",
            title: "Owner1 Adjacent",
          },
        },
      );
      const owner1ChildId = String(asObj(owner1Child.body).id);

      // 3. The source Task ID selects one owner. Results are the owner's
      // ordinary collaboration result and never fan out by target.
      const acceptedOpId = `op-remote-adjacent-${randomUUID()}`;
      const accepted = await apiRequest(
        hub.origin,
        "POST",
        `/api/v1/tasks/${r1Id}/messages`,
        {
          token: hub.userToken,
          opId: acceptedOpId,
          body: {
            targetTaskId: owner1ChildId,
            body: "owner-adjacent",
          },
        },
      );
      assert.equal(accepted.status, 202);
      const acceptedReplay = await apiRequest(
        hub.origin,
        "POST",
        `/api/v1/tasks/${r1Id}/messages`,
        {
          token: hub.userToken,
          opId: acceptedOpId,
          body: {
            targetTaskId: owner1ChildId,
            body: "owner-adjacent",
          },
        },
      );
      assert.equal(acceptedReplay.status, 202);
      assert.equal(
        asObj(acceptedReplay.body).messageId,
        asObj(accepted.body).messageId,
      );

      const notAdjacent = await apiRequest(
        hub.origin,
        "POST",
        `/api/v1/tasks/${r1Id}/messages`,
        {
          token: hub.userToken,
          body: {
            targetTaskId: owner1.store.rootTaskId,
            body: "not adjacent",
          },
        },
      );
      assert.equal(notAdjacent.status, 403);
      assert.equal(asObj(notAdjacent.body).code, "target_not_allowed");

      const targetMissingOnOwner = await apiRequest(
        hub.origin,
        "POST",
        `/api/v1/tasks/${r1Id}/messages`,
        {
          token: hub.userToken,
          body: { targetTaskId: r2Id, body: "other owner" },
        },
      );
      assert.equal(targetMissingOnOwner.status, 404);
      assert.equal(
        asObj(targetMissingOnOwner.body).error,
        "Target task not found",
      );
      assert.equal(asObj(targetMissingOnOwner.body).code, undefined);

      const localOwnerMissingTarget = await apiRequest(
        hub.origin,
        "POST",
        `/api/v1/tasks/${hub.store.rootTaskId}/messages`,
        {
          token: hub.userToken,
          body: { targetTaskId: r1Id, body: "target is remote" },
        },
      );
      assert.equal(localOwnerMissingTarget.status, 404);
      assert.equal(
        asObj(localOwnerMissingTarget.body).error,
        "Target task not found",
      );
      assert.equal(asObj(localOwnerMissingTarget.body).code, undefined);

      // 5. Scoped DELETE and scoped collaboration message aimed at a DISJOINT live
      //    branch must return 404 task_not_routed — NEVER fall through to local!
      const branchA = await apiRequest(hub.origin, "POST", "/api/v1/tasks", {
        token: hub.userToken,
        body: { agentId: "mock", title: "Disjoint Branch A" },
      });
      const branchB = await apiRequest(hub.origin, "POST", "/api/v1/tasks", {
        token: hub.userToken,
        body: { agentId: "mock", title: "Disjoint Branch B" },
      });
      const branchB2 = await apiRequest(hub.origin, "POST", "/api/v1/tasks", {
        token: hub.userToken,
        body: { agentId: "mock", title: "Disjoint Branch B2" },
      });
      const branchAId = String(asObj(branchA.body).id);
      const branchBId = String(asObj(branchB.body).id);
      const branchB2Id = String(asObj(branchB2.body).id);

      hub.outbound.length = 0;
      const opsBeforeScoped = hub.opsCount();
      const eventsBeforeScoped = hub.store.getEvents(branchBId).length;

      const scopedDeleteDisjoint = await apiRequest(
        hub.origin,
        "DELETE",
        `/api/v1/tasks/${branchBId}`,
        {
          token: hub.userToken,
          parentsScope: branchAId,
          opId: `op-scoped-del-disjoint-${randomUUID()}`,
        },
      );
      assert.equal(
        scopedDeleteDisjoint.status,
        404,
        "scoped DELETE on disjoint live branch must return 404 task_not_routed",
      );
      assert.equal(asObj(scopedDeleteDisjoint.body).code, "task_not_routed");
      assert.ok(
        hub.store.getTask(branchBId),
        "disjoint branch B must still be live (not deleted)",
      );

      const scopedMsgDisjoint = await apiRequest(
        hub.origin,
        "POST",
        `/api/v1/tasks/${branchBId}/messages`,
        {
          token: hub.userToken,
          parentsScope: branchAId,
          opId: `op-scoped-msg-disjoint-${randomUUID()}`,
          body: { targetTaskId: branchB2Id, body: "must not deliver" },
        },
      );
      assert.equal(
        scopedMsgDisjoint.status,
        404,
        "scoped collaboration message on disjoint live branches must return 404 task_not_routed",
      );
      assert.equal(asObj(scopedMsgDisjoint.body).code, "task_not_routed");
      assert.equal(hub.store.getEvents(branchBId).length, eventsBeforeScoped);
      assert.equal(hub.opsCount(), opsBeforeScoped);
      assert.equal(hub.outbound.length, 0);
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
      // Set up an empty-slot remote child R1 (as after takeover / unbound slot) so warm-up materializes it.
      const r1Id = `empty-slot-r1-${randomUUID()}`;
      owner.store.createExternalParentTask({
        id: r1Id,
        cwd: owner.dir,
        source: "host",
        agentId: "owner-agent",
        agentSessionId: emptyExecutionSlot(r1Id),
        externalParentId: hub.store.rootTaskId,
        remoteHost: hub.name,
        title: "Empty Slot R1",
        creationAnchor: {
          kind: "task_created",
          taskId: r1Id,
          taskTitle: "Empty Slot R1",
          agentId: "owner-agent",
          cwd: owner.dir,
          model: null,
          thinking: null,
        },
      });
      hub.store.recordRemoteChild(hub.store.rootTaskId, r1Id, "owner");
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

      // While warm-up is in flight, send the first PUT /config/model through hub,
      // and release newSession only after setConfig has explicitly entered ensureResumed.
      let setConfigWaitingOnResume!: () => void;
      const setConfigWaitingPromise = new Promise<void>((r) => {
        setConfigWaitingOnResume = r;
      });
      owner.setEnsureResumedHook((taskId) => {
        if (taskId === r1Id) {
          setConfigWaitingOnResume();
        }
      });
      const configWritesBefore = owner.counters.configWrites.length;
      const configPromise = apiRequest(
        hub.origin,
        "PUT",
        `/api/v1/tasks/${r1Id}/config/model`,
        { token: hub.userToken, body: { value: "owner-agent-alt-model" } },
      );

      await setConfigWaitingPromise;
      owner.setEnsureResumedHook(undefined);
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
      assert.equal(
        owner.counters.configWrites.length,
        configWritesBefore + 1,
        "first config write must record exactly one real bridge config write",
      );

      // Contrast guard: a REAL replacement (/clear) while setConfig awaits readInput
      // MUST still return HTTP 409 execution_replaced (not accept the new lease)!
      const leaseBefore = owner.tasks.authority.leaseFor(r1Id);
      assert.ok(leaseBefore);
      let configWritesAfterClear = 0;
      let enteredReadInput!: () => void;
      const enteredReadInputPromise = new Promise<void>((r) => {
        enteredReadInput = r;
      });
      owner.setSetConfigReadInputHook((taskId) => {
        if (taskId === r1Id) enteredReadInput();
      });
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
          await enteredReadInputPromise;
          owner.setSetConfigReadInputHook(undefined);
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
          configWritesAfterClear = owner.counters.configWrites.length;
          req.end('"value":"owner-agent-default-model"}');
        })();
      });
      assert.equal(
        await http409Promise,
        409,
        "real /clear replacement while setConfig is in flight must return 409",
      );
      assert.equal(
        owner.counters.configWrites.length,
        configWritesAfterClear,
        "rejected 409 config write must perform zero bridge config writes",
      );

      // Problem A regression guard: warm-up completes WHILE PUT /config is reading its body.
      // setConfig captured the in-flight resume promise before readInput() and must succeed with 200.
      const rWarmBodyId = `empty-slot-warm-body-${randomUUID()}`;
      owner.store.createExternalParentTask({
        id: rWarmBodyId,
        cwd: owner.dir,
        source: "host",
        agentId: "owner-agent",
        agentSessionId: emptyExecutionSlot(rWarmBodyId),
        externalParentId: hub.store.rootTaskId,
        remoteHost: hub.name,
        title: "Warm Completes During ReadInput",
        creationAnchor: {
          kind: "task_created",
          taskId: rWarmBodyId,
          taskTitle: "Warm Completes During ReadInput",
          agentId: "owner-agent",
          cwd: owner.dir,
          model: null,
          thinking: null,
        },
      });
      hub.store.recordRemoteChild(hub.store.rootTaskId, rWarmBodyId, "owner");

      let warmBodySessionStarted!: () => void;
      const warmBodySessionStartedPromise = new Promise<void>((r) => {
        warmBodySessionStarted = r;
      });
      let releaseWarmBodySession!: () => void;
      const warmBodySessionGate = new Promise<void>((r) => {
        releaseWarmBodySession = r;
      });
      owner.setNewSessionHook(async () => {
        warmBodySessionStarted();
        await warmBodySessionGate;
      });

      assert.equal(
        (
          await apiRequest(
            hub.origin,
            "GET",
            `/api/v1/tasks/${rWarmBodyId}?warm=1`,
            { token: hub.userToken },
          )
        ).status,
        200,
      );
      await warmBodySessionStartedPromise;
      const leaseBeforeWarmBody = owner.tasks.authority.leaseFor(rWarmBodyId);
      assert.ok(leaseBeforeWarmBody);

      let enteredReadInputA!: () => void;
      const enteredReadInputAPromise = new Promise<void>((r) => {
        enteredReadInputA = r;
      });
      owner.setSetConfigReadInputHook((taskId) => {
        if (taskId === rWarmBodyId) enteredReadInputA();
      });
      const writesBeforeWarmBody = owner.counters.configWrites.length;
      const warmBodyUrl = new URL(
        `/api/v1/tasks/${rWarmBodyId}/config/model`,
        owner.origin,
      );
      const warmBodyStatus = await new Promise<number>((resolve, reject) => {
        const req = httpRequest(
          warmBodyUrl,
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
        req.write("{");
        void (async () => {
          await enteredReadInputAPromise;
          owner.setSetConfigReadInputHook(undefined);
          // Finish warm-up completely while PUT /config is paused inside readInput().
          owner.setNewSessionHook(undefined);
          releaseWarmBodySession();
          await waitFor(
            () =>
              owner.tasks.getPendingResume(rWarmBodyId) === undefined &&
              !owner.tasks.authority.accepts(leaseBeforeWarmBody),
            { message: "warm-up did not finish while readInput was paused" },
          );
          req.end('"value":"owner-agent-alt-model"}');
        })();
      });
      assert.equal(
        warmBodyStatus,
        200,
        "setConfig must return 200 when in-flight warm-up completes during readInput",
      );
      assert.equal(
        owner.store.getTask(rWarmBodyId)?.model,
        "owner-agent-alt-model",
      );
      assert.equal(
        owner.counters.configWrites.length,
        writesBeforeWarmBody + 1,
      );

      // Problem B regression guard: a waiter arriving after liveTasks.add(id)
      // but before restoreTaskConfig finishes must wait for the pending resume.
      const rLiveWindowId = `empty-slot-live-window-${randomUUID()}`;
      owner.store.createExternalParentTask({
        id: rLiveWindowId,
        cwd: owner.dir,
        source: "host",
        agentId: "owner-agent",
        agentSessionId: emptyExecutionSlot(rLiveWindowId),
        externalParentId: hub.store.rootTaskId,
        remoteHost: hub.name,
        title: "Waiter During Config Recovery",
        creationAnchor: {
          kind: "task_created",
          taskId: rLiveWindowId,
          taskTitle: "Waiter During Config Recovery",
          agentId: "owner-agent",
          cwd: owner.dir,
          model: null,
          thinking: null,
        },
      });
      hub.store.recordRemoteChild(hub.store.rootTaskId, rLiveWindowId, "owner");
      // Store a non-default model so restoreTaskConfig calls bridge.setConfigOption
      // AFTER liveTasks.add(rLiveWindowId) has already run.
      owner.store.updateTaskConfig(
        rLiveWindowId,
        "model",
        "owner-agent-alt-model",
      );

      let restoreConfigStarted!: () => void;
      const restoreConfigStartedPromise = new Promise<void>((r) => {
        restoreConfigStarted = r;
      });
      let releaseRestoreConfig!: () => void;
      const restoreConfigGate = new Promise<void>((r) => {
        releaseRestoreConfig = r;
      });
      let waiterWroteBeforeRestoreFinished = false;
      let restoreFinished = false;
      owner.setSetConfigOptionHook(async (id) => {
        if (id === "model") {
          restoreConfigStarted();
          await restoreConfigGate;
          restoreFinished = true;
        } else if (id === "reasoning-effort" && !restoreFinished) {
          waiterWroteBeforeRestoreFinished = true;
        }
      });

      assert.equal(
        (
          await apiRequest(
            hub.origin,
            "GET",
            `/api/v1/tasks/${rLiveWindowId}?warm=1`,
            { token: hub.userToken },
          )
        ).status,
        200,
      );
      await restoreConfigStartedPromise;
      // At this exact barrier, liveTasks.has(rLiveWindowId) is already true,
      // while pendingResumes still holds the in-flight recovery promise.
      assert.ok(owner.tasks.getPendingResume(rLiveWindowId));

      let waiterEnteredResume!: () => void;
      const waiterEnteredResumePromise = new Promise<void>((r) => {
        waiterEnteredResume = r;
      });
      owner.setEnsureResumedHook((taskId) => {
        if (taskId === rLiveWindowId) waiterEnteredResume();
      });
      let waiterSettled = false;
      const waiterPromise = apiRequest(
        hub.origin,
        "PUT",
        `/api/v1/tasks/${rLiveWindowId}/config/reasoning-effort`,
        { token: hub.userToken, body: { value: "high" } },
      ).then((res) => {
        waiterSettled = true;
        return res;
      });

      await waiterEnteredResumePromise;
      owner.setEnsureResumedHook(undefined);
      // Give the event loop a couple of turns so an unblocked waiter would
      // reach bridge.setConfigOption("reasoning-effort") and settle immediately.
      await new Promise((r) => setTimeout(r, 30));
      assert.equal(
        waiterWroteBeforeRestoreFinished,
        false,
        "waiter must not write to bridge before in-flight config recovery finishes",
      );
      assert.equal(
        waiterSettled,
        false,
        "waiter arriving after liveTasks.add but before config recovery finishes must wait",
      );

      releaseRestoreConfig();
      const waiterRes = await waiterPromise;
      owner.setSetConfigOptionHook(undefined);
      assert.equal(waiterRes.status, 200);
      assert.equal(
        waiterWroteBeforeRestoreFinished,
        false,
        "bridge write must only happen after config recovery finished",
      );
      assert.equal(
        owner.store.getTask(rLiveWindowId)?.reasoning_effort,
        "high",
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
      const r1 = await apiRequest(
        hub.origin,
        "POST",
        `/api/v1/tasks/${hub.store.rootTaskId}/create?host=owner`,
        {
          token: hub.userToken,
          body: {
            agentId: "mock",
            title: "Listed Remote Child",
          },
        },
      );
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

      // Placeholder row matches RemoteChildTaskSummary DTO: { id, host, parentId, title, agentId, cwd }.
      assert.ok(Array.isArray(activeList.body));
      const activeItems = activeList.body as Array<Record<string, unknown>>;
      const remoteItem = activeItems.find((item) => item.id === r1Id);
      assert.deepEqual(remoteItem, {
        id: r1Id,
        host: "owner",
        parentId: hub.store.rootTaskId,
        title: "Listed Remote Child",
        agentId: "mock",
        cwd: owner.dir,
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

  it("never fans out stale cascade DELETE or MCP explicit status/cancel to an offline unrelated child branch [behavior proof][regression guard]", async () => {
    const offlineC = await createAddressingNode({ name: "stale-offline-c" });
    const ownerB = await createAddressingNode({ name: "stale-owner-b" });
    const hubA = await createAddressingNode({
      name: "stale-hub-a",
      peers: [{ alias: "owner", target: ownerB }],
    });
    try {
      await ownerB.wirePeers([{ alias: "c", target: offlineC }]);

      // Unrelated child edge on B pointing to C.
      const cChild = await apiRequest(
        ownerB.origin,
        "POST",
        `/api/v1/tasks/${ownerB.store.rootTaskId}/create?host=c`,
        {
          token: ownerB.userToken,
          body: {
            agentId: "mock",
            title: "Unrelated Child On C",
          },
        },
      );
      assert.equal(cChild.status, 201);

      // Local parent P1 on A with remote child R1 on B (for cascade delete),
      // and another remote child R2 under Root on A (for MCP status/cancel).
      const p1 = await apiRequest(hubA.origin, "POST", "/api/v1/tasks", {
        token: hubA.userToken,
        body: { agentId: "mock", title: "Hub Parent P1" },
      });
      const p1Id = String(asObj(p1.body).id);
      const r1 = await apiRequest(
        hubA.origin,
        "POST",
        `/api/v1/tasks/${p1Id}/create?host=owner`,
        {
          token: hubA.userToken,
          body: {
            agentId: "mock",
            title: "Stale Child R1",
          },
        },
      );
      const r1Id = String(asObj(r1.body).id);

      const r2 = await apiRequest(
        hubA.origin,
        "POST",
        `/api/v1/tasks/${hubA.store.rootTaskId}/create?host=owner`,
        {
          token: hubA.userToken,
          body: {
            agentId: "mock",
            title: "Stale Child R2",
          },
        },
      );
      const r2Id = String(asObj(r2.body).id);

      // B's user deletes R1 and R2 locally while A's watch is not consuming child_left
      // (AddressingNode does not run background watch workers, so A keeps the stale edges).
      assert.equal(
        (
          await apiRequest(ownerB.origin, "DELETE", `/api/v1/tasks/${r1Id}`, {
            token: ownerB.userToken,
          })
        ).status,
        200,
      );
      assert.equal(
        (
          await apiRequest(ownerB.origin, "DELETE", `/api/v1/tasks/${r2Id}`, {
            token: ownerB.userToken,
          })
        ).status,
        200,
      );

      // Take C offline and track any outbound calls from B.
      let callsFromBToC = 0;
      ownerB.setFetchInterceptor(async () => {
        callsFromBToC += 1;
        throw new TypeError("C is offline");
      });
      ownerB.outbound.length = 0;

      // 1. A deletes parent P1: cascade DELETE for stale R1 gets immediate local 404 at B,
      //    decoded by A as already deleted; A's parent delete succeeds with 200 and B makes 0 outbound calls!
      const cascadeDel = await apiRequest(
        hubA.origin,
        "DELETE",
        `/api/v1/tasks/${p1Id}`,
        { token: hubA.userToken },
      );
      assert.equal(
        cascadeDel.status,
        200,
        "stale cascade DELETE must succeed when owner already deleted R1 even if B has an offline child C",
      );
      assert.equal(hubA.store.getTask(p1Id), undefined);
      assert.equal(
        callsFromBToC,
        0,
        "stale cascade DELETE must never fan out from B to unrelated child C",
      );
      assert.equal(ownerB.outbound.length, 0);

      // 2. MCP explicit task_list (/status) and task_cancel (/cancel) for disappeared R2
      //    send X-WebAgent-Parents: <r2Id>, so B returns immediate 404 with 0 calls to C!
      const mcpList = await mcpToolCall(
        hubA,
        hubA.store.rootTaskId,
        "task_list",
        {},
      );
      assert.equal(mcpList.isError, false, mcpList.text);
      assert.equal(
        callsFromBToC,
        0,
        "MCP explicit /status for disappeared R2 must make zero calls to C",
      );
      assert.equal(ownerB.outbound.length, 0);

      const mcpCancel = await mcpToolCall(
        hubA,
        hubA.store.rootTaskId,
        "task_cancel",
        { target: r2Id, reason: "stop disappeared child" },
      );
      assert.equal(mcpCancel.isError, true);
      assert.equal(
        callsFromBToC,
        0,
        "MCP explicit /cancel for disappeared R2 must make zero calls to C",
      );
      assert.equal(ownerB.outbound.length, 0);
    } finally {
      await hubA.close();
      await ownerB.close();
      await offlineC.close();
    }
  });

  it("routes archive, unarchive, attachment prompts, and collaboration through the owner [behavior proof]", async () => {
    const owner = await createAddressingNode({ name: "def-owner" });
    const hub = await createAddressingNode({
      name: "def-hub",
      peers: [{ alias: "owner", target: owner }],
    });
    try {
      const localParent = await apiRequest(
        hub.origin,
        "POST",
        "/api/v1/tasks",
        {
          token: hub.userToken,
          body: { agentId: "mock", title: "Local Parent" },
        },
      );
      const localParentId = String(asObj(localParent.body).id);

      const r1 = await apiRequest(
        hub.origin,
        "POST",
        `/api/v1/tasks/${localParentId}/create?host=owner`,
        {
          token: hub.userToken,
          body: {
            agentId: "mock",
            title: "Deferred R1",
          },
        },
      );
      const r1Id = String(asObj(r1.body).id);

      const deepDesc = await apiRequest(owner.origin, "POST", "/api/v1/tasks", {
        token: owner.userToken,
        body: { parentId: r1Id, agentId: "mock", title: "Deep Descendant" },
      });
      const deepId = String(asObj(deepDesc.body).id);
      const ownerEventsBefore = owner.store.getEvents(deepId).length;
      const ownerPromptsBefore = owner.counters.prompts;
      const ownerPromptAcceptedBefore = owner.counters.promptAccepted;
      const validAttachmentBody = {
        text: "see attached",
        attachments: [
          {
            kind: "file",
            attachmentId: "att-1",
            displayName: "note.txt",
            mimeType: "text/plain",
          },
        ],
      };

      const directDeferredCases: Array<{
        label: string;
        method: string;
        path: string;
        body?: unknown;
      }> = [
        {
          label: "prompt with schema-valid attachments on direct remote child",
          method: "POST",
          path: `/api/v1/tasks/${r1Id}/prompt`,
          body: validAttachmentBody,
        },
      ];

      hub.outbound.length = 0;
      for (const c of directDeferredCases) {
        const res = await apiRequest(hub.origin, c.method, c.path, {
          token: hub.userToken,
          opId: `op-deferred-direct-${randomUUID()}`,
          body: c.body,
        });
        assert.equal(res.status, 202, `${c.label} must reach the owner`);
      }
      assert.equal(hub.outbound.length, 1);
      await waitFor(() => owner.counters.prompts === ownerPromptsBefore + 1, {
        message: "direct remote attachment prompt did not finish",
      });

      // The source Task selects its owner before archive, unarchive, or prompt
      // payload semantics run.
      for (const c of [
        {
          label: "archive deep descendant on hub",
          method: "POST",
          path: `/api/v1/tasks/${deepId}/archive`,
          status: 200,
        },
        {
          label: "unarchive deep descendant on hub",
          method: "POST",
          path: `/api/v1/tasks/${deepId}/unarchive`,
          status: 200,
        },
        {
          label:
            "prompt with schema-valid attachments on deep descendant on hub",
          method: "POST",
          path: `/api/v1/tasks/${deepId}/prompt`,
          body: validAttachmentBody,
          status: 202,
        },
      ]) {
        const res = await apiRequest(hub.origin, c.method, c.path, {
          token: hub.userToken,
          opId: `op-deferred-deep-${randomUUID()}`,
          body: c.body,
        });
        assert.equal(
          res.status,
          c.status,
          `${c.label} must reach owner: ${res.rawText}`,
        );
      }
      await waitFor(() => owner.counters.prompts === ownerPromptsBefore + 2, {
        message: "deep remote attachment prompt did not finish",
      });

      // Scoped local execution on the owner follows the ordinary prompt path.
      for (const c of [
        {
          label: "scoped prompt with attachments on owner",
          method: "POST",
          path: `/api/v1/tasks/${deepId}/prompt`,
          body: validAttachmentBody,
          status: 202,
        },
      ]) {
        const res = await apiRequest(owner.origin, c.method, c.path, {
          token: owner.userToken,
          parentsScope: r1Id,
          opId: `op-deferred-scoped-${randomUUID()}`,
          body: c.body,
        });
        assert.equal(res.status, c.status, `${c.label} must execute locally`);
      }
      await waitFor(() => owner.counters.prompts === ownerPromptsBefore + 3, {
        message: "scoped owner attachment prompt did not finish",
      });

      // Collaboration checks the target only after the source selects an owner.
      hub.outbound.length = 0;
      for (const c of [
        {
          label: "messages local -> direct remote",
          method: "POST",
          path: `/api/v1/tasks/${localParentId}/messages`,
          body: { targetTaskId: r1Id, body: "hi remote" },
          status: 404,
        },
        {
          label: "messages direct remote -> local",
          method: "POST",
          path: `/api/v1/tasks/${r1Id}/messages`,
          body: { targetTaskId: localParentId, body: "hi local" },
          status: 404,
        },
        {
          label: "messages deep remote -> direct remote",
          method: "POST",
          path: `/api/v1/tasks/${deepId}/messages`,
          body: { targetTaskId: r1Id, body: "hi sibling" },
          status: 202,
        },
      ]) {
        const res = await apiRequest(hub.origin, c.method, c.path, {
          token: hub.userToken,
          opId: `op-deferred-msg-${randomUUID()}`,
          body: c.body,
        });
        assert.equal(res.status, c.status, c.label);
      }
      for (const c of [
        {
          label: "messages local -> deep descendant",
          method: "POST",
          path: `/api/v1/tasks/${localParentId}/messages`,
          body: { targetTaskId: deepId, body: "hi deep" },
        },
        {
          label: "messages deep descendant -> local",
          method: "POST",
          path: `/api/v1/tasks/${deepId}/messages`,
          body: { targetTaskId: localParentId, body: "hi local from deep" },
        },
      ]) {
        const res = await apiRequest(hub.origin, c.method, c.path, {
          token: hub.userToken,
          opId: `op-deferred-msg-deep-${randomUUID()}`,
          body: c.body,
        });
        assert.equal(res.status, 404, `${c.label} must return 404`);
        assert.equal(
          asObj(res.body).code,
          undefined,
          `${c.label} must fall through to local handler 404 without fan-out`,
        );
      }
      assert.equal(owner.store.getTask(deepId)?.parent_id, r1Id);
      assert.ok(owner.store.getEvents(deepId).length > ownerEventsBefore);
      assert.equal(owner.counters.prompts, ownerPromptsBefore + 4);
      assert.equal(
        owner.counters.promptAccepted,
        ownerPromptAcceptedBefore + 3,
      );

      // Local control case on owner: the exact same schema-valid attachment payload
      // succeeds with 202 and records real prompt/event writes, proving the 409 above
      // intercepted a genuinely valid business operation.
      const localCheck = await apiRequest(
        owner.origin,
        "POST",
        `/api/v1/tasks/${deepId}/prompt`,
        { token: owner.userToken, body: validAttachmentBody },
      );
      assert.equal(
        localCheck.status,
        202,
        "local control with the exact same valid attachment payload must succeed with 202",
      );
      await waitFor(() => owner.counters.prompts === ownerPromptsBefore + 5, {
        message: "local control attachment prompt did not execute",
      });
      await waitFor(() => owner.tasks.getGateBusyKind(deepId) === null, {
        message: "local control task did not return idle",
      });
      assert.equal(
        owner.counters.promptAccepted,
        ownerPromptAcceptedBefore + 4,
      );
      assert.ok(
        owner.store.getEvents(deepId).length > ownerEventsBefore,
        "local control attachment prompt must write real task events",
      );

      const archiveRemote = await apiRequest(
        hub.origin,
        "POST",
        `/api/v1/tasks/${r1Id}/archive`,
        { token: hub.userToken },
      );
      assert.equal(archiveRemote.status, 200);
      assert.equal(asObj(archiveRemote.body).parentId, localParentId);
      assert.equal(owner.store.getExternalParentLink(r1Id), undefined);

      const unarchiveOwner = await apiRequest(
        owner.origin,
        "POST",
        `/api/v1/tasks/${r1Id}/unarchive`,
        { token: owner.userToken },
      );
      assert.equal(unarchiveOwner.status, 200);
      assert.deepEqual(asObj(unarchiveOwner.body).originalParentRemote, {
        remoteHost: "def-hub",
        remoteTaskId: localParentId,
      });
      assert.equal(asObj(unarchiveOwner.body).parentId, owner.store.rootTaskId);
    } finally {
      await hub.close();
      await owner.close();
    }
  });
});
