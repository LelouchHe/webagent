import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { setupDOM, teardownDOM } from "./frontend-setup.ts";

// Mock fetch globally before importing the module
let fetchCalls: Array<{ url: string; init?: RequestInit }> = [];
let fetchResponse: {
  status: number;
  ok: boolean;
  json: () => Promise<unknown>;
  text: () => Promise<string>;
};

function mockFetch(url: string | URL | Request, init?: RequestInit) {
  // eslint-disable-next-line @typescript-eslint/no-base-to-string -- url is always coerced to string correctly
  fetchCalls.push({ url: String(url), init });
  return Promise.resolve(fetchResponse);
}

describe("api module", () => {
  let api: typeof import("../public/js/api.ts");

  beforeEach(async () => {
    setupDOM();
    fetchCalls = [];
    fetchResponse = {
      status: 200,
      ok: true,
      json: () => Promise.resolve({}),
      text: () => Promise.resolve("{}"),
    };
    (globalThis as any).fetch = mockFetch;
    // Fresh import each time to avoid stale module state
    const mod = await import("../public/js/api.ts");
    api = mod;
  });

  afterEach(() => {
    teardownDOM();
    delete (globalThis as any).fetch;
  });

  // --- Task CRUD ---

  it("createTask sends POST /api/v1/tasks/:id/create with parentId in URL and not body", async () => {
    const data = { id: "s1", cwd: "/tmp" };
    fetchResponse = {
      status: 201,
      ok: true,
      json: () => Promise.resolve(data),
      text: () => Promise.resolve(JSON.stringify(data)),
    };
    const result = await api.createTask({
      cwd: "/tmp",
      parentId: "s-parent",
    });
    assert.equal(fetchCalls.length, 1);
    assert.equal(fetchCalls[0].url, "/api/v1/tasks/s-parent/create");
    assert.equal(fetchCalls[0].init!.method, "POST");
    const body = JSON.parse(fetchCalls[0].init!.body as string);
    assert.equal(body.cwd, "/tmp");
    assert.equal(body.parentId, undefined);
    assert.equal(result.id, "s1");
  });

  it("createTask includes structured collaboration fields", async () => {
    fetchResponse = {
      status: 201,
      ok: true,
      json: () => Promise.resolve({ id: "child" }),
      text: () => Promise.resolve('{"id":"child"}'),
    };
    await api.createTask({
      parentId: "parent",
      cwd: "/tmp/work",
      title: "code review",
    });
    assert.equal(fetchCalls[0].url, "/api/v1/tasks/parent/create");
    assert.deepEqual(JSON.parse(fetchCalls[0].init!.body as string), {
      cwd: "/tmp/work",
      title: "code review",
    });
  });

  it("createTask omits undefined fields", async () => {
    fetchResponse = {
      status: 201,
      ok: true,
      json: () => Promise.resolve({ id: "s1" }),
      text: () => Promise.resolve('{"id":"s1"}'),
    };
    await api.createTask({ parentId: "p-1" });
    assert.equal(fetchCalls[0].url, "/api/v1/tasks/p-1/create");
    const body = JSON.parse(fetchCalls[0].init!.body as string);
    assert.equal(body.cwd, undefined);
    assert.equal(body.parentId, undefined);
    assert.equal(body.host, undefined);
    assert.equal(body.inheritFromTaskId, undefined);
  });

  it("createTask sends a named agent and omits an inherited one", async () => {
    fetchResponse = {
      status: 201,
      ok: true,
      json: () => Promise.resolve({ id: "s1" }),
      text: () => Promise.resolve('{"id":"s1"}'),
    };
    await api.createTask({ parentId: "p-1", cwd: "/tmp", agentId: "copilot" });
    assert.equal(
      JSON.parse(fetchCalls[0].init!.body as string).agentId,
      "copilot",
    );

    fetchCalls = [];
    await api.createTask({ parentId: "p-1", cwd: "/tmp", agentId: null });
    assert.equal(
      "agentId" in JSON.parse(fetchCalls[0].init!.body as string),
      false,
    );
    fetchCalls = [];
    await api.createTask({ parentId: "p-1", cwd: "/tmp" });
    assert.equal(
      "agentId" in JSON.parse(fetchCalls[0].init!.body as string),
      false,
    );
  });

  it("createTask refuses an empty agentId without sending anything", async () => {
    assert.throws(
      () => api.createTask({ parentId: "p-1", cwd: "/tmp", agentId: "" }),
      (err: unknown) => {
        assert.ok(err instanceof api.InvalidRequestError);
        assert.match(err.message, /empty string/);
        assert.match(err.message, /upstream bug/);
        assert.match(err.message, /never silently dropped/);
        return true;
      },
    );
    assert.equal(fetchCalls.length, 0, "no request may leave the client");
  });

  it("createTask encodes parentId and optional ?host= in URL with bare fields in body [regression guard]", async () => {
    fetchResponse = {
      status: 201,
      ok: true,
      json: () => Promise.resolve({ id: "s1" }),
      text: () => Promise.resolve('{"id":"s1"}'),
    };
    await api.createTask({
      parentId: "p/1",
      host: "owner",
      agentId: "pi",
      cwd: "/work",
      title: "child",
    });
    assert.equal(fetchCalls[0].url, "/api/v1/tasks/p%2F1/create?host=owner");
    assert.deepEqual(JSON.parse(fetchCalls[0].init!.body as string), {
      agentId: "pi",
      cwd: "/work",
      title: "child",
    });

    fetchCalls = [];
    await api.createTask({ parentId: "p-1", host: null, agentId: "pi" });
    assert.equal(fetchCalls[0].url, "/api/v1/tasks/p-1/create");
    assert.deepEqual(JSON.parse(fetchCalls[0].init!.body as string), {
      agentId: "pi",
    });
  });

  it("clearTask sends a named agent, omits an inherited one, and refuses an empty one", async () => {
    fetchResponse = {
      status: 200,
      ok: true,
      json: () => Promise.resolve({ id: "s1" }),
      text: () => Promise.resolve('{"id":"s1"}'),
    };
    await api.clearTask("s1", { cwd: "/tmp", agentId: "copilot" });
    let body = JSON.parse(fetchCalls[0].init!.body as string);
    assert.equal(body.agentId, "copilot");
    assert.equal(body.cwd, "/tmp");

    fetchCalls = [];
    await api.clearTask("s1", { agentId: null });
    body = JSON.parse(fetchCalls[0].init!.body as string);
    assert.equal("agentId" in body, false);

    fetchCalls = [];
    assert.throws(
      () => api.clearTask("s1", { agentId: "" }),
      (err: unknown) => {
        assert.ok(err instanceof api.InvalidRequestError);
        assert.match(err.message, /clearTask/);
        return true;
      },
    );
    assert.equal(fetchCalls.length, 0);
  });

  it("bootstrapTask sends POST /api/v1/tasks/bootstrap", async () => {
    fetchResponse = {
      status: 200,
      ok: true,
      json: () => Promise.resolve({ id: "s1", created: false }),
      text: () => Promise.resolve('{"id":"s1","created":false}'),
    };

    const result = await api.bootstrapTask();

    assert.equal(fetchCalls[0].url, "/api/v1/tasks/bootstrap");
    assert.equal(fetchCalls[0].init!.method, "POST");
    assert.equal(fetchCalls[0].init!.body, undefined);
    assert.equal(result.id, "s1");
  });

  it("deleteTask sends DELETE /api/v1/tasks/:id", async () => {
    await api.deleteTask("s1");
    assert.equal(fetchCalls[0].url, "/api/v1/tasks/s1");
    assert.equal(fetchCalls[0].init!.method, "DELETE");
    assert.match(
      String(
        (fetchCalls[0].init!.headers as Record<string, string>)[
          "X-Client-Op-Id"
        ],
      ),
      /.+/,
    );
  });

  it("sendCollaborationMessage posts a structured target, body, and X-Client-Op-Id", async () => {
    const acceptedBody = {
      messageId: "message-1",
      deliveryId: "delivery-1",
      status: "queued",
      clientOpId: "op-1",
    };
    fetchResponse = {
      status: 202,
      ok: true,
      json: () => Promise.resolve(acceptedBody),
      text: () => Promise.resolve(JSON.stringify(acceptedBody)),
    };
    const result = await api.sendCollaborationMessage(
      "source id",
      "target id",
      "please review",
      "op-1",
    );
    assert.equal(fetchCalls.length, 1);
    assert.equal(fetchCalls[0].url, "/api/v1/tasks/source%20id/messages");
    assert.equal(fetchCalls[0].init!.method, "POST");
    assert.equal(
      (fetchCalls[0].init!.headers as Record<string, string>)["X-Client-Op-Id"],
      "op-1",
    );
    assert.deepEqual(JSON.parse(fetchCalls[0].init!.body as string), {
      targetTaskId: "target id",
      body: "please review",
    });
    assert.deepEqual(result, { kind: "accepted", response: acceptedBody });
  });

  it("sendCollaborationMessage does not retry first-attempt 4xx rejection", async () => {
    fetchResponse = {
      status: 404,
      ok: false,
      json: () => Promise.resolve({ error: "Target task not found" }),
      text: () => Promise.resolve('{"error":"Target task not found"}'),
    };
    const result = await api.sendCollaborationMessage(
      "s1",
      "t1",
      "hello",
      "op-reject",
    );
    assert.equal(fetchCalls.length, 1);
    assert.deepEqual(result, {
      kind: "rejected",
      status: 404,
      message: "Target task not found",
    });
  });

  it("sendCollaborationMessage retries unknown outcomes with the same opId and skips retries when opId is null", async () => {
    let attempt = 0;
    (globalThis as any).fetch = (
      url: string | URL | Request,
      init?: RequestInit,
    ) => {
      // eslint-disable-next-line @typescript-eslint/no-base-to-string
      fetchCalls.push({ url: String(url), init });
      attempt += 1;
      if (attempt === 1) {
        return Promise.reject(new TypeError("Failed to fetch"));
      }
      if (attempt === 2) {
        return Promise.resolve({
          status: 503,
          ok: false,
          json: () => Promise.resolve({ error: "unavailable" }),
          text: () => Promise.resolve('{"error":"unavailable"}'),
        });
      }
      return Promise.resolve({
        status: 202,
        ok: true,
        json: () =>
          Promise.resolve({
            messageId: "m1",
            deliveryId: "d1",
            status: "delivered",
            clientOpId: "op-retry",
          }),
        text: () =>
          Promise.resolve(
            JSON.stringify({
              messageId: "m1",
              deliveryId: "d1",
              status: "delivered",
              clientOpId: "op-retry",
            }),
          ),
      });
    };

    const result = await api.sendCollaborationMessage(
      "s1",
      "t1",
      "hello",
      "op-retry",
    );
    assert.equal(fetchCalls.length, 3);
    for (const call of fetchCalls) {
      assert.equal(
        (call.init!.headers as Record<string, string>)["X-Client-Op-Id"],
        "op-retry",
      );
    }
    assert.deepEqual(result, {
      kind: "accepted",
      response: {
        messageId: "m1",
        deliveryId: "d1",
        status: "delivered",
        clientOpId: "op-retry",
      },
    });

    // With clientOpId === null, unknown outcomes are not retried and no header is sent.
    fetchCalls = [];
    (globalThis as any).fetch = (
      url: string | URL | Request,
      init?: RequestInit,
    ) => {
      // eslint-disable-next-line @typescript-eslint/no-base-to-string
      fetchCalls.push({ url: String(url), init });
      return Promise.reject(new TypeError("Failed to fetch"));
    };
    const nullResult = await api.sendCollaborationMessage(
      "s1",
      "t1",
      "hello",
      null,
    );
    assert.equal(fetchCalls.length, 1);
    assert.equal(
      (fetchCalls[0].init!.headers as Record<string, string>)["X-Client-Op-Id"],
      undefined,
    );
    assert.equal(nullResult.kind, "unknown");
  });

  it("sendCollaborationMessage returns unknown when a 4xx follows an unknown attempt or retries are exhausted", async () => {
    let attempt = 0;
    (globalThis as any).fetch = (
      url: string | URL | Request,
      init?: RequestInit,
    ) => {
      // eslint-disable-next-line @typescript-eslint/no-base-to-string
      fetchCalls.push({ url: String(url), init });
      attempt += 1;
      if (attempt === 1) {
        return Promise.resolve({
          status: 503,
          ok: false,
          json: () => Promise.resolve({ error: "unavailable" }),
          text: () => Promise.resolve('{"error":"unavailable"}'),
        });
      }
      return Promise.resolve({
        status: 409,
        ok: false,
        json: () => Promise.resolve({ error: "conflict" }),
        text: () => Promise.resolve('{"error":"conflict"}'),
      });
    };

    const result = await api.sendCollaborationMessage(
      "s1",
      "t1",
      "hello",
      "op-ambig",
    );
    assert.equal(fetchCalls.length, 2);
    assert.equal(result.kind, "unknown");

    // Exhausting retries on persistent 5xx also returns unknown.
    fetchCalls = [];
    (globalThis as any).fetch = (
      url: string | URL | Request,
      init?: RequestInit,
    ) => {
      // eslint-disable-next-line @typescript-eslint/no-base-to-string
      fetchCalls.push({ url: String(url), init });
      return Promise.resolve({
        status: 502,
        ok: false,
        json: () => Promise.resolve({}),
        text: () => Promise.resolve(""),
      });
    };
    const exhausted = await api.sendCollaborationMessage(
      "s1",
      "t1",
      "hello",
      "op-exhaust",
    );
    assert.equal(fetchCalls.length, 3);
    assert.equal(exhausted.kind, "unknown");
  });

  it("listTasks returns the agent-scoped task array", async () => {
    const tasks = [{ id: "task-1" }];
    fetchResponse = {
      status: 200,
      ok: true,
      json: () => Promise.resolve(tasks),
      text: () => Promise.resolve(JSON.stringify(tasks)),
    };
    assert.deepEqual(await api.listTasks(), tasks);
    assert.equal(fetchCalls[0].url, "/api/v1/tasks");
    assert.equal(fetchCalls[0].init?.method, undefined); // GET
  });

  it("gets backend config including Root identity", async () => {
    const config = { rootTaskId: "root-canonical", configOptions: [] };
    fetchResponse = {
      status: 200,
      ok: true,
      json: () => Promise.resolve(config),
      text: () => Promise.resolve(JSON.stringify(config)),
    };
    assert.deepEqual(await api.getConfig(), config);
    assert.equal(fetchCalls[0].url, "/api/v1/config");
  });

  it("puts every request under an abort deadline", async () => {
    // A request with no deadline can stay pending forever on a stalled
    // connection, and callers latch state on those promises.
    fetchResponse = {
      status: 200,
      ok: true,
      json: () => Promise.resolve([]),
      text: () => Promise.resolve("[]"),
    };
    await api.listTasks();
    const signal = fetchCalls[0].init?.signal;
    assert.ok(signal, "GET must carry an abort signal");
    assert.equal(signal.aborted, false);

    fetchCalls.length = 0;
    fetchResponse = {
      status: 200,
      ok: true,
      json: () => Promise.resolve({}),
      text: () => Promise.resolve("{}"),
    };
    await api.cancelTask("s1");
    assert.ok(fetchCalls[0].init?.signal, "POST must carry an abort signal");
    assert.equal(fetchCalls[0].init.method, "POST");
  });

  it("getTask sends GET /api/v1/tasks/:id", async () => {
    fetchResponse = {
      status: 200,
      ok: true,
      json: () => Promise.resolve({ id: "s1" }),
      text: () => Promise.resolve('{"id":"s1"}'),
    };
    await api.getTask("s1");
    assert.equal(fetchCalls[0].url, "/api/v1/tasks/s1");
  });

  it("getTask explicitly requests a warm when needed", async () => {
    fetchResponse = {
      status: 200,
      ok: true,
      json: () => Promise.resolve({ id: "s1" }),
      text: () => Promise.resolve('{"id":"s1"}'),
    };
    await api.getTask("s1", { warm: true });
    assert.equal(fetchCalls[0].url, "/api/v1/tasks/s1?warm=1");
  });

  it("getSnapshot is cold by default", async () => {
    fetchResponse = {
      status: 200,
      ok: true,
      json: () => Promise.resolve({}),
      text: () => Promise.resolve("{}"),
    };
    await api.getSnapshot("s1");
    assert.equal(fetchCalls[0].url, "/api/v1/tasks/s1/snapshot");
  });

  it("getSnapshot explicitly requests a warm when needed", async () => {
    fetchResponse = {
      status: 200,
      ok: true,
      json: () => Promise.resolve({}),
      text: () => Promise.resolve("{}"),
    };
    await api.getSnapshot("s1", { warm: true });
    assert.equal(fetchCalls[0].url, "/api/v1/tasks/s1/snapshot?warm=1");
  });

  it("consumeMessage forwards the task inheritance source", async () => {
    fetchResponse = {
      status: 200,
      ok: true,
      json: () => Promise.resolve({}),
      text: () =>
        Promise.resolve('{"taskId":"new-task","alreadyConsumed":false}'),
    };

    await api.consumeMessage("m1", "current-task");

    assert.equal(fetchCalls[0].url, "/api/v1/messages/m1/consume");
    assert.equal(fetchCalls[0].init!.method, "POST");
    assert.deepEqual(JSON.parse(fetchCalls[0].init!.body as string), {
      inheritFromTaskId: "current-task",
    });
  });

  // --- File viewer ---

  it("getFileInfo URL-encodes arbitrary paths", async () => {
    const data = {
      path: "/Users/me/a b #ç.md",
      pathDisplay: "~/a b #ç.md",
      name: "a b #ç.md",
      kind: "file",
      size: 12,
      mtime: 1,
      mime: "text/plain",
      maxBytes: 1024,
      contentUrl: "/signed",
    };
    fetchResponse = {
      status: 200,
      ok: true,
      json: () => Promise.resolve(data),
      text: () => Promise.resolve(JSON.stringify(data)),
    };

    const result = await api.getFileInfo(data.path);

    assert.equal(
      fetchCalls[0].url,
      `/api/v1/files/info?path=${encodeURIComponent(data.path)}`,
    );
    assert.equal(result.path, data.path);
    assert.equal(result.pathDisplay, data.pathDisplay);
    assert.equal(result.kind, "file");
  });

  it("listFiles URL-encodes paths and returns typed entries", async () => {
    const data = {
      path: "/Users/me/project",
      pathDisplay: "~/project",
      parent: "/Users/me",
      parentDisplay: "~",
      truncated: false,
      entries: [
        { name: "src", kind: "dir", size: null, mtime: 1 },
        { name: "a.ts", kind: "file", size: 12, mtime: 2 },
      ],
    };
    fetchResponse = {
      status: 200,
      ok: true,
      json: () => Promise.resolve(data),
      text: () => Promise.resolve(JSON.stringify(data)),
    };

    const result = await api.listFiles(data.path);

    assert.equal(
      fetchCalls[0].url,
      `/api/v1/files/list?path=${encodeURIComponent(data.path)}`,
    );
    assert.equal(result.pathDisplay, "~/project");
    assert.equal(result.parentDisplay, "~");
    assert.equal(result.entries[0].kind, "dir");
    assert.equal(result.entries[1].name, "a.ts");
  });

  // --- Prompt ---

  it("sendMessage sends POST /api/v1/tasks/:id/prompt", async () => {
    fetchResponse = {
      status: 202,
      ok: true,
      json: () => Promise.resolve({}),
      text: () => Promise.resolve(""),
    };
    await api.sendMessage("s1", "hello", [
      {
        kind: "image",
        attachmentId: "a1",
        displayName: "tiny.png",
        mimeType: "image/png",
      },
    ]);
    assert.equal(fetchCalls[0].url, "/api/v1/tasks/s1/prompt");
    assert.equal(fetchCalls[0].init!.method, "POST");
    const body = JSON.parse(fetchCalls[0].init!.body as string);
    assert.equal(body.text, "hello");
    assert.deepEqual(body.attachments, [
      {
        kind: "image",
        attachmentId: "a1",
        displayName: "tiny.png",
        mimeType: "image/png",
      },
    ]);
  });

  it("sendMessage omits attachments when empty", async () => {
    fetchResponse = {
      status: 202,
      ok: true,
      json: () => Promise.resolve({}),
      text: () => Promise.resolve(""),
    };
    await api.sendMessage("s1", "hello");
    const body = JSON.parse(fetchCalls[0].init!.body as string);
    assert.equal(body.attachments, undefined);
  });

  // --- Cancel ---

  it("cancelTask sends POST /api/v1/tasks/:id/cancel", async () => {
    await api.cancelTask("s1");
    assert.equal(fetchCalls[0].url, "/api/v1/tasks/s1/cancel");
    assert.equal(fetchCalls[0].init!.method, "POST");
  });

  // --- Permissions ---

  it("resolvePermission sends POST /api/v1/tasks/:id/permissions/:requestId", async () => {
    await api.resolvePermission("s1", "req1", "allow_once");
    assert.equal(fetchCalls[0].url, "/api/v1/tasks/s1/permissions/req1");
    assert.equal(fetchCalls[0].init!.method, "POST");
    const body = JSON.parse(fetchCalls[0].init!.body as string);
    assert.equal(body.optionId, "allow_once");
  });

  it("denyPermission sends POST /api/v1/tasks/:id/permissions/:requestId with denied flag", async () => {
    await api.denyPermission("s1", "req2");
    assert.equal(fetchCalls[0].url, "/api/v1/tasks/s1/permissions/req2");
    assert.equal(fetchCalls[0].init!.method, "POST");
    const body = JSON.parse(fetchCalls[0].init!.body as string);
    assert.equal(body.denied, true);
  });

  // --- Config ---

  it("setConfig sends PUT /api/v1/tasks/:id/:configId", async () => {
    await api.setConfig("s1", "model", "gpt-4");
    assert.equal(fetchCalls[0].url, "/api/v1/tasks/s1/config/model");
    assert.equal(fetchCalls[0].init!.method, "PUT");
    const body = JSON.parse(fetchCalls[0].init!.body as string);
    assert.equal(body.value, "gpt-4");
  });

  // --- Bash ---

  it("execBash sends POST /api/v1/tasks/:id/bash", async () => {
    await api.execBash("s1", "ls -la");
    assert.equal(fetchCalls[0].url, "/api/v1/tasks/s1/bash");
    assert.equal(fetchCalls[0].init!.method, "POST");
    const body = JSON.parse(fetchCalls[0].init!.body as string);
    assert.equal(body.command, "ls -la");
  });

  it("cancelBash sends POST /api/v1/tasks/:id/bash/cancel", async () => {
    await api.cancelBash("s1");
    assert.equal(fetchCalls[0].url, "/api/v1/tasks/s1/bash/cancel");
    assert.equal(fetchCalls[0].init!.method, "POST");
  });

  // --- Visibility ---

  it("postVisibility sends POST /api/v1/clients/:clientId/visibility with taskIds", async () => {
    await api.postVisibility("cl-abc", ["task-123"], 2);
    assert.equal(fetchCalls[0].url, "/api/v1/clients/cl-abc/visibility");
    assert.equal(fetchCalls[0].init!.method, "POST");
    const body = JSON.parse(fetchCalls[0].init!.body as string);
    assert.deepEqual(body, { taskIds: ["task-123"] });
    const headers = fetchCalls[0].init!.headers as Record<string, string>;
    assert.equal(headers["X-Visibility-Rev"], "2");
  });

  it("postVisibility sends empty taskIds array when hidden", async () => {
    await api.postVisibility("cl-abc", []);
    const body = JSON.parse(fetchCalls[0].init!.body as string);
    assert.deepEqual(body, { taskIds: [] });
  });

  // --- Status ---

  it("getStatus sends GET /api/v1/tasks/:id/status", async () => {
    fetchResponse = {
      status: 200,
      ok: true,
      json: () => Promise.resolve({ busy: false }),
      text: () => Promise.resolve(""),
    };
    await api.getStatus("s1");
    assert.equal(fetchCalls[0].url, "/api/v1/tasks/s1/status");
  });

  // --- Error handling ---

  it("throws ApiError on non-ok response", async () => {
    fetchResponse = {
      status: 404,
      ok: false,
      json: () => Promise.resolve({ error: "not found" }),
      text: () => Promise.resolve('{"error":"not found"}'),
    };
    await assert.rejects(
      () => api.deleteTask("s1"),
      (err: any) => {
        assert.equal(err.name, "ApiError");
        assert.equal(err.status, 404);
        assert.equal(err.message, "not found");
        return true;
      },
    );
  });

  it("lifts the agent a failed start named out of the error body", async () => {
    fetchResponse = {
      status: 503,
      ok: false,
      json: () =>
        Promise.resolve({
          error: "Agent copilot is not available: spawn failed",
          agentId: "copilot",
        }),
      text: () => Promise.resolve(""),
    };
    await assert.rejects(
      () => api.clearTask("s1", { agentId: "copilot" }),
      (err: any) => {
        assert.equal(err.status, 503);
        // The server's own target: an inherited one may differ from the
        // agent the caller submitted against.
        assert.equal(err.agentId, "copilot");
        return true;
      },
    );
  });

  it("leaves the agent unset when the error body does not name one", async () => {
    fetchResponse = {
      status: 503,
      ok: false,
      json: () => Promise.resolve({ error: "agent not ready" }),
      text: () => Promise.resolve(""),
    };
    await assert.rejects(
      () => api.deleteTask("s1"),
      (err: any) => {
        assert.equal(err.agentId, null);
        return true;
      },
    );
  });

  it("handles non-JSON error responses gracefully", async () => {
    fetchResponse = {
      status: 500,
      ok: false,
      json: () => Promise.reject(new Error("not json")),
      text: () => Promise.resolve("Internal Server Error"),
    };
    await assert.rejects(
      () => api.deleteTask("s1"),
      (err: any) => {
        assert.equal(err.name, "ApiError");
        assert.equal(err.status, 500);
        return true;
      },
    );
  });
});
