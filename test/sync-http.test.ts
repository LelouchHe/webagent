import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type RequestListener } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { DirectoryError, TaskRemoteCancelError } from "../src/api/index.ts";
import { AuthStore } from "../src/auth-store.ts";
import { ExecutionAuthority } from "../src/execution-authority.ts";
import {
  createTaskRouter,
  executeForwardHttpAttempt,
  HostConnection,
  HostConnectionFailure,
  HostRegistry,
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

interface CapturedWire {
  method: string;
  url: string;
  headers: Record<string, string | string[] | undefined>;
  rawBody: Buffer;
}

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
  const tick = () => new Promise<void>((r) => setImmediate(r));
  const advance = async (ms: number) => {
    await tick();
    const target = now + ms;
    for (;;) {
      let next: [number, { at: number; cb: () => void }] | undefined;
      for (const e of timers.entries()) {
        if (e[1].at <= target && (!next || e[1].at < next[1].at)) next = e;
      }
      if (!next) break;
      timers.delete(next[0]);
      now = next[1].at;
      next[1].cb();
      await tick();
    }
    now = target;
  };
  return { timer, advance, pendingCount: () => timers.size };
}

function stalledBodyResponse(signal: AbortSignal, status = 200): Response {
  const stream = new ReadableStream<Uint8Array>(
    {
      pull() {
        return new Promise<void>((_resolve, reject) => {
          const fail = () => {
            reject(new Error("body aborted"));
          };
          if (signal.aborted) fail();
          else signal.addEventListener("abort", fail, { once: true });
        });
      },
    },
    { highWaterMark: 0 },
  );
  return new Response(stream, { status });
}

function abortableHang(signal?: AbortSignal): Promise<never> {
  return new Promise<never>((_resolve, reject) => {
    const fail = () => {
      reject(new Error("aborted"));
    };
    if (signal?.aborted) fail();
    else signal?.addEventListener("abort", fail, { once: true });
  });
}

async function startServer(
  handler: RequestListener,
): Promise<{ origin: string; close: () => Promise<void> }> {
  const server = createServer(handler);
  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      resolve();
    });
  });
  const addr = server.address();
  assert.ok(addr && typeof addr === "object");
  return {
    origin: `http://127.0.0.1:${addr.port}`,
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

async function startWireCapture(
  responder: (
    req: CapturedWire,
    idx: number,
  ) => { status: number; headers?: Record<string, string>; body?: string },
) {
  const captured: CapturedWire[] = [];
  const srv = await startServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const entry: CapturedWire = {
        method: req.method ?? "",
        url: req.url ?? "",
        headers: { ...req.headers },
        rawBody: Buffer.concat(chunks),
      };
      const reply = responder(entry, captured.push(entry) - 1);
      res.writeHead(
        reply.status,
        reply.headers ?? { "Content-Type": "application/json" },
      );
      res.end(reply.body ?? "");
    });
  });
  return { ...srv, captured };
}

async function createNode(dir: string) {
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
      if (data.kind === "task_cancel")
        cancelNotices.push({ taskId: row.task_id, ...data });
    }
  });
  return { store, root, tasks, authStore, userToken, hostToken, cancelNotices };
}

