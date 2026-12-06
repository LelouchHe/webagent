import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { after, before, describe, it } from "node:test";
import { AuthStore } from "../src/auth-store.ts";
import { HostRegistry } from "../src/host/index.ts";
import { CapabilityStore, createMcpEndpoint } from "../src/mcp/index.ts";
import { SseManager } from "../src/sse-manager.ts";
import { Store } from "../src/store/index.ts";
import { createTaskManager, type TaskManager } from "../src/task/index.ts";
import {
  createLocalTaskOps,
  createTestRequestHandler,
  mockBridgeStubs,
} from "./fixtures.ts";

interface JsonRes {
  status: number;
  body: unknown;
}

async function reqJson(
  port: number,
  method: string,
  path: string,
  options: {
    token?: string;
    opId?: string;
    body?: unknown;
    rawBody?: string;
  } = {},
): Promise<JsonRes> {
  const headers: Record<string, string> = {};
  if (options.token) headers.authorization = `Bearer ${options.token}`;
  if (options.opId) headers["x-client-op-id"] = options.opId;
  let payload: string | undefined;
  if (options.rawBody !== undefined) {
    payload = options.rawBody;
    headers["content-type"] = "application/json";
  } else if (options.body !== undefined) {
    payload = JSON.stringify(options.body);
    headers["content-type"] = "application/json";
  }
  const response = await fetch(`http://127.0.0.1:${port}${path}`, {
    method,
    headers,
    body: payload,
  });
  const text = await response.text();
  let body: unknown = text;
  try {
    body = JSON.parse(text);
  } catch {
    // keep raw text
  }
  return { status: response.status, body };
}

