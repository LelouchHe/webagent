import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import net from "node:net";
import { describe, it } from "node:test";
import {
  apiRequest,
  createAddressingNode,
  mcpToolCall,
  type AddressingNode,
} from "./remote-addressing-helpers.ts";
import { waitFor } from "./fixtures.ts";

function asObj(value: unknown): Record<string, unknown> {
  assert.equal(typeof value, "object");
  assert.ok(value !== null && !Array.isArray(value));
  return value as Record<string, unknown>;
}

function inputUrl(input: string | URL | Request): string {
  return typeof input === "string"
    ? input
    : input instanceof URL
      ? input.href
      : input.url;
}

async function runD3CommandSuite(opts: {
  entryOrigin: string;
  entryToken: string;
  taskId: string;
  executor: AddressingNode;
}): Promise<void> {
  const { entryOrigin, entryToken, taskId, executor } = opts;

  // 1. detail (success)
  const detail = await apiRequest(
    entryOrigin,
    "GET",
    `/api/v1/tasks/${taskId}`,
    { token: entryToken },
  );
  assert.equal(detail.status, 200);
  assert.equal(asObj(detail.body).id, taskId);

  // 2. snapshot (success)
  const snapshot = await apiRequest(
    entryOrigin,
    "GET",
    `/api/v1/tasks/${taskId}/snapshot`,
    { token: entryToken },
  );
  assert.equal(snapshot.status, 200);
  assert.equal(asObj(snapshot.body).version, 1);
  assert.equal(asObj(asObj(snapshot.body).task).id, taskId);

  // 3. status (success)
  const statusRes = await apiRequest(
    entryOrigin,
    "GET",
    `/api/v1/tasks/${taskId}/status`,
    { token: entryToken },
  );
  assert.equal(statusRes.status, 200);
  assert.equal(asObj(statusRes.body).executionState, "idle");

  // 4. events with query params preserved (after & limit)
  executor.store.saveEvent(
    taskId,
    "message",
    { role: "user", text: "e1" },
    { from_ref: "user" },
  );
  executor.store.saveEvent(
    taskId,
    "message",
    { role: "user", text: "e2" },
    { from_ref: "user" },
  );
  executor.store.saveEvent(
    taskId,
    "message",
    { role: "user", text: "e3" },
    { from_ref: "user" },
  );
  const allEvents = executor.store.getEvents(taskId);
  const firstSeq = allEvents[0]?.seq ?? 0;
  const secondSeq = allEvents[1]?.seq ?? 0;
  const eventsRes = await apiRequest(
    entryOrigin,
    "GET",
    `/api/v1/tasks/${taskId}/events?after=${firstSeq}&limit=1`,
    { token: entryToken },
  );
  assert.equal(eventsRes.status, 200);
  const eventsBody = asObj(eventsRes.body);
  const returnedEvents = eventsBody.events as Array<{ pos: number }>;
  assert.equal(returnedEvents.length, 1);
  assert.equal(returnedEvents[0]?.pos, secondSeq);

  // 5. title (success + empty failure shape)
  const titleOk = await apiRequest(
    entryOrigin,
    "PUT",
    `/api/v1/tasks/${taskId}/title`,
    { token: entryToken, body: { value: "Renamed D3 Task" } },
  );
  assert.equal(titleOk.status, 200);
  assert.equal(asObj(titleOk.body).title, "Renamed D3 Task");

  const titleBad = await apiRequest(
    entryOrigin,
    "PUT",
    `/api/v1/tasks/${taskId}/title`,
    { token: entryToken, body: { value: "   " } },
  );
  assert.equal(titleBad.status, 400);

  // 6. prompt without attachments (202 accepted, callback count = 1, + empty failure)
  const promptsBefore = executor.counters.prompts;
  const promptOk = await apiRequest(
    entryOrigin,
    "POST",
    `/api/v1/tasks/${taskId}/prompt`,
    { token: entryToken, body: { text: "hello d3" } },
  );
  assert.equal(promptOk.status, 202);
  await waitFor(() => executor.counters.prompts === promptsBefore + 1, {
    message: "prompt callback did not fire once",
  });
  await waitFor(() => executor.tasks.getGateBusyKind(taskId) === null, {
    message: "task did not return idle after prompt",
  });
  assert.equal(executor.counters.prompts, promptsBefore + 1);

  const promptBad = await apiRequest(
    entryOrigin,
    "POST",
    `/api/v1/tasks/${taskId}/prompt`,
    { token: entryToken, body: { text: "" } },
  );
  assert.equal(promptBad.status, 400);

  // 7. config (success + invalid config id/value failure shape)
  const configOk = await apiRequest(
    entryOrigin,
    "PUT",
    `/api/v1/tasks/${taskId}/config/model`,
    {
      token: entryToken,
      body: {
        value: `${executor.store.getBindingAgent(taskId) ?? "mock"}-alt-model`,
      },
    },
  );
  assert.equal(configOk.status, 200);
  assert.ok(Array.isArray(asObj(configOk.body).configOptions));

  const configBad = await apiRequest(
    entryOrigin,
    "PUT",
    `/api/v1/tasks/${taskId}/config/model`,
    { token: entryToken, body: {} },
  );
  assert.equal(configBad.status, 400);

  // 8. permissions list + respond (success + already-handled 404 failure shape)
  const exec = await executor.tasks.resolveTaskExecution(taskId);
  const lease = executor.tasks.authority.leaseFor(taskId);
  assert.ok(lease);
  const permReqId = `perm-${randomUUID().slice(0, 8)}`;
  executor.tasks.pendingPermissions.set(permReqId, {
    requestId: permReqId,
    taskId,
    title: "Run echo",
    options: [{ optionId: "allow", label: "Allow", kind: "allow_once" }],
    execution: { agentId: exec.agentId, lease },
  });
  const permList = await apiRequest(
    entryOrigin,
    "GET",
    `/api/v1/tasks/${taskId}/permissions`,
    { token: entryToken },
  );
  assert.equal(permList.status, 200);
  assert.ok(
    (permList.body as Array<{ requestId: string }>).some(
      (p) => p.requestId === permReqId,
    ),
  );

  const permRespond = await apiRequest(
    entryOrigin,
    "POST",
    `/api/v1/tasks/${taskId}/permissions/${permReqId}`,
    { token: entryToken, body: { optionId: "allow" } },
  );
  assert.equal(permRespond.status, 200);
  assert.equal(asObj(permRespond.body).ok, true);

  const permRepeat = await apiRequest(
    entryOrigin,
    "POST",
    `/api/v1/tasks/${taskId}/permissions/${permReqId}`,
    { token: entryToken, body: { optionId: "allow" } },
  );
  assert.equal(permRepeat.status, 404);

  // 9. user cancel (idle -> 200)
  const cancelRes = await apiRequest(
    entryOrigin,
    "POST",
    `/api/v1/tasks/${taskId}/cancel`,
    { token: entryToken },
  );
  assert.equal(cancelRes.status, 200);
  assert.equal(asObj(cancelRes.body).status, "idle");

  // 10. bash & bash/cancel (success + empty command 400 failure)
  const bashEventsBefore = executor.store
    .getEvents(taskId)
    .filter((e) => e.type === "bash_result").length;
  const bashOk = await apiRequest(
    entryOrigin,
    "POST",
    `/api/v1/tasks/${taskId}/bash`,
    { token: entryToken, body: { command: "echo hi" } },
  );
  assert.equal(bashOk.status, 202);
  await waitFor(
    () =>
      executor.store.getEvents(taskId).filter((e) => e.type === "bash_result")
        .length > bashEventsBefore &&
      executor.tasks.getBusyKind(taskId) === null,
    { message: "bash did not finish" },
  );

  const bashBad = await apiRequest(
    entryOrigin,
    "POST",
    `/api/v1/tasks/${taskId}/bash`,
    { token: entryToken, body: { command: "" } },
  );
  assert.equal(bashBad.status, 400);

  const bashCancel = await apiRequest(
    entryOrigin,
    "POST",
    `/api/v1/tasks/${taskId}/bash/cancel`,
    { token: entryToken },
  );
  assert.equal(bashCancel.status, 200);

  // 11. compact (202 accepted, callback count = 1)
  const compactsBefore = executor.counters.compacts;
  const compactOk = await apiRequest(
    entryOrigin,
    "POST",
    `/api/v1/tasks/${taskId}/compact`,
    { token: entryToken, body: { prompt: "preserve key facts" } },
  );
  assert.equal(compactOk.status, 202);
  await waitFor(() => executor.counters.compacts === compactsBefore + 1, {
    message: "compact callback did not fire once",
  });
  await waitFor(() => executor.tasks.getGateBusyKind(taskId) === null, {
    message: "task did not return idle after compact",
  });
  assert.equal(executor.counters.compacts, compactsBefore + 1);

  // 12. clear (success)
  const clearOk = await apiRequest(
    entryOrigin,
    "POST",
    `/api/v1/tasks/${taskId}/clear`,
    { token: entryToken, body: {} },
  );
  assert.equal(clearOk.status, 200);
  assert.equal(asObj(clearOk.body).id, taskId);
}