describe("TaskHost.cancel user remote branch unreachability", () => {
  it("routes hub REST POST /api/v1/tasks/:id/cancel via taskRouter without entering hub TaskHost.cancel [regression guard]", async () => {
    const ownerDir = mkdtempSync(join(tmpdir(), "webagent-unreach-o-"));
    const hubDir = mkdtempSync(join(tmpdir(), "webagent-unreach-h-"));
    const owner = await createNode(ownerDir);
    const hub = await createNode(hubDir);
    let ownerSrv: Awaited<ReturnType<typeof startServer>> | undefined;
    let hubSrv: Awaited<ReturnType<typeof startServer>> | undefined;
    try {
      hub.store.createTask("p1", hubDir, "auto", "pi", "s-p1", hub.root.id, {
        title: "Hub Parent",
      });
      hub.store.createTask("p-soft", hubDir, "auto", "pi", "s-ps", hub.root.id);
      hub.store.recordRemoteChild("p1", "r1", "owner-1");
      hub.store.recordRemoteChild("p-soft", "r-soft", "owner-1");
      hub.store.insertSharePreview({
        token: "sh",
        taskId: "p-soft",
        snapshotSeq: 0,
      });
      hub.store.activateShare("sh", {});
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

      const mkHandler = (
        node: Awaited<ReturnType<typeof createNode>>,
        dir: string,
        extra: {
          taskOps?: ReturnType<typeof createLocalTaskOps>;
          hostRegistry?: HostRegistry;
        } = {},
      ) =>
        createRequestHandler({
          attachmentSecret: Buffer.alloc(32, 1),
          store: node.store,
          tasks: node.tasks,
          sseManager: Object.assign(new SseManager(), { broadcast() {} }),
          publicDir: dir,
          dataDir: dir,
          limits: { bash_output: 1024, image_upload: 1024 },
          authStore: node.authStore,
          ...extra,
        });

      ownerSrv = await startServer((req, res) => {
        void mkHandler(owner, ownerDir)(req, res);
      });
      const hubRegistry = new HostRegistry(
        { "owner-1": { url: ownerSrv.origin, token: owner.hostToken } },
        {
          listLinks: () =>
            hub.store.listRemoteChildren().map((r) => ({
              localTaskId: r.local_task_id,
              remoteTaskId: r.remote_task_id,
              host: r.remote_host,
            })),
        },
      );
      const rawOps = createLocalTaskOps({
        store: hub.store,
        tasks: hub.tasks,
        remote: hubRegistry,
      });
      let hubCancelCalls = 0;
      const hubTaskOps = {
        ...rawOps,
        cancel: async (cmd: Parameters<typeof rawOps.cancel>[0]) => {
          hubCancelCalls += 1;
          return rawOps.cancel(cmd);
        },
      };
      const hubHandler = mkHandler(hub, hubDir, {
        taskOps: hubTaskOps,
        hostRegistry: hubRegistry,
      });
      hubSrv = await startServer((req, res) => {
        void hubHandler(req, res);
      });

      // Live remote child -> forwarded to owner; hub TaskHost.cancel never entered
      const r1Res = await fetch(`${hubSrv.origin}/api/v1/tasks/r1/cancel`, {
        method: "POST",
        headers: { Authorization: `Bearer ${hub.userToken}` },
      });
      assert.equal(r1Res.status, 200);
      assert.deepEqual(await r1Res.json(), { ok: true, status: "idle" });
      assert.equal(hubCancelCalls, 0);

      // Soft-deleted parent child & missing -> 404 task_not_routed; never enters TaskHost.cancel
      for (const id of ["r-soft", "missing"]) {
        const res: Response = await fetch(
          `${hubSrv.origin}/api/v1/tasks/${id}/cancel`,
          {
            method: "POST",
            headers: { Authorization: `Bearer ${hub.userToken}` },
          },
        );
        assert.equal(res.status, 404);
        assert.deepEqual(await res.json(), {
          error: "Task not found",
          code: "task_not_routed",
        });
      }
      assert.equal(hubCancelCalls, 0);

      // Local task -> enters hub TaskHost.cancel once
      const localRes = await fetch(`${hubSrv.origin}/api/v1/tasks/p1/cancel`, {
        method: "POST",
        headers: { Authorization: `Bearer ${hub.userToken}` },
      });
      assert.equal(localRes.status, 200);
      assert.equal(hubCancelCalls, 1);

      // Owner agent-actor cancel still writes target audit row
      const auditRes = await fetch(
        `${ownerSrv.origin}/api/v1/tasks/r1/cancel`,
        {
          method: "POST",
          headers: {
            Authorization: `Bearer ${owner.hostToken}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            kind: "agent",
            reason: "peer audit",
            sourceLabel: "Hub Parent",
          }),
        },
      );
      assert.equal(auditRes.status, 200);
      assert.equal(owner.cancelNotices.length, 1);
      assert.equal(owner.cancelNotices[0]?.role, "target");

      // End-to-end REST relay Cache-Control: no-store on files/info|list?host=
      const sampleFile = join(ownerDir, "hello.txt");
      writeFileSync(sampleFile, "hi\n", "utf8");
      for (const path of [
        `/api/v1/files/info?host=owner-1&path=${encodeURIComponent(sampleFile)}`,
        `/api/v1/files/list?host=owner-1&path=${encodeURIComponent(ownerDir)}`,
      ]) {
        const relayRes: Response = await fetch(`${hubSrv.origin}${path}`, {
          headers: { Authorization: `Bearer ${hub.userToken}` },
        });
        assert.equal(relayRes.status, 200);
        assert.equal(relayRes.headers.get("cache-control"), "no-store");
      }
    } finally {
      await hubSrv?.close();
      await ownerSrv?.close();
      hub.store.close();
      owner.store.close();
      rmSync(hubDir, { recursive: true, force: true });
      rmSync(ownerDir, { recursive: true, force: true });
    }
  });
});

describe("shared/sync/http primitive", () => {
  it("sends one raw HTTP request with fixed redirect:error, exact signal, unread Response, and no retry [behavior proof]", async () => {
    const calls: Array<{ url: string; init: RequestInit | undefined }> = [];
    let bodyPulled = false;
    const stream = new ReadableStream<Uint8Array>(
      {
        pull(ctrl) {
          bodyPulled = true;
          ctrl.enqueue(new TextEncoder().encode('{"ok":true}'));
          ctrl.close();
        },
      },
      { highWaterMark: 0 },
    );
    const ac = new AbortController();
    const rawBody = new TextEncoder().encode('{"hello":1}');
    const res = await sendSyncHttp(
      {
        url: "http://peer.example/api/v1/demo?a=1",
        method: "POST",
        headers: new Headers({ "X-Custom": "abc" }),
        body: rawBody,
        signal: ac.signal,
      },
      {
        fetch: async (input, init) => {
          calls.push({
            url:
              typeof input === "string"
                ? input
                : input instanceof URL
                  ? input.href
                  : input.url,
            init,
          });
          return new Response(stream, { status: 503 });
        },
      },
    );

    assert.equal(calls.length, 1);
    assert.equal(calls[0]?.init?.redirect, "error");
    assert.equal(calls[0]?.init?.signal, ac.signal);
    const h = new Headers(calls[0]?.init?.headers);
    assert.equal(h.get("x-custom"), "abc");
    assert.equal(h.get("authorization"), null);
    assert.equal(h.get("x-webagent-parents"), null);
    assert.ok(calls[0]?.init?.body instanceof Uint8Array);
    assert.deepEqual(
      Buffer.from(calls[0].init.body),
      Buffer.from('{"hello":1}'),
    );
    assert.equal(res.status, 503);
    assert.equal(res.bodyUsed, false);
    assert.equal(bodyPulled, false);
    await res.body?.cancel();

    let getBody: BodyInit | null | undefined = "sentinel";
    await sendSyncHttp(
      {
        url: "http://peer.example/x",
        method: "GET",
        body: rawBody,
        signal: ac.signal,
      },
      {
        fetch: async (_i, init) => {
          getBody = init?.body;
          return new Response(null, { status: 204 });
        },
      },
    );
    assert.equal(getBody, undefined);

    const boom = new TypeError("socket hang up");
    let errCalls = 0;
    await assert.rejects(
      sendSyncHttp(
        { url: "http://peer.example/x", method: "POST", signal: ac.signal },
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

describe("REST forwarding via shared/sync/http", () => {
  it("keeps response_too_large terminal after an earlier candidate failure [regression guard]", async () => {
    const router = createTaskRouter({
      local: {
        resolveTarget: () => ({ kind: "miss" }),
        hasCandidateEdges: () => false,
      },
      remote: {
        async forwardHttpRequest(host) {
          return host === "bad"
            ? { kind: "timeout", reason: "stalled" }
            : {
                kind: "response",
                status: 502,
                contentType: "application/json",
                body: Buffer.from(
                  JSON.stringify({
                    error: "Upstream response exceeded the relay limit",
                    code: "response_too_large",
                  }),
                ),
              };
        },
      },
    });
    const result = await router.forwardRequest({
      method: "GET",
      url: "/api/v1/files/content?sig=s&exp=1",
      clientOpId: null,
      edges: [
        {
          host: "bad",
          remoteTaskId: "root",
          localParentTaskId: "root",
        },
        {
          host: "owner",
          remoteTaskId: "root",
          localParentTaskId: "root",
        },
      ],
    });
    assert.equal(result.kind, "terminal");
    assert.equal(result.status, 502);
    assert.equal(
      JSON.parse(result.body.toString("utf8")).code,
      "response_too_large",
    );
  });

  it("propagates disconnect and 30s hop-timer signals to fetch and body read according to opId [regression guard]", async () => {
    // 1. Without opId: disconnect aborts fetch signal and body read -> aborted
    const caller1 = new AbortController();
    let sig1: AbortSignal | undefined;
    const p1 = executeForwardHttpAttempt(
      {
        baseUrl: "http://peer.example",
        defaultTimeoutMs: 30_000,
        timer: createVirtualClock().timer,
        resolveToken: async () => "tok",
        fetchImpl: async (_i, init) => {
          sig1 = init?.signal ?? undefined;
          assert.ok(sig1);
          return stalledBodyResponse(sig1);
        },
      },
      {
        method: "GET",
        path: "/api/v1/tasks/t1/status",
        clientOpId: null,
        signal: caller1.signal,
      },
    );
    await new Promise<void>((r) => setImmediate(r));
    assert.ok(sig1 && !sig1.aborted);
    caller1.abort();
    assert.equal(sig1.aborted, true);
    assert.deepEqual(await p1, { kind: "aborted" });

    // 2. With opId: disconnect during resolveToken aborts with 0 fetches
    const caller2 = new AbortController();
    let fetches2 = 0;
    const p2 = executeForwardHttpAttempt(
      {
        baseUrl: "http://peer.example",
        defaultTimeoutMs: 30_000,
        timer: createVirtualClock().timer,
        resolveToken: (sig) => abortableHang(sig),
        fetchImpl: async () => {
          fetches2 += 1;
          return new Response("{}", { status: 200 });
        },
      },
      {
        method: "POST",
        path: "/api/v1/tasks/t1/prompt",
        clientOpId: "op-1",
        signal: caller2.signal,
      },
    );
    await new Promise<void>((r) => setImmediate(r));
    caller2.abort();
    assert.deepEqual(await p2, { kind: "aborted" });
    assert.equal(fetches2, 0);

    // 3. With opId: disconnect after resolveToken does NOT abort fetch/body; hop timer aborts body at 30s
    const clock3 = createVirtualClock();
    const caller3 = new AbortController();
    let sig3: AbortSignal | undefined;
    const p3 = executeForwardHttpAttempt(
      {
        baseUrl: "http://peer.example",
        defaultTimeoutMs: 30_000,
        timer: clock3.timer,
        resolveToken: async () => "tok",
        fetchImpl: async (_i, init) => {
          sig3 = init?.signal ?? undefined;
          assert.ok(sig3);
          return stalledBodyResponse(sig3);
        },
      },
      {
        method: "POST",
        path: "/api/v1/tasks/t1/prompt",
        clientOpId: "op-keep",
        signal: caller3.signal,
      },
    );
    await new Promise<void>((r) => setImmediate(r));
    caller3.abort();
    assert.ok(sig3 && !sig3.aborted);
    await clock3.advance(29_999);
    assert.equal(sig3.aborted, false);
    await clock3.advance(1);
    assert.equal(sig3.aborted, true);
    assert.equal((await p3).kind, "timeout");
  });

  it("preserves exact raw wire bytes and default vs explicit Content-Type [regression guard]", async () => {
    const capture = await startWireCapture((_r, idx) => ({
      status: 200,
      headers: {
        "Content-Type": "application/json",
        "Content-Disposition": 'inline; filename="owner.json"',
        "X-Content-Type-Options": "nosniff",
        "Content-Security-Policy": "default-src 'none'",
        ...(idx === 0 ? { "Cache-Control": "no-store" } : {}),
      },
      body: '{"ok":true}',
    }));
    try {
      const raw = Buffer.from(' { "b" : 1 , "a" : 2 } ');
      const res1 = await executeForwardHttpAttempt(
        {
          baseUrl: capture.origin,
          defaultTimeoutMs: 30_000,
          resolveToken: async () => "tok-wire",
          fetchImpl: globalThis.fetch,
        },
        {
          method: "POST",
          path: "/api/v1/tasks/t1/prompt?x=1",
          body: raw,
          parentsScope: "r1",
          clientOpId: "op-raw-1",
        },
      );
      assert.equal(res1.kind, "response");
      assert.equal(res1.cacheControl, "no-store");
      assert.equal(res1.contentDisposition, 'inline; filename="owner.json"');
      assert.equal(res1.xContentTypeOptions, "nosniff");
      assert.equal(res1.contentSecurityPolicy, "default-src 'none'");
      assert.equal(
        capture.captured[0]?.headers["content-type"],
        "application/json",
      );
      assert.equal(capture.captured[0]?.headers["x-webagent-parents"], "r1");
      assert.equal(capture.captured[0]?.headers["x-client-op-id"], "op-raw-1");
      assert.deepEqual(capture.captured[0]?.rawBody, raw);

      await executeForwardHttpAttempt(
        {
          baseUrl: capture.origin,
          defaultTimeoutMs: 30_000,
          resolveToken: async () => "tok-wire",
          fetchImpl: globalThis.fetch,
        },
        {
          method: "POST",
          path: "/api/v1/tasks/t1/prompt",
          body: Buffer.from("plain"),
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
      assert.deepEqual(capture.captured[1]?.rawBody, Buffer.from("plain"));
    } finally {
      await capture.close();
    }
  });
});

describe("link outbox read and push via shared/sync/http", () => {
  it("outbox read runs credential under feed signal, enforces 8s deadline across fetch and body read, skips body on 401/403, and preserves wire bytes [regression guard]", async () => {
    // 1. Credential runs under feed signal (no 8s timer yet); independent 8s timer starts after credential
    const clock1 = createVirtualClock();
    let sig1: AbortSignal | undefined;
    let markStarted!: () => void;
    const started1 = new Promise<void>((r) => {
      markStarted = r;
    });
    let releaseFetch1!: () => void;
    const conn1 = new HostConnection(
      {
        url: "http://owner.example",
        token: "!node -e \"setTimeout(() => process.stdout.write('tok'), 50)\"",
      },
      {
        timer: clock1.timer,
        fetch: async (_i, init) => {
          sig1 = init?.signal ?? undefined;
          markStarted();
          await new Promise<void>((r) => {
            releaseFetch1 = r;
          });
          return new Response(JSON.stringify({ entries: [] }), { status: 200 });
        },
      },
    );
    const read1 = conn1.feedTransport().read(0, new AbortController().signal);
    await clock1.advance(20_000);
    assert.equal(clock1.pendingCount(), 0);
    await Promise.race([
      started1,
      read1.then(() => {
        throw new Error("outbox read resolved before fetch");
      }),
    ]);
    assert.ok(sig1 && !sig1.aborted);
    await clock1.advance(7_999);
    assert.equal(sig1.aborted, false);
    await clock1.advance(1);
    assert.equal(sig1.aborted, true);
    releaseFetch1();
    assert.deepEqual(await read1, []);

    // 2. Stalled 200 body read fails as invalid_response when 8s timer expires
    const clockBody = createVirtualClock();
    const feedBody = new AbortController();
    let bodySig: AbortSignal | undefined;
    const bodyConn = new HostConnection(
      { url: "http://owner.example", token: "tok" },
      {
        timer: clockBody.timer,
        fetch: async (_i, init) => {
          bodySig = init?.signal ?? undefined;
          assert.ok(bodySig);
          return stalledBodyResponse(bodySig, 200);
        },
      },
    );
    const bodyCheck = assert.rejects(
      bodyConn.feedTransport().read(0, feedBody.signal),
      (err) =>
        err instanceof HostConnectionFailure &&
        err.reason === "invalid_response",
    );
    try {
      await clockBody.advance(7_999);
      assert.ok(bodySig);
      assert.equal(bodySig.aborted, false);
      await clockBody.advance(1);
      assert.equal(bodySig.aborted, true);
      await bodyCheck;
    } finally {
      feedBody.abort();
    }

    // 3. 401/403 reports unauthorized without pulling body stream
    for (const status of [401, 403]) {
      let bodyPulled = false;
      let resRef: Response | undefined;
      const conn = new HostConnection(
        { url: "http://owner.example", token: "tok" },
        {
          fetch: async () => {
            const stream = new ReadableStream<Uint8Array>(
              {
                pull(ctrl) {
                  bodyPulled = true;
                  ctrl.enqueue(new TextEncoder().encode("nope"));
                  ctrl.close();
                },
              },
              { highWaterMark: 0 },
            );
            resRef = new Response(stream, { status });
            return resRef;
          },
        },
      );
      await assert.rejects(
        conn.feedTransport().read(0, new AbortController().signal),
        (err) =>
          err instanceof HostConnectionFailure && err.reason === "unauthorized",
      );
      assert.equal(bodyPulled, false);
      assert.ok(resRef && !resRef.bodyUsed);
      await resRef.body?.cancel();
    }

    // 4. Exact wire bytes for readLinkOutbox and pushTransport
    const capture = await startWireCapture((req) =>
      req.method === "GET"
        ? { status: 200, body: JSON.stringify({ entries: [] }) }
        : { status: 202, body: JSON.stringify({ accepted: true }) },
    );
    try {
      const wireConn = new HostConnection({
        url: capture.origin,
        token: "tok-link",
      });
      assert.deepEqual(
        await wireConn.feedTransport().read(42, new AbortController().signal),
        [],
      );
      const payload = { id: "e1", category: "message", data: { body: "hi" } };
      const pushRes = await sendSyncRequest({
        opId: "op-push-1",
        request: payload,
        timeoutMs: 8_000,
        transport: wireConn.pushTransport(),
        timer: createVirtualClock().timer,
      });
      assert.equal(pushRes.kind, "success");
      assert.equal(capture.captured[0]?.method, "GET");
      assert.equal(
        capture.captured[0]?.url,
        "/api/v1/link/outbox?after=42&limit=100",
      );
      assert.equal(capture.captured[0]?.headers["x-client-op-id"], undefined);
      assert.equal(capture.captured[0]?.headers["content-type"], undefined);
      assert.equal(capture.captured[0]?.rawBody.length, 0);
      assert.equal(capture.captured[1]?.method, "POST");
      assert.equal(capture.captured[1]?.url, "/api/v1/link/entries");
      assert.equal(capture.captured[1]?.headers["x-client-op-id"], "op-push-1");
      assert.equal(
        capture.captured[1]?.headers["content-type"],
        "application/json",
      );
      assert.deepEqual(
        capture.captured[1]?.rawBody,
        Buffer.from(JSON.stringify(payload)),
      );
    } finally {
      await capture.close();
    }
  });

  it("link push forwards attempt signal to fetch and decodes non-JSON body as null [regression guard]", async () => {
    const clock = createVirtualClock();
    let sig: AbortSignal | undefined;
    const hangConn = new HostConnection(
      { url: "http://owner.example", token: "tok" },
      {
        fetch: async (_i, init) => {
          sig = init?.signal ?? undefined;
          return abortableHang(sig);
        },
      },
    );
    const p = sendSyncRequest({
      opId: "op-hang",
      request: { kind: "ping" },
      timeoutMs: 8_000,
      transport: hangConn.pushTransport(),
      timer: clock.timer,
    });
    await clock.advance(7_999);
    assert.ok(sig && !sig.aborted);
    await clock.advance(1);
    assert.equal(sig.aborted, true);
    assert.equal((await p).kind, "unknown");

    const nonJsonConn = new HostConnection(
      { url: "http://owner.example", token: "tok" },
      { fetch: async () => new Response("not-json", { status: 202 }) },
    );
    assert.deepEqual(
      await sendSyncRequest({
        opId: "op-nonjson",
        request: { kind: "ping" },
        timeoutMs: 8_000,
        transport: nonJsonConn.pushTransport(),
        timer: createVirtualClock().timer,
      }),
      { kind: "success", status: 202, body: null },
    );
  });
});

describe("HostConnection commands via shared/sync/http", () => {
  it("lifecycle commands resolve credential once before beforeSend/retries, reuse token, and forward 8s attempt signal [regression guard]", async () => {
    let fetches = 0;
    let fences = 0;
    const failConn = new HostConnection(
      { url: "http://owner.example", token: "!exit 1" },
      {
        fetch: async () => {
          fetches += 1;
          return new Response("{}", { status: 200 });
        },
      },
    );
    assert.equal(
      (
        await failConn.createTask(
          { opId: "op-f", agentId: "pi", parentId: "p1", source: "agent" },
          () => {
            fences += 1;
          },
        )
      ).kind,
      "not_sent",
    );
    await assert.rejects(
      failConn.cancelTask("owner-1", "r1", { kind: "user" }, () => {
        fences += 1;
      }),
      (err) =>
        err instanceof TaskRemoteCancelError && err.detail.kind === "unknown",
    );
    assert.equal(
      (
        await failConn.deleteTask("r1", () => {
          fences += 1;
        })
      ).kind,
      "unknown",
    );
    assert.equal(fetches, 0);
    assert.equal(fences, 0);

    const tmp = mkdtempSync(join(tmpdir(), "webagent-cmd-cred-"));
    try {
      const counterPath = join(tmp, "count.txt");
      const tokenScript = join(tmp, "token.mjs");
      writeFileSync(
        tokenScript,
        `import { existsSync, readFileSync, writeFileSync } from "node:fs";
const p = ${JSON.stringify(counterPath)};
const n = (existsSync(p) ? Number(readFileSync(p, "utf8")) : 0) + 1;
writeFileSync(p, String(n));
process.stdout.write("tok-run-" + n);
`,
        "utf8",
      );
      const clock = createVirtualClock();
      const seenAuth: Array<string | null> = [];
      let sig1: AbortSignal | undefined;
      let markFirst!: () => void;
      const firstStarted = new Promise<void>((r) => {
        markFirst = r;
      });
      let attempt = 0;
      const retryConn = new HostConnection(
        {
          url: "http://owner.example",
          token: `!node ${JSON.stringify(tokenScript)}`,
        },
        {
          timer: clock.timer,
          fetch: async (_i, init) => {
            attempt += 1;
            seenAuth.push(new Headers(init?.headers).get("authorization"));
            if (attempt === 1) {
              sig1 = init?.signal ?? undefined;
              markFirst();
              return abortableHang(sig1);
            }
            return new Response(JSON.stringify({ taskId: "r1" }), {
              status: 200,
            });
          },
        },
      );
      const delP = retryConn.deleteTask("r1");
      await Promise.race([
        firstStarted,
        delP.then((r) => {
          throw new Error(`deleteTask settled early: ${JSON.stringify(r)}`);
        }),
      ]);
      await clock.advance(7_999);
      assert.ok(sig1 && !sig1.aborted);
      await clock.advance(1);
      assert.equal(sig1.aborted, true);
      assert.deepEqual(await delP, { kind: "deleted" });
      assert.equal(readFileSync(counterPath, "utf8"), "1");
      assert.deepEqual(seenAuth, ["Bearer tok-run-1", "Bearer tok-run-1"]);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("directory commands enforce 8000ms/40000ms attempt signals and map 401 to host_unauthorized [regression guard]", async () => {
    for (const [deadlineMs, run] of [
      [8_000, (c: HostConnection) => c.listAgents("owner-1")],
      [40_000, (c: HostConnection) => c.probeAgent("owner-1", "pi")],
    ] as const) {
      const clock = createVirtualClock();
      let sig: AbortSignal | undefined;
      const conn = new HostConnection(
        { url: "http://owner.example", token: "tok" },
        {
          timer: clock.timer,
          fetch: async (_i, init) => {
            sig = init?.signal ?? undefined;
            return abortableHang(sig);
          },
        },
      );
      const check = assert.rejects(
        run(conn),
        (err) => err instanceof DirectoryError && err.code === "host_error",
      );
      await clock.advance(deadlineMs - 1);
      assert.ok(sig && !sig.aborted);
      await clock.advance(1);
      assert.equal(sig.aborted, true);
      await check;
    }

    let calls = 0;
    const unauth = new HostConnection(
      { url: "http://owner.example", token: "tok" },
      {
        fetch: async () => {
          calls += 1;
          return new Response('{"error":"Unauthorized"}', { status: 401 });
        },
      },
    );
    for (const fn of [
      () => unauth.listAgents("owner-1"),
      () => unauth.getAgent("owner-1", "pi"),
      () => unauth.probeAgent("owner-1", "pi"),
    ]) {
      await assert.rejects(
        fn,
        (err) =>
          err instanceof DirectoryError && err.code === "host_unauthorized",
      );
    }
    assert.equal(calls, 3);
  });

  it("preserves exact wire bytes, headers, and opId semantics across all migrated HostConnection commands [regression guard]", async () => {
    const createOk = JSON.stringify({
      id: "r-new",
      cwd: "/tmp",
      cwdDisplay: "/tmp",
      parentId: null,
      parentAgentId: null,
      agentId: "pi",
      title: "Child",
      model: null,
      thinking: null,
      workflowStatus: "idle",
      source: "agent",
      configOptions: [],
      agentCommands: { epoch: "e1", revision: 0, commands: [] },
    });
    const detail = { id: "pi", info: null, configOptions: [] };
    const failOnce = new Set(["create", "cancel", "delete"]);
    const fixed: Record<string, { status: number; body: string } | undefined> =
      {
        "GET /api/v1/tasks/r1/status": {
          status: 200,
          body: JSON.stringify({
            title: "R1",
            workflowStatus: "idle",
            executionState: "idle",
            lastEventAt: null,
            lastAgentActivityAt: null,
          }),
        },
        "GET /api/v1/tasks/r1/events": { status: 200, body: '{"events":[]}' },
        "GET /api/v1/agents": {
          status: 200,
          body: JSON.stringify({
            defaultAgentId: "pi",
            agents: [{ id: "pi", info: null }],
          }),
        },
        "GET /api/v1/agents/pi": { status: 200, body: JSON.stringify(detail) },
        "POST /api/v1/agents/pi/probe": {
          status: 200,
          body: JSON.stringify(detail),
        },
      };
    const capture = await startWireCapture((req) => {
      const key = `${req.method} ${req.url}`;
      const hit = fixed[key];
      if (hit) return hit;
      if (key === "POST /api/v1/tasks") {
        if (
          req.headers["x-client-op-id"] === "op-create-wire" &&
          failOnce.delete("create")
        ) {
          return { status: 503, body: '{"error":"retry"}' };
        }
        return req.headers["x-client-op-id"] === undefined
          ? { status: 503, body: '{"error":"no retry"}' }
          : { status: 201, body: createOk };
      }
      if (key === "POST /api/v1/tasks/r1/cancel") {
        return failOnce.delete("cancel")
          ? { status: 503, body: '{"error":"retry"}' }
          : { status: 200, body: '{"ok":true,"status":"idle"}' };
      }
      if (key === "DELETE /api/v1/tasks/r1") {
        return failOnce.delete("delete")
          ? { status: 503, body: '{"error":"retry"}' }
          : { status: 200, body: '{"taskId":"r1"}' };
      }
      return { status: 404, body: '{"error":"unexpected"}' };
    });

    try {
      const conn = new HostConnection({
        url: capture.origin,
        token: "tok-wire",
      });
      const payload = {
        agentId: "pi",
        parentId: "p1",
        title: "Child",
        source: "agent",
      };
      const createBytes = Buffer.from(JSON.stringify(payload));

      assert.equal(
        (await conn.createTask({ opId: "op-create-wire", ...payload })).kind,
        "success",
      );
      assert.deepEqual(await conn.createTask({ opId: null, ...payload }), {
        kind: "unknown",
        reason: "no retry",
      });
      assert.equal(capture.captured.length, 3);
      for (const req of capture.captured.slice(0, 2)) {
        assert.equal(req.headers["x-client-op-id"], "op-create-wire");
        assert.equal(req.headers["x-webagent-parents"], undefined);
        assert.equal(req.headers["content-type"], "application/json");
        assert.deepEqual(req.rawBody, createBytes);
      }
      assert.equal(capture.captured[2]?.headers["x-client-op-id"], undefined);
      assert.deepEqual(capture.captured[2]?.rawBody, createBytes);

      const cancelInput = {
        kind: "agent" as const,
        reason: "stop",
        sourceLabel: "Hub",
      };
      assert.equal(await conn.cancelTask("owner-1", "r1", cancelInput), "idle");
      assert.equal(await conn.cancelTask("owner-1", "r1", cancelInput), "idle");
      const [c1, c2, c3] = capture.captured.slice(3, 6);
      assert.equal(c1.headers["x-webagent-parents"], "r1");
      assert.equal(c1.headers["content-type"], "application/json");
      assert.equal(c1.headers["x-client-op-id"], c2.headers["x-client-op-id"]);
      assert.notEqual(
        c1.headers["x-client-op-id"],
        c3.headers["x-client-op-id"],
      );
      assert.deepEqual(c1.rawBody, Buffer.from(JSON.stringify(cancelInput)));

      assert.deepEqual(await conn.deleteTask("r1"), { kind: "deleted" });
      assert.deepEqual(await conn.deleteTask("r1"), { kind: "deleted" });
      const [d1, d2, d3] = capture.captured.slice(6, 9);
      assert.equal(d1.headers["x-webagent-parents"], "r1");
      assert.equal(d1.headers["content-type"], undefined);
      assert.equal(d1.rawBody.length, 0);
      assert.equal(d1.headers["x-client-op-id"], d2.headers["x-client-op-id"]);
      assert.notEqual(
        d1.headers["x-client-op-id"],
        d3.headers["x-client-op-id"],
      );

      await conn.readTaskStatus("r1");
      await conn.readTaskEvents("r1");
      await conn.listAgents("owner-1");
      await conn.getAgent("owner-1", "pi");
      await conn.probeAgent("owner-1", "pi");

      const expectedTail = [
        { method: "GET", url: "/api/v1/tasks/r1/status", parents: "r1" },
        { method: "GET", url: "/api/v1/tasks/r1/events", parents: "r1" },
        { method: "GET", url: "/api/v1/agents", parents: undefined },
        { method: "GET", url: "/api/v1/agents/pi", parents: undefined },
        { method: "POST", url: "/api/v1/agents/pi/probe", parents: undefined },
      ] as const;
      const tail = capture.captured.slice(9);
      assert.equal(tail.length, 5);
      for (const [i, exp] of expectedTail.entries()) {
        assert.equal(tail[i]?.method, exp.method);
        assert.equal(tail[i]?.url, exp.url);
        assert.equal(tail[i]?.headers.authorization, "Bearer tok-wire");
        assert.equal(tail[i]?.headers["x-webagent-parents"], exp.parents);
        assert.equal(tail[i]?.headers["x-client-op-id"], undefined);
        assert.equal(tail[i]?.headers["content-type"], undefined);
        assert.equal(tail[i]?.rawBody.length, 0);
      }
    } finally {
      await capture.close();
    }
  });
});