async function mcpCall(
  port: number,
  capability: string,
  toolName: string,
  args: Record<string, unknown>,
): Promise<{ isError: boolean; text: string }> {
  const response = await fetch(`http://127.0.0.1:${port}/mcp`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${capability}`,
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: toolName, arguments: args },
    }),
  });
  assert.equal(response.status, 200);
  const payload = (await response.json()) as {
    result?: {
      isError?: boolean;
      content?: Array<{ type: string; text?: string }>;
    };
  };
  const text = payload.result?.content?.[0]?.text ?? "";
  return { isError: Boolean(payload.result?.isError), text };
}

describe("core neutrality baseline: addressed routes forward to direct child peer while list stays local-only", () => {
  let dir: string;
  let store: Store;
  let tasks: TaskManager;
  let hostRegistry: HostRegistry;
  let server: http.Server;
  let port: number;
  let peerFetchCalls: number;
  const remoteChildId = "remote-child-linked-1";
  let localParentId: string;

  before(async () => {
    dir = mkdtempSync(join(tmpdir(), "webagent-neutrality-local-only-"));
    peerFetchCalls = 0;
    store = new Store(dir);
    store.ensureRootTask(dir);
    localParentId = store.rootTaskId;
    tasks = createTaskManager(store, dir, dir);
    tasks.attachExecutionBridge(mockBridgeStubs());

    hostRegistry = new HostRegistry(
      {
        peer: {
          url: "http://127.0.0.1:1",
          token: "wat_peer-token",
        },
      },
      {
        fetch: async () => {
          peerFetchCalls += 1;
          throw new Error("simulated unreachable peer");
        },
        listLinks: () =>
          store.listRemoteChildren().map((link) => ({
            localTaskId: link.local_task_id,
            remoteTaskId: link.remote_task_id,
            host: link.remote_host,
          })),
      },
    );
    store.recordRemoteChild(localParentId, remoteChildId, "peer");

    const taskOps = createLocalTaskOps({
      store,
      tasks,
      remote: hostRegistry,
    });
    const sseManager = Object.assign(new SseManager(), { broadcast() {} });
    const handler = createTestRequestHandler({
      store,
      tasks,
      taskOps,
      hostRegistry,
      sseManager,
      publicDir: join(dir, "public"),
      dataDir: dir,
      limits: { bash_output: 1024, image_upload: 1024 },
      attachmentSecret: Buffer.alloc(32, 1),
    });
    server = http.createServer((req, res) => {
      void handler(req, res);
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    port = (server.address() as AddressInfo).port;
  });

  after(async () => {
    await new Promise<void>((r) =>
      server.close(() => {
        r();
      }),
    );
    hostRegistry.stopAll();
    tasks.dispose();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it("keeps GET /api/v1/tasks local-only with zero peer calls while forwarding addressed task routes to the linked direct child", async () => {
    const activeList = await reqJson(port, "GET", "/api/v1/tasks");
    assert.equal(activeList.status, 200);
    const archivedList = await reqJson(
      port,
      "GET",
      "/api/v1/tasks?archived=true",
    );
    assert.equal(archivedList.status, 200);
    assert.equal(peerFetchCalls, 0, "REST list must make zero peer calls");

    const cases: Array<[string, string, unknown?]> = [
      ["GET", `/api/v1/tasks/${remoteChildId}`],
      ["GET", `/api/v1/tasks/${remoteChildId}/status`],
      ["GET", `/api/v1/tasks/${remoteChildId}/events`],
      ["GET", `/api/v1/tasks/${remoteChildId}/snapshot`],
      ["GET", `/api/v1/tasks/${remoteChildId}/permissions`],
      ["PUT", `/api/v1/tasks/${remoteChildId}/title`, { value: "renamed" }],
      ["POST", `/api/v1/tasks/${remoteChildId}/prompt`, { text: "hi" }],
      ["POST", `/api/v1/tasks/${remoteChildId}/clear`, {}],
      ["POST", `/api/v1/tasks/${remoteChildId}/compact`, {}],
      ["POST", `/api/v1/tasks/${remoteChildId}/bash`, { command: "echo 1" }],
      ["POST", `/api/v1/tasks/${remoteChildId}/bash/cancel`],
      ["DELETE", `/api/v1/tasks/${remoteChildId}`],
    ];

    const deferredDirectCases: Array<[string, string, unknown?]> = [
      ["POST", `/api/v1/tasks/${remoteChildId}/archive`],
      ["POST", `/api/v1/tasks/${remoteChildId}/unarchive`],
      [
        "POST",
        `/api/v1/tasks/${remoteChildId}/messages`,
        { targetTaskId: localParentId, body: "hello" },
      ],
      [
        "POST",
        `/api/v1/tasks/${localParentId}/messages`,
        { targetTaskId: remoteChildId, body: "hello" },
      ],
    ];
    for (const [method, path, body] of deferredDirectCases) {
      const callsBefore: number = peerFetchCalls;
      const res = await reqJson(port, method, path, { body });
      assert.equal(
        res.status,
        409,
        `${method} ${path} on direct remote child should reject locally with 409 remote_unsupported`,
      );
      assert.equal((res.body as { code?: string }).code, "remote_unsupported");
      assert.equal(
        peerFetchCalls,
        callsBefore,
        `${method} ${path} deferred command must not forward to the linked peer`,
      );
    }

    for (const [method, path, body] of cases) {
      const callsBefore: number = peerFetchCalls;
      const res = await reqJson(port, method, path, { body });
      assert.equal(
        res.status,
        502,
        `${method} ${path} should forward to the unreachable linked peer and return 502`,
      );
      assert.equal(
        (res.body as { code?: string }).code,
        "host_error",
        `${method} ${path} should return host_error when the linked peer is unreachable`,
      );
      assert.equal(
        peerFetchCalls,
        callsBefore + 1,
        `${method} ${path} should forward directly to the linked peer`,
      );
    }
  });
});

describe("core neutrality baseline: caller-separated list, read, and send semantics", () => {
  let dir: string;
  let store: Store;
  let tasks: TaskManager;
  let capabilities: CapabilityStore;
  let server: http.Server;
  let port: number;
  let rootId: string;
  let childAId: string;
  let childBId: string;
  let archivedChildId: string;
  let externalParentId: string;
  let rootCap: string;
  let childACap: string;

  before(async () => {
    dir = mkdtempSync(join(tmpdir(), "webagent-neutrality-callers-"));
    store = new Store(dir);
    store.ensureRootTask(dir);
    rootId = store.rootTaskId;
    tasks = createTaskManager(store, dir, dir);
    tasks.attachExecutionBridge(mockBridgeStubs());
    capabilities = new CapabilityStore();

    store.createTask("child-a", dir, "auto", "test-agent", "s-a", rootId, {
      title: "Child A",
    });
    store.createTask("child-b", dir, "auto", "test-agent", "s-b", rootId, {
      title: "Child B",
    });
    store.createTask(
      "child-arch",
      dir,
      "auto",
      "test-agent",
      "s-arch",
      rootId,
      { title: "Archived Child" },
    );
    store.archiveTask("child-arch");
    childAId = "child-a";
    childBId = "child-b";
    archivedChildId = "child-arch";

    externalParentId = "ext-parent-1";
    store.createExternalParentTask({
      id: "ext-child-1",
      agentId: "test-agent",
      agentSessionId: "s-ext-child-1",
      cwd: dir,
      source: "host",
      externalParentId,
      remoteHost: "hub-a",
      title: "External Child",
      creationAnchor: {
        kind: "task_created",
        taskId: "ext-child-1",
        taskTitle: "External Child",
        agentId: "test-agent",
        cwd: dir,
        model: null,
        thinking: null,
      },
    });

    store.saveEvent(
      childAId,
      "thinking",
      { text: "internal thought" },
      { from_ref: "agent" },
    );
    store.saveEvent(
      childAId,
      "user_message",
      { text: "hello child a" },
      { from_ref: "user" },
    );

    tasks.hydrate();
    tasks.authority.adopt(rootId);
    const rootGen = tasks.authority.generationOf(rootId) ?? null;
    const childAGen = tasks.authority.generationOf(childAId) ?? null;
    rootCap = capabilities.mint(rootId, "test-agent", rootGen);
    childACap = capabilities.mint(childAId, "test-agent", childAGen);

    const taskOps = createLocalTaskOps({ store, tasks });
    const sseManager = Object.assign(new SseManager(), { broadcast() {} });
    const mcpEndpoint = createMcpEndpoint({
      capabilities,
      taskTools: taskOps,
    });
    const handler = createTestRequestHandler({
      store,
      tasks,
      taskOps,
      sseManager,
      publicDir: join(dir, "public"),
      dataDir: dir,
      limits: { bash_output: 1024, image_upload: 1024 },
      attachmentSecret: Buffer.alloc(32, 2),
      mcpEndpoint,
    });
    server = http.createServer((req, res) => {
      void handler(req, res);
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    port = (server.address() as AddressInfo).port;
  });

  after(async () => {
    await new Promise<void>((r) =>
      server.close(() => {
        r();
      }),
    );
    tasks.dispose();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it("keeps REST list and MCP task_list distinct in shape, filtering, family scope, and authority", async () => {
    const restActive = await reqJson(port, "GET", "/api/v1/tasks");
    assert.equal(restActive.status, 200);
    assert.ok(Array.isArray(restActive.body), "REST list returns a bare array");
    const restEntries = restActive.body as Array<Record<string, unknown>>;
    assert.ok(
      !restEntries.some((entry) => entry.id === archivedChildId),
      "REST active list omits archived tasks",
    );
    assert.ok(
      restEntries.some((entry) => entry.id === rootId && entry.isRoot === true),
      "REST list includes isRoot metadata",
    );

    const restArchived = await reqJson(
      port,
      "GET",
      "/api/v1/tasks?archived=true",
    );
    assert.equal(restArchived.status, 200);
    const archivedEntries = restArchived.body as Array<Record<string, unknown>>;
    assert.ok(
      archivedEntries.some((entry) => entry.id === archivedChildId),
      "REST archived list includes archived child",
    );
    assert.ok(
      archivedEntries.some(
        (entry) => entry.id === externalParentId && entry.host === null,
      ),
      "REST archived list includes external parent placeholder",
    );

    const mcpListed = await mcpCall(port, rootCap, "task_list", {});
    assert.equal(mcpListed.isError, false);
    const parsed = JSON.parse(mcpListed.text) as {
      tasks: Array<{ id: string; relation: string; executionState?: string }>;
    };
    assert.ok(Array.isArray(parsed.tasks));
    assert.equal(parsed.tasks[0]?.id, rootId);
    assert.equal(parsed.tasks[0]?.relation, "self");
    assert.ok(
      !parsed.tasks.some((item) => item.id === externalParentId),
      "MCP task_list from Root omits unrelated external parent placeholders",
    );
    assert.ok(
      parsed.tasks.every((item) => item.executionState !== undefined),
      "MCP task_list carries executionState",
    );

    const staleCap = capabilities.mint(rootId, "test-agent", 999_999);
    const staleRes = await mcpCall(port, staleCap, "task_list", {});
    assert.equal(staleRes.isError, true);
    assert.match(staleRes.text, /execution_replaced/);
  });

  it("keeps REST events and MCP task_query/task_read distinct in projection, thinking filter, and sibling access", async () => {
    const restEvents = await reqJson(
      port,
      "GET",
      `/api/v1/tasks/${childAId}/events?thinking=0`,
    );
    assert.equal(restEvents.status, 200);
    const restPayload = restEvents.body as {
      events: Array<{ data: { type: string } }>;
      imageReferences: unknown;
    };
    assert.equal(restPayload.events.length, 1);
    assert.equal(restPayload.events[0]?.data.type, "user_message");
    assert.ok(restPayload.imageReferences !== undefined);

    const mcpQuery = await mcpCall(port, childACap, "task_query", {});
    assert.equal(mcpQuery.isError, false);
    const queryPayload = JSON.parse(mcpQuery.text) as {
      task_id: string;
      max_seq: number;
      rows: Array<{ seq: number; type: string }>;
    };
    assert.equal(queryPayload.task_id, childAId);
    assert.equal(queryPayload.max_seq, 2);
    assert.deepEqual(
      queryPayload.rows.map((r) => r.type),
      ["thinking", "user_message"],
    );

    // Sibling read: REST succeeds for user, MCP rejects with target_not_allowed.
    const restSibling = await reqJson(
      port,
      "GET",
      `/api/v1/tasks/${childBId}/events`,
    );
    assert.equal(restSibling.status, 200);
    const mcpSiblingQuery = await mcpCall(port, childACap, "task_query", {
      task_id: childBId,
    });
    assert.equal(mcpSiblingQuery.isError, true);
    assert.match(mcpSiblingQuery.text, /target_not_allowed/);

    const mcpMissingSeq = await mcpCall(port, childACap, "task_read", {
      seqs: [99],
    });
    assert.equal(mcpMissingSeq.isError, true);
    assert.deepEqual(JSON.parse(mcpMissingSeq.text), {
      error: "unknown_seq",
      missing: [99],
    });
  });

  it("applies one reach rule to REST collaboration send and MCP task_send [behavior proof]", async () => {
    // Sibling-to-sibling: both the user (REST) and the agent (MCP) are
    // refused; a message reaches only a parent or a direct child.
    const restSibling = await reqJson(
      port,
      "POST",
      `/api/v1/tasks/${childAId}/messages`,
      {
        opId: randomUUID(),
        body: { targetTaskId: childBId, body: "user sibling message" },
      },
    );
    assert.equal(restSibling.status, 403);
    assert.equal(
      (restSibling.body as { code?: string }).code,
      "target_not_allowed",
    );

    const mcpSiblingSend = await mcpCall(port, childACap, "task_send", {
      target: childBId,
      body: "agent sibling message",
    });
    assert.equal(mcpSiblingSend.isError, true);
    assert.match(mcpSiblingSend.text, /target_not_allowed/);

    // The parent is reachable on both paths; REST echoes its clientOpId
    // (replay / zero-side-effect idempotency is covered in
    // test/collaboration-message-idempotency.test.ts).
    const opId = randomUUID();
    const restParent = await reqJson(
      port,
      "POST",
      `/api/v1/tasks/${childAId}/messages`,
      {
        opId,
        body: { targetTaskId: rootId, body: "user parent message" },
      },
    );
    assert.equal(restParent.status, 202);
    assert.equal((restParent.body as { clientOpId?: string }).clientOpId, opId);

    const mcpParentSend = await mcpCall(port, childACap, "task_send", {
      target: rootId,
      body: "agent parent message",
    });
    assert.equal(mcpParentSend.isError, false);
    assert.deepEqual(JSON.parse(mcpParentSend.text), { accepted: true });
  });
});

describe("core neutrality baseline: no-manager (store-only) fallback and pre-body-read 503 gates", () => {
  let dir: string;
  let store: Store;
  let authStore: AuthStore;
  let server: http.Server;
  let port: number;
  let userToken: string;
  let hostToken: string;
  let rootId: string;
  let childId: string;
  let externalChildId: string;
  let bodyReadUrls: string[];

  before(async () => {
    dir = mkdtempSync(join(tmpdir(), "webagent-neutrality-no-manager-"));
    bodyReadUrls = [];
    store = new Store(dir);
    store.ensureRootTask(dir);
    rootId = store.rootTaskId;
    childId = "store-only-child";
    store.createTask(childId, dir, "auto", "mock", "s-1", rootId, {
      title: "Store Child",
    });
    externalChildId = "store-only-ext";
    store.createExternalParentTask({
      id: externalChildId,
      cwd: dir,
      source: "host",
      agentId: "mock",
      agentSessionId: `s-${externalChildId}`,
      externalParentId: "remote-p-1",
      remoteHost: "hub-host",
      title: "Ext Child",
      creationAnchor: { kind: "task_created" },
    });

    authStore = new AuthStore(join(dir, "auth.json"));
    await authStore.load();
    userToken = (await authStore.addToken("alice", "admin")).token;
    hostToken = (await authStore.addToken("hub-host", "api")).token;

    const sseManager = Object.assign(new SseManager(), { broadcast() {} });
    const handler = createTestRequestHandler({
      store,
      // tasks intentionally omitted (store-only mode)
      sseManager,
      authStore,
      publicDir: join(dir, "public"),
      dataDir: dir,
      limits: { bash_output: 1024, image_upload: 1024 },
      attachmentSecret: Buffer.alloc(32, 3),
      onRequestBodyReadStart: (url) => {
        bodyReadUrls.push(url);
      },
    });
    server = http.createServer((req, res) => {
      void handler(req, res);
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    port = (server.address() as AddressInfo).port;
  });

  after(async () => {
    await new Promise<void>((r) =>
      server.close(() => {
        r();
      }),
    );
    await authStore.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it("enforces pre-body-read 503 gates on create (collection and action with X-Client-Op-Id) and collaboration messages without reading body [behavior proof][regression guard]", async () => {
    bodyReadUrls.length = 0;

    const createRes = await reqJson(port, "POST", "/api/v1/tasks", {
      token: userToken,
      opId: "op-prebody-collection",
      rawBody: "{not-valid-json",
    });
    assert.equal(createRes.status, 503);
    assert.deepEqual(createRes.body, { error: "Task manager not available" });

    const actionCreateRes = await reqJson(
      port,
      "POST",
      `/api/v1/tasks/${rootId}/create`,
      {
        token: userToken,
        opId: "op-prebody-action",
        rawBody: "{not-valid-json",
      },
    );
    assert.equal(actionCreateRes.status, 503);
    assert.deepEqual(actionCreateRes.body, {
      error: "Task manager not available",
    });

    const msgRes = await reqJson(
      port,
      "POST",
      `/api/v1/tasks/${rootId}/messages`,
      {
        token: userToken,
        rawBody: "{not-valid-json",
      },
    );
    assert.equal(msgRes.status, 503);
    assert.deepEqual(msgRes.body, { error: "Task manager not available" });

    assert.deepEqual(
      bodyReadUrls,
      [],
      "neither create (collection/action) nor collaboration message may read request body when manager is unavailable",
    );
  });

  it("preserves cold reads, permissions list, title, bash cancel, archive/unarchive, cancel idle/404, and non-root delete", async () => {
    const listRes = await reqJson(port, "GET", "/api/v1/tasks", {
      token: userToken,
    });
    assert.equal(listRes.status, 200);
    assert.ok(Array.isArray(listRes.body));

    assert.equal(
      (
        await reqJson(port, "GET", `/api/v1/tasks/${childId}`, {
          token: userToken,
        })
      ).status,
      200,
    );
    assert.equal(
      (
        await reqJson(port, "GET", `/api/v1/tasks/${childId}/status`, {
          token: userToken,
        })
      ).status,
      200,
    );
    assert.equal(
      (
        await reqJson(port, "GET", `/api/v1/tasks/${childId}/events`, {
          token: userToken,
        })
      ).status,
      200,
    );

    const permsRes = await reqJson(
      port,
      "GET",
      `/api/v1/tasks/${childId}/permissions`,
      { token: userToken },
    );
    assert.equal(permsRes.status, 200);
    assert.deepEqual(permsRes.body, []);

    const titleRes = await reqJson(
      port,
      "PUT",
      `/api/v1/tasks/${childId}/title`,
      { token: userToken, body: { value: "Renamed In Store" } },
    );
    assert.equal(titleRes.status, 200);
    assert.deepEqual(titleRes.body, { title: "Renamed In Store" });

    assert.equal(
      (
        await reqJson(port, "POST", `/api/v1/tasks/${childId}/bash/cancel`, {
          token: userToken,
        })
      ).status,
      200,
    );

    // Cancel without manager: idle for live local/host-linked task, 404 for missing.
    const userCancelLive = await reqJson(
      port,
      "POST",
      `/api/v1/tasks/${childId}/cancel`,
      { token: userToken },
    );
    assert.equal(userCancelLive.status, 200);
    assert.deepEqual(userCancelLive.body, { ok: true, status: "idle" });

    const userCancelMissing = await reqJson(
      port,
      "POST",
      "/api/v1/tasks/does-not-exist/cancel",
      { token: userToken },
    );
    assert.equal(userCancelMissing.status, 404);

    const hostCancelLive = await reqJson(
      port,
      "POST",
      `/api/v1/tasks/${externalChildId}/cancel`,
      { token: hostToken, body: { kind: "user" } },
    );
    assert.equal(hostCancelLive.status, 200);
    assert.deepEqual(hostCancelLive.body, { ok: true, status: "idle" });

    const hostCancelUnrelated = await reqJson(
      port,
      "POST",
      `/api/v1/tasks/${childId}/cancel`,
      { token: hostToken, body: { kind: "user" } },
    );
    // Cancel does not depend on which token asked.
    assert.equal(hostCancelUnrelated.status, 200);

    // Archive + unarchive fallback to Store.
    const archRes = await reqJson(
      port,
      "POST",
      `/api/v1/tasks/${childId}/archive`,
      { token: userToken },
    );
    assert.equal(archRes.status, 200);
    const unarchRes = await reqJson(
      port,
      "POST",
      `/api/v1/tasks/${childId}/unarchive`,
      { token: userToken },
    );
    assert.equal(unarchRes.status, 200);

    // Manager-required routes return 503 for live tasks.
    for (const [method, path, body] of [
      ["GET", `/api/v1/tasks/${childId}/snapshot`],
      ["POST", "/api/v1/tasks/bootstrap"],
      ["POST", `/api/v1/tasks/${childId}/prompt`, { text: "hi" }],
      ["POST", `/api/v1/tasks/${childId}/bash`, { command: "echo hi" }],
      ["PUT", `/api/v1/tasks/${childId}/config/model`, { value: "m1" }],
      ["POST", `/api/v1/tasks/${childId}/clear`, {}],
      ["POST", `/api/v1/tasks/${childId}/compact`, {}],
      ["DELETE", `/api/v1/tasks/${rootId}`],
    ] as Array<[string, string, unknown?]>) {
      const res = await reqJson(port, method, path, {
        token: userToken,
        body,
      });
      assert.equal(res.status, 503, `${method} ${path} should return 503`);
    }

    // Non-root delete falls back to Store.
    const delRes = await reqJson(port, "DELETE", `/api/v1/tasks/${childId}`, {
      token: userToken,
    });
    assert.equal(delRes.status, 200);
    assert.equal(store.getTask(childId), undefined);
  });
});