describe("PR ② addressing, routing, loops, D3 commands, scope, deferred, ops seam, disconnects, and list", () => {
  it("addresses R1 and owner descendants immediately after REST/MCP create and across hub restart, while unrelated owner tasks stay 404 [behavior proof]", async () => {
    const owner = await createAddressingNode({
      name: "owner",
      agentIds: ["owner-agent"],
    });
    const hub = await createAddressingNode({
      name: "hub",
      agentIds: ["hub-agent"],
      peers: [{ alias: "owner", target: owner }],
    });
    try {
      // Unrelated active and archived tasks on owner (under owner's own root).
      const unrelatedActive = await apiRequest(
        owner.origin,
        "POST",
        "/api/v1/tasks",
        {
          token: owner.userToken,
          body: { agentId: "owner-agent", title: "Owner Unrelated Active" },
        },
      );
      assert.equal(unrelatedActive.status, 201);
      const unrelatedActiveId = String(asObj(unrelatedActive.body).id);

      const unrelatedArchived = await apiRequest(
        owner.origin,
        "POST",
        "/api/v1/tasks",
        {
          token: owner.userToken,
          body: { agentId: "owner-agent", title: "Owner Unrelated Archived" },
        },
      );
      assert.equal(unrelatedArchived.status, 201);
      const unrelatedArchivedId = String(asObj(unrelatedArchived.body).id);
      owner.store.archiveTask(unrelatedArchivedId);

      // Create R1 via REST (host: "owner") -> immediately readable by id on hub.
      const restR1 = await apiRequest(hub.origin, "POST", "/api/v1/tasks", {
        token: hub.userToken,
        body: {
          parentId: hub.store.rootTaskId,
          host: "owner",
          agentId: "owner-agent",
          title: "REST R1",
        },
      });
      assert.equal(restR1.status, 201);
      const restR1Id = String(asObj(restR1.body).id);

      const readRestR1 = await apiRequest(
        hub.origin,
        "GET",
        `/api/v1/tasks/${restR1Id}`,
        { token: hub.userToken },
      );
      assert.equal(readRestR1.status, 200);
      assert.equal(asObj(readRestR1.body).title, "REST R1");

      // Create R2 via MCP task_create (host: "owner") -> immediately readable by id on hub.
      const mcpRes = await mcpToolCall(
        hub,
        hub.store.rootTaskId,
        "task_create",
        {
          title: "MCP R2",
          agent: "owner-agent",
          host: "owner",
        },
      );
      assert.equal(mcpRes.isError, false, mcpRes.text);
      const mcpR2Id = String(asObj(mcpRes.json).taskId);
      const readMcpR2 = await apiRequest(
        hub.origin,
        "GET",
        `/api/v1/tasks/${mcpR2Id}`,
        { token: hub.userToken },
      );
      assert.equal(readMcpR2.status, 200);
      assert.equal(asObj(readMcpR2.body).title, "MCP R2");

      // Create a new descendant directly on owner under R1 -> immediately readable & writable from hub.
      const descendant = await apiRequest(
        owner.origin,
        "POST",
        "/api/v1/tasks",
        {
          token: owner.userToken,
          body: {
            parentId: restR1Id,
            agentId: "owner-agent",
            title: "Owner Descendant",
          },
        },
      );
      assert.equal(descendant.status, 201);
      const descId = String(asObj(descendant.body).id);

      const readDesc = await apiRequest(
        hub.origin,
        "GET",
        `/api/v1/tasks/${descId}`,
        { token: hub.userToken },
      );
      assert.equal(readDesc.status, 200);
      assert.equal(asObj(readDesc.body).title, "Owner Descendant");

      const renameDesc = await apiRequest(
        hub.origin,
        "PUT",
        `/api/v1/tasks/${descId}/title`,
        { token: hub.userToken, body: { value: "Descendant Renamed" } },
      );
      assert.equal(renameDesc.status, 200);
      assert.equal(owner.store.getTask(descId)?.title, "Descendant Renamed");

      // Unrelated active and archived owner tasks must not be addressable from hub.
      for (const unrelatedId of [unrelatedActiveId, unrelatedArchivedId]) {
        const res = await apiRequest(
          hub.origin,
          "GET",
          `/api/v1/tasks/${unrelatedId}`,
          { token: hub.userToken },
        );
        assert.equal(res.status, 404);
        assert.equal(asObj(res.body).code, "task_not_routed");
      }

      // Restart hub (reopen same SQLite DB) -> R1 and owner descendants still addressable.
      await hub.restart([{ alias: "owner", target: owner }]);
      const afterRestartR1 = await apiRequest(
        hub.origin,
        "GET",
        `/api/v1/tasks/${restR1Id}/status`,
        { token: hub.userToken },
      );
      assert.equal(afterRestartR1.status, 200);
      assert.equal(asObj(afterRestartR1.body).title, "REST R1");

      const afterRestartDesc = await apiRequest(
        hub.origin,
        "PUT",
        `/api/v1/tasks/${descId}/title`,
        { token: hub.userToken, body: { value: "Renamed After Restart" } },
      );
      assert.equal(afterRestartDesc.status, 200);
      assert.equal(owner.store.getTask(descId)?.title, "Renamed After Restart");
    } finally {
      await hub.close();
      await owner.close();
    }
  });

  it("fans out across multiple owners with scoped misses, survives single-branch 401/502/unreachable faults, and maps gateway vs business errors [behavior proof]", async () => {
    const owner1 = await createAddressingNode({
      name: "owner1",
      agentIds: ["a1"],
    });
    const owner2 = await createAddressingNode({
      name: "owner2",
      agentIds: ["a2"],
    });
    const hub = await createAddressingNode({
      name: "hub",
      agentIds: ["hub-agent"],
      forwardTimeoutMs: 120,
      peers: [
        { alias: "owner1", target: owner1 },
        { alias: "owner2", target: owner2 },
      ],
    });
    try {
      const r1Res = await apiRequest(hub.origin, "POST", "/api/v1/tasks", {
        token: hub.userToken,
        body: {
          parentId: hub.store.rootTaskId,
          host: "owner1",
          agentId: "a1",
          title: "R1 on owner1",
        },
      });
      const r2Res = await apiRequest(hub.origin, "POST", "/api/v1/tasks", {
        token: hub.userToken,
        body: {
          parentId: hub.store.rootTaskId,
          host: "owner2",
          agentId: "a2",
          title: "R2 on owner2",
        },
      });
      const r1Id = String(asObj(r1Res.body).id);
      const r2Id = String(asObj(r2Res.body).id);

      // Follow actual store.listRemoteChildren() order so missOwner is always visited first
      // and hitOwner is always visited second.
      const edgeOrder = hub.store.listRemoteChildren();
      const firstIsOwner1 = edgeOrder[0]?.remote_host === "owner1";
      const missOwner = firstIsOwner1 ? owner1 : owner2;
      const missHost = firstIsOwner1 ? "owner1" : "owner2";
      const missEdgeId = firstIsOwner1 ? r1Id : r2Id;
      const hitOwner = firstIsOwner1 ? owner2 : owner1;
      const hitAgent = firstIsOwner1 ? "a2" : "a1";
      const hitEdgeId = firstIsOwner1 ? r2Id : r1Id;

      const d2Res = await apiRequest(hitOwner.origin, "POST", "/api/v1/tasks", {
        token: hitOwner.userToken,
        body: {
          parentId: hitEdgeId,
          agentId: hitAgent,
          title: "Descendant on second owner",
        },
      });
      const d2Id = String(asObj(d2Res.body).id);

      // Clean fan-out: first-visited owner gets exactly 1 scoped request and replies 404 task_not_routed; zero ops/writes on it.
      hub.outbound.length = 0;
      const writeD2 = await apiRequest(
        hub.origin,
        "PUT",
        `/api/v1/tasks/${d2Id}/title`,
        {
          token: hub.userToken,
          opId: "op-fanout-1",
          body: { value: "Updated on second owner" },
        },
      );
      assert.equal(writeD2.status, 200);
      assert.equal(
        hitOwner.store.getTask(d2Id)?.title,
        "Updated on second owner",
      );
      const toMissOwner = hub.outbound.filter((r) => r.toHost === missHost);
      assert.equal(toMissOwner.length, 1);
      assert.equal(toMissOwner[0]?.parentsScope, missEdgeId);
      assert.equal(missOwner.opsCount(), 0);
      assert.equal(hub.opsCount(), 0);
      assert.equal(hitOwner.opsCount(), 1);

      // Fault tolerance: missOwner returns 401, 502 host_error, or network unreachable while hitOwner still hits.
      for (const fault of ["401", "502", "network"] as const) {
        hub.setFetchInterceptor(async (input, init, next) => {
          const url = inputUrl(input);
          if (url.startsWith(missOwner.origin)) {
            if (fault === "401") {
              return Response.json({ error: "Unauthorized" }, { status: 401 });
            }
            if (fault === "502") {
              return Response.json(
                { error: "Downstream error", code: "host_error" },
                { status: 502 },
              );
            }
            throw new TypeError("fetch failed: ECONNREFUSED");
          }
          return next(input, init);
        });
        const res = await apiRequest(
          hub.origin,
          "GET",
          `/api/v1/tasks/${d2Id}/status`,
          { token: hub.userToken },
        );
        assert.equal(
          res.status,
          200,
          `second owner hit must succeed despite first owner ${fault}`,
        );
      }

      // No healthy hit -> gateway errors (unreachable -> 502 host_error; 401 -> 502 upstream_unauthorized; timeout -> 504 host_error).
      hub.setFetchInterceptor(async (input, init, next) => {
        const url = inputUrl(input);
        if (url.startsWith(owner1.origin)) {
          throw new TypeError("fetch failed");
        }
        return next(input, init);
      });
      const localStillOk = await apiRequest(
        hub.origin,
        "GET",
        `/api/v1/tasks/${hub.store.rootTaskId}`,
        { token: hub.userToken },
      );
      assert.equal(localStillOk.status, 200);
      const unreachableMiss = await apiRequest(
        hub.origin,
        "GET",
        "/api/v1/tasks/nowhere-id/status",
        { token: hub.userToken },
      );
      assert.equal(unreachableMiss.status, 502);
      assert.equal(asObj(unreachableMiss.body).code, "host_error");

      hub.setFetchInterceptor(async (input, init, next) => {
        const url = inputUrl(input);
        if (url.startsWith(owner1.origin)) {
          return Response.json({ error: "Unauthorized" }, { status: 401 });
        }
        return next(input, init);
      });
      const unauthorizedMiss = await apiRequest(
        hub.origin,
        "GET",
        "/api/v1/tasks/nowhere-id/status",
        { token: hub.userToken },
      );
      assert.equal(unauthorizedMiss.status, 502);
      assert.equal(asObj(unauthorizedMiss.body).code, "upstream_unauthorized");

      hub.setFetchInterceptor(async (input, init, next) => {
        const url = inputUrl(input);
        if (url.startsWith(owner1.origin)) {
          return new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener("abort", () => {
              const err = new Error("Aborted");
              err.name = "AbortError";
              reject(err);
            });
          });
        }
        return next(input, init);
      });
      const timeoutMiss = await apiRequest(
        hub.origin,
        "GET",
        `/api/v1/tasks/${r1Id}/status`,
        { token: hub.userToken },
      );
      assert.equal(timeoutMiss.status, 504);
      assert.equal(asObj(timeoutMiss.body).code, "host_error");

      // Business 503 on owner1 passes through unchanged.
      hub.setFetchInterceptor(undefined);
      owner1.setExecutionAvailable(false);
      const biz503 = await apiRequest(
        hub.origin,
        "POST",
        `/api/v1/tasks/${r1Id}/prompt`,
        { token: hub.userToken, body: { text: "hello" } },
      );
      assert.equal(biz503.status, 503);
      assert.notEqual(asObj(biz503.body).code, "host_error");
      owner1.setExecutionAvailable(true);
    } finally {
      await hub.close();
      await owner1.close();
      await owner2.close();
    }
  });

  it("terminates A/B mutual loop in exact fixed hops with replaced X-WebAgent-Parents [behavior proof][regression guard]", async () => {
    const nodeA = await createAddressingNode({
      name: "node-a",
      forwardTimeoutMs: 500,
    });
    const nodeB = await createAddressingNode({
      name: "node-b",
      forwardTimeoutMs: 500,
    });
    await nodeA.wirePeers([{ alias: "b", target: nodeB }]);
    await nodeB.wirePeers([{ alias: "a", target: nodeA }]);
    try {
      // B has T -> X @ A; A has X -> Y @ B.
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

      const yRes = await apiRequest(nodeA.origin, "POST", "/api/v1/tasks", {
        token: nodeA.userToken,
        body: {
          parentId: xId,
          host: "b",
          agentId: "mock",
          title: "Y on B",
        },
      });
      assert.equal(yRes.status, 201);
      const yId = String(asObj(yRes.body).id);

      nodeA.outbound.length = 0;
      nodeB.outbound.length = 0;

      const res = await apiRequest(
        nodeB.origin,
        "GET",
        "/api/v1/tasks/nonexistent-z/status",
        { token: nodeB.userToken },
      );
      assert.equal(res.status, 404);
      assert.equal(asObj(res.body).code, "task_not_routed");

      // Exact hop path: B -> A (scope X), A -> B (scope Y), then B stops (0 edges in Y's subtree).
      assert.equal(nodeB.outbound.length, 1);
      assert.equal(nodeB.outbound[0]?.toHost, "a");
      assert.equal(nodeB.outbound[0]?.parentsScope, xId);
      assert.equal(
        nodeB.outbound[0]?.path,
        "/api/v1/tasks/nonexistent-z/status",
      );

      assert.equal(nodeA.outbound.length, 1);
      assert.equal(nodeA.outbound[0]?.toHost, "b");
      assert.equal(nodeA.outbound[0]?.parentsScope, yId);
      assert.equal(
        nodeA.outbound[0]?.path,
        "/api/v1/tasks/nonexistent-z/status",
      );
    } finally {
      await nodeA.close();
      await nodeB.close();
    }
  });

  it("terminates a three-machine ring (A -> B -> C -> A) and hits tasks around the ring [behavior proof]", async () => {
    const nodeA = await createAddressingNode({ name: "ring-a" });
    const nodeB = await createAddressingNode({ name: "ring-b" });
    const nodeC = await createAddressingNode({ name: "ring-c" });
    await nodeA.wirePeers([{ alias: "b", target: nodeB }]);
    await nodeB.wirePeers([{ alias: "c", target: nodeC }]);
    await nodeC.wirePeers([{ alias: "a", target: nodeA }]);
    try {
      const rb = await apiRequest(nodeA.origin, "POST", "/api/v1/tasks", {
        token: nodeA.userToken,
        body: {
          parentId: nodeA.store.rootTaskId,
          host: "b",
          agentId: "mock",
          title: "R_B",
        },
      });
      const rbId = String(asObj(rb.body).id);

      const rc = await apiRequest(nodeB.origin, "POST", "/api/v1/tasks", {
        token: nodeB.userToken,
        body: { parentId: rbId, host: "c", agentId: "mock", title: "R_C" },
      });
      const rcId = String(asObj(rc.body).id);

      const ra = await apiRequest(nodeC.origin, "POST", "/api/v1/tasks", {
        token: nodeC.userToken,
        body: { parentId: rcId, host: "a", agentId: "mock", title: "R_A" },
      });
      const raId = String(asObj(ra.body).id);

      const cDesc = await apiRequest(nodeC.origin, "POST", "/api/v1/tasks", {
        token: nodeC.userToken,
        body: { parentId: rcId, agentId: "mock", title: "C_Desc" },
      });
      const cDescId = String(asObj(cDesc.body).id);

      nodeA.outbound.length = 0;
      nodeB.outbound.length = 0;
      nodeC.outbound.length = 0;

      const miss = await apiRequest(
        nodeA.origin,
        "GET",
        "/api/v1/tasks/ring-missing/status",
        { token: nodeA.userToken },
      );
      assert.equal(miss.status, 404);
      assert.equal(asObj(miss.body).code, "task_not_routed");
      assert.equal(nodeA.outbound.length, 1);
      assert.equal(nodeA.outbound[0]?.parentsScope, rbId);
      assert.equal(nodeB.outbound.length, 1);
      assert.equal(nodeB.outbound[0]?.parentsScope, rcId);
      assert.equal(nodeC.outbound.length, 1);
      assert.equal(nodeC.outbound[0]?.parentsScope, raId);

      // Every task around the ring is addressable from A.
      for (const [id, title] of [
        [rbId, "R_B"],
        [rcId, "R_C"],
        [raId, "R_A"],
        [cDescId, "C_Desc"],
      ] as const) {
        const hit = await apiRequest(
          nodeA.origin,
          "GET",
          `/api/v1/tasks/${id}`,
          { token: nodeA.userToken },
        );
        assert.equal(hit.status, 200);
        assert.equal(asObj(hit.body).title, title);
      }
    } finally {
      await nodeA.close();
      await nodeB.close();
      await nodeC.close();
    }
  });

  it("reads and writes tasks across a chain (hub -> owner -> owner2) by id [behavior proof]", async () => {
    const owner2 = await createAddressingNode({ name: "chain-owner2" });
    const owner = await createAddressingNode({
      name: "chain-owner",
      peers: [{ alias: "owner2", target: owner2 }],
    });
    const hub = await createAddressingNode({
      name: "chain-hub",
      peers: [{ alias: "owner", target: owner }],
    });
    try {
      const r1 = await apiRequest(hub.origin, "POST", "/api/v1/tasks", {
        token: hub.userToken,
        body: {
          parentId: hub.store.rootTaskId,
          host: "owner",
          agentId: "mock",
          title: "Chain R1",
        },
      });
      const r1Id = String(asObj(r1.body).id);

      const r2 = await apiRequest(owner.origin, "POST", "/api/v1/tasks", {
        token: owner.userToken,
        body: {
          parentId: r1Id,
          host: "owner2",
          agentId: "mock",
          title: "Chain R2",
        },
      });
      const r2Id = String(asObj(r2.body).id);

      const d3 = await apiRequest(owner2.origin, "POST", "/api/v1/tasks", {
        token: owner2.userToken,
        body: { parentId: r2Id, agentId: "mock", title: "Chain D3" },
      });
      const d3Id = String(asObj(d3.body).id);

      hub.outbound.length = 0;
      owner.outbound.length = 0;

      const rename = await apiRequest(
        hub.origin,
        "PUT",
        `/api/v1/tasks/${d3Id}/title`,
        { token: hub.userToken, body: { value: "Chain D3 Renamed" } },
      );
      assert.equal(rename.status, 200);
      assert.equal(owner2.store.getTask(d3Id)?.title, "Chain D3 Renamed");
      assert.equal(hub.outbound[0]?.parentsScope, r1Id);
      assert.equal(owner.outbound[0]?.parentsScope, r2Id);
    } finally {
      await hub.close();
      await owner.close();
      await owner2.close();
    }
  });

  it("executes every D3 single-task command with identical success/failure shapes on local and remote tasks [behavior proof]", async () => {
    const owner = await createAddressingNode({
      name: "d3-owner",
      agentIds: ["owner-agent"],
    });
    const hub = await createAddressingNode({
      name: "d3-hub",
      agentIds: ["hub-agent"],
      peers: [{ alias: "owner", target: owner }],
    });
    try {
      const localRes = await apiRequest(hub.origin, "POST", "/api/v1/tasks", {
        token: hub.userToken,
        body: {
          parentId: hub.store.rootTaskId,
          agentId: "hub-agent",
          title: "Local D3 Target",
        },
      });
      const localTaskId = String(asObj(localRes.body).id);

      const remoteRes = await apiRequest(hub.origin, "POST", "/api/v1/tasks", {
        token: hub.userToken,
        body: {
          parentId: hub.store.rootTaskId,
          host: "owner",
          agentId: "owner-agent",
          title: "Remote D3 Target",
        },
      });
      const remoteTaskId = String(asObj(remoteRes.body).id);

      // Run exact same D3 suite on local task, then on remote task via hub!
      await runD3CommandSuite({
        entryOrigin: hub.origin,
        entryToken: hub.userToken,
        taskId: localTaskId,
        executor: hub,
      });
      await runD3CommandSuite({
        entryOrigin: hub.origin,
        entryToken: hub.userToken,
        taskId: remoteTaskId,
        executor: owner,
      });
    } finally {
      await hub.close();
      await owner.close();
    }
  });

  it("distinguishes miss from terminal across sub-resource 404, business 503, route-level 404, and task_not_routed [behavior proof][regression guard]", async () => {
    const owner1 = await createAddressingNode({ name: "mt-owner1" });
    const owner2 = await createAddressingNode({ name: "mt-owner2" });
    const hub = await createAddressingNode({
      name: "mt-hub",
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
          title: "Branch1 R1",
        },
      });
      const r1Id = String(asObj(r1.body).id);

      const r2 = await apiRequest(hub.origin, "POST", "/api/v1/tasks", {
        token: hub.userToken,
        body: {
          parentId: hub.store.rootTaskId,
          host: "owner2",
          agentId: "mock",
          title: "Branch2 R2",
        },
      });
      const r2Id = String(asObj(r2.body).id);

      // Determine actual fan-out order from store.listRemoteChildren() so the
      // hit branch is always visited first and the failing branch second.
      const ordered = hub.store.listRemoteChildren();
      const firstIsOwner1 = ordered[0]?.remote_host === "owner1";
      const firstOwner = firstIsOwner1 ? owner1 : owner2;
      const secondOwner = firstIsOwner1 ? owner2 : owner1;
      const firstEdgeId = firstIsOwner1 ? r1Id : r2Id;

      const d1 = await apiRequest(firstOwner.origin, "POST", "/api/v1/tasks", {
        token: firstOwner.userToken,
        body: {
          parentId: firstEdgeId,
          agentId: "mock",
          title: "Branch1 Descendant",
        },
      });
      const d1Id = String(asObj(d1.body).id);

      // Make the second branch always fail (unreachable) so any continuation is immediately visible.
      let branch2Calls = 0;
      hub.setFetchInterceptor(async (input, init, next) => {
        const url = inputUrl(input);
        if (url.startsWith(secondOwner.origin)) {
          branch2Calls += 1;
          throw new TypeError("branch2 unreachable");
        }
        return next(input, init);
      });

      // (a) Sub-resource 404 (missing/handled permission on d1) -> TERMINAL, does not try branch 2.
      branch2Calls = 0;
      const perm404 = await apiRequest(
        hub.origin,
        "POST",
        `/api/v1/tasks/${d1Id}/permissions/already-handled`,
        {
          token: hub.userToken,
          opId: "op-perm-404",
          body: { optionId: "allow" },
        },
      );
      assert.equal(perm404.status, 404);
      assert.notEqual(asObj(perm404.body).code, "task_not_routed");
      assert.equal(branch2Calls, 0);
      assert.equal(hub.opsCount(), 0);
      assert.equal(firstOwner.opsCount(), 1);
      assert.equal(secondOwner.opsCount(), 0);

      // (b) Business 503 on d1 -> TERMINAL, does not try branch 2, returned verbatim.
      branch2Calls = 0;
      firstOwner.setExecutionAvailable(false);
      const biz503 = await apiRequest(
        hub.origin,
        "POST",
        `/api/v1/tasks/${d1Id}/prompt`,
        { token: hub.userToken, body: { text: "hi" } },
      );
      firstOwner.setExecutionAvailable(true);
      assert.equal(biz503.status, 503);
      assert.equal(branch2Calls, 0);

      // (c) Non-routing 404 returned by firstOwner (route-level 404 without task_not_routed code) -> TERMINAL.
      branch2Calls = 0;
      let owner1Route404Hits = 0;
      firstOwner.setRequestInterceptor(async (req, res, next) => {
        if (req.url === `/api/v1/tasks/${d1Id}/status`) {
          owner1Route404Hits += 1;
          res.writeHead(404, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "Not found" }));
          return;
        }
        await next();
      });
      const route404 = await apiRequest(
        hub.origin,
        "GET",
        `/api/v1/tasks/${d1Id}/status`,
        { token: hub.userToken },
      );
      firstOwner.setRequestInterceptor(undefined);
      assert.equal(route404.status, 404);
      assert.equal(asObj(route404.body).code, undefined);
      assert.equal(owner1Route404Hits, 1);
      assert.equal(branch2Calls, 0);

      // (d) Explicit routing miss (404 task_not_routed) -> continues to branch 2 -> 502 host_error; zero ops written.
      branch2Calls = 0;
      const opsBeforeMiss = firstOwner.opsCount();
      const routingMiss = await apiRequest(
        hub.origin,
        "PUT",
        "/api/v1/tasks/truly-missing-id/title",
        {
          token: hub.userToken,
          opId: "op-miss-should-not-write",
          body: { value: "Noop" },
        },
      );
      assert.equal(routingMiss.status, 502);
      assert.equal(asObj(routingMiss.body).code, "host_error");
      assert.equal(branch2Calls, 1);
      assert.equal(firstOwner.opsCount(), opsBeforeMiss);
      assert.equal(hub.opsCount(), 0);
      assert.equal(secondOwner.opsCount(), 0);
    } finally {
      await hub.close();
      await owner1.close();
      await owner2.close();
    }
  });

  it("enforces X-WebAgent-Parents scope before local hit and direct-child fast path, and rejects invalid scope headers [regression guard]", async () => {
    const owner2 = await createAddressingNode({ name: "scope-owner2" });
    const owner = await createAddressingNode({
      name: "scope-owner",
      peers: [{ alias: "owner2", target: owner2 }],
    });
    try {
      // Branch A (local only initially): a1 -> a2
      const a1 = await apiRequest(owner.origin, "POST", "/api/v1/tasks", {
        token: owner.userToken,
        body: { agentId: "mock", title: "A1" },
      });
      const a1Id = String(asObj(a1.body).id);
      const a2 = await apiRequest(owner.origin, "POST", "/api/v1/tasks", {
        token: owner.userToken,
        body: { parentId: a1Id, agentId: "mock", title: "A2" },
      });
      const a2Id = String(asObj(a2.body).id);

      // Branch B (disjoint, has direct child edge): b1 -> b2 -> bRemote @ owner2
      const b1 = await apiRequest(owner.origin, "POST", "/api/v1/tasks", {
        token: owner.userToken,
        body: { agentId: "mock", title: "B1" },
      });
      const b1Id = String(asObj(b1.body).id);
      const b2 = await apiRequest(owner.origin, "POST", "/api/v1/tasks", {
        token: owner.userToken,
        body: { parentId: b1Id, agentId: "mock", title: "B2" },
      });
      const b2Id = String(asObj(b2.body).id);
      const bRemote = await apiRequest(owner.origin, "POST", "/api/v1/tasks", {
        token: owner.userToken,
        body: {
          parentId: b2Id,
          host: "owner2",
          agentId: "mock",
          title: "B Remote",
        },
      });
      const bRemoteId = String(asObj(bRemote.body).id);

      owner.outbound.length = 0;

      // Out-of-scope local task (B2 under childless scope A1) -> 404 task_not_routed, zero writes, zero outbound.
      const outLocal = await apiRequest(
        owner.origin,
        "PUT",
        `/api/v1/tasks/${b2Id}/title`,
        {
          token: owner.userToken,
          parentsScope: a1Id,
          body: { value: "Must Not Apply" },
        },
      );
      assert.equal(outLocal.status, 404);
      assert.equal(asObj(outLocal.body).code, "task_not_routed");
      assert.equal(owner.store.getTask(b2Id)?.title, "B2");
      assert.equal(owner.outbound.length, 0);

      // Out-of-scope DIRECT child edge (bRemote under scope A1) -> 404 task_not_routed, zero outbound!
      const outDirectChild = await apiRequest(
        owner.origin,
        "GET",
        `/api/v1/tasks/${bRemoteId}/status`,
        { token: owner.userToken, parentsScope: a1Id },
      );
      assert.equal(outDirectChild.status, 404);
      assert.equal(asObj(outDirectChild.body).code, "task_not_routed");
      assert.equal(
        owner.outbound.length,
        0,
        "direct-child fast path must never escape X-WebAgent-Parents scope",
      );

      // Now attach an in-scope direct child under A2 -> targeting aRemote under scope A1 forwards with replaced scope!
      const aRemote = await apiRequest(owner.origin, "POST", "/api/v1/tasks", {
        token: owner.userToken,
        body: {
          parentId: a2Id,
          host: "owner2",
          agentId: "mock",
          title: "A Remote",
        },
      });
      const aRemoteId = String(asObj(aRemote.body).id);
      owner.outbound.length = 0;

      const inDirectChild = await apiRequest(
        owner.origin,
        "GET",
        `/api/v1/tasks/${aRemoteId}/status`,
        { token: owner.userToken, parentsScope: a1Id },
      );
      assert.equal(inDirectChild.status, 200);
      assert.equal(owner.outbound.length, 1);
      assert.equal(owner.outbound[0]?.parentsScope, aRemoteId);

      // Invalid scope headers (empty, whitespace, comma-joined) -> 400 invalid_parents_scope, never degrades.
      for (const badScope of ["", "   ", `${a1Id},${b1Id}`, "a b"]) {
        const res = await apiRequest(
          owner.origin,
          "GET",
          `/api/v1/tasks/${b1Id}/status`,
          { token: owner.userToken, parentsScope: badScope },
        );
        assert.equal(res.status, 400, `scope "${badScope}" must return 400`);
        assert.equal(asObj(res.body).code, "invalid_parents_scope");
      }

      // Duplicate X-WebAgent-Parents header via raw TCP socket -> 400 invalid_parents_scope.
      const dupStatus = await new Promise<number>((resolve, reject) => {
        const sock = net.createConnection(owner.port, "127.0.0.1", () => {
          sock.write(
            [
              `GET /api/v1/tasks/${b1Id}/status HTTP/1.1`,
              `Host: 127.0.0.1:${owner.port}`,
              `Authorization: Bearer ${owner.userToken}`,
              `X-WebAgent-Parents: ${a1Id}`,
              `X-WebAgent-Parents: ${b1Id}`,
              "Connection: close",
              "",
              "",
            ].join("\r\n"),
          );
        });
        let raw = "";
        sock.setEncoding("utf8");
        sock.on("data", (chunk: string | Buffer) => {
          raw += typeof chunk === "string" ? chunk : chunk.toString("utf8");
        });
        sock.on("end", () => {
          const match = raw.match(/^HTTP\/1\.1 (\d+)/);
          resolve(match ? Number(match[1]) : 0);
        });
        sock.on("error", reject);
      });
      assert.equal(dupStatus, 400);

      // Non-existent or tombstoned scope root -> immediate 404 task_not_routed, zero outbound.
      owner.outbound.length = 0;
      const missingScope = await apiRequest(
        owner.origin,
        "GET",
        `/api/v1/tasks/${a1Id}/status`,
        { token: owner.userToken, parentsScope: "does-not-exist" },
      );
      assert.equal(missingScope.status, 404);
      assert.equal(asObj(missingScope.body).code, "task_not_routed");
      assert.equal(owner.outbound.length, 0);

      // Tombstone b1 (create share then delete) and pass as scope root -> immediate 404, zero outbound.
      owner.store.insertSharePreview({
        token: "b1-tomb-share",
        taskId: b1Id,
        snapshotSeq: 0,
      });
      owner.store.activateShare("b1-tomb-share", {});
      owner.store.deleteTask(b1Id);
      const tombstoneScope = await apiRequest(
        owner.origin,
        "GET",
        `/api/v1/tasks/${a1Id}/status`,
        { token: owner.userToken, parentsScope: b1Id },
      );
      assert.equal(tombstoneScope.status, 404);
      assert.equal(asObj(tombstoneScope.body).code, "task_not_routed");
      assert.equal(owner.outbound.length, 0);
    } finally {
      await owner.close();
      await owner2.close();
    }
  });

  it("rejects deferred and two-endpoint commands on remote tasks with 409 remote_unsupported and zero writes, while preserving local-parent cascade delete [behavior proof]", async () => {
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

      const r1 = await apiRequest(hub.origin, "POST", "/api/v1/tasks", {
        token: hub.userToken,
        body: {
          parentId: localParentId,
          host: "owner",
          agentId: "mock",
          title: "Deferred R1",
        },
      });
      const r1Id = String(asObj(r1.body).id);

      const deepDesc = await apiRequest(owner.origin, "POST", "/api/v1/tasks", {
        token: owner.userToken,
        body: { parentId: r1Id, agentId: "mock", title: "Deep Descendant" },
      });
      const deepId = String(asObj(deepDesc.body).id);

      const hubEdgesBefore = hub.store.listRemoteChildren().length;
      const ownerTasksBefore = owner.store.listTasks().length;

      const cases: Array<{
        label: string;
        method: string;
        path: string;
        body?: unknown;
      }> = [
        {
          label: "delete deep descendant",
          method: "DELETE",
          path: `/api/v1/tasks/${deepId}`,
        },
        {
          label: "archive deep descendant",
          method: "POST",
          path: `/api/v1/tasks/${deepId}/archive`,
        },
        {
          label: "unarchive deep descendant",
          method: "POST",
          path: `/api/v1/tasks/${deepId}/unarchive`,
        },
        {
          label: "prompt with attachments on deep descendant",
          method: "POST",
          path: `/api/v1/tasks/${deepId}/prompt`,
          body: { text: "see attached", attachments: [{ id: "att-1" }] },
        },
        {
          label: "messages local -> remote",
          method: "POST",
          path: `/api/v1/tasks/${localParentId}/messages`,
          body: { targetTaskId: deepId, body: "hi remote" },
        },
        {
          label: "messages remote -> local",
          method: "POST",
          path: `/api/v1/tasks/${deepId}/messages`,
          body: { targetTaskId: localParentId, body: "hi local" },
        },
        {
          label: "messages remote -> remote",
          method: "POST",
          path: `/api/v1/tasks/${deepId}/messages`,
          body: { targetTaskId: r1Id, body: "hi sibling" },
        },
      ];

      for (const c of cases) {
        const res = await apiRequest(hub.origin, c.method, c.path, {
          token: hub.userToken,
          opId: `op-deferred-${randomUUID()}`,
          body: c.body,
        });
        assert.equal(res.status, 409, `${c.label} must return 409`);
        assert.equal(
          asObj(res.body).code,
          "remote_unsupported",
          `${c.label} must return remote_unsupported`,
        );
      }

      // Zero task, edge, or ops writes on BOTH hub and owner.
      assert.equal(hub.store.listRemoteChildren().length, hubEdgesBefore);
      assert.equal(owner.store.listTasks().length, ownerTasksBefore);
      assert.equal(owner.store.getTask(deepId)?.parent_id, r1Id);
      assert.equal(hub.opsCount(), 0);
      assert.equal(owner.opsCount(), 0);

      // Deleting the local parent on hub still cascades cleanly to R1 on owner!
      const cascadeDel = await apiRequest(
        hub.origin,
        "DELETE",
        `/api/v1/tasks/${localParentId}`,
        { token: hub.userToken },
      );
      assert.equal(cascadeDel.status, 200);
      assert.equal(hub.store.getTask(localParentId), undefined);
      assert.equal(hub.store.listRemoteChildren().length, 0);
      assert.equal(owner.store.getTask(r1Id), undefined);
      assert.equal(owner.store.getTask(deepId), undefined);
    } finally {
      await hub.close();
      await owner.close();
    }
  });

  it("enforces ops seam: only executor writes ops, raw body/URL diffs trigger 409 op_conflict, and wrong-scope same-key never replays [behavior proof][regression guard]", async () => {
    const owner = await createAddressingNode({ name: "ops-owner" });
    const hub = await createAddressingNode({
      name: "ops-hub",
      peers: [{ alias: "owner", target: owner }],
    });
    try {
      const r1 = await apiRequest(hub.origin, "POST", "/api/v1/tasks", {
        token: hub.userToken,
        body: {
          parentId: hub.store.rootTaskId,
          host: "owner",
          agentId: "mock",
          title: "Ops R1",
        },
      });
      const r1Id = String(asObj(r1.body).id);
      const otherBranch = await apiRequest(
        owner.origin,
        "POST",
        "/api/v1/tasks",
        {
          token: owner.userToken,
          body: { agentId: "mock", title: "Disjoint Branch" },
        },
      );
      const otherBranchId = String(asObj(otherBranch.body).id);

      const opId = `op-seam-${randomUUID()}`;
      const rawFirst = '{"value":"Exact Raw"}';

      const first = await apiRequest(
        hub.origin,
        "PUT",
        `/api/v1/tasks/${r1Id}/title`,
        { token: hub.userToken, opId, rawBody: rawFirst },
      );
      assert.equal(first.status, 200);
      assert.equal(asObj(first.body).title, "Exact Raw");
      assert.equal(hub.opsCount(), 0, "forwarding hub must write 0 ops rows");
      assert.equal(owner.opsCount(), 1, "executing owner must write 1 ops row");

      // Exact replay succeeds without mutating again.
      const replay = await apiRequest(
        hub.origin,
        "PUT",
        `/api/v1/tasks/${r1Id}/title`,
        { token: hub.userToken, opId, rawBody: rawFirst },
      );
      assert.equal(replay.status, 200);
      assert.equal(asObj(replay.body).title, "Exact Raw");

      // Whitespace-only diff in JSON body -> 409 op_conflict (proves raw Buffer forwarded unchanged!).
      const whitespaceDiff = await apiRequest(
        hub.origin,
        "PUT",
        `/api/v1/tasks/${r1Id}/title`,
        { token: hub.userToken, opId, rawBody: '{ "value": "Exact Raw" }' },
      );
      assert.equal(whitespaceDiff.status, 409);
      assert.equal(asObj(whitespaceDiff.body).code, "op_conflict");

      // Trailing slash diff in URL -> 409 op_conflict (proves raw URL forwarded unchanged!).
      const slashDiff = await apiRequest(
        hub.origin,
        "PUT",
        `/api/v1/tasks/${r1Id}/title/`,
        { token: hub.userToken, opId, rawBody: rawFirst },
      );
      assert.equal(slashDiff.status, 409);
      assert.equal(asObj(slashDiff.body).code, "op_conflict");

      // Wrong-scope request with the SAME opId (using hub's token on owner) -> 404 task_not_routed, NOT ops replay!
      const hubPeerTokenOnOwner = owner.peerTokens.get("ops-hub");
      assert.ok(hubPeerTokenOnOwner);
      const wrongScope = await apiRequest(
        owner.origin,
        "PUT",
        `/api/v1/tasks/${r1Id}/title`,
        {
          token: hubPeerTokenOnOwner,
          opId,
          parentsScope: otherBranchId,
          rawBody: rawFirst,
        },
      );
      assert.equal(wrongScope.status, 404);
      assert.equal(asObj(wrongScope.body).code, "task_not_routed");
    } finally {
      await hub.close();
      await owner.close();
    }
  });

  it("handles client disconnects: without opId aborts branch 1 and skips branch 2; with opId finishes execution and replays identically [behavior proof]", async () => {
    const owner1 = await createAddressingNode({ name: "disc-owner1" });
    const owner2 = await createAddressingNode({ name: "disc-owner2" });
    const hub = await createAddressingNode({
      name: "disc-hub",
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
          title: "Disc R1",
        },
      });
      const r1Id = String(asObj(r1.body).id);

      await apiRequest(hub.origin, "POST", "/api/v1/tasks", {
        token: hub.userToken,
        body: {
          parentId: hub.store.rootTaskId,
          host: "owner2",
          agentId: "mock",
          title: "Disc R2",
        },
      });

      // Case 1: WITHOUT X-Client-Op-Id — pause first-visited branch, abort client -> first branch aborts and second branch is NEVER opened.
      const discOrder = hub.store.listRemoteChildren();
      const firstDiscOwner =
        discOrder[0]?.remote_host === "owner1" ? owner1 : owner2;
      const secondDiscOwner =
        discOrder[0]?.remote_host === "owner1" ? owner2 : owner1;
      let branch1Started!: () => void;
      const branch1StartedPromise = new Promise<void>((r) => {
        branch1Started = r;
      });
      let branch1Aborted = false;
      let branch2Opened = false;

      hub.setFetchInterceptor(async (input, init, next) => {
        const url = inputUrl(input);
        if (url.startsWith(firstDiscOwner.origin)) {
          branch1Started();
          return new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener("abort", () => {
              branch1Aborted = true;
              const err = new Error("Aborted");
              err.name = "AbortError";
              reject(err);
            });
          });
        }
        if (url.startsWith(secondDiscOwner.origin)) {
          branch2Opened = true;
        }
        return next(input, init);
      });

      const controller = new AbortController();
      const pendingNoOp = apiRequest(
        hub.origin,
        "GET",
        "/api/v1/tasks/nonexistent-disconnect/status",
        { token: hub.userToken, signal: controller.signal },
      );
      await branch1StartedPromise;
      controller.abort();
      await assert.rejects(pendingNoOp);
      await waitFor(() => branch1Aborted, {
        message:
          "in-flight branch 1 request was not aborted on client disconnect",
      });
      // Give event loop a tick to verify branch 2 is never opened.
      await new Promise((r) => setTimeout(r, 30));
      assert.equal(branch2Opened, false);

      // Case 2: WITH X-Client-Op-Id — owner starts & finishes after client disconnects; replay returns identical 200.
      hub.setFetchInterceptor(undefined);
      let ownerStarted!: () => void;
      const ownerStartedPromise = new Promise<void>((r) => {
        ownerStarted = r;
      });
      let releaseOwner!: () => void;
      const ownerGate = new Promise<void>((r) => {
        releaseOwner = r;
      });
      let ownerWriteAttempts = 0;

      owner1.setRequestInterceptor(async (req, res, next) => {
        if (req.method === "PUT" && req.url === `/api/v1/tasks/${r1Id}/title`) {
          ownerWriteAttempts += 1;
          if (ownerWriteAttempts === 1) {
            ownerStarted();
            await ownerGate;
          }
        }
        await next();
      });

      const opId = `op-disconnect-${randomUUID()}`;
      const opController = new AbortController();
      const pendingWithOp = apiRequest(
        hub.origin,
        "PUT",
        `/api/v1/tasks/${r1Id}/title`,
        {
          token: hub.userToken,
          opId,
          body: { value: "Committed After Disconnect" },
          signal: opController.signal,
        },
      );
      await ownerStartedPromise;
      opController.abort();
      await assert.rejects(pendingWithOp);
      releaseOwner();
      await waitFor(
        () =>
          owner1.store.getTask(r1Id)?.title === "Committed After Disconnect",
        {
          message: "owner did not finish committed op after client disconnect",
        },
      );

      // Replaying with the same opId returns the identical 200 response from owner ops!
      const replay = await apiRequest(
        hub.origin,
        "PUT",
        `/api/v1/tasks/${r1Id}/title`,
        {
          token: hub.userToken,
          opId,
          body: { value: "Committed After Disconnect" },
        },
      );
      assert.equal(replay.status, 200);
      assert.equal(asObj(replay.body).title, "Committed After Disconnect");
      assert.equal(hub.opsCount(), 0);
      assert.equal(owner1.opsCount(), 1);
    } finally {
      await hub.close();
      await owner1.close();
      await owner2.close();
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
