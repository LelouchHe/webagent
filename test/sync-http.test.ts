import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { AuthStore } from "../src/auth-store.ts";
import { ExecutionAuthority } from "../src/execution-authority.ts";
import {
  executeForwardHttpAttempt,
  FORWARD_REQUEST_TIMEOUT_MS,
  HostConnection,
  HostConnectionFailure,
  HostRegistry,
  resolveCancelTarget,
} from "../src/host/index.ts";
import {
  sendSyncHttp,
  sendSyncRequest,
  type SyncTimer,
} from "../src/shared/sync/index.ts";
import { SseManager } from "../src/sse-manager.ts";
import { Store } from "../src/store/index.ts";
import { SingleAgentEnvironment, TaskManager } from "../src/task/index.ts";
import { TaskStateManager } from "../src/task-state.ts";
import {
  createLocalTaskOps,
  createTestRequestHandler as createRequestHandler,
  mockBridgeStubs,
} from "./fixtures.ts";

async function startHttpServer(
  handler: ReturnType<typeof createRequestHandler>,
): Promise<{ origin: string; close: () => Promise<void> }> {
  const server = createServer((req, res) => {
    void handler(req, res);
  });
  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      resolve();
    });
  });
  const address = server.address();
  assert.ok(address && typeof address === "object");
  return {
    origin: `http://127.0.0.1:${address.port}`,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((err) => {
          if (err) reject(err);
          else resolve();
        });
        server.closeAllConnections();
      }),
  };
}

async function createCancelNode(dir: string) {
  const store = new Store(dir);
  const root = store.ensureRootTask(dir);
  const authority = new ExecutionAuthority();
  const state = new TaskStateManager();
  const tasks = new TaskManager({
    store,
    defaultCwd: dir,
    dataDir: dir,
    state,
    authority,
    agents: new SingleAgentEnvironment("pi"),
  });
  tasks.attachExecutionBridge(mockBridgeStubs());
  const authStore = new AuthStore(join(dir, "tokens.json"));
  await authStore.load();
  const userToken = (await authStore.addToken("user", "admin")).token;
  const hostToken = (await authStore.addToken("hub-a", "api")).token;
  const cancelNotices: Record<string, unknown>[] = [];
  store.onEventsCommitted((rows) => {
    for (const row of rows) {
      if (row.type !== "system_message") continue;
      const data = JSON.parse(row.data) as Record<string, unknown>;
      if (data.kind !== "task_cancel") continue;
      cancelNotices.push({ taskId: row.task_id, ...data });
    }
  });
  return { store, root, tasks, authStore, userToken, hostToken, cancelNotices };
}

