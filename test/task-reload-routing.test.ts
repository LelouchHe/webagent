import assert from "node:assert/strict";
import { it } from "node:test";
import {
  apiRequest,
  createAddressingNode,
} from "./remote-addressing-helpers.ts";

function asObj(value: unknown): Record<string, unknown> {
  assert.equal(typeof value, "object");
  assert.ok(value !== null && !Array.isArray(value));
  return value as Record<string, unknown>;
}

it("routes reload by Task ID and ignores a legacy instance body [behavior proof]", async () => {
  const owner = await createAddressingNode({
    name: "reload-owner",
    agentIds: ["owner-a", "owner-b"],
  });
  const hub = await createAddressingNode({
    name: "reload-hub",
    agentIds: ["hub-agent"],
    peers: [{ alias: "owner", target: owner }],
  });
  try {
    const remote = await apiRequest(
      hub.origin,
      "POST",
      `/api/v1/tasks/${hub.store.rootTaskId}/create?host=owner`,
      {
        token: hub.userToken,
        body: { agentId: "owner-a", title: "Reload A" },
      },
    );
    const taskId = String(asObj(remote.body).id);
    const routed = await apiRequest(
      hub.origin,
      "POST",
      `/api/v1/tasks/${taskId}/reload`,
      { token: hub.userToken },
    );
    assert.equal(routed.status, 200);
    assert.deepEqual(owner.counters.reloads, { "owner-a": 1 });

    const local = await apiRequest(hub.origin, "POST", "/api/v1/tasks", {
      token: hub.userToken,
      body: { agentId: "hub-agent", title: "Hub Local" },
    });
    assert.equal(local.status, 201);
    const instance = await apiRequest(
      hub.origin,
      "POST",
      "/api/v1/agents/reload",
      { token: hub.userToken, body: { taskId } },
    );
    assert.equal(instance.status, 200);
    assert.deepEqual(hub.counters.reloads, { "hub-agent": 1 });
    assert.deepEqual(owner.counters.reloads, { "owner-a": 1 });
  } finally {
    await hub.close();
    await owner.close();
  }
});
