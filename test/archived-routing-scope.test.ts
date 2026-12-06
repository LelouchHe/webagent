import assert from "node:assert/strict";
import { it } from "node:test";
import {
  apiRequest,
  createAddressingNode,
} from "./remote-addressing-helpers.ts";

function taskId(response: { body: unknown }): string {
  assert.equal(typeof response.body, "object");
  return String((response.body as { id: string }).id);
}

it("limits archived reachability to restore while preserving a mounted lineage [behavior proof]", async () => {
  const owner = await createAddressingNode({ name: "archive-owner" });
  const hub = await createAddressingNode({
    name: "archive-hub",
    peers: [{ alias: "owner", target: owner }],
  });
  try {
    const mount = await apiRequest(
      hub.origin,
      "POST",
      `/api/v1/tasks/${hub.store.rootTaskId}/create?host=owner`,
      {
        token: hub.userToken,
        body: { agentId: "mock", title: "Mount" },
      },
    );
    const mountId = taskId(mount);
    const parent = await apiRequest(owner.origin, "POST", "/api/v1/tasks", {
      token: owner.userToken,
      body: { parentId: mountId, agentId: "mock", title: "Parent" },
    });
    const parentId = taskId(parent);
    const child = await apiRequest(owner.origin, "POST", "/api/v1/tasks", {
      token: owner.userToken,
      body: { parentId, agentId: "mock", title: "Grandchild" },
    });
    const childId = taskId(child);

    const archive = await apiRequest(
      hub.origin,
      "POST",
      `/api/v1/tasks/${childId}/archive`,
      { token: hub.userToken },
    );
    assert.equal(archive.status, 200);
    const ordinaryRead = await apiRequest(
      hub.origin,
      "GET",
      `/api/v1/tasks/${childId}`,
      { token: hub.userToken },
    );
    assert.equal(ordinaryRead.status, 404);
    owner.store.recordRemoteChild(childId, "detached-remote-child", "missing");
    const detachedBranch = await apiRequest(
      hub.origin,
      "GET",
      "/api/v1/tasks/detached-remote-child",
      { token: hub.userToken },
    );
    assert.equal(detachedBranch.status, 404);

    const restore = await apiRequest(
      hub.origin,
      "POST",
      `/api/v1/tasks/${childId}/unarchive`,
      { token: hub.userToken },
    );
    assert.equal(restore.status, 200);
    assert.equal(owner.store.getTask(childId)?.parent_id, parentId);
  } finally {
    await hub.close();
    await owner.close();
  }
});