describe("TaskHost.cancel user remote branch unreachability", () => {
  it("routes hub REST POST /api/v1/tasks/:id/cancel via taskRouter without entering hub TaskHost.cancel [regression guard]", async () => {
    const ownerDir = mkdtempSync(join(tmpdir(), "webagent-unreach-owner-"));
    const hubDir = mkdtempSync(join(tmpdir(), "webagent-unreach-hub-"));
    const owner = await createCancelNode(ownerDir);
    const hub = await createCancelNode(hubDir);
    let ownerServer: Awaited<ReturnType<typeof startHttpServer>> | undefined;
    let hubServer: Awaited<ReturnType<typeof startHttpServer>> | undefined;
    try {
      hub.store.createTask("p1", hubDir, "auto", "pi", "s-p1", hub.root.id, {
        title: "Hub Parent",
      });
      hub.store.createTask(
        "p-soft",
        hubDir,
        "auto",
        "pi",
        "s-ps",
        hub.root.id,
        { title: "Soft Parent" },
      );
      hub.store.recordRemoteChild("p1", "r1", "owner-1");
      hub.store.recordRemoteChild("p-soft", "r-soft", "owner-1");
      hub.store.insertSharePreview({
        token: "share-soft",
        taskId: "p-soft",
        snapshotSeq: 0,
      });
      hub.store.activateShare("share-soft", {});
      hub.store.deleteTask("p-soft");

      owner.store.createExternalParentTask({
        id: "r1",
        cwd: ownerDir,
        source: "agent",
        agentId: "pi",
        agentSessionId: "s-r1",
        externalParentId: "p1",
        remoteHost: "hub-a",
        title: "Remote Worker",
        creationAnchor: { kind: "task_created", taskId: "r1" },
      });

      const ownerRemote = new HostRegistry({}, { listLinks: () => [] });
      const ownerTaskOps = createLocalTaskOps({
        store: owner.store,
        tasks: owner.tasks,
        remote: ownerRemote,
      });
      ownerServer = await startHttpServer(
        createRequestHandler({
          attachmentSecret: Buffer.alloc(32, 1),
          store: owner.store,
          tasks: owner.tasks,
          taskOps: ownerTaskOps,
          sseManager: Object.assign(new SseManager(), { broadcast() {} }),
          publicDir: ownerDir,
          dataDir: ownerDir,
          limits: { bash_output: 1024, image_upload: 1024 },
          authStore: owner.authStore,
        }),
      );

      const hubRegistry = new HostRegistry(
        {
          "owner-1": { url: ownerServer.origin, token: owner.hostToken },
        },
        {
          listLinks: () =>
            hub.store.listRemoteChildren().map((row) => ({
              localTaskId: row.local_task_id,
              remoteTaskId: row.remote_task_id,
              host: row.remote_host,
            })),
        },
      );
      const rawHubTaskOps = createLocalTaskOps({
        store: hub.store,
        tasks: hub.tasks,
        remote: hubRegistry,
      });
      const hubCancelCalls: unknown[] = [];
      const hubTaskOps = {
        ...rawHubTaskOps,
        cancel: async (command: Parameters<typeof rawHubTaskOps.cancel>[0]) => {
          hubCancelCalls.push(command);
          return rawHubTaskOps.cancel(command);
        },
      };
      hubServer = await startHttpServer(
        createRequestHandler({
          attachmentSecret: Buffer.alloc(32, 2),
          store: hub.store,
          tasks: hub.tasks,
          taskOps: hubTaskOps,
          hostRegistry: hubRegistry,
          sseManager: Object.assign(new SseManager(), { broadcast() {} }),
          publicDir: hubDir,
          dataDir: hubDir,
          limits: { bash_output: 1024, image_upload: 1024 },
          authStore: hub.authStore,
        }),
      );

      // 1. Live remote child R1: forwarded by router to owner; hub TaskHost.cancel is never entered.
      const r1Res = await fetch(`${hubServer.origin}/api/v1/tasks/r1/cancel`, {
        method: "POST",
        headers: { Authorization: `Bearer ${hub.userToken}` },
      });
      assert.equal(r1Res.status, 200);
      assert.deepEqual(await r1Res.json(), { ok: true, status: "idle" });
      assert.equal(hubCancelCalls.length, 0);

      // 2. Soft-deleted parent's remote child & missing task: router returns 404 task_not_routed; never enters TaskHost.cancel.
      for (const taskId of ["r-soft", "missing"]) {
        const missRes: Response = await fetch(
          `${hubServer.origin}/api/v1/tasks/${taskId}/cancel`,
          {
            method: "POST",
            headers: { Authorization: `Bearer ${hub.userToken}` },
          },
        );
        assert.equal(missRes.status, 404);
        assert.deepEqual(await missRes.json(), {
          error: "Task not found",
          code: "task_not_routed",
        });
      }
      assert.equal(hubCancelCalls.length, 0);

      // 3. Local task on hub: routed locally into hub TaskHost.cancel user branch.
      const localRes = await fetch(
        `${hubServer.origin}/api/v1/tasks/p1/cancel`,
        {
          method: "POST",
          headers: { Authorization: `Bearer ${hub.userToken}` },
        },
      );
      assert.equal(localRes.status, 200);
      assert.deepEqual(await localRes.json(), { ok: true, status: "idle" });
      assert.equal(hubCancelCalls.length, 1);

      // 4. Owner agent-actor cancel via REST still enters owner TaskHost.cancel user branch and records target audit.
      const ownerAgentRes = await fetch(
        `${ownerServer.origin}/api/v1/tasks/r1/cancel`,
        {
          method: "POST",
          headers: {
            Authorization: `Bearer ${owner.hostToken}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            kind: "agent",
            reason: "peer audit check",
            sourceLabel: "Hub Parent",
          }),
        },
      );
      assert.equal(ownerAgentRes.status, 200);
      assert.equal(owner.cancelNotices.length, 1);
      assert.equal(owner.cancelNotices[0]?.role, "target");
      assert.equal(owner.cancelNotices[0]?.sourceTaskId, "p1");
      assert.equal(owner.cancelNotices[0]?.targetTaskId, "r1");
    } finally {
      await hubServer?.close();
      await ownerServer?.close();
      hub.store.close();
      owner.store.close();
      rmSync(hubDir, { recursive: true, force: true });
      rmSync(ownerDir, { recursive: true, force: true });
    }
  });

  it("resolveCancelTarget treats non-local user cancel as not_found (no remote lookup) [behavior proof]", () => {
    const dir = mkdtempSync(join(tmpdir(), "webagent-cancel-local-only-"));
    const store = new Store(dir);
    try {
      const root = store.ensureRootTask(dir);
      store.createTask("p1", dir, "auto", "pi", "s-p1", root.id, {
        title: "Parent 1",
      });
      store.recordRemoteChild("p1", "r1", "owner-1");
      const registry = new HostRegistry(
        { "owner-1": { url: "http://127.0.0.1:9999", token: "tok" } },
        {
          listLinks: () =>
            store.listRemoteChildren().map((row) => ({
              localTaskId: row.local_task_id,
              remoteTaskId: row.remote_task_id,
              host: row.remote_host,
            })),
        },
      );
      assert.deepEqual(
        resolveCancelTarget({ kind: "user", taskId: "r1" }, store, registry),
        { kind: "not_found", taskId: "r1" },
      );
    } finally {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("shared/sync/http primitive", () => {
  it("sends one raw HTTP request with fixed redirect:error, exact signal, no pre-read body, and no retry [behavior proof]", async () => {
    const calls: Array<{ url: string; init: RequestInit | undefined }> = [];
    let bodyPulled = false;
    const stream = new ReadableStream<Uint8Array>(
      {
        pull(controller) {
          bodyPulled = true;
          controller.enqueue(new TextEncoder().encode('{"ok":true}'));
          controller.close();
        },
      },
      { highWaterMark: 0 },
    );
    const controller = new AbortController();
    const rawBody = new TextEncoder().encode('{"hello":1}');
    const headers = new Headers({ "X-Custom": "abc" });

    const response = await sendSyncHttp(
      {
        url: "http://peer.example/api/v1/demo?a=1",
        method: "POST",
        headers,
        body: rawBody,
        signal: controller.signal,
      },
      {
        fetch: async (input, init) => {
          const url =
            typeof input === "string"
              ? input
              : input instanceof URL
                ? input.href
                : input.url;
          calls.push({ url, init });
          return new Response(stream, { status: 503 });
        },
      },
    );

    // Single attempt (no retry on 503), exact Response returned unread
    assert.equal(calls.length, 1);
    assert.equal(calls[0]?.url, "http://peer.example/api/v1/demo?a=1");
    assert.equal(calls[0]?.init?.method, "POST");
    assert.equal(calls[0]?.init?.redirect, "error");
    assert.equal(calls[0]?.init?.signal, controller.signal);
    const sentHeaders = new Headers(calls[0]?.init?.headers);
    assert.equal(sentHeaders.get("x-custom"), "abc");
    assert.equal(sentHeaders.get("authorization"), null);
    assert.equal(sentHeaders.get("x-webagent-parents"), null);
    assert.equal(sentHeaders.get("x-client-op-id"), null);
    assert.ok(calls[0]?.init?.body instanceof Uint8Array);
    assert.deepEqual(
      Buffer.from(calls[0].init.body),
      Buffer.from('{"hello":1}'),
    );
    assert.equal(response.status, 503);
    assert.equal(response.bodyUsed, false);
    assert.equal(bodyPulled, false);
    await response.body?.cancel();

    // GET/HEAD omit body even if passed
    const getCalls: Array<RequestInit | undefined> = [];
    await sendSyncHttp(
      {
        url: "http://peer.example/api/v1/demo",
        method: "GET",
        body: rawBody,
        signal: controller.signal,
      },
      {
        fetch: async (_input, init) => {
          getCalls.push(init);
          return new Response(null, { status: 204 });
        },
      },
    );
    assert.equal(getCalls[0]?.body, undefined);
    assert.equal(getCalls[0]?.redirect, "error");

    // Rethrows transport errors unchanged without retry
    const boom = new TypeError("socket hang up");
    let errCalls = 0;
    await assert.rejects(
      sendSyncHttp(
        {
          url: "http://peer.example/api/v1/demo",
          method: "POST",
          signal: controller.signal,
        },
        {
          fetch: async () => {
            errCalls += 1;
            throw boom;
          },
        },
      ),
      (err) => err === boom,
    );
    assert.equal(errCalls, 1);
  });
});

function createVirtualClock() {
  let now = 0;
  let nextId = 1;
  const timers = new Map<number, { at: number; cb: () => void }>();
  const timer: SyncTimer = {
    setTimeout: (cb, ms) => {
      const id = nextId++;
      timers.set(id, { at: now + ms, cb });
      return id;
    },
    clearTimeout: (handle) => {
      timers.delete(handle as number);
    },
  };
  const flushMicrotasks = () =>
    new Promise<void>((resolve) => setImmediate(resolve));
  const advance = async (ms: number) => {
    await flushMicrotasks();
    const target = now + ms;
    for (;;) {
      let nextEntry: [number, { at: number; cb: () => void }] | undefined;
      for (const entry of timers.entries()) {
        if (
          entry[1].at <= target &&
          (!nextEntry || entry[1].at < nextEntry[1].at)
        ) {
          nextEntry = entry;
        }
      }
      if (!nextEntry) break;
      timers.delete(nextEntry[0]);
      now = nextEntry[1].at;
      nextEntry[1].cb();
      await flushMicrotasks();
    }
    now = target;
  };
  return { timer, advance, pendingCount: () => timers.size };
}

interface CapturedWireRequest {
  method: string;
  url: string;
  headers: Record<string, string | string[] | undefined>;
  rawBody: Buffer;
}

async function startWireCaptureServer(
  responder: (
    req: CapturedWireRequest,
    index: number,
  ) => { status: number; headers?: Record<string, string>; body?: string },
): Promise<{
  origin: string;
  captured: CapturedWireRequest[];
  close: () => Promise<void>;
}> {
  const captured: CapturedWireRequest[] = [];
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const entry: CapturedWireRequest = {
        method: req.method ?? "",
        url: req.url ?? "",
        headers: { ...req.headers },
        rawBody: Buffer.concat(chunks),
      };
      const index = captured.push(entry) - 1;
      const reply = responder(entry, index);
      res.writeHead(
        reply.status,
        reply.headers ?? { "Content-Type": "application/json" },
      );
      res.end(reply.body ?? "");
    });
  });
  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      resolve();
    });
  });
  const address = server.address();
  assert.ok(address && typeof address === "object");
  return {
    origin: `http://127.0.0.1:${address.port}`,
    captured,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((err) => {
          if (err) reject(err);
          else resolve();
        });
        server.closeAllConnections();
      }),
  };
}

describe("REST forwarding via shared/sync/http", () => {
  it("propagates disconnect and hop-timer signals to fetch and body read according to opId [regression guard]", async () => {
    // 1. Without clientOpId: caller disconnect aborts fetch signal and body read -> aborted.
    const clock1 = createVirtualClock();
    const caller1 = new AbortController();
    let observedSignal1: AbortSignal | undefined;
    const bodyAbortPromise = executeForwardHttpAttempt(
      {
        baseUrl: "http://peer.example",
        defaultTimeoutMs: FORWARD_REQUEST_TIMEOUT_MS,
        timer: clock1.timer,
        resolveToken: async () => "tok-1",
        fetchImpl: async (_input, init) => {
          observedSignal1 = init?.signal ?? undefined;
          assert.ok(observedSignal1);
          const stream = new ReadableStream<Uint8Array>(
            {
              pull() {
                return new Promise<void>((_resolve, reject) => {
                  observedSignal1!.addEventListener(
                    "abort",
                    () => {
                      reject(new Error("body aborted"));
                    },
                    { once: true },
                  );
                });
              },
            },
            { highWaterMark: 0 },
          );
          return new Response(stream, { status: 200 });
        },
      },
      {
        method: "GET",
        path: "/api/v1/tasks/t1/status",
        clientOpId: null,
        signal: caller1.signal,
      },
    );
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.ok(observedSignal1);
    assert.equal(observedSignal1.aborted, false);
    caller1.abort();
    assert.equal(observedSignal1.aborted, true);
    assert.deepEqual(await bodyAbortPromise, { kind: "aborted" });

    // 2. With clientOpId: caller disconnect during resolveToken aborts before fetch (0 fetches).
    const clock2 = createVirtualClock();
    const caller2 = new AbortController();
    let fetchCount2 = 0;
    const credAbortPromise = executeForwardHttpAttempt(
      {
        baseUrl: "http://peer.example",
        defaultTimeoutMs: FORWARD_REQUEST_TIMEOUT_MS,
        timer: clock2.timer,
        resolveToken: (signal) =>
          new Promise<string>((_resolve, reject) => {
            signal?.addEventListener(
              "abort",
              () => {
                reject(new Error("cred aborted"));
              },
              { once: true },
            );
          }),
        fetchImpl: async () => {
          fetchCount2 += 1;
          return new Response("{}", { status: 200 });
        },
      },
      {
        method: "POST",
        path: "/api/v1/tasks/t1/prompt",
        clientOpId: "op-cred-abort",
        signal: caller2.signal,
      },
    );
    await new Promise<void>((resolve) => setImmediate(resolve));
    caller2.abort();
    assert.deepEqual(await credAbortPromise, { kind: "aborted" });
    assert.equal(fetchCount2, 0);

    // 3. With clientOpId: caller disconnect AFTER resolveToken does NOT abort fetch/body signal.
    const clock3 = createVirtualClock();
    const caller3 = new AbortController();
    let observedSignal3: AbortSignal | undefined;
    let releaseBody3!: () => void;
    const keepGoingPromise = executeForwardHttpAttempt(
      {
        baseUrl: "http://peer.example",
        defaultTimeoutMs: FORWARD_REQUEST_TIMEOUT_MS,
        timer: clock3.timer,
        resolveToken: async () => "tok-3",
        fetchImpl: async (_input, init) => {
          observedSignal3 = init?.signal ?? undefined;
          const stream = new ReadableStream<Uint8Array>(
            {
              async pull(controller) {
                await new Promise<void>((resolve) => {
                  releaseBody3 = resolve;
                });
                controller.enqueue(new TextEncoder().encode('{"ok":true}'));
                controller.close();
              },
            },
            { highWaterMark: 0 },
          );
          return new Response(stream, { status: 200 });
        },
      },
      {
        method: "POST",
        path: "/api/v1/tasks/t1/prompt",
        clientOpId: "op-keep-going",
        signal: caller3.signal,
      },
    );
    await new Promise<void>((resolve) => setImmediate(resolve));
    caller3.abort();
    assert.equal(observedSignal3?.aborted, false);
    releaseBody3();
    const keptResult = await keepGoingPromise;
    assert.equal(keptResult.kind, "response");
    assert.equal(keptResult.status, 200);
    assert.equal(keptResult.body.toString("utf-8"), '{"ok":true}');

    // 4. Hop timer expiring during response body read aborts signal and returns timeout.
    const clock4 = createVirtualClock();
    let observedSignal4: AbortSignal | undefined;
    const bodyTimeoutPromise = executeForwardHttpAttempt(
      {
        baseUrl: "http://peer.example",
        defaultTimeoutMs: FORWARD_REQUEST_TIMEOUT_MS,
        timer: clock4.timer,
        resolveToken: async () => "tok-4",
        fetchImpl: async (_input, init) => {
          observedSignal4 = init?.signal ?? undefined;
          assert.ok(observedSignal4);
          const stream = new ReadableStream<Uint8Array>(
            {
              pull() {
                return new Promise<void>((_resolve, reject) => {
                  observedSignal4!.addEventListener(
                    "abort",
                    () => {
                      reject(new Error("body timeout"));
                    },
                    { once: true },
                  );
                });
              },
            },
            { highWaterMark: 0 },
          );
          return new Response(stream, { status: 200 });
        },
      },
      {
        method: "POST",
        path: "/api/v1/tasks/t1/prompt",
        clientOpId: "op-body-timeout",
      },
    );
    await clock4.advance(FORWARD_REQUEST_TIMEOUT_MS - 1);
    assert.ok(observedSignal4);
    assert.equal(observedSignal4.aborted, false);
    await clock4.advance(1);
    assert.equal(observedSignal4.aborted, true);
    const bodyTimeoutResult = await bodyTimeoutPromise;
    assert.equal(bodyTimeoutResult.kind, "timeout");
  });

  it("preserves exact wire bytes, default Content-Type, and REST relay Cache-Control: no-store [regression guard]", async () => {
    const capture = await startWireCaptureServer((_req, idx) => ({
      status: 200,
      headers: {
        "Content-Type": "application/json",
        ...(idx === 0 ? { "Cache-Control": "no-store" } : {}),
      },
      body: '{"ok":true}',
    }));
    const ownerDir = mkdtempSync(join(tmpdir(), "webagent-files-owner-"));
    const hubDir = mkdtempSync(join(tmpdir(), "webagent-files-hub-"));
    const owner = await createCancelNode(ownerDir);
    const hub = await createCancelNode(hubDir);
    let ownerServer: Awaited<ReturnType<typeof startHttpServer>> | undefined;
    let hubServer: Awaited<ReturnType<typeof startHttpServer>> | undefined;
    try {
      // Exact raw bytes with non-canonical spacing + omitted contentType -> application/json default
      const rawNonCanonical = Buffer.from(' { "b" : 1 , "a" : 2 } ');
      const res1 = await executeForwardHttpAttempt(
        {
          baseUrl: capture.origin,
          defaultTimeoutMs: FORWARD_REQUEST_TIMEOUT_MS,
          resolveToken: async () => "tok-wire",
          fetchImpl: globalThis.fetch,
        },
        {
          method: "POST",
          path: "/api/v1/tasks/t1/prompt?x=1",
          body: rawNonCanonical,
          parentsScope: "r1",
          clientOpId: "op-raw-1",
        },
      );
      assert.equal(res1.kind, "response");
      assert.equal(res1.cacheControl, "no-store");
      assert.equal(capture.captured[0]?.method, "POST");
      assert.equal(capture.captured[0]?.url, "/api/v1/tasks/t1/prompt?x=1");
      assert.equal(
        capture.captured[0]?.headers.authorization,
        "Bearer tok-wire",
      );
      assert.equal(capture.captured[0]?.headers["x-webagent-parents"], "r1");
      assert.equal(capture.captured[0]?.headers["x-client-op-id"], "op-raw-1");
      assert.equal(
        capture.captured[0]?.headers["content-type"],
        "application/json",
      );
      assert.deepEqual(capture.captured[0]?.rawBody, rawNonCanonical);

      // Explicit contentType preserved; absent parentsScope/opId omitted
      await executeForwardHttpAttempt(
        {
          baseUrl: capture.origin,
          defaultTimeoutMs: FORWARD_REQUEST_TIMEOUT_MS,
          resolveToken: async () => "tok-wire",
          fetchImpl: globalThis.fetch,
        },
        {
          method: "POST",
          path: "/api/v1/tasks/t1/prompt",
          body: Buffer.from("plain-bytes"),
          contentType: "text/plain; charset=utf-8",
          clientOpId: null,
        },
      );
      assert.equal(
        capture.captured[1]?.headers["content-type"],
        "text/plain; charset=utf-8",
      );
      assert.equal(
        capture.captured[1]?.headers["x-webagent-parents"],
        undefined,
      );
      assert.equal(capture.captured[1]?.headers["x-client-op-id"], undefined);
      assert.deepEqual(
        capture.captured[1]?.rawBody,
        Buffer.from("plain-bytes"),
      );

      // End-to-end REST relay Cache-Control: no-store on GET /api/v1/files/info|list?host=
      const sampleFile = join(ownerDir, "hello.txt");
      writeFileSync(sampleFile, "hi\n", "utf8");
      ownerServer = await startHttpServer(
        createRequestHandler({
          attachmentSecret: Buffer.alloc(32, 3),
          store: owner.store,
          tasks: owner.tasks,
          sseManager: Object.assign(new SseManager(), { broadcast() {} }),
          publicDir: ownerDir,
          dataDir: ownerDir,
          limits: { bash_output: 1024, image_upload: 1024 },
          authStore: owner.authStore,
        }),
      );
      const hubRegistry = new HostRegistry(
        { "owner-1": { url: ownerServer.origin, token: owner.hostToken } },
        { listLinks: () => [] },
      );
      hubServer = await startHttpServer(
        createRequestHandler({
          attachmentSecret: Buffer.alloc(32, 4),
          store: hub.store,
          tasks: hub.tasks,
          hostRegistry: hubRegistry,
          sseManager: Object.assign(new SseManager(), { broadcast() {} }),
          publicDir: hubDir,
          dataDir: hubDir,
          limits: { bash_output: 1024, image_upload: 1024 },
          authStore: hub.authStore,
        }),
      );

      for (const path of [
        `/api/v1/files/info?host=owner-1&path=${encodeURIComponent(sampleFile)}`,
        `/api/v1/files/list?host=owner-1&path=${encodeURIComponent(ownerDir)}`,
      ]) {
        const relayRes: Response = await fetch(`${hubServer.origin}${path}`, {
          headers: { Authorization: `Bearer ${hub.userToken}` },
        });
        assert.equal(relayRes.status, 200);
        assert.equal(relayRes.headers.get("cache-control"), "no-store");
      }
    } finally {
      await hubServer?.close();
      await ownerServer?.close();
      await capture.close();
      hub.store.close();
      owner.store.close();
      rmSync(hubDir, { recursive: true, force: true });
      rmSync(ownerDir, { recursive: true, force: true });
    }
  });
});

describe("link outbox read and push via shared/sync/http", () => {
  it("outbox read runs credential under feed signal, starts 8s timer after credential, skips body on 401/403, and maps 2xx body abort to invalid_response [regression guard]", async () => {
    // 1. Credential resolution uses feed signal (NOT 8s timer); 8s timer starts AFTER credential resolves.
    const clock1 = createVirtualClock();
    let observedSignal: AbortSignal | undefined;
    let releaseFetch!: () => void;
    const conn1 = new HostConnection(
      {
        url: "http://owner.example",
        token:
          "!node -e \"setTimeout(() => process.stdout.write('tok-delayed'), 60)\"",
      },
      {
        timer: clock1.timer,
        fetch: async (_input, init) => {
          observedSignal = init?.signal ?? undefined;
          await new Promise<void>((resolve) => {
            releaseFetch = resolve;
          });
          return new Response(JSON.stringify({ entries: [] }), { status: 200 });
        },
      },
    );
    const feed1 = new AbortController();
    const readPromise1 = conn1.feedTransport().read(0, feed1.signal);
    // Advance virtual clock by 20s while credential command is still running (timer must not have started yet!)
    await clock1.advance(20_000);
    assert.equal(clock1.pendingCount(), 0);
    // Wait until token command resolves and fetch starts
    while (!observedSignal) {
      await new Promise<void>((resolve) => setTimeout(resolve, 10));
    }
    assert.equal(observedSignal.aborted, false);
    // Independent 8s timer now active: not aborted at 7999ms, aborted at 8000ms
    await clock1.advance(7_999);
    assert.equal(observedSignal.aborted, false);
    await clock1.advance(1);
    assert.equal(observedSignal.aborted, true);
    releaseFetch();
    assert.deepEqual(await readPromise1, []);

    // 2. Non-2xx (401 and 403) reports unauthorized WITHOUT consuming the response body stream.
    for (const status of [401, 403]) {
      let bodyPulled = false;
      let capturedRes: Response | undefined;
      const conn = new HostConnection(
        { url: "http://owner.example", token: "tok" },
        {
          fetch: async () => {
            const stream = new ReadableStream<Uint8Array>(
              {
                pull(controller) {
                  bodyPulled = true;
                  controller.enqueue(new TextEncoder().encode("forbidden"));
                  controller.close();
                },
              },
              { highWaterMark: 0 },
            );
            capturedRes = new Response(stream, { status });
            return capturedRes;
          },
        },
      );
      await assert.rejects(
        conn.feedTransport().read(0, new AbortController().signal),
        (err) =>
          err instanceof HostConnectionFailure && err.reason === "unauthorized",
      );
      assert.equal(bodyPulled, false);
      assert.ok(capturedRes);
      assert.equal(capturedRes.bodyUsed, false);
      await capturedRes.body?.cancel();
    }

    // 3. 2xx whose body stream fails or aborts mid-read -> HostConnectionFailure("invalid_response").
    const abortingConn = new HostConnection(
      { url: "http://owner.example", token: "tok" },
      {
        fetch: async () => {
          const stream = new ReadableStream<Uint8Array>(
            {
              pull() {
                return Promise.reject(new Error("stream reset mid-body"));
              },
            },
            { highWaterMark: 0 },
          );
          return new Response(stream, { status: 200 });
        },
      },
    );
    await assert.rejects(
      abortingConn.feedTransport().read(0, new AbortController().signal),
      (err) =>
        err instanceof HostConnectionFailure &&
        err.reason === "invalid_response",
    );

    // 4. Exact wire bytes for readLinkOutbox.
    const capture = await startWireCaptureServer(() => ({
      status: 200,
      body: JSON.stringify({ entries: [] }),
    }));
    try {
      const wireConn = new HostConnection({
        url: capture.origin,
        token: "tok-outbox",
      });
      assert.deepEqual(
        await wireConn.feedTransport().read(42, new AbortController().signal),
        [],
      );
      assert.equal(capture.captured.length, 1);
      assert.equal(capture.captured[0]?.method, "GET");
      assert.equal(
        capture.captured[0]?.url,
        "/api/v1/link/outbox?after=42&limit=100",
      );
      assert.equal(
        capture.captured[0]?.headers.authorization,
        "Bearer tok-outbox",
      );
      assert.equal(capture.captured[0]?.headers["x-client-op-id"], undefined);
      assert.equal(capture.captured[0]?.headers["content-type"], undefined);
      assert.equal(capture.captured[0]?.rawBody.length, 0);
    } finally {
      await capture.close();
    }
  });

  it("link push resolves credential under attempt signal, forwards exact signal to fetch, handles non-JSON body as null, and preserves wire bytes [regression guard]", async () => {
    // 1. Credential resolution bounded by sendSyncRequest attempt signal -> unknown on timeout.
    const clock1 = createVirtualClock();
    let fetchCalled = false;
    const slowCredConn = new HostConnection(
      {
        url: "http://owner.example",
        token: '!node -e "setTimeout(() => {}, 10000)"',
      },
      {
        fetch: async () => {
          fetchCalled = true;
          return new Response("{}", { status: 202 });
        },
      },
    );
    const slowPushPromise = sendSyncRequest({
      opId: "op-push-timeout",
      request: { kind: "test" },
      timeoutMs: 8_000,
      transport: slowCredConn.pushTransport(),
      timer: clock1.timer,
    });
    await clock1.advance(8_000);
    const slowPushResult = await slowPushPromise;
    assert.equal(slowPushResult.kind, "unknown");
    assert.equal(fetchCalled, false);

    // 2. Exact attempt signal forwarded to fetch (aborts in-flight fetch on 8s timeout); non-JSON body returns null without bodyMalformed.
    const clock2 = createVirtualClock();
    let observedPushSignal: AbortSignal | undefined;
    const hangingPushConn = new HostConnection(
      { url: "http://owner.example", token: "tok-push" },
      {
        fetch: async (_input, init) => {
          observedPushSignal = init?.signal ?? undefined;
          return new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener(
              "abort",
              () => {
                reject(new Error("push aborted"));
              },
              { once: true },
            );
          });
        },
      },
    );
    const hangingPushPromise = sendSyncRequest({
      opId: "op-push-hang",
      request: { kind: "ping" },
      timeoutMs: 8_000,
      transport: hangingPushConn.pushTransport(),
      timer: clock2.timer,
    });
    await clock2.advance(7_999);
    assert.ok(observedPushSignal);
    assert.equal(observedPushSignal.aborted, false);
    await clock2.advance(1);
    assert.equal(observedPushSignal.aborted, true);
    assert.equal((await hangingPushPromise).kind, "unknown");

    const pushConn = new HostConnection(
      { url: "http://owner.example", token: "tok-push" },
      {
        fetch: async () => new Response("not-json", { status: 202 }),
      },
    );
    const nonJsonOutcome = await sendSyncRequest({
      opId: "op-push-nonjson",
      request: { kind: "ping" },
      timeoutMs: 8_000,
      transport: pushConn.pushTransport(),
      timer: createVirtualClock().timer,
    });
    assert.deepEqual(nonJsonOutcome, {
      kind: "success",
      status: 202,
      body: null,
    });

    // 3. Exact wire bytes against capture server.
    const capture = await startWireCaptureServer(() => ({
      status: 202,
      body: JSON.stringify({ accepted: true }),
    }));
    try {
      const payload = {
        id: "entry-1",
        category: "message",
        data: { body: "hi" },
      };
      const wireConn = new HostConnection({
        url: capture.origin,
        token: "tok-push-wire",
      });
      const res = await sendSyncRequest({
        opId: "op-push-wire",
        request: payload,
        timeoutMs: 8_000,
        transport: wireConn.pushTransport(),
        timer: createVirtualClock().timer,
      });
      assert.equal(res.kind, "success");
      assert.equal(capture.captured.length, 1);
      assert.equal(capture.captured[0]?.method, "POST");
      assert.equal(capture.captured[0]?.url, "/api/v1/link/entries");
      assert.equal(
        capture.captured[0]?.headers.authorization,
        "Bearer tok-push-wire",
      );
      assert.equal(
        capture.captured[0]?.headers["x-client-op-id"],
        "op-push-wire",
      );
      assert.equal(
        capture.captured[0]?.headers["content-type"],
        "application/json",
      );
      assert.deepEqual(
        capture.captured[0]?.rawBody,
        Buffer.from(JSON.stringify(payload)),
      );
    } finally {
      await capture.close();
    }
  });
});
